// The pure half of the adapter: one checked surface (its components by ID and its data model) to
// the tree that the panel draws, as plain data. draw.js turns each node into gpui-kit elements.
// No import from "herdr" or "gpui-kit", so `node --test` loads it.
//
// A draw pass has the budget of the owner's renderer (A2UI_DRAW): 2000 component instances, 64 K
// text characters and 10000 condition steps. When it runs out, the rest is blank and the surface
// ends with one line. Every text of a node is plain text, never Markdown and never code. Each read
// of the data model (a binding, a formatString, a check, walkr_readOnly) goes through paths.js.
import { A2UI_MAX_LENGTH, A2UI_OPTION_DETAILS, boundPath, charge, isFormat, isObject, listOf, newBudget, take, textOf } from "./a2ui-core.js";
import { RATING_MAX, RATING_MIN, isRating, starsLabel, starsText } from "./compare-stars.js";
import { frozen, lookup, passes, pathsOf, readField } from "./paths.js";

/** The longest error line of a surface or of the connection. */
export const ERROR_CHARS = 300;
const BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
/** One line of at most ERROR_CHARS characters: control characters and line separators become a space. */
export const clipLine = (text) => {
  const line = String(text).replace(BREAKS, " ");
  return line.length > ERROR_CHARS ? `${line.slice(0, ERROR_CHARS - 1)}…` : line;
};

/**
 * The first `@checks` rule of a component that fails now, with a budget of its own, or null. The checks read through
 * paths.js (passes): a rule whose path resolve() refuses fails.
 */
export function failingRule(surface, component, budget = newBudget()) {
  const rules = Array.isArray(component["@checks"]) ? component["@checks"] : [];
  return rules.find((rule) => passes(surface, rule.condition, budget) !== true || budget.out) ?? null;
}

/** The components that this proof draws. Each other one draws a placeholder line. */
export const SUPPORTED = new Set(["Text", "Row", "Column", "List", "Card", "Divider", "Button", "TextField", "CheckBox", "ChoicePicker", "Slider", "Tabs", "WalkrFrame"]);
export const unsupportedText = (name) => `Not supported in this proof: ${name}`;
/**
 * The line of a WalkrFrame, and of an option preview of walkr_optionDetails: the panel has no web view, so it loads
 * nothing, opens nothing and makes no link.
 */
export const FRAME_TEXT = "The preview is on the Walkr Compare page.";
/** The Walkr extensions that the check takes and this proof does not draw: the component draws, with one line. */
const UNDRAWN = { Text: "walkr_marks", Column: "walkr_fold" };
export const OVER_TEXT = "Surface too large: the draw stops here.";
/** The line under a one-line field whose text has line breaks: it shows the text, read-only, and never rewrites it. */
export const LINE_BREAKS_TEXT = "This one-line field holds line breaks, so it shows its text read-only.";
/** The line of a surface whose tree names components that have not come yet. */
export const waitingText = (missing) => clipLine(`Waiting for ${missing.length === 1 ? "the component" : `${missing.length} components:`} ${missing.join(", ")}.`);
const JUSTIFY = ["start", "center", "end", "spaceBetween", "spaceAround", "spaceEvenly", "stretch"];
const ALIGN = ["start", "center", "end", "stretch"];
const MAX_DEPTH = 64;

/**
 * The tree of a surface: `{ root, over, shown, hidden }`. `root` is null for a surface whose root
 * has not come yet. Each node has `kind`, `key` (unique in the surface: the component ID, and
 * `id~2` for a second occurrence) and `id` (the component ID). `over` is true when anything cut the
 * draw: the text, instance or step budget, or the depth limit. `shown` holds each data model path
 * that a control or a text of the draw shows as it is (an action sends only such data: surfaces.js).
 * `hidden` holds each path that a control is bound to and cannot show as it is: an action that reads
 * it, or a path above or below it, waits, also when a text shows it.
 */
export function surfaceTree(surface) {
  if (!surface || !surface.components.has("root")) return { root: null, over: false, shown: new Set(), hidden: new Set() };
  const ctx = { surface, budget: newBudget(), open: new Set(), seen: new Map(), cut: false, shown: new Set(), hidden: new Set() };
  const root = node(ctx, "root", 0);
  return { root, over: ctx.budget.out || ctx.cut, shown: ctx.shown, hidden: ctx.hidden };
}

function node(ctx, id, depth) {
  const { surface, budget } = ctx;
  if (!take(budget)) return { kind: "blank", key: `blank-${budget.instances}`, id };
  const seen = (ctx.seen.get(id) ?? 0) + 1;
  ctx.seen.set(id, seen);
  const key = seen === 1 ? id : `${id}~${seen}`;
  const c = surface.components.get(id);
  if (!c) return { kind: "missing", key, id, text: `Missing component ${id}` };
  if (depth > MAX_DEPTH || ctx.open.has(id)) {
    ctx.cut = true;
    return { kind: "missing", key, id, text: `Component ${id} repeats` };
  }
  ctx.open.add(id);
  try {
    const drawn = component(ctx, c, key, depth, seen === 1);
    if (typeof c.weight === "number") drawn.weight = c.weight;
    // An extension that this proof does not draw is named, never dropped without a line.
    const undrawn = UNDRAWN[c.component];
    if (drawn.kind !== "unsupported" && undrawn && c["@metadata"]?.extensions?.[undrawn] !== undefined) drawn.unsupported = unsupportedText(undrawn);
    return drawn;
  } finally {
    ctx.open.delete(id);
  }
}

function component(ctx, c, key, depth, first) {
  const { surface, budget } = ctx;
  const id = c.id;
  // The data that a node shows as it is: an action may send it (surfaces.js, actionMessage).
  const show = (value) => { for (const path of pathsOf(value)) ctx.shown.add(path); };
  // A text of a value: formatString charges its own characters; a literal or a binding is charged here.
  const text = (value, shown = true) => {
    if (shown) show(value);
    const raw = readField(surface, value, budget);
    return isFormat(value) ? textOf(raw) : charge(budget, textOf(raw));
  };
  const message = () => {
    const rule = failingRule(surface, c, budget);
    return rule ? charge(budget, clipLine(rule.message || "Check this value.")) : null;
  };
  const unsupported = (name) => ({ kind: "unsupported", key, id, component: name, text: unsupportedText(name) });
  if (!SUPPORTED.has(c.component)) return unsupported(c.component);
  switch (c.component) {
    case "Text": {
      const variant = /^h[1-5]$/.test(c.variant) ? c.variant : c.variant === "caption" ? "caption" : "body";
      return { kind: "text", key, id, variant, text: text(c.text) };
    }
    case "Row": case "Column": case "List": {
      const row = c.component === "Row" || (c.component === "List" && c.direction === "horizontal");
      return {
        kind: c.component === "List" ? "list" : row ? "row" : "column", key, id, row,
        justify: JUSTIFY.includes(c.justify) ? c.justify : null,
        align: ALIGN.includes(c.align) ? c.align : null,
        children: children(ctx, c.children, depth),
      };
    }
    case "Card": return { kind: "card", key, id, child: node(ctx, String(c.child), depth + 1) };
    case "Divider": return { kind: "divider", key, id, axis: c.axis === "vertical" ? "vertical" : "horizontal" };
    case "Button": {
      const child = node(ctx, String(c.child), depth + 1);
      const failed = message();
      return { kind: "button", key, id, variant: ["primary", "borderless"].includes(c.variant) ? c.variant : "default", child, disabled: failed !== null, message: failed };
    }
    case "TextField": {
      const variant = c.variant ?? "shortText";
      if (variant !== "shortText" && variant !== "longText") return unsupported(`TextField ${variant}`);
      const limit = c["@metadata"]?.extensions?.[A2UI_MAX_LENGTH], long = variant === "longText";
      // The native one-line editor takes out line breaks (gpui-kit InputState, normalize_input): such a text is shown
      // read-only, so no editor shows less than the model holds and none rewrites it.
      const breaks = !long && /[\n\r]/.test(textOf(readField(surface, c.value, newBudget())));
      const readOnly = frozen(surface, c) || breaks;
      return {
        kind: "textField", key, id, long,
        // Only the first occurrence of an editable field gets the retained control: the panel keeps one per
        // component and surface lifetime. `binding` is the path that it writes: a new path gets a new control.
        control: first && !readOnly ? `${surface.token}/${id}` : null, binding: boundPath(c.value, ""),
        label: text(c.label), placeholder: c.placeholder === undefined ? "" : text(c.placeholder, false), text: text(c.value),
        readOnly, hint: breaks ? LINE_BREAKS_TEXT : null, maxLength: Number.isInteger(limit) ? limit : null, message: message(),
      };
    }
    case "CheckBox": {
      // The box shows a boolean as it is; any other bound data it cannot show, so an action that reads it waits.
      const { value, refused } = lookup(surface, c.value, budget), bound = boundPath(c.value, "");
      if (bound !== null && (refused || value !== undefined)) (typeof value === "boolean" ? ctx.shown : ctx.hidden).add(bound);
      return { kind: "checkBox", key, id, label: text(c.label), checked: Boolean(value), message: message() };
    }
    case "ChoicePicker": return picker(ctx, c, key, text, message);
    case "Slider": return c["@metadata"]?.extensions?.walkr_stars ? stars(ctx, c, key, text, message) : slider(ctx, c, key, first, text, message);
    case "Tabs": return tabs(ctx, c, key, depth, text);
    // The panel has no web view: the label and one line, no frame, no link (the owner's renderer: a sandboxed iframe).
    case "WalkrFrame": return { kind: "frame", key, id, label: text(c.label), text: FRAME_TEXT };
  }
  return unsupported(c.component);
}

// A number of a range property, as the owner's renderer reads it with Number(): a number, or a text or a boolean that
// Number() reads. Any other JSON value (an object or a list) is no number, so no value of the data model makes the draw
// throw: Number() throws on an object whose own valueOf and toString are no functions.
const numberOf = (value) => typeof value === "number" ? value : typeof value === "string" || typeof value === "boolean" ? Number(value) : NaN;

/**
 * The range of a plain Slider, as the owner's renderer reads it (a2ui.js, case "Slider"): `min` 0 and `max` 100 when
 * they are absent or no finite number, and a step of (max - min) / steps when `steps` is a positive number, else 1 (the
 * step of a browser range input). `count` is the number of steps from min to max (steps, else max - min).
 *
 * The native slider runs over the stop indices, from 0 to `last` with a step of 1, never over the model's numbers:
 * gpui-kit's SliderState holds 32-bit floats and rounds each pointer value to a whole multiple of its step counted from
 * zero (slider.rs, update_value_by_position), so a native range from min to max could not reach min or max exactly.
 * Stop 0 is min, stop `last` is max, and each stop between them is min + index * step. `last` is the step count
 * rounded up (when the count is not whole, the last stop is max, less than one step above the stop before it). A
 * stop past the whole count goes only when the stop before it is max already, within the float error of its sum
 * (noise in max - min or in steps); else it stays: 0..1000000.0004 keeps the stop 1000000.
 * `sane`: the stops are distinct and evenly spaced in doubles and each one is a whole 32-bit float, so the native
 * slider can reach each one, and no two share a position: min below max, a finite step of at least SLIDER_STEP_MIN,
 * a `last` of at most SLIDER_LAST, and each end at most SLIDER_REACH steps and SLIDER_END from zero. Else the slider shows its value
 * as a text only, an action that reads its path waits, and it has no place. sliderAt and sliderValue are the one
 * mapping.
 */
export function sliderRange(surface, c, budget = newBudget()) {
  const number = (value, fallback) => {
    const read = numberOf(readField(surface, value, budget) ?? fallback);
    return Number.isFinite(read) ? read : fallback;
  };
  const min = number(c.min, 0), max = number(c.max, 100), steps = numberOf(readField(surface, c.steps, budget));
  const given = Number.isFinite(steps) && steps > 0;
  const count = given ? steps : max - min, step = given ? (max - min) / steps : 1;
  // The roundings in the step: max - min (none when min is 0) and the division; none for the step 1.
  const rounds = given ? (min === 0 ? 1 : 2) : 0;
  let last = Math.max(1, Math.ceil(count));
  if (last > 1 && last <= SLIDER_LAST + 1) {
    const before = stopOf({ min, step, rounds }, last - 1);
    if (!(before.sum < max) || before.near(max)) last -= 1;
  }
  const reach = Math.max(Math.abs(min), Math.abs(max));
  const sane = max > min && Number.isFinite(count) && Number.isFinite(step) && step >= SLIDER_STEP_MIN
    && last <= SLIDER_LAST && reach <= step * SLIDER_REACH && reach <= SLIDER_END;
  return { min, max, step, rounds, count, last, sane };
}

// The native slider holds 32-bit floats: a fraction of its bar and the product with `last` each round to 24 bits. Up
// to 2^20 positions both roundings stay below a quarter of a position, so the fraction at the center of a stop gives
// that stop; at 2^24 they reach half a position (0..10000001: the center of stop 5000002 gave 5000003). The window's
// pointer coordinate is a 32-bit float too: stops narrower than its resolution cannot each be reached (README rule 3).
const SLIDER_LAST = 2 ** 20;
// The smallest double with all 53 bits. Below it a division loses digits: 1e-320 / 1800 gives 5e-324, so 1800 such
// steps end at 8.89e-321, not at 1e-320.
const SLIDER_STEP_MIN = 2 ** -1022;
// Each end at most 2^42 steps from zero: the float error of a stop (stopOf) stays below a 290th of a step, so the
// stops are distinct and evenly spaced, and no decimal of sliderValue is near the next stop.
const SLIDER_REACH = 2 ** 42;
// Each end at most 2^53 (about 9e15) from zero, the largest whole number that a double counts one by one: no slider
// needs more, and the stops of larger ends come near the largest doubles (-1e307..1.5e308 in 8 steps).
const SLIDER_END = 2 ** 53;

/**
 * The stop `index` (between the ends) in doubles: `sum` = min + part, part = index * step. The float error of that sum
 * is its own rounding, which Knuth's TwoSum gives exactly (`low`: min + part is sum + low), and the roundings in
 * `part`: those of the step (`rounds`) and of the product (none for index 1 or the step 1), each at most 2^-53 of part
 * (a few units in the last place). Min, max and steps are the model's numbers, so they add none. `near(x)`: x lies
 * within that error of the sum, so x and the sum differ by float error only.
 */
function stopOf({ min, step, rounds }, index) {
  const part = index * step, sum = min + part, back = sum - min, low = (min - (sum - back)) + (part - back);
  // 2^-53 first: |part| times the count of roundings can pass the largest double (1.5e308 times 3).
  const error = (rounds + (rounds > 0 && index !== 1 ? 1 : 0)) * (Math.abs(part) * 2 ** -53);
  return { sum, near: (x) => Math.abs((x - sum) - low) <= error };
}

/**
 * Where the native slider stands for a value of the data model, in stop indices from 0 to `last`: 0 for min or below
 * and for a value that is no number, `last` for max or above, and between them the place of the value between its two
 * stops. The panel only shows a place with it: it never writes.
 */
export function sliderAt(value, range) {
  const { min, max, step, last } = range;
  if (typeof value !== "number" || !(value > min)) return 0;
  if (!(value < max)) return last;
  // A value that the stop before max holds (its written decimal, or a number within its float error) stands at that
  // stop, also when it lies in a short last part of a step: else a click at its thumb could round to max.
  if (last > 1 && sliderHolds(range, last - 1, value)) return last - 1;
  const top = min + (last - 1) * step;
  const place = value <= top || !(max > top) ? (value - min) / step : last - 1 + (value - top) / (max - top);
  return Math.min(last, Math.max(0, place));
}

/**
 * The model value of a native position (a stop index, as a 32-bit float): the one write of a slider. The first native
 * position writes min exactly, the last writes max exactly, and each stop between them writes min + index * step in
 * doubles. A decimal of at most 15 significant digits (as a double: `Number(sum.toPrecision(d))`), or 0, stands for
 * that sum only when it differs from it by float error only (stopOf, near) and lies strictly between min and max; the
 * shortest such decimal wins. So float noise goes (0..1 in 10 steps writes 0.3 at stop 3, not 0.30000000000000004;
 * -0.7..0.3 in 10 steps writes 0 at stop 7), and no digit that the double holds is lost (0..24691357802468 in 2 steps
 * writes 12345678901234 at stop 1; 0..10 in 3 steps writes 3.3333333333333335).
 */
export function sliderValue(range, position) {
  const { min, max, last } = range, index = Math.round(position);
  if (!(index > 0)) return min;
  if (!(index < last)) return max;
  const { sum, near } = stopOf(range, index), fits = (x) => x > min && x < max && near(x);
  if (fits(0)) return 0;
  for (let digits = 1; digits <= 15; digits++) {
    const short = Number(sum.toPrecision(digits));
    if (fits(short)) return short;
  }
  return Math.min(max, sum);
}

/**
 * True when the model's value is at the stop of a native position: min or max itself at the ends; between them, the
 * stop's written value (sliderValue) or a number that differs from the stop's sum by float error only (stopOf, near).
 * An event at that stop writes nothing: a drag sends a change on each pixel, and 0.30000000000000004 from the agent
 * stays at stop 3 of 0..1 in 10 steps.
 */
export function sliderHolds(range, position, current) {
  if (typeof current !== "number") return false;
  const index = Math.round(position);
  return current === sliderValue(range, position) || (index > 0 && index < range.last && stopOf(range, index).near(current));
}

// A plain Slider: its label, its value as a text, and one retained native slider per surface lifetime and component
// (controls.js), over the stops of its range (sliderRange). A slider without a binding, or with a range that is not
// sane, shows its value as a text only. Rule: the slider shows a number from min to max as it is when its range is
// sane; any other bound data it cannot show, so an action that reads it waits, also when the text shows it. With a
// range that is not sane the bound path is hidden also when it holds no data: an action that reads a path above it
// waits (a usable control with no data at its path is neither shown nor hidden, as for the other inputs).
function slider(ctx, c, key, first, text, message) {
  const { surface, budget } = ctx;
  const range = sliderRange(surface, c, budget), { sane } = range;
  const bound = boundPath(c.value, "");
  let shown;
  if (bound !== null) {
    // The bound path is classified apart from the control: a range that is not sane shows no value.
    const { value, refused } = lookup(surface, c.value, budget);
    const fits = sane && typeof value === "number" && value >= range.min && value <= range.max;
    if (!sane || refused || value !== undefined) (fits ? ctx.shown : ctx.hidden).add(bound);
    shown = { text: charge(budget, textOf(value)), at: sane ? sliderAt(value, range) : null };
  } else shown = { text: text(c.value), at: null };
  return {
    kind: "slider", key, id: c.id, label: c.label === undefined ? null : text(c.label), text: shown.text,
    // Only the first occurrence gets the retained control, as for a text field. A new binding or range gets a new one.
    control: first && bound !== null && sane ? `${surface.token}/${c.id}` : null, binding: bound,
    min: range.min, max: range.max, step: range.step, rounds: range.rounds, count: range.count, last: range.last, at: shown.at,
    message: message(),
  };
}

// A star rating (walkr_stars: the check takes it on a bound, labelled Slider from 1 to 10 in 9 steps): ten half stars,
// as in the owner's renderer, each one choice that sets that rating. Each takes one instance of the budget. While
// walkr_readOnly is true, the rating shows as a text, with no control. Rule: the stars show a whole number from 1 to 10
// as it is; any other bound data they cannot show.
function stars(ctx, c, key, text, message) {
  const { surface, budget } = ctx;
  const { value, refused } = lookup(surface, c.value, budget), bound = boundPath(c.value, "");
  if (bound !== null && (refused || value !== undefined)) (isRating(value) ? ctx.shown : ctx.hidden).add(bound);
  const readOnly = frozen(surface, c), points = [];
  if (!readOnly) for (let point = RATING_MIN; point <= RATING_MAX; point++) { if (!take(budget)) break; points.push({ point, label: starsLabel(point) }); }
  return {
    kind: "stars", key, id: c.id, label: text(c.label), rating: isRating(value) ? value : null,
    text: charge(budget, readOnly ? `${starsText(value)} ${starsLabel(value)}`.trim() : starsLabel(value)), points, readOnly, message: message(),
  };
}

// Tabs: one button per tab with its title (a dynamic string; "Tab 2" when it is empty), and the child of the selected
// tab under them. With walkr_activeTab the selected tab comes from its bound path, and a click writes the index there
// (surfaces.js, selectTab); without it, the panel keeps the selection for this surface lifetime (surface.tabs). A value
// that is not a whole number in range selects tab 0, as in the owner's renderer. Each tab button takes one instance.
// Rule: the tabs show a whole number in range as it is; any other bound data they cannot show. `selected` is the one
// selection rule: a click reads it from this tree (selectTab), so a click on the tab that is shown writes nothing.
function tabs(ctx, c, key, depth, text) {
  const { surface, budget } = ctx;
  const list = c.tabs.filter(isObject), titles = [];
  for (const [index, tab] of list.entries()) {
    if (!take(budget)) break;
    titles.push(text(tab.title) || `Tab ${index + 1}`);
  }
  const active = c["@metadata"]?.extensions?.walkr_activeTab, bound = boundPath(active, "");
  let value = surface.tabs?.get(c.id) ?? 0;
  if (bound !== null) {
    const found = lookup(surface, active, budget);
    value = found.value;
    const fits = Number.isInteger(value) && value >= 0 && value < titles.length;
    if (found.refused || value !== undefined) (fits ? ctx.shown : ctx.hidden).add(bound);
  }
  const selected = Number.isInteger(value) && value >= 0 && value < titles.length ? value : 0;
  return {
    kind: "tabs", key, id: c.id, bound: bound !== null, titles, selected,
    child: titles.length > 0 && !budget.out ? node(ctx, String(list[selected].child), depth + 1) : null,
  };
}

// Static children only in this proof: a template ({componentId, path}) draws one placeholder line.
function children(ctx, value, depth) {
  if (!Array.isArray(value)) return [{ kind: "unsupported", key: `template-${ctx.seen.size}`, id: null, component: "template children", text: unsupportedText("template children") }];
  const drawn = [];
  for (const id of value) {
    if (ctx.budget.out) break;
    drawn.push(node(ctx, String(id), depth + 1));
  }
  return drawn;
}

// One choice (mutuallyExclusive, the default): one card per option, with its description, the
// Recommended mark of walkr_optionDetails and one line for its preview. Many choices are not in this proof.
//
// Rule: the cards show the bound value as it is, or an action that reads it waits. They show a list
// of options (or one option as a text), each item one option of this picker, once; a list of two or
// more items puts its place (1, 2, ...) on each selected card, the order that the list sends. Any
// other bound data (an item that names no option, a repeat, an item that is no text, a path that
// resolve() refuses) is hidden; a binding that finds no data is neither. A value that a formatString
// computes shows no data: its inputs are neither shown nor hidden here.
function picker(ctx, c, key, text, message) {
  const { surface, budget } = ctx;
  if (c.variant === "multipleSelection") return { kind: "unsupported", key, id: c.id, component: "ChoicePicker multipleSelection", text: unsupportedText("ChoicePicker multipleSelection") };
  const details = new Map();
  for (const detail of c["@metadata"]?.extensions?.[A2UI_OPTION_DETAILS] ?? []) if (isObject(detail)) details.set(detail.value, detail);
  const { value: raw, refused } = lookup(surface, c.value, budget), chosen = listOf(raw);
  const values = new Set(c.options.map((option) => String(option.value)));
  const items = Array.isArray(raw) ? raw : [raw];
  const whole = items.every((item) => typeof item === "string" && values.has(item)) && new Set(items).size === items.length;
  const bound = boundPath(c.value, "");
  if (bound !== null && (refused || raw !== undefined)) (whole ? ctx.shown : ctx.hidden).add(bound);
  const ordered = Array.isArray(raw) && raw.length > 1;
  const options = [];
  for (const option of c.options) {
    if (!take(budget)) break;
    const value = String(option.value), detail = details.get(value), place = ordered ? raw.indexOf(value) + 1 : 0;
    if (place > 0) charge(budget, String(place));
    options.push({
      value, label: text(option.label),
      description: detail?.description === undefined ? null : text(detail.description),
      recommended: detail?.recommended === true,
      // A preview (a text or a frame) is drawn on the Walkr Compare page only: here one line says so, also on a chip
      // (the Compare page draws no preview on a chip; the panel draws each option as a card).
      preview: detail?.preview !== undefined ? FRAME_TEXT : null,
      selected: chosen.includes(value),
      // The place of this option in an ordered list of two or more picks: drawn on its card.
      order: place > 0 ? place : null,
    });
  }
  return {
    kind: "choicePicker", key, id: c.id, label: c.label === undefined ? null : text(c.label),
    readOnly: frozen(surface, c), options, message: message(),
  };
}

/** Each node of a tree, depth first: for the panel's retained controls and for the tests. */
export function* nodes(tree) {
  const stack = tree?.root ? [tree.root] : [];
  while (stack.length) {
    const item = stack.pop();
    yield item;
    const next = item.children ?? (item.child ? [item.child] : []);
    for (let index = next.length - 1; index >= 0; index -= 1) stack.push(next[index]);
  }
}
