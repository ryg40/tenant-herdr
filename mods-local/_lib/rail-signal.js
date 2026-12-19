// Shared signal logic for the right-rail `walkr` and `artifacts` mods:
// - Way A: build high-visibility notification payloads (`notify()`) with an item-specific open action.
// - Way B: temporarily peek (expand/unhide/unfold) the right rail when a new item arrives while the
//   panel is hidden, folded, or collapsed, then restore the exact prior layout state unless the
//   owner changed the rail or dragged a divider in the meantime.
// Pure (no import of "herdr" or "gpui-kit"), so mods and Node tests load this file directly.
import { foldCommands, isFolded, railBlock } from "./fold.js";
import { OPEN_KEYS, newRequest } from "./rail-open.js";
import { RAIL, pathShown, pathTo, railPath } from "./rail-panels.js";
import {
  STATE_WEIGHTS,
  findRightContext,
  isRailCollapsed,
  resolveRailState,
  restoreOpenPlan,
} from "./rail-resize.js";

/** Shared key holding owner preferences for Walkr and Artifactr signals (`shared.json`). */
export const SIGNAL_SETTINGS_KEY = "rail.signals";

/** Shared key holding the active temporary right-rail peek record across mods and reloads. */
export const PEEK_KEY = "rail.signal-peek";

/** Recent rail width or panel height motion, or the end of a held drag. */
export const RAIL_DRAG_KEY = "rail.drag-activity";

/** Shared key written by `owner-rail` when it temporarily shrinks or hides right-rail siblings. */
export const OWNER_RAIL_SIBLINGS_KEY = "owner-rail.sibling-sizes";

/** Command prefix delivered to `flat-tabs` (`nextCommand()`) when a signal toast is clicked. */
export const SIGNAL_OPEN_PREFIX = "signal-open/";

/** Default toast duration in ms (longer than Herdr's 5 s default). */
export const DEFAULT_TOAST_MS = 12_000;
export const MIN_TOAST_MS = 3_000;
export const MAX_TOAST_MS = 60_000;

/** Default temporary right-rail peek duration in ms. */
export const DEFAULT_PEEK_MS = 8_000;
export const MIN_PEEK_MS = 2_000;
export const MAX_PEEK_MS = 60_000;

/** Default pixel width when peeking a collapsed right rail whose main sibling has no explicit size. */
export const DEFAULT_PEEK_RIGHT_PX = 340;

/** Minimum pixel height for a pixel-sized peeked panel block so the new row shows clearly above a toast. */
export const MIN_PEEK_BLOCK_PX = 240;

/** Quiet window (ms) after the last observed divider drag movement before moving the rail. */
export const DRAG_QUIET_MS = 1_000;

/** Max time (ms) to wait for peek open commands to land in `layout()` before giving up safely. */
export const CONFIRM_TIMEOUT_MS = 2_000;

// Never replay a forgotten restore after a long pause, restart or layout change.
const RESTORE_GRACE_MS = 5_000;

/** Max individual toasts fired from a single poll burst. */
export const MAX_TOASTS_PER_POLL = 3;

/** Default folded panel header height (px), matching `walkr` and `artifacts`. */
export const PANEL_HEAD_PX = 42;

const ARTIFACT_SLUG = /^[A-Za-z0-9_-]{32}$/;
const WALKR_SESSION_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/;
const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g;
// Allow only the round-off of layout sizes serialized from single-precision floats.
const PX_TOLERANCE = 0.0001;
const WEIGHT_TOLERANCE = 0.000001;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Strips control and bidi characters, collapses whitespace, and bounds length. */
export function cleanLine(value, limit = 120) {
  const text = String(value ?? "").replace(UNSAFE_TEXT, " ").replace(/\s+/g, " ").trim();
  return text.length > limit ? text.slice(0, Math.max(1, limit - 1)) + "…" : text;
}

function clampMs(value, fallback, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Resolves effective signal settings for `mod` (`"walkr"` or `"artifacts"`) from `shared("rail.signals")`.
 * Missing or malformed values fall back safely to enabled defaults (`toast: true`, `peek: true`,
 * `toastMs: 12000`, `peekMs: 8000`). Setting `rail.signals` to `false` disables all signals;
 * setting `rail.signals[mod]` to `false` disables that mod; setting `toast: false` or `peek: false`
 * (globally or under `rail.signals[mod]`) disables only that channel.
 */
export function signalSettings(raw, mod = null) {
  const base = {
    toast: true,
    peek: true,
    toastMs: DEFAULT_TOAST_MS,
    peekMs: DEFAULT_PEEK_MS,
  };
  if (raw === false) {
    return { enabled: false, toast: false, peek: false, toastMs: base.toastMs, peekMs: base.peekMs };
  }
  if (!isPlainObject(raw)) {
    return { enabled: true, ...base };
  }
  let toast = typeof raw.toast === "boolean" ? raw.toast : base.toast;
  let peek = typeof raw.peek === "boolean" ? raw.peek : base.peek;
  let toastMs = clampMs(raw.toastMs, base.toastMs, MIN_TOAST_MS, MAX_TOAST_MS);
  let peekMs = clampMs(raw.peekMs, base.peekMs, MIN_PEEK_MS, MAX_PEEK_MS);

  if (typeof mod === "string" && Object.hasOwn(raw, mod)) {
    const sub = raw[mod];
    if (sub === false) {
      toast = false;
      peek = false;
    } else if (isPlainObject(sub)) {
      if (typeof sub.toast === "boolean") toast = sub.toast;
      if (typeof sub.peek === "boolean") peek = sub.peek;
      if (sub.toastMs !== undefined) toastMs = clampMs(sub.toastMs, toastMs, MIN_TOAST_MS, MAX_TOAST_MS);
      if (sub.peekMs !== undefined) peekMs = clampMs(sub.peekMs, peekMs, MIN_PEEK_MS, MAX_PEEK_MS);
    }
  }
  return { enabled: Boolean(toast || peek), toast, peek, toastMs, peekMs };
}

/**
 * Toggles `"toast"` or `"peek"` on a raw `rail.signals` shared value without dropping other valid keys.
 * Returns `{ next, value }` where `value` is the new boolean state.
 */
export function toggleSignalSetting(raw, field) {
  if (field !== "toast" && field !== "peek") return null;
  const current = signalSettings(raw);
  const value = !current[field];
  const next = isPlainObject(raw) ? { ...raw } : raw === false ? { toast: false, peek: false } : {};
  next[field] = value;
  return { next, value };
}

// ---------------------------------------------------------------------------------------------
// Arrival tracking (one time per new item, never on startup, never on unchanged repeat polls)

/**
 * Tracks newly arrived items without firing for items already present at startup or on repeat polls.
 * - `observeList(keys, { complete, extraSeenKeys })`: single-store list (Artifacts). The first
 *   complete read sets the baseline and returns `[]`. Later complete reads return each key not yet
 *   seen; `extraSeenKeys` (archived slugs) are absorbed so restoring an older page does not fire.
 * - `observeMachine(machine, keys, { ok, limited })`: multi-machine list (Walkr). Each machine's
 *   first good non-limited read baselines that machine and returns `[]`. Failed or limited reads
 *   invalidate that baseline. Later good reads return keys newly added for that machine (and not
 *   already present on another machine); a key that leaves and later re-enters (e.g. Feedback
 *   round 2) fires once on its return.
 */
export function createArrivalTracker() {
  let listBaselined = false;
  const knownListKeys = new Set();
  const presentByMachine = new Map();

  function presentOnAnyMachine(key) {
    for (const set of presentByMachine.values()) {
      if (set.has(key)) return true;
    }
    return false;
  }

  return {
    observeList(keys, { complete = true, extraSeenKeys = [] } = {}) {
      if (!complete) return [];
      const list = Array.isArray(keys) ? keys.filter((k) => typeof k === "string" && k) : [];
      const extras = Array.isArray(extraSeenKeys) ? extraSeenKeys.filter((k) => typeof k === "string" && k) : [];
      if (!listBaselined) {
        listBaselined = true;
        for (const k of list) knownListKeys.add(k);
        for (const k of extras) knownListKeys.add(k);
        return [];
      }
      const arrived = [];
      const seenInCall = new Set();
      for (const k of list) {
        if (!knownListKeys.has(k) && !seenInCall.has(k)) {
          seenInCall.add(k);
          arrived.push(k);
        }
      }
      for (const k of list) knownListKeys.add(k);
      for (const k of extras) knownListKeys.add(k);
      return arrived;
    },

    observeMachine(machine, keys, { ok = true, limited = false } = {}) {
      const host = typeof machine === "string" && machine ? machine : null;
      if (!ok || limited) {
        presentByMachine.delete(host);
        return [];
      }
      const list = Array.isArray(keys) ? keys.filter((k) => typeof k === "string" && k) : [];
      const nextSet = new Set(list);
      if (!presentByMachine.has(host)) {
        presentByMachine.set(host, nextSet);
        return [];
      }
      const prevSet = presentByMachine.get(host);
      const arrived = [];
      const seenInCall = new Set();
      for (const k of list) {
        if (!prevSet.has(k) && !presentOnAnyMachine(k) && !seenInCall.has(k)) {
          seenInCall.add(k);
          arrived.push(k);
        }
      }
      presentByMachine.set(host, nextSet);
      return arrived;
    },

    isListBaselined() {
      return listBaselined;
    },

    isMachineBaselined(machine) {
      const host = typeof machine === "string" && machine ? machine : null;
      return presentByMachine.has(host);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Signal-open command encoding/decoding and Way A toast payloads

/** Encodes a safe mod command suffix (`signal-open/...`) with no secrets or arbitrary URLs. */
export function encodeSignalOpen(mod, item) {
  if (mod === "artifacts") {
    const slug = item?.slug;
    if (typeof slug !== "string" || !ARTIFACT_SLUG.test(slug)) return null;
    return `${SIGNAL_OPEN_PREFIX}artifacts/${slug}`;
  }
  if (mod === "walkr") {
    const id = item?.id;
    if (typeof id !== "string" || !WALKR_SESSION_ID.test(id)) return null;
    const mode = item?.feedback === true ? "feedback" : "compare";
    const rawMachine = item?.machine;
    const machine = rawMachine === null || rawMachine === undefined || rawMachine === ""
      ? "_"
      : (typeof rawMachine === "string" && MACHINE_NAME.test(rawMachine) ? rawMachine : null);
    if (!machine) return null;
    return `${SIGNAL_OPEN_PREFIX}walkr/${mode}/${machine}/${id}`;
  }
  return null;
}

/** Decodes and strictly validates a `signal-open/...` command delivered to `flat-tabs`. */
export function decodeSignalOpen(command) {
  if (typeof command !== "string" || !command.startsWith(SIGNAL_OPEN_PREFIX)) return null;
  const parts = command.slice(SIGNAL_OPEN_PREFIX.length).split("/");
  if (parts[0] === "artifacts" && parts.length === 2) {
    const slug = parts[1];
    if (!ARTIFACT_SLUG.test(slug)) return null;
    return { mod: "artifacts", item: { slug } };
  }
  if (parts[0] === "walkr" && parts.length === 4) {
    const [, mode, rawMachine, id] = parts;
    if ((mode !== "compare" && mode !== "feedback") || !WALKR_SESSION_ID.test(id)) return null;
    const machine = rawMachine === "_" ? null : (MACHINE_NAME.test(rawMachine) ? rawMachine : undefined);
    if (machine === undefined) return null;
    return { mod: "walkr", item: { id, feedback: mode === "feedback", machine } };
  }
  return null;
}

/**
 * Builds `notify(...)` payloads for newly arrived Walkr or Artifactr items.
 * Works both with `toast-local` (using `signal` metadata for accent stripe, icon badge, eyebrow,
 * and Open button) and with the shipped `toast` mod (using `title`, `body`, `icon`, `timeout`,
 * and `action`), and with system notifications.
 */
export function buildSignalNotifications(mod, items, { toastMs = DEFAULT_TOAST_MS, actionMod = "flat-tabs" } = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (list.length === 0) return [];
  const timeout = clampMs(toastMs, DEFAULT_TOAST_MS, MIN_TOAST_MS, MAX_TOAST_MS);
  const direct = list.length > MAX_TOASTS_PER_POLL ? list.slice(0, MAX_TOASTS_PER_POLL - 1) : list;
  const overflow = list.length - direct.length;
  const out = [];

  for (const item of direct) {
    const openCmd = encodeSignalOpen(mod, item);
    const action = openCmd ? { name: `${actionMod}.${openCmd}` } : undefined;
    if (mod === "walkr") {
      const name = cleanLine(item.title, 72) || "Untitled session";
      const whereParts = [cleanLine(item.repo, 40), cleanLine(item.machine, 32)].filter(Boolean);
      const sub = whereParts.length ? whereParts.join(" · ") : "Waiting for your review";
      out.push({
        title: `Walkr waiting: ${name}`,
        body: whereParts.length ? `${whereParts.join(" · ")} · Click to open` : "Click to open in browser",
        level: "warning",
        timeout,
        icon: "mods/walkr/toast-icon.svg",
        ...(action ? { action } : {}),
        signal: {
          kind: "walkr",
          eyebrow: "WALKR · WAITING",
          title: name,
          sub,
          actionLabel: "Open",
          accent: "blocked",
          icon: "mods/flat-tabs/rail-walkr.svg",
          open: openCmd,
        },
      });
    } else if (mod === "artifacts") {
      const name = cleanLine(item.title, 72) || "New artifact";
      const repo = cleanLine(item.repo, 40);
      const sub = repo || "Stored in Artifactr";
      out.push({
        title: `New artifact: ${name}`,
        body: repo ? `${repo} · Click to open` : "Click to open in browser",
        level: "info",
        timeout,
        icon: "mods/artifacts/toast-icon.svg",
        ...(action ? { action } : {}),
        signal: {
          kind: "artifacts",
          eyebrow: "ARTIFACTR · NEW",
          title: name,
          sub,
          actionLabel: "Open",
          accent: "accent",
          icon: "mods/flat-tabs/rail-artifacts.svg",
          open: openCmd,
        },
      });
    }
  }

  if (overflow > 0) {
    const firstOpen = encodeSignalOpen(mod, list[direct.length]);
    const action = firstOpen ? { name: `${actionMod}.${firstOpen}` } : undefined;
    if (mod === "walkr") {
      const text = `+${overflow} more waiting Walkr ${overflow === 1 ? "session" : "sessions"}`;
      out.push({
        title: `Walkr waiting: ${text}`,
        body: "Click to open Walkr",
        level: "warning",
        timeout,
        icon: "mods/walkr/toast-icon.svg",
        ...(action ? { action } : {}),
        signal: {
          kind: "walkr",
          eyebrow: "WALKR · WAITING",
          title: text,
          sub: "Open Walkr to review all waiting sessions",
          actionLabel: "Open",
          accent: "blocked",
          icon: "mods/flat-tabs/rail-walkr.svg",
          open: firstOpen,
        },
      });
    } else if (mod === "artifacts") {
      const text = `+${overflow} more new ${overflow === 1 ? "artifact" : "artifacts"}`;
      out.push({
        title: `New artifacts: ${text}`,
        body: "Click to open Artifactr",
        level: "info",
        timeout,
        icon: "mods/artifacts/toast-icon.svg",
        ...(action ? { action } : {}),
        signal: {
          kind: "artifacts",
          eyebrow: "ARTIFACTR · NEW",
          title: text,
          sub: "Open Artifactr to view all new pages",
          actionLabel: "Open",
          accent: "accent",
          icon: "mods/flat-tabs/rail-artifacts.svg",
          open: firstOpen,
        },
      });
    }
  }

  return out;
}

// ---------------------------------------------------------------------------------------------
// Way B: temporary right-rail peek & exact state restoration

function cloneSize(size) {
  if (!size || typeof size !== "object") return null;
  if (typeof size.px === "number" && Number.isFinite(size.px)) return { px: size.px };
  if (typeof size.weight === "number" && Number.isFinite(size.weight) && size.weight > 0) return { weight: size.weight };
  return null;
}

function sameSize(a, b) {
  const sa = cloneSize(a);
  const sb = cloneSize(b);
  if (sa === null && sb === null) return true;
  if (sa === null || sb === null) return false;
  if (sa.px !== undefined && sb.px !== undefined) return Math.abs(sa.px - sb.px) <= PX_TOLERANCE;
  if (sa.weight !== undefined && sb.weight !== undefined) return Math.abs(sa.weight - sb.weight) <= WEIGHT_TOLERANCE;
  return false;
}

function stackActive(node) {
  if (!node || node.type !== "stack") return null;
  return node.active ?? node.children?.[0]?.id ?? null;
}

function findNode(node, id) {
  if (!node || typeof node !== "object" || typeof id !== "string" || !id) return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function cloneFolds(rawFolds) {
  const out = {};
  if (!isPlainObject(rawFolds)) return out;
  for (const [k, v] of Object.entries(rawFolds)) {
    const s = cloneSize(v);
    if (s) out[k] = s;
  }
  return out;
}

function validPeekRecord(peek) {
  if (!isPlainObject(peek) || peek.version !== 1) return false;
  if (typeof peek.id !== "string" || !peek.id) return false;
  if (typeof peek.layoutName !== "string" || !peek.layoutName) return false;
  if (typeof peek.railId !== "string" || !peek.railId) return false;
  if (typeof peek.startedAt !== "number" || !Number.isFinite(peek.startedAt)) return false;
  if (typeof peek.until !== "number" || !Number.isFinite(peek.until)) return false;
  if (!isPlainObject(peek.right) || !isPlainObject(peek.blocks) || !isPlainObject(peek.expected)) return false;
  return true;
}

/** True when `mod` is currently open and visible in the right rail according to the layout tree alone. */
export function isPanelOpenByLayout(root, mod, head = PANEL_HEAD_PX, railId = "right") {
  if (!root) return false;
  const outer = pathTo(root, (n) => n.id === railId);
  if (!outer) return false;
  const column = outer.at(-1);
  const inner = pathTo(column, (n) => n.type === "block" && n.id === mod && n.content?.mod === mod)
    ?? pathTo(column, (n) => n.type === "block" && n.content?.mod === mod);
  if (!inner) return false;
  const path = [...outer, ...inner.slice(1)];
  return pathShown(path) && path.at(-1).size?.px !== head;
}

/**
 * True when an active temporary signal peek for `layoutName` is currently exposing `mod`
 * (either by expanding/showing the right rail itself or by showing/unfolding `mod`'s block).
 */
export function isModPeeked(peek, layoutName, mod, now = Date.now()) {
  if (!validPeekRecord(peek) || peek.layoutName !== layoutName) return false;
  if (!Number.isFinite(now)) return false;
  // Until a writer retires the record, even a late snapshot is not an owner action.
  if (peek.right.changed) return true;
  return Object.values(peek.blocks).some((b) => b && b.mod === mod);
}

/**
 * True when the owner is already looking at `mod`'s right-rail panel (open in the layout AND not
 * merely exposed by an active temporary signal peek).
 */
export function isPanelLookingAt(root, mod, head = PANEL_HEAD_PX, peek = null, layoutName = null, now = Date.now(), railId = "right") {
  if (!isPanelOpenByLayout(root, mod, head, railId)) return false;
  if (layoutName && isModPeeked(peek, layoutName, mod, now)) return false;
  return true;
}

/** True during the quiet interval after recent drag activity. */
export function isRailDragging(dragActivity, now = Date.now(), quietMs = DRAG_QUIET_MS) {
  if (!isPlainObject(dragActivity)) return false;
  const at = dragActivity.at;
  if (typeof at !== "number" || !Number.isFinite(at) || !Number.isFinite(now)) return false;
  if (at > now + 5_000) return false;
  return now - at >= 0 && now - at < quietMs;
}

/** True when `owner-rail` is actively managing (shrinking or hiding) `blockId` on `layoutName`. */
export function isOwnerRailManagingBlock(ownerSiblingSizes, layoutName, blockId) {
  if (!isPlainObject(ownerSiblingSizes) || typeof layoutName !== "string" || !layoutName || typeof blockId !== "string" || !blockId) {
    return false;
  }
  const perLayout = ownerSiblingSizes[layoutName];
  return isPlainObject(perLayout) && isPlainObject(perLayout[blockId]);
}

function collectSiblings(root, railId, excludeBlockIds) {
  const ctx = findRightContext(root, railId);
  const container = ctx?.panelsChild ?? ctx?.right;
  const map = {};
  if (!container || !Array.isArray(container.children)) return map;
  for (const child of container.children) {
    if (!child || typeof child.id !== "string" || !child.id) continue;
    if (excludeBlockIds.has(child.id)) continue;
    map[child.id] = { hidden: Boolean(child.hidden), size: cloneSize(child.size) };
  }
  return map;
}

function layoutMatchesExpected(peek, root) {
  const ctx = findRightContext(root, peek.railId);
  if (!ctx) return false;
  const exp = peek.expected;
  if (Boolean(ctx.right.hidden) !== Boolean(exp.rightHidden)) return false;
  if (peek.right.panelsChildId && (ctx.panelsChild?.id !== peek.right.panelsChildId || ctx.panelsChild.hidden)) return false;
  if (exp.rightActive !== null && stackActive(ctx.right) !== exp.rightActive) return false;
  if (exp.rightSizeChecked && !sameSize(ctx.right.size, exp.rightSize)) return false;
  if (exp.mainSizeChecked && exp.mainId) {
    const main = findNode(root, exp.mainId);
    if (!main || !sameSize(main.size, exp.mainSize)) return false;
  }
  for (const [blockId, expBlock] of Object.entries(exp.blocks ?? {})) {
    const node = findNode(root, blockId);
    if (!node) return false;
    if (Boolean(node.hidden) !== Boolean(expBlock.hidden)) return false;
    if (expBlock.sizeChecked && !sameSize(node.size, expBlock.size)) return false;
  }
  return true;
}

function siblingsChanged(peek, root) {
  const siblings = collectSiblings(root, peek.railId, new Set(Object.keys(peek.blocks)));
  if (Object.keys(siblings).length !== Object.keys(peek.siblings ?? {}).length) return true;
  for (const [id, prior] of Object.entries(peek.siblings ?? {})) {
    const current = siblings[id];
    if (!prior || !current || current.hidden !== prior.hidden || !sameSize(current.size, prior.size)) return true;
  }
  return false;
}

function ownerIntervened(peek, root) {
  return !layoutMatchesExpected(peek, root) || siblingsChanged(peek, root);
}

function timedOut(peek, now) {
  return !peek.siblings || peek.startedAt > now + RESTORE_GRACE_MS || now > peek.until + RESTORE_GRACE_MS
    || (!peek.confirmed && now - peek.startedAt > CONFIRM_TIMEOUT_MS);
}

function targetBlockSizeForPeek(block, head, rawFolds, minBlockPx) {
  const folded = isFolded(block, head);
  const savedFold = isPlainObject(rawFolds) ? cloneSize(rawFolds[block.id]) : null;
  if (folded) {
    if (savedFold?.weight) return savedFold;
    const px = savedFold?.px ? Math.max(savedFold.px, minBlockPx) : minBlockPx;
    return { px };
  }
  if (typeof block.size?.px === "number" && Number.isFinite(block.size.px) && block.size.px < minBlockPx) {
    return { px: minBlockPx };
  }
  return null;
}

function buildRestorePlan(peek, root, rawFolds) {
  const commands = [];
  let folds = null;
  const nextFolds = cloneFolds(rawFolds);
  let foldsChanged = false;

  // 1. Restore peeked panel blocks first (sizes, fold entries, hidden flags).
  for (const [blockId, prior] of Object.entries(peek.blocks ?? {})) {
    const node = findNode(root, blockId);
    if (!node) continue;
    if (prior.sizeChanged && prior.size) {
      commands.push(["layout.resize", { id: blockId, ...prior.size }]);
    }
    if (prior.wasFolded) {
      if (prior.foldEntry) {
        nextFolds[blockId] = prior.foldEntry;
      } else {
        delete nextFolds[blockId];
      }
      foldsChanged = true;
    }
    if (prior.hidden && !node.hidden) {
      commands.push(["layout.hide", { id: blockId }]);
    }
  }
  if (foldsChanged) folds = nextFolds;

  // 2. Restore the right rail in dragSyncPlan-safe order:
  //    when returning to collapsed strip, resize `right` to collapsed px BEFORE selecting strip.
  const ctx = findRightContext(root, peek.railId);
  if (ctx && peek.right.changed) {
    const { right } = ctx;
    const prior = peek.right;
    if (prior.wasCollapsed) {
      if (prior.size) {
        commands.push(["layout.resize", { id: right.id, ...prior.size }]);
      }
      if (right.type === "stack" && prior.active && stackActive(right) !== prior.active) {
        commands.push(["layout.select", { stack: right.id, child: prior.active }]);
      }
      if (prior.mainSizeChanged && prior.mainId && prior.mainSize) {
        commands.push(["layout.resize", { id: prior.mainId, ...prior.mainSize }]);
      }
    } else {
      if (prior.rightSizeChanged && prior.size) {
        commands.push(["layout.resize", { id: right.id, ...prior.size }]);
      }
      if (prior.mainSizeChanged && prior.mainId && prior.mainSize) {
        commands.push(["layout.resize", { id: prior.mainId, ...prior.mainSize }]);
      }
      if (right.type === "stack" && prior.active && stackActive(right) !== prior.active) {
        commands.push(["layout.select", { stack: right.id, child: prior.active }]);
      }
    }
    if (prior.panelsChildWasHidden && prior.panelsChildId) {
      commands.push(["layout.hide", { id: prior.panelsChildId }]);
    }
    if (prior.hidden && !right.hidden) {
      commands.push(["layout.hide", { id: right.id }]);
    }
  }

  return { commands, folds };
}

/**
 * Plans starting (or extending) a temporary right-rail peek for `mod` (`"walkr"` or `"artifacts"`).
 *
 * Returns `{ action, peek, commands, folds }`:
 * - `action: "defer-drag"`: divider is actively being dragged; caller should not move the rail yet.
 * - `action: "skip"`: panel is already visible by owner, missing from layout, or managed by owner-rail.
 * - `action: "clear"`: discard an expired or unconfirmed record without commands.
 * - `action: "start"`: fresh peek started; caller writes `PEEK_KEY` = `peek`, optional `FOLD_KEY` = `folds`,
 *   and runs `commands`.
 * - `action: "extend"`: an intact peek was already active; original before-state is preserved,
 *   this block is revealed if needed, and `until` is extended.
 */
export function planStartPeek({
  root,
  mod,
  head = PANEL_HEAD_PX,
  layoutName = null,
  existingPeek = null,
  rawRailResize = null,
  rawFolds = null,
  dragActivity = null,
  ownerSiblingSizes = null,
  now = Date.now(),
  peekMs = DEFAULT_PEEK_MS,
  minBlockPx = MIN_PEEK_BLOCK_PX,
  railId = "right",
  random = Math.random,
} = {}) {
  if (!root || typeof layoutName !== "string" || !layoutName) {
    return { action: "skip", peek: existingPeek, commands: [], folds: null };
  }
  if (existingPeek?.dragging || isRailDragging(dragActivity, now)) {
    return { action: "defer-drag", peek: existingPeek, commands: [], folds: null };
  }
  const ctx = findRightContext(root, railId);
  const block = railBlock(root, mod, railId);
  if (!ctx || !block) {
    return { action: "skip", peek: existingPeek, commands: [], folds: null };
  }
  if (isOwnerRailManagingBlock(ownerSiblingSizes, layoutName, block.id)) {
    return { action: "skip", peek: existingPeek, commands: [], folds: null };
  }

  const duration = clampMs(peekMs, DEFAULT_PEEK_MS, MIN_PEEK_MS, MAX_PEEK_MS);

  // If a peek is already active on this layout, check whether it is still intact.
  let activePeek = validPeekRecord(existingPeek) && existingPeek.layoutName === layoutName ? existingPeek : null;
  let clearedStale = false;
  if (activePeek && timedOut(activePeek, now)) {
    return { action: "clear", peek: null, commands: [], folds: null };
  }
  if (activePeek && !activePeek.confirmed && siblingsChanged(activePeek, root)) {
    return { action: "clear-skip", peek: null, commands: [], folds: null };
  }
  if (activePeek && activePeek.confirmed && ownerIntervened(activePeek, root)) {
    activePeek = null;
    clearedStale = true;
  }

  if (activePeek) {
    // Extend the active peek without overwriting the original before-state of `right` or earlier blocks.
    const nextPeek = {
      ...activePeek,
      mods: activePeek.mods.includes(mod) ? activePeek.mods.slice() : [...activePeek.mods, mod],
      blocks: { ...activePeek.blocks },
      siblings: { ...activePeek.siblings },
      expected: {
        ...activePeek.expected,
        blocks: { ...activePeek.expected.blocks },
      },
      until: Math.max(activePeek.until, now + duration),
    };
    const commands = [];
    let folds = null;

    if (!Object.hasOwn(nextPeek.blocks, block.id)) {
      const wasFolded = isFolded(block, head);
      const targetSize = targetBlockSizeForPeek(block, head, rawFolds, minBlockPx);
      const sizeChanged = Boolean(targetSize && !sameSize(block.size, targetSize));
      const needShow = Boolean(block.hidden);
      if (needShow || sizeChanged) {
        delete nextPeek.siblings[block.id];
        nextPeek.blocks[block.id] = {
          mod,
          head,
          hidden: needShow,
          size: cloneSize(block.size),
          wasFolded,
          foldEntry: isPlainObject(rawFolds) ? cloneSize(rawFolds[block.id]) : null,
          sizeChanged,
        };
        if (needShow) commands.push(["layout.show", { id: block.id }]);
        if (sizeChanged) {
          commands.push(["layout.resize", { id: block.id, ...targetSize }]);
          if (wasFolded) {
            const nextFolds = cloneFolds(rawFolds);
            delete nextFolds[block.id];
            folds = nextFolds;
          }
        }
        nextPeek.expected.blocks[block.id] = {
          hidden: false,
          sizeChecked: true,
          size: sizeChanged ? targetSize : cloneSize(block.size),
        };
        nextPeek.confirmed = false;
        nextPeek.startedAt = now;
      }
    }
    return { action: "extend", peek: nextPeek, commands, folds };
  }

  // No active peek: if the owner is already looking at the panel, do nothing.
  if (isPanelOpenByLayout(root, mod, head, railId)) {
    return {
      action: clearedStale ? "clear-skip" : "skip",
      peek: clearedStale ? null : existingPeek,
      commands: [],
      folds: null,
    };
  }

  const { right, main, panelsChild } = ctx;
  const collapsed = isRailCollapsed(root, railId);
  const rightHidden = Boolean(right.hidden);
  const priorActive = stackActive(right);
  const needSelectPanels = Boolean(right.type === "stack" && panelsChild && priorActive !== panelsChild.id);
  const needShowPanelsChild = Boolean(panelsChild?.hidden);
  const needShowBlock = Boolean(block.hidden);
  const wasFolded = isFolded(block, head);
  const targetBlockSize = targetBlockSizeForPeek(block, head, rawFolds, minBlockPx);
  const blockSizeChanged = Boolean(targetBlockSize && !sameSize(block.size, targetBlockSize));

  const commands = [];
  let folds = null;
  let rightSizeChanged = false;
  let mainSizeChanged = false;
  let expectedRightSize = cloneSize(right.size);
  let expectedMainSize = main ? cloneSize(main.size) : null;

  // 1. Show `right` and widen BEFORE selecting `right-panels` so `dragSyncPlan` never fights.
  if (rightHidden) commands.push(["layout.show", { id: right.id }]);
  if (collapsed) {
    const priorMainSize = main ? cloneSize(main.size) : null;
    if (main && priorMainSize?.weight) {
      const resolved = resolveRailState(root, rawRailResize, layoutName, railId);
      const [mw, rw] = STATE_WEIGHTS[resolved.lastOpen] ?? STATE_WEIGHTS.third;
      commands.push(["layout.resize", { id: main.id, weight: mw }]);
      commands.push(["layout.resize", { id: right.id, weight: rw }]);
      expectedMainSize = { weight: mw };
      expectedRightSize = { weight: rw };
      mainSizeChanged = !sameSize(priorMainSize, expectedMainSize);
      rightSizeChanged = true;
    } else {
      commands.push(["layout.resize", { id: right.id, px: DEFAULT_PEEK_RIGHT_PX }]);
      expectedRightSize = { px: DEFAULT_PEEK_RIGHT_PX };
      rightSizeChanged = true;
    }
  }
  if (needShowPanelsChild) commands.push(["layout.show", { id: panelsChild.id }]);
  if (needSelectPanels) commands.push(["layout.select", { stack: right.id, child: panelsChild.id }]);

  // 2. Reveal and unfold/grow the panel block so the new row is visible.
  if (needShowBlock) commands.push(["layout.show", { id: block.id }]);
  if (blockSizeChanged) {
    commands.push(["layout.resize", { id: block.id, ...targetBlockSize }]);
    if (wasFolded) {
      const nextFolds = cloneFolds(rawFolds);
      delete nextFolds[block.id];
      folds = nextFolds;
    }
  }

  if (commands.length === 0) {
    return {
      action: clearedStale ? "clear-skip" : "skip",
      peek: clearedStale ? null : existingPeek,
      commands: [],
      folds: null,
    };
  }

  const rightChanged = rightHidden || collapsed || needSelectPanels || needShowPanelsChild;
  const blockTouched = needShowBlock || blockSizeChanged;
  const blocks = {};
  const expectedBlocks = {};
  if (blockTouched) {
    blocks[block.id] = {
      mod,
      head,
      hidden: needShowBlock,
      size: cloneSize(block.size),
      wasFolded,
      foldEntry: isPlainObject(rawFolds) ? cloneSize(rawFolds[block.id]) : null,
      sizeChanged: blockSizeChanged,
    };
    expectedBlocks[block.id] = {
      hidden: false,
      sizeChecked: true,
      size: blockSizeChanged ? targetBlockSize : cloneSize(block.size),
    };
  }

  const peek = {
    version: 1,
    id: `${Math.floor(now).toString(36)}-${Math.floor(random() * 2 ** 32).toString(36)}`,
    layoutName,
    railId,
    mods: [mod],
    startedAt: now,
    until: now + duration,
    confirmed: false,
    confirmedAt: null,
    right: {
      changed: rightChanged,
      hidden: rightHidden,
      wasCollapsed: collapsed,
      size: cloneSize(right.size),
      active: priorActive,
      panelsChildId: panelsChild?.id ?? null,
      panelsChildWasHidden: needShowPanelsChild,
      rightSizeChanged,
      mainId: main?.id ?? null,
      mainSize: main ? cloneSize(main.size) : null,
      mainSizeChanged,
    },
    blocks,
    siblings: collectSiblings(root, railId, new Set(Object.keys(blocks))),
    expected: {
      rightHidden: false,
      rightActive: right.type === "stack" && panelsChild ? panelsChild.id : priorActive,
      rightSizeChecked: true,
      rightSize: expectedRightSize,
      mainId: main?.id ?? null,
      mainSizeChecked: Boolean(main),
      mainSize: expectedMainSize,
      blocks: expectedBlocks,
    },
  };

  return { action: "start", peek, commands, folds };
}

/**
 * Advances an active temporary rail peek on a timer tick.
 *
 * Returns `{ action, peek, commands, folds }`:
 * - `"none"`: no peek active.
 * - `"clear"`: peek record invalid or never confirmed within `CONFIRM_TIMEOUT_MS`; clear `PEEK_KEY`.
 * - `"wait"`: still waiting (different layout, awaiting confirm, or before `until`).
 * - `"confirm"`: open commands landed; save updated `peek` with `confirmed: true`.
 * - `"owner-kept"`: owner changed the rail/panels; clear `PEEK_KEY` and emit
 *   NO restore commands so the owner's state is kept.
 * - `"defer-drag"`: a divider moved recently; wait until drag settles.
 * - `"restore"`: peek expired with no owner changes; clear `PEEK_KEY`, restore optional `FOLD_KEY`,
 *   and run `commands` to return to the exact prior rail state.
 */
export function stepRailPeek({
  peek,
  root,
  layoutName = null,
  rawFolds = null,
  dragActivity = null,
  now = Date.now(),
} = {}) {
  if (peek === null || peek === undefined) {
    return { action: "none", peek: null, commands: [], folds: null };
  }
  if (!validPeekRecord(peek)) {
    return { action: "clear", peek: null, commands: [], folds: null };
  }
  if (!root || typeof layoutName !== "string" || !layoutName || peek.layoutName !== layoutName) {
    return { action: "wait", peek, commands: [], folds: null };
  }

  if (timedOut(peek, now)) {
    return { action: "clear", peek: null, commands: [], folds: null };
  }

  if (!peek.confirmed) {
    if (siblingsChanged(peek, root)) {
      return { action: "owner-kept", peek: null, commands: [], folds: null };
    }
    if (layoutMatchesExpected(peek, root)) {
      return {
        action: "confirm",
        peek: { ...peek, confirmed: true, confirmedAt: now },
        commands: [],
        folds: null,
      };
    }
    return { action: "wait", peek, commands: [], folds: null };
  }

  if (peek.dragging || isRailDragging(dragActivity, now)) {
    return { action: "defer-drag", peek, commands: [], folds: null };
  }

  if (ownerIntervened(peek, root)) {
    return { action: "owner-kept", peek: null, commands: [], folds: null };
  }

  if (now < peek.until) {
    return { action: "wait", peek, commands: [], folds: null };
  }

  const { commands, folds } = buildRestorePlan(peek, root, rawFolds);
  return { action: "restore", peek: null, commands, folds };
}

/** True when an active peek record belongs to `layoutName` and should be cleared on owner action. */
export function shouldClearPeekForOwner(peek, layoutName) {
  return validPeekRecord(peek) && (!layoutName || peek.layoutName === layoutName);
}

/**
 * Plans opening a specific Walkr or Artifactr item from a signal toast click: reveals the right
 * rail and panel block (uncollapsing and unfolding if needed) and builds the open request to write
 * to `OPEN_KEYS[mod]` before running `commands`.
 */
export function planOpenSignal({
  root,
  mod,
  item = null,
  rawRailResize = null,
  rawFolds = null,
  layoutName = null,
  now = Date.now(),
  random = Math.random,
  railId = "right",
} = {}) {
  const openKey = OPEN_KEYS[mod];
  const entry = RAIL.find((e) => e.mod === mod);
  if (!root || !openKey || !entry || !encodeSignalOpen(mod, item)) return null;
  const path = railPath(root, entry, railId);
  const block = path?.at(-1);
  if (!path || block?.type !== "block" || block.content?.mod !== mod) return null;

  const commands = [];
  let railResizeSaved = null;
  const restore = restoreOpenPlan(root, rawRailResize, layoutName, railId);
  if (restore) {
    commands.push(...restore.commands);
    railResizeSaved = restore.saved;
  }

  path.forEach((node, i) => {
    if (node.hidden) commands.push(["layout.show", { id: node.id }]);
    if (node.type === "stack" && i < path.length - 1) {
      const active = node.active ?? node.children?.[0]?.id;
      if (active !== path[i + 1].id) {
        commands.push(["layout.select", { stack: node.id, child: path[i + 1].id }]);
      }
    }
  });

  let folds = null;
  if (isFolded(block, PANEL_HEAD_PX)) {
    const unfold = railBlock(root, mod, railId)?.id === block.id
      ? foldCommands(root, mod, PANEL_HEAD_PX, rawFolds)
      : null;
    if (unfold) {
      commands.push(...unfold.commands);
      folds = unfold.saved;
    }
  }

  const request = { key: openKey, value: newRequest(now, block.id, random, item) };
  return { commands, request, folds, railResizeSaved };
}
