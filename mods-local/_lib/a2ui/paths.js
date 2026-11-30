// The one path resolver of the panel: each read, write and removal of a data model path that this mod makes: a
// binding, a ${...} part of a formatString, a @checks condition and walkr_readOnly. Pure: no import from "herdr" or
// "gpui-kit", so `node --test` loads it. The core's own readers (getData, readValue, format, passes, frozenOf,
// actionOf) are not called: getData reads `length` and any index.
import {
  A2UI_DRAW, A2UI_READ_ONLY, Refusal, absolute, boundPath, clip, filled, isFormat, isObject, newBudget, place, step, stepsOf, textOf,
} from "./a2ui-core.js";

// The steps that no path names, as in the copied core (a2ui-core.js:112, UNSAFE_STEPS; the core does not export it).
const UNSAFE_STEPS = new Set(["__proto__", "constructor", "prototype"]);
const INDEX = /^(?:0|[1-9][0-9]*)$/;
// The grammar of a binding path, as in the copied core (a2ui-core.js:107, PATH; the core does not export it): a "~" is
// "~0" or "~1". The core checks a direct {"@path"} with it (a2ui-core.js:154), not a ${...} part (a2ui-core.js:160).
const PATH = /^(?:(?:[^~/]|~[01])+)?(?:\/(?:[^~/]|~[01])*)*$/;

/**
 * Where `pointer` leads in `data`: `{ error }`, or `{ parent, key, value }` with `value` undefined when no data is there.
 * One rule for every step, the rule of the copied core's place() (a2ui-core.js:387-391, indexAllowed): an own member
 * of an object, an index of a list from 0 to A2UI_DRAW.index (so "length" and "01" name nothing), never a prototype key.
 */
export function resolve(data, pointer) {
  const steps = stepsOf(pointer);
  // Each step is checked by name first, also below a level that is missing.
  const unsafe = steps.find((step) => UNSAFE_STEPS.has(step));
  if (unsafe !== undefined) return { error: `the path step "${unsafe}" is not allowed` };
  let parent = null, key = null, value = data;
  for (const step of steps) {
    if (value === null || typeof value !== "object") return { parent: null, key: null, value: undefined };
    if (Array.isArray(value) && !(INDEX.test(step) && Number(step) <= A2UI_DRAW.index)) {
      return { error: `the step "${clip(step)}" is in an array of ${value.length} items; give an index from 0 to ${A2UI_DRAW.index}` };
    }
    parent = value;
    key = Array.isArray(value) ? Number(step) : step;
    value = Object.hasOwn(parent, step) ? parent[step] : undefined;
  }
  return { parent, key, value };
}

/** The data at `pointer`, or undefined when resolve() finds none or refuses the path. */
export const readAt = (data, pointer) => {
  const at = resolve(data, pointer);
  return at.error ? undefined : at.value;
};

/**
 * Puts `value` at `pointer` in `data`: resolve() checks the path, then the core's place() writes it and makes the
 * missing levels (an index may then also be the length of its list). Returns null, or the reason of a refusal.
 */
export function writeAt(data, pointer, value) {
  return resolve(data, pointer).error ?? place(data, pointer, value);
}

/**
 * Takes the key at `pointer` out of `data`: an explicit null of updateDataModel (a2ui_protocol.md:266, :1042). A key
 * that is not there, also below a level that is missing or that holds no object or list, is nothing to take out: no
 * level is made. Returns null, or the reason of a refusal.
 */
export function removeAt(data, pointer) {
  const at = resolve(data, pointer);
  if (at.error) return at.error;
  if (at.value === undefined || at.parent === null) return null;
  if (Array.isArray(at.parent)) at.parent.splice(at.key, 1); else delete at.parent[at.key];
  return null;
}

// The parts of a formatString template in one forward pass, as the core's format() finds them (source a2ui.js:842-865):
// `{ text, cost }` for text ("\${...}" keeps "${...}"), `{ path, cost }` for a "${...}" part. `cost` is what the core
// spends before it adds the part.
function* partsOf(template) {
  for (let at = 0; at < template.length;) {
    const open = template.indexOf("${", at), close = open < 0 ? -1 : template.indexOf("}", open + 2);
    if (close < 0) { yield { text: template.slice(at), cost: 0 }; return; }
    const escaped = open > at && template[open - 1] === "\\";
    yield { text: template.slice(at, escaped ? open - 1 : open), cost: 0 };
    yield escaped ? { text: template.slice(open, close + 1), cost: 1 } : { path: template.slice(open + 2, close).trim(), cost: close + 1 - open };
    at = close + 1;
  }
}

/**
 * The frame check of the ${...} parts: each component of a message, at any depth, takes only formatString parts that
 * are binding paths of the core's grammar (PATH). Throws a Refusal. One rule: a data model member has one spelling,
 * absolute() of a path of that grammar, so each set and map of shown and edited paths compares exact strings.
 */
export function checkTemplates(value, where) {
  if (Array.isArray(value)) { value.forEach((item, index) => checkTemplates(item, `${where}[${index}]`)); return; }
  if (!isObject(value)) return;
  if (isFormat(value) && typeof value.args?.value === "string") {
    for (const part of partsOf(value.args.value)) {
      if (part.path !== undefined && !PATH.test(part.path)) throw new Refusal(`${where}: the part \${${clip(part.path)}} is not a JSON pointer such as "/form/day". Write "~" in a name as "~0" and "/" as "~1".`);
    }
    return;
  }
  for (const [key, item] of Object.entries(value)) checkTemplates(item, `${where}.${key}`);
}

/** The data model paths that a value reads, in the one spelling: a binding, or the ${...} parts of a formatString. */
export function pathsOf(value) {
  const bound = boundPath(value, "");
  if (bound !== null) return [bound];
  if (!isFormat(value)) return [];
  const paths = [];
  for (const part of partsOf(String(value.args?.value ?? ""))) if (part.path !== undefined) paths.push(absolute(part.path, ""));
  return paths;
}

/** True when the data at `inner` is a part of the data at `outer`: the same path or one below it. */
export const covers = (outer, inner) => inner === outer || inner.startsWith(`${outer}/`);

/**
 * A value of a property now: `{ value, refused }`. A binding reads through resolve(); a formatString puts in each
 * ${...} part through resolve(), with the charges of the core's format() (the text stops before a part that does not
 * fit); a literal is itself. `refused`: resolve() refused a path that the value reads, which then reads as no data.
 */
export function lookup(surface, value, budget) {
  const bound = boundPath(value, "");
  if (bound !== null) {
    const at = resolve(surface.data, bound);
    return at.error ? { value: undefined, refused: true } : { value: at.value, refused: false };
  }
  if (!isFormat(value)) return { value, refused: false };
  let text = "", refused = false;
  if (budget.out) return { value: text, refused };
  const spend = (size) => {
    if (budget.out || size > budget.text) { budget.out = true; return false; }
    budget.text -= size;
    return true;
  };
  for (const part of partsOf(String(value.args?.value ?? ""))) {
    if (!spend(part.cost)) break;
    let add = part.text;
    if (part.path !== undefined) {
      const at = resolve(surface.data, absolute(part.path, ""));
      if (at.error) refused = true;
      add = at.error ? "" : textOf(at.value);
    }
    if (!spend(add.length)) break;
    text += add;
  }
  return { value: text, refused };
}

/** A value of a property now, read through lookup(): a refused path reads as no data. */
export const readField = (surface, value, budget) => lookup(surface, value, budget).value;

/** The text of an input value now, whole, as its editor shows it. */
export const inputText = (surface, component) => textOf(readField(surface, component.value, newBudget()));

// A value that a check takes as valid: true, or an object whose own member "valid" is true (the core's valid()).
const valid = (value) => value === true || (isObject(value) && Object.hasOwn(value, "valid") && value.valid === true);

/**
 * The verdict of a @checks condition: true, false, or null when the budget is used up. The core's passes()
 * (source a2ui.js:789-828, not copied), with its step charges and short cuts, but each value reads through lookup(). One rule: a path
 * that resolve() refuses gives null, as a used-up budget does, so no `not` or `or` around it makes the check pass.
 */
export function passes(surface, condition, budget) {
  if (!step(budget)) return null;
  if (typeof condition === "boolean") return condition;
  if (!isObject(condition)) return false;
  const bound = boundPath(condition, "");
  if (bound !== null) {
    const at = resolve(surface.data, bound);
    return at.error ? null : valid(at.value);
  }
  const args = isObject(condition.args) ? condition.args : {};
  switch (condition["@call"]) {
    case "and": case "or": {
      // `and` ends at the first item that is not true, `or` at the first that is not false.
      if (!Array.isArray(args.values)) return false;
      const goOn = condition["@call"] === "and";
      for (const item of args.values) {
        const verdict = passes(surface, item, budget);
        if (verdict !== goOn) return verdict;
      }
      return goOn;
    }
    case "not": {
      const verdict = passes(surface, args.value, budget);
      return verdict === null ? null : !verdict;
    }
    case "required": {
      const { value, refused } = lookup(surface, args.value, budget);
      if (refused || budget.out) return null;
      if (!isObject(value)) return filled(value);
      // Each key of a bound object takes one step: a large object cannot stall the checks of repeated fields.
      const size = Object.keys(value).length;
      return step(budget, size) ? size > 0 : null;
    }
    case "length": {
      // length measures a text. A list or an object fails it and is never turned into JSON.
      const { value, refused } = lookup(surface, args.value, budget);
      if (refused || budget.out) return null;
      if (value !== null && typeof value === "object") return false;
      const size = textOf(value).length;
      return (args.min === undefined || size >= args.min) && (args.max === undefined || size <= args.max);
    }
    default: return false;
  }
}

/**
 * walkr_readOnly of an input now: true, or a binding that holds true (the core's frozenOf()). A path that resolve()
 * refuses freezes the input too: a refused path never lets the user change data.
 */
export function frozen(surface, component) {
  const value = component["@metadata"]?.extensions?.[A2UI_READ_ONLY];
  if (!isObject(value)) return value === true;
  const at = resolve(surface.data, absolute(value["@path"], ""));
  return Boolean(at.error) || at.value === true;
}
