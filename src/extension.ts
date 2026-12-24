/**
 * LLM Diff Applier
 *
 * Applies line-number-agnostic diff blocks from the clipboard to the active
 * editor and delegates diff rendering, hunk-level revert, editing, and saving
 * to the built-in VS Code Diff view.
 *
 * Workflow:
 * 1. Parse clipboard text into hunks, ignoring @@ line numbers, and locate
 *    each hunk by matching context and deleted (-) lines against the active
 *    file (with whitespace and optional context-similarity fallback).
 * 2. Store a read-only snapshot of the pre-patch text in memory for the left
 *    pane so earlier unsaved edits stay separate and the diff remains visible
 *    after you save.
 * 3. Apply the patched text directly to the active editor buffer as unsaved
 *    changes in the right pane, and open the built-in Diff view (`vscode.diff`).
 * 4. Hide the discard button automatically after the file is saved, or restore
 *    the pre-patch state (reverting from disk if the file had no unsaved
 *    changes) when changes are discarded.
 */
import * as path from 'path';
import * as vscode from 'vscode';

interface DiffOp {
    kind: 'ctx' | 'del' | 'add';
    text: string;
}

interface Hunk {
    header: string;
    ops: DiffOp[];
    oldLines: string[];
}

interface FileDiffSection {
    filePath: string | null;
    hunks: Hunk[];
}

interface HunkSelectionResult {
    hunks: Hunk[];
    multiFile: boolean;
    matchedFilePath?: string;
    skippedFileCount: number;
    errorMessage?: string;
    detectedFiles?: string[];
}

interface LineEdit {
    startLine: number;
    deleteCount: number;
    insertLines: string[];
}

type MatchKind = 'exact' | 'trimEnd' | 'trim' | 'collapseWhitespace' | 'similarity';

type IndentAdjustmentStatus = 'none' | 'adjusted' | 'unadjusted';

interface IndentTransform {
    status: IndentAdjustmentStatus;
    apply: (line: string) => string;
}

interface FallbackNote {
    header: string;
    matchKind: MatchKind;
    indentStatus: IndentAdjustmentStatus;
}

interface PatchResult {
    edits: LineEdit[];
    applied: number;
    total: number;
    failedHeaders: string[];
    fallbackNotes: FallbackNote[];
}

interface ReviewSession {
    fileUri: vscode.Uri;
    originalText: string;
    wasDirty: boolean;
    originalMtime?: number;
    isSaved: boolean;
}

interface MatchResult {
    index: number;
    ambiguous: boolean;
}

type LineSimilarityFn = (a: string, b: string) => number;

const ORIGINAL_SCHEME = 'llm-diff-original';
const IGNORED_SCHEMES = new Set([ORIGINAL_SCHEME, 'output', 'debug', 'vscode-terminal', 'walkThrough']);
const MIN_CONTEXT_LINE_SIMILARITY = 0.55;
const MIN_CONTEXT_AVG_SIMILARITY = 0.75;
const MIN_SIMILARITY_SCORE_GAP = 0.08;

/**
 * Strips only the outermost Markdown code fence (such as ```diff ... ```)
 * so inner code blocks inside Markdown diffs remain intact.
 */
function stripOuterCodeFence(raw: string): string[] {
    const lines = raw.split(/\r?\n/);
    while (lines.length > 0 && lines[0].trim() === '') {
        lines.shift();
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
        lines.pop();
    }
    if (lines.length >= 2) {
        const openMatch = lines[0].match(/^(`{3,})\s*(?:diff|patch)?\s*$/i);
        if (openMatch) {
            const fence = openMatch[1];
            const closeRegex = new RegExp(`^${fence}\\s*$`);
            if (closeRegex.test(lines[lines.length - 1])) {
                return lines.slice(1, -1);
            }
        }
    }
    return lines;
}

function isFileHeaderPair(lines: string[], idx: number, inHunk: boolean): boolean {
    if (idx + 1 >= lines.length) {
        return false;
    }
    const oldHeader = lines[idx];
    const newHeader = lines[idx + 1];
    if (!oldHeader.startsWith('--- ') || !newHeader.startsWith('+++ ')) {
        return false;
    }
    if (!inHunk) {
        return true;
    }
    if (idx + 2 < lines.length && lines[idx + 2].startsWith('@@')) {
        return true;
    }
    const oldPath = oldHeader.slice(4).trim();
    const newPath = newHeader.slice(4).trim();
    return (
        (oldPath.startsWith('a/') && newPath.startsWith('b/')) ||
        oldPath === '/dev/null' ||
        newPath === '/dev/null'
    );
}

function normalizeDiffPath(rawPath: string): string | null {
    let p = rawPath.trim();
    const tabIdx = p.indexOf('\t');
    if (tabIdx !== -1) {
        p = p.slice(0, tabIdx).trim();
    }
    if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
        p = p.slice(1, -1);
    }
    if (!p || p === '/dev/null') {
        return null;
    }
    p = p.replace(/\\/g, '/');
    if (p.startsWith('a/') || p.startsWith('b/')) {
        p = p.slice(2);
    }
    while (p.startsWith('./')) {
        p = p.slice(2);
    }
    return p || null;
}

function parseDiffGitPath(line: string): string | null {
    const rest = line.slice('diff --git '.length).trim();
    const quotedMatch = rest.match(/^"[^"]*"\s+"([^"]*)"$/);
    if (quotedMatch) {
        return normalizeDiffPath(quotedMatch[1]);
    }
    const bIdx = rest.lastIndexOf(' b/');
    if (bIdx !== -1) {
        return normalizeDiffPath(rest.slice(bIdx + 1));
    }
    const parts = rest.split(/\s+/);
    return parts.length >= 2 ? normalizeDiffPath(parts[parts.length - 1]) : null;
}

/**
 * Parses unified-style LLM diffs into per-file sections and hunks, ignoring
 * @@ line numbers and splitting on standalone "..." lines that LLMs often insert.
 */
function parseLlmDiff(raw: string): FileDiffSection[] {
    const lines = stripOuterCodeFence(raw);
    const sections: FileDiffSection[] = [];

    let currentSectionPath: string | null = null;
    let currentSectionHunks: Hunk[] = [];
    let expectingFileHeaderPair = false;
    let currentHeader: string | null = null;
    let currentOps: DiffOp[] = [];
    let subIndex = 0;
    let baseHeader = 'Hunk 1';

    const flush = () => {
        if (!currentHeader) {
            return;
        }
        // Drop trailing unchanged blank lines used as visual separators between hunks.
        while (
            currentOps.length > 0 &&
            currentOps[currentOps.length - 1].kind === 'ctx' &&
            currentOps[currentOps.length - 1].text === ''
        ) {
            currentOps.pop();
        }
        const hasChange = currentOps.some((op) => op.kind === 'del' || op.kind === 'add');
        if (hasChange) {
            const ops = [...currentOps];
            const oldLines: string[] = [];
            for (const op of ops) {
                if (op.kind === 'ctx' || op.kind === 'del') {
                    oldLines.push(op.text);
                }
            }
            currentSectionHunks.push({ header: currentHeader, ops, oldLines });
        }
        currentHeader = null;
        currentOps = [];
    };

    const flushSection = () => {
        flush();
        if (currentSectionHunks.length > 0) {
            sections.push({
                filePath: currentSectionPath,
                hunks: currentSectionHunks
            });
        }
        currentSectionPath = null;
        currentSectionHunks = [];
        expectingFileHeaderPair = false;
        baseHeader = 'Hunk 1';
        subIndex = 0;
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith('diff --git ')) {
            flushSection();
            currentSectionPath = parseDiffGitPath(line);
            expectingFileHeaderPair = true;
            continue;
        }

        if (isFileHeaderPair(lines, i, currentHeader !== null)) {
            const oldPath = normalizeDiffPath(lines[i].slice(4));
            const newPath = normalizeDiffPath(lines[i + 1].slice(4));
            const headerPath = newPath ?? oldPath;
            if (expectingFileHeaderPair && currentSectionHunks.length === 0 && currentHeader === null) {
                currentSectionPath = headerPath ?? currentSectionPath;
                expectingFileHeaderPair = false;
            } else {
                flushSection();
                currentSectionPath = headerPath;
            }
            i++;
            continue;
        }

        if (line.startsWith('@@')) {
            flush();
            expectingFileHeaderPair = false;
            baseHeader = line.trim();
            subIndex = 0;
            currentHeader = baseHeader;
            continue;
        }

        if (line === '...') {
            flush();
            expectingFileHeaderPair = false;
            subIndex++;
            currentHeader = `${baseHeader} (part ${subIndex + 1})`;
            continue;
        }

        if (line === '\\ No newline at end of file') {
            continue;
        }

        if (!currentHeader) {
            if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) {
                currentHeader = baseHeader;
                expectingFileHeaderPair = false;
            } else {
                continue;
            }
        }

        if (line.startsWith('+')) {
            currentOps.push({ kind: 'add', text: line.slice(1) });
        } else if (line.startsWith('-')) {
            currentOps.push({ kind: 'del', text: line.slice(1) });
        } else if (line.startsWith(' ')) {
            currentOps.push({ kind: 'ctx', text: line.slice(1) });
        } else if (line === '') {
            currentOps.push({ kind: 'ctx', text: '' });
        } else {
            currentOps.push({ kind: 'ctx', text: line });
        }
    }

    flushSection();
    return sections;
}

function pathMatchScore(activeFilePath: string, candidatePath: string): number {
    const normalize = (p: string): string[] => {
        const unified = p.replace(/\\/g, '/');
        const cased = process.platform === 'win32' ? unified.toLowerCase() : unified;
        return cased.split('/').filter((seg) => seg.length > 0);
    };

    const activeSegs = normalize(activeFilePath);
    const candSegs = normalize(candidatePath);
    if (candSegs.length === 0 || candSegs.length > activeSegs.length) {
        return 0;
    }

    const offset = activeSegs.length - candSegs.length;
    for (let i = 0; i < candSegs.length; i++) {
        if (activeSegs[offset + i] !== candSegs[i]) {
            return 0;
        }
    }
    return candSegs.length;
}

function selectHunksForDocument(
    sections: FileDiffSection[],
    doc: vscode.TextDocument
): HunkSelectionResult {
    if (sections.length === 0) {
        return { hunks: [], multiFile: false, skippedFileCount: 0 };
    }

    const keyForPath = (p: string): string =>
        process.platform === 'win32' ? p.toLowerCase() : p;
    const namedGroups = new Map<string, { displayPath: string; hunks: Hunk[] }>();
    const unnamedHunks: Hunk[] = [];

    for (const section of sections) {
        if (!section.filePath) {
            unnamedHunks.push(...section.hunks);
            continue;
        }
        const key = keyForPath(section.filePath);
        const existing = namedGroups.get(key);
        if (existing) {
            existing.hunks.push(...section.hunks);
        } else {
            namedGroups.set(key, {
                displayPath: section.filePath,
                hunks: [...section.hunks]
            });
        }
    }

    if (namedGroups.size === 0) {
        return { hunks: unnamedHunks, multiFile: false, skippedFileCount: 0 };
    }
    if (namedGroups.size === 1 && unnamedHunks.length === 0) {
        const onlyGroup = namedGroups.values().next().value!;
        return { hunks: onlyGroup.hunks, multiFile: false, skippedFileCount: 0 };
    }

    const detectedFiles = Array.from(namedGroups.values(), (g) => g.displayPath);
    if (unnamedHunks.length > 0) {
        detectedFiles.push('(unnamed file)');
    }

    if (doc.isUntitled) {
        return {
            hunks: [],
            multiFile: true,
            skippedFileCount: detectedFiles.length,
            detectedFiles,
            errorMessage:
                'The clipboard contains a multi-file diff, which cannot be matched to an untitled editor. Open the target file or copy a single-file diff.'
        };
    }

    let bestScore = 0;
    let bestGroups: { displayPath: string; hunks: Hunk[] }[] = [];
    for (const group of namedGroups.values()) {
        const score = pathMatchScore(doc.fileName, group.displayPath);
        if (score > bestScore) {
            bestScore = score;
            bestGroups = [group];
        } else if (score > 0 && score === bestScore) {
            bestGroups.push(group);
        }
    }

    if (bestScore === 0 || bestGroups.length !== 1) {
        return {
            hunks: [],
            multiFile: true,
            skippedFileCount: detectedFiles.length,
            detectedFiles,
            errorMessage: `The clipboard contains diffs for multiple files (${detectedFiles.join(', ')}), and none unambiguously matches ${path.basename(doc.fileName)}.`
        };
    }

    const matched = bestGroups[0];
    const skippedFileCount = namedGroups.size - 1 + (unnamedHunks.length > 0 ? 1 : 0);
    return {
        hunks: matched.hunks,
        multiFile: true,
        matchedFilePath: matched.displayPath,
        skippedFileCount,
        detectedFiles
    };
}

function findHunkIndex(
    docLines: string[],
    oldLines: string[],
    startFrom: number,
    normalize: (s: string) => string
): MatchResult {
    if (oldLines.length === 0 || oldLines.length > docLines.length) {
        return { index: -1, ambiguous: false };
    }

    const target = oldLines.map(normalize);
    const normDoc = docLines.map(normalize);
    const maxStart = docLines.length - target.length;

    const matchesAt = (idx: number): boolean => {
        for (let j = 0; j < target.length; j++) {
            if (normDoc[idx + j] !== target[j]) {
                return false;
            }
        }
        return true;
    };

    const searchRange = (from: number, to: number): MatchResult => {
        let foundIdx = -1;
        for (let i = from; i <= to; i++) {
            if (matchesAt(i)) {
                if (foundIdx !== -1) {
                    return { index: -1, ambiguous: true };
                }
                foundIdx = i;
            }
        }
        return { index: foundIdx, ambiguous: false };
    };

    const clampedStart = Math.max(0, startFrom);
    if (clampedStart <= maxStart) {
        const forward = searchRange(clampedStart, maxStart);
        if (forward.index !== -1 || forward.ambiguous) {
            return forward;
        }
    }
    if (clampedStart > 0) {
        return searchRange(0, Math.min(clampedStart - 1, maxStart));
    }
    return { index: -1, ambiguous: false };
}

function collapseWhitespace(s: string): string {
    return s.trim().replace(/\s+/g, ' ');
}

function diceSimilarity(a: string, b: string): number {
    if (a === b) {
        return 1;
    }
    if (a.length < 2 || b.length < 2) {
        return 0;
    }
    const bigrams = new Map<string, number>();
    for (let i = 0; i < a.length - 1; i++) {
        const bg = a.slice(i, i + 2);
        bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1);
    }
    let intersection = 0;
    for (let i = 0; i < b.length - 1; i++) {
        const bg = b.slice(i, i + 2);
        const count = bigrams.get(bg) ?? 0;
        if (count > 0) {
            bigrams.set(bg, count - 1);
            intersection++;
        }
    }
    return (2 * intersection) / (a.length - 1 + (b.length - 1));
}

function findHunkByContextSimilarity(
    docLines: string[],
    ops: DiffOp[],
    startFrom: number,
    similarityFn: LineSimilarityFn = diceSimilarity
): { index: number; ambiguous: boolean } {
    const oldOps = ops.filter((op) => op.kind !== 'add');
    if (oldOps.length === 0 || oldOps.length > docLines.length) {
        return { index: -1, ambiguous: false };
    }

    const normTargets = oldOps.map((op) => collapseWhitespace(op.text));
    let delCount = 0;
    let nonEmptyCtxCount = 0;
    for (let j = 0; j < oldOps.length; j++) {
        if (oldOps[j].kind === 'del') {
            delCount++;
        } else if (normTargets[j].length > 0) {
            nonEmptyCtxCount++;
        }
    }

    // Require non-empty context lines, and at least 2 for pure insertions.
    if (nonEmptyCtxCount === 0 || (delCount === 0 && nonEmptyCtxCount < 2)) {
        return { index: -1, ambiguous: false };
    }

    const normDoc = docLines.map(collapseWhitespace);
    const maxStart = docLines.length - oldOps.length;

    const searchRange = (from: number, to: number): { index: number; ambiguous: boolean } => {
        let bestIdx = -1;
        let bestScore = -1;
        let secondBestScore = -1;

        for (let i = from; i <= to; i++) {
            let ctxScoreSum = 0;
            let exactNonEmptyCtxCount = 0;
            let possible = true;

            for (let j = 0; j < oldOps.length; j++) {
                const docNorm = normDoc[i + j];
                const targetNorm = normTargets[j];

                if (oldOps[j].kind === 'del') {
                    if (docNorm !== targetNorm) {
                        possible = false;
                        break;
                    }
                } else if (targetNorm.length === 0) {
                    if (docNorm.length !== 0) {
                        possible = false;
                        break;
                    }
                } else if (docNorm === targetNorm) {
                    exactNonEmptyCtxCount++;
                    ctxScoreSum += 1;
                } else {
                    const sim = similarityFn(docNorm, targetNorm);
                    if (sim < MIN_CONTEXT_LINE_SIMILARITY) {
                        possible = false;
                        break;
                    }
                    ctxScoreSum += sim;
                }
            }

            if (!possible) {
                continue;
            }
            if (delCount === 0 && exactNonEmptyCtxCount === 0) {
                continue;
            }

            const ctxAvgScore = ctxScoreSum / nonEmptyCtxCount;
            if (ctxAvgScore > bestScore) {
                secondBestScore = bestScore;
                bestScore = ctxAvgScore;
                bestIdx = i;
            } else if (ctxAvgScore > secondBestScore) {
                secondBestScore = ctxAvgScore;
            }
        }

        if (bestIdx === -1 || bestScore < MIN_CONTEXT_AVG_SIMILARITY) {
            return { index: -1, ambiguous: false };
        }
        if (secondBestScore >= 0 && bestScore - secondBestScore < MIN_SIMILARITY_SCORE_GAP) {
            return { index: -1, ambiguous: true };
        }
        return { index: bestIdx, ambiguous: false };
    };

    const clampedStart = Math.max(0, startFrom);
    if (clampedStart <= maxStart) {
        const forward = searchRange(clampedStart, maxStart);
        if (forward.index !== -1 || forward.ambiguous) {
            return forward;
        }
    }
    if (clampedStart > 0) {
        return searchRange(0, Math.min(clampedStart - 1, maxStart));
    }
    return { index: -1, ambiguous: false };
}

function getLeadingWhitespace(s: string): string {
    const match = s.match(/^[ \t]*/);
    return match ? match[0] : '';
}

function getSingleIndentChar(ws: string): string | null {
    if (ws.length === 0) {
        return '';
    }
    const ch = ws[0];
    for (let i = 1; i < ws.length; i++) {
        if (ws[i] !== ch) {
            return null;
        }
    }
    return ch;
}

function inferIndentTransform(
    docLines: string[],
    matchIdx: number,
    ops: DiffOp[]
): IndentTransform {
    const identity = (line: string): string => line;
    const nonEmptyAddLines = ops
        .filter((op) => op.kind === 'add' && op.text.trim().length > 0)
        .map((op) => op.text);
    if (nonEmptyAddLines.length === 0) {
        return { status: 'none', apply: identity };
    }

    const pairs: { doc: string; diff: string }[] = [];
    let oldOffset = 0;
    for (const op of ops) {
        if (op.kind === 'add') {
            continue;
        }
        const docLine = docLines[matchIdx + oldOffset];
        oldOffset++;
        if (docLine.trim().length > 0 && op.text.trim().length > 0) {
            pairs.push({
                doc: getLeadingWhitespace(docLine),
                diff: getLeadingWhitespace(op.text)
            });
        }
    }

    if (pairs.length === 0 || pairs.every((p) => p.doc === p.diff)) {
        return { status: 'none', apply: identity };
    }

    // Case 1: Constant indentation prefix added on the document side.
    if (pairs.every((p) => p.doc.endsWith(p.diff))) {
        const prefix = pairs[0].doc.slice(0, pairs[0].doc.length - pairs[0].diff.length);
        if (
            prefix.length > 0 &&
            pairs.every((p) => p.doc.slice(0, p.doc.length - p.diff.length) === prefix)
        ) {
            return {
                status: 'adjusted',
                apply: (line: string) => (line.trim().length === 0 ? line : prefix + line)
            };
        }
    }

    // Case 2: Constant indentation prefix removed on the document side.
    if (pairs.every((p) => p.diff.endsWith(p.doc))) {
        const prefix = pairs[0].diff.slice(0, pairs[0].diff.length - pairs[0].doc.length);
        if (
            prefix.length > 0 &&
            pairs.every((p) => p.diff.slice(0, p.diff.length - p.doc.length) === prefix) &&
            nonEmptyAddLines.every((line) => line.startsWith(prefix))
        ) {
            return {
                status: 'adjusted',
                apply: (line: string) =>
                    line.trim().length === 0 ? line : line.slice(prefix.length)
            };
        }
    }

    // Case 3: Consistent single-character indentation scaling (e.g. 2 <-> 4 spaces, tabs <-> spaces).
    let docChar = '';
    let diffChar = '';
    let baseDocLen = 0;
    let baseDiffLen = 0;
    let ratioValid = true;

    for (const pair of pairs) {
        const dChar = getSingleIndentChar(pair.doc);
        const lChar = getSingleIndentChar(pair.diff);
        if (dChar === null || lChar === null) {
            ratioValid = false;
            break;
        }
        if (dChar !== '') {
            if (docChar === '') {
                docChar = dChar;
            } else if (docChar !== dChar) {
                ratioValid = false;
                break;
            }
        }
        if (lChar !== '') {
            if (diffChar === '') {
                diffChar = lChar;
            } else if (diffChar !== lChar) {
                ratioValid = false;
                break;
            }
        }

        if (pair.diff.length === 0 || pair.doc.length === 0) {
            if (pair.diff.length !== pair.doc.length) {
                ratioValid = false;
                break;
            }
            continue;
        }

        if (baseDiffLen === 0) {
            baseDocLen = pair.doc.length;
            baseDiffLen = pair.diff.length;
        } else if (pair.doc.length * baseDiffLen !== baseDocLen * pair.diff.length) {
            ratioValid = false;
            break;
        }
    }

    if (ratioValid && docChar !== '' && diffChar !== '' && baseDiffLen > 0) {
        const canScaleAdds = nonEmptyAddLines.every((line) => {
            const ws = getLeadingWhitespace(line);
            const ch = getSingleIndentChar(ws);
            if (ch === null || (ch !== '' && ch !== diffChar)) {
                return false;
            }
            return (ws.length * baseDocLen) % baseDiffLen === 0;
        });
        if (canScaleAdds) {
            return {
                status: 'adjusted',
                apply: (line: string) => {
                    if (line.trim().length === 0) {
                        return line;
                    }
                    const ws = getLeadingWhitespace(line);
                    const newLen = (ws.length * baseDocLen) / baseDiffLen;
                    return docChar.repeat(newLen) + line.slice(ws.length);
                }
            };
        }
    }

    return { status: 'unadjusted', apply: identity };
}

function buildReplacementLines(
    docLines: string[],
    origLineNums: (number | null)[],
    matchIdx: number,
    ops: DiffOp[],
    adjustAddedLine: (line: string) => string = (line) => line
): { texts: string[]; origNums: (number | null)[] } {
    const texts: string[] = [];
    const origNums: (number | null)[] = [];
    let oldOffset = 0;
    for (const op of ops) {
        if (op.kind === 'ctx') {
            texts.push(docLines[matchIdx + oldOffset]);
            origNums.push(origLineNums[matchIdx + oldOffset]);
            oldOffset++;
        } else if (op.kind === 'del') {
            oldOffset++;
        } else {
            texts.push(adjustAddedLine(op.text));
            origNums.push(null);
        }
    }
    return { texts, origNums };
}

function computeLineEdits(
    docLines: string[],
    origLineNums: (number | null)[],
    originalLineCount: number
): LineEdit[] {
    const edits: LineEdit[] = [];
    let expectedOrig = 0;
    let i = 0;

    while (i < docLines.length) {
        if (origLineNums[i] === expectedOrig) {
            expectedOrig++;
            i++;
            continue;
        }

        const insertLines: string[] = [];
        while (i < docLines.length && origLineNums[i] === null) {
            insertLines.push(docLines[i]);
            i++;
        }

        const nextOrig = i < docLines.length ? (origLineNums[i] as number) : originalLineCount;
        const deleteCount = nextOrig - expectedOrig;
        if (deleteCount > 0 || insertLines.length > 0) {
            edits.push({
                startLine: expectedOrig,
                deleteCount,
                insertLines
            });
        }
        expectedOrig = nextOrig;
    }

    if (expectedOrig < originalLineCount) {
        edits.push({
            startLine: expectedOrig,
            deleteCount: originalLineCount - expectedOrig,
            insertLines: []
        });
    }

    return edits;
}

function applyHunks(
    originalLines: string[],
    hunks: Hunk[],
    enableContextSimilarity: boolean,
    similarityFn: LineSimilarityFn = diceSimilarity
): PatchResult {
    const docLines = [...originalLines];
    const origLineNums: (number | null)[] = originalLines.map((_, idx) => idx);
    let cursor = 0;
    let applied = 0;
    const failedHeaders: string[] = [];
    const fallbackNotes: FallbackNote[] = [];

    for (const hunk of hunks) {
        if (hunk.oldLines.length === 0) {
            failedHeaders.push(`${hunk.header} (no context lines)`);
            continue;
        }

        const normalizers: { kind: MatchKind; fn: (s: string) => string }[] = [
            { kind: 'exact', fn: (s) => s },
            { kind: 'trimEnd', fn: (s) => s.trimEnd() },
            { kind: 'trim', fn: (s) => s.trim() },
            { kind: 'collapseWhitespace', fn: collapseWhitespace }
        ];

        let match: MatchResult = { index: -1, ambiguous: false };
        let matchKind: MatchKind = 'exact';
        let ambiguousReason = '';
        for (const normalize of normalizers) {
            match = findHunkIndex(docLines, hunk.oldLines, cursor, normalize.fn);
            if (match.index !== -1) {
                matchKind = normalize.kind;
                break;
            }
            if (match.ambiguous) {
                ambiguousReason = 'ambiguous match';
                break;
            }
        }

        if (match.index === -1 && !match.ambiguous && enableContextSimilarity) {
            match = findHunkByContextSimilarity(docLines, hunk.ops, cursor, similarityFn);
            if (match.index !== -1) {
                matchKind = 'similarity';
            } else if (match.ambiguous) {
                ambiguousReason = 'ambiguous similarity match';
            }
        }

        if (match.index === -1) {
            failedHeaders.push(
                ambiguousReason ? `${hunk.header} (${ambiguousReason})` : hunk.header
            );
            continue;
        }

        const matchIdx = match.index;
        let adjustAddedLine: (line: string) => string = (line) => line;
        if (matchKind !== 'exact' && matchKind !== 'trimEnd') {
            const indentTransform = inferIndentTransform(docLines, matchIdx, hunk.ops);
            adjustAddedLine = indentTransform.apply;
            fallbackNotes.push({
                header: hunk.header,
                matchKind,
                indentStatus: indentTransform.status
            });
        }

        const replacement = buildReplacementLines(
            docLines,
            origLineNums,
            matchIdx,
            hunk.ops,
            adjustAddedLine
        );
        docLines.splice(matchIdx, hunk.oldLines.length, ...replacement.texts);
        origLineNums.splice(matchIdx, hunk.oldLines.length, ...replacement.origNums);
        cursor = matchIdx + replacement.texts.length;
        applied++;
    }

    return {
        edits: computeLineEdits(docLines, origLineNums, originalLines.length),
        applied,
        total: hunks.length,
        failedHeaders,
        fallbackNotes
    };
}

function normalizeEditsForDocument(doc: vscode.TextDocument, rawEdits: LineEdit[]): LineEdit[] {
    const edits = rawEdits.map((e) => ({ ...e, insertLines: [...e.insertLines] }));
    if (edits.length < 2) {
        return edits;
    }

    const last = edits[edits.length - 1];
    const prev = edits[edits.length - 2];

    const isTrailingPureDelete =
        last.insertLines.length === 0 &&
        last.deleteCount > 0 &&
        last.startLine > 0 &&
        last.startLine + last.deleteCount === doc.lineCount;

    if (isTrailingPureDelete && prev.startLine + prev.deleteCount === last.startLine - 1) {
        const bridgeLine = last.startLine - 1;
        prev.deleteCount += 1 + last.deleteCount;
        prev.insertLines.push(doc.lineAt(bridgeLine).text);
        edits.pop();
        return edits;
    }

    const isTrailingPureInsert =
        last.deleteCount === 0 &&
        last.insertLines.length > 0 &&
        last.startLine === doc.lineCount &&
        doc.lineCount > 0;

    if (isTrailingPureInsert && prev.startLine + prev.deleteCount === doc.lineCount - 1) {
        const lastLine = doc.lineCount - 1;
        prev.deleteCount += 1;
        prev.insertLines.push(doc.lineAt(lastLine).text, ...last.insertLines);
        edits.pop();
    }

    return edits;
}

function applyLineEdits(
    editBuilder: vscode.TextEditorEdit,
    doc: vscode.TextDocument,
    rawEdits: LineEdit[],
    eol: string
): void {
    const edits = normalizeEditsForDocument(doc, rawEdits);

    for (const edit of edits) {
        if (edit.deleteCount > 0 && edit.insertLines.length > 0) {
            const endLine = edit.startLine + edit.deleteCount - 1;
            const range = new vscode.Range(
                edit.startLine,
                0,
                endLine,
                doc.lineAt(endLine).text.length
            );
            editBuilder.replace(range, edit.insertLines.join(eol));
        } else if (edit.deleteCount > 0) {
            const endLine = edit.startLine + edit.deleteCount - 1;
            if (endLine < doc.lineCount - 1) {
                const range = new vscode.Range(edit.startLine, 0, endLine + 1, 0);
                editBuilder.delete(range);
            } else if (edit.startLine > 0) {
                const prevLine = edit.startLine - 1;
                const range = new vscode.Range(
                    prevLine,
                    doc.lineAt(prevLine).text.length,
                    endLine,
                    doc.lineAt(endLine).text.length
                );
                editBuilder.delete(range);
            } else {
                const range = new vscode.Range(0, 0, endLine, doc.lineAt(endLine).text.length);
                editBuilder.delete(range);
            }
        } else if (edit.insertLines.length > 0) {
            if (edit.startLine < doc.lineCount) {
                editBuilder.insert(
                    new vscode.Position(edit.startLine, 0),
                    edit.insertLines.join(eol) + eol
                );
            } else {
                const lastLine = doc.lineCount - 1;
                editBuilder.insert(
                    new vscode.Position(lastLine, doc.lineAt(lastLine).text.length),
                    eol + edit.insertLines.join(eol)
                );
            }
        }
    }
}

export function activate(context: vscode.ExtensionContext) {
    const output = vscode.window.createOutputChannel('LLM Diff Applier');
    const sessions = new Map<string, ReviewSession>();

    const provider: vscode.TextDocumentContentProvider = {
        provideTextDocumentContent(uri: vscode.Uri): string {
            return sessions.get(uri.toString())?.originalText ?? '';
        }
    };

    const updateActiveDiffContext = () => {
        const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
        let canDiscard = false;
        if (
            activeTab?.input instanceof vscode.TabInputTextDiff &&
            activeTab.input.original.scheme === ORIGINAL_SCHEME
        ) {
            const session = sessions.get(activeTab.input.original.toString());
            canDiscard = Boolean(session && !session.isSaved);
        }
        void vscode.commands.executeCommand('setContext', 'llmDiff.isActiveDiff', canDiscard);
    };

    const tabChangeListener = vscode.window.tabGroups.onDidChangeTabs((event) => {
        for (const tab of event.closed) {
            if (
                tab.input instanceof vscode.TabInputTextDiff &&
                tab.input.original.scheme === ORIGINAL_SCHEME
            ) {
                sessions.delete(tab.input.original.toString());
            }
        }
        updateActiveDiffContext();
    });

    const groupChangeListener = vscode.window.tabGroups.onDidChangeTabGroups(() => {
        updateActiveDiffContext();
    });

    const saveListener = vscode.workspace.onDidSaveTextDocument((savedDoc) => {
        const savedKey = savedDoc.uri.toString();
        let changed = false;
        for (const session of sessions.values()) {
            if (!session.isSaved && session.fileUri.toString() === savedKey) {
                session.isSaved = true;
                changed = true;
            }
        }
        if (changed) {
            updateActiveDiffContext();
        }
    });

    const applyAndReview = async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || IGNORED_SCHEMES.has(editor.document.uri.scheme)) {
            vscode.window.showWarningMessage(
                "Open and select the file you want to patch first. The Output and preview panes can't be patched."
            );
            return;
        }

        const clipText = await vscode.env.clipboard.readText();
        if (!clipText.trim()) {
            vscode.window.showWarningMessage('The clipboard is empty.');
            return;
        }

        const doc = editor.document;
        const sections = parseLlmDiff(clipText);
        const selection = selectHunksForDocument(sections, doc);
        if (selection.errorMessage) {
            if (selection.detectedFiles && selection.detectedFiles.length > 0) {
                output.appendLine(
                    `[${new Date().toLocaleTimeString()}] Multi-file diff did not match ${doc.fileName}:`
                );
                for (const filePath of selection.detectedFiles) {
                    output.appendLine(`  - ${filePath}`);
                }
                output.show(true);
            }
            vscode.window.showErrorMessage(selection.errorMessage);
            return;
        }
        const hunks = selection.hunks;
        if (hunks.length === 0) {
            vscode.window.showErrorMessage("The clipboard doesn't contain any valid diff hunks.");
            return;
        }

        const originalText = doc.getText();
        const originalLines = Array.from({ length: doc.lineCount }, (_, i) => doc.lineAt(i).text);
        const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
        const enableContextSimilarity = vscode.workspace
            .getConfiguration('llmDiff', doc.uri)
            .get<boolean>('enableContextSimilarityMatch', true);
        const result = applyHunks(originalLines, hunks, enableContextSimilarity);

        if (selection.multiFile && selection.matchedFilePath) {
            output.appendLine(
                `[${new Date().toLocaleTimeString()}] Multi-file diff detected: applied only ${selection.matchedFilePath} (skipped ${selection.skippedFileCount} other file(s)).`
            );
        }

        if (result.failedHeaders.length > 0) {
            output.appendLine(`[${new Date().toLocaleTimeString()}] Unmatched hunks in ${doc.fileName}:`);
            for (const h of result.failedHeaders) {
                output.appendLine(`  - ${h}`);
            }
            output.show(true);
        }

        if (result.fallbackNotes.length > 0) {
            output.appendLine(
                `[${new Date().toLocaleTimeString()}] Fallback matches in ${doc.fileName}:`
            );
            for (const note of result.fallbackNotes) {
                const indentDetail =
                    note.indentStatus === 'adjusted'
                        ? '; adjusted added-line indentation'
                        : note.indentStatus === 'unadjusted'
                          ? '; indentation differed (check added lines)'
                          : '';
                output.appendLine(`  - ${note.header} (matched via ${note.matchKind}${indentDetail})`);
            }
        }

        if (result.applied === 0) {
            vscode.window.showErrorMessage(
                `Couldn't match any hunks (0 of ${result.total}). Check the LLM Diff Applier output for details.`
            );
            return;
        }

        const wasDirty = doc.isDirty;
        let originalMtime: number | undefined;
        if (!wasDirty && !doc.isUntitled) {
            try {
                originalMtime = (await vscode.workspace.fs.stat(doc.uri)).mtime;
            } catch {
                originalMtime = undefined;
            }
        }

        // Store a read-only snapshot of the original text for the left pane.
        const originalUri = vscode.Uri.from({
            scheme: ORIGINAL_SCHEME,
            path: doc.uri.path,
            query: String(Date.now())
        });
        sessions.set(originalUri.toString(), {
            fileUri: doc.uri,
            originalText,
            wasDirty,
            originalMtime,
            isSaved: false
        });

        // Apply only the changed line ranges to preserve editor state and untouched EOLs.
        const edited =
            result.edits.length === 0
                ? true
                : await editor.edit((editBuilder) => {
                      applyLineEdits(editBuilder, doc, result.edits, eol);
                  });
        if (!edited) {
            sessions.delete(originalUri.toString());
            vscode.window.showErrorMessage("Couldn't update the active editor buffer.");
            return;
        }

        const title = `${path.basename(doc.fileName)} (LLM Diff: ${result.applied}/${result.total} applied)`;
        await vscode.commands.executeCommand('vscode.diff', originalUri, doc.uri, title);
        updateActiveDiffContext();

        const unadjustedIndentCount = result.fallbackNotes.filter(
            (n) => n.indentStatus === 'unadjusted'
        ).length;
        const adjustedIndentCount = result.fallbackNotes.filter(
            (n) => n.indentStatus === 'adjusted'
        ).length;

        if (result.failedHeaders.length > 0) {
            vscode.window.showWarningMessage(
                `Applied ${result.applied} of ${result.total} hunks (${result.failedHeaders.length} unmatched; see Output for details).`
            );
        } else if (unadjustedIndentCount > 0) {
            vscode.window.showWarningMessage(
                `Applied ${result.applied} of ${result.total} hunks, but ${unadjustedIndentCount} matched with inconsistent indentation—review added lines carefully (see Output for details).`
            );
        } else if (selection.multiFile && selection.matchedFilePath) {
            const extra =
                result.fallbackNotes.length > 0
                    ? ` ${result.fallbackNotes.length} used fallback matching (see Output).`
                    : '';
            vscode.window.showInformationMessage(
                `Multi-file diff detected: applied only hunks for ${selection.matchedFilePath} (skipped ${selection.skippedFileCount} other file(s)).${extra}`
            );
        } else if (adjustedIndentCount > 0) {
            vscode.window.showInformationMessage(
                `Applied ${result.applied} of ${result.total} hunks (adjusted added-line indentation on ${adjustedIndentCount} hunk(s); see Output for details).`
            );
        } else if (result.fallbackNotes.length > 0) {
            vscode.window.showInformationMessage(
                `Applied ${result.applied} of ${result.total} hunks (${result.fallbackNotes.length} matched via whitespace/similarity fallback; see Output for details).`
            );
        }
    };

    const discardAll = async () => {
        const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
        if (
            !(activeTab?.input instanceof vscode.TabInputTextDiff) ||
            activeTab.input.original.scheme !== ORIGINAL_SCHEME
        ) {
            return;
        }

        const key = activeTab.input.original.toString();
        const session = sessions.get(key);
        if (!session) {
            await vscode.window.tabGroups.close(activeTab);
            return;
        }
        if (session.isSaved) {
            return;
        }

        const fileDoc = await vscode.workspace.openTextDocument(session.fileUri);
        let canRevertFromDisk = false;
        if (!session.wasDirty && !fileDoc.isUntitled && session.originalMtime !== undefined) {
            try {
                const stat = await vscode.workspace.fs.stat(session.fileUri);
                canRevertFromDisk = stat.mtime === session.originalMtime;
            } catch {
                canRevertFromDisk = false;
            }
        }

        sessions.delete(key);

        if (canRevertFromDisk) {
            await vscode.window.showTextDocument(fileDoc);
            await vscode.commands.executeCommand('workbench.action.files.revert');
            await vscode.window.tabGroups.close(activeTab);
            return;
        }

        const fullRange = new vscode.Range(
            fileDoc.positionAt(0),
            fileDoc.positionAt(fileDoc.getText().length)
        );
        const wsEdit = new vscode.WorkspaceEdit();
        wsEdit.replace(session.fileUri, fullRange, session.originalText);
        await vscode.workspace.applyEdit(wsEdit);

        await vscode.window.tabGroups.close(activeTab);
        await vscode.window.showTextDocument(fileDoc);
    };

    context.subscriptions.push(
        output,
        tabChangeListener,
        groupChangeListener,
        saveListener,
        vscode.workspace.registerTextDocumentContentProvider(ORIGINAL_SCHEME, provider),
        vscode.commands.registerCommand('llmDiff.applyAndReview', applyAndReview),
        vscode.commands.registerCommand('llmDiff.discardAll', discardAll)
    );
}

export function deactivate() {}
