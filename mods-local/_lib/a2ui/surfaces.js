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
//
// With `{ keepUnsent: true }`, each surface keeps two layers: the producer model (`producerData`,
// built from producer messages and non-keyed local edits, never keyed local text) and the draft
// map (`unsent`: `walkr_draftKey -> { text, seq, inFlight, path }`, at most MAX_DRAFTS = 32 entries).
// At each commit, local edit, tab switch and send clear/failure, the shown model (`surface.data`)
// is computed as `producerData` plus an overlay: a key overlays only when exactly one reachable
// editable TextField (counting only the selected child of each Tabs) has that key AND its bound
// path neither equals, covers, nor is covered by the path of any other reachable bound TextField,
// and its draft is not in flight (with the same max-length and stream-limit checks as writeInput();
// a refused overlay logs one line and drops that draft). Keyed editable fields blocked by that rule
// are recorded in `surface.blockedInputs` so tree.js draws them read-only while their drafts stay
// kept. A path bound by no eligible field shows the producer value.
// Keys without a draft are not stored, and an input without `walkr_draftKey` is not kept in the
// draft map. A draft is dropped at a deleteSurface without a same-frame createSurface, at a
// reconnect (clear), at a non-root updateDataModel whose path covers or is covered by its current
// or last bound path (also while the field is hidden), when a new key would pass MAX_DRAFTS (in
// priority order: detached idle, detached in-flight, reachable non-overlaid idle, reachable
// non-overlaid in-flight; oldest edit first within each tier, with one log line), or when a Button
// action carrying its bound path with the draft text of that seq succeeds (clearing rebuilds the
// overlay and syncs editors immediately; while that send is in flight, replies do not overlay it;
// on failure it becomes unsent again; a newer edit survives).
import {
  A2UI_DRAFT_KEY, A2UI_LIMITS, A2UI_MAX_LENGTH, A2UI_VERSION, Refusal, boundPath, envelope, isFormat,
  isObject, newBudget, normalize, plain, review, textOf,
} from "./a2ui-core.js";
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
/** Maximum unsent keyed drafts kept per surface when `keepUnsent` is enabled. */
export const MAX_DRAFTS = 32;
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
let unsentSeq = 0;
const defaultLog = (line) => {
  if (typeof console?.warn === "function") console.warn(line);
  else if (typeof console?.log === "function") console.log(line);
};
const sameValue = (a, b) => a === b
  || (a !== null && b !== null && typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b));

const draftKeyOf = (component) => {
  if (component?.component !== "TextField" || component.variant === "number") return null;
  const key = component["@metadata"]?.extensions?.[A2UI_DRAFT_KEY];
  return typeof key === "string" && key.length > 0 ? key : null;
};

const pathsOverlap = (a, b) => covers(a, b) || covers(b, a);

function selectedTabChild(component, data, tabs) {
  if (!Array.isArray(component.tabs)) return null;
  const list = component.tabs.filter(isObject);
  if (list.length === 0) return null;
  const active = component["@metadata"]?.extensions?.walkr_activeTab;
  const bound = boundPath(active, "");
  const value = bound !== null ? readAt(data, bound) : (tabs?.get(component.id) ?? 0);
  const selected = Number.isInteger(value) && value >= 0 && value < list.length ? value : 0;
  const child = list[selected]?.child;
  return typeof child === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(child) ? child : null;
}

// The child component IDs reachable in a draw of `component` (Tabs visits only its selected child).
function reachableChildIds(component, data, tabs) {
  if (!isObject(component)) return [];
  if (component.component === "Tabs") {
    const child = selectedTabChild(component, data, tabs);
    return child ? [child] : [];
  }
  const ids = [];
  if (component.component === "Card" || component.component === "Button") ids.push(component.child);
  else if (Array.isArray(component.children)) ids.push(...component.children);
  return ids.filter((id) => typeof id === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(id));
}

// Reachable bound TextField components (counting only the selected child of each Tabs):
// - byKey: Map<draftKey, Array<{ component, path }>>
// - fields: Array<{ component, path, key }>
function reachableTextFields(components, data, tabs) {
  const byKey = new Map();
  const fields = [];
  if (!components.has("root")) return { byKey, fields };
  const seen = new Set();
  const stack = ["root"];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const component = components.get(id);
    if (!component) continue;
    if (component.component === "TextField") {
      const path = boundPath(component.value, "");
      if (path !== null) {
        const key = draftKeyOf(component);
        fields.push({ component, path, key });
        if (key !== null) {
          let list = byKey.get(key);
          if (!list) { list = []; byKey.set(key, list); }
          list.push({ component, path });
        }
      }
    }
    const ids = reachableChildIds(component, data, tabs);
    for (let i = ids.length - 1; i >= 0; i -= 1) stack.push(ids[i]);
  }
  return { byKey, fields };
}

// Reachable keyed TextFields, the subset eligible for overlay (exactly one editable field for its
// key and no path overlap with any other reachable bound TextField), and the IDs of blocked fields.
function overlayFields(components, baseData, tabs) {
  const { byKey, fields } = reachableTextFields(components, baseData, tabs);
  const baseView = { data: baseData };
  const editableByKey = new Map();
  const blockedIds = new Set();
  for (const [key, list] of byKey) {
    const editable = list.filter(({ component }) => !frozen(baseView, component));
    if (editable.length === 0) continue;
    const allowed = editable.length === 1
      && !fields.some((other) => other.component !== editable[0].component && pathsOverlap(editable[0].path, other.path));
    if (allowed) editableByKey.set(key, editable[0]);
    else for (const { component } of editable) blockedIds.add(component.id);
  }
  return { byKey, editableByKey, blockedIds };
}

function pickEvictionVictim(drafts, byKey, editableByKey) {
  const pickOldest = (pred) => {
    let bestKey = null, bestSeq = Infinity;
    for (const [k, entry] of drafts) {
      if (!pred(k, entry)) continue;
      if (entry.seq < bestSeq) { bestSeq = entry.seq; bestKey = k; }
    }
    return bestKey;
  };
  return pickOldest((k, e) => !byKey.has(k) && e.inFlight === 0)
    ?? pickOldest((k) => !byKey.has(k))
    ?? pickOldest((k, e) => !editableByKey.has(k) && e.inFlight === 0)
    ?? pickOldest((k) => !editableByKey.has(k));
}

// Computes the shown model = baseData + overlay of eligible editable keyed drafts, staying within `limits`.
// In non-strict mode (commit/tab/send), a draft that exceeds limits or fails writeAt is logged and dropped;
// in strict mode (local edit), any refusal returns `{ ok: false }` without logging or dropping.
function buildOverlay(surface, baseData, drafts, limits, { log = null, strict = false } = {}) {
  const { byKey, editableByKey, blockedIds } = overlayFields(surface.components, baseData, surface.tabs);
  if (drafts.size === 0) return { ok: true, data: baseData, kept: new Map(), blockedIds };
  const kept = new Map();
  let shown = baseData;
  for (const [key, entry] of drafts) {
    const listed = byKey.get(key);
    const rememberedPath = listed
      ? (listed.some((item) => item.path === entry.path) ? entry.path : listed[0].path)
      : entry.path;
    if (entry.inFlight > 0) {
      kept.set(key, { text: entry.text, seq: entry.seq, inFlight: entry.inFlight, path: rememberedPath });
      continue;
    }
    const editable = editableByKey.get(key);
    if (!editable) {
      kept.set(key, { text: entry.text, seq: entry.seq, inFlight: entry.inFlight, path: rememberedPath });
      continue;
    }
    const { component, path } = editable;
    const checked = inputValue(component, entry.text);
    if (!checked.ok) continue;
    if (stepCount(path) > limits.modelDepth) {
      if (strict) return { ok: false };
      log?.(clipLine(`Surface ${surface.id}: unsent value for "${key}" at ${path} was dropped: the path has more than ${limits.modelDepth} steps.`));
      continue;
    }
    if (sameValue(readAt(shown, path), checked.value)) {
      kept.set(key, { text: plain(checked.value), seq: entry.seq, inFlight: entry.inFlight, path });
      continue;
    }
    const written = tryWritePath(shown, path, checked.value, limits);
    if (written.ok) {
      shown = written.data;
      kept.set(key, { text: plain(checked.value), seq: entry.seq, inFlight: entry.inFlight, path });
    } else {
      if (strict) return { ok: false };
      log?.(clipLine(`Surface ${surface.id}: unsent value for "${key}" at ${path} was dropped: ${written.reason}.`));
    }
  }
  return { ok: true, data: shown, kept, blockedIds };
}

// Normalizes and checks a value for an input component, as writeInput() does (max length, slider rules).
function inputValue(component, value) {
  let next = value;
  if (component.component === "TextField") {
    next = String(value);
    const limit = component["@metadata"]?.extensions?.[A2UI_MAX_LENGTH];
    if (Number.isInteger(limit) && next.length > limit) next = next.slice(0, limit);
  } else if (component.component === "Slider") {
    if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false };
  }
  return { ok: true, value: next };
}

function fieldCarriedValue(expr, sent, isText, surface, path) {
  const bound = boundPath(expr, "");
  if (bound !== null) {
    if (!covers(bound, path)) return { carried: false, value: undefined };
    if (isText) return { carried: bound === path, value: sent };
    return { carried: true, value: bound === path ? sent : readAt(sent, path.slice(bound.length)) };
  }
  if (isFormat(expr) && pathsOf(expr).some((item) => covers(item, path))) {
    return { carried: true, value: readAt(surface.data, path) };
  }
  return { carried: false, value: undefined };
}

function sentUnsent(surface, componentId, message) {
  if (!surface?.unsent || surface.unsent.size === 0) return [];
  const event = surface.components.get(componentId)?.action?.event;
  if (!isObject(event)) return [];
  const ctxFields = [];
  if (isObject(event.context)) {
    for (const [name, expr] of Object.entries(event.context)) {
      ctxFields.push({ expr, sent: message.action.context[name], isText: false });
    }
  }
  if (event.userMessage !== undefined) {
    ctxFields.push({ expr: event.userMessage, sent: message.action.userMessage, isText: true });
  }
  if (ctxFields.length === 0) return [];
  const { editableByKey } = overlayFields(surface.components, surface.producerData, surface.tabs);
  const carried = [];
  for (const [key, entry] of surface.unsent) {
    const editable = editableByKey.get(key);
    if (!editable) continue;
    const { path } = editable;
    const matched = readAt(surface.data, path) === entry.text
      && ctxFields.some(({ expr, sent, isText }) => {
        const got = fieldCarriedValue(expr, sent, isText, surface, path);
        return got.carried && got.value === (isText ? textOf(entry.text) : entry.text);
      });
    if (matched) carried.push({ key, seq: entry.seq, text: entry.text });
  }
  return carried;
}

function markInFlight(surface, carried) {
  if (!surface?.unsent) return;
  for (const { key, seq } of carried) {
    const entry = surface.unsent.get(key);
    if (entry && entry.seq === seq) entry.inFlight += 1;
  }
}

function syncOverlayChange(surfaces, surface, notify) {
  const before = surface.data;
  surfaces.applyOverlay(surface);
  if (!sameValue(surface.data, before)) {
    surface.generation += 1;
    surfaces.editors?.sync(surface.token);
    notify();
  }
}

function clearUnsent(surfaces, surface, carried, notify) {
  if (!surface?.unsent) return;
  let cleared = false;
  for (const { key, seq, text } of carried) {
    const entry = surface.unsent.get(key);
    if (entry && entry.seq === seq && entry.text === text) {
      surface.unsent.delete(key);
      cleared = true;
    }
  }
  if (cleared) syncOverlayChange(surfaces, surface, notify);
}

function releaseInFlight(surfaces, surface, carried, notify) {
  if (!surface?.unsent) return;
  let released = false;
  for (const { key, seq } of carried) {
    const entry = surface.unsent.get(key);
    if (entry && entry.seq === seq && entry.inFlight > 0) {
      entry.inFlight -= 1;
      if (entry.inFlight === 0) released = true;
    }
  }
  if (released) syncOverlayChange(surfaces, surface, notify);
}

/**
 * The surfaces of one connection, in the order of their creation. Each surface is `{ id, token,
 * generation, components: Map, data, missing, error, notes: Map }`. `token` is unique for each
 * lifetime of a surface (from its create to its delete), over all connections. `generation` is
 * the stamp of a draw: it counts each change of the surface, by a frame or by an input, so a click
 * of an earlier draw finds it changed. `missing` lists the IDs that the tree names and that have
 * not come yet ("root" first). `error` is the last refusal, shown until a frame changes the
 * surface. `notes` holds the line under each Button, and `tabs` the selected tab of each Tabs
 * without walkr_activeTab (component ID to index), for this lifetime only. When `options.keepUnsent`
 * is true, `unsent` tracks user edits from writeInput() by `walkr_draftKey` until dropped or sent
 * via press(), restoring them only into editable inputs with the same key.
 */
export class Surfaces {
  constructor(limits = STREAM_LIMITS, { keepUnsent = false, log = null } = {}) {
    this.limits = limits ?? STREAM_LIMITS;
    this.keepUnsent = Boolean(keepUnsent);
    this.log = typeof log === "function" ? log : defaultLog;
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
        if (kind === "createSurface") {
          next = {
            live: true, fresh: true, created: index, ...this.shape(id, entry, null),
            data: entry.body.dataModel ?? {}, own: true, tabs: new Map(),
            droppedKeys: now?.droppedKeys ? new Set(now.droppedKeys) : new Set(),
            authoritativePaths: now?.authoritativePaths ? new Set(now.authoritativePaths) : new Set(),
          };
        } else if (kind === "deleteSurface") {
          next = { live: false, droppedKeys: now.droppedKeys, authoritativePaths: now.authoritativePaths };
        } else if (kind === "updateComponents") {
          next = { ...now, ...this.shape(id, entry, now) };
        } else {
          const written = this.write(now.own ? now.data : JSON.parse(JSON.stringify(now.data)), entry);
          next = { ...now, data: written.data, own: true };
          if (this.keepUnsent && written.pointer !== "") {
            next.authoritativePaths = new Set(now.authoritativePaths);
            next.authoritativePaths.add(written.pointer);
            next.droppedKeys = new Set(now.droppedKeys);
            for (const [key, list] of reachableTextFields(now.components, now.data, now.tabs).byKey) {
              if (list.some(({ path }) => pathsOverlap(written.pointer, path))) {
                next.droppedKeys.add(key);
              }
            }
          }
        }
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
    return surface ? {
      live: true, fresh: false, created: -1, components: surface.components, missing: surface.missing,
      data: this.keepUnsent ? surface.producerData : surface.data, own: false, tabs: surface.tabs,
      droppedKeys: new Set(), authoritativePaths: new Set(),
    } : null;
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
    const previous = new Map();
    for (const [id, next] of states) {
      if (next.live && this.map.has(id)) previous.set(id, this.map.get(id));
      if (!next.live || next.fresh) this.map.delete(id);
    }
    const order = [...states].filter(([, next]) => next.live).sort(([, a], [, b]) => (a.fresh ? a.created : -1) - (b.fresh ? b.created : -1));
    for (const [id, next] of order) {
      const prev = previous.get(id) ?? null;
      let surface = this.map.get(id);
      if (!surface) {
        this.lifetimes += 1;
        surface = {
          id, token: this.lifetimes, generation: 0, components: new Map(), data: {}, missing: [], error: null,
          notes: new Map(), tabs: new Map(), unsent: this.keepUnsent ? new Map() : null,
          producerData: this.keepUnsent ? {} : null,
          blockedInputs: this.keepUnsent ? new Set() : null,
          log: this.keepUnsent ? this.log : null,
          replacedToken: this.keepUnsent && next.fresh && prev ? prev.token : null,
        };
      }
      surface.generation += 1;
      if (this.keepUnsent) {
        Object.assign(surface, {
          components: next.components, producerData: next.data, data: next.data, missing: next.missing, error: null,
        });
        const prior = prev?.unsent?.size > 0 ? new Map(prev.unsent) : new Map();
        if (prior.size > 0) {
          for (const key of next.droppedKeys) prior.delete(key);
          if (next.authoritativePaths.size > 0) {
            const pointers = [...next.authoritativePaths];
            const overlaps = (path) => pointers.some((pointer) => pathsOverlap(pointer, path));
            for (const [key, entry] of [...prior]) {
              if (entry.path !== null && overlaps(entry.path)) prior.delete(key);
            }
            for (const [key, list] of reachableTextFields(surface.components, surface.producerData, surface.tabs).byKey) {
              if (prior.has(key) && list.some(({ path }) => overlaps(path))) prior.delete(key);
            }
          }
        }
        surface.unsent = prior;
        this.applyOverlay(surface);
      } else {
        Object.assign(surface, { components: next.components, data: next.data, missing: next.missing, error: null });
      }
      this.map.set(id, surface);
    }
    this.error = null;
    return { ok: true, errors: [], changed: [...states.keys()] };
  }

  // Computes `surface.data` = `surface.producerData` + overlay of surviving keyed drafts.
  applyOverlay(surface) {
    const built = buildOverlay(surface, surface.producerData, surface.unsent, this.limits, { log: this.log });
    surface.unsent = built.kept;
    surface.data = built.data;
    surface.blockedInputs = built.blockedIds;
  }

  // One updateDataModel at the boundary of the copied core (a2ui_protocol.md, updateDataModel; agent_to_renderer.json,
  // UpdateDataModelMessage): "/" or no path is the whole model, an explicit null takes the key out, and `value` is
  // required. Returns `{ data, pointer }`. `data` is a copy that the frame owns.
  write(data, { body, where }) {
    const at = `${where}.updateDataModel`;
    if (!Object.hasOwn(body, "value")) throw new Refusal(`${at}: give "value"; null takes the key out.`);
    if (body.path !== undefined && (typeof body.path !== "string" || !POINTER.test(body.path))) throw new Refusal(`${at}.path: give a JSON pointer such as "/form/day".`);
    const pointer = body.path === undefined || body.path === "/" ? "" : body.path;
    // The steps of a path are counted before place() makes a missing level.
    if (stepCount(pointer) > this.limits.modelDepth) throw new Refusal(`${at}.path: a path has at most ${this.limits.modelDepth} steps.`);
    if (pointer === "") {
      if (!isObject(body.value)) throw new Refusal(`${at}.value: the root of the data model is a JSON object.`);
      return { data: body.value, pointer };
    }
    const reason = body.value === null ? removeAt(data, pointer) : writeAt(data, pointer, body.value);
    if (reason) throw new Refusal(`${at}.path: ${reason}.`);
    return { data, pointer };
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
  const carried = sentUnsent(surface, componentId, made.message);
  markInFlight(surface, carried);
  note("Sending…");
  let sent = { ok: false };
  try {
    sent = await link.send(made.message);
  } finally {
    if (carried.length > 0) {
      const live = surfaces.get(surfaceId);
      if (sent?.ok) clearUnsent(surfaces, live, carried, notify);
      else releaseInFlight(surfaces, live, carried, notify);
    }
  }
  note(sent.ok ? `Sent ${made.message.action.name} at ${made.message.action.timestamp.slice(11, 19)} UTC.` : sent.error);
  return sent.ok ? made.message : null;
}

/**
 * Writes the value of an input to the data model of its surface at once. Returns true when the
 * model changed (the draw stamp `generation` then counts it). A frozen input (walkr_readOnly), a
 * Slider value that is not a finite number, a path of
 * more than modelDepth steps, a write that the path resolver refuses and a model over the stream
 * limits change nothing: the write goes to a copy, and the copy replaces the model only when it
 * passes. When `surface.unsent` is enabled (keepUnsent) and the input carries `walkr_draftKey`,
 * records the value under that key until dropped or sent by an action whose context reads its path.
 */
export function writeInput(surface, componentId, value, limits = STREAM_LIMITS) {
  const component = surface ? surface.components.get(componentId) : null;
  if (!component) return false;
  const path = boundPath(component.value, "");
  if (path === null || frozen(surface, component)) return false;
  const checked = inputValue(component, value);
  if (!checked.ok) return false;
  if (!surface.unsent) return writePath(surface, path, checked.value, limits);
  const key = draftKeyOf(component);
  if (key !== null) {
    const { byKey, editableByKey } = overlayFields(surface.components, surface.producerData, surface.tabs);
    if (editableByKey.get(key)?.component !== component) return false;
    const drafts = new Map(surface.unsent);
    let evicted = null;
    if (!drafts.has(key) && drafts.size >= MAX_DRAFTS) {
      evicted = pickEvictionVictim(drafts, byKey, editableByKey);
      if (evicted === null) {
        (surface.log ?? defaultLog)(clipLine(`Surface ${surface.id}: unsent value for "${key}" was dropped: at most ${MAX_DRAFTS} unsent drafts per surface.`));
        return false;
      }
      drafts.delete(evicted);
    }
    const seq = unsentSeq + 1;
    drafts.delete(key);
    drafts.set(key, { text: checked.value, seq, inFlight: 0, path });
    const built = buildOverlay(surface, surface.producerData, drafts, limits, { strict: true });
    if (!built.ok) return false;
    unsentSeq = seq;
    if (evicted !== null) {
      (surface.log ?? defaultLog)(clipLine(`Surface ${surface.id}: unsent value for "${evicted}" was dropped: at most ${MAX_DRAFTS} unsent drafts per surface.`));
    }
    surface.unsent = built.kept;
    surface.data = built.data;
    surface.blockedInputs = built.blockedIds;
    surface.generation += 1;
    return true;
  }
  const baseNext = tryWritePath(surface.producerData, path, checked.value, limits);
  if (!baseNext.ok) return false;
  const built = buildOverlay(surface, baseNext.data, surface.unsent, limits, { strict: true });
  if (!built.ok) return false;
  surface.producerData = baseNext.data;
  surface.unsent = built.kept;
  surface.data = built.data;
  surface.blockedInputs = built.blockedIds;
  surface.generation += 1;
  return true;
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
    if (surface.unsent) {
      const built = buildOverlay(surface, surface.producerData, surface.unsent, limits, { log: surface.log ?? defaultLog });
      surface.unsent = built.kept;
      surface.data = built.data;
      surface.blockedInputs = built.blockedIds;
    }
    surface.generation += 1;
    return true;
  }
  if (!surface.unsent) return writePath(surface, path, index, limits);
  const baseNext = tryWritePath(surface.producerData, path, index, limits);
  if (!baseNext.ok) return false;
  const built = buildOverlay(surface, baseNext.data, surface.unsent, limits, { log: surface.log ?? defaultLog });
  surface.producerData = baseNext.data;
  surface.unsent = built.kept;
  surface.data = built.data;
  surface.blockedInputs = built.blockedIds;
  surface.generation += 1;
  return true;
}

function tryWritePath(data, path, value, limits) {
  if (stepCount(path) > limits.modelDepth) return { ok: false, reason: `the path has more than ${limits.modelDepth} steps` };
  const copy = JSON.parse(JSON.stringify(data));
  const pathErr = writeAt(copy, path, value);
  if (pathErr !== null) return { ok: false, reason: pathErr };
  const over = modelOver(copy, limits);
  if (over !== null) return { ok: false, reason: over };
  return { ok: true, data: copy };
}

// One write of the panel to the data model: on a copy, which replaces the model only when the path resolver takes the
// path and the model stays within the stream limits.
function writePath(surface, path, value, limits) {
  const next = tryWritePath(surface.data, path, value, limits);
  if (!next.ok) return false;
  surface.data = next.data;
  surface.generation += 1;
  return true;
}

/** A copy of the data model value at a path, without prototypes. */
export const valueAt = (surface, path) => plain(readAt(surface.data, path));
