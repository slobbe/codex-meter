import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Soup from "gi://Soup";
import { assertRejects } from "./assertions.gjs.js";

const directory = GLib.dir_make_tmp("codex-meter-credentials-storage-XXXXXX");
// GJS may cache GLib's user directories before this module starts.
const getCacheDir = GLib.get_user_cache_dir;
const getStateDir = GLib.get_user_state_dir;
const getHomeDir = GLib.get_home_dir;
GLib.get_home_dir = () => directory;
GLib.get_user_cache_dir = () => GLib.build_filenamev([directory, "cache"]);
GLib.get_user_state_dir = () => GLib.build_filenamev([directory, "state"]);

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(`${message}: expected ${expected}, got ${actual}`);
    }
}

// GLib permits only one log writer registration per process.
let expectedFailure = null;
GLib.log_set_writer_func((_level, fields) => {
    if (!expectedFailure) return GLib.LogWriterOutput.UNHANDLED;
    const message = new TextDecoder().decode(fields.MESSAGE);
    if (message.includes(expectedFailure.path) && message.includes(expectedFailure.reason)) {
        return GLib.LogWriterOutput.HANDLED;
    }
    return GLib.LogWriterOutput.UNHANDLED;
});

async function refreshWithStorageFailure(service, path, reason) {
    expectedFailure = { path, reason };
    try {
        return await service.refresh();
    } finally {
        expectedFailure = null;
    }
}

async function collectHistory(service) {
    return [...(await service.readHistory())];
}

function removeTree(file) {
    if (
        file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) ===
        Gio.FileType.DIRECTORY
    ) {
        const children = file.enumerate_children(
            "standard::name",
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            null,
        );
        try {
            let child;
            while ((child = children.next_file(null))) {
                removeTree(file.get_child(child.get_name()));
            }
        } finally {
            children.close(null);
        }
    }
    file.delete(null);
}

try {
    const { HistoryAccess, UsageService } = await import("../src/codex/usage/service.js");
    const { CodexMonitor } = await import("../src/background/monitor.js");
    const { writeSnapshot } = await import("../src/codex/usage/snapshot.js");
    const { appendHistoryRow, HISTORY_PATH, MAX_HISTORY_ENTRIES, rewriteHistory } =
        await import("../src/codex/usage/history.js");
    const { DEFAULT_CREDENTIALS_PATH } = await import("../src/preferences/settings.js");
    const { resolveCredentialsPath, getCodexCredentials } =
        await import("../src/codex/auth/auth.js");
    const { readFile, writeFile, writeJsonFile } = await import("../src/io/files.js");

    async function assertCredentialsError(path, problem, privateContent = "private-token") {
        const expected = `${problem} Select a valid Codex credentials file in Preferences or sign in again.`;
        const caught = await assertRejects(
            () => getCodexCredentials(null, path),
            (error) => error?.kind === "missing-auth" && error.message === expected,
            "invalid credentials produce an actionable error",
        );
        for (const text of [caught.message, caught.technicalMessage, String(caught)]) {
            assertEqual(text.includes(privateContent), false, "error must not expose credentials");
        }
    }

    assertEqual(
        resolveCredentialsPath(),
        GLib.build_filenamev([GLib.get_home_dir(), ".codex", "auth.json"]),
        "default credentials resolve to the home directory",
    );
    assertEqual(
        resolveCredentialsPath("~/custom/auth.json"),
        GLib.build_filenamev([GLib.get_home_dir(), "custom", "auth.json"]),
        "custom home-relative credentials resolve to the home directory",
    );
    const authPath = GLib.build_filenamev([directory, "custom-auth.json"]);
    await writeJsonFile(authPath, {
        tokens: { access_token: " \tfake-token\n", account_id: " fake-account " },
    });
    const credentials = await getCodexCredentials(null, authPath);
    assertEqual(credentials.accessToken, "fake-token", "custom credentials token");
    assertEqual(credentials.accountId, "fake-account", "custom credentials account");
    const limit = 1024 * 1024;
    const prefix = '{"tokens":{"access_token":"fake-token"},"padding":"';
    const suffix = '"}';
    // Multibyte text distinguishes the byte limit from a character limit.
    const boundary = prefix + "é".repeat(Math.floor((limit - prefix.length - suffix.length) / 2));
    const padded =
        boundary + " ".repeat(limit - new TextEncoder().encode(boundary + suffix).length) + suffix;
    await writeFile(authPath, padded);
    assertEqual(
        (await getCodexCredentials(null, authPath)).accessToken,
        "fake-token",
        "1 MiB credentials are accepted",
    );
    for (const text of [padded + " ", "x".repeat(limit + 1)]) {
        await writeFile(authPath, text);
        await assertRejects(
            () => getCodexCredentials(null, authPath),
            (error) =>
                error?.kind === "missing-auth" &&
                error.message ===
                    "Codex credentials file exceeds the 1 MiB limit. Select a smaller credentials file in Preferences or sign in again.",
            "size validation precedes JSON parsing",
        );
        assertEqual(
            await readFile(authPath),
            text,
            "ordinary file reads have no credentials limit",
        );
    }
    const missingPath = GLib.build_filenamev([directory, "missing-auth.json"]);
    await assertCredentialsError(missingPath, "Codex auth file is missing.");
    await assertCredentialsError(directory, "Codex auth file could not be read.");

    for (const text of ["{", '{"tokens":{"access_token":"private-token"},', "private-token"]) {
        await writeFile(authPath, text);
        await assertCredentialsError(authPath, "Codex auth file contains invalid JSON.");
    }
    for (const data of [null, [], "private-token", 42, true]) {
        await writeJsonFile(authPath, data);
        await assertCredentialsError(authPath, "Codex auth file must contain a JSON object.");
    }
    for (const data of [
        {},
        { tokens: null },
        { tokens: "private-token" },
        { tokens: {} },
        ...[
            null,
            "",
            " \t\n",
            42,
            true,
            {},
            [],
            "private-token other",
            "private-token\tother",
            "private-token\nother",
            "private-token\u0000other",
            "private-token\u001f",
            "private-token\u007fother",
            "private-token\u0085other",
        ].map((access_token) => ({ tokens: { access_token } })),
    ]) {
        await writeJsonFile(authPath, data);
        await assertCredentialsError(authPath, "Codex access token is missing or invalid.");
    }
    for (const account_id of [undefined, null, "", " \t", 42]) {
        await writeJsonFile(authPath, {
            tokens: { access_token: " \tfake-token\n", account_id },
        });
        const optionalAccount = await getCodexCredentials(null, authPath);
        assertEqual(optionalAccount.accessToken, "fake-token", "valid token is trimmed");
        assertEqual(optionalAccount.accountId, null, "account ID is optional");
    }
    print("ok - local credentials validation and safe actionable errors");
    const { CACHE_DIR, STATE_DIR } = await import("../src/io/paths.js");
    const defaults = new UsageService();
    assertEqual(
        defaults.snapshotPath,
        GLib.build_filenamev([CACHE_DIR, "codex", "snapshot.json"]),
        "default snapshot keeps its stable location",
    );
    assertEqual(
        new UsageService("~/.codex/./auth.json").snapshotPath,
        defaults.snapshotPath,
        "resolved default uses the same location",
    );

    async function writeCredentials(path, account, signature = "first") {
        const claims = JSON.stringify({
            sub: "test-user",
            "https://api.openai.com/auth": { chatgpt_account_id: account },
        });
        const payload = GLib.base64_encode(new TextEncoder().encode(claims))
            .replace(/\+/g, "-")
            .replace(/\//g, "_")
            .replace(/=+$/, "");
        await writeJsonFile(path, { tokens: { access_token: `mock.${payload}.${signature}` } });
        return await getCodexCredentials(null, path);
    }

    const service = new UsageService(authPath);
    const pathHash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, authPath, -1);
    const snapshotPath = GLib.build_filenamev([CACHE_DIR, "codex", pathHash, "snapshot.json"]);
    const historyDirectory = GLib.build_filenamev([STATE_DIR, "codex", pathHash]);
    assertEqual(service.snapshotPath, snapshotPath, "custom snapshot keeps its stable location");

    const send = Soup.Session.prototype.send_async;
    const finishSend = Soup.Session.prototype.send_finish;
    const load = Gio.File.prototype.load_contents_async;
    const open = Gio.File.prototype.read_async;
    const finishOpen = Gio.File.prototype.read_finish;
    const replace = Gio.File.prototype.replace_contents_async;
    let usedPercent = 10;
    let windowReset = null;
    let windowSeconds = 18_000;
    let planType = "account-a-plan";
    let afterSend = null;
    const now = Date.now;
    Soup.Session.prototype.send_async = function (message, _priority, _cancellable, callback) {
        const finish = async () => {
            await afterSend?.(message);
            Object.defineProperty(message, "statusCode", { value: 200 });
            const text = JSON.stringify({
                plan_type: planType,
                rate_limit: {
                    limit_reached: false,
                    primary_window: {
                        used_percent: usedPercent,
                        limit_window_seconds: windowSeconds,
                        reset_after_seconds: windowReset ? windowReset - Date.now() / 1000 : 9_000,
                        reset_at: windowReset ?? Math.floor(Date.now() / 1000) + 9_000,
                    },
                },
            });
            return Gio.MemoryInputStream.new_from_bytes(
                new GLib.Bytes(new TextEncoder().encode(text)),
            );
        };
        finish().then(
            (stream) => callback(this, { stream }),
            (error) => callback(this, { error }),
        );
    };
    Soup.Session.prototype.send_finish = function ({ stream, error }) {
        if (error) throw error;
        return stream;
    };
    try {
        const accountA = await writeCredentials(authPath, "account-a");
        const legacy = {
            fetchedAt: Math.floor(now() / 1000),
            planType: "legacy",
            quotas: [{ id: "legacy", label: "Legacy", usedPercent: 10 }],
        };
        const row = { timestamp: new Date().toISOString(), quotas: legacy.quotas };
        const legacyHistoryPath = GLib.build_filenamev([historyDirectory, "usage-history.jsonl"]);
        await writeSnapshot(legacy, null, service.snapshotPath);
        await rewriteHistory([row], legacyHistoryPath);
        assertEqual(await service.readCachedSnapshot(), null, "unscoped snapshot is not trusted");
        assertEqual((await collectHistory(service)).length, 0, "unscoped history is not adopted");

        for (const limitWindowSeconds of [0, -1, null, undefined, 1]) {
            await writeSnapshot(
                { ...legacy, quotas: [{ ...legacy.quotas[0], limitWindowSeconds }] },
                null,
                service.snapshotPath,
                accountA.accountFingerprint,
            );
            const cached = await new UsageService(authPath).readStoredSnapshot();
            assertEqual(
                cached?.planType ?? null,
                limitWindowSeconds === 0 || limitWindowSeconds === -1 ? null : "legacy",
                "cached quota duration must be positive when present",
            );
        }

        const snapshotA = await service.refresh();
        const alternateAuthPath = `${directory}/./custom-auth.json`;
        const reloaded = new UsageService(alternateAuthPath);
        assertEqual(
            (await reloaded.readStoredSnapshot()).planType,
            planType,
            "verified snapshot survives restart",
        );
        assertEqual(
            (await collectHistory(reloaded))[0].quotas[0].usedPercent,
            10,
            "verified history survives restart",
        );
        assertEqual(
            Object.keys((await reloaded.predict(null)).quotas).length,
            1,
            "prediction can use verified cache",
        );
        const rotated = await writeCredentials(authPath, "account-a", "rotated");
        assertEqual(
            rotated.accountFingerprint,
            accountA.accountFingerprint,
            "fingerprint is independent of the token",
        );
        assertEqual(
            (await service.readCachedSnapshot()).planType,
            planType,
            "same account after token refresh",
        );
        const stored = await readFile(snapshotPath);
        assertEqual(
            stored.includes(accountA.accessToken),
            false,
            "snapshot does not contain the token",
        );
        const historyPath = GLib.build_filenamev([
            historyDirectory,
            accountA.accountFingerprint,
            "usage-history.jsonl",
        ]);
        const historyA = await readFile(historyPath);
        assertEqual(
            historyA.includes(accountA.accessToken),
            false,
            "history does not contain the token",
        );

        Gio.File.prototype.load_contents_async = function (cancellable, callback) {
            return load.call(this, cancellable, async (file, result) => {
                if (this.get_path() === snapshotPath) await writeCredentials(authPath, "account-b");
                callback(file, result);
            });
        };
        try {
            assertEqual(
                await service.readStoredSnapshot(),
                null,
                "auth replacement during read-only cache read rejects old data",
            );
        } finally {
            Gio.File.prototype.load_contents_async = load;
        }
        assertEqual(
            (await collectHistory(service)).length,
            0,
            "replacement account cannot see old history",
        );
        await assertRejects(
            () => service.predict(snapshotA),
            (error) =>
                error instanceof Error &&
                error.message === "No snapshot available for the current account",
            "prediction cannot combine accounts",
        );
        usedPercent = 20;
        planType = "account-b-plan";
        await service.refresh();
        assertEqual(
            (await collectHistory(service))[0].quotas[0].usedPercent,
            20,
            "replacement uses its own history",
        );

        await writeCredentials(authPath, "account-a");
        assertEqual(
            await service.readCachedSnapshot(),
            null,
            "latest cache for another account is not displayed",
        );
        assertEqual(
            await readFile(historyPath),
            historyA,
            "the other account never writes to the first history",
        );
        assertEqual(
            (await collectHistory(service))[0].quotas[0].usedPercent,
            10,
            "returning to the first account restores its history",
        );
        afterSend = () => writeCredentials(authPath, "account-b");
        try {
            await assertRejects(
                () => service.refresh(),
                (error) => error?.kind === "credentials-changed",
                "credential change aborts the usage refresh",
            );
        } finally {
            afterSend = null;
        }
        assertEqual(
            await readFile(historyPath),
            historyA,
            "in-flight result does not append a stale row",
        );
        assertEqual(
            (await service.readCachedSnapshot()).planType,
            "account-b-plan",
            "in-flight result does not replace the latest cache",
        );

        await writeCredentials(authPath, "account-a");
        Gio.File.prototype.read_async = async function (...args) {
            if (this.get_path() === historyPath) await writeCredentials(authPath, "account-b");
            open.apply(this, args);
        };
        try {
            await assertRejects(
                () => new UsageService(authPath).refresh(),
                (error) => error?.kind === "credentials-changed",
                "switch during history load aborts append",
            );
        } finally {
            Gio.File.prototype.read_async = open;
        }
        assertEqual(
            await readFile(historyPath),
            historyA,
            "history is unchanged after the late switch",
        );
        assertEqual(
            (await service.readCachedSnapshot())?.planType,
            "account-b-plan",
            "late switch does not replace the cache",
        );

        const settings = {
            connect() {},
            disconnect() {},
            get_boolean: () => false,
            get_string: () => "",
            get_uint: () => 0,
            get_value: () => ({ deep_unpack: () => ({}) }),
        };
        const monitor = new CodexMonitor(settings, () => {}, authPath);
        let timer = null;
        try {
            await new Promise((resolve) => {
                monitor.refreshUsage = async () => resolve();
                monitor.start();
            });
            assertEqual(
                monitor.state.snapshot?.planType,
                "account-b-plan",
                "monitor loads verified usage",
            );
            const cleared = new Promise((resolve, reject) => {
                timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                    timer = null;
                    reject(new Error("The monitor did not clear usage after auth replacement"));
                    return GLib.SOURCE_REMOVE;
                });
                monitor.onChange = ({ snapshot }) => {
                    if (!snapshot) resolve();
                };
            });
            await writeCredentials(authPath, "account-a");
            await cleared;
            assertEqual(monitor.state.history.length, 0, "monitor clears previous account history");
            assertEqual(
                monitor.state.prediction,
                null,
                "monitor clears previous account prediction",
            );
        } finally {
            if (timer !== null) GLib.source_remove(timer);
            monitor.stop();
        }

        await writeJsonFile(authPath, {
            tokens: { access_token: "legacy-token", account_id: "account-b" },
        });
        const beforeOpaqueRefresh = await readFile(snapshotPath);
        await service.refresh();
        assertEqual(
            await service.readCachedSnapshot(),
            null,
            "an opaque token cannot unlock account cache",
        );
        assertEqual(
            (await collectHistory(service)).length,
            1,
            "an unchanged legacy credential can use live history",
        );
        assertEqual(
            await readFile(snapshotPath),
            beforeOpaqueRefresh,
            "legacy tokens never write a snapshot cache",
        );
        await writeJsonFile(authPath, {
            tokens: { access_token: "changed-token", account_id: "account-b" },
        });
        assertEqual(
            (await collectHistory(service)).length,
            0,
            "a changed legacy token cannot unlock live history",
        );
        print("ok - verified account storage isolation and stable snapshot paths");

        await writeCredentials(authPath, "account-a");
        const { createActivityGridViewModel } = await import("../src/panel/activity-grid-model.js");
        const start = new Date(now()).setHours(5, 10, 0, 0);
        windowReset = start / 1000 + windowSeconds;
        await rewriteHistory([], historyPath);
        const flat = new UsageService(authPath);
        usedPercent = 10;
        const poll = async (minute) => {
            Date.now = () => start + minute * 60_000;
            await flat.refresh();
        };
        const restoredTrend = async () => {
            const prediction = await new UsageService(authPath).predict(null);
            return prediction.quotas.session.trend;
        };
        for (let minute = 0; minute <= 60; minute += 5) await poll(minute);
        assertEqual(await restoredTrend(), "safe", "five-minute polls restore across an hour");
        assertEqual((await collectHistory(flat)).length, 2, "flat polls still coalesce");
        await poll(80);
        await poll(100);
        assertEqual(await restoredTrend(), "safe", "irregular polls retain the last flat sample");
        await poll(150);
        assertEqual(await restoredTrend(), "unknown", "a real 50-minute gap breaks the forecast");
        print("ok - five-hour forecasts restore across coalesced polls but not real gaps");

        windowSeconds = 604_800;
        windowReset = start / 1000 + windowSeconds;
        await rewriteHistory([], historyPath);
        const idle = new UsageService(authPath);
        usedPercent = 0;
        for (const minute of [0, 20, 40, 65, 90]) {
            Date.now = () => start + minute * 60_000;
            await idle.refresh();
        }
        Date.now = () => start + 100 * 60_000;
        afterSend = () => {
            throw new Error("synthetic network failure");
        };
        try {
            await assertRejects(
                () => idle.refresh(),
                (error) =>
                    error?.kind === "network" &&
                    error.technicalMessage.includes("synthetic network failure"),
                "intermediate request reports the injected network failure",
            );
        } finally {
            afterSend = null;
        }
        Date.now = () => start + 110 * 60_000;
        usedPercent = 10;
        const increased = await idle.refresh();
        const reopened = new UsageService(authPath);
        const observations = await collectHistory(reopened);
        assertEqual(observations.length, 4, "flat refreshes coalesce into hourly checkpoints");
        const grid = createActivityGridViewModel(increased, observations);
        assertEqual(
            grid.days.at(-1).cells.join(),
            "empty,high,future,future",
            "idle block stays empty",
        );
        assertEqual(
            observations.at(-2).timestamp,
            new Date(start + 90 * 60_000).toISOString(),
            "last flat sample precedes the increase",
        );
        const ewmaPrediction = (await idle.predict(increased)).quotas.weekly;
        const rate = (1 - 2 ** (-20 / 504)) * (usedPercent / (20 * 60));
        assertEqual(ewmaPrediction.trend, "unsafe", "recent usage exhausts the weekly quota");
        assertEqual(
            ewmaPrediction.estimatedLimitAt,
            increased.fetchedAt + (100 - usedPercent) / rate,
            "measure from the last successful idle poll, not the failed request",
        );
        // Coalescing an idle plateau leaves a 50-minute gap, well within the weekly limit.
        assertEqual(
            (await reopened.predict(null)).quotas.weekly.estimatedLimitAt,
            ewmaPrediction.estimatedLimitAt,
            "restart preserves the weekly estimate across a 50-minute gap",
        );
        Date.now = () => start + 115 * 60_000;
        usedPercent = 15;
        const live = await reopened.refresh();
        const continued = (await reopened.predict(live)).quotas.weekly;
        const fresh = new UsageService(authPath);
        const firstLive = await fresh.refresh();
        const weight = 2 ** (-5 / 504);
        const continuedRate = weight * rate + (1 - weight) * (5 / 300);
        assertEqual(
            continued.estimatedLimitAt,
            live.fetchedAt + (100 - usedPercent) / continuedRate,
            "live refresh continues the restored rate",
        );
        assertEqual(
            (await fresh.predict(firstLive)).quotas.weekly.estimatedLimitAt,
            continued.estimatedLimitAt,
            "first live refresh also restores history without a cache read",
        );
        await writeCredentials(authPath, "account-b");
        Date.now = () => start + 120 * 60_000;
        const otherAccount = await idle.refresh();
        assertEqual(
            (await idle.predict(otherAccount)).quotas.weekly.trend,
            "unknown",
            "another account cannot inherit the rate even with the same window and usage",
        );
        await writeCredentials(authPath, "account-a");
        windowReset = null;
        windowSeconds = 18_000;
        Date.now = now;
        print("ok - unchanged observations bound activity and update the live usage rate");

        // Seed a full file to exercise rollover without issuing thousands of requests.
        const day = 86_400_000;
        const aged = { ...row, timestamp: new Date(now() - 29.5 * day).toISOString() };
        const recent = { ...row, timestamp: new Date(now() - 60_000).toISOString() };
        const seed = [...Array(128).fill(aged), ...Array(MAX_HISTORY_ENTRIES - 128).fill(recent)];
        await rewriteHistory(seed, historyPath);
        const retained = new UsageService(authPath);
        let historyReads = 0;
        let historyRewrites = 0;
        Gio.File.prototype.read_finish = function (result) {
            const stream = finishOpen.call(this, result);
            if (this.get_path() === historyPath) {
                const read = stream.read_bytes_async.bind(stream);
                let counted = false;
                stream.read_bytes_async = (size, ...options) => {
                    // The append path reads only the final byte to check for a newline.
                    if (!counted && size > 1) {
                        historyReads++;
                        counted = true;
                    }
                    return read(size, ...options);
                };
            }
            return stream;
        };
        Gio.File.prototype.replace_contents_async = function (...args) {
            if (this.get_path() === historyPath) historyRewrites++;
            return replace.apply(this, args);
        };
        for (usedPercent of [21, 22, 23]) await retained.refresh();
        assertEqual(historyReads, 1, "refreshes reuse the loaded rows");
        assertEqual(historyRewrites, 0, "full history does not rewrite after every change");
        const publishedHistory = await retained.readHistory();
        assertEqual([...publishedHistory].length, MAX_HISTORY_ENTRIES, "history stays bounded");
        Date.now = () => now() + day;
        usedPercent = 24;
        await retained.refresh();
        assertEqual(historyRewrites, 1, "expired rows compact in a batch");
        const previousRows = [...publishedHistory];
        assertEqual(previousRows.length, MAX_HISTORY_ENTRIES, "published history keeps its range");
        assertEqual(
            previousRows.at(-1).quotas[0].usedPercent,
            23,
            "published history stays stable",
        );
        const compacted = (await readFile(historyPath)).trim().split("\n");
        assertEqual(
            compacted.length,
            MAX_HISTORY_ENTRIES - 128 + 4,
            "compaction retains only recent rows",
        );
        assertEqual(
            JSON.parse(compacted.at(-1)).quotas[0].usedPercent,
            usedPercent,
            "compaction persists the latest row",
        );
        print("ok - bounded batched history compaction");

        // At capacity, a sample older than the retained range must stay off disk.
        Date.now = () => now() - 2 * 60_000;
        await rewriteHistory(Array(MAX_HISTORY_ENTRIES).fill(recent), historyPath);
        const beforeRollback = await readFile(historyPath);
        usedPercent = 25;
        await new UsageService(authPath).refresh();
        assertEqual(
            (await readFile(historyPath)) === beforeRollback,
            true,
            "a pruned rollback sample is not appended",
        );
        // An older version could already have appended an out-of-order row to this file.
        await appendHistoryRow(
            { ...row, timestamp: new Date(Date.now()).toISOString() },
            historyPath,
        );
        const afterRestart = await collectHistory(new UsageService(authPath));
        assertEqual(afterRestart.length, MAX_HISTORY_ENTRIES, "restart retains the full window");
        assertEqual(afterRestart[0].timestamp, recent.timestamp, "restart keeps the newer samples");
        print("ok - clock rollback preserves full history across restart");

        Date.now = now;
        const spellingAccount = await writeCredentials(authPath, "spelling-account");
        const oldSpellingHash = GLib.compute_checksum_for_string(
            GLib.ChecksumType.SHA256,
            alternateAuthPath,
            -1,
        );
        const oldSpellingHistory = GLib.build_filenamev([
            STATE_DIR,
            "codex",
            oldSpellingHash,
            spellingAccount.accountFingerprint,
            "usage-history.jsonl",
        ]);
        const distinctRow = { ...row, quotas: [{ id: "legacy", usedPercent: 42 }] };
        await rewriteHistory([row, row, distinctRow], oldSpellingHistory);
        const oldSpellingContents = await readFile(oldSpellingHistory);
        const alias = new UsageService(alternateAuthPath);
        const oldSpellingSnapshot = GLib.build_filenamev([
            CACHE_DIR,
            "codex",
            oldSpellingHash,
            "snapshot.json",
        ]);
        const canonicalSpellingSnapshot = Gio.File.new_for_path(alias.snapshotPath);
        await writeSnapshot(legacy, null, oldSpellingSnapshot, spellingAccount.accountFingerprint);
        await writeSnapshot(
            { ...legacy, planType },
            null,
            alias.snapshotPath,
            spellingAccount.accountFingerprint,
        );
        assertEqual(
            (await alias.readStoredSnapshot()).planType,
            planType,
            "canonical snapshot wins",
        );
        canonicalSpellingSnapshot.delete(null);
        assertEqual(
            (await alias.readStoredSnapshot()).planType,
            legacy.planType,
            "old path supplies offline cache",
        );
        assertEqual(canonicalSpellingSnapshot.query_exists(null), false, "fallback is read-only");
        Gio.File.prototype.load_contents_async = function (cancellable, callback) {
            return load.call(this, cancellable, async (file, result) => {
                if (this.get_path() === oldSpellingSnapshot) {
                    await writeCredentials(authPath, "other-spelling-account");
                }
                callback(file, result);
            });
        };
        try {
            assertEqual(await alias.readStoredSnapshot(), null, "fallback revalidates credentials");
        } finally {
            Gio.File.prototype.load_contents_async = load;
        }
        assertEqual(await alias.readStoredSnapshot(), null, "fallback checks the fingerprint");
        await writeCredentials(authPath, "spelling-account");

        const canonicalSpellingHistory = GLib.build_filenamev([
            historyDirectory,
            spellingAccount.accountFingerprint,
            "usage-history.jsonl",
        ]);
        const canonicalFile = Gio.File.new_for_path(canonicalSpellingHistory);
        function denyAliasRead(...args) {
            if (this.get_path() === oldSpellingHistory) {
                throw new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.PERMISSION_DENIED, "Denied");
            }
            return open.apply(this, args);
        }
        Gio.File.prototype.read_async = denyAliasRead;
        try {
            const live = await refreshWithStorageFailure(alias, oldSpellingHistory, "Denied");
            assertEqual(live.planType, planType, "live usage still refreshes");
            assertEqual(canonicalFile.query_exists(null), false, "failed recovery does not append");
        } finally {
            Gio.File.prototype.read_async = open;
        }
        assertEqual((await collectHistory(alias)).length, 2, "the same service retries recovery");
        const parentPath = `${directory}/linked-directory/../custom-auth.json`;
        const parentAlias = new UsageService(parentPath);
        assertEqual(
            parentAlias.credentialsPath,
            parentPath,
            "credential opens keep parent components",
        );
        assertEqual(parentAlias.snapshotPath, alias.snapshotPath, "storage uses the canonical key");
        await writeCredentials(authPath, "other-spelling-account");
        assertEqual((await collectHistory(alias)).length, 0, "alias recovery is account scoped");
        await writeCredentials(authPath, "spelling-account");
        const canonical = new UsageService(authPath);
        assertEqual(
            (await collectHistory(canonical)).map((entry) => entry.quotas[0].usedPercent).join(),
            "10,42",
            "canonical history keeps distinct samples at the same timestamp",
        );
        await rewriteHistory([recent], canonicalSpellingHistory);
        const canonicalContents = await readFile(canonicalSpellingHistory);
        Gio.File.prototype.read_async = denyAliasRead;
        try {
            assertEqual(
                (await collectHistory(new UsageService(alternateAuthPath)))[0]?.timestamp,
                recent.timestamp,
                "canonical history is available even if the alias cannot be read",
            );
        } finally {
            Gio.File.prototype.read_async = open;
        }
        assertEqual(
            await readFile(canonicalSpellingHistory),
            canonicalContents,
            "a failed alias read does not rewrite canonical history",
        );

        // Each file fits on its own, but the pair exceeds the 16 MiB recovery budget.
        const padded = (" ".repeat(65535) + "\n").repeat(128);
        GLib.file_set_contents(oldSpellingHistory, oldSpellingContents + padded);
        GLib.file_set_contents(canonicalSpellingHistory, canonicalContents + padded);
        const limited = new UsageService(alternateAuthPath);
        assertEqual(
            (await collectHistory(limited)).length,
            1,
            "Over-budget merge serves canonical history",
        );
        assertEqual(
            (await readFile(canonicalSpellingHistory)) === canonicalContents + padded,
            true,
            "Over-budget merge preserves the destination",
        );
        assertEqual(
            (await readFile(oldSpellingHistory)) === oldSpellingContents + padded,
            true,
            "Over-budget merge preserves the source",
        );
        GLib.file_set_contents(oldSpellingHistory, oldSpellingContents);
        GLib.file_set_contents(canonicalSpellingHistory, canonicalContents);
        assertEqual(
            (await collectHistory(limited)).length,
            3,
            "Recovery retries after inputs fit the budget",
        );

        canonicalFile.delete(null);
        const move = Gio.File.prototype.move_async;
        Gio.File.prototype.move_async = async function (destination, ...args) {
            if (destination.get_path() === canonicalSpellingHistory) {
                await rewriteHistory([recent], canonicalSpellingHistory);
            }
            move.call(this, destination, ...args);
        };
        try {
            assertEqual(
                (await collectHistory(new UsageService(alternateAuthPath)))[0]?.timestamp,
                recent.timestamp,
                "canonical history created during recovery wins",
            );
            assertEqual(
                await readFile(canonicalSpellingHistory),
                canonicalContents,
                "recovery does not overwrite a concurrent writer",
            );
        } finally {
            Gio.File.prototype.move_async = move;
        }
        // Race the guarded replacement after it has already read canonical history.
        const canonicalOnly = { ...recent, quotas: [{ id: "legacy", usedPercent: 33 }] };
        await rewriteHistory([canonicalOnly, row, row], canonicalSpellingHistory);
        const racedRow = { ...row, quotas: [{ id: "legacy", usedPercent: 55 }] };
        const replaceHistory = Gio.File.prototype.replace_contents_async;
        Gio.File.prototype.replace_contents_async = async function (...args) {
            if (this.get_path() === canonicalSpellingHistory) {
                await appendHistoryRow(racedRow, canonicalSpellingHistory);
            }
            replaceHistory.apply(this, args);
        };
        const retry = new UsageService(alternateAuthPath);
        try {
            assertEqual(
                (await collectHistory(retry)).map((entry) => entry.quotas[0].usedPercent).join(),
                "33,10,10,55",
                "a concurrent append keeps canonical history intact",
            );
        } finally {
            Gio.File.prototype.replace_contents_async = replaceHistory;
        }
        assertEqual(
            (await collectHistory(retry)).map((entry) => entry.quotas[0].usedPercent).join(),
            "33,42,10,55",
            "retry merges both files and keeps distinct samples at the same timestamp",
        );
        const mergedContents = await readFile(canonicalSpellingHistory);
        assertEqual(
            mergedContents.trim().split("\n").length,
            4,
            "merges persist without duplicates",
        );
        let mergeWrites = 0;
        Gio.File.prototype.replace_contents_async = function (...args) {
            if (this.get_path().startsWith(canonicalSpellingHistory)) mergeWrites++;
            return replaceHistory.apply(this, args);
        };
        try {
            assertEqual(
                (await collectHistory(new UsageService(alternateAuthPath))).length,
                4,
                "the merged history survives reopening",
            );
            assertEqual(mergeWrites, 0, "reopening does not rewrite a completed merge");
        } finally {
            Gio.File.prototype.replace_contents_async = replaceHistory;
        }
        assertEqual(await readFile(oldSpellingHistory), oldSpellingContents, "source is untouched");
        print("ok - path aliases recover offline snapshots and merge account history safely");

        const migrationAuth = resolveCredentialsPath(DEFAULT_CREDENTIALS_PATH);
        const migrationCredentials = await writeCredentials(migrationAuth, "import-account");
        const destination = GLib.build_filenamev([
            STATE_DIR,
            "codex",
            migrationCredentials.accountFingerprint,
            "usage-history.jsonl",
        ]);
        const oldRow = { ...row, timestamp: new Date(now() - 3 * day).toISOString() };
        const overlap = { ...row, timestamp: new Date(now() - day).toISOString() };
        const updatedOverlap = { ...overlap, quotas: [{ id: "weekly", usedPercent: 37 }] };
        await rewriteHistory([oldRow, overlap], HISTORY_PATH);
        await writeSnapshot(
            legacy,
            null,
            GLib.build_filenamev([CACHE_DIR, "codex", "snapshot.json"]),
        );
        const originalLegacy = await readFile(HISTORY_PATH);
        await rewriteHistory([updatedOverlap], destination);
        const originalDestination = await readFile(destination);
        const originalSnapshot = await readFile(defaults.snapshotPath);
        const receipt = Gio.File.new_for_path(
            GLib.build_filenamev([STATE_DIR, "codex", "legacy-import.json"]),
        );
        assertEqual(await defaults.readStoredSnapshot(), null, "read-only cache skips legacy data");
        assertEqual(await readFile(destination), originalDestination, "history is unchanged");
        assertEqual(
            await readFile(defaults.snapshotPath),
            originalSnapshot,
            "snapshot is unchanged",
        );
        assertEqual(
            receipt.query_exists(null),
            false,
            "read-only cache leaves no migration receipt",
        );
        const customAuth = GLib.build_filenamev([directory, "other-auth.json"]);
        await writeCredentials(customAuth, "custom-account");
        assertEqual(
            (await collectHistory(new UsageService(customAuth))).length,
            0,
            "custom credentials cannot adopt default legacy history",
        );
        const interrupted = new Gio.Cancellable();
        const sharedHistoryAccess = new HistoryAccess();
        const importing = new UsageService(undefined, sharedHistoryAccess);
        Gio.File.prototype.replace_contents_async = function (...args) {
            if (this.get_path() === destination) {
                interrupted.cancel();
                interrupted.set_error_if_cancelled();
            }
            return replace.apply(this, args);
        };
        try {
            await assertRejects(
                () => importing.refresh({ cancellable: interrupted }),
                (error) => error?.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED),
                "interrupted migration preserves cancellation",
            );
        } finally {
            Gio.File.prototype.replace_contents_async = replace;
        }
        await writeCredentials(migrationAuth, "other-import-account");
        assertEqual(
            (await collectHistory(importing)).length,
            0,
            "another account cannot claim an interrupted migration",
        );
        await writeCredentials(migrationAuth, "import-account");
        const retryingService = new UsageService(undefined, sharedHistoryAccess);
        assertEqual(
            (await retryingService.readCachedSnapshot())?.planType,
            "legacy",
            "another service retries the interrupted owner's migration",
        );
        const imported = await collectHistory(retryingService);
        assertEqual(imported.length, 2, "import merges legacy history with existing account rows");
        assertEqual(
            imported[1].quotas[0].usedPercent,
            37,
            "existing rows win at overlapping timestamps",
        );
        assertEqual(
            await readFile(HISTORY_PATH),
            originalLegacy,
            "import preserves the original history",
        );
        assertEqual(
            (await collectHistory(new UsageService(undefined, sharedHistoryAccess))).length,
            2,
            "repeated import is idempotent across services",
        );
        await writeCredentials(migrationAuth, "other-import-account");
        const other = new UsageService(undefined, sharedHistoryAccess);
        assertEqual(
            (await collectHistory(other)).length,
            0,
            "receipt prevents another account from adopting legacy data",
        );

        receipt.delete(null);
        const competingAccountA = await writeCredentials(migrationAuth, "import-account");
        let competingAccountB;
        const competingHistoryAccess = new HistoryAccess();
        const accountAFirst = new UsageService(undefined, competingHistoryAccess);
        const accountBService = new UsageService(undefined, competingHistoryAccess);
        const accountASecond = new UsageService(undefined, competingHistoryAccess);
        let releaseReservation;
        let reservationReached;
        const beforeReservation = new Promise((resolve) => (reservationReached = resolve));
        const reservationGate = new Promise((resolve) => (releaseReservation = resolve));
        let receiptReads = 0;
        let receiptWrites = 0;
        const interruptCompletion = new Gio.Cancellable();
        Gio.File.prototype.load_contents_async = function (...args) {
            if (this.equal(receipt)) receiptReads++;
            return load.apply(this, args);
        };
        Gio.File.prototype.replace_contents_async = async function (...args) {
            if (this.equal(receipt)) {
                receiptWrites++;
                if (receiptWrites === 2) interruptCompletion.cancel();
                reservationReached();
                await reservationGate;
            }
            return replace.apply(this, args);
        };
        try {
            const firstA = assertRejects(
                () =>
                    accountAFirst.readCachedSnapshot({
                        credentials: competingAccountA,
                        cancellable: interruptCompletion,
                    }),
                (error) => error?.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED),
                "interrupted completion leaves the reservation intact",
            );
            await beforeReservation;
            competingAccountB = await writeCredentials(migrationAuth, "competing-account");
            const pendingB = accountBService.readCachedSnapshot({ credentials: competingAccountB });
            await writeCredentials(migrationAuth, "import-account");
            const pendingA = accountASecond.readCachedSnapshot({ credentials: competingAccountA });
            assertEqual(receiptReads, 1, "B cannot check the receipt before A reserves it");
            releaseReservation();
            await Promise.all([firstA, pendingB, pendingA]);
        } finally {
            releaseReservation();
            Gio.File.prototype.load_contents_async = load;
            Gio.File.prototype.replace_contents_async = replace;
        }
        const finalReceipt = JSON.parse(await readFile(receipt.get_path()));
        assertEqual(
            finalReceipt.accountFingerprint,
            competingAccountA.accountFingerprint,
            "competing A/B/A migrations keep the reservation with A",
        );
        assertEqual(finalReceipt.completed, true, "A retries the interrupted completion");
        assertEqual(receiptWrites, 3, "retry reuses the pending reservation");
        assertEqual(
            Gio.File.new_for_path(
                GLib.build_filenamev([
                    STATE_DIR,
                    "codex",
                    competingAccountB.accountFingerprint,
                    "usage-history.jsonl",
                ]),
            ).query_exists(null),
            false,
            "queued B does not import legacy history between A attempts",
        );
        print("ok - automatic one-time v0.12 migration to the default account");

        await writeCredentials(migrationAuth, "import-account");
        receipt.delete(null);
        Gio.File.prototype.replace_contents_async = async function (...args) {
            if (this.equal(receipt)) {
                await writeCredentials(migrationAuth, "other-import-account");
            }
            return replace.apply(this, args);
        };
        try {
            await assertRejects(
                () => new UsageService().refresh(),
                (error) => error?.kind === "credentials-changed",
                "account changes during migration still stop live refresh",
            );
        } finally {
            Gio.File.prototype.replace_contents_async = replace;
        }
        await writeCredentials(migrationAuth, "import-account");
        receipt.delete(null);
        const migrationFailureService = new UsageService();

        Gio.File.prototype.replace_contents_async = function (...args) {
            if (this.equal(receipt)) {
                throw new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.NO_SPACE, "Disk is full");
            }
            return replace.apply(this, args);
        };

        try {
            const live = await refreshWithStorageFailure(
                migrationFailureService,
                receipt.get_path(),
                "Disk is full",
            );
            assertEqual(live.planType, planType, "migration storage failure permits live usage");

            assertEqual(receipt.query_exists(null), false, "failed import remains retryable");
        } finally {
            Gio.File.prototype.replace_contents_async = replace;
        }
        assertEqual(
            (await collectHistory(migrationFailureService)).length,
            2,
            "the same service retries migration after storage recovers",
        );
        assertEqual(
            JSON.parse(await readFile(receipt.get_path())).completed,
            true,
            "retried migration completes",
        );
        assertEqual(await readFile(HISTORY_PATH), originalLegacy, "legacy history is preserved");
        print("ok - migration storage failure permits live refresh and later recovery");
    } finally {
        Date.now = now;
        Soup.Session.prototype.send_async = send;
        Soup.Session.prototype.send_finish = finishSend;
        Gio.File.prototype.load_contents_async = load;
        Gio.File.prototype.read_async = open;
        Gio.File.prototype.read_finish = finishOpen;
        Gio.File.prototype.replace_contents_async = replace;
    }
} finally {
    GLib.get_user_cache_dir = getCacheDir;
    GLib.get_user_state_dir = getStateDir;
    GLib.get_home_dir = getHomeDir;
    removeTree(Gio.File.new_for_path(directory));
}
