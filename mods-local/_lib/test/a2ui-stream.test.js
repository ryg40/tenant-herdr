// node --test mods-local/_lib/test/a2ui-stream.test.js
// Moved from mods-local/a2ui/test/stream.test.js: regression checks B1 and M2 to M7 for _lib/a2ui
// modules used by owner-rail. No network and no timer: the sockets and editors are small stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { STREAM_LIMITS, Surfaces, actionMessage, press, writeInput } from "../a2ui/surfaces.js";
import { Controls } from "../a2ui/controls.js";
import { surfaceTree } from "../a2ui/tree.js";
import { DEFAULT_ADDRESS, Link } from "../a2ui/transport.js";

const send = (kind, surfaceId, body = {}) => ({ version: "1.0", [kind]: { surfaceId, ...body } });
const frame = (...messages) => JSON.stringify(messages.length === 1 ? messages[0] : messages);
const text = (id, value) => ({ id, component: "Text", text: value });
const button = (context) => [{ id: "go", component: "Button", child: "label", action: { event: { name: "go", context } } }, text("label", "Go")];

// A stand-in of InputState: value, set_value, release, selection and focus.
function editors() {
  const made = [];
  const make = (spec, entry) => {
    let value = spec.value;
    const editor = {
      spec, entry, released: false, writes: 0, focused: false,
      value: () => value, set_value: (next) => { value = next; editor.writes += 1; }, type: (next) => { value = next; },
      release: () => { editor.released = true; return true; }, selected_range: () => ({ start: 1, end: 1 }), set_selected_range: () => {}, focus: () => { editor.focused = true; },
    };
    made.push(editor);
    return editor;
  };
  return { made, make };
}

test("B1: the stream holds at most its surfaces and model, and a refusal keeps the last good state", () => {
  const surfaces = new Surfaces({ ...STREAM_LIMITS, surfaces: 2, modelBytes: 256 });
  const input = { id: "root", component: "TextField", label: "T", value: { "@path": "/t" } };
  assert.equal(surfaces.apply(frame(send("createSurface", "a", { components: [input] }))).ok, true);
  assert.equal(surfaces.apply(frame(send("createSurface", "b"))).ok, true, "a waiting surface counts");
  assert.equal(surfaces.apply(frame(send("createSurface", "c"))).ok, false, "over capacity");
  assert.equal(surfaces.apply(frame(send("updateDataModel", "d", { path: "/x", value: 1 }))).ok, false, "an unknown ID");
  assert.deepEqual(surfaces.list().map((surface) => surface.id), ["a", "b"], "no card for a refused ID");
  assert.match(surfaces.error, /Surface d refused/);
  assert.equal(surfaces.apply(frame(send("updateDataModel", "a", { path: "/x", value: "x".repeat(200) }))).ok, true);
  assert.equal(surfaces.apply(frame(send("updateDataModel", "a", { path: "/y", value: "y".repeat(200) }))).ok, false, "over the model bytes");
  assert.equal(surfaces.apply(frame(send("updateDataModel", "a", { path: "/p".repeat(33), value: 1 }))).ok, false, "a path of 33 steps");
  let deep = 1;
  for (let level = 0; level < 31; level += 1) deep = { k: deep };
  // The depth alone: a stream with the default byte limit, so that the 256-byte cap plays no part (review 2).
  const roomy = new Surfaces();
  roomy.apply(frame(send("createSurface", "a", { components: [input] })));
  assert.equal(roomy.apply(frame(send("updateDataModel", "a", { path: "/q/r", value: deep }))).ok, false, "a model of 33 levels");
  assert.equal(writeInput(surfaces.get("a"), "root", "w".repeat(300), surfaces.limits), false, "a local write over the model bytes");
  assert.deepEqual(Object.keys(surfaces.get("a").data), ["x"]);
  assert.equal(surfaces.apply(frame(send("updateDataModel", "a", { path: "/z", value: 1 }))).ok, true, "a still takes a good write");
});

test("M2: a bare create takes its tree in later frames; a second create and an unknown delete are refused", () => {
  const surfaces = new Surfaces();
  assert.equal(surfaces.apply(frame(send("createSurface", "late"))).ok, true);
  assert.deepEqual(surfaces.get("late").missing, ["root"]);
  assert.equal(surfaceTree(surfaces.get("late")).root, null);
  assert.equal(surfaces.apply(frame(send("updateComponents", "late", { components: [{ id: "root", component: "Column", children: ["hello"] }] }))).ok, true);
  assert.deepEqual(surfaces.get("late").missing, ["hello"]);
  assert.equal(surfaces.apply(frame(send("updateComponents", "late", { components: [text("hello", "Hi")] }))).ok, true);
  assert.deepEqual(surfaces.get("late").missing, []);
  const drawn = JSON.stringify(surfaceTree(surfaces.get("late")));
  assert.equal(surfaces.apply(frame(send("updateComponents", "late", { components: [{ id: "hello", component: "Card", child: "root" }] }))).ok, false, "a cycle");
  assert.equal(surfaces.apply(frame(send("createSurface", "late", { components: [text("root", "Other")] }))).ok, false, "a second create");
  assert.equal(JSON.stringify(surfaceTree(surfaces.get("late"))), drawn);
  assert.equal(surfaces.apply(frame(send("deleteSurface", "ghost"))).ok, false);
  assert.match(surfaces.error, /ghost/);
});

test("M3: updateDataModel replaces the root on /, takes a key out on null, and needs a value", () => {
  const surfaces = new Surfaces();
  surfaces.apply(frame(send("createSurface", "d", { components: [text("root", "x")], dataModel: { locked: true } })));
  assert.equal(surfaces.apply(frame(send("updateDataModel", "d", { path: "/", value: { b: 2, c: 3 } }))).ok, true);
  assert.deepEqual(surfaces.get("d").data, { b: 2, c: 3 });
  assert.equal(surfaces.apply(frame(send("updateDataModel", "d", { path: "/b", value: null }))).ok, true);
  assert.deepEqual(surfaces.get("d").data, { c: 3 });
  assert.equal(surfaces.apply(frame(send("updateDataModel", "d", { path: "/c" }))).ok, false);
  assert.deepEqual(surfaces.get("d").data, { c: 3 });
});

test("M4: a delete ends the editors, clicks, sends and notes of a surface lifetime, also in one batch", async () => {
  const surfaces = new Surfaces(), { made, make } = editors(), controls = new Controls(surfaces, make);
  const form = send("createSurface", "f", { components: [
    { id: "root", component: "Column", children: ["name", "go"] },
    { id: "name", component: "TextField", label: "Name", value: { "@path": "/name" } }, ...button({ name: { "@path": "/name" } })], dataModel: { name: "" } });
  surfaces.apply(frame(form));
  controls.sync();
  const old = surfaces.get("f"), [first] = made;
  controls.focus(first.entry);
  first.type("typed");
  controls.change(first.entry);
  const sent = [];
  let finish;
  const link = { send: (message) => { sent.push(message); return new Promise((done) => { finish = done; }); } };
  const held = press(surfaces, link, { surfaceId: "f", componentId: "go", token: old.token, generation: old.generation });
  surfaces.apply(frame(send("deleteSurface", "f"), form));
  controls.sync();
  const fresh = surfaces.get("f");
  assert.notEqual(fresh.token, old.token);
  assert.equal(first.released, true);
  assert.equal(made.at(-1).value(), "", "a fresh editor with the fresh text");
  first.type("stale");
  assert.equal(controls.change(first.entry), false);
  assert.equal(fresh.data.name, "");
  assert.equal(await press(surfaces, link, { surfaceId: "f", componentId: "go", token: old.token, generation: fresh.generation }), null, "an old click");
  finish({ ok: true });
  await held;
  assert.equal(sent.length, 1);
  assert.equal(fresh.notes.size, 0, "no note of the old send");
});

test("M5: an editor shows what an action sends: blur, a second field, a redraw, a new placeholder", () => {
  const surfaces = new Surfaces(), { made, make } = editors(), controls = new Controls(surfaces, make);
  const field = (id, placeholder) => ({ id, component: "TextField", label: id, value: { "@path": "/note" }, placeholder });
  surfaces.apply(frame(send("createSurface", "n", { components: [
    { id: "root", component: "Column", children: ["note", "copy", "go"] }, field("note", "First"), field("copy", "Copy"),
    ...button({ note: { "@path": "/note" } })], dataModel: { note: "" } })));
  controls.sync();
  const [note, copy] = made;
  controls.focus(note.entry);
  note.type("draft");
  controls.change(note.entry);
  assert.equal(copy.value(), "draft", "the other field follows a local write");
  surfaces.apply(frame(send("updateDataModel", "n", { path: "/note", value: "confirmed" })));
  controls.sync();
  const writes = note.writes;
  controls.sync();
  assert.equal(note.writes, writes, "a redraw leaves the focused editor alone");
  assert.equal(note.value(), "draft");
  controls.blur(note.entry);
  assert.equal(note.value(), "confirmed");
  assert.equal(actionMessage(surfaces.get("n"), "go").message.action.context.note, note.value());
  surfaces.apply(frame(send("updateComponents", "n", { components: [field("note", "Second")] })));
  controls.sync();
  assert.equal(note.released, true);
  assert.equal(made.at(-1).spec.placeholder, "Second");
});

test("M6: an action that reads the whole model or is too large sends nothing", async () => {
  const surfaces = new Surfaces();
  const big = { "@path": "/big" };
  const contexts = [{ all: { "@path": "" } }, { all: { "@path": "/" } }, { all: { "@call": "formatString", "args": { "value": "${/}" } } }, { a: big, b: big, c: big }];
  contexts.forEach((context, index) => surfaces.apply(frame(send("createSurface", `e${index}`, { components: [
    { id: "root", component: "Column", children: ["go"] }, ...button(context)], dataModel: { big: "y".repeat(6000) } }))));
  const sent = [];
  const link = { send: async (message) => { sent.push(message); return { ok: true }; } };
  for (const [index] of contexts.entries()) {
    const surface = surfaces.get(`e${index}`);
    assert.equal(await press(surfaces, link, { surfaceId: surface.id, componentId: "go", token: surface.token, generation: surface.generation }), null);
    assert.match(surface.notes.get("go"), /^Not sent/);
  }
  assert.equal(sent.length, 0);
});

test("M7: a frame hook that throws closes its own socket before the next connect", async () => {
  const log = [];
  let count = 0;
  const socket = (number) => {
    let reject = null;
    return {
      read: () => (number === 1 ? Promise.resolve("{}") : new Promise((_done, fail) => { reject = fail; })),
      write: async () => {},
      close: async () => { await null; log.push(`close ${number}`); reject?.(new Error("closed")); },
    };
  };
  const link = new Link(DEFAULT_ADDRESS, { connect: async () => { count += 1; log.push(`connect ${count}`); return socket(count); } });
  await link.run({
    sleep: async (ms) => { log.push(`wait ${ms}`); },
    onOpen: () => { if (count === 2) link.stop(); },
    onFrame: () => { throw new Error("a sync error"); },
  });
  assert.deepEqual(log, ["connect 1", "close 1", "wait 2000", "connect 2", "close 2"]);
});
