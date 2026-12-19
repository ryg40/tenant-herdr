// The commands of the mode `stream` that act on the terminal: `prompt.send` and `turn.stop`. A send
// keeps the rules of the chat view (deliverChecked of _lib/deliver.js, sendMessage of _lib/send.js),
// and a stop passes the same checks of deliverChecked, then the rule of _lib/stop.js.
// `hello.can_send` only says that the stream is eligible: each command reads the terminal again.
import { APP_OF, foregroundAgentKind, splitAddress } from "../../_lib/chat-target.js";
import { AGENT_CHANGED_LINE, CORE_UPDATE_LINE, HC_UPDATE_LINE, sendMessage, sendReceipt } from "../../_lib/send.js";
import { NO_RECEIPT_REASON, OTHER_SESSION_REASON, stopRefusal, stopTurn } from "../../_lib/stop.js";
import {
  FILE_CHANGED_REASON, FILE_UNREAD_REASON, OTHER_PROCESS_REASON, checkTerminalRefusal, checkedTerminal,
} from "../target.js";
import { isDeepStrictEqual } from "node:util";
import {
  QUESTION_SCROLL_BOTTOM_KEY, deliverQuestionAnswers, isScreenReasonCode, questionFormSupported,
  questionKeyCondition, questionKeysForSubmission, questionScreensBeforeKeys, readQuestionScreen,
  sendQuestionScrollBottomKey, verifyQuestionScreenRead,
} from "../../_lib/question-keys.js";
import { readTerminal } from "../../_lib/stop.js";
import { newestUnansweredToolCall } from "../../_lib/transcript.js";
import { claimFolder as defaultClaimFolder, claimQuestion } from "./claim.mjs";
import { ENDING_REASON, REQUEST_COMMAND_BYTES } from "./commands.mjs";
import { lineId } from "./fit.mjs";
import { exec } from "./host.mjs";
import { answerPermissionSpool, NOT_APPLIED_REASON } from "./requests.mjs";
import { expectClaudeReceipt } from "./thread.mjs";
import {
  ANSWER_WAIT_MS, NO_ANSWERS_REASON, NO_SUCH_QUESTION_REASON, TWO_ANSWERS_REASON, NOT_AN_OPTION_REASON,
  ONE_LABEL_REASON, SOME_LABEL_REASON, UNANSWERED_REASON, TWO_LABELS_REASON, TYPED_TEXT_REASON,
  hookAnswersOf, matchesClaudeResult,
} from "../../_lib/question-hook.js";
import { appTerminal, chatTarget, foregroundIdentity, roleOf } from "./terminals.mjs";

export {
  FILE_CHANGED_REASON, FILE_UNREAD_REASON, OTHER_PROCESS_REASON,
  ANSWER_WAIT_MS, NO_ANSWERS_REASON, NO_SUCH_QUESTION_REASON, TWO_ANSWERS_REASON, NOT_AN_OPTION_REASON,
  ONE_LABEL_REASON, SOME_LABEL_REASON, UNANSWERED_REASON, TWO_LABELS_REASON, TYPED_TEXT_REASON,
};

// The longest text of `prompt.send`, in UTF-8 bytes.
export const TEXT_BYTES = 60_000;

export const NO_TEXT_REASON = "no text";
export const EMPTY_TEXT_REASON = "empty text";
export const LONG_TEXT_REASON = "text too long";
export const NUL_TEXT_REASON = "text with a NUL character";
export const READ_ONLY_REASON = "the stream is read-only";
export const OTHER_MACHINE_REASON = "other_machine";
export const LATE_REASON = "the command came before this session was ready";
export const NOT_READY_REASON = "the session is not ready";
export const BLOCKED_REASON = "the agent is blocked";
export const NO_PROMPT_REASON = "the agent takes no prompt now";
export const DRAFT_HELD_REASON = "the agent's input holds a draft";
export const NOT_STARTED_REASON = "the agent did not start working";
export const CORE_REFUSED_SEND_REASON = "the core refused the send";

// The refusals and the `unconfirmed` reasons of `question.answer` (docs/chat-stream.md).
export const NO_ITEM_REASON = "no item";
export const CUSTOM_TEXT_REASON = "custom text is not supported";
export const NO_OPEN_QUESTION_REASON = "the item is not the open question";
export const ANSWERED_REASON = "the question is already answered";
export const ANSWER_SENT_REASON = "an answer to this question was already sent";
export const TERMINAL_FORM_REASON = "this question must be answered in the terminal";
export const NOT_BLOCKED_REASON = "the agent is not blocked";
export const OTHER_BLOCK_REASON = "the agent waits for something other than a question";
export const UNREAD_LINES_REASON = "the session has lines that the stream did not read yet";
export const SCREEN_REASON = "the terminal does not show the question as expected";
export const SCREEN_SCROLLED_REASON = "The terminal view is scrolled up. Scroll it to the bottom, then send again.";
export const SCREEN_CURSOR_MOVED_REASON = "The cursor in the terminal is not on option 1. Move it back, then send again.";
export const SCREEN_OTHER_MODIFIED_REASON = "A typed answer is open in the terminal.";
export const SCREEN_TRANSCRIPT_OPEN_REASON = "The transcript view (ctrl+o) is open in the terminal.";
export const SCREEN_REVIEW_ACTIVE_REASON = "The terminal dialog is already at the Submit step.";
export const SCREEN_CHECKED_BOX_REASON = "A box is already checked in the terminal.";
export const SCREEN_PAST_START_REASON = "The terminal dialog is past its start.";
export const SCREEN_UNREADABLE_REASON = "Could not read the terminal screen.";
export const KEY_CHANGED_REASON = "the agent changed before the key went";
export const HC_KEYS_REASON = "hc cannot check the key conditions";
export const CORE_KEYS_REASON = "the core cannot check the key conditions";
export const CORE_REFUSED_KEYS_REASON = "the core refused the keys";
export const PARTWAY_REASON = "the answer stopped after some keys";
export const NO_ANSWER_SHOWN_REASON = "the session shows no answer in time";
export const PI_KEYS_REASON = "the bridge cannot read the key bindings of Pi";
export const CLAIM_REASON = "the bridge cannot keep a claim for the answer";
export const SESSION_RESET_REASON = "the session changed before the answer showed";
const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
// The pause between two keys, as the chat view (QUESTION_STEP_DELAY_MS of chat-pane/main.js).
const KEY_STEP_MS = 65;
// The reads of the screen before one key: the terminal can draw the last key a moment late.
const SCREEN_TRIES = 3;
const SCREEN_RETRY_MS = 100;
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The refusals of sendMessage (_lib/send.js) that have a reason of their own.
const CORE_REASONS = new Map([
  [AGENT_CHANGED_LINE, "the agent changed before the text went in"],
  [HC_UPDATE_LINE, "hc cannot check the send conditions"],
  [CORE_UPDATE_LINE, "the core cannot check the send conditions"],
]);
// The error kinds of `hc send` that the core also gives after typing: "unavailable" comes when the
// save of its registry fails or takes too long (herdr-core runtime.rs, flush_observed). sendMessage
// counts it as a refusal on this machine.
const MAY_HAVE_TYPED = new Set(["unavailable"]);

const SCREEN_REASON_MAP = Object.freeze({
  screen_scrolled: SCREEN_SCROLLED_REASON,
  screen_cursor_moved: SCREEN_CURSOR_MOVED_REASON,
  screen_other_modified: SCREEN_OTHER_MODIFIED_REASON,
  screen_transcript_open: SCREEN_TRANSCRIPT_OPEN_REASON,
  screen_review_active: SCREEN_REVIEW_ACTIVE_REASON,
  screen_checked_box: SCREEN_CHECKED_BOX_REASON,
  screen_question_answered: SCREEN_PAST_START_REASON,
  screen_wrong_question: SCREEN_PAST_START_REASON,
  screen_unreadable: SCREEN_UNREADABLE_REASON,
  screen_invalid_json: SCREEN_UNREADABLE_REASON,
  screen_incomplete: SCREEN_UNREADABLE_REASON,
  screen_not_exact: SCREEN_UNREADABLE_REASON,
  screen_empty: SCREEN_UNREADABLE_REASON,
  screen_control_chars: SCREEN_UNREADABLE_REASON,
  screen_read_error: SCREEN_UNREADABLE_REASON,
});

/** Plain refusal sentence for a fixed `verifyQuestionScreenRead` reason code; never includes screen text. */
export function screenRefusalReason(code) {
  return (typeof code === "string" && Object.hasOwn(SCREEN_REASON_MAP, code))
    ? SCREEN_REASON_MAP[code]
    : SCREEN_REASON;
}

const safeScreenCode = (code) => (isScreenReasonCode(code) ? code : "screen_unrecognized");
const LOG_STEP_KINDS = new Set(["question", "toggled", "review", "pi_single_multi_submit"]);
function logScreenFailure(log, { address, keyIndex, stepKind, code, recovered }) {
  if (typeof log !== "function") return;
  const safeAddr = String(address ?? "").replace(/[^\w./:-]/g, "") || "unknown";
  const safeStep = LOG_STEP_KINDS.has(stepKind) ? stepKind : "unknown";
  const safeCode = safeScreenCode(code);
  const safeKey = Number.isInteger(keyIndex) && keyIndex >= 0 ? keyIndex : 0;
  log(`chat-bridge: question.answer screen check failed terminal=${safeAddr} key=${safeKey} step=${safeStep} code=${safeCode} recovered=${Boolean(recovered)}`);
}

const refused = (reason, reasonCode = null) => (
  typeof reasonCode === "string" && reasonCode
    ? { result: "refused", reason, reason_code: reasonCode }
    : { result: "refused", reason }
);
const sameFile = (a, b) => a.path === b.path && a.fileId === b.fileId;

/**
 * What a command line acts on, taken when the bridge reads it (the `bind` of Commands): the session
 * of the stream after its session.ready, with its chat target, its session file ({ path, fileId })
 * and the count of its session.ready lines of that moment, and what ran in the terminal then
 * (`live`), or null. Its argument is the stream now (Chat.now() of stream.mjs).
 */
export function bindCommand({ session, live }) {
  if (!session?.live || !session.target?.recordTitle) return null;
  return { session, target: session.target, live, file: session.reader.file, ready: session.ready };
}

/**
 * The handlers of Commands for one stream. Each one acts only on the session that its line was bound
 * to (bindCommand), and only while the stream still shows it.
 * - stream(): the stream now, { canSend, canRespond, session, live }. `canSend` is `can_send` of the last `hello`.
 *   `canRespond`: the stream offers Pi question `hook` lines now (also on a read-only stream of a Pi coordinator of
 *   another machine); without it, `canSend` counts. `session`
 *   is the session of the stream, or null: { live, ready, target, reader }, `live` after its
 *   snapshot, `ready` the count of its session.ready lines (one more after its file starts again or
 *   is replaced), `target` the chat target of its terminal that its reads keep (target.js),
 *   `reader.file` the session file of the reads before ({ path, fileId }), `reader.offset` the
 *   bytes of it that they took, `reader.verify(target)` the verify-only read of the session reader,
 *   `reader.onDisk(file, head)` the check of that file on disk. `live` is what runs in the terminal
 *   as the stream saw it last (liveTerminal of terminals.mjs), apart from the session.
 * - hcFn(args): runs `hc`, { code, stdout, stderr }.
 * - sleep(ms), now(): the wait and the clock (ms) of `question.answer`, the clock of the thread
 *   (thread.mjs) too; claimFolder: the folder of its claims (claim.mjs).
 */
function isRemoteAddress(address) {
  return splitAddress(address).machine !== null;
}

function isRemote(stream, bound, remote) {
  if (remote) return true;
  const now = stream?.();
  const address = now?.live?.target?.address ?? now?.session?.target?.address ?? bound?.target?.address ?? null;
  return isRemoteAddress(address);
}

// Remote commands are allowed only for a terminal whose `skill.role` is "coordinator" and whose agent is
// `agent`: Claude Code, or Pi for `request.respond` on a Pi question `hook` request (respondAgent).
function remoteDisallowed(stream, bound, remote, agent = "claude") {
  if (!isRemote(stream, bound, remote)) return false;
  const now = stream?.();
  const live = now?.live ?? null;
  const target = bound?.target ?? now?.session?.target ?? live?.target ?? null;
  const role = live?.role ?? null;
  const boundRole = bound ? (bound.live?.role ?? null) : role;
  return target?.agent !== agent
    || live?.target?.agent !== agent
    || role !== "coordinator"
    || boundRole !== "coordinator";
}

// A request line of a question record that the stream can answer (requests.mjs, questionRequestFromRecord).
const questionHook = (req) => req?.kind === "question" && req.method === "hook";
// The agent that a remote `request.respond` needs: Pi for a Pi question `hook` request, else Claude Code.
const respondAgent = (stream, requestId) => {
  const current = stream?.();
  return questionHook(current?.requests?.open?.(requestId)?.req) && current.session?.target?.agent === "pi" ? "pi" : "claude";
};
// A fresh read of a terminal on another machine that may take a command: `agent` in front, role coordinator.
const remoteTakes = (fresh, agent) => chatTarget(appTerminal(fresh)).agent === agent && roleOf(fresh) === "coordinator";

export function streamHandlers({
  stream, hcFn, execFn = exec, sleep = sleepMs, now = () => performance.now(), answerWaitMs = ANSWER_WAIT_MS,
  claimFolder = defaultClaimFolder(), remote = false, log = (line) => console.error(line),
}) {
  const rejectRemote = (bound, agent) => (remoteDisallowed(stream, bound, remote, agent) ? refused(OTHER_MACHINE_REASON) : null);
  return {
    "prompt.send": (command, signal, bound) => rejectRemote(bound) ?? sendPrompt(command, { signal, stream, hcFn, bound }),
    "turn.stop": (command, signal, bound) => rejectRemote(bound) ?? stopAgent({ signal, stream, hcFn, bound }),
    "question.answer": (command, signal, bound) => rejectRemote(bound) ?? answerQuestion(command, {
      signal, stream, hcFn, execFn, bound, sleep, now, answerWaitMs, claimFolder, log,
    }),
    "request.respond": (command, signal, bound) => rejectRemote(bound, respondAgent(stream, command?.request_id)) ?? respondRequest(command, {
      signal, stream, hcFn, execFn, bound, sleep, now, answerWaitMs, claimFolder, log,
    }),
  };
}

// When the line was read, the process in front of the terminal showed itself as the agent of the
// session (its own name or command line, not only its report), and it ran the target of the session.
function agentInFront({ live, target }) {
  return Boolean(live?.identity) && live.agent === target.agent && live.target.instanceKey === target.instanceKey;
}

// Why a command may not act on its bound session now, or null: the stream still shows that session,
// after the same session.ready, from the same file, with the agent of the session in front, and the
// stream saw no change of the process in front since the line was read (the generation of `live`).
// `otherProcess` is the reason of the command for another process in front. `agent`: as remoteDisallowed.
function boundRefusal(stream, bound, otherProcess, agent = "claude") {
  const { canSend, canRespond = canSend, session, live } = stream();
  if (bound && isRemoteAddress(bound.target?.address)) {
    if (bound.target.agent !== agent || bound.live?.role !== "coordinator" || live?.role !== "coordinator") {
      return OTHER_MACHINE_REASON;
    }
  }
  // A Pi question `hook` request (agent "pi") needs the stream to offer it, not `can_send`: the stream of a Pi
  // coordinator of another machine is read-only.
  if (!(agent === "pi" ? canRespond : canSend)) return READ_ONLY_REASON;
  if (!bound || session !== bound.session) return LATE_REASON;
  if (!session.live) return NOT_READY_REASON;
  if (session.ready !== bound.ready || !sameFile(session.reader.file, bound.file)) return FILE_CHANGED_REASON;
  if (!agentInFront(bound) || live?.generation !== bound.live.generation) return otherProcess;
  // The same process with another record or report: another session, or none.
  if (live.target.instanceKey !== bound.target.instanceKey) return OTHER_SESSION_REASON;
  return null;
}

const FILE_CHECK_REASONS = {
  unread: FILE_UNREAD_REASON,
  changed: FILE_CHANGED_REASON,
  unread_lines: UNREAD_LINES_REASON,
};

// Checks that the bound session file is still the same file with the same head (and exact read size
// when `exactSize` is true), on local disk or via one remote verify-only read (`SessionReader.checkFile`).
async function sessionFileRefusal(bound, head, { exactSize = false } = {}) {
  const { reader } = bound.session;
  if (typeof reader.checkFile === "function") {
    const why = await reader.checkFile(bound.target, bound.file, head, { exactSize });
    return why ? (FILE_CHECK_REASONS[why] ?? FILE_CHANGED_REASON) : null;
  }
  if (!reader.onDisk(bound.file, head)) return FILE_CHANGED_REASON;
  if (!exactSize) return null;
  const size = reader.sizeOnDisk(bound.file);
  if (size === null) return FILE_CHANGED_REASON;
  return size === reader.offset ? null : UNREAD_LINES_REASON;
}

// The last check, directly before the text or the key goes: the end of the bridge, the bound
// session with the newest terminal that the stream saw, and its file on disk (or via remote verify)
// with the start that the verify-only read proved (`head`).
async function lastRefusal(signal, stream, bound, head, otherProcess, { exactSize = false, agent = "claude" } = {}) {
  if (signal.aborted) return ENDING_REASON;
  const why = boundRefusal(stream, bound, otherProcess, agent);
  if (why) return why;
  const fileWhy = await sessionFileRefusal(bound, head, { exactSize });
  if (fileWhy) return fileWhy;
  if (signal.aborted) return ENDING_REASON;
  return boundRefusal(stream, bound, otherProcess, agent);
}

// Runs `act(address, text, plan)` after the checks of a send (deliverChecked): the verify-only read of
// the bound session file, then one new read of the terminal (`hc get`), whose target must be the bound
// one (the same terminal instance, foreground process and session), with the same process in front
// as the stream showed when the line was read (its PID, name and command line), and that process
// shows itself as the agent, while the stream still shows the bound session. `seen` gets what the
// checks saw. `plan` (optional) gives the conditions of `act` from the new read (deliverChecked).
// `agent`: the agent of a terminal on another machine that may take the command (remoteDisallowed).
function checked(bound, { stream, hcFn, agent = "claude" }, seen, text, otherProcess, act, plan = undefined) {
  const { session, target, file, live } = bound;
  return checkedTerminal({
    target,
    file,
    text,
    readOffset: () => session.reader.offset,
    expectedForeground: live.identity,
    requireForegroundAgent: true,
    hcFn,
    verifyFile: (t) => session.reader.verify(t),
    checkLive: () => boundRefusal(stream, bound, otherProcess, agent)
      ?? (isRemoteAddress(target.address) && seen.fresh && !remoteTakes(seen.fresh, agent) ? OTHER_MACHINE_REASON : null),
    seen,
    plan,
    act,
  });
}

// Why the checks acted on nothing, for both commands, from what they saw; null when the session
// file and the new read pass these.
function checkRefusal(seen, bound) {
  return checkTerminalRefusal(seen, bound);
}

async function sendPrompt({ text }, { signal, stream, hcFn, bound }) {
  if (typeof text !== "string") return refused(NO_TEXT_REASON);
  if (!text.trim()) return refused(EMPTY_TEXT_REASON);
  if (Buffer.byteLength(text, "utf8") > TEXT_BYTES) return refused(LONG_TEXT_REASON);
  // No program argument holds a NUL: `hc` would not start.
  if (text.includes("\0")) return refused(NUL_TEXT_REASON);
  const reason = boundRefusal(stream, bound, NO_PROMPT_REASON);
  if (reason) return refused(reason);
  const seen = {};
  const outcome = await checked(bound, { stream, hcFn }, seen, text, NO_PROMPT_REASON, async (address, words, condition) => {
    const last = await lastRefusal(signal, stream, bound, seen.checked.head, NO_PROMPT_REASON);
    return last ? refused(last) : sendAnswer({ address, text: words, condition, hcFn });
  });
  if (outcome.sent) return outcome.result;
  const blocked = seen.fresh?.status?.state === "blocked" ? BLOCKED_REASON : null;
  return refused(checkRefusal(seen, bound) ?? blocked ?? seen.moved ?? NO_PROMPT_REASON);
}

// The JSON object of a text of `hc`, or null.
function jsonObject(text) {
  try {
    const value = JSON.parse(String(text ?? "").trim());
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// The error kind of an answer of `hc` that failed, from the JSON object that `hc --json` writes.
function errorKind(res) {
  if (!res || res.code === 0) return null;
  for (const text of [res.stdout, res.stderr]) {
    const value = jsonObject(text);
    if (value?.error && typeof value.error === "object") return value.error.kind ?? null;
  }
  return null;
}

// The answer of a send: sendMessage of _lib/send.js, unchanged, then what the answer of `hc send`
// proves. `refused` only when it proves that nothing was typed; no text of the core goes on.
async function sendAnswer({ address, text, condition, hcFn }) {
  let answer = null;
  const result = await sendMessage({ address, text, condition, hcFn: async (args) => (answer = await hcFn(args)) });
  if (result.ok) return { result: "accepted", reason: null };
  const kind = errorKind(answer);
  // The core held the send behind text that `hc type` left in the input: it typed nothing.
  if (kind === "draft_held") return refused(DRAFT_HELD_REASON);
  if (result.unconfirmed || MAY_HAVE_TYPED.has(kind)) {
    // Only a receipt of the core (exit 0) says that the text went in; a text of an error says nothing.
    const receipt = answer?.code === 0 ? sendReceipt(jsonObject(answer.stdout)) : null;
    return { result: "unconfirmed", reason: receipt?.started === false ? NOT_STARTED_REASON : NO_RECEIPT_REASON };
  }
  return refused(CORE_REASONS.get(result.error) ?? CORE_REFUSED_SEND_REASON);
}

async function stopAgent({ signal, stream, hcFn, bound }) {
  const reason = boundRefusal(stream, bound, OTHER_PROCESS_REASON);
  if (reason) return refused(reason);
  const { target } = bound;
  const rule = { record: target.recordTitle, app: APP_OF[target.agent] };
  const seen = {};
  // The rule of stop.js on the same new read, then the key.
  const outcome = await checked(bound, { stream, hcFn }, seen, null, OTHER_PROCESS_REASON, (address) => stopTurn({
    address, ...rule, hcFn, terminal: seen.fresh,
    beforeKey: () => lastRefusal(signal, stream, bound, seen.checked.head, OTHER_PROCESS_REASON),
  }));
  if (outcome.sent) return outcome.result;
  return refused(checkRefusal(seen, bound) ?? stopRefusal(seen.fresh, rule) ?? seen.moved ?? OTHER_PROCESS_REASON);
}

// The picks of question-keys.js for `answers` of a `question.answer` ({ question_index, selected,
// custom_text }), checked against the questions of the open item: { picks } or { reason }.
function picksOf(answers, questions) {
  const picks = questions.map(() => undefined);
  for (const answer of answers) {
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) return { reason: NO_SUCH_QUESTION_REASON };
    // Never turn a typed answer into a key.
    if (answer.custom_text != null) return { reason: CUSTOM_TEXT_REASON };
    const index = answer.question_index;
    if (!Number.isSafeInteger(index) || index < 0 || index >= questions.length) return { reason: NO_SUCH_QUESTION_REASON };
    if (picks[index] !== undefined) return { reason: TWO_ANSWERS_REASON };
    const { multiSelect, options } = questions[index];
    const labels = options.map((option) => option.label);
    // Two options with one label: a label does not say which one.
    if (new Set(labels).size !== labels.length) return { reason: TERMINAL_FORM_REASON };
    const { selected } = answer;
    if (!Array.isArray(selected)) return { reason: multiSelect ? SOME_LABEL_REASON : ONE_LABEL_REASON };
    const chosen = [];
    for (const label of selected) {
      const at = typeof label === "string" ? labels.indexOf(label) : -1;
      if (at < 0) return { reason: NOT_AN_OPTION_REASON };
      if (!chosen.includes(at)) chosen.push(at);
    }
    if (multiSelect) {
      if (chosen.length < 1) return { reason: SOME_LABEL_REASON };
      picks[index] = chosen.sort((a, b) => a - b);
    } else {
      if (selected.length !== 1) return { reason: ONE_LABEL_REASON };
      picks[index] = chosen[0];
    }
  }
  if (picks.includes(undefined)) return { reason: UNANSWERED_REASON };
  return { picks };
}

// The open question of the bound session with the line ID `item`, or a refusal: the newest tool call
// of the last turn that runs is a question that waits, and the stream showed it as question.open of
// this session with no question.answered. `turn`: the ID of the turn of that call.
function openQuestion(item, bound, thread) {
  const shown = thread?.question(item) ?? null;
  if (shown?.answered) return { reason: ANSWERED_REASON };
  const { turns } = bound.session.reader.parser;
  const call = newestUnansweredToolCall(turns);
  if (!shown?.open || !call?.question || call.question.state !== "pending" || lineId(call.itemKey) !== item) {
    return { reason: NO_OPEN_QUESTION_REASON };
  }
  const turn = turns.find((each) => each.items.includes(call))?.id ?? null;
  return { call, turn };
}

// The reasons of the guard of question-keys.js (guardQuestionKeySend) that have one of their own.
const GUARD_REASONS = {
  session_unverified: FILE_CHANGED_REASON, session_changed: FILE_CHANGED_REASON, record_missing: OTHER_SESSION_REASON,
  not_blocked: NOT_BLOCKED_REASON, not_question_report: OTHER_BLOCK_REASON,
  unproven_harness: TERMINAL_FORM_REASON, unproven_form: TERMINAL_FORM_REASON,
};

// Refusals of the core before the first key (hc keys --help: no key goes out in each of them).
const CORE_KEY_REFUSALS = {
  status_mismatch: KEY_CHANGED_REASON, usage: HC_KEYS_REASON, needs_update: CORE_KEYS_REASON,
  draft_held: DRAFT_HELD_REASON, invalid_params: CORE_REFUSED_KEYS_REASON,
};

// The refusal for an answer that `deliverQuestionAnswers` did not send, when it proves that no key
// went out; else null.
function keysRefusal(outcome) {
  if (outcome.stoppedMidSequence || (outcome.sentCount ?? 0) > 0) return null;
  // No answer key went out: the guard of question-keys.js or the screen check at the start said no.
  if (outcome.screenCheckFailed) return screenRefusalReason(outcome.reason);
  if (outcome.scrollRecoveryFailed) return CORE_KEY_REFUSALS[outcome.reason] ?? SCREEN_SCROLLED_REASON;
  if (outcome.keys === undefined) return GUARD_REASONS[outcome.reason] ?? NO_OPEN_QUESTION_REASON;
  return CORE_KEY_REFUSALS[outcome.reason] ?? null;
}

// The receipt of one `hc keys` that went: exit 0 and the JSON object of terminal.keys of the core,
// { status, turn }: `status` a string or null, `turn` a whole number. Anything else proves nothing.
function keyReceipt(res) {
  if (res?.code !== 0) return false;
  const value = jsonObject(res.stdout);
  return Boolean(value) && (typeof value.status === "string" || value.status === null)
    && Number.isSafeInteger(value.turn) && value.turn >= 0;
}

// Why the terminal of a new read (readTerminal) may not take the next key of the answer, or null:
// the same process in front as when the command was read, still the agent, the same terminal
// instance and session, blocked on a question with the same key conditions. Not the core turn: the
// core counts a turn each time a report leaves `working`, and Claude Code reports `working` for a
// moment after a key of the question (seen on 2.1.337). The turn of the item in the session file
// is checked instead (streamRefusal of answerQuestion).
function terminalRefusal(fresh, { bound, condition }) {
  if (!fresh || (fresh.state && fresh.state !== "live")) return KEY_CHANGED_REASON;
  if (isRemoteAddress(bound.target.address) && roleOf(fresh) !== "coordinator") return OTHER_MACHINE_REASON;
  if (foregroundIdentity(fresh) !== bound.live.identity || foregroundAgentKind(fresh) !== bound.target.agent) {
    return OTHER_PROCESS_REASON;
  }
  const target = chatTarget(appTerminal(fresh));
  if (target.instanceKey !== bound.target.instanceKey) return OTHER_SESSION_REASON;
  if (target.status !== "blocked") return NOT_BLOCKED_REASON;
  if (target.report?.kind !== "question") return OTHER_BLOCK_REASON;
  return isDeepStrictEqual(questionKeyCondition(target), condition) ? null : KEY_CHANGED_REASON;
}

async function answerQuestion({ item, answers }, ctx, request = null) {
  const { signal, stream, hcFn, bound, sleep, now, claimFolder, log } = ctx;
  if (typeof item !== "string" || item === "") return refused(NO_ITEM_REASON);
  if (!Array.isArray(answers) || answers.length === 0) return refused(NO_ANSWERS_REASON);
  const reason = boundRefusal(stream, bound, OTHER_PROCESS_REASON);
  if (reason) return refused(reason);
  const open = openQuestion(item, bound, stream().thread);
  if (open.reason) return refused(open.reason);
  const { call, turn: callTurn } = open;
  if (answers.some((a) => a?.custom_text != null)) {
    const entry = request ?? stream().requests?.claudeQuestion?.(item);
    if (bound.target.agent !== "claude" || entry?.meta?.agent !== "claude" || !questionHook(entry.req)) return refused(CUSTOM_TEXT_REASON);
    return answerClaudeText(ctx, entry, call, callTurn, answers);
  }
  const { picks, reason: wrong } = picksOf(answers, call.question.questions);
  if (wrong) return refused(wrong);
  const { session, target, file } = bound;
  // rpiv lets key bindings of Pi and its own config (notesKey, collapseKey) take a digit before its
  // option shortcut. Pi loads them at its start from files of its own profile: not readable safely.
  if (target.agent === "pi") return refused(PI_KEYS_REASON);
  const form = { harness: target.agent, question: call.question, picks };
  const keys = questionKeysForSubmission(form);
  const screens = questionScreensBeforeKeys(form);
  if (!questionFormSupported(form) || !keys || !screens) return refused(TERMINAL_FORM_REASON);
  const seen = {};
  // The reason of the last check that stopped a key: no key went out then.
  let stoppedBy = null;
  let screenFailure = null;
  let recoveredScroll = false;
  let claim = null;

  // The checks of the session file and of the stream, directly before the claim and before each key:
  // bound session still live, file unchanged with exact read size (one remote verify when on another
  // machine), and the item is still the open question of its turn.
  const streamRefusal = async () => {
    const why = await lastRefusal(signal, stream, bound, seen.checked.head, OTHER_PROCESS_REASON, { exactSize: true });
    if (why) return why;
    const again = openQuestion(item, bound, stream().thread);
    if (again.reason) return again.reason;
    return again.call === call && again.turn === callTurn ? null : NO_OPEN_QUESTION_REASON;
  };

  const outcome = await checked(bound, { stream, hcFn }, seen, null, OTHER_PROCESS_REASON, async (address, _text, condition) => {
    const last = await streamRefusal();
    if (last) return refused(last);
    // One answer per question for every stream of this user, before the first key.
    const taken = claimQuestion(
      { instanceKey: target.instanceKey, session: [target.recordTitle, file.path, file.fileId], item },
      { folder: claimFolder },
    );
    if (taken.reason) return refused(taken.reason === "taken" ? ANSWER_SENT_REASON : CLAIM_REASON);
    claim = taken.claim;
    const fresh = chatTarget(appTerminal(seen.fresh));
    let index = 0;
    // Checks terminal, claim, and stream right before sending the single ctrl+end scroll-recovery key.
    const guardScrollKey = async () => {
      if (recoveredScroll) return SCREEN_SCROLLED_REASON;
      const why = terminalRefusal(await readTerminal(hcFn, address), { bound, condition });
      if (why) return why;
      if (!claim.held()) return ANSWER_SENT_REASON;
      const last = await streamRefusal();
      if (last) return last;
      return claim.held() ? null : ANSWER_SENT_REASON;
    };
    const scrollHcFn = async (args) => {
      if (args[0] !== "keys" || args.at(-1) !== QUESTION_SCROLL_BOTTOM_KEY) {
        return { code: 6, stdout: "", stderr: "" };
      }
      const why = await guardScrollKey();
      if (why) {
        stoppedBy = why;
        return { code: 10, stdout: "", stderr: "" };
      }
      recoveredScroll = true;
      const res = await hcFn(args);
      return res?.code === 0 && !keyReceipt(res) ? { code: 1, stdout: "", stderr: "" } : res;
    };
    // Before each key: a new read of the terminal, the screen of that step, then the last checks.
    const beforeKey = async (key) => {
      if (key !== keys[index]) {
        screenFailure = { code: "screen_unrecognized", keyIndex: index, stepKind: screens[index]?.kind, recovered: recoveredScroll };
        return SCREEN_REASON;
      }
      const why = terminalRefusal(await readTerminal(hcFn, address), { bound, condition });
      if (why) return why;
      const step = screens[index];
      let verdict = null;
      for (let attempt = 0; attempt < SCREEN_TRIES; attempt += 1) {
        if (attempt > 0) await sleep(SCREEN_RETRY_MS);
        const screenRead = await readQuestionScreen({ address, hcFn });
        verdict = verifyQuestionScreenRead({ ...form, screenRead, step });
        if (verdict.ok) break;
        if (verdict.reason === "screen_scrolled" && index === 0 && !recoveredScroll && target.agent === "claude") {
          break;
        }
      }
      if (!verdict?.ok && verdict?.reason === "screen_scrolled" && index === 0 && !recoveredScroll && target.agent === "claude") {
        // Recover once from a scrolled-up fullscreen viewport when every dialog row is in place.
        const scrollWhy = await guardScrollKey();
        if (scrollWhy) return scrollWhy;
        recoveredScroll = true;
        const scrollRes = await sendQuestionScrollBottomKey({
          address,
          condition,
          hcFn: async (args) => {
            const res = await hcFn(args);
            return res?.code === 0 && !keyReceipt(res) ? { code: 1, stdout: "", stderr: "" } : res;
          },
        });
        if (!scrollRes.ok) {
          const coreWhy = CORE_KEY_REFUSALS[scrollRes.reason];
          if (coreWhy) return coreWhy;
          screenFailure = { code: "screen_scrolled", keyIndex: index, stepKind: step?.kind, recovered: true };
          return SCREEN_SCROLLED_REASON;
        }
        const afterWhy = terminalRefusal(await readTerminal(hcFn, address), { bound, condition });
        if (afterWhy) return afterWhy;
        verdict = null;
        for (let attempt = 0; attempt < SCREEN_TRIES; attempt += 1) {
          if (attempt > 0) await sleep(SCREEN_RETRY_MS);
          const screenRead = await readQuestionScreen({ address, hcFn });
          verdict = verifyQuestionScreenRead({ ...form, screenRead, step });
          if (verdict.ok) break;
        }
      }
      if (!verdict?.ok) {
        const code = safeScreenCode(verdict?.reason);
        screenFailure = { code, keyIndex: index, stepKind: step?.kind, recovered: recoveredScroll };
        return screenRefusalReason(code);
      }
      // Another answer took the claim over (after a long pause of this one): it sends the keys.
      if (!claim.held()) return ANSWER_SENT_REASON;
      const last = await streamRefusal();
      if (last) return last;
      // The remote verify of streamRefusal waits for one `hc exec`: another answer can take the
      // claim over in that time.
      return claim.held() ? null : ANSWER_SENT_REASON;
    };
    const result = await deliverQuestionAnswers({
      boundAddress: address,
      expectedInstanceKey: target.instanceKey,
      expectedSession: file,
      cardItemKey: call.itemKey,
      cardCallId: call.id ?? null,
      picks,
      readFresh: async () => ({ target: fresh, verifiedSession: seen.checked, turns: session.reader.parser.turns }),
      sleepFn: sleep,
      stepDelayMs: KEY_STEP_MS,
      scrollRetryDelayMs: SCREEN_RETRY_MS,
      scrollHcFn,
      hcFn: async (args) => {
        if (args[0] !== "keys") return hcFn(args);
        // The core checks its conditions again as the key goes out.
        stoppedBy = await beforeKey(args.at(-1));
        if (stoppedBy) return { code: 10, stdout: "", stderr: "" };
        index += 1;
        const res = await hcFn(args);
        // Exit 0 without the receipt of the core: the key may have gone; the answer stops here.
        return res?.code === 0 && !keyReceipt(res) ? { code: 1, stdout: "", stderr: "" } : res;
      },
    });
    return { delivered: result, condition };
  }, (target) => questionKeyCondition(target));
  if (!outcome.sent) {
    const status = seen.fresh?.status;
    let blocked = OTHER_PROCESS_REASON;
    if (status?.state !== "blocked") blocked = NOT_BLOCKED_REASON;
    else if (status.kind !== "question") blocked = OTHER_BLOCK_REASON;
    return refused(checkRefusal(seen, bound) ?? seen.moved ?? (seen.fresh ? blocked : OTHER_PROCESS_REASON));
  }
  const { result } = outcome;
  if (!result.delivered) return result;
  const delivered = result.delivered;
  if (!delivered.sent) {
    if (!screenFailure) {
      if (delivered.screenCheckFailed) {
        screenFailure = {
          code: safeScreenCode(delivered.reason),
          keyIndex: 0,
          stepKind: screens[0]?.kind,
          recovered: Boolean(delivered.scrollAttempted || recoveredScroll),
        };
      } else if (delivered.scrollRecoveryFailed && !CORE_KEY_REFUSALS[delivered.reason]) {
        screenFailure = {
          code: "screen_scrolled",
          keyIndex: 0,
          stepKind: screens[0]?.kind,
          recovered: true,
        };
      } else if ((delivered.sentCount ?? 0) > 0 && isScreenReasonCode(delivered.reason)) {
        const failedStep = delivered.failedStep ?? 0;
        screenFailure = {
          code: safeScreenCode(delivered.reason),
          keyIndex: failedStep,
          stepKind: screens[failedStep]?.kind,
          recovered: Boolean(recoveredScroll),
        };
      }
    }
    if (screenFailure) {
      logScreenFailure(log, { address: target.address, ...screenFailure });
    }
    const why = stoppedBy && (delivered.sentCount ?? 0) === 0 ? stoppedBy : keysRefusal(delivered);
    if (why) {
      // No answer key went out: a later answer may try again.
      claim?.release();
      return refused(why, screenFailure?.code ?? null);
    }
    return {
      result: "unconfirmed",
      reason: (delivered.sentCount ?? 0) > 0 ? PARTWAY_REASON : NO_RECEIPT_REASON,
      ...(screenFailure?.code ? { reason_code: screenFailure.code } : {}),
    };
  }
  return waitForAnswer(ctx, item, callTurn);
}

async function answerClaudeText(ctx, entry, call, callTurn, input) {
  const { bound, stream, claimFolder } = ctx;
  const { target, file } = bound;
  const { req, meta: { item } } = entry;
  const { answers, reason } = hookAnswersOf(input, req.questions);
  if (reason) return refused(reason);
  const receipt = { session: target.recordTitle, answers };
  let claim, finish;
  const openRefusal = () => {
    const current = stream().requests.open(req.id);
    if (current?.req !== req || openQuestion(item, bound, stream().thread).call !== call) return NO_OPEN_QUESTION_REASON;
    if (!(current.meta.leaseMs > performance.now())) return "the request has expired";
    // Keys and text contend for one claim, after the last asynchronous check.
    const taken = claimQuestion(
      { instanceKey: target.instanceKey, session: [target.recordTitle, file.path, file.fileId], item },
      { folder: claimFolder },
    );
    if (taken.reason) return taken.reason === "taken" ? ANSWER_SENT_REASON : CLAIM_REASON;
    claim = taken.claim;
    finish = expectClaudeReceipt(call.question);
    return null;
  };
  let result;
  try {
    result = await answerHook(ctx, {
      agent: "claude", kind: "question", otherKind: OTHER_BLOCK_REASON, openRefusal,
      input: { id: req.id, decision: "accept", answers, claudeCall: call.id },
    });
  } finally {
    finish?.(result?.result === "accepted" ? receipt : null);
  }
  if (result.result !== "accepted") {
    if (result.result === "refused") claim?.release();
    return result;
  }
  return waitForAnswer(ctx, item, callTurn, () => matchesClaudeResult(call.question, receipt));
}

async function waitForAnswer({ signal, stream, bound, sleep, now, answerWaitMs }, item, callTurn, proof = null) {
  const { session, file } = bound;
  // Accepted only when the bound session (the same one, after the same session.ready, from the
  // same file) shows the answer of the agent to this item in its turn, written by the thread at the
  // deadline or before it (a late timer does not count a later answer).
  const deadline = now() + answerWaitMs;
  for (;;) {
    if (signal.aborted) return { result: "unconfirmed", reason: ENDING_REASON };
    const { session: current, thread } = stream();
    if (current !== session || !session.live || session.ready !== bound.ready || !sameFile(session.reader.file, file)) {
      return { result: "unconfirmed", reason: SESSION_RESET_REASON };
    }
    const shown = thread?.question(item);
    if (shown?.answered && shown.turn === callTurn) {
      const inTime = Number.isFinite(shown.answeredAt) && shown.answeredAt <= deadline;
      if (proof && !proof()) return { result: "unconfirmed", reason: NOT_APPLIED_REASON };
      return shown.answered.state === "answered" && inTime
        ? { result: "accepted", reason: null }
        : { result: "unconfirmed", reason: NO_ANSWER_SHOWN_REASON };
    }
    const left = deadline - now();
    if (left <= 0) return { result: "unconfirmed", reason: NO_ANSWER_SHOWN_REASON };
    await sleep(Math.min(100, left));
  }
}

async function respondRequest(command, ctx) {
  const { stream, bound } = ctx;
  if (Buffer.byteLength(JSON.stringify(command), "utf8") > REQUEST_COMMAND_BYTES) return refused("too long");
  if (command.v !== undefined && command.v !== 1) return refused("unsupported request version");
  if (command.message !== undefined && command.message !== null) return refused("permission message is not supported");
  const requestId = command.request_id;
  if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) return refused("no request_id");
  const reason = boundRefusal(stream, bound, OTHER_PROCESS_REASON, respondAgent(stream, requestId));
  if (reason) return refused(reason);
  const boundSession = bound.session.id ?? lineId(bound.target.recordTitle);
  if (typeof command.session !== "string" || command.session !== boundSession) return refused("wrong session");
  const entry = stream().requests?.open?.(requestId) ?? null;
  if (!entry?.req) return refused("the request is not open");
  const { req, meta } = entry;
  if (req.kind === "auth" || req.method === "terminal") return refused("this request must be answered in the terminal");
  if (req.session !== boundSession || req.status !== "pending") return refused("the request is not open");
  if (questionHook(req) && bound.target.agent === "pi") return respondPiQuestion(command, entry, ctx);
  if (req.kind === "question" && (req.method === "keys" || (questionHook(req) && meta.agent === "claude"))) {
    if (command.decision !== "accept") return refused("unsupported decision");
    if (typeof meta?.item !== "string" || !meta.item) return refused(NO_OPEN_QUESTION_REASON);
    return answerQuestion({ item: meta.item, answers: command.answers }, ctx, entry);
  }
  if (req.kind !== "permission" || req.method !== "hook") return refused("this request must be answered in the terminal");
  const { decision, answers } = command;
  if (decision !== "accept" && decision !== "decline") return refused("unsupported decision");
  if (answers !== undefined && answers !== null && !(Array.isArray(answers) && answers.length === 0)) {
    return refused("permission requests do not take answers");
  }
  const openHookRefusal = () => {
    const cur = stream().requests?.open?.(requestId) ?? null;
    if (!cur?.req || cur.req.kind !== "permission" || cur.req.method !== "hook"
      || cur.req.status !== "pending" || cur.req.session !== boundSession) return "the request is not open";
    const expMs = typeof cur.req.expires_at === "string" ? Date.parse(cur.req.expires_at) : NaN;
    const hostNowMs = Number.isFinite(cur.meta?.hostNowMs) && Number.isFinite(cur.meta?.replyAtMs)
      ? cur.meta.hostNowMs + Math.max(0, performance.now() - cur.meta.replyAtMs)
      : Date.now();
    return Number.isFinite(expMs) && expMs > hostNowMs ? null : "the request has expired";
  };
  const openWhy = openHookRefusal();
  if (openWhy) return refused(openWhy);
  return answerHook(ctx, {
    agent: "claude", kind: "permission", otherKind: "the agent waits for something other than a permission",
    openRefusal: openHookRefusal, input: { id: requestId, decision },
  });
}

// A Pi question `hook` request: the answers are checked against the questions of its line, then the checks of a
// permission run with `blocked` kind `question`. Never a key (contract B3, P7).
async function respondPiQuestion(command, entry, ctx) {
  const { stream, bound } = ctx;
  if (command.decision !== "accept") return refused("unsupported decision");
  const { answers, reason } = hookAnswersOf(command.answers, entry.req.questions);
  if (reason) return refused(reason);
  // The same line is still open, the lease of its record (piLeaseMs of requests.mjs, on this clock) has not
  // passed, and its call is still the open question of the session.
  const openRefusal = () => {
    const cur = stream().requests?.open?.(entry.req.id) ?? null;
    if (cur?.req !== entry.req) return "the request is not open";
    if (!(cur.meta?.leaseMs > performance.now())) return "the request has expired";
    return openQuestion(cur.meta.item, bound, stream().thread).reason ?? null;
  };
  const why = openRefusal();
  if (why) return refused(why);
  return answerHook(ctx, {
    agent: "pi", kind: "question", otherKind: OTHER_BLOCK_REASON, openRefusal,
    input: { id: entry.req.id, decision: "accept", answers },
  });
}

// The last checks of a `hook` request, then one run of the fixed helper (answerPermissionSpool): the session file,
// a new `hc get` (the same terminal instance, process and session, `blocked` with `kind`), the bound session and
// `openRefusal` directly before the helper. `otherKind`: the reason for another kind of block.
async function answerHook({ signal, stream, hcFn, execFn, bound }, { agent, kind, otherKind, openRefusal, input }) {
  const seen = {};
  const outcome = await checked(bound, { stream, hcFn, agent }, seen, null, OTHER_PROCESS_REASON, async (address) => {
    const last = await lastRefusal(signal, stream, bound, seen.checked.head, OTHER_PROCESS_REASON, { agent, exactSize: Boolean(input.claudeCall) });
    if (last) return refused(last);
    const stillOpen = openRefusal();
    if (stillOpen) return refused(stillOpen);
    const { machine, bare } = splitAddress(address);
    return answerPermissionSpool({ ...input, machine, session: bound.target.recordTitle, terminal: bare, execFn });
  }, (t) => (t.agent === agent && t.status === "blocked" && t.report?.kind === kind ? true : null));
  if (outcome.sent) return outcome.result;
  const st = seen.fresh?.status;
  const blocked = st?.state !== "blocked" ? NOT_BLOCKED_REASON : (st.kind !== kind ? otherKind : OTHER_PROCESS_REASON);
  return refused(checkRefusal(seen, bound) ?? seen.moved ?? (seen.fresh ? blocked : OTHER_PROCESS_REASON));
}
