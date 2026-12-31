import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { CodexError } from "../src/codex/error.js";
import { toUsageSnapshot } from "../src/codex/usage/response.js";

const monitorUrl = new URL("../src/background/monitor.js", import.meta.url).href;
const stubUrl = `data:text/javascript,${encodeURIComponent(`
    import { createHash } from 'node:crypto';
    import { CodexError, isCodexError } from ${JSON.stringify(new URL("../src/codex/error.js", import.meta.url).href)};
    const resolveCredentialsPath = (path = '~/.codex/auth.json') =>
        path.startsWith('~/') ? '/test-home/' + path.slice(2) : path;
    export const api = { list: null, redeem: null };
    export const credentials = { accessToken: 'test-token', accountId: 'test-account' };
    export async function getCodexCredentials(cancellable, path) {
        cancellable?.set_error_if_cancelled();
        return api.readCredentials ? api.readCredentials(resolveCredentialsPath(path)) : credentials;
    }
    export const hasSameCodexAccount = (left, right) => !!left && !!right &&
        (left.accountFingerprint || right.accountFingerprint
            ? left.accountFingerprint === right.accountFingerprint
            : left.accessToken === right.accessToken && left.accountId === right.accountId);
    export const listCodexBankedResets = options => api.list(options);
    export async function redeemCodexBankedReset(id, options) {
        if (options.isEligible?.() === false) return;
        if (options.onDispatch?.() === false) throw new CodexError('credentials-changed', 'Account changed');
        return api.redeem(id, options);
    }
    export class Cancellable {
        cancel() { this.cancelled = true; }
        is_cancelled() { return !!this.cancelled; }
        set_error_if_cancelled() { if (this.cancelled) throw new GLibError("Cancelled"); }
    }
    class GLibError extends Error { matches() { return true; } }
    export const isCancellationError = error => error instanceof GLibError;
    export const clock = { now: 0, sources: new Map(), nextId: 1 };
    export default {
        ChecksumType: { SHA256: 'sha256' },
        compute_checksum_for_string: (type, text) => createHash(type).update(text).digest('hex'),
        Cancellable, Error: GLibError, IOErrorEnum: { CANCELLED: 1 }, SOURCE_REMOVE: false,
        FileMonitorFlags: { WATCH_MOVES: 1 },
        File: { new_for_path: path => ({ monitor_file: () => api.fileMonitor?.(path) }) },
        get_monotonic_time: () => clock.now * 1_000_000,
        timeout_add(_priority, delayMs, callback) {
            const id = clock.nextId++;
            clock.sources.set(id, { due: clock.now + delayMs / 1000, callback });
            return id;
        },
        source_remove: id => clock.sources.delete(id),
    };
    export class UsageService {
        constructor(path) { this.credentialsPath = resolveCredentialsPath(path); }
        async refresh() { return api.usage(this.credentialsPath); }
        async readCachedSnapshot() { return null; }
        async readHistory() { return []; }
        async predict() { return null; }
    }
    export const readSettings = settings => ({
        autoApplyBankedReset: settings.expiryEnabled ?? false,
        autoApplyBankedResetOnUsage: settings.usageAutoApplyEnabled ?? false,
        backgroundRefreshIntervalSeconds: getBackgroundRefreshIntervalSeconds(settings),
        usageNotifications: settings.get_boolean(),
        usageNotificationThreshold: settings.get_uint(),
    });
    export const readBankedResetSkipMinutes = settings => settings.bankedResetSkipMinutes ?? {};
    export const SETTINGS_BANKED_RESET_SKIP_MINUTES = "banked-reset-skip-minutes";
    export const SETTINGS_USAGE_NOTIFICATIONS = "usage-notifications";
    export const SETTINGS_USAGE_NOTIFICATION_THRESHOLD = "usage-notification-threshold";

    export const SETTINGS_AUTO_APPLY_BANKED_RESET_ON_USAGE = "auto-usage";

    export const getBackgroundRefreshIntervalSeconds = settings => settings.usageInterval ?? 0;
    export const SETTINGS_AUTO_APPLY_BANKED_RESET = 'auto-apply';
    export const SETTINGS_BACKGROUND_REFRESH_INTERVAL_MINUTES = 'refresh';
    export { isCodexError };
    export const formatRefreshFailure = error => isCodexError(error) ? error.message : 'Usage refresh failed';
`)}`;
const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier.endsWith("/i18n.js")) return nextResolve(specifier, context);
        if (
            context.parentURL === monitorUrl &&
            !["../codex/banked-resets/response.js", "../codex/usage/model.js"].includes(specifier)
        ) {
            return { url: stubUrl, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});
let CodexMonitor;
let api, clock, credentials;
try {
    ({ CodexMonitor } = await import(monitorUrl));
    ({ api, clock, credentials } = await import(stubUrl));
} finally {
    hooks.deregister();
}

function monitorSettings(overrides = {}, callbacks = new Map()) {
    return {
        connect(signal, callback) {
            callbacks.set(signal, callback);
            return signal;
        },
        disconnect(signal) {
            callbacks.delete(signal);
        },
        get_boolean(key) {
            if (key === "auto-apply") return this.expiryEnabled ?? false;
            return false;
        },
        get_uint: () => 5,
        ...overrides,
    };
}

function notificationMonitor(notify, path, state) {
    return new CodexMonitor(
        monitorSettings({ get_boolean: () => true, get_uint: () => 10 }),
        notify,
        path,
        state,
    );
}

function recordNotification(messages, path) {
    return (message, settle) => {
        messages.push(path === undefined ? message : [path, message]);
        settle?.(true);
    };
}

function fixture(deliver = (_message, settle) => settle?.(true), schedule = {}) {
    const notifications = [];
    const changes = [];
    const callbacks = new Map();
    const settings = monitorSettings(schedule, callbacks);
    const monitor = new CodexMonitor(settings, (message, settle) => {
        notifications.push(message);
        deliver(message, settle);
    });
    monitor._accountCredentials = credentials;
    monitor.onChange = (state) => changes.push(state);
    monitor.refreshUsage = async () => {};
    return { monitor, notifications, changes, settings, callbacks };
}

function mockWallClock(t, now, millisecondsPerUnit = 1) {
    const wall = { now };
    t.mock.method(Date, "now", () => wall.now * millisecondsPerUnit);
    return wall;
}

function gateInventory() {
    const response = Promise.withResolvers();
    const requested = Promise.withResolvers();
    const requests = [];
    api.list = (options) => {
        requests.push(options);
        requested.resolve(options);
        return response.promise;
    };
    return { response, requested: requested.promise, requests };
}

function confirmManualReset(monitor, creditId) {
    monitor._bankedResetSnapshot ??= { credits: [{ id: creditId, status: "available" }] };
    monitor._bankedResetPreparation = { creditId, credentials };
    return monitor.redeemBankedReset(creditId);
}

function notificationQuota(usedPercent, overrides = {}) {
    return { id: "session", label: "5 hours", usedPercent, resetAt: 9_999_999_999, ...overrides };
}

function enableNotifications(monitor) {
    monitor._usageNotifications = true;
    monitor._usageNotificationThreshold = 10;
    // These tests simulate a session that is already running.
    monitor._usageNotificationState.baselineObserved = true;
}

test("usage notifications are opt-in, inclusive at threshold, and deduplicated per level", () => {
    const { monitor, notifications } = fixture();
    const notify = (used) => monitor._notifyUsage({ quotas: [notificationQuota(used)] });
    notify(100);
    assert.deepEqual(notifications, []);
    enableNotifications(monitor);
    notify(89.9);
    assert.deepEqual(notifications, []);
    notify(90);
    assert.deepEqual(notifications, ["5 hours usage window is running low: 10% left."]);
    notify(91);
    notify(95);
    notify(89);
    notify(91);
    assert.deepEqual(notifications, ["5 hours usage window is running low: 10% left."]);
    notify(100);
    notify(100);
    assert.equal(notifications.length, 2);
    assert.equal(notifications[1], "5 hours usage window exhausted.");
});

test("repeated monitor failures limit diagnostics independently without delaying retries", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const start = clock.now;
    const { monitor, notifications } = fixture(() => {
        throw new Error("private details");
    });
    t.after(() => {
        clock.now = start;
        monitor.stop();
    });
    enableNotifications(monitor);
    const submit = () => monitor._notifyUsage({ quotas: [notificationQuota(100)] });
    submit();
    clock.now += 3599;
    submit();
    monitor.refreshUsage = async () => {
        throw new Error("private details");
    };
    monitor.refreshBankedResets = async () => null;
    await monitor.refreshManually();
    await monitor.refreshManually();
    clock.now++;
    submit();
    assert.equal(notifications.length, 3);
    assert.deepEqual(
        warn.mock.calls.map(({ arguments: args }) => args),
        [
            ["Unable to submit usage notification"],
            ["Manual refresh failed"],
            ["Unable to submit usage notification"],
        ],
    );
});

test("a failed alert submission can retry without logging the thrown error", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    let fail = true;
    const { monitor, notifications } = fixture((_message, settle) => {
        if (fail) throw new Error("private-submission-details");
        settle(true);
    });
    enableNotifications(monitor);
    const snapshot = { quotas: [notificationQuota(100)] };
    monitor._notifyUsage(snapshot);
    fail = false;
    monitor._notifyUsage(snapshot);
    monitor._notifyUsage(snapshot);
    assert.deepEqual(notifications, Array(2).fill("5 hours usage window exhausted."));
    assert.deepEqual(
        warn.mock.calls.map(({ arguments: args }) => args),
        [["Unable to submit usage notification"]],
    );
    monitor.stop();
});

test("notification identity retains no credentials and detects account changes across replacements", () => {
    for (const verified of [false, true]) {
        const state = { identity: null, states: new Map() };
        const account = {
            accessToken: "secret-token",
            accountId: "account-a",
            ...(verified ? { accountFingerprint: "fingerprint-a" } : {}),
        };
        const createMonitor = () => new CodexMonitor(monitorSettings(), () => {}, undefined, state);
        let monitor = createMonitor();
        monitor._setAccount(account);
        assert.equal(monitor._accountCredentials, account, "requests retain active credentials");
        assert.deepEqual(Object.keys(state).sort(), ["identity", "states"]);
        assert.equal(
            state.identity,
            verified
                ? "account:fingerprint-a"
                : `token:${createHash("sha256")
                      .update(JSON.stringify([account.accessToken, account.accountId]))
                      .digest("hex")}`,
        );
        state.states.set("session", { exhausted: true });
        monitor.stop({ replacing: true });
        monitor = createMonitor();
        assert.equal(monitor._accountCredentials, null);
        monitor._setAccount({ ...account });
        assert.equal(state.states.size, 1, "same account preserves alerts after replacement");
        monitor._setAccount({ ...account, accessToken: "rotated-token" });
        assert.equal(
            state.states.size,
            verified ? 1 : 0,
            "only verified rotation preserves alerts",
        );
        state.states.set("session", { exhausted: true });
        monitor.stop({ replacing: true });
        monitor = createMonitor();
        monitor._setAccount({
            ...account,
            accountId: "account-b",
            ...(verified ? { accountFingerprint: "fingerprint-b" } : {}),
        });
        assert.equal(state.states.size, 0, "different account clears alerts after replacement");
        monitor._setAccount(null);
        assert.equal(state.identity, null);
        monitor.stop();
    }
});

test("same-cycle alerts do not repeat when replacing monitors A → B → A", async (t) => {
    const notifications = [];
    const stateA = { identity: null, states: new Map() };
    const stateB = { identity: null, states: new Map() };
    const quotas = new Map([
        ["/a/auth.json", notificationQuota(90)],
        ["/b/auth.json", notificationQuota(90)],
    ]);
    api.usage = (path) => ({ quotas: [quotas.get(path)] });
    t.after(() => delete api.usage);
    async function refresh(path, states) {
        const monitor = notificationMonitor(recordNotification(notifications, path), path, states);
        await monitor.refreshUsage();
        monitor.stop();
    }
    await refresh("/a/auth.json", stateA);
    await refresh("/b/auth.json", stateB);
    await refresh("/a/auth.json", stateA);
    quotas.set("/a/auth.json", notificationQuota(100));
    await refresh("/a/auth.json", stateA);
    await refresh("/a/auth.json", stateA);
    quotas.set("/a/auth.json", notificationQuota(91, { resetAt: 10_000_000_000 }));
    await refresh("/a/auth.json", stateA);
    api.usage = () => accountLimitSnapshot(true, 20, 60);
    await refresh("/a/auth.json", stateA);
    await refresh("/b/auth.json", stateB);
    await refresh("/a/auth.json", stateA);
    assert.deepEqual(notifications, [
        ["/a/auth.json", "5 hours usage window exhausted."],
        ["/a/auth.json", "5 hours usage window is running low: 9% left."],
        ["/a/auth.json", "Codex account usage limit reached."],
        ["/b/auth.json", "Codex account usage limit reached."],
    ]);
});

test("the first observation of a session records state without alerting", () => {
    const { monitor, notifications } = fixture();
    monitor._usageNotifications = true;
    monitor._usageNotificationThreshold = 10;
    const low = notificationQuota(95);
    const exhausted = notificationQuota(100, { id: "weekly", label: "Weekly" });

    monitor._notifyUsage({ quotas: [low, exhausted] });
    assert.deepEqual(notifications, []);

    // The recorded baseline must not alert on later polls of the same cycle.
    monitor._notifyUsage({ quotas: [low, exhausted] });
    assert.deepEqual(notifications, []);

    // Live transitions in the same session still alert.
    monitor._notifyUsage({ quotas: [notificationQuota(91, { resetAt: 10_000_000_059 })] });
    assert.deepEqual(notifications, ["5 hours usage window is running low: 9% left."]);
    monitor._notifyUsage({ quotas: [notificationQuota(100)] });
    assert.deepEqual(notifications, [
        "5 hours usage window is running low: 9% left.",
        "5 hours usage window exhausted.",
    ]);
});

test("a re-login does not repeat low-usage alerts for the same cycle", async (t) => {
    const notifications = [];
    let usedPercent = 80;
    api.usage = () => ({ quotas: [notificationQuota(usedPercent)] });
    t.after(() => delete api.usage);
    async function login() {
        const monitor = notificationMonitor(recordNotification(notifications), "/a/auth.json", {
            identity: null,
            states: new Map(),
        });
        await monitor.refreshUsage();
        monitor.stop();
    }

    const session = notificationMonitor(recordNotification(notifications), "/a/auth.json", {
        identity: null,
        states: new Map(),
    });
    await session.refreshUsage();
    assert.deepEqual(notifications, [], "usage below the threshold is already known");
    usedPercent = 92;
    await session.refreshUsage();
    session.stop();
    assert.deepEqual(notifications, ["5 hours usage window is running low: 8% left."]);

    await login();
    assert.deepEqual(notifications.length, 1, "the re-login stays silent for the same cycle");
});

for (const changed of [false, true]) {
    test(`returning to an inactive path ${changed ? "rearms alerts for a changed account" : "deduplicates alerts for the same account"}`, async (t) => {
        const notifications = [];
        const statesByPath = new Map([
            ["/a/auth.json", { identity: null, states: new Map(), baselineObserved: true }],
            ["/b/auth.json", { identity: null, states: new Map(), baselineObserved: true }],
        ]);
        const accounts = new Map([
            ["/a/auth.json", credentials],
            ["/b/auth.json", { accountId: "other-account" }],
        ]);
        api.readCredentials = (path) => accounts.get(path);
        api.usage = () => accountLimitSnapshot(true, 20, 60);
        t.after(() => {
            delete api.readCredentials;
            delete api.usage;
        });
        async function refresh(path) {
            const monitor = notificationMonitor(
                recordNotification(notifications, path),
                path,
                statesByPath.get(path),
            );
            await monitor.refreshUsage();
            monitor.stop({ replacing: true });
        }
        await refresh("/a/auth.json");
        await refresh("/b/auth.json");
        if (changed) accounts.set("/a/auth.json", { accountId: "new-account" });
        await refresh("/a/auth.json");
        await refresh("/a/auth.json");
        assert.deepEqual(
            notifications.map(([path]) => path),
            changed
                ? ["/a/auth.json", "/b/auth.json", "/a/auth.json"]
                : ["/a/auth.json", "/b/auth.json"],
        );
        assert.ok(
            notifications.every(([, message]) => message === "Codex account usage limit reached."),
        );
    });
}

test("dropped alerts retry on return to the same credentials, but queued and shown alerts do not repeat", () => {
    for (const snapshot of [
        { quotas: [notificationQuota(91)] },
        accountLimitSnapshot(true, 100, 60),
        accountLimitSnapshot(true, 99, 60),
    ]) {
        const states = { identity: null, states: new Map(), baselineObserved: true };
        const deliveries = [];
        const createMonitor = (path, pathStates) => {
            const monitor = notificationMonitor(
                (message, settle) => deliveries.push({ path, message, settle }),
                path,
                pathStates ?? { identity: null, states: new Map(), baselineObserved: true },
            );
            return monitor;
        };
        const first = createMonitor("/a/auth.json", states);
        first._notifyUsage(snapshot);
        first._notifyUsage(snapshot);
        assert.equal(deliveries.length, 1);
        deliveries[0].settle(false);
        first.stop();

        const other = createMonitor("/b/auth.json", {
            identity: null,
            states: new Map(),
            baselineObserved: true,
        });
        other._notifyUsage(snapshot);
        deliveries[1].settle(true);
        other.stop();

        const returning = createMonitor("/a/auth.json", states);
        returning._notifyUsage(snapshot);
        deliveries[0].settle(true);
        returning._notifyUsage(snapshot);
        assert.equal(deliveries.length, 3, "stale acknowledgment cannot release the reservation");
        deliveries[2].settle(false);
        returning._notifyUsage(snapshot);
        assert.equal(deliveries.length, 4, "stale success cannot mark the current alert shown");
        deliveries[3].settle(true);
        returning.stop();

        const afterDelivery = createMonitor("/a/auth.json", states);
        afterDelivery._notifyUsage(snapshot);
        afterDelivery.stop();
        assert.deepEqual(
            deliveries.map(({ path }) => path),
            ["/a/auth.json", "/b/auth.json", "/a/auth.json", "/a/auth.json"],
        );
        assert.equal(deliveries[0].message, deliveries[2].message);
    }
});

test("jumping straight to exhausted skips the warning", () => {
    for (const quota of [notificationQuota(100), notificationQuota(101)]) {
        const { monitor, notifications } = fixture();
        enableNotifications(monitor);
        monitor._notifyUsage({ quotas: [quota] });
        monitor._notifyUsage({ quotas: [quota] });
        assert.deepEqual(notifications, ["5 hours usage window exhausted."]);
    }
});

function accountLimitSnapshot(limitReached, sessionPercent, weeklyPercent, sessionResetAt) {
    return toUsageSnapshot({
        plan_type: "plus",
        rate_limit: {
            limit_reached: limitReached,
            primary_window: {
                limit_window_seconds: 18_000,
                used_percent: sessionPercent,
                reset_at: sessionResetAt ?? 9_999_999_999,
                reset_after_seconds: 18_000,
            },
            secondary_window: {
                limit_window_seconds: 604_800,
                used_percent: weeklyPercent,
                reset_at: 9_999_999_999,
                reset_after_seconds: 604_800,
            },
        },
    });
}

test("unattributed account exhaustion alerts once until a live refresh clears the limit", async (t) => {
    const notifications = [];
    const monitor = notificationMonitor(recordNotification(notifications), undefined, {
        identity: null,
        states: new Map(),
        baselineObserved: true,
    });
    t.after(() => {
        monitor.stop();
        delete api.usage;
    });
    api.usage = () => accountLimitSnapshot(true, 100, 95, 1);
    await monitor.refreshUsage();
    api.usage = () => accountLimitSnapshot(true, 93, 96);
    await monitor.refreshUsage();
    assert.deepEqual(notifications, ["Codex account usage limit reached."]);

    api.usage = () => accountLimitSnapshot(false, 20, 60);
    await monitor.refreshUsage();
    api.usage = () => accountLimitSnapshot(true, 70, 95);
    await monitor.refreshUsage();
    api.usage = () => accountLimitSnapshot(true, 100, 60);
    await monitor.refreshUsage();
    assert.deepEqual(notifications, [
        "Codex account usage limit reached.",
        "Codex account usage limit reached.",
        "5 hours usage window exhausted.",
    ]);
});

test("identified windows take precedence and prevent a later fallback for the same limit", () => {
    const { monitor, notifications } = fixture();
    enableNotifications(monitor);
    monitor._notifyUsage(accountLimitSnapshot(true, 100, 50));
    monitor._notifyUsage(accountLimitSnapshot(true, 100, 50));
    monitor._notifyUsage(accountLimitSnapshot(true, 99, 50));
    assert.deepEqual(notifications, ["5 hours usage window exhausted."]);
});

function sessionSnapshot(primary, secondary, resetAt = 2_000, limitReached = false) {
    const window = (used_percent) => ({
        used_percent,
        limit_window_seconds: 18_000,
        reset_at: resetAt,
        reset_after_seconds: resetAt - Date.now() / 1000,
    });
    return toUsageSnapshot({
        plan_type: "plus",
        rate_limit: {
            limit_reached: limitReached,
            primary_window: window(primary),
            secondary_window: secondary == null ? null : window(secondary),
        },
    });
}

for (const shown of [false, true]) {
    test(`account fallback waits for all pending windows (last shown: ${shown})`, (t) => {
        const wall = mockWallClock(t, 1_000, 1000);
        const deliveries = [];
        const { monitor, notifications } = fixture((_, settle) => deliveries.push(settle));
        enableNotifications(monitor);
        const refresh = () => monitor._notifyUsage(sessionSnapshot(100, 100, 2_000, true));
        refresh();
        assert.equal(deliveries.length, 2);
        wall.now = 2_001;
        refresh();
        assert.equal(deliveries.length, 2);
        deliveries[0](false);
        refresh();
        assert.equal(deliveries.length, 2);
        deliveries[1](shown);
        refresh();
        refresh();
        assert.deepEqual(
            notifications.slice(2),
            shown ? [] : ["Codex account usage limit reached."],
        );
    });
}

test("a pending window only suppresses fallback for the same account episode", (t) => {
    const wall = mockWallClock(t, 1_000, 1000);
    const { monitor, notifications } = fixture(() => {});
    enableNotifications(monitor);
    monitor._notifyUsage(accountLimitSnapshot(true, 100, 50, 2_000));
    wall.now = 2_001;
    monitor._notifyUsage(accountLimitSnapshot(true, 100, 50, 2_000));
    assert.deepEqual(notifications, ["5 hours usage window exhausted."]);
    monitor._notifyUsage(accountLimitSnapshot(false, 100, 50, 2_000));
    monitor._notifyUsage(accountLimitSnapshot(true, 100, 50, 2_000));
    assert.equal(notifications[1], "Codex account usage limit reached.");
});

test("same-duration windows keep independent alerts across splits and merges", (t) => {
    t.mock.method(Date, "now", () => 1_000_000);
    const { monitor, notifications } = fixture();
    enableNotifications(monitor);
    monitor._notifyUsage(sessionSnapshot(95));
    monitor._notifyUsage(sessionSnapshot(95, 95));
    assert.equal(notifications.length, 2);
    monitor._notifyUsage(sessionSnapshot(100, 100));
    monitor._notifyUsage(sessionSnapshot(100));
    assert.equal(notifications.length, 4);
});

for (const split of [true, false]) {
    test(`scheduled reset follows the primary through a ${split ? "split" : "merge"}`, (t) => {
        const wall = mockWallClock(t, 1_000, 1000);
        const { monitor, notifications } = fixture();
        enableNotifications(monitor);
        monitor._notifyUsage(sessionSnapshot(100, split ? null : 50));
        wall.now = 2_001;
        monitor._notifyUsage(sessionSnapshot(0, split ? 50 : null, 4_000));
        assert.equal(notifications.length, 2);
        assert.match(notifications[1], /usage window reset\.$/);
    });
}

test("notifications track windows independently and ignore expired windows", () => {
    const { monitor, notifications } = fixture();
    enableNotifications(monitor);
    const snapshot = {
        quotas: [
            notificationQuota(100, { id: "session-primary_window", resetAt: 1 }),
            notificationQuota(91, { id: "session-secondary_window" }),
            notificationQuota(100, { id: "weekly", label: "Weekly" }),
        ],
    };
    monitor._notifyUsage(snapshot);
    monitor._notifyUsage(snapshot);
    assert.deepEqual(notifications, [
        "5 hours (session-secondary_window) usage window is running low: 9% left.",
        "Weekly usage window exhausted.",
    ]);
});

test("one-second reset deadline changes do not repeat low-usage notifications", async (t) => {
    const { monitor, notifications } = fixture();
    enableNotifications(monitor);
    delete monitor.refreshUsage;
    t.after(() => monitor.stop());

    for (const offset of [0, 1, 0, 1, 0]) {
        monitor._usageService.refresh = async () => ({
            quotas: [notificationQuota(96, { resetAt: 9_999_999_999 + offset })],
        });
        await monitor.refreshUsage();
    }

    assert.deepEqual(notifications, ["5 hours usage window is running low: 4% left."]);
});

test("new deadlines and redeemed resets rearm usage notifications", () => {
    const { monitor, notifications } = fixture();
    enableNotifications(monitor);
    for (const quota of [
        notificationQuota(91),
        notificationQuota(91, { resetAt: 9_999_999_999 + 2 }),
        notificationQuota(0, { resetAt: 9_999_999_999 + 2 }),
        notificationQuota(91, { resetAt: 9_999_999_999 + 2 }),
        notificationQuota(100, { resetAt: 9_999_999_999 + 2 }),
        notificationQuota(91, { resetAt: 9_999_999_999 + 2 }),
    ])
        monitor._notifyUsage({ quotas: [quota] });
    assert.equal(notifications.length, 5);
});

test("notification settings take effect on the next refresh and disconnect on stop", () => {
    const { monitor, notifications, callbacks, settings } = fixture();
    settings.get_boolean = () => true;
    callbacks.get("changed::usage-notifications")();
    monitor._notifyUsage({ quotas: [notificationQuota(91)] });
    assert.deepEqual(notifications, []);
    settings.get_uint = () => 10;
    callbacks.get("changed::usage-notification-threshold")();
    monitor._notifyUsage({ quotas: [notificationQuota(91)] });
    assert.equal(notifications.length, 1);
    settings.get_boolean = () => false;
    callbacks.get("changed::usage-notifications")();
    monitor._notifyUsage({ quotas: [notificationQuota(100)] });
    assert.equal(notifications.length, 1);
    monitor.stop();
    assert.equal(callbacks.size, 0);
    monitor._usageNotifications = true;
    monitor._notifyUsage({ quotas: [notificationQuota(100)] });
    assert.equal(notifications.length, 1);
});

test("only successful live refreshes send usage notifications, never cached or failed usage", async () => {
    const { monitor, notifications } = fixture();
    enableNotifications(monitor);
    const snapshot = accountLimitSnapshot(true, 50, 60);
    monitor._usageService = {
        readCachedSnapshot: async () => snapshot,
        readHistory: async () => [],
        predict: async () => null,
        refresh: async () => {
            throw new Error("offline");
        },
    };
    await monitor._loadCachedSnapshot();
    await monitor._refreshUsageOnce();
    assert.deepEqual(notifications, []);
    monitor._usageService.refresh = async () => snapshot;
    await monitor._refreshUsageOnce();
    await monitor._refreshUsageOnce();
    assert.deepEqual(notifications, ["Codex account usage limit reached."]);
});

for (const stage of ["history", "prediction", "account reread"]) {
    test(`startup cache cannot overwrite live state while awaiting ${stage}`, async (t) => {
        const { monitor, changes } = fixture();
        const cached = { quotas: [], bankedResetCount: 1 };
        const live = { quotas: [], bankedResetCount: 2 };
        const entered = Promise.withResolvers();
        const blocked = Promise.withResolvers();
        const pause = () => {
            entered.resolve();
            return blocked.promise;
        };
        let reads = 0;
        api.readCredentials = () =>
            stage === "account reread" && ++reads === 2 ? pause() : credentials;
        t.after(() => delete api.readCredentials);
        monitor._usageService = {
            readCachedSnapshot: async () => cached,
            refresh: async () => live,
            readHistory: async () =>
                stage === "history" && monitor.state.snapshot === cached ? pause() : ["current"],
            predict: async (snapshot) =>
                stage === "prediction" && snapshot === cached ? pause() : snapshot.bankedResetCount,
        };
        const startup = monitor._loadCachedSnapshot();
        await entered.promise;
        await monitor._refreshUsageOnce();
        const current = monitor.state;
        const count = changes.length;
        if (stage === "account reread") blocked.reject(new Error("old auth failure"));
        else blocked.resolve(stage === "history" ? ["old"] : 1);
        await startup;
        assert.equal(current.snapshot, live);
        assert.deepEqual(current.history, ["current"]);
        assert.equal(current.prediction, 2);
        assert.deepEqual(monitor.state, current);
        assert.equal(changes.length, count);
    });
}

test("startup cache ignores a result from before a detached verified consume settled", async (t) => {
    const account = { ...credentials, accountFingerprint: "verified" };
    api.readCredentials = () => account;
    t.after(() => delete api.readCredentials);
    const consume = { pending: new Set([{}]), recheck: null };
    const bankedResetConsumes = new Map([[account.accountFingerprint, consume]]);
    const monitor = new CodexMonitor(monitorSettings(), () => {}, undefined, undefined, {
        bankedResetConsumes,
    });
    t.after(() => monitor.stop());
    const entered = Promise.withResolvers();
    const cache = Promise.withResolvers();
    monitor._usageService.readCachedSnapshot = () => {
        entered.resolve();
        return cache.promise;
    };
    const readHistory = t.mock.method(monitor._usageService, "readHistory");
    const changes = [];
    monitor.onChange = (state) => changes.push(state);
    const startup = monitor._loadCachedSnapshot();
    await entered.promise;
    consume.pending.clear();
    consume.recheck = { usageFresh: false, inventoryFresh: false };
    cache.resolve({ quotas: [], bankedResetCount: 9 });
    await startup;
    assert.equal(readHistory.mock.callCount(), 0);
    assert.equal(monitor.state.snapshot, null);
    assert.deepEqual(changes, []);
});

for (const operation of ["usage", "inventory"]) {
    for (const fails of [false, true]) {
        test(`A → B → A discards old ${operation} ${fails ? "failure" : "success"}`, async (t) => {
            const { monitor, changes } = fixture();
            const entered = Promise.withResolvers();
            const blocked = Promise.withResolvers();
            let reads = 0;
            api.readCredentials = () => {
                reads++;
                return credentials;
            };
            t.after(() => delete api.readCredentials);
            api.usage = api.list = () => {
                entered.resolve();
                return blocked.promise;
            };
            const pending =
                operation === "usage" ? monitor._refreshUsageOnce() : monitor.refreshBankedResets();
            await entered.promise;
            monitor._setAccount({ ...credentials, accountFingerprint: "B" });
            monitor._setAccount(credentials);
            const count = changes.length;
            if (fails) blocked.reject(new CodexError("unauthorized", "Old failure"));
            else
                blocked.resolve(
                    operation === "usage" ? { quotas: [], bankedResetCount: 9 } : inventory,
                );
            assert.ok((await pending) == null, "old request returns no usable result");
            assert.equal(reads, 1, "old request cannot reread and publish credentials");
            assert.equal(changes.length, count);
            assert.equal(monitor.state.snapshot, null);
            assert.equal(monitor.state.bankedResetSnapshot, null);
            assert.equal(monitor.state.errorMessage, null);
            assert.equal(monitor.state.bankedResetError, null);
        });
    }
}

for (const stage of ["initial read", "final reread"]) {
    test(`A → B → A discards a failed usage ${stage}`, async (t) => {
        const { monitor, changes } = fixture();
        const entered = Promise.withResolvers();
        const blocked = Promise.withResolvers();
        let reads = 0;
        api.readCredentials = () => {
            if (++reads !== (stage === "initial read" ? 1 : 2)) return credentials;
            entered.resolve();
            return blocked.promise;
        };
        t.after(() => delete api.readCredentials);
        api.usage = () => ({ quotas: [] });
        const pending = monitor._refreshUsageOnce();
        await entered.promise;
        monitor._setAccount({ ...credentials, accountFingerprint: "B" });
        monitor._setAccount(credentials);
        const count = changes.length;
        blocked.reject(new CodexError("missing-auth", "Old auth failure"));
        await pending;
        assert.equal(monitor.state.errorMessage, null);
        assert.equal(monitor.state.snapshot, null);
        assert.equal(changes.length, count);
        assert.equal(reads, stage === "initial read" ? 1 : 2);
    });
}

for (const first of ["usage", "inventory"]) {
    test(`manual refresh follows an account switch without a watcher (${first} reads credentials first)`, async (t) => {
        const { monitor } = fixture();
        delete monitor.refreshUsage;
        await monitor._readAccount(null);
        assert.equal(monitor._credentialsMonitor, null);
        const accountB = { ...credentials, accountFingerprint: "B" };
        const bothReading = Promise.withResolvers();
        const credentialReads = {
            usage: Promise.withResolvers(),
            inventory: Promise.withResolvers(),
        };
        let reads = 0;
        api.readCredentials = () => {
            if (++reads === 1) return credentialReads.usage.promise;
            if (reads !== 2) return accountB;
            bothReading.resolve();
            return credentialReads.inventory.promise;
        };
        t.after(() => {
            delete api.readCredentials;
            monitor.stop();
        });
        const started = { usage: Promise.withResolvers(), inventory: Promise.withResolvers() };
        const snapshot = { quotas: [] };
        monitor._usageService.refresh = async (options) => {
            started.usage.resolve(options.credentials);
            return snapshot;
        };
        api.list = async (options) => {
            started.inventory.resolve(options.credentials);
            return inventory;
        };
        const refresh = monitor.refreshManually();
        await bothReading.promise;
        credentialReads[first].resolve(accountB);
        assert.equal(await started[first].promise, accountB);
        credentialReads[first === "usage" ? "inventory" : "usage"].resolve(accountB);
        await refresh;
        assert.equal(monitor.state.snapshot, snapshot);
        assert.equal(monitor.state.bankedResetSnapshot, inventory);
        assert.equal(await started.usage.promise, accountB);
        assert.equal(await started.inventory.promise, accountB);
    });
}

test("manual refresh cannot adopt a late initial read after A → B → A", async (t) => {
    const { monitor } = fixture();
    delete monitor.refreshUsage;
    await monitor._readAccount(null);
    const bothReading = Promise.withResolvers();
    const lateRead = Promise.withResolvers();
    let reads = 0;
    api.readCredentials = () => {
        if (++reads === 2) bothReading.resolve();
        return lateRead.promise;
    };
    t.after(() => {
        delete api.readCredentials;
        monitor.stop();
    });
    const usage = t.mock.method(monitor._usageService, "refresh", async () => ({ quotas: [] }));
    const list = t.mock.method(api, "list", async () => inventory);
    const refresh = monitor.refreshManually();
    await bothReading.promise;
    monitor._setAccount({ ...credentials, accountFingerprint: "B" });
    monitor._setAccount(credentials);
    lateRead.resolve(credentials);
    await refresh;
    assert.equal(usage.mock.callCount(), 0);
    assert.equal(list.mock.callCount(), 0);
    assert.equal(monitor.state.snapshot, null);
    assert.equal(monitor.state.bankedResetSnapshot, null);
});

for (const autoApply of [false, true]) {
    for (const failed of ["usage", "inventory"]) {
        test(`manual refresh waits for both branches when ${failed} rejects (auto-apply: ${autoApply})`, async (t) => {
            const { monitor } = fixture(undefined, { usageAutoApplyEnabled: autoApply });
            t.after(() => monitor.stop());
            const warn = t.mock.method(console, "warn", () => {});
            const error = t.mock.method(console, "error", () => {});
            const pending = { usage: Promise.withResolvers(), inventory: Promise.withResolvers() };
            monitor.refreshUsage = monitor._refreshUsage = () => pending.usage.promise;
            monitor.refreshBankedResets = () => pending.inventory.promise;
            let finished = false;
            const refresh = monitor.refreshManually().finally(() => {
                finished = true;
            });
            const outcome = refresh.then(
                () => null,
                (reason) => reason,
            );
            pending[failed].reject(new Error("private refresh details"));
            await flushRefreshes();
            const finishedEarly = finished;
            pending[failed === "usage" ? "inventory" : "usage"].resolve(null);
            assert.equal(await outcome, null, "manual refresh never rejects into the UI callback");
            assert.equal(finishedEarly, false, "manual refresh waits for the remaining branch");
            const diagnostics = [...warn.mock.calls, ...error.mock.calls];
            assert.ok(diagnostics.length > 0);
            for (const call of diagnostics) {
                assert.equal(call.arguments.length, 1);
                assert.equal(typeof call.arguments[0], "string");
                assert.doesNotMatch(call.arguments[0], /private refresh details/);
            }
        });
    }
}

test("background expiry can still redeem when the paired usage branch rejects unexpectedly", async (t) => {
    const { monitor, notifications } = fixture(undefined, {
        expiryEnabled: true,
        usageAutoApplyEnabled: true,
    });
    t.after(() => monitor.stop());
    const warn = t.mock.method(console, "warn", () => {});
    const usage = Promise.withResolvers();
    monitor._refreshUsage = () => usage.promise;
    const expiring = { ...selected, expires_at: new Date(Date.now() + 60_000).toISOString() };
    let redeemed = false;
    api.list = async () => (redeemed ? emptyInventory : { credits: [expiring] });
    api.redeem = async () => {
        redeemed = true;
    };
    const refresh = monitor._refreshInBackground(true, true, null);
    await flushRefreshes();
    assert.equal(redeemed, false);
    usage.reject(new Error("private refresh details"));
    await refresh;
    assert.equal(redeemed, true);
    assert.deepEqual(notifications, ["Expiring banked Codex reset redeemed automatically."]);
    assert.deepEqual(
        warn.mock.calls.map(({ arguments: args }) => args),
        [["Usage refresh for auto-apply failed"]],
    );
});

test("inventory auth failure is reported once, before an inventory request owns the account", async (t) => {
    const { monitor, changes } = fixture();
    let reads = 0;
    api.readCredentials = () => {
        reads++;
        throw new CodexError("missing-auth", "Sign in required");
    };
    t.after(() => delete api.readCredentials);
    let lists = 0;
    api.list = () => lists++;
    assert.equal(await monitor.refreshBankedResets(), null);
    assert.equal(reads, 1);
    assert.equal(lists, 0);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].errorMessage, "Sign in required");
    assert.equal(changes[0].bankedResetError, null);
});

test("stop during a usage refresh prevents late usage notifications", async () => {
    const { monitor, notifications, changes } = fixture();
    enableNotifications(monitor);
    const response = Promise.withResolvers();
    const entered = Promise.withResolvers();
    monitor._usageService.refresh = () => {
        entered.resolve();
        return response.promise;
    };
    const pending = monitor._refreshUsageOnce();
    await entered.promise;
    monitor.stop();
    const changeCount = changes.length;
    response.resolve(accountLimitSnapshot(true, 50, 60));
    await pending;
    assert.deepEqual(notifications, []);
    assert.equal(monitor.state.snapshot, null);
    assert.equal(changes.length, changeCount);
});

test("live scheduled resets notify each window even while another remains exhausted", async (t) => {
    const wall = mockWallClock(t, 1_000, 1000);
    const { monitor, notifications } = fixture();
    enableNotifications(monitor);
    delete monitor.refreshUsage;
    t.after(() => monitor.stop());
    let quotas = [
        notificationQuota(100, { resetAt: 2_000 }),
        notificationQuota(101, { id: "weekly", label: "Weekly", resetAt: 3_000 }),
    ];
    monitor._usageService.refresh = async () => ({ quotas });
    await monitor.refreshUsage();
    wall.now = 2_000;
    quotas = [notificationQuota(0, { resetAt: 4_000 }), quotas[1]];
    await monitor.refreshUsage();
    await monitor.refreshUsage();
    wall.now = 3_000;
    quotas = [quotas[0], { ...quotas[1], usedPercent: 50, resetAt: 5_000 }];
    await monitor.refreshUsage();
    assert.deepEqual(notifications, [
        "5 hours usage window exhausted.",
        "Weekly usage window exhausted.",
        "5 hours usage window reset.",
        "Weekly usage window reset.",
    ]);
});

test("reset alerts require observed exhaustion and a passed, advanced scheduled deadline", (t) => {
    const wall = mockWallClock(t, 1_000, 1000);
    for (const [name, previous, fresh, refreshAt, interim] of [
        ["deadline movement alone", [99, 2_000], [0, 4_000], 2_001],
        ["early recovery", [100, 2_000], [0, 4_000], 1_999],
        ["unknown old deadline", [100, null], [0, 4_000], 2_001],
        ["unknown new deadline", [100, 2_000], [0, null], 2_001],
        ["expired observation", [100, 999], [0, 4_000], 2_001],
        ["expired fresh quota", [100, 2_000], [0, 2_000], 2_001],
        ["still exhausted", [100, 2_000], [100, 4_000], 2_001],
        ["account flag alone", [50, 2_000], [0, 4_000], 2_001],
        ["recovered before deadline", [100, 2_000], [0, 4_000], 2_001, [50, 2_000]],
        ["deadline moved before reset", [100, 2_000], [0, 4_000], 2_001, [100, 3_000]],
    ]) {
        wall.now = 1_000;
        const { monitor, notifications } = fixture();
        enableNotifications(monitor);
        const observe = ([usedPercent, resetAt]) =>
            monitor._notifyUsage({
                quotas: [notificationQuota(usedPercent, { resetAt, limitReached: true })],
            });
        observe(previous);
        if (interim) observe(interim);
        wall.now = refreshAt;
        observe(fresh);
        assert.equal(
            notifications.some((message) => message.endsWith(" reset.")),
            false,
            name,
        );
        monitor.stop();
    }
});

test("only the latest dropped reset retries after multiple exhausted cycles", (t) => {
    const wall = mockWallClock(t, 1_000, 1000);
    const { monitor, notifications } = fixture((message, settle) =>
        settle(!message.endsWith(" reset.")),
    );
    enableNotifications(monitor);
    const notify = (usedPercent, resetAt) =>
        monitor._notifyUsage({ quotas: [notificationQuota(usedPercent, { resetAt })] });

    for (const deadline of [2_000, 3_000, 4_000]) {
        notify(100, deadline);
        wall.now = deadline + 1;
        notify(0, deadline + 1_000);
    }
    notifications.length = 0;
    notify(0, 5_000);
    assert.deepEqual(notifications, ["5 hours usage window reset."]);

    notifications.length = 0;
    notify(100, 5_000);
    notify(50, 5_000);
    assert.deepEqual(notifications, ["5 hours usage window exhausted."]);
    monitor.stop();
});

test("reset delivery survives cycle and monitor replacement, with retries only after drops", (t) => {
    const wall = mockWallClock(t, 1_000, 1000);
    const states = { identity: null, states: new Map() };
    const deliveries = [];
    const createMonitor = () =>
        notificationMonitor(
            (message, settle) => {
                if (message.endsWith(" reset.")) deliveries.push({ message, settle });
                else settle(false); // Observed exhaustion must not depend on banner delivery.
            },
            "/a/auth.json",
            states,
        );
    let monitor = createMonitor();
    monitor._notifyUsage({ quotas: [notificationQuota(100, { resetAt: 2_000 })] });
    monitor.stop();
    wall.now = 2_001;
    monitor = createMonitor();
    const recovered = { quotas: [notificationQuota(0, { resetAt: 4_000 })] };
    monitor._notifyUsage(recovered);
    monitor.stop();
    monitor = createMonitor();
    monitor._notifyUsage(recovered);
    assert.equal(deliveries.length, 1, "queued reset survives monitor replacement");
    deliveries[0].settle(false);
    monitor.stop();
    monitor = createMonitor();
    // Replace the quota cycle again before retrying the dropped event.
    recovered.quotas[0].resetAt = 5_000;
    monitor._notifyUsage(recovered);
    deliveries[0].settle(true);
    monitor._notifyUsage(recovered);
    assert.equal(deliveries.length, 2, "stale acknowledgment cannot release a new reservation");
    deliveries[1].settle(false);
    monitor._notifyUsage(recovered);
    assert.equal(deliveries.length, 3, "stale success cannot mark the current reset alert shown");
    deliveries[2].settle(true);
    monitor.stop();
    monitor = createMonitor();
    monitor._notifyUsage(recovered);
    assert.deepEqual(
        deliveries.map(({ message }) => message),
        Array(3).fill("5 hours usage window reset."),
    );
    monitor.stop();
});

test("a dropped reset retries before, but not at, its original recovery deadline", (t) => {
    const wall = mockWallClock(t, 1_000, 1000);
    const deliveries = [];
    const { monitor } = fixture((message, settle) => {
        if (message.endsWith(" reset.")) deliveries.push(settle);
        else settle(false);
    });
    enableNotifications(monitor);
    const observe = (used, resetAt) =>
        monitor._notifyUsage({ quotas: [notificationQuota(used, { resetAt })] });
    observe(100, 2_000);
    wall.now = 2_001;
    observe(0, 4_000);
    assert.equal(deliveries.length, 1);
    deliveries[0](false);
    wall.now = 3_999;
    observe(0, 5_000);
    assert.equal(deliveries.length, 2, "deadline adjustment still permits retry");
    deliveries[1](false);
    wall.now = 4_000;
    observe(0, 5_000);
    assert.equal(deliveries.length, 2, "adjustment does not extend the original alert lifetime");
});

test("monitor replacement cannot reuse exhaustion after discarding deferred early recovery", async (t) => {
    const wall = mockWallClock(t, 1_000, 1000);
    const states = { identity: null, states: new Map(), baselineObserved: true };
    const notifications = [];
    let snapshot = { quotas: [notificationQuota(100, { resetAt: 2_000 })] };
    const createMonitor = () => {
        const monitor = notificationMonitor(
            recordNotification(notifications),
            "/a/auth.json",
            states,
        );
        monitor._usageService.refresh = async () => snapshot;
        t.after(() => monitor.stop());
        return monitor;
    };
    const first = createMonitor();
    await first.refreshUsage();
    const response = Promise.withResolvers();
    api.redeem = () => response.promise;
    const redeeming = confirmManualReset(first, "credit");
    wall.now = 1_999;
    snapshot = { quotas: [notificationQuota(0, { resetAt: 4_000 })] };
    await first.refreshUsage();
    first.stop();
    response.resolve();
    await redeeming;
    wall.now = 2_001;
    const returning = createMonitor();
    await returning.refreshUsage();
    assert.deepEqual(notifications, ["5 hours usage window exhausted."]);
});

test("cached usage, failed refreshes, and notification toggles do not create reset eligibility", async (t) => {
    const wall = mockWallClock(t, 1_000, 1000);
    const { monitor, notifications, settings, callbacks } = fixture();
    enableNotifications(monitor);
    const exhausted = { quotas: [notificationQuota(100, { resetAt: 2_000 })] };
    const recovered = { quotas: [notificationQuota(0, { resetAt: 4_000 })] };
    monitor._usageService.readCachedSnapshot = async () => exhausted;
    await monitor._loadCachedSnapshot();
    wall.now = 2_001;
    monitor._usageService.refresh = async () => recovered;
    await monitor._refreshUsageOnce();
    assert.deepEqual(notifications, [], "cached exhaustion cannot arm a reset alert");

    wall.now = 1_000;
    monitor._usageService.refresh = async () => exhausted;
    await monitor._refreshUsageOnce();
    wall.now = 2_001;
    monitor._usageService.refresh = async () => {
        throw new Error("offline");
    };
    await monitor._refreshUsageOnce();
    assert.deepEqual(notifications, ["5 hours usage window exhausted."]);
    monitor._usageService.refresh = async () => recovered;
    await monitor._refreshUsageOnce();
    assert.equal(notifications[1], "5 hours usage window reset.");

    wall.now = 1_000;
    monitor._notifyUsage(exhausted);
    settings.get_boolean = () => false;
    callbacks.get("changed::usage-notifications")();
    wall.now = 2_001;
    monitor._notifyUsage(recovered);
    settings.get_boolean = () => true;
    callbacks.get("changed::usage-notifications")();
    monitor._notifyUsage(recovered);
    assert.equal(notifications.filter((message) => message.endsWith(" reset.")).length, 1);
    monitor.stop();
});

test("failed banked redemption preserves scheduled-reset eligibility", async (t) => {
    const wall = mockWallClock(t, 1_000, 1000);
    const { monitor, notifications } = fixture();
    enableNotifications(monitor);
    monitor._notifyUsage({ quotas: [notificationQuota(100, { resetAt: 2_000 })] });
    api.redeem = async () => {
        throw new Error("redemption failed");
    };
    await confirmManualReset(monitor, "credit");
    wall.now = 2_001;
    monitor._usageService.refresh = async () => ({
        quotas: [notificationQuota(0, { resetAt: 4_000 })],
    });
    await monitor._refreshUsageOnce();
    assert.equal(notifications.at(-1), "5 hours usage window reset.");
    monitor.stop();
});

for (const succeeds of [false, true]) {
    test(`pending redemption defers dropped reset delivery (success: ${succeeds})`, async (t) => {
        const wall = mockWallClock(t, 1_000, 1000);
        let resetDeliveries = 0;
        const { monitor } = fixture((message, settle) => {
            if (message.endsWith(" reset.")) {
                resetDeliveries++;
                settle(resetDeliveries > 1);
            } else {
                settle?.(true);
            }
        });
        enableNotifications(monitor);
        t.after(() => monitor.stop());
        monitor._notifyUsage({ quotas: [notificationQuota(100, { resetAt: 2_000 })] });
        wall.now = 2_001;
        monitor._usageService.refresh = async () => ({
            quotas: [notificationQuota(0, { resetAt: 4_000 })],
        });
        await monitor._refreshUsageOnce();
        assert.equal(resetDeliveries, 1);
        const response = Promise.withResolvers();
        api.redeem = () => response.promise;
        api.list = async () => ({ credits: [] });
        const redeeming = confirmManualReset(monitor, "credit");
        await monitor._refreshUsageOnce();
        assert.equal(resetDeliveries, 1, "dropped reset must not retry during redemption");
        if (succeeds) response.resolve();
        else response.reject(new Error("redemption failed"));
        await redeeming;
        assert.equal(resetDeliveries, succeeds ? 1 : 2);
        await monitor._refreshUsageOnce();
        await monitor._refreshUsageOnce();
        assert.equal(resetDeliveries, 2, "an earlier valid reset remains eligible for delivery");
    });

    for (const recoveredAt of [1_999, 2_001]) {
        test(`reset detection waits for pending redemption (success: ${succeeds}, recovery at: ${recoveredAt})`, async (t) => {
            const wall = mockWallClock(t, 1_000, 1000);
            const { monitor, notifications } = fixture();
            enableNotifications(monitor);
            delete monitor.refreshUsage;
            t.after(() => monitor.stop());
            monitor._notifyUsage({ quotas: [notificationQuota(100, { resetAt: 2_000 })] });
            const response = Promise.withResolvers();
            api.redeem = () => response.promise;
            api.list = async () => ({ credits: [] });
            const redeeming = confirmManualReset(monitor, "credit");
            wall.now = recoveredAt;
            monitor._usageService.refresh = async () => ({
                quotas: [
                    notificationQuota(0, { resetAt: 4_000 }),
                    notificationQuota(100, { id: "weekly", label: "Weekly", resetAt: 4_000 }),
                    notificationQuota(91, { id: "other", label: "Other", resetAt: 4_000 }),
                ],
            });
            await monitor.refreshUsage();
            assert.deepEqual(
                notifications,
                [
                    "5 hours usage window exhausted.",
                    "Weekly usage window exhausted.",
                    "Other usage window is running low: 9% left.",
                ],
                "low and exhausted alerts continue, but reset alerts wait",
            );
            // A second result must not turn early recovery into a scheduled reset.
            wall.now = 2_002;
            await monitor.refreshUsage();
            if (succeeds) response.resolve();
            else response.reject(new Error("redemption failed"));
            await redeeming;
            assert.equal(
                notifications.filter((message) => message.endsWith(" reset.")).length,
                !succeeds && recoveredAt > 2_000 ? 1 : 0,
            );
            await monitor.refreshUsage();
            assert.equal(
                notifications.filter((message) => message.endsWith(" reset.")).length,
                !succeeds && recoveredAt > 2_000 ? 1 : 0,
                "deferred reset detection does not repeat",
            );
        });
    }
}

for (const automatic of [false, true]) {
    for (const [startsDuringRedemption, accountLimit] of [
        [false, false],
        [true, false],
        [false, true],
    ]) {
        test(`${automatic ? "automatic" : "manual"} redemption ignores stale ${accountLimit ? "account" : "window"} alerts (refresh starts during redemption: ${startsDuringRedemption})`, async (t) => {
            const wall = mockWallClock(t, 1_000, 1000);
            const redeemed = Promise.withResolvers();
            const { monitor, notifications } = fixture((message, settle) => {
                settle?.(true);
                if (message.includes("redeemed")) redeemed.resolve();
            });
            enableNotifications(monitor);
            delete monitor.refreshUsage;
            t.after(() => monitor.stop());
            const exhausted = {
                quotas: [
                    notificationQuota(100, { resetAt: 2_000 }),
                    notificationQuota(100, { id: "weekly", label: "Weekly", resetAt: 2_000 }),
                ],
            };
            // Weekly exhaustion has not yet been reported.
            monitor._notifyUsage({ quotas: [exhausted.quotas[0]] });
            const oldResponse = Promise.withResolvers();
            const freshResponse = Promise.withResolvers();
            const usageEntered = Promise.withResolvers();
            const consumeEntered = Promise.withResolvers();
            const consume = Promise.withResolvers();
            let calls = 0;
            monitor._usageService.refresh = () => {
                if (++calls !== 1) return freshResponse.promise;
                usageEntered.resolve();
                return oldResponse.promise;
            };
            let refreshing;
            if (!startsDuringRedemption) {
                refreshing = monitor.refreshUsage();
                await usageEntered.promise;
            }
            api.redeem = () => {
                consumeEntered.resolve();
                return consume.promise;
            };
            api.list = async () => ({
                credits: [
                    {
                        id: "credit",
                        status: "available",
                        expires_at: new Date(1_100_000).toISOString(),
                    },
                ],
            });
            monitor._autoApplyBankedReset = automatic;
            const redeeming = automatic
                ? monitor._refreshBankedResetsForAutoApply()
                : confirmManualReset(monitor, "credit");
            await consumeEntered.promise;
            if (startsDuringRedemption) {
                refreshing = monitor.refreshUsage();
                await usageEntered.promise;
            }
            consume.resolve();
            await redeemed.promise;
            wall.now = 1_500;
            const delivered = [...notifications];
            const states = structuredClone(monitor._usageNotificationStates);
            const low = notificationQuota(91, { id: "other", label: "Other", resetAt: 4_000 });
            oldResponse.resolve({
                quotas: accountLimit
                    ? [notificationQuota(50, { limitReached: true })]
                    : [...exhausted.quotas, low],
            });
            await refreshing;
            assert.equal(monitor.state.snapshot, null, "pre-redemption usage is not published");
            assert.deepEqual(notifications, delivered);
            assert.deepEqual(monitor._usageNotificationStates, states);
            assert.deepEqual(monitor._deferredUsageResets, []);
            wall.now = 2_001;
            freshResponse.resolve({
                quotas: [
                    ...exhausted.quotas.map((quota) => ({
                        ...quota,
                        usedPercent: 0,
                        resetAt: 4_000,
                    })),
                    low,
                ],
            });
            await redeeming;
            assert.equal(calls, 2, "redemption waits for old usage, then fetches fresh usage");
            assert.deepEqual(notifications, [
                ...delivered,
                "Other usage window is running low: 9% left.",
            ]);
            // A later independent exhaustion can still arm the next scheduled reset.
            monitor._notifyUsage({ quotas: [notificationQuota(100, { resetAt: 4_000 })] });
            wall.now = 4_001;
            monitor._notifyUsage({ quotas: [notificationQuota(0, { resetAt: 6_000 })] });
            assert.equal(notifications.at(-1), "5 hours usage window reset.");
        });
    }
}

function enableUsageAutoApply(monitor, usedPercent = 99, resetAt = null) {
    monitor._autoApplyBankedResetOnUsage = true;

    monitor._snapshot = { quotas: [{ usedPercent, resetAt }] };
    return monitor._snapshot;
}

for (const [usedPercent, resetAt, expected] of [
    [97.9, null, false],
    [98, null, false],
    [98.1, null, true],
    [100, null, true],
    [99, 1, false],
    [99, 9_999_999_999, true],
]) {
    test(`usage auto-apply below 2% left: ${usedPercent}% used with reset ${resetAt}`, () => {
        const { monitor } = fixture();
        const snapshot = enableUsageAutoApply(monitor, usedPercent, resetAt);
        assert.equal(monitor._usageNeedsBankedReset(snapshot), expected);
        monitor._autoApplyBankedResetOnUsage = false;
        assert.equal(monitor._usageNeedsBankedReset(snapshot), false);
    });
}

test("usage auto-apply does not let an imminent reset block another eligible window", (t) => {
    const { monitor } = fixture();
    t.mock.method(Date, "now", () => 1_800_000_000_000);
    const snapshot = enableUsageAutoApply(monitor, 99, Date.now() / 1000 + 60);
    snapshot.quotas[0].limitWindowSeconds = 18_000;
    assert.equal(monitor._usageNeedsBankedReset(snapshot), false);
    snapshot.quotas.push({
        usedPercent: 99,
        limitWindowSeconds: 604_800,
        resetAt: Date.now() / 1000 + 13 * 3600,
    });
    assert.equal(monitor._usageNeedsBankedReset(snapshot), true);
    monitor._snapshot = { quotas: [] };
    assert.equal(monitor._usageNeedsBankedReset(snapshot), false);
});

for (const [windowSeconds, graceSeconds] of [
    [5 * 3600, 30 * 60],
    [7 * 24 * 3600, 12 * 3600],
]) {
    test(`usage auto-apply skips a ${windowSeconds}-second window within ${graceSeconds} seconds of reset`, (t) => {
        const { monitor } = fixture();
        t.mock.method(Date, "now", () => 1_800_000_000_000);
        const now = Date.now() / 1000;
        const snapshot = enableUsageAutoApply(monitor, 99, now + graceSeconds + 1);
        const [quota] = snapshot.quotas;
        quota.limitWindowSeconds = windowSeconds;
        assert.equal(monitor._usageNeedsBankedReset(snapshot), true);
        quota.resetAt = now + graceSeconds;
        assert.equal(monitor._usageNeedsBankedReset(snapshot), false);
    });
}

test("usage auto-apply respects disabled sessions as five-hour windows split and merge", () => {
    const { monitor, callbacks, settings } = fixture();
    const snapshot = enableUsageAutoApply(monitor);
    settings.bankedResetSkipMinutes = { session: 300 };
    callbacks.get("changed::banked-reset-skip-minutes")();
    const window = {
        limit_window_seconds: 18_000,
        used_percent: 99,
        reset_at: 9_999_999_999,
        reset_after_seconds: 18_000,
    };
    const rate_limit = { limit_reached: false, primary_window: window, secondary_window: window };
    snapshot.quotas = toUsageSnapshot({ plan_type: "plus", rate_limit }).quotas;
    assert.equal(monitor._usageNeedsBankedReset(snapshot), false);

    settings.bankedResetSkipMinutes = {
        "session-primary_window": 0,
        "session-secondary_window": 300,
    };
    callbacks.get("changed::banked-reset-skip-minutes")();
    snapshot.quotas = toUsageSnapshot({
        plan_type: "plus",
        rate_limit: { ...rate_limit, primary_window: null },
    }).quotas;
    assert.equal(monitor._usageNeedsBankedReset(snapshot), false);
});

test("a full-window skip disables only that window even without a reset time", () => {
    const { monitor, callbacks, settings } = fixture();
    const snapshot = enableUsageAutoApply(monitor);
    snapshot.quotas = [
        { id: "session", usedPercent: 99, limitWindowSeconds: 18_000, resetAt: null },
        { id: "weekly", usedPercent: 90, limitWindowSeconds: 604_800, resetAt: null },
    ];
    const update = callbacks.get("changed::banked-reset-skip-minutes");

    settings.bankedResetSkipMinutes = { session: 299 };
    update();
    assert.equal(monitor._usageNeedsBankedReset(snapshot), true);
    settings.bankedResetSkipMinutes = { session: 300 };
    update();
    assert.equal(monitor._usageNeedsBankedReset(snapshot), false);

    snapshot.quotas[1].usedPercent = 99;
    assert.equal(monitor._usageNeedsBankedReset(snapshot), true);
    settings.bankedResetSkipMinutes = { session: 300, weekly: 10_080 };
    update();
    assert.equal(monitor._usageNeedsBankedReset(snapshot), false);
});

test("usage auto-apply selects earliest unexpired credit and shares redemption refreshes", async () => {
    const { monitor, notifications } = fixture();
    const snapshot = enableUsageAutoApply(monitor);
    const expired = { ...earlier, id: "expired", expires_at: "2000-01-01T00:00:00Z" };
    let calls = 0;
    const ids = [];
    api.list = async () => {
        calls++;
        return { credits: [selected, expired, earlier] };
    };
    api.redeem = async (id) => ids.push(id);
    await monitor._refreshBankedResetsForAutoApply(snapshot);
    assert.deepEqual(ids, [earlier.id]);
    assert.equal(calls, 2);
    assert.match(notifications[0], /near a usage limit/);
});

for (const blockedBy of [
    "manual",
    "disabled",
    "replaced",
    "stopped",

    "imminent reset",
    "skip period changed",
]) {
    test(`usage auto-apply rechecks ${blockedBy} after inventory fetch`, async (t) => {
        const { monitor, notifications, callbacks, settings } = fixture();
        const wall = mockWallClock(t, 1_800_000_000_000);
        const snapshot = enableUsageAutoApply(monitor, 99, wall.now / 1000 + 31 * 60);
        Object.assign(snapshot.quotas[0], { id: "session", limitWindowSeconds: 18_000 });
        const { response, requested: entered } = gateInventory();
        const ids = [];
        api.redeem = async (id) => ids.push(id);
        const pending = monitor._refreshBankedResetsForAutoApply(snapshot);
        await entered;
        if (blockedBy === "manual") monitor._bankedResetPreparation = { creditId: earlier.id };
        if (blockedBy === "disabled") monitor._autoApplyBankedResetOnUsage = false;
        if (blockedBy === "replaced") monitor._snapshot = { quotas: [] };
        if (blockedBy === "stopped") monitor.stop();

        if (blockedBy === "imminent reset") wall.now += 60_000;
        if (blockedBy === "skip period changed") {
            settings.bankedResetSkipMinutes = { session: 45 };
            callbacks.get("changed::banked-reset-skip-minutes")();
        }
        response.resolve(inventory);
        await pending;
        assert.deepEqual(ids, []);
        assert.deepEqual(notifications, []);
    });
}

test("overlapping automatic triggers redeem at most one credit", async () => {
    const { monitor } = fixture();
    const snapshot = enableUsageAutoApply(monitor);
    monitor._autoApplyBankedReset = true;
    const response = Promise.withResolvers();
    let calls = 0;
    api.list = async () => {
        calls++;
        return response.promise;
    };
    const ids = [];
    api.redeem = async (id) => ids.push(id);
    const usage = monitor._refreshBankedResetsForAutoApply(snapshot);
    const expiry = monitor._refreshBankedResetsForAutoApply();
    response.resolve(inventory);
    await Promise.all([usage, expiry]);
    assert.deepEqual(ids, [earlier.id]);
    assert.equal(calls, 2, "one pre-redemption and one post-redemption inventory fetch");
});

test("a low-quota trigger joins an expiry check that finds no expiring credit", async () => {
    const { monitor, notifications } = fixture();
    const snapshot = enableUsageAutoApply(monitor);
    monitor._autoApplyBankedReset = true;
    const response = Promise.withResolvers();
    const ids = [];
    api.list = () => response.promise;
    api.redeem = async (id) => ids.push(id);

    const expiry = monitor._refreshBankedResetsForAutoApply();
    const usage = monitor._refreshBankedResetsForAutoApply(snapshot);
    response.resolve(inventory);
    await Promise.all([expiry, usage]);

    assert.deepEqual(ids, [earlier.id]);
    assert.match(notifications[0], /near a usage limit/);
});

test("live refresh saves the credit near reset and only redeems once when quota runs low again", async (t) => {
    const { monitor } = fixture();
    enableUsageAutoApply(monitor);
    const wall = mockWallClock(t, 1_800_000_000_000);
    const quota = { usedPercent: 99, limitWindowSeconds: 18_000, resetAt: wall.now / 1000 + 60 };
    let snapshot = { quotas: [quota] };
    monitor.refreshUsage = CodexMonitor.prototype.refreshUsage;
    monitor._usageService = {
        refresh: async () => snapshot,
        readHistory: async () => [],
        predict: async () => null,
    };
    api.list = async () => inventory;
    const ids = [];
    api.redeem = async (id) => ids.push(id);
    await monitor.refreshUsage();
    assert.deepEqual(ids, []);

    wall.now += 60_000;
    snapshot = { quotas: [{ ...quota, usedPercent: 0, resetAt: wall.now / 1000 + 18_000 }] };
    await monitor.refreshUsage();
    assert.deepEqual(ids, []);

    snapshot = { quotas: [{ ...snapshot.quotas[0], usedPercent: 99 }] };
    await monitor.refreshUsage();
    assert.deepEqual(ids, [earlier.id]);
    assert.equal(monitor._refreshPromise, null);
    assert.equal(monitor.state.redeemingBankedReset, false);
});

test("failed usage refresh never auto-redeems from an existing high-usage snapshot", async () => {
    const { monitor } = fixture();
    enableUsageAutoApply(monitor);
    monitor.refreshUsage = CodexMonitor.prototype.refreshUsage;
    monitor._usageService = {
        refresh: async () => {
            throw new Error("offline");
        },
    };
    let calls = 0;
    api.list = async () => {
        calls++;
        return inventory;
    };
    await monitor.refreshUsage();
    assert.equal(calls, 0);
});

const earlier = { id: "earlier", status: "available", expires_at: "2098-01-01T00:00:00Z" };
const selected = { id: "selected", status: "available", expires_at: "2099-01-01T00:00:00Z" };
const inventory = { available_count: 2, credits: [earlier, selected] };
const emptyInventory = { available_count: 0, credits: [] };
const flushRefreshes = () => new Promise((resolve) => setImmediate(resolve));

function scheduledMonitor(t, settings) {
    clock.now = 0;
    const testFixture = fixture(undefined, settings);
    const { monitor } = testFixture;
    monitor.refreshUsage = CodexMonitor.prototype.refreshUsage;
    t.after(() => {
        monitor.stop();
        assert.equal(clock.sources.size, 0);
    });
    return testFixture;
}

function watchCredentials(t, readCredentials, expectedPath = "/test-home/.codex/auth.json") {
    let changed;
    api.fileMonitor = (path) => {
        if (path !== expectedPath) return null;
        return {
            connect(_signal, callback) {
                changed = callback;
                return 1;
            },
            disconnect() {},
            cancel() {},
        };
    };
    api.readCredentials = readCredentials;
    t.after(() => {
        delete api.fileMonitor;
        delete api.readCredentials;
    });
    return () => {
        assert.equal(
            typeof changed,
            "function",
            `credentials watcher registered for ${expectedPath}`,
        );
        changed();
    };
}

test("credential watch recovers usage even when inventory finds the account first", async (t) => {
    const { monitor } = scheduledMonitor(t, { usageInterval: 0 });
    let account = null;
    const requests = [];
    const changed = watchCredentials(t, () => {
        if (!account) throw new Error("Sign in required");
        return account;
    });
    const nextUsage = Promise.withResolvers();
    api.usage = () => {
        requests.push(account);
        return requests.length === 1 ? nextUsage.promise : { quotas: [] };
    };

    monitor.start();
    await flushRefreshes();
    assert.ok(monitor.state.errorMessage);
    assert.deepEqual(requests, []);

    account = credentials;
    api.list = async () => emptyInventory;
    assert.equal(await monitor.refreshBankedResets(), emptyInventory);
    assert.deepEqual(requests, [], "inventory reads the new credentials before the watch callback");
    changed();
    changed();
    await flushRefreshes();
    assert.equal(monitor.state.errorMessage, null, "clear the sign-in error before usage returns");
    assert.deepEqual(requests, [credentials]);

    const second = { ...credentials, accountId: "second", accountFingerprint: "second" };
    account = second;
    changed();
    await flushRefreshes();
    nextUsage.resolve({ quotas: [], bankedResetCount: 9 });
    await flushRefreshes();
    account = { ...second, accessToken: "rotated" };
    changed();
    await flushRefreshes();
    assert.deepEqual(requests, [credentials, second]);
    assert.equal(monitor.state.bankedResetCount, null, "discard the old account's result");
    assert.deepEqual(monitor.state.snapshot, { quotas: [] });
});

test("credential watch reports lost sign-in and recovers with periodic refresh off", async (t) => {
    const { monitor, changes } = scheduledMonitor(t, { usageInterval: 0 });
    const snapshot = { quotas: [] };
    const missing = new CodexError("missing-auth", "Sign in required");
    let read = () => credentials;
    const changed = watchCredentials(t, () => read());
    api.usage = () => snapshot;

    monitor.start();
    await flushRefreshes();
    assert.equal(monitor.state.snapshot, snapshot);

    const oldRead = Promise.withResolvers();
    read = () => oldRead.promise;
    changed();
    await flushRefreshes();
    read = () => {
        throw missing;
    };
    changed();
    await flushRefreshes();
    assert.equal(changes.at(-1).snapshot, null);
    assert.equal(changes.at(-1).errorMessage, "Sign in required");

    read = () => credentials;
    changed();
    await flushRefreshes();
    oldRead.reject(missing);
    await flushRefreshes();
    assert.equal(changes.at(-1).snapshot, snapshot);
    assert.equal(changes.at(-1).errorMessage, null);
});

test("credential watch retries unauthorized usage once for a new token on the same account", async (t) => {
    const { monitor } = scheduledMonitor(t, { usageInterval: 0 });
    let account = { ...credentials, accountFingerprint: "same-account" };
    const changed = watchCredentials(t, () => account);
    const requests = [];
    api.usage = () => {
        requests.push(account.accessToken);
        if (requests.length === 1) {
            throw new CodexError("unauthorized", "Sign in again");
        }
        return { quotas: [] };
    };

    monitor.start();
    await flushRefreshes();
    assert.ok(monitor.state.errorMessage);
    changed();
    await flushRefreshes();
    assert.deepEqual(requests, [credentials.accessToken]);

    account = { ...account, accessToken: "reauthenticated" };
    changed();
    changed();
    await flushRefreshes();
    assert.deepEqual(requests, [credentials.accessToken, "reauthenticated"]);
    assert.equal(monitor.state.errorMessage, null);
    assert.deepEqual(monitor.state.snapshot, { quotas: [] });

    account = { ...account, accessToken: "healthy-renewal" };
    changed();
    await flushRefreshes();
    assert.equal(requests.length, 2);
});

function recordSchedulerRequests(usageSnapshot = () => ({ quotas: [] })) {
    const usage = [];
    const expiry = [];
    api.usage = async () => {
        usage.push(clock.now);
        return usageSnapshot(usage.length);
    };
    api.list = async () => {
        expiry.push(clock.now);
        return emptyInventory;
    };
    return { usage, expiry };
}

async function tick(seconds) {
    clock.now = seconds;
    assert.ok(clock.sources.size <= 1, "only one background source may be armed");
    for (const [id, source] of clock.sources) {
        if (source.due > seconds) break;
        clock.sources.delete(id);
        assert.equal(source.callback(), false, "the scheduler uses one-shot sources");
    }
    await flushRefreshes();
}

for (const [interval, expiryEnabled, usageTimes, expiryTimes] of [
    [0, false, [0], []],
    [0, true, [0], [0, 1200, 2400]],
    [600, true, [0, 600, 1200, 1800, 2400], [0, 1200, 2400]],
    [1800, true, [0, 1800], [0, 1200, 2400]],
]) {
    test(`background cadences with usage interval ${interval}s and expiry ${expiryEnabled}`, async (t) => {
        const { monitor } = scheduledMonitor(t, { usageInterval: interval, expiryEnabled });
        const { usage, expiry } = recordSchedulerRequests();
        monitor.start();
        for (const seconds of [0, 600, 1200, 1800, 2400]) await tick(seconds);
        assert.deepEqual(usage, usageTimes);
        assert.deepEqual(expiry, expiryTimes);
        if (!interval && !expiryEnabled) assert.equal(clock.sources.size, 0);
    });
}

test("slow startup cache delays usage and anchors its cadence without delaying expiry inventory", async (t) => {
    const { monitor, settings, callbacks } = scheduledMonitor(t, {
        usageInterval: 60,
        expiryEnabled: true,
        usageAutoApplyEnabled: true,
    });
    const cache = Promise.withResolvers();
    monitor._loadCachedSnapshot = () => cache.promise;
    const { usage, expiry } = recordSchedulerRequests((count) => ({
        quotas: count === 1 ? [notificationQuota(99)] : [],
    }));

    monitor.start();
    await tick(60);
    assert.equal(expiry.length, 1, "expiry inventory starts before the cache settles");
    assert.deepEqual(usage, [], "periodic usage cannot run before initial usage");
    settings.usageInterval = 90;
    callbacks.get("changed::refresh")();
    await tick(150);
    assert.deepEqual(usage, [], "an interval change cannot arm usage during cache loading");

    cache.resolve();
    await tick(150);
    assert.deepEqual(usage, [150]);
    assert.equal(expiry.length, 1, "initial low usage shares the expiry inventory");
    await tick(239);
    assert.deepEqual(usage, [150]);
    await tick(240);
    assert.deepEqual(usage, [150, 240]);
});

test("background setting changes reset only the changed cadence and stop removes the source", async (t) => {
    const { monitor, settings, callbacks } = scheduledMonitor(t, { usageInterval: 0 });
    const { usage, expiry } = recordSchedulerRequests();
    monitor.start();
    await tick(600);
    assert.deepEqual([usage.length, expiry.length], [1, 0]);

    settings.expiryEnabled = true;
    callbacks.get("changed::auto-apply")();
    await tick(600);
    assert.deepEqual([usage.length, expiry.length], [1, 1], "enabling expiry checks immediately");

    settings.usageInterval = 60;
    callbacks.get("changed::refresh")();
    await tick(660);
    assert.deepEqual([usage.length, expiry.length], [2, 1]);
    settings.usageInterval = 0;
    callbacks.get("changed::refresh")();
    await tick(1799);
    assert.deepEqual([usage.length, expiry.length], [2, 1]);
    await tick(1800);
    assert.deepEqual(
        [usage.length, expiry.length],
        [2, 2],
        "changing usage leaves the expiry deadline intact",
    );

    settings.expiryEnabled = false;
    callbacks.get("changed::auto-apply")();
    assert.equal(clock.sources.size, 0);
    await tick(3000);
    settings.expiryEnabled = true;
    callbacks.get("changed::auto-apply")();
    await tick(3000);
    assert.deepEqual([usage.length, expiry.length], [2, 3]);
    monitor.stop();
    assert.equal(clock.sources.size, 0);
    await tick(4200);
    assert.deepEqual([usage.length, expiry.length], [2, 3]);
});

for (const manual of [false, true]) {
    test(`${manual ? "manual" : "overlapping background"} refresh reuses inventory that finishes before low usage`, async (t) => {
        const { monitor, notifications } = scheduledMonitor(t, {
            expiryEnabled: !manual,
            usageAutoApplyEnabled: true,
        });
        const usage = Promise.withResolvers();
        const requests = [];
        api.usage = () => usage.promise;
        api.list = async () => {
            requests.push("inventory");
            return requests.includes(earlier.id) ? emptyInventory : inventory;
        };
        api.redeem = async (id) => requests.push(id);
        let refresh;
        if (manual) refresh = monitor.refreshManually();
        else monitor.start();
        await flushRefreshes();
        assert.deepEqual(requests, ["inventory"]);
        usage.resolve({ quotas: [notificationQuota(99)] });
        if (refresh) await refresh;
        await flushRefreshes();
        assert.deepEqual(requests, ["inventory", earlier.id, "inventory"]);
        assert.match(notifications[0], /near a usage limit/);
    });
}

test("an expiry deadline joins a manual inventory lookup even if manual usage fails", async (t) => {
    const { monitor, notifications } = scheduledMonitor(t, {
        expiryEnabled: true,
        usageAutoApplyEnabled: true,
    });
    api.usage = async () => ({ quotas: [] });
    api.list = async () => emptyInventory;
    monitor.start();
    await tick(0);

    const usage = Promise.withResolvers();
    const pendingInventory = Promise.withResolvers();
    api.usage = () => usage.promise;
    const requests = [];
    api.list = async () => {
        requests.push("inventory");
        return requests.includes("consume") ? emptyInventory : pendingInventory.promise;
    };
    api.redeem = async () => requests.push("consume");
    const refresh = monitor.refreshManually();
    await tick(0);
    assert.deepEqual(requests, ["inventory"]);
    await tick(1200);
    assert.deepEqual(requests, ["inventory"], "expiry joins the pending manual lookup");
    pendingInventory.resolve({
        credits: [{ ...earlier, expires_at: new Date(Date.now() + 60_000).toISOString() }],
    });
    await flushRefreshes();
    assert.deepEqual(requests, ["inventory"], "expiry waits for the manual usage attempt");
    api.usage = async () => ({ quotas: [] });
    usage.reject(new Error("usage unavailable"));
    await refresh;
    assert.deepEqual(requests, ["inventory", "consume", "inventory"]);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0], /Expiring banked Codex reset/);
});

test("expiry shares manual inventory without waiting for usage when low-usage auto-apply is off", async (t) => {
    const { monitor, notifications } = scheduledMonitor(t, { expiryEnabled: true });
    api.usage = async () => ({ quotas: [] });
    api.list = async () => emptyInventory;
    monitor.start();
    await tick(0);

    const usage = Promise.withResolvers();
    const pendingInventory = Promise.withResolvers();
    api.usage = () => usage.promise;
    let lists = 0;
    let redeemed = false;
    api.list = () => {
        lists++;
        return redeemed ? emptyInventory : pendingInventory.promise;
    };
    api.redeem = async () => {
        redeemed = true;
    };
    const refresh = monitor.refreshManually();
    await tick(0);
    assert.equal(lists, 1);
    await tick(1200);
    pendingInventory.resolve({
        credits: [{ ...earlier, expires_at: new Date(Date.now() + 60_000).toISOString() }],
    });
    await flushRefreshes();
    assert.equal(lists, 1, "expiry joins the manual inventory request");
    assert.equal(redeemed, true, "unrelated manual usage does not delay expiry redemption");
    api.usage = async () => ({ quotas: [] });
    usage.reject(new Error("usage unavailable"));
    await refresh;
    await flushRefreshes();
    assert.match(notifications[0], /Expiring banked Codex reset/);
});

for (const outcome of ["success", "failure", "failure with cached inventory"]) {
    test(`popup refresh cooldown includes ${outcome} and expires five minutes after request start`, async (t) => {
        clock.now = 0;
        const wall = mockWallClock(t, 0);
        const { monitor, changes } = fixture();

        const { response, requested, requests } = gateInventory();
        if (outcome === "failure with cached inventory") monitor._bankedResetSnapshot = inventory;
        const refresh = monitor.refreshOnMenuOpen();
        await requested;
        assert.equal(requests.length, 1, "first popup fetches even at timestamp zero");
        clock.now = 20;
        const shared = monitor.refreshOnMenuOpen();
        assert.equal(monitor.state.bankedResetLoading, true);
        if (outcome === "success") response.resolve(inventory);
        else response.reject(new Error("network down"));
        const result = outcome === "success" ? inventory : null;
        assert.equal(await refresh, result);
        assert.equal(await shared, result, "in-flight popup shares the actual request result");
        const state = monitor.state;
        assert.equal(
            state.bankedResetSnapshot,
            outcome === "failure" ? null : inventory,
            "failed refresh retains prior inventory if present",
        );
        if (outcome === "success") assert.equal(state.bankedResetError, null);
        else assert.match(state.bankedResetError, /Unable to load/);
        const changeCount = changes.length;
        wall.now += 60 * 60 * 1000;
        for (clock.now of [20, 299.999]) {
            assert.equal(await monitor.refreshOnMenuOpen(), state.bankedResetSnapshot);
            assert.equal(requests.length, 1);
            assert.deepEqual(monitor.state, state, "skips preserve errors and loading state");
            assert.equal(changes.length, changeCount, "skips do not emit a fake refresh");
        }
        api.list = async (options) => {
            requests.push(options);
            return inventory;
        };
        wall.now = -60 * 60 * 1000;
        clock.now = 300;
        assert.equal(await monitor.refreshOnMenuOpen(), inventory);
        assert.equal(
            requests.length,
            2,
            "exact boundary allows another attempt, including after failure",
        );
        assert.equal(monitor.state.bankedResetError, null);
    });
}

test("validation, redemption, and background refresh bypass popup cooldown and renew it", async () => {
    clock.now = 0;
    const { monitor } = fixture();

    let calls = 0;
    let currentInventory = inventory;
    api.list = async () => {
        calls++;
        return currentInventory;
    };
    api.redeem = async () => {
        currentInventory = { credits: [earlier, { ...selected, status: "redeemed" }] };
    };
    await monitor.refreshOnMenuOpen();
    clock.now = 20;
    assert.equal(await monitor.prepareBankedReset(selected.id), selected);
    assert.equal(calls, 2, "manual validation must fetch despite recent popup inventory");
    await monitor.redeemBankedReset(selected.id);
    assert.equal(calls, 3, "manual redemption must fetch post-redemption inventory");
    assert.equal(monitor.state.bankedResetSnapshot, currentInventory);
    clock.now = 300;
    await monitor.refreshOnMenuOpen();
    assert.equal(calls, 3, "forced refresh renews cooldown beyond the original popup attempt");
    await monitor._refreshBankedResetsForAutoApply();
    assert.equal(calls, 4, "background inventory refresh bypasses popup cooldown");
    clock.now = 320;
    await monitor.refreshOnMenuOpen();
    assert.equal(calls, 4, "background refresh renews cooldown past the previous deadline");
});

test("successful redemption hides stale credit before and after a failed inventory recheck", async () => {
    const { monitor } = fixture();
    monitor._snapshot = { bankedResetCount: 2 };
    api.list = async () => inventory;
    await monitor.refreshBankedResets();
    api.redeem = async () => {};
    const started = Promise.withResolvers();
    const recheck = Promise.withResolvers();
    api.list = () => {
        started.resolve();
        return recheck.promise;
    };
    const redemption = confirmManualReset(monitor, selected.id);
    await started.promise;
    assert.equal(monitor.state.bankedResetSnapshot, null);
    assert.equal(monitor.state.bankedResetCount, null);
    recheck.reject(new Error("network down"));
    await redemption;
    assert.equal(monitor.state.bankedResetSnapshot, null);
    assert.equal(monitor.state.bankedResetCount, null);
    assert.ok(monitor.state.bankedResetError);
});

test("manual preparation refreshes and returns the exact selected ID, not the earliest reset", async () => {
    const { monitor, changes } = fixture();
    let calls = 0;
    api.list = async () => {
        calls++;
        return inventory;
    };
    monitor._bankedResetSnapshot = { credits: [earlier] };
    assert.equal(await monitor.prepareBankedReset(selected.id), selected);
    assert.equal(calls, 1);
    assert.equal(monitor.state.bankedResetSnapshot, inventory);
    assert.equal(monitor.state.preparingBankedReset, false);
    assert.equal(changes[0].preparingBankedReset, true);
    assert.equal(changes[0].preparingBankedResetId, selected.id);
    assert.equal(monitor._bankedResetPreparation.creditId, selected.id);
    assert.equal(monitor.state.preparingBankedResetId, null, "modal reservation is not checking");
});

test("missing, redeemed, expired, and omitted selections never fall back to another reset", async () => {
    for (const credit of [
        null,
        { ...selected, status: "redeemed" },
        { ...selected, status: "unavailable" },
        { ...selected, expires_at: "2000-01-01T00:00:00Z" },
    ]) {
        const { monitor, notifications } = fixture();
        // A stale menu had this selection available; the new inventory is authoritative.
        monitor._bankedResetSnapshot = inventory;
        api.list = async () => ({ credits: credit ? [earlier, credit] : [earlier] });
        assert.equal(await monitor.prepareBankedReset(selected.id), null);
        assert.match(notifications[0], /selected.*no longer available/i);
        api.list = async () => inventory;
        assert.equal(
            await monitor.prepareBankedReset(selected.id),
            selected,
            "invalid selection releases ownership",
        );
    }
    const { monitor } = fixture();
    api.list = async () => inventory;
    assert.equal(await monitor.prepareBankedReset(), null);
});

test("available selections without a parseable expiry retain API availability semantics", async () => {
    for (const expires_at of [undefined, null, "unknown"]) {
        const { monitor } = fixture();
        const credit = { ...selected, expires_at };
        api.list = async () => ({ credits: [credit] });
        assert.equal(await monitor.prepareBankedReset(credit.id), credit);
    }
});

test("inventory refresh deduplicates popup, manual refresh, preparation, and reentrant requests", async () => {
    const { monitor } = fixture();
    const { response, requested, requests } = gateInventory();
    let reentrant;
    monitor.onChange = (state) => {
        if (state.bankedResetLoading) reentrant = monitor.refreshBankedResets();
    };
    assert.equal(monitor.state.bankedResetSnapshot, null);
    assert.equal(monitor.state.bankedResetLoading, false);
    assert.equal(monitor.state.bankedResetError, null);
    const refresh = monitor.refreshOnMenuOpen();
    await requested;
    const prepare = monitor.prepareBankedReset(selected.id);
    const manual = monitor.refreshManually();
    assert.equal(monitor.state.bankedResetLoading, true);
    response.resolve(inventory);
    assert.equal(await refresh, inventory);
    assert.equal(await prepare, selected);
    assert.equal(await reentrant, inventory);
    await manual;
    assert.equal(requests.length, 1);
    assert.equal(monitor.state.bankedResetLoading, false);
});

test("manual refresh failure notifies without an inventory error and never validates stale data", async () => {
    const { monitor, notifications } = fixture();
    monitor._bankedResetSnapshot = inventory;
    api.list = async () => {
        throw new CodexError("unauthorized", "Authentication expired. Log in again.");
    };
    assert.equal(await monitor.prepareBankedReset(selected.id), null);
    assert.equal(monitor.state.bankedResetSnapshot, inventory);
    assert.equal(monitor.state.bankedResetLoading, false);
    assert.equal(monitor.state.bankedResetError, null);
    assert.equal(monitor.state.preparingBankedReset, false);
    assert.equal(monitor.state.preparingBankedResetId, null);
    assert.deepEqual(notifications, ["Authentication expired. Log in again."]);
    api.list = async () => inventory;
    const refresh = monitor.refreshBankedResets();
    assert.equal(monitor.state.bankedResetError, null);
    assert.equal(await refresh, inventory);
    assert.equal(
        await monitor.prepareBankedReset(selected.id),
        selected,
        "failed preparation releases ownership",
    );
});

test("manual validation joining a general refresh preserves its inventory error", async () => {
    const { monitor, notifications } = fixture();
    monitor._bankedResetSnapshot = inventory;
    const response = Promise.withResolvers();
    api.list = () => response.promise;
    const refresh = monitor.refreshBankedResets();
    const preparation = monitor.prepareBankedReset(selected.id);
    assert.equal(monitor.state.preparingBankedResetId, selected.id);
    response.reject(new CodexError("network", "Inventory failed"));
    assert.equal(await refresh, null);
    assert.equal(await preparation, null);
    assert.equal(monitor.state.bankedResetError, "Inventory failed");
    assert.equal(monitor.state.preparingBankedResetId, null);
    assert.deepEqual(notifications, ["Inventory failed"]);
});

test("unexpected inventory failures expose a useful generic error", async () => {
    const { monitor } = fixture();
    api.list = async () => {
        throw new Error("network down");
    };
    assert.equal(await monitor.refreshBankedResets(), null);
    assert.equal(monitor.state.bankedResetLoading, false);
    assert.match(monitor.state.bankedResetError, /Unable to load.*Try again later/);
});

for (const action of ["cancel", "disable", "switch account"]) {
    test(`expiry blocked by manual confirmation retries after a delay: ${action}`, async (t) => {
        const { monitor, settings, callbacks } = scheduledMonitor(t, { expiryEnabled: true });
        let account = credentials;
        const changed = watchCredentials(t, () => account);
        t.mock.method(Date, "now", () => clock.now * 1000);
        const expiring = { ...selected, expires_at: new Date(1_800_000).toISOString() };
        const redeemed = [];
        api.usage = () => ({ quotas: [] });
        api.list = () => (clock.now && !redeemed.length ? { credits: [expiring] } : emptyInventory);
        api.redeem = (id) => redeemed.push(id);
        monitor.start();
        await tick(0);
        await tick(1199);
        assert.equal(await monitor.prepareBankedReset(selected.id), expiring);
        await tick(1200);
        await tick(1290);
        assert.deepEqual(redeemed, [], "confirmation retains ownership");
        monitor.cancelBankedResetPreparation();
        await tick(1291);
        assert.deepEqual(redeemed, [], "cancel does not immediately redeem");
        if (action === "disable") {
            settings.expiryEnabled = false;
            callbacks.get("changed::auto-apply")();
        } else if (action === "switch account") {
            account = { ...credentials, accountFingerprint: "other" };
            changed();
            await flushRefreshes();
        }
        await tick(1350);
        assert.deepEqual(redeemed, action === "cancel" ? [selected.id] : []);
    });
}

for (const manualFirst of [false, true]) {
    test(`manual selection owns shared refresh through confirmation (manual first: ${manualFirst})`, async () => {
        const { monitor } = fixture();
        monitor._autoApplyBankedReset = true;
        const expiring = { ...selected, expires_at: new Date(Date.now() + 60_000).toISOString() };
        let redemptions = 0;
        const { response, requested: entered, requests } = gateInventory();
        api.redeem = async () => {
            redemptions++;
        };
        const first = manualFirst
            ? monitor.prepareBankedReset(selected.id)
            : monitor._refreshBankedResetsForAutoApply();
        await entered;
        const second = manualFirst
            ? monitor._refreshBankedResetsForAutoApply()
            : monitor.prepareBankedReset(selected.id);
        response.resolve({ credits: [expiring] });
        const results = await Promise.all([first, second]);
        assert.equal(results[manualFirst ? 0 : 1], expiring);
        assert.equal(redemptions, 0, "auto-apply must not consume the manually selected credit");
        assert.equal(requests.length, 1);
        assert.equal(monitor.state.preparingBankedReset, false);

        // Confirmation may stay open over another timer tick or inventory refresh.
        await monitor._refreshBankedResetsForAutoApply();
        assert.equal(redemptions, 0, "ownership must survive preparation completion");
        monitor.cancelBankedResetPreparation();
        await monitor._refreshBankedResetsForAutoApply();
        assert.equal(redemptions, 1, "cancel releases ownership for normal auto-apply");
    });
}

for (const available_count of [0, 1, 5]) {
    test(`inventory count ${available_count} overrides a conflicting usage count`, async () => {
        const { monitor } = fixture();
        assert.equal(monitor.state.bankedResetCount, null);
        monitor._snapshot = { bankedResetCount: 3 };
        assert.equal(monitor.state.bankedResetCount, 3, "usage count is the initial fallback");
        api.list = async () => ({ ...inventory, available_count });
        await monitor.refreshBankedResets();
        assert.equal(monitor.state.bankedResetCount, available_count);
        monitor._snapshot = { bankedResetCount: 4 };
        assert.equal(
            monitor.state.bankedResetCount,
            available_count,
            "usage updates cannot overwrite inventory count",
        );
    });
}

test("cancelling an in-flight preparation suppresses its result and releases ownership", async () => {
    const { monitor, notifications } = fixture();
    const { response, requested: entered } = gateInventory();
    const preparation = monitor.prepareBankedReset(selected.id);
    await entered;
    monitor.cancelBankedResetPreparation();
    monitor.cancelBankedResetPreparation();
    response.resolve(inventory);
    assert.equal(await preparation, null);
    assert.equal(monitor.state.preparingBankedReset, false);
    assert.deepEqual(notifications, []);
    assert.equal(await monitor.prepareBankedReset(selected.id), selected);
    assert.equal(
        await monitor.prepareBankedReset(earlier.id),
        null,
        "a second selection cannot replace modal ownership",
    );
    monitor.cancelBankedResetPreparation();
    assert.equal(await monitor.prepareBankedReset(earlier.id), earlier);
});

for (const failRedemption of [false, true]) {
    test(`manual ownership lasts through redemption and is released in finally (failure: ${failRedemption})`, async () => {
        const { monitor } = fixture();
        monitor._autoApplyBankedReset = true;
        const expiring = { ...selected, expires_at: new Date(Date.now() + 60_000).toISOString() };
        api.list = async () => ({ credits: [expiring] });
        assert.equal(await monitor.prepareBankedReset(selected.id), expiring);
        const ownership = monitor._bankedResetPreparation;
        const consumed = Promise.withResolvers();
        const redeemedIds = [];
        api.redeem = (id) => {
            redeemedIds.push(id);
            return consumed.promise;
        };
        const redemption = monitor.redeemBankedReset(selected.id);
        monitor.cancelBankedResetPreparation();
        assert.equal(
            monitor._bankedResetPreparation,
            ownership,
            "cancel cannot release an in-flight redemption",
        );
        await monitor._refreshBankedResetsForAutoApply();
        assert.deepEqual(redeemedIds, [selected.id]);
        if (failRedemption) consumed.reject(new Error("redemption failed"));
        else consumed.resolve();
        await redemption;
        assert.equal(monitor._bankedResetPreparation, null);
        assert.equal(monitor.state.redeemingBankedReset, false);
        assert.equal(
            await monitor.prepareBankedReset(selected.id),
            expiring,
            "ownership is released after success or failure",
        );
    });
}

for (const scenario of ["active", "usage pending", "disabled"]) {
    test(`credentials-path replacement recovers usage and inventory after redemption: ${scenario}`, async (t) => {
        const disableBeforeSettlement = scenario === "disabled";
        const pendingUsage = scenario === "usage pending" ? Promise.withResolvers() : null;
        const account = { ...credentials, accountFingerprint: "verified-account" };
        watchCredentials(t, () => account, "new");
        const bankedResetConsumes = new Map();
        const first = new CodexMonitor(monitorSettings(), () => {}, "old", undefined, {
            bankedResetConsumes,
        });
        const next = new CodexMonitor(monitorSettings(), () => {}, "new", undefined, {
            bankedResetConsumes,
        });
        const changes = [];
        next.onChange = (state) => changes.push(state);
        t.after(() => {
            first.stop();
            next.stop();
        });
        const consumed = Promise.withResolvers();
        let settled = false;
        let postSettlementCalls = 0;
        const usageReads = [];
        api.usage = () => {
            usageReads.push(settled);
            if (!settled && pendingUsage) return pendingUsage.promise;
            return { quotas: [notificationQuota(settled ? 0 : 100)], bankedResetCount: 2 };
        };
        api.list = ({ credentialsPath }) => {
            if (credentialsPath === "old" || !settled) return inventory;
            if (++postSettlementCalls === 1) throw new Error("Temporary inventory failure");
            return emptyInventory;
        };
        const entered = Promise.withResolvers();
        api.redeem = () => {
            entered.resolve();
            return consumed.promise;
        };

        assert.equal(await first.prepareBankedReset(selected.id), selected);
        const redemption = first.redeemBankedReset(selected.id);
        await entered.promise;
        first.stop({ replacing: true });
        next.start();
        await next.refreshOnMenuOpen();
        await flushRefreshes();
        assert.deepEqual(usageReads, [false]);
        if (!pendingUsage) assert.equal(next.state.snapshot.quotas[0].usedPercent, 100);
        const assertHiddenInventory = (state) => {
            assert.equal(state.bankedResetCount, null);
            assert.equal(state.bankedResetSnapshot, null);
        };
        assertHiddenInventory(next.state);
        if (pendingUsage) assert.deepEqual(changes, [], "no publication until usage returns");
        else assert.ok(changes.length > 0, "completed usage publishes a change");
        changes.forEach(assertHiddenInventory);

        const changeCount = changes.length;
        if (disableBeforeSettlement) {
            next.stop();
            for (const { pending } of bankedResetConsumes.values()) {
                for (const cancellable of pending) cancellable.cancel();
            }
            bankedResetConsumes.clear();
        }
        settled = true;
        consumed.resolve();
        await redemption;
        await flushRefreshes();
        if (pendingUsage) {
            assert.deepEqual(usageReads, [false], "wait for pre-settlement usage to finish");
            const beforeOldResult = changes.length;
            pendingUsage.resolve({ quotas: [notificationQuota(100)], bankedResetCount: 2 });
            await flushRefreshes();
            assert.ok(changes.length > beforeOldResult, "fresh usage triggers publication");
            assert.equal(
                changes
                    .slice(beforeOldResult)
                    .some((state) => state.snapshot?.quotas[0].usedPercent === 100),
                false,
                "the retired consume prevents late publication of pre-settlement usage",
            );
        }
        assert.deepEqual(usageReads, disableBeforeSettlement ? [false] : [false, true]);
        if (disableBeforeSettlement) {
            assert.equal(changes.length, changeCount);
            assert.equal(postSettlementCalls, 0);
            return;
        }
        assert.equal(next.state.snapshot.quotas[0].usedPercent, 0);
        assert.equal(
            postSettlementCalls,
            1,
            "settlement refreshes the replacement without a menu event",
        );
        assert.ok(changes.at(-1).bankedResetError);
        assert.equal(changes.at(-1).bankedResetCount, null);
        assert.equal(
            await next.refreshOnMenuOpen(),
            emptyInventory,
            "retry bypasses popup cooldown",
        );
        assert.equal(changes.at(-1).bankedResetSnapshot, emptyInventory);
        assert.equal(changes.at(-1).bankedResetCount, 0);
    });
}

test("verified dispatch immediately publishes hidden inventory", async (t) => {
    const { monitor, changes } = fixture();
    const account = { ...credentials, accountFingerprint: "verified" };
    api.readCredentials = () => account;
    t.after(() => delete api.readCredentials);
    monitor._setAccount(account);
    const entered = Promise.withResolvers();
    const consumed = Promise.withResolvers();
    api.list = async () => inventory;
    api.redeem = () => {
        entered.resolve();
        return consumed.promise;
    };
    assert.equal(await monitor.prepareBankedReset(selected.id), selected);
    const redemption = monitor.redeemBankedReset(selected.id);
    await entered.promise;
    try {
        assert.equal(changes.at(-1).redeemingBankedReset, true);
        assert.equal(changes.at(-1).bankedResetSnapshot, null);
        assert.equal(changes.at(-1).bankedResetCount, null);
    } finally {
        monitor.stop();
        consumed.resolve();
        await redemption;
    }
});

test("redemption waits out older inventory requests and fetches post-redemption inventory", async () => {
    const consumed = Promise.withResolvers();
    const { monitor } = fixture((message) => {
        if (message === "Banked Codex reset redeemed.") consumed.resolve();
    });
    const oldResponse = Promise.withResolvers();
    const after = { credits: [{ ...selected, status: "redeemed" }] };
    let calls = 0;
    let redeemedId;
    const entered = Promise.withResolvers();
    api.list = () => {
        if (++calls !== 1) return Promise.resolve(after);
        entered.resolve();
        return oldResponse.promise;
    };
    api.redeem = async (id) => {
        redeemedId = id;
    };
    const refresh = monitor.refreshBankedResets();
    await entered.promise;
    const redeem = confirmManualReset(monitor, selected.id);
    await consumed.promise;
    await flushRefreshes();
    assert.equal(monitor.state.redeemingBankedReset, true);
    assert.equal(calls, 1, "post-redemption fetch waits for the older request to finish");
    oldResponse.resolve(inventory);
    await Promise.all([refresh, redeem]);
    assert.equal(redeemedId, selected.id);
    assert.equal(calls, 2);
    assert.equal(monitor.state.bankedResetSnapshot, after);
    assert.equal(monitor.state.redeemingBankedReset, false);
});

test("background auto-redemption selects the earliest eligible reset and refreshes inventory", async (t) => {
    const { monitor, notifications } = fixture();
    monitor._autoApplyBankedReset = true;
    const now = 1_800_000_000_000;
    t.mock.method(Date, "now", () => now);
    const expired = { ...earlier, id: "expired", expires_at: new Date(now - 1).toISOString() };
    const later = { ...selected, expires_at: new Date(now + 45 * 60_000).toISOString() };
    const soon = { ...earlier, expires_at: new Date(now + 30 * 60_000).toISOString() };
    const after = { credits: [later, { ...soon, status: "redeemed" }] };
    let calls = 0;
    let redeemedId;
    api.list = async () => (++calls === 1 ? { credits: [expired, later, soon] } : after);
    api.redeem = async (id) => {
        redeemedId = id;
    };
    await monitor._refreshBankedResetsForAutoApply();
    assert.equal(redeemedId, soon.id);
    assert.equal(calls, 2);
    assert.equal(monitor.state.bankedResetSnapshot, after);
    assert.equal(notifications[0], "Expiring banked Codex reset redeemed automatically.");
    await monitor.refreshOnMenuOpen();
    assert.equal(calls, 2, "automatic post-redemption refresh establishes popup cooldown");
});

test("stop cancels shared inventory and suppresses late state changes and notifications", async () => {
    const { monitor, changes, notifications } = fixture();
    const { response, requested } = gateInventory();
    const prepare = monitor.prepareBankedReset(selected.id);
    const { cancellable } = await requested;
    monitor.stop();
    const changeCount = changes.length;
    assert.equal(cancellable.cancelled, true);
    response.resolve(inventory);
    assert.equal(await prepare, null);
    assert.equal(monitor.state.bankedResetSnapshot, null);
    assert.equal(changes.length, changeCount);
    assert.deepEqual(notifications, []);
    assert.equal(await monitor.refreshBankedResets(), null);
});
