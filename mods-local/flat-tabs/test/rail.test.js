// node --test mods-local/flat-tabs/test/*.test.js
// The right-rail buttons of the tab bar: a click shows or hides the block that it names.
import test from "node:test";
import assert from "node:assert/strict";
import { RAIL, railCommands, editorButtonState, EDITOR_COMMAND } from "../rail-buttons.js";

const files = RAIL.find((entry) => entry.id === "tree");

// A layout whose rail shows the Files block under its own id (not `tree`), so only its mod finds it.
const layoutWith = (content, hidden = false) => ({
  id: "root",
  type: "row",
  children: [
    { id: "main", type: "block", content: { tab: "active" } },
    { id: "right", type: "column", children: [
      { id: "rail-tree", type: "block", content, hidden },
      { id: "walkr", type: "block", content: { mod: "walkr" } },
    ] },
  ],
});

test("the Files button finds a Files block of the rail copy rail-files, and of the shipped files", () => {
  for (const mod of ["rail-files", "files"]) {
    assert.deepEqual(railCommands(layoutWith({ mod }), files), [["layout.hide", { id: "rail-tree" }]], mod);
    assert.deepEqual(railCommands(layoutWith({ mod }, true), files), [["layout.show", { id: "rail-tree" }]], mod);
  }
  // A block of another mod, or one that shows no mod, is not the Files block: the click runs nothing.
  assert.deepEqual(railCommands(layoutWith({ mod: "artifacts" }), files), []);
  assert.deepEqual(railCommands(layoutWith({ tab: "active" }), files), []);
});

test("the Editor button shows only when editor.features.enabled is true and tracks the editor column", () => {
  const tree = (editorHidden) => ({
    id: "root",
    type: "row",
    children: [
      { id: "work-main", type: "column", children: [{ id: "main", type: "block", content: { tab: "active" } }] },
      { id: "editor", type: "column", hidden: editorHidden, children: [] },
    ],
  });
  for (const off of [undefined, null, {}, { enabled: false }, { enabled: "yes" }]) {
    assert.equal(editorButtonState(tree(false), off), null);
  }
  assert.deepEqual(editorButtonState(tree(true), { enabled: true }), { command: EDITOR_COMMAND, on: false });
  assert.deepEqual(editorButtonState(tree(false), { enabled: true }), { command: EDITOR_COMMAND, on: true });
  assert.deepEqual(editorButtonState(layoutWith({ mod: "rail-files" }), { enabled: true }), { command: EDITOR_COMMAND, on: false });
});

test("hiding the last rail panel keeps the right rail open when editor-side is visible, and hides it when editor-side is hidden", () => {
  const tree = (editorSideHidden) => ({
    id: "root",
    type: "row",
    children: [
      { id: "main", type: "block", content: { tab: "active" } },
      { id: "right", type: "column", children: [
        { id: "tree", type: "block", content: { mod: "rail-files" } },
        { id: "editor-side", type: "block", hidden: editorSideHidden, content: { mod: "nvim-editor", props: { role: "side" } } },
      ] },
    ],
  });
  assert.deepEqual(railCommands(tree(false), files), [["layout.hide", { id: "tree" }]]);
  assert.deepEqual(railCommands(tree(true), files), [["layout.hide", { id: "tree" }], ["layout.hide", { id: "right" }]]);
});
