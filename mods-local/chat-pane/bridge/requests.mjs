// Open request lines (question, permission, auth) and bounded spool reads (permission, Pi question) for the bridge.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { splitAddress } from "../../_lib/chat-target.js";
import { newestUnansweredToolCall, piRawQuestions } from "../../_lib/transcript.js";
import { cleanQuestions, piQuestions, questionRecord, validCallId } from "../pi-requests.js";
import { lineId } from "./fit.mjs";
import { exec } from "./host.mjs";
import { terminalInstanceKey } from "./terminals.mjs";

const TERM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SESS_RE = /^[A-Za-z0-9-]{1,128}$/;
const REQ_ID_RE = /^req_[0-9a-f]{32}$/;
// The size check of a Pi call with no record: a record ID of the real length, the longest terminal and session.
const SIZE_ID = `req_${"0".repeat(32)}`;
const LONGEST_TERM = "t".repeat(128);
const LONGEST_SESS = "0".repeat(128);
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const BAD_TOOL_RE = /[\x00-\x1f\x7f]/;
const BAD_ARG_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const READER_URL = new URL("./requests_read.py", import.meta.url);
const READER_PATH = fileURLToPath(READER_URL);
const ANSWER_URL = new URL("../request-answer.py", import.meta.url);
const ANSWER_PATH = fileURLToPath(ANSWER_URL);
const ANSWER_INPUT_BYTES = 4_096;
// The input of a Pi question answer (contract B3, input bounds).
const QUESTION_INPUT_BYTES = 16_384;
const NO_RESPOND = { decisions: [], free_text: false };
const HOOK_RESPOND = { decisions: ["accept", "decline"], free_text: false };
const PI_HOOK_RESPOND = { decisions: ["accept"], free_text: true };
// The terminal form of a Pi question `hook` line: the same ID, question and item, answered in the terminal only.
const terminalForm = (req) => ({ ...req, method: "terminal", respond: NO_RESPOND });
const FALLBACKS = {
  question: ["qb", { summary: "Question waiting in terminal" }],
  permission: ["p", { summary: "Permission needed in terminal", tool: null, arg: "", arg_truncated: false }],
  auth: ["a", { summary: "Login needed in terminal" }],
};
let cachedSource = null;
let cachedAnswerSource = null;

const HELPER_START_REASON = "the permission helper could not start";
const NO_HOOK_RECEIPT_REASON = "the hook gave no receipt";
const HELPER_REPLY_REASON = "the permission helper gave no valid reply";
const HELPER_REFUSALS = new Map([
  ["stale", "the request is no longer pending"],
  ["replayed", "an answer to this request was already sent"],
  ["unknown", "the request was not found in the spool"],
  ["invalid", "the permission response is not valid"],
]);
// The receipt codes of a Pi answer that the publisher did not apply (request-answer.py, `not_applied`).
const NOT_APPLIED_CODES = new Set(["not_found", "invalid_answer", "invalid_payload", "unsupported_host"]);
export const NOT_APPLIED_REASON = "the agent did not take the answer";

export const readErrState = (msg) => (/took longer than/i.test(String(msg ?? "")) ? "unknown" : "unavailable");

const validText = (v, max, allowNull = false) =>
  v == null ? allowNull : typeof v === "string" && v.isWellFormed() && !v.includes("\0") && v.trim().length > 0 && [...v].length <= max;

function clipSummary(text, fallback) {
  if (typeof text !== "string" || !text.isWellFormed() || text.includes("\0")) return fallback;
  const s = text.replace(/[\x00-\x1f\x7f\s]+/g, " ").trim();
  if (!s) return fallback;
  const chars = [...s];
  return chars.length <= 128 ? s : `${chars.slice(0, 127).join("")}…`;
}

const synId = (p, parts) => `req_${p}_${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32)}`;
const openReq = (id, session, kind, extra) => ({
  v: 1, type: "request.open", id, session: session ?? null, kind, status: "unknown", method: "terminal",
  ui_visible: true, summary: "", questions: [], respond: NO_RESPOND, expires_at: null, ...extra,
});

const validIso = (v) => typeof v === "string" && ISO_TS_RE.test(v) && Number.isFinite(Date.parse(v));
// A Pi request line fits in 16,384 bytes as a whole stream line: output.mjs adds `seq` and a line feed.
const fitsPiLine = (req) => Buffer.byteLength(JSON.stringify({ type: req.type, seq: Number.MAX_SAFE_INTEGER, ...req }), "utf8") + 1 <= 16_384;

// A pending Pi question record of pi-requests.js, with each text checked again.
function sanitizeQuestionRecord(raw, terminal, session) {
  const { id, tool_call_id: call, created_at: created, expires_at: expires } = raw;
  const questions = cleanQuestions(raw.questions);
  if (raw.agent !== "pi" || raw.status !== "pending" || raw.terminal !== terminal || raw.session !== session
    || typeof id !== "string" || !REQ_ID_RE.test(id) || !validCallId(call) || !questions || !validIso(created) || !validIso(expires)) return null;
  return { id, session, terminal, kind: "question", agent: "pi", status: "pending", tool_call_id: call, questions, created_at: created, expires_at: expires };
}

export function sanitizeSpoolRecord(raw, terminal, session) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.kind === "question") return sanitizeQuestionRecord(raw, terminal, session);
  const { id, tool, arg, arg_truncated: truncated, created_at: created, expires_at: expires = null } = raw;
  if (raw.kind !== "permission" || raw.status !== "pending" || raw.terminal !== terminal || raw.session !== session
    || typeof id !== "string" || !REQ_ID_RE.test(id)
    || typeof tool !== "string" || !tool || !tool.isWellFormed() || [...tool].length > 128 || BAD_TOOL_RE.test(tool)
    || typeof arg !== "string" || !arg.isWellFormed() || [...arg].length > 2000 || BAD_ARG_RE.test(arg)
    || typeof truncated !== "boolean" || typeof created !== "string" || !ISO_TS_RE.test(created) || !Number.isFinite(Date.parse(created))
    || (expires !== null && (typeof expires !== "string" || !ISO_TS_RE.test(expires) || !Number.isFinite(Date.parse(expires))))) {
    return null;
  }
  return { id, session, terminal, kind: "permission", status: "pending", method: "terminal", tool, arg, arg_truncated: truncated, created_at: created, expires_at: expires };
}

/** The newest record of `kind` (`permission`, or `question` of pi-requests.js) of the terminal and session. */
export async function readPermissionSpool({ machine = null, terminal, session, kind = "permission", timeoutMs = 3_000 }) {
  if (!TERM_RE.test(terminal) || !SESS_RE.test(session) || (kind !== "permission" && kind !== "question")) return { ok: false, state: "unavailable" };
  try {
    const program = machine ? ["-I", "-c", (cachedSource ??= readFileSync(READER_URL, "utf8"))] : ["-I", READER_PATH];
    const opts = machine ? { on: machine, timeout: Math.max(200, timeoutMs) } : { timeout: Math.max(200, timeoutMs) };
    const sentAtMs = performance.now();
    const { code, stdout } = await exec("python3", [...program, terminal, session, kind], opts);
    const replyAtMs = performance.now();
    const parsed = code === 0 && String(stdout ?? "").trim() ? JSON.parse(String(stdout).trim()) : null;
    if (!parsed || parsed.ok !== true || !Array.isArray(parsed.records) || typeof parsed.now_ms !== "number" || !Number.isFinite(parsed.now_ms)) {
      return { ok: false, state: "unavailable" };
    }
    const records = parsed.records.map((rec) => sanitizeSpoolRecord(rec, terminal, session)).filter(Boolean);
    return { ok: true, records, nowMs: parsed.now_ms, sentAtMs, replyAtMs };
  } catch (err) {
    return { ok: false, state: readErrState(err?.message) };
  }
}

/** The lease of Pi question record `rec` of spool read `spool` on the local clock (`performance.now()`).
 *  The host samples `nowMs` after the read starts (`sentAtMs`): a slow start or reply makes this lease
 *  shorter, never longer. RequestTracker.sync and list.mjs both use it. */
export const piLeaseMs = (spool, rec) => spool.sentAtMs + Date.parse(rec.expires_at) - spool.nowMs;

export function selectPermissionRecord(records, { createdMs = null, episodeFloorMs = null, excludeIds = null, nowMs = Date.now() } = {}) {
  const rec = records?.[0];
  if (!rec || rec.kind !== "permission" || rec.status !== "pending" || excludeIds?.has(rec.id)) return null;
  const ts = Date.parse(rec.created_at);
  if (!Number.isFinite(ts)) return null;
  if (typeof rec.expires_at === "string") {
    const exp = Date.parse(rec.expires_at);
    if (!Number.isFinite(exp) || exp <= nowMs) return null;
  }
  if (typeof createdMs === "number" && Number.isFinite(createdMs) && createdMs > 0 && ts < createdMs - 2_000) return null;
  if (typeof episodeFloorMs === "number" && Number.isFinite(episodeFloorMs) && ts < episodeFloorMs) return null;
  return rec;
}

/** The Pi question record of the running call `toolCallId`, when it is pending and not expired on the host clock.
 *  The reader gives the newest record of each call, so a record of another call hides none. */
export function selectQuestionRecord(records, { toolCallId, nowMs = Date.now() } = {}) {
  const rec = Array.isArray(records) ? records.find((r) => r?.kind === "question" && r.tool_call_id === toolCallId) : null;
  return rec?.status === "pending" && Date.parse(rec.expires_at) > nowMs ? rec : null;
}

/** The request line of a Pi question record: its ID and questions, and `item` of its `question.open`.
 *  `hook`: the stream can answer it (`request.respond` with `answers`), else it stays `method: "terminal"`. */
export function questionRequestFromRecord(rec, session, item, { hook = false } = {}) {
  const req = openReq(rec.id, session, "question", {
    status: "pending", item, summary: clipSummary(rec.questions[0].question, "Question waiting"), questions: rec.questions,
    ...(hook ? { method: "hook", respond: PI_HOOK_RESPOND } : {}),
  });
  return fitsPiLine(req) ? req : null;
}

export function questionRequestFromCall(call, terminal, session, { canKeys = false } = {}) {
  const id = synId("q", [terminalInstanceKey(terminal, null), session ?? null, "question", lineId(call.itemKey)]);
  const over = openReq(id, session, "question", { status: "pending", summary: "Question exceeds mobile limits; answer in terminal" });
  if (call?.question?.harness === "pi") {
    // A Pi call with no valid record: the checks of a record on the raw input of the call (the parser trims
    // and drops text), its size when closed included, else a line with no question text, also with no raw
    // input. A terminal or session that is not known counts at its longest. No keys.
    const bare = splitAddress(terminal?.address).bare;
    const raw = validCallId(call.id) ? piQuestions(piRawQuestions(call.question)) : null;
    const questions = (raw && questionRecord(SIZE_ID, call.id, TERM_RE.test(bare) ? bare : LONGEST_TERM,
      SESS_RE.test(session ?? "") ? session : LONGEST_SESS, raw, 0)) ? raw : null;
    const req = questions && openReq(id, session, "question", {
      status: "pending", summary: clipSummary(questions[0].question, "Question waiting"), questions,
    });
    return req && fitsPiLine(req) ? req : over;
  }
  const rawList = Array.isArray(call?.question?.questions) ? call.question.questions : [];
  let valid = rawList.length >= 1 && rawList.length <= 4;
  const seenQ = new Set();
  const questions = [];
  for (const q of rawList) {
    if (!valid || !q || typeof q !== "object" || !validText(q.question, 2000) || seenQ.has(q.question)
      || !validText(q.header ?? null, 128, true) || !Array.isArray(q.options) || q.options.length < 1 || q.options.length > 4) {
      valid = false;
      break;
    }
    seenQ.add(q.question);
    const seenL = new Set();
    const options = [];
    for (const opt of q.options) {
      if (!opt || typeof opt !== "object" || !validText(opt.label, 256) || seenL.has(opt.label) || !validText(opt.description ?? null, 1000, true)) {
        valid = false;
        break;
      }
      seenL.add(opt.label);
      options.push({ label: opt.label, description: opt.description ?? null });
    }
    questions.push({ question: q.question, header: q.header ?? null, multi_select: Boolean(q.multiSelect), options });
  }
  if (!valid) return over;
  const req = openReq(id, session, "question", {
    status: "pending", method: canKeys ? "keys" : "terminal",
    summary: clipSummary(questions[0].question, "Question waiting"),
    questions, respond: canKeys ? { decisions: ["accept"], free_text: false } : NO_RESPOND,
  });
  return Buffer.byteLength(JSON.stringify(req), "utf8") <= 16_384 ? req : over;
}

/** Runs the fixed helper request-answer.py one time, with the answer on stdin only: a permission `decision`, or
 *  with `answers` (checked by the caller) the answer of a Pi question record. Never retried. */
export async function answerPermissionSpool({ machine = null, id, session, terminal, decision, answers = null, timeoutMs = 10_000, execFn = exec }) {
  const ask = answers !== null;
  if (!REQ_ID_RE.test(id) || !SESS_RE.test(session) || !TERM_RE.test(terminal)
    || (ask ? decision !== "accept" || !Array.isArray(answers) : decision !== "accept" && decision !== "decline")) {
    return { result: "refused", reason: HELPER_REFUSALS.get("invalid") };
  }
  const input = `${JSON.stringify({ v: 1, id, session, terminal, decision, ...(ask ? { answers } : {}) })}\n`;
  if (Buffer.byteLength(input, "utf8") > (ask ? QUESTION_INPUT_BYTES : ANSWER_INPUT_BYTES)) {
    return { result: "refused", reason: HELPER_REFUSALS.get("invalid") };
  }
  let args;
  try {
    if (!machine && !statSync(ANSWER_PATH, { throwIfNoEntry: false })?.isFile()) return { result: "refused", reason: HELPER_START_REASON };
    args = machine ? ["-I", "-c", (cachedAnswerSource ??= readFileSync(ANSWER_URL, "utf8"))] : ["-I", ANSWER_PATH];
  } catch {
    return { result: "refused", reason: HELPER_START_REASON };
  }
  let res;
  try {
    const opts = machine ? { on: machine, timeout: Math.max(500, timeoutMs), input } : { timeout: Math.max(500, timeoutMs), input };
    res = await execFn("python3", args, opts);
  } catch (err) {
    return err?.notStarted ? { result: "refused", reason: HELPER_START_REASON } : { result: "unconfirmed", reason: HELPER_REPLY_REASON };
  }
  if (!res || res.stdoutCut) return { result: "unconfirmed", reason: HELPER_REPLY_REASON };
  let parsed = null;
  try {
    const value = String(res.stdout ?? "").trim() ? JSON.parse(String(res.stdout).trim()) : null;
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
  } catch { /* unconfirmed */ }
  if (!parsed) return { result: "unconfirmed", reason: HELPER_REPLY_REASON };
  if (res.code === 0 && parsed.ok === true && parsed.result === "accepted" && typeof parsed.confirmed === "boolean") {
    return parsed.confirmed ? { result: "accepted", reason: null } : { result: "unconfirmed", reason: NO_HOOK_RECEIPT_REASON };
  }
  if (parsed.ok === false && typeof parsed.result === "string" && HELPER_REFUSALS.has(parsed.result)) {
    return { result: "refused", reason: HELPER_REFUSALS.get(parsed.result) };
  }
  // The publisher wrote a receipt `applied: false`: it gave the answer to no dialog.
  if (ask && parsed.ok === false && parsed.result === "not_applied" && NOT_APPLIED_CODES.has(parsed.code)) {
    return { result: "refused", reason: NOT_APPLIED_REASON };
  }
  return { result: "unconfirmed", reason: HELPER_REPLY_REASON };
}

export function permissionRequestFromRecord(rec, _t, s, { canHook = false, nowMs = null } = {}) {
  const exp = typeof rec.expires_at === "string" ? Date.parse(rec.expires_at) : NaN;
  const hook = Boolean(canHook) && rec.status === "pending" && rec.arg_truncated === false
    && Number.isFinite(exp) && (nowMs === null || exp > nowMs);
  return openReq(rec.id, s, "permission", {
    status: "pending", method: hook ? "hook" : "terminal",
    summary: clipSummary(`Permission requested for ${rec.tool}`, "Permission requested"),
    tool: rec.tool, arg: rec.arg, arg_truncated: rec.arg_truncated,
    respond: hook ? HOOK_RESPOND : NO_RESPOND, expires_at: rec.expires_at ?? null,
  });
}

export const fallbackRequest = (kind, t, s, ep = t?.turn ?? 0) => {
  const [prefix, extra] = FALLBACKS[kind];
  return openReq(synId(prefix, [terminalInstanceKey(t, null), s ?? null, kind, ep]), s, kind, extra);
};

export class RequestTracker {
  #remote;
  #open = new Map();
  #seenStatus = false;
  #blockedKind = null;
  #episodeKey = 0;
  #turnCounts = new Map();
  #episodeStartedMs = null;
  #lastPermEndedMs = null;
  #closedPermIds = new Set();
  // The items that had a line of a Pi question record: no line of the call follows when the record ends.
  #recordItems = new Set();

  constructor({ remote = false } = {}) { this.#remote = remote; }

  open(id) { return this.#open.get(id) ?? null; }

  noteStatus(terminal, status, session, output) {
    const next = status.state === "blocked" ? status.kind ?? null : null;
    if (this.#blockedKind !== next) {
      const now = performance.now();
      if (this.#blockedKind === "permission") this.#lastPermEndedMs = now;
      if (next !== null) {
        const turn = terminal?.turn ?? 0;
        const seen = this.#turnCounts.get(`${next}:${turn}`) ?? 0;
        this.#turnCounts.set(`${next}:${turn}`, seen + 1);
        this.#episodeKey = seen === 0 ? turn : `${turn}:${seen}`;
        this.#episodeStartedMs = this.#seenStatus ? now : null;
      } else {
        this.#episodeStartedMs = null;
      }
      this.#blockedKind = next;
    }
    this.#seenStatus = true;
    if (!session?.live) return;
    // A record line ends with its blocked question at once: the stream reports a status before it reads.
    for (const [id, { req, meta }] of [...this.#open]) {
      if ((req.kind === "permission" && next !== "permission") || (req.kind === "auth" && next !== "auth")
        || (req.kind === "question" && (meta.source === "blocked" || meta.source === "record") && next !== "question")) {
        this.#close(id, "state_changed", output);
      }
    }
    if (next === "auth") this.#upsert(fallbackRequest("auth", terminal, session.verified ? session.id : null, this.#episodeKey), { source: "blocked" }, output);
  }

  sync({ terminal, session, status, turns, thread, canKeys, canHook = canKeys, piHook = false, spool, output }) {
    const desired = new Map();
    const sid = session.verified ? session.id : null;
    const call = newestUnansweredToolCall(turns);
    const callItem = call ? lineId(call.itemKey) : null;
    const asked = call?.question?.state === "pending" && thread.question(callItem)?.open;
    const piRec = asked && sid && spool?.ok && status.state === "blocked" && status.kind === "question"
      ? selectQuestionRecord(spool.records, { toolCallId: call.id, nowMs: spool.nowMs }) : null;
    // The host lease on the local clock, from the start of the read (piLeaseMs). A lease that passed
    // before this sync (a slow read) is an expired record.
    const leaseMs = piRec ? piLeaseMs(spool, piRec) : null;
    const piReq = piRec && leaseMs > performance.now() ? questionRequestFromRecord(piRec, sid, callItem, { hook: piHook }) : null;
    // A failed or late spool read proves no end: the record line of the same session, call and blocked
    // question stays as it is while its last lease is in the future.
    const held = asked && spool?.ok === false && status.state === "blocked" && status.kind === "question"
      ? [...this.#open.values()].find(({ req, meta }) => meta.source === "record" && meta.item === callItem
        && req.session === sid && meta.leaseMs > performance.now())
      : null;
    if (piReq) {
      if (this.#recordItems.size >= 64) this.#recordItems.clear();
      this.#recordItems.add(callItem);
      desired.set(piReq.id, { req: piReq, meta: { source: "record", item: callItem, leaseMs } });
    } else if (held) {
      // Without `piHook` (no live record names the session) a held `hook` line goes back to the terminal form:
      // the line that a read would give now. A failed read never makes a `hook` line.
      const back = held.req.method === "hook" && !piHook;
      desired.set(held.req.id, back ? { req: terminalForm(held.req), meta: held.meta } : held);
    } else if (asked && !this.#recordItems.has(callItem)) {
      const req = questionRequestFromCall(call, terminal, sid, { canKeys });
      desired.set(req.id, { req, meta: { source: "question", item: callItem } });
    } else if (status.state === "blocked" && status.kind === "question") {
      const req = fallbackRequest("question", terminal, sid, this.#episodeKey);
      desired.set(req.id, { req, meta: { source: "blocked" } });
    }
    if (status.state === "blocked" && status.kind === "permission") {
      const toHost = (localMs) => spool.nowMs - (spool.replyAtMs - localMs);
      const floor = spool?.ok && this.#episodeStartedMs !== null
        ? Math.max(
          toHost(this.#episodeStartedMs) - (this.#remote ? 5_000 : 2_000),
          this.#lastPermEndedMs !== null ? toHost(this.#lastPermEndedMs) : -Infinity,
        )
        : null;
      const rec = sid && spool?.ok ? selectPermissionRecord(spool.records, { createdMs: terminal.created_ms, episodeFloorMs: floor, excludeIds: this.#closedPermIds, nowMs: spool.nowMs }) : null;
      const req = rec
        ? permissionRequestFromRecord(rec, terminal, sid, { canHook, nowMs: spool.nowMs })
        : fallbackRequest("permission", terminal, sid, this.#episodeKey);
      desired.set(req.id, { req, meta: rec ? { source: "spool", hostNowMs: spool.nowMs, replyAtMs: spool.replyAtMs } : { source: "blocked" } });
    }
    if (status.state === "blocked" && status.kind === "auth") {
      const req = fallbackRequest("auth", terminal, sid, this.#episodeKey);
      desired.set(req.id, { req, meta: { source: "blocked" } });
    }
    for (const [id, { req, meta }] of [...this.#open]) {
      if (desired.has(id)) continue;
      const answered = meta.item ? thread.question(meta.item)?.answered : null;
      let reason = [...desired.values()].some((d) => d.req.kind === req.kind) ? "superseded" : "state_changed";
      if (req.kind === "question" && meta.item && ![...desired.values()].some((d) => d.meta.item === meta.item)) {
        // A record line can end before the session file holds the answer: the state changed then.
        reason = answered?.state === "answered" ? "answered" : meta.source === "record" && !answered ? "state_changed" : "cancelled";
      }
      this.#close(id, reason, output);
    }
    for (const { req, meta } of desired.values()) this.#upsert(req, meta, output);
  }

  closeAll(reason, output) { for (const id of [...this.#open.keys()]) this.#close(id, reason, output); }

  /** Closes each open line of a Pi question record now, with its lease timer. */
  closeRecords(reason, output) {
    for (const [id, { meta }] of [...this.#open]) if (meta.source === "record") this.#close(id, reason, output);
  }

  /** Puts each open Pi question `hook` line back in the terminal form now, with its ID, meta and lease timer. The
   *  caller saw that the stream offers no `hook` line any more; no read of the session or of the spool is waited for. */
  dropHooks(output) {
    for (const { req, meta } of [...this.#open.values()]) {
      if (meta.source === "record" && req.method === "hook") this.#upsert(terminalForm(req), meta, output);
    }
  }

  #upsert(req, meta, output) {
    const cur = this.#open.get(req.id);
    if (meta.source === "record" && cur?.meta !== meta) {
      // A record line ends at its last lease, also when no read of the session finishes. A renewal moves it.
      clearTimeout(cur?.meta.timer);
      meta.timer = setTimeout(() => this.#close(req.id, "state_changed", output), Math.max(0, meta.leaseMs - performance.now()));
      meta.timer.unref?.();
      if (cur) cur.meta = meta;
    }
    if (isDeepStrictEqual(cur?.req, req)) return;
    this.#open.set(req.id, { req, meta });
    output.write("request.open", req);
  }

  #close(id, reason, output) {
    const entry = this.#open.get(id);
    if (!entry) return;
    clearTimeout(entry.meta.timer);
    if (entry.req.kind === "permission" && entry.meta.source === "spool" && reason !== "session_changed") this.#closedPermIds.add(id);
    this.#open.delete(id);
    output.write("request.closed", { v: 1, id, session: entry.req.session, kind: entry.req.kind, reason });
  }
}
