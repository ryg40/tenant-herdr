// node --test mods-local/owner-rail/test/beside.test.js
// Pure-function and Rail tests for right-rail placement (`props.place === "right"`):
// 1. Lone pane on this machine or another machine aligns to the latest Next heading (also while
//    the agent works below the report), and falls back only when the height cannot be known.
// 2. Fixed panels in a low rail shrink so cards get usable height without overlap, restore their
//    old sizes at close (also across reload), keep manual sizes, and Rail collapses from > 0 to 0.
// 3. Width rule widens pixel right rails within 2 terminal lines, skips weighted right nodes and
//    unknown cols, restores on close across reload, and respects manual width.
// 4. Hidden right rail reveals for an open surface, hides again on close unless the owner changed
//    rail/panel visibility meanwhile, and falls back under the terminal when the rail cannot show.
// 5. Two copies in one layout open one connection and send one answer for one click.
import test from "node:test";
import assert from "node:assert/strict";
import { A2UI_BASIC_CATALOG } from "../../_lib/a2ui/a2ui-core.js";
import { Link } from "../../_lib/a2ui/transport.js";
import { foldCommands } from "../../_lib/fold.js";
import {
  OwnerRailHub,
  RightVisibilityManager,
  RightWidthManager,
  SiblingLayoutManager,
  WIDE_RIGHT_STEP_PX,
  canRevealDisplayPath,
  computeLayoutBounds,
  computePlacement,
  computeSafeRightWidth,
  estimateWrappedLines,
  extractSurfaceRowTexts,
  findLayoutNode,
  isPathVisible,
  resolveRightDisplayBlock,
  rightPixelWidth,
  shouldYieldToHost,
} from "../beside.js";
import { CLOSED_PX, DEFAULT_ADDRESS, Rail, startOf } from "../rail.js";

function makeFixtureLayout({
  rightSize = { px: 340 },
  rightHidden = false,
  gap = 0,
  foldedPanels = false,
  fixedPanels = true,
  panelsHidden = false,
  includeRightDisplay = true,
  rightDisplayRole = "display",
  ownerRailPx = 0,
  rightDisplayPx = 0,
} = {}) {
  const treeSize = foldedPanels ? { px: 42 } : { weight: 2 };
  const artifactsSize = foldedPanels ? { px: 42 } : (fixedPanels ? { px: 322 } : { weight: 1 });
  const walkrSize = foldedPanels ? { px: 42 } : (fixedPanels ? { px: 116 } : { weight: 1 });

  const rightChildren = [
    { id: "tree", type: "block", hidden: panelsHidden, content: { mod: "rail-files" }, size: treeSize, min: 42 },
    { id: "artifacts", type: "block", hidden: panelsHidden, content: { mod: "artifacts" }, size: artifactsSize, min: 42 },
    { id: "walkr", type: "block", hidden: panelsHidden, content: { mod: "walkr" }, size: walkrSize, min: 42 },
    { id: "todo-panel", type: "block", hidden: true, content: { mod: "todo-panel" }, size: { weight: 1 }, min: 42 },
  ];
  if (includeRightDisplay) {
    rightChildren.push({
      id: "owner-rail-right",
      type: "block",
      content: {
        mod: "owner-rail",
        props: rightDisplayRole === "display"
          ? { role: "display", block: "owner-rail-right", host: "owner-rail" }
          : { address: DEFAULT_ADDRESS, block: "owner-rail-right", place: "right" },
      },
      size: { px: rightDisplayPx },
    });
  }

  return {
    id: "root",
    type: "row",
    gap,
    padding: gap,
    children: [
      { id: "sidebar", type: "column", size: { px: 260 }, children: [] },
      {
        id: "work",
        type: "column",
        gap,
        children: [
          { id: "tabs", type: "block", size: { px: 42 }, content: { mod: "flat-tabs" } },
          {
            id: "work-body",
            type: "row",
            gap,
            children: [
              {
                id: "work-main",
                type: "column",
                gap,
                children: [
                  {
                    id: "main",
                    type: "block",
                    content: {
                      tab: "active",
                      pane: {
                        header: { content: { mod: "pane" }, reveal: "always", height: 30, position: "top" },
                        border: { width: 1 },
                        focus: { width: 1 },
                        lone: true,
                      },
                    },
                  },
                  {
                    id: "owner-rail",
                    type: "block",
                    content: {
                      mod: "owner-rail",
                      props: { address: DEFAULT_ADDRESS, block: "owner-rail", place: "right" },
                    },
                    size: { px: ownerRailPx },
                  },
                ],
              },
              {
                id: "right",
                type: "stack",
                active: "right-panels",
                hidden: rightHidden,
                size: rightSize,
                min: 240,
                max: 900,
                children: [
                  {
                    id: "right-panels",
                    type: "column",
                    gap,
                    children: rightChildren,
                  },
                ],
              },
            ],
          },
          { id: "status-row", type: "row", size: { px: 28 }, children: [] },
        ],
      },
    ],
  };
}

function applyLayoutCommand(tree, cmd, args) {
  if (!tree || !args) return;
  if (cmd === "layout.resize") {
    const node = findLayoutNode(tree, args.id);
    if (!node) return;
    if (typeof args.px === "number") node.size = { px: args.px };
    else if (typeof args.weight === "number") node.size = { weight: args.weight };
  } else if (cmd === "layout.show") {
    const node = findLayoutNode(tree, args.id);
    if (node) node.hidden = false;
  } else if (cmd === "layout.hide") {
    const node = findLayoutNode(tree, args.id);
    if (node) node.hidden = true;
  } else if (cmd === "layout.select") {
    const stack = findLayoutNode(tree, args.stack);
    if (stack && stack.type === "stack") stack.active = args.child;
  }
}

const DEFAULT_SETTINGS = {
  zoom: 1,
  font_size: 14,
  terminal_line_height: 1,
  terminal_cell_width: 1,
  terminal_padding: [10, 6],
};

function makeLiveState({
  terminal = "t1",
  cols = 82,
  rows = 39,
  fromBottom = 0,
  scrollMode = "present", // "present" | "null" | "missing"
  extraPane = false,
  omitTermDims = false,
} = {}) {
  const scroll = scrollMode === "null"
    ? null
    : scrollMode === "missing"
      ? undefined
      : { total: rows + 20, offset: 20 - fromBottom, len: rows, from_bottom: fromBottom };
  const pane = { pane: "p1", terminal, tab: "tab1", focused: true, zoomed: false };
  if (scroll !== undefined) pane.scroll = scroll;
  const panes = [pane];
  if (extraPane) {
    const second = { pane: "p2", terminal: "t2", tab: "tab1", focused: false, zoomed: false };
    if (scroll !== undefined) second.scroll = scroll;
    panes.push(second);
  }
  const termRecord = omitTermDims
    ? { address: terminal, state: "live" }
    : { address: terminal, cols, rows, state: "live" };
  return {
    spaces: [{ id: "s1", active: true, tabs: [{ id: "tab1", active: true, panes: panes.length }] }],
    panes,
    terminals: [
      termRecord,
      ...(extraPane ? [{ address: "t2", cols, rows, state: "live" }] : []),
    ],
  };
}

function makeScreen({
  leading = 0,
  olderNext = false,
  heading = "Next",
  items = [
    "- [A] Owner decides: Option one or option two.",
    "- [B] Agent: Continue after approval.",
  ],
  tail = 4,
} = {}) {
  const lines = [];
  for (let i = 0; i < leading; i += 1) lines.push(`line ${i + 1}`);
  if (olderNext) {
    lines.push("Next", "", "- [A] Owner decides: Earlier item.", "");
  }
  if (heading !== null) {
    lines.push(heading, "", ...items, "");
  } else {
    lines.push("Next step finished without questions.", "");
  }
  for (let i = 0; i < tail; i += 1) lines.push(`working output ${i + 1}`);
  return lines.join("\n");
}

function makeSurface(surfaceId, rowTexts) {
  const components = new Map([["root", { id: "root", component: "Column", children: [] }]]);
  rowTexts.forEach((text, i) => {
    components.set(`q_${i}_text`, { id: `q_${i}_text`, component: "Text", text });
  });
  return { id: surfaceId, token: 1, components };
}

function makeFakeSocket() {
  const incoming = [];
  const waiters = [];
  const sent = [];
  let closed = false;
  return {
    sent,
    push(text) {
      if (waiters.length > 0) waiters.shift().resolve(text);
      else incoming.push(text);
    },
    read() {
      if (incoming.length > 0) return Promise.resolve(incoming.shift());
      if (closed) return Promise.reject(new Error("WebSocket connection is closed"));
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
    async write(text) {
      sent.push(text);
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      const err = new Error("WebSocket connection is closed");
      while (waiters.length > 0) waiters.shift().reject(err);
      return Promise.resolve();
    },
  };
}

test("remote and local lone panes align to the latest Next heading and fall back only when height is unknown", () => {
  const layoutTree = makeFixtureLayout();
  const viewport = { width: 1280, height: 820 };

  // Remote terminal on another machine with no scroll state (alternate screen / remote pane)
  // and later agent work below the report still gets exact alignment, not fallback.
  const remoteAlt = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ terminal: "box1/t218", cols: 120, rows: 40, scrollMode: "null" }),
    shown: [{ id: "owner-tasks:t218", token: 1 }],
    machine: "box1",
    blockId: "owner-rail-right",
    screenText: makeScreen({ leading: 12, olderNext: true, heading: "  Next", tail: 10 }),
  });
  assert.equal(remoteAlt.mode, "exact");
  assert.equal(remoteAlt.rect.y + remoteAlt.rect.h, Math.round(remoteAlt.parentBounds.y + remoteAlt.parentBounds.h));

  // Remote terminal whose pane omits scroll and whose terminals() entry omits cols/rows still gets exact alignment.
  const remoteNoDims = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ terminal: "box1/t218", scrollMode: "missing", omitTermDims: true }),
    shown: [{ id: "owner-tasks:t218", token: 1 }],
    machine: "box1",
    blockId: "owner-rail-right",
    screenText: makeScreen({ leading: 18, heading: "## Next", tail: 12 }),
  });
  assert.equal(remoteNoDims.mode, "exact");

  // Later report shifts block down; extra output below shifts block up.
  const oneReport = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState(),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen({ leading: 14, olderNext: false, heading: "## Next", tail: 3 }),
  });
  const twoReports = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState(),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen({ leading: 14, olderNext: true, heading: "**Next:**", tail: 3 }),
  });
  const shiftedUp = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState(),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen({ leading: 14, olderNext: true, heading: "**Next:**", tail: 24 }),
  });
  assert.equal(oneReport.mode, "exact");
  assert.equal(twoReports.mode, "exact");
  assert.equal(shiftedUp.mode, "exact");
  assert.ok(twoReports.rect.y > oneReport.rect.y, "latest Next heading below an older report places cards lower");
  assert.ok(shiftedUp.rect.y < twoReports.rect.y, "more output below the report moves cards up with Next");

  // Cases where the height cannot be known fall back to the bottom of the right rail.
  const fallbacks = [
    ["no Next heading", { screenText: makeScreen({ heading: null }) }],
    ["stray Next with no items", { screenText: "Menu\nNext\nPrevious\n" }],
    ["scrolled up in history", { live: { fromBottom: 6 }, screenText: makeScreen() }],
    ["two panes in active tab", { live: { extraPane: true }, screenText: makeScreen() }],
    ["surface for another terminal", { shown: [{ id: "owner-tasks:t9", token: 2 }], screenText: makeScreen() }],
    ["unqualified legacy surface", { shown: [{ id: "owner-tasks", token: 3 }], screenText: makeScreen() }],
  ];
  for (const [label, spec] of fallbacks) {
    const res = computePlacement({
      layoutTree,
      viewport,
      settings: DEFAULT_SETTINGS,
      ...makeLiveState(spec.live),
      shown: spec.shown ?? [{ id: "owner-tasks:t1", token: 1 }],
      blockId: "owner-rail-right",
      screenText: spec.screenText,
    });
    assert.equal(res.mode, "fallback", label);
    assert.equal(
      res.rect.y + res.rect.h,
      Math.round(res.parentBounds.y + res.parentBounds.h),
      `${label}: fallback stays flush to the bottom of the right rail`,
    );
  }

  // Scrolling through successive offsets keeps one stable fallback reason (no repeated shared writes).
  const scroll3 = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ fromBottom: 3 }),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen(),
  });
  const scroll15 = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ fromBottom: 15 }),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen(),
  });
  assert.equal(scroll3.reason, scroll15.reason, "scroll offset stays out of the placement reason");
});

test("fixed panels in a low rail shrink so cards get usable height without overlap, restore on close across reload, and keep manual sizes", () => {
  const shown = [{ id: "owner-tasks:t1", token: 1 }];

  for (const gap of [0, 8]) {
    for (const viewport of [
      { width: 1400, height: 620 },
      { width: 1400, height: 500 },
      { width: 1400, height: 340 },
    ]) {
      const tree = makeFixtureLayout({ gap, fixedPanels: true });
      const baseBounds = computeLayoutBounds(tree, viewport.width, viewport.height, 1);
      const baseArtifactsPx = findLayoutNode(tree, "artifacts").size.px;
      const baseWalkrPx = findLayoutNode(tree, "walkr").size.px;

      let siblingStore = null;
      const makeSibManager = () => new SiblingLayoutManager({
        readSaved: () => siblingStore,
        writeSaved: (next) => { siblingStore = next; },
        run: (cmd, args) => applyLayoutCommand(tree, cmd, args),
      });

      const beforeReload = makeSibManager();
      const placed = computePlacement({
        layoutTree: tree,
        viewport,
        settings: DEFAULT_SETTINGS,
        ...makeLiveState({ extraPane: true }),
        shown,
        blockId: "owner-rail-right",
        siblingState: beforeReload.stateFor("l1", tree),
        screenText: null,
      });

      beforeReload.apply({
        layoutName: "l1",
        layoutTree: tree,
        siblingResizes: placed.siblingResizes,
        hideSiblings: placed.hideSiblings,
        showSiblings: placed.showSiblings,
      });
      applyLayoutCommand(tree, "layout.resize", { id: "owner-rail-right", px: placed.blockHeightPx });

      const openBounds = computeLayoutBounds(tree, viewport.width, viewport.height, 1);
      const railBox = openBounds.get("right-panels");
      const cardsBox = openBounds.get("owner-rail-right");
      assert.ok(cardsBox.h > 0, `${viewport.height}px (gap ${gap}): cards get height above zero`);
      assert.ok(
        cardsBox.y + cardsBox.h <= railBox.y + railBox.h + 1,
        `${viewport.height}px (gap ${gap}): cards stay inside the right rail`,
      );
      for (const siblingId of ["tree", "artifacts", "walkr"]) {
        const sib = openBounds.get(siblingId);
        if (!sib) continue;
        const minH = findLayoutNode(tree, siblingId).min;
        assert.ok(
          sib.y + sib.h <= cardsBox.y + 0.5,
          `${viewport.height}px (gap ${gap}): ${siblingId} ends at or above cards top`,
        );
        assert.ok(
          sib.h >= minH - 0.5,
          `${viewport.height}px (gap ${gap}): ${siblingId} keeps at least its header row`,
        );
      }

      // Real close on the same mutated tree after a simulated mod reload restores every panel.
      const afterReload = makeSibManager();
      afterReload.restore("l1", tree);
      applyLayoutCommand(tree, "layout.resize", { id: "owner-rail-right", px: CLOSED_PX });

      assert.equal(findLayoutNode(tree, "owner-rail-right").size.px, CLOSED_PX);
      assert.equal(findLayoutNode(tree, "artifacts").size.px, baseArtifactsPx, "artifacts px restored at close");
      assert.equal(findLayoutNode(tree, "walkr").size.px, baseWalkrPx, "walkr px restored at close");
      const closedBounds = computeLayoutBounds(tree, viewport.width, viewport.height, 1);
      for (const siblingId of ["tree", "artifacts", "walkr"]) {
        assert.equal(findLayoutNode(tree, siblingId).hidden, false, `${siblingId} visible again at close`);
        assert.equal(
          Math.round(closedBounds.get(siblingId).h),
          Math.round(baseBounds.get(siblingId).h),
          `${viewport.height}px (gap ${gap}): ${siblingId} room restored at close`,
        );
      }
    }

    // Folded sibling panels: cards stay below the folded headers with no overlap, then close restores.
    const foldedTree = makeFixtureLayout({ gap, foldedPanels: true });
    const foldedPlaced = computePlacement({
      layoutTree: foldedTree,
      viewport: { width: 1280, height: 820 },
      settings: DEFAULT_SETTINGS,
      ...makeLiveState(),
      shown,
      blockId: "owner-rail-right",
      screenText: makeScreen({ leading: 24, tail: 3 }),
    });
    applyLayoutCommand(foldedTree, "layout.resize", { id: "owner-rail-right", px: foldedPlaced.blockHeightPx });
    const foldedBounds = computeLayoutBounds(foldedTree, 1280, 820, 1);
    const foldedCardsTop = foldedBounds.get("owner-rail-right").y + foldedPlaced.topSpacerPx;
    for (const siblingId of ["tree", "artifacts", "walkr"]) {
      const sib = foldedBounds.get(siblingId);
      assert.ok(sib.y + sib.h <= foldedCardsTop + 0.5, `folded ${siblingId} stays above cards`);
    }
  }

  // A fixed panel size the owner changes by hand while cards show stays while open and after close.
  const manualTree = makeFixtureLayout({ gap: 8, fixedPanels: true });
  const manualBaseArtifactsPx = findLayoutNode(manualTree, "artifacts").size.px;
  const manualBaseWalkrPx = findLayoutNode(manualTree, "walkr").size.px;
  let manualStore = null;
  const makeManualMgr = () => new SiblingLayoutManager({
    readSaved: () => manualStore,
    writeSaved: (next) => { manualStore = next; },
    run: (cmd, args) => applyLayoutCommand(manualTree, cmd, args),
  });
  const mgr1 = makeManualMgr();
  const lowPlaced = computePlacement({
    layoutTree: manualTree,
    viewport: { width: 1400, height: 620 },
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ extraPane: true }),
    shown,
    blockId: "owner-rail-right",
    siblingState: mgr1.stateFor("l1", manualTree),
    screenText: null,
  });
  mgr1.apply({
    layoutName: "l1",
    layoutTree: manualTree,
    siblingResizes: lowPlaced.siblingResizes,
    hideSiblings: lowPlaced.hideSiblings,
    showSiblings: lowPlaced.showSiblings,
  });
  assert.ok(findLayoutNode(manualTree, "artifacts").size.px < manualBaseArtifactsPx, "artifacts temporarily lowered in low rail");
  // Confirm shrunk height, then owner resizes artifacts to 180 by hand while cards show.
  mgr1.observe("l1", manualTree);
  applyLayoutCommand(manualTree, "layout.resize", { id: "artifacts", px: 180 });

  const mgrAfterReload = makeManualMgr();
  const nextPlaced = computePlacement({
    layoutTree: manualTree,
    viewport: { width: 1400, height: 620 },
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ extraPane: true }),
    shown,
    blockId: "owner-rail-right",
    siblingState: mgrAfterReload.stateFor("l1", manualTree),
    screenText: null,
  });
  mgrAfterReload.apply({
    layoutName: "l1",
    layoutTree: manualTree,
    siblingResizes: nextPlaced.siblingResizes,
    hideSiblings: nextPlaced.hideSiblings,
    showSiblings: nextPlaced.showSiblings,
  });
  assert.equal(findLayoutNode(manualTree, "artifacts").size.px, 180, "owner manual panel height stays while open");
  mgrAfterReload.restore("l1", manualTree);
  assert.equal(findLayoutNode(manualTree, "artifacts").size.px, 180, "owner manual panel height stays at close");
  assert.equal(findLayoutNode(manualTree, "walkr").size.px, manualBaseWalkrPx, "untouched panel still restores at close");

  // Rail state machine collapses an open (> 0) right-rail display block to 0 on space switch and delete.
  const liveTree = makeFixtureLayout({ gap: 0, rightDisplayPx: 260 });
  let activeSpace = "s1";
  const context = () => ({
    spaces: [
      { id: "s1", active: activeSpace === "s1", tabs: [{ id: "tab1", active: true }] },
      { id: "s2", active: activeSpace === "s2", tabs: [{ id: "tab2", active: true }] },
    ],
    panes: [
      { pane: "p1", terminal: "t1", tab: "tab1" },
      { pane: "p2", terminal: "t2", tab: "tab2" },
    ],
    agents: [],
    focused: { space: activeSpace },
    terminals: [],
    machines: [],
  });
  const rail = new Rail({
    block: "owner-rail",
    displayBlock: "owner-rail-right",
    place: "right",
    run: (cmd, args) => applyLayoutCommand(liveTree, cmd, args),
    readContext: context,
  });
  rail.attachLink({ url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) });
  rail.onState({ kind: "connected" });
  rail.onOpen();
  assert.equal(findLayoutNode(liveTree, "owner-rail-right").size.px, CLOSED_PX, "startup resets stale open display block");

  rail.onFrame(JSON.stringify({
    version: "1.0",
    createSurface: {
      surfaceId: "owner-tasks:t1",
      catalogId: A2UI_BASIC_CATALOG,
      components: [
        { id: "root", component: "Column", children: ["title"] },
        { id: "title", component: "Text", text: "[A] Test" },
      ],
    },
  }));
  applyLayoutCommand(liveTree, "layout.resize", { id: "owner-rail-right", px: 280 });
  assert.ok(findLayoutNode(liveTree, "owner-rail-right").size.px > 0, "open height applied before space switch");

  activeSpace = "s2";
  rail.syncContext(context());
  assert.equal(findLayoutNode(liveTree, "owner-rail-right").size.px, CLOSED_PX, "space switch collapses open block to 0");

  activeSpace = "s1";
  rail.syncContext(context());
  applyLayoutCommand(liveTree, "layout.resize", { id: "owner-rail-right", px: 280 });
  assert.ok(findLayoutNode(liveTree, "owner-rail-right").size.px > 0, "open height applied before delete");

  rail.onFrame(JSON.stringify({ version: "1.0", deleteSurface: { surfaceId: "owner-tasks:t1" } }));
  assert.equal(findLayoutNode(liveTree, "owner-rail-right").size.px, CLOSED_PX, "deleteSurface collapses open block to 0");
});

test("width rule widens pixel right rails within 2 terminal lines, skips weighted rails and unknown cols, restores on close, and respects manual width", () => {
  const layoutTree = makeFixtureLayout({ rightSize: { px: 340 } });
  const viewport = { width: 1280, height: 820 };

  // 1. Exact mode: widens while keeping the Next row within 2 terminal lines.
  const mediumRow = `- [A] ${Array(13).fill("abcdefghi").join(" ")}`;
  const exactPlaced = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ cols: 82 }),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen({ items: [mediumRow] }),
  });
  const widenedExact = computeSafeRightWidth({
    baseRightPx: 340,
    currentRightPx: 340,
    zoom: 1,
    mainBounds: exactPlaced.mainBounds,
    termInner: exactPlaced.termInner,
    cols: exactPlaced.knownCols,
    nextItems: exactPlaced.nextItems,
  });
  assert.ok(widenedExact > 340, "widens when row has room within 2 lines");
  const cellW = exactPlaced.termInner.gridW / exactPlaced.knownCols;
  const colsAtWidened = Math.floor((exactPlaced.termInner.gridW - (widenedExact - 340)) / cellW);
  assert.ok(estimateWrappedLines(mediumRow, colsAtWidened) <= 2, "at widened width, row stays within 2 terminal lines");

  // Recomputing at the widened width is stable (no oscillation).
  const widenedTree = makeFixtureLayout({ rightSize: { px: widenedExact } });
  const afterPlaced = computePlacement({
    layoutTree: widenedTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ cols: colsAtWidened }),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen({ items: [mediumRow] }),
  });
  const stable = computeSafeRightWidth({
    baseRightPx: 340,
    currentRightPx: widenedExact,
    zoom: 1,
    mainBounds: afterPlaced.mainBounds,
    termInner: afterPlaced.termInner,
    cols: afterPlaced.knownCols,
    nextItems: afterPlaced.nextItems,
  });
  assert.equal(stable, widenedExact, "width stays stable across polls");

  // 2. Wide CJK characters are counted in display cells (not code points) so they stay within 2 lines.
  const cjkRow = `- [A] ${Array(15).fill("漢字漢字").join(" ")}`;
  const cjkPlaced = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ cols: 82 }),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen({ items: [cjkRow] }),
  });
  const widenedCjk = computeSafeRightWidth({
    baseRightPx: 340,
    currentRightPx: 340,
    zoom: 1,
    mainBounds: cjkPlaced.mainBounds,
    termInner: cjkPlaced.termInner,
    cols: cjkPlaced.knownCols,
    nextItems: cjkPlaced.nextItems,
  });
  assert.ok(widenedCjk > 340, "wide-character row still widens within its 2-line cell budget");
  const cjkCols = Math.floor((cjkPlaced.termInner.gridW - (widenedCjk - 340)) / cellW);
  assert.ok(estimateWrappedLines(cjkRow, cjkCols) <= 2, "wide-character row stays within 2 terminal lines");

  // 3. Row already > 2 lines at baseline -> does not widen.
  const tooLongRow = `- [A] ${"x".repeat(170)}`;
  const longPlaced = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ cols: 82 }),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen({ items: [tooLongRow] }),
  });
  assert.equal(
    computeSafeRightWidth({
      baseRightPx: 340,
      currentRightPx: 340,
      zoom: 1,
      mainBounds: longPlaced.mainBounds,
      termInner: longPlaced.termInner,
      cols: longPlaced.knownCols,
      nextItems: longPlaced.nextItems,
    }),
    340,
  );

  // 4. Fallback mode (two panes, no screen text): widens using surface row texts and known terminal cols.
  const surface = makeSurface("owner-tasks:t1", ["[A] Ship the updated right rail now, or hold it."]);
  const fallbackPlaced = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ extraPane: true, cols: 82 }),
    shown: [surface],
    blockId: "owner-rail-right",
    screenText: null,
  });
  const widenedFallback = computeSafeRightWidth({
    baseRightPx: 340,
    currentRightPx: 340,
    zoom: 1,
    mainBounds: fallbackPlaced.mainBounds,
    termInner: fallbackPlaced.termInner,
    cols: fallbackPlaced.knownCols,
    tabPaneCount: fallbackPlaced.tabPaneCount,
    nextItems: fallbackPlaced.nextItems,
    surfaceRowTexts: extractSurfaceRowTexts([surface]),
  });
  assert.ok(widenedFallback > 340, "rail widens in fallback mode when cols and surface rows are known");

  // 5. Unknown terminal cols: does not widen.
  const noColsPlaced = computePlacement({
    layoutTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ omitTermDims: true }),
    shown: [surface],
    blockId: "owner-rail-right",
    screenText: makeScreen(),
  });
  assert.equal(
    computeSafeRightWidth({
      baseRightPx: 340,
      currentRightPx: 340,
      zoom: 1,
      mainBounds: noColsPlaced.mainBounds,
      termInner: noColsPlaced.termInner,
      cols: noColsPlaced.knownCols,
      nextItems: noColsPlaced.nextItems,
      surfaceRowTexts: extractSurfaceRowTexts([surface]),
    }),
    340,
    "must not widen when terminal column count is unknown",
  );

  // 6. Weighted right node (no pixel size): never widened and never converted to pixels on close.
  const weightedTree = makeFixtureLayout({ rightSize: { weight: 1 } });
  assert.equal(rightPixelWidth(weightedTree, "right"), null, "weighted right node reports no pixel width");
  let weightedStore = null;
  const weightedMgr = new RightWidthManager({
    readSaved: () => weightedStore,
    writeSaved: (next) => { weightedStore = next; },
    run: (cmd, args) => applyLayoutCommand(weightedTree, cmd, args),
  });
  weightedMgr.apply({ layoutName: "weighted", rightId: "right", layoutTree: weightedTree, targetPx: 480, active: true });
  assert.deepEqual(findLayoutNode(weightedTree, "right").size, { weight: 1 }, "weighted right node is not widened");
  weightedMgr.apply({ layoutName: "weighted", rightId: "right", layoutTree: weightedTree, active: false });
  assert.deepEqual(findLayoutNode(weightedTree, "right").size, { weight: 1 }, "weighted right node keeps its weight at close");

  // 7. Restore baseline width on close (also across hot reload), and adopt manual resize while open.
  let sharedStore = null;
  let width = 340;
  const makeManager = () => new RightWidthManager({
    readSaved: () => sharedStore,
    writeSaved: (next) => { sharedStore = next; },
    run: (cmd, args) => {
      if (cmd === "layout.resize" && args.id === "right") width = args.px;
    },
  });

  const beforeReload = makeManager();
  beforeReload.apply({ layoutName: "l1", rightId: "right", currentRightPx: width, targetPx: widenedExact, active: true });
  assert.equal(width, widenedExact);

  const afterReload = makeManager();
  afterReload.apply({ layoutName: "l1", rightId: "right", currentRightPx: width, targetPx: widenedExact, active: true });
  afterReload.apply({ layoutName: "l1", rightId: "right", currentRightPx: width, active: false });
  assert.equal(width, 340, "original width restored on close after reload");

  afterReload.apply({ layoutName: "l1", rightId: "right", currentRightPx: width, targetPx: widenedExact, active: true });
  afterReload.apply({ layoutName: "l1", rightId: "right", currentRightPx: width, targetPx: widenedExact, active: true });

  width = 390; // owner manual drag
  const afterManualReload = makeManager();
  afterManualReload.apply({ layoutName: "l1", rightId: "right", currentRightPx: width, targetPx: widenedExact, active: true });
  assert.equal(width, 390, "mod does not override owner manual width while cards show");
  afterManualReload.apply({ layoutName: "l1", rightId: "right", currentRightPx: width, active: false });
  assert.equal(width, 390, "owner manual width becomes the width to restore at close");

  // 8. A rail already wider than 480 px (640 px base) stays within 2 terminal lines on a tight
  //    window and widens by WIDE_RIGHT_STEP_PX on a wide window; 480 px behaves as before.
  const wideRow = "- [A] Owner: Press Enter on \"Yes, I trust this folder\" in worker7, then tell me.";
  const wideTree640 = makeFixtureLayout({ rightSize: { px: 640 }, panelsHidden: true });
  const placed640Tight = computePlacement({
    layoutTree: wideTree640,
    viewport: { width: 1380, height: 853 },
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ cols: 57 }),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen({ items: [wideRow] }),
  });
  const widened640Tight = computeSafeRightWidth({
    baseRightPx: 640,
    currentRightPx: 640,
    rightMaxPx: 900,
    zoom: 1,
    mainBounds: placed640Tight.mainBounds,
    termInner: placed640Tight.termInner,
    cols: placed640Tight.knownCols,
    nextItems: placed640Tight.nextItems,
  });
  const wideCellW = placed640Tight.termInner.gridW / placed640Tight.knownCols;
  const colsAtWidened640 = Math.floor((placed640Tight.termInner.gridW - (widened640Tight - 640)) / wideCellW);
  assert.ok(estimateWrappedLines(wideRow, colsAtWidened640) <= 2, "640 px widened width stays within 2 terminal lines");
  const placed640Wide = computePlacement({
    layoutTree: wideTree640,
    viewport: { width: 1920, height: 900 },
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ cols: 118 }),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen({ items: [wideRow] }),
  });
  const widened640Wide = computeSafeRightWidth({
    baseRightPx: 640,
    currentRightPx: 640,
    rightMaxPx: 900,
    zoom: 1,
    mainBounds: placed640Wide.mainBounds,
    termInner: placed640Wide.termInner,
    cols: placed640Wide.knownCols,
    nextItems: placed640Wide.nextItems,
  });
  assert.equal(widened640Wide, 640 + WIDE_RIGHT_STEP_PX, "on a wide window, 640 px rail gets base plus WIDE_RIGHT_STEP_PX");
  const tree480 = makeFixtureLayout({ rightSize: { px: 480 }, panelsHidden: true });
  const placed480 = computePlacement({
    layoutTree: tree480,
    viewport: { width: 1920, height: 900 },
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ cols: 136 }),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen({ items: [wideRow] }),
  });
  assert.equal(
    computeSafeRightWidth({
      baseRightPx: 480,
      currentRightPx: 480,
      rightMaxPx: 900,
      zoom: 1,
      mainBounds: placed480.mainBounds,
      termInner: placed480.termInner,
      cols: placed480.knownCols,
      nextItems: placed480.nextItems,
    }),
    480,
    "480 px base behaves as before and does not widen",
  );
});

test("hidden rail reveals for an open surface, hides again on close unless the owner changes visibility, and falls back under the terminal when unavailable", () => {
  const viewport = { width: 1400, height: 760 };

  // 1. Rail hidden at startup while panels inside it (Files, Artifactr, Walkr) are NOT
  //    individually hidden: open surface shows the rail, and close hides it again (also after reload).
  const tree = makeFixtureLayout({ rightHidden: true, panelsHidden: false, gap: 8 });
  let visStore = null;
  const makeVisMgr = () => new RightVisibilityManager({
    readSaved: () => visStore,
    writeSaved: (next) => { visStore = next; },
    run: (cmd, args) => applyLayoutCommand(tree, cmd, args),
  });
  const display = resolveRightDisplayBlock(tree, { hostBlockId: "owner-rail", rightId: "right" });
  assert.ok(display && display.blockId === "owner-rail-right");

  const vis1 = makeVisMgr();
  vis1.ensureVisible({ layoutName: "l1", layoutTree: tree, rightId: "right", displayBlockId: display.blockId });
  assert.equal(findLayoutNode(tree, "right").hidden, false, "hidden right rail is shown for open surface");

  const placed = computePlacement({
    layoutTree: tree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState(),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: display.blockId,
    screenText: makeScreen(),
  });
  applyLayoutCommand(tree, "layout.resize", { id: display.blockId, px: placed.blockHeightPx });
  const openBounds = computeLayoutBounds(tree, viewport.width, viewport.height, 1);
  assert.ok(openBounds.get(display.blockId).h > 0, "card is visible in the revealed right rail");

  // Confirm revealed state, simulate mod reload, then close: right rail hides again even though
  // Files/Artifactr/Walkr were never individually hidden.
  vis1.observe("l1", tree);
  const visAfterReload = makeVisMgr();
  applyLayoutCommand(tree, "layout.resize", { id: display.blockId, px: CLOSED_PX });
  visAfterReload.restore("l1", tree);
  assert.equal(findLayoutNode(tree, "right").hidden, true, "mod-revealed right rail hides again at close");

  // 2. If the owner changes a panel's visibility inside the revealed rail while cards show,
  //    closing the cards leaves the rail open.
  visAfterReload.ensureVisible({ layoutName: "l1", layoutTree: tree, rightId: "right", displayBlockId: display.blockId });
  visAfterReload.observe("l1", tree);
  applyLayoutCommand(tree, "layout.show", { id: "todo-panel" }); // owner shows another panel
  visAfterReload.restore("l1", tree);
  assert.equal(findLayoutNode(tree, "right").hidden, false, "rail stays open when owner changed panel visibility meanwhile");

  // 3. When the layout has no display block in the right rail (or show fails), the always-loaded
  //    host falls back to drawing under the terminal in work-main and collapses cleanly at close.
  const noRightBlockTree = makeFixtureLayout({ includeRightDisplay: false, rightHidden: true });
  assert.equal(resolveRightDisplayBlock(noRightBlockTree, { hostBlockId: "owner-rail", rightId: "right" }), null);

  const fallbackRail = new Rail({
    block: "owner-rail",
    place: "right",
    run: (cmd, args) => applyLayoutCommand(noRightBlockTree, cmd, args),
    readContext: () => ({
      spaces: [{ id: "s1", active: true, tabs: [{ id: "tab1", active: true }] }],
      panes: [{ pane: "p1", terminal: "t1", tab: "tab1" }],
      agents: [],
      focused: { space: "s1" },
      terminals: [],
      machines: [],
    }),
  });
  fallbackRail.attachLink({ url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) });
  fallbackRail.setViewport({ height: 760, zoom: 1, barsPx: 70, titlebarPx: 0 });
  fallbackRail.onState({ kind: "connected" });
  fallbackRail.onOpen();
  fallbackRail.onFrame(JSON.stringify({
    version: "1.0",
    createSurface: {
      surfaceId: "owner-tasks:t1",
      catalogId: A2UI_BASIC_CATALOG,
      components: [
        {
          id: "root",
          component: "Column",
          "@metadata": { extensions: { owner_rail_layout: "two-column" } },
          children: ["header", "body"],
        },
        { id: "header", component: "Row", children: ["title"] },
        { id: "title", component: "Text", text: "Owner tasks" },
        { id: "body", component: "Row", children: ["left", "right"] },
        { id: "left", component: "Column", children: [] },
        { id: "right", component: "Column", children: [] },
      ],
    },
  }));
  // Right rail unavailable -> switch host to bottom fallback under the terminal.
  fallbackRail.setEffectivePlace("bottom");
  fallbackRail.syncSize();
  const underBounds = computeLayoutBounds(noRightBlockTree, viewport.width, viewport.height, 1);
  assert.ok(underBounds.get("owner-rail").h > 0, "cards draw under the terminal when right rail cannot show them");

  fallbackRail.onFrame(JSON.stringify({ version: "1.0", deleteSurface: { surfaceId: "owner-tasks:t1" } }));
  assert.equal(findLayoutNode(noRightBlockTree, "owner-rail").size.px, CLOSED_PX, "bottom fallback collapses to 0 at close");
});

test("two copies in one layout open one connection and send one answer for one click", async () => {
  // Check both the intentional `role: "display"` pair (even with an injected `address` prop) and
  // an accidental duplicate non-display `place: "right"` block inside `right`.
  for (const rightDisplayRole of ["display", "duplicate"]) {
    const tree = makeFixtureLayout({ rightDisplayRole });
    const hostProps = findLayoutNode(tree, "owner-rail").content.props;
    const displayPropsRaw = findLayoutNode(tree, "owner-rail-right").content.props;
    // Simulate sandbox scripts injecting `address` on every owner-rail block.
    const displayProps = { ...displayPropsRaw, address: "ws://127.0.0.1:9/a2ui" };

    const hostStart = startOf(false, () => hostProps);
    const displayStart = startOf(false, () => displayProps);
    assert.equal(shouldYieldToHost(hostStart, tree).yield, false, `${rightDisplayRole}: work-main copy owns connection`);
    const displayYield = shouldYieldToHost(displayStart, tree);
    assert.equal(displayYield.yield, true, `${rightDisplayRole}: right-rail copy yields to host`);
    assert.equal(displayYield.hostId, "owner-rail");

    let connectCount = 0;
    const sock = makeFakeSocket();
    const hub = new OwnerRailHub();
    const rail = new Rail({
      block: hostStart.block,
      displayBlock: "owner-rail-right",
      place: hostStart.place,
      readContext: () => ({
        spaces: [{ id: "s1", active: true, tabs: [{ id: "tab1", active: true }] }],
        panes: [{ pane: "p1", terminal: "t1", tab: "tab1" }],
        agents: [],
        focused: { space: "s1" },
        terminals: [],
        machines: [],
      }),
    });
    const link = new Link(hostStart.url, {
      connect: async () => {
        connectCount += 1;
        return sock;
      },
    });
    rail.attachLink(link, new Map());
    const runPromise = rail.runLink(link, { sleep: () => new Promise(() => {}) });
    const host = { rail, closed: false };
    hub.registerHost("owner-rail", host);

    const displayEntry = { hostId: displayYield.hostId, closed: false, notify: () => {} };
    hub.registerDisplay("owner-rail-right", displayEntry);

    // Wait for the single connection to open, then deliver one surface with an answer button.
    for (let i = 0; i < 40 && !rail.open; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(connectCount, 1, `${rightDisplayRole}: exactly one connection opened`);

    sock.push(JSON.stringify({
      version: "1.0",
      createSurface: {
        surfaceId: "owner-tasks:t1",
        catalogId: A2UI_BASIC_CATALOG,
        components: [
          { id: "root", component: "Column", children: ["btn_done"] },
          {
            id: "btn_done",
            component: "Button",
            child: "btn_done_label",
            action: { event: { name: "choose", context: { targetLabel: "A", optionId: "done" } } },
          },
          { id: "btn_done_label", component: "Text", text: "Done" },
        ],
      },
    }));
    for (let i = 0; i < 40 && rail.shownSurfaces().length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));

    // Clicking the answer button from the display copy dispatches once through the single host link.
    const resolvedHost = hub.getHost(displayYield.hostId);
    const surface = resolvedHost.rail.shownSurfaces()[0];
    const handlers = resolvedHost.rail.surfaceHandlers(surface);
    let spawned = null;
    handlers.onButton("btn_done", surface.generation, {
      spawn: (fn) => { spawned = fn({ notify: () => {} }); },
    });
    await spawned;

    assert.equal(connectCount, 1, `${rightDisplayRole}: still one connection after answering`);
    assert.equal(sock.sent.length, 1, `${rightDisplayRole}: one answer click sends exactly one action`);
    const sentAction = JSON.parse(sock.sent[0]).action;
    assert.equal(sentAction.name, "choose");
    assert.equal(sentAction.surfaceId, "owner-tasks:t1");

    await rail.close();
    await runPromise;
  }
});

test("folding or unfolding a lowered fixed panel preserves its pre-card size after close", () => {
  const shown = [{ id: "owner-tasks:t1", token: 1 }];

  // 1. Low rail where Artifactr is lowered to its lowest borrowed height: clicking its header
  //    folds it (never unfolds to weight 1), keeps it folded on close, and unfolding restores the
  //    original pre-card height.
  for (const viewport of [
    { width: 1400, height: 620 },
    { width: 1400, height: 900 },
  ]) {
    const tree = makeFixtureLayout({ gap: 8, fixedPanels: true });
    const baseArtifactsPx = findLayoutNode(tree, "artifacts").size.px;
    const baseWalkrPx = findLayoutNode(tree, "walkr").size.px;
    const foldHead = findLayoutNode(tree, "artifacts").min;

    let sibStore = null;
    let foldStore = null;
    const makeMgr = () => new SiblingLayoutManager({
      readSaved: () => sibStore,
      writeSaved: (next) => { sibStore = next; },
      readFolded: () => foldStore,
      writeFolded: (next) => { foldStore = next; },
      run: (cmd, args) => applyLayoutCommand(tree, cmd, args),
    });

    const mgr = makeMgr();
    const placed = computePlacement({
      layoutTree: tree,
      viewport,
      settings: DEFAULT_SETTINGS,
      ...makeLiveState({ extraPane: true }),
      shown,
      blockId: "owner-rail-right",
      siblingState: mgr.stateFor("l1", tree),
      screenText: null,
    });
    mgr.apply({
      layoutName: "l1",
      layoutTree: tree,
      siblingResizes: placed.siblingResizes,
      hideSiblings: placed.hideSiblings,
      showSiblings: placed.showSiblings,
    });
    const loweredPx = findLayoutNode(tree, "artifacts").size.px;
    assert.ok(loweredPx > foldHead && loweredPx < baseArtifactsPx, `${viewport.height}px: lowered height stays above fold header`);
    mgr.observe("l1", tree);

    // Fold while cards show, then close cards, then unfold: returns to pre-card size, not lowered size or weight.
    const fold1 = foldCommands(tree, "artifacts", foldHead, foldStore);
    foldStore = fold1.saved;
    for (const [cmd, args] of fold1.commands) applyLayoutCommand(tree, cmd, args);
    assert.equal(findLayoutNode(tree, "artifacts").size.px, foldHead, `${viewport.height}px: header click folds lowered panel`);

    makeMgr().restore("l1", tree);
    assert.equal(findLayoutNode(tree, "artifacts").size.px, foldHead, `${viewport.height}px: owner-folded panel stays folded at close`);
    assert.equal(findLayoutNode(tree, "walkr").size.px, baseWalkrPx, `${viewport.height}px: untouched panel restores at close`);

    const unfold1 = foldCommands(tree, "artifacts", foldHead, foldStore);
    foldStore = unfold1.saved;
    for (const [cmd, args] of unfold1.commands) applyLayoutCommand(tree, cmd, args);
    assert.equal(findLayoutNode(tree, "artifacts").size.px, baseArtifactsPx, `${viewport.height}px: unfold after close restores pre-card size`);

    // 2. Fold AND unfold while cards stay open, then close cards: returns to pre-card size.
    const mgr2 = makeMgr();
    const placed2 = computePlacement({
      layoutTree: tree,
      viewport,
      settings: DEFAULT_SETTINGS,
      ...makeLiveState({ extraPane: true }),
      shown,
      blockId: "owner-rail-right",
      siblingState: mgr2.stateFor("l1", tree),
      screenText: null,
    });
    mgr2.apply({
      layoutName: "l1",
      layoutTree: tree,
      siblingResizes: placed2.siblingResizes,
      hideSiblings: placed2.hideSiblings,
      showSiblings: placed2.showSiblings,
    });
    mgr2.observe("l1", tree);

    const fold2 = foldCommands(tree, "artifacts", foldHead, foldStore);
    foldStore = fold2.saved;
    for (const [cmd, args] of fold2.commands) applyLayoutCommand(tree, cmd, args);
    mgr2.observe("l1", tree);

    const unfold2 = foldCommands(tree, "artifacts", foldHead, foldStore);
    foldStore = unfold2.saved;
    for (const [cmd, args] of unfold2.commands) applyLayoutCommand(tree, cmd, args);
    mgr2.observe("l1", tree);

    const placed3 = computePlacement({
      layoutTree: tree,
      viewport,
      settings: DEFAULT_SETTINGS,
      ...makeLiveState({ extraPane: true }),
      shown,
      blockId: "owner-rail-right",
      siblingState: mgr2.stateFor("l1", tree),
      screenText: null,
    });
    mgr2.apply({
      layoutName: "l1",
      layoutTree: tree,
      siblingResizes: placed3.siblingResizes,
      hideSiblings: placed3.hideSiblings,
      showSiblings: placed3.showSiblings,
    });

    makeMgr().restore("l1", tree);
    assert.equal(findLayoutNode(tree, "artifacts").size.px, baseArtifactsPx, `${viewport.height}px: fold+unfold while open restores pre-card size at close`);
    assert.equal(findLayoutNode(tree, "walkr").size.px, baseWalkrPx, `${viewport.height}px: sibling restores at close`);
  }
});

test("closing during a layout switch runs no command on the next layout and restores the outgoing layout when it reloads", () => {
  const layoutA = makeFixtureLayout({ rightHidden: true, rightSize: { px: 340 }, gap: 8, fixedPanels: true });
  const layoutB = makeFixtureLayout({ rightHidden: false, rightSize: { px: 340 }, gap: 0, fixedPanels: true });
  findLayoutNode(layoutB, "artifacts").size = { px: 244 };
  findLayoutNode(layoutB, "walkr").size = { px: 112 };

  const baseA = {
    rightHidden: findLayoutNode(layoutA, "right").hidden,
    rightPx: findLayoutNode(layoutA, "right").size.px,
    artifactsPx: findLayoutNode(layoutA, "artifacts").size.px,
    walkrPx: findLayoutNode(layoutA, "walkr").size.px,
  };
  const baseB = {
    rightHidden: findLayoutNode(layoutB, "right").hidden,
    rightPx: findLayoutNode(layoutB, "right").size.px,
    artifactsPx: findLayoutNode(layoutB, "artifacts").size.px,
    walkrPx: findLayoutNode(layoutB, "walkr").size.px,
  };

  let activeLayout = "layout-a";
  let sibStore = null;
  let widthStore = null;
  let visStore = null;
  const cmdsByLayout = { "layout-a": [], "layout-b": [] };
  const trees = { "layout-a": layoutA, "layout-b": layoutB };

  const runOnActive = (cmd, args) => {
    cmdsByLayout[activeLayout].push([cmd, args]);
    applyLayoutCommand(trees[activeLayout], cmd, args);
  };
  const makeManagers = () => ({
    sib: new SiblingLayoutManager({
      readSaved: () => sibStore,
      writeSaved: (next) => { sibStore = next; },
      run: runOnActive,
      getCurrentLayout: () => activeLayout,
    }),
    width: new RightWidthManager({
      readSaved: () => widthStore,
      writeSaved: (next) => { widthStore = next; },
      run: runOnActive,
      getCurrentLayout: () => activeLayout,
    }),
    vis: new RightVisibilityManager({
      readSaved: () => visStore,
      writeSaved: (next) => { visStore = next; },
      run: runOnActive,
      getCurrentLayout: () => activeLayout,
    }),
  });

  // 1. Open cards in layout-a: reveal hidden right rail, widen right rail, and lower fixed panels.
  const openMgrs = makeManagers();
  openMgrs.vis.ensureVisible({ layoutName: "layout-a", layoutTree: layoutA, rightId: "right", displayBlockId: "owner-rail-right" });
  openMgrs.vis.observe("layout-a", layoutA);
  openMgrs.width.apply({ layoutName: "layout-a", rightId: "right", layoutTree: layoutA, targetPx: 440, active: true });
  openMgrs.width.observe("layout-a", "right", findLayoutNode(layoutA, "right").size.px);
  const placed = computePlacement({
    layoutTree: layoutA,
    viewport: { width: 1400, height: 620 },
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ extraPane: true }),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    siblingState: openMgrs.sib.stateFor("layout-a", layoutA),
    screenText: null,
  });
  openMgrs.sib.apply({
    layoutName: "layout-a",
    layoutTree: layoutA,
    siblingResizes: placed.siblingResizes,
    hideSiblings: placed.hideSiblings,
    showSiblings: placed.showSiblings,
  });
  openMgrs.sib.observe("layout-a", layoutA);
  assert.equal(findLayoutNode(layoutA, "right").hidden, false);
  assert.ok(findLayoutNode(layoutA, "artifacts").size.px < baseA.artifactsPx);

  // 2. Switch to layout-b: any restore attempt for layout-a while layout-b is active must run
  //    zero commands on layout-b and must keep layout-a's saved records intact.
  activeLayout = "layout-b";
  openMgrs.sib.restore("layout-a", layoutB);
  openMgrs.width.apply({ layoutName: "layout-a", rightId: "right", layoutTree: layoutB, active: false });
  openMgrs.vis.restore("layout-a", layoutB);

  assert.equal(cmdsByLayout["layout-b"].length, 0, "no layout command runs on layout-b during layout-a close");
  assert.equal(findLayoutNode(layoutB, "right").hidden, baseB.rightHidden, "layout-b keeps its own rail visibility");
  assert.equal(findLayoutNode(layoutB, "right").size.px, baseB.rightPx, "layout-b keeps its own rail width");
  assert.equal(findLayoutNode(layoutB, "artifacts").size.px, baseB.artifactsPx, "layout-b keeps its own Artifactr height");
  assert.equal(findLayoutNode(layoutB, "walkr").size.px, baseB.walkrPx, "layout-b keeps its own Walkr height");
  assert.ok(sibStore?.["layout-a"] && widthStore?.["layout-a"] && visStore?.["layout-a"], "layout-a records survive the switch");

  // 3. Reload layout-a (e.g. after switching back or restarting the app): fresh managers restore
  //    layout-a from its preserved records before new cards change it.
  activeLayout = "layout-a";
  const reloadedMgrs = makeManagers();
  const sibRes = reloadedMgrs.sib.restore("layout-a", layoutA);
  reloadedMgrs.width.apply({ layoutName: "layout-a", rightId: "right", layoutTree: layoutA, active: false });
  reloadedMgrs.vis.restore("layout-a", layoutA, {
    modHiddenIds: sibRes.modHiddenIds,
    ownerTouchedPanel: sibRes.hadManualVisibilityChange,
  });

  assert.equal(findLayoutNode(layoutA, "artifacts").size.px, baseA.artifactsPx, "layout-a Artifactr height restored on reload");
  assert.equal(findLayoutNode(layoutA, "walkr").size.px, baseA.walkrPx, "layout-a Walkr height restored on reload");
  assert.equal(findLayoutNode(layoutA, "right").size.px, baseA.rightPx, "layout-a right width restored on reload");
  assert.equal(findLayoutNode(layoutA, "right").hidden, baseA.rightHidden, "layout-a hidden rail restored on reload");
});

test("in exact mode, the first card row aligns with the matching terminal row with and without the status line", () => {
  const makeTwoColSurface = ({ firstLabel = "[A]", statusLine = "" } = {}) => {
    const components = new Map([
      [
        "root",
        {
          id: "root",
          component: "Column",
          "@metadata": { extensions: { owner_rail_layout: "two-column" } },
          children: ["header", "status_line", "body"],
        },
      ],
      ["header", { id: "header", component: "Row", children: ["hdr_title", "btn_close"] }],
      ["hdr_title", { id: "hdr_title", component: "Text", variant: "h5", text: "Owner tasks" }],
      ["btn_close", { id: "btn_close", component: "Button", child: "btn_close_label" }],
      ["btn_close_label", { id: "btn_close_label", component: "Text", text: "Close" }],
      ["status_line", { id: "status_line", component: "Text", variant: "caption", text: statusLine }],
      ["body", { id: "body", component: "Row", children: ["left", "right"] }],
      ["left", { id: "left", component: "Column", children: ["focused_text"] }],
      ["focused_text", { id: "focused_text", component: "Text", text: `${firstLabel} Decide the next step.` }],
      ["right", { id: "right", component: "Column", children: [] }],
    ]);
    return { id: "owner-tasks:t1", token: 1, components, data: {}, missing: [] };
  };

  const viewport = { width: 1280, height: 820 };
  const screen = makeScreen({
    leading: 16,
    items: [
      "- [A] Owner decides: Option one or option two.",
      "- [B] Owner decides: Approve the second step.",
    ],
    tail: 4,
  });
  const statusText = "Coordinator works now. Send is possible again after its next report; you can prepare answers.";

  for (const { theme, gap } of [
    { theme: "obsidian-hairline", gap: 0 },
    { theme: "tokyo-pill", gap: 8 },
  ]) {
    for (const zoom of [1, 0.9]) {
      const settings = { ...DEFAULT_SETTINGS, theme, zoom };
      const layoutTree = makeFixtureLayout({ gap });
      const live = makeLiveState({ cols: 82, rows: 39 });

      const withoutStatus = computePlacement({
        layoutTree,
        viewport,
        settings,
        ...live,
        shown: [makeTwoColSurface({ firstLabel: "[A]", statusLine: "" })],
        blockId: "owner-rail-right",
        screenText: screen,
      });
      const withStatus = computePlacement({
        layoutTree,
        viewport,
        settings,
        ...live,
        shown: [makeTwoColSurface({ firstLabel: "[A]", statusLine: statusText })],
        blockId: "owner-rail-right",
        screenText: screen,
      });
      const focusedB = computePlacement({
        layoutTree,
        viewport,
        settings,
        ...live,
        shown: [makeTwoColSurface({ firstLabel: "[B]", statusLine: "" })],
        blockId: "owner-rail-right",
        screenText: screen,
      });

      const tag = `${theme} zoom=${zoom}`;
      assert.equal(withoutStatus.mode, "exact", `${tag}: without status uses exact mode`);
      assert.equal(withStatus.mode, "exact", `${tag}: with status uses exact mode`);
      assert.equal(focusedB.mode, "exact", `${tag}: [B] uses exact mode`);
      assert.equal(withoutStatus.targetRowLabel, "[A]", `${tag}: matches [A]`);
      assert.equal(focusedB.targetRowLabel, "[B]", `${tag}: matches [B]`);

      const cardMidWithout = withoutStatus.rect.y + withoutStatus.cardTextOffsetPx;
      const cardMidWith = withStatus.rect.y + withStatus.cardTextOffsetPx;
      const cardMidB = focusedB.rect.y + focusedB.cardTextOffsetPx;

      assert.ok(
        Math.abs(cardMidWithout - withoutStatus.targetRowMidY) <= 6,
        `${tag}: without status, card [A] middle (${cardMidWithout}) matches terminal [A] middle (${withoutStatus.targetRowMidY})`,
      );
      assert.ok(
        Math.abs(cardMidWith - withStatus.targetRowMidY) <= 6,
        `${tag}: with status, card [A] middle (${cardMidWith}) matches terminal [A] middle (${withStatus.targetRowMidY})`,
      );
      assert.ok(
        withStatus.rect.y < withoutStatus.rect.y,
        `${tag}: status line shifts block top higher so [A] stays aligned`,
      );
      assert.ok(
        Math.abs(cardMidB - focusedB.targetRowMidY) <= 6,
        `${tag}: card [B] middle (${cardMidB}) matches terminal [B] middle (${focusedB.targetRowMidY})`,
      );
      assert.ok(
        focusedB.rect.y > withoutStatus.rect.y,
        `${tag}: card starting at [B] sits lower than card starting at [A]`,
      );

      // When [A] is near the top of the rail, the block clamps to the allowed top without leaving
      // the rail or sharing room with sibling panels.
      const nearTopScreen = makeScreen({ leading: 0, tail: 20 });
      const clampedTree = makeFixtureLayout({ gap });
      const clamped = computePlacement({
        layoutTree: clampedTree,
        viewport,
        settings,
        ...live,
        shown: [makeTwoColSurface({ firstLabel: "[A]", statusLine: statusText })],
        blockId: "owner-rail-right",
        screenText: nearTopScreen,
      });
      assert.equal(clamped.mode, "exact", `${tag}: near-top stays in exact mode`);
      const clampedSib = new SiblingLayoutManager({
        readSaved: () => null,
        writeSaved: () => {},
        run: (cmd, args) => applyLayoutCommand(clampedTree, cmd, args),
      });
      clampedSib.apply({
        layoutName: "l1",
        layoutTree: clampedTree,
        siblingResizes: clamped.siblingResizes,
        hideSiblings: clamped.hideSiblings,
        showSiblings: clamped.showSiblings,
      });
      applyLayoutCommand(clampedTree, "layout.resize", { id: "owner-rail-right", px: clamped.blockHeightPx });
      const clampedBounds = computeLayoutBounds(clampedTree, viewport.width, viewport.height, zoom);
      const railBox = clampedBounds.get("right-panels");
      const cardsBox = clampedBounds.get("owner-rail-right");
      assert.ok(cardsBox.y >= railBox.y - 0.5, `${tag}: clamped cards stay inside top of rail`);
      assert.ok(cardsBox.y + cardsBox.h <= railBox.y + railBox.h + 0.5, `${tag}: clamped cards stay inside bottom of rail`);
      for (const sibId of ["tree", "artifacts", "walkr"]) {
        const sib = clampedBounds.get(sibId);
        if (sib) {
          assert.ok(sib.y + sib.h <= cardsBox.y + 0.5, `${tag}: ${sibId} does not share room with clamped cards`);
        }
      }

      const emptyRailTree = makeFixtureLayout({ gap, panelsHidden: true });
      const clampedNoSibs = computePlacement({
        layoutTree: emptyRailTree,
        viewport,
        settings,
        ...live,
        shown: [makeTwoColSurface({ firstLabel: "[A]", statusLine: statusText })],
        blockId: "owner-rail-right",
        screenText: nearTopScreen,
      });
      assert.equal(clampedNoSibs.topSpacerPx, 0, `${tag}: near-top with no siblings starts at top of rail`);
      assert.ok(clampedNoSibs.rect.y >= clampedNoSibs.parentBounds.y - 0.5, `${tag}: never leaves top of empty rail`);
    }
  }
});

test("a display under a hidden parent column gets no card height in the rail, so the host uses the fallback", () => {
  const viewport = { width: 1500, height: 760 };
  const tree = makeFixtureLayout({ rightHidden: false, panelsHidden: false, gap: 0 });
  const rightNode = findLayoutNode(tree, "right");
  findLayoutNode(tree, "right-panels").hidden = true;

  assert.equal(isPathVisible(rightNode, "owner-rail-right"), false);
  assert.equal(canRevealDisplayPath(rightNode, "owner-rail-right"), false);
  const placed = computePlacement({
    layoutTree: tree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState(),
    shown: [{ id: "owner-tasks:t1", token: 1 }],
    blockId: "owner-rail-right",
    screenText: makeScreen(),
  });
  assert.equal(placed.cardHeightPx, 0, "hidden parent column yields no right-rail card height");
});

test("failed or skipped sibling restore keeps its record and the next load of that layout restores the panel", async () => {
  const shown = [{ id: "owner-tasks:t1", token: 1 }];
  const viewport = { width: 1400, height: 500 };

  // 1. A failed restore command (`{ error }`) keeps that sibling's record until the next load restores it.
  const failTree = makeFixtureLayout({ gap: 8, fixedPanels: true });
  const failBaseArtifacts = findLayoutNode(failTree, "artifacts").size.px;
  const failBaseWalkr = findLayoutNode(failTree, "walkr").size.px;
  let failStore = null;
  const makeFailMgr = () => new SiblingLayoutManager({
    readSaved: () => failStore,
    writeSaved: (next) => { failStore = next; },
    run: (cmd, args) => applyLayoutCommand(failTree, cmd, args),
    getCurrentLayout: () => "pill",
  });
  const failMgr = makeFailMgr();
  const failPlaced = computePlacement({
    layoutTree: failTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ extraPane: true }),
    shown,
    blockId: "owner-rail-right",
    siblingState: failMgr.stateFor("pill", failTree),
    screenText: null,
  });
  failMgr.apply({
    layoutName: "pill",
    layoutTree: failTree,
    siblingResizes: failPlaced.siblingResizes,
    hideSiblings: failPlaced.hideSiblings,
    showSiblings: failPlaced.showSiblings,
  });
  failMgr.observe("pill", failTree);
  assert.ok(findLayoutNode(failTree, "artifacts").size.px < failBaseArtifacts);
  assert.ok(findLayoutNode(failTree, "walkr").size.px < failBaseWalkr);

  const firstAttempt = await failMgr.restoreAsync("pill", failTree, {
    runResultFn: async (cmd, args) => {
      if (args.id === "artifacts") return { error: "busy" };
      applyLayoutCommand(failTree, cmd, args);
      return { ok: true };
    },
  });
  assert.equal(firstAttempt.ok, false);
  assert.ok(findLayoutNode(failTree, "artifacts").size.px < failBaseArtifacts, "failed sibling stayed lowered");
  assert.equal(findLayoutNode(failTree, "walkr").size.px, failBaseWalkr, "succeeded sibling restored");
  assert.equal(makeFailMgr().hasSaved("pill"), true, "failed sibling kept its saved record");

  const nextLoad = await makeFailMgr().restoreAsync("pill", failTree, {
    runResultFn: async (cmd, args) => {
      applyLayoutCommand(failTree, cmd, args);
      return { ok: true };
    },
  });
  assert.equal(nextLoad.ok, true);
  assert.equal(findLayoutNode(failTree, "artifacts").size.px, failBaseArtifacts, "next load restored failed sibling");
  assert.equal(makeFailMgr().hasSaved("pill"), false);

  // 2. Switching layouts after the first sibling restore completes does not run the second command
  //    on the incoming layout; its record stays until the outgoing layout loads again.
  const pillTree = makeFixtureLayout({ gap: 8, fixedPanels: true });
  const hairlineTree = makeFixtureLayout({ gap: 0, fixedPanels: true });
  findLayoutNode(hairlineTree, "artifacts").size = { px: 244 };
  findLayoutNode(hairlineTree, "walkr").size = { px: 112 };
  const pillBaseArtifacts = findLayoutNode(pillTree, "artifacts").size.px;
  const pillBaseWalkr = findLayoutNode(pillTree, "walkr").size.px;

  let activeLayout = "pill";
  let switchStore = null;
  const trees = { pill: pillTree, hairline: hairlineTree };
  const makeSwitchMgr = () => new SiblingLayoutManager({
    readSaved: () => switchStore,
    writeSaved: (next) => { switchStore = next; },
    run: (cmd, args) => applyLayoutCommand(trees[activeLayout], cmd, args),
    getCurrentLayout: () => activeLayout,
  });

  const openMgr = makeSwitchMgr();
  const pillPlaced = computePlacement({
    layoutTree: pillTree,
    viewport,
    settings: DEFAULT_SETTINGS,
    ...makeLiveState({ extraPane: true }),
    shown,
    blockId: "owner-rail-right",
    siblingState: openMgr.stateFor("pill", pillTree),
    screenText: null,
  });
  openMgr.apply({
    layoutName: "pill",
    layoutTree: pillTree,
    siblingResizes: pillPlaced.siblingResizes,
    hideSiblings: pillPlaced.hideSiblings,
    showSiblings: pillPlaced.showSiblings,
  });
  openMgr.observe("pill", pillTree);
  assert.ok(findLayoutNode(pillTree, "artifacts").size.px < pillBaseArtifacts);
  assert.ok(findLayoutNode(pillTree, "walkr").size.px < pillBaseWalkr);

  let switched = false;
  const interrupted = await openMgr.restoreAsync("pill", pillTree, {
    getLayoutTree: () => trees[activeLayout],
    runResultFn: async (cmd, args) => {
      applyLayoutCommand(trees[activeLayout], cmd, args);
      if (!switched) {
        switched = true;
        activeLayout = "hairline";
      }
      return { ok: true };
    },
  });
  assert.equal(interrupted.ok, false);
  assert.equal(findLayoutNode(hairlineTree, "artifacts").size.px, 244, "incoming hairline Artifactr untouched");
  assert.equal(findLayoutNode(hairlineTree, "walkr").size.px, 112, "incoming hairline Walkr untouched");
  assert.ok(findLayoutNode(pillTree, "walkr").size.px < pillBaseWalkr, "second pill sibling did not run across switch");
  assert.equal(makeSwitchMgr().hasSaved("pill"), true, "unrestored pill sibling record survived switch");

  // Reload pill later: fresh manager restores the remaining sibling cleanly.
  activeLayout = "pill";
  const reloaded = await makeSwitchMgr().restoreAsync("pill", pillTree, {
    getLayoutTree: () => trees[activeLayout],
    runResultFn: async (cmd, args) => {
      applyLayoutCommand(trees[activeLayout], cmd, args);
      return { ok: true };
    },
  });
  assert.equal(reloaded.ok, true);
  assert.equal(findLayoutNode(pillTree, "artifacts").size.px, pillBaseArtifacts, "pill Artifactr restored");
  assert.equal(findLayoutNode(pillTree, "walkr").size.px, pillBaseWalkr, "pill Walkr restored on next load");
  assert.equal(makeSwitchMgr().hasSaved("pill"), false);
});
