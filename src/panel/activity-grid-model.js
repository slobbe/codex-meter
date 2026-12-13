import { _, format, n_, N_ } from "../i18n.js";
export const ACTIVITY_GRID_DAYS = 28;

const WEEK_SECONDS = 7 * 24 * 60 * 60;
const BLOCK_HOURS = [0, 6, 12, 18];

export const ACTIVITY_CELL_LABELS = {
    future: N_("Future"),
    unknown: N_("No data"),
    empty: N_("No activity"),
    low: N_("Low activity"),
    medium: N_("Medium activity"),
    high: N_("High activity"),
};

// Allow one missed refresh at the longest configured polling interval (30 minutes).
const MAX_EMPTY_GAP_SECONDS = 60 * 60;

/** @typedef {import("../../types/index.js").UsageSnapshot} UsageSnapshot */
/** @typedef {import("../../types/index.js").HistoryEntry} HistoryEntry */
/** @typedef {"future" | "unknown" | "empty" | "low" | "medium" | "high"} ActivityCell */

/**
 * @param {UsageSnapshot | null} snapshot
 * @param {Iterable<HistoryEntry>} history
 * @param {number} nowSeconds
 * @returns {{visible: boolean, title: string, summary: string, days: {label: string, dateLabel: string, cells: ActivityCell[]}[]}}
 */
export function createActivityGridViewModel(
    snapshot,
    history = [],
    nowSeconds = Date.now() / 1000,
) {
    const title = format(
        n_("Activity over %d day", "Activity over %d days", ACTIVITY_GRID_DAYS),
        ACTIVITY_GRID_DAYS,
    );
    const hidden = { visible: false, title, summary: "", days: [] };
    const now = new Date(nowSeconds * 1000);
    if (!Number.isFinite(now.getTime())) return hidden;

    const weeklyQuota =
        snapshot?.quotas.find((quota) => quota.limitWindowSeconds === WEEK_SECONDS) ??
        snapshot?.quotas.find((quota) => quota.limitWindowSeconds == null && quota.id === "weekly");
    if (snapshot && !weeklyQuota) return hidden;

    const days = Array.from({ length: ACTIVITY_GRID_DAYS }, (_, index) => {
        const date = now.getDate() - (ACTIVITY_GRID_DAYS - 1) + index;
        /** @param {number} hour */
        const boundary = (hour) => new Date(now.getFullYear(), now.getMonth(), date, hour);
        return {
            date: boundary(0),
            blocks: BLOCK_HOURS.map((hour) => ({
                start: boundary(hour).getTime() / 1000,
                end: boundary(hour + 6).getTime() / 1000,
                value: /** @type {number | null} */ (null),
            })),
        };
    });
    const blocks = days.flatMap(({ blocks }) => blocks);
    const samples = getSamples(
        history,
        weeklyQuota?.id ?? "weekly",
        nowSeconds,
        snapshot,
        weeklyQuota,
    );
    let blockIndex = 0;
    for (let index = 1; index < samples.length; index += 1) {
        const previous = samples[index - 1];
        const current = samples[index];
        const duration = current.timestamp - previous.timestamp;
        const delta = current.usedPercent - previous.usedPercent;
        const reset =
            previous.resetAt != null &&
            ((previous.timestamp < previous.resetAt && previous.resetAt <= current.timestamp) ||
                (current.resetAt != null && Math.abs(previous.resetAt - current.resetAt) > 1));
        if (delta < 0 || reset || duration > WEEK_SECONDS) continue;
        if (delta === 0 && duration > MAX_EMPTY_GAP_SECONDS) continue;

        while (blockIndex < blocks.length && blocks[blockIndex].end <= previous.timestamp)
            blockIndex += 1;
        for (
            let overlapIndex = blockIndex;
            overlapIndex < blocks.length && blocks[overlapIndex].start < current.timestamp;
            overlapIndex += 1
        ) {
            const block = blocks[overlapIndex];
            const overlap =
                Math.min(current.timestamp, block.end) - Math.max(previous.timestamp, block.start);
            if (overlap > 0) block.value = (block.value ?? 0) + delta * (overlap / duration);
        }
    }
    if (blocks.every(({ value }) => value === null)) return hidden;

    const peak = Math.max(...blocks.map(({ value }) => value ?? 0));
    const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
    const narrowWeekday = new Intl.DateTimeFormat(undefined, { weekday: "narrow" });
    const month = new Intl.DateTimeFormat(undefined, { month: "short" });
    const gridDays = days.map(({ date, blocks }) => {
        const weekdayLabel = weekday.format(date);
        return {
            label: narrowWeekday.format(date),
            dateLabel: `${weekdayLabel}, ${date.getDate()} ${month.format(date)}`,
            cells: blocks.map(({ start, value }) => {
                if (start > nowSeconds) return "future";
                if (value === null) return "unknown";
                if (value === 0) return "empty";
                if (value <= peak / 3) return "low";
                return value <= (2 * peak) / 3 ? "medium" : "high";
            }),
        };
    });
    let active = 0;
    let empty = 0;
    let unknown = 0;
    for (const { cells } of gridDays) {
        for (const cell of cells) {
            if (cell === "unknown") unknown++;
            else if (cell === "empty") empty++;
            else if (cell !== "future") active++;
        }
    }
    return {
        visible: true,
        title,
        summary: format(
            _("6-hour blocks: %d active, %d with no activity, %d with no data."),
            active,
            empty,
            unknown,
        ),
        days: gridDays,
    };
}

/**
 * @param {Iterable<HistoryEntry>} history
 * @param {string} quotaId
 * @param {number} nowSeconds
 * @param {UsageSnapshot | null} snapshot
 * @param {UsageSnapshot["quotas"][number] | undefined} weeklyQuota
 */
function getSamples(history, quotaId, nowSeconds, snapshot, weeklyQuota) {
    /** @type {Map<number, {timestamp: number, usedPercent: number, resetAt: number | null}>} */
    const samples = new Map();
    let latest = -Infinity;

    /**
     * @param {number} timestamp
     * @param {HistoryEntry["quotas"][number] | undefined} quota
     */
    function addSample(timestamp, quota) {
        if (!Number.isFinite(timestamp) || timestamp > nowSeconds) return;
        const usedPercent = quota?.usedPercent;
        if (
            usedPercent == null ||
            !Number.isFinite(usedPercent) ||
            usedPercent < 0 ||
            usedPercent > 100
        )
            return;
        const resetAt = quota?.resetAt;
        samples.set(timestamp, {
            timestamp,
            usedPercent,
            resetAt: resetAt != null && Number.isFinite(resetAt) ? resetAt : null,
        });
        latest = Math.max(latest, timestamp);
    }

    for (const entry of history) {
        if (typeof entry?.timestamp !== "string" || !Array.isArray(entry.quotas)) continue;
        addSample(
            Date.parse(entry.timestamp) / 1000,
            entry.quotas.find((quota) => quota?.id === quotaId),
        );
    }
    // An unchanged refresh is not saved in history, but it can close the last interval.
    if (snapshot && snapshot.fetchedAt > latest) addSample(snapshot.fetchedAt, weeklyQuota);
    return [...samples.values()].sort((a, b) => a.timestamp - b.timestamp);
}
