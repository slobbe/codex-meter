import { _ } from "../i18n.js";
import Clutter from "gi://Clutter";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import GObject from "gi://GObject";
import St from "gi://St";
import * as PanelMenu from "resource:///org/gnome/shell/ui/panelMenu.js";
import { readSettings } from "../preferences/settings.js";
import { CodexMeterPopupMenu } from "./menu.js";
import { showBankedResetConfirmation } from "./reset-confirmation.js";
import { UsageBar } from "./usage-bar.js";
import { UsageRing } from "./usage-ring.js";
import { createMenuViewModel, createPanelBarViewModel } from "./view-model.js";

export class CodexMeterIndicator extends PanelMenu.Button {
    static {
        GObject.registerClass(this);
    }

    constructor(extension, monitor) {
        super(0.5, "CodexMeter");
        this._extension = extension;
        this._settings = extension.getSettings();
        this._monitor = monitor;
        this._monitor.onChange = () => {
            this._syncLabel();
            this._syncMenu();
        };
        this._menuSyncId = 0;
        this._resetConfirmationDialog = null;
        this._uiCancellable = new Gio.Cancellable();
        this._pendingRefreshes = 0;
        this._panelBox = new St.BoxLayout({
            y_align: Clutter.ActorAlign.CENTER,
            style_class: "cx-panel-box",
        });
        this._prefixLabel = new St.Label({
            text: "CX",
            y_align: Clutter.ActorAlign.CENTER,
            style_class: "cx-panel-prefix",
        });
        this._codexIcon = new St.Icon({
            gicon: new Gio.FileIcon({
                file: Gio.File.new_for_path(`${this._extension.path}/icons/codex-symbolic.svg`),
            }),
            y_align: Clutter.ActorAlign.CENTER,
            style_class: "cx-panel-icon",
        });
        this._openAiIcon = new St.Icon({
            gicon: new Gio.FileIcon({
                file: Gio.File.new_for_path(`${this._extension.path}/icons/openai-symbolic.svg`),
            }),
            y_align: Clutter.ActorAlign.CENTER,
            style_class: "cx-panel-icon",
        });
        this._label = new St.Label({
            text: "--",
            y_align: Clutter.ActorAlign.CENTER,
            style_class: "cx-usage-label",
        });
        this._usageRing = new UsageRing(this._codexIcon.gicon);
        this._panelBars = this._createPanelBars();
        this._panelBox.add_child(this._prefixLabel);
        this._panelBox.add_child(this._codexIcon);
        this._panelBox.add_child(this._openAiIcon);
        this._panelBox.add_child(this._usageRing.actor);
        this._panelBox.add_child(this._label);
        this._panelBox.add_child(this._panelBars);
        this.add_child(this._panelBox);
        this._buildMenu();
        this._connectSignals();
    }

    start() {
        this._syncLabel();
        this._syncMenu();
    }

    destroy() {
        if (this._menuSyncId) {
            GLib.source_remove(this._menuSyncId);
            this._menuSyncId = 0;
        }
        if (this._menuOpenChangedId) {
            this.menu.disconnect(this._menuOpenChangedId);
            this._menuOpenChangedId = 0;
        }
        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        this._monitor.onChange = null;
        this._uiCancellable.cancel();
        this._monitor.cancelBankedResetPreparation();
        this._resetConfirmationDialog?.destroy();
        this._resetConfirmationDialog = null;

        super.destroy();
    }

    _buildMenu() {
        this._popupMenu = new CodexMeterPopupMenu({
            onRefresh: () => {
                void this._refreshManually();
            },

            onRedeemBankedReset: (creditId) => {
                void this._confirmBankedReset(creditId);
            },
            onOpenPreferences: () => {
                this.menu.close();
                this._extension.openPreferences();
            },
        });
        this._popupMenu.addToMenu(this.menu);
    }

    _createPanelBars() {
        const box = new St.BoxLayout({
            y_align: Clutter.ActorAlign.CENTER,
            style_class: "cx-panel-bars",
        });
        box.layout_manager.orientation = Clutter.Orientation.VERTICAL;
        this._panelUsageBars = [];
        return box;
    }

    _connectSignals() {
        this._menuOpenChangedId = this.menu.connect("open-state-changed", (_menu, isOpen) => {
            if (isOpen) {
                this._syncMenu();
                this._queueMenuBarSync();
                void this._monitor.refreshOnMenuOpen();
            }
        });
        this._settingsChangedId = this._settings.connect("changed", () => {
            this._syncLabel();
            this._syncMenu();
        });
    }

    _refreshManually() {
        return this._withRefreshFeedback(() => this._monitor.refreshManually());
    }

    _redeemBankedReset(creditId) {
        return this._withRefreshFeedback(() => this._monitor.redeemBankedReset(creditId));
    }

    async _withRefreshFeedback(operation) {
        const cancellable = this._uiCancellable;
        this._pendingRefreshes++;
        if (this._pendingRefreshes === 1) this._popupMenu.setRefreshing(true);
        try {
            await operation();
        } finally {
            if (!cancellable.is_cancelled()) {
                this._pendingRefreshes--;
                if (this._pendingRefreshes === 0) this._popupMenu.setRefreshing(false);
            }
        }
    }

    async _confirmBankedReset(creditId) {
        if (
            this._resetConfirmationDialog ||
            this._monitor.state.preparingBankedReset ||
            this._monitor.state.redeemingBankedReset
        )
            return;
        const cancellable = this._uiCancellable;
        const monitor = this._monitor;
        const credit = await monitor.prepareBankedReset(creditId);
        if (cancellable.is_cancelled()) {
            if (credit) monitor.cancelBankedResetPreparation();
            return;
        }
        if (!credit) return;
        this.menu.close();
        let dialog = null;
        const clearDialog = () => {
            if (this._resetConfirmationDialog === dialog) this._resetConfirmationDialog = null;
        };
        const { snapshot, bankedResetSkipMinutes } = monitor.state;
        dialog = showBankedResetConfirmation(credit, {
            quotas: snapshot?.quotas,
            skipMinutesByWindow: bankedResetSkipMinutes,
            onConfirm: () => {
                if (cancellable.is_cancelled() || this._resetConfirmationDialog !== dialog) return;
                void this._redeemBankedReset(credit.id);
            },
            onCancel: () => {
                if (cancellable.is_cancelled() || this._resetConfirmationDialog !== dialog) return;
                this._monitor.cancelBankedResetPreparation();
            },
        });
        this._resetConfirmationDialog = dialog;
        if (dialog) dialog.connect("destroy", clearDialog);
        else this._monitor.cancelBankedResetPreparation();
    }

    _syncLabel() {
        const settings = readSettings(this._settings);
        const { snapshot, errorMessage, prediction } = this._monitor.state;
        const viewModel = createPanelBarViewModel(settings, snapshot, errorMessage, prediction);
        this.get_accessible().set_description(viewModel.accessibleDescription);
        while (this._panelUsageBars.length > viewModel.bars.length) {
            this._panelUsageBars.pop().actor.destroy();
        }
        while (this._panelUsageBars.length < viewModel.bars.length) {
            const bar = new UsageBar("panel");
            this._panelBars.add_child(bar.actor);
            this._panelUsageBars.push(bar);
        }
        const barCount = viewModel.bars.length;
        for (let index = 0; index < barCount; index += 1) {
            const bar = this._panelUsageBars[index];
            bar.actor.set_style(barCount > 1 ? `height: ${0.52 / barCount}em;` : null);
            bar.update({
                percentValue: viewModel.bars[index].percentValue,
                displayPercentValue: viewModel.bars[index].displayPercentValue,
                colorStyleClass: viewModel.bars[index].colorStyleClass,
            });
        }
        // Keep the two-bar stack's total spacing as the collection grows.
        this._panelBars.set_style(barCount > 2 ? `spacing: ${3 / (barCount - 1)}px;` : null);
        const ringStyle = settings.topPanelDisplayMode === "circular-bars";
        const showRing = ringStyle && viewModel.showBars && barCount > 0 && barCount <= 2;
        this._usageRing.setIcon(
            settings.topPanelIndicatorIcon === "text"
                ? null
                : settings.topPanelIndicatorIcon === "openai"
                  ? this._openAiIcon.gicon
                  : this._codexIcon.gicon,
        );
        this._usageRing.update(showRing ? viewModel.bars : []);
        this._usageRing.actor.visible = showRing;
        this._panelBars.visible = viewModel.showBars && !showRing;
        if (barCount > 1) {
            this._panelBars.add_style_class_name("cx-panel-bars-stacked");
        } else {
            this._panelBars.remove_style_class_name("cx-panel-bars-stacked");
        }
        this._label.visible = viewModel.showLabel && viewModel.label !== "";
        this._label.text = viewModel.label;
        if (viewModel.label.includes("/")) {
            this._label.add_style_class_name("cx-usage-label-wide");
        } else {
            this._label.remove_style_class_name("cx-usage-label-wide");
        }
        this._prefixLabel.visible = !showRing && settings.topPanelIndicatorIcon === "text";
        this._codexIcon.visible = !showRing && settings.topPanelIndicatorIcon === "codex";
        this._openAiIcon.visible = !showRing && settings.topPanelIndicatorIcon === "openai";
    }

    _syncMenu() {
        if (!this.menu.isOpen) return;
        const { snapshot, prediction, history, errorMessage, cachedFailureMessage } =
            this._monitor.state;
        const viewModel = createMenuViewModel(
            readSettings(this._settings),
            snapshot,
            prediction,
            history,
            errorMessage,
            cachedFailureMessage,
        );
        this._popupMenu.setStatus({
            severity: viewModel.errorMessage ? "error" : "warning",
            title: viewModel.errorMessage ? _("Unable to load usage") : viewModel.statusTitle,
            message: viewModel.errorMessage ?? viewModel.statusMessage,
        });
        this._popupMenu.setUsageItems(viewModel.usageItems, viewModel.loading);
        this._popupMenu.setTrend(viewModel.trend);
        this._syncBankedResets();
        this._popupMenu.headerItem.planLabel.text = viewModel.accountType;
        this._popupMenu.setRefreshLabel(viewModel.refreshLabel);
    }

    _syncBankedResets() {
        const {
            bankedResetCount,
            bankedResetSnapshot,
            bankedResetLoading,
            bankedResetError,
            preparingBankedReset,
            preparingBankedResetId,
            redeemingBankedReset,
        } = this._monitor.state;
        this._popupMenu.setBankedResets({
            count: bankedResetCount,
            snapshot: bankedResetSnapshot,
            loading: bankedResetLoading,
            error: bankedResetError,
            preparing: preparingBankedReset,
            preparingId: preparingBankedResetId,
            redeeming: redeemingBankedReset,
        });
    }

    _queueMenuBarSync() {
        if (this._menuSyncId) return;
        this._menuSyncId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._menuSyncId = 0;
            this._popupMenu.syncBars();
            return GLib.SOURCE_REMOVE;
        });
    }
}
