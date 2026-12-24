# Changelog

All notable changes to **LLM Diff Applier** are documented in this file.

## [0.2.0]

### Added
- **Context similarity matching:** Tolerates minor edits and collapsed whitespace in surrounding context lines when any deleted (`-`) lines match and the match location is unambiguous. Local context lines are preserved verbatim instead of being overwritten with LLM output.
- **`llmDiff.enableContextSimilarityMatch` setting:** Turned on (`true`) by default. Set to `false` to restrict fallback matching to whitespace differences only.

### Improved
- **Indentation alignment on fallback matches:** Aligns added (`+`) line indentation automatically when a hunk matches via whitespace or similarity fallback with a consistent indentation offset or scale (such as 2-space and 4-space indentation, or spaces and tabs), and warns when indentation differs inconsistently.
- **Minimal in-place edits:** Updates only changed line ranges instead of replacing the entire document buffer, preserving code folding, breakpoints, and untouched line endings.
- **Multi-file diff guard:** Keeps patching strictly single-file. If you copy a multi-file diff, other files are ignored and only the section matching the active file is applied (or patching stops with an error if no file matches unambiguously).

### Fixed
- **Lines starting with `--- ` or `+++ ` inside hunks:** Preserves diff lines that look like file headers inside active hunks so legitimate additions or deletions (such as `-- ` comments or `++ ` expressions) aren't dropped.
- **Ambiguous match safety:** Skips duplicate match locations in exact and whitespace-normalized searches instead of silently patching the first match.

## [0.1.1]

- Updated README and Marketplace listing details (no functional changes).

## [0.1.0]

- Initial release.
