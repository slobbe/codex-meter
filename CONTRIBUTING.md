# Contributing

## Report a bug or suggest a change

[Open an issue](https://github.com/slobbe/codex-meter/issues).
For bugs, include your GNOME Shell version, extension version, and steps to reproduce the problem.
Never share authentication files or tokens.
Discuss large changes in an issue before you start work.

## Develop and test

You need Node.js, npm, Make, Bash, `jq`, GJS, GLib tools, and GNU Gettext.
For local installation, you also need GNOME Shell and `gnome-extensions`.
Generate the locales for translation tests.

From the repository root, run:

```sh
npm ci
make check
```

Run `make install` to install a local development build.
Enable Codex Meter with the Extensions app.
Log out and back in if changes do not appear.
Run `make help` for other commands.

## Code guidelines

- Follow [GJS best practices](https://gjs.guide/guides/gjs/) and the [extension review guidelines](https://gjs.guide/extensions/review-guidelines/review-guidelines.html).
- Follow the [GNOME Human Interface Guidelines](https://developer.gnome.org/hig/) for UI changes.
- Keep compatibility with GNOME Shell 45–51.
- Keep the Shell main loop responsive. Use asynchronous I/O.
- Release resources in `disable()`: disconnect signals, remove timers, and cancel pending operations.
- Keep Shell code (St/Clutter) separate from preferences code (GTK/Adwaita).

## Open a pull request

- Keep changes focused and follow the existing code style.
- Add or update tests when behavior changes.
- Test Shell UI changes manually. Include screenshots for visible changes.
- Describe the change, link any related issue, and state how you tested it.
- Run `make check`. Report any checks that you could not run.
