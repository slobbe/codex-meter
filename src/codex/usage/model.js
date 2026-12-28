import { _, format, n_, N_ } from "../../i18n.js";

// Keep snapshot labels stable; translate only for localized display.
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

// Prefer duration metadata when requested, rather than relying on a possibly stale stored label.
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

// Compare against all snapshot windows before filtering so duplicate labels stay distinct.
export function getDistinctUsageQuotaLabel(quota, quotas, labelFor = getUsageQuotaLabel) {
    const label = labelFor(quota);
    const duplicate = quotas.some((other) => other.id !== quota.id && labelFor(other) === label);
    return duplicate ? `${label} (${quota.id})` : label;
}

export function getUsageWindowId(seconds) {
    return seconds === 18_000 ? "session" : seconds === 604_800 ? "weekly" : `window-${seconds}`;
}

// Overrides are skip periods in minutes, keyed by usage-window ID.
export function getBankedResetSkipMinutes({ id, limitWindowSeconds }, overrides = {}) {
    if (Object.hasOwn(overrides, id)) return overrides[id];
    if (limitWindowSeconds == null) return 0;

    const baseId = getUsageWindowId(limitWindowSeconds);
    let minutes = limitWindowSeconds === 18_000 ? 30 : limitWindowSeconds === 604_800 ? 720 : 0;
    const isDuplicate = (key) => key?.startsWith(`${baseId}-`) && key.endsWith("_window");
    if (id !== baseId) return isDuplicate(id) ? (overrides[baseId] ?? minutes) : minutes;

    // A single window no longer identifies which API field survived. Do not shorten its skip.
    for (const [key, value] of Object.entries(overrides)) {
        if (isDuplicate(key)) minutes = Math.max(minutes, value);
    }
    return minutes;
}

// nowSeconds is a UNIX timestamp; return seconds remaining only inside the skip period.
export function getImminentResetSeconds(quota, nowSeconds, skipMinutes) {
    if (quota.resetAt == null) return null;
    const secondsLeft = quota.resetAt - nowSeconds;
    return secondsLeft > 0 && secondsLeft <= skipMinutes * 60 ? secondsLeft : null;
}

export function sortUsageQuotas(quotas) {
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

// Snapshot timestamps (fetchedAt and resetAt) use UNIX seconds; history timestamps are ISO strings.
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
