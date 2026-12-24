import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    LineEdit,
    applyHunks,
    collapseWhitespace,
    diceSimilarity,
    findHunkIndex,
    inferIndentTransform,
    normalizeEditsForLines,
    parseLlmDiff,
    pathMatchScore,
    selectHunksForDocument,
    stripOuterCodeFence
} from '../src/diffEngine';

/**
 * Simulates VS Code TextDocument + TextEditorEdit range application.
 * Verifies that computed ranges never overlap and preserves untouched EOLs.
 */
function applyLineEditsToText(
    originalText: string,
    rawEdits: LineEdit[],
    defaultEol: string = '\n'
): string {
    const lineStarts: number[] = [0];
    const lineEnds: number[] = [];
    const lines: string[] = [];

    let pos = 0;
    while (pos < originalText.length) {
        const crIdx = originalText.indexOf('\r', pos);
        const lfIdx = originalText.indexOf('\n', pos);
        let nlIdx = -1;
        let nlLen = 0;

        if (crIdx !== -1 && (lfIdx === -1 || crIdx < lfIdx)) {
            nlIdx = crIdx;
            nlLen = originalText[crIdx + 1] === '\n' ? 2 : 1;
        } else if (lfIdx !== -1) {
            nlIdx = lfIdx;
            nlLen = 1;
        }

        if (nlIdx === -1) {
            lines.push(originalText.slice(pos));
            lineEnds.push(originalText.length);
            pos = originalText.length;
        } else {
            lines.push(originalText.slice(pos, nlIdx));
            lineEnds.push(nlIdx);
            pos = nlIdx + nlLen;
            lineStarts.push(pos);
        }
    }
    if (lines.length < lineStarts.length) {
        lines.push('');
        lineEnds.push(originalText.length);
    }

    const edits = normalizeEditsForLines(lines, rawEdits);
    const ops: { start: number; end: number; text: string }[] = [];

    for (const edit of edits) {
        if (edit.deleteCount > 0 && edit.insertLines.length > 0) {
            const endLine = edit.startLine + edit.deleteCount - 1;
            ops.push({
                start: lineStarts[edit.startLine],
                end: lineEnds[endLine],
                text: edit.insertLines.join(defaultEol)
            });
        } else if (edit.deleteCount > 0) {
            const endLine = edit.startLine + edit.deleteCount - 1;
            if (endLine < lines.length - 1) {
                ops.push({
                    start: lineStarts[edit.startLine],
                    end: lineStarts[endLine + 1],
                    text: ''
                });
            } else if (edit.startLine > 0) {
                const prevLine = edit.startLine - 1;
                ops.push({
                    start: lineEnds[prevLine],
                    end: lineEnds[endLine],
                    text: ''
                });
            } else {
                ops.push({
                    start: 0,
                    end: lineEnds[endLine],
                    text: ''
                });
            }
        } else if (edit.insertLines.length > 0) {
            if (edit.startLine < lines.length) {
                const offset = lineStarts[edit.startLine];
                ops.push({
                    start: offset,
                    end: offset,
                    text: edit.insertLines.join(defaultEol) + defaultEol
                });
            } else {
                const lastLine = lines.length - 1;
                const offset = lineEnds[lastLine];
                ops.push({
                    start: offset,
                    end: offset,
                    text: defaultEol + edit.insertLines.join(defaultEol)
                });
            }
        }
    }

    for (let i = 1; i < ops.length; i++) {
        assert.ok(
            ops[i - 1].end <= ops[i].start,
            `Overlapping edit ranges detected: [${ops[i - 1].start}, ${ops[i - 1].end}] and [${ops[i].start}, ${ops[i].end}]`
        );
    }

    let result = originalText;
    for (let i = ops.length - 1; i >= 0; i--) {
        const op = ops[i];
        result = result.slice(0, op.start) + op.text + result.slice(op.end);
    }
    return result;
}

function patchText(
    originalText: string,
    diffText: string,
    options: {
        fileName?: string;
        isUntitled?: boolean;
        enableSimilarity?: boolean;
        eol?: string;
        platform?: NodeJS.Platform;
    } = {}
) {
    const eol = options.eol ?? '\n';
    const sections = parseLlmDiff(diffText);
    const selection = selectHunksForDocument(
        sections,
        {
            fileName: options.fileName ?? '/workspace/src/example.ts',
            isUntitled: options.isUntitled ?? false
        },
        options.platform
    );
    if (selection.errorMessage) {
        return { selection, result: null, outputText: originalText };
    }
    const originalLines = originalText.split(/\r?\n/);
    const result = applyHunks(
        originalLines,
        selection.hunks,
        options.enableSimilarity ?? true
    );
    const outputText = applyLineEditsToText(originalText, result.edits, eol);
    return { selection, result, outputText };
}

describe('stripOuterCodeFence & parseLlmDiff', () => {
    it('strips only the outermost diff fence while keeping inner Markdown code fences intact', () => {
        const raw = [
            '',
            '```diff',
            '@@ docs @@',
            ' Example usage:',
            ' ```ts',
            '-const mode = "old";',
            '+const mode = "new";',
            ' ```',
            '```',
            ''
        ].join('\n');

        const stripped = stripOuterCodeFence(raw);
        assert.equal(stripped[0], '@@ docs @@');
        assert.equal(stripped[2], ' ```ts');
        assert.equal(stripped[stripped.length - 1], ' ```');

        const original = [
            'Example usage:',
            '```ts',
            'const mode = "old";',
            '```'
        ].join('\n');

        const { result, outputText } = patchText(original, raw);
        assert.ok(result);
        assert.equal(result.applied, 1);
        assert.equal(
            outputText,
            ['Example usage:', '```ts', 'const mode = "new";', '```'].join('\n')
        );
    });

    it('handles loose LLM quirks: non-numeric @@ headers, "..." splits, stripped blank spaces, and no-newline markers', () => {
        const original = [
            'export function clamp(value: number, min: number, max: number): number {',
            '    return Math.min(Math.max(value, min), max);',
            '}',
            '',
            'export function formatBytes(bytes: number): string {',
            '    if (bytes < 1024) {',
            '        return `${bytes} B`;',
            '    }',
            '    const kb = bytes / 1024;',
            '    return `${kb.toFixed(1)} KB`;',
            '}'
        ].join('\n');

        const diff = [
            '@@ clamp @@',
            ' export function clamp(value: number, min: number, max: number): number {',
            '+    if (min > max) {',
            "+        throw new RangeError('min must be <= max');",
            '+    }',
            '     return Math.min(Math.max(value, min), max);',
            ' }',
            '...',
            ' export function formatBytes(bytes: number): string {',
            '     if (bytes < 1024) {',
            '         return `${bytes} B`;',
            '     }',
            '-    const kb = bytes / 1024;',
            '-    return `${kb.toFixed(1)} KB`;',
            '+    const kib = bytes / 1024;',
            '+    return `${kib.toFixed(2)} KiB`;',
            ' }',
            '\\ No newline at end of file'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.total, 2);
        assert.equal(result.applied, 2);
        assert.equal(result.failedHeaders.length, 0);
        assert.ok(outputText.includes("throw new RangeError('min must be <= max');"));
        assert.ok(outputText.includes('const kib = bytes / 1024;'));
        assert.ok(!outputText.includes('const kb = bytes / 1024;'));
    });

    it('preserves diff lines starting with --- or +++ or index inside active hunks (SQL/Markdown/C-like)', () => {
        const original = [
            '-- old sql comment',
            'SELECT id, name',
            'FROM users',
            'WHERE active = 1;',
            'index = 0;'
        ].join('\n');

        const diff = [
            '@@ query @@',
            '--- old sql comment',
            '+-- updated sql comment',
            ' SELECT id, name',
            ' FROM users',
            ' WHERE active = 1;',
            ' index = 0;',
            '+++ count;'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 1);
        assert.equal(
            outputText,
            [
                '-- updated sql comment',
                'SELECT id, name',
                'FROM users',
                'WHERE active = 1;',
                'index = 0;',
                '++ count;'
            ].join('\n')
        );
    });

    it('preserves deleted CLI flags (-- flag) and Markdown list items inside hunks', () => {
        const original = [
            'Options:',
            '-- verbose',
            '- old item',
            '- keep item'
        ].join('\n');

        const diff = [
            '@@ options @@',
            ' Options:',
            '--- verbose',
            '+-- quiet',
            '-- old item',
            '+- new item',
            ' - keep item'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 1);
        assert.equal(
            outputText,
            ['Options:', '-- quiet', '- new item', '- keep item'].join('\n')
        );
    });
    it('keeps consecutive --- and +++ lines inside an active hunk when they are not file headers', () => {
        const original = [
            'function step() {',
            '-- oldComment',
            '    return true;',
            '}'
        ].join('\n');

        const diff = [
            '@@ consecutive markers @@',
            ' function step() {',
            '--- oldComment',
            '+++ newCounter;',
            '     return true;',
            ' }'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 1);
        assert.equal(
            outputText,
            ['function step() {', '++ newCounter;', '    return true;', '}'].join('\n')
        );
    });
});

describe('selectHunksForDocument (multi-file diff guard)', () => {
    const multiFileDiff = [
        'diff --git a/src/a/index.ts b/src/a/index.ts',
        'index 1111111..2222222 100644',
        '--- a/src/a/index.ts',
        '+++ b/src/a/index.ts',
        '@@ -1,3 +1,3 @@',
        ' export const name = "a";',
        '-export const version = 1;',
        '+export const version = 2;',
        ' export const ready = true;',
        'diff --git a/src/b/index.ts b/src/b/index.ts',
        'index 3333333..4444444 100644',
        '--- a/src/b/index.ts',
        '+++ b/src/b/index.ts',
        '@@ -1,3 +1,3 @@',
        ' export const name = "b";',
        '-export const version = 1;',
        '+export const version = 99;',
        ' export const ready = true;'
    ].join('\n');

    it('extracts only the section matching the active file path when a multi-file diff is pasted', () => {
        const originalB = [
            'export const name = "b";',
            'export const version = 1;',
            'export const ready = true;'
        ].join('\n');

        const { selection, result, outputText } = patchText(originalB, multiFileDiff, {
            fileName: '/repo/src/b/index.ts',
            platform: 'linux'
        });

        assert.equal(selection.multiFile, true);
        assert.equal(selection.matchedFilePath, 'src/b/index.ts');
        assert.equal(selection.skippedFileCount, 1);
        assert.ok(result);
        assert.equal(result.applied, 1);
        assert.ok(outputText.includes('export const version = 99;'));
    });

    it('matches Windows paths case-insensitively with backslashes', () => {
        assert.equal(
            pathMatchScore('C:\\Repo\\Src\\B\\Index.ts', 'src/b/index.ts', 'win32'),
            3
        );

        const sections = parseLlmDiff(multiFileDiff);
        const selection = selectHunksForDocument(
            sections,
            { fileName: 'C:\\Repo\\Src\\A\\Index.ts', isUntitled: false },
            'win32'
        );
        assert.equal(selection.errorMessage, undefined);
        assert.equal(selection.matchedFilePath, 'src/a/index.ts');
        assert.equal(selection.hunks.length, 1);
    });

    it('rejects a multi-file diff when no section matches the active file', () => {
        const sections = parseLlmDiff(multiFileDiff);
        const selection = selectHunksForDocument(
            sections,
            { fileName: '/repo/src/c/other.ts', isUntitled: false },
            'linux'
        );
        assert.equal(selection.hunks.length, 0);
        assert.ok(selection.errorMessage);
        assert.deepEqual(selection.detectedFiles, ['src/a/index.ts', 'src/b/index.ts']);
    });

    it('rejects a multi-file diff for an untitled editor, but still allows single-file diffs', () => {
        const multiSections = parseLlmDiff(multiFileDiff);
        const multiSel = selectHunksForDocument(
            multiSections,
            { fileName: 'Untitled-1', isUntitled: true },
            'linux'
        );
        assert.ok(multiSel.errorMessage);
        assert.equal(multiSel.hunks.length, 0);

        const singleDiff = [
            '--- a/different-name.ts',
            '+++ b/different-name.ts',
            '@@ -1,2 +1,2 @@',
            '-const x = 1;',
            '+const x = 2;',
            ' export { x };'
        ].join('\n');
        const singleSections = parseLlmDiff(singleDiff);
        const singleSel = selectHunksForDocument(
            singleSections,
            { fileName: 'Untitled-1', isUntitled: true },
            'linux'
        );
        assert.equal(singleSel.errorMessage, undefined);
        assert.equal(singleSel.multiFile, false);
        assert.equal(singleSel.hunks.length, 1);
    });
});

describe('ambiguity detection in exact, whitespace, and similarity searches', () => {
    it('skips ambiguous exact matches when duplicate short contexts exist', () => {
        const original = [
            'function first(x: number) {',
            '    if (x < 0) {',
            '        return null;',
            '    }',
            '    return x;',
            '}',
            '',
            'function second(y: number) {',
            '    if (y < 0) {',
            '        return null;',
            '    }',
            '    return y;',
            '}'
        ].join('\n');

        const diff = [
            '@@ duplicate return @@',
            '-        return null;',
            '+        return 0;',
            '     }'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 0);
        assert.deepEqual(result.failedHeaders, ['@@ duplicate return @@ (ambiguous match)']);
        assert.equal(outputText, original);
    });

    it('stops immediately on ambiguous whitespace-normalized match instead of falling back to similarity', () => {
        const original = [
            '    const a = 1;',
            '    return a;',
            '',
            '        const a = 1;',
            '        return a;'
        ].join('\n');

        const diff = [
            '@@ indent-ambiguous @@',
            '  const a = 1;',
            '-  return a;',
            '+  return a + 1;'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 0);
        assert.deepEqual(result.failedHeaders, ['@@ indent-ambiguous @@ (ambiguous match)']);
        assert.equal(outputText, original);
    });

    it('skips ambiguous context-similarity matches when top two candidates are too close', () => {
        const original = [
            'const status = fetchUserProfile(userId, options);',
            'const target = computeValue();',
            'console.log(status);',
            '',
            'const status = fetchUserProfile(userId, config);',
            'const target = computeValue();',
            'console.log(status);'
        ].join('\n');

        const diff = [
            '@@ close similarity @@',
            ' const status = fetchUserProfile(userId, params);',
            '-const target = computeValue();',
            '+const target = computeNextValue();',
            ' console.log(status);'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 0);
        assert.deepEqual(result.failedHeaders, [
            '@@ close similarity @@ (ambiguous similarity match)'
        ]);
        assert.equal(outputText, original);
    });

    it('uses cursor progression so a later hunk matches uniquely after an earlier anchor advances cursor', () => {
        const original = [
            '// section 1',
            'const label = "first";',
            'return label;',
            '',
            '// section 2',
            'const label = "second";',
            'return label;'
        ].join('\n');

        const diff = [
            '@@ first @@',
            ' // section 1',
            '-const label = "first";',
            '+const label = "FIRST";',
            ' return label;',
            '@@ second @@',
            '-return label;',
            '+return label.trim();'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 2);
        assert.equal(
            outputText,
            [
                '// section 1',
                'const label = "FIRST";',
                'return label;',
                '',
                '// section 2',
                'const label = "second";',
                'return label.trim();'
            ].join('\n')
        );
    });

    it('findHunkIndex reports ambiguous directly when two matches exist in the forward range', () => {
        const lines = ['alpha', 'beta', 'gamma', 'alpha', 'beta'];
        const res = findHunkIndex(lines, ['alpha', 'beta'], 0, collapseWhitespace);
        assert.deepEqual(res, { index: -1, ambiguous: true });
    });
});

describe('indentation adjustment on fallback matches', () => {
    it('adds a constant indentation prefix when LLM outputs a Python block with shallower indentation', () => {
        const original = [
            'class Processor:',
            '    def run(self, items):',
            '        for item in items:',
            '            if item.valid:',
            '                process(item)',
            '        return True'
        ].join('\n');

        const diff = [
            '@@ process @@',
            ' for item in items:',
            '     if item.valid:',
            '+        log(item)',
            '         process(item)',
            ' return True'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 1);
        assert.equal(result.fallbackNotes.length, 1);
        assert.equal(result.fallbackNotes[0].matchKind, 'trim');
        assert.equal(result.fallbackNotes[0].indentStatus, 'adjusted');
        assert.equal(
            outputText,
            [
                'class Processor:',
                '    def run(self, items):',
                '        for item in items:',
                '            if item.valid:',
                '                log(item)',
                '                process(item)',
                '        return True'
            ].join('\n')
        );
    });

    it('removes a constant indentation prefix when LLM outputs deeper indentation than the document', () => {
        const original = [
            'if (ok) {',
            '  run();',
            '}'
        ].join('\n');

        const diff = [
            '@@ dedent @@',
            '     if (ok) {',
            '+      prepare();',
            '       run();',
            '     }'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 1);
        assert.equal(result.fallbackNotes[0].indentStatus, 'adjusted');
        assert.equal(outputText, ['if (ok) {', '  prepare();', '  run();', '}'].join('\n'));
    });

    it('scales 2-space LLM indentation to 4-space document indentation consistently', () => {
        const original = [
            'services:',
            '    web:',
            '        image: nginx:1.25',
            '        restart: always'
        ].join('\n');

        const diff = [
            '@@ yaml scale @@',
            ' services:',
            '   web:',
            '     image: nginx:1.25',
            '+    ports:',
            '+      - "80:80"',
            '     restart: always'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 1);
        assert.equal(result.fallbackNotes[0].indentStatus, 'adjusted');
        assert.equal(
            outputText,
            [
                'services:',
                '    web:',
                '        image: nginx:1.25',
                '        ports:',
                '            - "80:80"',
                '        restart: always'
            ].join('\n')
        );
    });

    it('converts space indentation to tab indentation when the document uses tabs', () => {
        const original = [
            'func main() {',
            '\tif ready {',
            '\t\tstart()',
            '\t}',
            '}'
        ].join('\n');

        const diff = [
            '@@ go tabs @@',
            ' func main() {',
            '   if ready {',
            '+    init()',
            '     start()',
            '   }',
            ' }'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 1);
        assert.equal(result.fallbackNotes[0].indentStatus, 'adjusted');
        assert.equal(
            outputText,
            [
                'func main() {',
                '\tif ready {',
                '\t\tinit()',
                '\t\tstart()',
                '\t}',
                '}'
            ].join('\n')
        );
    });

    it('marks indentation as unadjusted and does not guess when indentation differences are inconsistent', () => {
        const docLines = [
            '  lineOne();',
            '       lineTwo();',
            '  lineThree();'
        ];
        const ops = [
            { kind: 'ctx' as const, text: '    lineOne();' },
            { kind: 'ctx' as const, text: '     lineTwo();' },
            { kind: 'add' as const, text: '   inserted();' },
            { kind: 'ctx' as const, text: '    lineThree();' }
        ];

        const transform = inferIndentTransform(docLines, 0, ops);
        assert.equal(transform.status, 'unadjusted');
        assert.equal(transform.apply('   inserted();'), '   inserted();');
    });
});

describe('minimal line-range edits & document boundary cases', () => {
    it('preserves untouched CRLF/LF mixed line endings by editing only changed lines', () => {
        const original = 'line1\r\nline2\nline3\r\nline4\nline5';
        const diff = [
            '@@ middle @@',
            ' line2',
            '-line3',
            '+line3-updated',
            ' line4'
        ].join('\n');

        const { result, outputText } = patchText(original, diff, { eol: '\n' });
        assert.ok(result);
        assert.equal(result.edits.length, 1);
        assert.deepEqual(result.edits[0], {
            startLine: 2,
            deleteCount: 1,
            insertLines: ['line3-updated']
        });
        assert.equal(outputText, 'line1\r\nline2\nline3-updated\r\nline4\nline5');
    });

    it('handles overlapping context between adjacent hunks without producing overlapping edits', () => {
        const original = ['a', 'b', 'c', 'd', 'e', 'f'].join('\n');
        const diff = [
            '@@ hunk 1 @@',
            ' a',
            '-b',
            '+B',
            ' c',
            ' d',
            '@@ hunk 2 @@',
            ' c',
            ' d',
            '-e',
            '+E',
            ' f'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 2);
        assert.deepEqual(result.edits, [
            { startLine: 1, deleteCount: 1, insertLines: ['B'] },
            { startLine: 4, deleteCount: 1, insertLines: ['E'] }
        ]);
        assert.equal(outputText, ['a', 'B', 'c', 'd', 'E', 'f'].join('\n'));
    });

    it('handles insertion at start of file, pure deletion at end of file, and pure insertion after last line', () => {
        const original = ['first', 'middle', 'last'].join('\n');

        const startInsert = patchText(
            original,
            ['@@ top @@', '+header', ' first', ' middle'].join('\n')
        );
        assert.equal(startInsert.outputText, ['header', 'first', 'middle', 'last'].join('\n'));

        const endDelete = patchText(
            original,
            ['@@ tail del @@', ' middle', '-last'].join('\n')
        );
        assert.equal(endDelete.outputText, ['first', 'middle'].join('\n'));

        const endInsert = patchText(
            original,
            ['@@ tail add @@', ' middle', ' last', '+footer'].join('\n')
        );
        assert.equal(endInsert.outputText, ['first', 'middle', 'last', 'footer'].join('\n'));
    });

    it('merges adjacent edit + trailing pure delete/insert via normalizeEditsForLines without range overlap', () => {
        const original = ['l0', 'l1', 'l2', 'l3'].join('\n');

        // Edit l1 (line 1) and delete l3 (line 3), leaving l2 (line 2) as bridge line.
        const diffDel = [
            '@@ near-tail delete @@',
            ' l0',
            '-l1',
            '+L1',
            ' l2',
            '-l3'
        ].join('\n');
        const resDel = patchText(original, diffDel);
        assert.ok(resDel.result);
        assert.equal(resDel.outputText, ['l0', 'L1', 'l2'].join('\n'));

        // Edit l2 (line 2) and append l4 after l3 (line 3).
        const diffIns = [
            '@@ near-tail insert @@',
            ' l1',
            '-l2',
            '+L2',
            ' l3',
            '+l4'
        ].join('\n');
        const resIns = patchText(original, diffIns);
        assert.ok(resIns.result);
        assert.equal(resIns.outputText, ['l0', 'l1', 'L2', 'l3', 'l4'].join('\n'));
    });
});

describe('prose, Japanese text, and large files', () => {
    // Public-domain excerpt from Alice's Adventures in Wonderland (Lewis Carroll, 1865)
    const aliceExcerpt = [
        'ALICE was beginning to get very tired of sitting by her sister on the bank,',
        'and of having nothing to do: once or twice she had peeped into the book her',
        'sister was reading, but it had no pictures or conversations in it, "and what',
        'is the use of a book," thought Alice, "without pictures or conversations?"',
        '',
        'So she was considering in her own mind whether the pleasure of making a',
        'daisy-chain would be worth the trouble of getting up and picking the daisies,',
        'when suddenly a White Rabbit with pink eyes ran close by her.'
    ].join('\n');

    it('applies patches to English prose via context similarity while keeping original context wording', () => {
        const diff = [
            '@@ opening @@',
            ' Alice was beginning to get very tired of sitting by her sister on the riverbank,',
            '-and of having nothing to do: once or twice she had peeped into the book her',
            '+and of having nothing at all to do: once or twice she had glanced into the book her',
            ' sister was reading, but it had no pictures or conversations in it, "and what'
        ].join('\n');

        const { result, outputText } = patchText(aliceExcerpt, diff);
        assert.ok(result);
        assert.equal(result.applied, 1);
        assert.equal(result.fallbackNotes.length, 1);
        assert.equal(result.fallbackNotes[0].matchKind, 'similarity');
        // Original context line ("on the bank,") must be preserved verbatim.
        assert.ok(outputText.startsWith('ALICE was beginning to get very tired of sitting by her sister on the bank,'));
        assert.ok(outputText.includes('glanced into the book her'));
    });

    it('matches Japanese documentation text with exact and bigram-similarity fallback', () => {
        const jpDoc = [
            '# 使い方',
            '',
            'この拡張機能はクリップボードから差分を読み込みます。',
            '変更は未保存バッファにのみ適用されます。',
            '問題なければそのまま保存してください。'
        ].join('\n');

        const diff = [
            '@@ usage @@',
            ' この拡張機能はクリップボードからdiffを読み込みます。',
            '-変更は未保存バッファにのみ適用されます。',
            '+変更は未保存バッファにのみ適用され、Diffビューで確認できます。',
            ' 問題なければそのまま保存してください。'
        ].join('\n');

        assert.ok(
            diceSimilarity(
                'この拡張機能はクリップボードから差分を読み込みます。',
                'この拡張機能はクリップボードからdiffを読み込みます。'
            ) >= 0.75
        );

        const { result, outputText } = patchText(jpDoc, diff);
        assert.ok(result);
        assert.equal(result.applied, 1);
        assert.equal(result.fallbackNotes[0].matchKind, 'similarity');
        assert.ok(outputText.includes('クリップボードから差分を読み込みます。'));
        assert.ok(outputText.includes('Diffビューで確認できます。'));
    });

    it('efficiently applies multiple hunks to a 3,000-line file with only 3 minimal LineEdits', () => {
        const totalLines = 3000;
        const lines = Array.from({ length: totalLines }, (_, i) => `export const item_${i} = ${i};`);
        const original = lines.join('\n');

        const diff = [
            '@@ top @@',
            ' export const item_0 = 0;',
            '-export const item_1 = 1;',
            '+export const item_1 = 100;',
            ' export const item_2 = 2;',
            '@@ middle @@',
            ' export const item_1499 = 1499;',
            '-export const item_1500 = 1500;',
            '+export const item_1500 = 150000;',
            ' export const item_1501 = 1501;',
            '@@ bottom @@',
            ' export const item_2998 = 2998;',
            '-export const item_2999 = 2999;',
            '+export const item_2999 = 299900;'
        ].join('\n');

        const { result, outputText } = patchText(original, diff);
        assert.ok(result);
        assert.equal(result.applied, 3);
        assert.equal(result.edits.length, 3);

        const outLines = outputText.split('\n');
        assert.equal(outLines.length, totalLines);
        assert.equal(outLines[1], 'export const item_1 = 100;');
        assert.equal(outLines[1500], 'export const item_1500 = 150000;');
        assert.equal(outLines[2999], 'export const item_2999 = 299900;');
    });
});
