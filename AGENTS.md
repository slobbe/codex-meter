# Codex Meter

GNOME Shell extension written in JavaScript ES modules for GJS.
Runtime code lives in `src/`, tests in `test/`, and translations in `po/`.

## Development

- Keep changes focused. Avoid unrelated refactors and unnecessary dependencies.
- Follow existing code conventions and maintain JSDoc types.
- Add or update tests when behavior changes.
- Never log credentials, tokens, or authentication file contents.

## GNOME Shell

- Follow the [GJS guidelines](https://gjs.guide/guides/gjs/), [extension review guidelines](https://gjs.guide/extensions/review-guidelines/review-guidelines.html), and [GNOME HIG](https://developer.gnome.org/hig/).
- Use the [GNOME extension review skill](.agents/skills/gnome-extension-review/SKILL.md) when reviewing the extension or preparing it for publication.
- Support all GNOME Shell versions listed in `src/metadata.json`.
- Use GJS APIs and `gi://` imports. Do not use Node.js or browser APIs in runtime code.
- Keep Shell (St/Clutter) and preferences (GTK/Adwaita) separate.
- Never block the Shell main loop. Use asynchronous, cancellable I/O.
- Acquire resources in `enable()` and release them in `disable()`. Prevent late callbacks from accessing disabled state.

## Localization

- Use gettext for user-facing strings.
- When strings change, run `make update-pot` and update all translation catalogs in `po/`.
- Follow the terminology, tone, and style of each existing translation. Use consistent terms for the same concepts.
- Preserve placeholders and formatting. Avoid unrelated translation changes.

## Validation

- Run `make check` after code changes.
- Run `make check-preferences` for preferences changes.
- Report verification results, skipped checks, and any manual GNOME Shell testing still needed.

## Changelog

- Compare current behavior with the latest release tag. Document only user-visible changes. Omit intermediate development fixes.
- Keep entries concise, with one bullet per change. Describe what changed, not how it was implemented.
- Use conventional release-note wording consistent with existing entries.
- Use `## [Unreleased] vX.Y.Z` for pending changes and `## vX.Y.Z (YYYY-MM-DD)` for releases.
- Order groups as `Added`, `Changed`, `Removed`, `Fixed`. Omit empty groups.
