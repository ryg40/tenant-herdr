// a2ui-core.js: the part of the owner's A2UI module that has no DOM, for the a2ui mod.
// Source: tenant-pi, packages/walkr/src/a2ui.js (the last change of the file:
// 2026-11-23; sha256 5eada26c93d7e274154076d54410d8522c53c6be7e9280047d209dea7b66a57a).
// The code is the owner's own (tenant-pi, MIT). A2UI, the specification, is Apache-2.0.
//
// MIT License
//
// Copyright (c) 2026 The tenant-pi authors
// Copyright (c) 2026 Peter Yang (the LICENSE of packages/walkr)
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
//
// So that a later sync is a diff, the source lines stand here in their order, unchanged:
//   Part 1: source lines 1-581 (the check and the data model helpers), without the lines that
//           no mod uses: 524-534 (serial, getData), 555 (valid) and 575-581 (pass). One line is
//           changed, marked "a2ui-mod:": byteLength, because QuickJS here has no TextEncoder. The
//           removed walkr_stars extension and compare-stars.js import are omitted, matching
//           packages/walkr/src/a2ui.js (commit 23bf54ab).
// Added: the structuredClone below (QuickJS here has none) and the export list at the end.
// Not copied: the DOM host (createA2uiHost and the rest of source lines 583-1277). Its @checks
// conditions, value reads, formatString, action message and walkr_readOnly (source lines 787-876
// and 889-893) have their own versions in paths.js and surfaces.js, which read through lookup().

// a2ui-mod: QuickJS here has no structuredClone. The values that review() clones are JSON (normalize()
// made them), so a JSON round trip gives the same copy. This name shadows the global in this module only.
const structuredClone = (value) => JSON.parse(JSON.stringify(value));

// ---- Part 1: source lines 1-581

// A2UI v1.0 surfaces for Walkr pages: a check of the agent-to-renderer messages, and a renderer that draws them.
// A2UI (Agent-to-User Interface, Apache-2.0) describes a user interface as JSON data; the page draws it with its own
// components. This file takes the message kinds createSurface, updateComponents, updateDataModel and deleteSurface,
// and the supported catalog components and Walkr extensions. Browser and Node tests load the same file.
// The renderer draws with createElement and textContent only. It sets no style attribute and no event attribute, and it
// sends nothing to a server: a Button action goes to the onAction callback of the page. The only request is the load
// of a sandboxed frame of this origin (WalkrFrame or a preview in walkr_optionDetails).

export const A2UI_VERSION = "1.0";
export const A2UI_BASIC_CATALOG = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
/** The limits of one call of the check or of `apply`, and of one surface. */
export const A2UI_LIMITS = Object.freeze({ messages: 8, components: 200, bytes: 64 * 1024, surfaces: 4, idChars: 64, depth: 32 });
/**
 * The budget of one draw pass of a surface: drawn component instances, drawn text characters, and `steps`, the work of
 * the @checks conditions. `index` is the largest array index of a data model path, and `items` the most items that one
 * template draws.
 */
export const A2UI_DRAW = Object.freeze({ instances: 2000, text: 64 * 1024, steps: 10000, index: 999, items: 200 });
/**
 * The Walkr extension of a ChoicePicker, in `@metadata.extensions`: a list of `{ value, description?, recommended?,
 * preview? }`. The option of the basic catalog has only `label` and `value`.
 * `preview` is a small sketch of the content of the option, in a box of a fixed small height that cuts it. It is
 * `{ "text": "..." }`, a literal text that the sender has cut already, or `{ "frame": "/path" }`, a path of this origin
 * whose document shows scaled down in a sandboxed frame with no rights: no scripts, an opaque origin, no forms, no
 * popups. A preview takes no click, no focus and no place in the accessibility tree; a click on it selects the option.
 * A chip (`displayStyle: "chips"`) shows no preview.
 */
export const A2UI_OPTION_DETAILS = "walkr_optionDetails";
/**
 * The Walkr extension of a TextField or a ChoicePicker, in `@metadata.extensions`: true, or a `{"@path"}` binding to a
 * boolean. While it is true, the input shows its value and takes no change. The basic catalog has no such property.
 */
export const A2UI_READ_ONLY = "walkr_readOnly";
/**
 * The Walkr extension of a TextField, in `@metadata.extensions`: the most characters that the user can enter. Not for
 * the variant `number`: a browser does not apply the limit to a number input.
 */
export const A2UI_MAX_LENGTH = "walkr_maxLength";
/**
 * The Walkr extension of a TextField, in `@metadata.extensions`: the identity of the question whose unsent text the
 * field holds across redraws and replacements. 1 to 128 visible ASCII characters; not for the variant `number`.
 */
export const A2UI_DRAFT_KEY = "walkr_draftKey";

const JUSTIFY = ["start", "center", "end", "spaceBetween", "spaceAround", "spaceEvenly", "stretch"];
const ALIGN = ["start", "center", "end", "stretch"];
// The components of the basic catalog: their properties, the required ones, the enumerations and the URL properties.
// The Text variants h1 to h5 are not in the v1.0 catalog (it has caption and body); the first prototype draws them.
const CATALOG = {
  Text: { props: ["text", "variant"], required: ["text"], enums: { variant: ["caption", "body", "h1", "h2", "h3", "h4", "h5"] } },
  WalkrFrame: { props: ["frame", "label"], required: ["frame", "label"] },
  Image: { props: ["url", "description", "fit", "variant"], required: ["url"], urls: ["url"],
    enums: { fit: ["contain", "cover", "fill", "none", "scaleDown"], variant: ["icon", "avatar", "smallFeature", "mediumFeature", "largeFeature", "header"] } },
  Icon: { props: ["name"], required: ["name"] },
  Video: { props: ["url", "posterUrl"], required: ["url"], urls: ["url", "posterUrl"] },
  AudioPlayer: { props: ["url", "description"], required: ["url"], urls: ["url"] },
  Row: { props: ["children", "justify", "align"], required: ["children"], enums: { justify: JUSTIFY, align: ALIGN } },
  Column: { props: ["children", "justify", "align"], required: ["children"], enums: { justify: JUSTIFY, align: ALIGN } },
  List: { props: ["children", "direction", "align"], required: ["children"], enums: { direction: ["vertical", "horizontal"], align: ALIGN } },
  Card: { props: ["child"], required: ["child"] },
  Tabs: { props: ["tabs"], required: ["tabs"] },
  Modal: { props: ["trigger", "content"], required: ["trigger", "content"] },
  Divider: { props: ["axis"], enums: { axis: ["horizontal", "vertical"] } },
  Button: { props: ["child", "variant", "action"], required: ["child", "action"], enums: { variant: ["default", "primary", "borderless"] }, checkable: true },
  TextField: { props: ["label", "value", "placeholder", "variant"], required: ["label", "value"], enums: { variant: ["shortText", "longText", "number", "obscured"] }, checkable: true },
  CheckBox: { props: ["label", "value"], required: ["label", "value"], checkable: true },
  ChoicePicker: { props: ["label", "variant", "options", "value", "displayStyle", "filterable"], required: ["options", "value"],
    enums: { variant: ["multipleSelection", "mutuallyExclusive"], displayStyle: ["checkbox", "chips"] }, checkable: true },
  Slider: { props: ["label", "min", "max", "value", "steps"], required: ["value", "max"], checkable: true },
  DateTimeInput: { props: ["value", "enableDate", "enableTime", "min", "max", "label"], required: ["value"], checkable: true },
};
const COMPONENTS = Object.keys(CATALOG);
/** The properties that hold the ID of another component. */
const REFERENCES = { child: "one", children: "list", trigger: "one", content: "one" };
const STRUCTURE = new Set(["id", "component", "tabs", "options", "action", "@checks", "@metadata", ...Object.keys(REFERENCES)]);
const MESSAGE_KINDS = ["createSurface", "updateComponents", "updateDataModel", "deleteSurface"];
const BODY_KEYS = {
  createSurface: ["surfaceId", "catalogId", "components", "dataModel", "theme", "sendDataModel", "metadata"],
  updateComponents: ["surfaceId", "components"],
  updateDataModel: ["surfaceId", "path", "value"],
  deleteSurface: ["surfaceId"],
};
// The functions of a check rule. The renderer runs them; regex stays out, so no pattern of a message can stall the page.
const CHECKS = ["required", "length", "and", "or", "not"];
const ID = /^[A-Za-z0-9_.:-]+$/;
const POINTER = /^(?:\/(?:[^~/]|~[01])*)*$/;
/** A binding path: a JSON pointer, or a path relative to the item of a template ("name", "a/b"). */
const PATH = /^(?:(?:[^~/]|~[01])+)?(?:\/(?:[^~/]|~[01])*)*$/;
const EXTENSION_KEY = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;
// The frame of a preview: a path of the origin of the page. No scheme, no host, no "//", no backslash, no query.
const FRAME_PATH = /^\/[A-Za-z0-9._~-][A-Za-z0-9._~%/-]{0,2046}$/;
const DRAFT_KEY = /^[!-~]{1,128}$/;
// A data model write never names these steps: a page object or prototype stays as it is.
const UNSAFE_STEPS = new Set(["__proto__", "constructor", "prototype"]);

class Refusal extends Error {}
const refuse = (text) => { throw new Refusal(text); };
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// A short text of a value for an error text. A JSON object becomes JSON: its own "toString" key is never called.
const clip = (value) => (typeof value === "string" ? value : JSON.stringify(value) ?? String(value)).slice(0, 40);
const byteLength = (text) => { let bytes = 0; for (const char of text) { const code = char.codePointAt(0); bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4; } return bytes; }; // a2ui-mod: QuickJS has no TextEncoder; UTF-8 bytes, a lone surrogate 3 (as U+FFFD).

function onlyKeys(value, allowed, where) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) refuse(`${where}: unknown key "${clip(key)}". Allowed keys: ${allowed.join(", ")}.`);
}

function idOf(value, where, name = "a component ID") {
  if (typeof value !== "string" || value.length === 0 || value.length > A2UI_LIMITS.idChars || !ID.test(value)) {
    refuse(`${where}: ${name} must be 1 to ${A2UI_LIMITS.idChars} characters of A-Z, a-z, 0-9, _ . : -.`);
  }
  return value;
}

/** The depth limit and the key "__proto__", for each value of a message. */
function depthOf(value, where, depth = 0) {
  if (depth > A2UI_LIMITS.depth) refuse(`${where}: the JSON is deeper than ${A2UI_LIMITS.depth} levels.`);
  if (Array.isArray(value)) for (const item of value) depthOf(item, where, depth + 1);
  else if (isObject(value)) {
    for (const key of Object.keys(value)) {
      if (key === "__proto__") refuse(`${where}: the key "__proto__" is not allowed.`);
      depthOf(value[key], where, depth + 1);
    }
  }
}

/**
 * A value of a property: a literal, `{"@path": "/json/pointer"}` or `{"@call": "formatString", "args": {"value": "..."}}`.
 * Each other object with an "@" key is refused. A literal object or array is checked at each depth.
 */
function checkValue(value, where) {
  if (Array.isArray(value)) { value.forEach((item, index) => checkValue(item, `${where}[${index}]`)); return; }
  if (!isObject(value)) return;
  const keys = Object.keys(value);
  if (keys.some((key) => key.startsWith("@"))) {
    if (keys.length === 1 && keys[0] === "@path") {
      if (typeof value["@path"] !== "string" || !PATH.test(value["@path"])) refuse(`${where}: @path must be a JSON pointer such as "/form/day", or a path relative to a template item.`);
      return;
    }
    if (Object.hasOwn(value, "@call")) {
      if (value["@call"] !== "formatString") refuse(`${where}: @call "${clip(value["@call"])}" is not supported here. A value takes formatString only.`);
      onlyKeys(value, ["@call", "args"], where);
      if (!isObject(value.args) || typeof value.args.value !== "string") refuse(`${where}: formatString needs args.value, a text with \${/path} parts.`);
      onlyKeys(value.args, ["value"], `${where}.args`);
      return;
    }
    refuse(`${where}: a value object takes "@path" alone or "@call" with "args".`);
  }
  for (const [key, item] of Object.entries(value)) checkValue(item, `${where}.${key}`);
}

/** A condition of a check rule: a binding, or a call of required, length, and, or, not. Inside and, or, not: also true or false. */
function checkCondition(value, where, inner = false) {
  if (inner && typeof value === "boolean") return;
  if (!isObject(value)) refuse(`${where}: a condition is a {"@path"} binding or a call of ${CHECKS.join(", ")}.`);
  if (Object.hasOwn(value, "@path")) { checkValue(value, where); return; }
  const name = value["@call"];
  if (!CHECKS.includes(name)) refuse(`${where}: @call "${clip(name)}" is not supported in a check. Use one of ${CHECKS.join(", ")}.`);
  onlyKeys(value, ["@call", "args"], where);
  const args = value.args;
  if (!isObject(args)) refuse(`${where}.args: give an object.`);
  if (name === "and" || name === "or") {
    onlyKeys(args, ["values"], `${where}.args`);
    if (!Array.isArray(args.values) || args.values.length < 2) refuse(`${where}.args.values: give at least 2 conditions.`);
    args.values.forEach((item, index) => checkCondition(item, `${where}.args.values[${index}]`, true));
  } else if (name === "not") {
    onlyKeys(args, ["value"], `${where}.args`);
    checkCondition(args.value, `${where}.args.value`, true);
  } else {
    onlyKeys(args, name === "length" ? ["value", "min", "max"] : ["value"], `${where}.args`);
    if (!Object.hasOwn(args, "value")) refuse(`${where}.args: ${name} needs "value".`);
    checkValue(args.value, `${where}.args.value`);
    if (name === "length") {
      if (args.min === undefined && args.max === undefined) refuse(`${where}.args: length needs "min" or "max".`);
      for (const key of ["min", "max"]) if (args[key] !== undefined && !(Number.isInteger(args[key]) && args[key] >= 0)) refuse(`${where}.args.${key}: give a whole number of 0 or more.`);
    }
  }
}

function checkUrl(value, where) {
  if (isObject(value) && Object.keys(value).some((key) => key.startsWith("@"))) return; // A bound URL is checked when it draws.
  if (typeof value !== "string") refuse(`${where}: give the URL as a text or as a @path binding.`);
  let url;
  try { url = new URL(value); } catch { refuse(`${where}: "${value.slice(0, 80)}" is not an absolute URL.`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") refuse(`${where}: only https: and http: URLs are allowed.`);
  if (url.username !== "" || url.password !== "") refuse(`${where}: a URL with credentials is not allowed.`);
}

function checkMetadata(raw, at) {
  const metadata = raw["@metadata"];
  if (metadata === undefined) return {};
  if (!isObject(metadata)) refuse(`${at}.@metadata: give {"extensions": {...}}.`);
  onlyKeys(metadata, ["extensions"], `${at}.@metadata`);
  const extensions = metadata.extensions ?? {};
  if (!isObject(extensions)) refuse(`${at}.@metadata.extensions: give an object.`);
  for (const key of Object.keys(extensions)) if (!EXTENSION_KEY.test(key)) refuse(`${at}.@metadata.extensions: the key "${clip(key)}" is not an identifier.`);
  return extensions;
}

/** The extension walkr_optionDetails: each entry names one option of the picker by its value. */
function checkOptionDetails(raw, extensions, at) {
  if (!Object.hasOwn(extensions, A2UI_OPTION_DETAILS)) return;
  const where = `${at}.@metadata.extensions.${A2UI_OPTION_DETAILS}`;
  if (raw.component !== "ChoicePicker") refuse(`${where}: this extension is for a ChoicePicker only.`);
  const details = extensions[A2UI_OPTION_DETAILS];
  if (!Array.isArray(details)) refuse(`${where}: give an array of {"value", "description", "recommended", "preview"}.`);
  const values = new Set(raw.options.map((option) => option.value)), seen = new Set();
  details.forEach((detail, index) => {
    const item = `${where}[${index}]`;
    if (!isObject(detail)) refuse(`${item}: give {"value", "description", "recommended", "preview"}.`);
    onlyKeys(detail, ["value", "description", "recommended", "preview"], item);
    if (typeof detail.value !== "string" || !values.has(detail.value)) refuse(`${item}.value: name the value of one option of this picker.`);
    if (seen.has(detail.value)) refuse(`${item}.value: the option "${clip(detail.value)}" has details twice.`);
    seen.add(detail.value);
    if (detail.description !== undefined) checkValue(detail.description, `${item}.description`);
    if (detail.recommended !== undefined && typeof detail.recommended !== "boolean") refuse(`${item}.recommended: give true or false.`);
    if (detail.preview !== undefined) checkPreview(detail.preview, `${item}.preview`);
  });
}

/** The preview of one option: `{ "text" }`, a nonempty literal text, or `{ "frame" }`, a path of the origin of the page. */
function checkPreview(preview, where) {
  const shape = `give {"text": "..."} or {"frame": "/path"}`;
  if (!isObject(preview)) refuse(`${where}: ${shape}.`);
  onlyKeys(preview, ["text", "frame"], where);
  if (Object.keys(preview).length !== 1) refuse(`${where}: ${shape}, with exactly one of the two keys.`);
  if (Object.hasOwn(preview, "text") && (typeof preview.text !== "string" || preview.text === "")) refuse(`${where}.text: give a nonempty literal text.`);
  if (Object.hasOwn(preview, "frame") && (typeof preview.frame !== "string" || !FRAME_PATH.test(preview.frame))) {
    refuse(`${where}.frame: give a path of this origin of at most 2048 characters, such as "/doc/1": no scheme, no host, no query.`);
  }
}

/** The extensions walkr_readOnly (a TextField or a ChoicePicker), walkr_maxLength and walkr_draftKey (a TextField that is not a number field). */
function checkInputExtensions(raw, extensions, at) {
  const where = (key) => `${at}.@metadata.extensions.${key}`;
  if (Object.hasOwn(extensions, A2UI_READ_ONLY)) {
    const value = extensions[A2UI_READ_ONLY];
    if (raw.component !== "TextField" && raw.component !== "ChoicePicker") refuse(`${where(A2UI_READ_ONLY)}: this extension needs a text field or picker.`);
    if (typeof value !== "boolean" && !(isObject(value) && Object.hasOwn(value, "@path"))) refuse(`${where(A2UI_READ_ONLY)}: give true, false or a {"@path"} binding.`);
    checkValue(value, where(A2UI_READ_ONLY));
  }
  if (Object.hasOwn(extensions, A2UI_MAX_LENGTH)) {
    const value = extensions[A2UI_MAX_LENGTH];
    if (raw.component !== "TextField") refuse(`${where(A2UI_MAX_LENGTH)}: this extension is for a TextField only.`);
    // A browser does not apply an entry limit to a number input.
    if (raw.variant === "number") refuse(`${where(A2UI_MAX_LENGTH)}: a TextField of the variant "number" takes no entry limit. Use another variant, or leave the extension out.`);
    if (!Number.isInteger(value) || value < 1 || value > A2UI_DRAW.text) refuse(`${where(A2UI_MAX_LENGTH)}: give a whole number from 1 to ${A2UI_DRAW.text}.`);
  }
  if (Object.hasOwn(extensions, A2UI_DRAFT_KEY)) {
    const value = extensions[A2UI_DRAFT_KEY];
    if (raw.component !== "TextField") refuse(`${where(A2UI_DRAFT_KEY)}: this extension is for a TextField only.`);
    if (raw.variant === "number") refuse(`${where(A2UI_DRAFT_KEY)}: a TextField of the variant "number" takes no draft key. Use another variant, or leave the extension out.`);
    if (typeof value !== "string" || !DRAFT_KEY.test(value)) refuse(`${where(A2UI_DRAFT_KEY)}: give 1 to 128 visible ASCII characters.`);
  }
}

/** The component IDs that one component names. A template names its one component. */
function referencesOf(component) {
  const ids = [];
  for (const [key, kind] of Object.entries(REFERENCES)) {
    const value = component[key];
    if (value === undefined) continue;
    if (kind === "one") ids.push(value);
    else if (Array.isArray(value)) ids.push(...value);
    else ids.push(value.componentId);
  }
  if (component.component === "Tabs") for (const tab of component.tabs) ids.push(tab.child);
  return ids;
}

function checkComponent(raw, where) {
  if (!isObject(raw)) refuse(`${where}: a component must be an object with "id" and "component".`);
  const id = idOf(raw.id, `${where}.id`);
  const name = raw.component, at = `${where} (${id})`;
  if (typeof name !== "string" || !Object.hasOwn(CATALOG, name)) refuse(`${at}: component "${clip(name)}" is not in the basic catalog. Use one of: ${COMPONENTS.join(", ")}.`);
  const rules = CATALOG[name];
  onlyKeys(raw, ["id", "component", "weight", "@metadata", ...rules.props, ...(rules.checkable ? ["@checks"] : [])], at);
  for (const key of rules.required ?? []) if (raw[key] === undefined) refuse(`${at}: ${name} needs "${key}".`);
  for (const [key, kind] of Object.entries(REFERENCES)) {
    const value = raw[key];
    if (value === undefined) continue;
    if (kind === "one") idOf(value, `${at}.${key}`);
    else if (Array.isArray(value)) value.forEach((item, index) => idOf(item, `${at}.${key}[${index}]`));
    else if (isObject(value)) {
      onlyKeys(value, ["componentId", "path"], `${at}.${key}`);
      idOf(value.componentId, `${at}.${key}.componentId`);
      if (typeof value.path !== "string" || !PATH.test(value.path)) refuse(`${at}.${key}.path: give a JSON pointer to a list of the data model.`);
    } else refuse(`${at}.${key}: give an array of component IDs or a template {"componentId", "path"}.`);
  }
  if (name === "Tabs") {
    if (!Array.isArray(raw.tabs) || raw.tabs.length === 0) refuse(`${at}.tabs: give an array of {"title", "child"}.`);
    raw.tabs.forEach((tab, index) => {
      if (!isObject(tab)) refuse(`${at}.tabs[${index}]: give {"title", "child"}.`);
      onlyKeys(tab, ["title", "child"], `${at}.tabs[${index}]`);
      checkValue(tab.title, `${at}.tabs[${index}].title`);
      idOf(tab.child, `${at}.tabs[${index}].child`);
    });
  }
  if (name === "ChoicePicker") {
    if (!Array.isArray(raw.options) || raw.options.length === 0) refuse(`${at}.options: give an array of {"label", "value"}.`);
    const values = new Set();
    raw.options.forEach((option, index) => {
      if (!isObject(option) || option.label === undefined || typeof option.value !== "string") refuse(`${at}.options[${index}]: give {"label", "value"} with a text value.`);
      onlyKeys(option, ["label", "value"], `${at}.options[${index}]`);
      checkValue(option.label, `${at}.options[${index}].label`);
      if (values.has(option.value)) refuse(`${at}.options[${index}]: the value "${clip(option.value)}" is used twice.`);
      values.add(option.value);
    });
    if (raw.filterable !== undefined && typeof raw.filterable !== "boolean") refuse(`${at}.filterable: give true or false.`);
  }
  const extensions = checkMetadata(raw, at);
  const binding = (value) => isObject(value) && Object.keys(value).length === 1 && typeof value["@path"] === "string" && PATH.test(value["@path"]) && value["@path"] !== "";
  const short = (value) => typeof value === "string" && value.trim() !== "" && value.length <= 256;
  if (name === "WalkrFrame" && (!short(raw.label) || typeof raw.frame !== "string" || !/^\/_walkr\/compare\/o\/[a-f0-9]{64}\/[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw.frame))) {
    refuse(`${at}: a WalkrFrame needs a short label and a literal Compare option frame path.`);
  }
  const { walkr_fold: fold, walkr_marks: marks, walkr_activeTab: tab } = extensions;
  if (fold !== undefined && (name !== "Column" || !(short(fold) || binding(fold)))) refuse(`${at}: walkr_fold needs a Column and a short summary or binding.`);
  if (tab !== undefined && (name !== "Tabs" || !binding(tab))) refuse(`${at}: walkr_activeTab needs Tabs and a path binding.`);
  if (marks !== undefined) {
    if (name !== "Text" || typeof raw.text !== "string" || !Array.isArray(marks) || marks.length > 200) refuse(`${at}: walkr_marks needs literal Text and at most 200 ranges.`);
    let end = 0;
    for (const range of marks) {
      if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isInteger) || range[0] < end || range[0] >= range[1] || range[1] > raw.text.length) refuse(`${at}: invalid word range.`);
      end = range[1];
    }
  }
  checkOptionDetails(raw, extensions, at);
  checkInputExtensions(raw, extensions, at);
  for (const [key, allowed] of Object.entries(rules.enums ?? {})) {
    const value = raw[key];
    if (value !== undefined && (typeof value !== "string" || !allowed.includes(value))) refuse(`${at}.${key}: use one of ${allowed.join(", ")}.`);
  }
  for (const key of rules.urls ?? []) if (raw[key] !== undefined) checkUrl(raw[key], `${at}.${key}`);
  if (raw.weight !== undefined && !(typeof raw.weight === "number" && raw.weight > 0 && raw.weight <= 100)) refuse(`${at}.weight: give a number above 0, at most 100.`);
  if (raw.action !== undefined) {
    const action = raw.action;
    if (!isObject(action) || !isObject(action.event)) refuse(`${at}.action: give {"event": {"name", "context"}}. Only event actions are supported.`);
    onlyKeys(action, ["event"], `${at}.action`);
    onlyKeys(action.event, ["name", "context", "userMessage"], `${at}.action.event`);
    const event = action.event;
    if (typeof event.name !== "string" || event.name === "" || event.name.length > A2UI_LIMITS.idChars) refuse(`${at}.action.event.name: give a name of 1 to ${A2UI_LIMITS.idChars} characters.`);
    if (event.context !== undefined && !isObject(event.context)) refuse(`${at}.action.event.context: give an object.`);
    checkValue(event.context ?? {}, `${at}.action.event.context`);
    if (event.userMessage !== undefined) checkValue(event.userMessage, `${at}.action.event.userMessage`);
  }
  if (raw["@checks"] !== undefined) {
    if (!Array.isArray(raw["@checks"])) refuse(`${at}.@checks: give an array of {"condition", "message"}.`);
    raw["@checks"].forEach((rule, index) => {
      const item = `${at}.@checks[${index}]`;
      if (!isObject(rule)) refuse(`${item}: give {"condition", "message"}.`);
      onlyKeys(rule, ["condition", "message"], item);
      checkCondition(rule.condition, `${item}.condition`);
      if (rule.message !== undefined && typeof rule.message !== "string") refuse(`${item}.message: give a text.`);
    });
  }
  for (const [key, value] of Object.entries(raw)) if (!STRUCTURE.has(key)) checkValue(value, `${at}.${key}`);
  return raw;
}

function checkComponents(list, where) {
  if (!Array.isArray(list)) refuse(`${where}: components must be an array.`);
  const seen = new Set();
  return list.map((raw, index) => {
    const component = checkComponent(raw, `${where}[${index}]`);
    if (seen.has(component.id)) refuse(`${where}: the ID "${component.id}" is used twice in one message.`);
    seen.add(component.id);
    return component;
  });
}

const stepsOf = (pointer) => pointer === "" ? [] : pointer.slice(1).split("/").map((step) => step.replaceAll("~1", "/").replaceAll("~0", "~"));

/** True for an array step that a write accepts: an index from 0 to the array length, at most A2UI_DRAW.index. */
function indexAllowed(list, step, remove) {
  if (!/^(?:0|[1-9][0-9]*)$/.test(step)) return false;
  const index = Number(step);
  return index <= A2UI_DRAW.index && (remove ? index < list.length : index <= list.length);
}

/**
 * Put `value` at `pointer` in the object `root`; an absent value takes the item out, a missing level becomes an object.
 * Each step is checked before any change. Returns null, or the reason of a refusal, and then nothing has changed.
 */
function place(root, pointer, value) {
  const steps = stepsOf(pointer);
  if (steps.length === 0) return "a write names a path below the root of the data model";
  let node = root;
  for (const [index, step] of steps.entries()) {
    const last = index === steps.length - 1, remove = last && value === undefined;
    if (UNSAFE_STEPS.has(step)) return `the path step "${step}" is not allowed`;
    if (Array.isArray(node) && !indexAllowed(node, step, remove)) {
      const top = Math.min(remove ? node.length - 1 : node.length, A2UI_DRAW.index);
      return `the step "${clip(step)}" is in an array of ${node.length} items; ${remove && node.length === 0 ? "the array is empty, so no item can be taken out" : `give an index from 0 to ${top} to ${remove ? "take an item out" : "write"}`}`;
    }
    if (!last) { const next = Object.hasOwn(node, step) ? node[step] : undefined; node = next !== null && typeof next === "object" ? next : {}; }
  }
  node = root;
  for (const step of steps.slice(0, -1)) {
    if (!Object.hasOwn(node, step) || node[step] === null || typeof node[step] !== "object") node[step] = {};
    node = node[step];
  }
  const last = steps.at(-1);
  if (value === undefined) { if (Array.isArray(node)) node.splice(Number(last), 1); else delete node[last]; }
  else node[last] = value;
  return null;
}

/** Each surface: its root, each reference with a target, no cycle, and a drawn tree within the instance budget. */
function checkSurface(surfaceId, components) {
  const where = `surface ${surfaceId}`;
  if (components.size > A2UI_LIMITS.components) refuse(`${where}: at most ${A2UI_LIMITS.components} components.`);
  if (!components.has("root")) refuse(`${where}: no component has the ID "root". Exactly one component must be "root".`);
  for (const component of components.values()) {
    for (const target of referencesOf(component)) if (!components.has(target)) refuse(`${where}: component "${component.id}" names "${target}", and no component has that ID.`);
  }
  const state = new Map();
  const visit = (id) => {
    if (state.get(id) === "done") return;
    if (state.get(id) === "open") refuse(`${where}: component "${id}" contains itself.`);
    state.set(id, "open");
    for (const target of referencesOf(components.get(id))) visit(target);
    state.set(id, "done");
  };
  visit("root");
  // The renderer draws each occurrence of a component: count the expanded instances from root, each tab and modal content
  // included. Each ChoicePicker option and each tab button is one instance too. A template counts its component once; the
  // renderer charges each item of a template against the same budget when it draws.
  const counts = new Map();
  const count = (id) => {
    if (counts.has(id)) return counts.get(id);
    const component = components.get(id);
    let sum = 1 + (component.component === "ChoicePicker" ? component.options.length : 0) + (component.component === "Tabs" ? component.tabs.length : 0);
    for (const target of referencesOf(component)) sum = Math.min(sum + count(target), A2UI_DRAW.instances + 1);
    counts.set(id, sum);
    return sum;
  };
  if (count("root") > A2UI_DRAW.instances) refuse(`${where}: the tree from "root" expands to more than ${A2UI_DRAW.instances} drawn components. Each reference draws its component again; use fewer shared references.`);
}

/** The messages as plain JSON within the limits of one call: a copy, so a later change by the caller changes nothing here. */
function normalize(input) {
  if (!Array.isArray(input) || input.length === 0) refuse("messages must be a non-empty array of A2UI v1.0 messages.");
  if (input.length > A2UI_LIMITS.messages) refuse(`at most ${A2UI_LIMITS.messages} messages in one call; this call has ${input.length}.`);
  let json;
  try { json = JSON.stringify(input); } catch { refuse("messages must be JSON data: no cycle, no BigInt and no deeper nesting than the limit."); }
  const bytes = byteLength(json);
  if (bytes > A2UI_LIMITS.bytes) refuse(`the messages have ${bytes} bytes of JSON; the limit is ${A2UI_LIMITS.bytes}.`);
  return JSON.parse(json);
}

/** The envelope of each message: version, one kind, the keys of its body, a surface ID, and the limits of the call. */
function envelope(list) {
  let components = 0;
  const created = new Set();
  return list.map((message, index) => {
    const where = `message ${index + 1}`;
    if (!isObject(message)) refuse(`${where}: a message must be an object.`);
    if (message.version !== A2UI_VERSION) refuse(`${where}: version must be "1.0".`);
    const kinds = Object.keys(message).filter((key) => key !== "version");
    if (kinds.length !== 1 || !MESSAGE_KINDS.includes(kinds[0])) {
      refuse(`${where}: a message has "version" and exactly one of ${MESSAGE_KINDS.join(", ")}; found ${kinds.length === 0 ? "none" : kinds.map((kind) => `"${clip(kind)}"`).join(", ")}.`);
    }
    const kind = kinds[0], body = message[kind];
    if (!isObject(body)) refuse(`${where}.${kind}: give an object.`);
    depthOf(body, `${where}.${kind}`);
    onlyKeys(body, BODY_KEYS[kind], `${where}.${kind}`);
    const surfaceId = idOf(body.surfaceId, `${where}.${kind}.surfaceId`, "surfaceId");
    if (Array.isArray(body.components)) components += body.components.length;
    if (components > A2UI_LIMITS.components) refuse(`at most ${A2UI_LIMITS.components} components in one call.`);
    if (kind === "createSurface" && created.add(surfaceId).size > A2UI_LIMITS.surfaces) refuse(`at most ${A2UI_LIMITS.surfaces} surfaces in one call.`);
    return { kind, body, surfaceId, where };
  });
}

/**
 * The state of each surface that the messages change, after they apply in order. `known` holds the surfaces of earlier
 * calls ({ components, data }); they are copied, never changed. Throws a Refusal with a text that an agent can act on.
 */
function review(entries, known) {
  const states = new Map();
  for (const { kind, body, surfaceId, where } of entries) {
    const at = `${where}.${kind}`;
    if (kind === "createSurface") {
      if (body.catalogId !== undefined && body.catalogId !== A2UI_BASIC_CATALOG) refuse(`${at}.catalogId: only the basic catalog ${A2UI_BASIC_CATALOG} is supported.`);
      if (body.sendDataModel !== undefined && typeof body.sendDataModel !== "boolean") refuse(`${at}.sendDataModel: give true or false.`);
      if (body.dataModel !== undefined && !isObject(body.dataModel)) refuse(`${at}.dataModel: give a JSON object.`);
      const components = body.components === undefined ? [] : checkComponents(body.components, `${at}.components`);
      states.set(surfaceId, { components: new Map(components.map((component) => [component.id, component])), data: structuredClone(body.dataModel ?? {}), deleted: false });
      continue;
    }
    if (kind === "deleteSurface") { states.set(surfaceId, { components: new Map(), data: {}, deleted: true }); continue; }
    if (!states.has(surfaceId) && known.has(surfaceId)) {
      const old = known.get(surfaceId);
      states.set(surfaceId, { components: new Map(old.components), data: structuredClone(old.data), deleted: false });
    }
    const state = states.get(surfaceId);
    if (!state || state.deleted) refuse(`${at}: surface "${surfaceId}" does not exist. Create it first with createSurface.`);
    if (kind === "updateComponents") {
      for (const component of checkComponents(body.components, `${at}.components`)) state.components.set(component.id, component);
      continue;
    }
    if (body.path !== undefined && (typeof body.path !== "string" || !POINTER.test(body.path))) refuse(`${at}.path: give a JSON pointer such as "/form/day".`);
    const value = Object.hasOwn(body, "value") ? structuredClone(body.value) : undefined;
    if ((body.path ?? "") === "") {
      if (value !== undefined && !isObject(value)) refuse(`${at}.value: the root of the data model is a JSON object.`);
      state.data = value ?? {};
    } else {
      const reason = place(state.data, body.path, value);
      if (reason) refuse(`${at}.path: ${reason}.`);
    }
  }
  for (const [surfaceId, state] of states) if (!state.deleted) checkSurface(surfaceId, state.components);
  return states;
}

/**
 * Check the A2UI v1.0 messages of one call. Each surface that the call changes must be created in that call: this check
 * knows no surface of an earlier call. Returns the checked copy of the messages, or one error text. It never throws.
 */
export function checkA2uiMessages(messages) {
  try {
    const list = normalize(messages);
    const states = review(envelope(list), new Map());
    return { ok: true, messages: list, surfaces: [...states].map(([surfaceId, state]) => ({ surfaceId, components: state.components.size, deleted: state.deleted })) };
  } catch (error) {
    // Any other error is a defect of the check. The messages are then refused too.
    return { ok: false, error: error instanceof Refusal ? error.message : "The messages could not be checked." };
  }
}

// ---- The renderer

const absolute = (path, scope) => {
  const text = String(path ?? "");
  return text === "" || text.startsWith("/") ? text : `${scope === "/" ? "" : scope}/${text}`;
};
const textOf = (value) => value === undefined || value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
const boundPath = (value, scope) => isObject(value) && typeof value["@path"] === "string" ? absolute(value["@path"], scope) : null;
const isFormat = (value) => isObject(value) && value["@call"] === "formatString";
const listOf = (value) => Array.isArray(value) ? value.filter((item) => typeof item === "string") : typeof value === "string" ? [value] : [];
// A copy of a value without prototypes: a key "__proto__" stays a plain key of the JSON.
const plain = (value) => {
  if (Array.isArray(value)) return value.map(plain);
  if (!isObject(value)) return value;
  const copy = Object.create(null);
  for (const [key, item] of Object.entries(value)) copy[key] = plain(item);
  return copy;
};
// "required" of a value that is not an object: a value that is set. A text of spaces counts as empty, as the Compare
// page has always done.
const filled = (value) => value === undefined || value === null ? false : typeof value === "string" ? value.trim() !== ""
  : Array.isArray(value) ? value.length > 0 : true;

// The budget of one pass: a first draw of a surface, a later draw of a tab panel or a modal content, or one refresh after
// a change of the data model. Each component instance, ChoicePicker option and tab button takes one instance before it is
// made; each drawn character takes one of `text`; each condition step of @checks takes one of `steps`. A click checks
// again with a budget of its own. `out`: the budget is used up, so the pass stops.
const newBudget = () => ({ instances: A2UI_DRAW.instances, text: A2UI_DRAW.text, steps: A2UI_DRAW.steps, out: false });
function take(budget) {
  if (!budget.out && --budget.instances < 0) budget.out = true;
  return !budget.out;
}
function step(budget, size = 1) {
  if (!budget.out && (budget.steps -= size) < 0) budget.out = true;
  return !budget.out;
}
function charge(budget, text) {
  if (text.length > budget.text) { budget.out = true; text = text.slice(0, Math.max(budget.text, 0)); }
  budget.text -= text.length;
  return text;
}

// ---- Added: what the mod uses

export {
  Refusal, isObject, clip, normalize, envelope, review, place, stepsOf,
  absolute, textOf, boundPath, isFormat, listOf, plain, filled,
  newBudget, take, step, charge,
};
