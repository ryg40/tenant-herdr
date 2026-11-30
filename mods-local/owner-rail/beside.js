// Pure geometry, screen parsing, placement, and width-limit rules for placing the owner-task
// cards as a real block at the end of the right rail (`props.place === "right"`), aligned so
// the first card row's text sits at the height of the matching terminal row in the latest Next
// section while pushing the other right-rail panels into the room above.
// No imports from "herdr" or "gpui-kit", so `node --test` tests every rule directly.
import { HAIRLINE_SHAPES } from "../_lib/shapes.js";
import { surfaceTree } from "../_lib/a2ui/tree.js";
import { componentExtensions, isTwoColumnSurface, splitTwoColumnTree, surfaceTerminal } from "./rail.js";

export const DEFAULT_RIGHT_NODE = "right";
export const DEFAULT_MAIN_NODE = "main";
export const DEFAULT_BLOCK_NODE = "owner-rail";
export const DEFAULT_DISPLAY_BLOCK_NODE = "owner-rail-right";
/** Fallback designed-px height when the Next heading cannot be aligned exactly. */
export const FALLBACK_HEIGHT_PX = 380;
/** Minimum designed-px height for the right-rail cards block (header + one card with answer buttons). */
export const MIN_CARD_HEIGHT_PX = 180;
export const MIN_OVERLAY_HEIGHT_PX = MIN_CARD_HEIGHT_PX;
/** Default header-row height (designed px) of right-rail panel mods (`FOLD_HEAD = 42` in `_lib/fold.js` and panel mods). */
export const DEFAULT_SIBLING_HEADER_PX = 42;
/** Card height (designed px) below which one-column header and cards scroll together. */
export const ONE_COL_WHOLE_SCROLL_PX = 220;
/** Minimum designed-px body height required to keep the one-column header fixed above the cards. */
export const ONE_COL_MIN_BODY_PX = 140;
/** Preferred wider designed-px width for a right rail of 480 px or less while cards show. */
export const TARGET_WIDE_RIGHT_PX = 480;
/** Extra designed-px width requested when the right rail is already wider than TARGET_WIDE_RIGHT_PX. */
export const WIDE_RIGHT_STEP_PX = 140;
/** Minimum designed-px width reserved for the terminal column when temporarily widening the right rail. */
export const MIN_TERMINAL_WIDTH_PX = 360;
/** Maximum terminal visual rows allowed per Next item when widening the right rail. */
export const MAX_NEXT_ITEM_ROWS = 2;
/** Default fallback right-rail designed-px width when the layout has no visible `right` node. */
export const DEFAULT_RAIL_WIDTH_PX = 340;
/** Shared storage key for remembering the baseline right-rail width across hot reloads. */
export const SAVED_RIGHT_WIDTH_KEY = "owner-rail.right-width";
/** Shared storage key for remembering temporarily shrunk/hidden right-rail siblings across hot reloads. */
export const SAVED_SIBLING_SIZES_KEY = "owner-rail.sibling-sizes";
/** Shared storage key for recording the last placement decision (`{ mode, reason, at }`). */
export const PLACE_DECISION_KEY = "owner-rail.place";
/** Shared storage key for remembering when owner-rail unhid a hidden `right` rail. */
export const RIGHT_SHOWN_KEY = "owner-rail.right-shown";

// Strip ANSI SGR / CSI escape sequences if any ever appear in screen text.
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
// Standalone Next heading: `Next`, `Next:`, `## Next`, `**Next:**`, `**Next**`, etc.
const NEXT_HEADING_RE = /^\s*(?:#{1,6}\s+)?(?:\*\*)?Next:?(?:\*\*)?:?\s*$/;
// Start of one Next row item, e.g. `- [A] Owner decides: ...`, `* [B] ...`, `[A] ...`.
const NEXT_ITEM_START_RE = /^(\s*)(?:[-*•]\s+)?(\[[A-Za-z0-9]+\])\s+(.*)$/;
// Lines that end the Next section (separators, Claude/agent footers, prompts, headings).
const SECTION_END_RE = /^\s*(?:[─━═\-_]{4,}|[*•✻✶✽✢·]\s+(?:Cooked|Churned|Cogitated|Worked|Baked|Brewed|Slithering|Thinking)|※\s|❯(?:\s|$)|●\s|>{1,2}(?:\s|$)|#{1,6}\s+\S)/;

const positiveNum = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * Display width in terminal cells for a single Unicode code point: 0 for combining/zero-width
 * marks, 2 for wide East Asian / fullwidth / emoji code points, and 1 otherwise.
 */
function codePointCellWidth(cp) {
  if (cp === 0) return 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x1ab0 && cp <= 0x1aff)
    || (cp >= 0x1dc0 && cp <= 0x1dff)
    || (cp >= 0x200b && cp <= 0x200f)
    || (cp >= 0x202a && cp <= 0x202e)
    || (cp >= 0x2060 && cp <= 0x206f)
    || (cp >= 0x20d0 && cp <= 0x20ff)
    || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0xfe20 && cp <= 0xfe2f)
    || cp === 0xfeff
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f)
    || cp === 0x2329 || cp === 0x232a
    || (cp >= 0x2e80 && cp <= 0x303e)
    || (cp >= 0x3041 && cp <= 0x33ff)
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0xa4cf)
    || (cp >= 0xa960 && cp <= 0xa97c)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe19)
    || (cp >= 0xfe30 && cp <= 0xfe6b)
    || (cp >= 0xff01 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f300 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Terminal cell width of `text` (accounting for wide CJK/emoji and combining marks). */
export function terminalCellWidth(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let total = 0;
  for (const ch of text) {
    total += codePointCellWidth(ch.codePointAt(0));
  }
  return total;
}

/**
 * Walks a Herdr layout tree (matching `src/window/pane_size.rs`) and computes the logical viewport
 * bounding rectangle `{ x, y, w, h, ix, iy, iw, ih, node }` of every visible node that has an `id`.
 * `viewportW` and `viewportH` are logical viewport px (already excluding any system titlebar if
 * `topOffset` is passed).
 */
export function computeLayoutBounds(layoutTree, viewportW, viewportH, zoom = 1, topOffset = 0) {
  const map = new Map();
  if (!layoutTree || typeof layoutTree !== "object") return map;
  const z = positiveNum(zoom) || 1;
  const vw = positiveNum(viewportW);
  const vh = Math.max(0, positiveNum(viewportH) - positiveNum(topOffset));
  if (vw <= 0 || vh <= 0) return map;

  function walk(node, x, y, w, h) {
    if (!node || typeof node !== "object" || node.hidden) return;
    const border = positiveNum(node.border?.width) * z;
    const ix = x + border;
    const iy = y + border;
    const iw = Math.max(0, w - 2 * border);
    const ih = Math.max(0, h - 2 * border);
    if (typeof node.id === "string" && node.id !== "") {
      map.set(node.id, { x, y, w, h, ix, iy, iw, ih, node });
    }
    const padY = (Array.isArray(node.padding) ? positiveNum(node.padding[0]) : positiveNum(node.padding)) * z;
    const padX = (Array.isArray(node.padding) ? positiveNum(node.padding[1]) : positiveNum(node.padding)) * z;
    const cx = ix + padX;
    const cy = iy + padY;
    const cw = Math.max(0, iw - 2 * padX);
    const ch = Math.max(0, ih - 2 * padY);

    const children = Array.isArray(node.children) ? node.children.filter((c) => c && !c.hidden) : [];
    if (node.type === "row" || node.type === "column") {
      const isRow = node.type === "row";
      const sep = (positiveNum(node.gap) + positiveNum(node.divider?.width)) * z;
      const avail = (isRow ? cw : ch) - sep * Math.max(0, children.length - 1);
      const sizes = new Array(children.length).fill(0);
      const pending = [];
      let left = avail;
      for (let i = 0; i < children.length; i += 1) {
        const c = children[i];
        if (typeof c.size?.px === "number" && Number.isFinite(c.size.px)) {
          let span = Math.max(0, c.size.px) * z;
          if (typeof c.min === "number" && Number.isFinite(c.min)) span = Math.max(span, c.min * z);
          if (typeof c.max === "number" && Number.isFinite(c.max)) span = Math.min(span, c.max * z);
          sizes[i] = span;
          left -= span;
        } else {
          pending.push(i);
        }
      }
      const weightOf = (c) => (typeof c.size?.weight === "number" && Number.isFinite(c.size.weight) ? c.size.weight : 1);
      const totalWeight = pending.reduce((sum, i) => sum + weightOf(children[i]), 0) || 1;
      const initialFree = Math.max(0, left);
      let rem = pending.slice();
      while (rem.length > 0) {
        const total = rem.reduce((sum, i) => sum + weightOf(children[i]), 0) || 1;
        const free = Math.min(Math.max(0, left), initialFree * (total / totalWeight));
        let violSum = 0;
        const viols = [];
        for (const i of rem) {
          const c = children[i];
          const share = (free * weightOf(c)) / total;
          let span = share;
          if (typeof c.max === "number" && Number.isFinite(c.max)) span = Math.min(span, c.max * z);
          if (typeof c.min === "number" && Number.isFinite(c.min)) span = Math.max(span, c.min * z);
          sizes[i] = span;
          viols.push([i, span - share]);
          violSum += span - share;
        }
        if (violSum === 0) break;
        const nextRem = [];
        for (const [i, v] of viols) {
          if ((violSum > 0 && v > 0) || (violSum < 0 && v < 0)) {
            left -= sizes[i];
          } else {
            nextRem.push(i);
          }
        }
        if (nextRem.length === rem.length) break;
        rem = nextRem;
      }
      let curX = cx;
      let curY = cy;
      for (let i = 0; i < children.length; i += 1) {
        if (isRow) {
          walk(children[i], curX, cy, sizes[i], ch);
          curX += sizes[i] + sep;
        } else {
          walk(children[i], cx, curY, cw, sizes[i]);
          curY += sizes[i] + sep;
        }
      }
    } else if (node.type === "stack") {
      const hdrH = node.header ? (positiveNum(node.header.height) || 30) * z : 0;
      const active = children.find((c) => c.id === node.active) ?? children[0];
      const hdrBottom = node.header?.position === "bottom";
      if (active) walk(active, cx, hdrBottom ? cy : cy + hdrH, cw, Math.max(0, ch - hdrH));
    }
  }

  walk(layoutTree, 0, positiveNum(topOffset), vw, vh);
  return map;
}

/** Finds a layout node by `id` anywhere in the layout tree (including hidden nodes). */
export function findLayoutNode(node, id) {
  if (!node || typeof node !== "object" || typeof id !== "string" || id === "") return null;
  if (node.id === id) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findLayoutNode(child, id);
      if (found) return found;
    }
  }
  return null;
}

/** Finds the path of nodes `[root, ..., target]` to `targetId` in `node`, or null when absent. */
export function findNodePath(node, targetId) {
  if (!node || typeof node !== "object" || typeof targetId !== "string" || targetId === "") return null;
  if (node.id === targetId) return [node];
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const sub = findNodePath(child, targetId);
      if (sub) return [node, ...sub];
    }
  }
  return null;
}

function activeStackChild(stackNode, unhiddenId = null) {
  const visible = Array.isArray(stackNode?.children)
    ? stackNode.children.filter((c) => c && (!c.hidden || (unhiddenId !== null && c.id === unhiddenId)))
    : [];
  if (visible.length === 0) return null;
  return visible.find((c) => c.id === stackNode.active) ?? visible[0];
}

/**
 * True when `targetId` sits at or below `rootNode` and every node on the path from `rootNode`
 * to `targetId` is shown (`!hidden`) and selected as the active child of any stack along that path.
 */
export function isPathVisible(rootNode, targetId) {
  const path = findNodePath(rootNode, targetId);
  if (!path || path.length === 0) return false;
  for (let i = 0; i < path.length; i += 1) {
    const cur = path[i];
    if (!cur || cur.hidden) return false;
    if (cur.type === "stack" && i + 1 < path.length) {
      if (activeStackChild(cur) !== path[i + 1]) return false;
    }
  }
  return true;
}

/**
 * True when showing `rightNode` (plus selecting its direct stack child if needed) and showing
 * `displayBlockId` can make the path from `rightNode` to `displayBlockId` visible without unhiding
 * any hidden intermediate container (such as `right-panels`).
 */
export function canRevealDisplayPath(rightNode, displayBlockId) {
  const path = findNodePath(rightNode, displayBlockId);
  if (!path || path.length === 0) return false;
  for (let i = 1; i < path.length - 1; i += 1) {
    const cur = path[i];
    if (!cur || cur.hidden) return false;
    if (cur.type === "stack") {
      const unhiddenId = i + 1 === path.length - 1 ? displayBlockId : null;
      if (activeStackChild(cur, unhiddenId) !== path[i + 1]) return false;
    }
  }
  return true;
}

/** True when `targetId` exists at or below `ancestor` in the layout tree. */
export function isDescendantNode(ancestor, targetId) {
  return findLayoutNode(ancestor, targetId) !== null;
}

/**
 * Finds the immediate parent column containing `blockId` anywhere in the layout tree.
 * Returns `{ parent, index, block }` or null.
 */
export function findParentColumn(node, blockId) {
  if (!node || typeof node !== "object" || typeof blockId !== "string" || blockId === "") return null;
  if (Array.isArray(node.children)) {
    for (let i = 0; i < node.children.length; i += 1) {
      const child = node.children[i];
      if (child && child.id === blockId) {
        return node.type === "column" ? { parent: node, index: i, block: child } : null;
      }
      const found = findParentColumn(child, blockId);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Returns the explicit positive pixel width (`node.size.px`) of `rightId` when it is visible and
 * pixel-sized, or null when `rightId` is missing, hidden, or weighted (non-pixel).
 */
export function rightPixelWidth(layoutTree, rightId = DEFAULT_RIGHT_NODE) {
  const node = findLayoutNode(layoutTree, rightId);
  if (!node || node.hidden) return null;
  if (typeof node.size?.px === "number" && Number.isFinite(node.size.px) && node.size.px > 0) {
    return node.size.px;
  }
  return null;
}

function isDisplayBlock(node) {
  return Boolean(node?.content?.props?.role === "display" || node?.content?.props?.display === true);
}

function explicitHostOf(node) {
  const h = node?.content?.props?.host;
  return typeof h === "string" && h !== "" ? h : null;
}

function blockIdOf(node) {
  const propBlock = node?.content?.props?.block;
  if (typeof propBlock === "string" && propBlock !== "") return propBlock;
  return typeof node?.id === "string" && node.id !== "" ? node.id : null;
}

function targetRailOf(node) {
  const r = node?.content?.props?.rail;
  return typeof r === "string" && r !== "" ? r : DEFAULT_RIGHT_NODE;
}

/**
 * Collects all non-display `place: "right"` `owner-rail` host blocks targeting `rightId` outside
 * `rightNode` (or inside `rightNode` only when none exist outside `rightNode`).
 */
function collectRightHosts(layoutTree, rightNode, rightId) {
  const outside = [];
  const walkOutside = (node) => {
    if (!node || typeof node !== "object" || node === rightNode) return;
    if (
      node.type === "block"
      && node.content?.mod === "owner-rail"
      && !isDisplayBlock(node)
      && node.content?.props?.place === "right"
      && targetRailOf(node) === rightId
    ) {
      outside.push(node);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walkOutside(child);
    }
  };
  walkOutside(layoutTree);
  if (outside.length > 0) return outside;

  const inside = [];
  const walkInside = (node) => {
    if (!node || typeof node !== "object") return;
    if (
      node.type === "block"
      && node.content?.mod === "owner-rail"
      && !isDisplayBlock(node)
      && node.content?.props?.place === "right"
      && targetRailOf(node) === rightId
    ) {
      inside.push(node);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walkInside(child);
    }
  };
  walkInside(rightNode);
  return inside;
}

/**
 * Resolves the `owner-rail` block inside `rightId` that draws right-rail cards for `hostBlockId`,
 * or null when no matching block exists. A display block matches only when it names `hostBlockId`
 * (or names no host and no other right-mode host exists in the layout). No second-choice display.
 */
export function resolveRightDisplayBlock(
  layoutTree,
  { hostBlockId = DEFAULT_BLOCK_NODE, rightId = DEFAULT_RIGHT_NODE, explicitDisplayId = null } = {},
) {
  const rightNode = findLayoutNode(layoutTree, rightId);
  if (!rightNode) return null;

  const hosts = collectRightHosts(layoutTree, rightNode, rightId);
  const otherHostExists = hosts.some((h) => {
    const id = blockIdOf(h);
    return id !== null && id !== hostBlockId;
  });

  const matchesHost = (candidate) => {
    if (!candidate || candidate.type !== "block" || candidate.content?.mod !== "owner-rail") return false;
    const explicitHost = explicitHostOf(candidate);
    if (isDisplayBlock(candidate)) {
      if (explicitHost !== null) return explicitHost === hostBlockId;
      return !otherHostExists;
    }
    if (explicitHost !== null && explicitHost !== hostBlockId) return false;
    return !otherHostExists && candidate.content?.props?.place === "right" && targetRailOf(candidate) === rightId;
  };

  if (typeof explicitDisplayId === "string" && explicitDisplayId !== "") {
    const explicit = findLayoutNode(rightNode, explicitDisplayId);
    if (explicit && explicit.type === "block") {
      if (explicit.id === hostBlockId) {
        return { blockId: explicit.id, ownBlock: true, node: explicit };
      }
      if (matchesHost(explicit)) {
        return { blockId: explicit.id, ownBlock: false, node: explicit };
      }
    }
    return null;
  }

  if (typeof hostBlockId === "string" && hostBlockId !== "") {
    const own = findLayoutNode(rightNode, hostBlockId);
    if (own && own.type === "block") {
      return { blockId: own.id, ownBlock: true, node: own };
    }
  }

  const candidates = [];
  const collect = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "block" && node.content?.mod === "owner-rail" && typeof node.id === "string" && node.id !== "") {
      candidates.push(node);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) collect(child);
    }
  };
  collect(rightNode);
  if (candidates.length === 0) return null;

  const chosen = candidates.find((n) => isDisplayBlock(n) && explicitHostOf(n) === hostBlockId)
    ?? (!otherHostExists ? candidates.find((n) => isDisplayBlock(n) && explicitHostOf(n) === null) : null)
    ?? (!otherHostExists ? candidates.find((n) => !isDisplayBlock(n) && matchesHost(n)) : null)
    ?? null;
  if (!chosen) return null;
  return { blockId: chosen.id, ownBlock: chosen.id === hostBlockId, node: chosen };
}

/**
 * Decides whether a starting `owner-rail` copy should act as a connection-free display copy
 * delegating to a host copy in the same layout. Always true for `kind: "display"` (preserving
 * `hostId: null` when `props.host` is omitted), and also true when a second non-display
 * `place: "right"` block sits inside `right` alongside a single always-loaded `owner-rail` host
 * outside `right` (so two copies never open two connections or send twice).
 */
export function shouldYieldToHost(start, layoutTree = null) {
  if (!start || typeof start !== "object") return { yield: false, hostId: null };
  if (start.kind === "display") {
    return { yield: true, hostId: typeof start.host === "string" && start.host !== "" ? start.host : null };
  }
  if (start.kind !== "connect" || start.place !== "right" || !layoutTree || !start.block) {
    return { yield: false, hostId: null };
  }
  const rightId = start.rail || DEFAULT_RIGHT_NODE;
  const rightNode = findLayoutNode(layoutTree, rightId);
  if (!rightNode || !isDescendantNode(rightNode, start.block)) {
    return { yield: false, hostId: null };
  }
  const hostsOutside = [];
  const findOutside = (node) => {
    if (!node || typeof node !== "object" || node === rightNode) return;
    if (
      node.type === "block"
      && node.content?.mod === "owner-rail"
      && node.id !== start.block
      && !isDisplayBlock(node)
      && node.content?.props?.place === "right"
      && targetRailOf(node) === rightId
    ) {
      hostsOutside.push(node);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) findOutside(child);
    }
  };
  findOutside(layoutTree);
  if (hostsOutside.length !== 1) return { yield: false, hostId: null };
  const hostId = blockIdOf(hostsOutside[0]) ?? DEFAULT_BLOCK_NODE;
  return { yield: true, hostId };
}

/**
 * Pure guard for keeping bottom fallback after a hidden-rail display fails to register,
 * preventing repeated show/hide watch churn until the layout, target block, or registration changes.
 */
export function shouldKeepFailedDisplayFallback(
  failed,
  { layoutName = null, displayBlockId = null, displayReady = false } = {},
) {
  if (!failed || displayReady) return false;
  return Boolean(
    typeof layoutName === "string"
    && layoutName !== ""
    && typeof displayBlockId === "string"
    && displayBlockId !== ""
    && failed.layoutName === layoutName
    && failed.displayBlockId === displayBlockId,
  );
}

/**
 * Pure bridge coordinating one connection-owning host copy and its right-rail display copy of
 * `owner-rail` inside the same window (and across hot reloads). Ensures startup order never
 * drops updates, closing an old copy never deletes its replacement, a display only serves its
 * intended host (or the sole live host when unnamed), and two copies share one `Rail` connection.
 */
export class OwnerRailHub {
  constructor() {
    this.hosts = new Map();
    this.displays = new Map();
    this.waiters = new Map();
  }

  liveHostEntries() {
    const live = [];
    for (const [id, host] of this.hosts.entries()) {
      if (host && !host.closed) live.push([id, host]);
    }
    return live;
  }

  isSoleHost(hostId) {
    if (typeof hostId !== "string" || hostId === "") return false;
    for (const [id, host] of this.hosts.entries()) {
      if (host && !host.closed && id !== hostId) return false;
    }
    return true;
  }

  displayMatchesHost(entry, hostId = null) {
    if (!entry || entry.closed) return false;
    const entryHost = typeof entry.hostId === "string" && entry.hostId !== "" ? entry.hostId : null;
    if (typeof hostId !== "string" || hostId === "") return true;
    if (entryHost !== null) return entryHost === hostId;
    return this.isSoleHost(hostId);
  }

  registerHost(hostId, host) {
    if (!hostId || !host) return;
    this.hosts.set(hostId, host);
    this.notifyDisplaysFor(hostId);
    // If another host now exists, notify unnamed displays and other hosts so ambiguous pairs fall back.
    const live = this.liveHostEntries();
    if (live.length > 1) {
      for (const entry of this.displays.values()) {
        if (entry && !entry.closed && (!entry.hostId || entry.hostId === "")) {
          try { entry.notify?.(); } catch { /* ignore */ }
        }
      }
      for (const [id, other] of live) {
        if (id !== hostId) {
          try { other.onDisplayReady?.(); } catch { /* ignore */ }
        }
      }
    }
  }

  unregisterHost(hostId, host) {
    if (hostId && this.hosts.get(hostId) === host) {
      this.hosts.delete(hostId);
      const live = this.liveHostEntries();
      if (live.length === 1) {
        try { live[0][1].onDisplayReady?.(); } catch { /* ignore */ }
      }
    }
  }

  getHost(hostId = null) {
    if (typeof hostId === "string" && hostId !== "") {
      const direct = this.hosts.get(hostId);
      if (direct && !direct.closed) return direct;
      return null;
    }
    const live = this.liveHostEntries();
    return live.length === 1 ? live[0][1] : null;
  }

  registerDisplay(displayId, entry) {
    if (!displayId || !entry) return;
    this.displays.set(displayId, entry);
    const waiting = this.waiters.get(displayId);
    if (waiting) {
      for (const waiter of Array.from(waiting)) {
        if (this.hasDisplay(displayId, waiter.hostId)) {
          waiting.delete(waiter);
          waiter.resolve(true);
        }
      }
      if (waiting.size === 0) this.waiters.delete(displayId);
    }
    const entryHost = typeof entry.hostId === "string" && entry.hostId !== "" ? entry.hostId : null;
    const host = this.getHost(entryHost);
    try { host?.onDisplayReady?.(displayId); } catch { /* ignore */ }
  }

  unregisterDisplay(displayId, entry) {
    if (displayId && this.displays.get(displayId) === entry) {
      this.displays.delete(displayId);
    }
  }

  hasDisplay(displayId, hostId = null) {
    if (!displayId) return false;
    const entry = this.displays.get(displayId);
    return this.displayMatchesHost(entry, hostId);
  }

  notifyDisplaysFor(hostId) {
    for (const entry of this.displays.values()) {
      if (this.displayMatchesHost(entry, hostId)) {
        try { entry.notify?.(); } catch { /* ignore */ }
      }
    }
  }

  waitForDisplay(displayId, timeoutPromise, hostId = null) {
    if (this.hasDisplay(displayId, hostId)) return Promise.resolve(true);
    let resolveWait = null;
    const ready = new Promise((resolve) => { resolveWait = resolve; });
    const waiter = { hostId, resolve: resolveWait };
    let set = this.waiters.get(displayId);
    if (!set) {
      set = new Set();
      this.waiters.set(displayId, set);
    }
    set.add(waiter);
    const cleanup = () => {
      const cur = this.waiters.get(displayId);
      if (cur) {
        cur.delete(waiter);
        if (cur.size === 0) this.waiters.delete(displayId);
      }
    };
    const timer = timeoutPromise ? Promise.resolve(timeoutPromise).then(() => false, () => false) : Promise.resolve(false);
    return Promise.race([ready, timer]).then(
      () => {
        cleanup();
        return this.hasDisplay(displayId, hostId);
      },
      () => {
        cleanup();
        return this.hasDisplay(displayId, hostId);
      },
    );
  }
}

/** Captures the active layout, space, tab, and shown-surface identity before/after async reads. */
export function syncIdentity({ layoutName = null, context = null, shown = [] } = {}) {
  const spaceList = Array.isArray(context?.spaces) ? context.spaces : [];
  const activeSpace = spaceList.find((s) => s && s.active) ?? null;
  const activeTab = activeSpace?.tabs?.find?.((t) => t && t.active) ?? null;
  const shownSig = Array.isArray(shown)
    ? shown.map((s) => `${s?.id ?? ""}:${s?.token ?? ""}`).join(",")
    : "";
  return {
    layoutName: typeof layoutName === "string" ? layoutName : null,
    spaceId: activeSpace?.id ?? null,
    tabId: activeTab?.id ?? null,
    shownSig,
  };
}

/** True when two `syncIdentity` snapshots refer to the exact same layout, space, tab, and surfaces. */
export function sameSyncIdentity(a, b) {
  if (!a || !b) return false;
  return (
    a.layoutName === b.layoutName
    && a.spaceId === b.spaceId
    && a.tabId === b.tabId
    && a.shownSig === b.shownSig
  );
}

function clampNodeSpan(span, min, max) {
  let s = Math.max(0, span);
  if (typeof min === "number" && Number.isFinite(min)) s = Math.max(s, min);
  if (typeof max === "number" && Number.isFinite(max)) s = Math.min(s, max);
  return s;
}

function siblingLayoutMin(node) {
  return typeof node?.min === "number" && Number.isFinite(node.min) && node.min > 0
    ? Math.round(node.min)
    : 0;
}

/** Real fold header height (`FOLD_HEAD = 42`) used by `mods-local/_lib/fold.js` and panel mods. */
export function siblingFoldHead(_node) {
  return DEFAULT_SIBLING_HEADER_PX;
}

/**
 * Lowest temporary borrowed height for a fixed sibling panel: strictly above the panel mod's real
 * fold height (`foldHead + 1`, 43 px) and at least the layout node's `min`, so `mods-local/_lib/fold.js`
 * never mistakes a lowered panel for a folded panel even when a personal layout sets `min` below 42.
 * An already-folded or shorter panel (`baseSpan <= foldHead`) keeps its exact size unchanged.
 */
function siblingBorrowedFloor(node, baseSpan) {
  const foldHead = siblingFoldHead(node);
  if (baseSpan <= foldHead) return baseSpan;
  const floorTarget = Math.max(foldHead + 1, siblingLayoutMin(node));
  const minBorrowed = clampNodeSpan(floorTarget, node?.min, node?.max);
  return Math.min(baseSpan, minBorrowed);
}

/**
 * Computes the minimum header-row designed-px reserve in `parentCol` for every visible sibling
 * panel of `blockId` (fixed panels may shrink down to 1 px above their fold header unless locked
 * by a manual owner resize or owner fold), plus column separators and whether any visible sibling
 * is weighted.
 */
export function computeSiblingHeaderReserve(parentCol, blockId, siblingState = null) {
  if (!parentCol || typeof parentCol !== "object") {
    return { siblings: [], reservedAboveDesigned: 0, sepsDesigned: 0, hasWeightedSibling: false };
  }
  const children = Array.isArray(parentCol.children) ? parentCol.children : [];
  const siblings = children.filter((c) => c && !c.hidden && c.id !== blockId);
  const sepDesigned = positiveNum(parentCol.gap) + positiveNum(parentCol.divider?.width);
  let siblingMinSum = 0;
  let hasWeightedSibling = false;

  for (const c of siblings) {
    const entry = c.id ? siblingState?.[c.id] : null;
    if (typeof c.size?.px === "number" && Number.isFinite(c.size.px)) {
      const curSpan = clampNodeSpan(c.size.px, c.min, c.max);
      const isLocked = Boolean(entry?.manualOverride || entry?.foldedByOwner);
      const baseSpan = !isLocked && positiveNum(entry?.basePx) > 0
        ? clampNodeSpan(entry.basePx, c.min, c.max)
        : curSpan;
      const floor = isLocked ? curSpan : siblingBorrowedFloor(c, baseSpan);
      siblingMinSum += floor;
    } else {
      hasWeightedSibling = true;
      siblingMinSum += Math.max(siblingFoldHead(c), siblingLayoutMin(c));
    }
  }

  const sepsDesigned = siblings.length * sepDesigned;
  return {
    siblings,
    reservedAboveDesigned: siblingMinSum + sepsDesigned,
    sepsDesigned,
    hasWeightedSibling,
  };
}

/**
 * Pure vertical room planner for `parentCol`:
 * - Guarantees the cards always get at least `min(minHeightPx, floor(parentInnerDesignedH))`
 *   designed px whenever `parentInnerDesignedH > 0`.
 * - Temporarily lowers fixed-px sibling panels toward 1 px above their fold header (`min + 1`,
 *   default 43 px) only by the deficit needed so no panel shares room with the cards and `fold.js`
 *   never reads a lowered panel as folded, using each panel's saved baseline (`siblingState`) so
 *   resizes never compound and grow back when room increases.
 * - Never resizes a fixed panel whose `manualOverride` or `foldedByOwner` is set.
 * - Only when all sibling floors alone still leave less than the minimum usable card height,
 *   temporarily hides bottom-most siblings (`hideSiblings`) until cards fit (or take all of the
 *   rail if the rail itself is shorter than `minHeightPx`), and brings them back (`showSiblings`)
 *   if the rail grows again.
 */
export function computeSiblingPlan(
  parentCol,
  blockId,
  parentInnerDesignedH,
  desiredCardPx,
  { minHeightPx = MIN_CARD_HEIGHT_PX, siblingState = null } = {},
) {
  const availH = Math.max(0, Number.isFinite(parentInnerDesignedH) ? parentInnerDesignedH : 0);
  if (!parentCol || typeof parentCol !== "object" || availH <= 0) {
    return {
      reservedAbovePx: 0,
      maxCardHeightPx: 0,
      cardHeightPx: 0,
      blockHeightPx: 0,
      topSpacerPx: 0,
      hasWeightedSibling: false,
      siblingResizes: [],
      hideSiblings: [],
      showSiblings: [],
    };
  }

  const children = Array.isArray(parentCol.children) ? parentCol.children : [];
  const sepDesigned = positiveNum(parentCol.gap) + positiveNum(parentCol.divider?.width);

  const active = [];
  for (const c of children) {
    if (!c || c.id === blockId) continue;
    const entry = c.id ? siblingState?.[c.id] ?? null : null;
    const hiddenByMod = Boolean(entry?.hiddenByMod && !entry?.manualVisibilityOverride);
    if (c.hidden && !hiddenByMod) continue;

    const isFixed = typeof c.size?.px === "number" && Number.isFinite(c.size.px);
    const curSpan = isFixed ? clampNodeSpan(c.size.px, c.min, c.max) : 0;
    const isLocked = Boolean(entry?.manualOverride || entry?.foldedByOwner);
    const baseSpan = isFixed
      ? (!isLocked && positiveNum(entry?.basePx) > 0 ? clampNodeSpan(entry.basePx, c.min, c.max) : curSpan)
      : 0;
    const headerFloor = isFixed
      ? (isLocked ? curSpan : siblingBorrowedFloor(c, baseSpan))
      : Math.max(siblingFoldHead(c), siblingLayoutMin(c));

    active.push({
      id: typeof c.id === "string" ? c.id : "",
      node: c,
      isFixed,
      isLocked,
      baseSpan: Math.round(baseSpan),
      headerFloor: Math.round(headerFloor),
      shrinkable: isFixed && !isLocked ? Math.max(0, Math.round(baseSpan) - Math.round(headerFloor)) : 0,
      canHide: Boolean(c.id && !entry?.manualVisibilityOverride),
      wasHidden: Boolean(c.hidden),
      targetPx: Math.round(baseSpan),
    });
  }

  const minUsablePx = Math.max(0, Math.min(Math.round(minHeightPx), Math.floor(availH)));
  const headersReserve = (list) => list.reduce((sum, s) => sum + s.headerFloor, 0) + list.length * sepDesigned;

  const kept = active.slice();
  const hideSiblings = [];
  while (kept.length > 0 && Math.floor(availH - headersReserve(kept)) < minUsablePx) {
    let victimIdx = -1;
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      if (kept[i].canHide) {
        victimIdx = i;
        break;
      }
    }
    if (victimIdx < 0) break;
    const [victim] = kept.splice(victimIdx, 1);
    hideSiblings.push(victim.id);
  }

  const showSiblings = kept.filter((s) => s.wasHidden && s.id).map((s) => s.id);
  const reservedAbovePx = headersReserve(kept);
  const maxCardHeightPx = Math.max(0, Math.floor(availH - reservedAbovePx));
  const minH = Math.min(maxCardHeightPx, Math.round(minHeightPx));
  let cardHeightPx = Math.min(maxCardHeightPx, Math.max(minH, Math.round(desiredCardPx)));

  const seps = kept.length * sepDesigned;
  const weightedMinSum = kept.filter((s) => !s.isFixed).reduce((sum, s) => sum + s.headerFloor, 0);
  const baseFixedSum = kept.filter((s) => s.isFixed).reduce((sum, s) => sum + s.baseSpan, 0);
  const availForFixed = Math.floor(availH - cardHeightPx - seps - weightedMinSum);
  const deficit = Math.max(0, baseFixedSum - availForFixed);

  if (deficit > 0) {
    const shrinkables = kept.filter((s) => s.isFixed && s.shrinkable > 0);
    const totalShrinkable = shrinkables.reduce((sum, s) => sum + s.shrinkable, 0);
    if (totalShrinkable > 0) {
      const actualDeficit = Math.min(deficit, totalShrinkable);
      const shares = shrinkables.map((s) => {
        const exact = (actualDeficit * s.shrinkable) / totalShrinkable;
        const cut = Math.min(s.shrinkable, Math.floor(exact));
        return { s, cut, frac: exact - cut };
      });
      let rem = actualDeficit - shares.reduce((sum, item) => sum + item.cut, 0);
      shares.sort((a, b) => (b.frac - a.frac) || ((b.s.shrinkable - b.cut) - (a.s.shrinkable - a.cut)));
      for (let i = 0; i < shares.length && rem > 0; i += 1) {
        if (shares[i].cut < shares[i].s.shrinkable) {
          shares[i].cut += 1;
          rem -= 1;
        }
      }
      for (const item of shares) {
        item.s.targetPx = item.s.baseSpan - item.cut;
      }
    }
  }

  const actualFixedSum = kept.filter((s) => s.isFixed).reduce((sum, s) => sum + s.targetPx, 0);
  const maxAfterActualFixed = Math.max(0, Math.floor(availH - actualFixedSum - seps - weightedMinSum));
  if (cardHeightPx > maxAfterActualFixed) {
    cardHeightPx = maxAfterActualFixed;
  }

  const siblingResizes = kept
    .filter((s) => s.isFixed && !s.isLocked && s.id)
    .map((s) => ({ id: s.id, basePx: s.baseSpan, targetPx: s.targetPx, headerFloor: s.headerFloor }));

  const hasWeightedSibling = kept.some((s) => !s.isFixed);
  let blockHeightPx;
  let topSpacerPx;
  if (hasWeightedSibling) {
    blockHeightPx = cardHeightPx;
    topSpacerPx = 0;
  } else {
    const remainingBelowFixed = Math.max(0, Math.floor(availH - actualFixedSum - seps));
    blockHeightPx = remainingBelowFixed;
    topSpacerPx = Math.max(0, remainingBelowFixed - cardHeightPx);
  }

  return {
    reservedAbovePx,
    maxCardHeightPx,
    cardHeightPx,
    blockHeightPx,
    topSpacerPx,
    hasWeightedSibling,
    siblingResizes,
    hideSiblings,
    showSiblings,
  };
}

/** Strips ANSI escapes and splits screen text into logical lines. */
export function screenLines(screenText) {
  if (typeof screenText !== "string") return [];
  return screenText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(ANSI_RE, "").split("\n");
}

/** Number of terminal rows one logical line occupies via character wrapping at `cols`. */
export function wrappedTerminalRows(line, cols) {
  if (!cols || cols <= 0) return 1;
  const text = typeof line === "string" ? line : "";
  const width = terminalCellWidth(text);
  return Math.max(1, Math.ceil(width / cols));
}

/**
 * Computes how many visual rows `text` takes in a terminal of `cols` columns under word-wrapping
 * (with optional continuation indent `contIndent` cells on wrapped lines). Also guarantees at
 * least the character-wrap count so unbroken tokens never undercount.
 */
export function estimateWrappedLines(text, cols, contIndent = 0) {
  if (!cols || cols <= 0) return 1;
  const raw = typeof text === "string" ? text.trimEnd() : "";
  const totalWidth = terminalCellWidth(raw);
  if (totalWidth === 0) return 1;
  const charWrap = Math.ceil(totalWidth / cols);

  const safeIndent = Math.min(Math.max(0, Math.floor(contIndent)), Math.max(0, Math.floor(cols / 3)));
  const contWidth = Math.max(1, cols - safeIndent);

  // Preserve leading spaces on line 1, then greedy word-wrap remaining tokens.
  const leadMatch = /^(\s*)(.*)$/.exec(raw);
  const leadingSpaces = leadMatch ? terminalCellWidth(leadMatch[1]) : 0;
  const body = leadMatch ? leadMatch[2] : raw;
  const words = body.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) return charWrap;

  let lineCount = 1;
  let col = leadingSpaces;

  for (let i = 0; i < words.length; i += 1) {
    const wLen = terminalCellWidth(words[i]);
    const lineStart = lineCount === 1 ? leadingSpaces : safeIndent;
    const needSpace = col > lineStart;
    const space = needSpace ? 1 : 0;
    if (col + space + wLen <= cols) {
      col += space + wLen;
      continue;
    }
    if (needSpace) {
      lineCount += 1;
      col = safeIndent;
    }
    const avail = Math.max(1, cols - col);
    if (wLen <= avail) {
      col += wLen;
    } else {
      const rem = wLen - avail;
      lineCount += Math.ceil(rem / contWidth);
      col = safeIndent + (rem % contWidth || contWidth);
    }
  }
  return Math.max(lineCount, charWrap);
}

/**
 * Parses the Next items immediately following `nextLineIdx` in `lines`.
 * Handles both terminal soft-wrapped items (one logical line) and program word-wrapped items
 * (an item line followed by deeper-indented continuation lines). Returns an array of
 * `{ label, rawLines, joinedText, contIndent, currentVisualLines }`.
 */
export function parseNextItemsFromScreen(lines, nextLineIdx, cols) {
  if (!Array.isArray(lines) || nextLineIdx < 0 || nextLineIdx >= lines.length) return [];
  const items = [];
  let current = null;

  for (let i = nextLineIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "") {
      // Skip blank lines right after `Next`, or a single blank line between tagged items.
      if (current === null) continue;
      const nextNonBlank = lines.slice(i + 1).find((l) => l.trim() !== "");
      if (nextNonBlank && NEXT_ITEM_START_RE.test(nextNonBlank)) {
        current = null;
        continue;
      }
      break;
    }
    if (SECTION_END_RE.test(line)) break;

    const start = NEXT_ITEM_START_RE.exec(line);
    if (start) {
      const itemLead = terminalCellWidth(start[1]);
      current = {
        label: start[2],
        lineIdx: i,
        itemLead,
        rawLines: [line],
        joinedText: line.trimEnd(),
        contIndent: 0,
        currentVisualLines: wrappedTerminalRows(line, cols),
      };
      items.push(current);
      continue;
    }
    // Continuation line of the current Next item (indented deeper than the bullet itself).
    if (current && /^\s+\S/.test(line)) {
      const lead = terminalCellWidth(/^(\s+)/.exec(line)[1]);
      const isContinuation = current.itemLead > 0 ? lead > current.itemLead : lead > 0;
      if (isContinuation) {
        if (current.contIndent === 0) current.contIndent = lead;
        current.rawLines.push(line);
        current.joinedText = `${current.joinedText} ${trimmed}`;
        current.currentVisualLines += wrappedTerminalRows(line, cols);
        continue;
      }
    }
    // Any other non-continuation line ends the Next list.
    break;
  }
  return items;
}

/**
 * Returns the 0-based index of the LATEST standalone `Next` heading (`Next`, `## Next`,
 * `**Next:**`, etc.) in `lines` that is followed by at least one tagged `[X]` report item,
 * or -1 when absent. Rejects stray non-report `Next` lines (e.g. `Menu\nNext\nPrevious`).
 */
export function findNextHeadingLine(lines, cols = 80) {
  if (!Array.isArray(lines)) return -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (typeof lines[i] === "string" && NEXT_HEADING_RE.test(lines[i])) {
      if (parseNextItemsFromScreen(lines, i, cols).length > 0) return i;
    }
  }
  return -1;
}

/**
 * Extracts open-row question texts from shown A2UI surfaces (`focused_text`, `q_*_text`,
 * `focus_*_label`, or any tagged `[A] ...` Text component) so width checks also work when
 * screen text is unavailable.
 */
export function extractSurfaceRowTexts(surfaces) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(surfaces)) return out;
  const tagged = /^\[[A-Za-z0-9]+\]\s+\S/;
  for (const surface of surfaces) {
    const comps = surface?.components;
    if (!(comps instanceof Map)) continue;
    for (const [id, comp] of comps) {
      if (!comp || comp.component !== "Text" || typeof comp.text !== "string") continue;
      const text = comp.text.trim();
      if (!text || !tagged.test(text)) continue;
      if (id.startsWith("answer_") || id.startsWith("hdr_") || id === "status_line") continue;
      if (!seen.has(text)) {
        seen.add(text);
        out.push(text);
      }
    }
  }
  return out;
}

const ROW_LABEL_PREFIX_RE = /^\s*(\[[A-Za-z0-9]+\])(?:\s|$)/;

/**
 * Shared layout dimensions (designed px, except `*Logical` which uses GPUI's unscaled `border_1()`)
 * for the one-column right-rail card block in hairline and pill looks. Used by both rendering
 * (`main.js`, `two-column.js`) and first-row alignment (`computeFirstCardOffset`) so they never
 * drift apart.
 */
export function oneColumnMetrics(hairline = false) {
  const S = HAIRLINE_SHAPES;
  return {
    frameBorderTop: 2,
    topPadX: hairline ? S.padX : 10,
    topPadY: hairline ? 6 : 7,
    topGap: hairline ? S.gap : 6,
    topBorderBottom: 1,
    headerControlH: hairline ? S.controlHeight : 24,
    headerTextH: hairline ? 17 : 19,
    headerRowGap: 8,
    statusFontSize: hairline ? S.fontSize.small : 11,
    statusLineH: 15,
    errorLineH: 16,
    lineBoxPadY: 6,
    lineBoxBorderLogical: 2,
    bodyPadX: hairline ? 8 : 10,
    bodyPadY: 8,
    cardBorderTopLogical: 1,
    cardPad: hairline ? 8 : 9,
    questionLineH: 17,
    taskRowPadY: hairline ? 7 : 8,
    taskRowContentH: hairline ? 16 : 20,
    multiScrollPadY: 8,
    multiGroupGap: 6,
    legacyCardPad: hairline ? 8 : 10,
  };
}

/**
 * True when the one-column right-rail card frame should scroll as one area (header + cards) so
 * the question and answer controls stay reachable: either the planned frame height is below
 * `wholeScrollPx` (220 px), or the remaining body height after frame borders and the measured
 * header height (`measuredTopPx / zoom`) drops below `minBodyPx`.
 */
export function shouldScrollWholeOneColumn({
  cardHeightPx,
  measuredTopPx = null,
  zoom = 1,
  hairline = false,
  wholeScrollPx = ONE_COL_WHOLE_SCROLL_PX,
  minBodyPx = ONE_COL_MIN_BODY_PX,
} = {}) {
  const safeCard = typeof cardHeightPx === "number" && Number.isFinite(cardHeightPx) ? cardHeightPx : 0;
  if (safeCard < wholeScrollPx) return true;
  const safeTop = typeof measuredTopPx === "number" && Number.isFinite(measuredTopPx) && measuredTopPx >= 0
    ? measuredTopPx
    : null;
  if (safeTop === null) return false;
  const safeZoom = positiveNum(zoom) || 1;
  const m = oneColumnMetrics(hairline);
  const frameChromeDesigned = m.frameBorderTop + 1 / safeZoom;
  return safeCard - frameChromeDesigned - safeTop / safeZoom < minBodyPx;
}

function safeSurfaceTree(surface) {
  if (!surface || !(surface.components instanceof Map) || !surface.components.has("root")) return null;
  try {
    return surfaceTree(surface);
  } catch {
    return null;
  }
}

function findFirstTagInTreeNode(node, surface, { skipHeader = false } = {}) {
  if (!node || typeof node !== "object") return null;
  if (skipHeader && (node.id === "header" || node.id === "status_line" || (typeof node.id === "string" && node.id.startsWith("hdr_")))) {
    return null;
  }
  if (node.kind === "text") {
    const m = typeof node.text === "string" ? ROW_LABEL_PREFIX_RE.exec(node.text) : null;
    return m ? m[1] : null;
  }
  if (node.kind === "button") {
    const ext = componentExtensions(surface, node.id);
    if (ext?.owner_rail_role === "check") return null;
    if (typeof node.id === "string" && node.id.startsWith("answer_")) return null;
    return findFirstTagInTreeNode(node.child, surface, { skipHeader });
  }
  if (node.kind === "card" || node.kind === "tabs") {
    return findFirstTagInTreeNode(node.child, surface, { skipHeader });
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findFirstTagInTreeNode(child, surface, { skipHeader });
      if (found) return found;
    }
  }
  return null;
}

/**
 * Extracts the bracket label (e.g. `"[A]"`, `"[B]"`) of the first open row drawn by `shown` in
 * right-rail card order (`left` before `right` for a two-column surface, else `root` skipping
 * header/status), or null when no surface carries a tagged row.
 */
export function firstOpenRowLabel(shown) {
  if (!Array.isArray(shown) || shown.length === 0) return null;
  const surface = shown[0];
  if (!surface || !(surface.components instanceof Map)) return null;
  const tree = safeSurfaceTree(surface);
  if (tree?.root) {
    if (isTwoColumnSurface(surface)) {
      const split = splitTwoColumnTree(tree);
      if (split) {
        const fromLeft = findFirstTagInTreeNode(split.left, surface);
        if (fromLeft) return fromLeft;
        const fromRight = findFirstTagInTreeNode(split.right, surface);
        if (fromRight) return fromRight;
      }
    }
    const fromRoot = findFirstTagInTreeNode(tree.root, surface, { skipHeader: true });
    if (fromRoot) return fromRoot;
  }
  const fallbackTexts = extractSurfaceRowTexts([surface]);
  if (fallbackTexts.length > 0) {
    const m = ROW_LABEL_PREFIX_RE.exec(fallbackTexts[0]);
    if (m) return m[1];
  }
  return null;
}

function treeNodeHasButton(node) {
  if (!node || typeof node !== "object") return false;
  if (node.kind === "button") return true;
  if (node.child && treeNodeHasButton(node.child)) return true;
  if (Array.isArray(node.children)) {
    return node.children.some((c) => treeNodeHasButton(c));
  }
  return false;
}

function estimateUiWrappedLines(text, maxWidthPx, fontSize = 11) {
  if (typeof text !== "string" || !text.trim()) return 0;
  if (!positiveNum(maxWidthPx)) return 1;
  const avgCharW = Math.max(1, (positiveNum(fontSize) || 11) * 0.52);
  const cols = Math.max(8, Math.floor(maxWidthPx / avgCharW));
  let total = 0;
  for (const part of text.split(/\r?\n/)) {
    total += estimateWrappedLines(part, cols, 0);
  }
  return Math.max(1, total);
}

function estimateHeaderWidth(node, hairline) {
  if (!node || typeof node !== "object") return 0;
  if (node.kind === "text") {
    const text = typeof node.text === "string" ? node.text.trim() : "";
    if (!text) return 0;
    const len = terminalCellWidth(text);
    if (node.id === "hdr_title" || node.variant === "h5") return len * (hairline ? 6.0 : 6.7);
    if (node.id === "hdr_coord") return len * 6.0 + (hairline ? 0 : 20);
    if (node.id === "hdr_progress") return len * 4.7 + (hairline ? 16 : 22);
    return len * 5.5;
  }
  if (node.kind === "button") {
    const label = node.child?.kind === "text" && typeof node.child.text === "string" ? node.child.text.trim() : "";
    return terminalCellWidth(label) * 5.1 + (hairline ? 20 : 22);
  }
  if (node.kind === "row" && Array.isArray(node.children)) {
    let sum = 0;
    let count = 0;
    for (const child of node.children) {
      const w = estimateHeaderWidth(child, hairline);
      if (w > 0) {
        sum += w;
        count += 1;
      }
    }
    return sum + Math.max(0, count - 1) * 8;
  }
  return 0;
}

function estimateHeaderRows(node, maxWidthPx, hairline) {
  if (!positiveNum(maxWidthPx)) return 1;
  const estW = estimateHeaderWidth(node, hairline);
  if (estW <= maxWidthPx) return 1;
  return Math.max(1, Math.min(4, Math.ceil(estW / maxWidthPx)));
}

function firstTextInNode(node) {
  if (!node || typeof node !== "object") return null;
  if (node.kind === "text") return node;
  if (node.kind === "card") return firstTextInNode(node.child);
  if (Array.isArray(node.children) && node.children.length > 0) {
    return firstTextInNode(node.children[0]);
  }
  return null;
}

function estimateTopNodesDesigned(topNodes, innerTopW, hairline, m) {
  const heights = [];
  for (const node of topNodes) {
    if (!node || typeof node !== "object") continue;
    if (node.kind === "text" && node.id === "status_line" && !node.text.trim() && !node.unsupported) {
      continue;
    }
    const unsupportedExtra = node.unsupported ? m.errorLineH + 4 : 0;
    if (node.kind === "text") {
      const lines = node.text.trim() ? estimateUiWrappedLines(node.text, innerTopW, m.statusFontSize) : 0;
      if (lines > 0 || unsupportedExtra > 0) {
        heights.push(lines * m.statusLineH + unsupportedExtra);
      }
    } else if (node.kind === "row") {
      const rowH = treeNodeHasButton(node) ? m.headerControlH : m.headerTextH;
      const rows = estimateHeaderRows(node, innerTopW, hairline);
      heights.push(rows * rowH + Math.max(0, rows - 1) * m.headerRowGap + unsupportedExtra);
    } else {
      heights.push(m.headerTextH + unsupportedExtra);
    }
  }
  return heights;
}

/**
 * Derives the logical-px vertical offset from the top edge of the card frame (`cardTopY`) to the
 * vertical middle of the first text line of the first card row (`[A]` or the first open row).
 *
 * Uses the actual pieces rendered above that line (frame top border, header row, optional
 * status_line, closed/pending/error lines, body top padding, card border+padding, and half of
 * the first card text line height). When `measuredTopPx` (live logical px of `owner-rail-onecol-top`
 * from `on_size_change`) is supplied and valid, uses it directly for the top section so wrapped
 * headers and multi-line status lines align to the pixel.
 */
export function computeFirstCardOffset({
  shown = [],
  hairline = false,
  zoom = 1,
  railWidthDesigned = 0,
  measuredTopPx = null,
  hasClosedLine = false,
  hasPendingBanner = false,
  pendingStale = false,
  surfacesError = null,
} = {}) {
  const z = positiveNum(zoom) || 1;
  const m = oneColumnMetrics(hairline);
  const single = Array.isArray(shown) && shown.length === 1 ? shown[0] : null;
  const hasComponents = Boolean(single && single.components instanceof Map);
  const singleTree = hasComponents ? safeSurfaceTree(single) : null;
  const singleSplit = single && isTwoColumnSurface(single) && singleTree ? splitTwoColumnTree(singleTree) : null;
  const useOneColTop = Boolean(singleSplit) || !hasComponents;

  const frameTopLogical = m.frameBorderTop * z;
  const validMeasuredTop = typeof measuredTopPx === "number" && Number.isFinite(measuredTopPx) && measuredTopPx >= 0
    ? measuredTopPx
    : null;

  if (useOneColTop) {
    let topLogical;
    if (validMeasuredTop !== null) {
      topLogical = validMeasuredTop;
    } else {
      const itemHeights = [];
      let unscaledBordersLogical = 0;
      if (hasClosedLine) {
        itemHeights.push(2 * m.lineBoxPadY + m.headerControlH);
        unscaledBordersLogical += m.lineBoxBorderLogical;
      }
      if (surfacesError) itemHeights.push(m.errorLineH);
      if (single?.error) itemHeights.push(m.errorLineH);
      if (singleSplit) {
        const innerTopW = positiveNum(railWidthDesigned) > 0
          ? Math.max(80, railWidthDesigned - 2 * m.topPadX - 2)
          : 0;
        itemHeights.push(...estimateTopNodesDesigned(singleSplit.topNodes, innerTopW, hairline, m));
        if (Array.isArray(single?.missing) && single.missing.length > 0) {
          itemHeights.push(m.errorLineH);
        }
      } else {
        // Minimal surface stub without components (e.g. unit-test fixture): standard header row.
        itemHeights.push(m.headerControlH);
      }
      if (hasPendingBanner) {
        itemHeights.push(2 * m.lineBoxPadY + (pendingStale ? m.headerControlH : m.errorLineH));
        unscaledBordersLogical += m.lineBoxBorderLogical;
      }
      if (itemHeights.length === 0) {
        topLogical = 0;
      } else {
        const itemsSum = itemHeights.reduce((sum, h) => sum + h, 0);
        const gapsSum = Math.max(0, itemHeights.length - 1) * m.topGap;
        const topDesigned = 2 * m.topPadY + itemsSum + gapsSum + m.topBorderBottom;
        topLogical = topDesigned * z + unscaledBordersLogical;
      }
    }

    const bodyTopLogical = m.bodyPadY * z;
    const hasLeftCards = !singleSplit || singleSplit.left.children.length > 0;
    let cardAndTextMidLogical;
    if (hasLeftCards) {
      const firstText = singleSplit ? firstTextInNode(singleSplit.left) : null;
      const unsupportedAbove = firstText?.unsupported ? (m.errorLineH + 4) * z : 0;
      cardAndTextMidLogical = m.cardBorderTopLogical + m.cardPad * z + unsupportedAbove + (m.questionLineH / 2) * z;
    } else if (singleSplit.right.children.length > 0) {
      cardAndTextMidLogical = m.cardBorderTopLogical + m.taskRowPadY * z + (m.taskRowContentH / 2) * z;
    } else {
      cardAndTextMidLogical = (m.questionLineH / 2) * z;
    }
    return frameTopLogical + topLogical + bodyTopLogical + cardAndTextMidLogical;
  }

  // Multi-surface stack or non-split / legacy surface in `owner-rail-right-scroll`.
  const firstSurface = Array.isArray(shown) && shown.length > 0 ? shown[0] : null;
  const firstTree = safeSurfaceTree(firstSurface);
  const firstSplit = firstSurface && isTwoColumnSurface(firstSurface) && firstTree ? splitTwoColumnTree(firstTree) : null;
  const scrollPadLogical = m.multiScrollPadY * z;
  const groupHeights = [];
  let unscaledBordersLogical = 0;

  if (surfacesError) groupHeights.push(m.errorLineH);
  if (hasClosedLine) {
    groupHeights.push(2 * m.lineBoxPadY + m.headerControlH);
    unscaledBordersLogical += m.lineBoxBorderLogical;
  }
  if (firstSurface?.error) groupHeights.push(m.errorLineH);
  if (hasPendingBanner) {
    groupHeights.push(2 * m.lineBoxPadY + (pendingStale ? m.headerControlH : m.errorLineH));
    unscaledBordersLogical += m.lineBoxBorderLogical;
  }

  const innerScrollW = positiveNum(railWidthDesigned) > 0
    ? Math.max(80, railWidthDesigned - 2 * m.topPadX - 2)
    : 0;
  if (firstSplit) {
    groupHeights.push(...estimateTopNodesDesigned(firstSplit.topNodes, innerScrollW, hairline, m));
    if (Array.isArray(firstSurface?.missing) && firstSurface.missing.length > 0) {
      groupHeights.push(m.errorLineH);
    }
    const aboveBodyDesigned = groupHeights.reduce((sum, h) => sum + h, 0) + groupHeights.length * m.multiGroupGap;
    const hasLeftCards = firstSplit.left.children.length > 0;
    const cardAndTextMidLogical = hasLeftCards
      ? m.cardBorderTopLogical + m.cardPad * z + (m.questionLineH / 2) * z
      : m.cardBorderTopLogical + m.taskRowPadY * z + (m.taskRowContentH / 2) * z;
    return frameTopLogical + scrollPadLogical + aboveBodyDesigned * z + unscaledBordersLogical + m.bodyPadY * z + cardAndTextMidLogical;
  }

  const aboveRootDesigned = groupHeights.reduce((sum, h) => sum + h, 0) + groupHeights.length * m.multiGroupGap;
  let rootExtraLogical = (m.questionLineH / 2) * z;
  if (firstTree?.root?.kind === "card") {
    rootExtraLogical = m.cardBorderTopLogical + m.legacyCardPad * z + (m.questionLineH / 2) * z;
  } else if (
    firstTree?.root?.kind === "column"
    && firstTree.root.children.length > 1
    && firstTree.root.children[0].kind === "row"
  ) {
    const hdr = firstTree.root.children[0];
    const rowH = treeNodeHasButton(hdr) ? m.headerControlH : m.headerTextH;
    rootExtraLogical = (rowH + m.topGap) * z + (m.questionLineH / 2) * z;
  }
  return frameTopLogical + scrollPadLogical + aboveRootDesigned * z + unscaledBordersLogical + rootExtraLogical;
}

/**
 * Computes inner terminal geometry `{ innerTop, innerH, innerW, gridW, gridH, padX, padY }` from
 * the `main` layout block, its pane frame (`content.pane`), `settings`, and `zoom`.
 */
export function terminalInnerGeometry(mainBounds, settingsObj = null, zoom = 1) {
  if (!mainBounds) return null;
  const z = positiveNum(zoom) || 1;
  const frame = mainBounds.node?.content?.pane ?? null;
  const borderLine = frame ? (frame.focus ?? frame.border) : null;
  const paneBorder = positiveNum(borderLine?.width) * z;
  const hdr = frame?.header;
  const hdrH = hdr && hdr.reveal !== "hover" ? (positiveNum(hdr.height) || 30) * z : 0;
  const hdrBottom = hdr?.position === "bottom";
  const termPad = Array.isArray(settingsObj?.terminal_padding) ? settingsObj.terminal_padding : [10, 6];
  const padX = positiveNum(termPad[0]) * z;
  const padY = positiveNum(termPad[1]) * z;
  const innerTop = mainBounds.iy + paneBorder + (hdrBottom ? 0 : hdrH);
  const innerH = Math.max(0, mainBounds.ih - 2 * paneBorder - hdrH);
  const innerW = Math.max(0, mainBounds.iw - 2 * paneBorder);
  const gridH = Math.max(0, innerH - 2 * padY);
  const gridW = Math.max(0, innerW - 2 * padX);
  return { innerTop, innerH, innerW, gridW, gridH, padX, padY };
}

/**
 * Estimates terminal column count for screen line-wrapping ONLY when `terminals()` does not
 * supply `cols`. If `lines` contains a full-width horizontal rule drawn by a TUI (e.g. Claude
 * Code's `────...` bar) within a plausible range of the font estimate, uses that rule width so
 * hard-wrapped TUI screens do not falsely overflow. Never used to widen the rail (widening
 * requires a known column count from `terminals()`).
 */
export function estimateTerminalCols(gridW, settingsObj = null, zoom = 1, lines = null) {
  const z = positiveNum(zoom) || 1;
  const fs = positiveNum(settingsObj?.font_size) || 14;
  const cwMult = positiveNum(settingsObj?.terminal_cell_width) || 1;
  const approxCellW = Math.max(1, fs * 0.6 * z * cwMult);
  const est = Math.max(2, Math.floor(positiveNum(gridW) / approxCellW));
  if (Array.isArray(lines)) {
    let ruleCols = 0;
    for (const line of lines) {
      if (typeof line === "string" && /^\s*[─━═]{20,}\s*$/.test(line)) {
        const w = terminalCellWidth(line.trimEnd());
        if (w >= Math.floor(est * 0.7) && w <= Math.ceil(est * 1.4) && w > ruleCols) {
          ruleCols = w;
        }
      }
    }
    if (ruleCols > 0) return ruleCols;
  }
  return est;
}

/**
 * Resolves the known column count from `terminals()` for the coordinator terminal (or active pane
 * when the surface is legacy), usable in both exact and fallback placement modes. Returns
 * `{ cols, terminal, tabPaneCount }` where `cols` is null if no matching terminal reports `cols`.
 */
export function resolveKnownTerminalCols({ spaces = [], panes = [], terminals = [], shown = [], machine = null } = {}) {
  const spaceList = Array.isArray(spaces) ? spaces : [];
  const paneList = Array.isArray(panes) ? panes : [];
  const termList = Array.isArray(terminals) ? terminals : [];
  const shownList = Array.isArray(shown) ? shown : [];

  const activeSpace = spaceList.find((s) => s && s.active) ?? null;
  const activeTab = activeSpace?.tabs?.find((t) => t && t.active) ?? null;
  const tabPanes = activeTab ? paneList.filter((p) => p && p.tab === activeTab.id) : [];

  const byAddr = new Map();
  for (const t of termList) {
    if (t && typeof t.address === "string" && t.address !== "") byAddr.set(t.address, t);
  }

  const shownAddresses = shownList.map((s) => surfaceTerminal(s?.id, machine)).filter((a) => a !== null);

  // 1. Prefer a shown coordinator terminal currently visible in the active tab.
  for (const pane of tabPanes) {
    if (typeof pane.terminal !== "string" || !shownAddresses.includes(pane.terminal)) continue;
    const entry = byAddr.get(pane.terminal);
    if (positiveNum(entry?.cols) > 0) {
      return { cols: entry.cols, terminal: entry.address, tabPaneCount: tabPanes.length };
    }
  }

  // 2. Otherwise use a shown coordinator terminal's reported column count (e.g. another tab).
  for (const addr of shownAddresses) {
    const entry = byAddr.get(addr);
    if (positiveNum(entry?.cols) > 0) {
      return { cols: entry.cols, terminal: entry.address, tabPaneCount: tabPanes.length };
    }
  }

  // 3. For a legacy surface without a terminal ID, use the focused or lone active-tab terminal.
  if (shownAddresses.length === 0 && tabPanes.length > 0) {
    const focused = tabPanes.find((p) => p.focused && typeof p.terminal === "string") ?? tabPanes[0];
    const entry = focused?.terminal ? byAddr.get(focused.terminal) : null;
    if (positiveNum(entry?.cols) > 0) {
      return { cols: entry.cols, terminal: entry.address, tabPaneCount: tabPanes.length };
    }
  }

  return { cols: null, terminal: null, tabPaneCount: tabPanes.length };
}

/**
 * Selects the single target terminal of the active tab when exact alignment may apply, or gives
 * the fallback reason (`no_active_tab`, `pane_count:<n>`, `mod_pane`, `unknown_surface_terminal`,
 * `different_terminal`, `scrolled_up:<n>`).
 *
 * When `pane.scroll` is null or absent (for example an alternate-screen TUI such as Claude Code's
 * fullscreen mode, or a remote pane without scroll metrics), Ghostty has no scrollback offset and
 * `hc read <address> --json` returns the exact live screen, so exact alignment proceeds.
 */
export function inspectActivePane({ spaces = [], panes = [], terminals = [], shown = [], machine = null } = {}) {
  const spaceList = Array.isArray(spaces) ? spaces : [];
  const paneList = Array.isArray(panes) ? panes : [];
  const termList = Array.isArray(terminals) ? terminals : [];

  const activeSpace = spaceList.find((s) => s && s.active) ?? null;
  const activeTab = activeSpace?.tabs?.find((t) => t && t.active) ?? null;
  if (!activeTab) return { ok: false, reason: "no_active_tab", pane: null, terminal: null, termEntry: null, tabPaneCount: 0 };

  const tabPanes = paneList.filter((p) => p && p.tab === activeTab.id);
  if (tabPanes.length !== 1) {
    return { ok: false, reason: `pane_count:${tabPanes.length}`, pane: null, terminal: null, termEntry: null, tabPaneCount: tabPanes.length };
  }

  const pane = tabPanes[0];
  if (typeof pane.terminal !== "string" || pane.terminal === "") {
    return { ok: false, reason: "mod_pane", pane, terminal: null, termEntry: null, tabPaneCount: 1 };
  }

  // Shown surfaces must identify the coordinator terminal matching this lone pane.
  if (Array.isArray(shown) && shown.length > 0) {
    const addresses = shown.map((s) => surfaceTerminal(s?.id, machine)).filter((a) => a !== null);
    if (addresses.length === 0) {
      return { ok: false, reason: "unknown_surface_terminal", pane, terminal: pane.terminal, termEntry: null, tabPaneCount: 1 };
    }
    if (!addresses.includes(pane.terminal)) {
      return { ok: false, reason: "different_terminal", pane, terminal: pane.terminal, termEntry: null, tabPaneCount: 1 };
    }
  }

  // Only fall back for scroll when Ghostty reports a non-zero history offset (from_bottom > 0)
  // or a malformed scroll object. Null/missing scroll (alternate screen / remote pane) proceeds.
  // Keep the scroll offset out of `reason` so scrolling through history does not rewrite
  // `shared("owner-rail.place")` on every line.
  if (pane.scroll !== null && pane.scroll !== undefined) {
    if (typeof pane.scroll !== "object" || typeof pane.scroll.from_bottom !== "number" || !Number.isFinite(pane.scroll.from_bottom)) {
      return { ok: false, reason: "scrolled_up", pane, terminal: pane.terminal, termEntry: null, tabPaneCount: 1 };
    }
    if (pane.scroll.from_bottom > 0) {
      return {
        ok: false,
        reason: "scrolled_up",
        pane,
        terminal: pane.terminal,
        termEntry: null,
        tabPaneCount: 1,
      };
    }
  }

  const termEntry = termList.find((t) => t && t.address === pane.terminal) ?? null;
  return { ok: true, reason: null, pane, terminal: pane.terminal, termEntry, tabPaneCount: 1 };
}

/**
 * Pure placement calculator for `place: "right"` (real block inside the right rail column).
 * Computes `blockHeightPx` (designed px for `layout.resize`), `cardHeightPx`, `topSpacerPx`,
 * logical `rect`, `reservedAbovePx`, `maxCardHeightPx`, `siblingResizes`, `hideSiblings`,
 * `showSiblings`, `mode` (`"exact"` | `"fallback"`), `reason`, `knownCols` (exact `cols` from
 * `terminals()` or null), and `nextItems`.
 */
export function computePlacement({
  layoutTree = null,
  viewport = null,
  settings = null,
  titlebarPx = 0,
  spaces = [],
  panes = [],
  terminals = [],
  shown = [],
  machine = null,
  screenText = null,
  blockId = DEFAULT_BLOCK_NODE,
  rightId = DEFAULT_RIGHT_NODE,
  mainId = DEFAULT_MAIN_NODE,
  fallbackHeightPx = FALLBACK_HEIGHT_PX,
  minHeightPx = MIN_CARD_HEIGHT_PX,
  siblingState = null,
  hairline = undefined,
  measuredTopPx = null,
  measuredTop = null,
  hasClosedLine = false,
  hasPendingBanner = false,
  pendingStale = false,
  surfacesError = null,
} = {}) {
  const z = positiveNum(settings?.zoom) || 1;
  const vw = positiveNum(viewport?.width);
  const vh = positiveNum(viewport?.height);
  const themeName = typeof settings?.theme === "string" && settings.theme
    ? settings.theme
    : (typeof layoutTree?.theme === "string" ? layoutTree.theme : "");
  const resolvedHairline = typeof hairline === "boolean" ? hairline : /-hairline$/.test(themeName);
  const bounds = computeLayoutBounds(layoutTree, vw, vh, z, titlebarPx);
  const mainBounds = bounds.get(mainId) ?? null;
  const termInner = mainBounds ? terminalInnerGeometry(mainBounds, settings, z) : null;
  const rightNode = findLayoutNode(layoutTree, rightId);
  const rightBounds = bounds.get(rightId) ?? null;
  const displayBounds = bounds.get(blockId) ?? null;
  const parentInfo = findParentColumn(layoutTree, blockId);
  const inRightRail = Boolean(rightNode && parentInfo && isDescendantNode(rightNode, blockId));
  const displayPathVisible = Boolean(inRightRail && isPathVisible(rightNode, blockId));
  const hasDisplayBounds = Boolean(displayBounds && displayBounds.w > 0);
  const parentBounds = inRightRail && displayPathVisible && hasDisplayBounds
    ? (parentInfo.parent.id ? (bounds.get(parentInfo.parent.id) ?? null) : rightBounds)
    : null;
  const knownColInfo = resolveKnownTerminalCols({ spaces, panes, terminals, shown, machine });

  const baseEmpty = (reason, extra = {}) => ({
    mode: "fallback",
    reason,
    inRightRail,
    blockHeightPx: 0,
    cardHeightPx: 0,
    topSpacerPx: 0,
    rect: null,
    rightBounds,
    parentBounds,
    mainBounds,
    reservedAbovePx: 0,
    maxCardHeightPx: 0,
    siblingResizes: [],
    hideSiblings: [],
    showSiblings: [],
    nextVisualRow: -1,
    targetVisualRow: -1,
    targetRowLabel: null,
    targetRowMidY: null,
    cardTextOffsetPx: null,
    screenRows: extra.screenRows ?? null,
    cols: extra.cols ?? knownColInfo.cols ?? null,
    knownCols: extra.knownCols ?? knownColInfo.cols ?? null,
    tabPaneCount: extra.tabPaneCount ?? knownColInfo.tabPaneCount,
    nextItems: extra.nextItems ?? [],
    termInner,
    targetTerminal: extra.targetTerminal ?? knownColInfo.terminal ?? null,
  });

  if (!inRightRail) {
    return baseEmpty(!rightNode ? "no_right_bounds" : "block_not_in_right");
  }
  if (!displayPathVisible) {
    return baseEmpty("right_display_hidden");
  }
  if (!rightBounds || !parentBounds || !hasDisplayBounds) {
    return baseEmpty("no_right_bounds");
  }

  const padY = (Array.isArray(parentInfo.parent.padding)
    ? positiveNum(parentInfo.parent.padding[0])
    : positiveNum(parentInfo.parent.padding)) * z;
  const parentInnerTop = parentBounds.iy + padY;
  const parentInnerH = Math.max(0, parentBounds.ih - 2 * padY);
  const parentInnerBottom = parentInnerTop + parentInnerH;
  const parentInnerDesignedH = parentInnerH / z;

  const finalize = (mode, reason, desiredDesignedH, extra = {}) => {
    const plan = computeSiblingPlan(
      parentInfo.parent,
      blockId,
      parentInnerDesignedH,
      desiredDesignedH,
      { minHeightPx, siblingState },
    );
    const cardHLogical = Math.round(plan.cardHeightPx * z);
    const cardTopY = Math.round(parentInnerBottom - cardHLogical);
    return {
      mode,
      reason,
      inRightRail: true,
      blockHeightPx: plan.blockHeightPx,
      cardHeightPx: plan.cardHeightPx,
      topSpacerPx: plan.topSpacerPx,
      rect: {
        x: Math.round(parentBounds.x),
        y: cardTopY,
        w: Math.round(parentBounds.w),
        h: cardHLogical,
      },
      rightBounds,
      parentBounds,
      mainBounds,
      reservedAbovePx: plan.reservedAbovePx,
      maxCardHeightPx: plan.maxCardHeightPx,
      siblingResizes: plan.siblingResizes,
      hideSiblings: plan.hideSiblings,
      showSiblings: plan.showSiblings,
      nextVisualRow: extra.nextVisualRow ?? -1,
      targetVisualRow: extra.targetVisualRow ?? -1,
      targetRowLabel: extra.targetRowLabel ?? null,
      targetRowMidY: extra.targetRowMidY ?? null,
      cardTextOffsetPx: extra.cardTextOffsetPx ?? null,
      screenRows: extra.screenRows ?? null,
      cols: extra.cols ?? knownColInfo.cols ?? null,
      knownCols: extra.knownCols ?? knownColInfo.cols ?? null,
      tabPaneCount: extra.tabPaneCount ?? knownColInfo.tabPaneCount,
      nextItems: extra.nextItems ?? [],
      termInner,
      targetTerminal: extra.targetTerminal ?? knownColInfo.terminal ?? null,
    };
  };

  if (!mainBounds || !termInner) {
    return finalize("fallback", "no_main_bounds", fallbackHeightPx);
  }

  const active = inspectActivePane({ spaces, panes, terminals, shown, machine });
  if (!active.ok) {
    return finalize("fallback", active.reason, fallbackHeightPx, {
      targetTerminal: active.terminal ?? knownColInfo.terminal,
      tabPaneCount: active.tabPaneCount,
    });
  }

  const knownCols = positiveNum(active.termEntry?.cols) || knownColInfo.cols || null;
  const screenRows = positiveNum(active.pane.scroll?.len) || positiveNum(active.termEntry?.rows);

  if (typeof screenText !== "string") {
    const wrapCols = knownCols || estimateTerminalCols(termInner.gridW, settings, z);
    return finalize("fallback", "no_screen_text", fallbackHeightPx, {
      targetTerminal: active.terminal,
      screenRows: screenRows || null,
      cols: wrapCols,
      knownCols,
      tabPaneCount: 1,
    });
  }

  const lines = screenLines(screenText);
  const wrapCols = knownCols || estimateTerminalCols(termInner.gridW, settings, z, lines);
  const nextLineIdx = findNextHeadingLine(lines, wrapCols);
  if (nextLineIdx < 0) {
    return finalize("fallback", "no_next_heading", fallbackHeightPx, {
      targetTerminal: active.terminal,
      screenRows: screenRows || null,
      cols: wrapCols,
      knownCols,
      tabPaneCount: 1,
    });
  }

  const effectiveRows = screenRows || lines.length;
  let rowsAbove = 0;
  for (let i = 0; i < nextLineIdx; i += 1) rowsAbove += wrappedTerminalRows(lines[i], wrapCols);
  let rowsFromNext = 0;
  for (let i = nextLineIdx; i < lines.length; i += 1) rowsFromNext += wrappedTerminalRows(lines[i], wrapCols);
  const totalVisual = rowsAbove + rowsFromNext;
  const scrolledOff = Math.max(0, totalVisual - effectiveRows);
  const nextVisualRow = rowsAbove - scrolledOff;
  const nextItems = parseNextItemsFromScreen(lines, nextLineIdx, wrapCols);

  const firstRowLabel = firstOpenRowLabel(shown);
  const targetItem = (firstRowLabel ? nextItems.find((item) => item.label === firstRowLabel) : null)
    ?? nextItems[0]
    ?? null;
  let targetVisualRow = nextVisualRow;
  if (targetItem && typeof targetItem.lineIdx === "number" && targetItem.lineIdx >= nextLineIdx) {
    let rowsToTarget = rowsAbove;
    for (let i = nextLineIdx; i < targetItem.lineIdx; i += 1) {
      rowsToTarget += wrappedTerminalRows(lines[i], wrapCols);
    }
    targetVisualRow = rowsToTarget - scrolledOff;
  }

  if (
    nextVisualRow < 0
    || nextVisualRow >= effectiveRows
    || targetVisualRow < 0
    || targetVisualRow >= effectiveRows
  ) {
    return finalize("fallback", "next_off_screen", fallbackHeightPx, {
      targetTerminal: active.terminal,
      screenRows: effectiveRows,
      cols: wrapCols,
      knownCols,
      nextItems,
      tabPaneCount: 1,
    });
  }

  // Exact cell height is bounded in (gridH / (rows + 1), gridH / rows]; midpoint guarantees
  // <= 0.25 * cellH error across any font, zoom, and terminal_line_height (src/terminal.rs:2114).
  const cellH = (termInner.gridH / (effectiveRows + 1) + termInner.gridH / effectiveRows) / 2;
  const spare = Math.max(0, termInner.gridH - effectiveRows * cellH);
  const gridOriginY = termInner.innerTop + termInner.padY + Math.floor(spare / 2);
  const targetRowMidY = gridOriginY + targetVisualRow * cellH + cellH / 2;

  const expectedTopWidth = Math.max(0, parentBounds.iw - 2);
  let effectiveMeasuredTopPx = null;
  if (typeof measuredTopPx === "number" && Number.isFinite(measuredTopPx) && measuredTopPx >= 0) {
    effectiveMeasuredTopPx = measuredTopPx;
  } else if (
    measuredTop
    && typeof measuredTop.height === "number" && Number.isFinite(measuredTop.height) && measuredTop.height >= 0
    && typeof measuredTop.width === "number" && Number.isFinite(measuredTop.width) && measuredTop.width > 0
    && Math.abs(measuredTop.width - expectedTopWidth) <= 16
  ) {
    effectiveMeasuredTopPx = measuredTop.height;
  }

  const cardTextOffsetPx = computeFirstCardOffset({
    shown,
    hairline: resolvedHairline,
    zoom: z,
    railWidthDesigned: parentBounds.iw / z,
    measuredTopPx: effectiveMeasuredTopPx,
    hasClosedLine,
    hasPendingBanner,
    pendingStale,
    surfacesError,
  });

  // Place the card block top so the vertical middle of the first card row's text line aligns with
  // the vertical middle of the matching terminal row (clamped inside the rail below sibling panels).
  const rawY = targetRowMidY - cardTextOffsetPx;
  const desiredDesignedH = Math.round((parentInnerBottom - rawY) / z);

  return finalize("exact", null, desiredDesignedH, {
    targetTerminal: active.terminal,
    nextVisualRow,
    targetVisualRow,
    targetRowLabel: targetItem?.label ?? null,
    targetRowMidY: Math.round(targetRowMidY * 10) / 10,
    cardTextOffsetPx: Math.round(cardTextOffsetPx * 10) / 10,
    screenRows: effectiveRows,
    cols: wrapCols,
    knownCols,
    nextItems,
    tabPaneCount: 1,
  });
}

/**
 * Computes the widest right-rail width (designed px) allowed while keeping every Next item at most
 * `maxRows` (default 2) terminal lines.
 *
 * - Applies in both `exact` and `fallback` placement modes whenever cards show.
 * - Requires a known terminal column count (`cols > 0` from `terminals()`); if unknown, returns
 *   `baseRightPx` without widening.
 * - Uses screen `nextItems` when known and `surfaceRowTexts` when screen text is unavailable (or
 *   for rows not matched on screen).
 * - Never widens above `Math.min(rightMaxPx, baseRightPx > targetWidePx ? baseRightPx + wideStepPx : targetWidePx, ceilingCapPx)`.
 * - Never shrinks the terminal column below `minTerminalPx` (designed px).
 * - When any Next item already takes more than `maxRows` lines at `baseRightPx`, returns `baseRightPx`.
 * - Always computes relative to `baseRightPx` (adding back `(currentRightPx - baseRightPx) * zoom`
 *   to `currentGridW`) so widening does not oscillate on subsequent polls.
 */
export function computeSafeRightWidth({
  baseRightPx,
  currentRightPx = baseRightPx,
  rightMaxPx = 900,
  targetWidePx = TARGET_WIDE_RIGHT_PX,
  wideStepPx = WIDE_RIGHT_STEP_PX,
  ceilingCapPx = null,
  minTerminalPx = MIN_TERMINAL_WIDTH_PX,
  zoom = 1,
  mainBounds = null,
  termInner = null,
  cols = null,
  tabPaneCount = 1,
  nextItems = [],
  surfaceRowTexts = [],
  maxRows = MAX_NEXT_ITEM_ROWS,
} = {}) {
  const base = Math.round(positiveNum(baseRightPx));
  if (base <= 0) return 0;
  if (!mainBounds || !termInner || !positiveNum(cols)) return base;

  const z = positiveNum(zoom) || 1;
  const curRight = positiveNum(currentRightPx) || base;
  const targetWide = positiveNum(targetWidePx) || TARGET_WIDE_RIGHT_PX;
  const step = positiveNum(wideStepPx) || WIDE_RIGHT_STEP_PX;
  const desiredTarget = base > targetWide ? base + step : targetWide;
  let ceiling = Math.min(
    positiveNum(rightMaxPx) || 900,
    desiredTarget,
  );
  if (positiveNum(ceilingCapPx) > 0) {
    ceiling = Math.min(ceiling, Math.max(base, Math.floor(ceilingCapPx)));
  }
  if (ceiling <= base) return base;

  // Derive conservative upper-bound cell width from current inner grid width and live cols:
  // since cols = floor(gridW / cellW_true), cellW_true <= gridW / cols, so floor(candGridW / cellW)
  // never overestimates the terminal's column count after widening.
  const currentGridW = positiveNum(termInner.gridW);
  if (currentGridW <= 0) return base;
  const cellW = currentGridW / cols;
  if (cellW <= 0) return base;

  // Reconstruct terminal widths at `baseRightPx` so widening is idempotent across polls.
  const deltaPx = (curRight - base) * z;
  const baseMainW = mainBounds.w + deltaPx;
  const baseGridW = currentGridW + deltaPx;
  const multiPaneMargin = tabPaneCount > 1 ? 1 : 0;
  const baseCols = Math.max(2, Math.floor(baseGridW / cellW));

  // Combine screen Next items (which include exact prefixes and Agent rows) with any surface row
  // whose `[X]` tag wasn't matched on screen (or all surface rows when screen text is unknown).
  const checkItems = [];
  const seenLabels = new Set();
  let observedOverWhileWidened = false;
  for (const item of nextItems) {
    if (!item || typeof item.joinedText !== "string") continue;
    if (item.label) seenLabels.add(item.label);
    if (Math.round(curRight) > base && item.currentVisualLines > maxRows) {
      observedOverWhileWidened = true;
    }
    checkItems.push({
      text: item.joinedText,
      contIndent: item.contIndent || 0,
      observedAtBase: Math.round(curRight) === base ? item.currentVisualLines : null,
    });
  }
  for (const text of surfaceRowTexts) {
    const m = /^(\[[A-Za-z0-9]+\])\s+(.*)$/.exec(text);
    if (m && seenLabels.has(m[1])) continue;
    // Producer surface texts omit `- ` and `Owner decides: `; include conservative prefix without doubling.
    const full = m
      ? (/^Owner decides:/i.test(m[2]) ? `  - ${m[1]} ${m[2]}` : `  - ${m[1]} Owner decides: ${m[2]}`)
      : `  - ${text}`;
    checkItems.push({ text: full, contIndent: 4, observedAtBase: null });
  }
  if (checkItems.length === 0) return base;

  // If any Next row already takes > maxRows at the baseline width, do not widen at all.
  for (const item of checkItems) {
    if (item.observedAtBase !== null && item.observedAtBase > maxRows) return base;
    if (estimateWrappedLines(item.text, baseCols, item.contIndent) > maxRows) return base;
  }

  const fitsAt = (candRightPx) => {
    const extraPx = (candRightPx - base) * z;
    const candMainDesigned = (baseMainW - extraPx) / z;
    if (candMainDesigned < minTerminalPx) return false;
    const candGridW = baseGridW - extraPx;
    if (candGridW <= 0) return false;
    const candCols = Math.floor(candGridW / cellW) - multiPaneMargin;
    if (candCols < 2) return false;
    for (const item of checkItems) {
      if (estimateWrappedLines(item.text, candCols, item.contIndent) > maxRows) return false;
    }
    return true;
  };

  // Binary search the widest integer right-rail width in [base, floor(ceiling)].
  let lo = base;
  let hi = Math.floor(ceiling);
  if (observedOverWhileWidened) {
    hi = Math.max(base, Math.min(hi, Math.round(curRight) - Math.max(1, Math.ceil(cellW / z))));
  }
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fitsAt(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function isStrictFinitePos(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function isStrictFiniteNonNeg(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function isOptionalBool(v) {
  return v === undefined || typeof v === "boolean";
}

function isOptionalNonEmptyString(v) {
  return v === undefined || v === null || (typeof v === "string" && v !== "");
}

/**
 * Pure controller for temporarily widening the right rail while cards show and restoring its
 * baseline width when cards close (including after a hot reload or layout switch).
 * Validates record types and direction (`basePx < appliedPx` for mod-widened records) and drops
 * malformed records with no layout command. Never runs restore commands on a different layout.
 */
export class RightWidthManager {
  constructor({ readSaved = () => null, writeSaved = () => {}, run = () => {}, getCurrentLayout = null } = {}) {
    this.readSaved = readSaved;
    this.writeSaved = writeSaved;
    this.run = run;
    this.getCurrentLayout = typeof getCurrentLayout === "function" ? getCurrentLayout : null;
  }

  matchesActiveLayout(layoutName, currentLayout = undefined) {
    const active = currentLayout !== undefined ? currentLayout : this.getCurrentLayout?.();
    return !active || active === layoutName;
  }

  loadAll() {
    const raw = this.readSaved();
    if (!isPlainObject(raw)) return {};
    return { ...raw };
  }

  savedFor(layoutName) {
    if (typeof layoutName !== "string" || layoutName === "") return null;
    const all = this.loadAll();
    if (!Object.hasOwn(all, layoutName)) return null;
    const entry = all[layoutName];
    const invalid = () => {
      this.saveFor(layoutName, null);
      return null;
    };
    if (!isPlainObject(entry)) return invalid();
    if (typeof entry.rightId !== "string" || !entry.rightId) return invalid();
    if (!isStrictFinitePos(entry.basePx) || !isStrictFinitePos(entry.appliedPx)) return invalid();
    if (entry.prevPx !== undefined && entry.prevPx !== null && !isStrictFinitePos(entry.prevPx)) return invalid();
    if (!isOptionalBool(entry.confirmed) || !isOptionalBool(entry.manualOverride)) return invalid();

    const basePx = Math.round(entry.basePx);
    const appliedPx = Math.round(entry.appliedPx);
    const manualOverride = entry.manualOverride === true;
    // Direction check: a mod-widened record must have basePx strictly below appliedPx;
    // an owner manual override locks basePx === appliedPx and never resizes on restore.
    if (manualOverride) {
      if (basePx !== appliedPx) return invalid();
    } else if (!(basePx < appliedPx)) {
      return invalid();
    }

    return {
      rightId: entry.rightId,
      basePx,
      appliedPx,
      prevPx: entry.prevPx !== undefined && entry.prevPx !== null ? Math.round(entry.prevPx) : null,
      confirmed: entry.confirmed === undefined ? true : entry.confirmed,
      manualOverride,
    };
  }

  hasSaved(layoutName) {
    return this.savedFor(layoutName) !== null;
  }

  saveFor(layoutName, entry) {
    if (typeof layoutName !== "string" || layoutName === "") return;
    const all = this.loadAll();
    if (entry === null) {
      if (!Object.hasOwn(all, layoutName)) return;
      delete all[layoutName];
    } else {
      all[layoutName] = entry;
    }
    this.writeSaved(all);
  }

  /**
   * Reconciles the persisted state against the currently observed `right` width:
   * - If `cur === saved.appliedPx`, marks the resize confirmed.
   * - If `!saved.confirmed && cur === saved.prevPx`, our resize has not landed yet.
   * - Otherwise the owner dragged `right` by hand while cards were showing: record `cur` as the
   *   new `basePx` (the width to restore on close) and lock `manualOverride` until cards close.
   */
  observe(layoutName, rightId, currentRightPx, { currentLayout = undefined } = {}) {
    const cur = Math.round(positiveNum(currentRightPx));
    if (!this.matchesActiveLayout(layoutName, currentLayout)) {
      return { saved: null, basePx: cur, manualOverride: false };
    }
    const saved = this.savedFor(layoutName);
    if (!saved || saved.rightId !== rightId) {
      return { saved: null, basePx: cur, manualOverride: false };
    }
    if (cur <= 0) {
      return { saved, basePx: saved.basePx, manualOverride: saved.manualOverride };
    }
    if (cur === saved.appliedPx) {
      if (!saved.confirmed || saved.prevPx !== cur) {
        const updated = { ...saved, prevPx: cur, confirmed: true };
        this.saveFor(layoutName, updated);
        return { saved: updated, basePx: updated.basePx, manualOverride: updated.manualOverride };
      }
      return { saved, basePx: saved.basePx, manualOverride: saved.manualOverride };
    }
    if (!saved.confirmed && saved.prevPx !== null && cur === saved.prevPx) {
      return { saved, basePx: saved.basePx, manualOverride: saved.manualOverride };
    }
    // Owner changed the right-rail width by hand while cards were open.
    const overridden = {
      rightId,
      basePx: cur,
      appliedPx: cur,
      prevPx: cur,
      confirmed: true,
      manualOverride: true,
    };
    this.saveFor(layoutName, overridden);
    return { saved: overridden, basePx: cur, manualOverride: true };
  }

  /**
   * Returns the true baseline width (designed px) for `layoutName`/`rightId`: the persisted
   * baseline (or manual override) while cards are open (also across a reload), else `currentRightPx`.
   */
  baselinePx(layoutName, rightId, currentRightPx) {
    return this.observe(layoutName, rightId, currentRightPx).basePx;
  }

  /**
   * Applies widening when `active` is true and `targetPx > basePx` (unless the owner resized by
   * hand or `right` has no pixel size), or restores `basePx` when `active` is false.
   * When `layoutTree` is supplied (or `pixelSized === false`), a weighted / non-pixel `right` node
   * is never widened and never overwritten with pixels on close.
   * Never mutates a different layout's tree or discards a record when the active layout differs.
   * Returns `{ resized, widthPx, basePx }`.
   */
  apply({
    layoutName,
    rightId = DEFAULT_RIGHT_NODE,
    layoutTree = null,
    pixelSized = undefined,
    currentRightPx,
    targetPx = currentRightPx,
    active = false,
    runFn = null,
    currentLayout = undefined,
  } = {}) {
    if (typeof layoutName !== "string" || layoutName === "" || typeof rightId !== "string" || rightId === "") {
      return { resized: false, widthPx: null, basePx: null };
    }
    if (!this.matchesActiveLayout(layoutName, currentLayout)) {
      return { resized: false, widthPx: null, basePx: null };
    }
    const exec = typeof runFn === "function" ? runFn : this.run;

    let isPixelNode = pixelSized;
    let resolvedPx = currentRightPx;
    if (layoutTree) {
      const node = findLayoutNode(layoutTree, rightId);
      const hasPx = Boolean(node && typeof node.size?.px === "number" && Number.isFinite(node.size.px) && node.size.px > 0);
      if (isPixelNode === undefined) isPixelNode = hasPx;
      if (resolvedPx === undefined) resolvedPx = hasPx && !node.hidden ? node.size.px : 0;
    }
    const cur = Math.round(positiveNum(resolvedPx));
    if (isPixelNode === false) {
      if (!active && this.savedFor(layoutName)) {
        this.saveFor(layoutName, null);
      }
      return { resized: false, widthPx: null, basePx: null };
    }

    if (!active) {
      const obs = this.observe(layoutName, rightId, cur, { currentLayout });
      if (!obs.saved) {
        return { resized: false, widthPx: cur || null, basePx: cur || null };
      }
      const restorePx = obs.basePx;
      const inFlightWiden = !obs.saved.confirmed && obs.saved.appliedPx > restorePx;
      const manualOverride = obs.saved.manualOverride;
      const appliedPx = obs.saved.appliedPx;
      this.saveFor(layoutName, null);
      if (!manualOverride && restorePx > 0 && restorePx < appliedPx && ((cur > 0 && cur !== restorePx) || inFlightWiden)) {
        exec("layout.resize", { id: rightId, px: restorePx });
        return { resized: true, widthPx: restorePx, basePx: restorePx };
      }
      return { resized: false, widthPx: restorePx, basePx: restorePx };
    }

    const obs = this.observe(layoutName, rightId, cur, { currentLayout });
    if (obs.manualOverride) {
      return { resized: false, widthPx: obs.basePx, basePx: obs.basePx };
    }

    const base = obs.saved ? obs.basePx : cur;
    if (base <= 0) return { resized: false, widthPx: null, basePx: null };

    const desired = Math.max(base, Math.round(positiveNum(targetPx) || base));
    if (desired > base) {
      if (cur !== desired) {
        this.saveFor(layoutName, {
          rightId,
          basePx: base,
          appliedPx: desired,
          prevPx: cur > 0 ? cur : base,
          confirmed: false,
          manualOverride: false,
        });
        exec("layout.resize", { id: rightId, px: desired });
        return { resized: true, widthPx: desired, basePx: base };
      }
      if (!obs.saved || obs.saved.basePx !== base || obs.saved.appliedPx !== desired || !obs.saved.confirmed) {
        this.saveFor(layoutName, {
          rightId,
          basePx: base,
          appliedPx: desired,
          prevPx: desired,
          confirmed: true,
          manualOverride: false,
        });
      }
      return { resized: false, widthPx: desired, basePx: base };
    }

    // desired <= base: restore to base if widened earlier, and clear the widen record.
    if (obs.saved && !obs.saved.manualOverride) {
      const inFlight = !obs.saved.confirmed && obs.saved.appliedPx > base;
      this.saveFor(layoutName, null);
      if ((cur > 0 && cur !== base) || inFlight) {
        exec("layout.resize", { id: rightId, px: base });
        return { resized: true, widthPx: base, basePx: base };
      }
    }
    return { resized: false, widthPx: base, basePx: base };
  }
}

/**
 * Pure controller for temporarily lowering fixed-px right-rail sibling panels (and hiding siblings
 * only in ultra-short rails where headers alone exhaust usable card room) while cards show, and
 * restoring each panel's original size/visibility on close (including across a hot reload or layout
 * switch). Respects manual drags, preserves the original pre-card unfold size in `rail.folded` when
 * the owner folds a lowered panel, validates record types/direction, and drops bad records without
 * running layout commands.
 */
export class SiblingLayoutManager {
  constructor({
    readSaved = () => null,
    writeSaved = () => {},
    readFolded = () => null,
    writeFolded = () => {},
    run = () => {},
    getCurrentLayout = null,
    rightId = DEFAULT_RIGHT_NODE,
  } = {}) {
    this.readSaved = readSaved;
    this.writeSaved = writeSaved;
    this.readFolded = readFolded;
    this.writeFolded = writeFolded;
    this.run = run;
    this.getCurrentLayout = typeof getCurrentLayout === "function" ? getCurrentLayout : null;
    this.rightId = typeof rightId === "string" && rightId !== "" ? rightId : DEFAULT_RIGHT_NODE;
  }

  matchesActiveLayout(layoutName, currentLayout = undefined) {
    const active = currentLayout !== undefined ? currentLayout : this.getCurrentLayout?.();
    return !active || active === layoutName;
  }

  loadAll() {
    const raw = this.readSaved();
    if (!isPlainObject(raw)) return {};
    return { ...raw };
  }

  savedMapFor(layoutName) {
    if (typeof layoutName !== "string" || layoutName === "") return {};
    const all = this.loadAll();
    if (!Object.hasOwn(all, layoutName)) return {};
    const entry = all[layoutName];
    if (!isPlainObject(entry)) {
      this.saveMapFor(layoutName, null);
      return {};
    }
    const out = {};
    let droppedAny = false;
    for (const [id, rec] of Object.entries(entry)) {
      if (!id || !isPlainObject(rec)) {
        droppedAny = true;
        continue;
      }
      if (
        !isOptionalBool(rec.confirmed)
        || !isOptionalBool(rec.manualOverride)
        || !isOptionalBool(rec.foldedByOwner)
        || !isOptionalBool(rec.hiddenByMod)
        || !isOptionalBool(rec.hideConfirmed)
        || !isOptionalBool(rec.manualVisibilityOverride)
      ) {
        droppedAny = true;
        continue;
      }
      if (rec.prevPx !== undefined && rec.prevPx !== null && !isStrictFinitePos(rec.prevPx)) {
        droppedAny = true;
        continue;
      }
      const hasBase = rec.basePx !== undefined;
      const hasApplied = rec.appliedPx !== undefined;
      if (hasBase && !isStrictFiniteNonNeg(rec.basePx)) {
        droppedAny = true;
        continue;
      }
      if (hasApplied && !isStrictFiniteNonNeg(rec.appliedPx)) {
        droppedAny = true;
        continue;
      }
      const basePx = hasBase ? Math.round(rec.basePx) : 0;
      const appliedPx = hasApplied ? Math.round(rec.appliedPx) : 0;
      const manualOverride = rec.manualOverride === true;
      const foldedByOwner = rec.foldedByOwner === true;
      const hiddenByMod = rec.hiddenByMod === true;
      const manualVisibilityOverride = rec.manualVisibilityOverride === true;

      if (basePx > 0) {
        if (!hasApplied || appliedPx <= 0) {
          droppedAny = true;
          continue;
        }
        // Direction check: a mod-lowered sibling record must have basePx strictly above appliedPx;
        // a manual override keeps basePx === appliedPx and never resizes on restore.
        if (manualOverride) {
          if (basePx !== appliedPx) {
            droppedAny = true;
            continue;
          }
        } else if (!(basePx > appliedPx)) {
          droppedAny = true;
          continue;
        }
      } else {
        if (appliedPx !== 0 || foldedByOwner) {
          droppedAny = true;
          continue;
        }
        if (!hiddenByMod && !manualVisibilityOverride && !manualOverride) {
          droppedAny = true;
          continue;
        }
      }

      out[id] = {
        basePx,
        appliedPx,
        prevPx: rec.prevPx !== undefined && rec.prevPx !== null ? Math.round(rec.prevPx) : null,
        confirmed: rec.confirmed === undefined ? true : rec.confirmed,
        manualOverride,
        foldedByOwner,
        hiddenByMod,
        hideConfirmed: rec.hideConfirmed === true,
        manualVisibilityOverride,
      };
    }
    if (droppedAny) {
      this.saveMapFor(layoutName, Object.keys(out).length > 0 ? out : null);
    }
    return out;
  }

  hasSaved(layoutName) {
    return Object.keys(this.savedMapFor(layoutName)).length > 0;
  }

  saveMapFor(layoutName, map) {
    if (typeof layoutName !== "string" || layoutName === "") return;
    const all = this.loadAll();
    const keys = isPlainObject(map) ? Object.keys(map) : [];
    if (keys.length === 0) {
      if (!Object.hasOwn(all, layoutName)) return;
      delete all[layoutName];
    } else {
      all[layoutName] = map;
    }
    this.writeSaved(all);
  }

  repairFoldedSize(id, rec, foldHead) {
    const raw = this.readFolded();
    if (!isPlainObject(raw)) return false;
    const savedFold = raw[id];
    if (!isPlainObject(savedFold) || !isStrictFinitePos(savedFold.px)) return false;
    const foldPx = Math.round(savedFold.px);
    if (foldPx === rec.basePx) return true;
    const matchesBorrowed = foldPx === rec.appliedPx
      || (!rec.confirmed && rec.prevPx !== null && foldPx === rec.prevPx)
      || (foldPx > foldHead && foldPx < rec.basePx);
    if (matchesBorrowed) {
      this.writeFolded({ ...raw, [id]: { px: rec.basePx } });
      return true;
    }
    return false;
  }

  observe(layoutName, layoutTree, { currentLayout = undefined } = {}) {
    if (!this.matchesActiveLayout(layoutName, currentLayout)) return {};
    const map = this.savedMapFor(layoutName);
    if (!layoutTree || Object.keys(map).length === 0) return map;
    let dirty = false;
    for (const [id, rec] of Object.entries(map)) {
      const node = findLayoutNode(layoutTree, id);
      if (!node) continue;
      if (rec.hiddenByMod) {
        if (node.hidden) {
          if (!rec.hideConfirmed) {
            rec.hideConfirmed = true;
            dirty = true;
          }
        } else if (rec.hideConfirmed) {
          // Owner manually showed a sibling that the mod had temporarily hidden.
          rec.hiddenByMod = false;
          rec.hideConfirmed = false;
          rec.manualVisibilityOverride = true;
          dirty = true;
        }
      }
      if (rec.basePx > 0 && !rec.manualOverride) {
        const curPx = isStrictFinitePos(node.size?.px) ? Math.round(node.size.px) : null;
        const foldHead = siblingFoldHead(node);

        if (rec.foldedByOwner) {
          if (curPx === foldHead) {
            this.repairFoldedSize(id, rec, foldHead);
          } else if (curPx === rec.basePx) {
            // Owner unfolded the panel back to its pre-card size while cards remain open.
            rec.foldedByOwner = false;
            if (rec.hiddenByMod || rec.manualVisibilityOverride) {
              rec.basePx = 0;
              rec.appliedPx = 0;
              rec.prevPx = null;
              rec.confirmed = true;
            } else {
              delete map[id];
            }
            dirty = true;
          } else if (curPx === null) {
            rec.foldedByOwner = false;
            rec.manualOverride = true;
            rec.basePx = 0;
            rec.appliedPx = 0;
            rec.prevPx = null;
            rec.confirmed = true;
            dirty = true;
          } else {
            rec.foldedByOwner = false;
            rec.manualOverride = true;
            rec.basePx = curPx;
            rec.appliedPx = curPx;
            rec.prevPx = curPx;
            rec.confirmed = true;
            dirty = true;
          }
          continue;
        }

        if (curPx === null) {
          // Owner converted this panel to weighted.
          rec.manualOverride = true;
          rec.basePx = 0;
          rec.appliedPx = 0;
          rec.prevPx = null;
          rec.confirmed = true;
          dirty = true;
        } else if (curPx === rec.appliedPx) {
          if (!rec.confirmed || rec.prevPx !== curPx) {
            rec.confirmed = true;
            rec.prevPx = curPx;
            dirty = true;
          }
        } else if (!rec.confirmed && rec.prevPx !== null && curPx === rec.prevPx) {
          // In-flight resize has not landed yet.
        } else if (curPx === foldHead && this.repairFoldedSize(id, rec, foldHead)) {
          // Owner folded a lowered panel: keep its pre-card basePx in rail.folded and leave it folded.
          rec.foldedByOwner = true;
          rec.appliedPx = curPx;
          rec.prevPx = curPx;
          rec.confirmed = true;
          dirty = true;
        } else {
          // Owner changed this fixed panel's height by hand while cards show.
          rec.basePx = curPx;
          rec.appliedPx = curPx;
          rec.prevPx = curPx;
          rec.confirmed = true;
          rec.manualOverride = true;
          dirty = true;
        }
      }
    }
    if (dirty) this.saveMapFor(layoutName, map);
    return map;
  }

  stateFor(layoutName, layoutTree = null) {
    return layoutTree ? this.observe(layoutName, layoutTree) : this.savedMapFor(layoutName);
  }

  modHiddenIds(layoutName) {
    const map = this.savedMapFor(layoutName);
    const out = new Set();
    for (const [id, rec] of Object.entries(map)) {
      if (rec.hiddenByMod && !rec.manualVisibilityOverride) out.add(id);
    }
    return out;
  }

  hadManualVisibilityChange(layoutName) {
    const map = this.savedMapFor(layoutName);
    return Object.values(map).some((rec) => Boolean(rec.manualVisibilityOverride));
  }

  apply({
    layoutName,
    layoutTree,
    siblingResizes = [],
    hideSiblings = [],
    showSiblings = [],
    runFn = null,
    currentLayout = undefined,
  } = {}) {
    if (typeof layoutName !== "string" || layoutName === "" || !layoutTree) {
      return { changed: false };
    }
    if (!this.matchesActiveLayout(layoutName, currentLayout)) {
      return { changed: false };
    }
    const exec = typeof runFn === "function" ? runFn : this.run;
    const map = this.observe(layoutName, layoutTree, { currentLayout });
    let changed = false;
    let dirty = false;

    for (const id of showSiblings) {
      const rec = map[id];
      if (!rec || !rec.hiddenByMod || rec.manualVisibilityOverride) continue;
      rec.hiddenByMod = false;
      rec.hideConfirmed = false;
      dirty = true;
      const node = findLayoutNode(layoutTree, id);
      if (node?.hidden) {
        exec("layout.show", { id });
        changed = true;
      }
      if (rec.basePx <= 0 && !rec.manualOverride && !rec.manualVisibilityOverride) {
        delete map[id];
      }
    }

    for (const id of hideSiblings) {
      const node = findLayoutNode(layoutTree, id);
      if (!node) continue;
      const rec = map[id] ?? {
        basePx: 0,
        appliedPx: 0,
        prevPx: null,
        confirmed: true,
        manualOverride: false,
        foldedByOwner: false,
        hiddenByMod: false,
        hideConfirmed: false,
        manualVisibilityOverride: false,
      };
      if (rec.manualVisibilityOverride) continue;
      if (!rec.hiddenByMod) {
        rec.hiddenByMod = true;
        rec.hideConfirmed = Boolean(node.hidden);
        map[id] = rec;
        dirty = true;
      }
      if (!node.hidden) {
        exec("layout.hide", { id });
        changed = true;
      }
    }

    for (const spec of siblingResizes) {
      const id = spec?.id;
      if (!id) continue;
      const node = findLayoutNode(layoutTree, id);
      if (!node) continue;
      const rec = map[id] ?? null;
      if (rec?.manualOverride || rec?.foldedByOwner) continue;
      const curPx = isStrictFinitePos(node.size?.px) ? Math.round(node.size.px) : null;
      if (curPx === null) continue;
      const base = Math.round(rec?.basePx > 0 ? rec.basePx : spec.basePx);
      const desired = Math.round(spec.targetPx);
      if (base <= 0 || desired <= 0) continue;

      if (desired < base) {
        if (curPx !== desired) {
          map[id] = {
            basePx: base,
            appliedPx: desired,
            prevPx: curPx,
            confirmed: false,
            manualOverride: false,
            foldedByOwner: false,
            hiddenByMod: Boolean(rec?.hiddenByMod),
            hideConfirmed: Boolean(rec?.hideConfirmed),
            manualVisibilityOverride: Boolean(rec?.manualVisibilityOverride),
          };
          dirty = true;
          exec("layout.resize", { id, px: desired });
          changed = true;
        } else if (!rec || rec.basePx !== base || rec.appliedPx !== desired || !rec.confirmed) {
          map[id] = {
            basePx: base,
            appliedPx: desired,
            prevPx: desired,
            confirmed: true,
            manualOverride: false,
            foldedByOwner: false,
            hiddenByMod: Boolean(rec?.hiddenByMod),
            hideConfirmed: Boolean(rec?.hideConfirmed),
            manualVisibilityOverride: Boolean(rec?.manualVisibilityOverride),
          };
          dirty = true;
        }
      } else if (rec && rec.basePx > 0) {
        // Panel no longer needs to stay shrunk while cards remain open: grow back to basePx.
        const inFlight = !rec.confirmed && rec.appliedPx !== base;
        if (curPx !== base || inFlight) {
          exec("layout.resize", { id, px: base });
          changed = true;
        }
        if (rec.hiddenByMod || rec.manualVisibilityOverride) {
          rec.basePx = 0;
          rec.appliedPx = 0;
          rec.prevPx = null;
          rec.confirmed = true;
          rec.foldedByOwner = false;
        } else {
          delete map[id];
        }
        dirty = true;
      }
    }

    if (dirty) this.saveMapFor(layoutName, map);
    return { changed };
  }

  planSiblingRestore(node, rec, rightNode) {
    if (!node || node.type !== "block" || (rightNode && !isDescendantNode(rightNode, node.id))) {
      return { valid: false, resizePending: false, showPending: false };
    }
    let resizePending = false;
    if (!rec.manualOverride && !rec.foldedByOwner && rec.basePx > 0 && rec.basePx > rec.appliedPx) {
      const curPx = isStrictFinitePos(node.size?.px) ? Math.round(node.size.px) : null;
      const inFlight = !rec.confirmed && rec.appliedPx < rec.basePx;
      if (curPx !== null && (curPx !== rec.basePx || inFlight)) {
        resizePending = true;
      }
    }
    let showPending = false;
    if (rec.hiddenByMod && !rec.manualVisibilityOverride) {
      if (node.hidden || !rec.hideConfirmed) {
        showPending = true;
      }
    }
    return { valid: true, resizePending, showPending };
  }

  restore(layoutName, layoutTree = null, { runFn = null, currentLayout = undefined } = {}) {
    if (typeof layoutName !== "string" || layoutName === "" || !layoutTree) {
      return { ok: false, restored: false, modHiddenIds: new Set(), hadManualVisibilityChange: false };
    }
    if (!this.matchesActiveLayout(layoutName, currentLayout)) {
      return { ok: false, restored: false, modHiddenIds: new Set(), hadManualVisibilityChange: false };
    }
    const exec = typeof runFn === "function" ? runFn : this.run;
    const map = this.observe(layoutName, layoutTree, { currentLayout });
    const modHiddenIds = new Set();
    let hadManualVisibilityChange = false;
    for (const [id, rec] of Object.entries(map)) {
      if (rec.hiddenByMod && !rec.manualVisibilityOverride) modHiddenIds.add(id);
      if (rec.manualVisibilityOverride) hadManualVisibilityChange = true;
    }
    if (Object.keys(map).length === 0) {
      return { ok: true, restored: false, modHiddenIds, hadManualVisibilityChange };
    }

    const rightNode = findLayoutNode(layoutTree, this.rightId);
    const runOne = (cmd, args) => {
      if (!this.matchesActiveLayout(layoutName, currentLayout)) return { ok: false, aborted: true };
      try {
        const res = exec(cmd, args);
        if (res === false || (res && typeof res === "object" && res.error)) {
          return { ok: false, aborted: false };
        }
        return { ok: this.matchesActiveLayout(layoutName, currentLayout), aborted: !this.matchesActiveLayout(layoutName, currentLayout) };
      } catch {
        return { ok: false, aborted: false };
      }
    };

    let restored = false;
    let allOk = true;
    for (const id of Object.keys(map)) {
      if (!this.matchesActiveLayout(layoutName, currentLayout)) {
        allOk = false;
        break;
      }
      const rec = map[id];
      const node = findLayoutNode(layoutTree, id);
      const plan = this.planSiblingRestore(node, rec, rightNode);
      if (!plan.valid) {
        delete map[id];
        this.saveMapFor(layoutName, map);
        continue;
      }

      let resizeDone = !plan.resizePending;
      if (plan.resizePending) {
        const r = runOne("layout.resize", { id, px: rec.basePx });
        if (r.ok) {
          restored = true;
          resizeDone = true;
          rec.basePx = 0;
          rec.appliedPx = 0;
          rec.prevPx = null;
          rec.confirmed = true;
          rec.foldedByOwner = false;
          if (!plan.showPending) delete map[id];
          this.saveMapFor(layoutName, map);
        } else {
          allOk = false;
          if (r.aborted) break;
        }
      } else {
        rec.basePx = 0;
        rec.appliedPx = 0;
        rec.prevPx = null;
        rec.confirmed = true;
        rec.foldedByOwner = false;
      }

      if (plan.showPending) {
        const r = runOne("layout.show", { id });
        if (r.ok) {
          restored = true;
          rec.hiddenByMod = false;
          rec.hideConfirmed = false;
          if (resizeDone) delete map[id];
          this.saveMapFor(layoutName, map);
        } else {
          allOk = false;
          if (r.aborted) break;
        }
      } else if (resizeDone) {
        delete map[id];
        this.saveMapFor(layoutName, map);
      }
    }
    return {
      ok: allOk && this.matchesActiveLayout(layoutName, currentLayout),
      restored,
      modHiddenIds,
      hadManualVisibilityChange,
    };
  }

  /**
   * Async sibling restore for `runResult`: checks the active layout before every command, awaits
   * each reply and checks its `error` field, and clears each sibling's record only after its
   * restore command returned with no error on the intended layout. Any failed or skipped sibling
   * keeps its record for the next load of `layoutName`.
   */
  async restoreAsync(
    layoutName,
    layoutTree = null,
    { runResultFn = null, getLayoutTree = null, isClosed = null, currentLayout = undefined } = {},
  ) {
    const readTree = () => (typeof getLayoutTree === "function" ? getLayoutTree() : layoutTree);
    const closedNow = () => (typeof isClosed === "function" ? Boolean(isClosed()) : false);
    const matchesNow = () => !closedNow() && this.matchesActiveLayout(layoutName, currentLayout);
    const tree0 = readTree();
    if (typeof layoutName !== "string" || layoutName === "" || !tree0 || !matchesNow()) {
      return { ok: false, restored: false, modHiddenIds: new Set(), hadManualVisibilityChange: false };
    }
    const map = this.observe(layoutName, tree0, { currentLayout });
    const modHiddenIds = new Set();
    let hadManualVisibilityChange = false;
    for (const [id, rec] of Object.entries(map)) {
      if (rec.hiddenByMod && !rec.manualVisibilityOverride) modHiddenIds.add(id);
      if (rec.manualVisibilityOverride) hadManualVisibilityChange = true;
    }
    if (Object.keys(map).length === 0) {
      return { ok: true, restored: false, modHiddenIds, hadManualVisibilityChange };
    }

    const runOneAsync = async (cmd, args) => {
      if (!matchesNow()) return { ok: false, aborted: true };
      if (typeof runResultFn === "function") {
        try {
          const res = await runResultFn(cmd, args);
          if (!res || typeof res !== "object" || res.error) {
            return { ok: false, aborted: !matchesNow() };
          }
          return { ok: matchesNow(), aborted: !matchesNow() };
        } catch {
          return { ok: false, aborted: !matchesNow() };
        }
      }
      try {
        const res = this.run(cmd, args);
        if (res === false || (res && typeof res === "object" && res.error)) {
          return { ok: false, aborted: !matchesNow() };
        }
        return { ok: matchesNow(), aborted: !matchesNow() };
      } catch {
        return { ok: false, aborted: !matchesNow() };
      }
    };

    let restored = false;
    let allOk = true;
    for (const id of Object.keys(map)) {
      if (!matchesNow()) {
        allOk = false;
        break;
      }
      const rec = map[id];
      const curTree = readTree() ?? tree0;
      const rightNode = findLayoutNode(curTree, this.rightId);
      const node = findLayoutNode(curTree, id);
      const plan = this.planSiblingRestore(node, rec, rightNode);
      if (!plan.valid) {
        delete map[id];
        this.saveMapFor(layoutName, map);
        continue;
      }

      let resizeDone = !plan.resizePending;
      if (plan.resizePending) {
        const r = await runOneAsync("layout.resize", { id, px: rec.basePx });
        if (r.ok) {
          restored = true;
          resizeDone = true;
          rec.basePx = 0;
          rec.appliedPx = 0;
          rec.prevPx = null;
          rec.confirmed = true;
          rec.foldedByOwner = false;
          if (!plan.showPending) delete map[id];
          this.saveMapFor(layoutName, map);
        } else {
          allOk = false;
          if (r.aborted) break;
        }
      } else {
        rec.basePx = 0;
        rec.appliedPx = 0;
        rec.prevPx = null;
        rec.confirmed = true;
        rec.foldedByOwner = false;
      }

      if (plan.showPending) {
        const r = await runOneAsync("layout.show", { id });
        if (r.ok) {
          restored = true;
          rec.hiddenByMod = false;
          rec.hideConfirmed = false;
          if (resizeDone) delete map[id];
          this.saveMapFor(layoutName, map);
        } else {
          allOk = false;
          if (r.aborted) break;
        }
      } else if (resizeDone) {
        delete map[id];
        this.saveMapFor(layoutName, map);
      }
    }
    return { ok: allOk && matchesNow(), restored, modHiddenIds, hadManualVisibilityChange };
  }
}

/**
 * Pure controller for showing a hidden `right` rail when cards open and hiding it again when cards
 * close, UNLESS the owner changed the visibility of `right` or any panel inside it meanwhile.
 * Validates record types and current targets strictly (requiring the record to name this host's
 * display block with `props.role: "display"` and the `right` node, dropping stale or mismatched
 * records without running layout commands) and never runs restore commands on another layout.
 */
export class RightVisibilityManager {
  constructor({
    readSaved = () => null,
    writeSaved = () => {},
    run = () => {},
    getCurrentLayout = null,
    rightId = DEFAULT_RIGHT_NODE,
    hostBlockId = DEFAULT_BLOCK_NODE,
    explicitDisplayId = null,
  } = {}) {
    this.readSaved = readSaved;
    this.writeSaved = writeSaved;
    this.run = run;
    this.getCurrentLayout = typeof getCurrentLayout === "function" ? getCurrentLayout : null;
    this.rightId = typeof rightId === "string" && rightId !== "" ? rightId : DEFAULT_RIGHT_NODE;
    this.hostBlockId = typeof hostBlockId === "string" && hostBlockId !== "" ? hostBlockId : DEFAULT_BLOCK_NODE;
    this.explicitDisplayId = typeof explicitDisplayId === "string" && explicitDisplayId !== "" ? explicitDisplayId : null;
  }

  matchesActiveLayout(layoutName, currentLayout = undefined) {
    const active = currentLayout !== undefined ? currentLayout : this.getCurrentLayout?.();
    return !active || active === layoutName;
  }

  isValidTarget(
    saved,
    layoutTree,
    {
      rightId = this.rightId,
      hostBlockId = this.hostBlockId,
      explicitDisplayId = this.explicitDisplayId,
    } = {},
  ) {
    if (!saved || !layoutTree) return false;
    if (saved.rightId !== rightId) return false;
    if (!saved.displayBlockId) return false;
    const rightNode = findLayoutNode(layoutTree, rightId);
    if (!rightNode) return false;
    const resolved = resolveRightDisplayBlock(layoutTree, { hostBlockId, rightId, explicitDisplayId });
    if (!resolved || resolved.blockId !== saved.displayBlockId) return false;
    const displayNode = resolved.node;
    if (!displayNode || displayNode.type !== "block" || displayNode.content?.mod !== "owner-rail") return false;
    if (!isDisplayBlock(displayNode)) return false;
    if (!isDescendantNode(rightNode, saved.displayBlockId)) return false;
    if (saved.prevActiveChild) {
      if (rightNode.type !== "stack" || !Array.isArray(rightNode.children)) return false;
      if (!rightNode.children.some((c) => c && c.id === saved.prevActiveChild)) return false;
    }
    return true;
  }

  loadAll() {
    const raw = this.readSaved();
    if (!isPlainObject(raw)) return {};
    return { ...raw };
  }

  savedFor(layoutName) {
    if (typeof layoutName !== "string" || layoutName === "") return null;
    const all = this.loadAll();
    if (!Object.hasOwn(all, layoutName)) return null;
    const entry = all[layoutName];
    const invalid = () => {
      this.saveFor(layoutName, null);
      return null;
    };
    if (!isPlainObject(entry)) return invalid();
    if (typeof entry.rightId !== "string" || !entry.rightId) return invalid();
    if (typeof entry.rightWasHidden !== "boolean") return invalid();
    if (
      !isOptionalBool(entry.showConfirmed)
      || !isOptionalBool(entry.displayWasHidden)
      || !isOptionalBool(entry.ownerChangedVisibility)
      || !isOptionalBool(entry.ownerHidRight)
    ) {
      return invalid();
    }
    if (
      !isOptionalNonEmptyString(entry.prevActiveChild)
      || !isOptionalNonEmptyString(entry.targetStackChild)
      || !isOptionalNonEmptyString(entry.displayBlockId)
    ) {
      return invalid();
    }
    const panelHiddenSnapshot = {};
    if (entry.panelHiddenSnapshot !== undefined && entry.panelHiddenSnapshot !== null) {
      if (!isPlainObject(entry.panelHiddenSnapshot)) return invalid();
      for (const [k, v] of Object.entries(entry.panelHiddenSnapshot)) {
        if (!k || typeof v !== "boolean") return invalid();
        panelHiddenSnapshot[k] = v;
      }
    }

    const rightWasHidden = entry.rightWasHidden === true;
    const displayWasHidden = entry.displayWasHidden === true;
    const prevActiveChild = entry.prevActiveChild ?? null;
    const targetStackChild = entry.targetStackChild ?? null;
    const displayBlockId = entry.displayBlockId ?? null;
    if (!displayBlockId) return invalid();
    if ((prevActiveChild !== null) !== (targetStackChild !== null)) return invalid();
    if (prevActiveChild !== null && prevActiveChild === targetStackChild) return invalid();
    if (!rightWasHidden && !displayWasHidden && prevActiveChild === null) return invalid();

    return {
      rightId: entry.rightId,
      rightWasHidden,
      showConfirmed: entry.showConfirmed === true,
      prevActiveChild,
      targetStackChild,
      displayBlockId,
      displayWasHidden,
      panelHiddenSnapshot,
      ownerChangedVisibility: entry.ownerChangedVisibility === true,
      ownerHidRight: entry.ownerHidRight === true,
    };
  }

  hasSaved(layoutName) {
    return this.savedFor(layoutName) !== null;
  }

  saveFor(layoutName, entry) {
    if (typeof layoutName !== "string" || layoutName === "") return;
    const all = this.loadAll();
    if (entry === null) {
      if (!Object.hasOwn(all, layoutName)) return;
      delete all[layoutName];
    } else {
      all[layoutName] = entry;
    }
    this.writeSaved(all);
  }

  snapshotPanels(layoutTree, rightId, displayBlockId, modHiddenIds = null) {
    const snap = {};
    if (!layoutTree) return snap;
    const parentInfo = displayBlockId ? findParentColumn(layoutTree, displayBlockId) : null;
    const rightNode = findLayoutNode(layoutTree, rightId);
    const list = parentInfo?.parent?.children ?? rightNode?.children ?? [];
    for (const c of list) {
      if (!c || typeof c.id !== "string" || !c.id || c.id === displayBlockId) continue;
      if (modHiddenIds?.has?.(c.id)) continue;
      snap[c.id] = Boolean(c.hidden);
    }
    return snap;
  }

  observe(
    layoutName,
    layoutTree,
    {
      modHiddenIds = null,
      ownerTouchedPanel = false,
      currentLayout = undefined,
      rightId = this.rightId,
      hostBlockId = this.hostBlockId,
      explicitDisplayId = this.explicitDisplayId,
    } = {},
  ) {
    if (!this.matchesActiveLayout(layoutName, currentLayout)) return null;
    const saved = this.savedFor(layoutName);
    if (!saved || !layoutTree) return saved;
    if (!this.isValidTarget(saved, layoutTree, { rightId, hostBlockId, explicitDisplayId })) {
      this.saveFor(layoutName, null);
      return null;
    }
    let dirty = false;
    if (ownerTouchedPanel && !saved.ownerChangedVisibility) {
      saved.ownerChangedVisibility = true;
      dirty = true;
    }
    const rightNode = findLayoutNode(layoutTree, saved.rightId);
    if (rightNode) {
      if (saved.rightWasHidden) {
        if (!saved.showConfirmed && !rightNode.hidden) {
          saved.showConfirmed = true;
          dirty = true;
        } else if (saved.showConfirmed && rightNode.hidden) {
          if (!saved.ownerChangedVisibility || !saved.ownerHidRight) {
            saved.ownerChangedVisibility = true;
            saved.ownerHidRight = true;
            dirty = true;
          }
        }
      }
      if (saved.targetStackChild && rightNode.type === "stack") {
        if (!saved.showConfirmed && rightNode.active === saved.targetStackChild) {
          saved.showConfirmed = true;
          dirty = true;
        } else if (saved.showConfirmed && rightNode.active && rightNode.active !== saved.targetStackChild) {
          if (!saved.ownerChangedVisibility) {
            saved.ownerChangedVisibility = true;
            dirty = true;
          }
        }
      }
      for (const [panelId, wasHidden] of Object.entries(saved.panelHiddenSnapshot)) {
        if (modHiddenIds?.has?.(panelId)) continue;
        const pNode = findLayoutNode(layoutTree, panelId);
        if (pNode && Boolean(pNode.hidden) !== Boolean(wasHidden)) {
          if (!saved.ownerChangedVisibility) {
            saved.ownerChangedVisibility = true;
            dirty = true;
          }
          break;
        }
      }
    }
    if (dirty) this.saveFor(layoutName, saved);
    return saved;
  }

  ensureVisible({
    layoutName,
    layoutTree,
    rightId = this.rightId,
    displayBlockId = DEFAULT_DISPLAY_BLOCK_NODE,
    modHiddenIds = null,
    runFn = null,
    currentLayout = undefined,
  } = {}) {
    if (!layoutName || !layoutTree || !this.matchesActiveLayout(layoutName, currentLayout)) {
      return { changed: false, blockedByOwner: false };
    }
    const exec = typeof runFn === "function" ? runFn : this.run;
    const existing = this.observe(layoutName, layoutTree, { modHiddenIds, currentLayout, rightId });
    if (existing?.ownerHidRight) {
      return { changed: false, blockedByOwner: true };
    }

    const rightNode = findLayoutNode(layoutTree, rightId);
    const displayNode = findLayoutNode(layoutTree, displayBlockId);
    if (!rightNode || !displayNode || !isDescendantNode(rightNode, displayBlockId)) {
      return { changed: false, blockedByOwner: false };
    }
    const parentInfo = findParentColumn(layoutTree, displayBlockId);
    const needShowRight = Boolean(rightNode.hidden);
    const needSelectStack = Boolean(
      rightNode.type === "stack"
      && parentInfo
      && Array.isArray(rightNode.children)
      && rightNode.children.some((c) => c && c.id === parentInfo.parent.id)
      && rightNode.active !== parentInfo.parent.id,
    );
    const needShowDisplay = Boolean(displayNode.hidden);

    if (!needShowRight && !needSelectStack && !needShowDisplay) {
      return { changed: false, blockedByOwner: false };
    }

    if (!existing) {
      this.saveFor(layoutName, {
        rightId,
        rightWasHidden: needShowRight,
        showConfirmed: !needShowRight && !needSelectStack,
        prevActiveChild: needSelectStack ? (rightNode.active ?? null) : null,
        targetStackChild: needSelectStack ? parentInfo.parent.id : null,
        displayBlockId,
        displayWasHidden: needShowDisplay,
        panelHiddenSnapshot: this.snapshotPanels(layoutTree, rightId, displayBlockId, modHiddenIds),
        ownerChangedVisibility: false,
        ownerHidRight: false,
      });
    }

    if (needShowRight) exec("layout.show", { id: rightId });
    if (needSelectStack) exec("layout.select", { stack: rightId, child: parentInfo.parent.id });
    if (needShowDisplay) exec("layout.show", { id: displayBlockId });
    return { changed: true, blockedByOwner: false };
  }

  restore(
    layoutName,
    layoutTree = null,
    {
      modHiddenIds = null,
      ownerTouchedPanel = false,
      runFn = null,
      currentLayout = undefined,
      rightId = this.rightId,
      hostBlockId = this.hostBlockId,
      explicitDisplayId = this.explicitDisplayId,
    } = {},
  ) {
    if (!layoutName || !layoutTree || !this.matchesActiveLayout(layoutName, currentLayout)) {
      return { restored: false, keptByOwner: false };
    }
    const exec = typeof runFn === "function" ? runFn : this.run;
    const saved = this.observe(layoutName, layoutTree, {
      modHiddenIds,
      ownerTouchedPanel,
      currentLayout,
      rightId,
      hostBlockId,
      explicitDisplayId,
    });
    if (!saved) return { restored: false, keptByOwner: false };
    this.saveFor(layoutName, null);
    if (saved.ownerChangedVisibility) {
      return { restored: false, keptByOwner: true };
    }
    if (!this.isValidTarget(saved, layoutTree, { rightId, hostBlockId, explicitDisplayId })) {
      return { restored: false, keptByOwner: false };
    }

    const rightNode = findLayoutNode(layoutTree, saved.rightId);
    const displayNode = saved.displayBlockId ? findLayoutNode(layoutTree, saved.displayBlockId) : null;
    let restored = false;
    if (saved.displayWasHidden && displayNode && !displayNode.hidden) {
      exec("layout.hide", { id: saved.displayBlockId });
      restored = true;
    }
    if (
      saved.prevActiveChild
      && rightNode?.type === "stack"
      && rightNode.active !== saved.prevActiveChild
    ) {
      exec("layout.select", { stack: saved.rightId, child: saved.prevActiveChild });
      restored = true;
    }
    if (saved.rightWasHidden && rightNode && (!rightNode.hidden || !saved.showConfirmed)) {
      exec("layout.hide", { id: saved.rightId });
      restored = true;
    }
    return { restored, keptByOwner: false };
  }
}

/** True when two rects `{ x, y, w, h }` differ by more than `tolerancePx` on any axis. */
export function rectChanged(a, b, tolerancePx = 2) {
  if (!a && !b) return false;
  if (!a || !b) return true;
  return (
    Math.abs(a.x - b.x) > tolerancePx
    || Math.abs(a.y - b.y) > tolerancePx
    || Math.abs(a.w - b.w) > tolerancePx
    || Math.abs(a.h - b.h) > tolerancePx
  );
}
