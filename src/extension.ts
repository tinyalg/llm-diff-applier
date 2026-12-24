/**
 * LLM Diff Applier
 *
 * Applies line-number-agnostic diff blocks from the clipboard to the active
 * editor and delegates diff rendering, hunk-level revert, editing, and saving
 * to the built-in VS Code Diff view.
 *
 * Workflow:
 * 1. Parse clipboard text into per-file diff sections and hunks (ignoring @@
 *    line numbers and splitting on standalone "..." lines). If multiple files
 *    are present, restrict patching to the section unambiguously matching the
 *    active editor.
 * 2. Locate each hunk by matching context and deleted (-) lines against the
 *    active file (exact, whitespace-normalized, and optional context-similarity
 *    fallback), skipping ambiguous matches, preserving local context lines, and
 *    adjusting added-line indentation when a fallback match has a consistent
 *    offset or scale.
 * 3. Store a read-only snapshot of the pre-patch text in memory for the left
 *    pane so earlier unsaved edits stay separate and the diff remains visible
 *    after you save.
 * 4. Apply only the minimal changed line ranges to the active editor buffer as
 *    unsaved changes in the right pane (preserving folding, breakpoints, and
 *    untouched line endings), and open the built-in Diff view (`vscode.diff`).
 * 5. Hide the discard button automatically after the file is saved, or restore
 *    the pre-patch state (reverting from disk if the file had no unsaved
 *    changes) when changes are discarded.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import {
    LineEdit,
    applyHunks,
    normalizeEditsForLines,
    parseLlmDiff,
    selectHunksForDocument
} from './diffEngine';

interface ReviewSession {
    fileUri: vscode.Uri;
    originalText: string;
    wasDirty: boolean;
    originalMtime?: number;
    isSaved: boolean;
}

const ORIGINAL_SCHEME = 'llm-diff-original';
const IGNORED_SCHEMES = new Set([ORIGINAL_SCHEME, 'output', 'debug', 'vscode-terminal', 'walkThrough']);

function applyLineEdits(
    editBuilder: vscode.TextEditorEdit,
    doc: vscode.TextDocument,
    originalLines: string[],
    rawEdits: LineEdit[],
    eol: string
): void {
    const edits = normalizeEditsForLines(originalLines, rawEdits);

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
                      applyLineEdits(editBuilder, doc, originalLines, result.edits, eol);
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
