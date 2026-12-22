import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/changelog.sh", import.meta.url));

function createDirectory(t) {
    const directory = mkdtempSync(join(tmpdir(), "codex-meter-release-notes-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    return directory;
}

function extractNotes(t, changelog, tag, highlights = "") {
    const directory = createDirectory(t);
    writeFileSync(join(directory, "CHANGELOG.md"), changelog);
    return spawnSync("bash", [script, "extract", tag], {
        cwd: directory,
        env: { ...process.env, RELEASE_HIGHLIGHTS: highlights },
        encoding: "utf8",
    });
}

test("prepare preserves notes and finalize dates only the current nonempty section", (t) => {
    const cwd = createDirectory(t);
    const file = join(cwd, "CHANGELOG.md");
    const run = (...args) => spawnSync("bash", [script, ...args], { cwd, encoding: "utf8" });
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "package.json"), '{"version":"1.1.0"}');
    writeFileSync(join(cwd, "src/metadata.json"), '{"version-name":"1.1.0"}');
    const previous = "## v1.0.0 (2026-01-01)\n\n- First release.\n";
    writeFileSync(file, `# Changelog\n\n${previous}`);

    assert.equal(run("prepare").status, 0);
    assert.match(run("finalize", "2026-02-01").stderr, /is empty/);
    const pending = readFileSync(file, "utf8");
    assert.equal(pending, `# Changelog\n\n## [Unreleased] v1.1.0\n\n${previous}`);
    writeFileSync(file, pending.replace(previous, `- New feature.\n\n${previous}`));
    assert.equal(run("prepare").status, 0);
    assert.equal(run("finalize", "2026-02-01").status, 0);
    assert.equal(run("finalize", "2026-02-02").status, 0);
    assert.equal(
        readFileSync(file, "utf8"),
        `# Changelog\n\n## v1.1.0 (2026-02-01)\n\n- New feature.\n\n${previous}`,
    );
});

const changelog = `# Changelog

## v0.10.2 (unreleased)

### Changed

- Latest change.

## v0.10.1 (2026-10-31)

### New

- A feature.

### Fixed

- A fix with **Markdown** and \`code\`.

## v0.10.0 (2026-10-31)

### Changed

- Older change.
`;

test("release notes contain only the matching version body and preserve Markdown", (t) => {
    const result = extractNotes(t, changelog, "v0.10.1");

    assert.equal(result.status, 0, result.stderr);
    assert.equal(
        result.stdout,
        "### New\n\n- A feature.\n\n### Fixed\n\n- A fix with **Markdown** and `code`.\n",
    );
});

test("release highlights precede the changelog and preserve literal text", (t) => {
    const highlights = "Forecasts now show **accuracy** & `usage` at 50%.";
    const result = extractNotes(t, changelog, "v0.10.2", highlights);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${highlights}\n\n### Changed\n\n- Latest change.\n`);
});

test("blank release highlights add no spacing", (t) => {
    const result = extractNotes(t, changelog, "v0.10.2", "  \t");

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "### Changed\n\n- Latest change.\n");
});

test("release notes support the latest entry marked as unreleased", (t) => {
    const result = extractNotes(t, changelog, "v0.10.2");

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "### Changed\n\n- Latest change.\n");
});

test("release notes support the last entry and Windows line endings", (t) => {
    const result = extractNotes(t, changelog.replaceAll("\n", "\r\n"), "v0.10.0");

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "### Changed\n\n- Older change.\n");
});

test("release notes fail when the version is missing rather than matching a prefix", (t) => {
    const result = extractNotes(t, "## v0.10.10 (2026-11-01)\n\n- A change.\n", "v0.10.1");

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /No changelog entry found for v0\.10\.1/);
    assert.equal(result.stdout, "");
});

test("release notes fail when the matching entry is empty", (t) => {
    const result = extractNotes(
        t,
        "## v0.10.1 (2026-10-31)\n\n## v0.10.0 (2026-10-31)\n\n- Older change.\n",
        "v0.10.1",
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Changelog entry for v0\.10\.1 is empty/);
    assert.equal(result.stdout, "");
});
