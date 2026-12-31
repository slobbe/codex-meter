import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const stubUrl = `data:text/javascript,${encodeURIComponent(`
    class Actor {
        constructor(options = {}) {
            Object.assign(this, options);
            this.children = [];
            this.classes = new Set();
            this.width = 100;
            this.height = 10;
        }
        add_child(actor) { this.children.push(actor); }
        connect(signal, callback) { (this.signals ??= {})[signal] = callback; }
        get_text_direction() { return this.text_direction ?? 1; }
        add_style_class_name(name) { this.classes.add(name); }
        remove_style_class_name(name) { this.classes.delete(name); }
    }
    export default {
        Widget: Actor, BoxLayout: Actor, FixedLayout: class {},
        ActorAlign: { CENTER: 0, START: 1, FILL: 2 },
        TextDirection: { LTR: 1, RTL: 2 },
    };
`)}`;
const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier.startsWith("gi://")) return { url: stubUrl, shortCircuit: true };
        return nextResolve(specifier, context);
    },
});
let UsageBar;
try {
    ({ UsageBar } = await import("../src/panel/usage-bar.js"));
} finally {
    hooks.deregister();
}

test("panel bars use pace colors and clear the previous color on updates", () => {
    const bar = new UsageBar("panel");
    for (const [percentValue, colorStyleClass] of [
        [20, "cx-color-warning"],
        [90, "cx-color-safe"],
        [100, "cx-color-exhausted"],
        [20, "cx-color-safe"],
        [90, undefined],
    ]) {
        bar.actor.width = 120;
        bar.update({ percentValue, displayPercentValue: 100 - percentValue, colorStyleClass });
        assert.deepEqual([...bar._barFill.classes], [colorStyleClass ?? "cx-color-safe"]);
        assert.equal(bar._barFill.width, ((100 - percentValue) * 120) / 100);
    }
});

for (const [direction, textDirection, expectedX] of [
    ["LTR", 1, 24],
    ["RTL", 2, 73],
]) {
    test(`popup baseline markers follow ${direction} text direction`, () => {
        const bar = new UsageBar("menu");
        bar.actor.text_direction = textDirection;
        bar.update({
            percentValue: 40,
            displayPercentValue: 40,
            displayBaselinePercentValue: 25,
        });
        assert.equal(bar._barMarker.visible, true);
        assert.equal(bar._barMarker.x, expectedX);
        for (const width of [1, 2, 3]) {
            bar.actor.width = width;
            bar.actor.signals["notify::width"]();
            assert.equal(bar._barMarker.width, width);
            assert.equal(bar._barMarker.x, 0);
            assert.equal(bar._barMarker.y, 0);
        }
    });
}

test("popup bars use pace colors while preserving fill and baseline markers", () => {
    const bar = new UsageBar("menu");
    for (const [percentValue, colorStyleClass] of [
        [20, "cx-color-warning"],
        [90, "cx-color-safe"],
        [100, "cx-color-exhausted"],
        [20, "cx-color-safe"],
        [90, undefined],
    ]) {
        for (const displayPercentValue of [percentValue, 100 - percentValue]) {
            bar.update({
                percentValue,
                displayPercentValue,
                displayBaselinePercentValue: 50,
                colorStyleClass,
            });
            assert.deepEqual([...bar._barFill.classes], [colorStyleClass ?? "cx-color-safe"]);
            assert.equal(bar._barFill.width, displayPercentValue);
            assert.equal(bar._barMarker.visible, true);
        }
    }
});

test("popup bars resize with their allocation and hide a missing baseline", () => {
    const bar = new UsageBar("menu");
    const [track, marker] = bar.actor.children;
    const [fill] = track.children;
    assert.equal(marker.visible, false);
    bar.update({ percentValue: 25, displayPercentValue: 75, displayBaselinePercentValue: 50 });
    bar.actor.width = 160;
    bar.actor.signals["notify::width"]();
    assert.equal(track.width, 160);
    assert.equal(fill.width, 120);
    assert.equal(marker.visible, true);
    assert.equal(marker.x, 79);
    bar.actor.height = 17;
    bar.actor.signals["notify::height"]();
    assert.equal(track.height, 17);
    assert.equal(marker.height, 17);
    assert.equal(marker.width, 3);
    assert.equal(marker.y, 0);
    bar.update({ percentValue: 25, displayPercentValue: 75, displayBaselinePercentValue: 0 });
    assert.equal(marker.visible, true);
    assert.equal(marker.x, 0);
    for (const baseline of [undefined, null, NaN]) {
        bar.update({
            percentValue: 25,
            displayPercentValue: 75,
            displayBaselinePercentValue: baseline,
        });
        assert.equal(marker.visible, false);
        assert.equal(fill.width, 120);
    }
});
