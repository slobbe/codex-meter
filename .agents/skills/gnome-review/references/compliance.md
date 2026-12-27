# Submission, security, and packaging

Start with the current [EGO review guidelines](https://gjs.guide/extensions/review-guidelines/review-guidelines.html). Check all applicable sections, not only the topics below. Distinguish requirements from [extension best practices](https://gjs.guide/extensions/review-guidelines/best-practices.html). Follow the actual wording and exceptions.

## Submission checks

- Check import and construction side effects, enable/disable cleanup, session modes, and process isolation.
- Check UUID, metadata fields, Shell versions, GSettings schema IDs and paths, licensing, and attribution. Compare with the [extension anatomy](https://gjs.guide/extensions/overview/anatomy.html).
- Check restrictions on binaries, libraries, dependencies, scripts, privileged subprocesses, forbidden modules, and generated or minified JavaScript.
- Check telemetry, clipboard access, disclosures, and third-party data transfers against the current rules.

## Data handling

Trace sensitive data from its source to each destination. Inspect code and sanitized fixtures, not real authentication files. Never print tokens, credentials, authentication file contents, or sensitive response bodies, including in review evidence.

- Check what the extension reads, stores, retains after disable, and sends to remote services.
- Verify request destinations, redirect behavior, transport security, and certificate checks before claiming exposure.
- Check logs, exceptions, notifications, UI text, and archive entries for accidental disclosure.
- Trace untrusted text to markup and command execution. Verify escaping or argument handling at the destination.

## Distribution

Identify the candidate ZIP and the build that produced it. List entries before inspecting contents. Do not execute bundled code to inspect it.

Compare the archive root, metadata, runtime modules, schemas, translations, resources, and licensing files with the build inputs. Check for missing imports, unreadable generated code, development artifacts, secrets, and unnecessary dependencies. Inspect generated files if the build transforms source.

If the ZIP differs from the checkout, attribute each finding to the affected artifact. Do not use a local rebuild as evidence about a different submission ZIP.
