// The pure part of the Artifacts mod: it reads the answers of `servr` and `artifactr`, and imports
// nothing from "herdr" or "gpui-kit", so `node --test` runs it.

/** The CLI's JSON form of `servr --json status` that this mod reads. */
export const SCHEMA = 2;
/** The most characters of a status answer read; the answer is one short object. */
export const STATUS_CHARS = 4096;
/** The most characters of a failure that the panel shows. */
export const REASON_CHARS = 300;
/**
 * The most characters of the error text of a failed button command. A first `servr start` with no
 * usable password system exits 6 with one line of more than 300 characters that ends with the fix,
 * and a note line comes before it for each password system whose check failed.
 */
export const STEP_CHARS = 1200;
/** The most valid pages kept from one list: the entries and the archived pages together. */
export const MAX_ENTRIES = 5000;

// The store names each artifact with 32 URL-safe characters (`SLUG` of artifactr_store.py).
const SLUG = /^[A-Za-z0-9_-]{32}$/;
// The server admits only these host names (`loopback_host` of servr_server.py).
const LOOPBACK = ["127.0.0.1", "localhost", "::1"];
// Control characters, and the marks that reorder the text around them: each Bidi_Control
// character of Unicode (ALM U+061C, LRM and RLM, the embeddings and overrides, the isolates).
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g;
// A page path: letters, digits and `._~-/`, so no query, fragment, user or second host.
const PATH = /^\/[A-Za-z0-9._~\/-]*$/;

/** One line of text with no control or direction characters, at most `limit` characters. */
export function clean(value, limit) {
  const line = String(value ?? "").replace(UNSAFE, " ").replace(/\s+/g, " ").trim();
  return line.length > limit ? line.slice(0, limit - 1) + "…" : line;
}

/** `http://host:port`, with an IPv6 host in brackets. */
export function originOf(host, port) {
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** Whether `url` is a page of the server at `origin`: http, the same host and port, a plain path. */
export function owns(origin, url) {
  if (typeof origin !== "string" || typeof url !== "string" || !url.startsWith(origin + "/")) return false;
  const path = url.slice(origin.length);
  return PATH.test(path) && !path.includes("//");
}

const unknown = (reason) => ({ kind: "unknown", reason: clean(reason, REASON_CHARS) });
const shown = (value) => (value === undefined ? "none" : clean(JSON.stringify(value), 40));

/**
 * The answer of `servr --json status`: `{kind: "running" | "stopped", origin, host, port,
 * index, pid?}`, or `{kind: "unknown", reason}` for anything else. It never throws.
 */
export function parseStatus(text) {
  try {
    if (typeof text !== "string" || !text.trim()) return unknown("the status answer is empty");
    if (text.length > STATUS_CHARS) return unknown(`the status answer is longer than ${STATUS_CHARS} characters`);
    let data;
    try { data = JSON.parse(text); } catch { return unknown("the status answer is not JSON"); }
    if (!data || typeof data !== "object" || Array.isArray(data)) return unknown("the status answer is not one JSON object");
    if (data.schema !== SCHEMA) return unknown(`status schema ${shown(data.schema)} is not known; this mod reads schema ${SCHEMA}`);
    if (data.state !== "running" && data.state !== "stopped") return unknown(`state ${shown(data.state)} is not known`);
    const { host, port } = data;
    if (!LOOPBACK.includes(host)) return unknown(`host ${shown(host)} is not a loopback name`);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return unknown(`port ${shown(port)} is not valid`);
    const origin = originOf(host, port);
    const pages = data.pages && typeof data.pages === "object" ? data.pages : {};
    if (typeof pages.artifactr !== "string") return unknown("the status answer has no pages.artifactr address");
    const index = pages.artifactr;
    if (!owns(origin, index)) return unknown("the index page is not on the host and port of the server");
    const status = { kind: data.state, origin, host, port, index };
    if (data.state === "running" && Number.isInteger(data.pid)) status.pid = data.pid;
    return status;
  } catch (e) {
    return unknown(`the status answer cannot be read: ${e}`);
  }
}

/** The most characters of a repo name kept. */
export const REPO_CHARS = 80;
// An ISO 8601 time with its zone: `2026-11-27T22:02:01Z`, `2026-11-27T17:02:01.5-05:00`.
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/;
// The times a page can have: from 1970 to the year 9999.
const LAST_TIME = 253402300799999;

// Whether `text` is an ISO time whose parts name a real time: a day that its month has, hours
// 00 to 23, minutes and seconds 00 to 59, a zone of at most 23:59. Date.parse turns an impossible
// date such as `2026-02-30` into another day (March 2).
function realTime(text) {
  const parts = ISO_TIME.exec(text);
  if (!parts) return false;
  const [year, month, date, hour, minute, second, zoneHour, zoneMinute] = parts.slice(1).map((p) => Number(p ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && date >= 1 && date <= days && hour <= 23 && minute <= 59 && second <= 59 && zoneHour <= 23 && zoneMinute <= 59;
}

/** Epoch ms of `value`: an ISO 8601 text with its zone that names a real time, or epoch ms. Null for anything else. */
export function timeOf(value) {
  const ms = typeof value === "number" ? value : typeof value === "string" && realTime(value) ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms >= 0 && ms <= LAST_TIME ? ms : null;
}

// The JSON form of `artifactr --json --here list`: `{ items }` for one array, newest first, of
// objects. `{ error }` for an answer that is JSON, or starts as an array or an object, but is not
// one whole array: broken JSON, an answer that exec cut at its output limit (8 MiB, EXEC_OUTPUT of
// src/mods.rs), or another JSON value. Null for the text form of an older CLI: each of its lines
// starts with a slug, so not with `[` or `{`, and blank output is the empty text form.
function jsonItems(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    const start = text.trimStart()[0];
    return start === "[" || start === "{" ? { error: "the answer is JSON but not one whole array: it is broken, or exec cut it at its 8 MiB output limit" } : null;
  }
  if (Array.isArray(data)) return { items: data };
  return { error: `the answer is ${data === null ? "JSON null" : `a JSON ${typeof data}`}, not an array` };
}

// The items of the text form: one tab-separated line for each page, slug, title and expiry, and
// the fourth field `archived` for an archived page. Only that exact field marks it.
function textItems(text) {
  return text.split("\n").filter((line) => line.trim()).map((line) => {
    const [slug, title, expires, mark] = line.replace(/\r$/, "").split("\t");
    return { slug, title, expires, archived: mark === "archived" };
  });
}

/**
 * The answer of `artifactr --json --here list` as entries with the viewer page of `status`'s
 * server, newest first. The JSON form comes first: one array of objects with `slug`, `title`,
 * `expires`, `repo` (a string; else the repo is unknown), `created` or `createdAt` (ISO 8601
 * with its zone, or epoch ms; else the time is unknown) and `archived`. When the answer is not
 * that JSON, it is the text form of an older CLI: one line for each page, slug, title and expiry,
 * tab-separated, with no repo and no time, and a fourth field `archived` on an archived page. An
 * item whose slug is not a slug, or whose page is not on that server's host and port, is dropped
 * and counted. A valid page that is archived (the JSON boolean `true`, or the exact text field
 * `archived`; no other value) is hidden: it is no entry and is not dropped, and its slug goes to
 * `archived` for the new mark only. The first MAX_ENTRIES valid pages, entries and archived pages
 * together, are kept; the checks go on through invalid items, and at the next valid page `more` is
 * set: that page and the items after it are not checked. `total` counts the shown pages, the
 * dropped items and the items that are not checked, less each unchecked item with the archive mark
 * (the JSON boolean `true` or the exact text field), whose slug is not checked: so no archived page
 * counts. `error` is null, or why the answer is no list: it is JSON, or starts as an array or an
 * object, but is not one whole array (an answer cut at the output limit of exec, broken JSON, or
 * another JSON value), and then it is never read as the text form; or it has items and none is a
 * valid page, shown or archived (`[null,{}]`, a text line such as `no store`, a cut scalar such as
 * `tru`). Then the list has no entries, and the read failed, so it cannot pass for an empty list.
 * `[]` and blank output have no item, and a list of only archived pages has no entry: each is the
 * empty list.
 */
export function parseList(text, status) {
  const list = { entries: [], archived: [], dropped: 0, more: false, total: 0, error: null };
  if (typeof text !== "string" || typeof status?.origin !== "string") return list;
  const json = jsonItems(text);
  if (json?.error) return { ...list, error: json.error };
  const items = json?.items ?? textItems(text);
  let unchecked = items.length; // the index of the first item past the cap
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const field = (key) => (item && typeof item === "object" && typeof item[key] === "string" ? item[key] : "");
    const slug = field("slug");
    const url = `${status.origin}/v/${slug}`;
    if (!SLUG.test(slug) || !owns(status.origin, url)) { list.dropped++; continue; }
    if (list.entries.length + list.archived.length >= MAX_ENTRIES) { list.more = true; unchecked = i; break; }
    if (item.archived === true) { list.archived.push(slug); continue; }
    const name = clean(field("title"), 200) || slug;
    const repo = clean(field("repo"), REPO_CHARS) || null;
    const created = timeOf(item.created ?? item.createdAt);
    list.entries.push({ slug, title: name, expires: clean(field("expires"), 40), repo, created, url, find: `${name} ${slug} ${repo ?? ""}`.toLowerCase() });
  }
  // Past the cap the items are not checked, so each one with the archive mark, valid or not, is out of `total`.
  let marked = 0;
  for (let i = unchecked; i < items.length; i++) if (items[i]?.archived === true) marked++;
  list.total = items.length - list.archived.length - marked;
  if (items.length > 0 && list.entries.length + list.archived.length === 0) list.error = `no entry of the answer is a page of this server: ${list.total} skipped`;
  return list;
}

/**
 * The list after a read of `artifactr --json --here list` whose standard output is `text`: null
 * when `text` is `last`, the output of the last good read, so nothing changed; else `parseList` of
 * `text`. Each item holds the slug, the title, the expiry and the archive mark, so a new, a
 * deleted, a renamed, an archived, a restored and a replaced page that gets a new expiry each
 * change the text.
 */
export function nextList(last, text, status) {
  return text === last ? null : parseList(text, status);
}

/**
 * The list to show after a read of `artifactr --json --here list` that exited 0 with standard
 * output `text`. `held` is the list of the last good read, with that read's output as `held.text`,
 * or null before the first. Returns `{ list, error }`: the list to show, and why the read failed,
 * else null. The same output as the last good read gives `held` (nextList). A list with an `error`
 * (parseList: no whole JSON array, or no item of a nonblank answer is a valid page) is a failed
 * read: `held` stays, also when it is null, so the panel keeps its rows and shows the error until a
 * read succeeds. Else the new list, with `text`.
 */
export function afterRead(held, text, status) {
  const list = nextList(held?.text ?? null, text, status);
  if (list === null) return { list: held, error: null };
  if (list.error !== null) return { list: held, error: list.error };
  return { list: { ...list, text }, error: null };
}

/** The entries whose title, slug or repo holds every word of `query`, in their order. */
export function filterEntries(entries, query) {
  const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return words.length ? entries.filter((e) => words.every((w) => e.find.includes(w))) : entries;
}

/** The shared key of the row count that the owner chose. */
export const ROWS_KEY = "artifacts.rows";
/** The row counts to choose from: a number of rows, or "all". */
export const ROW_CHOICES = [10, 25, 50, "all"];
/** The row count when none is saved, or the saved value is not one of ROW_CHOICES. */
export const ROWS_DEFAULT = 25;

/** The row count of the saved value `saved`: one of ROW_CHOICES, else ROWS_DEFAULT. */
export function rowCount(saved) {
  return ROW_CHOICES.includes(saved) ? saved : ROWS_DEFAULT;
}

/**
 * The rows to show: the entries that match `query` (filterEntries runs over all entries first),
 * then at most the row count of `saved`. `hidden` counts the matches that the count leaves out.
 */
export function shownRows(entries, query, saved) {
  const found = filterEntries(entries, query);
  const count = rowCount(saved);
  const rows = count === "all" ? found : found.slice(0, count);
  return { rows, hidden: found.length - rows.length };
}

/** How old a page may be, in ms, to show in the slim default panel (12 hours). */
export const RECENT_MS = 12 * 60 * 60 * 1000;
/** The most rows shown in the slim default panel. */
export const SLIM_MAX_ROWS = 5;

/**
 * The rows to show in the slim default panel: at most `limit` pages made within `windowMs` of
 * `now` (by creation time `created`), newest first. A page with no readable creation time is not
 * listed. `hidden` counts every entry of `entries` that is not in `rows`.
 */
export function recentRows(entries, now, { limit = SLIM_MAX_ROWS, windowMs = RECENT_MS } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const max = Number.isInteger(limit) && limit >= 0 ? limit : SLIM_MAX_ROWS;
  if (!Number.isFinite(now) || !Number.isFinite(windowMs) || windowMs < 0) return { rows: [], hidden: list.length };
  const cutoff = now - windowMs;
  const timed = [];
  for (const entry of list) {
    const created = timeOf(entry?.created);
    if (created !== null && created >= cutoff) timed.push({ entry, created });
  }
  timed.sort((a, b) => b.created - a.created);
  const rows = timed.slice(0, max).map((item) => item.entry);
  return { rows, hidden: list.length - rows.length };
}

/**
 * Which lines the panel shows about its list, as cases, not words. `read`: a list was read (the
 * view's `listed` is not null); `failed`: the last read failed; `list`: the `entries`, `archived`
 * and `more` of parseList. `empty`, the line in place of the rows when no row shows: `reading` and
 * `unread` before the first good read (`unread` when a read failed), `recent` in the slim panel
 * (or `unmatched` with the filter in the full panel) when entries are there and none shows,
 * `archived` when no entry is there but archived pages are (or `more`), else `none`, the empty
 * store. `cap`, the note at the cap of MAX_ENTRIES: null without `more`; `archived` when archived
 * pages hold part of the cap, so the rows are fewer; else `first`.
 */
export function listCases(read, failed, list, { slim = false } = {}) {
  const archived = list.archived.length > 0;
  const empty = !read ? (failed ? "unread" : "reading") : list.entries.length ? (slim ? "recent" : "unmatched") : archived || list.more ? "archived" : "none";
  return { empty, cap: list.more ? (archived ? "archived" : "first") : null };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// `Nov 27` in the local zone, `Nov 27, 2025` in a year other than the one of `now`. The local clock,
// with no Intl: the JavaScript of the app may have none.
function day(ms, now) {
  const d = new Date(ms);
  const text = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === new Date(now).getFullYear() ? text : `${text}, ${d.getFullYear()}`;
}

/** A creation time in short local words: `Nov 27, 5:02 PM`, with the year when it is not the year of `now`. */
export function shortTime(ms, now) {
  const d = new Date(ms);
  const hours = d.getHours();
  return `${day(ms, now)}, ${hours % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
}

/**
 * The second line of a row: the repo, the creation time and the expiry, each only when known, with
 * ` · ` between them; an empty text when none is known (the text form of an older CLI, with no
 * expiry). An expiry that is an ISO time shows as a short date.
 */
export function rowDetail(entry, now) {
  const expires = entry.expires && entry.expires !== "never" ? entry.expires : "";
  const until = timeOf(expires), created = timeOf(entry.created);
  return [
    entry.repo,
    created === null ? "" : shortTime(created, now),
    expires ? `expires ${until === null ? expires : day(until, now)}` : "",
  ].filter(Boolean).join(" · ");
}

// The lines of an answer of the CLI as one line of at most `limit` characters: each line loses its
// `servr: ` or `artifactr: ` start and ends with a stop, so a note line stays apart from the line
// after it. The last line names the fix (exit 6 of `servr start`), so it stays whole first, up to
// `limit`; the note lines before it get the room that is left.
function lines(text, limit) {
  const all = text.split("\n").map((line) => line.replace(/^(?:servr|artifactr): /, "").trim()).filter(Boolean)
    .map((line) => (/[.!?:;]$/.test(line) ? line : `${line}.`));
  const last = clean(all.pop(), limit);
  const room = limit - last.length - 1;
  const notes = room > 0 ? clean(all.join(" "), room) : "";
  return notes ? `${notes} ${last}` : last;
}

/** Why a finished run failed, as one line of at most `limit` characters of its error text, or null when it exited 0. */
export function commandFailure(command, result, limit = REASON_CHARS) {
  if (result?.code === 0) return null;
  const text = String(result?.stderr ?? "").trim() || String(result?.stdout ?? "").trim() || "no output";
  return `${command} failed (exit ${result?.code ?? "?"}): ${lines(text, limit)}`;
}

/** Why a run did not finish (exec rejected), as one bounded line. */
export function rejection(command, error) {
  return `${command} did not run: ${clean(error?.message ?? error, REASON_CHARS)}`;
}

/** Whether exec rejected because the program is not there (Herdr says `cannot run <cmd>: ...`). */
export function missingProgram(error) {
  return /cannot run .+: .*(os error 2(?!\d)|no such file|not found|cannot find)/i.test(String(error?.message ?? error));
}

/**
 * The address to hand to the system browser: `url` when it is a page of the running server of
 * `status` (`owns`), else null. Only that server answered the last status read.
 */
export function openTarget(status, url) {
  return status?.kind === "running" && owns(status.origin, url) ? url : null;
}

/** How long, in ms, the first click on Stop or Restart waits for the second click that runs it. */
export const CONFIRM_MS = 4000;

/**
 * A click on a server button. Start runs at once. Stop and Restart run only on a second click on
 * the same button, for the same `server` (its origin and pid), within `limit` ms of the first: the
 * first click arms it. A clock that went back arms it again. Returns `{ run, armed }`: whether to
 * run `kind` now, and the arm to keep (null after a run).
 */
export function confirmClick(armed, kind, server, now, limit = CONFIRM_MS) {
  if (kind === "start") return { run: true, armed: null };
  const elapsed = now - (armed?.at ?? NaN);
  if (armed?.kind === kind && armed.server === server && elapsed >= 0 && elapsed < limit) return { run: true, armed: null };
  return { run: false, armed: { kind, server, at: now } };
}

/**
 * The server that a click on Stop or Restart is for: the origin and pid of a running `status`, or
 * null when `status` names no running server with a pid.
 */
export function serverId(status) {
  return status?.kind === "running" && Number.isInteger(status.pid) ? `${status.origin} pid ${status.pid}` : null;
}

/**
 * Why a confirmed Stop or Restart must not run: `status`, read again after the second click, names
 * no running server with a pid, or another server than `server`, the one of the first click. Null
 * when it names that same server.
 */
export function changedServer(server, status) {
  const now = serverId(status);
  if (now === null) return status?.kind === "unknown" ? `the status is unknown: ${status.reason}` : "the status names no running server with a pid";
  if (now !== server) return `another server runs now (${now}), not the one of the first click (${server ?? "no pid"})`;
  return null;
}

/** Whether an automatic read may start at `now`: the last one ended `interval` ms or more before. A clock that went back allows it. */
export function due(last, now, interval) {
  const elapsed = now - last;
  return !(elapsed >= 0 && elapsed < interval);
}

/** How often `servr --json status` runs, in ms, by the last state. */
export const STATUS_EVERY = { running: 30000, stopped: 10000, unknown: 10000, missing: 60000 };
/**
 * How often `artifactr --json --here list` runs while the server runs, in ms. One run takes about 75 ms
 * on the computer of the owner (52 pages), so the panel runs the CLI for under 1 % of the time.
 */
export const LIST_EVERY = 10000;
/** How long a failed list read waits, in ms, before the next try. */
export const LIST_RETRY = 30000;

/**
 * The automatic read to start at `now`: "status", "list" or null. One CLI process runs at
 * a time: none starts while `reading` (an automatic read runs) or `busy` (a button runs its
 * commands). Each interval counts from the end of the last read of its kind, a success or a
 * failure, so a slow read does not run again at once; a due read of the other kind starts at once.
 * The status comes first, STATUS_EVERY ms after the end of the last status read (`statusEndedAt`).
 * The list is read only while the status `kind` is running: LIST_EVERY ms after the end of the last
 * list read (`listEndedAt`), and LIST_RETRY ms after the end of a failed one (`listFailedAt`, else
 * null).
 */
export function nextRead({ reading, busy, kind, statusEndedAt, listEndedAt, listFailedAt }, now) {
  if (reading || busy) return null;
  if (due(statusEndedAt, now, STATUS_EVERY[kind] ?? STATUS_EVERY.unknown)) return "status";
  if (kind !== "running") return null;
  const ready = listFailedAt === null ? due(listEndedAt, now, LIST_EVERY) : due(listFailedAt, now, LIST_RETRY);
  return ready ? "list" : null;
}

/**
 * Runs the steps of a button in order with `run(step)`, which resolves to an exec result, and stops
 * at the first step that fails. An `off` that exits 0 with text on stderr refused (for example `no
 * signal sent`, for a server that is not the one of the state file): it ends the action too, so a
 * Restart does not run `start`. Resolves to the reason to show, or null when each step succeeded.
 */
export async function runSteps(steps, run) {
  for (const [i, step] of steps.entries()) {
    const command = `servr ${step}`;
    let reason;
    try {
      const result = await run(step);
      reason = commandFailure(command, result, STEP_CHARS) ?? (step === "off" ? warning(command, result) : null);
    } catch (e) {
      reason = e?.missing ? clean(e.message, REASON_CHARS) : rejection(command, e);
    }
    if (reason) {
      const rest = steps.slice(i + 1);
      return rest.length ? `${reason.replace(/\.$/, "")}. Not run: ${rest.map((s) => `servr ${s}`).join(", ")}.` : reason;
    }
  }
  return null;
}

function warning(command, result) {
  const text = String(result?.stderr ?? "").trim();
  return text ? `${command} gave a warning (exit 0): ${clean(text.replace(/^servr: /, ""), REASON_CHARS)}` : null;
}
