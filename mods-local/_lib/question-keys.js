// Guarded question-answer key sender, shared in _lib beside send.js.
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.
//
// Every `hc keys` call carries core-side conditions (--if-blocked question --if-app <app>
// [--if-record desktop-chat=<title>]) checked atomically by herdr-core as each key goes out,
// behind the mod's fresh terminal and transcript guard. Multi-question and multi-select cards
// also verify the live terminal screen (`hc read --json --lines 0 -- <terminal>`) before key 0
// and at question/Review transitions, failing closed whenever the dialog is not proven to be at
// its expected step. Multi-key sequences send one key per `hc keys` call and stop immediately on
// the first refusal or state/screen mismatch (never Esc, no retry).
// Only harnesses and forms proven by real sandbox probes can send keys; only keys in the hard
// allowlist (digits 1..9, tab, up, enter) are ever emitted.
import { APP_OF } from "./chat-target.js";
import { newestUnansweredToolCall } from "./transcript.js";
import {
  SCREEN_CHECKED_BOX_LINE,
  SCREEN_CURSOR_MOVED_LINE,
  SCREEN_OTHER_MODIFIED_LINE,
  SCREEN_PAST_START_LINE,
  SCREEN_REASON_CODES,
  SCREEN_REVIEW_ACTIVE_LINE,
  SCREEN_SCROLLED_LINE,
  SCREEN_TRANSCRIPT_OPEN_LINE,
  SCREEN_UNREADABLE_LINE,
  SCREEN_UNRECOGNIZED_LINE,
  isScreenReasonCode,
  parseQuestionScreenRead,
  questionScreenReadArgs,
  readQuestionScreen,
  verifyClaudeQuestionScreen,
  verifyPiQuestionScreen,
  verifyQuestionScreenAtStart,
  verifyQuestionScreenRead,
  verifyQuestionScreenStep,
} from "./question-screen.js";

export {
  SCREEN_CHECKED_BOX_LINE,
  SCREEN_CURSOR_MOVED_LINE,
  SCREEN_OTHER_MODIFIED_LINE,
  SCREEN_PAST_START_LINE,
  SCREEN_REASON_CODES,
  SCREEN_REVIEW_ACTIVE_LINE,
  SCREEN_SCROLLED_LINE,
  SCREEN_TRANSCRIPT_OPEN_LINE,
  SCREEN_UNREADABLE_LINE,
  SCREEN_UNRECOGNIZED_LINE,
  isScreenReasonCode,
  parseQuestionScreenRead,
  questionScreenReadArgs,
  readQuestionScreen,
  verifyClaudeQuestionScreen,
  verifyPiQuestionScreen,
  verifyQuestionScreenAtStart,
  verifyQuestionScreenRead,
  verifyQuestionScreenStep,
};

// Proven in real sandbox probes (2026-11-30; the same key sequences on Claude Code 2.1.339, 2026-12-07):
// - claude (Claude Code v2.1.333 AskUserQuestion):
//   * 1 single-select question: [digit]
//   * 1 multi-select question: [...sortedDigits, "tab", "enter"]
//   * 2+ questions (single/multi mix): per question [digit] or [...sortedDigits, "tab"], then "enter"
// - pi (Pi-Bolt 1.7.0 + @juicesharp/rpiv-ask-user-question 2.16.0):
//   * 1 single-select question: [digit]
//   * 1 multi-select question: [...sortedDigits, "up", "enter"]
//   * 2+ questions (single/multi mix): per question [digit] or [...sortedDigits, "tab"], then "enter"
// Unproven harnesses (such as agy) and unproven forms (>9 options, 0 options, free text) stay read-only.
export const PROVEN_QUESTION_HARNESSES = Object.freeze(["pi", "claude"]);
const PROVEN_SET = new Set(PROVEN_QUESTION_HARNESSES);

// Hard allowlist of keys this sender may ever pass to `hc keys`: digits 1..9 plus only the keys
// proven needed for multi-question and multi-select submission. Esc is never in this list.
export const SAFE_QUESTION_KEYS = Object.freeze([
  "1", "2", "3", "4", "5", "6", "7", "8", "9",
  "tab", "up", "enter",
]);
const SAFE_QUESTION_KEY_SET = new Set(SAFE_QUESTION_KEYS);

// Proven live in Claude Code 2.1.352 full-screen mode: `ctrl+end` only scrolls the viewport back
// to the bottom (picks no option, types nothing, leaves the dialog open). Kept outside
// SAFE_QUESTION_KEYS so no answer key plan can emit it; only sendQuestionScrollBottomKey sends it.
export const QUESTION_SCROLL_BOTTOM_KEY = "ctrl+end";

const MAX_INTERACTIVE_QUESTIONS = 12;
const MAX_INTERACTIVE_OPTIONS = 9;
const RECORD_ID = "desktop-chat";
const USAGE_EXIT = 2;
const INVALID_PARAMS_EXIT = 6;
const STATUS_MISMATCH_EXIT = 10;
const DRAFT_HELD_EXIT = 12;

export const QUESTION_STATE_CHANGED_LINE =
  "The terminal state changed before the key went out. Answer not sent.";
export const HC_KEYS_UPDATE_LINE =
  "This hc cannot check key conditions. Answer in the terminal.";
export const CORE_KEYS_UPDATE_LINE =
  "The core cannot check key conditions yet. Answer in the terminal.";
export const STOPPED_MID_SEQUENCE_LINE =
  "Sending stopped partway through. Finish in the terminal.";

const word = (value) => typeof value === "string" && value.length > 0 && !/[\r\n]/.test(value);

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

export function isSafeQuestionKey(key) {
  return typeof key === "string" && SAFE_QUESTION_KEY_SET.has(key);
}

/** True when a parsed question call is a single single-select question (stays 1-click). */
export function isSingleClickQuestion(question) {
  return Boolean(
    question
    && typeof question === "object"
    && Array.isArray(question.questions)
    && question.questions.length === 1
    && question.questions[0]
    && typeof question.questions[0] === "object"
    && !question.questions[0].multiSelect,
  );
}

/**
 * True when `question` belongs to a proven harness and every question in the call has 1..9 options
 * (no free-text-only question and no >9-option question).
 */
export function questionFormSupported({ harness, question }) {
  if (typeof harness !== "string" || !PROVEN_SET.has(harness)) return false;
  if (!question || typeof question !== "object" || question.state !== "pending") return false;
  if (question.harness !== harness) return false;
  if (!Array.isArray(question.questions) || question.questions.length < 1 || question.questions.length > MAX_INTERACTIVE_QUESTIONS) {
    return false;
  }
  for (const q of question.questions) {
    if (!q || typeof q !== "object") return false;
    if (!Array.isArray(q.options) || q.options.length < 1 || q.options.length > MAX_INTERACTIVE_OPTIONS) {
      return false;
    }
  }
  return true;
}

/** Initial empty draft picks array for a multi-question or multi-select question card. */
export function emptyDraftPicks(question) {
  if (!question || !Array.isArray(question.questions)) return [];
  return question.questions.map((q) => (q?.multiSelect ? [] : null));
}

function normalizedDraftPicks(question, draftPicks) {
  const base = emptyDraftPicks(question);
  if (!Array.isArray(draftPicks) || draftPicks.length !== base.length) return base;
  return base.map((emptyVal, qi) => {
    const q = question.questions[qi];
    const optLen = Array.isArray(q?.options) ? q.options.length : 0;
    const raw = draftPicks[qi];
    if (q?.multiSelect) {
      if (!Array.isArray(raw)) return [];
      const unique = [...new Set(raw.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < optLen))];
      unique.sort((a, b) => a - b);
      return unique;
    }
    return Number.isInteger(raw) && raw >= 0 && raw < optLen ? raw : null;
  });
}

/** Return updated draft picks with `optionIndex` selected for single-select question `questionIndex`. */
export function setDraftSinglePick(question, draftPicks, questionIndex, optionIndex) {
  const next = normalizedDraftPicks(question, draftPicks);
  if (!Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= next.length) return next;
  const q = question.questions[questionIndex];
  if (!q || q.multiSelect) return next;
  const optLen = Array.isArray(q.options) ? q.options.length : 0;
  if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= optLen) return next;
  next[questionIndex] = optionIndex;
  return next;
}

/** Return updated draft picks with `optionIndex` toggled for multi-select question `questionIndex`. */
export function toggleDraftMultiPick(question, draftPicks, questionIndex, optionIndex, checked) {
  const next = normalizedDraftPicks(question, draftPicks);
  if (!Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= next.length) return next;
  const q = question.questions[questionIndex];
  if (!q || !q.multiSelect) return next;
  const optLen = Array.isArray(q.options) ? q.options.length : 0;
  if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= optLen) return next;
  const set = new Set(Array.isArray(next[questionIndex]) ? next[questionIndex] : []);
  if (checked) set.add(optionIndex);
  else set.delete(optionIndex);
  next[questionIndex] = [...set].sort((a, b) => a - b);
  return next;
}

/** True when every question in `question` has a valid non-empty pick in `draftPicks`. */
export function isDraftComplete(question, draftPicks) {
  if (!question || !Array.isArray(question.questions) || question.questions.length === 0) return false;
  if (!Array.isArray(draftPicks) || draftPicks.length !== question.questions.length) return false;
  for (let qi = 0; qi < question.questions.length; qi += 1) {
    const q = question.questions[qi];
    const optLen = Array.isArray(q?.options) ? q.options.length : 0;
    if (optLen < 1 || optLen > MAX_INTERACTIVE_OPTIONS) return false;
    const pick = draftPicks[qi];
    if (q.multiSelect) {
      if (!Array.isArray(pick) || pick.length === 0) return false;
      const seen = new Set();
      for (const idx of pick) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= optLen || seen.has(idx)) return false;
        seen.add(idx);
      }
    } else if (!Number.isInteger(pick) || pick < 0 || pick >= optLen) {
      return false;
    }
  }
  return true;
}

/**
 * True when a parsed question call requires a terminal screen check before sending keys:
 * any multi-question call or any multi-select question. Single-question single-select stays on
 * its direct 1-click path without a screen read (digit selection with moved cursor proven for
 * both Claude Code and Pi).
 */
export function requiresQuestionScreenCheck(question) {
  if (!question || typeof question !== "object" || !Array.isArray(question.questions) || question.questions.length < 1) {
    return false;
  }
  return !isSingleClickQuestion(question);
}

/**
 * Planned key steps `[{ key, verifyBefore }, ...]` to submit `picks` for a proven pending
 * question call, or null when the harness, question form, or picks are unproven/invalid.
 * - `verifyBefore` is null for step 0 (checked by `verifyQuestionScreenAtStart` before the loop)
 *   and for intra-question checkbox toggles / advance keys, and names the expected screen step
 *   when entering each subsequent question or right before the final `enter` confirmation.
 */
export function questionKeyStepsForSubmission({ harness, question, picks }) {
  if (!questionFormSupported({ harness, question })) return null;
  if (!isDraftComplete(question, picks)) return null;

  const qs = question.questions;
  const normPicks = qs.map((q, qi) => (q.multiSelect ? [...picks[qi]].sort((a, b) => a - b) : picks[qi]));
  const steps = [];

  if (qs.length === 1) {
    const q = qs[0];
    if (!q.multiSelect) {
      steps.push({ key: String(normPicks[0] + 1), verifyBefore: null });
    } else {
      const digits = normPicks[0].map((idx) => String(idx + 1));
      if (harness === "claude") {
        // Claude Code v2.1.333: single multi-select renders a Submit tab; digits toggle, Tab moves to Review, Enter submits.
        // Claude Code v2.1.339: no Submit tab; Tab moves the cursor to the Submit row, and Enter there submits.
        for (const d of digits) steps.push({ key: d, verifyBefore: null });
        steps.push({ key: "tab", verifyBefore: null });
        steps.push({ key: "enter", verifyBefore: { kind: "review", picks: normPicks } });
      } else if (harness === "pi") {
        // Pi + rpiv 2.16.0: single multi-select has no tab bar; digits toggle with cursor on row 0, Up wraps to Submit, Enter submits.
        for (const d of digits) steps.push({ key: d, verifyBefore: null });
        steps.push({ key: "up", verifyBefore: null });
        steps.push({ key: "enter", verifyBefore: { kind: "pi_single_multi_submit", picks: normPicks } });
      } else {
        return null;
      }
    }
  } else {
    // 2+ questions: both Claude Code v2.1.333 and Pi + rpiv 2.16.0 use the same sequence:
    // single-select digit auto-advances to the next tab; multi-select digits toggle + Tab advances;
    // final Review tab defaults to "1. Submit answers" and Enter confirms.
    for (let qi = 0; qi < qs.length; qi += 1) {
      const q = qs[qi];
      const enterQVerify = qi > 0 ? { kind: "question", questionIndex: qi } : null;
      if (!q.multiSelect) {
        steps.push({ key: String(normPicks[qi] + 1), verifyBefore: enterQVerify });
      } else {
        const digits = normPicks[qi].map((idx) => String(idx + 1));
        for (let di = 0; di < digits.length; di += 1) {
          steps.push({ key: digits[di], verifyBefore: di === 0 ? enterQVerify : null });
        }
        steps.push({ key: "tab", verifyBefore: null });
      }
    }
    steps.push({ key: "enter", verifyBefore: { kind: "review", picks: normPicks } });
  }

  return steps.length > 0 && steps.every((s) => isSafeQuestionKey(s.key)) ? steps : null;
}

/**
 * The screen that must show directly before each key of questionKeyStepsForSubmission (one step
 * of question-screen.js per key, in the same order), or null when that gives no steps. The chat
 * bridge checks each of them; the desktop card checks only `verifyBefore`.
 * - The first key of a question: that question at its untouched start ({ kind: "question" }).
 * - A later digit or the advance key (tab, up) of a multi-select question: the boxes of the
 *   digits before it checked ({ kind: "toggled", checked }).
 * - The last key: the `verifyBefore` of its step (Review, or the Submit row of Pi).
 */
export function questionScreensBeforeKeys({ harness, question, picks }) {
  const steps = questionKeyStepsForSubmission({ harness, question, picks });
  if (!steps) return null;
  const screens = [];
  let qi = 0;
  let checked = null;
  for (const step of steps) {
    if (step.verifyBefore && step.verifyBefore.kind !== "question") {
      screens.push(step.verifyBefore);
      continue;
    }
    if (checked === null) {
      screens.push({ kind: "question", questionIndex: qi });
      checked = [];
    } else {
      screens.push({ kind: "toggled", questionIndex: qi, checked: [...checked] });
    }
    if (/^[1-9]$/.test(step.key) && question.questions[qi]?.multiSelect) {
      checked.push(Number(step.key) - 1);
    } else {
      // A single-select digit or the advance key of a multi-select question: the next question.
      qi += 1;
      checked = null;
    }
  }
  return screens;
}

/**
 * Exact `hc keys` sequence to submit `picks` for a proven pending question call, or null when the
 * harness, question form, or picks are unproven/invalid.
 * - Single-select question `qi`: `picks[qi]` is a 0-based integer option index.
 * - Multi-select question `qi`: `picks[qi]` is a non-empty array of unique 0-based option indices.
 */
export function questionKeysForSubmission({ harness, question, picks }) {
  const steps = questionKeyStepsForSubmission({ harness, question, picks });
  return steps ? steps.map((s) => s.key) : null;
}

/**
 * Exact `hc keys` sequence to pick 0-based `optionIndex` for a pending 1-question single-select
 * call, or null for multi-question, multi-select, or unproven harnesses/forms.
 */
export function questionKeysForOption({ harness, question, optionIndex }) {
  if (!isSingleClickQuestion(question)) return null;
  return questionKeysForSubmission({ harness, question, picks: [optionIndex] });
}

/** Matches deliver.js session-record safety: Claude Code requires its live desktop-chat record. */
export function hasVerifiedSessionRecord(target) {
  if (!target || typeof target !== "object") return false;
  const record = typeof target.recordTitle === "string" && target.recordTitle ? target.recordTitle : null;
  if (target.agent === "claude" && (record === null || record !== target.sessionId)) return false;
  if (record !== null && typeof target.sessionId === "string" && record !== target.sessionId) return false;
  return true;
}

/**
 * Build core-side `hc keys` conditions for a live blocked question target, or null when any
 * required condition field is absent or inconsistent.
 */
export function questionKeyCondition(target) {
  if (!target || typeof target !== "object" || target.kind !== "ready") return null;
  if (target.status !== "blocked" || target.reportedState !== "blocked") return null;
  if (target.report?.kind !== "question") return null;
  const expectedApp = APP_OF[target.agent];
  if (!expectedApp || target.reportedApp !== expectedApp || !word(target.reportedApp)) return null;
  if (!hasVerifiedSessionRecord(target)) return null;
  const record = typeof target.recordTitle === "string" && target.recordTitle ? target.recordTitle : null;
  if (record !== null && !word(record)) return null;
  return {
    blocked: "question",
    app: target.reportedApp,
    record,
  };
}

/**
 * CLI option arguments for `hc keys` from `{ blocked, app, record? }`, or null when invalid.
 * Every question key send requires a non-null array from this function; there is no unguarded path.
 */
export function questionKeyConditionArgs(condition) {
  const { blocked, app, record = null } = condition ?? {};
  if (blocked !== "question" || !word(app) || (record !== null && !word(record))) return null;
  return [
    "--if-blocked",
    blocked,
    "--if-app",
    app,
    ...(record !== null ? ["--if-record", `${RECORD_ID}=${record}`] : []),
  ];
}

/**
 * Probe local `hc` once (no terminal impact) to check whether it supports `--if-blocked`,
 * `--if-app`, and `--if-record`. Fails closed (`supported: false`) on any error or missing flag.
 */
export async function probeKeysConditionsSupport(hcFn) {
  if (typeof hcFn !== "function") {
    return { supported: false, reason: "hc_unavailable" };
  }
  try {
    const res = await hcFn(["keys", "--help"]);
    if (!res || typeof res !== "object" || res.code !== 0) {
      return { supported: false, reason: "help_failed" };
    }
    const text = `${String(res.stdout ?? "")}\n${String(res.stderr ?? "")}`;
    const supported = text.includes("--if-blocked")
      && text.includes("--if-app")
      && text.includes("--if-record");
    return supported
      ? { supported: true, reason: null }
      : { supported: false, reason: "missing_flags" };
  } catch {
    return { supported: false, reason: "help_error" };
  }
}

/** Classify a non-zero `hc keys` response into a structured refusal/error descriptor. */
export function classifyHcKeysFailure(res) {
  if (!res || typeof res !== "object") {
    return {
      kind: "no_response",
      unsupportedCore: false,
      unsupportedScope: null,
      error: "No response from hc keys.",
    };
  }
  const parsedOut = tryParseJson(res.stdout);
  const parsedErr = tryParseJson(res.stderr);
  const parsed = parsedErr || parsedOut;
  const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : null;
  const errKind = typeof errObj?.kind === "string" && errObj.kind ? errObj.kind : null;
  const detail = firstLine(errObj?.message ?? errKind ?? parsed?.error)
    || firstLine(res.stderr)
    || firstLine(res.stdout)
    || `hc keys failed (exit ${res.code}).`;

  if (res.code === USAGE_EXIT || errKind === "usage") {
    return {
      kind: "usage",
      unsupportedCore: true,
      unsupportedScope: "hc",
      error: HC_KEYS_UPDATE_LINE,
      detail,
    };
  }
  if (errKind === "needs_update") {
    return {
      kind: "needs_update",
      unsupportedCore: true,
      unsupportedScope: "machine",
      error: CORE_KEYS_UPDATE_LINE,
      detail: firstLine(errObj?.hint) || detail,
    };
  }
  if (res.code === STATUS_MISMATCH_EXIT || errKind === "status_mismatch") {
    return {
      kind: "status_mismatch",
      unsupportedCore: false,
      unsupportedScope: null,
      error: QUESTION_STATE_CHANGED_LINE,
      detail,
    };
  }
  if (res.code === DRAFT_HELD_EXIT || errKind === "draft_held") {
    return {
      kind: "draft_held",
      unsupportedCore: false,
      unsupportedScope: null,
      error: detail || "A draft is held in the terminal. Answer in the terminal.",
      detail,
    };
  }
  if (res.code === INVALID_PARAMS_EXIT || errKind === "invalid_params") {
    return {
      kind: "invalid_params",
      unsupportedCore: false,
      unsupportedScope: null,
      error: detail || "Key request refused by core.",
      detail,
    };
  }
  return {
    kind: errKind ?? "send_failed",
    unsupportedCore: false,
    unsupportedScope: null,
    error: detail,
    detail,
  };
}

/**
 * True when `itemKey` (and optional `callId`) is the currently live unanswered question call of
 * the bound terminal while that terminal reports blocked with kind "question".
 */
export function isLiveQuestionCard({
  target,
  boundAddress,
  expectedInstanceKey,
  turns,
  itemKey,
  callId = null,
}) {
  const bound = typeof boundAddress === "string" ? boundAddress.trim() : "";
  if (!bound || !target || target.kind !== "ready") return false;
  if (target.address !== bound) return false;
  if (typeof expectedInstanceKey !== "string" || !expectedInstanceKey || target.instanceKey !== expectedInstanceKey) {
    return false;
  }
  if (target.status !== "blocked" || target.reportedState !== "blocked") return false;
  if (target.report?.kind !== "question") return false;
  const latest = newestUnansweredToolCall(turns);
  if (!latest || !latest.question || latest.question.state !== "pending") return false;
  if (latest.itemKey !== itemKey) return false;
  if (callId != null && latest.id !== callId) return false;
  return true;
}

/**
 * Classify how a question card in chat mode should render:
 * - "answered": transcript holds the answer (read-only)
 * - "cancelled": transcript holds a decline/rejection (read-only)
 * - "stale": unanswered call that is no longer the live blocked question (read-only, no jump button)
 * - "live_stopped": multi-step sequence stopped partway through (read-only + error + "Finish in the terminal" only)
 * - "live_interactive": live blocked question in a proven harness & form with verified session and guarded keys
 * - "live_terminal": live blocked question that must be answered in the terminal (read-only + jump button)
 */
export function classifyQuestionCard({
  item,
  target,
  boundAddress,
  expectedInstanceKey,
  turns,
  sessionVerified = false,
  keysSupported = true,
  stopped = false,
}) {
  const question = item?.question;
  if (!question || typeof question !== "object") return "stale";
  if (question.state === "answered") return "answered";
  if (question.state === "cancelled") return "cancelled";
  if (question.state !== "pending") return "stale";
  const live = isLiveQuestionCard({
    target,
    boundAddress,
    expectedInstanceKey,
    turns,
    itemKey: item.itemKey,
    callId: item.id ?? null,
  });
  if (!live) return "stale";
  if (stopped) return "live_stopped";
  const expectedApp = APP_OF[target.agent];
  const interactive = Boolean(
    keysSupported
    && sessionVerified
    && hasVerifiedSessionRecord(target)
    && expectedApp
    && target.reportedApp === expectedApp
    && questionFormSupported({ harness: target.agent, question }),
  );
  return interactive ? "live_interactive" : "live_terminal";
}

/**
 * Pure guard for sending question-answer keys. Every condition must hold simultaneously on
 * freshly read target and transcript state:
 * 1. No previous key send is in flight, and this card has not stopped mid-sequence.
 * 2. Local `hc` and target core are not marked unsupported for guarded keys.
 * 3. Target is ready and matches this view's bound terminal address and instance key.
 * 4. Session file was freshly verified, matches the expected path/file_id, eof is not false, and not guessed.
 * 5. Desktop-chat session record matches (required for Claude Code; no conflict for Pi).
 * 6. Terminal reports blocked with report.kind === "question", and core condition args are valid.
 * 7. Harness is in PROVEN_QUESTION_HARNESSES and reportedApp matches that harness.
 * 8. Newest unanswered tool call of the transcript is the exact pending question call of the card.
 * 9. Question form and optionIndex/picks yield a non-empty sequence of keys all in SAFE_QUESTION_KEYS.
 */
export function guardQuestionKeySend({
  boundAddress,
  target,
  expectedInstanceKey,
  expectedSession,
  verifiedSession,
  turns,
  cardItemKey,
  cardCallId = null,
  optionIndex = null,
  picks = null,
  inFlight = false,
  keysSupported = true,
  stopped = false,
}) {
  if (inFlight) {
    return { ok: false, reason: "in_flight", error: null };
  }
  if (stopped) {
    return { ok: false, reason: "stopped_mid_sequence", error: STOPPED_MID_SEQUENCE_LINE };
  }
  if (!keysSupported) {
    return { ok: false, reason: "unsupported_core", error: CORE_KEYS_UPDATE_LINE };
  }
  const bound = typeof boundAddress === "string" ? boundAddress.trim() : "";
  if (!bound || !target || target.kind !== "ready" || target.address !== bound) {
    return { ok: false, reason: "target_mismatch", error: "The target terminal changed. Answer not sent." };
  }
  if (typeof expectedInstanceKey !== "string" || !expectedInstanceKey || target.instanceKey !== expectedInstanceKey) {
    return { ok: false, reason: "instance_changed", error: "The terminal session changed. Answer not sent." };
  }
  const expPath = expectedSession?.path ?? null;
  const expFileId = expectedSession?.fileId ?? expectedSession?.file_id ?? null;
  const freshFileId = verifiedSession?.file_id ?? verifiedSession?.fileId ?? null;
  if (!expPath || !expFileId) {
    return { ok: false, reason: "session_unverified", error: "Session not verified. Answer not sent." };
  }
  // `eof` false: the fresh read stopped before the end of the file, so the turns can be old.
  if (!verifiedSession?.ok || verifiedSession.guessed !== false || verifiedSession.reset === true
      || verifiedSession.eof === false
      || verifiedSession.path !== expPath || freshFileId !== expFileId) {
    return { ok: false, reason: "session_changed", error: "Session file changed or is not verified. Answer not sent." };
  }
  if (!hasVerifiedSessionRecord(target)) {
    return { ok: false, reason: "record_missing", error: "Session record does not match. Answer in the terminal." };
  }
  if (target.status !== "blocked" || target.reportedState !== "blocked") {
    return { ok: false, reason: "not_blocked", error: "The agent is no longer waiting for an answer." };
  }
  if (target.report?.kind !== "question") {
    return { ok: false, reason: "not_question_report", error: "The terminal is waiting on another prompt. Answer in the terminal." };
  }
  const expectedApp = APP_OF[target.agent];
  if (!PROVEN_SET.has(target.agent) || !expectedApp || target.reportedApp !== expectedApp) {
    return { ok: false, reason: "unproven_harness", error: "Direct key answers are not available for this agent. Answer in the terminal." };
  }
  const condition = questionKeyCondition(target);
  if (!condition || !questionKeyConditionArgs(condition)) {
    return { ok: false, reason: "no_condition", error: "No key send condition. Answer not sent." };
  }
  const latest = newestUnansweredToolCall(turns);
  if (!latest || !latest.question || latest.question.state !== "pending") {
    return { ok: false, reason: "no_pending_question", error: "No pending question in the transcript. Answer not sent." };
  }
  if (latest.itemKey !== cardItemKey || (cardCallId != null && latest.id !== cardCallId)) {
    return { ok: false, reason: "stale_card", error: "This question is no longer active. Answer not sent." };
  }
  const steps = picks !== null && picks !== undefined
    ? questionKeyStepsForSubmission({ harness: target.agent, question: latest.question, picks })
    : (isSingleClickQuestion(latest.question)
      ? questionKeyStepsForSubmission({ harness: target.agent, question: latest.question, picks: [optionIndex] })
      : null);
  const keys = steps ? steps.map((s) => s.key) : null;
  if (!keys || keys.length === 0 || !keys.every(isSafeQuestionKey)) {
    return { ok: false, reason: "unproven_form", error: "This question must be answered in the terminal." };
  }
  return {
    ok: true,
    address: bound,
    harness: target.agent,
    question: latest.question,
    keys,
    steps,
    needsScreenCheck: requiresQuestionScreenCheck(latest.question),
    condition,
    itemKey: latest.itemKey,
    callId: latest.id ?? null,
  };
}

/**
 * Send safe question keys to `address` via:
 *   `hc keys --json --if-blocked question --if-app <app> [--if-record desktop-chat=<record>] -- <address> <keys...>`
 * Always requires valid core-side conditions and keys strictly within SAFE_QUESTION_KEYS (never Esc).
 */
export async function sendQuestionKeys({ address, keys, condition = null, hcFn }) {
  const addr = typeof address === "string" ? address.trim() : "";
  if (!addr) {
    return { ok: false, reason: "no_address", unsupportedCore: false, unsupportedScope: null, error: "No target terminal." };
  }
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every(isSafeQuestionKey)) {
    return { ok: false, reason: "unsafe_keys", unsupportedCore: false, unsupportedScope: null, error: "Refused unsupported key sequence." };
  }
  const condArgs = questionKeyConditionArgs(condition);
  if (!condArgs) {
    return { ok: false, reason: "no_condition", unsupportedCore: false, unsupportedScope: null, error: "No key send condition. Answer not sent." };
  }
  if (typeof hcFn !== "function") {
    return { ok: false, reason: "no_sender", unsupportedCore: false, unsupportedScope: null, error: "Key sender is unavailable." };
  }
  try {
    const res = await hcFn(["keys", "--json", ...condArgs, "--", addr, ...keys]);
    if (!res || typeof res !== "object") {
      return { ok: false, reason: "no_response", unsupportedCore: false, unsupportedScope: null, error: "No response from hc keys." };
    }
    if (res.code === 0) {
      return { ok: true, reason: null, unsupportedCore: false, unsupportedScope: null, error: null };
    }
    const failure = classifyHcKeysFailure(res);
    return {
      ok: false,
      reason: failure.kind,
      unsupportedCore: failure.unsupportedCore,
      unsupportedScope: failure.unsupportedScope,
      error: failure.error,
      detail: failure.detail ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      reason: "exec_error",
      unsupportedCore: false,
      unsupportedScope: null,
      error: firstLine(err?.message ?? err) || "Could not send keys.",
    };
  }
}

/**
 * Send the proven scroll-to-bottom recovery key (`ctrl+end`) once to a Claude Code terminal with
 * full core-side conditions (`--if-blocked question --if-app <app> [--if-record desktop-chat=<id>]`).
 * Only for recovering from `screen_scrolled`; never accepts any other key.
 */
export async function sendQuestionScrollBottomKey({ address, condition = null, hcFn }) {
  const addr = typeof address === "string" ? address.trim() : "";
  if (!addr) {
    return { ok: false, reason: "no_address", unsupportedCore: false, unsupportedScope: null, error: "No target terminal." };
  }
  const condArgs = questionKeyConditionArgs(condition);
  if (!condArgs) {
    return { ok: false, reason: "no_condition", unsupportedCore: false, unsupportedScope: null, error: "No key send condition. Answer not sent." };
  }
  if (typeof hcFn !== "function") {
    return { ok: false, reason: "no_sender", unsupportedCore: false, unsupportedScope: null, error: "Key sender is unavailable." };
  }
  try {
    const res = await hcFn(["keys", "--json", ...condArgs, "--", addr, QUESTION_SCROLL_BOTTOM_KEY]);
    if (!res || typeof res !== "object") {
      return { ok: false, reason: "no_response", unsupportedCore: false, unsupportedScope: null, error: "No response from hc keys." };
    }
    if (res.code === 0) {
      return { ok: true, reason: null, unsupportedCore: false, unsupportedScope: null, error: null };
    }
    const failure = classifyHcKeysFailure(res);
    return {
      ok: false,
      reason: failure.kind,
      unsupportedCore: failure.unsupportedCore,
      unsupportedScope: failure.unsupportedScope,
      error: failure.error,
      detail: failure.detail ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      reason: "exec_error",
      unsupportedCore: false,
      unsupportedScope: null,
      error: firstLine(err?.message ?? err) || "Could not send keys.",
    };
  }
}

/**
 * Send `keys` (or structured `steps`) one key per `hc keys` call so herdr-core re-checks
 * `--if-blocked question`, `--if-app`, and `--if-record` atomically before every single keystroke.
 * When `verifyStepScreen` is supplied and a step carries `verifyBefore`, verifies the terminal
 * screen before sending that transition key (retrying once after `midCheckRetryDelayMs` if set).
 * Stops immediately on the first failed or refused step (or failed `checkBetween` / screen check)
 * and sends no further keys and never Esc.
 */
export async function sendQuestionKeySequence({
  address,
  keys,
  steps = null,
  condition = null,
  hcFn,
  checkBetween = null,
  verifyStepScreen = null,
  sleepFn = null,
  stepDelayMs = 0,
  midCheckRetryDelayMs = 0,
}) {
  const addr = typeof address === "string" ? address.trim() : "";
  if (!addr) {
    return { ok: false, sentCount: 0, failedStep: 0, failedKey: null, stoppedMidSequence: false, unsupportedCore: false, unsupportedScope: null, reason: "no_address", error: "No target terminal." };
  }
  const plan = Array.isArray(steps) && steps.length > 0
    ? steps
    : (Array.isArray(keys) ? keys.map((key) => ({ key, verifyBefore: null })) : []);
  if (plan.length === 0 || !plan.every((s) => s && isSafeQuestionKey(s.key))) {
    return { ok: false, sentCount: 0, failedStep: 0, failedKey: null, stoppedMidSequence: false, unsupportedCore: false, unsupportedScope: null, reason: "unsafe_keys", error: "Refused unsupported key sequence." };
  }
  if (Array.isArray(keys) && (keys.length !== plan.length || keys.some((k, idx) => k !== plan[idx].key))) {
    return { ok: false, sentCount: 0, failedStep: 0, failedKey: null, stoppedMidSequence: false, unsupportedCore: false, unsupportedScope: null, reason: "unsafe_keys", error: "Refused unsupported key sequence." };
  }
  if (!questionKeyConditionArgs(condition)) {
    return { ok: false, sentCount: 0, failedStep: 0, failedKey: null, stoppedMidSequence: false, unsupportedCore: false, unsupportedScope: null, reason: "no_condition", error: "No key send condition. Answer not sent." };
  }

  const runCheckBetween = async (i, key) => {
    if (typeof checkBetween !== "function") return { ok: true };
    try {
      const check = await checkBetween(i, key);
      return check && check.ok !== false ? { ok: true } : {
        ok: false,
        reason: check?.reason ?? "mid_sequence_state_changed",
        error: check?.error ?? null,
      };
    } catch (err) {
      return { ok: false, reason: "check_error", error: firstLine(err?.message ?? err) };
    }
  };

  const runVerifyScreen = async (i, key, verifyBefore) => {
    if (!verifyBefore || typeof verifyStepScreen !== "function") return { ok: true };
    try {
      const check = await verifyStepScreen(i, key, verifyBefore);
      return check && check.ok === true ? { ok: true } : {
        ok: false,
        reason: check?.reason ?? "mid_sequence_screen_mismatch",
        error: check?.error ?? null,
      };
    } catch (err) {
      return { ok: false, reason: "screen_read_error", error: firstLine(err?.message ?? err) };
    }
  };

  for (let i = 0; i < plan.length; i += 1) {
    const step = plan[i];
    const key = step.key;
    if (i > 0) {
      if (stepDelayMs > 0 && typeof sleepFn === "function") {
        await sleepFn(stepDelayMs);
      }
      const stateCheck = await runCheckBetween(i, key);
      if (!stateCheck.ok) {
        return {
          ok: false,
          sentCount: i,
          failedStep: i,
          failedKey: key,
          stoppedMidSequence: true,
          unsupportedCore: false,
          unsupportedScope: null,
          reason: stateCheck.reason,
          error: `Sending stopped after ${i} ${i === 1 ? "key" : "keys"}. Finish in the terminal.`,
          detail: stateCheck.error ?? null,
        };
      }
      if (step.verifyBefore && typeof verifyStepScreen === "function") {
        let screenCheck = await runVerifyScreen(i, key, step.verifyBefore);
        if (!screenCheck.ok && midCheckRetryDelayMs > 0 && typeof sleepFn === "function") {
          await sleepFn(midCheckRetryDelayMs);
          const recheckState = await runCheckBetween(i, key);
          if (!recheckState.ok) {
            return {
              ok: false,
              sentCount: i,
              failedStep: i,
              failedKey: key,
              stoppedMidSequence: true,
              unsupportedCore: false,
              unsupportedScope: null,
              reason: recheckState.reason,
              error: `Sending stopped after ${i} ${i === 1 ? "key" : "keys"}. Finish in the terminal.`,
              detail: recheckState.error ?? null,
            };
          }
          screenCheck = await runVerifyScreen(i, key, step.verifyBefore);
        }
        if (!screenCheck.ok) {
          return {
            ok: false,
            sentCount: i,
            failedStep: i,
            failedKey: key,
            stoppedMidSequence: true,
            unsupportedCore: false,
            unsupportedScope: null,
            reason: screenCheck.reason,
            error: `Sending stopped after ${i} ${i === 1 ? "key" : "keys"}. Finish in the terminal.`,
            detail: screenCheck.error ?? null,
          };
        }
      }
    }

    const stepRes = await sendQuestionKeys({ address: addr, keys: [key], condition, hcFn });
    if (!stepRes.ok) {
      const mid = i > 0;
      return {
        ok: false,
        sentCount: i,
        failedStep: i,
        failedKey: key,
        stoppedMidSequence: mid,
        unsupportedCore: Boolean(stepRes.unsupportedCore),
        unsupportedScope: stepRes.unsupportedScope ?? null,
        reason: stepRes.reason ?? "send_failed",
        error: mid
          ? `Sending stopped after ${i} ${i === 1 ? "key" : "keys"}. Finish in the terminal.`
          : stepRes.error,
        detail: stepRes.error ?? stepRes.detail ?? null,
      };
    }
  }

  return {
    ok: true,
    sentCount: plan.length,
    failedStep: null,
    failedKey: null,
    stoppedMidSequence: false,
    unsupportedCore: false,
    unsupportedScope: null,
    reason: null,
    error: null,
  };
}

/**
 * Re-reads fresh terminal and transcript state, runs `guardQuestionKeySend`, checks the terminal
 * screen at start (and at transitions) for multi-question / multi-select cards, and sends the
 * proven key sequence one key per guarded `hc keys` call only when every condition still holds.
 * Supports both single-click (`optionIndex`) and multi-question/multi-select (`picks`).
 */
export async function deliverQuestionKey({
  boundAddress,
  expectedInstanceKey,
  expectedSession,
  cardItemKey,
  cardCallId = null,
  optionIndex = null,
  picks = null,
  inFlight = false,
  keysSupported = true,
  stopped = false,
  readFresh,
  readScreenFn = null,
  checkBetween = null,
  sleepFn = null,
  stepDelayMs = 0,
  midCheckRetryDelayMs = null,
  scrollRetryDelayMs = null,
  scrollHcFn = null,
  hcFn,
}) {
  if (inFlight) {
    return { sent: false, skipped: true, reason: "in_flight", stoppedMidSequence: false, unsupportedCore: false, error: null };
  }
  if (stopped) {
    return { sent: false, skipped: false, reason: "stopped_mid_sequence", stoppedMidSequence: true, unsupportedCore: false, error: STOPPED_MID_SEQUENCE_LINE };
  }
  if (!keysSupported) {
    return { sent: false, skipped: false, reason: "unsupported_core", stoppedMidSequence: false, unsupportedCore: true, error: CORE_KEYS_UPDATE_LINE };
  }
  let fresh;
  try {
    fresh = await readFresh();
  } catch (err) {
    return {
      sent: false,
      skipped: false,
      reason: "read_failed",
      stoppedMidSequence: false,
      unsupportedCore: false,
      error: firstLine(err?.message ?? err) || "Could not verify the transcript. Answer not sent.",
    };
  }
  const verdict = guardQuestionKeySend({
    boundAddress,
    target: fresh?.target ?? null,
    expectedInstanceKey,
    expectedSession,
    verifiedSession: fresh?.verifiedSession ?? null,
    turns: fresh?.turns ?? [],
    cardItemKey,
    cardCallId,
    optionIndex,
    picks,
    inFlight: false,
    keysSupported,
    stopped: false,
  });
  if (!verdict.ok) {
    return {
      sent: false,
      skipped: false,
      reason: verdict.reason,
      stoppedMidSequence: false,
      unsupportedCore: verdict.reason === "unsupported_core",
      error: verdict.error,
    };
  }

  const readScreen = typeof readScreenFn === "function"
    ? async (addr) => {
      try {
        return await readScreenFn(addr);
      } catch {
        return { ok: false, reason: "screen_read_error", error: SCREEN_UNREADABLE_LINE };
      }
    }
    : (addr) => readQuestionScreen({ address: addr, hcFn });

  const resolvedRetryDelay = midCheckRetryDelayMs === null || midCheckRetryDelayMs === undefined
    ? (stepDelayMs > 0 ? 70 : 0)
    : midCheckRetryDelayMs;
  const resolvedScrollDelay = scrollRetryDelayMs === null || scrollRetryDelayMs === undefined
    ? resolvedRetryDelay
    : scrollRetryDelayMs;

  if (verdict.needsScreenCheck) {
    let screenRead = await readScreen(verdict.address);
    let startCheck = verifyQuestionScreenAtStart({
      harness: verdict.harness,
      question: verdict.question,
      screenRead,
    });
    let scrollAttempted = false;
    if (!startCheck.ok && startCheck.reason === "screen_scrolled" && verdict.harness === "claude") {
      if (typeof checkBetween === "function") {
        let preCheck;
        try {
          preCheck = await checkBetween({
            stepIndex: 0,
            key: QUESTION_SCROLL_BOTTOM_KEY,
            address: verdict.address,
            condition: verdict.condition,
          });
        } catch (err) {
          preCheck = { ok: false, reason: "check_error", error: firstLine(err?.message ?? err) };
        }
        if (preCheck && preCheck.ok === false) {
          return {
            sent: false,
            skipped: false,
            reason: preCheck.reason ?? "mid_sequence_state_changed",
            scrollRecoveryFailed: true,
            sentCount: 0,
            stoppedMidSequence: false,
            unsupportedCore: false,
            unsupportedScope: null,
            error: preCheck.error ?? QUESTION_STATE_CHANGED_LINE,
          };
        }
      }
      scrollAttempted = true;
      const scrollRes = await sendQuestionScrollBottomKey({
        address: verdict.address,
        condition: verdict.condition,
        hcFn: typeof scrollHcFn === "function" ? scrollHcFn : hcFn,
      });
      if (!scrollRes.ok) {
        return {
          sent: false,
          skipped: false,
          reason: scrollRes.reason || "send_failed",
          scrollRecoveryFailed: true,
          scrollAttempted: true,
          keys: verdict.keys,
          condition: verdict.condition,
          sentCount: 0,
          stoppedMidSequence: false,
          unsupportedCore: Boolean(scrollRes.unsupportedCore),
          unsupportedScope: scrollRes.unsupportedScope ?? null,
          error: scrollRes.error,
        };
      }
      const maxTries = typeof sleepFn === "function" && resolvedScrollDelay > 0 ? 3 : 1;
      for (let attempt = 0; attempt < maxTries; attempt += 1) {
        if (attempt > 0) await sleepFn(resolvedScrollDelay);
        screenRead = await readScreen(verdict.address);
        startCheck = verifyQuestionScreenAtStart({
          harness: verdict.harness,
          question: verdict.question,
          screenRead,
        });
        if (startCheck.ok) break;
      }
    }
    if (!startCheck.ok) {
      return {
        sent: false,
        skipped: false,
        reason: startCheck.reason,
        screenCheckFailed: true,
        scrollAttempted,
        sentCount: 0,
        stoppedMidSequence: false,
        unsupportedCore: false,
        unsupportedScope: null,
        error: startCheck.error,
      };
    }
    if (scrollAttempted && typeof checkBetween === "function") {
      let postCheck;
      try {
        postCheck = await checkBetween({
          stepIndex: 0,
          key: verdict.keys[0],
          address: verdict.address,
          condition: verdict.condition,
        });
      } catch (err) {
        postCheck = { ok: false, reason: "check_error", error: firstLine(err?.message ?? err) };
      }
      if (postCheck && postCheck.ok === false) {
        return {
          sent: false,
          skipped: false,
          reason: postCheck.reason ?? "mid_sequence_state_changed",
          scrollRecoveryFailed: true,
          scrollAttempted: true,
          sentCount: 0,
          stoppedMidSequence: false,
          unsupportedCore: false,
          unsupportedScope: null,
          error: postCheck.error ?? QUESTION_STATE_CHANGED_LINE,
        };
      }
    }
  }

  const result = await sendQuestionKeySequence({
    address: verdict.address,
    keys: verdict.keys,
    steps: verdict.steps,
    condition: verdict.condition,
    hcFn,
    checkBetween: typeof checkBetween === "function"
      ? (stepIndex, key) => checkBetween({
        stepIndex,
        key,
        address: verdict.address,
        condition: verdict.condition,
      })
      : null,
    verifyStepScreen: verdict.needsScreenCheck
      ? async (_stepIndex, _key, verifyBefore) => {
        const sr = await readScreen(verdict.address);
        return verifyQuestionScreenRead({
          harness: verdict.harness,
          question: verdict.question,
          screenRead: sr,
          step: verifyBefore,
        });
      }
      : null,
    sleepFn,
    stepDelayMs,
    midCheckRetryDelayMs: resolvedRetryDelay,
  });

  if (!result.ok) {
    return {
      sent: false,
      skipped: false,
      reason: result.reason || "send_failed",
      keys: verdict.keys,
      condition: verdict.condition,
      sentCount: result.sentCount,
      failedStep: result.failedStep,
      failedKey: result.failedKey,
      stoppedMidSequence: Boolean(result.stoppedMidSequence),
      unsupportedCore: Boolean(result.unsupportedCore),
      unsupportedScope: result.unsupportedScope ?? null,
      result,
      error: result.error,
    };
  }
  return {
    sent: true,
    skipped: false,
    keys: verdict.keys,
    condition: verdict.condition,
    sentCount: result.sentCount,
    stoppedMidSequence: false,
    unsupportedCore: false,
    unsupportedScope: null,
    result,
    error: null,
  };
}

export const deliverQuestionAnswers = deliverQuestionKey;
