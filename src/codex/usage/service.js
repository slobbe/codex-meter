import Gio from "gi://Gio";
import GLib from "gi://GLib";
import { CACHE_DIR, STATE_DIR } from "../../io/paths.js";
import { DEFAULT_CREDENTIALS_PATH } from "../../preferences/settings.js";
import { getCodexCredentials, hasSameCodexAccount, resolveCredentialsPath } from "../auth/auth.js";
import { isCodexError } from "../error.js";
import { callAsync } from "../../io/async.js";
import { isCancellationError, isNotFoundError } from "../../io/files.js";
import { refreshCodexUsage } from "./api.js";
import { UsagePredictor } from "./prediction.js";
import { toHistoryEntry } from "./model.js";
import {
    appendHistoryRow,
    hasSameQuotaValues,
    MAX_HISTORY_ENTRIES,
    normalizeHistoryEntry,
    readHistory,
    rewriteHistory,
} from "./history.js";
import { readSnapshot, SNAPSHOT_PATH, writeSnapshot } from "./snapshot.js";
import { importLegacyUsage } from "./legacy-usage.js";

// Keep the in-memory window in step with the JSONL reader's retention policy.
const MAX_HISTORY_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const HISTORY_COMPACTION_BATCH = 128;
const HISTORY_COMPACTION_INTERVAL_MS = 24 * 60 * 60 * 1000;

export class HistoryAccess {
    #operations = new Map();
    #cancellable = new Gio.Cancellable();
    #ready;
    recoveryVersion = 0;

    constructor(ready = Promise.resolve()) {
        this.#ready = ready;
    }

    stop() {
        this.#cancellable.cancel();
        // A second disable can occur before this generation starts any I/O.
        const drained = Promise.all([this.#ready, ...this.#operations.values()]).then(() => {});
        this.#operations.clear();
        return drained;
    }

    async run(path, operation) {
        this.#cancellable.set_error_if_cancelled();
        // Do not replace a file while another service has it open for append or repair.
        const pending = (this.#operations.get(path) ?? this.#ready).then(() => {
            this.#cancellable.set_error_if_cancelled();
            return operation();
        });
        const settled = pending.catch(() => {});
        this.#operations.set(path, settled);
        try {
            return await pending;
        } finally {
            if (this.#operations.get(path) === settled) this.#operations.delete(path);
        }
    }
}

export class UsageService {
    #historyAccess;
    #history = null;
    #historyDirectory;
    #previousHistoryDirectory = null;
    #previousSnapshotPath = null;
    #usesDefaultCredentials;
    #snapshots = new WeakMap();
    #predictor;
    #predictionAccount = null;

    #legacyImport = null;

    constructor(credentialsPath = DEFAULT_CREDENTIALS_PATH, historyAccess = new HistoryAccess()) {
        this.#historyAccess = historyAccess;
        this.credentialsPath = resolveCredentialsPath(credentialsPath);
        const defaultPath = resolveCredentialsPath(DEFAULT_CREDENTIALS_PATH);
        const storageKey = GLib.canonicalize_filename(this.credentialsPath, null);
        this.#usesDefaultCredentials = storageKey === GLib.canonicalize_filename(defaultPath, null);
        this.snapshotPath = SNAPSHOT_PATH;
        this.#historyDirectory = GLib.build_filenamev([STATE_DIR, "codex"]);
        if (this.credentialsPath !== defaultPath && this.credentialsPath !== storageKey) {
            const previousHash = hashPath(this.credentialsPath);
            this.#previousHistoryDirectory = GLib.build_filenamev([
                this.#historyDirectory,
                previousHash,
            ]);
            this.#previousSnapshotPath = GLib.build_filenamev([
                CACHE_DIR,
                "codex",
                previousHash,
                "snapshot.json",
            ]);
        }
        if (!this.#usesDefaultCredentials) {
            const hash = hashPath(storageKey);
            this.snapshotPath = GLib.build_filenamev([CACHE_DIR, "codex", hash, "snapshot.json"]);
            this.#historyDirectory = GLib.build_filenamev([this.#historyDirectory, hash]);
        }
    }

    async readCachedSnapshot({ cancellable = null, credentials = null } = {}) {
        return this.#readCachedSnapshot(cancellable, credentials, { importLegacy: true });
    }

    async readStoredSnapshot({ cancellable = null } = {}) {
        return this.#readCachedSnapshot(cancellable, null, { importLegacy: false });
    }

    async #readCachedSnapshot(cancellable, credentials, { importLegacy }) {
        try {
            credentials ??= await getCodexCredentials(cancellable, this.credentialsPath);
            const fingerprint = credentials.accountFingerprint;
            if (!fingerprint) return null;
            if (importLegacy) await this.#importLegacyUsage(credentials, cancellable);
            let snapshot = await readSnapshot(cancellable, this.snapshotPath, fingerprint);
            if (!snapshot && this.#previousSnapshotPath) {
                snapshot = await readSnapshot(cancellable, this.#previousSnapshotPath, fingerprint);
            }
            if (!snapshot) return null;
            await getCodexCredentials(cancellable, this.credentialsPath, credentials);
            this.#snapshots.set(snapshot, { credentials });
            return snapshot;
        } catch (error) {
            if (isCancellationError(error)) throw error;
            return null;
        }
    }

    async refresh({ cancellable = null, credentials = null } = {}) {
        cancellable?.set_error_if_cancelled();
        credentials ??= await getCodexCredentials(cancellable, this.credentialsPath);
        try {
            await this.#importLegacyUsage(credentials, cancellable);
        } catch (error) {
            if (
                isCancellationError(error) ||
                (isCodexError(error) &&
                    ["missing-auth", "credentials-changed"].includes(error.kind))
            )
                throw error;
            console.error("Unable to import legacy Codex usage", error);
        }
        const snapshot = await refreshCodexUsage({
            cancellable,
            credentials,
            credentialsPath: this.credentialsPath,
        });
        cancellable?.set_error_if_cancelled();

        let history;
        try {
            history = await this.#appendSnapshotToHistory(snapshot, credentials, cancellable);
        } catch (error) {
            if (
                isCancellationError(error) ||
                (isCodexError(error) &&
                    ["missing-auth", "credentials-changed"].includes(error.kind))
            )
                throw error;
            console.error("Unable to append Codex usage history", error);
        }

        await getCodexCredentials(cancellable, this.credentialsPath, credentials);
        if (credentials.accountFingerprint) {
            try {
                await writeSnapshot(
                    snapshot,
                    cancellable,
                    this.snapshotPath,
                    credentials.accountFingerprint,
                );
            } catch (error) {
                if (isCancellationError(error)) throw error;
                console.error("Unable to write Codex usage snapshot cache", error);
            }
            await getCodexCredentials(cancellable, this.credentialsPath, credentials);
        }
        // Observe every successful poll, even when history coalesces idle intervals.
        this.#snapshots.set(snapshot, {
            credentials,
            prediction: this.#observe(snapshot, credentials, history),
        });
        return snapshot;
    }

    #observe(snapshot, credentials, history, cached = false) {
        const sameAccount = hasSameCodexAccount(credentials, this.#predictionAccount);
        if (sameAccount && !cached) return this.#predictor.update(snapshot);

        const predictor = new UsagePredictor();
        if (history) predictor.restore(snapshot, history.rows, history.first);
        // A late cache read must not replace live state or advance its clock.
        if (!sameAccount && (!cached || snapshot.fetchedAt <= Date.now() / 1000)) {
            this.#predictor = predictor;
            this.#predictionAccount = credentials;
        }
        return predictor.update(snapshot);
    }

    async readHistory({ cancellable = null, credentials = null } = {}) {
        try {
            credentials ??= await getCodexCredentials(cancellable, this.credentialsPath);
            const history = await this.#loadHistory(credentials, cancellable);
            await getCodexCredentials(cancellable, this.credentialsPath, credentials);
            const { rows, first } = history;
            const end = rows.length;
            // Publish a fixed range without copying it. Appends only extend the array;
            // compaction and out-of-order inserts replace it before changing the range.
            return {
                *[Symbol.iterator]() {
                    for (let index = first; index < end; index++) yield rows[index];
                },
            };
        } catch (error) {
            if (isCancellationError(error)) throw error;
            return [];
        }
    }

    async #importLegacyUsage(credentials, cancellable) {
        const fingerprint = credentials.accountFingerprint;
        if (!fingerprint || !this.#usesDefaultCredentials) return;

        // Serialize imports across accounts so they cannot race to claim the receipt.
        while (this.#legacyImport && this.#legacyImport.fingerprint !== fingerprint) {
            const previous = this.#legacyImport;
            await previous.promise.catch(() => {});
            if (this.#legacyImport === previous) this.#legacyImport = null;
            cancellable?.set_error_if_cancelled();
        }
        if (!this.#legacyImport) {
            const attempt = { fingerprint, promise: null };
            this.#legacyImport = attempt;
            const historyPath = GLib.build_filenamev([
                this.#historyDirectory,
                fingerprint,
                "usage-history.jsonl",
            ]);
            attempt.promise = this.#historyAccess
                .run(historyPath, () =>
                    importLegacyUsage({
                        credentialsPath: this.credentialsPath,
                        credentials,
                        historyPath,
                        snapshotPath: this.snapshotPath,
                        cancellable,
                    }),
                )
                .catch((error) => {
                    if (this.#legacyImport === attempt) this.#legacyImport = null;
                    throw error;
                });
        }
        await this.#legacyImport.promise;
    }

    async #loadHistory(credentials, cancellable) {
        cancellable?.set_error_if_cancelled();
        await this.#importLegacyUsage(credentials, cancellable);
        if (!hasSameCodexAccount(this.#history?.credentials, credentials)) {
            const fingerprint = credentials.accountFingerprint;
            const path = fingerprint
                ? GLib.build_filenamev([this.#historyDirectory, fingerprint, "usage-history.jsonl"])
                : null;
            const history = {
                credentials,
                path,
                first: 0,
                discarded: 0,
                compactAfter: Infinity,
                rows: [],
                recoveryError: null,
                recoveryVersion: 0,
            };
            this.#history = history;
            history.loaded = path
                ? this.#historyAccess.run(path, async () => {
                      await this.#readAccountHistory(history, cancellable);
                      history.recoveryVersion = this.#historyAccess.recoveryVersion;
                  })
                : Promise.resolve();
        }
        const history = this.#history;
        try {
            await history.loaded;
        } catch (error) {
            if (this.#history === history) this.#history = null;
            throw error;
        }
        cancellable?.set_error_if_cancelled();
        if (history.recoveryError && this.#history === history) this.#history = null;
        this.#pruneHistory(history);
        return history;
    }

    async #readAccountHistory(history, cancellable) {
        const { path, credentials } = history;
        if (this.#previousHistoryDirectory) {
            const destination = Gio.File.new_for_path(path);
            try {
                const rows = await this.#recoverAliasHistory(destination, credentials, cancellable);
                if (rows) {
                    history.rows = rows;
                    return;
                }
            } catch (error) {
                if (
                    isCancellationError(error) ||
                    !(await historyFileInfo(destination, cancellable))
                )
                    throw error;
                // Serve canonical data without repairing or appending over a failed recovery.
                history.recoveryError = error;
            }
        }
        history.rows = await readHistory(path, cancellable, !history.recoveryError);
    }

    async #recoverAliasHistory(destination, credentials, cancellable) {
        const previousPath = GLib.build_filenamev([
            this.#previousHistoryDirectory,
            credentials.accountFingerprint,
            "usage-history.jsonl",
        ]);
        const previous = await readHistory(previousPath, cancellable, false);
        if (!previous.length) return null;

        const path = destination.get_path();
        const info = await historyFileInfo(destination, cancellable);
        const current = info ? await readHistory(path, cancellable, false) : [];
        const canonical = new Map(current.map((row) => [JSON.stringify(row), row]));
        const alias = new Map(previous.map((row) => [JSON.stringify(row), row]));
        for (const key of canonical.keys()) alias.delete(key);
        // At the retention limit, prefer canonical rows when timestamps tie.
        const rows = [...alias.values(), ...canonical.values()]
            .sort(compareHistoryTimestamps)
            .slice(-MAX_HISTORY_ENTRIES);
        if (
            rows.length === current.length &&
            rows.every((row) => canonical.has(JSON.stringify(row)))
        )
            return current;

        // Use the normal private writer to validate the storage directory and stage complete JSONL.
        const stagingPath = `${path}.${GLib.uuid_string_random()}.tmp`;
        const staging = Gio.File.new_for_path(stagingPath);
        try {
            await rewriteHistory(rows, stagingPath, cancellable);
            const [, bytes] = info ? await callAsync(staging, "load_contents", cancellable) : [];
            await getCodexCredentials(cancellable, this.credentialsPath, credentials);
            this.#historyAccess.recoveryVersion++;
            if (info) {
                const latest = await historyFileInfo(destination, cancellable);
                const etag = info.get_etag();
                if (!etag || !latest || historyFileVersion(info) !== historyFileVersion(latest))
                    throw new Error("Canonical history changed during recovery");
                await callAsync(
                    destination,
                    "replace_contents",
                    bytes,
                    etag,
                    false,
                    Gio.FileCreateFlags.REPLACE_DESTINATION | Gio.FileCreateFlags.PRIVATE,
                    cancellable,
                );
            } else {
                await callAsync(
                    staging,
                    "move",
                    destination,
                    Gio.FileCopyFlags.NO_FALLBACK_FOR_MOVE,
                    GLib.PRIORITY_DEFAULT,
                    cancellable,
                    null,
                );
            }
        } finally {
            await callAsync(staging, "delete", GLib.PRIORITY_DEFAULT, null).catch((error) => {
                if (!isNotFoundError(error)) {
                    console.error("Unable to remove staged credential history", error);
                }
            });
        }
        return rows;
    }

    #pruneHistory(history) {
        const now = Date.now();
        const minTimestamp = now - MAX_HISTORY_AGE_MS;
        const first = history.first;
        while (
            history.first < history.rows.length &&
            (history.rows.length - history.first > MAX_HISTORY_ENTRIES ||
                Date.parse(history.rows[history.first].timestamp) < minTimestamp)
        ) {
            history.first++;
        }
        if (history.first !== first) {
            if (!history.discarded) history.compactAfter = now + HISTORY_COMPACTION_INTERVAL_MS;
            history.discarded += history.first - first;
        }
        if (history.first >= HISTORY_COMPACTION_BATCH) {
            history.rows = history.rows.slice(history.first);
            history.first = 0;
        }
    }

    async #appendSnapshotToHistory(snapshot, credentials, cancellable) {
        const row = normalizeHistoryEntry(toHistoryEntry(snapshot));
        if (!row) return;
        const history = await this.#loadHistory(credentials, cancellable);
        if (history.recoveryError) throw history.recoveryError;
        const persist = async () => {
            await getCodexCredentials(cancellable, this.credentialsPath, credentials);
            if (this.#history !== history) return;
            await this.#persistHistoryRow(history, row, snapshot.quotas, cancellable);
        };
        if (history.path) await this.#historyAccess.run(history.path, persist);
        else await persist();
        return history;
    }

    async #persistHistoryRow(history, row, quotas, cancellable) {
        const count = history.rows.length - history.first;
        const lastRow = count ? history.rows.at(-1) : null;
        const allExpired = !count && history.discarded > 0;
        // After a clock rollback, a full window may already contain only newer rows.
        const minTimestamp = Date.now() - MAX_HISTORY_AGE_MS;
        const append = [];
        if (
            Date.parse(row.timestamp) >= minTimestamp &&
            (count < MAX_HISTORY_ENTRIES ||
                compareHistoryTimestamps(row, history.rows[history.first]) >= 0)
        ) {
            const pending = history.pendingRow;
            const unchanged = lastRow && hasSameQuotaValues(lastRow, row);
            // Keep flat intervals connected for both the hourly grid and every forecast.
            const checkpointMs = unchanged
                ? Math.min(60 * 60, UsagePredictor.shortestGapSeconds(quotas)) * 1000
                : 0;
            if (
                pending &&
                Date.parse(pending.timestamp) >= minTimestamp &&
                compareHistoryTimestamps(row, pending) > 0 &&
                (!unchanged || compareHistoryTimestamps(row, lastRow) > checkpointMs)
            ) {
                append.push(pending);
                history.pendingRow = null;
            }
            const anchor = append.at(-1) ?? lastRow;
            if (!unchanged || compareHistoryTimestamps(row, anchor) >= checkpointMs) {
                append.push(row);
                history.pendingRow = null;
            } else if (compareHistoryTimestamps(row, history.pendingRow ?? anchor) > 0) {
                history.pendingRow = row;
            }
        }

        if (append.length) {
            history.rows.push(...append);
            if (lastRow && compareHistoryTimestamps(lastRow, row) > 0) {
                history.rows = history.rows.slice(history.first).sort(compareHistoryTimestamps);
                history.first = 0;
            }
            this.#pruneHistory(history);
        }
        if (!history.path) return;
        try {
            // Allow a small batch of expired rows on disk instead of rewriting on every rollover.
            if (
                allExpired ||
                history.discarded >= HISTORY_COMPACTION_BATCH ||
                Date.now() >= history.compactAfter
            ) {
                let retained = history.rows.slice(history.first);
                // A recovery since this load may have written rows outside this service's cache.
                const recoveryVersion = this.#historyAccess.recoveryVersion;
                if (history.recoveryVersion !== recoveryVersion) {
                    const rows = await readHistory(history.path, cancellable, false);
                    rows.push(...append);
                    retained = rows.sort(compareHistoryTimestamps).slice(-MAX_HISTORY_ENTRIES);
                    await getCodexCredentials(
                        cancellable,
                        this.credentialsPath,
                        history.credentials,
                    );
                }
                await rewriteHistory(retained, history.path, cancellable);
                history.rows = retained;
                history.first = 0;
                history.recoveryVersion = recoveryVersion;
                history.discarded = 0;
                history.compactAfter = Infinity;
            } else if (append.length) {
                await appendHistoryRow(append, history.path, cancellable);
            }
            cancellable?.set_error_if_cancelled();
        } catch (error) {
            // An interrupted write may have changed the file. Reload it on the next use.
            if (this.#history === history) this.#history = null;
            throw error;
        }
    }

    async predict(snapshot, { cancellable = null, credentials = null } = {}) {
        cancellable?.set_error_if_cancelled();
        credentials ??= await getCodexCredentials(cancellable, this.credentialsPath);
        const currentSnapshot =
            snapshot ?? (await this.readCachedSnapshot({ cancellable, credentials }));
        const record = this.#snapshots.get(currentSnapshot);
        if (!hasSameCodexAccount(credentials, record?.credentials)) {
            throw new Error("No snapshot available for the current account");
        }
        let history;
        if (!record.prediction) {
            try {
                history = await this.#loadHistory(credentials, cancellable);
            } catch (error) {
                if (isCancellationError(error)) throw error;
                // A missing history must not hide an exhausted quota.
            }
        }
        await getCodexCredentials(cancellable, this.credentialsPath, credentials);
        record.prediction ??= this.#observe(currentSnapshot, credentials, history, true);
        return record.prediction;
    }
}

async function historyFileInfo(file, cancellable) {
    try {
        return await callAsync(
            file,
            "query_info",
            "standard::type,standard::size,etag::value,unix::device,unix::inode,unix::nlink",
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT,
            cancellable,
        );
    } catch (error) {
        if (isNotFoundError(error)) return null;
        throw error;
    }
}

function historyFileVersion(info) {
    if (
        info.get_file_type() !== Gio.FileType.REGULAR ||
        info.get_attribute_uint32("unix::nlink") !== 1
    )
        throw new Error("Not a safe canonical history file");
    return [
        info.get_etag(),
        info.get_size(),
        info.get_attribute_uint32("unix::device"),
        info.get_attribute_uint64("unix::inode"),
    ].join(":");
}

function hashPath(path) {
    return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, path, -1);
}

function compareHistoryTimestamps(left, right) {
    return Date.parse(left.timestamp) - Date.parse(right.timestamp);
}
