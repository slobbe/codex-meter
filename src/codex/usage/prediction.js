// @ts-check

/** @typedef {import("../../../types/index.js").UsageSnapshot} UsageSnapshot */
/** @typedef {import("../../../types/index.js").UsageQuota} UsageQuota */
/** @typedef {import("../../../types/index.js").HistoryEntry} HistoryEntry */
/** @typedef {import("../../../types/index.js").WindowPrediction} WindowPrediction */
/** @typedef {import("../../../types/index.js").UsagePrediction} UsagePrediction */
/** @typedef {UsageQuota & {limitWindowSeconds: number, resetAfterSeconds: number, resetAt: number}} PredictionReadyQuota */

/**
 * @param {HistoryEntry[]} history
 * @param {UsageSnapshot} snapshot
 * @param {number} [first] Start of the retained range. Only pass this for history sorted by valid timestamps.
 * @returns {UsagePrediction}
 */
export function predict(history, snapshot, first) {
    /** @type {Record<string, WindowPrediction>} */
    const quotas = {};

    for (const quota of snapshot.quotas) {
        quotas[quota.id] = predictQuota(history, snapshot, quota, first);
    }

    return { quotas };
}

/**
 * @param {HistoryEntry[]} history
 * @param {UsageSnapshot} snapshot
 * @param {UsageQuota} quota
 * @param {number | undefined} first
 * @returns {WindowPrediction}
 */
function predictQuota(history, snapshot, quota, first) {
    if (!hasPredictionMetadata(quota)) {
        return unknownPrediction();
    }

    const startedAt = snapshot.fetchedAt - (quota.limitWindowSeconds - quota.resetAfterSeconds);
    let oldestAt = Infinity;
    let oldestUsed = 0;
    let latestAt = -Infinity;
    let latestUsed = 0;
    let count = 0;

    /** @param {number} timestamp @param {number | undefined} usedPercent */
    function addSample(timestamp, usedPercent) {
        if (
            !Number.isFinite(usedPercent) ||
            !(timestamp >= startedAt && timestamp <= snapshot.fetchedAt)
        )
            return;
        // Match a stable sort: keep the first oldest sample and the last newest sample.
        if (timestamp < oldestAt) {
            oldestAt = timestamp;
            oldestUsed = Number(usedPercent);
        }
        if (timestamp >= latestAt) {
            latestAt = timestamp;
            latestUsed = Number(usedPercent);
        }
        count++;
    }

    const snapshotAt = new Date(snapshot.fetchedAt * 1000).getTime() / 1000;
    const snapshotIsLatest =
        Number.isFinite(quota.usedPercent) &&
        snapshotAt >= startedAt &&
        snapshotAt <= snapshot.fetchedAt;
    const start = first === undefined ? 0 : findWindowStart(history, first, startedAt);
    for (let index = start; index < history.length; index++) {
        const entry = history[index];
        const timestamp = Date.parse(entry.timestamp) / 1000;
        if (first !== undefined && timestamp > snapshot.fetchedAt) break;
        addSample(timestamp, entry.quotas.find((item) => item.id === quota.id)?.usedPercent);
        // With a valid current sample, only the first matching historical sample matters.
        if (first !== undefined && snapshotIsLatest && count > 0) break;
    }
    addSample(snapshotAt, quota.usedPercent);

    if (count === 0) return unknownPrediction();
    if (oldestUsed > 0 && oldestAt > startedAt) {
        oldestAt = startedAt;
        oldestUsed = 0;
        count++;
    }
    if (count < 2) return unknownPrediction();

    if (latestUsed >= 100) {
        return { estimatedLimitAt: null, trend: "limit reached" };
    }
    if (latestUsed <= oldestUsed) {
        return { estimatedLimitAt: null, trend: "safe" };
    }

    const secondsPerPercent = (latestAt - oldestAt) / (latestUsed - oldestUsed);
    const limitAt = latestAt + (100 - latestUsed) * secondsPerPercent;
    if (!Number.isFinite(limitAt)) {
        return { estimatedLimitAt: null, trend: "safe" };
    }
    return {
        estimatedLimitAt: limitAt,
        trend: limitAt < quota.resetAt ? "unsafe" : "safe",
    };
}

/** @param {HistoryEntry[]} history @param {number} first @param {number} startedAt */
function findWindowStart(history, first, startedAt) {
    let end = history.length;
    while (first < end) {
        const middle = Math.floor((first + end) / 2);
        if (Date.parse(history[middle].timestamp) / 1000 < startedAt) first = middle + 1;
        else end = middle;
    }
    return first;
}

/**
 * @param {UsageQuota} quota
 * @returns {quota is PredictionReadyQuota}
 */
function hasPredictionMetadata(quota) {
    return (
        Number.isFinite(quota.limitWindowSeconds) &&
        Number.isFinite(quota.resetAfterSeconds) &&
        Number.isFinite(quota.resetAt) &&
        (quota.limitWindowSeconds ?? 0) > 0
    );
}

/** @returns {WindowPrediction} */
function unknownPrediction() {
    return {
        estimatedLimitAt: null,
        trend: "unknown",
    };
}
