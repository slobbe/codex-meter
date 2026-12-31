# Codex Meter

Codex Meter is a GNOME Shell extension written in JavaScript ES modules for GJS.

## Project constraints

- Never log credentials, tokens, or authentication file contents.
- Follow the GNOME extension review rule [No excessive logging](https://gjs.guide/extensions/review-guidelines/review-guidelines.html#no-excessive-logging) (Shexli `EGO-A-004`). Keep routine operations silent, gate debug output, and rate-limit repeated warnings and errors.
- Runtime code in `src/` must support every Shell version in `src/metadata.json`. Use GJS and `gi://` imports, not Node.js or browser APIs. Keep Shell (St/Clutter) separate from preferences (GTK/Adwaita).
- Keep the Shell main loop responsive with asynchronous, cancellable I/O. Acquire extension resources in `enable()` and release them in `disable()`. Late callbacks must not access disabled state.
- Follow the [GNOME and GJS guidelines](CONTRIBUTING.md#code-guidelines). Only the user may invoke [gnome-review](.agents/skills/gnome-review/SKILL.md).

## Deliverables and acceptance criteria

Apply only the criteria relevant to the task. Report check results and any manual testing still needed.

- **Code:** Keep JSDoc types accurate. Cover changed behavior with tests in `test/`. Run `make check`.
- **Preferences:** Also run `make check-preferences`.
- **Shell UI:** Verify the changed interaction and appearance in GNOME Shell. Automated checks alone do not verify the UI.
- **User-facing strings:** Use gettext. Run `make update-pot` and update all catalogs in `po/`. Preserve each language’s terminology, tone, formatting, and placeholders. Verify with `make check-translations` (included in `make check`).
- **Documentation:** Check claims, paths, and commands against the repository.
- **Changelog:** Include only user-visible differences from the latest release tag, one per bullet. Use `## [Unreleased] vX.Y.Z` or `## vX.Y.Z (YYYY-MM-DD)`. Include nonempty groups in this order: `Added`, `Changed`, `Removed`, `Fixed`.
