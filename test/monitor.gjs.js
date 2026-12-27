import Gio from "gi://Gio";
import GLib from "gi://GLib";

import { CodexMonitor } from "../src/background/monitor.js";

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(`${message}: expected ${expected}, got ${actual}`);
    }
}

function assertDeepEqual(actual, expected, message) {
    assertEqual(JSON.stringify(actual), JSON.stringify(expected), message);
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

function pauseStage() {
    const entered = deferred();
    const result = deferred();
    return {
        entered,
        result,
        wait(input) {
            entered.resolve(input);
            return result.promise;
        },
    };
}

const workflows = [
    {
        name: "live refresh",
        run: (monitor) => monitor._refreshUsageOnce(),
        sourceEvents: ["refresh"],
        alerts: true,
    },
    {
        name: "startup cache",
        run: (monitor) => monitor._loadCachedSnapshot(),
        sourceEvents: ["cache"],
        alerts: false,
    },
    {
        name: "failure cache",
        run: (monitor) => monitor._refreshUsageOnce(),
        sourceEvents: ["refresh", "cache"],
        alerts: false,
    },
];

function createFixture(workflow) {
    const credentials = { accessToken: "test-token", accountId: "test-account" };
    const snapshot = {
        bankedResetCount: 2,
        quotas: [{ id: "session", label: "Session", usedPercent: 100 }],
    };
    const alertStates = new Map();
    const history = [{ timestamp: "history" }];
    const prediction = {
        quotas: {
            session: { estimatedLimitAt: 1_700_014_400, trend: "unsafe" },
            weekly: { estimatedLimitAt: null, trend: "safe" },
            "window-3600": { estimatedLimitAt: null, trend: "unknown" },
        },
    };
    const events = [];
    const changes = [];
    const notifications = [];
    const source = pauseStage();
    const historyLoad = pauseStage();
    const predictionLoad = pauseStage();

    // Skip construction so no real settings, timers, network, or storage are used.
    const monitor = Object.assign(Object.create(CodexMonitor.prototype), {
        _lifecycleCancellable: new Gio.Cancellable(),
        _accountCredentials: credentials,
        _usageResetGeneration: 0,
        _accountGeneration: 0,
        _usageNotifications: true,
        _usageNotificationThreshold: 10,
        _usageNotificationState: { baselineObserved: true, states: alertStates },
        _usageNotificationStates: alertStates,
        _bankedResetConsumes: new Map(),
        _unverifiedBankedResetConsumes: new Map(),
        async _readAccount(cancellable) {
            cancellable?.set_error_if_cancelled();
            return credentials;
        },
        _snapshot: null,
        _prediction: { quotas: {} },
        _history: [],
        _errorMessage: null,
        _cachedFailureMessage: null,
        _notify: (message) => notifications.push(message),
        onChange: (state) => {
            events.push("change");
            changes.push(state);
        },
        _usageService: {
            async refresh() {
                events.push("refresh");
                if (workflow.name === "failure cache") throw new Error("refresh failed");
                return source.wait();
            },
            async readCachedSnapshot() {
                events.push("cache");
                return source.wait();
            },
            async readHistory() {
                events.push("history");
                return historyLoad.wait();
            },
            async predict(input) {
                events.push("predict");
                return predictionLoad.wait(input);
            },
        },
    });
    return {
        monitor,
        snapshot,
        history,
        prediction,
        events,
        changes,
        notifications,
        source,
        historyLoad,
        predictionLoad,
    };
}

async function testPredictionWorkflow(workflow, rejectPrediction) {
    const fixture = createFixture(workflow);
    const { monitor, events, changes } = fixture;
    const pending = workflow.run(monitor);
    await fixture.source.entered.promise;
    fixture.source.result.resolve(fixture.snapshot);
    await fixture.historyLoad.entered.promise;
    assertEqual(monitor.state.snapshot, fixture.snapshot, "snapshot assigned before history");
    assertDeepEqual(events, [...workflow.sourceEvents, "history"], "prediction awaits history");
    assertEqual(changes.length, 0, "no change while history is pending");

    fixture.historyLoad.result.resolve(fixture.history);
    const input = await fixture.predictionLoad.entered.promise;
    assertEqual(input, fixture.snapshot, "prediction receives this workflow's snapshot");
    assertEqual(monitor.state.history, fixture.history, "history loaded before prediction");
    assertEqual(changes.length, 0, "no change while prediction is pending");
    if (rejectPrediction) fixture.predictionLoad.result.reject(new Error("prediction failed"));
    else fixture.predictionLoad.result.resolve(fixture.prediction);
    await pending;

    assertEqual(
        monitor.state.prediction,
        rejectPrediction ? null : fixture.prediction,
        "prediction is assigned or cleared on failure",
    );
    assertDeepEqual(
        events,
        [...workflow.sourceEvents, "history", "predict", "change"],
        "one change follows prediction completion",
    );
    assertEqual(changes[0].prediction, monitor.state.prediction, "change includes prediction");
    assertEqual(monitor.state.errorMessage, null, "prediction failure is not a refresh error");
    if (workflow.name === "failure cache") {
        assertEqual(
            monitor.state.cachedFailureMessage,
            "Codex usage refresh failed. Try again later.",
            "failed refresh retains its cached failure message",
        );
    } else {
        assertEqual(monitor.state.cachedFailureMessage, null, "no cached failure on success");
    }
    assertDeepEqual(
        fixture.notifications,
        workflow.alerts ? ["Session usage window exhausted."] : [],
        "only live usage alerts, even if prediction fails",
    );
}

async function testSupersededPrediction(workflow) {
    const fixture = createFixture(workflow);
    const { monitor } = fixture;
    const pending = workflow.run(monitor);
    await fixture.source.entered.promise;
    fixture.source.result.resolve(fixture.snapshot);
    await fixture.historyLoad.entered.promise;
    fixture.historyLoad.result.resolve(fixture.history);
    assertEqual(
        await fixture.predictionLoad.entered.promise,
        fixture.snapshot,
        "predict the owned snapshot",
    );
    const replacement = { bankedResetCount: 3 };
    const prediction = { quotas: {} };
    monitor._snapshot = replacement;
    monitor._prediction = prediction;
    monitor._errorMessage = "Newer error";
    fixture.predictionLoad.result.resolve(fixture.prediction);
    await pending;
    assertEqual(monitor.state.snapshot, replacement, "retain the replacement snapshot");
    assertEqual(monitor.state.prediction, prediction, "discard the superseded prediction");
    assertEqual(fixture.notifications.length, 0, "discard the superseded alerts");
    assertEqual(monitor.state.errorMessage, "Newer error", "retain the replacement error");
    assertEqual(fixture.changes.length, 0, "superseded data emits no change");
}

async function testStoppedDuringSource(workflow) {
    const fixture = createFixture(workflow);
    const pending = workflow.run(fixture.monitor);
    await fixture.source.entered.promise;
    fixture.monitor._lifecycleCancellable.cancel();
    fixture.source.result.resolve(fixture.snapshot);
    await pending;
    assertDeepEqual(fixture.events, workflow.sourceEvents, "stop skips history and prediction");
    assertEqual(fixture.monitor.state.snapshot, null, "stop prevents snapshot assignment");
    assertEqual(fixture.changes.length, 0, "stop suppresses change");
    assertDeepEqual(fixture.notifications, [], "stop suppresses alerts");
}

async function testStoppedDuringLoading(workflow, stage) {
    const fixture = createFixture(workflow);
    const pending = workflow.run(fixture.monitor);
    await fixture.source.entered.promise;
    fixture.source.result.resolve(fixture.snapshot);
    await fixture.historyLoad.entered.promise;
    if (stage === "history") {
        fixture.monitor._lifecycleCancellable.cancel();
        fixture.historyLoad.result.resolve(fixture.history);
    } else {
        fixture.historyLoad.result.resolve(fixture.history);
        await fixture.predictionLoad.entered.promise;
        fixture.monitor._lifecycleCancellable.cancel();
        fixture.predictionLoad.result.resolve(fixture.prediction);
    }
    await pending;
    assertDeepEqual(
        fixture.events,
        [...workflow.sourceEvents, "history", ...(stage === "prediction" ? ["predict"] : [])],
        "stop prevents follow-up loading and suppresses change",
    );
    assertDeepEqual(fixture.monitor.state.prediction, { quotas: {} }, "stop preserves prediction");
    assertDeepEqual(fixture.notifications, [], "stop sends no notifications");
}

function testAccountReplacementWithdrawsAlertsBeforePublishing() {
    const { monitor, snapshot } = createFixture(workflows[0]);
    const first = { accessToken: "old", accountFingerprint: "account-a" };
    monitor._accountCredentials = first;
    monitor._snapshot = snapshot;
    monitor._usageNotificationState = { identity: "account:account-a", states: new Map() };
    monitor._usageNotificationStates = monitor._usageNotificationState.states;
    const events = [];
    monitor._withdrawUsageAlerts = () => events.push("withdraw alerts");
    monitor.onChange = (state) => {
        assertEqual(state.snapshot, null, "replaced account usage is no longer visible");
        events.push("change");
    };

    monitor._setAccount({ ...first, accessToken: "rotated" });
    assertDeepEqual(events, [], "token rotation does not withdraw alerts");
    const second = { accessToken: "new", accountFingerprint: "account-b" };
    monitor._setAccount(second);
    assertDeepEqual(events, ["withdraw alerts", "change"], "withdraw before publishing");
    assertEqual(
        monitor._usageNotificationState.identity,
        "account:account-b",
        "retain the new identity",
    );

    monitor._usageNotificationStates.set("session", { exhausted: true });
    monitor._setAccount(null);
    assertEqual(monitor._usageNotificationStates.size, 0, "missing credentials clear alerts");
    assertEqual(monitor._usageNotificationState.identity, null, "clear the retained identity");
    assertDeepEqual(
        events,
        ["withdraw alerts", "change", "withdraw alerts", "change"],
        "missing credentials withdraw before publishing",
    );
    monitor._setAccount(null);
    assertEqual(events.length, 4, "repeated missing credentials do not invalidate again");
    monitor._errorMessage = "Sign in required";
    monitor._setAccount(second);
    assertEqual(monitor.state.errorMessage, null, "valid credentials clear the sign-in error");
    assertEqual(events.length, 5, "recovery publishes without withdrawing alerts again");
}

async function testBackgroundSourceLifecycle() {
    const settings = {
        connect() {},
        disconnect() {},
        get_boolean: (key) => key === "auto-apply-banked-reset",
        get_string: () => "",
        get_uint: () => 1,
        get_value: () => ({ deep_unpack: () => ({}) }),
    };
    const directory = Gio.File.new_for_path(GLib.dir_make_tmp("codex-meter-monitor-XXXXXX"));
    const auth = directory.get_child("auth.json");
    GLib.file_set_contents(auth.get_path(), "{}");
    const monitor = new CodexMonitor(settings, () => {}, auth.get_path());
    const cache = deferred();
    monitor._loadCachedSnapshot = () => cache.promise;
    monitor._refreshInBackground = async () => {};
    const context = GLib.MainContext.default();
    try {
        monitor.start();
        const watcher = monitor._credentialsMonitor;
        assertEqual(Boolean(watcher), true, "temporary credentials file is watched");
        const expirySource = monitor._backgroundTimeoutId;
        assertEqual(
            Boolean(context.find_source_by_id(expirySource)),
            true,
            "expiry source is armed",
        );

        cache.resolve();
        await cache.promise;
        const sharedSource = monitor._backgroundTimeoutId;
        assertEqual(
            Boolean(context.find_source_by_id(sharedSource)),
            true,
            "shared source is armed",
        );
        assertEqual(context.find_source_by_id(expirySource), null, "the previous source is gone");
        monitor.stop();
        assertEqual(watcher.is_cancelled(), true, "stop cancels the credentials watcher");
        assertEqual(
            context.find_source_by_id(sharedSource),
            null,
            "stop removes the shared source",
        );
    } finally {
        monitor.stop();
        auth.delete(null);
        directory.delete(null);
    }
}

testAccountReplacementWithdrawsAlertsBeforePublishing();
await testBackgroundSourceLifecycle();

for (const workflow of workflows) {
    await testPredictionWorkflow(workflow, false);
    await testPredictionWorkflow(workflow, true);
    await testSupersededPrediction(workflow);
    await testStoppedDuringSource(workflow);
    await testStoppedDuringLoading(workflow, "history");
    await testStoppedDuringLoading(workflow, "prediction");
    console.log(`Passed monitor prediction tests: ${workflow.name}`);
}
