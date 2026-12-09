// Pure state machine and view controller for the owner-task rail: parses props, keeps all live
// surfaces of one A2UI WebSocket stream (or of the sockets of `props.sources`, through the one
// link of sources.js), filters which surfaces show in the active space, tells
// the cards of closed coordinators (terminalState) and keeps the owner's dismissals of them, owns
// block-scoped link lifecycle across hot reloads (waiting for confirmed close before dialing),
// tracks per-surface pending sends with owner-initiated Reconnect, guards view dispatch against
// hidden/stale/pending surfaces, and drives layout.resize bounded by both MAX_OPEN_PX and the
// window viewport height. No import from "herdr" or "gpui-kit", so `node --test` tests it directly.
import { STREAM_LIMITS, Surfaces, clipLine, press, selectTab, writeInput } from "../_lib/a2ui/surfaces.js";
import { Controls } from "../_lib/a2ui/controls.js";
import { CLOSE_DEADLINE, checkAddress } from "../_lib/a2ui/transport.js";

export const DEFAULT_ADDRESS = "ws://127.0.0.1:18766/a2ui";
export const MIN_OPEN_PX = 28;
export const MAX_OPEN_PX = 600;
export const CLOSED_PX = 0;
/** Outer vertical chrome on the pill rail root (1 px top and bottom border, 7 px top and 8 px bottom padding), logical px. */
export const CHROME_PX = 17;
/** Outer vertical chrome on the hairline notice and legacy rail roots (1 px top and bottom border, 8 px top and bottom padding). */
export const HAIRLINE_CHROME_PX = 18;
/** Above this measured height (logical px), the pinned header would crowd out the scroll body. */
export const MAX_PIN_PX = 120;
/** Minimum vertical scroll body height (logical px) required to keep a single-surface header pinned. */
export const MIN_SCROLL_BODY_PX = 160;
/** Default vertical bar height (designed px) when the layout tree is absent: tabs (42) + status-row (28). */
export const DEFAULT_WINDOW_BARS_PX = 70;
/** Minimum height (designed px) reserved for the terminal area above the rail. */
export const MIN_TERMINAL_PX = 200;
/** Minimum usable height (designed px) for right-mode bottom fallback on short windows (capped at half the column). */
export const RIGHT_FALLBACK_BOTTOM_MIN_PX = 90;
/** Share of the terminal column height taken by a single two-column surface. */
export const TWO_COLUMN_RATIO = 0.3;
/** Fallback designed-px height for a two-column surface before any valid viewport height arrives. */
export const TWO_COLUMN_FALLBACK_PX = 270;
/** Rail width (designed px) below which a two-column surface stacks `left` above `right`. */
export const NARROW_WIDTH_PX = 760;
/** Minimum body height (designed px) to keep the fixed top and independent scroll panels in wide two-column mode. */
export const TWO_COLUMN_MIN_BODY_WIDE_PX = 120;
/** Minimum body height (designed px) to keep the fixed top and stacked scroll panels in narrow two-column mode. */
export const TWO_COLUMN_MIN_BODY_NARROW_PX = 150;
/** Maximum share of available body height taken by `left` in the narrow two-column stack. */
export const TWO_COLUMN_NARROW_LEFT_RATIO = 0.6;
/** How long (ms) a surface waits after a written Button action before offering Reconnect. */
export const ACTION_STALE_MS = 30_000;

const DISCONNECTED = new Set(["closed", "failed", "stopped"]);
const UNCONFIRMED_CLOSE_FALLBACK = "Could not confirm that the previous connection closed; not reconnecting.";
// The wait of a new view for the close of the link that it replaces (Rail.waitStaleClose): the
// step of its own timer, and the end of the wait, well past the CLOSE_DEADLINE of that close.
const STALE_TICK_MS = 50;
const STALE_TICK_LIMIT = Math.ceil((2 * CLOSE_DEADLINE) / STALE_TICK_MS);
const STALE_WAIT_FAILED = "Could not wait for the previous connection to close; not reconnecting.";
// Bare herdr-core terminal ID (no machine prefix, no slash or colon).
const BARE_TERMINAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// Herdr machine name from `hc machine ls` (no slash or colon).
const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// The prefix of the producer's surface ID for one coordinator: `owner-tasks:<terminal ID>`.
const OWNER_TASKS_PREFIX = "owner-tasks:";
// The symbols of a herdr-core terminal ID after its `t`, in the order of the core's counter
// (herdr-core crates/herdr-core/src/terminals.rs: SYMBOLS, address, id_shaped).
const CORE_ID_SYMBOLS = "0123456789bcdfghjkmnpqrstvwxyz";
// A terminal ID as the core makes it: `t`, then one of 1 to 9, then zero or more CORE_ID_SYMBOLS.
const CORE_TERMINAL_ID = new RegExp(`^t[1-9][${CORE_ID_SYMBOLS}]*$`);

const positiveNum = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/** Clamps a measured content+chrome height (px) into [minPx, maxPx], rounded up to whole pixels. */
export function railHeight(contentPx, { minPx = MIN_OPEN_PX, maxPx = MAX_OPEN_PX } = {}) {
  const hi = Math.max(0, maxPx);
  const lo = Math.min(Math.max(0, minPx), hi);
  if (typeof contentPx !== "number" || !Number.isFinite(contentPx) || contentPx <= 0) return lo;
  return Math.min(hi, Math.max(lo, Math.ceil(contentPx)));
}

/**
 * Walks a Herdr layout tree to `blockId` and sums the fixed vertical overhead (designed px) of
 * every ancestor column/stack around it: fixed-px siblings (such as `tabs` and `status-row`),
 * column gaps/dividers, vertical paddings/borders, and stack headers. Falls back to `fallback`
 * when the layout tree is unavailable or does not contain `blockId`.
 */
export function layoutVerticalOverhead(layoutTree, blockId, fallback = DEFAULT_WINDOW_BARS_PX) {
  if (!layoutTree || typeof layoutTree !== "object" || typeof blockId !== "string" || blockId === "") {
    return fallback;
  }
  const path = [];
  const find = (node) => {
    if (!node || typeof node !== "object" || node.hidden) return false;
    path.push(node);
    if (node.id === blockId) return true;
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) {
      if (find(child)) return true;
    }
    path.pop();
    return false;
  };
  if (!find(layoutTree)) return fallback;

  let overhead = 0;
  for (let i = 0; i < path.length - 1; i += 1) {
    const node = path[i];
    const next = path[i + 1];
    overhead += 2 * positiveNum(node.border?.width);
    if (Array.isArray(node.padding)) overhead += 2 * positiveNum(node.padding[0]);
    else overhead += 2 * positiveNum(node.padding);

    if (node.type === "column") {
      const shown = Array.isArray(node.children) ? node.children.filter((child) => child && !child.hidden) : [];
      const sep = positiveNum(node.gap) + positiveNum(node.divider?.width);
      overhead += Math.max(0, shown.length - 1) * sep;
      for (const sibling of shown) {
        if (sibling === next) continue;
        if (typeof sibling.size?.px === "number" && Number.isFinite(sibling.size.px)) {
          let span = Math.max(0, sibling.size.px);
          if (typeof sibling.min === "number" && Number.isFinite(sibling.min)) span = Math.max(span, sibling.min);
          if (typeof sibling.max === "number" && Number.isFinite(sibling.max)) span = Math.min(span, sibling.max);
          overhead += span;
        }
      }
    } else if (node.type === "stack" && node.header) {
      overhead += positiveNum(node.header.height) || 30;
    }
  }
  return overhead;
}

/**
 * Computes the effective designed-px height bounds `{ minPx, maxPx, maxLogicalPx, pinLimitPx, zoom }`
 * for the rail from the ceiling (`maxOpenPx`) and the current window viewport height and zoom.
 * Reserves `minTerminalPx` (designed px) for the terminal area after `barsPx` and `titlebarPx`,
 * never exceeds the column height (so the rail is never clipped at the bottom), and computes the
 * maximum logical height (`pinLimitPx`) a pinned header may take while leaving `minScrollBodyPx`.
 */
export function windowHeightBounds({
  maxOpenPx = MAX_OPEN_PX,
  minOpenPx = MIN_OPEN_PX,
  viewportHeightPx = null,
  zoom = 1,
  barsPx = DEFAULT_WINDOW_BARS_PX,
  minTerminalPx = MIN_TERMINAL_PX,
  titlebarPx = 0,
  chromePx = CHROME_PX,
  maxPinPx = MAX_PIN_PX,
  minScrollBodyPx = MIN_SCROLL_BODY_PX,
  ensureUsable = false,
} = {}) {
  const safeZoom = typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  let maxPx = Math.max(0, maxOpenPx);
  if (typeof viewportHeightPx === "number" && Number.isFinite(viewportHeightPx) && viewportHeightPx > 0) {
    const usableLogical = Math.max(0, viewportHeightPx - positiveNum(titlebarPx));
    const columnDesigned = Math.max(0, usableLogical / safeZoom - positiveNum(barsPx));
    const columnCap = Math.floor(columnDesigned);
    const afterTerminal = Math.floor(columnDesigned - positiveNum(minTerminalPx));
    // Never hide the terminal on normal short windows; on ultra-short windows (< bars + terminal + minOpen),
    // split so the rail never exceeds the column height and is never clipped at the bottom.
    // Right-mode bottom fallback guarantees a positive usable height whenever the column has room.
    const floorCap = ensureUsable && columnCap > 0
      ? Math.min(RIGHT_FALLBACK_BOTTOM_MIN_PX, Math.max(1, Math.floor(columnDesigned / 2)))
      : Math.min(Math.max(0, minOpenPx), Math.floor(columnDesigned / 2));
    const windowCap = Math.min(columnCap, Math.max(floorCap, afterTerminal));
    maxPx = Math.min(maxPx, Math.max(0, windowCap));
  }
  const minPx = Math.min(Math.max(0, minOpenPx), maxPx);
  const maxLogicalPx = maxPx * safeZoom;
  const pinLimitPx = Math.min(
    Math.max(0, maxPinPx),
    Math.max(0, Math.floor(maxLogicalPx - positiveNum(chromePx) - positiveNum(minScrollBodyPx))),
  );
  return { minPx, maxPx, maxLogicalPx, pinLimitPx, zoom: safeZoom };
}

/**
 * Computes the designed-px height for a single two-column owner surface: `ratio` (30%) of the
 * terminal column height (window height minus titlebar, divided by zoom, minus fixed layout bars),
 * capped so the terminal keeps at least `minTerminalPx` (200 designed px). Falls back to
 * `fallbackPx` before any valid viewport height reading arrives. When `ensureUsable` is true
 * (right-mode fallback under the terminal), guarantees a positive usable height whenever the
 * terminal column has room (`floor(columnDesigned) > 0`).
 */
export function twoColumnHeight({
  viewportHeightPx = null,
  zoom = 1,
  barsPx = DEFAULT_WINDOW_BARS_PX,
  minTerminalPx = MIN_TERMINAL_PX,
  titlebarPx = 0,
  ratio = TWO_COLUMN_RATIO,
  fallbackPx = TWO_COLUMN_FALLBACK_PX,
  ensureUsable = false,
} = {}) {
  const safeZoom = typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  if (typeof viewportHeightPx !== "number" || !Number.isFinite(viewportHeightPx) || viewportHeightPx <= 0) {
    return Math.max(0, Math.round(fallbackPx));
  }
  const usableLogical = Math.max(0, viewportHeightPx - positiveNum(titlebarPx));
  const columnDesigned = Math.max(0, usableLogical / safeZoom - positiveNum(barsPx));
  const desired = Math.round(columnDesigned * ratio);
  const maxAfterTerminal = Math.max(0, Math.floor(columnDesigned - positiveNum(minTerminalPx)));
  const standard = Math.min(desired, maxAfterTerminal);
  if (!ensureUsable) return standard;
  const columnCap = Math.floor(columnDesigned);
  if (columnCap <= 0) return 0;
  const floorCap = Math.min(RIGHT_FALLBACK_BOTTOM_MIN_PX, Math.max(1, Math.floor(columnDesigned / 2)));
  return Math.min(columnCap, Math.max(standard, floorCap));
}

/** Returns the `@metadata.extensions` object of `componentId` on `surface`, or null. */
export function componentExtensions(surface, componentId) {
  const comp = surface?.components?.get?.(componentId);
  const ext = comp?.["@metadata"]?.extensions;
  return ext && typeof ext === "object" ? ext : null;
}

/** True when `surface`'s `root` component declares `owner_rail_layout: "two-column"`. */
export function isTwoColumnSurface(surface) {
  return componentExtensions(surface, "root")?.owner_rail_layout === "two-column";
}

/**
 * Matches the exact two-column contract shape: `root` is a Column, `body` is its last child and a
 * Row with exactly two children `left` then `right`, both resolved Column nodes. Returns null for
 * any other shape so the caller draws the whole tree in one scroll area without dropping controls.
 */
export function splitTwoColumnTree(tree) {
  const root = tree?.root;
  if (!root || root.kind !== "column" || root.unsupported) return null;
  if (!Array.isArray(root.children) || root.children.length === 0) return null;
  const body = root.children[root.children.length - 1];
  if (!body || body.id !== "body" || body.kind !== "row" || body.unsupported) return null;
  if (!Array.isArray(body.children) || body.children.length !== 2) return null;
  const [left, right] = body.children;
  if (!left || left.id !== "left" || left.kind !== "column" || left.unsupported) return null;
  if (!right || right.id !== "right" || right.kind !== "column" || right.unsupported) return null;
  return {
    topNodes: root.children.slice(0, -1),
    left,
    right,
  };
}

/**
 * The click rule of one drawn area of a surface: the left column of a two-column surface, or the
 * body of a legacy one. Draw the area with the returned `env`: the renderer (draw.js,
 * two-column.js) names in `env.inputArea` each live editor that it mounts, in drawing order
 * (`mounted`), and each control marks its own left press (`take`) without stopping it. GPUI runs
 * the press handlers from the inner element to the outer one, so the area's `onMouseDown` (wire
 * it on the area element only when `hasInput()`) then sees the mark: a marked press stays the
 * control's, as before; any other press focuses the first mounted editor
 * (`env.onFocusInput(key, generation)`, with the draw generation of `env`) and is stopped only when
 * that focus took. Without `env.onFocusInput` (the a2ui mod) the area adds nothing.
 */
export function inputArea(env) {
  if (typeof env.onFocusInput !== "function") return { env, hasInput: () => false, onMouseDown: null };
  const generation = env.generation;
  let first = null;
  let taken = null;
  const area = {
    mounted: (controlKey) => { if (first === null) first = controlKey; },
    take: (event) => { taken = event?.position ?? {}; },
  };
  return {
    env: { ...env, inputArea: area },
    hasInput: () => first !== null,
    onMouseDown: (event, cx) => {
      // A mark of an earlier press that did not reach this handler has another position: it takes nothing.
      const mark = taken;
      taken = null;
      if (mark !== null && mark.x === event?.position?.x && mark.y === event?.position?.y) return;
      if (first !== null && env.onFocusInput(first, generation)) cx?.stop_propagation?.();
    },
  };
}

/**
 * True when a measured rail width (window/logical px) is below `breakpointPx` (designed px)
 * after dividing by `zoom`. Returns false when width is missing or not positive.
 */
export function isNarrowRail(measuredWidthPx, zoom = 1, breakpointPx = NARROW_WIDTH_PX) {
  if (typeof measuredWidthPx !== "number" || !Number.isFinite(measuredWidthPx) || measuredWidthPx <= 0) {
    return false;
  }
  const safeZoom = typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return measuredWidthPx / safeZoom < breakpointPx;
}

/**
 * Available body height (designed px) inside a single two-column rail after outer chrome and an
 * optional measured fixed-top height (window/logical px, divided by `zoom`).
 */
export function twoColumnBodyHeightPx({
  railHeightPx,
  topHeightPx = null,
  zoom = 1,
  chromePx = CHROME_PX,
} = {}) {
  const safeRail = typeof railHeightPx === "number" && Number.isFinite(railHeightPx) ? railHeightPx : 0;
  const safeZoom = typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const topDesigned = typeof topHeightPx === "number" && Number.isFinite(topHeightPx) && topHeightPx >= 0
    ? topHeightPx / safeZoom
    : 0;
  return safeRail - positiveNum(chromePx) - topDesigned;
}

/**
 * True when the rail is too low to hold both the fixed top and a usable body for independent
 * panel scrolling, so the whole surface (top and both panels) should render in one scroll area.
 */
export function shouldScrollWholeTwoColumn({
  railHeightPx,
  topHeightPx = null,
  zoom = 1,
  narrow = false,
  chromePx = CHROME_PX,
  minBodyWidePx = TWO_COLUMN_MIN_BODY_WIDE_PX,
  minBodyNarrowPx = TWO_COLUMN_MIN_BODY_NARROW_PX,
} = {}) {
  const minBody = narrow ? minBodyNarrowPx : minBodyWidePx;
  return twoColumnBodyHeightPx({ railHeightPx, topHeightPx, zoom, chromePx }) < minBody;
}

/**
 * Maximum designed-px height for the `left` panel in the narrow stack (content height up to 60%
 * of the available body height, leaving the rest for `right`).
 */
export function twoColumnLeftMaxPx({
  railHeightPx,
  topHeightPx = null,
  zoom = 1,
  chromePx = CHROME_PX,
  ratio = TWO_COLUMN_NARROW_LEFT_RATIO,
} = {}) {
  const avail = Math.max(0, twoColumnBodyHeightPx({ railHeightPx, topHeightPx, zoom, chromePx }));
  return Math.floor(avail * ratio);
}

/** Sizing mode of the currently shown set: `"fixed"` (single two-column), `"measured"`, or `"closed"`. */
function sizingMode(shown, notice) {
  if (shown.length === 1 && isTwoColumnSurface(shown[0])) return "fixed";
  if (shown.length > 0 || notice) return "measured";
  return "closed";
}

/** Registry key for hot-reload link ownership: scoped to block id when present, else url. */
export function registryKey(block, url = null) {
  if (typeof block === "string" && block !== "") return `block:${block}`;
  return typeof url === "string" && url !== "" ? `url:${url}` : null;
}

/** Normalizes an optional machine prop to a valid machine name, or null for this computer. */
export function normalizeMachine(value) {
  return typeof value === "string" && MACHINE_NAME.test(value) ? value : null;
}

/** The most sources (`props.sources`) of one rail. */
export const MAX_SOURCES = 4;
/**
 * The `machine` of a rail with two or more sources: the rail ID of each surface names the machine
 * of its source (`sourcedId`), and the space rule and the closed rule read it there.
 */
export const BY_SOURCE = Object.freeze({ bySource: true });
// The tag of this computer in a rail ID. A machine name starts with a letter or a digit, so no
// machine has this tag.
const HERE_TAG = "_";

/** The tag of a source in the rail IDs of its surfaces: its machine name, or `_` for this computer. */
export function sourceTag(machine) {
  return normalizeMachine(machine) ?? HERE_TAG;
}

/** The rail ID of the surface `surfaceId` of the source `tag`: `<tag>:<surfaceId>`. */
export function toSourcedId(tag, surfaceId) {
  return `${tag}:${surfaceId}`;
}

/**
 * Splits a rail ID of a rail with sources into `{ tag, machine, id }`: `machine` is null for this
 * computer, and `id` is the surface ID as its producer sent it. Null when the ID has no source tag.
 */
export function sourcedId(railId) {
  if (typeof railId !== "string") return null;
  const colon = railId.indexOf(":");
  if (colon <= 0 || colon === railId.length - 1) return null;
  const tag = railId.slice(0, colon);
  const id = railId.slice(colon + 1);
  if (tag === HERE_TAG) return { tag, machine: null, id };
  return MACHINE_NAME.test(tag) ? { tag, machine: tag, id } : null;
}

/**
 * Extracts the app-qualified terminal address from a surface ID (`<prefix>:<terminal>`), or null
 * when the ID has no colon part or its terminal part is not a valid bare core terminal ID.
 * With `machine`, returns `<machine>/<terminal>`; without it, returns `<terminal>`. With
 * `BY_SOURCE`, the machine and the surface ID come from the rail ID (`sourcedId`).
 */
export function surfaceTerminal(surfaceId, machine = null) {
  if (machine === BY_SOURCE) {
    const from = sourcedId(surfaceId);
    return from ? surfaceTerminal(from.id, from.machine) : null;
  }
  if (typeof surfaceId !== "string") return null;
  const colon = surfaceId.indexOf(":");
  if (colon <= 0) return null;
  const bare = surfaceId.slice(colon + 1);
  if (!BARE_TERMINAL_ID.test(bare)) return null;
  const host = normalizeMachine(machine);
  return host ? `${host}/${bare}` : bare;
}

/**
 * Builds `{ shownSpace, byTerminal }` from live Herdr snapshots (`spaces`, `panes`, `agents`,
 * `focused`). `panes()` + `spaces()` maps every terminal pane (including plain shells and agents
 * without an OSC 7501 status yet) to its space id; `agents()` fills in any entry not in `panes()`.
 */
export function spaceLookup(context = null) {
  const spaceList = Array.isArray(context?.spaces) ? context.spaces : [];
  const paneList = Array.isArray(context?.panes) ? context.panes : [];
  const agentList = Array.isArray(context?.agents) ? context.agents : [];
  const tabToSpace = new Map();
  let activeSpace = null;
  for (const space of spaceList) {
    if (!space || typeof space.id !== "string" || space.id === "") continue;
    if (space.active) activeSpace = space.id;
    if (Array.isArray(space.tabs)) {
      for (const tab of space.tabs) {
        if (tab && typeof tab.id === "string" && tab.id !== "") tabToSpace.set(tab.id, space.id);
      }
    }
  }
  const byTerminal = new Map();
  for (const pane of paneList) {
    if (!pane || typeof pane.terminal !== "string" || pane.terminal === "") continue;
    if (typeof pane.tab !== "string") continue;
    const spaceId = tabToSpace.get(pane.tab);
    if (spaceId !== undefined) byTerminal.set(pane.terminal, spaceId);
  }
  for (const agent of agentList) {
    if (!agent || typeof agent.address !== "string" || agent.address === "") continue;
    if (typeof agent.space !== "string" || agent.space === "") continue;
    if (!byTerminal.has(agent.address)) byTerminal.set(agent.address, agent.space);
  }
  const focusedSpace = typeof context?.focused?.space === "string" && context.focused.space !== "" ? context.focused.space : null;
  return { shownSpace: activeSpace ?? focusedSpace, byTerminal };
}

/**
 * Pure filter choosing which live surfaces show for the current space, in creation order:
 * - No colon part or invalid terminal ID -> shown in every space.
 * - Valid terminal ID not found in any space -> shown in every space (never hide an orphan question).
 * - Valid terminal ID found in the shown space -> shown.
 * - Valid terminal ID found in another space -> hidden.
 * - The shown space is not known -> shown (never hide a question because the app names no space).
 */
export function visibleSurfaces(surfaces, context = null, machine = null) {
  const { shownSpace, byTerminal } = spaceLookup(context);
  return surfaces.filter((surface) => {
    const address = surfaceTerminal(surface?.id, machine);
    if (address === null) return true;
    const ownerSpace = byTerminal.get(address);
    if (ownerSpace === undefined) return true;
    return shownSpace === null || ownerSpace === shownSpace;
  });
}

/**
 * The order in which herdr-core made two terminal IDs (both CORE_TERMINAL_ID): negative when `a`
 * came first, positive when `b` came first, 0 when equal. The core counts with one counter and
 * writes it so that a later ID is longer, or has the same length and comes later in
 * CORE_ID_SYMBOLS (herdr-core crates/herdr-core/src/terminals.rs, `address`).
 */
function coreIdOrder(a, b) {
  if (a.length !== b.length) return a.length - b.length;
  for (let i = 1; i < a.length; i += 1) {
    const step = CORE_ID_SYMBOLS.indexOf(a[i]) - CORE_ID_SYMBOLS.indexOf(b[i]);
    if (step !== 0) return step;
  }
  return 0;
}

// The machine of the closed rule from the raw `props.machine`: absent or empty is this computer
// (null), a valid name is that machine, any other value is not known (undefined), never this computer.
function closedRuleMachine(value) {
  if (value === undefined || value === null || value === "") return null;
  return normalizeMachine(value) ?? undefined;
}

/**
 * What the rail can prove about the coordinator terminal of a surface, from the `terminals()` and
 * `machines()` snapshots in `context` and the raw `props.machine`: "live", "closed", or null
 * (not known).
 * - "live": a live terminal (`state: "live"`) has the address of the surface.
 * - "closed" only when all of these hold:
 *   - the surface ID is `owner-tasks:<id>`, `<id>` is a core terminal ID (CORE_TERMINAL_ID), and
 *     `machine` is absent or a valid name;
 *   - `machines()` lists that machine (null: this computer) with layout "ready";
 *   - no live terminal has the address;
 *   - a live terminal of the same machine has an ID of the SAME LENGTH that the core made later.
 *   Why the last point proves the end: the core never gives a number of its counter again. Within
 *   one ID length the text order is the counter order, and the core sends the terminals of a
 *   machine in counter order or in text order (`remote.rs`, `mirror_replace`) on one ordered
 *   stream, so an older live terminal of the same length is published before a newer one, or with
 *   it. A terminal that is not published yet, or that a stale list misses, is newer. Across
 *   lengths the text order is not the counter order (`t10` sorts before `t9`), so a witness of
 *   another length proves nothing.
 * - null in every other case.
 * With `BY_SOURCE`, the machine and the surface ID come from the rail ID (`sourcedId`).
 */
export function terminalState(surfaceId, context = null, machine = null) {
  if (machine === BY_SOURCE) {
    const from = sourcedId(surfaceId);
    return from ? terminalState(from.id, context, from.machine) : null;
  }
  if (typeof surfaceId !== "string" || !surfaceId.startsWith(OWNER_TASKS_PREFIX)) return null;
  const id = surfaceId.slice(OWNER_TASKS_PREFIX.length);
  const host = closedRuleMachine(machine);
  if (!CORE_TERMINAL_ID.test(id) || host === undefined) return null;
  const prefix = host === null ? "" : `${host}/`;
  const terminals = Array.isArray(context?.terminals) ? context.terminals : [];
  const live = terminals.filter((t) => t?.state === "live" && typeof t.address === "string");
  if (live.some((t) => t.address === `${prefix}${id}`)) return "live";
  const machines = Array.isArray(context?.machines) ? context.machines : [];
  if (machines.find((m) => m && (m.name ?? null) === host)?.layout !== "ready") return null;
  const witness = live.some(({ address }) => {
    if (!address.startsWith(prefix)) return false;
    const other = address.slice(prefix.length);
    return CORE_TERMINAL_ID.test(other) && other.length === id.length && coreIdOrder(other, id) > 0;
  });
  return witness ? "closed" : null;
}

/** Stable identity key of an ordered list of shown surfaces (their lifetime tokens). */
export function shownKey(surfaces) {
  return surfaces.map((surface) => surface.token).join(",");
}

/**
 * How the rail starts. In `herdr-app check`, `{ kind: "check", block: null, machine: null }` (reads
 * no prop, connects to nothing, no sample). Else reads `props.address` (defaulting to
 * DEFAULT_ADDRESS only when absent) through transport.js's loopback guard, `props.block` (never
 * guessed from the layout), optional `props.machine` (`machine` is the valid name or null for this
 * computer, `machineProp` the raw value for the closed rule), optional `props.place` (`"right"`
 * for the right-rail overlay form, else `"bottom"`), and optional `props.rail` (default `"right"`).
 * `props.sources` (see `sourcesOf`) replaces `address` and `machine`: one source starts as those
 * two would, and two or more start with `sources` and the machine `BY_SOURCE`.
 */
export function startOf(isChecking, readProps) {
  if (isChecking) {
    return {
      kind: "check",
      block: null,
      host: null,
      rightBlock: null,
      machine: null,
      machineProp: null,
      place: "bottom",
      rail: "right",
    };
  }
  const given = readProps();
  const obj = given !== null && typeof given === "object";
  const block = obj && typeof given.block === "string" && given.block !== "" ? given.block : null;
  const rail = obj && typeof given.rail === "string" && given.rail !== "" ? given.rail : "right";
  const host = obj && typeof given.host === "string" && given.host !== "" ? given.host : null;
  const rightBlock = obj && typeof given.rightBlock === "string" && given.rightBlock !== "" ? given.rightBlock : null;
  if (obj && (given.role === "display" || given.display === true)) {
    return {
      kind: "display",
      block,
      host: host ?? null,
      rightBlock: null,
      machine: null,
      machineProp: null,
      place: "right",
      rail,
    };
  }
  const place = obj && given.place === "right" ? "right" : "bottom";
  if (obj && Object.hasOwn(given, "sources")) {
    const found = sourcesOf(given);
    if (!found.ok) {
      return { kind: "refused", error: found.error, block, host: null, rightBlock, machine: null, machineProp: null, place, rail };
    }
    if (found.sources.length === 1) {
      const [one] = found.sources;
      return { kind: "connect", url: one.url, block, host: null, rightBlock, machine: one.machine, machineProp: one.machine, place, rail };
    }
    return {
      kind: "connect",
      url: found.sources[0].url,
      sources: found.sources,
      block,
      host: null,
      rightBlock,
      machine: BY_SOURCE,
      machineProp: BY_SOURCE,
      place,
      rail,
    };
  }
  const machine = obj ? normalizeMachine(given.machine) : null;
  const machineProp = obj ? given.machine : null;
  const present = obj && Object.hasOwn(given, "address");
  const address = checkAddress(present ? given.address : DEFAULT_ADDRESS);
  return address.ok
    ? { kind: "connect", url: address.url, block, host: null, rightBlock, machine, machineProp, place, rail }
    : { kind: "refused", error: address.error, block, host: null, rightBlock, machine, machineProp, place, rail };
}

/**
 * Reads `props.sources`: a list of 1 to MAX_SOURCES producers, each `{ address, machine? }`.
 * Each address passes the loopback guard of transport.js (it has no default here). A machine that
 * is absent, null or empty is this computer; any other value must be a valid machine name. Two
 * sources never share an address or a machine (this computer counts as one machine), so the rail
 * ID of each surface names one source. `address` or `machine` beside `sources` is refused.
 * Returns `{ ok: true, sources: [{ url, machine }] }` or `{ ok: false, error }`.
 */
export function sourcesOf(given) {
  const refused = (why) => ({ ok: false, error: clipLine(`The sources are refused: ${why}`) });
  if (Object.hasOwn(given, "address") || Object.hasOwn(given, "machine")) {
    return refused("give either sources, or address and machine, not both.");
  }
  const list = given.sources;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_SOURCES) {
    return refused(`give a list of 1 to ${MAX_SOURCES} sources.`);
  }
  const sources = [];
  for (const [index, entry] of list.entries()) {
    const n = index + 1;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return refused(`source ${n} is not an object.`);
    const address = checkAddress(entry.address);
    if (!address.ok) return refused(`source ${n}: ${address.error}`);
    const raw = entry.machine;
    const here = raw === undefined || raw === null || raw === "";
    const machine = here ? null : normalizeMachine(raw);
    if (!here && machine === null) return refused(`source ${n} names no valid machine.`);
    if (sources.some((s) => s.url === address.url)) return refused(`source ${n} has the address of an earlier source.`);
    if (sources.some((s) => s.machine === machine)) return refused(`source ${n} names the machine of an earlier source.`);
    sources.push({ url: address.url, machine });
  }
  return { ok: true, sources };
}

const closeReason = (error, fallback = UNCONFIRMED_CLOSE_FALLBACK) => {
  const text = typeof error === "string" ? error : String(error?.message ?? error ?? "");
  return clipLine(text.trim() || fallback);
};

/**
 * Coordinates the rail's Surfaces, Controls, link ownership, per-surface pending send states,
 * owner-triggered Reconnect, view handlers, connection state, space-filtered shown surfaces, and
 * window-bounded block height. `run("layout.resize", ...)` is called only when visibility or the
 * rounded target height changes.
 */
export class Rail {
  constructor({
    block = null,
    displayBlock = null,
    machine = null,
    machineProp = machine,
    sources = 1,
    place = "bottom",
    minOpenPx = MIN_OPEN_PX,
    maxOpenPx = MAX_OPEN_PX,
    closedPx = CLOSED_PX,
    minTerminalPx = MIN_TERMINAL_PX,
    minScrollBodyPx = MIN_SCROLL_BODY_PX,
    maxPinPx = MAX_PIN_PX,
    chromePx = CHROME_PX,
    actionStaleMs = ACTION_STALE_MS,
    reconnectDelayMs = 0,
    now = () => Date.now(),
    makeEditor = () => null,
    onEditorEvent = null,
    run = () => {},
    readContext = () => null,
  } = {}) {
    this.block = block;
    this.displayBlock = typeof displayBlock === "string" && displayBlock !== "" ? displayBlock : null;
    this.machine = machine === BY_SOURCE ? BY_SOURCE : normalizeMachine(machine);
    // The raw props.machine for the closed rule: an invalid name gives "not known" there (terminalState),
    // while the space rule (visibleSurfaces) reads it as this computer.
    this.machineProp = machineProp;
    this.place = place === "right" ? "right" : "bottom";
    this.activePlace = this.place;
    this.minOpenPx = minOpenPx;
    this.maxOpenPx = maxOpenPx;
    this.closedPx = closedPx;
    this.minTerminalPx = minTerminalPx;
    this.minScrollBodyPx = minScrollBodyPx;
    this.maxPinPx = maxPinPx;
    this.chromePx = chromePx;
    this.actionStaleMs = actionStaleMs;
    this.reconnectDelayMs = reconnectDelayMs;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.onEditorEvent = typeof onEditorEvent === "function" ? onEditorEvent : null;
    this.run = run;
    this.readContext = typeof readContext === "function" ? readContext : () => null;
    // Each source of the link keeps the surface limit of one connection.
    const count = Number.isInteger(sources) && sources > 1 ? Math.min(sources, MAX_SOURCES) : 1;
    const limits = count > 1 ? { ...STREAM_LIMITS, surfaces: STREAM_LIMITS.surfaces * count } : STREAM_LIMITS;
    this.surfaces = new Surfaces(limits, { keepUnsent: true });
    this.controls = new Controls(this.surfaces, makeEditor);

    this.link = null;
    this.linkKey = null;
    this.linkHandle = null;
    this.staleHandle = null;
    this.unretired = null;
    this.registry = null;
    this.closed = false;

    this.state = { kind: "connecting" };
    this.open = false;
    this.notice = null;

    // Unknown until the first state transition collapses or expands the block, so a stale saved
    // height from layouts/.state/ is reset to 0 px on startup.
    this.shown = null;
    this.heightPx = null;
    this.contentHeightPx = null;
    this.lastShownKey = "";
    this.lastSizingMode = "closed";
    this.unpinnedTokens = new Set();
    // Surface IDs that the owner dismissed (cards of closed coordinators). Kept while this Rail
    // lives, also across a reconnect; ended when the terminal is live again, or when a frame of
    // the producer deletes the surface or gives its ID a new lifetime. Never sent, never saved.
    this.dismissed = new Set();
    this.viewport = { height: null, zoom: 1, barsPx: DEFAULT_WINDOW_BARS_PX, titlebarPx: 0 };

    this.openGeneration = 0;
    this.surfaceFrameSeq = new Map();
    this.inFlightButtons = new Set();
    this.pendingSends = new Map();
    this.blockedNotes = new Map();
    this.pendingTimer = null;
    this.pendingArm = null;
    this.reconnectTrigger = null;
    this.endRun = null;
    /** The current `Link.run` of this view, `{ link, ended }`, so close() can wait for its pending read. */
    this.linkRun = null;
    this.runToken = 0;
    this.activeRunToken = null;
    this.pendingStart = null;
  }

  /** True while `link` is still the current link of this view and this view owns its registry slot. */
  isActiveLink(link) {
    if (this.closed || !link || this.link !== link) return false;
    if (this.registry && this.linkKey !== null && this.registry.get(this.linkKey) !== this.linkHandle) return false;
    return true;
  }

  /** True while this view still owns its block registry slot. */
  ownsBlock() {
    if (this.closed) return false;
    if (this.registry && this.linkKey !== null && this.registry.get(this.linkKey) !== this.linkHandle) return false;
    return this.link !== null || this.notice !== null;
  }

  /**
   * Stops this view's active link and any unretired prior link from an earlier build, racing both
   * against `deadline`. Keeps `unretired` set until the prior link confirms closed so a later hot
   * reload still waits for it before dialing.
   */
  stopHandle(deadline = null) {
    // End this view's runLink now: a reload can cancel the pending read of the old link, and a run
    // left suspended for ever must not keep its closures (reconnectTrigger) alive.
    try { this.endRun?.(); } catch { /* the run then ends with its link */ }
    const active = this.link;
    let own;
    if (active) {
      try {
        own = Promise.resolve(active.stop(deadline));
      } catch (error) {
        own = Promise.resolve({ closed: false, reason: closeReason(error) });
      }
    } else {
      own = Promise.resolve({ closed: true });
    }
    if (!this.unretired) return own;
    const prior = this.unretired;
    let waiting;
    try {
      waiting = Promise.resolve(prior.stop(deadline));
    } catch (error) {
      waiting = Promise.resolve({ closed: false, reason: closeReason(error) });
    }
    return waiting.then(
      (end) => {
        if (end?.closed === true) {
          if (this.unretired === prior) this.unretired = null;
          return own;
        }
        return { closed: false, reason: closeReason(end?.reason) };
      },
      (error) => ({ closed: false, reason: closeReason(error) }),
    );
  }

  /** Stops any previous handle registered for this block (used when a reloaded config is refused). */
  stopStale(registry, url = null, deadline = null) {
    const key = registryKey(this.block, url);
    if (!registry || key === null) return Promise.resolve({ closed: true });
    const stale = registry.get(key);
    if (!stale || stale === this.linkHandle) return Promise.resolve({ closed: true });
    let closing;
    try {
      closing = Promise.resolve(stale.stop(deadline));
    } catch (error) {
      closing = Promise.resolve({ closed: false, reason: closeReason(error) });
    }
    return closing.then(
      (end) => {
        if (end?.closed === true && registry.get(key) === stale) registry.delete(key);
        return end?.closed === true ? { closed: true } : { closed: false, reason: closeReason(end?.reason) };
      },
      (error) => ({ closed: false, reason: closeReason(error) }),
    );
  }

  /**
   * Registers `link` as this view's current link under a block-scoped handle in `registry`,
   * claiming ownership immediately and recording any prior handle so `runLink` waits for its
   * confirmed close before dialing.
   */
  attachLink(link, registry = null) {
    const key = registryKey(this.block, link?.url ?? null);
    const stale = registry && key !== null ? registry.get(key) ?? null : null;
    this.closed = false;
    this.link = link;
    this.linkKey = key;
    this.registry = registry;
    this.staleHandle = stale && stale !== this.linkHandle ? stale : null;
    this.unretired = this.staleHandle;
    this.activeRunToken = null;
    this.pendingStart = null;
    this.linkHandle = { stop: (deadline = null) => this.stopHandle(deadline) };
    if (registry && key !== null && link) registry.set(key, this.linkHandle);
    return link;
  }

  /** Cancels any armed pending-send timer. */
  clearPendingTimer() {
    const timer = this.pendingTimer;
    this.pendingTimer = null;
    try { timer?.cancel?.(); } catch { /* timer already settled */ }
  }

  /** Pending send status for `token`, or null if no button action is waiting on a reply. */
  pendingState(token) {
    return this.pendingSends.get(token) ?? null;
  }

  /** Milliseconds until the next pending send reaches `actionStaleMs`, or null when none wait. */
  nextPendingDelay(nowMs = this.now()) {
    if (!this.open || this.state.kind !== "connected") return null;
    let next = null;
    for (const entry of this.pendingSends.values()) {
      if (entry.stale) continue;
      const wait = Math.max(0, entry.startedAt + this.actionStaleMs - nowMs);
      next = next === null ? wait : Math.min(next, wait);
    }
    return next;
  }

  /** Marks any pending sends past `actionStaleMs` as stale (never drops surfaces or closes sockets). */
  markStalePending(nowMs = this.now()) {
    let changed = false;
    for (const entry of this.pendingSends.values()) {
      if (!entry.stale && nowMs - entry.startedAt >= this.actionStaleMs) {
        entry.stale = true;
        changed = true;
      }
    }
    return changed;
  }

  /** Transitions to the terminal unconfirmed-close notice so the rail does not sit collapsed silently. */
  failUnconfirmedClose(reason) {
    this.open = false;
    this.state = { kind: "failed", reason: closeReason(reason) };
    this.notice = closeReason(reason);
    this.clearPendingTimer();
    this.pendingSends.clear();
    this.blockedNotes.clear();
    this.inFlightButtons.clear();
    this.surfaces.clear();
    this.unpinnedTokens.clear();
    this.lastShownKey = "";
    this.lastSizingMode = "closed";
    this.contentHeightPx = null;
    this.syncControls();
    this.syncSize();
  }

  /**
   * Owner-initiated reconnect: drops surfaces, stops the current link unconditionally, waits for a
   * confirmed close, and opens a fresh link. When `expected` is provided (from a rendered Reconnect
   * control), acts only if the pending entry (`token`, optional `pending`) is still stale and the
   * current link is still `expected.link`. Returns true if claimed.
   */
  reconnect(expected = undefined) {
    if (!this.ownsBlock() || typeof this.reconnectTrigger !== "function") return false;
    if (expected !== undefined) {
      if (!expected || typeof expected !== "object") return false;
      const { token, link, pending } = expected;
      if (token === undefined || token === null || !link) return false;
      if (this.link !== link || !this.isActiveLink(link)) return false;
      const current = this.pendingSends.get(token);
      if (!current || !current.stale || current.link !== link) return false;
      if (pending !== undefined && current !== pending) return false;
      if (!this.isShownSurface(current.surfaceId, token)) return false;
    }
    return Boolean(this.reconnectTrigger());
  }

  /** True when the rail is stopped on an unconfirmed-close notice and no dial is running. */
  canConnectAnyway() {
    return (
      this.ownsBlock()
      && this.activeRunToken === null
      && this.notice !== null
      && this.state.kind === "failed"
      && !this.state.refused
    );
  }

  /**
   * Owner-initiated escape hatch after an unconfirmed close: forgets the unretired handle for this
   * block and starts one fresh link. Does nothing while a dial is already running or if the rail is
   * no longer on that unconfirmed-close notice.
   */
  connectAnyway({ makeLink = null, sleep, deadline, notify = () => {}, handle, spawn = null } = {}) {
    if (!this.canConnectAnyway()) return null;
    if (handle !== undefined && this.linkHandle !== handle) return null;
    if (typeof makeLink !== "function") return null;
    const next = makeLink();
    if (!next) return null;

    const failedNotice = this.notice;
    const failedState = this.state;
    this.runToken += 1;
    const token = this.runToken;
    this.activeRunToken = token;
    this.pendingStart = { link: next, token };
    this.staleHandle = null;
    this.unretired = null;
    this.link = next;
    this.linkHandle = { stop: (d = null) => this.stopHandle(d) };
    if (this.registry && this.linkKey !== null) {
      this.registry.set(this.linkKey, this.linkHandle);
    }
    this.notice = null;
    this.state = { kind: "connecting" };
    try {
      this.syncSize();
    } catch { /* resize failed; new link still starts */ }

    const start = (hooks) => this.runLink(next, { makeLink, ...hooks });
    if (typeof spawn === "function") {
      try {
        return spawn(start) ?? true;
      } catch (error) {
        // The host refused the task (for example at its task limit): no dial runs. Keep the line
        // and the control, so the owner can press again.
        if (this.pendingStart?.token === token) this.pendingStart = null;
        if (this.activeRunToken === token) {
          this.activeRunToken = null;
          this.notice = failedNotice;
          this.state = failedState;
          try {
            this.syncSize();
          } catch { /* the next render sizes the line */ }
        }
        return null;
      }
    }
    return start({ sleep, deadline, notify });
  }

  /**
   * Waits for the close of `stale`, the handle of the view that this one replaces, and returns its
   * end `{ closed, reason? }`. That close ends in the work of the closing view. On a live
   * layout.switch the host runs the promise jobs of that end inside the closing view's scope and
   * then releases that scope, which cancels each host call made there: a dial that went on from
   * `await stale.stop()` stayed pending for ever. So the end is only recorded here. With `tick(ms)`,
   * a timer of this task (the host resumes it in this view's scope), a confirmed end returns only
   * from such a tick, so the dial that follows starts in this view's work. An end that is not
   * confirmed returns at once: the refusal that follows makes no host call. Without `tick`, this
   * returns when the close ends.
   */
  async waitStaleClose(stale, link, { deadline = null, tick = null } = {}) {
    let stopping;
    try {
      stopping = Promise.resolve(stale.stop(deadline));
    } catch (error) {
      stopping = Promise.resolve({ closed: false, reason: closeReason(error) });
    }
    const closing = stopping.then((end) => end, (error) => ({ closed: false, reason: closeReason(error) }));
    if (typeof tick !== "function") return closing;

    let end = null;
    let timer = null;
    let wake = null;
    const woken = new Promise((resolve) => { wake = resolve; });
    // A stop of this view (stopHandle) ends the wait at once.
    const endWait = () => wake();
    this.endRun = endWait;
    closing.then((value) => {
      end = value;
      if (value?.closed !== true) wake();
    });
    try {
      for (let ticks = 0; ; ticks += 1) {
        if (!this.isActiveLink(link)) return end;
        if (end !== null && end.closed !== true) return end;
        if (ticks >= STALE_TICK_LIMIT) return { closed: false, reason: STALE_WAIT_FAILED };
        // Each tick is set from this view's work: here before the first await, then after a tick.
        try { timer = tick(STALE_TICK_MS); } catch { timer = null; }
        if (!timer) return { closed: false, reason: STALE_WAIT_FAILED };
        // A tick that rejects (the host refused the timer inside the promise, for example at its
        // task limit) never ran in this view's work: the wait fails, with no dial and no retry.
        const outcome = await Promise.race([
          Promise.resolve(timer).then(() => "fired", () => "failed"),
          woken.then(() => "woken"),
        ]);
        if (outcome === "woken") return end;
        timer = null;
        if (outcome === "failed") return { closed: false, reason: STALE_WAIT_FAILED };
        if (end?.closed === true) return end;
      }
    } finally {
      try { timer?.cancel?.(); } catch { /* the timer then ends on its own */ }
      if (this.endRun === endWait) this.endRun = null;
    }
  }

  /**
   * Runs `initialLink`. On hot reload or a live layout.switch, waits for any prior link recorded by
   * `attachLink` to confirm closed under `deadline` before dialing (see `waitStaleClose` for `tick`);
   * if close cannot be confirmed, shows a plain line and never dials. After a Button action, marks
   * that surface stale after `actionStaleMs` without
   * dropping anything; only an owner `reconnect()` drops surfaces, stops the link unconditionally,
   * confirms the close, and opens a replacement link via `makeLink`.
   */
  async runLink(initialLink, { makeLink = null, sleep, deadline, tick = null, notify = () => {} } = {}) {
    let token;
    if (this.pendingStart && this.pendingStart.link === initialLink) {
      token = this.pendingStart.token;
      this.pendingStart = null;
    } else {
      this.runToken += 1;
      token = this.runToken;
      this.activeRunToken = token;
    }
    const releaseRun = () => {
      if (this.activeRunToken === token) this.activeRunToken = null;
    };

    try {
      let link = initialLink;
      if (!this.isActiveLink(link)) return;
      const stale = this.staleHandle;
      this.staleHandle = null;
      if (stale) {
        const end = await this.waitStaleClose(stale, link, { deadline, tick });
        if (!this.isActiveLink(link) || link.stopped) return;
        if (end?.closed !== true) {
          releaseRun();
          this.failUnconfirmedClose(end?.reason);
          try { notify(); } catch { /* ignore */ }
          return;
        }
        if (this.unretired === stale) this.unretired = null;
      }

      while (this.isActiveLink(link)) {
        let reconnecting = false;
        let stopWork = null;
        let resolveStopDone = null;
        const stopDone = new Promise((resolve) => { resolveStopDone = resolve; });
        let stopped = false;
        let resolveEnded = null;
        const ended = new Promise((resolve) => { resolveEnded = resolve; });
        const endRun = () => {
          stopped = true;
          resolveEnded();
        };

        const armPending = () => {
          this.clearPendingTimer();
          if (reconnecting || !this.isActiveLink(link) || typeof deadline !== "function") return;
          const delay = this.nextPendingDelay();
          if (delay === null) return;
          let timer = null;
          try { timer = deadline(delay); } catch { return; }
          if (!timer) return;
          this.pendingTimer = timer;
          Promise.resolve(timer).then(() => {
            if (this.pendingTimer !== timer) return;
            this.pendingTimer = null;
            if (reconnecting || !this.isActiveLink(link)) return;
            if (this.markStalePending()) {
              try { notify(); } catch { /* ignore */ }
            }
            armPending();
          }, () => {});
        };

        const triggerReconnect = () => {
          if (reconnecting || !this.isActiveLink(link)) return false;
          reconnecting = true;
          this.clearPendingTimer();
          // Start stopping the link unconditionally before external resize or notify calls can throw.
          try {
            stopWork = link.stop(deadline);
          } catch (error) {
            stopWork = Promise.resolve({ closed: false, reason: closeReason(error) });
          }
          Promise.resolve(stopWork).then(
            (end) => resolveStopDone(end),
            (error) => resolveStopDone({ closed: false, reason: closeReason(error) }),
          );
          try {
            this.onState({ kind: "closed", reason: "Reconnecting." });
          } catch { /* resize failed; socket stop is already claimed */ }
          try {
            notify();
          } catch { /* notify failed; socket stop is already claimed */ }
          return true;
        };

        this.pendingArm = armPending;
        this.reconnectTrigger = triggerReconnect;
        this.endRun = endRun;
        try {
          const runPromise = link.run({
            sleep,
            deadline,
            onState: (state) => {
              if (!this.isActiveLink(link)) return;
              if (reconnecting && typeof makeLink === "function" && state.kind !== "failed") return;
              if (state.kind === "failed" && !reconnecting) releaseRun();
              this.onState(state);
              try { notify(); } catch { /* ignore */ }
            },
            onOpen: () => {
              if (reconnecting || !this.isActiveLink(link)) return;
              this.onOpen();
              try { notify(); } catch { /* ignore */ }
            },
            onFrame: (data) => {
              if (reconnecting || !this.isActiveLink(link)) return;
              this.onFrame(data);
              armPending();
              try { notify(); } catch { /* ignore */ }
            },
            // Only a link with sources (sources.js) calls it: one source lost its socket, another is open.
            onDrop: (test) => {
              if (reconnecting || !this.isActiveLink(link)) return;
              if (this.dropSurfaces(test)) {
                try { notify(); } catch { /* ignore */ }
              }
            },
          });
          this.linkRun = { link, ended: runPromise.then(() => {}, () => {}) };
          await Promise.race([
            runPromise,
            stopDone.then((end) => (end?.closed === true ? runPromise : end)),
            ended,
          ]);
        } finally {
          if (this.pendingArm === armPending) {
            this.pendingArm = null;
            this.clearPendingTimer();
          }
          if (this.reconnectTrigger === triggerReconnect) {
            this.reconnectTrigger = null;
          }
          if (this.endRun === endRun) this.endRun = null;
        }

        if (stopped) break;
        if (!reconnecting || !this.isActiveLink(link) || typeof makeLink !== "function") break;

        let end;
        if (stopWork) {
          try {
            end = await stopWork;
          } catch (error) {
            end = { closed: false, reason: closeReason(error) };
          }
        } else {
          end = { closed: false, reason: UNCONFIRMED_CLOSE_FALLBACK };
        }
        if (!this.isActiveLink(link)) break;
        if (end?.closed !== true || link.state.kind === "failed") {
          releaseRun();
          this.failUnconfirmedClose(end?.reason || link.state.reason);
          try { notify(); } catch { /* ignore */ }
          break;
        }
        if (this.reconnectDelayMs > 0 && typeof sleep === "function") {
          await sleep(this.reconnectDelayMs);
          if (!this.isActiveLink(link)) break;
        }
        const next = makeLink();
        if (!next) break;
        this.link = next;
        link = next;
      }
    } finally {
      releaseRun();
    }
  }

  /** Detaches this view, stops its link (and any unretired prior link), and releases native editors. */
  async close(deadline = null) {
    this.closed = true;
    this.activeRunToken = null;
    this.pendingStart = null;
    this.clearPendingTimer();
    this.pendingArm = null;
    this.reconnectTrigger = null;
    this.pendingSends.clear();
    this.blockedNotes.clear();
    this.inFlightButtons.clear();
    const handle = this.linkHandle;
    const registry = this.registry;
    const key = this.linkKey;
    // An open socket has a pending read, which fails once the close is confirmed. Waiting for the
    // run of the link to end lets that read settle before the host releases this view, which would
    // otherwise name it as a stranded task. A run in a wait between connections is not waited for.
    const run = this.linkRun?.link === this.link && this.link?.current ? this.linkRun.ended : null;
    const closing = handle ? handle.stop(deadline) : Promise.resolve({ closed: true });
    this.unpinnedTokens.clear();
    this.lastShownKey = "";
    this.lastSizingMode = "closed";
    this.contentHeightPx = null;
    this.release();
    let end;
    try {
      end = await closing;
    } catch (error) {
      end = { closed: false, reason: closeReason(error) };
    }
    if (end?.closed === true) {
      this.link = null;
      if (handle && registry && key !== null && registry.get(key) === handle) {
        registry.delete(key);
      }
      if (run) await run;
    }
    return end;
  }

  /** Effective height bounds for the current viewport and zoom. */
  heightBounds() {
    return windowHeightBounds({
      maxOpenPx: this.maxOpenPx,
      minOpenPx: this.minOpenPx,
      viewportHeightPx: this.viewport.height,
      zoom: this.viewport.zoom,
      barsPx: this.viewport.barsPx,
      minTerminalPx: this.minTerminalPx,
      titlebarPx: this.viewport.titlebarPx,
      chromePx: this.chromePx,
      maxPinPx: this.maxPinPx,
      minScrollBodyPx: this.minScrollBodyPx,
      ensureUsable: this.place === "right" && this.activePlace === "bottom",
    });
  }

  /** Effective designed-px height for a single two-column surface at the current viewport and zoom. */
  twoColumnHeightPx() {
    return twoColumnHeight({
      viewportHeightPx: this.viewport.height,
      zoom: this.viewport.zoom,
      barsPx: this.viewport.barsPx,
      minTerminalPx: this.minTerminalPx,
      titlebarPx: this.viewport.titlebarPx,
      ensureUsable: this.place === "right" && this.activePlace === "bottom",
    });
  }

  /**
   * Updates viewport metrics (`height`, `zoom`, `barsPx`, `titlebarPx`), keeping the last valid
   * height (and other metrics) while a reading is missing or invalid, resizes the rail if the
   * bounded target height changed, and returns true when effective bounds changed.
   */
  setViewport({ height = null, zoom, barsPx, titlebarPx } = {}) {
    const validHeight = typeof height === "number" && Number.isFinite(height) && height > 0 ? height : null;
    // With no valid height in this reading, the last valid bound stays whole: a new zoom or bar
    // size must not move it against an old height.
    if (validHeight === null && this.viewport.height !== null && this.viewport.height !== undefined) return false;
    const nextHeight = validHeight ?? this.viewport.height;
    const nextZoom = typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0 ? zoom : this.viewport.zoom;
    const nextBars = typeof barsPx === "number" && Number.isFinite(barsPx) && barsPx >= 0 ? barsPx : this.viewport.barsPx;
    const nextTitle = typeof titlebarPx === "number" && Number.isFinite(titlebarPx) && titlebarPx >= 0 ? titlebarPx : this.viewport.titlebarPx;
    const prevBounds = this.heightBounds();
    const prevTwoCol = this.twoColumnHeightPx();
    const changedInput = (
      this.viewport.height !== nextHeight
      || this.viewport.zoom !== nextZoom
      || this.viewport.barsPx !== nextBars
      || this.viewport.titlebarPx !== nextTitle
    );
    if (!changedInput) return false;
    this.viewport = { height: nextHeight, zoom: nextZoom, barsPx: nextBars, titlebarPx: nextTitle };
    const nextBounds = this.heightBounds();
    const nextTwoCol = this.twoColumnHeightPx();
    const shown = this.shownSurfaces();
    const isSingleTwoCol = shown.length === 1 && isTwoColumnSurface(shown[0]);
    if (this.ownsBlock()) this.syncSize(shown);
    return (
      prevBounds.maxPx !== nextBounds.maxPx
      || prevBounds.minPx !== nextBounds.minPx
      || prevBounds.pinLimitPx !== nextBounds.pinLimitPx
      || prevBounds.zoom !== nextBounds.zoom
      || (isSingleTwoCol && prevTwoCol !== nextTwoCol)
    );
  }

  /** All live surfaces that should show in the current space, in creation order. */
  shownSurfaces(context = this.readContext()) {
    // A question of a live coordinator is never hidden: its terminal live again ends the dismissal,
    // also while the socket is down. A lost socket alone does not end it.
    for (const id of this.dismissed) {
      if (terminalState(id, context, this.machineProp) === "live") this.dismissed.delete(id);
    }
    if (!this.open || this.state.kind !== "connected") return [];
    const shown = visibleSurfaces(this.surfaces.list(), context, this.machine);
    return this.dismissed.size === 0 ? shown : shown.filter((surface) => !this.dismissed.has(surface.id));
  }

  /** True when the terminal of `surfaceId` is proven closed (see terminalState). */
  isClosedSurface(surfaceId, context = this.readContext()) {
    return terminalState(surfaceId, context, this.machineProp) === "closed";
  }

  /**
   * The owner's Dismiss of the card of a closed coordinator: hides that surface ID in this rail.
   * Acts only while that surface lifetime shows and its terminal is proven closed. Sends nothing
   * to the producer and changes no other surface. Returns true when dismissed.
   */
  dismiss(surfaceId, token) {
    if (!this.ownsBlock()) return false;
    const context = this.readContext();
    if (!this.shownSurfaces(context).some((s) => s.id === surfaceId && s.token === token)) return false;
    if (!this.isClosedSurface(surfaceId, context)) return false;
    this.dismissed.add(surfaceId);
    this.syncSize(this.shownSurfaces(context));
    return true;
  }

  /** Identity key of the currently shown set (lifetime tokens joined by ","). */
  shownKey(context = this.readContext()) {
    return shownKey(this.shownSurfaces(context));
  }

  /** True when the rail is open, connected, and currently displays the given surface lifetime. */
  isShownSurface(surfaceId, token) {
    return this.shownSurfaces().some((surface) => surface.id === surfaceId && surface.token === token);
  }

  /**
   * Synchronizes the shown set during render for a live space/pane snapshot. Clears stale measured
   * height whenever the shown set changes and collapses the block immediately when nothing shows
   * (unless an unconfirmed-close notice is active).
   */
  syncContext(context) {
    const shown = this.shownSurfaces(context);
    const key = shown.length > 0 ? shownKey(shown) : (this.notice ? "notice" : "");
    const mode = sizingMode(shown, this.notice);
    if (key !== this.lastShownKey || mode !== this.lastSizingMode) {
      this.lastShownKey = key;
      this.lastSizingMode = mode;
      this.contentHeightPx = null;
    }
    if ((shown.length === 0 || mode === "fixed" || this.activePlace === "right") && this.ownsBlock()) {
      this.syncSize(shown);
    }
    return shown;
  }

  /** Switches active placement (`"right"` or `"bottom"` fallback under the terminal). */
  setEffectivePlace(place) {
    const next = place === "right" ? "right" : "bottom";
    if (this.activePlace === next) return false;
    this.activePlace = next;
    this.shown = null;
    this.heightPx = null;
    this.contentHeightPx = null;
    return true;
  }

  /** Records the right-rail display block id so close/space-switch collapses it alongside `block`. */
  setDisplayBlock(id) {
    this.displayBlock = typeof id === "string" && id !== "" ? id : null;
  }

  /** Wires native TextField/Textarea/Slider events to local controls only (never sends). */
  wireEditor(state, { slider }, entry) {
    const notify = (cx) => {
      cx?.notify?.();
      try { this.onEditorEvent?.(); } catch { /* ignore */ }
    };
    if (slider) {
      state.on("change", (next, cx) => {
        if (this.isShownSurface(entry.surfaceId, entry.token) && this.controls.slide(entry, next)) notify(cx);
      });
      return state;
    }
    state.on("focus", (_e, cx) => {
      if (this.isShownSurface(entry.surfaceId, entry.token)) {
        const was = entry.focused;
        this.controls.focus(entry);
        if (!was && entry.focused) notify(cx);
      }
    });
    state.on("blur", (_e, cx) => {
      const was = entry.focused;
      const changed = this.controls.blur(entry);
      if (changed || was) notify(cx);
    });
    state.on("change", (_e, cx) => {
      if (this.isShownSurface(entry.surfaceId, entry.token) && this.controls.change(entry)) notify(cx);
    });
    return state;
  }

  /** Local-only input change (ChoicePicker, CheckBox): never sends. */
  choose(surface, componentId, value, generation, cx) {
    if (!this.isShownSurface(surface.id, surface.token)) return false;
    const live = this.surfaces.current(surface.id, surface.token, generation);
    if (!live || !writeInput(live, componentId, value, this.surfaces.limits)) return false;
    this.syncControls(live.token);
    cx?.notify?.();
    return true;
  }

  /** Local-only tab switch: never sends. */
  tab(surface, componentId, key, index, generation, cx) {
    if (!this.isShownSurface(surface.id, surface.token)) return false;
    const live = this.surfaces.current(surface.id, surface.token, generation);
    if (!live || !selectTab(live, componentId, index, this.surfaces.limits, key)) return false;
    this.syncControls(live.token);
    cx?.notify?.();
    return true;
  }

  /**
   * Button dispatch: sends only while `at` is still a shown surface, the link is active, and no
   * earlier Button action on this surface is still waiting for a reply. A second press on a
   * waiting surface sends nothing and explains why until a frame for that surface arrives or the
   * owner reconnects.
   */
  async pressButton(at, componentId, generation, cx) {
    if (!this.isShownSurface(at.surfaceId, at.token)) return null;
    const link = this.link;
    if (link && !this.isActiveLink(link)) return null;

    const existing = this.pendingSends.get(at.token);
    if (existing || this.inFlightButtons.has(at.token)) {
      const why = existing?.stale
        ? "Not sent: still waiting for a reply from the producer. Press Reconnect to reset the connection."
        : "Not sent: waiting for the producer's reply to the previous action.";
      if (existing) existing.blocked = why;
      const live = this.surfaces.current(at.surfaceId, at.token);
      if (live) {
        const noteText = clipLine(why);
        live.notes.set(componentId, noteText);
        let notes = this.blockedNotes.get(at.token);
        if (!notes) {
          notes = new Map();
          this.blockedNotes.set(at.token, notes);
        }
        notes.set(componentId, noteText);
      }
      cx?.notify?.();
      return null;
    }

    this.inFlightButtons.add(at.token);
    const openGen = this.openGeneration;
    const frameSeq = this.surfaceFrameSeq.get(at.surfaceId) ?? 0;
    let sent = null;
    try {
      sent = await press(this.surfaces, link, { ...at, componentId, generation }, () => cx?.notify?.());
    } finally {
      this.inFlightButtons.delete(at.token);
    }

    if (
      sent !== null
      && this.open
      && this.state.kind === "connected"
      && this.isActiveLink(link)
      && this.openGeneration === openGen
      && (this.surfaceFrameSeq.get(at.surfaceId) ?? 0) === frameSeq
      && this.surfaces.current(at.surfaceId, at.token)
    ) {
      this.pendingSends.set(at.token, {
        surfaceId: at.surfaceId,
        token: at.token,
        link,
        actionName: sent.action?.name ?? null,
        startedAt: this.now(),
        stale: false,
        blocked: null,
      });
      this.pendingArm?.();
      cx?.notify?.();
    }
    return sent;
  }

  /**
   * Moves keyboard focus to the retained text editor `controlKey` of `surface` when that surface
   * lifetime is still shown, still at the draw `generation` of the press, and the editor is still
   * live. Never throws on a stale or released handle; returns true when `.focus()` succeeded.
   */
  focusInput(surface, controlKey, generation) {
    if (!surface || typeof controlKey !== "string" || controlKey === "" || !Number.isInteger(generation)) return false;
    if (!this.isShownSurface(surface.id, surface.token)) return false;
    if (!this.surfaces.current(surface.id, surface.token, generation)) return false;
    const entry = this.controls.map.get(controlKey);
    if (!entry || entry.kind !== "textField" || entry.token !== surface.token || entry.surfaceId !== surface.id) {
      return false;
    }
    const state = entry.state;
    if (!state || typeof state.focus !== "function") return false;
    try {
      state.focus();
      return true;
    } catch {
      return false;
    }
  }

  /** View event handlers passed to drawNode() for one rendered surface. */
  surfaceHandlers(surface) {
    const at = { surfaceId: surface.id, token: surface.token };
    return {
      onButton: (componentId, generation, cx) => cx.spawn(async (cx) => {
        await this.pressButton(at, componentId, generation, cx);
      }),
      onCheck: (componentId, checked, generation, cx) => this.choose(surface, componentId, checked, generation, cx),
      onPick: (componentId, value, generation, cx) => this.choose(surface, componentId, [value], generation, cx),
      onTab: (componentId, key, index, generation, cx) => this.tab(surface, componentId, key, index, generation, cx),
      onFocusInput: (controlKey, generation) => this.focusInput(surface, controlKey, generation),
    };
  }

  /** True when the socket is open and connected and at least one surface shows in the active space. */
  isVisible() {
    return this.shownSurfaces().length > 0;
  }

  /** True while any retained text editor in this rail holds keyboard focus. */
  hasFocusedInput() {
    for (const entry of this.controls.map.values()) {
      if (entry.focused) return true;
    }
    return false;
  }

  /** True while the live surface lifetime `token` has switched to whole-surface scrolling. */
  isUnpinned(token) {
    return this.unpinnedTokens.has(token);
  }

  /**
   * True when the sole surface `token` may keep its leading header pinned for the current window
   * height bounds and optional measured header height (logical px).
   */
  canPin(token, measuredHeaderPx = null) {
    if (this.isUnpinned(token)) return false;
    const { pinLimitPx } = this.heightBounds();
    if (pinLimitPx <= 0) return false;
    if (typeof measuredHeaderPx === "number" && Number.isFinite(measuredHeaderPx)) {
      return measuredHeaderPx <= pinLimitPx;
    }
    return true;
  }

  /** Marks the sole shown surface lifetime `token` as unpinned for the rest of its lifetime. */
  unpinSurface(token) {
    if (!this.ownsBlock()) return false;
    const shown = this.shownSurfaces();
    if (shown.length !== 1 || shown[0].token !== token) return false;
    if (this.unpinnedTokens.has(token)) return false;
    this.unpinnedTokens.add(token);
    return true;
  }

  /** Drops unpinned, pending-send, and blocked-note memory for any surface lifetime that is no longer live. */
  pruneLifetimes() {
    if (this.unpinnedTokens.size === 0 && this.pendingSends.size === 0 && this.blockedNotes.size === 0) return;
    const live = new Set(this.surfaces.list().map((surface) => surface.token));
    for (const token of this.unpinnedTokens) {
      if (!live.has(token)) this.unpinnedTokens.delete(token);
    }
    for (const token of this.pendingSends.keys()) {
      if (!live.has(token)) this.pendingSends.delete(token);
    }
    for (const token of this.blockedNotes.keys()) {
      if (!live.has(token)) this.blockedNotes.delete(token);
    }
  }

  /** Records the latest post-layout content+chrome height (logical px) and resizes the block if needed. */
  setContentHeight(contentPx, key = undefined) {
    if (!this.ownsBlock()) return false;
    const shown = this.shownSurfaces();
    const mode = sizingMode(shown, this.notice);
    if (mode !== "measured") return false;
    if (shown.length === 0) {
      if (key !== undefined && String(key) !== "notice") return false;
      this.lastShownKey = "notice";
      this.lastSizingMode = "measured";
      this.contentHeightPx = contentPx;
      return this.syncSize(shown);
    }
    const currentKey = shownKey(shown);
    if (key !== undefined && currentKey !== String(key)) return false;
    this.lastShownKey = currentKey;
    this.lastSizingMode = "measured";
    this.contentHeightPx = contentPx;
    return this.syncSize(shown);
  }

  /** Updates block height via layout.resize only when visibility or rounded target height changes. */
  syncSize(shown = this.shownSurfaces()) {
    const key = shown.length > 0 ? shownKey(shown) : (this.notice ? "notice" : "");
    const mode = sizingMode(shown, this.notice);
    if (key !== this.lastShownKey || mode !== this.lastSizingMode) {
      this.lastShownKey = key;
      this.lastSizingMode = mode;
      this.contentHeightPx = null;
    }
    // In right-rail mode, collapse both the host block and any separate right-rail display block
    // to 0 px when no surface shows (resetting any stale saved height on startup). While surfaces
    // show, syncRightRail owns open sizing unless right-rail placement fell back to bottom mode
    // (`activePlace === "bottom"`), in which case the standard bottom-strip sizing runs below.
    if (this.place === "right" && shown.length === 0) {
      this.activePlace = "right";
      this.contentHeightPx = null;
      if (this.shown === false && this.heightPx === this.closedPx) return false;
      this.shown = false;
      this.heightPx = this.closedPx;
      if (this.block !== null) {
        this.run("layout.resize", { id: this.block, px: this.closedPx });
      }
      if (this.displayBlock !== null && this.displayBlock !== this.block) {
        this.run("layout.resize", { id: this.displayBlock, px: this.closedPx });
      }
      return true;
    }
    if (this.activePlace === "right") {
      this.shown = true;
      return false;
    }
    const bounds = this.heightBounds();
    if (shown.length === 0) {
      if (this.notice) {
        const designed = this.contentHeightPx === null ? bounds.minPx : this.contentHeightPx / bounds.zoom;
        const target = railHeight(designed, { minPx: bounds.minPx, maxPx: bounds.maxPx });
        if (this.shown === true && this.heightPx === target) return false;
        this.shown = true;
        this.heightPx = target;
        if (this.block !== null) {
          this.run("layout.resize", { id: this.block, px: target });
        }
        return true;
      }
      this.contentHeightPx = null;
      if (this.shown === false && this.heightPx === this.closedPx) return false;
      this.shown = false;
      this.heightPx = this.closedPx;
      if (this.block !== null) {
        this.run("layout.resize", { id: this.block, px: this.closedPx });
      }
      return true;
    }
    if (shown.length === 1 && isTwoColumnSurface(shown[0])) {
      const target = this.twoColumnHeightPx();
      if (this.shown === true && this.heightPx === target) {
        return false;
      }
      this.shown = true;
      this.heightPx = target;
      if (this.block !== null) {
        this.run("layout.resize", { id: this.block, px: target });
      }
      return true;
    }
    if (this.contentHeightPx === null) return false;
    const target = railHeight(this.contentHeightPx / bounds.zoom, { minPx: bounds.minPx, maxPx: bounds.maxPx });
    if (this.shown === true && this.heightPx === target) {
      return false;
    }
    this.shown = true;
    this.heightPx = target;
    if (this.block !== null) {
      this.run("layout.resize", { id: this.block, px: target });
    }
    return true;
  }

  /** Link state transition from transport.js `onState`. */
  onState(state) {
    this.state = state;
    if (state.kind !== "connected") {
      this.open = false;
      this.clearPendingTimer();
      this.pendingSends.clear();
      this.blockedNotes.clear();
      this.inFlightButtons.clear();
      if (state.kind === "failed" && !state.refused) {
        this.notice = closeReason(state.reason);
      } else if (state.kind !== "failed") {
        this.notice = null;
      }
      if (DISCONNECTED.has(state.kind)) {
        this.surfaces.clear();
        this.unpinnedTokens.clear();
        this.lastShownKey = "";
        this.lastSizingMode = "closed";
        this.contentHeightPx = null;
        this.syncControls();
      }
    }
    this.syncSize();
  }

  /** New open socket from transport.js `onOpen`. */
  onOpen() {
    this.surfaces.clear();
    this.unpinnedTokens.clear();
    this.pendingSends.clear();
    this.blockedNotes.clear();
    this.inFlightButtons.clear();
    this.surfaceFrameSeq.clear();
    this.notice = null;
    this.lastShownKey = "";
    this.lastSizingMode = "closed";
    this.contentHeightPx = null;
    this.openGeneration += 1;
    this.syncControls();
    this.open = true;
    this.syncSize();
  }

  /**
   * One source of a link with sources (sources.js) lost its socket while another source is still
   * open: drops each surface whose rail ID passes `test`, with its pending send, notes and drafts,
   * as onState drops all surfaces when the only socket closes. The owner's dismissals stay, as they
   * stay across a reconnect. Returns true when a surface was dropped.
   */
  dropSurfaces(test) {
    if (typeof test !== "function") return false;
    let dropped = false;
    for (const surface of this.surfaces.list()) {
      let match = false;
      try { match = test(surface.id) === true; } catch { match = false; }
      if (!match) continue;
      // Surfaces has no delete outside a frame; a frame would end the dismissal (onFrame).
      this.surfaces.map.delete(surface.id);
      this.surfaceFrameSeq.set(surface.id, (this.surfaceFrameSeq.get(surface.id) ?? 0) + 1);
      dropped = true;
    }
    if (!dropped) return false;
    this.pruneLifetimes();
    this.syncControls();
    this.syncSize();
    return true;
  }

  /** Incoming frame from transport.js `onFrame`. */
  onFrame(data) {
    // The lifetime of each dismissed surface before the frame. A frame that deletes it, or gives its
    // ID a new lifetime (deleteSurface then createSurface), ends the dismissal. An ID with no
    // lifetime before the frame (a new connection) keeps it: its createSurface is the replay.
    const dismissedTokens = new Map();
    for (const id of this.dismissed) {
      const surface = this.surfaces.get(id);
      if (surface) dismissedTokens.set(id, surface.token);
    }
    let applied = null;
    try {
      applied = this.controls.frame(data);
    } catch {
      this.surfaces.error = "A frame or its text fields could not be applied.";
    }
    if (applied?.ok) {
      const changed = new Set(applied.changed);
      for (const id of changed) {
        this.surfaceFrameSeq.set(id, (this.surfaceFrameSeq.get(id) ?? 0) + 1);
        const live = this.surfaces.get(id);
        if (dismissedTokens.has(id) && live?.token !== dismissedTokens.get(id)) this.dismissed.delete(id);
        const notes = live ? this.blockedNotes.get(live.token) : null;
        if (notes) {
          for (const [componentId, noteText] of notes) {
            if (live.notes.get(componentId) === noteText) live.notes.delete(componentId);
          }
          this.blockedNotes.delete(live.token);
        }
      }
      for (const [token, entry] of this.pendingSends) {
        if (changed.has(entry.surfaceId)) this.pendingSends.delete(token);
      }
      this.pruneLifetimes();
    }
    this.syncSize();
    return applied;
  }

  syncControls(token) {
    try {
      this.controls.sync(token);
    } catch {
      this.surfaces.error = "The text fields could not be updated.";
    }
  }

  release() {
    this.controls.releaseAll();
  }
}
