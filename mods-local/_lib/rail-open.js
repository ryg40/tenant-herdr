// A click on a right-rail button that shows a count mark asks the panel mod to open its oldest
// waiting page. The tab bar (`flat-tabs`) writes one request `{ id, at, block }` to the shared key
// of that mod: `block` is the layout block that the click shows. The panel copy that is that
// block takes it one time, clears the key, and opens at most one page through its own row-click
// path. Pure: no import of "herdr" or "gpui-kit".
//
// A `<mod>.<command>` would not stay on disk, but the app gives it only to copies on screen
// (src/mods.rs, send_command), and the panel copy is hidden at the time of the click. So the
// request is a shared value, which any mod can write and which shared.json keeps on disk. A
// value read again opens nothing:
// - Each panel mod keeps one set of taken request ids at module level, which all its copies
//   share (the app shares module state between the copies of a mod): an id that one copy took
//   opens nothing in another copy, also in a copy that replaces it.
// - A copy that starts clears the value of its own block that is in the store (a reload of the
//   mod, a new start of the app) and never serves it, whatever its time says. A value of another
//   block stays for that block; this copy only never serves it.
// - A request with a time at or before the start of the copy, any time in the future, or a time
//   older than OPEN_MAX_AGE_MS opens nothing.
// - A copy cannot learn its block id. When more than one live copy of the mod passes ownBlock
//   for a request (twins), no copy can tell which one the click showed: the request is cleared
//   and no page opens.
// - Mods share one thread: the copy clears the key in the same turn as it takes the request.

/** The shared key of the open request of each panel mod. */
export const OPEN_KEYS = { walkr: "walkr.open-request", artifacts: "artifacts.open-request" };

/** A request older than this, in ms, is stale. */
export const OPEN_MAX_AGE_MS = 10_000;

const ID = /^[0-9a-z]{1,16}-[0-9a-z]{1,16}$/;
/** The most characters of a block id in a request. */
const BLOCK_CHARS = 200;
const ARTIFACT_SLUG = /^[A-Za-z0-9_-]{32}$/;
const WALKR_SESSION_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/;
const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Optional item target on an open request (from a signal toast click): either an artifact slug
// `{ slug }` or a Walkr session `{ id, feedback, machine }`. Invalid values are dropped (null).
function itemOf(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  if (typeof value.slug === "string" && ARTIFACT_SLUG.test(value.slug) && Object.keys(value).length === 1) {
    return { slug: value.slug };
  }
  if (typeof value.id === "string" && WALKR_SESSION_ID.test(value.id)) {
    const feedback = value.feedback === true;
    if (value.feedback !== undefined && typeof value.feedback !== "boolean") return undefined;
    const rawMachine = value.machine;
    const machine = rawMachine === undefined || rawMachine === null ? null
      : (typeof rawMachine === "string" && MACHINE_NAME.test(rawMachine) ? rawMachine : undefined);
    if (machine === undefined) return undefined;
    return { id: value.id, feedback, machine };
  }
  return undefined;
}

/** A new request at `now` for the layout block `block`: `{ id, at, block, item? }`, with a random id. */
export function newRequest(now, block, random = Math.random, item = undefined) {
  const req = { id: `${Math.floor(now).toString(36)}-${Math.floor(random() * 2 ** 40).toString(36)}`, at: now, block };
  const cleanItem = itemOf(item);
  if (cleanItem) req.item = cleanItem;
  return req;
}

// The request in a shared value, or null when the value has no request form.
function requestOf(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { id, at, block } = value;
  if (typeof id !== "string" || !ID.test(id) || typeof at !== "number" || !Number.isFinite(at)) return null;
  if (typeof block !== "string" || !block || block.length > BLOCK_CHARS) return null;
  const item = itemOf(value.item);
  if (item === undefined) return null;
  return item ? { id, at, block, item } : { id, at, block };
}

/**
 * The state of the shared value `value` for a panel copy that started at `startedAt`:
 * "none" (no request, or a value that is no request), "stale" (at or before the start of the
 * copy, in the future, or older than OPEN_MAX_AGE_MS), or "fresh".
 */
export function requestState(value, now, startedAt) {
  const request = requestOf(value);
  if (!request) return "none";
  if (!Number.isFinite(now) || !Number.isFinite(startedAt)) return "stale";
  const { at } = request;
  if (at <= startedAt || at > now || now - at > OPEN_MAX_AGE_MS) return "stale";
  return "fresh";
}

/**
 * The open requests of one panel copy, made when it starts at `startedAt`. `taken`: the set of
 * request ids of the mod, at module level, shared by all its copies. `atMount` is the shared value
 * at that time. When it is a request of this copy's block (`mine(block)`, ownBlock), its id is
 * taken (never served) and `clear` says to clear the key. A request of another block stays in the
 * store: only this copy never serves it (`mounted`).
 */
export function mountRequests(atMount, startedAt, taken = new Set(), mine = () => true) {
  const mounted = new Set();
  const request = requestOf(atMount);
  const own = request !== null && Boolean(mine(request.block));
  if (own) taken.add(request.id);
  else if (request) mounted.add(request.id);
  return { startedAt, taken, mounted, clear: own };
}

/**
 * One turn of a panel copy, with its `requests` (mountRequests). `owners(block)` is how many live
 * copies of the mod are the layout block `block` (blockOwners): 0 when this copy is not, 1 when
 * it is alone, more for twins. `plan()` runs only for a fresh request that this copy alone serves,
 * at the time of the take, and gives `{ wait: true }` (no list yet: ask again later) or
 * `{ target }` (the page to open, or null: nothing to open, the panel only).
 *
 * Returns `{ state, clear, target }`. `state`: "none" (no request), "taken" (an id that a copy of
 * the mod took, or that this copy found at its start), "stale", "other" (a request of another
 * block, or of a block that this copy is not: left in the store), "twins" (more than one copy is
 * the block: cleared, no page), "wait", "open" or "empty". `clear` says to set the key to null
 * now, before the page opens; `target` is the page or null. Each id that a copy clears goes to
 * `requests.taken`, the set of the mod.
 */
export function takeRequest(value, now, requests, owners, plan) {
  const request = requestOf(value);
  if (!request) return { state: "none", clear: value !== null && value !== undefined, target: null };
  const drop = (state) => {
    requests.taken.add(request.id);
    return { state, clear: true, target: null };
  };
  if (requests.taken.has(request.id)) return drop("taken");
  // Too old or in the future: no copy can serve it, so any copy clears it.
  const { at } = request;
  if (!Number.isFinite(now) || at > now || now - at > OPEN_MAX_AGE_MS) return drop("stale");
  const count = owners(request.block);
  // A request of another block stays for its copy: one that this copy found at its start too.
  if (!count) return { state: "other", clear: false, target: null };
  if (requests.mounted.has(request.id)) return drop("taken");
  if (requestState(value, now, requests.startedAt) !== "fresh") return drop("stale");
  if (count > 1) return drop("twins");
  const planned = plan(request.item ?? null);
  if (!planned || planned.wait) return { state: "wait", clear: false, target: null };
  const target = planned.target ?? null;
  requests.taken.add(request.id);
  return { state: target === null ? "empty" : "open", clear: true, target };
}

function find(node, test) {
  if (!node || typeof node !== "object") return null;
  if (test(node)) return node;
  for (const child of node.children ?? []) {
    const found = find(child, test);
    if (found) return found;
  }
  return null;
}

function count(node, test) {
  if (!node || typeof node !== "object") return 0;
  return (test(node) ? 1 : 0) + (node.children ?? []).reduce((sum, child) => sum + count(child, test), 0);
}

// The same JSON value; a missing value is null.
function same(a, b) {
  a = a === undefined ? null : a; b = b === undefined ? null : b;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a).filter((k) => a[k] !== undefined);
  if (keys.length !== Object.keys(b).filter((k) => b[k] !== undefined).length) return false;
  return keys.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]));
}

/**
 * True when the copy of `mod` with the props `props` is the layout block `block` of the node
 * `rail`, as far as a copy can tell. The app tells a block copy no block id: its props are the
 * props of its block (src/window.rs, `visible`), and an overlay or a floating copy gets more
 * (`overlay`, `float`). So the block `block` inside `rail` must show `mod` with the same props,
 * and no other block of the layout may show `mod` with the same props.
 */
export function ownBlock(root, block, mod, props, rail = "right") {
  const column = find(root, (node) => node.id === rail);
  const node = column && find(column, (n) => n.id === block);
  if (!node || node.type !== "block" || node.content?.mod !== mod || !same(node.content.props, props)) return false;
  return count(root, (n) => n.type === "block" && n.content?.mod === mod && same(n.content.props, props)) === 1;
}

/**
 * How many live copies of `mod` are the layout block `block`: 0 when the copy with the props
 * `props` is not (ownBlock), else 1 and each other live copy (`others`: their props) that passes
 * ownBlock too. The app tells a copy no block id, so two copies with the same props (a block of
 * the rail and a pane in a tab or a block of an overlay's layout, which `layout()` does not show)
 * both pass, and neither can tell which one the click showed.
 */
export function blockOwners(root, block, mod, props, others = []) {
  if (!ownBlock(root, block, mod, props)) return 0;
  return 1 + others.filter((other) => ownBlock(root, block, mod, other)).length;
}
