import { _, format, N_ } from "../i18n.js";
import {
    getDistinctUsageQuotaLabel,
    getUsageQuotaLabel,
    sortUsageQuotas,
} from "../codex/usage/model.js";
import { createActivityGridViewModel } from "./activity-grid-model.js";
import { currentPrediction } from "../codex/usage/prediction.js";

export function createPanelBarViewModel(settings, snapshot, errorMessage, prediction = null) {
    if (errorMessage || !snapshot) {
        const loading = !errorMessage;
        return {
            bars: [],
            showBars: false,
            showLabel: loading,
            label: loading ? "--" : "",
            accessibleDescription: loading ? _("Loading usage") : _("Usage unavailable"),
        };
    }
    prediction = currentPrediction(snapshot, prediction);
    const quotas = sortUsageQuotas(snapshot.quotas);
    const percentDisplayMode = settings.percentDisplayMode;
    const showBars =
        ["bars", "circular-bars"].includes(settings.topPanelDisplayMode) && quotas.length > 0;
    const showLabel = !showBars && quotas.length > 0;
    return {
        bars: quotas.map((quota) => {
            const percentValue = normalizePercent(quota.usedPercent);
            return {
                id: quota.id,
                percentValue,
                displayPercentValue: displayNormalizedPercent(percentValue, percentDisplayMode),
                colorStyleClass: getPaceColorStyleClass(prediction?.quotas?.[quota.id]),
            };
        }),
        showBars,
        showLabel,
        label: showLabel
            ? quotas
                  .map((quota) => formatPercentForDisplay(quota.usedPercent, percentDisplayMode))
                  .join("/")
            : "",
        accessibleDescription: quotas.length
            ? quotas
                  .map((quota) => {
                      const value = Number.isFinite(quota.usedPercent)
                          ? formatUsageValue(
                                formatPercentForDisplay(quota.usedPercent, percentDisplayMode),
                                percentDisplayMode,
                            )
                          : _("unavailable");
                      const label = getDistinctUsageQuotaLabel(quota, quotas);
                      const usage = format(_("%s: %s"), label, value);
                      const pace = showBars
                          ? formatLimitPrediction(prediction?.quotas?.[quota.id], quota)
                          : "";
                      return pace ? `${usage}. ${pace}` : usage;
                  })
                  .join(". ")
            : _("Usage unavailable"),
    };
}

export function createMenuViewModel(
    settings,
    snapshot,
    prediction,
    history = [],
    errorMessage = null,
    cachedFailureMessage = null,
) {
    const { percentDisplayMode = "used" } = settings;
    const refreshLabel = Number.isFinite(snapshot?.fetchedAt)
        ? format(_("Last refreshed at %s"), formatUnixTimestamp(snapshot.fetchedAt, false))
        : _("Not refreshed yet");
    if (errorMessage || !snapshot) {
        return {
            errorMessage: errorMessage || null,
            statusTitle: null,
            statusMessage: null,
            loading: !errorMessage,
            usageItems: [],
            accountType: "--",
            refreshLabel,
            trend: createActivityGridViewModel(null),
        };
    }
    prediction = currentPrediction(snapshot, prediction);
    const quotas = sortUsageQuotas(snapshot.quotas);
    return {
        errorMessage: null,
        statusTitle: cachedFailureMessage ? _("Showing cached data") : null,
        statusMessage: cachedFailureMessage
            ? format(_("Refresh failed: %s"), cachedFailureMessage)
            : null,
        loading: false,
        usageItems: quotas.map((quota) =>
            createQuotaRowViewModel(
                quota,
                quotas,
                prediction?.quotas?.[quota.id],
                percentDisplayMode,
            ),
        ),
        accountType: formatPlan(snapshot.planType),
        refreshLabel,
        trend: createActivityGridViewModel(snapshot, history),
    };
}

function createQuotaRowViewModel(quota, quotas, prediction, percentDisplayMode) {
    const percentValue = normalizePercent(quota.usedPercent);
    const displayPercentValue = displayNormalizedPercent(percentValue, percentDisplayMode);
    const baseline = calculateBaselinePercent(quota);
    return {
        id: quota.id,
        visible: true,
        title: getDistinctUsageQuotaLabel(quota, quotas, (q) => getUsageQuotaLabel(q, true)),
        value: Number.isFinite(quota.usedPercent) ? formatPercent(displayPercentValue) : "--",
        prediction: formatLimitPrediction(prediction, quota),
        reset: formatReset(quota),
        percentValue,
        displayPercentValue,
        displayBaselinePercentValue:
            baseline === null ? null : displayNormalizedPercent(baseline, percentDisplayMode),
        percentLabel: percentDisplayMode,
        predictionStyle: getPredictionStyleClass(prediction),
        colorStyleClass: getPaceColorStyleClass(prediction),
    };
}

export function calculateBarFillWidth(trackWidth, percentValue) {
    if (trackWidth <= 0) return 0;
    return Math.round(trackWidth * (normalizePercent(percentValue) / 100));
}

export function calculateBarMarkerPosition(trackWidth, markerWidth, percentValue) {
    if (trackWidth <= 0 || !Number.isFinite(percentValue)) return 0;
    const usableWidth = Math.max(0, trackWidth - Math.max(0, markerWidth));
    return Math.round(usableWidth * (normalizePercent(percentValue) / 100));
}

export function calculateBaselinePercent(quota) {
    if (!quota) return null;
    const { limitWindowSeconds } = quota;
    const resetAfterSeconds = secondsUntil(quota.resetAt) ?? quota.resetAfterSeconds;
    if (
        !Number.isFinite(limitWindowSeconds) ||
        !Number.isFinite(resetAfterSeconds) ||
        limitWindowSeconds <= 0
    ) {
        return null;
    }
    return normalizePercent(((limitWindowSeconds - resetAfterSeconds) / limitWindowSeconds) * 100);
}

function getPaceColorStyleClass(prediction) {
    switch (prediction?.trend) {
        case "limit reached":
            return "cx-color-exhausted";
        case "unsafe":
            return "cx-color-warning";
        default:
            return "cx-color-safe";
    }
}

export function formatPercent(value) {
    return Number.isFinite(value) ? `${Math.round(value * 10) / 10}%` : "--";
}

export function formatPercentForDisplay(value, displayMode) {
    if (!Number.isFinite(value)) return "--";
    return formatPercent(convertPercentForDisplay(value, displayMode));
}

export function convertPercentForDisplay(value, displayMode) {
    return displayNormalizedPercent(normalizePercent(value), displayMode);
}

function displayNormalizedPercent(percent, displayMode) {
    return displayMode === "left" ? 100 - percent : percent;
}

export function formatReset(quota) {
    if (!quota) return _("resets in --");
    if (quota.resetDescription) return quota.resetDescription;
    const useDate = quota.limitWindowSeconds >= 86_400;
    const relative = formatDuration(secondsUntil(quota.resetAt) ?? quota.resetAfterSeconds);
    const absolute = formatUnixTimestamp(quota.resetAt, useDate);
    if (relative === "--" && absolute === "--") return _("resets in --");
    if (relative === "--") return format(_("resets in --\n(%s)"), absolute);
    if (absolute === "--") return format(_("resets in %s"), relative);
    return format(_("resets in %s\n(%s)"), relative, absolute);
}

export function formatDuration(totalSeconds) {
    if (!Number.isFinite(totalSeconds)) return "--";
    let remaining = Math.max(0, Math.floor(totalSeconds));
    const days = Math.floor(remaining / 86400);
    remaining %= 86400;
    const hours = Math.floor(remaining / 3600);
    remaining %= 3600;
    const minutes = Math.floor(remaining / 60);
    if (days > 0) return hours > 0 ? format(_("%dd %dh"), days, hours) : format(_("%dd"), days);
    if (hours > 0)
        return minutes > 0 ? format(_("%dh %dm"), hours, minutes) : format(_("%dh"), hours);
    return format(_("%dm"), minutes);
}

/**
 * Format a UNIX timestamp given in seconds into time or datetime string
 *
 * @param value UNIX timestamp in seconds
 * @param date whether to format a datetime or time only
 * @returns formatted string
 */
export function formatUnixTimestamp(value, date = true) {
    if (!Number.isFinite(value)) return "--";
    const timestamp = new Date(value * 1000);
    if (Number.isNaN(timestamp.getTime())) return "--";
    return formatTimestamp(timestamp, date);
}

/**
 * Format an ISO timestamp or Date into a time or datetime string
 *
 * @param value ISO timestamp or Date
 * @param date whether to format a datetime or time only
 * @returns formatted string
 */
export function formatTimestamp(value, date = true) {
    if (!value) return "--";
    const options = date
        ? { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }
        : { hour: "numeric", minute: "2-digit" };
    const format = new Intl.DateTimeFormat(undefined, options);
    try {
        return format.format(value instanceof Date ? value : new Date(value));
    } catch (_error) {
        return "--";
    }
}

/**
 * Calculate seconds from now until timestamp
 *
 * @param unixTimestamp UNIX timestamp in seconds
 */
export function secondsUntil(unixTimestamp) {
    if (!Number.isFinite(unixTimestamp)) return null;
    return Math.max(0, Math.round(unixTimestamp - Date.now() / 1000));
}

export function formatLimitPrediction(prediction, quota) {
    if (prediction?.trend === "limit reached") return _("Quota exhausted");
    if (prediction?.trend === "safe") return _("At this pace: lasts until reset");
    if (prediction?.trend !== "unsafe" || !Number.isFinite(prediction.estimatedLimitAt)) {
        return "";
    }
    if (Number.isFinite(quota?.resetAt)) {
        const secondsBeforeReset = Math.max(
            0,
            Math.round(quota.resetAt - prediction.estimatedLimitAt),
        );
        return format(_("At this pace: runs out ~%s early"), formatDuration(secondsBeforeReset));
    }
    return format(
        _("At this pace: runs out in ~%s"),
        formatDuration(secondsUntil(prediction.estimatedLimitAt)),
    );
}

export function getPredictionStyleClass(prediction) {
    switch (prediction?.trend) {
        case "limit reached":
            return "exhausted";
        case "unsafe":
            return "warning";
        case "safe":
            return "safe";
        default:
            return "muted";
    }
}

export function formatPlan(value) {
    if (!value) return "--";
    return value
        .toString()
        .split(/[_-]/)
        .filter(Boolean)
        .map((part) => `${part[0].toUpperCase()}${part.slice(1)}`)
        .join(" ");
}

export function normalizePercent(value) {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(100, value));
}

export function formatUsageValue(value, mode) {
    return format(mode === "left" ? _("%s left") : _("%s used"), value);
}

// Codex may add more reset types. Display unknown values as supplied by the service.
const RESET_TYPES = {
    banked: N_("banked"),
    weekly: N_("weekly"),
    usage_limit: N_("usage limit"),
};

export function formatResetType(type) {
    return Object.hasOwn(RESET_TYPES, type) ? _(RESET_TYPES[type]) : type.replaceAll("_", " ");
}
