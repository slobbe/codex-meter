import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    const emptyFinalize = run("finalize", "2026-02-01");
    assert.ok(emptyFinalize.status > 0);
    assert.match(emptyFinalize.stderr, /is empty/);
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

const fencedBody = "````md\n## v8.8.8 (2026-01-02)\n```\n## Still code\n````\n\n- After code.";
const fencedChangelog = `# Changelog\n\n~~~text\n## v9.9.9 (2026-01-02)\n~~~\n\n## v1.2.3 (2026-02-01)\n\n${fencedBody}\n\n## v1.2.2 (2026-01-01)\n\n- Older.\n`;

const highlights = "Forecasts now show **accuracy** & `usage` at 50%.";
const latestNotes = "### Changed\n\n- Latest change.\n";

for (const { name, source = changelog, tag, releaseHighlights, stdout = "", stderr } of [
    {
        name: "contains only the matching version body and preserves Markdown",
        tag: "v0.10.1",
        stdout: "### New\n\n- A feature.\n\n### Fixed\n\n- A fix with **Markdown** and `code`.\n",
    },
    {
        name: "prepends literal release highlights",
        tag: "v0.10.2",
        releaseHighlights: highlights,
        stdout: `${highlights}\n\n${latestNotes}`,
    },
    {
        name: "adds no spacing for blank highlights",
        tag: "v0.10.2",
        releaseHighlights: "  \t",
        stdout: latestNotes,
    },
    { name: "supports an unreleased latest entry", tag: "v0.10.2", stdout: latestNotes },
    {
        name: "supports the last entry and Windows line endings",
        source: changelog.replaceAll("\n", "\r\n"),
        tag: "v0.10.0",
        stdout: "### Changed\n\n- Older change.\n",
    },
    {
        name: "rejects a missing version rather than matching a prefix",
        source: "## v0.10.10 (2026-11-01)\n\n- A change.\n",
        tag: "v0.10.1",
        stderr: /No changelog entry found for v0\.10\.1/,
    },
    {
        name: "rejects an empty matching entry",
        source: "## v0.10.1 (2026-10-31)\n\n## v0.10.0 (2026-10-31)\n\n- Older change.\n",
        tag: "v0.10.1",
        stderr: /Changelog entry for v0\.10\.1 is empty/,
    },
    {
        name: "preserves the whole fenced body",
        source: fencedChangelog.replaceAll("\n", "\r\n"),
        tag: "v1.2.3",
        stdout: `${fencedBody}\n`,
    },
    {
        name: "ignores fake release headings inside fences",
        source: fencedChangelog,
        tag: "v9.9.9",
        stderr: /No changelog entry found for v9\.9\.9/,
    },
]) {
    test(`release note extraction ${name}`, (t) => {
        const result = extractNotes(t, source, tag, releaseHighlights);
        if (stderr) {
            assert.notEqual(result.status, 0);
            assert.match(result.stderr, stderr);
        } else {
            assert.equal(result.status, 0, result.stderr);
        }
        assert.equal(result.stdout, stdout);
    });
}

test("release note extraction distinguishes indented literals from fences", (t) => {
    for (const indent of ["    ", "\t"]) {
        const body = `- Before code.\n\n   ~~~\n${indent}~~~\n## Still code\n   ~~~\n\n- After code.`;
        const source = `# Changelog\n\n${indent}\`\`\`\n\n## v1.2.3 (2026-02-01)\n\n${body}\n\n## v1.2.2 (2026-01-01)\n- Older.`;
        const result = extractNotes(t, source, "v1.2.3");
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, `${body}\n`);
    }
});

test("latest ignores an inherited start index", (t) => {
    const cwd = createDirectory(t);
    writeFileSync(join(cwd, "CHANGELOG.md"), changelog);
    const result = spawnSync("bash", [script, "latest"], {
        cwd,
        env: { ...process.env, start: "1" },
        encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `## v0.10.2 (unreleased)\n\n${latestNotes}\n`);
});

test("packaged release notes preserve fenced headings without including older releases", (t) => {
    const cwd = createDirectory(t);
    mkdirSync(join(cwd, "src"));
    mkdirSync(join(cwd, "scripts"));
    copyFileSync(script, join(cwd, "scripts/changelog.sh"));
    copyFileSync(new URL("../Makefile", import.meta.url), join(cwd, "Makefile"));
    writeFileSync(join(cwd, "src/metadata.json"), '{"version-name": "1.2.3"}');
    writeFileSync(join(cwd, "CHANGELOG.md"), fencedChangelog);
    writeFileSync(join(cwd, "LICENSE"), "fixture");
    const pack = spawnSync("make", ["pack", "VERSION=1.2.3", "RELEASE_NOTES_FILE="], {
        cwd,
        encoding: "utf8",
    });
    assert.equal(pack.status, 0, pack.stderr);
    const notes = spawnSync(
        "unzip",
        ["-p", join(cwd, "codex-meter@slobbe.github.io-v1.2.3.zip"), "WHATS_NEW.md"],
        { cwd, encoding: "utf8" },
    );
    assert.equal(notes.status, 0, `${pack.stdout}\n${notes.stderr}`);
    assert.equal(notes.stdout.trimEnd(), `## v1.2.3 (2026-02-01)\n\n${fencedBody}`);
});
