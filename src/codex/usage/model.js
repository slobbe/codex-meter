// @ts-check

import { _, format, n_, N_ } from "../../i18n.js";

/** @typedef {import("../../../types/index.js").UsageSnapshot} UsageSnapshot */
/** @typedef {import("../../../types/index.js").UsageQuota} UsageQuota */

/** @typedef {import("../../../types/index.js").HistoryEntry} HistoryEntry */

/**
 * @param {unknown} limitWindowSeconds
 * @param {boolean} [localized] Keep the default label stable when writing snapshots.
 * @returns {{type: "hour" | "week" | "unknown", label: string}}
 */
export function getUsageWindowMetadata(limitWindowSeconds, localized = false) {
    const text = localized ? _ : N_;
    if (
        typeof limitWindowSeconds !== "number" ||
        !Number.isFinite(limitWindowSeconds) ||
        limitWindowSeconds <= 0
    ) {
        return { type: "unknown", label: text(N_("Usage")) };
    }

    if (limitWindowSeconds % 604_800 === 0) {
        const weeks = limitWindowSeconds / 604_800;
        const label =
            weeks === 1
                ? text(N_("Weekly"))
                : localized
                  ? format(n_("%d week", "%d weeks", weeks), weeks)
                  : `${weeks} weeks`;
        return { type: "week", label };
    }

    if (limitWindowSeconds % 3_600 === 0) {
        const hours = limitWindowSeconds / 3_600;
        const label =
            hours === 1
                ? text(N_("Hourly"))
                : localized
                  ? format(n_("%d hour", "%d hours", hours), hours)
                  : `${hours} hours`;
        return { type: "hour", label };
    }

    const label = localized
        ? format(n_("%d second", "%d seconds", limitWindowSeconds), limitWindowSeconds)
        : limitWindowSeconds === 1
          ? "1 second"
          : `${limitWindowSeconds} seconds`;
    return { type: "unknown", label };
}

/**
 * @param {UsageQuota} [quota]
 * @param {boolean} [deriveFromDuration] Prefer duration metadata to a stored label.
 */
export function getUsageQuotaLabel(quota, deriveFromDuration = false) {
    const seconds = quota?.limitWindowSeconds;
    if (
        seconds != null &&
        (deriveFromDuration ||
            quota?.label === getUsageWindowMetadata(seconds).label ||
            (seconds === 1 && quota?.label === "1 seconds"))
    ) {
        return getUsageWindowMetadata(seconds, true).label;
    }
    return quota?.label ? _(quota.label) : _("Usage");
}

/**
 * @param {UsageQuota} quota
 * @param {UsageQuota[]} quotas All windows in the snapshot, before filtering.
 * @param {(quota: UsageQuota) => string} [labelFor]
 */
export function getDistinctUsageQuotaLabel(quota, quotas, labelFor = getUsageQuotaLabel) {
    const label = labelFor(quota);
    const duplicate = quotas.some((other) => other.id !== quota.id && labelFor(other) === label);
    return duplicate ? `${label} (${quota.id})` : label;
}

/** @param {number} seconds */
export function getUsageWindowId(seconds) {
    return seconds === 18_000 ? "session" : seconds === 604_800 ? "weekly" : `window-${seconds}`;
}

/**
 * @param {UsageQuota} quota
 * @param {Record<string, number>} overrides Skip periods in minutes, by window ID
 */
export function getBankedResetSkipMinutes({ id, limitWindowSeconds }, overrides = {}) {
    if (Object.hasOwn(overrides, id)) return overrides[id];
    if (limitWindowSeconds == null) return 0;

    const baseId = getUsageWindowId(limitWindowSeconds);
    let minutes = limitWindowSeconds === 18_000 ? 30 : limitWindowSeconds === 604_800 ? 720 : 0;
    /** @param {string} key */
    const isDuplicate = (key) => key?.startsWith(`${baseId}-`) && key.endsWith("_window");
    if (id !== baseId) return isDuplicate(id) ? (overrides[baseId] ?? minutes) : minutes;

    // A single window no longer identifies which API field survived. Do not shorten its skip.
    for (const [key, value] of Object.entries(overrides)) {
        if (isDuplicate(key)) minutes = Math.max(minutes, value);
    }
    return minutes;
}

/**
 * @param {UsageQuota} quota
 * @param {number} nowSeconds UNIX timestamp in seconds
 * @param {number} skipMinutes
 * @returns {number | null} Seconds until reset, if within the skip period.
 */
export function getImminentResetSeconds(quota, nowSeconds, skipMinutes) {
    if (quota.resetAt == null) return null;
    const secondsLeft = quota.resetAt - nowSeconds;
    return secondsLeft > 0 && secondsLeft <= skipMinutes * 60 ? secondsLeft : null;
}

/** @param {UsageQuota[]} quotas */
export function sortUsageQuotas(quotas) {
    /** @param {UsageQuota} quota */
    const duration = ({ limitWindowSeconds }) =>
        typeof limitWindowSeconds === "number" &&
        Number.isFinite(limitWindowSeconds) &&
        limitWindowSeconds > 0
            ? limitWindowSeconds
            : Infinity;

    return [...quotas].sort((left, right) => {
        const leftDuration = duration(left);
        const rightDuration = duration(right);
        return leftDuration < rightDuration ? -1 : leftDuration > rightDuration ? 1 : 0;
    });
}

/**
 * @param {UsageSnapshot} snapshot
 * @returns {HistoryEntry}
 */
export function toHistoryEntry(snapshot) {
    return {
        timestamp: new Date(snapshot.fetchedAt * 1000).toISOString(),
        quotas: snapshot.quotas.map((quota) => ({
            id: quota.id,
            usedPercent: quota.usedPercent,
            used: quota.used,
            limit: quota.limit,
            remaining: quota.remaining,
            resetAt: quota.resetAt,
            limitReached: quota.limitReached,
        })),
    };
}
