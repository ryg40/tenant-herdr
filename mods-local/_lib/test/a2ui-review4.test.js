// node --test mods-local/_lib/test/a2ui-review4.test.js
// Moved from mods-local/a2ui/test/review4.test.js: regression checks of review 4 (majors 1 to 3)
// for _lib/a2ui modules used by owner-rail.
import test from "node:test";
import assert from "node:assert/strict";
import { Surfaces, press } from "../a2ui/surfaces.js";
import { Controls } from "../a2ui/controls.js";
import { surfaceTree, nodes } from "../a2ui/tree.js";

const send = (kind, surfaceId, body = {}) => ({ version: "1.0", [kind]: { surfaceId, ...body } });
const frame = (...messages) => JSON.stringify(messages.length === 1 ? messages[0] : messages);
const create = (id, components, dataModel = {}) => send("createSurface", id, { components, dataModel });
const data = (id, path, value) => send("updateDataModel", id, { path, value });
const at = (path) => ({ "@path": path });
const fmt = (value) => ({ "@call": "formatString", args: { value } });
const text = (id, value) => ({ id, component: "Text", text: value });
const column = (...children) => ({ id: "root", component: "Column", children });
const button = (id, context, extra = {}) => [{ id, component: "Button", child: `${id}Label`, action: { event: { name: id, context, ...extra.event } }, ...extra.props }, text(`${id}Label`, id)];
const sender = () => { const sent = []; return { sent, link: { send: async (message) => { sent.push(message); return { ok: true }; } } }; };
const click = (surfaces, link, surface, componentId) => press(surfaces, link, { surfaceId: surface.id, componentId, token: surface.token, generation: surface.generation });
const find = (surface, id) => [...nodes(surfaceTree(surface))].find((item) => item.id === id);

// A stand-in of gpui-kit's editors, as in a2ui-review3.test.js.
function editors() {
  const made = [];
  const make = (spec, entry) => {
    let value = String(spec.value);
    const editor = { entry, value: () => value, set_value: (next) => { value = String(next); }, release: () => true, selected_range: () => ({ start: 0, end: 0 }), set_selected_range: () => {}, focus: () => {} };
    made.push(editor);
    return editor;
  };
  return { made, make };
}

test("review 4, major 1: a check reads through the path resolver, so a refused path never passes", async () => {
  const surfaces = new Surfaces(), { sent, link } = sender();
  const rule = (condition) => ({ props: { "@checks": [{ condition, message: "Not yet." }] } });
  const required = (value) => ({ "@call": "required", args: { value } });
  surfaces.apply(frame(create("C", [
    column("length", "index", "format", "not"),
    ...button("length", {}, rule(required(at("/items/length")))),
    ...button("index", {}, rule(at("/list/1000"))),
    ...button("format", {}, rule(required(fmt("${/items/length}")))),
    ...button("not", {}, rule({ "@call": "not", args: { value: required(at("/items/length")) } })),
  ], { items: [], list: Array.from({ length: 1001 }, (_, index) => index === 1000) })));
  const c = surfaces.get("C");
  // An earlier version read each condition through the core's getData: "length" of [] is 0, and item 1000 is true.
  for (const id of ["length", "index", "format", "not"]) assert.equal(find(c, id).disabled, true, `the draw of ${id}`);
  for (const id of ["length", "index", "format", "not"]) await click(surfaces, link, c, id);
  assert.deepEqual(sent, [], "no press sends");
});

test("review 4, major 2: the picker shows the order that Submit sends, and holds a value that it cannot show", async () => {
  const surfaces = new Surfaces(), { sent, link } = sender();
  const options = [{ label: "A", value: "a" }, { label: "B", value: "b" }];
  surfaces.apply(frame(create("P", [
    column("pick", "raw", "go"), { id: "pick", component: "ChoicePicker", value: at("/pick"), options },
    text("raw", at("/pick")), ...button("go", { first: at("/pick/0") }),
  ], { pick: [] })));
  const p = surfaces.get("P");
  const cards = () => find(p, "pick").options.map(({ selected, order }) => ({ selected, order }));
  surfaces.apply(frame(data("P", "/pick", ["a", "b"])));
  const ab = cards();
  await click(surfaces, link, p, "go");
  surfaces.apply(frame(data("P", "/pick", ["b", "a"])));
  // An earlier version drew both lists as the same two selected cards, while Submit sent another first choice.
  assert.notDeepEqual(cards(), ab, "two orders draw differently");
  assert.deepEqual(cards(), [{ selected: true, order: 2 }, { selected: true, order: 1 }]);
  await click(surfaces, link, p, "go");
  assert.deepEqual(sent.map((message) => message.action.context.first), ["a", "b"], "each first choice is the card marked 1");
  // A value that names no option: the text shows it, the picker cannot, so Submit waits.
  surfaces.apply(frame(data("P", "/pick", ["a", "nope"])));
  await click(surfaces, link, p, "go");
  assert.equal(sent.length, 2, "a pick that names no option sends nothing");
  assert.match(p.notes.get("go"), /cannot show/);
  // A computed picker value shows no data of its inputs.
  surfaces.apply(frame(create("Q", [
    column("pick", "go"), { id: "pick", component: "ChoicePicker", value: fmt("${/item}"), options: [{ label: "Ready", value: '{"secret":"s3"}' }] },
    ...button("go", { secret: at("/item/secret") }),
  ], { item: { secret: "s3" } })));
  await click(surfaces, link, surfaces.get("Q"), "go");
  assert.equal(sent.length, 2, "the inputs of a formatString value are not shown");
});

test("review 4, major 3: one data model member has one spelling, so a focused editor holds Submit", async () => {
  const surfaces = new Surfaces(), { made, make } = editors(), controls = new Controls(surfaces, make), { sent, link } = sender();
  const panel = (id, template) => create(id, [
    column("fee", "shown", "go"), { id: "fee", component: "TextField", label: "Fee", value: at("/fee~0net") },
    text("shown", fmt(template)), ...button("go", {}, { event: { userMessage: fmt(template) } }),
  ], { "fee~net": "draft" });
  // An earlier version took "${/fee~net}" (a bare "~"), read the member "fee~net" through it, and compared the spellings as texts.
  const bare = controls.frame(frame(panel("A", "${/fee~net}")));
  assert.equal(bare.ok, false, "a ${...} part outside the grammar of a binding path is refused");
  assert.match(bare.errors[0], /not a JSON pointer/);
  // The spellings that the grammar keeps (relative, spaces) are the same path: the focused editor holds Submit.
  for (const [id, template] of [["B", "${fee~0net}"], ["C", "${ /fee~0net }"]]) {
    assert.equal(controls.frame(frame(panel(id, template))).ok, true);
    const surface = surfaces.get(id);
    controls.focus(made.at(-1).entry);
    controls.frame(frame(data(id, "/fee~0net", "final")));
    assert.deepEqual([find(surface, "shown").text, made.at(-1).value()], ["final", "draft"]);
    await click(surfaces, link, surface, "go");
    assert.match(surface.notes.get("go"), /shows another text/, template);
  }
  assert.deepEqual(sent, [], "Submit sends nothing that the focused editor does not show");
});
