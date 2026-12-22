# LLM Diff Applier

Apply line-number-agnostic `diff` blocks from large language models (LLMs), such as ChatGPT, Claude, and Gemini, directly from the clipboard into an unsaved buffer and review every change in the Visual Studio Code (VS Code) Diff view.

No API keys, no network requests, and no sidebar clutter—just one keyboard shortcut to bridge web chat interfaces and your editor.

## Why not `git apply` or standard `patch`?

LLMs are good at quoting surrounding lines, but they often miscount line numbers. Standard patch tools routinely reject LLM-generated diffs for these reasons:

- Fabricated or missing hunk line numbers (for example, `@@ -42,7 +42,6 @@` or `@@ Section title @@`)
- Standalone `...` lines inserted mid-hunk to skip unchanged code
- Stripped leading spaces on blank context lines when copied from browser chat interfaces
- Outer Markdown code fences (```` ```diff ```` or ````` ````diff `````) wrapping the output

**LLM Diff Applier** takes a minimal approach: it ignores `@@` line numbers, matches each hunk by its surrounding lines, and relies on the built-in VS Code Diff view for everything else. No complex patch engine—just a small, predictable tool that works surprisingly well in everyday use.

## Workflow

1. Copy a `diff` block from your LLM chat.
2. Open the file you want to patch in VS Code and select **Command+Option+V** on macOS (**Ctrl+Alt+V** on Windows and Linux), or run **LLM Diff: Apply and Review from Clipboard** from the Command Palette.
3. Review the changes in the side-by-side Diff view:
   - **Left pane:** Read-only snapshot of your file before patching.
   - **Right pane:** Your file with hunks applied as unsaved changes.
4. Finish your review:
   - Select the built-in **Revert Block** (`→`) arrows in the center margin to reject individual hunks, or edit the file in the right pane.
   - Select **Command+S** (macOS) or **Ctrl+S** (Windows and Linux) to save and finish. The discard button hides automatically after you save.
   - Select **Discard All LLM Changes and Close** (`↺`) on the editor title bar to revert all changes if you change your mind before saving.

## Tips for reliable diffs

Capable coding or reasoning models generally produce the cleanest diffs. Smaller models sometimes paraphrase or re-indent surrounding lines, which can prevent context matching. For more consistent results, include guidance like this in your request:

- Ask for a unified `diff` code block with two or three unchanged context lines before and after each edit.
- Tell the model to copy surrounding lines verbatim without summarizing or changing indentation.

For example, add "Output changes as a unified diff with three unchanged context lines around each edit, keeping context lines exact." to your request.

## Commands and keyboard shortcuts

| Command | Default shortcut | Description |
| --- | --- | --- |
| **LLM Diff: Apply and Review from Clipboard** | **Command+Option+V** (macOS)<br>**Ctrl+Alt+V** (Windows and Linux) | Applies diff hunks from the clipboard to the active editor and opens the Diff view. |
| **Discard All LLM Changes and Close** | Editor title bar (`↺`) | Restores the pre-patch state, clears the dirty indicator if the file was previously saved, and closes the Diff tab. |

## What this extension doesn't do

- **No LLM or API integration:** Makes zero network calls and collects no telemetry. Everything runs offline using the contents of the clipboard.
- **No silent file changes:** Keeps changes in an unsaved editor buffer until you save the file.
- **No patching across multiple files:** Patches only the active file in your editor so behavior stays predictable.

## License

Released under **The 3-Clause BSD License**.
