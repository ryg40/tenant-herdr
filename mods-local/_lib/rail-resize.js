// Pure state machine and layout command planner for resizing and collapsing the right rail.
// No host imports ("herdr" or "gpui-kit"), so mods and Node tests load this file directly.
import { foldCommands, isFolded, railBlock, railFilesHead } from "./fold.js";
import { pathTo, railPath } from "./rail-panels.js";

/** Shared storage key holding `{ [layoutName]: { state, lastOpen } }`. */
export const RAIL_RESIZE_KEY = "rail.resize";

/** The four resize states in cycle order. */
export const RAIL_STATES = ["half", "third", "quarter", "collapsed"];

/** The open split states (valid targets when expanding from collapsed). */
export const OPEN_STATES = ["half", "third", "quarter"];

/** Fallback open state when no valid previous open state is stored. */
export const DEFAULT_OPEN_STATE = "third";

/** Narrow strip width (logical px) for the collapsed state; matches the folded left sidebar. */
export const COLLAPSED_PX = 44;

/** Threshold below which a pixel-sized right rail without a strip child counts as collapsed. */
export const COLLAPSED_THRESHOLD_PX = 60;

/** Minimum usable panel width (logical px); dragging an open rail narrower snaps to collapsed. */
export const DRAG_COLLAPSE_PX = 140;

/** Width (logical px) at or above which dragging a collapsed strip wider switches back to panels. */
export const DRAG_EXPAND_PX = 160;

/** Minimum usable width (logical px) for the main terminal column (`work-main`). */
export const MAIN_MIN_PX = 360;

/** Folded panel header height (px), shared with panel mods and fold.js. */
export const PANEL_FOLD_HEAD = 42;

/** Stack child ids inside `right`. */
export const PANELS_CHILD_ID = "right-panels";
export const STRIP_CHILD_ID = "right-strip";

/** Layout weights `[mainWeight, rightWeight]` for each open split state. */
export const STATE_WEIGHTS = {
  half: [1, 1],
  third: [2, 1],
  quarter: [3, 1],
};

/** Short labels for UI tooltips and compact indicators. */
export const STATE_META = {
  half: { short: "1/2", label: "1/2 split", icon: "mods/rail-resize/split-half.svg" },
  third: { short: "1/3", label: "1/3 split", icon: "mods/rail-resize/split-third.svg" },
  quarter: { short: "1/4", label: "1/4 split", icon: "mods/rail-resize/split-quarter.svg" },
  collapsed: { short: "", label: "collapsed", icon: "mods/rail-resize/split-collapsed.svg" },
};

const WEIGHT_TOLERANCE = 0.02;
const DEFAULT_LAYOUT_KEY = "_default";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isValidState(value) {
  return typeof value === "string" && RAIL_STATES.includes(value);
}

export function isValidOpenState(value) {
  return typeof value === "string" && OPEN_STATES.includes(value);
}

export function nextRailState(state) {
  const index = RAIL_STATES.indexOf(state);
  return index >= 0 ? RAIL_STATES[(index + 1) % RAIL_STATES.length] : RAIL_STATES[0];
}

function layoutKey(layoutName) {
  return typeof layoutName === "string" && layoutName !== "" ? layoutName : DEFAULT_LAYOUT_KEY;
}

function containsActiveTab(node) {
  if (!node || typeof node !== "object") return false;
  if (node.content && typeof node.content === "object" && typeof node.content.tab === "string") return true;
  return Array.isArray(node.children) && node.children.some(containsActiveTab);
}

function containsStripBlock(node) {
  if (!node || typeof node !== "object") return false;
  if (node.type === "block" && node.content?.mod === "rail-resize" && node.content?.props?.view === "strip") return true;
  return Array.isArray(node.children) && node.children.some(containsStripBlock);
}

function positiveWeight(size) {
  if (size == null) return 1;
  if (typeof size?.px === "number") return null;
  if (typeof size?.weight === "number" && Number.isFinite(size.weight) && size.weight > 0) return size.weight;
  return null;
}

/**
 * Finds the right rail node, its parent row, its main terminal sibling, and (when `right` is a
 * stack) its panels and collapsed-strip children.
 */
export function findRightContext(root, railId = "right") {
  const path = pathTo(root, (n) => n.id === railId);
  if (!path || path.length === 0) return null;
  const right = path.at(-1);
  const parent = path.length >= 2 ? path.at(-2) : null;
  let main = null;
  if (parent && parent.type === "row" && Array.isArray(parent.children)) {
    const siblings = parent.children.filter((c) => c && c.id !== right.id && !c.hidden);
    main = siblings.find(containsActiveTab)
      ?? siblings.find((c) => c.id === "work-main" || c.id === "main")
      ?? siblings.find((c) => positiveWeight(c.size) !== null)
      ?? null;
  }
  let stripChild = null;
  let panelsChild = null;
  if (right.type === "stack" && Array.isArray(right.children)) {
    stripChild = right.children.find((c) => c?.id === STRIP_CHILD_ID)
      ?? right.children.find(containsStripBlock)
      ?? null;
    panelsChild = right.children.find((c) => c?.id === PANELS_CHILD_ID)
      ?? right.children.find((c) => c && c !== stripChild)
      ?? null;
  }
  return { parent, right, main, panelsChild, stripChild };
}

/** True when `right` is currently showing its collapsed strip (or narrowed to strip width). */
export function isRailCollapsed(root, railId = "right") {
  const ctx = findRightContext(root, railId);
  if (!ctx) return false;
  const { right, stripChild } = ctx;
  if (right.type === "stack" && stripChild) {
    const active = right.active ?? right.children?.[0]?.id;
    return active === stripChild.id;
  }
  return typeof right.size?.px === "number" && Number.isFinite(right.size.px) && right.size.px > 0 && right.size.px <= COLLAPSED_THRESHOLD_PX;
}

/**
 * Infers the current preset state from the live layout tree (`"collapsed"`, `"half"`, `"third"`,
 * `"quarter"`), or `null` when open at a pixel width or custom dragged weights.
 */
export function inferStateFromLayout(root, railId = "right") {
  const ctx = findRightContext(root, railId);
  if (!ctx) return null;
  if (isRailCollapsed(root, railId)) return "collapsed";
  const wMain = ctx.main ? positiveWeight(ctx.main.size) : null;
  const wRight = positiveWeight(ctx.right.size);
  if (wMain === null || wRight === null) return null;
  const frac = wRight / (wMain + wRight);
  for (const state of OPEN_STATES) {
    const [mw, rw] = STATE_WEIGHTS[state];
    if (Math.abs(frac - rw / (mw + rw)) <= WEIGHT_TOLERANCE) return state;
  }
  return null;
}

function readEntry(rawStored, layoutName) {
  if (!isPlainObject(rawStored)) return null;
  const entry = rawStored[layoutKey(layoutName)];
  return isPlainObject(entry) ? entry : null;
}

/**
 * Resolves the effective rail state from the live layout and persisted shared state.
 * Any missing or damaged stored value falls back cleanly to valid states without throwing.
 *
 * Returns `{ state, lastOpen, next, collapsed, custom }`:
 * - `state`: active valid state (`half` | `third` | `quarter` | `collapsed`), or `null` when open
 *   at a non-preset width with no valid stored open state (first click then enters `half`).
 * - `lastOpen`: always a valid open state (`half` | `third` | `quarter`).
 * - `next`: always a valid state in `RAIL_STATES` that the next resize click enters.
 * - `collapsed`: whether the rail is currently collapsed in the layout tree.
 * - `custom`: true when the live rail width differs from its current preset (e.g. initial px or manual drag).
 */
export function resolveRailState(root, rawStored, layoutName = null, railId = "right") {
  const collapsed = isRailCollapsed(root, railId);
  const inferred = inferStateFromLayout(root, railId);
  const entry = readEntry(rawStored, layoutName);
  const storedState = isValidState(entry?.state) ? entry.state : null;
  const storedLastOpen = isValidOpenState(entry?.lastOpen)
    ? entry.lastOpen
    : (isValidOpenState(storedState) ? storedState : null);

  if (collapsed) {
    return {
      state: "collapsed",
      lastOpen: storedLastOpen ?? DEFAULT_OPEN_STATE,
      next: RAIL_STATES[0],
      collapsed: true,
      custom: false,
    };
  }

  if (isValidOpenState(storedState)) {
    return {
      state: storedState,
      lastOpen: storedState,
      next: nextRailState(storedState),
      collapsed: false,
      custom: inferred !== storedState,
    };
  }

  if (isValidOpenState(inferred)) {
    return {
      state: inferred,
      lastOpen: inferred,
      next: nextRailState(inferred),
      collapsed: false,
      custom: false,
    };
  }

  return {
    state: null,
    lastOpen: storedLastOpen ?? DEFAULT_OPEN_STATE,
    next: RAIL_STATES[0],
    collapsed: false,
    custom: true,
  };
}

/** Produces the next persisted shared object for `RAIL_RESIZE_KEY` without mutating `rawStored`. */
export function saveRailState(rawStored, layoutName, record) {
  const next = {};
  if (isPlainObject(rawStored)) {
    for (const [k, v] of Object.entries(rawStored)) {
      if (isPlainObject(v) && isValidState(v.state) && isValidOpenState(v.lastOpen)) {
        next[k] = { state: v.state, lastOpen: v.lastOpen };
      }
    }
  }
  const state = isValidState(record?.state) ? record.state : DEFAULT_OPEN_STATE;
  const lastOpen = isValidOpenState(record?.lastOpen)
    ? record.lastOpen
    : (isValidOpenState(state) ? state : DEFAULT_OPEN_STATE);
  next[layoutKey(layoutName)] = { state, lastOpen };
  return next;
}

/**
 * Layout commands to apply `targetState` (`half`, `third`, `quarter`, or `collapsed`).
 * Never emits `layout.hide` on any node and always keeps the main area visible.
 */
export function commandsForState(root, targetState, railId = "right") {
  if (!isValidState(targetState)) return [];
  const ctx = findRightContext(root, railId);
  if (!ctx) return [];
  const { right, main, panelsChild, stripChild } = ctx;
  const commands = [];

  if (targetState === "collapsed") {
    if (right.hidden) commands.push(["layout.show", { id: right.id }]);
    if (right.type === "stack" && stripChild && stripChild.hidden) {
      commands.push(["layout.show", { id: stripChild.id }]);
    }
    if (!(typeof right.size?.px === "number" && Math.abs(right.size.px - COLLAPSED_PX) <= 0.5)) {
      commands.push(["layout.resize", { id: right.id, px: COLLAPSED_PX }]);
    }
    if (right.type === "stack" && stripChild) {
      const active = right.active ?? right.children?.[0]?.id;
      if (active !== stripChild.id) {
        commands.push(["layout.select", { stack: right.id, child: stripChild.id }]);
      }
    }
    return commands;
  }

  const [mainWeight, rightWeight] = STATE_WEIGHTS[targetState];
  if (right.hidden) commands.push(["layout.show", { id: right.id }]);
  if (right.type === "stack" && panelsChild && panelsChild.hidden) {
    commands.push(["layout.show", { id: panelsChild.id }]);
  }
  if (main) commands.push(["layout.resize", { id: main.id, weight: mainWeight }]);
  commands.push(["layout.resize", { id: right.id, weight: rightWeight }]);
  if (right.type === "stack" && panelsChild) {
    const active = right.active ?? right.children?.[0]?.id;
    if (active !== panelsChild.id) {
      commands.push(["layout.select", { stack: right.id, child: panelsChild.id }]);
    }
  }
  return commands;
}

/** One click on the bottom resize button: advances to the next state in the four-state cycle. */
export function cycleRail(root, rawStored, layoutName = null, railId = "right") {
  const current = resolveRailState(root, rawStored, layoutName, railId);
  const target = current.next;
  const lastOpen = isValidOpenState(target) ? target : current.lastOpen;
  const commands = commandsForState(root, target, railId);
  const saved = saveRailState(rawStored, layoutName, { state: target, lastOpen });
  return { state: target, lastOpen, commands, saved };
}

/**
 * Click on a panel icon in the collapsed strip: reopens the rail at `lastOpen`, selects the panels
 * container, shows any hidden node on the panel's path, and unfolds the panel if it was folded.
 */
export function openPanelFromStrip(root, entry, rawStored, layoutName = null, folds = null, railId = "right") {
  const path = railPath(root, entry, railId);
  if (!path) return { state: null, lastOpen: null, commands: [], saved: null, folds: null };
  const current = resolveRailState(root, rawStored, layoutName, railId);
  const target = current.lastOpen;
  const commands = commandsForState(root, target, railId);
  const seen = new Set(commands.map(([name, args]) => `${name}:${JSON.stringify(args)}`));
  const pushUnique = (cmd) => {
    const sig = `${cmd[0]}:${JSON.stringify(cmd[1])}`;
    if (!seen.has(sig)) {
      seen.add(sig);
      commands.push(cmd);
    }
  };

  path.forEach((node, i) => {
    if (node.hidden) pushUnique(["layout.show", { id: node.id }]);
    if (node.type === "stack" && i < path.length - 1) {
      const active = node.active ?? node.children?.[0]?.id;
      if (active !== path[i + 1].id) {
        pushUnique(["layout.select", { stack: node.id, child: path[i + 1].id }]);
      }
    }
  });

  let nextFolds = null;
  const block = path.at(-1);
  const mod = block?.content?.mod;
  const head = mod === "rail-files" ? railFilesHead(block.content.props?.bare, block.min) : PANEL_FOLD_HEAD;
  if (block && typeof mod === "string" && isFolded(block, head)) {
    const unfold = railBlock(root, mod, railId)?.id === block.id
      ? foldCommands(root, mod, head, folds)
      : null;
    if (unfold) {
      for (const cmd of unfold.commands) pushUnique(cmd);
      nextFolds = unfold.saved;
    }
  }

  const saved = saveRailState(rawStored, layoutName, { state: target, lastOpen: target });
  return { state: target, lastOpen: target, commands, saved, folds: nextFolds };
}

/**
 * Commands to restore the last open split when another control (such as a tab-bar rail button)
 * opens a panel while the right rail is collapsed. Returns `null` when the rail is not collapsed.
 */
export function restoreOpenPlan(root, rawStored, layoutName = null, railId = "right") {
  if (!isRailCollapsed(root, railId)) return null;
  const current = resolveRailState(root, rawStored, layoutName, railId);
  const target = current.lastOpen;
  const ctx = findRightContext(root, railId);
  if (!ctx) return null;
  const [mainWeight, rightWeight] = STATE_WEIGHTS[target];
  const commands = [];
  if (ctx.main) commands.push(["layout.resize", { id: ctx.main.id, weight: mainWeight }]);
  commands.push(["layout.resize", { id: ctx.right.id, weight: rightWeight }]);
  const saved = saveRailState(rawStored, layoutName, { state: target, lastOpen: target });
  return { state: target, lastOpen: target, commands, saved };
}

/**
 * Combines a `flat-tabs` `railClick` result with a collapsed-rail restore when the click shows or
 * opens a panel. A hide click (emitting `layout.hide`) or no-op leaves a collapsed rail untouched.
 * Restore resizes run before `click.commands` so `right-panels` is never selected while `right` is
 * still at collapsed width.
 */
export function planRailRestore(root, click, rawStored, layoutName = null, railId = "right") {
  const clickCommands = Array.isArray(click?.commands) ? click.commands : [];
  const hides = clickCommands.some(([name]) => name === "layout.hide");
  const opens = !hides && (Boolean(click?.request) || clickCommands.length > 0);
  const restore = opens ? restoreOpenPlan(root, rawStored, layoutName, railId) : null;
  if (!restore) return { commands: clickCommands, saved: null };
  return {
    commands: [...restore.commands, ...clickCommands],
    saved: restore.saved,
  };
}

/**
 * Reconciles a hand-dragged right rail width against the panels/strip stack children:
 * - An open rail dragged narrower than `DRAG_COLLAPSE_PX` (either pixel-sized, or custom-weighted
 *   with a measured logical width below `DRAG_COLLAPSE_PX`) snaps to the collapsed strip at
 *   `COLLAPSED_PX` and stores `{ state: "collapsed", lastOpen }` keeping the last open state.
 *   Preset open splits (`half`, `third`, `quarter`) are never snapped by a narrow window or stale
 *   measurement.
 * - A collapsed strip dragged to at least `DRAG_EXPAND_PX` switches back to `right-panels`.
 * - A collapsed strip dragged slightly (still below `DRAG_EXPAND_PX`) snaps back to `COLLAPSED_PX`.
 * Returns `null` when no snap is needed.
 */
export function dragSyncPlan(root, rawStored, layoutName = null, measuredWidthPx = null, railId = "right") {
  const ctx = findRightContext(root, railId);
  if (!ctx || ctx.right.hidden || ctx.right.type !== "stack" || !ctx.stripChild || !ctx.panelsChild) {
    return null;
  }
  const active = ctx.right.active ?? ctx.right.children?.[0]?.id;
  const px = typeof ctx.right.size?.px === "number" && Number.isFinite(ctx.right.size.px)
    ? ctx.right.size.px
    : null;
  const measured = typeof measuredWidthPx === "number" && Number.isFinite(measuredWidthPx) && measuredWidthPx > 0
    ? measuredWidthPx
    : null;

  if (active === ctx.panelsChild.id) {
    const narrowPx = px !== null && px > 0 && px < DRAG_COLLAPSE_PX;
    const narrowWeighted = px === null
      && positiveWeight(ctx.right.size) !== null
      && inferStateFromLayout(root, railId) === null
      && measured !== null
      && measured < DRAG_COLLAPSE_PX;
    if (!narrowPx && !narrowWeighted) return null;
    const current = resolveRailState(root, rawStored, layoutName, railId);
    const lastOpen = current.lastOpen;
    const saved = saveRailState(rawStored, layoutName, { state: "collapsed", lastOpen });
    const commands = commandsForState(root, "collapsed", railId);
    return { action: "collapse", state: "collapsed", lastOpen, commands, saved };
  }

  if (active === ctx.stripChild.id && px !== null) {
    if (px >= DRAG_EXPAND_PX) {
      return {
        action: "expand",
        state: null,
        lastOpen: null,
        commands: [["layout.select", { stack: ctx.right.id, child: ctx.panelsChild.id }]],
        saved: null,
      };
    }
    if (px > 0 && Math.abs(px - COLLAPSED_PX) > 0.5) {
      return {
        action: "snap-strip",
        state: "collapsed",
        lastOpen: null,
        commands: [["layout.resize", { id: ctx.right.id, px: COLLAPSED_PX }]],
        saved: null,
      };
    }
  }

  return null;
}
