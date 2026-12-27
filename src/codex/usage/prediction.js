// @ts-check

/** @typedef {import("../../../types/index.js").HistoryEntry} HistoryEntry */
/** @typedef {import("../../../types/index.js").UsageSnapshot} UsageSnapshot */
/** @typedef {import("../../../types/index.js").UsageQuota} UsageQuota */
/** @typedef {import("../../../types/index.js").WindowPrediction} WindowPrediction */
/** @typedef {import("../../../types/index.js").UsagePrediction} UsagePrediction */
/** @typedef {{start: number, at: number, used: number, resetAt: number, duration: number, rate: number | null}} WindowState */

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const HALF_LIFE_RATIO = 0.05;
const WARM_UP_RATIO = 1 / 30;
const MAX_GAP_RATIO = 0.15;

/** @param {number} duration Window duration in seconds. */
function halfLifeSeconds(duration) {
    return Math.min(24 * HOUR, Math.max(5 * MINUTE, duration * HALF_LIFE_RATIO));
}

/** @param {number} duration */
function warmUpSeconds(duration) {
    return Math.min(HOUR, Math.max(10 * MINUTE, duration * WARM_UP_RATIO));
}

/** @param {number} duration */
function maxGapSeconds(duration) {
    // Leave room for scheduling delays at the longest polling interval (30 minutes).
    return Math.min(24 * HOUR, Math.max(45 * MINUTE, duration * MAX_GAP_RATIO));
}

/** @param {UsageQuota[]} quotas */
function longestGapSeconds(quotas) {
    return Math.max(...quotas.map((q) => maxGapSeconds(q.limitWindowSeconds ?? 0)));
}

export class UsagePredictor {
    /** @type {Map<string, WindowState>} */
    #windows = new Map();

    /** @param {UsageQuota[]} quotas */
    static shortestGapSeconds(quotas) {
        let shortest = Infinity;
        for (const quota of quotas)
            shortest = Math.min(shortest, maxGapSeconds(quota.limitWindowSeconds ?? 0));
        return shortest;
    }

    /**
     * Replay only the connected tail of the account's chronological history.
     * The caller supplies the current reading separately, even if it is already on disk.
     * @param {UsageSnapshot} snapshot
     * @param {HistoryEntry[]} rows
     * @param {number} first First retained row.
     */
    restore({ fetchedAt, quotas }, rows, first = 0) {
        const windows = new Map(quotas.map((quota) => [quota.id, quota]));
        const earliest = Math.min(
            ...quotas.map((q) => (q.resetAt ?? fetchedAt) - (q.limitWindowSeconds ?? 0) - 1),
        );
        // Stop only when no window can use older rows. Each window checks its own gaps below.
        const longestGap = longestGapSeconds(quotas);
        let next = fetchedAt;
        let index = rows.length;
        while (index > first) {
            const at = Date.parse(rows[index - 1].timestamp) / 1000;
            if (at < earliest || next - at > longestGap) break;
            if (Number.isSafeInteger(at) && at < next) next = at;
            index--;
        }
        for (; index < rows.length; index++) {
            const row = rows[index];
            const at = Date.parse(row.timestamp) / 1000;
            if (at >= fetchedAt) break;
            for (const { id, usedPercent, resetAt } of row.quotas) {
                const quota = windows.get(id);
                if (
                    !quota?.resetAt ||
                    !quota.limitWindowSeconds ||
                    resetAt == null ||
                    !Number.isFinite(resetAt) ||
                    Math.abs(resetAt - quota.resetAt) > 1 ||
                    at < quota.resetAt - quota.limitWindowSeconds - 1
                )
                    continue;
                this.#observe(quota, at, usedPercent);
            }
        }
    }

    /** @param {UsageSnapshot} snapshot @returns {UsagePrediction} */
    update({ fetchedAt, quotas }) {
        for (const [id, state] of this.#windows) {
            if (
                Number.isSafeInteger(fetchedAt) &&
                fetchedAt - state.at > maxGapSeconds(state.duration)
            )
                this.#windows.delete(id);
        }
        return {
            quotas: Object.fromEntries(
                quotas.map((quota) => [
                    quota.id,
                    forecast(this.#observe(quota, fetchedAt, quota.usedPercent)),
                ]),
            ),
        };
    }

    /** @param {UsageQuota} quota @param {number} at @param {number} used @returns {WindowState | null} */
    #observe({ id, resetAt, limitWindowSeconds, resetAfterSeconds }, at, used) {
        const previous = this.#windows.get(id);
        if (
            !Number.isSafeInteger(at) ||
            at < 0 ||
            !Number.isFinite(used) ||
            used < 0 ||
            used > 100 ||
            resetAt == null ||
            !Number.isFinite(resetAt) ||
            resetAt <= at ||
            limitWindowSeconds == null ||
            !Number.isFinite(limitWindowSeconds) ||
            limitWindowSeconds <= 0 ||
            !Number.isFinite(resetAfterSeconds) ||
            (resetAfterSeconds ?? 0) <= 0 ||
            (previous && at < previous.at)
        )
            return null;

        // The API can round the same reset time differently by one second.
        const sameWindow =
            previous &&
            previous.duration === limitWindowSeconds &&
            Math.abs(resetAt - previous.resetAt) <= 1;
        if (previous && at === previous.at) {
            // A live refresh can return the same reading as the startup cache.
            if (sameWindow && used === previous.used) return previous;
            if (used !== 100) return null;
            // Report exhaustion without replacing the baseline for the next timed sample.
            return { start: at, at, used, resetAt, duration: limitWindowSeconds, rate: null };
        }
        let start = at;
        let rate = null;
        if (
            sameWindow &&
            at - previous.at <= maxGapSeconds(limitWindowSeconds) &&
            used >= previous.used
        ) {
            start = previous.start;
            const dt = at - previous.at;
            // Include flat intervals: a one-point step after a plateau is not a new baseline.
            const sample = (used - previous.used) / dt;
            const alpha = 1 - 2 ** (-dt / halfLifeSeconds(limitWindowSeconds));
            rate = previous.rate === null ? sample : alpha * sample + (1 - alpha) * previous.rate;
        }
        const state = { start, at, used, resetAt, duration: limitWindowSeconds, rate };
        this.#windows.set(id, state);
        return state;
    }
}

/** @param {WindowState | null} state @returns {WindowPrediction} */
function forecast(state) {
    if (!state) return { trend: "unknown", estimatedLimitAt: null };
    const { start, at, used, resetAt, rate } = state;
    if (used === 100) return { trend: "limit reached", estimatedLimitAt: null };
    if (at - start < warmUpSeconds(state.duration) || rate === null || !Number.isFinite(rate))
        return { trend: "unknown", estimatedLimitAt: null };
    if (rate === 0) return { trend: "safe", estimatedLimitAt: null };
    const estimatedLimitAt = at + (100 - used) / rate;
    if (estimatedLimitAt >= resetAt) return { trend: "safe", estimatedLimitAt: null };
    return { trend: "unsafe", estimatedLimitAt };
}

/** @param {UsageSnapshot} snapshot @param {UsagePrediction | null} prediction */
export function currentPrediction(snapshot, prediction, now = Date.now() / 1000) {
    if (!prediction || snapshot.fetchedAt === undefined) return prediction;
    const age = now - snapshot.fetchedAt;
    if (!Number.isFinite(age) || age < 0 || age > longestGapSeconds(snapshot.quotas)) return null;
    /** @type {Record<string, WindowPrediction>} */
    const quotas = {};
    for (const { id, resetAt, limitWindowSeconds } of snapshot.quotas) {
        if (age > maxGapSeconds(limitWindowSeconds ?? 0)) continue;
        const result = prediction.quotas[id];
        if (!result || resetAt == null || resetAt <= now) continue;
        if (result.estimatedLimitAt !== null && result.estimatedLimitAt <= now) continue;
        quotas[id] = result;
    }
    return { quotas };
}
