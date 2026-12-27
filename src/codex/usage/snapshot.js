import GLib from "gi://GLib";
import { CACHE_DIR } from "../../io/paths.js";
import { isCancellationError, readJsonFile, writeJsonFile } from "../../io/files.js";

export const SNAPSHOT_PATH = GLib.build_filenamev([CACHE_DIR, "codex", "snapshot.json"]);

export async function writeSnapshot(
    snapshot,
    cancellable = null,
    path = SNAPSHOT_PATH,
    accountFingerprint = null,
) {
    const data = accountFingerprint ? { accountFingerprint, snapshot } : snapshot;
    await writeJsonFile(path, data, cancellable);
}

export async function readSnapshot(
    cancellable = null,
    path = SNAPSHOT_PATH,
    accountFingerprint = null,
) {
    try {
        const raw = await readJsonFile(path, cancellable);
        const snapshot = accountFingerprint
            ? raw?.accountFingerprint === accountFingerprint && raw.snapshot
            : raw;
        return isUsageSnapshot(snapshot) ? snapshot : null;
    } catch (error) {
        if (isCancellationError(error)) throw error;
        return null;
    }
}

function isUsageSnapshot(value) {
    if (!value || typeof value !== "object") {
        return false;
    }
    const snapshot = value;
    return (
        isFiniteNumber(snapshot.fetchedAt) &&
        typeof snapshot.planType === "string" &&
        isOptionalFiniteNumber(snapshot.bankedResetCount) &&
        Array.isArray(snapshot.quotas) &&
        snapshot.quotas.length > 0 &&
        snapshot.quotas.every(isUsageQuota)
    );
}

function isUsageQuota(value) {
    if (!value || typeof value !== "object") {
        return false;
    }
    const quota = value;
    return (
        typeof quota.id === "string" &&
        quota.id.length > 0 &&
        typeof quota.label === "string" &&
        quota.label.length > 0 &&
        isFiniteNumber(quota.usedPercent) &&
        (quota.limitWindowSeconds == null ||
            (isFiniteNumber(quota.limitWindowSeconds) && quota.limitWindowSeconds > 0)) &&
        isOptionalFiniteNumber(quota.resetAfterSeconds) &&
        isOptionalFiniteNumber(quota.resetAt)
    );
}

function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}

function isOptionalFiniteNumber(value) {
    return value === undefined || value === null || isFiniteNumber(value);
}
