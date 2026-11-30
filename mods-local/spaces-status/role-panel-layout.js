// Pure sizing and drag rules for the inline Role models panel inside spaces-status.
// No "herdr" or "gpui-kit" imports so Node unit tests can import it directly.

import { HAIRLINE_SHAPES } from "../_lib/shapes.js";

/** Shared-state key storing the chosen Role models panel height (px), or null for natural height. */
export const PANEL_HEIGHT_KEY = "role-set.panel-height";

/** Press zone height for the drag line (10 px, matching the widened layout-boundary drag zone). */
export const DRAG_HANDLE_HEIGHT = 10;

/** Outer vertical border of #role-panel (`border_1()` = 1 px top + 1 px bottom). */
export const PANEL_BORDER_PX = 2;

/** Fallback natural panel height before the first layout measurement (matches existing default). */
export const DEFAULT_NATURAL_PANEL_HEIGHT = 140;

// Fallback title-row heights derived from role-set-panel.js (`text_size(11)` in pill, `text_size(12)` in hairline).
// Live renders measure `#role-panel-title` via `on_size_change` and pass it into `rolePanelMetrics`.
export const FALLBACK_TITLE_HEIGHT_PILL = 16;
export const FALLBACK_TITLE_HEIGHT_HAIRLINE = 18;

/**
 * Vertical spacing and minimum height of the Role models panel for a look.
 * Minimum height = outer border (2) + top card padding + whole title row + gap below title row,
 * so the title row stays completely visible with clean bottom breathing room and no clipped tile peek.
 */
export function rolePanelMetrics(hairline, measuredTitleHeight = null) {
  const pad = hairline ? 7 : 8;
  const gap = hairline ? HAIRLINE_SHAPES.gap : 6;
  const topGap = hairline ? HAIRLINE_SHAPES.gap : 8;
  const bottomPad = hairline ? 8 : 6;
  const fallbackTitle = hairline ? FALLBACK_TITLE_HEIGHT_HAIRLINE : FALLBACK_TITLE_HEIGHT_PILL;
  const titleHeight = typeof measuredTitleHeight === "number" && Number.isFinite(measuredTitleHeight) && measuredTitleHeight > 0
    ? Math.ceil(measuredTitleHeight)
    : fallbackTitle;
  return {
    pad,
    gap,
    topGap,
    bottomPad,
    chrome: topGap + bottomPad,
    titleHeight,
    minPanelHeight: PANEL_BORDER_PX + pad + titleHeight + gap,
  };
}

function sanitizePositive(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : fallback;
}

function sanitizeNonNegative(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

/**
 * Validates a saved panel height against the natural and minimum panel heights.
 * Any non-number, non-finite, negative, or >= natural height value counts as no saved height (`null`).
 * Smaller non-negative values clamp up to the title-row minimum (capped at natural).
 */
export function normalizeSavedPanelHeight(raw, { naturalPanelHeight = DEFAULT_NATURAL_PANEL_HEIGHT, minPanelHeight = rolePanelMetrics(false).minPanelHeight } = {}) {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  const natural = sanitizePositive(naturalPanelHeight, DEFAULT_NATURAL_PANEL_HEIGHT);
  if (raw >= natural) return null;
  const effectiveMin = Math.min(natural, sanitizePositive(minPanelHeight, rolePanelMetrics(false).minPanelHeight));
  const clamped = Math.max(effectiveMin, Math.round(raw));
  return clamped >= natural ? null : clamped;
}

/**
 * Pure layout rule for the Spaces body when the inline Role models panel is open.
 *
 * Inputs:
 * - `bodyHeight`: measured height of the Spaces body below its header (px), or null before layout.
 * - `listMinHeight`: minimum height to keep for the spaces list (one selected row + padding, capped at list content).
 * - `naturalPanelHeight`: natural unclipped outer height of `#role-panel` (px).
 * - `savedHeight`: raw saved (or active drag) height (px), or null/undefined for natural height.
 * - `minPanelHeight`: smallest card height that keeps the title row whole.
 * - `panelChrome`: vertical spacing around `#role-panel` (`topGap + bottomPad`, default 14).
 *
 * Output:
 * - `scrollMode`: `"split"` (list scrolls alone above the panel) or `"combined"` (list and whole panel scroll together).
 * - `combinedScroll`: boolean equivalent of `scrollMode === "combined"`.
 * - `panelHeight`: rendered outer height of `#role-panel` (natural height in combined mode or when unsaved).
 * - `panelOuterHeight`: `panelHeight + panelChrome`.
 * - `panelScrolls`: true only in split mode when `panelHeight < natural`.
 * - `listHeight`: height of the spaces list region above the bottom-anchored panel in split mode, or null when unmeasured / combined.
 * - `minPanelHeight`: effective minimum height (<= natural).
 * - `maxPanelHeight`: largest height reachable in split mode while keeping `listMinHeight` (<= natural).
 * - `hasSavedHeight`: true when a valid saved height lower than natural was applied.
 */
export function computeRolePanelLayout({
  bodyHeight = null,
  listMinHeight = 0,
  naturalPanelHeight = DEFAULT_NATURAL_PANEL_HEIGHT,
  savedHeight = null,
  minPanelHeight = rolePanelMetrics(false).minPanelHeight,
  panelChrome = 14,
} = {}) {
  const natural = sanitizePositive(naturalPanelHeight, DEFAULT_NATURAL_PANEL_HEIGHT);
  const effectiveMin = Math.min(natural, sanitizePositive(minPanelHeight, rolePanelMetrics(false).minPanelHeight));
  const chrome = sanitizeNonNegative(panelChrome, 14);
  const listMin = sanitizeNonNegative(listMinHeight, 0);
  const body = typeof bodyHeight === "number" && Number.isFinite(bodyHeight) && bodyHeight >= 0 ? bodyHeight : null;

  const saved = normalizeSavedPanelHeight(savedHeight, {
    naturalPanelHeight: natural,
    minPanelHeight: effectiveMin,
  });
  const desired = saved !== null ? saved : natural;
  const desiredOuter = desired + chrome;
  const maxByBody = body !== null ? Math.floor(body - listMin - chrome) : natural;
  const maxPanelHeight = Math.min(natural, Math.max(effectiveMin, maxByBody));
  const combinedScroll = body !== null && body < (listMin + desiredOuter);

  if (combinedScroll) {
    return {
      scrollMode: "combined",
      combinedScroll: true,
      panelHeight: natural,
      panelOuterHeight: natural + chrome,
      panelScrolls: false,
      listHeight: null,
      minPanelHeight: effectiveMin,
      maxPanelHeight,
      hasSavedHeight: saved !== null,
    };
  }

  return {
    scrollMode: "split",
    combinedScroll: false,
    panelHeight: desired,
    panelOuterHeight: desiredOuter,
    panelScrolls: desired < natural,
    listHeight: body !== null ? Math.max(0, body - desiredOuter) : null,
    minPanelHeight: effectiveMin,
    maxPanelHeight,
    hasSavedHeight: saved !== null,
  };
}

/**
 * Clamps a live drag target height for the top-edge drag line.
 * Dragging down (`deltaY > 0`) shrinks the panel; dragging up (`deltaY < 0`) grows it.
 * Never shrinks below the title-row minimum, never grows past the natural height, and never
 * pushes the spaces list below `listMinHeight`.
 */
export function clampDraggedRolePanelHeight({
  startHeight,
  deltaY,
  bodyHeight = null,
  listMinHeight = 0,
  naturalPanelHeight = DEFAULT_NATURAL_PANEL_HEIGHT,
  minPanelHeight = rolePanelMetrics(false).minPanelHeight,
  panelChrome = 14,
}) {
  const natural = sanitizePositive(naturalPanelHeight, DEFAULT_NATURAL_PANEL_HEIGHT);
  const effectiveMin = Math.min(natural, sanitizePositive(minPanelHeight, rolePanelMetrics(false).minPanelHeight));
  const chrome = sanitizeNonNegative(panelChrome, 14);
  const listMin = sanitizeNonNegative(listMinHeight, 0);
  const body = typeof bodyHeight === "number" && Number.isFinite(bodyHeight) && bodyHeight >= 0 ? bodyHeight : null;
  const maxPanelHeight = body !== null
    ? Math.min(natural, Math.max(effectiveMin, Math.floor(body - listMin - chrome)))
    : natural;
  const base = typeof startHeight === "number" && Number.isFinite(startHeight) ? startHeight : natural;
  const dy = typeof deltaY === "number" && Number.isFinite(deltaY) ? deltaY : 0;
  return Math.max(effectiveMin, Math.min(maxPanelHeight, Math.round(base - dy)));
}

function isPositiveFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** True only once both the natural panel height and the title row height have current live measurements. */
export function hasMeasuredRolePanel({ naturalPanelHeight = null, titleHeight = null } = {}) {
  return isPositiveFinite(naturalPanelHeight) && isPositiveFinite(titleHeight);
}

/**
 * Starts a drag session only when both panel measurements are current.
 * Tracks whether the window was active at drag start so a true -> false deactivation cancels the drag
 * without blocking drags on platforms/compositors where a press arrives before FocusIn.
 */
export function startRolePanelDrag({
  startY,
  panelHeight,
  naturalPanelHeight = null,
  titleHeight = null,
  contextKey = null,
  windowActive = true,
} = {}) {
  if (!hasMeasuredRolePanel({ naturalPanelHeight, titleHeight })) return null;
  if (!isPositiveFinite(panelHeight)) return null;
  if (typeof startY !== "number" || !Number.isFinite(startY)) return null;
  return {
    startY,
    startHeight: panelHeight,
    currentHeight: panelHeight,
    moved: false,
    contextKey,
    sawWindowActive: Boolean(windowActive),
  };
}

/**
 * What a pointer move during a drag does, by its `pressed_button`: the one button that GPUI reports
 * for the move, or `null`. "move" for `"left"`, and for a move with no `pressed_button` key (an older
 * app: unknown). "finish" for `null`: a heuristic of this panel, because a key press during the drag
 * can keep the release from the mod. `null` does not prove that the left button is up: on Wayland it
 * also follows another mapped release or a pointer reset. So the caller saves only the last held
 * preview, and only while its inputs still match. "cancel" for any other value: on Wayland the press
 * of another button hides the held left button, so such a move proves no release.
 */
export function rolePanelDragMoveStep(move) {
  if (!move || typeof move !== "object" || !Object.prototype.hasOwnProperty.call(move, "pressed_button")) return "move";
  if (move.pressed_button === "left") return "move";
  return move.pressed_button === null ? "finish" : "cancel";
}

/** True when an active drag must cancel due to context or window focus loss. */
export function shouldCancelRolePanelDrag(drag, {
  windowActive = true,
  panelOpen = true,
  combinedScroll = false,
  naturalPanelHeight = null,
  titleHeight = null,
  contextKey = null,
} = {}) {
  if (!drag) return false;
  if (!panelOpen || combinedScroll) return true;
  if (!hasMeasuredRolePanel({ naturalPanelHeight, titleHeight })) return true;
  if (drag.contextKey !== contextKey) return true;
  if (drag.sawWindowActive && !windowActive) return true;
  return false;
}

/**
 * Resolves the end of a drag session.
 * A cancel (or an unmoved/unmeasured drag) restores the pre-drag height and requests no write.
 */
export function finishRolePanelDrag(drag, {
  cancel = false,
  naturalPanelHeight = null,
  titleHeight = null,
  minPanelHeight = rolePanelMetrics(false).minPanelHeight,
  prevSaved = undefined,
} = {}) {
  if (!drag) return { height: null, write: false, valueToSave: undefined };
  if (cancel || !drag.moved || !hasMeasuredRolePanel({ naturalPanelHeight, titleHeight })) {
    return { height: drag.startHeight, write: false, valueToSave: undefined };
  }
  const toSave = savedRolePanelHeightAfterDrag(drag.currentHeight, {
    naturalPanelHeight,
    minPanelHeight,
  });
  return {
    height: drag.currentHeight,
    write: toSave !== prevSaved,
    valueToSave: toSave,
  };
}

/**
 * Converts the finished drag height to the persisted shared-state value.
 * Reaching the natural height clears the saved height (`null`) so natural behavior resumes.
 */
export function savedRolePanelHeightAfterDrag(draggedHeight, {
  naturalPanelHeight = DEFAULT_NATURAL_PANEL_HEIGHT,
  minPanelHeight = rolePanelMetrics(false).minPanelHeight,
} = {}) {
  if (typeof draggedHeight !== "number" || !Number.isFinite(draggedHeight) || draggedHeight < 0) return null;
  const natural = sanitizePositive(naturalPanelHeight, DEFAULT_NATURAL_PANEL_HEIGHT);
  const effectiveMin = Math.min(natural, sanitizePositive(minPanelHeight, rolePanelMetrics(false).minPanelHeight));
  const rounded = Math.round(draggedHeight);
  if (rounded >= natural) return null;
  return Math.max(effectiveMin, rounded);
}
