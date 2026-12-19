// node --test mods-local/_lib/test/rail-signal.test.js
// Tests for Way A (signal toast payloads, arrival tracking, open-command codec, settings)
// and Way B (temporary right-rail peek, exact state restore, owner changes kept, drag safety).
import test from "node:test";
import assert from "node:assert/strict";
import { FOLD_KEY } from "../fold.js";
import {
  DEFAULT_PEEK_MS,
  DEFAULT_PEEK_RIGHT_PX,
  DEFAULT_TOAST_MS,
  DRAG_QUIET_MS,
  MIN_PEEK_BLOCK_PX,
  PEEK_KEY,
  buildSignalNotifications,
  createArrivalTracker,
  decodeSignalOpen,
  encodeSignalOpen,
  isPanelLookingAt,
  isRailDragging,
  planOpenSignal,
  planStartPeek,
  shouldClearPeekForOwner,
  signalSettings,
  stepRailPeek,
  toggleSignalSetting,
} from "../rail-signal.js";
import { commandsForState, dragSyncPlan, isRailCollapsed } from "../rail-resize.js";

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

function makeLayout({ mainSize = { weight: 2 }, rightSize = { px: 340 }, rightActive = "right-panels", rightHidden = false, artifacts = {}, walkr = {} } = {}) {
  const workMain = {
    id: "work-main",
    type: "column",
    ...(mainSize ? { size: { ...mainSize } } : {}),
    children: [{ id: "main", type: "block", content: { tab: "active" } }],
  };
  return {
    id: "root",
    type: "row",
    children: [
      { id: "sidebar", type: "column", size: { px: 260 }, children: [] },
      {
        id: "work-body",
        type: "row",
        children: [
          workMain,
          {
            id: "right",
            type: "stack",
            active: rightActive,
            hidden: rightHidden,
            size: { ...rightSize },
            children: [
              {
                id: "right-panels",
                type: "column",
                children: [
                  { id: "tree", type: "block", content: { mod: "rail-files" }, size: { weight: 2 } },
                  { id: "artifacts", type: "block", content: { mod: "artifacts" }, size: { px: 244 }, ...artifacts },
                  { id: "walkr", type: "block", content: { mod: "walkr" }, size: { px: 112 }, ...walkr },
                  { id: "todo-panel", type: "block", hidden: true, content: { mod: "todo-panel" }, size: { weight: 1 } },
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

const snapshot = (tree) => JSON.parse(JSON.stringify(tree));
const NOW = 1_700_000_000_000;
const SLUG_A = "a".repeat(32);
const SLUG_B = "b".repeat(32);
const SESSION_A = "20261218T150000Z-aaaaaaaaaaaa";
const SESSION_B = "20261218T150100Z-bbbbbbbbbbbb";

test("arrival tracker baselines at startup, fires once per new item, and skips unchanged repeat polls", () => {
  const art = createArrivalTracker();
  // Startup list fires nothing.
  assert.deepEqual(art.observeList([SLUG_A], { complete: true, extraSeenKeys: ["z".repeat(32)] }), []);
  // Repeat poll with the same list fires nothing.
  assert.deepEqual(art.observeList([SLUG_A], { complete: true }), []);
  // Incomplete read fires nothing and leaves state intact.
  assert.deepEqual(art.observeList([SLUG_B, SLUG_A], { complete: false }), []);
  // New artifact fires once.
  assert.deepEqual(art.observeList([SLUG_B, SLUG_A], { complete: true }), [SLUG_B]);
  // Second poll with the same list fires nothing.
  assert.deepEqual(art.observeList([SLUG_B, SLUG_A], { complete: true }), []);
  // An archived slug present at startup that is later restored does not fire as new.
  assert.deepEqual(art.observeList(["z".repeat(32), SLUG_B, SLUG_A], { complete: true }), []);

  const walkr = createArrivalTracker();
  // Startup reads on local and remote machines each fire nothing.
  assert.deepEqual(walkr.observeMachine(null, [`compare|${SESSION_A}`], { ok: true }), []);
  assert.deepEqual(walkr.observeMachine("vps", [`compare|${SESSION_A}`], { ok: true }), []);
  // Repeat poll fires nothing.
  assert.deepEqual(walkr.observeMachine(null, [`compare|${SESSION_A}`], { ok: true }), []);
  // Failed or limited reads break the baseline.
  assert.deepEqual(walkr.observeMachine(null, [`compare|${SESSION_B}`], { ok: false }), []);
  assert.deepEqual(walkr.observeMachine(null, [`compare|${SESSION_B}`], { ok: true, limited: true }), []);
  // Recovery is a baseline, even when B appeared during the gap.
  assert.deepEqual(walkr.observeMachine(null, [`compare|${SESSION_B}`, `compare|${SESSION_A}`], { ok: true }), []);
  // Repeat poll fires nothing.
  assert.deepEqual(walkr.observeMachine(null, [`compare|${SESSION_B}`, `compare|${SESSION_A}`], { ok: true }), []);
  // Same session copied on another machine does not fire a second time.
  assert.deepEqual(walkr.observeMachine("vps", [`compare|${SESSION_B}`, `compare|${SESSION_A}`], { ok: true }), []);
  // A Feedback session that leaves when answered and re-enters on round 2 fires once again.
  const fb = `feedback|${SESSION_B}`;
  assert.deepEqual(walkr.observeMachine(null, [fb, `compare|${SESSION_A}`], { ok: true }), [fb]);
  assert.deepEqual(walkr.observeMachine(null, [`compare|${SESSION_A}`], { ok: true }), []);
  assert.deepEqual(walkr.observeMachine(null, [fb, `compare|${SESSION_A}`], { ok: true }), [fb]);
});

function artifactPeek() {
  const root = makeLayout({ mainSize: null, rightSize: { px: 44 }, rightActive: "right-strip" });
  const start = planStartPeek({ root, mod: "artifacts", layoutName: "A", now: NOW });
  applyCommands(root, start.commands);
  const confirmed = stepRailPeek({ root, layoutName: "A", peek: start.peek, now: NOW + 10 });
  assert.equal(confirmed.action, "confirm");
  return { root, layoutName: "A", peek: confirmed.peek };
}

test("sibling divider changes claim an Artifactr peek without a width change", () => {
  for (const id of ["artifacts", "tree", "walkr"]) {
    const state = artifactPeek();
    findNode(state.root, id).size = { px: 225 };
    const step = stepRailPeek({ ...state, now: state.peek.until });
    assert.equal(step.action, "owner-kept", id);
    assert.deepEqual(step.commands, []);
  }
});

test("abandoned and late unconfirmed peeks clear without commands", () => {
  const state = artifactPeek();
  for (const [confirmed, now] of [[true, state.peek.until + 61_000], [false, NOW + 2_001]]) {
    const peek = { ...state.peek, confirmed };
    const step = stepRailPeek({ ...state, peek, now });
    assert.equal(step.action, "clear");
    assert.deepEqual(step.commands, []);
  }
});

test("a drag timestamp defers restoration only until quiet", () => {
  const state = artifactPeek();
  const dragActivity = { at: state.peek.until - 100 };
  const busy = stepRailPeek({ ...state, dragActivity, now: state.peek.until });
  assert.equal(busy.action, "defer-drag");
  assert.deepEqual(busy.commands, []);
  const quiet = stepRailPeek({ ...state, peek: busy.peek, dragActivity, now: dragActivity.at + DRAG_QUIET_MS });
  assert.equal(quiet.action, "restore");
  assert.ok(quiet.commands.length);
  // The timer can also miss the entire gesture. An old timestamp alone cannot cancel the restore.
  assert.equal(stepRailPeek({ ...state, dragActivity: { at: NOW + 2_000 }, now: NOW + 9_000 }).action, "restore");
});

test("a narrow non-stack column preserves the old open-panel result", () => {
  const root = makeLayout({ rightSize: { px: 44 } });
  findNode(root, "right").type = "column";
  assert.equal(isPanelLookingAt(root, "artifacts", 42, null, "A", NOW), true);
});

test("signal settings fall back safely and allow global or per-mod disable and toggles", () => {
  assert.deepEqual(signalSettings(null, "walkr"), {
    enabled: true, toast: true, peek: true, toastMs: DEFAULT_TOAST_MS, peekMs: DEFAULT_PEEK_MS,
  });
  assert.deepEqual(signalSettings("bad", "artifacts"), {
    enabled: true, toast: true, peek: true, toastMs: DEFAULT_TOAST_MS, peekMs: DEFAULT_PEEK_MS,
  });
  assert.equal(signalSettings(false, "walkr").enabled, false);
  assert.equal(signalSettings({ walkr: false }, "walkr").enabled, false);
  assert.equal(signalSettings({ walkr: false }, "artifacts").enabled, true);
  assert.deepEqual(signalSettings({ toast: true, peek: false, toastMs: 500, peekMs: 999_999 }, "walkr"), {
    enabled: true, toast: true, peek: false, toastMs: 3_000, peekMs: 60_000,
  });

  const t1 = toggleSignalSetting(null, "peek");
  assert.equal(t1.value, false);
  assert.equal(signalSettings(t1.next, "walkr").peek, false);
  assert.equal(signalSettings(t1.next, "walkr").toast, true);
  const t2 = toggleSignalSetting(t1.next, "peek");
  assert.equal(t2.value, true);
  assert.equal(toggleSignalSetting(null, "other"), null);
});

test("signal-open command codec round-trips valid items and rejects invalid input", () => {
  const artCmd = encodeSignalOpen("artifacts", { slug: SLUG_A });
  assert.equal(artCmd, `signal-open/artifacts/${SLUG_A}`);
  assert.deepEqual(decodeSignalOpen(artCmd), { mod: "artifacts", item: { slug: SLUG_A } });

  const walkrLocal = encodeSignalOpen("walkr", { id: SESSION_A, feedback: false, machine: null });
  assert.deepEqual(decodeSignalOpen(walkrLocal), { mod: "walkr", item: { id: SESSION_A, feedback: false, machine: null } });

  const walkrRemote = encodeSignalOpen("walkr", { id: SESSION_B, feedback: true, machine: "box-1" });
  assert.deepEqual(decodeSignalOpen(walkrRemote), { mod: "walkr", item: { id: SESSION_B, feedback: true, machine: "box-1" } });

  for (const bad of [
    "", "other/x", "signal-open/artifacts/short", "signal-open/artifacts/" + "../".repeat(12),
    "signal-open/walkr/other/_/20261218T150000Z-aaaaaaaaaaaa",
    "signal-open/walkr/compare/bad host/20261218T150000Z-aaaaaaaaaaaa",
    "signal-open/walkr/compare/_/not-an-id",
  ]) {
    assert.equal(decodeSignalOpen(bad), null, bad);
  }
  assert.equal(encodeSignalOpen("artifacts", { slug: "bad" }), null);
  assert.equal(encodeSignalOpen("walkr", { id: "bad" }), null);

  const notes = buildSignalNotifications("walkr", [{ id: SESSION_A, title: "Pick\u202e plan", repo: "demo", machine: null }], { toastMs: 14_000 });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].timeout, 14_000);
  assert.equal(notes[0].action.name, `flat-tabs.${walkrLocal}`);
  assert.equal(notes[0].signal.title, "Pick plan");
  assert.equal(notes[0].signal.accent, "blocked");
});

test("way B peeks a collapsed stack rail, shows walkr at usable height, and restores exact prior state after timeout", () => {
  const tree = makeLayout({ mainSize: { weight: 3 }, rightSize: { px: 44 }, rightActive: "right-strip" });
  const before = snapshot(tree);
  const storedResize = { "tenant-hairline": { state: "collapsed", lastOpen: "quarter" } };

  const start = planStartPeek({
    root: tree,
    mod: "walkr",
    layoutName: "tenant-hairline",
    rawRailResize: storedResize,
    now: NOW,
    peekMs: 8_000,
    random: () => 0.25,
  });
  assert.equal(start.action, "start");
  assert.ok(start.commands.length > 0);
  // Every intermediate command must keep rail-resize's dragSyncPlan quiet (never snap back to collapsed).
  for (const cmd of start.commands) {
    applyCommands(tree, [cmd]);
    assert.equal(dragSyncPlan(tree, storedResize, "tenant-hairline", 44), null);
  }
  assert.equal(isRailCollapsed(tree), false);
  assert.equal(findNode(tree, "walkr").size.px, MIN_PEEK_BLOCK_PX);
  // While peeked, owner is NOT treated as having opened the panel themselves.
  assert.equal(isPanelLookingAt(tree, "walkr", 42, start.peek, "tenant-hairline", NOW + 100), false);
  assert.equal(isPanelLookingAt(tree, "artifacts", 42, start.peek, "tenant-hairline", NOW + 100), false);

  // Confirm after commands land.
  const confirmed = stepRailPeek({ peek: start.peek, root: tree, layoutName: "tenant-hairline", rawRailResize: storedResize, now: NOW + 100 });
  assert.equal(confirmed.action, "confirm");
  assert.equal(confirmed.peek.confirmed, true);

  // Before timeout: still waiting.
  const mid = stepRailPeek({ peek: confirmed.peek, root: tree, layoutName: "tenant-hairline", rawRailResize: storedResize, now: NOW + 4_000 });
  assert.equal(mid.action, "wait");

  // At timeout: restores exact prior state.
  const done = stepRailPeek({ peek: confirmed.peek, root: tree, layoutName: "tenant-hairline", rawRailResize: storedResize, now: NOW + 8_000 });
  assert.equal(done.action, "restore");
  assert.equal(done.peek, null);
  applyCommands(tree, done.commands);
  assert.deepEqual(tree, before, "rail and panel state after peek must equal exact state before peek");
});

test("way B peeks a collapsed rail with unset work-main size and restores without adding a weight to work-main", () => {
  const tree = makeLayout({ mainSize: null, rightSize: { px: 44 }, rightActive: "right-strip" });
  const before = snapshot(tree);

  const start = planStartPeek({ root: tree, mod: "artifacts", layoutName: "tenant-hairline", now: NOW });
  assert.equal(start.action, "start");
  applyCommands(tree, start.commands);
  assert.equal(findNode(tree, "right").size.px, DEFAULT_PEEK_RIGHT_PX);
  assert.equal(findNode(tree, "work-main").size, undefined);

  const confirmed = stepRailPeek({ peek: start.peek, root: tree, layoutName: "tenant-hairline", now: NOW + 50 });
  assert.equal(confirmed.action, "confirm");
  const done = stepRailPeek({ peek: confirmed.peek, root: tree, layoutName: "tenant-hairline", now: NOW + 8_500 });
  assert.equal(done.action, "restore");
  applyCommands(tree, done.commands);
  assert.deepEqual(tree, before);
});

test("way B peeks a hidden rail, a hidden panel, and a folded panel, restoring each exact prior state", () => {
  // 1. Hidden right rail.
  const hiddenRail = makeLayout({ rightHidden: true, walkr: { hidden: true } });
  const beforeHiddenRail = snapshot(hiddenRail);
  const s1 = planStartPeek({ root: hiddenRail, mod: "walkr", layoutName: "tenant-hairline", now: NOW });
  assert.equal(s1.action, "start");
  applyCommands(hiddenRail, s1.commands);
  assert.equal(findNode(hiddenRail, "right").hidden, false);
  assert.equal(findNode(hiddenRail, "walkr").hidden, false);
  const c1 = stepRailPeek({ peek: s1.peek, root: hiddenRail, layoutName: "tenant-hairline", now: NOW + 50 });
  const r1 = stepRailPeek({ peek: c1.peek, root: hiddenRail, layoutName: "tenant-hairline", now: NOW + 8_000 });
  assert.equal(r1.action, "restore");
  applyCommands(hiddenRail, r1.commands);
  assert.deepEqual(hiddenRail, beforeHiddenRail);

  // 2. Open rail with hidden artifacts block.
  const hiddenBlock = makeLayout({ artifacts: { hidden: true } });
  const beforeHiddenBlock = snapshot(hiddenBlock);
  const s2 = planStartPeek({ root: hiddenBlock, mod: "artifacts", layoutName: "tenant-hairline", now: NOW });
  assert.equal(s2.action, "start");
  assert.deepEqual(s2.commands, [["layout.show", { id: "artifacts" }]]);
  applyCommands(hiddenBlock, s2.commands);
  const c2 = stepRailPeek({ peek: s2.peek, root: hiddenBlock, layoutName: "tenant-hairline", now: NOW + 50 });
  const r2 = stepRailPeek({ peek: c2.peek, root: hiddenBlock, layoutName: "tenant-hairline", now: NOW + 8_000 });
  assert.equal(r2.action, "restore");
  applyCommands(hiddenBlock, r2.commands);
  assert.deepEqual(hiddenBlock, beforeHiddenBlock);

  // 3. Open rail with folded artifacts block (size px: 42, saved fold entry px: 244).
  const foldedBlock = makeLayout({ artifacts: { size: { px: 42 } } });
  const beforeFolded = snapshot(foldedBlock);
  const foldsBefore = { artifacts: { px: 244 } };
  const s3 = planStartPeek({ root: foldedBlock, mod: "artifacts", layoutName: "tenant-hairline", rawFolds: foldsBefore, now: NOW });
  assert.equal(s3.action, "start");
  assert.deepEqual(s3.folds, {});
  applyCommands(foldedBlock, s3.commands);
  assert.equal(findNode(foldedBlock, "artifacts").size.px, 244);
  const c3 = stepRailPeek({ peek: s3.peek, root: foldedBlock, layoutName: "tenant-hairline", rawFolds: s3.folds, now: NOW + 50 });
  const r3 = stepRailPeek({ peek: c3.peek, root: foldedBlock, layoutName: "tenant-hairline", rawFolds: s3.folds, now: NOW + 8_000 });
  assert.equal(r3.action, "restore");
  assert.deepEqual(r3.folds, foldsBefore);
  applyCommands(foldedBlock, r3.commands);
  assert.deepEqual(foldedBlock, beforeFolded);
});

test("owner changes during a peek (resize, fold, toggle panel, drag) are kept and never collapsed", () => {
  const cases = [
    ["owner resizes right rail wider", (tree) => { findNode(tree, "right").size = { px: 460 }; }],
    ["owner clicks rail-resize to another split", (tree) => {
      findNode(tree, "work-main").size = { weight: 1 };
      findNode(tree, "right").size = { weight: 1 };
    }],
    ["owner shows another panel in right rail", (tree) => { findNode(tree, "todo-panel").hidden = false; }],
    ["owner hides Files in right rail", (tree) => { findNode(tree, "tree").hidden = true; }],
    ["owner folds walkr during peek", (tree) => { findNode(tree, "walkr").size = { px: 42 }; }],
    ["owner collapses right rail early", (tree) => { applyCommands(tree, commandsForState(tree, "collapsed")); }],
  ];

  for (const [label, ownerAction] of cases) {
    const tree = makeLayout({ mainSize: null, rightSize: { px: 44 }, rightActive: "right-strip" });
    const start = planStartPeek({ root: tree, mod: "walkr", layoutName: "tenant-hairline", now: NOW });
    applyCommands(tree, start.commands);
    const confirmed = stepRailPeek({ peek: start.peek, root: tree, layoutName: "tenant-hairline", now: NOW + 50 });
    assert.equal(confirmed.action, "confirm", label);

    ownerAction(tree);
    const afterOwner = snapshot(tree);
    const step = stepRailPeek({ peek: confirmed.peek, root: tree, layoutName: "tenant-hairline", now: NOW + 9_000 });
    assert.equal(step.action, "owner-kept", label);
    assert.equal(step.peek, null, label);
    assert.deepEqual(step.commands, [], label);
    assert.deepEqual(tree, afterOwner, label);
  }

  // Owner drags the divider during the peek and leaves the rail one pixel wider.
  const draggedTree = makeLayout({ mainSize: null, rightSize: { px: 44 }, rightActive: "right-strip" });
  const startDrag = planStartPeek({ root: draggedTree, mod: "walkr", layoutName: "tenant-hairline", now: NOW });
  applyCommands(draggedTree, startDrag.commands);
  const confirmedDrag = stepRailPeek({ peek: startDrag.peek, root: draggedTree, layoutName: "tenant-hairline", now: NOW + 50 });
  findNode(draggedTree, "right").size.px += 1;
  const keptDrag = stepRailPeek({
    peek: confirmedDrag.peek,
    root: draggedTree,
    layoutName: "tenant-hairline",
    dragActivity: { at: NOW + 2_000 },
    now: NOW + 9_000,
  });
  assert.equal(keptDrag.action, "owner-kept");
  assert.deepEqual(keptDrag.commands, []);
});

test("way B never moves a rail while the owner drags it, and handles concurrent walkr + artifacts peeks cleanly", () => {
  const tree = makeLayout({ mainSize: null, rightSize: { px: 44 }, rightActive: "right-strip", artifacts: { hidden: true }, walkr: { hidden: true } });
  const before = snapshot(tree);

  // Active drag defers starting a peek.
  assert.equal(isRailDragging({ at: NOW - 200 }, NOW), true);
  assert.equal(isRailDragging({ at: NOW - DRAG_QUIET_MS - 1 }, NOW), false);
  const deferred = planStartPeek({
    root: tree,
    mod: "walkr",
    layoutName: "tenant-hairline",
    dragActivity: { at: NOW - 100 },
    now: NOW,
  });
  assert.equal(deferred.action, "defer-drag");
  assert.deepEqual(deferred.commands, []);

  // Once drag settles, Walkr starts peek; 3s later Artifactr extends it without clobbering `before.right`.
  const s1 = planStartPeek({ root: tree, mod: "walkr", layoutName: "tenant-hairline", now: NOW + 2_000, peekMs: 8_000 });
  assert.equal(s1.action, "start");
  applyCommands(tree, s1.commands);
  const c1 = stepRailPeek({ peek: s1.peek, root: tree, layoutName: "tenant-hairline", now: NOW + 2_050 });
  assert.equal(c1.action, "confirm");

  const s2 = planStartPeek({
    root: tree,
    mod: "artifacts",
    layoutName: "tenant-hairline",
    existingPeek: c1.peek,
    now: NOW + 5_000,
    peekMs: 8_000,
  });
  assert.equal(s2.action, "extend");
  applyCommands(tree, s2.commands);
  assert.equal(findNode(tree, "artifacts").hidden, false);
  assert.equal(findNode(tree, "walkr").hidden, false);

  const c2 = stepRailPeek({ peek: s2.peek, root: tree, layoutName: "tenant-hairline", now: NOW + 5_050 });
  assert.equal(c2.action, "confirm");
  // At Walkr's original deadline (NOW + 10_000), peek is still waiting for Artifactr's extended deadline (NOW + 13_000).
  assert.equal(stepRailPeek({ peek: c2.peek, root: tree, layoutName: "tenant-hairline", now: NOW + 10_000 }).action, "wait");
  // At NOW + 13_000, both blocks and the collapsed rail restore to exact `before`.
  const restored = stepRailPeek({ peek: c2.peek, root: tree, layoutName: "tenant-hairline", now: NOW + 13_000 });
  assert.equal(restored.action, "restore");
  applyCommands(tree, restored.commands);
  assert.deepEqual(tree, before);
});

test("way B skips when owner is already looking, on wrong layout, or when owner-rail manages the block", () => {
  const openTree = makeLayout();
  assert.equal(isPanelLookingAt(openTree, "walkr", 42, null, "tenant-hairline", NOW), true);
  assert.equal(planStartPeek({ root: openTree, mod: "walkr", layoutName: "tenant-hairline", now: NOW }).action, "skip");

  const managed = makeLayout({ walkr: { hidden: true } });
  assert.equal(planStartPeek({
    root: managed,
    mod: "walkr",
    layoutName: "tenant-hairline",
    ownerSiblingSizes: { "tenant-hairline": { walkr: { basePx: 112 } } },
    now: NOW,
  }).action, "skip");

  // Switching layout pauses restore rather than running commands on another layout.
  const collapsed = makeLayout({ rightSize: { px: 44 }, rightActive: "right-strip" });
  const started = planStartPeek({ root: collapsed, mod: "walkr", layoutName: "tenant-hairline", now: NOW });
  const otherLayoutStep = stepRailPeek({ peek: started.peek, root: openTree, layoutName: "tenant-pill", now: NOW + 20_000 });
  assert.equal(otherLayoutStep.action, "wait");
  assert.deepEqual(otherLayoutStep.commands, []);
  assert.equal(shouldClearPeekForOwner(started.peek, "tenant-hairline"), true);
  assert.equal(shouldClearPeekForOwner(started.peek, "tenant-pill"), false);
});

test("planOpenSignal uncollapses, unhides, unfolds, and attaches the target item to the open request", () => {
  const tree = makeLayout({ rightSize: { px: 44 }, rightActive: "right-strip", artifacts: { hidden: true, size: { px: 42 } } });
  const storedResize = { "tenant-hairline": { state: "collapsed", lastOpen: "third" } };
  const plan = planOpenSignal({
    root: tree,
    mod: "artifacts",
    item: { slug: SLUG_B },
    rawRailResize: storedResize,
    rawFolds: { [FOLD_KEY]: null, artifacts: { px: 244 } },
    layoutName: "tenant-hairline",
    now: NOW,
    random: () => 0.5,
  });
  assert.ok(plan);
  assert.equal(plan.request.key, "artifacts.open-request");
  assert.deepEqual(plan.request.value.item, { slug: SLUG_B });
  assert.equal(plan.request.value.block, "artifacts");
  applyCommands(tree, plan.commands);
  assert.equal(isRailCollapsed(tree), false);
  assert.equal(findNode(tree, "artifacts").hidden, false);
  assert.equal(findNode(tree, "artifacts").size.px, 244);
  assert.equal(PEEK_KEY, "rail.signal-peek");
});
