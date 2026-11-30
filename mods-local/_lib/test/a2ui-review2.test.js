// node --test mods-local/_lib/test/a2ui-review2.test.js
// Moved from mods-local/a2ui/test/review2.test.js: regression checks of review 2 (majors 1 to 7)
// for _lib/a2ui modules used by owner-rail.
import test from "node:test";
import assert from "node:assert/strict";
import { Surfaces, actionMessage, press } from "../a2ui/surfaces.js";
import { Controls } from "../a2ui/controls.js";
import { surfaceTree, nodes } from "../a2ui/tree.js";
import { DEFAULT_ADDRESS, Link } from "../a2ui/transport.js";

const send = (kind, surfaceId, body = {}) => ({ version: "1.0", [kind]: { surfaceId, ...body } });
const frame = (...messages) => JSON.stringify(messages.length === 1 ? messages[0] : messages);
const text = (id, value) => ({ id, component: "Text", text: value });
const create = (id, body = {}) => send("createSurface", id, { components: [text("root", id)], ...body });
const button = (id, context) => [{ id, component: "Button", child: `${id}Label`, action: { event: { name: id, context } } }, text(`${id}Label`, id)];
const field = (id, at, variant = "shortText") => ({ id, component: "TextField", label: id, value: { "@path": at }, variant });

// A stand-in of gpui-kit's editors. The one-line editor takes out "\n" and "\r" from each text that it gets, as
// InputState::normalize_input does (vendor/gpui-kit/crates/base/src/input/base/state.rs:3691).
function editors() {
  const made = [];
  const make = (spec, entry) => {
    const fit = (next) => (spec.long ? String(next) : String(next).replace(/[\n\r]/g, ""));
    let value = fit(spec.value);
    const editor = {
      spec, entry, value: () => value, set_value: (next) => { value = fit(next); }, type: (next) => { value = fit(next); },
      release: () => true, selected_range: () => ({ start: 0, end: 0 }), set_selected_range: () => {}, focus: () => {},
    };
    made.push(editor);
    return editor;
  };
  return { made, make };
}

test("review 2, major 1: a delete frees its slot for a create later in the same frame", () => {
  const surfaces = new Surfaces();
  const ids = ["A", "C", "s3", "s4", "s5", "s6", "s7", "s8"];
  for (const id of ids) surfaces.apply(frame(create(id)));
  const result = surfaces.apply(frame(send("deleteSurface", "A"), create("B"), send("deleteSurface", "C"), create("A")));
  assert.equal(result.ok, true, result.errors.join(" "));
  assert.deepEqual(surfaces.list().map((surface) => surface.id), [...ids.slice(2), "B", "A"], "the new lifetimes in the order of creation");
});

test("review 2, major 2: each message is checked before a final delete, and a refused frame changes nothing", () => {
  const surfaces = new Surfaces();
  surfaces.apply(frame(create("A", { dataModel: { keep: 1 } })));
  const live = surfaces.get("A");
  assert.equal(surfaces.apply(frame(send("updateDataModel", "A", { path: "/x" }), send("deleteSurface", "A"))).ok, false, "a write without value");
  assert.equal(surfaces.apply(frame(send("updateComponents", "A", { components: [{ id: "root", component: "Chart" }] }), send("deleteSurface", "A"))).ok, false, "an unknown component");
  assert.equal(surfaces.get("A"), live);
  assert.equal(surfaces.apply(frame(send("updateDataModel", "A", { path: "/keep", value: 2 }), create("Q", { components: [{ id: "root", component: "Chart" }] }))).ok, false);
  assert.deepEqual(live.data, { keep: 1 }, "the good write of a refused frame");
  assert.equal(surfaces.get("Q"), null);
});

test("review 2, major 3: null takes out only the named key and makes no level", () => {
  const surfaces = new Surfaces();
  surfaces.apply(frame(create("d", { dataModel: { account: "active", list: ["x", "y"] } })));
  const remove = (path) => surfaces.apply(frame(send("updateDataModel", "d", { path, value: null }))).ok;
  assert.equal(remove("/account/note"), true);
  assert.deepEqual(surfaces.get("d").data, { account: "active", list: ["x", "y"] }, "a text parent stays a text");
  for (const path of ["/missing/note", "/list/5", "/list/0/deeper"]) assert.equal(remove(path), true, path);
  assert.deepEqual(surfaces.get("d").data, { account: "active", list: ["x", "y"] }, "no level is made");
  assert.equal(surfaces.apply(frame(send("updateDataModel", "d", { path: "/n", value: { a: 1, b: 2 } }), send("updateDataModel", "d", { path: "/n/a", value: null }))).ok, true);
  assert.deepEqual(surfaces.get("d").data.n, { b: 2 }, "the removal sees the earlier write of its frame");
});

test("review 2, major 4: a one-line field shows what an action sends, and a cut draw sends nothing", () => {
  const surfaces = new Surfaces(), { made, make } = editors(), controls = new Controls(surfaces, make);
  surfaces.apply(frame(create("n", { components: [{ id: "root", component: "Column", children: ["go", "note"] }, ...button("go", { note: { "@path": "/note" } }), field("note", "/note")], dataModel: { note: "" } })));
  controls.sync();
  surfaces.apply(frame(send("updateDataModel", "n", { path: "/note", value: "A\nB" })));
  controls.sync();
  // Since review 3, a one-line field shows a text with line breaks read-only, and nothing rewrites the model.
  const shown = [...nodes(surfaceTree(surfaces.get("n")))].find((item) => item.id === "note");
  assert.deepEqual([shown.readOnly, shown.text, surfaces.get("n").data.note], [true, "A\nB", "A\nB"]);
  assert.equal(actionMessage(surfaces.get("n"), "go").message?.action.context.note, shown.text, "the action sends what the field shows");
  assert.ok(shown.hint, "a line says that the field is read-only");
  // Two texts of 30,000 characters and one of 5,520 leave 10 of the 65,536 drawn characters for the label and value.
  surfaces.apply(frame(
    send("updateComponents", "n", { components: [{ id: "root", component: "Column", children: ["go", "t1", "t2", "t3", "note"] }, text("t1", { "@path": "/big" }), text("t2", { "@path": "/big" }), text("t3", "x".repeat(5520))] }),
    send("updateDataModel", "n", { path: "/big", value: "w".repeat(30000) }), send("updateDataModel", "n", { path: "/note", value: "the whole note" })));
  controls.sync();
  assert.equal(made.at(-1).value(), "the whole note", "the editor holds the model's whole text");
  assert.equal(actionMessage(surfaces.get("n"), "go").ok, false, "a draw that was cut sends nothing");
});

test("review 2, major 5: an action with a binding to no data or inside a literal sends nothing", async () => {
  const surfaces = new Surfaces();
  // Since review 3 an action sends only data that the surface shows: the text "goneText" shows /gone.
  surfaces.apply(frame(create("a", { components: [{ id: "root", component: "Column", children: ["missing", "format", "nested", "nulled", "goneText"] },
    ...button("missing", { pick: { "@path": "/pick" } }), ...button("format", { line: { "@call": "formatString", args: { value: "Hi ${/who}" } } }),
    ...button("nested", { list: [{ "@path": "/name" }] }), ...button("nulled", { gone: { "@path": "/gone" } }), text("goneText", { "@path": "/gone" })], dataModel: { name: "Ada", gone: null } })));
  const surface = surfaces.get("a"), sent = [];
  const link = { send: async (message) => { sent.push(message); return { ok: true }; } };
  for (const componentId of ["missing", "format", "nested"]) {
    assert.equal(await press(surfaces, link, { surfaceId: "a", componentId, token: surface.token, generation: surface.generation }), null, componentId);
    assert.match(surface.notes.get(componentId), /^Not sent/);
  }
  assert.equal(sent.length, 0);
  assert.deepEqual({ ...actionMessage(surface, "nulled").message.action.context }, { gone: null }, "an explicit null is data");
});

test("review 2, major 6: a failed editor leaves no stale editor that writes to a new binding", () => {
  const surfaces = new Surfaces(), { made, make } = editors(), controls = new Controls(surfaces, make);
  surfaces.apply(frame(create("t", { components: [{ id: "root", component: "Column", children: ["a", "b"] }, field("a", "/a"), field("b", "/b")], dataModel: { a: "x", b: "old" } })));
  controls.sync();
  const [a, b] = made;
  a.release = () => { throw new Error("a native release failure"); };
  surfaces.apply(frame(send("updateComponents", "t", { components: [field("a", "/a", "longText"), field("b", "/c")] })));
  // The old editor before any sync: its write-time check of the binding alone keeps /c unset (review 3).
  b.type("typed before the sync");
  controls.change(b.entry);
  assert.equal(surfaces.get("t").data.c, undefined, "the old editor of b writes nothing to its new path before a sync");
  try { controls.sync(); } catch { /* the view's sync() catches a throw (main.js) */ }
  b.type("typed in the old editor");
  controls.change(b.entry);
  assert.equal(surfaces.get("t").data.c, undefined, "the old editor of b writes nothing to its new path");
  assert.equal(made.at(-1).entry.binding, "/c", "b has a new editor");
  assert.match(surfaces.get("t").error, /text field failed/);
});

test("review 2, major 7: a close that is not confirmed starts no new connection, and stop() waits for a close", async () => {
  const never = () => new Promise(() => {});
  const play = async (close, deadline) => {
    const log = [], states = [];
    const link = new Link(DEFAULT_ADDRESS, { connect: async () => {
      log.push("connect");
      if (log.length > 1) link.stop();
      return { read: () => Promise.reject(new Error("WebSocket read failed: reset")), write: async () => {}, close };
    } });
    await link.run({ sleep: async (ms) => { log.push(`wait ${ms}`); }, deadline, onState: (state) => states.push(state.kind) });
    return [log, states.at(-1)];
  };
  // gpui-shell refuses a close when its command queue is full, and the socket stays open (websocket.rs:313).
  assert.deepEqual(await play(() => Promise.reject(new Error("WebSocket command queue is full; wait for an outstanding operation")), never), [["connect"], "failed"]);
  assert.deepEqual(await play(never, async () => {}), [["connect"], "failed"], "a close that does not end before the deadline");
  // The host's word for a socket that is already gone (websocket.rs:318) is a confirmed close.
  assert.deepEqual(await play(() => Promise.reject(new Error("WebSocket connection is closed")), never), [["connect", "wait 2000", "connect"], "stopped"]);
  let closing, finish;
  const called = new Promise((done) => { closing = done; });
  const link = new Link(DEFAULT_ADDRESS, { connect: async () => ({
    read: () => Promise.reject(new Error("WebSocket closed by peer")), write: async () => {},
    close: () => { closing(); return new Promise((done) => { finish = done; }); },
  }) });
  const running = link.run({ sleep: async () => {} });
  await called;
  let stopped = false;
  const stopping = link.stop().then((end) => { stopped = true; return end; });
  await null;
  await null;
  assert.equal(stopped, false, "stop() waits for the close");
  assert.equal((await link.send({ version: "1.0" })).ok, false, "no send after stop()");
  finish();
  assert.deepEqual(await stopping, { closed: true }, "stop() gets the confirmed close");
  await running;
});
