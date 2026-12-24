# LLM Diff Applier

Ask any web-chat LLM (such as ChatGPT, Claude, or Gemini) for only the changes as a `diff`, press one keyboard shortcut, and review the result in the Visual Studio Code (VS Code) Diff view.

No waiting for slow full-file rewrites, no hunting for where snippets go, and no API keys or sidebar clutter—just your clipboard and an unsaved buffer.

![VS Code Diff view showing applied LLM hunks, block revert arrows, and the discard button on the editor title bar](images/diff-review.png)

## Built for "LLM-style" diffs, not strict patches

Asking an LLM for a diff is much faster than regenerating an entire file, but reading raw `+` and `-` lines in a chat window is tedious—and `git apply` or `patch` often rejects the output anyway.

LLMs routinely output loose, unified-style diffs that break strict patch parsers:

- Missing or miscounted hunk headers (such as `@@ clamp @@` or `@@ -42,7 +42,6 @@`)
- Standalone `...` lines inserted mid-hunk to skip unchanged code
- Blank context lines with leading spaces stripped by browser chat UIs
- Outer Markdown code fences (```` ```diff ````) copied along with the block
- Minor whitespace differences or slight edits in surrounding context lines

**LLM Diff Applier** intentionally accepts these quirks. It ignores `@@` line numbers, locates each change by its surrounding lines (preserving your local context lines as-is), and hands review off to the built-in VS Code Diff view.

## Quick start

1. Ask your LLM for a diff (for example, add "Output only the changes as a unified diff with three unchanged context lines."), then copy a `diff` block from your LLM chat like this:
   ```diff
   @@ clamp @@
    export function clamp(value: number, min: number, max: number): number {
   +    if (min > max) {
   +        throw new RangeError('min must be <= max');
   +    }
        return Math.min(Math.max(value, min), max);
    }
   ...
    export function formatBytes(bytes: number): string {
        if (bytes < 1024) {
            return `${bytes} B`;
        }
   -    const kb = bytes / 1024;
   -    return `${kb.toFixed(1)} KB`;
   +    const kib = bytes / 1024;
   +    return `${kib.toFixed(2)} KiB`;
    }
   ```
2. Open the file you want to patch in VS Code (`example.ts` in the preceding screenshot) and press **Command+Option+V** on macOS (**Ctrl+Alt+V** on Windows and Linux), or run **LLM Diff: Apply and Review from Clipboard** from the Command Palette.
3. Review the changes in the side-by-side Diff view:
   - **Left pane:** Read-only snapshot of your file before patching.
   - **Right pane:** Your file with hunks applied as unsaved changes.
4. Finish your review:
   - Select the built-in **Revert Block** (`→`) arrows in the center margin to reject individual hunks, or edit the file in the right pane.
   - Press **Command+S** (macOS) or **Ctrl+S** (Windows and Linux) to save and finish. The discard button hides automatically after you save.
   - Select **Discard All LLM Changes and Close** (`↺`) on the editor title bar to revert all changes if you change your mind before saving.

## Tips for reliable diffs

Capable coding or reasoning models generally produce the cleanest diffs. Although minor edits and indentation shifts in surrounding lines are tolerated, heavy rewriting or altered deleted (`-`) lines can still prevent matching. For more consistent results:

- Ask for a unified `diff` code block with two or three unchanged context lines before and after each edit.
- Tell the model to copy surrounding lines verbatim without summarizing or changing indentation.

## Commands and keyboard shortcuts

| Command | Default shortcut | Description |
| --- | --- | --- |
| **LLM Diff: Apply and Review from Clipboard** | **Command+Option+V** (macOS)<br>**Ctrl+Alt+V** (Windows and Linux) | Applies diff hunks from the clipboard to the active editor and opens the Diff view. |
| **Discard All LLM Changes and Close** | Editor title bar (`↺`) | Restores the pre-patch state, clears the dirty indicator if the file was previously saved, and closes the Diff tab. |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `llmDiff.enableContextSimilarityMatch` | `true` | Falls back to matching surrounding context lines by string similarity when any deleted (`-`) lines match and the match location is unambiguous. Turn off (`false`) for whitespace-only context matching. |

## What this extension doesn't do

- **No LLM or API integration:** Makes zero network calls and collects no telemetry. Everything runs offline using the contents of the clipboard.
- **No silent file changes:** Keeps changes in an unsaved editor buffer until you save the file.
- **No patching across multiple files:** Patches only the active file in your editor so behavior stays predictable. If you copy a multi-file diff, other files are ignored and only the section matching the active file is applied.

## License

Released under **The 3-Clause BSD License**.
