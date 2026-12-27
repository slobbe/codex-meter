import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const indicatorUrl = new URL("../src/panel/indicator.js", import.meta.url).href;
const stubUrl = `data:text/javascript,${encodeURIComponent(`
    export class Actor {
        constructor(options = {}) {
            if ('vertical' in options) throw new Error('St vertical was removed in GNOME 51');
            this.layout_manager = { orientation: 'horizontal' };
            Object.assign(this, options);
            this.children = [];
            this.classes = new Set();
            this.signals = {};
        }
        add_child(child) { this.children.push(child); child.parent = this; }
        add_style_class_name(name) { this.classes.add(name); }
        remove_style_class_name(name) { this.classes.delete(name); }
        set_style(style) { this.style = style; }
        get_accessible() {
            return this.accessible ??= { set_description(value) { this.description = value; } };
        }
        destroy() {
            this.destroyed = true;
            this.signals = {};
            if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
        }
    }
    export class Cancellable {
        cancel() { this.cancelled = true; }
        is_cancelled() { return this.cancelled ?? false; }
    }
    export default {
        registerClass() {}, BoxLayout: Actor, ActorAlign: { CENTER: 0 }, Cancellable,
        Orientation: { VERTICAL: 'vertical' },
    };
    export const Button = Actor;
    export const readSettings = settings => settings;
    export const panelViewModelCalls = [];
    export const createPanelBarViewModel = (...args) => {
        panelViewModelCalls.push(args);
        return args[1].panel;
    };
    export const menuViewModelCalls = [];
    export const createMenuViewModel = (...args) => {
        menuViewModelCalls.push(args);
        return args[1].menu;
    };
    export const confirmations = [];
    export class CodexMeterPopupMenu {
        constructor({ onRefresh, onRedeemBankedReset }) {
            this.onRefresh = onRefresh;
            this.onRedeemBankedReset = onRedeemBankedReset;
        }
        addToMenu() {}
        setRefreshing() {}
    }
    export function showBankedResetConfirmation(credit, callbacks) {
        const dialog = {
            credit, callbacks,
            connect(signal, callback) {
                if (signal !== 'destroy') throw new Error('Unexpected signal: ' + signal);
                this.onDestroy = callback;
            },
            destroy() { this.destroyed = true; this.onDestroy?.(); },
        };
        confirmations.push(dialog);
        return dialog;
    }
    export class UsageRing {
        constructor() { this.actor = new Actor(); }
        update(bars) { this.bars = bars; }
    }
    export class UsageBar {
        constructor() {
            this.actor = new Actor();
            this.actor.signals['notify::width'] = () => {};
        }
        update({ percentValue, displayPercentValue, colorStyleClass }) {
            this.state = { percentValue, displayPercentValue, colorStyleClass };
        }
    }
`)}`;
const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier.endsWith("/i18n.js")) return nextResolve(specifier, context);
        if (context.parentURL === indicatorUrl) return { url: stubUrl, shortCircuit: true };
        return nextResolve(specifier, context);
    },
});
let CodexMeterIndicator;
try {
    ({ CodexMeterIndicator } = await import(indicatorUrl));
} finally {
    hooks.deregister();
}

const { Cancellable } = await import(stubUrl);

function createIndicator() {
    const indicator = Object.create(CodexMeterIndicator.prototype);
    indicator._settings = { topPanelIndicatorIcon: "text" };
    indicator.menu = { isOpen: true };
    indicator._uiCancellable = new Cancellable();
    indicator._pendingRefreshes = 0;
    indicator._monitor = {
        state: { snapshot: {} },
        cancellationCount: 0,
        cancelBankedResetPreparation() {
            this.cancellationCount++;
        },
    };
    indicator._panelBars = indicator._createPanelBars();
    indicator._usageRing = {
        actor: new indicator._panelBars.constructor(),
        update(bars) {
            this.bars = bars;
        },
        setIcon(gicon) {
            this.gicon = gicon;
        },
    };
    for (const name of ["_label", "_prefixLabel", "_codexIcon", "_openAiIcon"]) {
        indicator[name] = new indicator._panelBars.constructor();
    }
    indicator._codexIcon.gicon = "codex-icon";
    indicator._openAiIcon.gicon = "openai-icon";
    return indicator;
}

test("panel sync updates the description without changing the indicator name", () => {
    const indicator = createIndicator();
    indicator.accessible_name = "CodexMeter";
    const panel = { bars: [], showBars: false, showLabel: false, label: "" };
    indicator._monitor.state.snapshot.panel = panel;
    for (const description of ["5 hours: 40% used. Weekly: unavailable", "Usage unavailable"]) {
        panel.accessibleDescription = description;
        indicator._syncLabel();
        assert.equal(indicator.get_accessible().description, description);
        assert.equal(indicator.accessible_name, "CodexMeter");
    }
});

test("panel bars stack vertically without the removed St vertical property", () => {
    const indicator = createIndicator();
    assert.equal(indicator._panelBars.layout_manager.orientation, "vertical");
});

test("panel reconciles 0 -> 3 -> 1 -> 0 bars, replacing all data and destroying removed actors", () => {
    const indicator = createIndicator();
    const panel = { bars: [], showBars: false, showLabel: true, label: "--" };
    indicator._monitor.state.snapshot.panel = panel;
    indicator._syncLabel();
    assert.deepEqual(indicator._panelUsageBars, []);
    assert.equal(indicator._panelBars.visible, false);

    panel.bars = [
        { id: "a", percentValue: 10, displayPercentValue: 90 },
        { id: "b", percentValue: 20, displayPercentValue: 80 },
        { id: "c", percentValue: 30, displayPercentValue: 70 },
    ];
    panel.showBars = true;
    panel.label = "10% / 20% / 30%";
    indicator._syncLabel();
    const bars = [...indicator._panelUsageBars];
    assert.deepEqual(
        indicator._panelBars.children,
        bars.map((bar) => bar.actor),
    );
    assert.deepEqual(
        bars.map((bar) => bar.state),
        panel.bars.map(({ percentValue, displayPercentValue, colorStyleClass }) => ({
            percentValue,
            displayPercentValue,
            colorStyleClass,
        })),
    );
    assert.equal(indicator._panelBars.visible, true);
    assert.equal(indicator._panelBars.classes.has("cx-panel-bars-stacked"), true);
    assert.equal(indicator._panelBars.style, "spacing: 1.5px;");
    for (const bar of bars) assert.equal(bar.actor.style, `height: ${0.52 / 3}em;`);
    assert.equal(indicator._label.text, panel.label);
    assert.equal(indicator._label.classes.has("cx-usage-label-wide"), true);

    panel.bars = [...panel.bars].reverse();
    indicator._syncLabel();
    assert.deepEqual(indicator._panelUsageBars, bars);
    assert.deepEqual(
        bars.map((bar) => bar.state),
        [
            { percentValue: 30, displayPercentValue: 70, colorStyleClass: undefined },
            { percentValue: 20, displayPercentValue: 80, colorStyleClass: undefined },
            { percentValue: 10, displayPercentValue: 90, colorStyleClass: undefined },
        ],
    );

    panel.bars = [{ id: "c", percentValue: 45, displayPercentValue: 55 }];
    panel.label = "45%";
    panel.showLabel = false;
    indicator._syncLabel();
    assert.equal(indicator._panelUsageBars[0], bars[0]);
    assert.deepEqual(bars[0].state, {
        percentValue: 45,
        displayPercentValue: 55,
        colorStyleClass: undefined,
    });
    assert.equal(bars[0].actor.style, null);
    assert.equal(indicator._panelBars.style, null);
    assert.equal(indicator._panelBars.classes.has("cx-panel-bars-stacked"), false);
    assert.equal(indicator._label.visible, false);
    assert.equal(indicator._label.text, "45%");
    assert.equal(indicator._label.classes.has("cx-usage-label-wide"), false);
    for (const bar of bars.slice(1)) {
        assert.equal(bar.actor.destroyed, true);
        assert.deepEqual(bar.actor.signals, {});
    }
    assert.deepEqual(indicator._panelBars.children, [bars[0].actor]);

    panel.bars = [];
    panel.showBars = false;
    indicator._syncLabel();
    assert.deepEqual(indicator._panelUsageBars, []);
    assert.deepEqual(indicator._panelBars.children, []);
    assert.equal(bars[0].actor.destroyed, true);
    assert.equal(indicator._panelBars.visible, false);
});

test("panel sync passes predictions to the view model and pace colors to bars and rings", async () => {
    const { panelViewModelCalls } = await import(stubUrl);
    const indicator = createIndicator();
    const bar = { percentValue: 20, displayPercentValue: 80, colorStyleClass: "cx-color-warning" };
    const panel = { bars: [bar], showBars: true, showLabel: false, label: "" };
    indicator._monitor.state.snapshot.panel = panel;
    indicator._monitor.state.prediction = { quotas: { session: { trend: "unsafe" } } };
    for (const style of ["bars", "circular-bars"]) {
        indicator._settings.topPanelDisplayMode = style;
        indicator._syncLabel();
        assert.equal(panelViewModelCalls.at(-1)[3], indicator._monitor.state.prediction);
        assert.deepEqual(indicator._panelUsageBars[0].state, bar);
        if (style === "circular-bars") assert.deepEqual(indicator._usageRing.bars, [bar]);
    }
});

test("circular style replaces one or two bars and falls back without losing quotas", () => {
    const indicator = createIndicator();
    indicator._settings.topPanelIndicatorIcon = "codex";
    indicator._settings.topPanelDisplayMode = "circular-bars";
    const panel = { bars: [], showBars: true, showLabel: false, label: "" };
    indicator._monitor.state.snapshot.panel = panel;
    for (const count of [0, 1, 2, 3, 2]) {
        panel.bars = Array.from({ length: count }, (_, index) => ({
            id: String(index),
            percentValue: 20 + index,
            displayPercentValue: 80 - index,
        }));
        indicator._syncLabel();
        const showRing = count > 0 && count <= 2;
        assert.equal(indicator._usageRing.actor.visible, showRing);
        assert.deepEqual(indicator._usageRing.bars, showRing ? panel.bars : []);
        assert.equal(indicator._panelBars.visible, !showRing);
        assert.equal(indicator._codexIcon.visible, !showRing);
        assert.equal(indicator._panelUsageBars.length, count);
    }
    panel.showBars = false;
    panel.showLabel = true;
    panel.label = "80%/79%";
    indicator._syncLabel();
    assert.equal(indicator._usageRing.actor.visible, false);
    assert.deepEqual(indicator._usageRing.bars, []);
    assert.equal(indicator._panelBars.visible, false);
    assert.equal(indicator._codexIcon.visible, true);
    assert.equal(indicator._label.visible, true);

    panel.showBars = true;
    indicator._settings.topPanelDisplayMode = "bars";
    indicator._settings.topPanelIndicatorIcon = "openai";
    indicator._syncLabel();
    assert.equal(indicator._usageRing.actor.visible, false);
    assert.equal(indicator._panelBars.visible, true);
    assert.equal(indicator._openAiIcon.visible, true);
    assert.equal(indicator._codexIcon.visible, false);
});

test("circular bars surround any selected logo or CX text and restore it on fallback", () => {
    const indicator = createIndicator();
    indicator._settings.topPanelDisplayMode = "circular-bars";
    const panel = {
        bars: [
            { percentValue: 25, displayPercentValue: 75 },
            { percentValue: 80, displayPercentValue: 20 },
        ],
        showBars: true,
        showLabel: false,
        label: "",
    };
    indicator._monitor.state.snapshot.panel = panel;
    for (const [icon, gicon, actor] of [
        ["openai", "openai-icon", indicator._openAiIcon],
        ["codex", "codex-icon", indicator._codexIcon],
        ["text", null, indicator._prefixLabel],
    ]) {
        indicator._settings.topPanelIndicatorIcon = icon;
        indicator._syncLabel();
        assert.equal(indicator._usageRing.gicon, gicon);
        assert.equal(indicator._usageRing.actor.visible, true);
        for (const plain of [indicator._openAiIcon, indicator._codexIcon, indicator._prefixLabel]) {
            assert.equal(plain.visible, false);
        }
        panel.bars.push({ percentValue: 10, displayPercentValue: 90 });
        indicator._syncLabel();
        assert.equal(indicator._usageRing.actor.visible, false);
        assert.equal(indicator._panelBars.visible, true);
        assert.equal(actor.visible, true);
        panel.bars.pop();
    }
});

test("closed menu updates do not build a view model or update popup actors", async () => {
    const { menuViewModelCalls } = await import(stubUrl);
    const indicator = createIndicator();
    indicator.menu.isOpen = false;
    const previousCalls = menuViewModelCalls.length;
    indicator._syncMenu();
    assert.equal(menuViewModelCalls.length, previousCalls);
});

test("main menu opening syncs current usage and cached resets before requesting fresh inventory", async () => {
    const indicator = createIndicator();
    let openChanged;
    let refreshCount = 0;
    let syncCount = 0;
    const visibleInventories = [];
    const visibleUsage = [];
    indicator._monitor.state.snapshot.menu = { usageItems: [{ id: "initial" }] };
    indicator._popupMenu = {
        headerItem: { planLabel: {} },
        setStatus() {},
        setTrend() {},
        setRefreshLabel() {},
        setUsageItems: (items) => visibleUsage.push(items),
        setBankedResets: ({ snapshot }) => visibleInventories.push(snapshot),
    };
    const cached = { credits: [{ id: "cached" }] };
    indicator._monitor.state.bankedResetSnapshot = cached;
    const refresh = Promise.withResolvers();
    indicator.menu = {
        connect(signal, callback) {
            assert.equal(signal, "open-state-changed");
            openChanged = callback;
            return 1;
        },
        isOpen: false,
        open() {
            this.isOpen = true;
            const result = openChanged(this, true);
            assert.equal(result, undefined, "opening must not return a refresh promise");
        },
        close() {
            this.isOpen = false;
            openChanged(this, false);
        },
    };
    indicator._settings.connect = () => 2;
    indicator._queueMenuBarSync = () => syncCount++;
    indicator._monitor.refreshOnMenuOpen = () => {
        refreshCount++;
        assert.equal(visibleInventories.length, refreshCount);
        assert.equal(visibleInventories.at(-1), cached);
        return refresh.promise;
    };
    indicator._connectSignals();
    indicator.menu.open();
    assert.equal(indicator.menu.isOpen, true);
    assert.equal(refreshCount, 1);
    assert.equal(syncCount, 1, "bar sync is queued while inventory is still pending");
    indicator.menu.close();
    assert.equal(refreshCount, 1, "closing must not refresh inventory");
    assert.equal(syncCount, 1);
    assert.deepEqual(visibleInventories, [cached]);
    assert.deepEqual(visibleUsage, [[{ id: "initial" }]]);
    indicator._monitor.state.snapshot.menu = { usageItems: [{ id: "latest" }] };
    indicator._syncMenu();
    assert.equal(visibleUsage.length, 1, "closed updates must not touch usage actors");
    indicator.menu.open();
    assert.deepEqual(visibleUsage, [[{ id: "initial" }], [{ id: "latest" }]]);
    assert.equal(refreshCount, 2, "each main menu opening requests one refresh");
    assert.equal(syncCount, 2);
    refresh.resolve();
    await refresh.promise;
    assert.equal(refreshCount, 2);
});

test("menu sync passes the full usage collection and other view-model fields", async () => {
    const { menuViewModelCalls } = await import(stubUrl);
    const history = [{ timestamp: "2026-10-26T10:00:00Z", quotas: [{ id: "a", usedPercent: 12 }] }];
    const prediction = { quotas: { a: { trend: "safe" } } };
    const indicator = createIndicator();
    const calls = {};
    indicator._popupMenu = { headerItem: { planLabel: {} } };
    for (const method of ["setStatus", "setTrend", "setBankedResets", "setRefreshLabel"]) {
        indicator._popupMenu[method] = (value) => {
            calls[method] = value;
        };
    }
    indicator._popupMenu.setUsageItems = (items, loading) => {
        calls.setUsageItems = items;
        calls.loading = loading;
    };
    const menu = {
        usageItems: [{ id: "a" }, { id: "b" }, { id: "c" }],
        errorMessage: "Refresh failed",
        statusTitle: "Cached data",
        statusMessage: "Try again later",
        trend: { visible: true, bars: [10, 20] },
        accountType: "Plus",
        refreshLabel: "Last refreshed at 01:40",
    };
    Object.assign(indicator._monitor.state, {
        snapshot: { menu },
        history,
        prediction,
        bankedResetCount: 2,
        bankedResetSnapshot: { credits: [{ id: "selected" }] },
        bankedResetLoading: true,
        bankedResetError: "Inventory failed",
        preparingBankedReset: false,
        preparingBankedResetId: "selected",
        redeemingBankedReset: true,
    });
    for (const usageItems of [menu.usageItems, [menu.usageItems[2]], []]) {
        menu.usageItems = usageItems;
        indicator._syncMenu();
        assert.equal(calls.setUsageItems, usageItems);
        assert.equal(menuViewModelCalls.at(-1)[2], prediction);
        assert.equal(menuViewModelCalls.at(-1)[3], history);
    }
    assert.deepEqual(calls.setStatus, {
        severity: "error",
        title: "Unable to load usage",
        message: menu.errorMessage,
    });
    menu.errorMessage = null;
    menu.loading = true;
    indicator._syncMenu();
    assert.equal(calls.loading, true);
    assert.deepEqual(calls.setStatus, {
        severity: "warning",
        title: menu.statusTitle,
        message: menu.statusMessage,
    });
    menu.statusTitle = null;
    menu.statusMessage = null;
    indicator._syncMenu();
    assert.deepEqual(calls.setStatus, {
        severity: "warning",
        title: null,
        message: null,
    });
    assert.equal(calls.setTrend, menu.trend);
    assert.deepEqual(calls.setBankedResets, {
        count: 2,
        snapshot: indicator._monitor.state.bankedResetSnapshot,
        loading: true,
        error: "Inventory failed",
        preparing: false,
        preparingId: "selected",
        redeeming: true,
    });
    assert.equal(indicator._popupMenu.headerItem.planLabel.text, "Plus");
    assert.equal(calls.setRefreshLabel, menu.refreshLabel);
    menu.refreshLabel = "Last refreshed at 10:44";
    indicator._syncMenu();
    assert.equal(calls.setRefreshLabel, "Last refreshed at 10:44");
});

test("selected reset ID is prepared and only that credit is confirmed and redeemed", async () => {
    const { confirmations } = await import(stubUrl);
    const indicator = createIndicator();
    const credit = { id: "chosen", title: "Selected reward" };
    const prepared = [];
    const redeemed = [];
    let closed = 0;
    indicator.menu = { close: () => closed++ };
    indicator._monitor.prepareBankedReset = async (id) => {
        prepared.push(id);
        return credit;
    };
    indicator._monitor.redeemBankedReset = async (id) => {
        redeemed.push(id);
    };
    indicator._buildMenu();
    indicator._popupMenu.onRedeemBankedReset("chosen");
    await Promise.resolve();
    assert.deepEqual(prepared, ["chosen"]);
    assert.equal(closed, 1);
    const dialog = confirmations.at(-1);
    assert.equal(dialog.credit, credit);
    assert.deepEqual(redeemed, []);
    assert.equal(indicator._monitor.cancellationCount, 0);
    await indicator._confirmBankedReset("other");
    assert.deepEqual(prepared, ["chosen"], "an open confirmation prevents another selection");
    dialog.callbacks.onConfirm();
    assert.deepEqual(redeemed, ["chosen"]);
    assert.equal(
        indicator._monitor.cancellationCount,
        0,
        "confirmation keeps reservation until redemption",
    );
    assert.equal(indicator._resetConfirmationDialog, dialog);
    dialog.destroy();
    assert.equal(indicator._resetConfirmationDialog, null);
    assert.equal(
        indicator._monitor.cancellationCount,
        0,
        "destruction must not cancel a confirmed reset",
    );
});

test("missing selection, cancellation, busy state and destruction never redeem a replacement", async () => {
    const { confirmations } = await import(stubUrl);
    const indicator = createIndicator();
    let closed = 0;
    let prepared = 0;
    indicator.menu = { close: () => closed++ };
    indicator._redeemBankedReset = () => assert.fail("must not redeem");
    indicator._monitor.prepareBankedReset = async () => {
        prepared++;
        return null;
    };
    const previousCount = confirmations.length;
    await indicator._confirmBankedReset("gone");
    assert.equal(closed, 0);
    assert.equal(confirmations.length, previousCount);
    for (const field of ["preparingBankedReset", "redeemingBankedReset"]) {
        indicator._monitor.state[field] = true;
        await indicator._confirmBankedReset("busy");
        indicator._monitor.state[field] = false;
    }
    assert.equal(prepared, 1);
    indicator._monitor.prepareBankedReset = async (id) => ({ id });
    await indicator._confirmBankedReset("cancelled");
    const dialog = confirmations.at(-1);
    dialog.callbacks.onCancel();
    assert.equal(indicator._resetConfirmationDialog, dialog);
    dialog.destroy();
    assert.equal(indicator._resetConfirmationDialog, null);
    assert.equal(indicator._monitor.cancellationCount, 1);
    indicator._monitor.prepareBankedReset = async (id) => {
        indicator.destroy();
        return { id };
    };
    await indicator._confirmBankedReset("destroyed");
    assert.equal(confirmations.length, previousCount + 1);
    assert.equal(
        indicator._monitor.cancellationCount,
        3,
        "destruction and late preparation both release the unused credit",
    );
});

test("destroy releases a selected reset and destroys its confirmation dialog", async () => {
    const { confirmations } = await import(stubUrl);
    const indicator = createIndicator();
    indicator.menu = { close() {} };
    indicator._monitor.prepareBankedReset = async (id) => ({ id });
    await indicator._confirmBankedReset("selected");
    const dialog = confirmations.at(-1);
    indicator.destroy();
    assert.equal(indicator._monitor.cancellationCount, 1);
    assert.equal(indicator._resetConfirmationDialog, null);
    assert.equal(dialog.destroyed, true);
});

test("the popup Refresh action calls the monitor's manual refresh", () => {
    const indicator = createIndicator();
    let calls = 0;
    indicator._monitor.refreshManually = async () => calls++;
    indicator._buildMenu();
    indicator._popupMenu.onRefresh();
    assert.equal(calls, 1);
});

for (const first of ["refresh", "redemption failure", "destruction"]) {
    test(`overlapping refresh and redemption stay busy until both settle (${first} first)`, async () => {
        const indicator = createIndicator();
        const refreshing = [];
        indicator._popupMenu = { setRefreshing: (value) => refreshing.push(value) };
        const refresh = Promise.withResolvers();
        const redemption = Promise.withResolvers();
        indicator._monitor.refreshManually = () => refresh.promise;
        indicator._monitor.redeemBankedReset = () => redemption.promise;
        const refreshingUsage = indicator._refreshManually();
        const redeeming = indicator._redeemBankedReset("selected");

        if (first === "destruction") {
            indicator.destroy();
            indicator._popupMenu = null;
        }
        if (first === "redemption failure") {
            redemption.reject(new Error("redemption failed"));
            await assert.rejects(redeeming, /redemption failed/);
            assert.equal(refreshing.at(-1), true);
            refresh.resolve();
            await refreshingUsage;
        } else {
            refresh.resolve();
            await refreshingUsage;
            assert.equal(refreshing.at(-1), true);
            redemption.resolve();
            await redeeming;
        }
        assert.deepEqual(refreshing, first === "destruction" ? [true] : [true, false]);
    });
}

for (const [method, operation] of [
    ["_refreshManually", "refreshManually"],
    ["_redeemBankedReset", "redeemBankedReset"],
]) {
    test(`${operation} clears the refreshing state on completion`, async () => {
        const indicator = createIndicator();
        const refreshing = [];
        indicator._popupMenu = { setRefreshing: (value) => refreshing.push(value) };
        indicator._monitor[operation] = async () => {};
        await indicator[method]("selected");
        assert.deepEqual(refreshing, [true, false]);
    });

    for (const fails of [false, true]) {
        test(`${operation} ${fails ? "failure" : "completion"} after destruction does not touch the UI`, async () => {
            const indicator = createIndicator();
            const refreshing = [];
            indicator._popupMenu = { setRefreshing: (value) => refreshing.push(value) };
            const request = Promise.withResolvers();
            const error = new Error("request failed");
            indicator._monitor[operation] = () => request.promise;
            const pending = indicator[method]("selected");
            indicator.destroy();
            indicator._popupMenu = null;
            if (fails) {
                request.reject(error);
                await assert.rejects(pending, error);
            } else {
                request.resolve();
                await pending;
            }
            assert.deepEqual(refreshing, [true]);
        });
    }
}

test("destroy while preparation is pending releases any credit returned afterward", async () => {
    const indicator = createIndicator();
    const preparation = Promise.withResolvers();
    indicator._monitor.prepareBankedReset = () => preparation.promise;
    const pending = indicator._confirmBankedReset("selected");
    indicator.destroy();
    assert.equal(indicator._monitor.cancellationCount, 1);
    preparation.resolve({ id: "selected" });
    await pending;
    assert.equal(indicator._monitor.cancellationCount, 2);
    assert.equal(indicator._resetConfirmationDialog, null);
});
