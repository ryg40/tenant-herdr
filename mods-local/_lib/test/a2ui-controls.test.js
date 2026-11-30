// node --test mods-local/_lib/test/a2ui-controls.test.js
// Moved from mods-local/a2ui/test/compare-parts.test.js: tests of Slider (Controls.slide and
// sliderRange/At/Value/Holds), Tabs (selectTab), and star ratings (walkr_stars / walkr_readOnly)
// wired by owner-rail through _lib/a2ui.
import test from "node:test";
import assert from "node:assert/strict";
import * as panel from "../a2ui/surfaces.js";
import { A2UI_BASIC_CATALOG } from "../a2ui/a2ui-core.js";
import { Controls } from "../a2ui/controls.js";
import { surfaceTree, nodes } from "../a2ui/tree.js";

const { Surfaces, writeInput } = panel;
const send = (kind, surfaceId, body = {}) => ({ version: "1.0", [kind]: { surfaceId, ...body } });
const frame = (...messages) => JSON.stringify(messages.length === 1 ? messages[0] : messages);
const create = (id, components, dataModel = {}) => send("createSurface", id, { components, dataModel });
const data = (id, path, value) => send("updateDataModel", id, { path, value });
const at = (path) => ({ "@path": path });
const ext = (extensions) => ({ "@metadata": { extensions } });
const text = (id, value) => ({ id, component: "Text", text: value });
const column = (...children) => ({ id: "root", component: "Column", children });
const find = (surface, id) => [...nodes(surfaceTree(surface))].find((item) => item.id === id);
const stars = (id, value, extra = {}) => ({ id, component: "Slider", label: "Rating", value: at(value), min: 1, max: 10, steps: 9, ...ext({ walkr_stars: true, ...extra }) });

// Stand-ins of gpui-kit's InputState and SliderState: a slider holds a 32-bit float, as the native one does. A pointer
// at fraction `p` of its track (point) gives the native value as SliderState.update_value_by_position does
// (vendor/gpui-kit/crates/base/src/slider.rs:367-391): min + (max - min) * p in 32-bit floats, then rounded to a whole
// multiple of the step counted from zero (Rust rounds half away from zero). With `echo`, each set_value and each
// pointer move of a slider also sends its change event, as a native slider could: echo(entry, value).
const f32 = Math.fround, away = (x) => Math.sign(x) * Math.round(Math.abs(x));
function natives(echo = null) {
  const made = [];
  const make = (spec, entry) => {
    let value = spec.slider ? f32(spec.slider.value) : String(spec.value);
    const native = {
      spec, entry, value: () => value, release: () => true, focus: () => {},
      set_value: (next) => { value = spec.slider ? f32(next) : String(next); if (spec.slider && echo) echo(entry, value); },
      point: (p) => {
        const { min, max, step } = spec.slider;
        const along = f32(f32(min) + f32(f32(f32(max) - f32(min)) * f32(p)));
        value = f32(away(f32(along / f32(step))) * f32(step));
        if (echo) echo(entry, value);
        return value;
      },
      selected_range: () => ({ start: 0, end: 0 }), set_selected_range: () => {},
    };
    made.push(native);
    return native;
  };
  return { made, make };
}

test("a Slider: a redraw and an agent update leave its value as the agent wrote it, and one user change writes one value at its path", () => {
  const surfaces = new Surfaces(), { made, make } = natives(), controls = new Controls(surfaces, make);
  assert.equal(controls.frame(frame(create("S", [
    column("level", "other"), { id: "level", component: "Slider", label: "Level", value: at("/level"), min: 0, max: 10, steps: 5 }, text("other", at("/other")),
  ], { level: 250, other: "x" }))).ok, true);
  const s = surfaces.get("S");
  // 250 is out of range: the slider stands at its end, and nothing writes the nearest value back.
  surfaceTree(s); controls.sync();
  assert.equal(controls.frame(frame(data("S", "/other", "y"))).ok, true);
  assert.deepEqual({ ...s.data }, { level: 250, other: "y" }, "a redraw and an agent update write nothing");
  assert.equal(controls.frame(frame(data("S", "/level", 7))).ok, true);
  assert.equal(s.data.level, 7, "the agent's value stays as it is, also off a step");
  const slider = made.find((native) => native.entry.componentId === "level");
  assert.ok(slider, "the Slider has a native slider");
  assert.equal(drag(controls, slider, 0.42), true);
  assert.deepEqual({ ...s.data }, { level: 4, other: "y" }, "one value, the nearest step, at the bound path");
});

test("Tabs with walkr_activeTab: a redraw and an agent update leave the active tab as the agent wrote it, and one click writes one index at its path", () => {
  const surfaces = new Surfaces(), controls = new Controls(surfaces, natives().make);
  assert.equal(controls.frame(frame(create("T", [
    { id: "root", component: "Tabs", tabs: [{ title: "One", child: "one" }, { title: at("/second"), child: "two" }], ...ext({ walkr_activeTab: at("/tab") }) },
    text("one", "First"), text("two", "Second"),
  ], { tab: 7, second: "Two" }))).ok, true);
  const t = surfaces.get("T");
  assert.equal(find(t, "root").selected, 0, "a value out of range selects tab 0");
  controls.sync();
  assert.equal(controls.frame(frame(data("T", "/second", "Zwei"))).ok, true);
  assert.equal(controls.frame(frame(data("T", "/tab", "x"))).ok, true);
  assert.equal(find(t, "root").selected, 0);
  assert.deepEqual({ ...t.data }, { tab: "x", second: "Zwei" }, "a redraw and an agent update write nothing");
  assert.equal(panel.selectTab(t, "root", 1), true);
  assert.deepEqual({ ...t.data }, { tab: 1, second: "Zwei" }, "one index at the bound path");
  assert.equal(find(t, "root").selected, 1);
});

test("a star rating takes walkr_readOnly: while it is true the rating takes no write, and else one click writes one rating", () => {
  const surfaces = new Surfaces(), controls = new Controls(surfaces, natives().make);
  assert.equal(controls.frame(frame(create("R", [
    column("mine", "locked"), stars("mine", "/mine"), stars("locked", "/rating", { walkr_readOnly: at("/locked") }),
  ], { mine: 11, rating: 4, locked: true }))).ok, true);
  const r = surfaces.get("R");
  controls.sync();
  assert.equal(find(r, "locked").readOnly, true, "no control while read-only");
  assert.equal(writeInput(r, "locked", 7), false);
  assert.deepEqual({ ...r.data }, { mine: 11, rating: 4, locked: true }, "a read-only rating takes no write, and a redraw writes none");
  assert.equal(writeInput(r, "mine", 7), true);
  assert.deepEqual({ ...r.data }, { mine: 7, rating: 4, locked: true }, "one rating at the bound path");
});

const surfaceOf = (component) => [{ version: "1.0", createSurface: { surfaceId: "C", catalogId: A2UI_BASIC_CATALOG, components: [component] } }];
const takes = (component) => new Surfaces().apply(JSON.stringify(surfaceOf(component))).ok;

test("the synced check takes walkr_stars only on a bound, labelled slider from 1 to 10 with 9 steps", () => {
  assert.equal(takes({ ...stars("root", "/rating") }), true);
  for (const patch of [{ min: 0 }, { max: 11 }, { steps: 10 }, { steps: undefined }, { value: 7 }, { label: "" }]) {
    assert.equal(takes({ ...stars("root", "/rating"), ...patch }), false, JSON.stringify(patch));
  }
  assert.equal(takes({ id: "root", component: "TextField", label: "Rating", value: at("/rating"), ...ext({ walkr_stars: true }) }), false, "a TextField");
});

// A user move of a native slider: a pointer at fraction `p` of its track, then its change event.
const drag = (controls, native, p) => controls.slide(native.entry, native.point(p));
const slider = (id, value, range) => ({ id, component: "Slider", label: "Level", value: at(value), ...range });

test("a slider writes min at its first native position, max at its last, and one step at a position between them", async (t) => {
  for (const range of [
    { min: 1.000000000004, max: 3, steps: 2 },
    { min: 0, max: 10, steps: 2.25 }, { min: 0, max: 2.25 },
    { min: 16777216, max: 16777221, steps: 10 }, { min: 16777217.5, max: 16777223.5, steps: 12 },
    { min: 0, max: 1000000 },
    { min: 1, max: 9, steps: 4 },
    { min: 0, max: 24691357802468, steps: 2 },
    { min: 0, max: 1000000.0004 },
    { min: 0, max: 0.8, steps: 8 },
    { min: -100, max: 1.0000000000000053, steps: 2.0000000000000004 },
  ]) {
    const { min, max, steps } = range, step = steps === undefined ? 1 : (max - min) / steps, count = steps ?? max - min;
    const k = Math.ceil(count) - 1, full = min + k * step;
    const setup = (level) => {
      const surfaces = new Surfaces(), { made, make } = natives(), controls = new Controls(surfaces, make);
      assert.equal(controls.frame(frame(create("S", [slider("root", "/level", range)], { level }))).ok, true);
      const native = made.find((item) => item.entry.componentId === "root");
      return { s: surfaces.get("S"), controls, native, n: native.spec.slider.max };
    };
    await t.test(JSON.stringify(range), () => {
      const { s, controls, native, n } = setup("none");
      const near = 8 * Number.EPSILON * Math.max(Math.abs(min), Math.abs(max));
      drag(controls, native, 0);
      assert.equal(s.data.level, min, "the first position");
      drag(controls, native, 1 / n);
      assert.ok(Math.abs(s.data.level - (min + step)) <= near, `the position of the first step wrote ${s.data.level}`);
      drag(controls, native, k / n);
      assert.ok(Math.abs(s.data.level - full) <= near, `the position of the last full stop ${full} wrote ${s.data.level}`);
      drag(controls, native, 1);
      assert.equal(s.data.level, max, "the last position");
    });
    await t.test(`${JSON.stringify(range)}: a click at the thumb of the model's value writes nothing`, () => {
      const first = setup("none");
      drag(first.controls, first.native, k / first.n);
      for (const level of [full, first.s.data.level]) {
        const { s, controls, native, n } = setup(level);
        drag(controls, native, native.value() / n);
        assert.equal(s.data.level, level, `the model holds ${level}`);
      }
    });
  }
});

test("an action that reads a slider's value waits while the native slider cannot take its range", async (t) => {
  for (const [range, level] of [
    [{ min: 5, max: 5 }, 17], [{ min: 0, max: 1e39 }, 0.5], [{ min: 0, max: 1, steps: 1e50 }, 0.5],
    [{ min: 0, max: 10000001 }, 5000002], [{ min: 0, max: 1e-320, steps: 1800 }, 0], [{ min: -1e307, max: 1.5e308, steps: 8 }, 0],
  ]) {
    await t.test(JSON.stringify(range), async () => {
      const surfaces = new Surfaces(), { made, make } = natives(), controls = new Controls(surfaces, make);
      assert.equal(controls.frame(frame(create("A", [
        column("level", "go"), slider("level", "/level", range),
        { id: "go", component: "Button", child: "go-text", action: { event: { name: "go", context: { level: at("/level") } } } }, text("go-text", "Go"),
      ], { level }))).ok, true);
      const a = surfaces.get("A"), sent = [];
      const link = { send: async (message) => { sent.push(message); return { ok: true }; } };
      await panel.press(surfaces, link, { surfaceId: "A", componentId: "go", token: a.token, generation: a.generation });
      assert.deepEqual(sent, [], "the action waits");
      assert.equal(a.data.level, level);
      assert.equal(made.find((item) => item.entry.componentId === "level"), undefined, "no native slider");
    });
  }
  const surfaces = new Surfaces(), controls = new Controls(surfaces, natives().make);
  assert.equal(controls.frame(frame(create("G", [
    column("level", "group", "go"), slider("level", "/group/missing", { min: 5, max: 5 }), text("group", at("/group")),
    { id: "go", component: "Button", child: "go-text", action: { event: { name: "go", context: { group: at("/group") } } } }, text("go-text", "Go"),
  ], { group: { other: 17 } }))).ok, true);
  const g = surfaces.get("G"), sent = [];
  await panel.press(surfaces, { send: async (message) => { sent.push(message); return { ok: true }; } }, { surfaceId: "G", componentId: "go", token: g.token, generation: g.generation });
  assert.deepEqual(sent, [], "a read of the path above the slider's binding");
});

test("a range bound to any JSON value of the model draws the card: a value that is no number gives the default", () => {
  const odd = { valueOf: 0, toString: 0 };
  for (const [prop, value] of [["min", odd], ["max", odd], ["steps", odd], ["max", [odd]]]) {
    const surfaces = new Surfaces(), { made, make } = natives(), controls = new Controls(surfaces, make);
    assert.equal(controls.frame(frame(create("O", [slider("root", "/level", { min: 0, max: 10, [prop]: at("/odd") })], { level: 2, odd: value }))).ok, true);
    const o = surfaces.get("O");
    const native = made.find((item) => item.entry.componentId === "root");
    assert.ok(native, `${prop}: the slider draws`);
    drag(controls, native, 1);
    assert.equal(o.data.level, prop === "max" ? 100 : 10, `${prop}: the last position writes the max of the default range`);
  }
});

test("Tabs with walkr_activeTab: a click on the tab that the panel shows writes nothing, also on the fallback tab", () => {
  for (const model of [{ tab: 7 }, {}, { tab: 0.5 }, { tab: "x" }]) {
    const surfaces = new Surfaces(), controls = new Controls(surfaces, natives().make);
    assert.equal(controls.frame(frame(create("T", [
      { id: "root", component: "Tabs", tabs: [{ title: "One", child: "one" }, { title: "Two", child: "two" }], ...ext({ walkr_activeTab: at("/tab") }) },
      text("one", "First"), text("two", "Second"),
    ], model))).ok, true);
    const t = surfaces.get("T");
    panel.selectTab(t, "root", 0);
    assert.deepEqual({ ...t.data }, model, JSON.stringify(model));
    panel.selectTab(t, "root", 1);
    assert.equal(t.data.tab, 1, "a click on another tab writes its index");
  }
  const surfaces = new Surfaces(), controls = new Controls(surfaces, natives().make);
  assert.equal(controls.frame(frame(create("D", [
    column("t", "t"), { id: "t", component: "Tabs", tabs: [{ title: at("/title"), child: "x" }, { title: at("/title"), child: "x" }], ...ext({ walkr_activeTab: at("/tab") }) },
    text("x", "X"),
  ], { tab: 1, title: "x".repeat(23000) }))).ok, true);
  const d = surfaces.get("D"), [first, second] = [...nodes(surfaceTree(d))].filter((item) => item.kind === "tabs");
  assert.notEqual(second.selected, first.selected, "the two occurrences show other tabs");
  panel.selectTab(d, second.id, second.selected, undefined, second.key);
  assert.deepEqual({ ...d.data }, { tab: 1, title: "x".repeat(23000) }, "a click on the tab that the second occurrence shows");
});

test("the stream refuses walkr_readOnly on a plain slider: only a star rating takes it", () => {
  const surfaces = new Surfaces(), controls = new Controls(surfaces, natives().make);
  const locked = slider("root", "/level", { min: 0, max: 10, ...ext({ walkr_readOnly: true }) });
  assert.equal(controls.frame(frame(create("P", [locked], { level: 2 }))).ok, false, "a create");
  assert.equal(surfaces.get("P"), null);
  assert.equal(controls.frame(frame(create("Q", [slider("root", "/level", { min: 0, max: 10 })], { level: 2 }))).ok, true);
  assert.equal(controls.frame(frame(send("updateComponents", "Q", { components: [locked] }))).ok, false, "an update");
});

test("a native slider that sends a change when the panel sets it: a sync and a drag that writes nothing make no write", () => {
  let controls = null;
  const surfaces = new Surfaces(), { made, make } = natives((entry, value) => controls.slide(entry, value));
  controls = new Controls(surfaces, make);
  assert.equal(controls.frame(frame(create("E", [
    column("fine", "rough"), slider("fine", "/level", { min: 0, max: 10, steps: 10 }), slider("rough", "/level", { min: 0, max: 10, steps: 3 }),
  ], { level: 4 }))).ok, true);
  const e = surfaces.get("E");
  assert.equal(controls.frame(frame(data("E", "/level", 6.5))).ok, true);
  assert.equal(e.data.level, 6.5, "an agent value off both steps stays");
  const fine = made.find((item) => item.entry.componentId === "fine");
  fine.point(0.42);
  assert.equal(e.data.level, 4, "one user change writes the nearest step");
  fine.point(0.43);
  assert.equal(e.data.level, 4, "a change to the same step writes nothing");
});
