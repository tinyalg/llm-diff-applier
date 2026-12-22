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
 *    file (with whitespace fallback).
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
    oldLines: string[];
    newLines: string[];
}

interface PatchResult {
    patchedText: string;
    applied: number;
    total: number;
    failedHeaders: string[];
}

interface ReviewSession {
    fileUri: vscode.Uri;
    originalText: string;
    wasDirty: boolean;
    originalMtime?: number;
    isSaved: boolean;
}

const ORIGINAL_SCHEME = 'llm-diff-original';
const IGNORED_SCHEMES = new Set([ORIGINAL_SCHEME, 'output', 'debug', 'vscode-terminal', 'walkThrough']);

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

/**
 * Parses unified-style LLM diffs into hunks, ignoring @@ line numbers
 * and splitting on standalone "..." lines that LLMs often insert.
 */
function parseLlmDiff(raw: string): Hunk[] {
    const lines = stripOuterCodeFence(raw);
    const hunks: Hunk[] = [];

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
            const oldLines: string[] = [];
            const newLines: string[] = [];
            for (const op of currentOps) {
                if (op.kind === 'ctx') {
                    oldLines.push(op.text);
                    newLines.push(op.text);
                } else if (op.kind === 'del') {
                    oldLines.push(op.text);
                } else {
                    newLines.push(op.text);
                }
            }
            hunks.push({ header: currentHeader, oldLines, newLines });
        }
        currentHeader = null;
        currentOps = [];
    };

    for (const line of lines) {
        if (
            line.startsWith('diff --git ') ||
            line.startsWith('index ') ||
            line.startsWith('--- ') ||
            line.startsWith('+++ ')
        ) {
            continue;
        }

        if (line.startsWith('@@')) {
            flush();
            baseHeader = line.trim();
            subIndex = 0;
            currentHeader = baseHeader;
            continue;
        }

        if (line === '...') {
            flush();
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

    flush();
    return hunks;
}

function findHunkIndex(
    docLines: string[],
    oldLines: string[],
    startFrom: number,
    normalize: (s: string) => string
): number {
    if (oldLines.length === 0 || oldLines.length > docLines.length) {
        return -1;
    }

    const target = oldLines.map(normalize);
    const maxStart = docLines.length - target.length;

    const matchesAt = (idx: number): boolean => {
        for (let j = 0; j < target.length; j++) {
            if (normalize(docLines[idx + j]) !== target[j]) {
                return false;
            }
        }
        return true;
    };

    for (let i = Math.max(0, startFrom); i <= maxStart; i++) {
        if (matchesAt(i)) {
            return i;
        }
    }
    for (let i = 0; i < Math.min(startFrom, maxStart + 1); i++) {
        if (matchesAt(i)) {
            return i;
        }
    }
    return -1;
}

function applyHunks(originalText: string, eol: string, hunks: Hunk[]): PatchResult {
    const docLines = originalText.split(/\r?\n/);
    let cursor = 0;
    let applied = 0;
    const failedHeaders: string[] = [];

    for (const hunk of hunks) {
        if (hunk.oldLines.length === 0) {
            failedHeaders.push(`${hunk.header} (no context lines)`);
            continue;
        }

        let matchIdx = findHunkIndex(docLines, hunk.oldLines, cursor, (s) => s);
        if (matchIdx === -1) {
            matchIdx = findHunkIndex(docLines, hunk.oldLines, cursor, (s) => s.trimEnd());
        }
        if (matchIdx === -1) {
            matchIdx = findHunkIndex(docLines, hunk.oldLines, cursor, (s) => s.trim());
        }

        if (matchIdx === -1) {
            failedHeaders.push(hunk.header);
            continue;
        }

        docLines.splice(matchIdx, hunk.oldLines.length, ...hunk.newLines);
        cursor = matchIdx + hunk.newLines.length;
        applied++;
    }

    return {
        patchedText: docLines.join(eol),
        applied,
        total: hunks.length,
        failedHeaders
    };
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

        const hunks = parseLlmDiff(clipText);
        if (hunks.length === 0) {
            vscode.window.showErrorMessage("The clipboard doesn't contain any valid diff hunks.");
            return;
        }

        const doc = editor.document;
        const originalText = doc.getText();
        const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
        const result = applyHunks(originalText, eol, hunks);

        if (result.failedHeaders.length > 0) {
            output.appendLine(`[${new Date().toLocaleTimeString()}] Unmatched hunks in ${doc.fileName}:`);
            for (const h of result.failedHeaders) {
                output.appendLine(`  - ${h}`);
            }
            output.show(true);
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

        // Apply the patched text to the unsaved editor buffer in the right pane.
        const fullRange = new vscode.Range(
            doc.positionAt(0),
            doc.positionAt(originalText.length)
        );
        const edited = await editor.edit((editBuilder) => {
            editBuilder.replace(fullRange, result.patchedText);
        });
        if (!edited) {
            sessions.delete(originalUri.toString());
            vscode.window.showErrorMessage("Couldn't update the active editor buffer.");
            return;
        }

        const title = `${path.basename(doc.fileName)} (LLM Diff: ${result.applied} of ${result.total})`;
        await vscode.commands.executeCommand('vscode.diff', originalUri, doc.uri, title);
        updateActiveDiffContext();

        if (result.failedHeaders.length > 0) {
            vscode.window.showWarningMessage(
                `Applied ${result.applied} of ${result.total} hunks (${result.failedHeaders.length} unmatched; see Output for details).`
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
