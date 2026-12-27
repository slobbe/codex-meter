import assert from "node:assert/strict";
import test from "node:test";
import { UsagePredictor, currentPrediction } from "../src/codex/usage/prediction.js";
import { toUsageSnapshot } from "../src/codex/usage/response.js";

const start = 1_700_000_000;
const reset = start + 18_000;
const unknown = { estimatedLimitAt: null, trend: "unknown" };
const safe = { estimatedLimitAt: null, trend: "safe" };

function snapshot(seconds, usedPercent, overrides = {}) {
    return {
        fetchedAt: start + seconds,
        quotas: [
            {
                id: "session",
                usedPercent,
                limitWindowSeconds: 18_000,
                resetAt: reset,
                resetAfterSeconds: 18_000 - seconds,
                ...overrides,
            },
        ],
    };
}

function observations() {
    const predictor = new UsagePredictor();
    return (...args) => predictor.update(snapshot(...args)).quotas.session;
}

function expectTime(result, seconds) {
    assert.equal(result.trend, "unsafe");
    assert.ok(Math.abs(result.estimatedLimitAt - (start + seconds)) < 1e-6);
}

test("requires ten minutes and uses the first measured rate, not the window average", () => {
    const poll = observations();
    assert.deepEqual(poll(0, 40), unknown);
    assert.deepEqual(poll(300, 45), unknown);
    expectTime(poll(600, 50), 3600);
    expectTime(poll(1134, 58.9), 3600);
});

test("changing intensity has time-dependent weight at irregular intervals", () => {
    const poll = observations();
    poll(0, 10);
    expectTime(poll(600, 20), 5400);
    const faster = (10 / 600 + 30 / 900) / 2;
    expectTime(poll(1500, 50), 1500 + 50 / faster);
    const weight = 2 ** (-370 / 900);
    const slower = weight * faster + (1 - weight) * (2 / 370);
    expectTime(poll(1870, 52), 1870 + 48 / slower);
});

test("flat readings halve the rate every 15 minutes until quota lasts through reset", () => {
    const poll = observations();
    poll(0, 0);
    expectTime(poll(600, 20), 3000);
    expectTime(poll(1500, 20), 6300);
    expectTime(poll(2400, 20), 12000);
    assert.deepEqual(poll(3300, 20), safe);
    assert.deepEqual(poll(5100, 20), safe);
});

test("a quantised one-point step after a plateau does not become the full rate", () => {
    const poll = observations();
    poll(0, 95);
    assert.deepEqual(poll(600, 95), safe);
    const rate = 1 - 2 ** (-1 / 900);
    expectTime(poll(601, 96), 601 + 4 / rate);
    expectTime(poll(1501, 96), 1501 + 8 / rate);
});

test("keeps reordered equal-duration windows separate and resets only the changed window", () => {
    const predictor = new UsagePredictor();
    function poll(seconds, resetShift) {
        const window = {
            limit_window_seconds: 18_000,
            reset_after_seconds: 18_000 - seconds,
            reset_at: reset,
        };
        const alpha = { ...window, used_percent: 10 + seconds / 60, reset_at: reset + resetShift };
        const beta = { ...window, used_percent: 35 };
        const windows = seconds
            ? { beta_window: beta, alpha_window: alpha }
            : { alpha_window: alpha, beta_window: beta };
        const reading = toUsageSnapshot({
            plan_type: "pro",
            rate_limit: { limit_reached: false, ...windows },
        });
        reading.fetchedAt = start + seconds;
        return predictor.update(reading).quotas;
    }
    poll(0, 0);
    expectTime(poll(600, 1)["session-alpha_window"], 5400);
    const changed = poll(1200, 1200);
    assert.deepEqual(changed["session-alpha_window"], unknown);
    assert.deepEqual(changed["session-beta_window"], safe);
    expectTime(poll(1800, 1200)["session-alpha_window"], 5400);
});

test("a decrease or a gap longer than 45 minutes requires new observations", () => {
    const poll = observations();
    poll(0, 25);
    expectTime(poll(600, 35), 4500);
    assert.deepEqual(poll(700, 34), unknown);
    assert.deepEqual(poll(1299, 34), unknown);
    assert.deepEqual(poll(1300, 34), safe);
    assert.deepEqual(poll(4000, 34), safe);
    assert.deepEqual(poll(6701, 45), unknown);
    expectTime(poll(7301, 55), 10001);
});

test("missing, invalid, duplicate, and out-of-order readings do not change the baseline", () => {
    const predictor = new UsagePredictor();
    const poll = (...args) => predictor.update(snapshot(...args)).quotas.session;
    poll(0, 20);
    expectTime(poll(600, 30), 4800);
    assert.deepEqual(predictor.update({ fetchedAt: start + 700, quotas: [] }), { quotas: {} });
    for (const value of [NaN, Infinity, undefined, null, -1, 101])
        assert.deepEqual(poll(800, value), unknown);
    for (const time of [NaN, Infinity, -1, 600]) assert.deepEqual(poll(time, 98), unknown);
    for (const invalid of [
        { resetAt: start },
        { resetAt: Infinity },
        { resetAfterSeconds: 0 },
        { limitWindowSeconds: null },
    ])
        assert.deepEqual(poll(900, 90, invalid), unknown);
    expectTime(poll(1200, 40), 4800);
});

test("reports exhaustion when usage reaches 100 in the same second", () => {
    const poll = observations();
    assert.deepEqual(poll(0, 99), unknown);
    const exhausted = { trend: "limit reached", estimatedLimitAt: null };
    assert.deepEqual(poll(0, 100), exhausted);
    assert.deepEqual(poll(0, 100), exhausted);
});

test("same-second exhaustion does not replace the timed forecast baseline", () => {
    const poll = observations();
    poll(0, 20);
    expectTime(poll(600, 30), 4800);
    assert.deepEqual(poll(600, 100), { trend: "limit reached", estimatedLimitAt: null });
    expectTime(poll(1200, 40), 4800);
});

test("rejects an exhausted reading with a negative UNIX timestamp", () => {
    assert.deepEqual(
        observations()(-start - 1, 100, { resetAt: 600, resetAfterSeconds: 601 }),
        unknown,
    );
});

test("reports exhaustion immediately, and considers exhaustion at or after reset safe", () => {
    assert.deepEqual(observations()(0, 100), { trend: "limit reached", estimatedLimitAt: null });
    for (const resetAt of [start + 5999, start + 6000, start + 6001]) {
        const poll = observations();
        poll(0, 0, { resetAt });
        const result = poll(600, 10, { resetAt });
        if (resetAt > start + 6000) expectTime(result, 6000);
        else assert.deepEqual(result, safe);
    }
});

function row(seconds, usedPercent, resetAt = reset) {
    return {
        timestamp: new Date((start + seconds) * 1000).toISOString(),
        quotas: [{ id: "session", usedPercent, resetAt }],
    };
}

test("replays retained readings once and continues smoothing from the cached timestamp", () => {
    const predictor = new UsagePredictor();
    const current = snapshot(1500, 40);
    predictor.restore(
        current,
        [row(-1, 0), row(0, 10, reset - 1), row(600, 20, reset + 1), row(1500, 99), row(1600, 100)],
        1,
    );
    const rate = (10 / 600 + 20 / 900) / 2;
    expectTime(predictor.update(current).quotas.session, 1500 + 60 / rate);
    expectTime(predictor.update(current).quotas.session, 1500 + 60 / rate);
    expectTime(predictor.update(snapshot(2400, 40)).quotas.session, 2400 + 120 / rate);
});

test("history cannot bridge a reset, missing metadata, decrease, or interruption", () => {
    for (const rows of [
        [row(1000, 0, reset + 2)],
        [row(1000, 0, null)],
        [row(1000, 0, NaN)],
        [row(0, 50), row(2700, 20)],
        [row(0, 0), row(2701, 15)],
        [row(0, 0), { ...row(2000, 5), quotas: [{ id: "other", usedPercent: 5, resetAt: reset }] }],
    ]) {
        const predictor = new UsagePredictor();
        const current = snapshot(3000, 30);
        predictor.restore(current, rows);
        assert.deepEqual(predictor.update(current).quotas.session, unknown);
    }
});

test("excludes samples outside the current window even with a matching reset", () => {
    const predictor = new UsagePredictor();
    const current = snapshot(600, 20);
    predictor.restore(current, [row(-10, 0)]);
    assert.deepEqual(predictor.update(current).quotas.session, unknown);
});

const hour = 3600;
const day = 24 * hour;

function windowQuota(duration, seconds) {
    return {
        limitWindowSeconds: duration,
        resetAt: start + duration,
        resetAfterSeconds: duration - seconds,
    };
}

for (const [duration, warmUp, halfLife, maxGap] of [
    [hour, 600, 300, 2700],
    [5 * hour, 600, 900, 2700],
    [day, 2880, 4320, 12960],
    [7 * day, hour, 30240, day],
    [30 * day, hour, day, day],
]) {
    test(`scales warm-up, smoothing and gap limits for a ${duration / hour}-hour window`, () => {
        const poll = observations();
        const quota = (seconds) => windowQuota(duration, seconds);
        poll(0, 50, quota(0));
        assert.deepEqual(poll(warmUp - 1, 50, quota(warmUp - 1)), unknown);
        assert.deepEqual(poll(warmUp, 50, quota(warmUp)), safe);

        const active = observations();
        active(0, 50, quota(0));
        expectTime(active(warmUp, 75, quota(warmUp)), 2 * warmUp);
        const later = warmUp + halfLife;
        expectTime(active(later, 75, quota(later)), later + 2 * warmUp);

        for (const gap of [maxGap, maxGap + 1]) {
            const idle = observations();
            idle(0, 0, quota(0));
            assert.deepEqual(idle(gap, 0, quota(gap)), gap === maxGap ? safe : unknown);
        }
    });
}

function bothWindows(seconds, usedPercent) {
    const reading = snapshot(seconds, usedPercent);
    reading.quotas.push({ id: "weekly", usedPercent, ...windowQuota(7 * day, seconds) });
    return reading;
}

test("a one-hour gap expires only the 5-hour forecast in the cache, live polling and replay", () => {
    const predictor = new UsagePredictor();
    const initial = bothWindows(0, 10);
    const reading = bothWindows(hour, 10);
    predictor.update(initial);
    const result = predictor.update(reading);
    assert.deepEqual(result.quotas, { session: unknown, weekly: safe });
    const warmed = bothWindows(hour + 600, 10);
    const forecast = predictor.update(warmed);
    assert.deepEqual(forecast.quotas, { session: safe, weekly: safe });
    assert.deepEqual(currentPrediction(warmed, forecast, warmed.fetchedAt + hour), {
        quotas: { weekly: safe },
    });
    assert.equal(currentPrediction(warmed, forecast, warmed.fetchedAt + day + 1), null);

    const restored = new UsagePredictor();
    restored.restore(reading, [
        { timestamp: new Date(start * 1000).toISOString(), quotas: initial.quotas },
    ]);
    assert.deepEqual(restored.update(reading), result);
});

test("a new session does not discard weekly history during replay", () => {
    const predictor = new UsagePredictor();
    const current = bothWindows(hour, 20);
    current.quotas[0].resetAt += hour;
    predictor.restore(
        current,
        [0, 1800].map((seconds) => ({
            timestamp: new Date((start + seconds) * 1000).toISOString(),
            quotas: bothWindows(seconds, 10 + seconds / 360).quotas,
        })),
    );
    const result = predictor.update(current);
    assert.deepEqual(result.quotas.session, unknown);
    expectTime(result.quotas.weekly, 9 * hour);
});

test("weekly replay averages overnight consumption and starts over after more than a day", () => {
    const reading = snapshot(13 * hour, 35, windowQuota(7 * day, 13 * hour));
    const weeklyReset = start + 7 * day;
    const predictor = new UsagePredictor();
    predictor.restore(reading, [row(0, 10, weeklyReset), row(hour, 15, weeklyReset)]);
    const weight = 2 ** (-12 / 8.4);
    const rate = weight * (5 / hour) + (1 - weight) * (20 / (12 * hour));
    expectTime(predictor.update(reading).quotas.session, 13 * hour + 65 / rate);
    const later = 13 * hour + day + 1;
    assert.deepEqual(
        predictor.update(snapshot(later, 50, windowQuota(7 * day, later))).quotas.session,
        unknown,
    );
});

test("cached forecasts expire after a gap, their predicted time, or reset", () => {
    const predictor = new UsagePredictor();
    predictor.update(snapshot(0, 50));
    const reading = snapshot(600, 75);
    const forecast = predictor.update(reading);
    assert.deepEqual(currentPrediction(reading, forecast, start + 1199), forecast);
    assert.deepEqual(currentPrediction(reading, forecast, start + 1200), { quotas: {} });
    assert.equal(currentPrediction(reading, forecast, start + 3301), null);
    assert.equal(currentPrediction(reading, forecast, start), null);
    const exhausted = snapshot(17_900, 100);
    assert.deepEqual(currentPrediction(exhausted, predictor.update(exhausted), reset), {
        quotas: {},
    });
});
