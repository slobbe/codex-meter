import { _ } from "../../i18n.js";

import { CodexError } from "../error.js";
import { getUsageWindowId, getUsageWindowMetadata, sortUsageQuotas } from "./model.js";

// used_percent is a percentage; window durations and reset timestamps use seconds.
export function toUsageSnapshot(api) {
    assertApiResponseShape(api);
    const windows = getUsageWindows(api.rate_limit);

    return {
        fetchedAt: Math.floor(Date.now() / 1000),
        planType: api.plan_type,
        credits: toUsageCredits(api.credits),
        bankedResetCount: toBankedResetCount(api.rate_limit_reset_credits),
        quotas: toUsageQuotas(windows, api.rate_limit.limit_reached),
    };
}

function assertApiResponseShape(api) {
    if (typeof api.plan_type !== "string") {
        throwUnexpected("plan_type is missing or not a string");
    }

    if (!isObject(api.rate_limit)) {
        throwUnexpected("rate_limit is missing or not an object");
    }

    if (typeof api.rate_limit.limit_reached !== "boolean") {
        throwUnexpected("rate_limit.limit_reached is missing or not a boolean");
    }
}

function getUsageWindows(rateLimit) {
    const windows = [];
    for (const [name, window] of Object.entries(rateLimit)) {
        if (!name.endsWith("_window") || window == null) continue;
        assertWindow(window, `rate_limit.${name}`);
        windows.push([name, window]);
    }
    return windows;
}

function toUsageQuotas(windows, limitReached) {
    if (windows.length === 0) {
        throwUnexpected("rate_limit does not contain a usage window");
    }

    const durationCounts = new Map();
    for (const [, window] of windows) {
        const seconds = window.limit_window_seconds;
        durationCounts.set(seconds, (durationCounts.get(seconds) ?? 0) + 1);
    }

    return sortUsageQuotas(
        windows.map(([name, window]) => {
            const quota = toUsageQuota(window, limitReached);
            // Notifications follow the API field across duration collisions, only on live data.
            const notificationId = `${quota.id}-${name}`;
            Object.defineProperty(quota, "notificationId", { value: notificationId });
            if (durationCounts.get(window.limit_window_seconds) > 1) {
                quota.id = notificationId;
            }
            return quota;
        }),
    );
}

function toUsageQuota(window, limitReached) {
    const seconds = window.limit_window_seconds;
    return {
        id: getUsageWindowId(seconds),
        ...getUsageWindowMetadata(seconds),
        usedPercent: window.used_percent,
        limitWindowSeconds: window.limit_window_seconds,
        resetAfterSeconds: window.reset_after_seconds,
        resetAt: window.reset_at,
        limitReached,
    };
}

function toUsageCredits(value) {
    if (!isObject(value)) return undefined;

    const balance =
        typeof value.balance === "string" && value.balance.trim().length > 0 ? value.balance : null;

    return {
        balance,
        unlimited: typeof value.unlimited === "boolean" ? value.unlimited : undefined,
    };
}

function toBankedResetCount(value) {
    if (!isObject(value) || !Number.isFinite(value.available_count)) return undefined;
    return Math.max(0, Math.trunc(value.available_count));
}

function assertWindow(value, path) {
    if (!isObject(value)) {
        throwUnexpected(`${path} is missing or not an object`);
    }

    for (const key of ["used_percent", "limit_window_seconds", "reset_after_seconds", "reset_at"]) {
        if (!Number.isFinite(value[key])) {
            throwUnexpected(`${path}.${key} is missing or not a finite number`);
        }
    }

    if (value.limit_window_seconds <= 0) {
        throwUnexpected(`${path}.limit_window_seconds must be positive`);
    }
}

function isObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function throwUnexpected(message) {
    throw new CodexError(
        "unexpected-response",
        _("Codex returned data this extension does not understand."),
        `Unexpected Codex API response shape: ${message}`,
    );
}
