import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

const prefsUrl = new URL("../src/prefs.js", import.meta.url).href;
const pageUrl = new URL("../src/preferences/page.js", import.meta.url).href;
const stubUrl = `data:text/javascript,${encodeURIComponent(`
    export { onWindowRemoved } from ${JSON.stringify(pageUrl)};
    export const getCodexCredentials = () => {};
    export const resolveCredentialsPath = path => path;
    export class UsageService {}
    export const changelog = { read: async () => "" };
    export const readFile = (...args) => changelog.read(...args);

    export class ExtensionPreferences {
        gettext(message) { return message; }
        ngettext(singular, plural, count) { return count === 1 ? singular : plural; }
        getSettings() { return this.settings; }
    }
    export const createPreferencesPage = (settings, metadata, window, getReleaseNotes) =>
        ({ settings, getReleaseNotes });
    export const display = { theme: null };
    export const toplevels = {
        windows: new Set(),
        handlers: new Set(),
        connect(signal, callback) {
            if (signal !== "items-changed") throw new Error(signal);
            this.handlers.add(callback);
            return callback;
        },
        disconnect(callback) { this.handlers.delete(callback); },
        remove(window) {
            if (!this.windows.delete(window)) return;
            for (const callback of [...this.handlers]) callback(this, 0, 1, 0);
        },
    };
    export default {
        IconTheme: { get_for_display: (display) => display.theme },
        Window: {
            get_toplevels: () => toplevels,
            list_toplevels: () => [...toplevels.windows],
        },
        Cancellable: class {
            cancelled = false;
            cancel() { this.cancelled = true; }
            is_cancelled() { return this.cancelled; }
        },
    };
`)}`;
const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (
            context.parentURL === pageUrl &&
            (specifier.startsWith("gi://") ||
                ["../codex/auth/auth.js", "../codex/usage/service.js"].includes(specifier))
        ) {
            return { url: stubUrl, shortCircuit: true };
        }
        if (
            context.parentURL === prefsUrl &&
            (specifier.startsWith("gi://") ||
                specifier.startsWith("resource://") ||
                ["./io/files.js", "./preferences/page.js"].includes(specifier))
        ) {
            return { url: stubUrl, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});
let CodexMeterPreferences;
try {
    ({ default: CodexMeterPreferences } = await import(prefsUrl));
} finally {
    hooks.deregister();
}
const { changelog, display, toplevels } = await import(stubUrl);

function fixture() {
    const prefs = new CodexMeterPreferences();
    prefs.path = "/extension";
    prefs.settings = {};
    const window = {
        pages: [],
        get_display: () => (display.theme ? display : null),
        add(page) {
            this.pages.push(page);
        },
        close() {
            if (this.stopClose) return true;
            this.destroy();
            return false;
        },
        destroy() {
            toplevels.remove(this);
        },
    };
    toplevels.windows.add(window);
    return { prefs, window };
}

function themeFixture(t, searchPath) {
    const theme = {
        get_search_path: () => [...searchPath],
        add_search_path: (path) => searchPath.push(path),
        set_search_path: (paths) => {
            searchPath = paths;
        },
    };
    display.theme = theme;
    t.after(() => {
        display.theme = null;
    });
    return theme;
}

test("preferences setup errors throw synchronously", (t) => {
    const { prefs, window } = fixture();
    const error = new Error("Settings unavailable");
    t.mock.method(prefs, "getSettings", () => {
        throw error;
    });

    assert.throws(() => prefs.fillPreferencesWindow(window), error);
    window.destroy();
});

test("preferences open without What's New when the changelog cannot be read", async (t) => {
    t.mock.method(changelog, "read", async () => {
        throw new Error("No such file");
    });
    const { prefs, window } = fixture();

    prefs.fillPreferencesWindow(window);
    await setImmediate();

    assert.equal(window.pages.length, 1);
    assert.equal(window.pages[0].getReleaseNotes(), null);
    window.destroy();
});

test("closing preferences cancels the changelog read and ignores its result", async (t) => {
    for (const outcome of ["success", "failure"]) {
        await t.test(outcome, async (t) => {
            const read = Promise.withResolvers();
            const load = t.mock.method(changelog, "read", () => read.promise);
            const { prefs, window } = fixture();
            prefs.fillPreferencesWindow(window);
            const [path, cancellable] = load.mock.calls[0].arguments;
            assert.equal(path, "/extension/WHATS_NEW.md");
            const [page] = window.pages;

            if (outcome === "success") {
                window.stopClose = true;
                assert.equal(window.close(), true);
                assert.equal(cancellable.is_cancelled(), false);
            }
            window.destroy();
            assert.equal(cancellable.is_cancelled(), true);
            if (outcome === "success") read.resolve("## v0.13.0\n- Latest feature.");
            else read.reject(new Error("Operation was cancelled"));
            await setImmediate();

            assert.deepEqual(window.pages, [page]);
            assert.equal(page.getReleaseNotes(), null);
        });
    }
});

test("windows share one icon path until GTK removes the last owner", (t) => {
    const iconPath = "/extension/icons";
    const theme = themeFixture(t, ["/original"]);
    const first = fixture();
    const second = fixture();
    first.prefs.fillPreferencesWindow(first.window);
    assert.deepEqual(theme.get_search_path(), ["/original", iconPath]);
    second.prefs.fillPreferencesWindow(second.window);
    assert.deepEqual(theme.get_search_path(), ["/original", iconPath]);

    assert.equal(first.window.close(), false);
    assert.deepEqual(theme.get_search_path(), ["/original", iconPath]);
    theme.set_search_path(["/external", iconPath]);
    second.window.stopClose = true;
    assert.equal(second.window.close(), true);
    assert.deepEqual(theme.get_search_path(), ["/external", iconPath]);
    second.window.destroy();
    assert.deepEqual(theme.get_search_path(), ["/external"]);

    const reopened = fixture();
    reopened.prefs.fillPreferencesWindow(reopened.window);
    assert.deepEqual(theme.get_search_path(), ["/external", iconPath]);
    toplevels.remove(reopened.window);
    assert.deepEqual(theme.get_search_path(), ["/external"]);
    assert.equal(toplevels.handlers.size, 0);
});

test("preferences leave a pre-existing icon path untouched", (t) => {
    const paths = ["/extension/icons", "/external"];
    const theme = themeFixture(t, [...paths]);
    const { prefs, window } = fixture();
    prefs.fillPreferencesWindow(window);
    assert.deepEqual(theme.get_search_path(), paths);
    toplevels.remove(window);
    assert.deepEqual(theme.get_search_path(), paths);
});
