import Gio from "gi://Gio";
import GLib from "gi://GLib";
import { appendHistoryRow, MAX_HISTORY_ENTRIES, readHistory } from "../src/codex/usage/history.js";
import { readFile } from "../src/io/files.js";

const directory = GLib.dir_make_tmp("codex-meter-history-io-XXXXXX");
const path = GLib.build_filenamev([directory, "history.jsonl"]);
const file = Gio.File.new_for_path(path);
const first = { timestamp: new Date().toISOString(), quotas: [{ id: "séance", usedPercent: 12 }] };
const second = { ...first, quotas: [{ id: "session", usedPercent: 25 }] };
const jsonl = (...rows) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

function assertEqual(actual, expected, message) {
    if (actual !== expected) throw new Error(message);
}

try {
    assertEqual((await readHistory(path)).length, 0, "Missing history is not empty");
    assertEqual(file.query_exists(null), false, "Reading missing history created a file");

    const now = Date.parse(first.timestamp);
    const daysAgo = (days) => new Date(now - days * 86_400_000).toISOString();
    const latest = {
        timestamp: first.timestamp,
        quotas: [
            { id: "session", usedPercent: 11, used: 110 },
            { id: "weekly", usedPercent: 56 },
        ],
    };
    const earlier = { ...latest, timestamp: new Date(now - 60_000).toISOString() };
    await appendHistoryRow(earlier, path);
    await appendHistoryRow(latest, path);
    assertEqual(
        jsonl(...(await readHistory(path))),
        jsonl(earlier, latest),
        "Fresh history did not retain equal usage at distinct timestamps and raw quota usage",
    );

    const expired = { ...latest, timestamp: daysAgo(31) };
    const retained = [{ ...latest, timestamp: daysAgo(29) }, latest];
    GLib.file_set_contents(path, jsonl(expired, ...retained));
    assertEqual(jsonl(...(await readHistory(path))), jsonl(...retained), "Read kept expired rows");
    assertEqual(await readFile(path), jsonl(...retained), "Expired rows remained on disk");

    GLib.file_set_contents(path, jsonl(expired));
    assertEqual((await readHistory(path)).length, 0, "Fully expired history is not empty");
    assertEqual(await readFile(path), "\n", "Fully expired history remained on disk");

    const rows = Array.from({ length: 2 * MAX_HISTORY_ENTRIES + 7 }, (_, usedPercent) => ({
        timestamp: earlier.timestamp,
        quotas: [{ id: "session", usedPercent }],
    }));
    GLib.file_set_contents(path, jsonl(latest, ...rows));
    await readHistory(path);
    assertEqual(
        await readFile(path),
        jsonl(...rows.slice(1 - MAX_HISTORY_ENTRIES), latest),
        "Read did not retain only the newest rows on disk",
    );

    for (const { tail, expected } of [
        { tail: JSON.stringify(second), expected: jsonl(first, second) },
        { tail: '{"timestamp":', expected: jsonl(first) },
    ]) {
        GLib.file_set_contents(path, jsonl(first) + tail);
        assertEqual(jsonl(...(await readHistory(path))), expected, "Read did not recover the tail");
        assertEqual(await readFile(path), expected, "Read did not repair the JSONL file");

        GLib.file_set_contents(path, tail);
        await appendHistoryRow(first, path);
        assertEqual(await readFile(path), `${tail}\n${jsonl(first)}`, "Append joined two rows");
    }

    const damaged = [undefined, null, 42, [first.timestamp], "not a timestamp"].map(
        (timestamp) => ({
            ...first,
            timestamp,
        }),
    );
    GLib.file_set_contents(path, jsonl(first, ...damaged, second));
    assertEqual(
        jsonl(...(await readHistory(path))),
        jsonl(first, second),
        "Invalid timestamps hid valid rows",
    );
    assertEqual(await readFile(path), jsonl(first, second), "Damaged rows were not removed");

    const firstText = JSON.stringify(first);
    const characterOffset = firstText.indexOf("é");
    const Uint8ArrayConstructor = globalThis.Uint8Array;
    let largestAllocation = 0;
    GLib.file_set_contents(
        path,
        `${" ".repeat(64 * 1024 - characterOffset - 2)}\n${jsonl(first, second)}`,
    );
    try {
        globalThis.Uint8Array = new Proxy(Uint8ArrayConstructor, {
            construct(target, args) {
                const bytes = Reflect.construct(target, args);
                largestAllocation = Math.max(largestAllocation, bytes.byteLength);
                return bytes;
            },
        });
        assertEqual(
            jsonl(...(await readHistory(path))),
            jsonl(first, second),
            "A small row lost UTF-8 data across a chunk boundary",
        );
        assertEqual(largestAllocation > 0, true, "The split row did not use a buffer");
        assertEqual(largestAllocation < 64 * 1024, true, "A small row allocated a large buffer");
    } finally {
        globalThis.Uint8Array = Uint8ArrayConstructor;
    }

    const padding = " ".repeat(64 * 1024 - characterOffset - 1);
    GLib.file_set_contents(
        path,
        `${padding}${firstText}\n${"x".repeat(3 * 1024 * 1024)}\n${jsonl(second)}`,
    );
    assertEqual(
        jsonl(...(await readHistory(path))),
        jsonl(first, second),
        "Split UTF-8 data or an oversized row hid valid rows",
    );
    assertEqual(await readFile(path), jsonl(first, second), "Oversized row was not removed");

    const maxRowBytes = 2 * 1024 * 1024;
    const firstBytes = new TextEncoder().encode(firstText).length;
    for (const extra of [0, 1]) {
        for (const newline of ["\n", ""]) {
            const row = " ".repeat(maxRowBytes - firstBytes + extra) + firstText;
            GLib.file_set_contents(path, jsonl(second) + row + newline);
            const expected = extra === 0 ? jsonl(second, first) : jsonl(second);
            assertEqual(
                jsonl(...(await readHistory(path))),
                expected,
                `History did not enforce the row byte limit (${extra}, ${JSON.stringify(newline)})`,
            );
            if (extra > 0 || !newline)
                assertEqual(
                    await readFile(path),
                    expected,
                    "Row limit recovery did not repair the file",
                );
        }
    }
    GLib.file_set_contents(path, jsonl(first, second));

    const append = Gio.File.prototype.append_to_async;
    const newFromBytes = GLib.Bytes.new_from_bytes;
    try {
        // The static constructor exists only since GLib 2.88. Simulate GNOME 45 to 49.
        GLib.Bytes.new_from_bytes = undefined;
        Gio.File.prototype.append_to_async = async function (...args) {
            const stream = await append.apply(this, args);
            return {
                write_bytes_async(bytes, ...options) {
                    const chunk = new GLib.Bytes(
                        bytes.get_data().subarray(0, Math.min(7, bytes.get_size())),
                    );
                    return stream.write_bytes_async(chunk, ...options);
                },
                close_async: (...options) => stream.close_async(...options),
            };
        };
        await appendHistoryRow(first, path);
        assertEqual(await readFile(path), jsonl(first, second, first), "Short writes lost bytes");
    } finally {
        Gio.File.prototype.append_to_async = append;
        GLib.Bytes.new_from_bytes = newFromBytes;
    }

    const open = Gio.File.prototype.read_async;
    try {
        const failure = new GLib.Error(
            Gio.io_error_quark(),
            Gio.IOErrorEnum.PERMISSION_DENIED,
            "Permission denied",
        );
        Gio.File.prototype.read_async = async () => {
            throw failure;
        };
        let cause;
        try {
            await readHistory(path);
        } catch (error) {
            cause = error.cause;
        }
        assertEqual(cause, failure, "History treated a read failure as an empty file");
    } finally {
        Gio.File.prototype.read_async = open;
    }
    assertEqual(await readFile(path), jsonl(first, second, first), "Read failure changed the file");
    console.log("Passed JSONL storage, compaction, recovery, short-write, and read error checks.");
} finally {
    if (file.query_exists(null)) file.delete(null);
    Gio.File.new_for_path(directory).delete(null);
}
