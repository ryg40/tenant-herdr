// Pure send helper, shared in _lib (chat-pane uses it): sends one message to one terminal via hc().
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.

export const DELIVERY_UNCONFIRMED_LINE =
  "Delivery is not confirmed. Look at the terminal before you send again.";
export const AGENT_CHANGED_LINE = "The agent's state changed before the message went in. Message not sent.";
export const HC_UPDATE_LINE =
  "Guarded send needs a current tenant-herdr-core. Otherwise send in the terminal. Message not sent.";
export const CORE_UPDATE_LINE = "The core cannot check the chat's send conditions yet. Message not sent.";

// The states that `hc send --if` takes. Each send also names the app and, when the agent reports
// one, its desktop-chat record: the core checks them all one time, as typing starts.
const STATES = ["idle", "working", "done"];
const RECORD = "desktop-chat";
// `hc send` exits: 2 is a usage error before any request (an hc without the conditions), 10 a
// condition that failed as typing started, and 12 a draft held in the terminal input. None types anything.
const USAGE_EXIT = 2;
const STATUS_MISMATCH_EXIT = 10;
const DRAFT_HELD_EXIT = 12;
// The error kinds of `hc send` that come before any typing (herdr-core C2a contract).
const NOT_TYPED = new Set([
  "not_found", "machine_unknown", "invalid_params", "needs_target", "config", "blocked", "finished", "draft_held",
]);
// Two kinds come before typing only on this machine. On a send to another machine they also
// come after the call went out (herdr-core remote.rs): the line dropped, or the wait for the
// reply ended, and the text may be in. The core's hint says what to check.
const LOCAL_NOT_TYPED = new Set(["unavailable", "cancelled"]);
// The detail of a receipt with `started: false`: the text went in, but the agent did not report working.
export const NOT_STARTED_DETAIL = "The core typed it, but the agent did not start working within a few seconds.";

function firstLine(text) {
  const clean = String(text ?? "").trim();
  if (!clean) return "";
  return clean.split(/\r?\n/)[0].trim();
}

function tryParseJson(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// The receipt of a send (herdr-core SendResult, what `hc send --json` prints on stdout): the turn
// when the text went in, the status word then or null, and whether the agent started working
// (null: it reports no status). Any other object is no receipt.
export function sendReceipt(parsed) {
  if (!parsed || "error" in parsed) return null;
  if (!Number.isSafeInteger(parsed.turn) || parsed.turn < 0) return null;
  if (parsed.status !== null && typeof parsed.status !== "string") return null;
  if (parsed.started !== null && typeof parsed.started !== "boolean") return null;
  return parsed;
}

const word = (value) => typeof value === "string" && value.length > 0 && !/[\r\n]/.test(value);

/**
 * The options of `hc send` for `condition` { state, app, record? }, or null when it is not one
 * that the core checks: state idle, working or done; app the agent's reported app; record the
 * title of its desktop-chat record (the session ID), when it reports one.
 */
export function conditionArgs(condition) {
  const { state, app, record = null } = condition ?? {};
  if (!STATES.includes(state) || !word(app) || (record !== null && !word(record))) return null;
  return ["--if", state, "--if-app", app, ...(record !== null ? ["--if-record", `${RECORD}=${record}`] : [])];
}

/**
 * Send exact `text` to `address` one time with `hcFn(["send", "--json", <conditions>, "--", address, text])`.
 * The core types only while every condition still holds as typing starts (conditionArgs). A
 * missing or unknown condition sends nothing: there is no send without one.
 * Empty/whitespace-only text sends nothing and returns { ok: false, skipped: true }.
 * On confirmed success (exit 0 AND the core's send receipt on stdout, with `started` not false)
 * returns { ok: true, skipped: false, unconfirmed: false, turn }.
 * A receipt with `started: false` (typed, not seen working) and any other reply with exit 0
 * are unconfirmed; the receipt adds `typed: true` (the text went in).
 * A refusal before any typing returns { ok: false, skipped: false, unconfirmed: false, error, detail? }:
 * a condition that failed (exit 10), a draft held in the terminal (exit 12 / draft_held), an hc
 * without the conditions (exit 2), a core without them (needs_update), the other error kinds that
 * come before typing (NOT_TYPED), and for a target on this machine LOCAL_NOT_TYPED. For a target
 * on another machine those two are unconfirmed, with the core's hint in the detail.
 * Every other result is unconfirmed and returns
 *   { ok: false, skipped: false, unconfirmed: true, error: DELIVERY_UNCONFIRMED_LINE, detail: "<first line>" }.
 */
export async function sendMessage({ address, text, hcFn, condition = null }) {
  if (typeof address !== "string" || !address.trim()) {
    return { ok: false, skipped: false, unconfirmed: false, error: "No target terminal." };
  }
  const rawText = typeof text === "string" ? text : "";
  if (!rawText.trim()) {
    return { ok: false, skipped: true, unconfirmed: false };
  }
  const options = conditionArgs(condition);
  if (!options) {
    return { ok: false, skipped: false, unconfirmed: false, error: "No send condition. Message not sent." };
  }
  try {
    const res = await hcFn(["send", "--json", ...options, "--", address.trim(), rawText]);
    if (!res || typeof res !== "object") {
      return { ok: false, skipped: false, unconfirmed: true, error: DELIVERY_UNCONFIRMED_LINE, detail: "" };
    }
    const stdout = String(res.stdout ?? "");
    const stderr = String(res.stderr ?? "");
    const parsedOut = tryParseJson(stdout);
    const parsed = parsedOut || tryParseJson(stderr);
    const error = parsed?.error && typeof parsed.error === "object" ? parsed.error : null;
    const detail = firstLine(error?.message ?? error?.kind ?? parsed?.error) || firstLine(stderr) || firstLine(stdout);

    if (res.code === 0) {
      const receipt = sendReceipt(parsedOut);
      if (receipt && receipt.started !== false) {
        return { ok: true, skipped: false, unconfirmed: false, turn: receipt.turn };
      }
      if (receipt) {
        return { ok: false, skipped: false, unconfirmed: true, typed: true, error: DELIVERY_UNCONFIRMED_LINE, detail: NOT_STARTED_DETAIL };
      }
      return {
        ok: false,
        skipped: false,
        unconfirmed: true,
        error: DELIVERY_UNCONFIRMED_LINE,
        detail: detail || "Unexpected send output.",
      };
    }

    const refused = (line, more = detail) => ({ ok: false, skipped: false, unconfirmed: false, error: line, detail: more });
    if (res.code === STATUS_MISMATCH_EXIT || error?.kind === "status_mismatch") return refused(AGENT_CHANGED_LINE);
    if (res.code === DRAFT_HELD_EXIT || error?.kind === "draft_held") {
      return refused(detail || "A draft is held in the terminal. Clear it before sending again.");
    }
    if (res.code === USAGE_EXIT || error?.kind === "usage") return refused(HC_UPDATE_LINE);
    if (error?.kind === "needs_update") return refused(CORE_UPDATE_LINE, firstLine(error.hint) || detail);
    if (NOT_TYPED.has(error?.kind)) return refused(detail || "Send refused by core.");
    if (LOCAL_NOT_TYPED.has(error?.kind)) {
      // The address of a terminal on another machine starts with that machine's name.
      if (!address.trim().includes("/")) return refused(detail || "Send refused by core.");
      const told = [firstLine(error.message), firstLine(error.hint)].filter(Boolean).join("; ");
      return { ok: false, skipped: false, unconfirmed: true, error: DELIVERY_UNCONFIRMED_LINE, detail: told || detail };
    }
    return {
      ok: false,
      skipped: false,
      unconfirmed: true,
      error: DELIVERY_UNCONFIRMED_LINE,
      detail,
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      unconfirmed: true,
      error: DELIVERY_UNCONFIRMED_LINE,
      detail: firstLine(err?.message ?? err),
    };
  }
}
