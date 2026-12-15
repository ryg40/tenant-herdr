// node --test mods-local/_lib/test/editor-layout-edit.test.js
// layout.set writes the whole layout file of the person, so an edit of the editor must change the
// terminal blocks of its own stack and nothing else. And a block of another space must never be
// the one that shows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { featuresOf } from "../editor/features.js";
import { placedTerminals, selectCommands, editorNodes, termId, withTerminals } from "../editor/layout-edit.js";

const role = (id, name, more = {}) => ({ id, type: "block", content: { mod: "nvim-editor", props: { role: name } }, ...more });
// A personal layout: own sizes, an own block inside the column and one in the stack, own names that look alike.
const personal = () => ({
  id: "root", type: "row", theme: { light: "paper", dark: "moss" }, colors: { accent: "#a7b4c6" },
  floating: [{ id: "editor-sync", content: { mod: "nvim-editor", props: { role: "sync" } }, edge: "right", align: "end" }],
  children: [
    { id: "editor-notes", type: "block", content: { mod: "notes" }, size: { px: 211.5 } },
    { id: "work-body", type: "row", divider: { width: 1, color: "border" }, children: [
      { id: "work-main", type: "column", children: [{ id: "main", type: "block", content: { tab: "active", pane: { gap: 3 } } }] },
      { id: "editor", type: "column", hidden: true, size: { px: 517 }, children: [
        role("editor-tabs", "tabs"), { id: "mine", type: "block", content: { terminal: "t9" } },
        { id: "editor-terms", type: "stack", active: "editor-empty", children: [role("editor-empty", "empty"), { id: "own-child", type: "block", content: { mod: "notes" } }] },
        role("editor-status", "status"),
      ] },
      { id: "right", type: "stack", active: "right-panels", children: [{ id: "right-panels", type: "column", children: [role("editor-side", "side", { hidden: true })] }] },
    ] },
  ],
});

test("terminal blocks come and go in the stack only: every other node keeps its content", () => {
  const before = personal();
  const one = withTerminals(before, new Map([["a-1", "t3"], ["b-2", "t4"]]), "a-1");
  assert.deepEqual(before, personal());
  assert.deepEqual([...placedTerminals(editorNodes(one).terms)], [["a-1", "t3"], ["b-2", "t4"]]);
  // After the last editor is gone the tree is the one from before.
  assert.deepEqual(withTerminals(one, new Map(), "a-1"), personal());
  // A changed address replaces that block only.
  const moved = withTerminals(one, new Map([["a-1", "t3"], ["b-2", "t7"]]), "a-1");
  assert.deepEqual(withTerminals(moved, new Map(), null), personal());
  assert.equal(withTerminals(one, new Map([["a-1", "t3"], ["b-2", "t4"]]), "b-2"), null);
});

test("the stack never shows the block of another space or of a terminal that is gone", () => {
  const tree = withTerminals(personal(), new Map([["a-1", "t3"], ["b-2", "t4"]]), "a-1");
  const nodes = editorNodes(tree);
  const child = (editors, shown) => selectCommands(nodes, editors, shown)[0]?.[1].child ?? editorNodes(tree).terms.active;
  const live = new Map([["a-1", "t3"], ["b-2", "t4"]]);
  assert.equal(child(live, "a-1"), termId("a-1"));
  assert.equal(child(live, "b-2"), termId("b-2"));
  for (const shown of ["c-3", null, undefined]) assert.equal(child(live, shown), "editor-empty");
  // The terminal of the block ended, or its address now belongs to another program.
  assert.equal(child(new Map([["b-2", "t4"]]), "a-1"), "editor-empty");
  assert.equal(child(new Map([["a-1", "t30"], ["b-2", "t4"]]), "a-1"), "editor-empty");
  // Removing the shown block shows the empty view, not its neighbour.
  assert.equal(editorNodes(withTerminals(tree, new Map([["b-2", "t4"]]), "a-1")).terms.active, "editor-empty");
});

const selectedChild = (commands) => commands.find(([name]) => name === "layout.select")?.[1].child;

const previewOptions = (patch) => ({
  features: featuresOf({ enabled: true, ...patch }),
  modes: { a: true },
  state: { buffers: [{ path: "/docs/README.md", current: true }] },
});

test("neither placement nor selection can show preview with either switch off", () => {
  const tree = personal();
  editorNodes(tree).terms.children.push(role("editor-preview", "preview"));
  const live = new Map([["a", "t3"]]);
  const active = editorNodes(withTerminals(tree, live, "a", previewOptions()));
  assert.equal(active.terms.active, "editor-preview");
  for (const patch of [{ preview: false }, { enabled: false }]) {
    const off = previewOptions(patch);
    assert.equal(editorNodes(withTerminals(tree, live, "a", off)).terms.active, termId("a"));
    assert.equal(selectedChild(selectCommands(active, live, "a", off)), termId("a"));
  }
});

test("an older layout without a preview block ignores a saved preview mode", () => {
  const tree = personal();
  const live = new Map([["a", "t3"]]);
  const nodes = editorNodes(withTerminals(tree, live, "a", previewOptions()));
  assert.equal(nodes.terms.active, termId("a"));
  nodes.terms.active = "editor-empty";
  assert.equal(selectedChild(selectCommands(nodes, live, "a", previewOptions())), termId("a"));
});

test("a layout without the fixed nodes is never edited", () => {
  for (const gone of ["editor", "editor-terms", "editor-empty", "editor-side"]) {
    const strip = (node) => (node.children ? { ...node, children: node.children.filter((c) => c.id !== gone).map(strip) } : node);
    assert.equal(editorNodes(strip(personal())), null);
    assert.equal(withTerminals(strip(personal()), new Map([["a-1", "t3"]]), "a-1"), null);
  }
});
