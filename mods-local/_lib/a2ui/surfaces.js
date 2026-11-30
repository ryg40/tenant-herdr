// The A2UI surfaces of one connection: each text frame goes through the owner's check, then
// changes its surfaces. Pure: no import from "herdr" or "gpui-kit", so `node --test` loads it.
//
// A frame is one A2UI v1.0 message, or a JSON array of at most 8 (A2UI_LIMITS.messages). The
// check of one frame is the check of `checkA2uiMessages` with the surfaces of earlier frames
// known: normalize() and envelope() take the limits of the frame (8 messages, 64 KB, 200
// components, 4 new surfaces, depth 32), and review() checks the components of each message
// on the staged state of its surface, as the owner's createA2uiHost().apply() does.
// checkA2uiMessages() itself knows no surface of an earlier call, so it would refuse each update
// of a stream. The data messages are applied here, in the order of the frame, through paths.js.
//
// The stream has limits of its own (STREAM_LIMITS), apart from those of one call: the surfaces
// that one connection holds, and the size and depth of each data model after a write.
import {
  A2UI_LIMITS, A2UI_MAX_LENGTH, A2UI_VERSION, Refusal, boundPath, envelope, isFormat,
  isObject, newBudget, normalize, plain, review, textOf,
} from "./a2ui-core.js";
import { isRating } from "./compare-stars.js";
import { clipLine, failingRule, nodes, surfaceTree } from "./tree.js";
import { checkTemplates, covers, frozen, pathsOf, readAt, readField, removeAt, resolve, writeAt } from "./paths.js";

// The bounded line and the @checks rule live in tree.js, which draws them; they are exported here as before.
export { ERROR_CHARS, clipLine, failingRule } from "./tree.js";
// The path resolver lives in paths.js, which tree.js reads through too.
export { inputText, removeAt } from "./paths.js";
/**
 * The limits of one connection's stream: the surfaces it holds (a surface that waits for its
 * root counts), the JSON bytes and the depth of a data model after a write from the agent or
 * from an input, and the JSON bytes of one action.
 */
export const STREAM_LIMITS = Object.freeze({ surfaces: 8, modelBytes: 64 * 1024, modelDepth: 32, actionBytes: 16 * 1024 });
// The pointer of updateDataModel, as in the copied core (a2ui-core.js:105): review() checks it there, and this module
// applies the data messages itself.
const POINTER = /^(?:\/(?:[^~/]|~[01])*)*$/;

/** The UTF-8 bytes of a text, counted as the copied core's byteLength counts them (a lone surrogate: 3). */
export function utf8Bytes(text) {
  let bytes = 0;
  for (const char of text) { const code = char.codePointAt(0); bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4; }
  return bytes;
}

const stepCount = (pointer) => (pointer === "" ? 0 : pointer.split("/").length - 1);
// True when a value holds a value deeper than `room` levels below it (the measure of the core's depthOf).
const tooDeep = (value, room) => value !== null && typeof value === "object" && Object.values(value).some((item) => room === 0 || tooDeep(item, room - 1));
/** Null, or why a data model is over the stream limits. */
function modelOver(data, limits) {
  if (tooDeep(data, limits.modelDepth)) return `the data model would be deeper than ${limits.modelDepth} levels`;
  const bytes = utf8Bytes(JSON.stringify(data));
  return bytes > limits.modelBytes ? `the data model would have ${bytes} bytes of JSON; the limit is ${limits.modelBytes}` : null;
}

// The component IDs that a component names, read with care: it is not checked yet (referencesOf of the core).
function namedIds(raw) {
  if (!isObject(raw)) return [];
  const ids = ["child", "trigger", "content"].map((key) => raw[key]);
  if (Array.isArray(raw.children)) ids.push(...raw.children);
  else if (isObject(raw.children)) ids.push(raw.children.componentId);
  if (Array.isArray(raw.tabs)) for (const tab of raw.tabs) ids.push(isObject(tab) ? tab.child : null);
  return ids.filter((id) => typeof id === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(id));
}

// A component that the tree names and that has not come yet stands in as a leaf for the check of the core.
const stubOf = (id) => (id === "root" ? { id, component: "Column", children: [] } : { id, component: "Divider" });

/**
 * The surfaces of one connection, in the order of their creation. Each surface is `{ id, token,
 * generation, components: Map, data, missing, error, notes: Map }`. `token` is unique for each
 * lifetime of a surface (from its create to its delete), over all connections. `generation` is
 * the stamp of a draw: it counts each change of the surface, by a frame or by an input, so a click
 * of an earlier draw finds it changed. `missing` lists the IDs that the tree names and that have
 * not come yet ("root" first). `error` is the last refusal, shown until a frame changes the
 * surface. `notes` holds the line under each Button, and `tabs` the selected tab of each Tabs
 * without walkr_activeTab (component ID to index), for this lifetime only.
 */
export class Surfaces {
  constructor(limits = STREAM_LIMITS) {
    this.limits = limits;
    this.map = new Map();
    /** The one error line of the connection: a frame that names no live surface, or an unknown ID. */
    this.error = null;
    this.lifetimes = 0;
    /** The editors of the panel (controls.js sets itself here): an action waits while one shows other data. */
    this.editors = null;
  }

  list() { return [...this.map.values()]; }
  get(id) { return this.map.get(id) ?? null; }
  /** The surface `id` while it is still the lifetime `token` (and the draw `generation`, when given), or null. */
  current(id, token, generation) {
    const surface = this.map.get(id);
    return surface && surface.token === token && (generation === undefined || surface.generation === generation) ? surface : null;
  }
  clear() { this.map.clear(); this.error = null; }

  /**
   * Applies one frame: one stage(), then one commit(). Returns `{ ok, errors, changed }`:
   * `changed` lists the surface IDs that the frame changed. A refused frame changes only its error
   * line: on the live surface that its refused message names, or the one line of the connection
   * for an ID that is not live (it makes no card). No token, generation, data or component moves.
   */
  apply(frame) {
    if (typeof frame !== "string") return this.fail("A binary frame was refused. A frame is a JSON text.");
    // Each UTF-16 unit is at least one UTF-8 byte: a longer text is over the limit before its bytes are counted.
    if (frame.length > A2UI_LIMITS.bytes || utf8Bytes(frame) > A2UI_LIMITS.bytes) return this.fail(`A frame of more than ${A2UI_LIMITS.bytes} bytes was refused.`);
    let parsed;
    try { parsed = JSON.parse(frame); } catch { return this.fail("A frame that is not JSON was refused."); }
    let entries;
    try {
      entries = envelope(normalize(Array.isArray(parsed) ? parsed : [parsed]));
    } catch (failure) {
      const reason = failure instanceof Refusal ? failure.message : "The frame could not be checked.";
      const owner = this.ownerOf(parsed);
      return owner ? { ok: false, errors: [this.mark(owner, reason)], changed: [] } : this.fail(`A frame was refused: ${reason}`);
    }
    const staged = this.stage(entries);
    if (!staged.ok) {
      const live = this.map.get(staged.surfaceId);
      return { ok: false, errors: [live ? this.mark(live, staged.reason) : (this.error = clipLine(`Surface ${staged.surfaceId} refused: ${staged.reason}`))], changed: [] };
    }
    return this.commit(staged.states);
  }

  /**
   * The frame on staged copies, message by message, before any change: `{ ok: true, states }` or `{ ok: false,
   * surfaceId, reason }`. One rule: every message passes the same full checks on the staged state of its surface,
   * whatever comes after it (order and slots, components, references, no cycle, instance budget, model bytes and depth).
   */
  stage(entries) {
    const states = new Map();
    // The slots of the connection, counted message by message: a delete frees its slot for a later create.
    let held = this.map.size;
    for (const [index, entry] of entries.entries()) {
      const { kind, surfaceId: id, where } = entry;
      const now = states.has(id) ? states.get(id) : this.liveState(id);
      const refused = (reason) => ({ ok: false, surfaceId: id, reason });
      // The order of the stream (a2ui_protocol.md, createSurface; agent_to_renderer.json, deleteSurface).
      if (kind === "createSurface") {
        if (now?.live) return refused(`${where}.createSurface: surface "${id}" exists already. Delete it first with deleteSurface.`);
        if (held >= this.limits.surfaces) return refused(`${where}.createSurface: one connection holds at most ${this.limits.surfaces} surfaces.`);
      } else if (!now?.live) return refused(`${where}.${kind}: surface "${id}" does not exist. Create it first with createSurface.`);
      let next;
      try {
        if (kind === "createSurface") next = { live: true, fresh: true, created: index, ...this.shape(id, entry, null), data: entry.body.dataModel ?? {}, own: true };
        else if (kind === "deleteSurface") next = { live: false };
        else if (kind === "updateComponents") next = { ...now, ...this.shape(id, entry, now) };
        else next = { ...now, data: this.write(now.own ? now.data : JSON.parse(JSON.stringify(now.data)), entry), own: true };
        const over = next.live ? modelOver(next.data, this.limits) : null;
        if (over) throw new Refusal(`${where}.${kind}: ${over}.`);
      } catch (failure) {
        return refused(failure instanceof Refusal ? failure.message : "the check failed.");
      }
      if (kind === "createSurface") held += 1; else if (kind === "deleteSurface") held -= 1;
      states.set(id, next);
    }
    return { ok: true, states };
  }

  // The staged state of a live surface, or null. Its data is shared until the first write of the frame copies it.
  liveState(id) {
    const surface = this.map.get(id);
    return surface ? { live: true, fresh: false, created: -1, components: surface.components, missing: surface.missing, data: surface.data, own: false } : null;
  }

  /**
   * The components after one createSurface or updateComponents: `{ components, missing }`. review() of the copied core
   * checks the message on the staged components, and its checkSurface() the whole tree. Progressive rendering
   * (a2ui_protocol.md, updateComponents and the adjacency list): the root and the children may come in later frames,
   * so each ID that the tree names and that has not come stands in as a leaf for the check, and goes after it. Then
   * each ${...} part of the new components must be a binding path of the core's grammar (paths.js, checkTemplates).
   */
  shape(id, entry, now) {
    const base = entry.kind === "createSurface" ? new Map() : now.components;
    const final = new Map(base);
    if (Array.isArray(entry.body.components)) for (const raw of entry.body.components) if (isObject(raw) && typeof raw.id === "string") final.set(raw.id, raw);
    const wanted = new Set(final.has("root") ? [] : ["root"]);
    for (const raw of final.values()) for (const target of namedIds(raw)) if (!final.has(target)) wanted.add(target);
    const stubs = [...wanted].map(stubOf);
    let message = entry, known = new Map();
    if (entry.kind === "createSurface") {
      const body = entry.body;
      const list = body.components === undefined ? stubs : Array.isArray(body.components) ? [...body.components, ...stubs] : body.components;
      message = { ...entry, body: { ...body, components: list } };
    } else known = new Map([[id, { components: new Map([...base, ...stubs.map((stub) => [stub.id, stub])]), data: {} }]]);
    const placed = new Set(stubs);
    const components = new Map([...review([message], known).get(id).components].filter(([, component]) => !placed.has(component)));
    if (Array.isArray(entry.body.components)) {
      entry.body.components.forEach((raw, index) => checkTemplates(raw, `${entry.where}.${entry.kind}.components[${index}] (${raw.id})`));
    }
    return { components, missing: [...wanted] };
  }

  // The one place where a frame changes the surfaces, after stage() passed it whole. A delete or a new lifetime takes
  // the old card out; the new lifetimes come at the end in the order of their last createSurface (one card per
  // surface, in the order of creation); an update keeps its card's place.
  commit(states) {
    for (const [id, next] of states) if (!next.live || next.fresh) this.map.delete(id);
    const order = [...states].filter(([, next]) => next.live).sort(([, a], [, b]) => (a.fresh ? a.created : -1) - (b.fresh ? b.created : -1));
    for (const [id, next] of order) {
      let surface = this.map.get(id);
      if (!surface) {
        this.lifetimes += 1;
        surface = { id, token: this.lifetimes, generation: 0, components: new Map(), data: {}, missing: [], error: null, notes: new Map(), tabs: new Map() };
      }
      surface.generation += 1;
      Object.assign(surface, { components: next.components, data: next.data, missing: next.missing, error: null });
      this.map.set(id, surface);
    }
    this.error = null;
    return { ok: true, errors: [], changed: [...states.keys()] };
  }

  // One updateDataModel at the boundary of the copied core (a2ui_protocol.md, updateDataModel; agent_to_renderer.json,
  // UpdateDataModelMessage): "/" or no path is the whole model, an explicit null takes the key out, and `value` is
  // required. Returns the next model. `data` is a copy that the frame owns.
  write(data, { body, where }) {
    const at = `${where}.updateDataModel`;
    if (!Object.hasOwn(body, "value")) throw new Refusal(`${at}: give "value"; null takes the key out.`);
    if (body.path !== undefined && (typeof body.path !== "string" || !POINTER.test(body.path))) throw new Refusal(`${at}.path: give a JSON pointer such as "/form/day".`);
    const pointer = body.path === undefined || body.path === "/" ? "" : body.path;
    // The steps of a path are counted before place() makes a missing level.
    if (stepCount(pointer) > this.limits.modelDepth) throw new Refusal(`${at}.path: a path has at most ${this.limits.modelDepth} steps.`);
    if (pointer === "") {
      if (!isObject(body.value)) throw new Refusal(`${at}.value: the root of the data model is a JSON object.`);
      return body.value;
    }
    const reason = body.value === null ? removeAt(data, pointer) : writeAt(data, pointer, body.value);
    if (reason) throw new Refusal(`${at}.path: ${reason}.`);
    return data;
  }

  // The live surface that a refused frame of one message names, or null: in a batch the failing
  // message is not known for sure, so its refusal is the line of the connection.
  ownerOf(parsed) {
    const list = Array.isArray(parsed) ? parsed : [parsed];
    if (list.length !== 1 || !isObject(list[0])) return null;
    const kinds = Object.keys(list[0]).filter((key) => key !== "version");
    const body = kinds.length === 1 ? list[0][kinds[0]] : null;
    return isObject(body) && typeof body.surfaceId === "string" ? this.map.get(body.surfaceId) ?? null : null;
  }

  fail(reason) {
    this.error = clipLine(reason);
    return { ok: false, errors: [this.error], changed: [] };
  }

  mark(surface, reason) {
    surface.error = clipLine(`Surface ${surface.id} not changed: ${reason}`);
    return surface.error;
  }
}

// True when a literal list or object holds a binding or a call below its top: the copied core resolves only the top of
// a value (readValue), so the action would send the directive itself.
const nests = (value) => (Array.isArray(value) ? value.some(nests) : isObject(value) && Object.entries(value).some(([key, item]) => key.startsWith("@") || nests(item)));

// Why one field of an action cannot go out now, or null: the egress rule of this proof (no field reads the whole data
// model), then the three rules of actionMessage() for each path that the field reads. The context goes out "after
// resolving all dynamic data bindings" (a2ui_protocol.md:1453). Each path is in the one spelling of paths.js (pathsOf),
// as are the paths of `tree.shown`, `tree.hidden` and the editors, so these comparisons are exact.
function refusedField(surface, tree, editors, value) {
  const paths = pathsOf(value);
  if (paths.some((path) => path === "" || path === "/")) return "reads the whole data model. An action sends only the fields that it names.";
  if (!isFormat(value) && boundPath(value, "") === null && nests(value)) return "holds a binding inside a list or an object. This proof resolves a binding only at the top of a field.";
  for (const path of paths) {
    const at = resolve(surface.data, path);
    if (at.error || at.value === undefined) return `names no data at ${path}.`;
    const hidden = [...tree.hidden].find((bound) => covers(bound, path) || covers(path, bound));
    if (hidden !== undefined) return `reads ${path}, and a control bound to ${hidden} cannot show the value there as it is.`;
    if (![...tree.shown].some((shown) => covers(shown, path))) return `reads ${path}, which no control or text of this surface shows.`;
    const field = editors?.differs(surface, path) ?? null;
    if (field !== null) return `reads ${path}, and the field ${field} shows another text. Type in it or leave it, then press again.`;
  }
  return null;
}

/**
 * The A2UI v1.0 `action` message of a click on a Button: `{ ok: true, message }` or `{ ok: false, error }`. A failed
 * `@checks` rule sends nothing, as in the owner's renderer. Rule: what the user sees is what Submit sends. Each data
 * model path that the action reads (a binding or a ${...} part of its context or userMessage) must (a) name data that
 * resolve() finds, (b) be shown, as it is, by a control or a text of a draw that nothing cut (surfaceTree: `over`,
 * `shown`) and held by no control that cannot show it (`hidden`), and (c) match each editor that shows it now
 * (`editors`, the panel's controls). The context is a map of fields, never a binding or a call, and the action has at
 * most `limits.actionBytes` of JSON. Else it sends nothing. The message holds the values that these checks read.
 */
export function actionMessage(surface, componentId, { limits = STREAM_LIMITS, editors = null } = {}) {
  const component = surface ? surface.components.get(componentId) : null;
  if (!component || component.component !== "Button" || !isObject(component.action?.event)) return { ok: false, error: "This button has no action." };
  const rule = failingRule(surface, component);
  if (rule) return { ok: false, error: clipLine(rule.message || "Check this value.") };
  const tree = surfaceTree(surface);
  if (tree.over) return { ok: false, error: "Not sent: this surface is too large to show in full, so the action could send a text that is not shown." };
  const event = component.action.event, context = event.context ?? {};
  if (!isObject(context) || Object.keys(context).some((key) => key.startsWith("@"))) return { ok: false, error: "Not sent: the context of this action is a binding or a call, not a map of fields." };
  const fields = Object.entries(context).map(([key, value]) => ({ key, value, text: false }));
  if (event.userMessage !== undefined) fields.push({ key: "userMessage", value: event.userMessage, text: true });
  const tooLarge = { ok: false, error: `Not sent: the action would have more than ${limits.actionBytes} bytes of JSON.` };
  const budget = { ...newBudget(), text: limits.actionBytes };
  // The fixed part of the message, as actionOf() builds it with an empty context (an ISO timestamp has 24 characters).
  let bytes = utf8Bytes(JSON.stringify({ version: "1.0", action: { name: String(event.name), surfaceId: surface.id, sourceComponentId: component.id, timestamp: new Date(0).toISOString(), context: {} } }));
  let members = 0;
  const values = Object.create(null);
  let userMessage;
  for (const { key, value, text } of fields) {
    const why = refusedField(surface, tree, editors, value);
    if (why) return { ok: false, error: clipLine(`Not sent: "${key}" ${why}`) };
    // A binding reads the model without a copy; a formatString text spends the budget of the action.
    const resolved = readField(surface, value, budget);
    // Each field as it goes out, as the core's actionOf() makes it: userMessage as a text after a comma, a context
    // member as its JSON, with a comma before each member but the first. Each has a colon.
    const comma = text || members++ > 0 ? 1 : 0;
    bytes += comma + utf8Bytes(JSON.stringify(key)) + 1 + utf8Bytes(JSON.stringify(text ? textOf(resolved) : resolved ?? null));
    if (budget.out || bytes > limits.actionBytes) return tooLarge;
    if (text) userMessage = textOf(resolved); else values[key] = plain(resolved ?? null);
  }
  // The message of the core's actionOf() (source a2ui.js:869-876), from the values above: no second read of the model.
  const action = { name: String(event.name), surfaceId: surface.id, sourceComponentId: component.id, timestamp: new Date().toISOString(), context: values };
  if (userMessage !== undefined) action.userMessage = userMessage;
  const message = { version: A2UI_VERSION, action };
  if (utf8Bytes(JSON.stringify(message)) > limits.actionBytes) return tooLarge;
  return { ok: true, message };
}

/**
 * A click on a Button that was drawn for the surface lifetime `token` and its draw `generation`:
 * sends its action on `link` when the surface is still that draw and the action passes. A line
 * under the Button goes to the surface of that lifetime only: after a delete, a late send result
 * writes nowhere. Returns the sent message, or null.
 */
export async function press(surfaces, link, { surfaceId, componentId, token, generation }, notify = () => {}) {
  const surface = surfaces.current(surfaceId, token);
  if (!surface) return null;
  const note = (text) => {
    if (!surfaces.current(surfaceId, token)) return;
    surface.notes.set(componentId, clipLine(text));
    notify();
  };
  // A click of an earlier draw: the surface changed after the user saw it.
  if (surface.generation !== generation) { note("Not sent: this surface changed after it was drawn. Look at it again, then press."); return null; }
  const made = actionMessage(surface, componentId, { limits: surfaces.limits, editors: surfaces.editors });
  if (!made.ok) { note(made.error); return null; }
  if (!link) { note("Not sent: a check connects to nothing."); return null; }
  note("Sending…");
  const sent = await link.send(made.message);
  note(sent.ok ? `Sent ${made.message.action.name} at ${made.message.action.timestamp.slice(11, 19)} UTC.` : sent.error);
  return sent.ok ? made.message : null;
}

/**
 * Writes the value of an input to the data model of its surface at once. Returns true when the
 * model changed (the draw stamp `generation` then counts it). A frozen input (walkr_readOnly), a
 * Slider value that is not a finite number (a rating from 1 to 10 with walkr_stars), a path of
 * more than modelDepth steps, a write that the path resolver refuses and a model over the stream
 * limits change nothing: the write goes to a copy, and the copy replaces the model only when it
 * passes.
 */
export function writeInput(surface, componentId, value, limits = STREAM_LIMITS) {
  const component = surface ? surface.components.get(componentId) : null;
  if (!component) return false;
  const path = boundPath(component.value, "");
  if (path === null || frozen(surface, component)) return false;
  let next = value;
  if (component.component === "TextField") {
    next = String(value);
    const limit = component["@metadata"]?.extensions?.[A2UI_MAX_LENGTH];
    if (Number.isInteger(limit) && next.length > limit) next = next.slice(0, limit);
  }
  if (component.component === "Slider") {
    const fits = component["@metadata"]?.extensions?.walkr_stars ? isRating(value) : typeof value === "number" && Number.isFinite(value);
    if (!fits) return false;
  }
  return writePath(surface, path, next, limits);
}

/**
 * A click on the tab `index` of a Tabs component, in its drawn occurrence `key` (tree.js: the component ID for the
 * first occurrence, `id~2` for the second). With walkr_activeTab the index goes to its bound path, as the write of an
 * input (writePath: the path resolver and the stream limits apply); without it, the panel keeps the selection for this
 * surface lifetime (`surface.tabs`), and the data model does not change. Rule: a click on the tab that the panel shows
 * writes nothing. The tab that it shows comes from the one selection rule of the draw (tree.js, tabs), read from the
 * occurrence that the user clicked: two occurrences of one Tabs can show other tabs (the text budget can cut the titles
 * of the second). So a value that shows as the fallback tab 0 (out of range, missing, not a whole number) stays as the
 * agent wrote it until the user picks another tab. (The Compare page writes the index on each click.) Only a drawn tab
 * takes a click. The caller checks the draw stamp first (main.js, tab), so the tree here is the one that the user saw.
 * Returns true when the surface changed: its draw stamp `generation` then counts it.
 */
export function selectTab(surface, componentId, index, limits = STREAM_LIMITS, key = componentId) {
  const component = surface ? surface.components.get(componentId) : null;
  if (component?.component !== "Tabs" || !Number.isInteger(index) || index < 0) return false;
  const drawn = [...nodes(surfaceTree(surface))].find((item) => item.kind === "tabs" && item.key === key && item.id === componentId);
  if (!drawn || index >= drawn.titles.length || index === drawn.selected) return false;
  const path = boundPath(component["@metadata"]?.extensions?.walkr_activeTab, "");
  if (path === null) {
    surface.tabs.set(componentId, index);
    surface.generation += 1;
    return true;
  }
  return writePath(surface, path, index, limits);
}

// One write of the panel to the data model: on a copy, which replaces the model only when the path resolver takes the
// path and the model stays within the stream limits.
function writePath(surface, path, value, limits) {
  if (stepCount(path) > limits.modelDepth) return false;
  const data = JSON.parse(JSON.stringify(surface.data));
  if (writeAt(data, path, value) !== null || modelOver(data, limits) !== null) return false;
  surface.data = data;
  surface.generation += 1;
  return true;
}

/** A copy of the data model value at a path, without prototypes. */
export const valueAt = (surface, path) => plain(readAt(surface.data, path));
