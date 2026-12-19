// The view timers share a store, but run() queues commands until the next layout snapshot.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { PEEK_KEY, buildSignalNotifications } from "../../_lib/rail-signal.js";
import { openPlan as artifactPlan } from "../../artifacts/new-mark.js";
import { openPlan as walkrPlan } from "../../walkr/sessions.js";

registerHooks({
  resolve(name, context, next) {
    return ["herdr", "gpui-kit", "gpui-base"].includes(name) ? { url: `mock:${name}`, shortCircuit: true } : next(name, context);
  },
  load(url, context, next) {
    if (!url.startsWith("mock:")) return next(url, context);
    return { format: "module", shortCircuit: true, source: `
      const h = globalThis.host;
      export class View {}
      export const div = h.el, svg = div, image = div, h_flex = div, v_flex = div, v_virtual_list = div;
      export const Input = {new: div}, InputState = {new: () => ({on(){}})}, Scrollbar = {vertical: div}, TextView = {}, ScrollHandle = {};
      export const props = () => h.props, layout = () => h.root, shared = k => h.data[k] ?? null, setShared = (k,v) => h.data[k] = v;
      export const notify = n => h.notes.push(n), run = (...args) => h.runs.push(args), checking = () => h.checking;
      export const machines = () => h.machines, readTextFile = async () => 'mock', appHome = () => '', home = appHome;
      export const exec = async (cmd, args, opts) => ({code:0, stdout: JSON.stringify(h.list(opts?.on))});
      export const theme = () => ({}), settings = theme, keys = theme, window = theme, spaces = theme, panes = theme;
      export const terminals = theme, openOverlay = theme, closeOverlay = theme, hc = theme, nextCommand = theme;
    ` };
  },
});
const h = globalThis.host = {
  el() {
    let id;
    const el = new Proxy({}, { get: (_, key) => (...args) => {
      if (key === "id") id = args[0];
      if (key === "when" && args[0]) args[1](el);
      if (id && key.startsWith("on_")) h.handlers[`${id}:${key}`] = args.at(-1);
      return el;
    } });
    return el;
  },
};
const { default: Artifacts } = await import("../../artifacts/main.js");
const { default: Walkr } = await import("../../walkr/main.js");
const { default: Tabs } = await import("../../flat-tabs/main.js");
const { default: Toast } = await import("../main.js");
const { default: Resize } = await import("../../rail-resize/main.js");
const { claimPeek } = await import("../../_lib/rail-signal-host.js");
const cx = { notify() {}, stop_propagation() {}, focus_handle() {}, spawn(fn) { h.jobs.push(fn); },
  timer: { after: () => ({ cancel() {} }), every(ms, fn) { h.timers[ms] = fn; } }, open_url(url) { h.opened.push(url); } };
const A = "a".repeat(32), B = "b".repeat(32);
const pages = (...slugs) => slugs.map(slug => ({ slug, title: slug, expires: "never", created: Date.now() }));
const row = n => ({ id: `20260101T000000Z-${String(n).padStart(12, "0")}`, title: "Review", created: n, updated: null, repo: null, status: "open" });
const list = (...ids) => ({ state: "ok", limited: false, waiting: ids.map(row), count: ids.length, history: [] });
const layout = () => ({ id: "root", type: "row", children: [{ id: "right", type: "column", hidden: true,
  children: ["artifacts", "walkr"].map(id => ({ id, type: "block", size: { px: 244 }, content: { mod: id } })) }] });
function panel(t, Type, checking = true) {
  Object.assign(h, { checking, timers: {}, data: { layout: "A", "artifacts.seen": { slugs: [A] } }, root: layout(), props: null, jobs: [],
    handlers: {}, runs: [], notes: [], opened: [], machines: [], list: () => pages(A) });
  const view = new Type();
  if (!checking) view.refresh = () => {};
  view.init({}, cx);
  t.after(() => view.close());
  view.isCheck = false;
  if (Type === Artifacts) {
    view.listed = null;
    view.takeList(view.status, JSON.stringify(pages(A)), null, cx);
  }
  return view;
}
function expose(view, now) {
  view.triggerRailPeek(8000, now);
  assert.deepEqual(h.runs.splice(0), [["layout.show", { id: "right" }]]);
  h.root.children[0].hidden = false;
  view.stepPeek(cx, now + 50);
}

test("Artifactr tick keeps unread marks until the queued restore lands", t => {
  const view = panel(t, Artifacts);
  view.startRead = () => {};
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  view.takeList(view.status, JSON.stringify(pages(B, A)), null, cx);
  assert.equal(h.data["artifacts.new"].count, 1);
  h.root.children[0].hidden = false;
  h.runs.length = 0;
  view.tick(cx);
  Date.now.mock.mockImplementation(() => now + 8100);
  view.tick(cx);
  assert.deepEqual(h.runs, [["layout.hide", { id: "right" }]]);
  view.tick(cx);
  assert.deepEqual(h.data["artifacts.seen"].slugs, [A]);
  assert.equal(h.data["artifacts.new"].count, 1);
  h.root.children[0].hidden = true;
  view.tick(cx);
  assert.equal(h.data["artifacts.new"].count, 1);
  h.root.children[0].hidden = false; // The owner reopens the panel.
  view.tick(cx);
  assert.equal(h.data["artifacts.new"].count, 0);
});

test("each layout retains its own peek until its own expiry", t => {
  const view = panel(t, Artifacts);
  const now = Date.now(), first = h.root;
  expose(view, now);
  h.data.layout = "B";
  h.root = layout();
  expose(view, now + 500);
  const second = h.root;
  h.data.layout = "A";
  h.root = first;
  view.stepPeek(cx, now + 8100);
  assert.deepEqual(h.runs.splice(0), [["layout.hide", { id: "right" }]]);
  h.data.layout = "B";
  h.root = second;
  view.stepPeek(cx, now + 8600);
  assert.deepEqual(h.runs, [["layout.hide", { id: "right" }]]);
});

test("Walkr Back and Artifactr filter and row choices claim the peek in both looks", t => {
  for (const hairline of [true, false]) {
    const view = panel(t, Artifacts);
    view.pages({}, hairline, true);
    for (const key of ["filter:on_mouse_down", "rows-25:on_click"]) {
      expose(view, Date.now());
      h.handlers[key]({}, cx);
      assert.equal(h.data[PEEK_KEY], null, key);
      h.root.children[0].hidden = true;
    }
    view.close();
    const walkr = panel(t, Walkr);
    expose(walkr, Date.now());
    walkr.shown = { title: "Saved" };
    walkr.header({}, "mono", hairline);
    h.handlers["walkr-back:on_click"]({}, cx);
    assert.equal(h.data[PEEK_KEY], null, "Back");
    walkr.close();
  }
});

for (const gap of ["capped", "failed", "removed"]) {
  test(`Walkr rebaselines a ${gap} machine before announcing arrivals`, async t => {
    const view = panel(t, Walkr);
    h.data["rail.signals"] = { peek: false };
    const poll = async (remote, present = true) => {
      h.machines = present ? [{ name: "box" }] : [];
      h.list = machine => machine ? remote : list();
      await view.readList(cx, () => true);
    };
    await poll(list(1));
    await poll(gap === "capped" ? { ...list(2), count: 101 } : { state: "failed" }, gap !== "removed");
    await poll(list(1, 2));
    assert.equal(h.notes.length, 0);
    await poll(list(1, 2, 3));
    assert.equal(h.notes.length, 1);
  });
}

test("Walkr limits the whole poll to three toasts across machines", async t => {
  const view = panel(t, Walkr);
  h.machines = [{ name: "box" }];
  h.list = () => list();
  await view.readList(cx, () => true);
  h.list = machine => machine ? list(3, 4) : list(1, 2);
  await view.readList(cx, () => true);
  assert.equal(h.notes.length, 3);
});

test("a window resize does not count as a divider drag", t => {
  panel(t, Walkr);
  const resize = new Resize();
  resize.init({}, cx);
  resize.isCheck = false;
  let width = 1200;
  globalThis.window = { viewport_size: () => ({ width }) };
  t.after(() => { delete globalThis.window; });
  Object.assign(h.root.children[0], { hidden: false, size: { weight: 1 } });
  resize.syncDraggedRail(h.root);
  resize.layoutChangedAt = 0;
  resize.onBarSize({ width: 400 }, cx);
  width = 1500;
  resize.onBarSize({ width: 500 }, cx);
  assert.equal(h.data["rail.drag-activity"], undefined);
  resize.onBarSize({ width: 505 }, cx);
  assert.ok(h.data["rail.drag-activity"].at);
});

for (const [mod, Type] of [["artifacts", Artifacts], ["walkr", Walkr]]) {
  test(`${mod}: a live divider drag across expiry waits for release and the published height`, t => {
    const view = panel(t, Type);
    const start = Date.now();
    let now = start + 500, height = 820;
    t.mock.method(Date, "now", () => now);
    globalThis.window = { viewport_size: () => ({ width: 1280, height }) };
    t.after(() => { delete globalThis.window; });
    expose(view, start);
    view.render(cx);
    const fire = (key, value) => h.handlers[`${mod}:${key}`]?.(value, cx);
    fire("on_size_change", { height: 244 });
    height += 50;
    fire("on_size_change", { height: 294 });
    assert.equal(h.data["rail.drag-activity"], undefined);
    // The native press stops propagation. Neither the width nor layout() changes before release.
    now = start + 7700;
    fire("on_window_mouse_move", { pressed_button: "left" });
    fire("on_size_change", { height: 312 });
    now = start + 8100;
    view.stepPeek(cx);
    assert.deepEqual(h.runs, [], "no restore during motion");
    now = start + 9500;
    view.stepPeek(cx);
    assert.deepEqual(h.runs, [], "still held after a pause longer than the quiet interval");
    h.root.children[0].children.find(b => b.id === mod).size = { px: 312 };
    fire("on_window_mouse_up", { button: "left" });
    now += 1100;
    view.stepPeek(cx);
    assert.equal(h.data[PEEK_KEY], null, "published resize keeps the owner's layout");
    assert.deepEqual(h.runs, []);
  });

  for (const action of ["claim without resizing", "disable peeks"]) {
    test(`${mod}: ${action} cancels a deferred start`, t => {
      const view = panel(t, Type);
      const now = Date.now(), right = h.root.children[0];
      right.hidden = false;
      right.children.find(b => b.id === mod).hidden = true;
      h.data["rail.drag-activity"] = { at: now };
      if (mod === "artifacts") view.signalNewEntries(pages(B), cx, now);
      else view.signalNewRows([row(2)], cx, now);
      assert.equal(h.notes.length, 1);
      assert.deepEqual(h.runs, []);
      if (action !== "disable peeks") {
        claimPeek(); // A different mod, such as flat-tabs, owns this action.
      } else h.data["rail.signals"] = { peek: false };
      view.stepPeek(cx, now + 1100);
      assert.deepEqual(h.runs, [], "no layout.show after the owner intervenes");
      assert.equal(h.data[PEEK_KEY] ?? null, null);
    });
  }
}

test("duplicate artifact rows give one toast per slug", t => {
  const view = panel(t, Artifacts);
  view.takeList(view.status, JSON.stringify(pages(B, B, A)), null, cx);
  assert.equal(h.notes.length, 1);
});

function assertWarning(note) {
  assert.equal(note.level, "warning");
  assert.ok(typeof note.title === "string" && note.title.trim().length > 0);
  assert.equal(note.signal, undefined);
  assert.equal(note.action, undefined);
}

test("a stale toast changes no rail, fold, open request or unread mark on either click path", async t => {
  for (const viaTabs of [true, false]) {
    const view = panel(t, Artifacts);
    const now = Date.now();
    t.mock.method(Date, "now", () => now + 100);
    const other = "c".repeat(32);
    view.takeList(view.status, JSON.stringify(pages(B, other, A)), null, cx);
    h.list = () => pages(other, A);
    h.runs.length = 0;
    const before = structuredClone(h.data[PEEK_KEY]);
    if (viaTabs) new Tabs().openSignal({ mod: "artifacts", item: { slug: B } });
    else new Toast().activate(h.notes[0]);
    assert.deepEqual(h.data[PEEK_KEY], before);
    assert.equal(h.data["artifacts.open-request"], undefined);
    assert.deepEqual(h.runs, []);
    view.tick(cx);
    for (const job of h.jobs.splice(0)) await job(cx);
    assert.deepEqual(h.runs, []);
    assert.deepEqual(h.opened, []);
    assert.deepEqual(h.data["artifacts.seen"].slugs, [A]);
    assert.equal(h.data["artifacts.new"].count, 1, "unrelated page remains unread");
    assertWarning(h.notes.at(-1));
    assert.equal(h.data["artifacts.open-request"] ?? null, null);
    view.close();
    Date.now.mock.restore();
  }
});

test("an expired Artifactr click gives one ordinary toast without revealing the panel", async t => {
  const view = panel(t, Artifacts);
  let now = Date.now() + 50;
  t.mock.method(Date, "now", () => now);
  h.list = () => pages(B, A);
  new Toast().activate(buildSignalNotifications("artifacts", pages(B))[0]);
  view.tick(cx);
  now += 11_000;
  h.data["rail.signals"] = false; // The new row itself must not trigger an arrival signal.
  await h.jobs.shift()(cx);
  assert.deepEqual(h.runs, []);
  assert.deepEqual(h.opened, []);
  assert.equal(h.notes.length, 1);
  assertWarning(h.notes[0]);
});

test("a valid Artifactr toast waits for a fresh read, then opens exactly its page", async t => {
  const view = panel(t, Artifacts);
  const now = Date.now() + 50;
  t.mock.method(Date, "now", () => now);
  h.data["rail.signals"] = { peek: false };
  h.list = () => pages(B, A);
  view.takeList(view.status, JSON.stringify(h.list()), null, cx);
  new Toast().activate(h.notes[0]);
  view.tick(cx);
  assert.deepEqual(h.runs, []);
  assert.deepEqual(h.opened, []);
  await h.jobs.shift()(cx);
  assert.deepEqual(h.runs, [["layout.show", { id: "right" }]]);
  assert.deepEqual(h.opened, [view.entries[0].url]);
  assert.equal(h.notes.length, 1, "no failure toast on success");
});

test("Walkr checks the clicked machine after the click, not its cached rows", async t => {
  const view = panel(t, Walkr, false);
  const now = Date.now() + 50;
  t.mock.method(Date, "now", () => now);
  h.data["rail.signals"] = { peek: false };
  h.machines = [{ name: "box" }];
  h.list = machine => machine ? list(1) : list();
  await view.readList(cx, () => true);
  h.list = machine => machine ? list(2, 1) : list();
  await view.readList(cx, () => true);
  const click = async () => {
    new Tabs().openSignal({ mod: "walkr", item: { id: row(2).id, machine: "box" } });
    h.timers[500](cx);
    assert.deepEqual(h.runs, []);
    await h.jobs.shift()(cx);
  };
  view.pick = r => h.opened.push([r.machine, r.id]);
  h.list = machine => machine ? list(1) : list();
  h.notes.length = 0;
  await click();
  assert.deepEqual(h.runs, []);
  assert.deepEqual(h.opened, []);
  assert.equal(h.notes.length, 1);
  assertWarning(h.notes.shift());
  h.list = machine => machine ? { state: "failed" } : list();
  await click();
  assert.equal(h.notes.length, 1);
  assertWarning(h.notes.shift());
  h.list = machine => machine ? list(2, 1) : list();
  await click();
  assert.deepEqual(h.runs, [["layout.show", { id: "right" }]]);
  assert.deepEqual(h.opened, [["box", row(2).id]]);
  assert.equal(h.notes.length, 0, "no failure toast on success");
});

test("wrong-mod targets never fall through to oldest", () => {
  assert.equal(walkrPlan({ ...list(1), requestedItem: { slug: B } }).target, null);
  assert.equal(artifactPlan({ status: { kind: "running" }, listed: {}, entries: [{ slug: B, url: "page" }],
    seen: { slugs: [] }, requestedItem: { id: row(1).id } }).target, null);
});

test("only a complete known signal selects the signal card", t => {
  panel(t, Artifacts);
  const toast = new Toast();
  toast.renderSignal = () => "signal";
  const [note] = buildSignalNotifications("artifacts", [{ slug: B }]);
  h.props = note;
  assert.equal(toast.render(), "signal");
  for (const signal of [{}, { ...note.signal, kind: "other" }, { ...note.signal, title: 2 }, { kind: "walkr" }]) {
    h.props = { ...note, signal };
    assert.notEqual(toast.render(), "signal");
  }
});
