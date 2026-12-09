// Publishes each question of the Pi question tool (rpiv ask_user_question) as one request record in
// the private spool of chat-pane, for the bridge (bridge/requests.mjs), and gives the answer of its
// answer file (request-answer.py) to the package as an event, with a receipt. It sends no key.
// pi-session.js loads it. No record when a rule fails: the question then stays terminal-only.
import { randomBytes } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";

const TERM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SESS_RE = /^[A-Za-z0-9-]{1,128}$/;
// Each C0 character but tab and new line, DEL and C1: they can drive the terminal.
const BAD_TEXT_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
const SPOOL_PARTS = [".local", "state", "herdr-app", "chat-requests"];
const RECORD_RE = /^req_[0-9a-f]{32}\.json$/;
const AUX_RE = /^req_[0-9a-f]{32}\.(?:answer|receipt)\.json$/;
const TMP_RE = /^\.tmp\.req_[0-9a-f]{32}\.[0-9]+\.[0-9a-f]{8}$/;
const HEARTBEAT_MS = 5_000;
const LIFE_MS = 20_000;
const RECORD_BYTES = 16_384;
const MAX_AGE_MS = 3_600_000;
const MAX_RECORDS = 200;
// The answer poll (the helper waits 2 s for the receipt) and the bound of an answer file.
const POLL_MS = 250;
const ANSWER_BYTES = 16_384;
// The refusal codes of the package (events.ts) are those of the receipt; another code counts as invalid_payload.
const CODES = new Set(["not_found", "invalid_payload", "invalid_answer", "unsupported_host"]);
const ANSWER_KEYS = "answers,decision,id,session,terminal,v";
const ENTRY_KEYS = "custom_text,question_index,selected";

const iso = (ms) => new Date(ms).toISOString();
// The length first: a long text is refused before it is read.
const okRaw = (v, max) => typeof v === "string" && v.length <= 2 * max && v.isWellFormed() && !BAD_TEXT_RE.test(v) && [...v].length <= max;
const okText = (v, max, nullable = false) => (v == null ? nullable : okRaw(v, max) && v.trim() !== "");
// An optional text of a call: null when absent or blank, undefined when the raw text breaks a rule.
const optText = (v, max) => (v == null ? null : !okRaw(v, max) ? undefined : v.trim() === "" ? null : v);

/** The tool call ID of a record: 1 to 1,024 bytes, no control character. */
export const validCallId = (v) => typeof v === "string" && v.length > 0 && v.isWellFormed()
  && !/[\x00-\x1f\x7f-\x9f]/.test(v) && Buffer.byteLength(v, "utf8") <= 1_024;

/** The question list of a record, checked against the bounds of the contract, or null. */
export function cleanQuestions(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > 4) return null;
  const out = [];
  const seenQ = new Set();
  for (const q of list) {
    if (!q || typeof q !== "object" || !okText(q.question, 2_000) || seenQ.has(q.question) || !okText(q.header, 128, true)
      || typeof q.multi_select !== "boolean" || !Array.isArray(q.options) || q.options.length < 1 || q.options.length > 4) return null;
    seenQ.add(q.question);
    const labels = new Set();
    const options = [];
    for (const o of q.options) {
      if (!o || typeof o !== "object" || !okText(o.label, 256) || labels.has(o.label) || !okText(o.description, 1_000, true)) return null;
      labels.add(o.label);
      options.push({ label: o.label, description: o.description ?? null });
    }
    out.push({ question: q.question, header: q.header ?? null, multi_select: q.multi_select, options });
  }
  return out;
}

/** The questions of a Pi `ask_user_question` call (the prompt event, or the call of the transcript) in
 *  record form, or null when one breaks a bound. A long list is refused before its elements are read. */
export function piQuestions(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > 4) return null;
  const shaped = [];
  for (const q of list) {
    if (!q || typeof q !== "object" || !Array.isArray(q.options) || q.options.length < 1 || q.options.length > 4) return null;
    const header = optText(q.header, 128);
    const options = q.options.map((o) => ({ label: o?.label, description: optText(o?.description, 1_000) }));
    if (header === undefined || options.some((o) => o.description === undefined)) return null;
    shaped.push({ question: q.question, header, multi_select: q.multiSelect === true, options });
  }
  return cleanQuestions(shaped);
}

/** The record `id` of the question call `callId` with checked `questions`, or null when it passes 16,384 bytes
 *  with its line feed, also when closed. The bridge sizes a Pi call with no record through it too. */
export function questionRecord(id, callId, terminal, session, questions, nowMs) {
  const rec = {
    v: 1, type: "request.open", id, session, terminal, kind: "question", agent: "pi",
    status: "pending", tool_call_id: callId, questions, created_at: iso(nowMs), expires_at: iso(nowMs + LIFE_MS),
  };
  // The close adds `closed_at` (an ISO time of fixed length): the closed record must fit too.
  const closed = { ...rec, status: "closed", closed_at: rec.created_at };
  return Buffer.byteLength(`${JSON.stringify(closed)}\n`, "utf8") <= RECORD_BYTES ? rec : null;
}

/** The answers of an answer file, checked against the questions of the record, in the form of the package
 *  event (`questionIndex`, `optionIndexes`, `text`), or `{ code }`: `invalid_payload` for a bad shape or
 *  text, `invalid_answer` for a label or count that the question does not allow. Nothing is cut. */
export function mapAnswers(list, questions) {
  if (!Array.isArray(list)) return { code: "invalid_payload" };
  const answers = [];
  for (const a of list) {
    if (!a || typeof a !== "object" || Object.keys(a).sort().join() !== ENTRY_KEYS || !Number.isInteger(a.question_index)
      || !Array.isArray(a.selected) || !a.selected.every((l) => typeof l === "string") || !okText(a.custom_text, 2_000, true)) {
      return { code: "invalid_payload" };
    }
    const q = questions[a.question_index];
    if (!q || answers.some((b) => b.questionIndex === a.question_index)) return { code: "invalid_answer" };
    const picked = a.selected.map((l) => q.options.findIndex((o) => o.label === l));
    const count = picked.length + (a.custom_text === null ? 0 : 1);
    if (picked.includes(-1) || new Set(picked).size !== picked.length || count === 0 || (!q.multi_select && count !== 1)) {
      return { code: "invalid_answer" };
    }
    answers.push({ questionIndex: a.question_index, optionIndexes: picked, ...(a.custom_text === null ? {} : { text: a.custom_text }) });
  }
  return answers.length === questions.length ? { answers } : { code: "invalid_answer" };
}

/** The record of one `rpiv:ask-user:prompt` event, or null when it breaks a bound. */
export function buildRecord(event, terminal, session, nowMs = Date.now()) {
  const questions = piQuestions(event?.questions);
  if (!questions || !validCallId(event?.toolCallId) || !TERM_RE.test(terminal) || !SESS_RE.test(session ?? "")) return null;
  return questionRecord(`req_${randomBytes(16).toString("hex")}`, event.toolCallId, terminal, session, questions, nowMs);
}

// The spool folder from HOME (or the override of B2), after the checks of B2 (S1): each part under HOME a
// folder and no symlink, the spool of the own user with no group or other bits; null when one fails.
// `create` makes a missing part (mode 0700).
function spoolPath(env, create) {
  const override = String(env.HERDR_CHAT_REQUESTS_DIR ?? "").trim();
  let dir;
  let parts;
  if (override) {
    parts = override.split("/").filter(Boolean);
    if (!override.startsWith("/") || override.includes("\0") || parts.length === 0 || parts.some((p) => p === "." || p === "..")) return null;
    dir = "/";
  } else {
    const home = String(env.HOME ?? "");
    if (!home.startsWith("/") || home.includes("\0")) return null;
    dir = home.replace(/\/+$/, "") || "/";
    parts = SPOOL_PARTS;
  }
  try {
    if (!override && !lstatSync(dir).isDirectory()) return null;
    for (const part of parts) {
      dir = join(dir, part);
      let st = lstatSync(dir, { throwIfNoEntry: false });
      if (!st) {
        if (!create) return null;
        try { mkdirSync(dir, { mode: 0o700 }); } catch (err) { if (err?.code !== "EEXIST") throw err; }
        st = lstatSync(dir);
      }
      // A symlink or a file in the path: no spool.
      if (!st.isDirectory()) return null;
    }
    const st = lstatSync(dir);
    return st.uid === process.getuid() && (st.mode & 0o077) === 0 ? dir : null;
  } catch {
    return null;
  }
}

/** The spool folder (from HOME, or the override of B2), made when missing; null when it is not safe. */
export const openSpool = (env = process.env) => spoolPath(env, true);

// A failed check of the spool.
class SpoolCheckError extends Error {}

// The checks of the spool again, before each write, rename and prune of a record.
function checkSpool(env, dir) {
  if (spoolPath(env, false) !== dir) throw new SpoolCheckError("The spool failed its checks.");
}

// Writes `rec` through a new temporary file (mode 0600). `first`: an fsync and a link, so an existing file
// stays; no record when the file system has no link. A later write (heartbeat, close) of a record with a
// lease of 20 s replaces it with no fsync.
function writeRecord(env, dir, name, rec, first) {
  checkSpool(env, dir);
  // `req_<32 hex>`: the same temporary name for a record and its receipt, so that the prune knows both.
  const tmp = join(dir, `.tmp.${name.slice(0, 36)}.${process.pid}.${randomBytes(4).toString("hex")}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let failedCheck = false;
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(rec)}\n`);
      if (first) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    checkSpool(env, dir);
    if (first) linkSync(tmp, join(dir, name));
    else renameSync(tmp, join(dir, name));
  } catch (err) {
    failedCheck = err instanceof SpoolCheckError;
    throw err;
  } finally {
    // A folder that failed its check gets no change: the age rule of a later prune removes the temporary file.
    if (!failedCheck) { try { unlinkSync(tmp); } catch { /* renamed */ } }
  }
}

// The answer file: no symlink, a regular file of the own user with no group or other bits, 1 to 16,384
// bytes, UTF-8 JSON; null else. No block on a FIFO.
function readAnswer(file) {
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0 || st.size < 1 || st.size > ANSWER_BYTES) return null;
    const buf = Buffer.alloc(ANSWER_BYTES + 1);
    let len = 0;
    for (let n = 1; n > 0 && len < buf.length; len += n) n = readSync(fd, buf, len, buf.length - len, len);
    return len > ANSWER_BYTES ? null : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, len)));
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

// The prune of the spool (as permission-request.py): files older than one hour, then at most 200 records.
function prune(env, dir, keep, nowMs) {
  checkSpool(env, dir);
  const base = keep.slice(0, -5);
  const kept = new Set([keep, `${base}.answer.json`, `${base}.receipt.json`]);
  const records = [];
  for (const name of readdirSync(dir)) {
    if (!RECORD_RE.test(name) && !AUX_RE.test(name) && !TMP_RE.test(name)) continue;
    const st = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    if (!kept.has(name) && nowMs - st.mtimeMs > MAX_AGE_MS) {
      try { unlinkSync(join(dir, name)); continue; } catch { /* kept */ }
    }
    if (RECORD_RE.test(name)) records.push([st.mtimeMs, name]);
  }
  records.sort((a, b) => a[0] - b[0]);
  for (const [, name] of records.slice(0, Math.max(0, records.length - MAX_RECORDS))) {
    if (kept.has(name)) continue;
    for (const file of [name, `${name.slice(0, -5)}.answer.json`, `${name.slice(0, -5)}.receipt.json`]) {
      try { unlinkSync(join(dir, file)); } catch { /* gone */ }
    }
  }
}

/** The Pi extension part: record, heartbeat, answer, receipt and close of each question of this terminal. */
export default function publishPiRequests(pi, { env = process.env, platform = process.platform, now = Date.now } = {}) {
  const terminal = String(env.HC_TERMINAL_ID ?? "");
  if (!TERM_RE.test(terminal) || (platform !== "linux" && platform !== "darwin") || typeof pi?.events?.on !== "function") return;
  const answering = typeof pi.events.emit === "function";
  let session = null;
  // tool call ID -> { dir, name, rec, timer, poll, read }
  const open = new Map();
  // Takes the verdict of the answer event that is being emitted: the package answers inside `emit`.
  let waiting = null;
  // Ends the writes of a record: it expires, the question stays terminal-only.
  const drop = (callId, entry) => {
    if (open.get(callId) === entry) open.delete(callId);
    clearInterval(entry.timer);
    clearInterval(entry.poll);
  };
  // The receipt of the answer file of `entry`, one time. It throws on a failed check.
  const receipt = (entry, code) => {
    const { id, session: sid, terminal: term } = entry.rec;
    const body = { v: 1, id, session: sid, terminal: term, decision: "accept", applied: code === null, code };
    try { writeRecord(env, entry.dir, `${id}.receipt.json`, body, true); } catch (err) { if (err?.code !== "EEXIST") throw err; }
  };
  const close = (callId) => {
    const entry = open.get(callId);
    if (!entry) return;
    drop(callId, entry);
    try {
      // An answer file that no poll read is never applied.
      if (!entry.read && lstatSync(join(entry.dir, `${entry.rec.id}.answer.json`), { throwIfNoEntry: false })) receipt(entry, "not_found");
      writeRecord(env, entry.dir, entry.name, { ...entry.rec, status: "closed", closed_at: iso(now()) }, false);
    } catch { /* expires */ }
  };
  // Reads the answer file of `entry` one time, checks it against the record and gives it to the package; the verdict
  // goes into the receipt. The spool checks come first at each poll; a failed check writes nothing. Then the
  // receipt: one before the read (not of this publisher), with or without an answer file, gives no event and
  // ends the writes, also of the heartbeat, since no one can answer the record. Never logs an answer.
  const take = (callId, entry) => {
    const { rec } = entry;
    const file = join(entry.dir, `${rec.id}.answer.json`);
    let stop = false;
    try {
      if (open.get(callId) !== entry) return;
      checkSpool(env, entry.dir);
      stop = !!lstatSync(join(entry.dir, `${rec.id}.receipt.json`), { throwIfNoEntry: false });
      if (!stop && !lstatSync(file, { throwIfNoEntry: false })) return;
    } catch { stop = true; }
    if (stop) { drop(callId, entry); return; }
    entry.read = true;
    clearInterval(entry.poll);
    const obj = readAnswer(file);
    const mapped = obj && typeof obj === "object" && Object.keys(obj).sort().join() === ANSWER_KEYS && obj.v === 1
      && obj.id === rec.id && obj.session === rec.session && obj.terminal === rec.terminal && obj.decision === "accept"
      ? mapAnswers(obj.answers, rec.questions) : { code: "invalid_payload" };
    let code = mapped.code ?? null;
    if (!code) {
      let verdict = null;
      waiting = (v) => { if (!verdict && v?.requestId === rec.id && v?.toolCallId === rec.tool_call_id) verdict = v; };
      try {
        pi.events.emit("rpiv:ask-user:answer", { toolCallId: rec.tool_call_id, requestId: rec.id, answers: mapped.answers });
      } catch { /* no verdict */ } finally { waiting = null; }
      // No verdict: the record closes with no receipt, so the helper reports the answer as not confirmed.
      if (!verdict) { close(callId); return; }
      code = verdict.ok === true ? null : CODES.has(verdict.code) ? verdict.code : "invalid_payload";
    }
    try { receipt(entry, code); } catch { drop(callId, entry); return; }
    // A refused answer closes the record: the question stays in the terminal.
    if (code !== null) close(callId);
  };
  if (answering) pi.events.on("rpiv:ask-user:answer-result", (verdict) => waiting?.(verdict));
  const closeAll = () => { for (const callId of [...open.keys()]) close(callId); };
  pi.on("session_start", (_event, ctx) => {
    closeAll();
    const id = ctx?.sessionManager?.getSessionId?.();
    session = ctx?.mode === "tui" && typeof id === "string" && SESS_RE.test(id) ? id : null;
    // A closed pane fires no session_shutdown, only the exit of the process.
    process.removeListener("exit", closeAll);
    process.on("exit", closeAll);
  });
  pi.on("session_shutdown", () => {
    closeAll();
    session = null;
    process.removeListener("exit", closeAll);
  });
  pi.events.on("rpiv:ask-user:prompt", (event) => {
    // The package gives the call ID to the new questions before this event: the old record of the call closes
    // first, also when the new questions get no record, so that no answer to the old questions reaches them.
    close(event?.toolCallId);
    try {
      const rec = session ? buildRecord(event, terminal, session, now()) : null;
      const dir = rec ? openSpool(env) : null;
      if (!dir) return;
      const name = `${rec.id}.json`;
      writeRecord(env, dir, name, rec, true);
      // The prune throws only on a failed check or a failed read of the folder (a file that a parallel prune
      // removed is no error). Then, as in the heartbeat, the record gets no more writes and expires.
      try { prune(env, dir, name, now()); } catch { return; }
      const entry = { dir, name, rec, timer: null, poll: null, read: false };
      open.set(rec.tool_call_id, entry);
      entry.timer = setInterval(() => {
        if (open.get(rec.tool_call_id) !== entry) return;
        entry.rec = { ...entry.rec, expires_at: iso(now() + LIFE_MS) };
        // A failed check or write ends the writes of this record.
        try { writeRecord(env, dir, name, entry.rec, false); } catch { drop(rec.tool_call_id, entry); }
      }, HEARTBEAT_MS);
      entry.timer.unref?.();
      if (answering) {
        entry.poll = setInterval(() => { try { take(rec.tool_call_id, entry); } catch { drop(rec.tool_call_id, entry); } }, POLL_MS);
        entry.poll.unref?.();
      }
    } catch { /* never break the question: it stays terminal-only */ }
  });
  pi.events.on("rpiv:ask-user:blocked", (event) => {
    if (event?.active === false) close(event.toolCallId);
  });
}
