// The saved Walkr Compare sessions of this computer and its waiting Feedback
// sessions, as the panel's reader (walkr_read.py) gives them, and the checks
// of what it gives. Pure: no
// import of "herdr" or "gpui-kit", so `node --test` runs it.
//
// Every read of the Walkr folders is in the reader: it opens each folder
// from its parent's handle without following a link, and checks each file
// on its open handle. The format, the paths and the bounds are those of
// Walkr (packages/walkr/src/compare-store.js) and of the earlier app's
// readers (history/*.rs, waiting/reader.py).

/** `<home>/.local/.walkr/compare/sessions`. HUMAN_REVIEW_COMPARE_ROOT is not read. */
export const PARTS = [".local", ".walkr", "compare", "sessions"];
/** The most entries of the sessions folder that one read takes. */
export const ENTRY_LIMIT = 5000;
/** The most entries of the Feedback sessions folder: a budget of its own. */
export const FEEDBACK_ENTRY_LIMIT = 5000;
/** The most waiting rows kept, and the most history rows. */
export const KEPT = 100;
/** No record over this size is read. */
export const RECORD_LIMIT = 16 * 1024 * 1024;
/** The reader, in the folder of this mod. */
export const READER = "walkr_read.py";

const SESSION_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/;
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const STATUS = ["open", "submitted", "other"];
/** A title of 200 characters is at most 400 UTF-16 units. */
const TITLE_UNITS = 400;

/** `YYYYMMDDTHHMMSSZ-` and twelve lowercase hex digits. */
export function isSessionId(text) {
  return typeof text === "string" && SESSION_ID.test(text);
}

export function sessionsRoot(home) {
  return [home.length > 1 && home.endsWith("/") ? home.slice(0, -1) : home, ...PARTS].join("/");
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The JSON document of one run of the reader, from what `exec` gave
 * (`{ code, stdout }`), or why there is none: `{ fault }`, one of
 * "no-python", "no-reader", "unsupported", "timed-out" or "failed".
 */
export function readerReply(result) {
  const { code, stdout } = result;
  // A launcher (pyenv, a shell) that found no python3.
  if (code === 127) return { fault: "no-python" };
  // python3 cannot open the file. The panel never sends another command.
  if (code === 2 && !String(stdout).trim()) return { fault: "no-reader" };
  // 4: out of time; 1: failed.
  if (code === 4) return { fault: "timed-out" };
  if (code !== 0) return { fault: "failed" };
  let value;
  try {
    value = JSON.parse(stdout);
  } catch {
    return { fault: "failed" };
  }
  if (!isObject(value)) return { fault: "failed" };
  if (value.unsupported === true) return { fault: "unsupported" };
  return { reply: value };
}

/** Why `exec` itself failed: python3 is not there, timed out, or another failure. */
export function execFault(error) {
  const text = String(error?.message ?? error);
  if (text.startsWith("cannot run")) return "no-python";
  if (text.includes("took longer than")) return "timed-out";
  return "failed";
}

function row(value) {
  if (!isObject(value) || !isSessionId(value.id)) return null;
  const { id, created, status, title, repo } = value;
  // The time of the last change; a reader from before this field gives none.
  const updated = Number.isFinite(value.updated) ? value.updated : null;
  if (created !== null && !Number.isFinite(created)) return null;
  if (!STATUS.includes(status)) return null;
  if (title !== null && (typeof title !== "string" || title.length > TITLE_UNITS)) return null;
  if (repo !== null && (typeof repo !== "string" || !REPO_NAME.test(repo))) return null;
  // A waiting Feedback session: its click asks the reader to prove the Feedback folder.
  return { id, created, updated, status, title, repo, ...(value.feedback === true ? { feedback: true } : {}) };
}

function rows(list) {
  if (!Array.isArray(list) || list.length > KEPT) return null;
  const out = list.map(row);
  return out.includes(null) ? null : out;
}

// The field `oldest` of a list reply: the oldest waiting session of all, also one past the KEPT
// listed rows. `undefined` when a reader from before this field gives none, null when no session
// waits, `false` when the field is no waiting row.
function oldestOf(value) {
  if (!Object.hasOwn(value, "oldest")) return undefined;
  if (value.oldest === null) return null;
  const found = row(value.oldest);
  return found && found.status === "open" ? found : false;
}

// The oldest of `rows` as the reader orders them (walkr_read.py, `newest`): the oldest time, a row
// with no time before every time, and of two with the same time the smaller ID. Null for none.
function readerOldest(rows) {
  const time = (item) => item.created ?? -Infinity;
  let found = null;
  for (const item of rows) {
    if (found === null || time(item) < time(found) || (time(item) === time(found) && item.id < found.id)) found = item;
  }
  return found;
}

/**
 * The list from a reader outcome (`readerReply`, or `{ fault }`):
 * `{ state: "ok", count, waiting, history, limited }`, with `oldest` (the oldest waiting row of
 * all, or null) when the reader gives it, or `{ state }`:
 * "absent" (no sessions folder), "refused" (a link or a file in its path),
 * "failed", or a fault of the reader.
 * - A cut scan (`limited`: the folder held more entries than were read) gives `oldest` null, also
 *   from a reader from before that field: the oldest session may be one that was not read, so the
 *   rail button opens none.
 * - A complete list (not cut, every waiting row listed) whose oldest row is not `oldest` fails, as
 *   a malformed answer does.
 */
export function listOf(outcome) {
  if (outcome.fault) return { state: outcome.fault === "timed-out" ? "failed" : outcome.fault };
  const value = outcome.reply;
  if (value.state === "absent" || value.state === "refused") return { state: value.state };
  if (value.state !== "ok") return { state: "failed" };
  const { count, limited } = value;
  const waiting = rows(value.waiting), history = rows(value.history);
  if (waiting === null || history === null || typeof limited !== "boolean") return { state: "failed" };
  if (!Number.isInteger(count) || count < waiting.length || count > ENTRY_LIMIT + FEEDBACK_ENTRY_LIMIT) return { state: "failed" };
  if (waiting.some((item) => item.status !== "open") || history.some((item) => item.status === "open")) return { state: "failed" };
  const oldest = oldestOf(value);
  if (oldest === false) return { state: "failed" };
  if (oldest !== undefined && !limited && count === waiting.length && (readerOldest(waiting)?.id ?? null) !== (oldest?.id ?? null)) return { state: "failed" };
  if (limited) return { state: "ok", count, waiting, history, limited, oldest: null };
  return { state: "ok", count, waiting, history, limited, ...(oldest === undefined ? {} : { oldest }) };
}

/** The key of a row in the list: the machine and the session ID. `machine` is null for this computer. */
export function rowKey(machine, id) {
  return `${machine ?? ""}|${id}`;
}

/** Stable key of a waiting session for change and signal tracking (mode + ID). */
export function waitingSignalKey(row) {
  return `${row?.feedback === true ? "feedback" : "compare"}|${row?.id ?? ""}`;
}

/**
 * Whether the waiting sessions of two good reads of one machine differ: a session came or went.
 * A Compare and a Feedback session with one ID are two. An "absent" read has none. The count is
 * compared too: a session past the KEPT listed ones still changes it.
 */
export function waitingChanged(before, after) {
  const rows = (read) => (read.state === "ok" ? read.waiting : []);
  const count = (read) => (read.state === "ok" ? read.count : 0);
  const was = new Set(rows(before).map(waitingSignalKey));
  return count(before) !== count(after) || was.size !== rows(after).length || rows(after).some((row) => !was.has(waitingSignalKey(row)));
}

const newest = (a, b) => (b.created ?? 0) - (a.created ?? 0) || (a.id < b.id ? 1 : -1);

/**
 * One list from the lists of this computer and of the other machines.
 * `reads`: `[{ machine, read }]`, `machine` null for this computer, `read` a `listOf` result.
 * Each row gets its `machine`. The newest `KEPT` waiting rows of this computer and the newest
 * `KEPT` waiting rows of the other machines are kept apart, then shown together newest first:
 * newer sessions of another machine never push out a waiting session of this computer. The
 * newest `KEPT` others are kept across all machines; `count` is the sum. A session that two machines hold (a copy: the same mode and ID) gives one row: the row of
 * the machine that comes first in `reads`, so put this computer first. `faults`: the machines whose read gave no list, with the state.
 * A machine with no sessions folder ("absent") is no fault. `state` is "ok" when one read is.
 * `oldest`: the `oldest` of this computer's read (null with no sessions folder), when it has one.
 */
export function mergeLists(reads) {
  const local = [], remote = [], history = [], faults = [];
  let count = 0, limited = false, ok = false, oldest;
  const seen = new Set();
  // A copy has the mode and the ID of a row of an earlier machine: a Compare and a Feedback session are two.
  const copyKey = (item) => `${item.feedback === true ? "feedback" : "compare"}|${item.id}`;
  const fresh = (item) => !seen.has(copyKey(item));
  for (const { machine, read } of reads) {
    if (read.state === "absent") { ok = true; if (machine === null) oldest = null; continue; }
    if (read.state !== "ok") { faults.push({ machine, state: read.state }); continue; }
    ok = true;
    if (machine === null && read.oldest !== undefined) oldest = read.oldest && { ...read.oldest, machine };
    limited = limited || read.limited;
    const open = read.waiting.filter(fresh), done = read.history.filter(fresh);
    // The count of a machine holds its waiting sessions that are not listed too; a copy is not counted twice.
    count += read.count - (read.waiting.length - open.length);
    const target = machine === null ? local : remote;
    for (const item of open) target.push({ ...item, machine });
    for (const item of done) history.push({ ...item, machine });
    for (const item of [...read.waiting, ...read.history]) seen.add(copyKey(item));
  }
  local.sort(newest);
  remote.sort(newest);
  const waiting = [...local.slice(0, KEPT), ...remote.slice(0, KEPT)].sort(newest);
  // The history has the last change first: a session moves to its top when the owner picks.
  history.sort((a, b) => (b.updated ?? b.created ?? 0) - (a.updated ?? a.created ?? 0) || (a.id < b.id ? 1 : -1));
  return {
    state: ok ? "ok" : "failed",
    count,
    waiting,
    history: history.slice(0, KEPT),
    limited,
    faults,
    ...(oldest === undefined ? {} : { oldest }),
  };
}

/**
 * The lists of this computer (`null`, first in `names`) and of each other machine, read side by
 * side: a slow or hanging machine never holds the rows of this computer. `readMachine(machine)`
 * gives a `listOf` result. `onUpdate(read, { localOk })` gets the list again each time a machine
 * ends, once this computer has ended; the promise gives the last one.
 *
 * - `deadline(ms)`: a promise that settles after `ms` (with an optional `cancel()`). Each read of a
 *   machine counts as failed at `timeoutMs`, so one hanging call never stalls the refresh.
 * - `prior`: the last good (`ok` or `absent`) read of each machine, kept by the caller between
 *   calls. A machine that has not ended yet shows its prior read. A failed read of this computer
 *   shows its prior rows beside the other machines, and names this computer in `faults`.
 * - `inFlight`: the reads that have not ended, kept by the caller. No second read of a machine
 *   starts while its earlier one runs (also past its deadline): the new call waits for that one,
 *   still within its own deadline.
 * - `current()`: false once a newer call replaced this one. A replaced call still gives its list,
 *   but it does not write, delete or prune `prior`: when it ends last, the rows of the newer call stay.
 * - `onChange()`: a good read of a machine has other waiting sessions than its prior good read
 *   (`waitingChanged`). The first good read of a machine, also after a failed one, is no change:
 *   a machine that fails and comes back does not count.
 */
export async function readMachines({ names, readMachine, prior = new Map(), inFlight = new Map(), current = () => true, onUpdate = () => {}, onChange = () => {}, onMachineRead = () => {}, deadline = null, timeoutMs = 15_000 }) {
  // Forget a departed machine before comparing any new rows with the other machines.
  if (current()) {
    const named = new Set(names);
    for (const machine of prior.keys()) {
      if (!named.has(machine)) onMachineRead(machine, { state: "removed" });
    }
  }
  const finished = new Map();
  const compose = () => {
    const own = finished.get(null);
    const others = [];
    for (const machine of names.slice(1)) {
      if (finished.has(machine)) others.push({ machine, read: finished.get(machine) });
      else if (prior.has(machine)) others.push({ machine, read: prior.get(machine) });
    }
    if (others.length === 0) return own;
    const usable = others.some(({ read }) => read.state === "ok" || read.state === "absent");
    if (own.state === "failed" && usable && prior.has(null)) {
      const merged = mergeLists([{ machine: null, read: prior.get(null) }, ...others]);
      return { ...merged, faults: [{ machine: null, state: own.state }, ...merged.faults] };
    }
    const merged = mergeLists([{ machine: null, read: own }, ...others]);
    // No list from any machine: the state of this computer says why.
    return merged.state !== "ok" ? own : merged;
  };
  const startOrJoin = (machine) => {
    const running = inFlight.get(machine);
    if (running) return running;
    let work;
    try {
      work = Promise.resolve(readMachine(machine)).catch(() => ({ state: "failed" }));
    } catch {
      work = Promise.resolve({ state: "failed" });
    }
    inFlight.set(machine, work);
    work.finally(() => { if (inFlight.get(machine) === work) inFlight.delete(machine); });
    return work;
  };
  const bounded = async (machine) => {
    const work = startOrJoin(machine);
    let late = null;
    try { late = deadline ? deadline(timeoutMs) : null; } catch { /* the timeout of exec still ends it */ }
    if (!late) return await work;
    try {
      return await Promise.race([work, Promise.resolve(late).then(() => ({ state: "failed" }), () => ({ state: "failed" }))]);
    } finally {
      try { late.cancel?.(); } catch { /* the timer ends by itself */ }
    }
  };
  await Promise.all(names.map(async (machine) => {
    const read = await bounded(machine);
    finished.set(machine, read);
    if (current()) {
      if (read.state === "ok" || read.state === "absent") {
        if (prior.has(machine) && waitingChanged(prior.get(machine), read)) onChange();
        prior.set(machine, read);
      } else if (machine !== null || read.state !== "failed") prior.delete(machine);
      onMachineRead(machine, read);
    }
    if (finished.has(null)) {
      const own = finished.get(null);
      onUpdate(compose(), { localOk: own.state === "ok" || own.state === "absent" });
    }
  }));
  if (current()) {
    const named = new Set(names);
    for (const key of [...prior.keys()]) if (!named.has(key)) prior.delete(key);
  }
  return compose();
}

/**
 * One session from a reader outcome: `{ detail }`, or `{ error }` where
 * the error is "id", "missing", "refused", "too-large", "too-long",
 * "invalid", "schema", "version" (with `version`), "mismatch",
 * "unreadable", or a fault of the reader.
 */
export function detailOf(outcome, id) {
  if (outcome.fault) return { error: outcome.fault === "timed-out" ? "failed" : outcome.fault };
  const value = outcome.reply;
  if (typeof value.error === "string") {
    return value.error === "version"
      ? { error: "version", version: Number.isInteger(value.version) ? value.version : 0 }
      : { error: value.error };
  }
  const detail = value.detail;
  if (!isObject(detail) || detail.id !== id || typeof detail.title !== "string") return { error: "failed" };
  return { detail };
}

/** Why the reader gave no page: no record, refused, invalid, stopped, another server, or timed out. */
const NO_PAGE = ["missing", "refused", "invalid", "stopped", "server", "timed-out"];
/** States of the remote servr public origin reported by `route`. */
const PUBLIC_STATES = ["absent", "ok", "invalid", "refused"];
/** Why `probe` gave no identity. */
const NO_PROBE = ["invalid", "stopped", "server", "timed-out", "refused"];

/**
 * The page lookup from a reader outcome: `{ port, path }`, `{ none }` (one of
 * `NO_PAGE`), or `{ fault }`. A refused record stays apart from a missing one:
 * only a missing one or a stopped server means no server.
 */
export function pageOf(outcome) {
  if (outcome.fault) return { fault: outcome.fault };
  const { port, path, none } = outcome.reply;
  if (Number.isInteger(port) && port > 0 && port < 65536 && typeof path === "string") return { port, path };
  if (NO_PAGE.includes(none)) return { none };
  return { fault: "failed" };
}

const MODULE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const MODULES_LIMIT = 64;

/**
 * Verified servr identity facts from `route` or `probe`, or null:
 * `{ kind: "servr", port, pid, uid, schema: 2, modules }` (sorted `modules` containing `"walkr"`).
 */
export function validIdentity(value) {
  if (!isObject(value)) return null;
  const { kind, port, pid, uid, schema, modules } = value;
  if (kind !== "servr") return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (!Number.isSafeInteger(uid) || uid < 0 || schema !== 2) return null;
  if (!Array.isArray(modules) || modules.length === 0 || modules.length > MODULES_LIMIT) return null;
  if (!modules.every((name) => typeof name === "string" && MODULE_NAME.test(name))) return null;
  if (!modules.includes("walkr")) return null;
  return { kind, port, pid, uid, schema, modules: [...modules].sort() };
}

/**
 * Remote route info from a reader `route` outcome:
 * `{ public: { state, origin? }, identities }` or `{ fault }`.
 */
export function routeOf(outcome) {
  if (outcome.fault) return { fault: outcome.fault };
  const reply = outcome.reply;
  const pub = reply.public;
  if (!isObject(pub) || !PUBLIC_STATES.includes(pub.state)) return { fault: "failed" };
  if (pub.state === "ok" && typeof pub.origin !== "string") return { fault: "failed" };
  if (!Array.isArray(reply.identities) || reply.identities.length > 4) return { fault: "failed" };
  const identities = reply.identities.map(validIdentity);
  if (identities.includes(null)) return { fault: "failed" };
  return {
    public: pub.state === "ok" ? { state: "ok", origin: pub.origin } : { state: pub.state },
    identities,
  };
}

/**
 * Forward probe result from a reader `probe` outcome:
 * `{ identity }`, `{ none }` (one of `NO_PROBE`), or `{ fault }`.
 */
export function probeOf(outcome) {
  if (outcome.fault) return { fault: outcome.fault };
  const { identity, none } = outcome.reply;
  if (identity !== undefined) {
    const checked = validIdentity(identity);
    return checked ? { identity: checked } : { fault: "failed" };
  }
  if (NO_PROBE.includes(none)) return { none };
  return { fault: "failed" };
}

/**
 * The oldest waiting session of this computer in `rows`, or null: the one with the oldest
 * `created`, as the list orders them (`newest`: a row with no time counts as time 0, and of two
 * rows with the same time the smaller ID is older). A row of another machine opens no page, so it
 * is never chosen.
 */
export function oldestWaiting(rows) {
  let oldest = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || (row.machine ?? null) !== null || row.status !== "open" || !isSessionId(row.id)) continue;
    if (oldest === null || newest(oldest, row) < 0) oldest = row;
  }
  return oldest;
}

/**
 * What a fresh open request of the rail button (../_lib/rail-open.js) does with the panel now:
 * `{ wait: true }` while no list read has ended well (`state` "loading" or "failed") or a page
 * lookup runs (`opening`), else `{ target }`, the row to open or null (nothing to open). The row:
 * `oldest`, the oldest waiting session of all that the reader gives (`listOf`), else (a reader
 * from before that field) the oldest of the listed `waiting` rows; `oldestWaiting` checks it.
 * No row when the last read failed (`failed`) or the read of this computer did (a fault of
 * `machine` null): the rows of this computer are then those of an earlier read. No row either
 * after a cut scan of this computer: `listOf` then gives `oldest` null.
 */
export function openPlan({ state, waiting, oldest, opening, failed = false, faults = [], requestedItem = null }) {
  if (state === "loading" || state === "failed" || opening) return { wait: true };
  if (requestedItem !== null) {
    if (!isSessionId(requestedItem?.id)) return { target: null };
    const machine = requestedItem.machine ?? null;
    if (state !== "ok" || failed || (faults ?? []).some((fault) => (fault.machine ?? null) === machine)) return { target: null };
    const wantFeedback = requestedItem.feedback === true;
    const found = (Array.isArray(waiting) ? waiting : []).find(
      (row) => row && row.status === "open" && row.id === requestedItem.id
        && Boolean(row.feedback) === wantFeedback && (row.machine ?? null) === machine,
    );
    return { target: found ?? null };
  }
  if (state !== "ok" || failed || (faults ?? []).some((fault) => fault.machine === null)) return { target: null };
  return { target: oldest === undefined ? oldestWaiting(waiting) : oldestWaiting(oldest ? [oldest] : []) };
}

/**
 * Count to publish to `walkr.waiting` after a sessions read, or `null` when the read failed
 * (a failed read writes nothing so the last good count expires instead of staying fresh).
 * A failed read of this computer writes nothing either when other machines gave lists: the
 * rows of this computer are then those of the read before (`readMachines`).
 */
export function waitingCountToPublish(read) {
  if (!read || read.state === "failed") return null;
  if (read.faults?.some((fault) => fault.machine === null && fault.state === "failed")) return null;
  return read.state === "ok" ? read.count : 0;
}

/**
 * The sessions to list in the panel: in the default slim form (`full` false), only the waiting
 * sessions (`status: "open"`); with `full: true`, also up to `historyLimit` saved sessions.
 */
export function visibleSessions({ waiting = [], history = [] } = {}, { full = false, historyLimit = 5 } = {}) {
  const open = Array.isArray(waiting) ? waiting.filter((item) => item?.status === "open") : [];
  if (full !== true) return { waiting: open, history: [], historyMore: false };
  const limit = Number.isInteger(historyLimit) && historyLimit >= 0 ? historyLimit : 5;
  const saved = Array.isArray(history) ? history.filter((item) => item && item.status !== "open") : [];
  return { waiting: open, history: saved.slice(0, limit), historyMore: saved.length > limit };
}
