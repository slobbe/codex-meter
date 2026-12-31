import GLib from "gi://GLib";

import { STATE_DIR } from "../../io/paths.js";
import { appendFile, isNotFoundError, readFileChunks, writeFile } from "../../io/files.js";

export const MAX_HISTORY_ENTRIES = 25_000;

export const MAX_HISTORY_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_HISTORY_ROW_BYTES = 2 * 1024 * 1024;
export const HISTORY_PATH = GLib.build_filenamev([STATE_DIR, "codex", "usage-history.jsonl"]);

const BATCH_ROWS = 512;

// The original alias remains on disk after recovery. Allow two full inputs
// with eight compact quotas per row, but also cap large IDs and optional fields.
export function historyBudget() {
    return { bytes: 16 * 1024 * 1024, quotas: 2 * MAX_HISTORY_ENTRIES * 8 };
}

async function yieldToShell(cancellable) {
    await new Promise((resolve) => {
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
    cancellable?.set_error_if_cancelled();
}

export async function readHistory(
    path = HISTORY_PATH,
    cancellable = null,
    repair = true,
    budget = historyBudget(),
) {
    const decoder = new TextDecoder("utf-8");
    const minTimestamp = Date.now() - MAX_HISTORY_AGE_MS;
    const entries = [];
    let needsRewrite = false;
    let partialRow;
    let partialLength = 0;
    let oversized = false;

    const addRow = (bytes) => {
        const text = decoder.decode(bytes).trim();
        if (!text) return;
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch (_error) {
            needsRewrite = true;
            return;
        }
        if (Array.isArray(parsed?.quotas)) {
            budget.quotas -= parsed.quotas.length;
            if (budget.quotas < 0) throw new RangeError("History exceeds quota limit");
        }
        let row;
        try {
            row = normalizeHistoryEntry(parsed);
        } catch (_error) {
            row = null;
        }
        const timestamp = row ? Date.parse(row.timestamp) : NaN;
        if (!(timestamp >= minTimestamp)) {
            needsRewrite = true;
            return;
        }
        entries.push({ row, timestamp });
        // Timestamps can be out of order after a clock change. Keep the newest rows, not the last bytes.
        if (entries.length >= 2 * MAX_HISTORY_ENTRIES) {
            trimHistory(entries);
            needsRewrite = true;
        }
    };

    try {
        await readFileChunks(
            path,
            (bytes) => {
                budget.bytes -= bytes.length;
                for (let offset = 0; offset < bytes.length;) {
                    const end = bytes.indexOf(0x0a, offset);
                    const part = bytes.subarray(offset, end === -1 ? bytes.length : end);
                    offset = end === -1 ? bytes.length : end + 1;
                    if (partialLength === 0 && !oversized && end !== -1) {
                        addRow(part);
                        continue;
                    }
                    if (!oversized) {
                        if (partialLength + part.length > MAX_HISTORY_ROW_BYTES) {
                            oversized = true;
                            needsRewrite = true;
                        } else {
                            // Keep bytes until the newline so a chunk boundary cannot split a UTF-8 character.
                            const required = partialLength + part.length;
                            if (!partialRow || required > partialRow.length) {
                                const capacity = Math.min(
                                    MAX_HISTORY_ROW_BYTES,
                                    Math.max(1024, required, (partialRow?.length ?? 0) * 2),
                                );
                                const grown = new Uint8Array(capacity);
                                if (partialLength > 0)
                                    grown.set(partialRow.subarray(0, partialLength));
                                partialRow = grown;
                            }
                            partialRow.set(part, partialLength);
                            partialLength += part.length;
                        }
                    }
                    if (end !== -1) {
                        if (!oversized) addRow(partialRow.subarray(0, partialLength));
                        partialLength = 0;
                        oversized = false;
                    }
                }
            },
            cancellable,
            budget.bytes,
        );
    } catch (error) {
        if (isNotFoundError(error.cause)) return [];
        throw error;
    }
    if (!oversized && partialLength > 0) {
        addRow(partialRow.subarray(0, partialLength));
        needsRewrite = true;
    }
    if (entries.length > MAX_HISTORY_ENTRIES) needsRewrite = true;
    trimHistory(entries);
    const history = entries.map(({ row }) => row);
    if (needsRewrite && repair) await writeHistoryRows(history, path, cancellable);
    cancellable?.set_error_if_cancelled();
    return history;
}

/**
 * Append one or more history rows without parsing or normalizing existing history.
 * Callers must pre-normalize rows and decide whether appending is appropriate.
 */
export async function appendHistoryRow(row, path = HISTORY_PATH, cancellable = null) {
    const rows = Array.isArray(row) ? row : [row];
    await appendFile(path, rows.map((entry) => JSON.stringify(entry)).join("\n"), cancellable);
}

export async function rewriteHistory(rows, path = HISTORY_PATH, cancellable = null) {
    const minTimestamp = Date.now() - MAX_HISTORY_AGE_MS;
    const entries = [];
    for (let i = 0; i < rows.length; i++) {
        if (i && i % BATCH_ROWS === 0) await yieldToShell(cancellable);
        const row = normalizeHistoryEntry(rows[i]);
        const timestamp = row ? Date.parse(row.timestamp) : NaN;
        if (timestamp >= minTimestamp) entries.push({ row, timestamp });
    }
    trimHistory(entries);
    await writeHistoryRows(
        entries.map(({ row }) => row),
        path,
        cancellable,
    );
}

/** Write already normalized and retained rows without rebuilding their quota objects. */
export async function writeHistoryRows(rows, path, cancellable) {
    const chunks = [];
    for (let i = 0; i < rows.length; i += BATCH_ROWS) {
        if (i) await yieldToShell(cancellable);
        const batch = rows.slice(i, i + BATCH_ROWS);
        chunks.push(batch.map((row) => JSON.stringify(row)).join("\n"));
    }
    // A newline also represents empty JSONL without a zero-length Gio write.
    await writeFile(path, chunks.join("\n") + "\n", cancellable);
}

function trimHistory(entries) {
    entries.sort((left, right) => left.timestamp - right.timestamp);
    if (entries.length > MAX_HISTORY_ENTRIES)
        entries.splice(0, entries.length - MAX_HISTORY_ENTRIES);
}

export function compareHistoryTimestamps(left, right) {
    return Date.parse(left.timestamp) - Date.parse(right.timestamp);
}

/** Merge sorted inputs. Return the original canonical array when no replacement is needed. */
export async function mergeHistory(previous, current, cancellable = null) {
    const rows = [];
    const seen = new Set();
    const canonical = [];
    const timeAt = (input, index) =>
        index < input.length ? Date.parse(input[index].timestamp) : Infinity;
    let i = 0;
    let j = 0;
    let previousTime = timeAt(previous, i);
    let currentTime = timeAt(current, j);
    while (i < previous.length || j < current.length) {
        if ((i + j) % BATCH_ROWS === 0 && i + j > 0) await yieldToShell(cancellable);
        const time = Math.min(previousTime, currentTime);
        const fromCurrent = time === currentTime;
        const row = fromCurrent ? current[j++] : previous[i++];
        if (fromCurrent) currentTime = timeAt(current, j);
        else previousTime = timeAt(previous, i);

        // Only equal timestamps can be duplicates. Check canonical rows first,
        // but emit them last so they win when the retention boundary splits a tie.
        const tied = time === currentTime || time === previousTime;
        if (!tied && !seen.size) {
            rows.push(row);
            continue;
        }
        const key = JSON.stringify(row);
        if (!seen.has(key)) {
            seen.add(key);
            if (fromCurrent) canonical.push(row);
            else rows.push(row);
        }
        if (!tied) {
            rows.push(...canonical);
            canonical.length = 0;
            seen.clear();
        }
    }
    const retained = rows.slice(-MAX_HISTORY_ENTRIES);
    if (
        retained.length === current.length &&
        retained.every((row, index) => row === current[index])
    )
        return current;
    return retained;
}

export function normalizeHistoryEntry(row) {
    if (!row || !isValidTimestamp(row.timestamp) || !Array.isArray(row.quotas)) {
        return null;
    }
    const quotas = row.quotas.map(normalizeHistoryQuota).filter((quota) => quota !== null);
    if (quotas.length === 0) return null;
    return {
        timestamp: row.timestamp,
        quotas,
    };
}

function normalizeHistoryQuota(quota) {
    const id = `${quota?.id ?? ""}`;
    const usedPercent = finiteOrNull(quota?.usedPercent);
    if (id.length === 0 || usedPercent == null) return null;
    return omitUndefined({
        id,
        usedPercent,
        used: finiteOrNull(quota?.used),
        limit: finiteOrNull(quota?.limit),
        remaining: finiteOrNull(quota?.remaining),
        resetAt: finiteOrNull(quota?.resetAt),
        limitReached: typeof quota?.limitReached === "boolean" ? quota.limitReached : undefined,
    });
}

function finiteOrNull(value) {
    if (value === null) return null;
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) {
        return undefined;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
}

function omitUndefined(value) {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function isValidTimestamp(value) {
    return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

export function hasSameQuotaValues(left, right) {
    if (left.quotas.length !== right.quotas.length) return false;
    const leftById = new Map(left.quotas.map((quota) => [quota.id, quota]));
    if (leftById.size !== left.quotas.length) return false;
    return right.quotas.every((rightQuota) => {
        const leftQuota = leftById.get(rightQuota.id);
        leftById.delete(rightQuota.id);
        return (
            leftQuota !== undefined &&
            leftQuota.usedPercent === rightQuota.usedPercent &&
            leftQuota.used === rightQuota.used &&
            leftQuota.limit === rightQuota.limit &&
            leftQuota.remaining === rightQuota.remaining &&
            leftQuota.resetAt === rightQuota.resetAt &&
            leftQuota.limitReached === rightQuota.limitReached
        );
    });
}
