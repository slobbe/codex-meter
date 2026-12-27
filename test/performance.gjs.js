import GLib from "gi://GLib";

import { UsagePredictor } from "../src/codex/usage/prediction.js";
import { createActivityGridViewModel } from "../src/panel/activity-grid-model.js";

// Synthetic data only. Run with: gjs -m test/performance.gjs.js
const now = new Date(2026, 10, 22, 14).getTime() / 1000;
const week = 7 * 24 * 60 * 60;
const history = Array.from({ length: 25_000 }, (_, index) => {
    const timestamp = now - (25_000 - index) * 100;
    return {
        timestamp: new Date(timestamp * 1000).toISOString(),
        quotas: [
            { id: "session", usedPercent: (index % 180) / 2 },
            { id: "weekly", usedPercent: (index % 6048) / 64 },
        ],
    };
});
const snapshot = {
    fetchedAt: now,
    quotas: [
        {
            id: "session",
            usedPercent: 80,
            limitWindowSeconds: 18_000,
            resetAfterSeconds: 9_000,
            resetAt: now + 9_000,
        },
        {
            id: "weekly",
            usedPercent: 70,
            limitWindowSeconds: week,
            resetAfterSeconds: week / 2,
            resetAt: now + week / 2,
        },
    ],
};

function measure(label, operation) {
    const expected = JSON.stringify(operation());
    for (let index = 0; index < 5; index++) operation();
    const timings = [];
    for (let index = 0; index < 21; index++) {
        const start = GLib.get_monotonic_time();
        const result = operation();
        timings.push((GLib.get_monotonic_time() - start) / 1000);
        if (JSON.stringify(result) !== expected) throw new Error(`${label}: unstable output`);
    }
    timings.sort((left, right) => left - right);
    print(`${label}: ${timings[10].toFixed(3)} ms median (21 runs)`);
    print(
        `${label} output: ${GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, expected, -1)}`,
    );
}

const activityGrid = () => createActivityGridViewModel(snapshot, history, now);
const grid = activityGrid();
if (
    !grid.visible ||
    grid.days.length !== 28 ||
    !grid.days.some(({ cells }) => cells.some((cell) => ["low", "medium", "high"].includes(cell)))
) {
    throw new Error("Expected 28 days with measured activity");
}
measure("Activity grid (25,000 rows)", activityGrid);

function liveEwma() {
    const predictor = new UsagePredictor();
    const session = snapshot.quotas[0];
    for (const [offset, usedPercent] of [
        [1800, 50],
        [900, 60],
    ]) {
        predictor.update({
            fetchedAt: now - offset,
            quotas: [
                {
                    ...session,
                    usedPercent,
                    resetAfterSeconds: session.resetAfterSeconds + offset,
                },
            ],
        });
    }
    return predictor.update({ fetchedAt: now, quotas: [session] });
}

// A 900-second half-life gives equal weight to gains of 10 and 20 points per poll.
const forecast = liveEwma().quotas.session;
const expectedLimit = now + 1200;
if (
    forecast?.trend !== "unsafe" ||
    !Number.isFinite(forecast.estimatedLimitAt) ||
    Math.abs(forecast.estimatedLimitAt - expectedLimit) > 0.001
) {
    throw new Error(`Unexpected EWMA forecast: ${JSON.stringify(forecast)}`);
}
measure("Live EWMA (three polls)", liveEwma);
