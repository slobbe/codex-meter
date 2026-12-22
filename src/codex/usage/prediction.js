// @ts-check

/** @typedef {import("../../../types/index.js").UsageSnapshot} UsageSnapshot */
/** @typedef {import("../../../types/index.js").UsageQuota} UsageQuota */
/** @typedef {import("../../../types/index.js").WindowPrediction} WindowPrediction */
/** @typedef {import("../../../types/index.js").UsagePrediction} UsagePrediction */
/** @typedef {{start: number, at: number, used: number, resetAt: number, rate: number | null}} WindowState */

const HALF_LIFE_SECONDS = 15 * 60;
const WARM_UP_SECONDS = 10 * 60;
// Allow for delays at the longest supported polling interval (30 minutes).
const MAX_GAP_SECONDS = 45 * 60;

export class UsagePredictor {
    /** @type {Map<string, WindowState>} */
    #windows = new Map();

    /** @param {UsageSnapshot} snapshot @returns {UsagePrediction} */
    update({ fetchedAt, quotas }) {
        for (const [id, state] of this.#windows) {
            if (Number.isSafeInteger(fetchedAt) && fetchedAt - state.at > MAX_GAP_SECONDS)
                this.#windows.delete(id);
        }
        return {
            quotas: Object.fromEntries(
                quotas.map((quota) => [quota.id, this.#observe(quota, fetchedAt)]),
            ),
        };
    }

    /** @param {UsageQuota} quota @param {number} at @returns {WindowPrediction} */
    #observe({ id, usedPercent: used, resetAt, limitWindowSeconds, resetAfterSeconds }, at) {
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
            !Number.isFinite(limitWindowSeconds) ||
            (limitWindowSeconds ?? 0) <= 0 ||
            !Number.isFinite(resetAfterSeconds) ||
            (resetAfterSeconds ?? 0) <= 0 ||
            (previous && at <= previous.at)
        )
            return { trend: "unknown", estimatedLimitAt: null };

        let start = at;
        let rate = null;
        // The API can round the same reset time differently by one second.
        if (previous && Math.abs(resetAt - previous.resetAt) <= 1 && used >= previous.used) {
            start = previous.start;
            const dt = at - previous.at;
            // Include flat intervals: a one-point step after a plateau is not a new baseline.
            const sample = (used - previous.used) / dt;
            const alpha = 1 - 2 ** (-dt / HALF_LIFE_SECONDS);
            rate = previous.rate === null ? sample : alpha * sample + (1 - alpha) * previous.rate;
        }
        this.#windows.set(id, { start, at, used, resetAt, rate });
        if (used === 100) return { trend: "limit reached", estimatedLimitAt: null };
        if (at - start < WARM_UP_SECONDS || rate === null || !Number.isFinite(rate))
            return { trend: "unknown", estimatedLimitAt: null };
        if (rate === 0) return { trend: "safe", estimatedLimitAt: null };
        const estimatedLimitAt = at + (100 - used) / rate;
        if (estimatedLimitAt >= resetAt) return { trend: "safe", estimatedLimitAt: null };
        return { trend: "unsafe", estimatedLimitAt };
    }
}

/** @param {UsageSnapshot} snapshot @param {UsagePrediction | null} prediction */
export function currentPrediction(snapshot, prediction, now = Date.now() / 1000) {
    if (!prediction || snapshot.fetchedAt === undefined) return prediction;
    const age = now - snapshot.fetchedAt;
    if (!Number.isFinite(age) || age < 0 || age > MAX_GAP_SECONDS) return null;
    /** @type {Record<string, WindowPrediction>} */
    const quotas = {};
    for (const { id, resetAt } of snapshot.quotas) {
        const result = prediction.quotas[id];
        if (!result || resetAt == null || resetAt <= now) continue;
        if (result.estimatedLimitAt !== null && result.estimatedLimitAt <= now) continue;
        quotas[id] = result;
    }
    return { quotas };
}
