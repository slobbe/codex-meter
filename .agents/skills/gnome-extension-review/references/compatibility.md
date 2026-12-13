# GJS and Shell compatibility

Use the versions declared in `metadata.json`, not the locally installed version. Check [migration guides](https://gjs.guide/extensions/) and [updates and breakage](https://gjs.guide/extensions/overview/updates-and-breakage.html) for relevant changes.

## Process boundaries

Trace imports from each entry point through shared modules. Check for Gtk, Gdk, or Adw in Shell and St, Clutter, Meta, or Shell in preferences. Account for conditional imports and the actual packaged code. Consult the [extension architecture](https://gjs.guide/extensions/overview/architecture.html).

## API evidence

- For introspected libraries, verify signatures, nullable values, signal parameters, and ownership in the [GJS API reference](https://gjs-docs.gnome.org/). Check the relevant library version.
- For Shell internals, inspect the matching tag or branch in [GNOME Shell source](https://gitlab.gnome.org/GNOME/gnome-shell). Cite the source revision. Missing public documentation does not establish a missing API.
- Check GObject registration, Gio async completion and errors, GVariant types, GSettings keys, and text conversion against actual callers and schemas.
- For each suspected incompatibility, identify affected declared versions and any existing fallback. Do not require support outside the declared range.

## Maintainability

Use the [GJS guides](https://gjs.guide/guides/gjs/) and [style guide](https://gjs.guide/guides/gjs/style-guide.html) as guidance. Check whether wrappers, ignored exceptions, fallback checks, duplication, or shared state obscure ownership or hide failures. Report the consequence, not the pattern. Prefer a local fix over a new abstraction.
