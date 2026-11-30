import test from "node:test";
import assert from "node:assert/strict";
import { RAIL_MARKS, RAIL_MARK_MAX_AGE_MS, railMark } from "../rail-mark.js";
import { RAIL, railClick } from "../rail-buttons.js";

const NOW = 1_700_000_000_000;

test("shows a mark for a fresh count of 1 or more while not open", () => {
  assert.equal(railMark({ count: 1, at: NOW }, NOW, false), "1");
  assert.equal(railMark({ count: 9, at: NOW - RAIL_MARK_MAX_AGE_MS }, NOW, false), "9");
  assert.equal(railMark({ count: 10, at: NOW - 60_000 }, NOW, false), "9+");
  assert.equal(railMark({ count: 0, at: NOW }, NOW, false), null);
});

test("shows no mark while open", () => {
  assert.equal(railMark({ count: 3, at: NOW }, NOW, true), null);
});

test("shows no mark for a stale value", () => {
  assert.equal(railMark({ count: 2, at: NOW - 180_000 - 1 }, NOW, false), null);
});

test("shows no mark for a value older than the bar start time", () => {
  assert.equal(railMark({ count: 2, at: NOW - 1 }, NOW, false, NOW), null);
  assert.equal(railMark({ count: 2, at: NOW }, NOW, false, NOW), "2");
});

test("shows no mark for malformed values", () => {
  for (const bad of [
    null,
    { at: NOW },
    { count: 1 },
    { count: 1.5, at: NOW },
  ]) {
    assert.equal(railMark(bad, NOW, false), null);
  }
});

test("todo-panel publishes an overdue mark while hidden and opens without a browser page request", () => {
  const entry = RAIL.find((e) => e.mod === "todo-panel");
  assert.equal(RAIL_MARKS["todo-panel"]?.key, "todo-panel.overdue");
  const root = {
    id: "root",
    type: "row",
    children: [
      { id: "main", type: "block", content: { tab: "active" } },
      { id: "right", type: "column", children: [
        { id: "todo-panel", type: "block", hidden: true, content: { mod: "todo-panel" } },
      ] },
    ],
  };
  const click = railClick(root, entry, { count: 3, at: NOW }, NOW, NOW - 1000, null);
  assert.deepEqual(click, { commands: [["layout.show", { id: "todo-panel" }]], request: null, folds: null });
});
