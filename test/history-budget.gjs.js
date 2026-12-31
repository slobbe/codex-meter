import Gio from "gi://Gio";
import GLib from "gi://GLib";
import { removeTree, writeCredentials } from "./storage-fixture.gjs.js";

// Run separately from the full-window tests: GJS 1.80 can block an async read
// callback during GC when both large fixtures share a process.
const directory = GLib.dir_make_tmp("codex-meter-history-budget-XXXXXX");
const getStateDir = GLib.get_user_state_dir;
GLib.get_user_state_dir = () => directory;
try {
    const { STATE_DIR } = await import("../src/io/paths.js");
    const { UsageService } = await import("../src/codex/usage/service.js");
    const { readFile, writeFile } = await import("../src/io/files.js");
    const path = `${directory}/auth.json`;
    const alias = `${directory}/./auth.json`;
    const { accountFingerprint } = await writeCredentials(path, "budget-account");
    function historyPath(key) {
        const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, key, -1);
        return GLib.build_filenamev([
            STATE_DIR,
            "codex",
            hash,
            accountFingerprint,
            "usage-history.jsonl",
        ]);
    }
    const source = historyPath(alias);
    const destination = historyPath(path);
    const timestamp = new Date().toISOString();
    const sample = (usedPercent) =>
        JSON.stringify({ timestamp, quotas: [{ id: "weekly", usedPercent }] }) + "\n";
    const previous = sample(10) + sample(10) + sample(42);
    const current = sample(60);
    // Each file fits on its own, but the pair exceeds the 16 MiB recovery budget.
    const padding = (" ".repeat(65535) + "\n").repeat(128);
    await writeFile(source, previous + padding);
    await writeFile(destination, current + padding);
    const service = new UsageService(alias);
    const usage = async () =>
        [...(await service.readHistory())].map((row) => row.quotas[0].usedPercent).join();
    if ((await usage()) !== "60") throw new Error("Over-budget merge must serve canonical history");
    if ((await readFile(destination)) !== current + padding)
        throw new Error("Over-budget merge changed the destination");
    if ((await readFile(source)) !== previous + padding)
        throw new Error("Over-budget merge changed the source");
    await writeFile(source, previous);
    await writeFile(destination, current);
    if ((await usage()) !== "10,42,60")
        throw new Error("Recovery must retry after inputs fit the budget");
    print("ok - over-budget recovery preserves both histories and retries");
} finally {
    GLib.get_user_state_dir = getStateDir;
    removeTree(Gio.File.new_for_path(directory));
}
