import { _, format } from "../i18n.js";
import Adw from "gi://Adw";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Gtk from "gi://Gtk";
import { getCodexCredentials, resolveCredentialsPath } from "../codex/auth/auth.js";
import { isCodexError } from "../codex/error.js";
import {
    getBankedResetSkipMinutes,
    getDistinctUsageQuotaLabel,
    getUsageQuotaLabel,
    sortUsageQuotas,
} from "../codex/usage/model.js";
import { UsageService } from "../codex/usage/service.js";
import { callAsync } from "../io/async.js";
import { formatDescription } from "./about-content.js";
import {
    DEFAULT_CREDENTIALS_PATH,
    isBankedResetUsageEnabled,
    migrateSettings,
    MIN_REFRESH_INTERVAL_MINUTES,
    readBankedResetSkipMinutes,
    SETTINGS_AUTO_APPLY_BANKED_RESET,
    SETTINGS_AUTO_APPLY_BANKED_RESET_ON_USAGE,
    SETTINGS_BACKGROUND_REFRESH_INTERVAL_MINUTES,
    SETTINGS_BANKED_RESET_SKIP_MINUTES,
    SETTINGS_BANKED_RESET_USAGE_POLICY_MIGRATED,
    SETTINGS_CREDENTIALS_PATH,
    SETTINGS_PERCENT_DISPLAY_MODE,
    SETTINGS_TOP_PANEL_DISPLAY_MODE,
    SETTINGS_TOP_PANEL_INDICATOR_ICON,
    SETTINGS_USAGE_NOTIFICATIONS,
    SETTINGS_USAGE_NOTIFICATION_THRESHOLD,
} from "./settings.js";

/**
 * @param {Gtk.Window} window
 * @param {() => void} cleanup
 */
export function onWindowRemoved(window, cleanup) {
    // A close request can be stopped. Wait until GTK removes the window.
    const toplevels = Gtk.Window.get_toplevels();
    const signalId = toplevels.connect("items-changed", (_list, _position, removed) => {
        if (!removed || Gtk.Window.list_toplevels().includes(window)) return;
        toplevels.disconnect(signalId);
        cleanup();
    });
}

/** @param {() => {version: string, markup: string} | null} getReleaseNotes */
export function createPreferencesPage(settings, metadata, window, getReleaseNotes = () => null) {
    migrateSettings(settings);
    const settingsSignalIds = [];
    const page = new Adw.PreferencesPage({
        title: "Codex Meter",
        icon_name: "codex-symbolic",
    });
    page.add(createAppearanceGroup(settings, settingsSignalIds));
    page.add(createNotificationsGroup(settings, settingsSignalIds));
    const bankedResets = createBankedResetsGroup(settings, settingsSignalIds);
    page.add(bankedResets.group);
    page.add(createBackgroundRefreshGroup(settings, settingsSignalIds));
    const credentials = createCredentialsGroup(settings, settingsSignalIds, window);
    page.add(credentials.group);
    page.add(createFooterGroup(metadata, window, getReleaseNotes));
    onWindowRemoved(window, () => {
        credentials.cleanup();
        bankedResets.cleanup();
        for (const id of settingsSignalIds.splice(0)) {
            settings.disconnect(id);
        }
    });
    return page;
}

function createCredentialsGroup(settings, settingsSignalIds, window) {
    const group = new Adw.PreferencesGroup({ title: _("Credentials") });
    const row = new Adw.ActionRow({
        title: _("Credentials file"),
        subtitle_selectable: true,
        use_markup: false,
    });
    const browse = new Gtk.Button({ label: _("Choose File…"), valign: Gtk.Align.CENTER });
    const reset = new Gtk.Button({
        icon_name: "edit-undo-symbolic",
        tooltip_text: _("Reset to default credentials file."),
        valign: Gtk.Align.CENTER,
    });
    row.add_suffix(browse);
    row.add_suffix(reset);
    group.add(row);
    const errorLabel = new Gtk.Label({
        visible: false,
        wrap: true,
        xalign: 0,
        margin_top: 6,
        css_classes: ["error"],
    });
    group.add(errorLabel);

    let closed = false;
    let validationCancellable = null;
    const clearValidation = () => {
        validationCancellable?.cancel();
        validationCancellable = null;
        errorLabel.visible = false;
        errorLabel.label = "";
    };
    const showSaveError = () => {
        errorLabel.label = _("Could not save the credentials file setting.");
        errorLabel.visible = true;
    };
    const validateSelection = async (path) => {
        clearValidation();
        const cancellable = new Gio.Cancellable();
        validationCancellable = cancellable;
        try {
            await getCodexCredentials(cancellable, path);
            if (closed || cancellable.is_cancelled() || validationCancellable !== cancellable)
                return;
            if (!settings.set_string(SETTINGS_CREDENTIALS_PATH, path)) showSaveError();
        } catch (error) {
            if (closed || cancellable.is_cancelled() || validationCancellable !== cancellable)
                return;
            errorLabel.label = isCodexError(error)
                ? error.message
                : _("Could not verify this file. Select a readable Codex credentials file.");
            errorLabel.visible = true;
        } finally {
            if (validationCancellable === cancellable) validationCancellable = null;
        }
    };

    const updateSensitivity = () => {
        const path = settings.get_string(SETTINGS_CREDENTIALS_PATH);
        browse.sensitive = settings.is_writable(SETTINGS_CREDENTIALS_PATH);
        reset.sensitive =
            browse.sensitive &&
            resolveCredentialsPath(path) !== resolveCredentialsPath(DEFAULT_CREDENTIALS_PATH);
    };
    const update = () => {
        clearValidation();
        row.subtitle = settings.get_string(SETTINGS_CREDENTIALS_PATH);
        updateSensitivity();
    };
    settingsSignalIds.push(
        settings.connect(`changed::${SETTINGS_CREDENTIALS_PATH}`, update),
        settings.connect(`writable-changed::${SETTINGS_CREDENTIALS_PATH}`, updateSensitivity),
    );
    update();

    let dialog = null;
    let responseSignalId = null;
    const destroyDialog = () => {
        if (!dialog) return;
        const current = dialog;
        dialog = null;
        current.disconnect(responseSignalId);
        responseSignalId = null;
        current.destroy();
    };
    const browseSignalId = browse.connect("clicked", () => {
        if (closed) return;
        clearValidation();
        if (dialog) {
            dialog.show();
            return;
        }
        dialog = new Gtk.FileChooserNative({
            title: _("Select credentials file"),
            transient_for: window,
            modal: true,
            action: Gtk.FileChooserAction.OPEN,
            accept_label: _("Select"),
            cancel_label: _("Cancel"),
        });
        const filter = new Gtk.FileFilter({ name: _("JSON files (*.json)") });
        filter.add_pattern("*.json");
        dialog.add_filter(filter);
        dialog.set_filter(filter);
        dialog.set_file(
            Gio.File.new_for_path(
                resolveCredentialsPath(settings.get_string(SETTINGS_CREDENTIALS_PATH)),
            ),
        );
        responseSignalId = dialog.connect("response", (chooser, response) => {
            if (closed || chooser !== dialog) return;
            const accepted = response === Gtk.ResponseType.ACCEPT;
            const path = accepted ? chooser.get_file()?.get_path() : null;
            destroyDialog();
            if (!accepted) return;
            if (path) {
                void validateSelection(path);
            } else {
                errorLabel.label = _("Select a local credentials file.");
                errorLabel.visible = true;
            }
        });
        dialog.show();
    });
    const resetSignalId = reset.connect("clicked", () => {
        if (closed) return;
        clearValidation();
        if (!settings.is_writable(SETTINGS_CREDENTIALS_PATH)) {
            showSaveError();
            return;
        }
        settings.reset(SETTINGS_CREDENTIALS_PATH);
        // reset() has no return value. A successful reset removes the user value.
        if (settings.get_user_value(SETTINGS_CREDENTIALS_PATH) !== null) showSaveError();
    });
    return {
        group,
        cleanup() {
            if (closed) return;
            closed = true;
            clearValidation();
            destroyDialog();
            browse.disconnect(browseSignalId);
            reset.disconnect(resetSignalId);
        },
    };
}

function createBankedResetsGroup(settings, settingsSignalIds) {
    const group = new Adw.PreferencesGroup({ title: _("Banked resets") });
    group.add(
        createBoundSwitchRow({
            settings,
            key: SETTINGS_AUTO_APPLY_BANKED_RESET,
            title: _("Auto-redeem expiring resets"),
            subtitle: _("Redeem a banked reset automatically within 1 hour of expiry."),
        }),
    );
    const usageKey = SETTINGS_AUTO_APPLY_BANKED_RESET_ON_USAGE;
    const migratedKey = SETTINGS_BANKED_RESET_USAGE_POLICY_MIGRATED;
    const skipKey = SETTINGS_BANKED_RESET_SKIP_MINUTES;
    const usageSwitch = new Adw.SwitchRow({
        title: _("Auto-redeem on low remaining usage"),
        subtitle: _("Redeem below 2% remaining unless the window resets soon."),
    });
    group.add(usageSwitch);
    const skipPeriods = createSkipPeriodsRow(settings, settingsSignalIds);
    group.add(skipPeriods.row);

    const syncConsent = () => {
        const enabled = isBankedResetUsageEnabled(settings);
        usageSwitch.active = enabled;
        usageSwitch.sensitive = settings.get_boolean(migratedKey) && settings.is_writable(usageKey);
        skipPeriods.row.sensitive = enabled && settings.is_writable(skipKey);
    };
    settingsSignalIds.push(
        settings.connect(`changed::${usageKey}`, syncConsent),
        settings.connect(`changed::${migratedKey}`, syncConsent),
        settings.connect(`writable-changed::${usageKey}`, syncConsent),
        settings.connect(`writable-changed::${skipKey}`, syncConsent),
    );
    syncConsent();
    const consentSignal = usageSwitch.connect("notify::active", () => {
        if (usageSwitch.active === isBankedResetUsageEnabled(settings)) return;
        if (!usageSwitch.sensitive || !settings.set_boolean(usageKey, usageSwitch.active)) {
            syncConsent();
        }
    });

    const stopWatching = watchUsageWindowCache(settings, settingsSignalIds, skipPeriods.setQuotas);
    return {
        group,
        cleanup() {
            stopWatching();
            usageSwitch.disconnect(consentSignal);
            skipPeriods.clearRows();
        },
    };
}

function watchUsageWindowCache(settings, settingsSignalIds, setQuotas) {
    let stop = null;
    const refresh = () => {
        stop?.();
        setQuotas([]);
        const service = new UsageService(settings.get_string(SETTINGS_CREDENTIALS_PATH));
        const scope = new Gio.Cancellable();
        let pendingRead = null;
        let stopMonitoringSnapshot = null;
        let stopMonitoringAuth = null;
        stop = () => {
            scope.cancel();
            pendingRead?.cancel();
            stopMonitoringSnapshot?.();
            stopMonitoringAuth?.();
        };
        const read = async () => {
            if (scope.is_cancelled()) return;
            pendingRead?.cancel();
            const cancellable = new Gio.Cancellable();
            pendingRead = cancellable;
            const snapshot = await service.readStoredSnapshot({ cancellable }).catch(() => null);
            if (scope.is_cancelled() || pendingRead !== cancellable) return;
            pendingRead = null;
            setQuotas(snapshot?.quotas ?? []);
        };
        try {
            const monitor = Gio.File.new_for_path(service.credentialsPath).monitor_file(
                Gio.FileMonitorFlags.WATCH_MOVES,
                scope,
            );
            const id = monitor.connect("changed", () => void read());
            stopMonitoringAuth = () => {
                monitor.disconnect(id);
                monitor.cancel();
            };
        } catch (_error) {
            // The snapshot watcher still checks the account if auth monitoring is unavailable.
        }
        const file = Gio.File.new_for_path(service.snapshotPath);
        const exists = (directory) =>
            callAsync(
                directory,
                "query_info",
                "standard::type",
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT,
                scope,
            )
                .then(() => true)
                .catch((error) => {
                    if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) return false;
                    throw error;
                });
        const arm = async () => {
            let child = file;
            let parent = file.get_parent();
            // Gio can miss the first write when the file's containing directory is absent.
            while (!(await exists(parent))) {
                child = parent;
                parent = parent.get_parent();
            }
            if (scope.is_cancelled()) return;
            const atFile = child === file;
            // Watch the directory so atomic replacements of the snapshot are visible.
            const monitor = parent.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, scope);
            const advance = () => {
                if (scope.is_cancelled() || stopMonitoringSnapshot !== disconnect) return;
                disconnect();
                stopMonitoringSnapshot = null;
                start();
            };
            const id = monitor.connect("changed", (_monitor, changed, other) => {
                if (!child.equal(changed) && !(other && child.equal(other))) return;
                if (atFile) void read();
                else advance();
            });
            const disconnect = () => {
                monitor.disconnect(id);
                monitor.cancel();
            };
            stopMonitoringSnapshot = disconnect;
            // Check again after connecting so creation during monitor setup is not missed.
            if (atFile) await read();
            else if (await exists(child)) advance();
        };
        const start = () => void arm().catch(read);
        start();
    };
    settingsSignalIds.push(settings.connect(`changed::${SETTINGS_CREDENTIALS_PATH}`, refresh));
    refresh();
    return () => {
        stop?.();
        stop = null;
    };
}

function createSkipPeriodsRow(settings, settingsSignalIds) {
    const key = SETTINGS_BANKED_RESET_SKIP_MINUTES;
    const row = new Adw.ExpanderRow({
        title: _("Wait for scheduled reset"),
        enable_expansion: false,
    });
    const windowRows = [];
    let windowSignature;
    const clearRows = () => {
        for (const { control, signal } of windowRows.splice(0)) {
            control.disconnect(signal);
            row.remove(control);
        }
    };
    settingsSignalIds.push(
        settings.connect(`changed::${key}`, () => {
            const overrides = readBankedResetSkipMinutes(settings);
            for (const { control, quota } of windowRows) {
                control.value = getBankedResetSkipMinutes(quota, overrides);
            }
        }),
    );
    return {
        row,
        clearRows,
        setQuotas(quotas) {
            const windows = sortUsageQuotas(quotas);
            const signature = JSON.stringify(
                windows.map(({ id, label, limitWindowSeconds }) => [id, label, limitWindowSeconds]),
            );
            if (windowSignature === signature) return;
            windowSignature = signature;
            clearRows();
            const openByDefault = windows.length > 0 && !row.enable_expansion;
            row.enable_expansion = windows.length > 0;
            if (openByDefault) row.expanded = true;
            row.subtitle = windows.length
                ? _("Keep banked reset if scheduled reset comes soon.")
                : _("Refresh usage to see your windows.");

            const overrides = readBankedResetSkipMinutes(settings);
            const windowLabel = (quota) => {
                const label =
                    quota.limitWindowSeconds === 18_000 ? _("5 hour") : getUsageQuotaLabel(quota);
                return /\bwindow$/i.test(label) ? label : format(_("%s window"), label);
            };
            for (const quota of windows) {
                const title = getDistinctUsageQuotaLabel(quota, windows, windowLabel);
                const maxMinutes = Math.ceil((quota.limitWindowSeconds ?? 604_800) / 60);
                const subtitle =
                    quota.limitWindowSeconds > 0
                        ? format(
                              _("Set to 0 to never skip. Set to %s to disable auto-redeem."),
                              maxMinutes.toLocaleString(),
                          )
                        : _("Set to 0 to never skip.");
                const control = new Adw.SpinRow({
                    title: format(_("%s (minutes)"), title),
                    subtitle,
                    use_markup: false,
                    adjustment: new Gtk.Adjustment({
                        lower: 0,
                        upper: maxMinutes,
                        step_increment: 1,
                        page_increment: 15,
                        value: getBankedResetSkipMinutes(quota, overrides),
                    }),
                    climb_rate: 1,
                    digits: 0,
                    snap_to_ticks: true,
                });
                const signal = control.connect("notify::value", () => {
                    const overrides = readBankedResetSkipMinutes(settings);
                    const minutes = Math.round(control.value);
                    const stored = Math.min(
                        getBankedResetSkipMinutes(quota, overrides),
                        maxMinutes,
                    );
                    if (minutes === stored) return;
                    if (
                        !settings.set_value(
                            key,
                            new GLib.Variant("a{su}", { ...overrides, [quota.id]: minutes }),
                        )
                    ) {
                        control.value = Math.min(
                            getBankedResetSkipMinutes(quota, readBankedResetSkipMinutes(settings)),
                            maxMinutes,
                        );
                    }
                });
                windowRows.push({ control, quota, signal });
                row.add_row(control);
            }
        },
    };
}

function createNotificationsGroup(settings, settingsSignalIds) {
    const group = new Adw.PreferencesGroup({ title: _("Notifications") });
    group.add(
        createBoundSwitchRow({
            settings,
            key: SETTINGS_USAGE_NOTIFICATIONS,
            title: _("Usage notifications"),
            subtitle: _(
                "Notify when a usage window runs low, is exhausted, or resets after exhaustion.",
            ),
        }),
    );
    group.add(
        createBoundSpinRow(settings, settingsSignalIds, {
            key: SETTINGS_USAGE_NOTIFICATION_THRESHOLD,
            title: _("Warning threshold (% left)"),
            subtitle: _("Warn when remaining usage reaches this threshold."),
            lower: 1,
            upper: 100,
            clampUpper: true,
            enabledKey: SETTINGS_USAGE_NOTIFICATIONS,
        }),
    );
    return group;
}

function createAppearanceGroup(settings, settingsSignalIds) {
    const group = new Adw.PreferencesGroup({
        title: _("Appearance"),
    });
    group.add(
        createBoundComboRow({
            settings,
            settingsSignalIds,
            key: SETTINGS_PERCENT_DISPLAY_MODE,
            title: _("Percentage meaning"),
            subtitle: _("Show remaining or used capacity."),
            options: [
                [_("% left"), "left"],
                [_("% used"), "used"],
            ],
        }),
    );
    group.add(
        createBoundComboRow({
            settings,
            settingsSignalIds,
            key: SETTINGS_TOP_PANEL_INDICATOR_ICON,
            title: _("Indicator icon"),
            subtitle: _("Icon shown in the top panel."),
            options: [
                ["Codex", "codex"],
                ["OpenAI", "openai"],
                [_("'CX' monogram"), "text"],
            ],
        }),
    );
    group.add(
        createBoundComboRow({
            settings,
            settingsSignalIds,
            key: SETTINGS_TOP_PANEL_DISPLAY_MODE,
            title: _("Indicator progress style"),
            subtitle: _("How usage appears in the top panel."),
            options: [
                [_("Bar"), "bars"],
                [_("Circle"), "circular-bars"],
                [_("Number"), "percentages"],
            ],
        }),
    );

    return group;
}

function createBackgroundRefreshGroup(settings, settingsSignalIds) {
    const group = new Adw.PreferencesGroup({
        title: _("Background refresh"),
    });
    group.add(
        createBoundSpinRow(settings, settingsSignalIds, {
            key: SETTINGS_BACKGROUND_REFRESH_INTERVAL_MINUTES,
            title: _("Interval (minutes)"),
            subtitle: _("Set to 0 to refresh manually."),
            lower: MIN_REFRESH_INTERVAL_MINUTES,
            upper: 30,
        }),
    );
    return group;
}

function createBoundComboRow({ settings, settingsSignalIds, key, title, subtitle, options }) {
    const getSelected = () =>
        Math.max(
            0,
            options.findIndex(([, value]) => value === settings.get_string(key)),
        );
    const row = new Adw.ComboRow({
        title,
        subtitle,
        model: Gtk.StringList.new(options.map(([label]) => label)),
    });
    const syncSelection = () => {
        row.selected = getSelected();
    };
    settingsSignalIds.push(settings.connect(`changed::${key}`, syncSelection));
    syncSelection();
    row.connect("notify::selected", () => {
        if (row.selected === getSelected()) return;
        if (!settings.set_string(key, options[row.selected][1])) row.selected = getSelected();
    });
    trackEditSensitivity(settings, settingsSignalIds, key, row);
    return row;
}

function createBoundSwitchRow({ settings, key, title, subtitle }) {
    const row = new Adw.SwitchRow({ title, subtitle });
    settings.bind(key, row, "active", Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function trackEditSensitivity(settings, settingsSignalIds, key, row, enabledKey = null) {
    const update = () => {
        row.sensitive =
            settings.is_writable(key) && (!enabledKey || settings.get_boolean(enabledKey));
    };
    settingsSignalIds.push(settings.connect(`writable-changed::${key}`, update));
    if (enabledKey) settingsSignalIds.push(settings.connect(`changed::${enabledKey}`, update));
    update();
}

function createBoundSpinRow(
    settings,
    settingsSignalIds,
    { key, title, subtitle, lower, upper, clampUpper = false, enabledKey = null },
) {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({
            lower,
            upper,
            step_increment: 1,
            page_increment: 5,
        }),
        climb_rate: 1,
        digits: 0,
    });
    const syncValue = () => {
        row.value = settings.get_uint(key);
    };
    settingsSignalIds.push(settings.connect(`changed::${key}`, syncValue));
    syncValue();
    row.connect("notify::value", () => {
        const rounded = Math.max(lower, Math.round(row.value));
        const value = clampUpper ? Math.min(upper, rounded) : rounded;
        const stored = settings.get_uint(key);
        if (row.value === stored) return;
        if (value === stored || !settings.set_uint(key, value)) row.value = settings.get_uint(key);
    });
    trackEditSensitivity(settings, settingsSignalIds, key, row, enabledKey);
    return row;
}

function createFooterGroup(metadata, window, getReleaseNotes) {
    const group = new Adw.PreferencesGroup();
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 4,
        margin_top: 12,
        margin_bottom: 12,
    });
    box.append(
        new Gtk.Label({
            label: `${metadata.name} ${metadata["version-name"]}`,
            css_classes: ["caption", "dim-label"],
        }),
    );
    const link = new Gtk.Label({
        label: `<a href="about:codex-meter">${GLib.markup_escape_text(_("About"), -1)}</a>`,
        use_markup: true,
        css_classes: ["caption"],
    });
    link.connect("activate-link", () => {
        const about = new Adw.AboutWindow({
            transient_for: window,
            modal: true,
            destroy_with_parent: true,
            application_name: metadata.name,
            application_icon: "codex-meter",
            version: metadata["version-name"],
            developer_name: "Sebastian Lobbe",
            developers: ["Sebastian Lobbe <s@lobbe.cc>"],
            translator_credits: "falbue https://github.com/falbue",
            comments: formatDescription(_(metadata.description)),
            website: metadata.url,
            issue_url: `${metadata.url}/issues`,
            license_type: Gtk.License.GPL_3_0,
        });
        const releaseNotes = getReleaseNotes();
        if (releaseNotes) {
            about.release_notes = releaseNotes.markup;
            about.release_notes_version = releaseNotes.version;
        }

        about.present();
        return true;
    });
    box.append(link);
    group.add(box);
    return group;
}
