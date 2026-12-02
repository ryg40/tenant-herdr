// The commands of the mode `stream` that act on the terminal: `prompt.send` and `turn.stop`. A send
// keeps the rules of the chat view (deliverChecked of _lib/deliver.js, sendMessage of _lib/send.js),
// and a stop passes the same checks of deliverChecked, then the rule of _lib/stop.js.
// `hello.can_send` only says that the stream is eligible: each command reads the terminal again.
import { APP_OF } from "../../_lib/chat-target.js";
import { AGENT_CHANGED_LINE, CORE_UPDATE_LINE, HC_UPDATE_LINE, sendMessage, sendReceipt } from "../../_lib/send.js";
import { NO_RECEIPT_REASON, OTHER_SESSION_REASON, stopRefusal, stopTurn } from "../../_lib/stop.js";
import {
  FILE_CHANGED_REASON, FILE_UNREAD_REASON, OTHER_PROCESS_REASON, checkTerminalRefusal, checkedTerminal,
} from "../target.js";
import { ENDING_REASON } from "./commands.mjs";

export { FILE_CHANGED_REASON, FILE_UNREAD_REASON, OTHER_PROCESS_REASON };

// The longest text of `prompt.send`, in UTF-8 bytes.
export const TEXT_BYTES = 60_000;

export const NO_TEXT_REASON = "no text";
export const EMPTY_TEXT_REASON = "empty text";
export const LONG_TEXT_REASON = "text too long";
export const NUL_TEXT_REASON = "text with a NUL character";
export const READ_ONLY_REASON = "the stream is read-only";
export const LATE_REASON = "the command came before this session was ready";
export const NOT_READY_REASON = "the session is not ready";
export const BLOCKED_REASON = "the agent is blocked";
export const NO_PROMPT_REASON = "the agent takes no prompt now";
export const DRAFT_HELD_REASON = "the agent's input holds a draft";
export const NOT_STARTED_REASON = "the agent did not start working";
export const CORE_REFUSED_SEND_REASON = "the core refused the send";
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

const refused = (reason) => ({ result: "refused", reason });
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
 * - stream(): the stream now, { canSend, session, live }. `canSend` is `can_send` of the last `hello`. `session`
 *   is the session of the stream, or null: { live, ready, target, reader }, `live` after its
 *   snapshot, `ready` the count of its session.ready lines (one more after its file starts again or
 *   is replaced), `target` the chat target of its terminal that its reads keep (target.js),
 *   `reader.file` the session file of the reads before ({ path, fileId }), `reader.offset` the
 *   bytes of it that they took, `reader.verify(target)` the verify-only read of the session reader,
 *   `reader.onDisk(file, head)` the check of that file on disk. `live` is what runs in the terminal
 *   as the stream saw it last (liveTerminal of terminals.mjs), apart from the session.
 * - hcFn(args): runs `hc`, { code, stdout, stderr }.
 */
export function streamHandlers({ stream, hcFn }) {
  return {
    "prompt.send": (command, signal, bound) => sendPrompt(command, { signal, stream, hcFn, bound }),
    "turn.stop": (command, signal, bound) => stopAgent({ signal, stream, hcFn, bound }),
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
// `otherProcess` is the reason of the command for another process in front.
function boundRefusal(stream, bound, otherProcess) {
  const { canSend, session, live } = stream();
  if (!canSend) return READ_ONLY_REASON;
  if (!bound || session !== bound.session) return LATE_REASON;
  if (!session.live) return NOT_READY_REASON;
  if (session.ready !== bound.ready || !sameFile(session.reader.file, bound.file)) return FILE_CHANGED_REASON;
  if (!agentInFront(bound) || live?.generation !== bound.live.generation) return otherProcess;
  // The same process with another record or report: another session, or none.
  if (live.target.instanceKey !== bound.target.instanceKey) return OTHER_SESSION_REASON;
  return null;
}

// The last check, directly before the text or the key goes: the end of the bridge, the bound
// session with the newest terminal that the stream saw, and its file on disk with the start that
// the verify-only read proved (`head`).
function lastRefusal(signal, stream, bound, head, otherProcess) {
  if (signal.aborted) return ENDING_REASON;
  return boundRefusal(stream, bound, otherProcess)
    ?? (bound.session.reader.onDisk(bound.file, head) ? null : FILE_CHANGED_REASON);
}

// Runs `act(address, text, plan)` after the checks of a send (deliverChecked): the verify-only read of
// the bound session file, then one new read of the terminal (`hc get`), whose target must be the bound
// one (the same terminal instance, foreground process and session), with the same process in front
// as the stream showed when the line was read (its PID, name and command line), and that process
// shows itself as the agent, while the stream still shows the bound session. `seen` gets what the
// checks saw.
function checked(bound, { stream, hcFn }, seen, text, otherProcess, act) {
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
    checkLive: () => boundRefusal(stream, bound, otherProcess),
    seen,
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
  const outcome = await checked(bound, { stream, hcFn }, seen, text, NO_PROMPT_REASON, (address, words, condition) => {
    const last = lastRefusal(signal, stream, bound, seen.checked.head, NO_PROMPT_REASON);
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
