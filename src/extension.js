/* This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
import { resetExtensionTranslations, useExtensionTranslations } from "./i18n.js";
import GLib from "gi://GLib";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as MessageTray from "resource:///org/gnome/shell/ui/messageTray.js";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import { CodexMonitor } from "./background/monitor.js";
import { resolveCredentialsPath } from "./codex/auth/auth.js";
import { HistoryAccess } from "./codex/usage/service.js";
import { CodexMeterIndicator } from "./panel/indicator.js";
import { startHttpSession, stopHttpSession } from "./io/http.js";
import {
    migrateSettings,
    SETTINGS_CREDENTIALS_PATH,
    SETTINGS_USAGE_NOTIFICATIONS,
} from "./preferences/settings.js";

export default class CodexMeterExtension extends Extension {
    _monitor = null;

    _indicator = null;

    _notificationSource = null;

    enable() {
        useExtensionTranslations(this);
        const settings = this.getSettings();
        migrateSettings(settings);
        this._settings = settings;
        this._usageNotificationStatesByPath = new Map();
        this._activeUsageAlerts = new Set();
        this._bankedResetConsumes = new Map();
        this._historyAccess = new HistoryAccess(this._historyDrain);
        this._historyDrain = undefined;
        this._usageNotificationsChangedId = settings.connect(
            `changed::${SETTINGS_USAGE_NOTIFICATIONS}`,
            () => {
                if (!settings.get_boolean(SETTINGS_USAGE_NOTIFICATIONS)) {
                    this._withdrawUsageAlerts();
                }
                // Re-opt-in rearms alerts for all paths, including inactive ones.
                for (const { states } of this._usageNotificationStatesByPath.values())
                    states.clear();
            },
        );
        this._credentialsChangedId = settings.connect(
            `changed::${SETTINGS_CREDENTIALS_PATH}`,
            () => {
                this._stopRuntime({ replacing: true });
                this._startRuntime(settings);
            },
        );
        startHttpSession();
        this._startRuntime(settings);
    }

    _startRuntime(settings) {
        const credentialsPath = settings.get_string(SETTINGS_CREDENTIALS_PATH);
        const pathKey = GLib.canonicalize_filename(resolveCredentialsPath(credentialsPath), null);
        let notificationStates = this._usageNotificationStatesByPath.get(pathKey);
        if (!notificationStates) {
            notificationStates = { identity: null, states: new Map() };
            this._usageNotificationStatesByPath.set(pathKey, notificationStates);
        }
        const monitor = new CodexMonitor(
            settings,
            (message, onDelivery = undefined) => {
                if (this._monitor === monitor) this._notify(message, onDelivery);
                else onDelivery?.(false);
            },
            credentialsPath,
            notificationStates,
            {
                bankedResetConsumes: this._bankedResetConsumes,
                historyAccess: this._historyAccess,
                withdrawUsageAlerts: () => {
                    if (this._monitor === monitor) this._withdrawUsageAlerts();
                },
            },
        );
        this._monitor = monitor;
        this._indicator = new CodexMeterIndicator(this, this._monitor);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._indicator.start();
        this._monitor.start();
    }

    disable() {
        this._settings.disconnect(this._credentialsChangedId);
        this._settings.disconnect(this._usageNotificationsChangedId);
        this._settings = null;
        this._credentialsChangedId = null;
        this._usageNotificationsChangedId = null;
        this._stopRuntime();
        const drain = this._historyAccess.stop();
        this._historyAccess = null;
        this._historyDrain = drain;
        drain.then(() => {
            if (this._historyDrain === drain) this._historyDrain = undefined;
        });
        for (const { pending } of this._bankedResetConsumes.values()) {
            for (const cancellable of pending) cancellable.cancel();
        }
        stopHttpSession();
        this._bankedResetConsumes.clear();
        this._bankedResetConsumes = null;
        this._usageNotificationStatesByPath = null;
        this._activeUsageAlerts = null;
        resetExtensionTranslations();
    }

    _stopRuntime(options) {
        const monitor = this._monitor;
        this._monitor = null;
        const source = this._notificationSource;
        this._notificationSource = null;
        // Drop queued alerts while the old monitor can still release its pending reservations.
        source?.destroy(MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
        monitor?.stop(options);
        this._indicator?.destroy();
        this._indicator = null;
    }

    _withdrawUsageAlerts() {
        for (const alert of this._activeUsageAlerts) {
            alert.destroy(MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
        }
    }

    // onDelivery fires once: true on Shell acknowledgment or false if destroyed first.
    // Acknowledgment can occur during submission.
    _notify(body, onDelivery) {
        const title = "Codex Meter";
        const iconName = "dialog-information-symbolic";
        // Shell 45 uses positional constructors and showNotification().
        const legacy = !MessageTray.Source.prototype.addNotification;
        if (!this._notificationSource) {
            const source = legacy
                ? new MessageTray.Source(title, iconName)
                : new MessageTray.Source({ title, iconName });
            let destroyId = source.connect("destroy", () => {
                if (this._notificationSource === source) this._notificationSource = null;
                if (destroyId === null) return;
                source.disconnect(destroyId);
                destroyId = null;
            });
            this._notificationSource = source;
            try {
                Main.messageTray.add(source);
            } catch (error) {
                this._notificationSource = null;
                destroyAfterSubmissionFailure(source);
                onDelivery?.(false);
                throw error;
            }
        }
        const source = this._notificationSource;
        const notification = legacy
            ? new MessageTray.Notification(source, title, body)
            : new MessageTray.Notification({ source, title, body, isTransient: true });
        let release;
        try {
            if (onDelivery) {
                const alerts = this._activeUsageAlerts;
                let acknowledgedId = null;
                let destroyId = null;
                const settle = (shown) => {
                    if (!onDelivery) return;
                    const callback = onDelivery;
                    onDelivery = null;
                    if (acknowledgedId !== null) notification.disconnect(acknowledgedId);
                    callback(shown);
                };
                release = () => {
                    alerts.delete(notification);
                    if (destroyId !== null) notification.disconnect(destroyId);
                    destroyId = null;
                    settle(false);
                };
                // Shell sets acknowledged when it begins showing the banner (or marks it read),
                // not when it queues the notification. This property also exists on Shell 45.
                acknowledgedId = notification.connect("notify::acknowledged", () => {
                    if (this._notificationSource === source && notification.acknowledged)
                        settle(true);
                });
                destroyId = notification.connect("destroy", release);
                alerts.add(notification);
            }
            if (legacy) {
                notification.setTransient(true);
                source.showNotification(notification);
            } else {
                source.addNotification(notification);
            }
        } catch (error) {
            destroyAfterSubmissionFailure(notification);
            release?.();
            throw error;
        }
    }
}

function destroyAfterSubmissionFailure(item) {
    try {
        item.destroy(MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
    } catch (_error) {
        console.warn("Unable to clean up failed notification submission");
    }
}
