// Pure helper for counting new stored artifacts since the Artifacts panel was last open.
// `artifactr --json --here list` gives a creation time only in its JSON form, and the text form
// of an older CLI gives none, so newness is tracked by the set of slugs already seen, in both forms.
import { MAX_ENTRIES } from "./logic.js";

/** Shared key published by the artifacts mod: `{ count, at }`. */
export const NEW_KEY = "artifacts.new";

/** Shared key keeping the slugs already seen by the user: `{ slugs: string[] }`. */
export const SEEN_KEY = "artifacts.seen";

const MAX_SLUG_CHARS = 200;

function pathTo(node, test) {
  if (!node || typeof node !== "object") return null;
  if (test(node)) return [node];
  for (const child of node.children ?? []) {
    const rest = pathTo(child, test);
    if (rest) return [node, ...rest];
  }
  return null;
}

function pathShown(path) {
  return path.every((n, i) => !n.hidden && (n.type !== "stack" || i === path.length - 1 || (n.active ?? n.children?.[0]?.id) === path[i + 1].id));
}

/** True when the right-rail block of `mod` is shown (no hidden ancestor or unselected stack) and not folded. */
export function isPanelOpen(root, mod, head, rail = "right") {
  const outer = pathTo(root, (n) => n.id === rail);
  if (!outer) return false;
  const column = outer.at(-1);
  const inner = pathTo(column, (n) => n.type === "block" && n.id === mod && n.content?.mod === mod)
    ?? pathTo(column, (n) => n.type === "block" && n.content?.mod === mod);
  if (!inner) return false;
  const path = [...outer, ...inner.slice(1)];
  return pathShown(path) && path.at(-1).size?.px !== head;
}

function slugsOf(entries) {
  const slugs = [];
  const have = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry?.slug === "string" && entry.slug && !have.has(entry.slug)) {
      have.add(entry.slug);
      slugs.push(entry.slug);
    }
  }
  return slugs;
}

function validSeen(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!Array.isArray(value.slugs) || value.slugs.length > MAX_ENTRIES) return null;
  const set = new Set();
  const slugs = [];
  for (const slug of value.slugs) {
    if (typeof slug !== "string" || !slug || slug.length > MAX_SLUG_CHARS) return null;
    if (!set.has(slug)) {
      set.add(slug);
      slugs.push(slug);
    }
  }
  return { slugs, set };
}

/**
 * Counts stored pages not present in the saved `seen` mark (`{ slugs }`).
 * When `incomplete` is set (`more` or `dropped > 0`), the list is not reliable: returns
 * `count: 0` and leaves `seen` unchanged. Otherwise, when `open` is true or `seen` is
 * missing or damaged, all current pages count as seen (`count: 0`) and `seen` moves to
 * the current slugs and the `archived` slugs (parseList: at most MAX_ENTRIES with the
 * entries). An archived page never counts, and the baseline and an open panel keep its
 * slug in `seen`, so a page that was seen, archived and restored is not new.
 */
export function countNewPages(entries, seen, open, incomplete = false, archived = []) {
  const cut = typeof incomplete === "object" && incomplete !== null
    ? Boolean(incomplete.more || incomplete.dropped > 0)
    : Boolean(incomplete);
  if (cut) {
    return { count: 0, seen };
  }
  const current = slugsOf(entries);
  const saved = validSeen(seen);
  if (open || !saved) {
    const shown = Array.isArray(entries) ? entries : [];
    const hidden = Array.isArray(archived) ? archived.map((slug) => ({ slug })) : [];
    return { count: 0, seen: { slugs: slugsOf([...shown, ...hidden]) } };
  }
  let count = 0;
  for (const slug of current) {
    if (!saved.set.has(slug)) count++;
  }
  return { count, seen: { slugs: saved.slugs } };
}

/**
 * The oldest page that counts for the mark (countNewPages with the panel closed): an entry whose
 * slug is not in the valid saved `seen`, or null. Null as well when `seen` is missing or damaged
 * or the list is incomplete, as then the mark counts 0. When every new entry has a creation time
 * (`created`, the JSON form), the one with the oldest time, and of two with the same time the
 * later one in the list; else (the text form has no time) the last new entry of the list, as the
 * list is newest first.
 */
export function oldestNewPage(entries, seen, incomplete = false) {
  const cut = typeof incomplete === "object" && incomplete !== null
    ? Boolean(incomplete.more || incomplete.dropped > 0)
    : Boolean(incomplete);
  const saved = validSeen(seen);
  if (cut || !saved) return null;
  const fresh = [];
  const have = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry?.slug !== "string" || !entry.slug || have.has(entry.slug)) continue;
    have.add(entry.slug);
    if (!saved.set.has(entry.slug)) fresh.push(entry);
  }
  if (fresh.length === 0) return null;
  if (!fresh.every((entry) => Number.isFinite(entry.created))) return fresh.at(-1);
  return fresh.reduce((oldest, entry) => (entry.created <= oldest.created ? entry : oldest));
}

/**
 * What a fresh open request of the rail button (../_lib/rail-open.js) does with the panel now.
 * `{ wait: true }` before the first status answer, while it is unknown, while a button command
 * runs (`busy`), and while a running server has no list read yet (`listed` null). A server that
 * is stopped or missing opens nothing: `{ target: null }`, and so does a failed last list read
 * (`listError`), also with the rows of an earlier good read: such a page may be gone. Else
 * `{ target }`: the address of `oldestNewPage` for the list and the saved `seen`, or null. The
 * caller opens it through the address guard of a row click (openTarget of logic.js).
 */
export function openPlan({ status, listed, listError = null, busy, entries, seen, more, dropped, requestedItem = null }) {
  const kind = status?.kind;
  if (!kind || kind === "unknown" || busy) return { wait: true };
  if (kind !== "running" || listError) return { target: null };
  if (listed === null || listed === undefined) return { wait: true };
  if (requestedItem !== null) {
    if (typeof requestedItem?.slug !== "string" || !requestedItem.slug) return { target: null };
    const match = (Array.isArray(entries) ? entries : []).find((entry) => entry?.slug === requestedItem.slug);
    return { target: match ? match.url : null };
  }
  const page = oldestNewPage(entries, seen, { more, dropped });
  return { target: page ? page.url : null };
}

/** True when two valid saved seen marks hold the same set of slugs (order does not matter). */
export function sameSeen(a, b) {
  const va = validSeen(a);
  const vb = validSeen(b);
  if (!va || !vb || va.set.size !== vb.set.size) return false;
  for (const slug of va.set) {
    if (!vb.set.has(slug)) return false;
  }
  return true;
}
