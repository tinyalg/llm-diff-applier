# Change Log

All notable changes to **LLM Diff Applier** are documented in this file.

## [0.2.0]

### Added
- **Context similarity matching:** Tolerates minor edits and collapsed whitespace in surrounding context lines when any deleted (`-`) lines match and the target location is unambiguous, while preserving your local context lines verbatim instead of overwriting them with LLM output.
- **`llmDiff.enableContextSimilarityMatch` setting:** Enabled by default; disable to restrict fallback matching to whitespace differences only.

### Improved
- **Indentation alignment on fallback matches:** Automatically aligns added (`+`) line indentation when a hunk matches via whitespace or similarity fallback with a consistent indentation offset or scale (such as 2-space vs. 4-space or spaces vs. tabs), and warns when indentation differs inconsistently.
- **Minimal in-place edits:** Updates only changed line ranges instead of replacing the entire document buffer, preserving code folding, breakpoints, and untouched line endings.
- **Multi-file diff guard:** Keeps patching strictly single-file—if a multi-file diff is copied, other files are ignored and only the section matching the active file is applied (or patching stops with an error if no file matches unambiguously).

### Fixed
- **Lines starting with `--- ` or `+++ ` inside hunks:** File header markers are no longer stripped mid-hunk, preventing legitimate diff lines (such as `-- ` comments or `++ ` expressions) from being dropped.
- **Ambiguous match safety:** Duplicate match locations in exact and whitespace-normalized searches are now skipped instead of silently patching the first hit.

## [0.1.1]

- Documentation and Marketplace listing updates (no functional changes).

## [0.1.0]

- Initial release.
