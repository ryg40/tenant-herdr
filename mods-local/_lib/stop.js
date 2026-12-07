// The stop of an agent's turn, shared in _lib (the chat bridge uses it): one new read of the
// terminal, then `hc interrupt` only while the agent works in the session of the chat.
// `hc interrupt` has no condition option, so the check and the key are two steps: a change of the
// state between them is not caught (the owner accepted this small race for release 1).
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.
import { chatAgentKind } from "./chat-agent.js";

const RECORD = "desktop-chat";
// The words of `hc interrupt --json` (herdr-core InterruptResult.outcome).
export const STOP_OUTCOMES = ["stopped", "still_working", "exited", "unknown"];
// The error kinds of `hc interrupt` (herdr-core api.rs, terminal.interrupt) that the core gives only
// before the key, for a terminal on this machine. Not "unavailable": the core also gives it after
// the key, when the save of its registry fails or takes too long.
const NO_KEY = new Set(["not_found", "machine_unknown", "finished", "draft_held", "invalid_params"]);

export const TERMINAL_UNREAD_REASON = "the terminal cannot be read";
export const TERMINAL_ENDED_REASON = "the terminal has ended";
export const OTHER_SESSION_REASON = "the record names another session";
export const NOT_WORKING_REASON = "the agent is not working";
export const CORE_REFUSED_STOP_REASON = "the core refused the stop";
export const NO_RECEIPT_REASON = "the core gave no receipt";

const word = (value) => typeof value === "string" && value.length > 0 && !/[\r\n]/.test(value);

function jsonObject(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The terminal at `address` now, as `hc get --json` gives it (`status` is the report object), or
 * null when the read fails or gives another terminal. `hcFn(args)` gives { code, stdout, stderr }.
 */
export async function readTerminal(hcFn, address) {
  try {
    const res = await hcFn(["get", "--json", address]);
    const terminal = res?.code === 0 ? jsonObject(res.stdout) : null;
    return terminal && terminal.address === address ? terminal : null;
  } catch {
    return null;
  }
}

/**
 * Why no stop key may go to `terminal` (of readTerminal) now, or null: it must be live, its
 * desktop-chat record must name `record` for `app`, and the agent must report `working` with an
 * app of the same kind (Pi can report `pi-bolt`, for example, and its record says `pi`).
 */
export function stopRefusal(terminal, { record, app }) {
  if (!terminal || (terminal.state && terminal.state !== "live")) return TERMINAL_ENDED_REASON;
  const named = terminal.records?.[RECORD];
  if (!named || named.app !== app || named.title !== record) return OTHER_SESSION_REASON;
  const report = terminal.status && typeof terminal.status === "object" ? terminal.status : terminal.report;
  if (report?.state !== "working" || !chatAgentKind(app) || chatAgentKind(report.app) !== chatAgentKind(app)) {
    return NOT_WORKING_REASON;
  }
  return null;
}

// The receipt of a stop (herdr-core InterruptResult): a known outcome, the key that went out, and
// no error. Its outcome, or null.
function stopReceipt(answer) {
  if (!answer || "error" in answer || !word(answer.key) || !STOP_OUTCOMES.includes(answer.outcome)) return null;
  return answer.outcome;
}

/**
 * Presses the stop key of the agent at `address` only while a new read shows it `working` with its
 * desktop-chat record named `record` (the session ID) for `app` (`claude-code` or `pi`).
 * - hcFn(args): runs `hc`, { code, stdout, stderr }.
 * - terminal: a new read of `address` that the caller made with readTerminal and checked (for
 *   example its terminal instance); without it stopTurn reads the terminal itself.
 * - beforeKey(): called right before `hc interrupt` (may return a promise); a text from it is the
 *   reason of a refusal, and no key goes (for example: the caller ends).
 * Returns { result, reason }:
 * - "refused" with the reason: no key went out.
 * - "accepted" with the word of `hc interrupt` (STOP_OUTCOMES): the core's receipt names the key.
 * - "unconfirmed" (NO_RECEIPT_REASON): the key can have gone out.
 */
export async function stopTurn({ address, record, app, hcFn, terminal = null, beforeKey = () => null }) {
  if (!word(address) || !word(record) || !word(app)) return { result: "refused", reason: OTHER_SESSION_REASON };
  const now = terminal ?? await readTerminal(hcFn, address);
  if (!now || now.address !== address) return { result: "refused", reason: TERMINAL_UNREAD_REASON };
  const refusal = stopRefusal(now, { record, app }) ?? await beforeKey();
  if (refusal) return { result: "refused", reason: refusal };
  let res;
  try {
    res = await hcFn(["interrupt", "--json", address]);
  } catch {
    return { result: "unconfirmed", reason: NO_RECEIPT_REASON };
  }
  const answer = jsonObject(res?.stdout);
  const outcome = res?.code === 0 ? stopReceipt(answer) : null;
  if (outcome) return { result: "accepted", reason: outcome };
  const error = (answer ?? jsonObject(res?.stderr))?.error;
  // On another machine an error can come after the key went out (see send.js, LOCAL_NOT_TYPED).
  if (res?.code !== 0 && NO_KEY.has(error?.kind) && !address.includes("/")) {
    return { result: "refused", reason: CORE_REFUSED_STOP_REASON };
  }
  return { result: "unconfirmed", reason: NO_RECEIPT_REASON };
}
