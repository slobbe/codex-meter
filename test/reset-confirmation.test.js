import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const indicatorUrl = new URL("../src/panel/indicator.js", import.meta.url).href;
const confirmationUrl = new URL("../src/panel/reset-confirmation.js", import.meta.url).href;
const stubUrl = `data:text/javascript,${encodeURIComponent(`
    class Actor {
        constructor(options = {}) {
            if ('vertical' in options) throw new Error('St vertical was removed in GNOME 51');
            this.layout_manager = { orientation: 'horizontal' };
            Object.assign(this, options);
            this.children = [];
            this.clutter_text = {};
        }
        add_child(child) { this.children.push(child); }
        get_n_children() { return this.children.length; }
        connect(signal, callback) {
            if (signal !== 'captured-event') throw new Error('Unexpected signal: ' + signal);
            this.capture = callback;
        }
        destroy() { this.destroyed = true; }
    }
    export default {
        registerClass() {}, BoxLayout: Actor, Label: Actor,
        ActorAlign: { CENTER: 0, START: 1 },
        KEY_Escape: 'Escape', KEY_Return: 'Return', KEY_KP_Enter: 'KP_Enter', KEY_ISO_Enter: 'ISO_Enter',
        EventType: { KEY_PRESS: 'press', KEY_RELEASE: 'release' },
        EVENT_STOP: true, EVENT_PROPAGATE: false,
        Orientation: { VERTICAL: 'vertical' },
    };
    export const Button = Actor;
    export const readSettings = null, CodexMeterPopupMenu = null, UsageBar = null, UsageRing = null;
    export const createMenuViewModel = null, createPanelBarViewModel = null;
    export const modalState = { canGrab: false, dialogs: [] };
    export class ModalDialog {
        constructor() {
            this.contentLayout = new Actor();
            this.destroyCallbacks = [];
            this.buttons = [];
            modalState.dialogs.push(this);
        }
        addButton(info) {
            const button = new Actor(info);
            this.buttons.push(button);
            return button;
        }
        setInitialKeyFocus(button) { this.initialKeyFocus = button; }
        open() { return modalState.canGrab; }
        pressKey(key, focused = this.initialKeyFocus) {
            for (const type of ['press', 'release']) {
                if (focused?.capture?.(focused, { type: () => type, get_key_symbol: () => key }))
                    return;
            }
            const enter = ['Return', 'KP_Enter', 'ISO_Enter'].includes(key);
            if (focused && (enter || key === 'space')) {
                focused.action();
                return;
            }
            this.buttons.find(button => button.key === key || (enter && button.default))?.action();
        }
        close() {
            this.closed = true;
            if (this.closeImmediately) this.destroy();
        }
        connect(signal, callback) {
            assertDestroySignal(signal);
            this.destroyCallbacks.push(callback);
        }
        destroy() {
            this.destroyed = true;
            for (const callback of this.destroyCallbacks) callback();
        }
    }
    function assertDestroySignal(signal) {
        if (signal !== 'destroy') throw new Error('Unexpected signal: ' + signal);
    }
`)}`;
const glibStubUrl = `data:text/javascript,${encodeURIComponent(`
    export default { DateTime: {
        new_from_unix_local(seconds) {
            return { format: () => new Date(seconds * 1000).toISOString() };
        },
    } };
`)}`;
const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (
            specifier === "gi://GLib" &&
            context.parentURL?.endsWith("/reset-confirmation-date.js")
        ) {
            return { url: glibStubUrl, shortCircuit: true };
        }
        if (specifier.endsWith("/i18n.js")) return nextResolve(specifier, context);
        if (context.parentURL === indicatorUrl && specifier === "./reset-confirmation.js") {
            return nextResolve(specifier, context);
        }
        if (
            context.parentURL === indicatorUrl ||
            (context.parentURL === confirmationUrl && specifier.includes("://"))
        ) {
            return { url: stubUrl, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});
let CodexMeterIndicator;
let showBankedResetConfirmation;
try {
    ({ CodexMeterIndicator } = await import(indicatorUrl));
    ({ showBankedResetConfirmation } = await import(confirmationUrl));
} finally {
    hooks.deregister();
}
const { modalState } = await import(stubUrl);

function assertSafeKeyboardDefault(dialog) {
    const [cancel, redeem] = dialog.buttons;
    assert.equal(dialog.initialKeyFocus, cancel);
    assert.equal(Boolean(redeem.default), false);
    for (const key of ["Return", "KP_Enter", "ISO_Enter"]) {
        dialog.pressKey(key, null);
        assert.notEqual(dialog.closed, true, `${key} must not activate Redeem without focus`);
    }
}

test("failed modal grab destroys the unopened confirmation and returns null", () => {
    modalState.canGrab = false;
    const dialog = showBankedResetConfirmation(
        { id: "selected" },
        {
            onConfirm: () => assert.fail("failed open must not confirm"),
            onCancel: () => assert.fail("failed open must not invoke a user action"),
        },
    );
    assert.equal(dialog, null);
    assert.equal(modalState.dialogs.at(-1).destroyed, true);
});

test("confirmation shows the reset title, details, and warning before redeeming", () => {
    modalState.canGrab = true;
    let confirmed = false;
    const dialog = showBankedResetConfirmation(
        {
            id: "selected",
            title: "Weekly reset",
            reset_type: "usage_limit",
            granted_at: "2030-01-15T12:00:00Z",
            expires_at: "2030-02-15T12:00:00Z",
            description: "A banked reset for your usage limits.",
        },
        {
            onConfirm: () => {
                confirmed = true;
            },
            onCancel: () => assert.fail("confirm must not cancel"),
        },
    );
    const content = dialog.contentLayout.children[0];
    assert.equal(content.layout_manager.orientation, "vertical");
    assert.equal(content.children.length, 3);
    assert.equal(content.children[0].text, "Weekly reset");
    assert.equal(dialog.label_actor, content.children[0]);
    assert.equal(content.children[0].style_class, "cx-reset-dialog-title");
    const details = content.children[1].children;
    assert.equal(content.children[1].layout_manager.orientation, "vertical");
    assert.equal(details.length, 3);
    assert.equal(details[0].text, "A banked reset for your usage limits.");
    assert.equal(details[0].style_class, "cx-reset-dialog-description");
    assert.equal(details[0].clutter_text.line_wrap, true);
    assert.equal(details[1].text, "Granted: 2030-01-15T12:00:00.000Z");
    assert.equal(details[2].text, "Expires: 2030-02-15T12:00:00.000Z");
    assert.equal(
        content.children[2].text,
        "This will consume this usage limit reset. This action cannot be undone",
    );
    assert.deepEqual(
        dialog.buttons.map((button) => button.label),
        ["Cancel", "Redeem"],
    );
    assertSafeKeyboardDefault(dialog);
    dialog.pressKey("Return", dialog.buttons[1]);
    assert.equal(confirmed, true);
    assert.equal(dialog.closed, true);
});

test("confirmation omits missing details and invalid dates and supports cancellation", () => {
    modalState.canGrab = true;
    let cancelled = false;
    const dialog = showBankedResetConfirmation(
        { id: "selected", granted_at: "invalid", expires_at: "invalid" },
        {
            onConfirm: () => assert.fail("cancel must not confirm"),
            onCancel: () => {
                cancelled = true;
            },
        },
    );
    const content = dialog.contentLayout.children[0];
    assert.equal(content.children.length, 2);
    assert.equal(content.children[0].text, "Usage limit reset");
    assert.equal(content.children[1].style_class, "cx-reset-dialog-message");
    assert.equal(
        content.children[1].text,
        "This will consume this banked reset. This action cannot be undone",
    );
    dialog.pressKey("Escape");
    assert.equal(cancelled, true);
    assert.equal(dialog.closed, true);
});

test("confirmation keeps a single available date and uses the selected reset type", () => {
    modalState.canGrab = true;
    for (const field of ["granted_at", "expires_at"]) {
        const dialog = showBankedResetConfirmation(
            { reset_type: "weekly", [field]: "2030-01-15T12:00:00Z" },
            { onConfirm() {}, onCancel() {} },
        );
        const content = dialog.contentLayout.children[0];
        const details = content.children[1].children;
        assert.equal(details.length, 1);
        assert.match(details[0].text, field === "granted_at" ? /^Granted: / : /^Expires: /);
        assert.equal(
            content.children[2].text,
            "This will consume this weekly reset. This action cannot be undone",
        );
    }
});

test("manual redemption warns about imminent scheduled resets but allows an override", async (t) => {
    modalState.canGrab = true;
    t.mock.method(Date, "now", () => 1_800_000_000_000);
    const now = Date.now() / 1000;
    const indicator = Object.create(CodexMeterIndicator.prototype);
    indicator._uiCancellable = { is_cancelled: () => false };
    indicator.menu = { close() {} };
    indicator._monitor = {
        state: {
            bankedResetSkipMinutes: { session: 45, weekly: 0 },
            snapshot: {
                quotas: [
                    {
                        id: "session",
                        label: "5 hours",
                        limitWindowSeconds: 18_000,
                        resetAt: now + 40 * 60,
                    },
                    {
                        id: "weekly",
                        label: "Weekly",
                        limitWindowSeconds: 604_800,
                        resetAt: now + 8 * 3600,
                    },
                ],
            },
        },
        async prepareBankedReset(id) {
            return { id };
        },
    };
    const redeemed = [];
    indicator._redeemBankedReset = (id) => redeemed.push(id);
    await indicator._confirmBankedReset("selected");

    const dialog = indicator._resetConfirmationDialog;
    const content = dialog.contentLayout.children[0];
    const countdowns = content.children
        .map(({ text }) => text)
        .filter((text) => text.includes("resets in"));
    assert.deepEqual(countdowns, ["5 hours window: resets in 40m."]);
    assertSafeKeyboardDefault(dialog);
    dialog.pressKey(
        "space",
        dialog.buttons.find((button) => button.label === "Redeem anyway"),
    );
    assert.deepEqual(redeemed, ["selected"]);
});

for (const [index, action] of ["Cancel", "Redeem"].entries()) {
    test(`${action} then disable before fade completion destroys the closing dialog`, async () => {
        modalState.canGrab = true;
        const indicator = Object.create(CodexMeterIndicator.prototype);
        let cancelled = false;
        indicator._uiCancellable = {
            is_cancelled: () => cancelled,
            cancel: () => {
                cancelled = true;
            },
        };
        indicator.menu = { close() {} };
        const prepared = [];
        const redeemed = [];
        let cancellations = 0;
        indicator._monitor = {
            state: {},
            async prepareBankedReset(id) {
                prepared.push(id);
                return { id };
            },
            cancelBankedResetPreparation() {
                cancellations++;
            },
        };
        indicator._redeemBankedReset = (id) => redeemed.push(id);
        await indicator._confirmBankedReset("selected");
        const dialog = indicator._resetConfirmationDialog;
        dialog.buttons[index].action();
        assert.equal(dialog.closed, true);
        assert.notEqual(dialog.destroyed, true, "close leaves the fade pending");
        assert.deepEqual(redeemed, action === "Redeem" ? ["selected"] : []);
        assert.equal(cancellations, action === "Cancel" ? 1 : 0);
        assert.equal(indicator._resetConfirmationDialog, dialog);
        await indicator._confirmBankedReset("during-fade");
        assert.deepEqual(prepared, ["selected"]);

        indicator.destroy();
        assert.equal(dialog.destroyed, true);
        assert.equal(indicator._resetConfirmationDialog, null);
        const cancellationsAfterDisable = cancellations;
        for (const button of dialog.buttons) button.action();
        assert.deepEqual(redeemed, action === "Redeem" ? ["selected"] : []);
        assert.equal(cancellations, cancellationsAfterDisable);
    });
}

for (const [index, action] of ["Cancel", "Redeem"].entries()) {
    test(`${action} runs before the dialog is destroyed with animations disabled`, async () => {
        modalState.canGrab = true;
        const indicator = Object.create(CodexMeterIndicator.prototype);
        indicator._uiCancellable = { is_cancelled: () => false };
        indicator.menu = { close() {} };
        const actions = [];
        indicator._monitor = {
            state: {},
            async prepareBankedReset(id) {
                return { id };
            },
            cancelBankedResetPreparation: () => actions.push("Cancel"),
        };
        indicator._redeemBankedReset = (id) => actions.push(`Redeem ${id}`);
        await indicator._confirmBankedReset("selected");
        const dialog = indicator._resetConfirmationDialog;
        dialog.closeImmediately = true;

        dialog.buttons[index].action();

        assert.deepEqual(actions, [action === "Cancel" ? "Cancel" : "Redeem selected"]);
        assert.equal(dialog.destroyed, true);
        assert.equal(indicator._resetConfirmationDialog, null);
    });
}

test("stale dialog callbacks cannot act on or clear a newer confirmation", async () => {
    modalState.canGrab = true;
    const indicator = Object.create(CodexMeterIndicator.prototype);
    indicator._uiCancellable = { is_cancelled: () => false };
    indicator.menu = { close() {} };
    indicator._monitor = {
        state: {},
        async prepareBankedReset(id) {
            return { id };
        },
        cancelBankedResetPreparation: () => assert.fail("stale dialog must not cancel"),
    };
    indicator._redeemBankedReset = () => assert.fail("stale dialog must not redeem");
    await indicator._confirmBankedReset("first");
    const first = indicator._resetConfirmationDialog;
    first.destroy();
    assert.equal(indicator._resetConfirmationDialog, null);
    await indicator._confirmBankedReset("second");
    const second = indicator._resetConfirmationDialog;
    assert.notEqual(second, first);
    for (const button of first.buttons) button.action();
    for (const callback of first.destroyCallbacks) callback();
    assert.equal(indicator._resetConfirmationDialog, second);
    second.destroy();
    assert.equal(indicator._resetConfirmationDialog, null);
});

test("failed modal grab releases the reservation and allows a subsequent selection", async () => {
    modalState.canGrab = false;
    const indicator = Object.create(CodexMeterIndicator.prototype);
    indicator._resetConfirmationDialog = null;
    indicator._uiCancellable = { is_cancelled: () => false };
    indicator.menu = { close() {} };
    const prepared = [];
    indicator._monitor = {
        state: {},
        reservation: null,
        async prepareBankedReset(id) {
            assert.equal(this.reservation, null);
            prepared.push(id);
            this.reservation = id;
            return { id };
        },
        cancelBankedResetPreparation() {
            this.reservation = null;
        },
    };
    indicator._redeemBankedReset = () => assert.fail("must not redeem without confirmation");
    await indicator._confirmBankedReset("first");
    assert.equal(indicator._resetConfirmationDialog, null);
    assert.equal(modalState.dialogs.at(-1).destroyed, true);
    assert.equal(
        indicator._monitor.reservation,
        null,
        "no selected-credit reservation blocks autoapply",
    );

    modalState.canGrab = true;
    await indicator._confirmBankedReset("retry");
    assert.deepEqual(prepared, ["first", "retry"]);
    assert.equal(indicator._monitor.reservation, "retry");
    assert.equal(indicator._resetConfirmationDialog, modalState.dialogs.at(-1));
    const dialog = indicator._resetConfirmationDialog;
    dialog.buttons[0].action();
    assert.equal(indicator._resetConfirmationDialog, dialog);
    assert.equal(indicator._monitor.reservation, null);
    dialog.destroy();
    assert.equal(indicator._resetConfirmationDialog, null);
});
