// node --test mods-local/rail-resize/test/*.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { RAIL } from "../../_lib/rail-panels.js";
import { railClick } from "../../flat-tabs/rail-buttons.js";
import {
  DRAG_COLLAPSE_PX,
  DRAG_EXPAND_PX,
  OPEN_STATES,
  RAIL_STATES,
  commandsForState,
  cycleRail,
  dragSyncPlan,
  isRailCollapsed,
  openPanelFromStrip,
  planRailRestore,
  resolveRailState,
} from "../../_lib/rail-resize.js";

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function applyCommands(tree, commands) {
  for (const [name, args] of commands) {
    if (name === "layout.show" || name === "layout.hide") {
      const target = findNode(tree, args.id);
      assert.ok(target, `missing node for ${name}: ${args.id}`);
      target.hidden = name === "layout.hide";
    } else if (name === "layout.select") {
      const stack = findNode(tree, args.stack);
      assert.equal(stack?.type, "stack", `missing stack: ${args.stack}`);
      stack.active = args.child;
    } else if (name === "layout.resize") {
      const target = findNode(tree, args.id);
      assert.ok(target, `missing node for layout.resize: ${args.id}`);
      if (typeof args.weight === "number") target.size = { weight: args.weight };
      else if (typeof args.px === "number") target.size = { px: args.px };
    }
  }
}

function makeLayout() {
  return {
    id: "root",
    type: "row",
    children: [
      { id: "sidebar", type: "column", size: { px: 260 }, children: [] },
      {
        id: "work-body",
        type: "row",
        children: [
          { id: "work-main", type: "column", children: [{ id: "main", type: "block", content: { tab: "active" } }] },
          {
            id: "right",
            type: "stack",
            active: "right-panels",
            size: { px: 340 },
            children: [
              {
                id: "right-panels",
                type: "column",
                children: [
                  { id: "tree", type: "block", content: { mod: "rail-files" } },
                  { id: "artifacts", type: "block", content: { mod: "artifacts" }, hidden: true },
                  { id: "walkr", type: "block", content: { mod: "walkr" } },
                ],
              },
              {
                id: "right-strip",
                type: "column",
                children: [{ id: "rail-strip", type: "block", content: { mod: "rail-resize", props: { view: "strip" } } }],
              },
            ],
          },
        ],
      },
    ],
  };
}

function railShare(tree) {
  const main = findNode(tree, "work-main");
  const right = findNode(tree, "right");
  const mw = main.size?.weight ?? 1;
  const rw = right.size?.weight;
  return rw / (mw + rw);
}

test("a click sequence cycles through half, third, quarter, collapsed and back to half without hiding any node", () => {
  const tree = makeLayout();
  let stored = null;
  const visited = [];
  const expectedShares = { half: 1 / 2, third: 1 / 3, quarter: 1 / 4 };

  for (let i = 0; i < 5; i += 1) {
    const step = cycleRail(tree, stored, "tenant-hairline");
    visited.push(step.state);
    if (step.state === "collapsed") {
      assert.equal(step.commands.some(([name]) => name === "layout.hide"), false, "collapsed must hide no node");
    }
    applyCommands(tree, step.commands);
    stored = step.saved;

    const main = findNode(tree, "work-main");
    const right = findNode(tree, "right");
    assert.ok(!main.hidden, "main area stays visible");
    assert.ok(!right.hidden, "right rail stays visible");

    if (step.state === "collapsed") {
      assert.equal(isRailCollapsed(tree), true);
      assert.ok(!findNode(tree, "tree").hidden, "open panels keep their hidden flags");
    } else {
      assert.equal(isRailCollapsed(tree), false);
      assert.ok(Math.abs(railShare(tree) - expectedShares[step.state]) < 1e-6, `share for ${step.state}`);
    }
  }

  assert.deepEqual(visited, ["half", "third", "quarter", "collapsed", "half"]);

  // A manual drag adjusts the weights; the next click still advances to the next state in the cycle.
  findNode(tree, "work-main").size = { weight: 1.4 };
  findNode(tree, "right").size = { weight: 0.6 };
  const afterDrag = cycleRail(tree, stored, "tenant-hairline");
  assert.equal(afterDrag.state, "third");
  applyCommands(tree, afterDrag.commands);
  assert.ok(Math.abs(railShare(tree) - 1 / 3) < 1e-6);

  // Clicking a panel icon in the collapsed strip reopens at the last open state with that panel shown.
  stored = afterDrag.saved;
  const toQuarter = cycleRail(tree, stored, "tenant-hairline");
  applyCommands(tree, toQuarter.commands);
  const toCollapsed = cycleRail(tree, toQuarter.saved, "tenant-hairline");
  applyCommands(tree, toCollapsed.commands);
  const artifacts = RAIL.find((e) => e.id === "artifacts");
  const reopen = openPanelFromStrip(tree, artifacts, toCollapsed.saved, "tenant-hairline", null);
  assert.equal(reopen.state, "quarter");
  applyCommands(tree, reopen.commands);
  assert.equal(isRailCollapsed(tree), false);
  assert.equal(findNode(tree, "artifacts").hidden, false);
  assert.ok(Math.abs(railShare(tree) - 1 / 4) < 1e-6);
});

test("the strip restores a folded bare Files panel at either header height", () => {
  const files = RAIL.find((entry) => entry.id === "tree");
  for (const min of [32, 42]) {
    const tree = makeLayout();
    const block = findNode(tree, "tree");
    block.content.props = { bare: true };
    block.min = min;
    block.size = { px: min };
    applyCommands(tree, commandsForState(tree, "collapsed"));
    const step = openPanelFromStrip(tree, files, null, null, { tree: { px: 300 } });
    applyCommands(tree, step.commands);
    assert.deepEqual(block.size, { px: 300 });
    assert.deepEqual(step.folds, {});
  }
});

test("a damaged stored state falls back to a valid state without breaking the rail", () => {
  const damagedValues = [
    "corrupt",
    42,
    true,
    [],
    {},
    { "tenant-hairline": "bad" },
    { "tenant-hairline": [] },
    { "tenant-hairline": { state: "fifth", lastOpen: "collapsed" } },
    { "tenant-hairline": { state: null, lastOpen: -1 } },
    { "tenant-hairline": { state: "collapsed", lastOpen: "bogus" } },
  ];

  for (const damaged of damagedValues) {
    const openTree = makeLayout();
    const resolvedOpen = resolveRailState(openTree, damaged, "tenant-hairline");
    assert.ok(OPEN_STATES.includes(resolvedOpen.lastOpen), `valid lastOpen for ${JSON.stringify(damaged)}`);
    assert.ok(RAIL_STATES.includes(resolvedOpen.next), `valid next for ${JSON.stringify(damaged)}`);
    const nextStep = cycleRail(openTree, damaged, "tenant-hairline");
    assert.ok(RAIL_STATES.includes(nextStep.state));
    assert.ok(nextStep.commands.length > 0);
    applyCommands(openTree, nextStep.commands);
    assert.ok(!findNode(openTree, "work-main").hidden);

    const collapsedTree = makeLayout();
    applyCommands(collapsedTree, commandsForState(collapsedTree, "collapsed"));
    const resolvedCollapsed = resolveRailState(collapsedTree, damaged, "tenant-hairline");
    assert.equal(resolvedCollapsed.state, "collapsed");
    assert.ok(OPEN_STATES.includes(resolvedCollapsed.lastOpen));
    assert.ok(RAIL_STATES.includes(resolvedCollapsed.next));

    const artifacts = RAIL.find((e) => e.id === "artifacts");
    const reopen = openPanelFromStrip(collapsedTree, artifacts, damaged, "tenant-hairline", null);
    assert.ok(OPEN_STATES.includes(reopen.state));
    applyCommands(collapsedTree, reopen.commands);
    assert.equal(isRailCollapsed(collapsedTree), false);
    assert.equal(findNode(collapsedTree, "artifacts").hidden, false);
  }
});

test("hand drag below usable panel width snaps to the collapsed strip and keeps lastOpen without fighting click commands", () => {
  const tree = makeLayout();
  let stored = null;

  // Enter quarter split so lastOpen is "quarter".
  for (let i = 0; i < 3; i += 1) {
    const step = cycleRail(tree, stored, "tenant-hairline");
    applyCommands(tree, step.commands);
    stored = step.saved;
  }

  // Preset split stays open even when the measured width is narrow (e.g. narrow window or stale frame).
  assert.equal(dragSyncPlan(tree, stored, "tenant-hairline", DRAG_COLLAPSE_PX - 20), null);

  // Hand-dragging a weighted open rail below DRAG_COLLAPSE_PX snaps to collapsed and keeps lastOpen.
  findNode(tree, "work-main").size = { weight: 3.7 };
  findNode(tree, "right").size = { weight: 0.3 };
  const weightedSnap = dragSyncPlan(tree, stored, "tenant-hairline", DRAG_COLLAPSE_PX - 20);
  assert.equal(weightedSnap?.action, "collapse");
  assert.equal(weightedSnap.lastOpen, "quarter");
  applyCommands(tree, weightedSnap.commands);
  stored = weightedSnap.saved;
  assert.equal(isRailCollapsed(tree), true);
  assert.equal(resolveRailState(tree, stored, "tenant-hairline").lastOpen, "quarter");

  // A small drag on the collapsed strip below DRAG_EXPAND_PX stays collapsed; dragging to DRAG_EXPAND_PX opens panels.
  findNode(tree, "right").size = { px: DRAG_EXPAND_PX - 20 };
  const stripNudge = dragSyncPlan(tree, stored, "tenant-hairline", DRAG_EXPAND_PX - 20);
  assert.equal(stripNudge?.action, "snap-strip");
  applyCommands(tree, stripNudge.commands);
  assert.equal(isRailCollapsed(tree), true);

  findNode(tree, "right").size = { px: DRAG_EXPAND_PX + 40 };
  const stripExpand = dragSyncPlan(tree, stored, "tenant-hairline", DRAG_EXPAND_PX + 40);
  assert.equal(stripExpand?.action, "expand");
  applyCommands(tree, stripExpand.commands);
  assert.equal(isRailCollapsed(tree), false);
  assert.equal(dragSyncPlan(tree, stored, "tenant-hairline", DRAG_EXPAND_PX + 40), null);

  // Hand-dragging a pixel-sized open rail below DRAG_COLLAPSE_PX also snaps to collapsed and keeps lastOpen.
  findNode(tree, "right").size = { px: DRAG_COLLAPSE_PX - 10 };
  const pxSnap = dragSyncPlan(tree, stored, "tenant-hairline", DRAG_COLLAPSE_PX - 10);
  assert.equal(pxSnap?.action, "collapse");
  assert.equal(pxSnap.lastOpen, "quarter");
  applyCommands(tree, pxSnap.commands);
  stored = pxSnap.saved;
  assert.equal(isRailCollapsed(tree), true);

  // Expanding via button click or strip icon never produces an intermediate state that snaps back to collapsed.
  const openStep = cycleRail(tree, stored, "tenant-hairline");
  for (const cmd of openStep.commands) {
    applyCommands(tree, [cmd]);
    assert.equal(dragSyncPlan(tree, openStep.saved, "tenant-hairline", 44), null);
  }
  assert.equal(isRailCollapsed(tree), false);

  // Collapsing via button click never produces an intermediate state that expands back to panels.
  const collapseStep = commandsForState(tree, "collapsed");
  for (const cmd of collapseStep) {
    applyCommands(tree, [cmd]);
    const mid = dragSyncPlan(tree, { "tenant-hairline": { state: "collapsed", lastOpen: "half" } }, "tenant-hairline", 340);
    assert.notEqual(mid?.action, "expand");
  }
  assert.equal(isRailCollapsed(tree), true);

  // Reopening from a strip icon also never fights dragSyncPlan between commands.
  const artifacts = RAIL.find((e) => e.id === "artifacts");
  const stripClick = openPanelFromStrip(tree, artifacts, stored, "tenant-hairline", null);
  for (const cmd of stripClick.commands) {
    applyCommands(tree, [cmd]);
    assert.equal(dragSyncPlan(tree, stripClick.saved, "tenant-hairline", 44), null);
  }
  assert.equal(isRailCollapsed(tree), false);
  assert.equal(findNode(tree, "artifacts").hidden, false);
});

test("a tab-bar hide click on a collapsed rail does not widen it while a show click restores the rail", () => {
  const files = RAIL.find((e) => e.id === "tree");
  const artifacts = RAIL.find((e) => e.id === "artifacts");
  const stored = { "tenant-hairline": { state: "collapsed", lastOpen: "quarter" } };

  // Legacy collapsed rail (no right-strip, narrowed to strip width) with Files shown and Artifactr hidden.
  const legacy = {
    id: "root",
    type: "row",
    children: [
      { id: "work-main", type: "column", children: [{ id: "main", type: "block", content: { tab: "active" } }] },
      {
        id: "right",
        type: "column",
        size: { px: 44 },
        children: [
          { id: "tree", type: "block", content: { mod: "rail-files" } },
          { id: "artifacts", type: "block", content: { mod: "artifacts" }, hidden: true },
          { id: "walkr", type: "block", content: { mod: "walkr" } },
        ],
      },
    ],
  };

  const hideClick = railClick(legacy, files, null, Date.now(), 0, null);
  const hidePlan = planRailRestore(legacy, hideClick, stored, "tenant-hairline");
  assert.equal(hidePlan.saved, null);
  assert.equal(hidePlan.commands.some(([name]) => name === "layout.resize"), false);
  applyCommands(legacy, hidePlan.commands);
  assert.equal(findNode(legacy, "tree").hidden, true);
  assert.equal(isRailCollapsed(legacy), true);

  const showClick = railClick(legacy, artifacts, null, Date.now(), 0, null);
  const showPlan = planRailRestore(legacy, showClick, stored, "tenant-hairline");
  assert.ok(showPlan.saved);
  applyCommands(legacy, showPlan.commands);
  assert.equal(findNode(legacy, "artifacts").hidden, false);
  assert.equal(isRailCollapsed(legacy), false);
  assert.ok(Math.abs(railShare(legacy) - 1 / 4) < 1e-6);

  // On a collapsed stack rail, clicking a tab-bar button restores width before selecting panels.
  const stackTree = makeLayout();
  applyCommands(stackTree, commandsForState(stackTree, "collapsed"));
  const openClick = railClick(stackTree, files, null, Date.now(), 0, null);
  const openPlan = planRailRestore(stackTree, openClick, stored, "tenant-hairline");
  for (const cmd of openPlan.commands) {
    applyCommands(stackTree, [cmd]);
    assert.equal(dragSyncPlan(stackTree, openPlan.saved, "tenant-hairline", 44), null);
  }
  assert.equal(isRailCollapsed(stackTree), false);
  assert.ok(Math.abs(railShare(stackTree) - 1 / 4) < 1e-6);
});
