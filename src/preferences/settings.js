export const SETTINGS_CREDENTIALS_PATH = "credentials-path";

export const DEFAULT_CREDENTIALS_PATH = "~/.codex/auth.json";

export const SETTINGS_TOP_PANEL_DISPLAY_MODE = "top-panel-display-mode";

export const SETTINGS_TOP_PANEL_INDICATOR_ICON = "top-panel-indicator-icon";

export const SETTINGS_PERCENT_DISPLAY_MODE = "percent-display-mode";

export const SETTINGS_BACKGROUND_REFRESH_INTERVAL_MINUTES = "background-refresh-interval-minutes";

export const SETTINGS_AUTO_APPLY_BANKED_RESET = "auto-apply-banked-reset";

export const SETTINGS_AUTO_APPLY_BANKED_RESET_ON_USAGE = "auto-apply-banked-reset-on-usage";

export const SETTINGS_BANKED_RESET_SKIP_MINUTES = "banked-reset-skip-minutes";

export const SETTINGS_BANKED_RESET_USAGE_POLICY_MIGRATED = "banked-reset-usage-policy-migrated";

export const SETTINGS_USAGE_NOTIFICATIONS = "usage-notifications";

export const SETTINGS_USAGE_NOTIFICATION_THRESHOLD = "usage-notification-threshold";

export const MIN_REFRESH_INTERVAL_MINUTES = 0;

export function getBackgroundRefreshIntervalSeconds(settings) {
    return settings.get_uint(SETTINGS_BACKGROUND_REFRESH_INTERVAL_MINUTES) * 60;
}

export function migrateSettings(settings) {
    if (!settings.get_boolean(SETTINGS_BANKED_RESET_USAGE_POLICY_MIGRATED)) {
        // The old opt-in does not authorize the new threshold and window rules.
        if (
            !settings.get_boolean(SETTINGS_AUTO_APPLY_BANKED_RESET_ON_USAGE) ||
            settings.set_boolean(SETTINGS_AUTO_APPLY_BANKED_RESET_ON_USAGE, false)
        ) {
            settings.set_boolean(SETTINGS_BANKED_RESET_USAGE_POLICY_MIGRATED, true);
        }
    }

    if (settings.get_string(SETTINGS_TOP_PANEL_INDICATOR_ICON) !== "codex-ring") {
        return;
    }

    if (
        settings.get_string(SETTINGS_TOP_PANEL_DISPLAY_MODE) === "bars" &&
        !settings.set_string(SETTINGS_TOP_PANEL_DISPLAY_MODE, "circular-bars")
    ) {
        return;
    }
    settings.set_string(SETTINGS_TOP_PANEL_INDICATOR_ICON, "codex");
}

/** @returns {Record<string, number>} */
export function readBankedResetSkipMinutes(settings) {
    return settings.get_value(SETTINGS_BANKED_RESET_SKIP_MINUTES).deep_unpack();
}

export function isBankedResetUsageEnabled(settings) {
    return (
        settings.get_boolean(SETTINGS_BANKED_RESET_USAGE_POLICY_MIGRATED) &&
        settings.get_boolean(SETTINGS_AUTO_APPLY_BANKED_RESET_ON_USAGE)
    );
}

export function readSettings(settings) {
    const topPanelDisplayMode = settings.get_string(SETTINGS_TOP_PANEL_DISPLAY_MODE);
    const topPanelIndicatorIcon = settings.get_string(SETTINGS_TOP_PANEL_INDICATOR_ICON);

    return {
        topPanelDisplayMode: ["bars", "circular-bars"].includes(topPanelDisplayMode)
            ? topPanelDisplayMode
            : "percentages",
        topPanelIndicatorIcon: ["icon", "codex-ring"].includes(topPanelIndicatorIcon)
            ? "codex"
            : ["codex", "openai"].includes(topPanelIndicatorIcon)
              ? topPanelIndicatorIcon
              : "text",
        percentDisplayMode:
            settings.get_string(SETTINGS_PERCENT_DISPLAY_MODE) === "left" ? "left" : "used",
        backgroundRefreshIntervalSeconds: getBackgroundRefreshIntervalSeconds(settings),
        autoApplyBankedReset: settings.get_boolean(SETTINGS_AUTO_APPLY_BANKED_RESET),
        autoApplyBankedResetOnUsage: isBankedResetUsageEnabled(settings),

        usageNotifications: settings.get_boolean(SETTINGS_USAGE_NOTIFICATIONS),
        usageNotificationThreshold: settings.get_uint(SETTINGS_USAGE_NOTIFICATION_THRESHOLD),
    };
}
