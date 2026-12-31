import Gio from "gi://Gio";
import GLib from "gi://GLib";
import {
    appendHistoryRow,
    hasSameQuotaValues,
    MAX_HISTORY_ENTRIES,
    mergeHistory,
    readHistory,
    rewriteHistory,
} from "../src/codex/usage/history.js";
import { readFile } from "../src/io/files.js";
import { assertRejects } from "./assertions.gjs.js";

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

    const budget = { bytes: 2 * new TextEncoder().encode(jsonl(first)).length - 1, quotas: 2 };
    GLib.file_set_contents(path, jsonl(first));
    await readHistory(path, null, false, budget);
    await assertRejects(
        () => readHistory(path, null, true, budget),
        (error) => error.cause instanceof RangeError,
        "The byte budget must cover both inputs",
    );
    const quotaBudget = { bytes: 4096, quotas: 1 };
    await readHistory(path, null, false, quotaBudget);
    GLib.file_set_contents(path, jsonl(first) + "broken");
    await assertRejects(
        () => readHistory(path, null, true, quotaBudget),
        (error) => error.cause instanceof RangeError,
        "Exhausted quota budget must abort before repair",
    );
    assertEqual(await readFile(path), jsonl(first) + "broken", "Budget failure rewrote history");

    const canonical = rows.slice(0, MAX_HISTORY_ENTRIES);
    const alias = rows.slice(MAX_HISTORY_ENTRIES);
    assertEqual(
        await mergeHistory(alias, canonical),
        canonical,
        "Canonical rows win a full timestamp tie",
    );
    const merged = await mergeHistory([first, second, first], [first, first]);
    assertEqual(
        jsonl(...merged),
        jsonl(second, first),
        "Deduplicate tied rows and prefer canonical order",
    );
    const interleaved = await mergeHistory([earlier, second], [earlier, first]);
    assertEqual(
        jsonl(...interleaved),
        jsonl(earlier, second, first),
        "Deduplication stays within the timestamp group",
    );
    for (const operation of [
        (cancel) => mergeHistory(alias, canonical, cancel),
        (cancel) => rewriteHistory(canonical, path, cancel),
    ]) {
        const cancel = new Gio.Cancellable();
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            cancel.cancel();
            return GLib.SOURCE_REMOVE;
        });
        await assertRejects(
            () => operation(cancel),
            (error) => error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED),
            "Large recovery must yield to cancellation",
        );
    }
    assertEqual(await readFile(path), jsonl(first) + "broken", "Cancellation rewrote history");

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

    const invalidNumbers = [null, false, [], [12], "", " \t"];
    const invalidRows = invalidNumbers.map((usedPercent) => ({
        ...first,
        quotas: [{ id: "damaged", usedPercent }],
    }));
    const numericStrings = {
        ...first,
        quotas: [
            {
                id: "legacy",
                usedPercent: " 12.5 ",
                used: "2",
                limit: false,
                remaining: [],
                resetAt: null,
            },
        ],
    };
    const expectedNumeric = {
        ...first,
        quotas: [{ id: "legacy", usedPercent: 12.5, used: 2, resetAt: null }],
    };
    GLib.file_set_contents(path, jsonl(...invalidRows, numericStrings));
    assertEqual(
        jsonl(...(await readHistory(path))),
        jsonl(expectedNumeric),
        "Damaged numbers must not become usage data",
    );
    assertEqual(
        await readFile(path),
        jsonl(expectedNumeric),
        "Invalid rows must be removed during repair",
    );

    const a = first.quotas[0];
    const b = second.quotas[0];
    const distinct = { ...first, quotas: [a, b] };
    const duplicate = { ...first, quotas: [a, a] };
    assertEqual(
        hasSameQuotaValues(distinct, { ...distinct, quotas: [b, a] }),
        true,
        "Reordering distinct IDs preserves equality",
    );
    assertEqual(
        hasSameQuotaValues(distinct, duplicate),
        false,
        "Duplicate IDs must not hide a missing quota",
    );
    assertEqual(hasSameQuotaValues(duplicate, distinct), false, "Comparison must be symmetric");
    assertEqual(
        hasSameQuotaValues(duplicate, duplicate),
        false,
        "Ambiguous duplicate IDs cannot be coalesced",
    );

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

    const append = Gio.File.prototype.append_to_finish;
    const newFromBytes = GLib.Bytes.new_from_bytes;
    try {
        // The static constructor exists only since GLib 2.88. Simulate GNOME 45 to 49.
        GLib.Bytes.new_from_bytes = undefined;
        Gio.File.prototype.append_to_finish = function (result) {
            const stream = append.call(this, result);
            const write = stream.write_bytes_async.bind(stream);
            stream.write_bytes_async = (bytes, ...args) => {
                const chunk = new GLib.Bytes(bytes.get_data().subarray(0, 7));
                write(chunk, ...args);
            };
            return stream;
        };
        await appendHistoryRow(first, path);
        assertEqual(await readFile(path), jsonl(first, second, first), "Short writes lost bytes");
    } finally {
        Gio.File.prototype.append_to_finish = append;
        GLib.Bytes.new_from_bytes = newFromBytes;
    }

    const open = Gio.File.prototype.read_async;
    try {
        const failure = new GLib.Error(
            Gio.io_error_quark(),
            Gio.IOErrorEnum.PERMISSION_DENIED,
            "Permission denied",
        );
        Gio.File.prototype.read_async = () => {
            throw failure;
        };
        await assertRejects(
            () => readHistory(path),
            (error) => error?.cause === failure,
            "History preserves the underlying read failure",
        );
    } finally {
        Gio.File.prototype.read_async = open;
    }
    assertEqual(await readFile(path), jsonl(first, second, first), "Read failure changed the file");
    console.log("Passed JSONL storage, compaction, recovery, short-write, and read error checks.");
} finally {
    if (file.query_exists(null)) file.delete(null);
    Gio.File.new_for_path(directory).delete(null);
}
