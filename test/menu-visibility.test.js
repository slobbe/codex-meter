import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

const menuUrl = new URL("../src/panel/menu.js", import.meta.url).href;
const activityGridUrl = new URL("../src/panel/activity-grid.js", import.meta.url).href;
// Stub GNOME actors so menu construction and updates can run without GNOME Shell.
const stubUrl = `data:text/javascript,${encodeURIComponent(
    `class Actor {
        constructor(options = {}) {
            if ('vertical' in options) throw new Error('St vertical was removed in GNOME 51');
            this.layout_manager = { orientation: 'horizontal' };
            Object.assign(this, options);
            this.children = [];
            this.clutter_text = {};
            this.signals = {};
        }
        get vscrollbar_policy() { return this._vscrollbarPolicy; }
        set vscrollbar_policy(value) {
            this._vscrollbarPolicy = value;
            this.signals['notify::vscrollbar-policy']?.();
        }
        add_child(child) { this.children.push(child); child.parent = this; }
        get_child_at_index(index) { return this.children[index]; }
        set_child_at_index(child, index) {
            this.children.splice(this.children.indexOf(child), 1);
            this.children.splice(index, 0, child);
        }
        get_accessible() { return { set_description: value => { this.description = value; } }; }
        show() { this.visible = true; }
        hide() { this.visible = false; }
        set_child_above_sibling(child, sibling) {
            this.children.splice(this.children.indexOf(child), 1);
            const index = sibling === null ? this.children.length : this.children.indexOf(sibling) + 1;
            this.children.splice(index, 0, child);
        }
        connect(signal, callback) { this.signals[signal] = callback; }
        connect_after(signal, callback) {
            (this.afterSignals ??= {})[signal] ??= [];
            this.afterSignals[signal].push(callback);
        }
        emit(signal, ...args) {
            // GObject void signals ignore callback returns and then run AFTER handlers.
            this.signals[signal]?.(this, ...args);
            for (const callback of this.afterSignals?.[signal] ?? []) callback(this, ...args);
        }
        add_style_class_name(name) { (this.classes ??= new Set()).add(name); }
        remove_style_class_name(name) { this.classes?.delete(name); }
        add_style_pseudo_class(name) { (this.pseudoClasses ??= new Set()).add(name); }
        remove_style_pseudo_class(name) { this.pseudoClasses?.delete(name); }
        click() { if (this.reactive !== false) this.emit('clicked'); }
        keyPress(key) {
            if (key === 'Return' || key === 'space') this.click();
        }
        has_key_focus() { return Boolean(this.focused); }
        get_allocation_box() { return { get_width: () => this.allocatedWidth ?? 0 }; }
        get_transformed_position() { return [100, this.allocatedY ?? 100]; }
        get_transformed_size() { return [32, 32]; }
        get_preferred_width() { return [60, 60]; }
        get_preferred_height() { return [24, 24]; }
        set_position(x, y) { this.x = x; this.y = y; }
        destroy() {
            this.emit('destroy');
            this.destroyed = true;
            this.signals = {};
            for (const child of [...this.children]) child.destroy();
            if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
        }
    }
    class GridLayout {
        children = new Map();
        constructor(options) { Object.assign(this, options); }
        attach(child, column, row) { this.children.set(column + ',' + row, child); }
    }
    const idleSources = new Map();
    let nextSource = 1;
    export default {
        BoxLayout: Actor, Icon: Actor, Label: Actor, Button: Actor, Widget: Actor, GridLayout,
        Role: { SECTION: 'section' },
        ActorAlign: { CENTER: 0, FILL: 1, END: 2, START: 3 },
        Orientation: { VERTICAL: 'vertical' },
        TextDirection: { RTL: 'rtl' },
        EventType: { KEY_PRESS: 'key-press' },
        ModifierType: { MODIFIER_MASK: 255, LOCK_MASK: 2, MOD2_MASK: 16 },
        KEY_Left: 'Left', KEY_Right: 'Right', KEY_Up: 'Up', KEY_Down: 'Down',
        EVENT_STOP: true, EVENT_PROPAGATE: false,
        PolicyType: { NEVER: 'never', AUTOMATIC: 'automatic' },
        PRIORITY_DEFAULT_IDLE: 200,
        SOURCE_REMOVE: false,
        idle_add(_priority, callback) {
            const id = nextSource++;
            idleSources.set(id, callback);
            return id;
        },
        Source: { remove: id => idleSources.delete(id) },
    };
    export function runIdle() {
        for (const [id, callback] of [...idleSources]) {
            if (idleSources.delete(id)) callback();
        }
    }
    export const uiGroup = new Actor();
    export const layoutManager = { findMonitorForActor: () => ({ x: 0, width: 130 }) };
    export const PopupBaseMenuItem = Actor;
    export class PopupSeparatorMenuItem extends Actor {}
    export class PopupMenuItem extends Actor {
        get actor() { return this; }
        constructor(text, options = {}) {
            super(options);
            this.label = new Actor({ text });
        }
        activate(event) { this.emit('activate', event); }
        click() { if (this.reactive !== false) this.activate({ type: 'button-release' }); }
        keyPress(key) {
            if (this.reactive !== false && (key === 'Return' || key === 'space'))
                this.activate({ type: 'key-press', key });
        }
        setSensitive(sensitive) {
            this.sensitive = sensitive;
            this.reactive = sensitive;
            this.can_focus = sensitive;
        }
    }
    export class NativeMenu extends Actor {
        constructor() {
            super();
            this.box = new Actor();
            this.isOpen = true;
            this.closeCount = 0;
        }
        addMenuItem(item, index = this.children.length) {
            this.add_child(item);
            this.set_child_at_index(item, index);
            // PopupMenuBase._connectItemSignals uses an AFTER handler to close the top menu.
            item.connect_after('activate', () => {
                let menu = this;
                while (menu.parentMenu) menu = menu.parentMenu;
                menu.close();
            });
            if (item.menu) item.menu.parentMenu = this;
        }
        close() { this.isOpen = false; this.closeCount++; }
    }
    export class PopupSubMenuMenuItem extends PopupMenuItem {
        constructor(text) {
            super(text);
            this.menu = new NativeMenu();
            this.menu.box = this.menu;
            this.menu.actor = new Actor();
            this.menu.actor.vscrollbar_policy = 'never';
            this.menu.close = () => { this.menu.isOpen = false; };
            this.menu.open = () => {
                if (this.menu.isOpen) return;
                this.menu.isOpen = true;
                this.menu.signals['open-state-changed']?.(this.menu, true);
                // Shell chooses once, after emitting open-state-changed.
                this.menu.actor.vscrollbar_policy =
                    this.menu.children.length > 10 ? 'automatic' : 'never';
            };

        }
    }
    export class UsageBar {
        constructor() {
            this.actor = new Actor();
            this.actor.connect('notify::width', () => this.sync());
            this.syncCount = 0;
        }
        update(state) { this.state = state; }
        sync() { this.syncCount += 1; }
    }`,
)}`;
const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier.endsWith("/i18n.js")) return nextResolve(specifier, context);
        if (
            (context.parentURL === activityGridUrl && specifier !== "./activity-grid-model.js") ||
            (context.parentURL === menuUrl &&
                specifier !== "./view-model.js" &&
                specifier !== "./activity-grid.js")
        ) {
            return { url: stubUrl, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});
let CodexMeterPopupMenu;
try {
    ({ CodexMeterPopupMenu } = await import(menuUrl));
} finally {
    hooks.deregister();
}

test("usage and banner rows stay vertical without the removed St property", () => {
    const menu = new CodexMeterPopupMenu({});
    const items = [menu._createUsageItem("Usage"), menu.statusItem];
    for (const item of items) {
        assert.equal(item.children[0].layout_manager.orientation, "vertical");
    }
});

test("shows activity details on hover or with arrow keys from one focus stop", async () => {
    const { runIdle, uiGroup } = await import(stubUrl);
    const menu = new CodexMeterPopupMenu({});
    assert.equal(menu.trendItem.visible, false);
    const [box] = menu.trendItem.children;
    const [titleLabel, grid] = box.children;
    const layout = grid.layout_manager;
    const { children } = layout;
    assert.equal(children.size, 0, "do not build cells until there is activity to show");

    const title = "Activity over 28 days";
    const summary = "6-hour blocks: 109 active, 1 with no activity, 1 with no data.";
    const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    menu.setTrend({
        visible: true,
        title,
        summary,
        days: Array.from({ length: 28 }, (_, day) => ({
            label: weekdays[day % 7][0],
            dateLabel: `${weekdays[day % 7]}, ${day < 6 ? `${26 + day} Oct` : `${day - 5} Nov`}`,
            cells: day === 27 ? ["empty", "high", "unknown", "future"] : Array(4).fill("low"),
        })),
    });
    const tooltip = uiGroup.children.at(-1);
    assert.equal(menu.trendItem.visible, true);
    assert.equal(box.layout_manager.orientation, "vertical");
    assert.equal(titleLabel.text, title);
    assert.equal(box.children.length, 2, "the activity summary is not shown below the grid");
    assert.equal(menu.trendItem.can_focus, true);
    assert.equal(menu.trendItem.reactive, true, "Clutter must deliver key events to the grid");
    assert.equal(menu.trendItem.activate, false);
    assert.equal(menu.trendItem.accessible_name, `${title}. ${summary}`);
    assert.equal(grid.x_expand, true);
    assert.equal(layout.column_spacing, 2);
    assert.equal(layout.row_spacing, 2);
    assert.equal(children.size, 126);
    assert.equal(children.get("0,0").text, "M");
    assert.equal(children.get("6,0").text, "S");
    assert.equal(children.has("7,0"), false);
    assert.equal(children.get("8,0").text, "T");
    const lastDayStates = ["No activity", "High activity", "No data", "Future"];
    for (const [index, state] of lastDayStates.entries()) {
        const actor = children.get(`27,${index + 1}`);
        assert.equal(actor.can_focus, false);
        assert.ok(actor.accessible_name.endsWith(`: ${state}`));
        actor.mapped = true;
        actor.hover = true;
        actor.emit("notify::hover");
        assert.equal(tooltip.text, actor.accessible_name);
        actor.hover = false;
        actor.emit("notify::hover");
    }
    assert.match(children.get("27,2").style_class, /cx-activity-grid-cell-high/);
    assert.match(children.get("27,4").style_class, /cx-activity-grid-cell-future/);

    const cell = children.get("0,1");
    const lastMonday = children.get("21,1");
    const heightRequests = [];
    for (const square of [cell, lastMonday]) {
        square.natural_height = 0;
        Object.defineProperty(square, "height", {
            set(height) {
                heightRequests.push(height);
                this.natural_height = height;
            },
        });
    }
    const allocate = () => {
        grid.emit("notify::allocation");
        runIdle();
    };
    grid.emit("notify::allocation");
    cell.allocatedWidth = 10;
    lastMonday.allocatedWidth = 11;
    runIdle();
    assert.deepEqual(heightRequests, [10, 11]);
    allocate();
    assert.deepEqual(
        heightRequests,
        [10, 11],
        "height-only allocation must not request new heights",
    );

    cell.mapped = true;
    cell.hover = true;
    cell.emit("notify::hover");
    assert.equal(tooltip.visible, true);
    assert.equal(tooltip.text, "Mon, 26 Oct, midnight to 6 am: Low activity");
    assert.equal(tooltip.x, 70, "the tooltip must fit inside the monitor");
    cell.allocatedWidth = 9;
    cell.allocatedY = 110;
    allocate();
    assert.deepEqual(heightRequests, [10, 11, 9]);
    assert.equal(tooltip.y, 80, "allocation must move the active tooltip");
    cell.mapped = false;
    cell.emit("notify::mapped");
    assert.equal(tooltip.visible, false);
    lastMonday.mapped = true;
    lastMonday.hover = true;
    lastMonday.emit("notify::hover");
    assert.equal(tooltip.text, "Mon, 16 Nov, midnight to 6 am: Low activity");
    lastMonday.hover = false;
    lastMonday.emit("notify::hover");
    assert.equal(tooltip.visible, false);

    const item = menu.trendItem;
    const next = children.get("1,1");
    const below = children.get("1,2");
    cell.mapped = next.mapped = below.mapped = true;
    cell.hover = false;
    item.mapped = true;
    const press = (key, modifiers = 0) =>
        item.signals["captured-event"](item, {
            type: () => "key-press",
            get_state: () => modifiers,
            get_key_symbol: () => key,
        });
    const assertSelected = (selected) => {
        assert.equal(tooltip.visible, true);
        assert.equal(tooltip.text, selected.accessible_name);
        assert.ok(item.accessible_name.endsWith(selected.accessible_name));
        assert.ok(selected.pseudoClasses.has("selected"));
    };
    for (const direction of ["ltr", "rtl"]) {
        grid.text_direction = direction;
        item.emit("key-focus-in");
        assertSelected(cell);
        for (const key of ["Up", "Left", "Tab", "Escape", "Return"]) {
            assert.equal(press(key), false, `${key} must reach the menu in ${direction}`);
        }
        assert.equal(press("Right", 1), false, "modified arrows must reach the menu");
        assert.equal(press("Right"), true);
        assert.equal(cell.pseudoClasses.has("selected"), false);
        assertSelected(next);
        assert.equal(press("Down"), true);
        assertSelected(below);
        assert.equal(press("Up"), true);
        assert.equal(press("Left"), true);
        assertSelected(cell);
    }
    item.emit("key-focus-out");
    assert.equal(tooltip.visible, false);
    assert.equal(cell.pseudoClasses.has("selected"), false);
    assert.equal(item.accessible_name, `${title}. ${summary}`);
    item.emit("key-focus-in");
    item.mapped = false;
    item.emit("notify::mapped");
    assert.equal(tooltip.visible, false);
    assert.equal(cell.pseudoClasses.has("selected"), false);

    menu.setTrend({ visible: false, title, summary: "", days: [] });
    assert.equal(menu.trendItem.visible, false);
    cell.allocatedWidth = 8;
    grid.emit("notify::allocation");
    menu.trendItem.destroy();
    runIdle();
    assert.deepEqual(heightRequests, [10, 11, 9], "destroy must cancel pending sizing");
    assert.equal(uiGroup.children.includes(tooltip), false);
});

test("reconciles usage rows through 0 -> 3 -> 1 -> 0 and updates all row data", (t) => {
    for (const method of ["_createBannerItem", "_createHeaderItem"]) {
        t.mock.method(CodexMeterPopupMenu.prototype, method, () => ({}));
    }
    const menu = new CodexMeterPopupMenu({});
    const items = [];
    menu.addToMenu({
        box: { add_style_class_name() {} },
        addMenuItem(item, position = items.length) {
            items.splice(position, 0, item);
            if (item.destroy) {
                const destroy = item.destroy.bind(item);
                item.destroy = () => {
                    items.splice(items.indexOf(item), 1);
                    destroy();
                };
            }
        },
    });
    const fixedItems = [...items];
    assert.deepEqual(menu.usageItems, []);
    menu.syncBars();
    const viewModels = ["a", "b", "c"].map((id, index) => ({
        id,
        visible: index !== 1,
        title: `Usage ${id}`,
        value: `${index * 10}%`,
        percentLabel: "used",
        prediction: `Prediction ${id}`,
        predictionStyle: ["safe", "warning", "exhausted"][index],
        colorStyleClass: ["cx-color-safe", "cx-color-warning", "cx-color-exhausted"][index],
        reset: `Reset ${id}`,
        percentValue: index * 10,
        displayPercentValue: 100 - index * 10,
        displayBaselinePercentValue: index * 20,
    }));
    const assertRow = (item, vm) => {
        assert.equal(item.visible, vm.visible);
        assert.equal(item.titleLabel.text, vm.title);
        assert.equal(item.valueLabel.text, `${vm.value} ${vm.percentLabel}`);
        assert.equal(item.predictionLabel.text, vm.prediction);
        assert.equal(item.resetLabel.text, vm.reset);
        assert.deepEqual(
            item.predictionLabel.classes ?? new Set(),
            new Set(vm.predictionStyle === "muted" ? ["cx-muted"] : []),
        );
        assert.deepEqual(item.usageBar.state, {
            percentValue: vm.percentValue,
            displayPercentValue: vm.displayPercentValue,
            displayBaselinePercentValue: vm.displayBaselinePercentValue,
            colorStyleClass: vm.colorStyleClass,
        });
    };
    menu.setUsageItems([], true);
    assert.equal(menu.loadingItem.visible, true);
    assert.equal(menu.loadingItem.label.text, "Loading usage…");
    assert.equal(menu.loadingItem.can_focus, false);
    assert.deepEqual(menu.usageItems, []);
    menu.syncBars();

    menu.setUsageItems(viewModels);
    assert.equal(menu.loadingItem.visible, false);
    const rows = [...menu.usageItems];
    assert.deepEqual(items, [...fixedItems.slice(0, 1), ...rows, ...fixedItems.slice(1)]);
    rows.forEach((item, index) => assertRow(item, viewModels[index]));
    menu.syncBars();
    assert.deepEqual(
        rows.map((item) => item.usageBar.syncCount),
        [1, 1, 1],
    );

    const reordered = [...viewModels].reverse();
    menu.setUsageItems(reordered);
    assert.deepEqual(menu.usageItems, rows);
    rows.forEach((item, index) => assertRow(item, reordered[index]));
    assert.deepEqual(items, [...fixedItems.slice(0, 1), ...rows, ...fixedItems.slice(1)]);

    const updated = {
        ...viewModels[2],
        visible: false,
        predictionStyle: "muted",
        title: "Changed",
        value: "42%",
        percentLabel: "left",
        prediction: "",
        reset: "Later",
        percentValue: 42,
        displayPercentValue: 58,
        displayBaselinePercentValue: null,
    };
    menu.setUsageItems([updated]);
    assert.equal(menu.usageItems[0], rows[0]);
    assertRow(rows[0], updated);
    for (const row of rows.slice(1)) {
        assert.equal(row.destroyed, true);
        assert.equal(row.usageBar.actor.destroyed, true);
        assert.deepEqual(row.usageBar.actor.signals, {});
    }
    assert.deepEqual(items, [...fixedItems.slice(0, 1), rows[0], ...fixedItems.slice(1)]);
    menu.syncBars();
    assert.deepEqual(
        rows.map((item) => item.usageBar.syncCount),
        [2, 1, 1],
    );
    menu.setUsageItems([]);
    menu.syncBars();
    assert.equal(rows[0].destroyed, true);
    assert.deepEqual(menu.usageItems, []);
    assert.deepEqual(items, fixedItems);
    assert.deepEqual(
        rows.map((item) => item.usageBar.syncCount),
        [2, 1, 1],
    );
});

test("popup constrains its width independently of pace text and visible content", async () => {
    const { NativeMenu } = await import(stubUrl);
    const nativeMenu = new NativeMenu();
    const menu = new CodexMeterPopupMenu({});
    menu.addToMenu(nativeMenu);
    const stylesheet = readFileSync(new URL("../src/stylesheet.css", import.meta.url), "utf8");
    assert.match(stylesheet, /\.cx-popup-menu\s*\{\s*width:\s*28em;/);
    assert.match(stylesheet, /\.cx-usage-prediction\s*\{\s*text-align:\s*left;/);
    const assertFixedWidth = () => {
        assert.equal(nativeMenu.box.classes.has("cx-popup-menu"), true);
    };
    assertFixedWidth();
    for (const prediction of [
        "At this pace: lasts until reset",
        "At this pace: runs out ~2h 30m early",
        "At this pace: runs out in ~2d 12h",
        "Quota exhausted",
        "",
        "At this pace: lasts until reset",
    ]) {
        menu.setUsageItems(
            ["session", "weekly"].map((id) => ({
                id,
                visible: true,
                prediction,
                reset: "resets in 6d 12h (10 Nov, 14:00)",
            })),
        );
        for (const item of menu.usageItems) {
            for (const label of [item.predictionLabel, item.resetLabel]) {
                assert.equal(label.clutter_text.line_wrap, true);
                assert.equal(label.clutter_text.ellipsize, 0);
            }
        }
        assertFixedWidth();
    }
    menu.setUsageItems([]);
    menu.setStatus({
        severity: "error",
        title: "Unable to load usage",
        message: "Long error details ".repeat(20),
    });
    assertFixedWidth();
    assert.equal(menu.statusItem.children[0].width, undefined);
});

test("banners preserve expansion defaults and user toggles across detail updates", () => {
    for (const [severity, title, initiallyExpanded] of [
        ["error", "Unable to load usage", true],
        ["warning", "Showing cached data", false],
    ]) {
        const menu = new CodexMeterPopupMenu({});
        const item = menu.statusItem;
        const update = (message) => menu.setStatus({ severity, title, message });
        const [heading, message] = item.children[0].children;
        const expander = heading.child.children[2];
        const assertExpanded = (expanded) => {
            assert.equal(message.visible, expanded);
            assert.equal(expander.icon_name, expanded ? "pan-down-symbolic" : "pan-end-symbolic");
            assert.equal(
                heading.accessible_name,
                `${expanded ? "Hide" : "Show"} ${item.titleLabel.text.toLowerCase()} details`,
            );
        };

        assert.equal(item.visible, false);
        assert.equal(message.text, "");
        assertExpanded(false);
        assert.equal(expander.visible, false);
        assert.equal(heading.reactive, false);
        assert.equal(heading.can_focus, false);

        update("First details");
        assert.equal(item.visible, true);
        assert.equal(message.text, "First details");
        assert.equal(expander.visible, true);
        assert.equal(heading.reactive, true);
        assert.equal(heading.can_focus, true);
        assertExpanded(initiallyExpanded);

        heading.signals.clicked();
        assertExpanded(!initiallyExpanded);
        update("First details");
        assertExpanded(!initiallyExpanded);
        update("Changed details");
        assertExpanded(initiallyExpanded);

        for (const empty of ["", null, undefined]) {
            update(empty);
            assert.equal(message.text, "");
            assertExpanded(false);
            assert.equal(expander.visible, false);
            assert.equal(heading.reactive, false);
            assert.equal(heading.can_focus, false);
        }
        update("First details");
        assertExpanded(initiallyExpanded);
    }
});

test("one status banner switches severity, resets expansion, and clears", () => {
    const menu = new CodexMeterPopupMenu({});
    const item = menu.statusItem;
    const [heading] = item.children[0].children;
    for (const severity of ["error", "warning", "error"]) {
        const isError = severity === "error";
        menu.setStatus({ severity, title: "Status", message: "Same details" });
        assert.equal(menu.statusItem, item);
        assert.equal(item.visible, true);
        assert.equal(item.icon.icon_name, `dialog-${severity}-symbolic`);
        const color = isError ? "danger" : "warning";
        assert.equal(item.icon.style_class, `popup-menu-icon cx-status-icon-${color}`);
        assert.equal(item.titleLabel.style_class, "cx-error-title");
        assert.equal(item.messageLabel.style_class, `cx-error-message cx-error-message-${color}`);
        assert.equal(item.messageLabel.visible, isError);
        heading.signals.clicked();
        menu.setStatus({ severity, title: "Status", message: "Same details" });
        assert.equal(item.messageLabel.visible, !isError);
    }
    for (const message of [null, "", undefined]) {
        menu.setStatus({ message });
        assert.equal(item.visible, false);
        assert.equal(item.messageLabel.visible, false);
    }
});

test("setStatus never writes view-model-owned usage or trend visibility", () => {
    for (const rowVisible of [false, true]) {
        for (const rowCount of [0, 1, 3]) {
            for (const trendVisible of [false, true]) {
                const menu = new CodexMeterPopupMenu({});
                const actor = (visible) =>
                    Object.defineProperty({}, "visible", {
                        get: () => visible,
                        set: () =>
                            assert.fail("setStatus must not write usage or trend visibility"),
                    });
                menu.usageItems = Array.from({ length: rowCount }, () => actor(rowVisible));
                menu.trendItem = actor(trendVisible);
                for (const severity of ["error", "warning"]) {
                    for (const message of ["Unable to refresh", null, ""]) {
                        menu.setStatus({ severity, message });
                        for (const item of menu.usageItems) assert.equal(item.visible, rowVisible);
                        assert.equal(menu.trendItem.visible, trendVisible);
                    }
                }
            }
        }
    }
});

test("noninteractive header precedes usage and activity, then banked resets, status banner, and footer", () => {
    const calls = [];
    const menu = new CodexMeterPopupMenu({
        onRefresh: () => calls.push("refresh"),

        onOpenPreferences: () => calls.push("preferences"),
    });
    const items = [];
    menu.addToMenu({
        box: { add_style_class_name() {} },
        addMenuItem: (item) => items.push(item),
        close() {},
    });
    assert.deepEqual(items, [
        menu.headerItem,
        menu.loadingItem,
        menu.trendItem,
        items[3],
        menu.bankedResetsItem,
        items[5],
        menu.statusItem,
        menu.footerItem,
    ]);
    assert.equal(items[3].constructor.name, "PopupSeparatorMenuItem");
    assert.equal(items[5].constructor.name, "PopupSeparatorMenuItem");
    assert.equal(menu.footerItem.reactive, false);
    assert.equal(menu.footerItem.can_focus, false);
    assert.deepEqual(menu.footerItem.children, [
        menu.footerItem.statusLabel,
        menu.refreshButton,
        menu.preferencesButton,
    ]);
    for (const [button, icon, label] of [
        [menu.refreshButton, "view-refresh-symbolic", "Refresh"],
        [menu.preferencesButton, "preferences-system-symbolic", "Preferences"],
    ]) {
        assert.equal(button.child.icon_name, icon);
        assert.equal(button.style_class, "icon-button");
        assert.equal(button.accessible_name, label);
        assert.equal(button.can_focus, true);
    }
    assert.equal(menu.bankedResetsItem.constructor.name, "PopupSubMenuMenuItem");
    assert.equal(menu.headerItem.reactive, false);
    assert.equal(menu.headerItem.can_focus, false);
    assert.deepEqual(menu.headerItem.children, [
        menu.headerItem.titleLabel,
        menu.headerItem.planLabel,
    ]);
    assert.equal(menu.headerItem.titleLabel.text, "Codex Usage");
    assert.equal(menu.headerItem.planLabel.x_expand, true);
    assert.equal(menu.headerItem.planLabel.x_align, 2);
    assert.equal(menu.headerItem.planLabel.y_align, menu.headerItem.titleLabel.y_align);
    menu.refreshButton.click();
    menu.preferencesButton.click();
    const submenu = menu.bankedResetsItem.menu;
    assert.equal(submenu.signals["open-state-changed"], undefined);
    submenu.open();
    submenu.close();
    submenu.open();
    assert.deepEqual(calls, ["refresh", "preferences"], "submenu expansion has no fetch trigger");
    menu.setRefreshing(true);
    assert.equal(menu.refreshButton.reactive, false);
    assert.equal(menu.footerItem.statusLabel.text, "Refreshing…");
    menu.setRefreshing(false);
    assert.equal(menu.refreshButton.reactive, true);
    assert.equal(menu.footerItem.statusLabel.text, "Not refreshed yet");
});

test("native mouse and keyboard Refresh activation stays open; other actions still close", async () => {
    const { NativeMenu } = await import(stubUrl);
    for (const input of ["mouse", "Return", "space"]) {
        const nativeMenu = new NativeMenu();
        const calls = [];
        let finishRefresh;
        const pending = new Promise((resolve) => {
            finishRefresh = resolve;
        });
        const menu = new CodexMeterPopupMenu({
            onRefresh: () => {
                calls.push("refresh");
                menu.setRefreshing(true);
                void pending.then(() => menu.setRefreshing(false));
            },
            onOpenPreferences: () => {
                calls.push("preferences");
                return true;
            },
            onRedeemBankedReset: (id) => calls.push(id),
        });
        menu.addToMenu(nativeMenu);
        const activate = (item) => {
            if (input === "mouse") item.click();
            else item.keyPress(input);
        };

        activate(menu.refreshButton);
        assert.deepEqual(calls, ["refresh"], input);
        assert.equal(nativeMenu.isOpen, true, input);
        assert.equal(nativeMenu.closeCount, 0, "must not close and reopen");
        assert.equal(menu.footerItem.statusLabel.text, "Refreshing…");
        assert.equal(menu.refreshButton.reactive, false);
        assert.equal(menu.refreshButton.can_focus, false);
        activate(menu.refreshButton);
        assert.deepEqual(calls, ["refresh"], "busy refresh cannot activate again");
        finishRefresh();
        await pending;
        assert.equal(menu.footerItem.statusLabel.text, "Not refreshed yet");
        assert.equal(menu.refreshButton.reactive, true);
        assert.equal(menu.refreshButton.can_focus, true);
        assert.equal(nativeMenu.isOpen, true);

        // Preferences explicitly closes the popup before opening its window.
        activate(menu.preferencesButton);
        assert.deepEqual(calls, ["refresh", "preferences"]);
        assert.equal(nativeMenu.isOpen, false);
        assert.equal(nativeMenu.closeCount, 1);

        nativeMenu.isOpen = true;
        menu.setBankedResets({
            snapshot: { credits: [{ id: "selected", status: "available", title: "Gift" }] },
        });
        activate(menu.bankedResetsItem.menu.children[0]);
        assert.deepEqual(calls, ["refresh", "preferences", "selected"]);
        assert.equal(nativeMenu.isOpen, false);
        assert.equal(nativeMenu.closeCount, 2);
    }
});

test("footer tooltips follow hover and keyboard focus and are cleaned up with their buttons", async () => {
    const { uiGroup } = await import(stubUrl);
    const menu = new CodexMeterPopupMenu({});
    const tooltip = uiGroup.children.findLast((actor) => actor.text === "Refresh");
    const button = menu.refreshButton;
    const popup = new uiGroup.constructor();
    uiGroup.add_child(popup);
    assert.equal(tooltip.text, "Refresh");
    assert.equal(tooltip.visible, false);
    button.mapped = true;
    button.hover = true;
    button.emit("notify::hover");
    assert.equal(tooltip.visible, true);
    assert.equal(uiGroup.children.at(-1), tooltip, "tooltip must be above the popup");
    assert.equal(tooltip.x, 86);
    assert.equal(tooltip.y, 70);
    button.hover = false;
    button.emit("notify::hover");
    assert.equal(tooltip.visible, false);
    button.focused = true;
    button.emit("key-focus-in");
    assert.equal(tooltip.visible, true);
    button.mapped = false;
    button.emit("notify::mapped");
    assert.equal(tooltip.visible, false);
    menu.footerItem.destroy();
    assert.equal(tooltip.destroyed, true);
    assert.equal(uiGroup.children.includes(tooltip), false);
    popup.destroy();
});

test("refresh label tracks snapshots and restores the latest timestamp after busy feedback", () => {
    const menu = new CodexMeterPopupMenu({});
    assert.equal(menu.footerItem.statusLabel.text, "Not refreshed yet");
    menu.setRefreshLabel("Last refreshed at 10:44");
    assert.equal(menu.footerItem.statusLabel.text, "Last refreshed at 10:44");
    assert.equal(menu.refreshButton.reactive, true);

    menu.setRefreshing(true);
    assert.equal(menu.footerItem.statusLabel.text, "Refreshing…");
    assert.equal(menu.refreshButton.reactive, false);
    menu.setRefreshLabel("Last refreshed at 10:45");
    assert.equal(menu.footerItem.statusLabel.text, "Refreshing…");
    assert.equal(menu.refreshButton.reactive, false);
    menu.setRefreshing(false);
    assert.equal(menu.footerItem.statusLabel.text, "Last refreshed at 10:45");
    assert.equal(menu.refreshButton.reactive, true);

    // A failed refresh leaves the last fetched snapshot's timestamp unchanged.
    menu.setRefreshing(true);
    menu.setRefreshLabel("Last refreshed at 10:45");
    menu.setRefreshing(false);
    assert.equal(menu.footerItem.statusLabel.text, "Last refreshed at 10:45");
    assert.equal(menu.refreshButton.reactive, true);

    menu.setRefreshLabel("Not refreshed yet");
    menu.setRefreshing(true);
    menu.setRefreshLabel("Not refreshed yet");
    assert.equal(menu.footerItem.statusLabel.text, "Refreshing…");
    assert.equal(menu.refreshButton.reactive, false);
    menu.setRefreshing(false);
    assert.equal(menu.footerItem.statusLabel.text, "Not refreshed yet");
    assert.equal(menu.refreshButton.reactive, true);
});

test("banked resets show inventory states and disable stale or busy redemption", () => {
    const redeemed = [];
    const menu = new CodexMeterPopupMenu({ onRedeemBankedReset: (id) => redeemed.push(id) });
    const rows = () => menu.bankedResetsItem.menu.children;
    const state = {
        count: null,
        snapshot: null,
        loading: true,
        error: null,
        preparing: false,
        redeeming: false,
    };
    menu.setBankedResets(state);
    assert.equal(rows()[0].label.text, "Loading banked resets…");
    assert.equal(rows()[0].reactive, false);
    state.loading = false;
    menu.setBankedResets(state);
    assert.equal(rows()[0].label.text, "Banked resets unavailable");
    state.snapshot = { credits: [] };
    state.count = 0;
    menu.setBankedResets(state);
    assert.equal(rows()[0].label.text, "No banked resets available");
    assert.equal(menu.bankedResetsItem.label.text, "Banked Resets (0)");
    state.snapshot.credits = [{ id: "a", status: "available", title: "Gift" }];
    menu.setBankedResets(state);
    const availableRow = rows()[0];
    availableRow.signals.activate();
    assert.deepEqual(redeemed, ["a"]);
    menu.setBankedResets(state);
    assert.equal(rows()[0], availableRow, "unchanged sync preserves keyboard focus");
    for (const field of ["loading", "preparing", "redeeming", "error"]) {
        state[field] = field === "error" ? "Network failed" : true;
        menu.setBankedResets(state);
        if (field !== "preparing") assert.equal(rows()[0].reactive, false);
        assert.equal(rows().at(-1).sensitive, false);
        rows().at(-1).signals.activate();
        assert.deepEqual(redeemed, ["a"]);
        if (field === "error") {
            const { label } = rows()[0];
            assert.equal(label.text, "Banked resets unavailable: Network failed");
            assert.equal(label.clutter_text.line_wrap, true);
            assert.equal(label.clutter_text.ellipsize, 0);
        }
        if (field === "redeeming") assert.equal(rows()[0].label.text, "Redeeming reset…");
        state[field] = field === "error" ? null : false;
    }
});

test("manual validation checks only the selected row and restores labels on completion or failure", (t) => {
    t.mock.method(Date, "now", () => Date.parse("2030-01-31T00:00:00Z"));
    const redeemed = [];
    const menu = new CodexMeterPopupMenu({ onRedeemBankedReset: (id) => redeemed.push(id) });
    const state = {
        snapshot: {
            credits: [
                {
                    id: "first",
                    status: "available",
                    title: "Reward",
                    reset_type: "usage_limit",
                    expires_at: "2030-02-01T00:00:00Z",
                },
                { id: "second", status: "available", title: "Weekly reset", reset_type: "weekly" },
            ],
        },
        loading: false,
        error: null,
        preparing: false,
        preparingId: null,
    };
    const rows = () => menu.bankedResetsItem.menu.children;
    const labels = () => rows().map((row) => row.label.text);
    menu.setBankedResets(state);
    const originalLabels = labels();
    assert.deepEqual(originalLabels, [
        "Reward (Usage limit) · Expires in 1d",
        "Weekly reset · Expiry unknown",
    ]);
    for (const error of [null, "Validation failed"]) {
        Object.assign(state, {
            preparing: true,
            preparingId: "second",
            loading: true,
            error: null,
        });
        menu.setBankedResets(state);
        assert.deepEqual(labels(), [originalLabels[0], "Weekly reset · Checking…"]);
        // Changing only the selected ID must invalidate the UI cache.
        state.preparingId = "first";
        menu.setBankedResets(state);
        assert.deepEqual(labels(), ["Reward (Usage limit) · Checking…", originalLabels[1]]);
        for (const row of rows()) {
            assert.equal(row.sensitive, false);
            row.signals.activate();
        }
        assert.deepEqual(redeemed, []);
        // Inventory settles before preparation's finally block, including on failure.
        Object.assign(state, { loading: false, error });
        menu.setBankedResets(state);
        assert.deepEqual(labels(), ["Reward (Usage limit) · Checking…", originalLabels[1]]);
        Object.assign(state, { preparing: false, error: null });
        menu.setBankedResets(state);
        assert.deepEqual(labels(), originalLabels, "reservation ID alone must not show checking");
        for (const row of rows()) assert.equal(row.sensitive, true);
    }
});

test("banked reset rows sort soonest expiry first, format metadata, and select the exact ID", (t) => {
    t.mock.method(Date, "now", () => Date.parse("2030-01-31T00:00:00Z"));
    const redeemed = [];
    const menu = new CodexMeterPopupMenu({ onRedeemBankedReset: (id) => redeemed.push(id) });
    const credits = [
        {
            id: "unknown",
            status: "available",
            title: "Gift",
            reset_type: "usage_limit",
            expires_at: "invalid",
        },
        {
            id: "late",
            status: "available",
            title: "Weekly reset",
            reset_type: "weekly",
            expires_at: "2030-12-01T00:00:00Z",
        },
        { id: "spent", status: "redeemed", title: "Spent", expires_at: "2030-01-01T00:00:00Z" },
        {
            id: "soon",
            status: "available",
            title: "Reward",
            reset_type: "usage_limit",
            expires_at: "2030-02-01T00:00:00Z",
        },
        { id: "missing", status: "available" },
    ];
    menu.setBankedResets({ count: 4, snapshot: { credits }, loading: false, error: null });
    const rows = menu.bankedResetsItem.menu.children;
    assert.equal(rows.length, 4);
    assert.equal(rows[0].label.text, "Reward (Usage limit) · Expires in 1d");
    assert.equal(rows[1].label.text, "Weekly reset · Expires in 304d");
    assert.equal(rows[2].label.text, "Gift (Usage limit) · Expiry unknown");
    for (const row of rows) {
        assert.equal(row.constructor.name, "PopupMenuItem");
        assert.doesNotMatch(row.label.text, /[\r\n]/);
        assert.doesNotMatch(row.label.text, /2030|\d{2}:\d{2}|\d{4}-\d{2}-\d{2}/);
    }
    assert.equal(rows[3].label.text, "Usage limit reset · Expiry unknown");
    for (const row of rows) row.signals.activate();
    assert.deepEqual(redeemed, ["soon", "late", "unknown", "missing"]);
    assert.equal(credits[0].id, "unknown", "sorting does not mutate monitor inventory");
});

test("banked reset titles retain existing type details without duplicated parentheses", () => {
    const menu = new CodexMeterPopupMenu({});
    const titles = [
        ["Full reset (Weekly + 5hr)", "full", "Full reset (Weekly + 5hr)"],
        ["Full reset (Weekly + 5hr)", "usage_limit", "Full reset (Weekly + 5hr)"],
        ["Full reset", "full", "Full reset"],
        ["Reward", "weekly", "Reward (Weekly)"],
        [null, "usage_limit", "Usage limit reset"],
        ["Special reward", null, "Special reward"],
    ];
    menu.setBankedResets({
        snapshot: {
            credits: titles.map(([title, reset_type], index) => ({
                id: String(index),
                status: "available",
                title,
                reset_type,
            })),
        },
    });
    assert.deepEqual(
        menu.bankedResetsItem.menu.children.map((row) => row.label.text),
        titles.map(([, , title]) => `${title} · Expiry unknown`),
    );
});

test("native submenu stays scrollable when a large inventory arrives after opening", async () => {
    let finishLoading;
    const loaded = new Promise((resolve) => {
        finishLoading = resolve;
    });
    const menu = new CodexMeterPopupMenu({});
    const refresh = loaded.then(() => {
        menu.setBankedResets({
            snapshot: {
                credits: Array.from({ length: 100 }, (_, index) => ({
                    id: String(index),
                    status: "available",
                    title: `Reset ${index}`,
                })),
            },
            loading: false,
        });
    });
    menu.setBankedResets({ snapshot: null, loading: true });
    const submenu = menu.bankedResetsItem.menu;
    submenu.open();
    assert.equal(submenu.isOpen, true);
    assert.equal(submenu.children[0].label.text, "Loading banked resets…");
    finishLoading();
    await refresh;
    assert.equal(submenu.isOpen, true);
    assert.equal(submenu.children.length, 100);
    assert.equal(submenu.actor.vscrollbar_policy, "automatic");
    menu.setBankedResets({ snapshot: { credits: [] }, loading: false });
    submenu.close();
    submenu.open();
    assert.equal(
        submenu.actor.vscrollbar_policy,
        "automatic",
        "Shell's next open must not restore NEVER",
    );
});

test("cached reset rows update countdowns in place and remove expired entries", (t) => {
    const now = Date.parse("2030-01-01T00:00:00Z");
    let currentTime = now;
    t.mock.method(Date, "now", () => currentTime);
    const selected = [];
    const menu = new CodexMeterPopupMenu({ onRedeemBankedReset: (id) => selected.push(id) });
    const state = {
        snapshot: {
            credits: [
                { id: "past", status: "available", expires_at: new Date(now - 1).toISOString() },
                { id: "boundary", status: "available", expires_at: new Date(now).toISOString() },
                {
                    id: "future",
                    status: "available",
                    expires_at: new Date(now + 600_000).toISOString(),
                },
                { id: "missing", status: "available" },
                { id: "invalid", status: "available", expires_at: "invalid" },
                { id: "spent", status: "redeemed" },
            ],
        },
    };
    menu.setBankedResets(state);
    const submenu = menu.bankedResetsItem.menu;
    const [expiring, ...remaining] = submenu.children;
    assert.equal(expiring.label.text, "Usage limit reset · Expires in 10m");
    for (const row of submenu.children) row.signals.activate();
    assert.deepEqual(selected, ["future", "missing", "invalid"]);
    currentTime += 120_000;
    menu.setBankedResets(state);
    assert.equal(submenu.children[0], expiring);
    assert.equal(expiring.label.text, "Usage limit reset · Expires in 8m");
    currentTime = now + 600_000;
    menu.setBankedResets(state);
    assert.equal(expiring.destroyed, true);
    assert.equal(submenu.children.length, remaining.length);
    remaining.forEach((row, index) => assert.equal(submenu.children[index], row));
    selected.length = 0;
    for (const row of submenu.children) row.signals.activate();
    assert.deepEqual(selected, ["missing", "invalid"]);
    assert.equal(menu.bankedResetsItem.label.text, "Banked Resets (2)");
    menu.setBankedResets({ count: 1, snapshot: null });
    assert.equal(menu.bankedResetsItem.label.text, "Banked Resets (1)");
    menu.setBankedResets({ count: 1, snapshot: { credits: [state.snapshot.credits[0]] } });
    assert.equal(menu.bankedResetsItem.label.text, "Banked Resets (0)");
    assert.equal(menu.bankedResetsItem.menu.children[0].label.text, "No banked resets available");
});
