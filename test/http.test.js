import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { CodexError } from "../src/codex/error.js";

const httpUrl = new URL("../src/io/http.js", import.meta.url).href;
const filesUrl = new URL("../src/io/files.js", import.meta.url).href;
const pathsUrl = new URL("../src/io/paths.js", import.meta.url).href;
const stubUrl = `data:text/javascript,${encodeURIComponent(`
    export const Gio = {
        IOErrorEnum: { CANCELLED: 19 },
        FileQueryInfoFlags: { NOFOLLOW_SYMLINKS: 1 },
        Cancellable: class {
            handlers = new Set();
            error = null;
            cancelling = false;

            connect(handler) {
                if (this.error) {
                    handler();
                    return 0;
                }
                this.handlers.add(handler);
                return handler;
            }

            disconnect(handler) {
                if (this.cancelling) throw new Error('Cancellable.disconnect would deadlock');
                this.handlers.delete(handler);
            }

            cancel() {
                if (this.error) return;
                this.error = new GLib.Error('Cancelled');
                this.cancelling = true;
                for (const handler of this.handlers) handler();
                this.cancelling = false;
            }

            set_error_if_cancelled() {
                if (this.error) throw this.error;
            }
        },
    };
    export const GLib = {
        PRIORITY_DEFAULT: 0,
        SOURCE_REMOVE: false,
        build_filenamev: parts => parts.join('/'),
        get_user_cache_dir: () => '/cache',
        get_user_state_dir: () => '/state',
        Error: class extends Error {
            constructor(message, domain = Gio.IOErrorEnum, code = Gio.IOErrorEnum.CANCELLED) {
                super(message);
                this.domain = domain;
                this.code = code;
            }
            matches(domain, code) { return this.domain === domain && this.code === code; }
        },
        Bytes: class {},
    };
    export const GObject = {
        signal_handler_disconnect(object, handler) {
            if (!object.handlers.delete(handler)) throw new Error('Unknown signal handler');
        },
    };
    export const Soup = { Session: class {}, Message: {}, MessageFlags: { NO_REDIRECT: 2 } };
`)}`;
const giStubs = new Map(
    [
        ["gi://Gio", "Gio"],
        ["gi://GLib", "GLib"],
        ["gi://GObject", "GObject"],
        ["gi://Soup", "Soup"],
    ].map(([specifier, name]) => [
        specifier,
        `data:text/javascript,${encodeURIComponent(`export { ${name} as default } from ${JSON.stringify(stubUrl)};`)}`,
    ]),
);
const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
        if ([httpUrl, filesUrl, pathsUrl].includes(context.parentURL)) {
            const url = giStubs.get(specifier);
            if (url) return { url, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});
let fetchJson;
let startHttpSession;
let stopHttpSession;
let Gio;
let GLib;
let Soup;
try {
    ({ fetchJson, startHttpSession, stopHttpSession } = await import(httpUrl));
    ({ Gio, GLib, Soup } = await import(stubUrl));
} finally {
    hooks.deregister();
}
const url = "https://example.com/usage";
const config = {
    messages: {
        networkUnavailable: "Network unavailable",
        responseTooLarge: "Response too large",
        unauthorized: "Unauthorized",
        refreshFailed: "Refresh failed",
        emptyResponse: "Empty response",
        malformedResponse: "Malformed response",
        unexpectedResponseFormat: "Unexpected response format",
    },
};

const MAX_RESPONSE_BYTES = 1024 * 1024;

function withCallbackMethods(receiver, ...methods) {
    for (const method of methods) {
        const start = receiver[`${method}_async`];
        receiver[`${method}_async`] = function (...args) {
            const callback = args.pop();
            start.apply(this, args).then(
                (value) => callback(this, () => value),
                (error) =>
                    callback(this, () => {
                        throw error;
                    }),
            );
        };
        receiver[`${method}_finish`] = (finish) => finish();
    }
    return receiver;
}

function createStream({ text = '{"ok":true}', read, close } = {}) {
    const body = new TextEncoder().encode(text);
    return withCallbackMethods(
        {
            readArgs: [],
            closeArgs: [],
            bytesRead: 0,
            async read_bytes_async(count, ...args) {
                this.readArgs.push([count, ...args]);
                if (read) return read(count, ...args);
                const data = body.subarray(this.bytesRead, this.bytesRead + count);
                this.bytesRead += data.length;
                return { get_size: () => data.length, get_data: () => data };
            },
            async close_async(...args) {
                this.closeArgs.push(args);
                return close?.(...args);
            },
        },
        "read_bytes",
        "close",
    );
}

function createHttp({ status = 200, text, send, read, close, setup } = {}) {
    const sessions = [];
    const deadlines = new Map();
    let sourceId = 0;
    GLib.timeout_add = (priority, interval, callback) => {
        assert.equal(priority, GLib.PRIORITY_DEFAULT);
        assert.equal(interval, 15_000);
        deadlines.set(++sourceId, callback);
        return sourceId;
    };
    GLib.source_remove = (id) => assert.ok(deadlines.delete(id));
    const stream = createStream({ text, read, close });
    const message = {
        statusCode: status,
        flags: 0,
        add_flags(flags) {
            this.flags |= flags;
        },
        request_headers: { append() {} },
        set_request_body_from_bytes() {},
    };
    class Session {
        constructor() {
            this.abortCount = 0;
            sessions.push(this);
        }

        async send_async(...args) {
            stream.bytesRead = 0;
            this.sendArgs = args;
            return send ? send(...args) : stream;
        }

        abort() {
            this.abortCount++;
        }
    }
    withCallbackMethods(Session.prototype, "send");
    Soup.Session = Session;
    Soup.Message = { new: () => message };
    setup?.({ Soup, GLib, message });
    return { fetchJson, sessions, message, stream, deadlines };
}

test("cancelling a shared request leaves other requests and the session usable", async () => {
    let pendingTransfer;
    const { sessions, deadlines } = createHttp({
        send: (_message, _priority, transfer) => {
            if (!pendingTransfer) {
                pendingTransfer = transfer;
                const { promise, reject } = Promise.withResolvers();
                transfer.connect(() => reject(transfer.error));
                return promise;
            }
            return createStream();
        },
    });
    startHttpSession();
    try {
        const cancellable = new Gio.Cancellable();
        const cancelled = fetchJson(url, config, { cancellable });
        const other = fetchJson(url, config);
        cancellable.cancel();
        await assert.rejects(cancelled, (error) => error === pendingTransfer.error);
        assert.deepEqual(await other, { ok: true });
        assert.deepEqual(await fetchJson(url, config), { ok: true });
        assert.equal(sessions.length, 1);
        assert.equal(sessions[0].abortCount, 0);
        assert.equal(deadlines.size, 0);
    } finally {
        stopHttpSession();
    }
});

test("HTTP session shutdown aborts the pool and re-enable reuses one new session", async () => {
    const { sessions, deadlines } = createHttp();
    startHttpSession();
    const pending = fetchJson(url, config);
    stopHttpSession();
    assert.equal(sessions[0].abortCount, 1);
    await pending;
    assert.equal(deadlines.size, 0);
    startHttpSession();
    try {
        for (let index = 0; index < 3; index++) {
            assert.deepEqual(await fetchJson(url, config), { ok: true });
            assert.equal(sessions.length, 2);
            assert.equal(sessions[1].abortCount, 0);
            assert.equal(deadlines.size, 0);
        }
    } finally {
        stopHttpSession();
    }
    assert.equal(sessions[1].abortCount, 1);
});

test("fetchJson disables redirects and closes the request after parsing JSON", async () => {
    const { fetchJson, sessions, message, stream, deadlines } = createHttp();
    const cancellable = new Gio.Cancellable();
    const response = await fetchJson(url, config, {
        headers: { Authorization: "Bearer fake" },
        cancellable,
    });

    assert.equal(message.flags, Soup.MessageFlags.NO_REDIRECT);
    assert.deepEqual(stream.closeArgs, [[0, null]]);

    assert.equal(response.ok, true);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].timeout, 15);
    assert.equal(sessions[0].abortCount, 1);
    assert.equal(deadlines.size, 0);
    assert.equal(cancellable.handlers.size, 0);
});

test("fetchJson removes the deadline and handler as soon as the caller cancels", async () => {
    const { promise: pending, reject: rejectRequest } = Promise.withResolvers();
    const { fetchJson, sessions, deadlines } = createHttp({ send: () => pending });
    const cancellable = new Gio.Cancellable();
    const request = fetchJson(url, config, { cancellable });
    const transfer = sessions[0].sendArgs[2];

    assert.notEqual(transfer, cancellable);
    assert.equal(deadlines.size, 1);
    assert.equal(cancellable.handlers.size, 1);
    cancellable.cancel();
    assert.equal(deadlines.size, 0);
    assert.equal(cancellable.handlers.size, 0);
    assert.ok(transfer.error);
    assert.equal(sessions[0].abortCount, 0);

    rejectRequest(transfer.error);
    await assert.rejects(request, (error) => error === transfer.error);
    assert.equal(sessions[0].abortCount, 1);
    assert.equal(cancellable.handlers.size, 0);
});

test("fetchJson does not start an already cancelled transfer", async () => {
    const { fetchJson, sessions, deadlines } = createHttp();
    const cancellable = new Gio.Cancellable();
    cancellable.cancel();

    await assert.rejects(fetchJson(url, config, { cancellable }), (error) => {
        return error === cancellable.error;
    });
    assert.equal(sessions[0].sendArgs, undefined);
    assert.equal(sessions[0].abortCount, 1);
    assert.equal(deadlines.size, 0);
});

test("fetchJson handles cancellation during connect when no handler ID is returned", async () => {
    const { fetchJson, sessions, deadlines } = createHttp({
        send: (_message, _priority, transfer) => transfer.set_error_if_cancelled(),
    });
    const cancellable = new Gio.Cancellable();
    const connect = cancellable.connect;
    cancellable.connect = (handler) => {
        cancellable.cancel();
        return connect.call(cancellable, handler);
    };

    await assert.rejects(fetchJson(url, config, { cancellable }), (error) => {
        return error === sessions[0].sendArgs[2].error;
    });
    assert.equal(cancellable.handlers.size, 0);
    assert.equal(deadlines.size, 0);
    assert.equal(sessions[0].abortCount, 1);
});

test("fetchJson applies the original deadline even after the response makes progress", async () => {
    const { promise: reading, resolve: markReading } = Promise.withResolvers();
    let readCount = 0;
    const { fetchJson, sessions, stream, deadlines } = createHttp({
        read: (_count, _priority, transfer) => {
            if (++readCount === 1) {
                return { get_size: () => 1, get_data: () => new Uint8Array([123]) };
            }
            const { promise, reject } = Promise.withResolvers();
            transfer.connect(() => reject(transfer.error));
            markReading();
            return promise;
        },
        close: () => {
            throw new Error("Secondary close failure");
        },
    });
    const cancellable = new Gio.Cancellable();
    const request = fetchJson(url, config, { cancellable });
    const [deadline] = deadlines.entries();
    await Promise.race([
        reading,
        request.then(() => assert.fail("request completed before the pending body read")),
    ]);
    assert.equal(readCount, 2);
    assert.ok(deadline, "deadline was armed before reading the response");
    assert.deepEqual([...deadlines.entries()], [deadline]);

    const [id, expire] = deadline;
    assert.equal(expire(), GLib.SOURCE_REMOVE);
    deadlines.delete(id);
    await assert.rejects(request, {
        kind: "network",
        message: config.messages.networkUnavailable,
    });
    assert.equal(cancellable.error, null);
    assert.equal(cancellable.handlers.size, 0);
    assert.equal(sessions[0].abortCount, 1);
    assert.deepEqual(stream.closeArgs, [[0, null]]);
});

test("fetchJson reads at most one decoded byte beyond the limit", async () => {
    const { fetchJson, sessions, stream } = createHttp({
        text: "x".repeat(2 * MAX_RESPONSE_BYTES),
    });
    await assert.rejects(fetchJson(url, config), {
        kind: "malformed-response",
        message: config.messages.responseTooLarge,
    });
    assert.equal(stream.bytesRead, MAX_RESPONSE_BYTES + 1);
    assert.equal(stream.readArgs.at(-1)[0], 1);
    assert.equal(sessions[0].abortCount, 1);
    assert.deepEqual(stream.closeArgs, [[0, null]]);
});

test("fetchJson accepts exactly 1 MiB and decodes UTF-8 across chunks", async () => {
    // Split a multibyte character across the first chunk boundary.
    const text = `{"data":"${"x".repeat(64 * 1024 - 10)}é${"y".repeat(MAX_RESPONSE_BYTES - 64 * 1024 - 3)}"}`;
    const { fetchJson, stream } = createHttp({ text });
    assert.deepEqual(await fetchJson(url, config), JSON.parse(text));
    assert.equal(stream.bytesRead, MAX_RESPONSE_BYTES);
});

for (const { name, response, kind, messageKey, closesStream = true, bodyMustNotBeRead = false } of [
    {
        name: "network failure",
        response: { send: () => Promise.reject(new Error("Connection refused")) },
        kind: "network",
        messageKey: "networkUnavailable",
        closesStream: false,
    },
    {
        name: "unauthorized response",
        response: { status: 401, text: "Unauthorized" },
        kind: "unauthorized",
        messageKey: "unauthorized",
        bodyMustNotBeRead: true,
    },
    {
        name: "HTTP failure",
        response: { status: 503, text: "Unavailable" },
        kind: "network",
        messageKey: "refreshFailed",
        bodyMustNotBeRead: true,
    },
    {
        name: "oversized authentication failure",
        response: { status: 403, text: "SYNTHETIC_SECRET_MARKER".repeat(100_000) },
        kind: "unauthorized",
        messageKey: "unauthorized",
        bodyMustNotBeRead: true,
    },
    {
        name: "redirect response",
        response: { status: 307, text: "Redirect" },
        kind: "network",
        messageKey: "refreshFailed",
        bodyMustNotBeRead: true,
    },
    {
        name: "empty response",
        response: { text: "" },
        kind: "malformed-response",
        messageKey: "emptyResponse",
    },
    {
        name: "invalid JSON",
        response: { text: '{"marker":"SYNTHETIC_SECRET_MARKER",}' },
        kind: "malformed-response",
        messageKey: "malformedResponse",
    },
    {
        name: "unexpected JSON shape",
        response: { text: "[]" },
        kind: "malformed-response",
        messageKey: "unexpectedResponseFormat",
    },
]) {
    test(`fetchJson aborts after ${name} without changing the response error`, async () => {
        const { fetchJson, sessions, stream, deadlines } = createHttp(response);

        await assert.rejects(fetchJson(url, config), (error) => {
            assert.ok(error instanceof CodexError);
            assert.equal(error.kind, kind);
            assert.equal(error.message, config.messages[messageKey]);
            assert.ok(!JSON.stringify(error).includes("SYNTHETIC_SECRET_MARKER"));
            if (response.status !== undefined) {
                assert.ok(error.technicalMessage.includes(`HTTP ${response.status}`));
                assert.ok(!error.technicalMessage.includes(response.text));
            }
            return true;
        });
        assert.equal(sessions[0].abortCount, 1);
        if (bodyMustNotBeRead) assert.equal(stream.bytesRead, 0);
        assert.deepEqual(stream.closeArgs, closesStream ? [[0, null]] : []);
        assert.equal(deadlines.size, 0);
    });
}

for (const stage of ["message construction", "timeout setup", "headers", "request body"]) {
    test(`fetchJson aborts after ${stage} fails and preserves the original error`, async () => {
        const failure = new Error(`${stage} failed`);
        let failures = 0;
        const fail = () => {
            failures++;
            throw failure;
        };
        const { fetchJson, sessions, deadlines } = createHttp({
            setup: ({ Soup, message }) => {
                if (stage === "message construction") {
                    Soup.Message.new = fail;
                } else if (stage === "timeout setup") {
                    Object.defineProperty(Soup.Session.prototype, "timeout", { set: fail });
                } else if (stage === "headers") {
                    message.request_headers.append = fail;
                } else {
                    message.set_request_body_from_bytes = fail;
                }
            },
        });

        await assert.rejects(fetchJson(url, config, { body: "{}" }), (error) => error === failure);
        assert.equal(failures, 1);
        assert.equal(deadlines.size, 0);
        assert.equal(sessions[0].abortCount, 1);
        assert.equal(sessions[0].sendArgs, undefined);
    });
}
