import { _ } from "../i18n.js";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import GObject from "gi://GObject";
import { CodexError } from "../codex/error.js";
import Soup from "gi://Soup";
import { isCancellationError } from "./files.js";
import { callAsync } from "./async.js";

const SOCKET_TIMEOUT_SECONDS = 15;
const TRANSFER_TIMEOUT_MS = 15_000;

const MAX_ERROR_BODY_LENGTH = 512;

const MAX_RESPONSE_BYTES = 1024 * 1024;

const READ_CHUNK_BYTES = 64 * 1024;

let sharedSession = null;

export function startHttpSession() {
    sharedSession ??= new Soup.Session();
}

export function stopHttpSession() {
    const session = sharedSession;
    sharedSession = null;
    session?.abort();
}

function formatErrorBody(text) {
    const normalized = text.trim().replace(/\s+/g, " ");
    if (normalized.length <= MAX_ERROR_BODY_LENGTH) {
        return normalized;
    }
    return `${normalized.slice(0, MAX_ERROR_BODY_LENGTH)}...`;
}

function parseApiResponse(text, url, config) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown JSON parse error";
        throw new CodexError(
            "malformed-response",
            _(config.messages.malformedResponse),
            `Failed to parse JSON response from ${url}: ${message}`,
        );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new CodexError(
            "malformed-response",
            _(config.messages.unexpectedResponseFormat),
            `Expected JSON object response from ${url}`,
        );
    }
    return parsed;
}

async function readResponse(stream, cancellable) {
    const chunks = [];
    let length = 0;
    // Soup applies its content decoder before returning this stream.
    while (true) {
        const count = Math.min(READ_CHUNK_BYTES, MAX_RESPONSE_BYTES - length + 1);
        const bytes = await callAsync(
            stream,
            "read_bytes",
            count,
            GLib.PRIORITY_DEFAULT,
            cancellable,
        );
        cancellable?.set_error_if_cancelled();
        const size = bytes.get_size();
        if (size === 0) break;
        length += size;
        if (length > MAX_RESPONSE_BYTES) return null;
        chunks.push(bytes.get_data());
    }
    const data = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.length;
    }
    return data;
}

export async function fetchJson(url, config, options = {}) {
    const session = sharedSession ?? new Soup.Session();
    const ownsSession = session !== sharedSession;
    const callerCancellable = options.cancellable;
    const cancellable = new Gio.Cancellable();
    let deadlineId = 0;
    let cancellationId = 0;
    let deadlineExpired = false;
    const removeDeadline = () => {
        if (deadlineId === 0) return;
        GLib.source_remove(deadlineId);
        deadlineId = 0;
    };
    let stream;
    let response;
    let bodyComplete = false;
    try {
        const message = Soup.Message.new(options.method ?? "GET", url);
        message.add_flags(Soup.MessageFlags.NO_REDIRECT);
        session.timeout = SOCKET_TIMEOUT_SECONDS;
        const headers = {
            Accept: "application/json",
            ...options.headers,
        };
        for (const [key, value] of Object.entries(headers)) {
            message.request_headers.append(key, value);
        }
        if (options.body !== undefined && options.body !== null) {
            const bytes = new GLib.Bytes(new TextEncoder().encode(options.body));
            message.set_request_body_from_bytes("application/json", bytes);
        }
        let data;
        try {
            callerCancellable?.set_error_if_cancelled();
            deadlineId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TRANSFER_TIMEOUT_MS, () => {
                deadlineId = 0;
                deadlineExpired = true;
                cancellable.cancel();
                return GLib.SOURCE_REMOVE;
            });
            if (callerCancellable) {
                cancellationId = callerCancellable.connect(() => {
                    // Gio.Cancellable.disconnect() would deadlock inside this callback.
                    if (cancellationId !== 0) {
                        GObject.signal_handler_disconnect(callerCancellable, cancellationId);
                        cancellationId = 0;
                    }
                    removeDeadline();
                    cancellable.cancel();
                });
            }
            stream = await callAsync(session, "send", message, GLib.PRIORITY_DEFAULT, cancellable);
            data = await readResponse(stream, cancellable);
            bodyComplete = data !== null;
        } catch (error) {
            if (!deadlineExpired && isCancellationError(error)) {
                throw error;
            }
            callerCancellable?.set_error_if_cancelled();
            const message = deadlineExpired
                ? "Total transfer deadline exceeded"
                : error instanceof Error
                  ? error.message
                  : String(error);
            throw new CodexError(
                "network",
                _(config.messages.networkUnavailable),
                `Request to ${url} failed while receiving a response: ${message}`,
            );
        }
        if (data === null) {
            throw new CodexError(
                "malformed-response",
                _(config.messages.responseTooLarge),
                `Response from ${url} exceeded ${MAX_RESPONSE_BYTES} bytes`,
            );
        }
        const text = new TextDecoder("utf-8").decode(data);
        if (message.statusCode < 200 || message.statusCode >= 300) {
            const errorBody = formatErrorBody(text);
            const technicalMessage = `Request to ${url} failed with HTTP ${message.statusCode}: ${errorBody}`;
            if (message.statusCode === 401 || message.statusCode === 403) {
                throw new CodexError(
                    "unauthorized",
                    _(config.messages.unauthorized),
                    technicalMessage,
                );
            }
            throw new CodexError("network", _(config.messages.refreshFailed), technicalMessage);
        }
        if (data.length === 0) {
            throw new CodexError(
                "malformed-response",
                _(config.messages.emptyResponse),
                `Received empty response body from ${url}`,
            );
        }
        response = parseApiResponse(text, url, config);
    } finally {
        removeDeadline();
        if (cancellationId !== 0) callerCancellable.disconnect(cancellationId);
        // Cancel only this transfer. Other requests can share the connection pool.
        if (!bodyComplete) cancellable.cancel();
        if (ownsSession) session.abort();
        if (stream) {
            try {
                await callAsync(stream, "close", GLib.PRIORITY_DEFAULT, null);
            } catch (_error) {
                // Cleanup must not replace the request result.
            }
        }
    }
    callerCancellable?.set_error_if_cancelled();
    return response;
}
