# Lifecycle and responsiveness

Trace import, construction, enable, operation, disable, and re-enable. Check preferences window lifetime separately. Consult the GJS guides on [memory management](https://gjs.guide/guides/gjs/memory-management.html) and [asynchronous programming](https://gjs.guide/guides/gjs/asynchronous-programming.html).

## Resource ownership

Track each resource during the review. Show the inventory only if it explains a finding.

| Resource | Acquired at | Owner | Released at | Can a callback still run? |
|---|---|---|---|---|

Include signals, timeout and idle sources, actors, widgets, settings, cancellables, Soup sessions, requests, file monitors, D-Bus registrations, subprocesses, injected methods, caches, and module-level references. Check that Shell modifications are restored.

Trace these cases when applicable:

- Enable, disable, then enable again. Look for duplicate handlers and stale state.
- Start work, disable, then complete the work. Check success, error, and cleanup paths.
- Start work, disable, enable again, then complete the old work. Can it update the new UI or clear the new request? An enabled flag alone cannot distinguish activations.
- Fail partway through initialization. Check resources acquired before the failure.
- Open preferences, change a setting, close, then reopen. Check external connections.

Before reporting a leak, verify emitter and receiver lifetimes, automatic disconnection, parent destruction, and one-shot source removal. A completed source differs from one still pending at disable. Cancellation can still result in a completion callback.

## Responsiveness

Trace synchronous I/O, expensive signal handlers, polling, overlapping requests, actor reconstruction, subprocess creation, logging, and unbounded caches. Establish the trigger, frequency, and cost. Distinguish Shell work from preferences work.

Check request timeouts, cancellation, failure handling, and retries. Recommend event-driven updates or caching only if a suitable mechanism exists and the benefit justifies the complexity.
