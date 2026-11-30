// node --test mods-local/_lib/test/a2ui-review3.test.js
// Moved from mods-local/a2ui/test/review3.test.js: regression checks of review 3 (majors 1 to 7)
// for _lib/a2ui modules used by owner-rail.
import test from "node:test";
import assert from "node:assert/strict";
import { Surfaces, press, valueAt } from "../a2ui/surfaces.js";
import { Controls } from "../a2ui/controls.js";
import { DEFAULT_ADDRESS, Link } from "../a2ui/transport.js";

const send = (kind, surfaceId, body = {}) => ({ version: "1.0", [kind]: { surfaceId, ...body } });
const frame = (...messages) => JSON.stringify(messages.length === 1 ? messages[0] : messages);
const create = (id, components, dataModel = {}) => send("createSurface", id, { components, dataModel });
const update = (id, components) => send("updateComponents", id, { components });
const data = (id, path, value) => send("updateDataModel", id, { path, value });
const at = (path) => ({ "@path": path });
const text = (id, value) => ({ id, component: "Text", text: value });
const column = (...children) => ({ id: "root", component: "Column", children });
const field = (id, path, variant = "shortText") => ({ id, component: "TextField", label: id, value: at(path), variant });
const button = (id, context) => [{ id, component: "Button", child: `${id}Label`, action: { event: { name: id, context } } }, text(`${id}Label`, id)];
const sender = () => { const sent = []; return { sent, link: { send: async (message) => { sent.push(message); return { ok: true }; } } }; };
const click = (surfaces, link, surface, componentId, generation = surface.generation) => press(surfaces, link, { surfaceId: surface.id, componentId, token: surface.token, generation });

// A stand-in of gpui-kit's editors: the one-line editor takes out "\n" and "\r" (state.rs:3691). With `failFirst`,
// the first make() throws once, as a native failure would.
function editors({ failFirst = false } = {}) {
  const made = [];
  let calls = 0;
  const make = (spec, entry) => {
    calls += 1;
    if (failFirst && calls === 1) throw new Error("a native make failure");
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

test("review 3, major 1: each message is checked on the staged surface, also before a final delete", () => {
  const surfaces = new Surfaces();
  surfaces.apply(frame(create("A", [text("root", "A")])));
  const live = surfaces.get("A");
  assert.equal(surfaces.apply(frame(update("A", [{ id: "root", component: "Card", child: "root" }]), send("deleteSurface", "A"))).ok, false, "a cycle before a delete");
  surfaces.apply(frame(data("A", "/x", "x".repeat(40 * 1024))));
  assert.equal(surfaces.apply(frame(data("A", "/y", "y".repeat(40 * 1024)), send("deleteSurface", "A"))).ok, false, "a model over 64 KiB before a delete");
  assert.equal(surfaces.get("A"), live);
});

test("review 3, major 2: a refused frame writes nothing afterwards: no model, note, editor or stamp", () => {
  const surfaces = new Surfaces(), { made, make } = editors({ failFirst: true }), controls = new Controls(surfaces, make);
  surfaces.apply(frame(create("A", [column("note"), field("note", "/note")], { note: "A\nB" })));
  controls.sync();
  const a = surfaces.get("A"), stamp = [a.token, a.generation];
  const refused = frame(data("A", "/x", 1), update("A", [{ id: "root", component: "Chart" }]));
  assert.equal(surfaces.apply(refused).ok, false);
  // An earlier version synced the editors after each frame, also a refused one: even that sync writes nothing now.
  controls.sync();
  assert.deepEqual({ ...a.data }, { note: "A\nB" }, "no write of the model");
  assert.equal(a.notes.size, 0, "no note");
  assert.equal(controls.frame(refused).ok, false);
  assert.deepEqual([made.length, a.token, a.generation], [0, ...stamp], "no editor, token or generation");
  assert.match(a.error, /not changed/, "only the error line");
});

test("review 3, major 3: reads, writes and removals share one path rule: no index above 999, no length", () => {
  const surfaces = new Surfaces();
  surfaces.apply(frame(create("L", [text("root", "L")], { list: Array.from({ length: 1001 }, (_, index) => index), items: [] })));
  assert.equal(surfaces.apply(frame(data("L", "/list/1000", null))).ok, false, "a removal past index 999");
  assert.equal(surfaces.get("L").data.list.length, 1001);
  assert.equal(surfaces.apply(frame(data("L", "/items/length", null))).ok, false, "length is no member of a list");
  assert.equal(valueAt(surfaces.get("L"), "/items/length"), undefined, "a read of length");
});

test("review 3, major 4: an action waits while an editor shows other data, and a one-line field never rewrites a line break", async () => {
  const surfaces = new Surfaces(), { made, make } = editors(), controls = new Controls(surfaces, make), { sent, link } = sender();
  surfaces.apply(frame(create("F", [column("note", "long", "go"), field("note", "/note"), field("long", "/note", "longText"), ...button("go", { note: at("/note") })], { note: "" })));
  controls.sync();
  const [note, long] = made, f = surfaces.get("F");
  controls.focus(note.entry);
  note.type("draft");
  controls.change(note.entry);
  surfaces.apply(frame(data("F", "/note", "XYZ")));
  controls.sync();
  assert.equal(await click(surfaces, link, f, "go"), null, "the focused editor shows draft, the model holds XYZ");
  assert.match(f.notes.get("go"), /field note shows another text/);
  controls.blur(note.entry);
  surfaces.apply(frame(data("F", "/note", "A\nB")));
  controls.sync();
  assert.deepEqual([f.data.note, long.value()], ["A\nB", "A\nB"], "the one-line field does not rewrite the line break");
  assert.equal((await click(surfaces, link, f, "go"))?.action.context.note, "A\nB");
  assert.equal(sent.length, 1);
});

test("review 3, major 5: a draw cut by the depth limit sends nothing, nor does a click of an earlier draw", async () => {
  const surfaces = new Surfaces(), { sent, link } = sender();
  const chain = Array.from({ length: 64 }, (_, index) => ({ id: `c${index + 1}`, component: "Card", child: index === 63 ? "note" : `c${index + 2}` }));
  surfaces.apply(frame(create("D", [column("go", "c1"), ...button("go", { note: at("/note") }), ...chain, field("note", "/note")], { note: "deep" })));
  assert.equal(await click(surfaces, link, surfaces.get("D"), "go"), null, "the field at depth 65 is not drawn");
  // Two texts of 30,000 characters and one of 5,520 cut the draw; then a data-only update brings it under the budget.
  surfaces.apply(frame(create("G", [column("go", "t1", "t2", "t3", "note"), ...button("go", { note: at("/note") }), text("t1", at("/big")), text("t2", at("/big")), text("t3", "x".repeat(5520)), field("note", "/note")], { note: "n" })));
  surfaces.apply(frame(data("G", "/big", "w".repeat(30000))));
  const g = surfaces.get("G"), drawn = g.generation;
  surfaces.apply(frame(data("G", "/big", "")));
  assert.equal(await click(surfaces, link, g, "go", drawn), null, "a click of the cut draw");
  assert.equal(sent.length, 0);
});

test("review 3, major 6: a context that is a binding or a call, and a read of length, send nothing", async () => {
  const surfaces = new Surfaces(), { sent, link } = sender();
  surfaces.apply(frame(create("C", [column("dir", "call", "len", "count"), ...button("dir", at("/missing")), ...button("call", { "@call": "formatString", args: { value: "x" } }),
    ...button("len", { count: at("/items/length") }), text("count", at("/items/length"))], { items: [] })));
  for (const id of ["dir", "call", "len"]) assert.equal(await click(surfaces, link, surfaces.get("C"), id), null, id);
  assert.equal(sent.length, 0);
});

test("review 3, major 7: a close is confirmed only by a resolve or an exact host text", async () => {
  const play = async (error) => {
    const log = [], states = [];
    const link = new Link(DEFAULT_ADDRESS, { connect: async () => {
      log.push("connect");
      if (log.length > 1) link.stop();
      return { read: () => Promise.reject(new Error("WebSocket read failed: reset")), write: async () => {}, close: () => Promise.reject(error) };
    } });
    await link.run({ sleep: async (ms) => { log.push(`wait ${ms}`); }, onState: (state) => states.push(state) });
    return { log, last: states.at(-1), stop: await link.stop() };
  };
  for (const error of [new Error(""), new Error("WebSocket connection is closed, but this request was refused")]) {
    const { log, last, stop } = await play(error);
    assert.deepEqual([log, last.kind, stop.closed], [["connect"], "failed", false], JSON.stringify(error.message));
    assert.ok(last.reason, "the line says why");
  }
  // The exact text of a close that the host's actor ran, after which the socket is gone (websocket.rs:339).
  assert.deepEqual((await play(new Error("WebSocket close failed: Connection reset"))).log, ["connect", "wait 2000", "connect"]);
});
