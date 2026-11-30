// The fold of a rail block: a click folds it to its header and keeps its size; the next click gives the size back.
import test from "node:test";
import assert from "node:assert/strict";
import { foldCommands, isFolded, railBlock } from "../fold.js";

const tree = (size) => ({ id: "root", children: [
  { id: "panel", children: [{ id: "left", type: "block", content: { mod: "demo" } }] },
  { id: "right", type: "stack", children: [{ id: "right-panels", children: [
    { id: "other", type: "block", size: { weight: 2 }, content: { mod: "files" } },
    { id: "box", type: "block", size, content: { mod: "demo" } }] }] }] });

test("a click folds the block of the rail to its header, and the next click restores its size", () => {
  const open = tree({ weight: 3 });
  assert.equal(railBlock(open, "demo").id, "box");
  const fold = foldCommands(open, "demo", 42, { other: { px: 300 }, junk: "x" });
  assert.deepEqual(fold.commands, [["layout.resize", { id: "box", px: 42 }]]);
  assert.deepEqual(fold.saved, { other: { px: 300 }, box: { weight: 3 } });
  const folded = tree({ px: 42 });
  assert.equal(isFolded(railBlock(folded, "demo"), 42), true);
  const back = foldCommands(folded, "demo", 42, fold.saved);
  assert.deepEqual(back.commands, [["layout.resize", { id: "box", weight: 3 }]]);
  assert.deepEqual(back.saved, { other: { px: 300 } });
});

test("of two blocks of a mod in the rail, the click folds the block whose id is the mod name", () => {
  const rail = { id: "root", children: [{ id: "right", type: "stack", children: [
    { id: "box", type: "block", size: { weight: 1 }, content: { mod: "demo" } },
    { id: "demo", type: "block", size: { weight: 2 }, content: { mod: "demo" } }] }] };
  assert.equal(railBlock(rail, "demo").id, "demo");
  assert.deepEqual(foldCommands(rail, "demo", 42, {}).commands, [["layout.resize", { id: "demo", px: 42 }]]);
});

test("a folded block with no kept size opens with weight 1, and a mod outside the rail folds nothing", () => {
  assert.deepEqual(foldCommands(tree({ px: 42 }), "demo", 42, null).commands, [["layout.resize", { id: "box", weight: 1 }]]);
  assert.deepEqual(foldCommands(tree(undefined), "demo", 42, undefined).saved, { box: { weight: 1 } });
  assert.equal(foldCommands(tree({ weight: 1 }), "absent", 42, {}), null);
});
