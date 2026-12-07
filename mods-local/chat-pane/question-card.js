// Pure A2UI v1.0 surface builder for inline agent question cards in chat mode.
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.
import {
  A2UI_BASIC_CATALOG,
  A2UI_OPTION_DETAILS,
  A2UI_READ_ONLY,
  A2UI_VERSION,
} from "../_lib/a2ui/a2ui-core.js";
import { Surfaces } from "../_lib/a2ui/surfaces.js";
import { surfaceTree } from "../_lib/a2ui/tree.js";
import {
  STOPPED_MID_SEQUENCE_LINE,
  classifyQuestionCard,
  isDraftComplete,
  isSingleClickQuestion,
  setDraftSinglePick,
  toggleDraftMultiPick,
} from "../_lib/question-keys.js";
import { isComposingEvent } from "./composer-keys.js";
import { liveDisplayPendingQuestions } from "./thread-format.js";

const MAX_QUESTIONS = 12;
const MAX_OPTIONS = 12;
const RECOMMENDED_SUFFIX_RE = /\s*\(Recommended\)\s*$/i;
const DIGIT_KEY_RE = /^[1-9]$/;

export const JUMP_TERMINAL_BUTTON_ID = "jump-terminal";
export const SUBMIT_ANSWERS_BUTTON_ID = "submit-answers";
export const LIVE_PICKER_ID = "q0-pick";
export const PICKED_SENT_TIMEOUT_LINE =
  "Answer was sent, but not recorded in the transcript yet. Answer in the terminal.";

function clip(text, max) {
  const s = String(text ?? "").trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1))}…`;
}

/** Strip a trailing "(Recommended)" suffix from an option label and flag it as recommended. */
export function parseOptionLabel(rawLabel) {
  const raw = String(rawLabel ?? "").trim();
  if (!raw || !RECOMMENDED_SUFFIX_RE.test(raw)) {
    return { label: raw, recommended: false };
  }
  const stripped = raw.replace(RECOMMENDED_SUFFIX_RE, "").trim();
  if (!stripped) {
    return { label: raw, recommended: false };
  }
  return { label: stripped, recommended: true };
}

/** Concise answer text for the picked folded "You answered ..." row. */
export function questionAnswerSummary(question) {
  if (!question || question.state !== "answered") return "";
  const answers = Array.isArray(question.answers) ? question.answers : [];
  const parts = [];
  for (const a of answers) {
    if (!a || a.kind === "unanswered") continue;
    if (Array.isArray(a.selected) && a.selected.length > 0) {
      const labels = a.selected.map((s) => parseOptionLabel(s).label);
      if (a.customText) labels.push(a.customText);
      parts.push(labels.join(", "));
    } else if (a.customText) {
      parts.push(a.customText);
    } else if (a.raw) {
      parts.push(a.raw);
    }
  }
  if (parts.length > 0) return clip(parts.join(" · "), 240);
  if (question.globalNote) return clip(question.globalNote, 240);
  return "";
}

/** Header label and right-hand meta hint for the picked question card head. */
export function questionHeadMeta(mode, { questions = [], sending = false, waiting = false } = {}) {
  const count = Array.isArray(questions) ? questions.length : 0;
  const firstOptCount = count === 1 && Array.isArray(questions[0]?.options) ? questions[0].options.length : 0;
  if (mode === "answered") return { label: "Answered", rightHint: "" };
  if (mode === "cancelled") return { label: "Cancelled", rightHint: "" };
  if (mode === "stale") return { label: "Unanswered", rightHint: "" };
  if (mode === "live_stopped") return { label: "Stopped", rightHint: "Finish in terminal" };
  if (mode === "live_terminal") return { label: "Asks you", rightHint: "Answer in terminal" };
  if (mode === "live_interactive") {
    if (sending) return { label: "Asks you", rightHint: "Sending…" };
    if (waiting) return { label: "Asks you", rightHint: "Waiting for answer…" };
    if (count === 1 && firstOptCount >= 1 && firstOptCount <= 9) {
      return {
        label: "Asks you",
        rightHint: firstOptCount === 1 ? "Key 1" : `Keys 1 to ${firstOptCount}`,
      };
    }
    if (count > 1) return { label: "Asks you", rightHint: `${count} questions` };
    return { label: "Asks you", rightHint: "" };
  }
  return { label: "Question", rightHint: "" };
}

/**
 * Classify a plain digit key (`1`..`9`, no modifiers, composer unfocused) for a live interactive
 * 1-question card on a picked chat theme. Only selects/toggles locally; never sends keys.
 */
export function classifyQuestionKey(event, {
  composerFocused = false,
  item = null,
  mode = "stale",
  sending = false,
  waiting = false,
} = {}) {
  if (composerFocused || sending || waiting || mode !== "live_interactive") return null;
  if (!event || typeof event !== "object" || isComposingEvent(event)) return null;
  const mods = event.modifiers && typeof event.modifiers === "object" ? event.modifiers : {};
  if (mods.control || mods.alt || mods.platform || mods.shift || mods.function) return null;
  const key = typeof event.key === "string" ? event.key : "";
  if (!DIGIT_KEY_RE.test(key)) return null;
  const qs = item?.question?.questions;
  if (!Array.isArray(qs) || qs.length !== 1) return null;
  const q0 = qs[0];
  const opts = Array.isArray(q0?.options) ? q0.options : [];
  if (opts.length < 1 || opts.length > 9) return null;
  const optionIndex = Number(key) - 1;
  if (optionIndex < 0 || optionIndex >= opts.length) return null;
  return {
    kind: q0.multiSelect ? "toggle" : "select",
    questionIndex: 0,
    optionIndex,
  };
}

/** Pure local selection update for a click or number key on a question card. Sends no keys. */
export function selectQuestionDraft(question, draftPicks, action) {
  if (!question || !action || typeof action !== "object") return draftPicks ?? null;
  if (action.kind === "toggle") {
    const qi = action.questionIndex;
    const oi = action.optionIndex;
    const prevList = Array.isArray(draftPicks?.[qi]) ? draftPicks[qi] : [];
    const checked = typeof action.checked === "boolean" ? action.checked : !prevList.includes(oi);
    return toggleDraftMultiPick(question, draftPicks, qi, oi, checked);
  }
  if (action.kind === "select") {
    return setDraftSinglePick(question, draftPicks, action.questionIndex, action.optionIndex);
  }
  return draftPicks ?? null;
}

/** Resolve the "Send answer" submission payload from selected draft picks, or null if incomplete. */
export function submitQuestionAction({ item, draftPicks }) {
  const question = item?.question;
  if (!question || !isDraftComplete(question, draftPicks)) return null;
  if (isSingleClickQuestion(question)) {
    return { kind: "single", optionIndex: draftPicks[0], picks: null };
  }
  return { kind: "multi", optionIndex: null, picks: draftPicks };
}

/** Deep-clone a question draft picks array (or return null). */
export function cloneDraftPicks(draftPicks) {
  if (!Array.isArray(draftPicks)) return null;
  return draftPicks.map((p) => (Array.isArray(p) ? [...p] : p));
}

/** Structural equality for two question draft pick arrays. */
export function draftPicksEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ai = a[i];
    const bi = b[i];
    if (Array.isArray(ai) || Array.isArray(bi)) {
      if (!Array.isArray(ai) || !Array.isArray(bi) || ai.length !== bi.length) return false;
      for (let j = 0; j < ai.length; j += 1) {
        if (ai[j] !== bi[j]) return false;
      }
    } else if (ai !== bi) {
      return false;
    }
  }
  return true;
}

/** Stable lock key scoping a picked send to one terminal, session (ID or transcript path), and call. */
export function sentQuestionLockKey({ address = null, sessionId = null, transcriptPath = null, itemKey = null, callId = null } = {}) {
  const sessionKey = (typeof sessionId === "string" && sessionId)
    ? `sid:${sessionId}`
    : ((typeof transcriptPath === "string" && transcriptPath) ? `path:${transcriptPath}` : null);
  if (typeof address !== "string" || !address || !sessionKey || typeof itemKey !== "string" || !itemKey) return null;
  return `${address}\0${sessionKey}\0${itemKey}\0${callId ?? ""}`;
}

/** Build `{ key, entry }` for a picked post-send lock, or null when required scope fields are missing. */
export function makePickedSentLock({ address = null, sessionId = null, transcriptPath = null, itemKey = null, callId = null, at = Date.now(), timedOut = false, multiStep = false, error = null, nonce = null } = {}) {
  const key = sentQuestionLockKey({ address, sessionId, transcriptPath, itemKey, callId });
  if (!key) return null;
  return {
    key,
    entry: {
      address,
      sessionId: typeof sessionId === "string" && sessionId ? sessionId : null,
      transcriptPath: typeof transcriptPath === "string" && transcriptPath ? transcriptPath : null,
      itemKey,
      callId: callId ?? null,
      at: typeof at === "number" && Number.isFinite(at) ? at : 0,
      timedOut: Boolean(timedOut),
      multiStep: Boolean(multiStep),
      error: typeof error === "string" && error ? error : null,
      ...(typeof nonce === "string" && nonce ? { nonce } : {}),
    },
  };
}

/** Capture the rendered session + question item binding (and optional rendered draft) for a picked control. */
export function makeQuestionBinding({
  instanceKey = null,
  transcriptPath = null,
  transcriptFileId = null,
  item = null,
  draftRevision = null,
  draftPicks = undefined,
} = {}) {
  if (
    typeof instanceKey !== "string" || !instanceKey
    || typeof transcriptPath !== "string" || !transcriptPath
    || typeof transcriptFileId !== "string" || !transcriptFileId
    || !item || typeof item !== "object"
    || typeof item.itemKey !== "string" || !item.itemKey
  ) {
    return null;
  }
  return {
    instanceKey,
    transcriptPath,
    transcriptFileId,
    item,
    itemKey: item.itemKey,
    callId: item.id ?? null,
    ...(Number.isInteger(draftRevision) ? { draftRevision } : {}),
    ...(draftPicks !== undefined ? { draftPicks: cloneDraftPicks(draftPicks) } : {}),
  };
}

/**
 * Verify that a picked control's rendered binding still matches the current pane state.
 * When `requireDraft` is true (Send answer), also requires the rendered draft revision and
 * picks snapshot to match the current draft unchanged since render.
 */
export function matchQuestionBinding(binding, current, { requireDraft = false } = {}) {
  if (!binding || typeof binding !== "object" || !current || typeof current !== "object") {
    return { ok: false, reason: "missing_binding" };
  }
  if (
    typeof binding.instanceKey !== "string" || !binding.instanceKey
    || typeof binding.transcriptPath !== "string" || !binding.transcriptPath
    || typeof binding.transcriptFileId !== "string" || !binding.transcriptFileId
    || !binding.item || typeof binding.item !== "object"
    || typeof binding.itemKey !== "string" || !binding.itemKey
  ) {
    return { ok: false, reason: "incomplete_binding" };
  }
  if (current.instanceKey !== binding.instanceKey) {
    return { ok: false, reason: "instance_changed" };
  }
  if (current.targetInstanceKey !== undefined && current.targetInstanceKey !== binding.instanceKey) {
    return { ok: false, reason: "target_instance_changed" };
  }
  if (current.transcriptPath !== binding.transcriptPath || current.transcriptFileId !== binding.transcriptFileId) {
    return { ok: false, reason: "session_changed" };
  }
  if (!current.activeItem || current.activeItem !== binding.item) {
    return { ok: false, reason: "item_changed" };
  }
  if (current.activeItem.itemKey !== binding.itemKey || (current.activeItem.id ?? null) !== (binding.callId ?? null)) {
    return { ok: false, reason: "item_id_changed" };
  }
  if (requireDraft) {
    if (!Number.isInteger(binding.draftRevision) || !Number.isInteger(current.draftRevision)) {
      return { ok: false, reason: "missing_draft_revision" };
    }
    if (binding.draftRevision !== current.draftRevision) {
      return { ok: false, reason: "draft_revision_changed" };
    }
    if (!Array.isArray(binding.draftPicks) || !draftPicksEqual(binding.draftPicks, current.draftPicks)) {
      return { ok: false, reason: "draft_picks_changed" };
    }
  }
  return { ok: true, reason: null };
}

/**
 * Pure view-layer gate for a picked "Send answer" click before invoking `_lib/question-keys.js`.
 * Checks the rendered session/item/draft binding, active locks, and resolves the action payload.
 */
export function preparePickedQuestionSend({
  binding,
  current,
  inFlight = false,
  awaiting = false,
  stopped = false,
  sentLock = null,
  keysSupported = true,
}) {
  const match = matchQuestionBinding(binding, current, { requireDraft: true });
  if (!match.ok) return { ok: false, reason: match.reason };
  if (inFlight) return { ok: false, reason: "in_flight" };
  if (awaiting) return { ok: false, reason: "awaiting" };
  if (stopped) return { ok: false, reason: "stopped" };
  if (sentLock) return { ok: false, reason: "already_sent" };
  if (!keysSupported) return { ok: false, reason: "keys_unsupported" };
  const action = submitQuestionAction({ item: binding.item, draftPicks: binding.draftPicks });
  if (!action) return { ok: false, reason: "incomplete_draft" };
  return {
    ok: true,
    action,
    expectedInstanceKey: binding.instanceKey,
    expectedSession: { path: binding.transcriptPath, fileId: binding.transcriptFileId },
    cardItemKey: binding.itemKey,
    cardCallId: binding.callId ?? null,
    multiStep: action.kind !== "single" || !isSingleClickQuestion(binding.item?.question),
  };
}

/**
 * Picked-theme display classification built on the unchanged `_lib/question-keys.js` guard and
 * the header pill's `liveDisplayPendingQuestions` selector:
 * - Never promotes a card to `live_interactive` when `_lib/question-keys.js` cannot prove it.
 * - Keeps other pending cards in the active open turn visible as `live_terminal` ("Answer in the terminal").
 * - After a successful picked send whose wait window ended (`sentLocked && !waiting`), shows
 *   `live_terminal` ("Answer in the terminal" only, never a second Send).
 */
export function classifyPickedQuestionCard({
  item,
  target,
  boundAddress,
  expectedInstanceKey,
  turns,
  sessionVerified = false,
  keysSupported = true,
  stopped = false,
  sentLocked = false,
  waiting = false,
}) {
  const baseMode = classifyQuestionCard({
    item,
    target,
    boundAddress,
    expectedInstanceKey,
    turns,
    sessionVerified,
    keysSupported,
    stopped,
  });
  if (baseMode === "answered" || baseMode === "cancelled") {
    return baseMode;
  }
  let mode = baseMode;
  if (mode === "stale" && item?.question?.state === "pending") {
    const liveList = liveDisplayPendingQuestions({
      turns,
      target,
      boundAddress,
      expectedInstanceKey,
    });
    if (liveList.some((q) => q.item === item)) {
      mode = stopped ? "live_stopped" : "live_terminal";
    }
  }
  if (mode === "live_interactive" && sentLocked && !waiting) {
    return "live_terminal";
  }
  return mode;
}

/**
 * Reconcile persisted picked post-send locks for one terminal:
 * - Deletes locks belonging to another session of that terminal when the current session is known.
 * - Deletes locks of the current session only when `transcriptReady` is true (read to EOF, not reading)
 *   and the question is no longer pending in `activeKeys`.
 * - Flips waiting locks of the current session to timed-out after `timeoutMs`.
 */
export function reconcilePickedSentLocks(sentMap, { address = null, sessionId = null, transcriptPath = null, activeKeys = null, transcriptReady = false, nowMs = Date.now(), timeoutMs = 12_000 } = {}) {
  if (!sentMap || typeof address !== "string" || !address) return false;
  const curId = typeof sessionId === "string" && sessionId ? sessionId : null;
  const curPath = typeof transcriptPath === "string" && transcriptPath ? transcriptPath : null;
  if (!curId && !curPath) return false;
  let changed = false;
  for (const [lockKey, entry] of [...sentMap.entries()]) {
    if (entry.address !== address) continue;
    const sameById = Boolean(entry.sessionId && curId && entry.sessionId === curId);
    const sameByPath = Boolean(entry.transcriptPath && curPath && entry.transcriptPath === curPath);
    if ((entry.sessionId && curId && !sameById) || (!sameById && entry.transcriptPath && curPath && !sameByPath)) {
      sentMap.delete(lockKey);
      changed = true;
    } else if ((sameById || sameByPath) && transcriptReady && activeKeys && !activeKeys.has(entry.itemKey)) {
      sentMap.delete(lockKey);
      changed = true;
    } else if ((sameById || sameByPath) && !entry.timedOut && nowMs - entry.at >= timeoutMs) {
      entry.timedOut = true;
      entry.error = PICKED_SENT_TIMEOUT_LINE;
      changed = true;
    }
  }
  return changed;
}

/** Verify that a question pill's render-captured target still matches the current session and active question. */
export function matchPillJumpTarget(captured, {
  instanceKey = null,
  targetInstanceKey = null,
  transcriptPath = null,
  transcriptFileId = null,
  liveQuestions = [],
} = {}) {
  if (!captured || typeof captured !== "object") return false;
  if (typeof captured.instanceKey !== "string" || !captured.instanceKey) return false;
  if (captured.instanceKey !== instanceKey) return false;
  if (targetInstanceKey !== null && targetInstanceKey !== undefined && captured.instanceKey !== targetInstanceKey) {
    return false;
  }
  if ((captured.transcriptPath ?? null) !== (transcriptPath ?? null)) return false;
  if ((captured.transcriptFileId ?? null) !== (transcriptFileId ?? null)) return false;
  if (!Array.isArray(liveQuestions) || liveQuestions.length === 0) return false;
  const currentTarget = liveQuestions[liveQuestions.length - 1];
  if (!currentTarget || currentTarget.turnId !== captured.turnId) return false;
  if (captured.item) {
    return currentTarget.item === captured.item;
  }
  return Boolean(captured.itemKey) && currentTarget.itemKey === captured.itemKey;
}

function statusLabel(mode, { sending = false, waiting = false, singleClick = true } = {}) {
  if (mode === "answered") return "Answered";
  if (mode === "cancelled") return "Cancelled";
  if (mode === "stale") return "Unanswered";
  if (mode === "live_stopped") return "Stopped";
  if (mode === "live_interactive") {
    if (sending) return "Sending…";
    if (waiting) return "Waiting for answer…";
    return singleClick ? "Click an option to answer" : "Select answers, then Submit";
  }
  if (mode === "live_terminal") return "Answer in terminal";
  return "";
}

function answerSummaryText(question) {
  if (!question || question.state !== "answered") return null;
  const answers = Array.isArray(question.answers) ? question.answers : [];
  const parts = [];
  for (const a of answers) {
    if (!a || a.kind === "unanswered") continue;
    if (a.raw) parts.push(a.raw);
    else if (Array.isArray(a.selected) && a.selected.length > 0) parts.push(a.selected.join(", "));
    else if (a.customText) parts.push(a.customText);
  }
  if (parts.length > 0) return `Chosen: ${clip(parts.join(" · "), 320)}`;
  if (question.globalNote) return `Note: ${clip(question.globalNote, 320)}`;
  return null;
}

/**
 * Build and validate an A2UI v1.0 surface + drawn tree for one parsed question tool item.
 * - Single-select questions render with ChoicePicker (+ walkr_optionDetails descriptions).
 * - Multi-select questions render with CheckBox items (+ description captions).
 * - Answered / cancelled / stale / live_terminal cards are read-only; live_terminal adds an
 *   "Answer in the terminal" Button.
 * - live_interactive single-question single-select cards stay 1-click (no Submit button).
 * - live_interactive multi-question and multi-select cards collect picks in `draftPicks` and
 *   render a primary "Submit" Button enabled once every question has a valid pick, plus a quiet
 *   "Answer in the terminal" Button for free-text/Other answers.
 * - live_stopped cards (a multi-step sequence stopped partway through) lock all controls read-only,
 *   show the error in `t.blocked`, and offer ONLY "Finish in the terminal" (no Submit, no retry).
 * - Draft picks are never labeled as answered before the transcript holds the tool result.
 */
export function buildQuestionCardSurface({
  item,
  mode = "stale",
  draftPicks = null,
  sending = false,
  waiting = false,
  errorText = null,
  picked = false,
}) {
  const question = item?.question;
  if (!question || !Array.isArray(question.questions) || question.questions.length === 0) {
    return null;
  }

  const questions = question.questions.slice(0, MAX_QUESTIONS);
  const answers = Array.isArray(question.answers) ? question.answers : [];
  const rawSingleClick = isSingleClickQuestion(question);
  const twoStep = Boolean(picked) || !rawSingleClick;
  const singleClick = !twoStep;
  const isInteractive = mode === "live_interactive" && !sending && !waiting;
  const isMultiForm = mode === "live_interactive" && twoStep;
  const canSubmit = isMultiForm && isInteractive && isDraftComplete(question, draftPicks);
  const rawError = mode === "live_stopped"
    ? (typeof errorText === "string" && errorText.trim() ? errorText : STOPPED_MID_SEQUENCE_LINE)
    : errorText;
  const cleanError = typeof rawError === "string" && rawError.trim() ? clip(rawError, 260) : null;
  const showError = Boolean(
    cleanError && (mode === "live_interactive" || mode === "live_stopped" || (picked && mode === "live_terminal")),
  );

  const components = [];
  const bodyChildren = [];
  const dataModel = {};
  const optionMeta = [];

  // Header row: question header/count on the left, status caption on the right.
  const leftTitle = questions.length === 1
    ? (questions[0].header ? clip(questions[0].header, 48) : "Question")
    : `Questions (${questions.length})`;
  const rightStatus = statusLabel(mode, { sending, waiting, singleClick });

  components.push({ id: "meta-left", component: "Text", variant: "caption", text: leftTitle });
  if (rightStatus) {
    components.push({ id: "meta-right", component: "Text", variant: "caption", text: rightStatus });
    components.push({
      id: "meta",
      component: "Row",
      justify: "spaceBetween",
      align: "center",
      children: ["meta-left", "meta-right"],
    });
    bodyChildren.push("meta");
  } else {
    bodyChildren.push("meta-left");
  }

  let errorAttached = false;
  const lastQi = questions.length - 1;

  for (let qi = 0; qi < questions.length; qi += 1) {
    const q = questions[qi];
    if (qi > 0) {
      const divId = `div-${qi}`;
      components.push({ id: divId, component: "Divider", axis: "horizontal" });
      bodyChildren.push(divId);
    }
    if (questions.length > 1 && q.header) {
      const hdrId = `q${qi}-hdr`;
      components.push({ id: hdrId, component: "Text", variant: "caption", text: clip(q.header, 48) });
      bodyChildren.push(hdrId);
    }

    const promptId = `q${qi}-prompt`;
    components.push({ id: promptId, component: "Text", variant: "h5", text: clip(q.question, 1200) });
    bodyChildren.push(promptId);

    const ans = answers.find((a) => a && a.questionIndex === qi) ?? null;
    const opts = Array.isArray(q.options) ? q.options.slice(0, MAX_OPTIONS) : [];
    const parsedOpts = opts.map((o) => (picked ? parseOptionLabel(o.label) : { label: String(o.label ?? ""), recommended: false }));
    optionMeta.push(parsedOpts.map((p) => ({ recommended: p.recommended })));
    const qData = {};
    dataModel[`q${qi}`] = qData;
    const draftForQ = Array.isArray(draftPicks) ? draftPicks[qi] : null;

    if (q.multiSelect) {
      if (opts.length > 0) {
        const optWrapIds = [];
        const selectedLabels = mode === "answered" && Array.isArray(ans?.selected) ? ans.selected : [];
        const draftIndices = (mode === "live_interactive" || mode === "live_stopped") && Array.isArray(draftForQ)
          ? draftForQ
          : [];
        for (let oi = 0; oi < opts.length; oi += 1) {
          const opt = opts[oi];
          const optKey = `opt${oi}`;
          qData[optKey] = mode === "answered"
            ? selectedLabels.includes(opt.label)
            : draftIndices.includes(oi);
          const cbId = `q${qi}-cb-${oi}`;
          const cbComp = {
            id: cbId,
            component: "CheckBox",
            label: clip(parsedOpts[oi].label, 240),
            value: { "@path": `/q${qi}/${optKey}` },
          };
          if (showError && !errorAttached && qi === lastQi && oi === opts.length - 1) {
            dataModel.ok = false;
            cbComp["@checks"] = [{ condition: { "@path": "/ok" }, message: cleanError }];
            errorAttached = true;
          }
          components.push(cbComp);
          if (opt.description) {
            const descId = `q${qi}-desc-${oi}`;
            const wrapId = `q${qi}-opt-${oi}`;
            components.push({
              id: descId,
              component: "Text",
              variant: "caption",
              text: clip(opt.description, 480),
            });
            components.push({
              id: wrapId,
              component: "Column",
              children: [cbId, descId],
            });
            optWrapIds.push(wrapId);
          } else {
            optWrapIds.push(cbId);
          }
        }
        const listId = `q${qi}-list`;
        components.push({
          id: listId,
          component: "List",
          direction: "vertical",
          children: optWrapIds,
        });
        bodyChildren.push(listId);
      }
      if (mode === "answered" && ans?.customText) {
        const customId = `q${qi}-custom`;
        components.push({ id: customId, component: "Text", variant: "caption", text: `Other: ${clip(ans.customText, 480)}` });
        bodyChildren.push(customId);
      } else if (mode === "answered" && ans?.kind === "unanswered") {
        const unansId = `q${qi}-unans`;
        components.push({ id: unansId, component: "Text", variant: "caption", text: "Skipped" });
        bodyChildren.push(unansId);
      }
    } else if (opts.length > 0) {
      let chosenValues = [];
      if (mode === "answered" && Array.isArray(ans?.selected) && ans.selected.length > 0) {
        const idx = opts.findIndex((o) => o.label === ans.selected[0]);
        if (idx >= 0) chosenValues = [String(idx)];
      } else if (
        (mode === "live_interactive" || mode === "live_stopped")
        && twoStep
        && Number.isInteger(draftForQ)
        && draftForQ >= 0
        && draftForQ < opts.length
      ) {
        chosenValues = [String(draftForQ)];
      }
      qData.selected = chosenValues;

      const pickerOptions = parsedOpts.map((p, oi) => ({
        label: clip(p.label, 240),
        value: String(oi),
      }));
      const optionDetails = opts
        .map((o, oi) => {
          const description = o.description ? clip(o.description, 480) : undefined;
          const recommended = parsedOpts[oi].recommended ? true : undefined;
          if (description === undefined && recommended === undefined) return null;
          return {
            value: String(oi),
            ...(description !== undefined ? { description } : {}),
            ...(recommended ? { recommended: true } : {}),
          };
        })
        .filter(Boolean);

      const extensions = {};
      if (optionDetails.length > 0) extensions[A2UI_OPTION_DETAILS] = optionDetails;
      if (!isInteractive) extensions[A2UI_READ_ONLY] = true;

      const pickerId = `q${qi}-pick`;
      const pickerComp = {
        id: pickerId,
        component: "ChoicePicker",
        variant: "mutuallyExclusive",
        options: pickerOptions,
        value: { "@path": `/q${qi}/selected` },
        ...(Object.keys(extensions).length > 0 ? { "@metadata": { extensions } } : {}),
      };
      if (showError && !errorAttached && qi === lastQi) {
        dataModel.ok = false;
        pickerComp["@checks"] = [{ condition: { "@path": "/ok" }, message: cleanError }];
        errorAttached = true;
      }
      components.push(pickerComp);
      bodyChildren.push(pickerId);

      if (mode === "answered" && ans?.kind === "custom" && ans.customText) {
        const customId = `q${qi}-custom`;
        components.push({ id: customId, component: "Text", variant: "caption", text: `Answer: ${clip(ans.customText, 480)}` });
        bodyChildren.push(customId);
      } else if (mode === "answered" && ans?.kind === "unanswered") {
        const unansId = `q${qi}-unans`;
        components.push({ id: unansId, component: "Text", variant: "caption", text: "Skipped" });
        bodyChildren.push(unansId);
      }
    } else if (mode === "answered" && ans?.raw) {
      const freeId = `q${qi}-free-ans`;
      components.push({ id: freeId, component: "Text", variant: "body", text: `Answer: ${clip(ans.raw, 480)}` });
      bodyChildren.push(freeId);
    } else if (mode === "live_terminal" || mode === "live_stopped") {
      const freeNoteId = `q${qi}-free-note`;
      components.push({ id: freeNoteId, component: "Text", variant: "caption", text: "Free-text response — answer in the terminal." });
      bodyChildren.push(freeNoteId);
    }

    if (mode === "answered" && ans?.notes) {
      const noteId = `q${qi}-note`;
      components.push({ id: noteId, component: "Text", variant: "caption", text: `Note: ${clip(ans.notes, 320)}` });
      bodyChildren.push(noteId);
    }
  }

  if (showError && !errorAttached) {
    components.push({ id: "error-line", component: "Text", variant: "caption", text: cleanError });
    bodyChildren.push("error-line");
  }

  // Footer: chosen summary, cancellation note, waiting note, Submit actions, or jump button.
  if (mode === "answered") {
    const summary = answerSummaryText(question);
    if (summary) {
      components.push({ id: "summary", component: "Text", variant: "caption", text: summary });
      bodyChildren.push("summary");
    }
    if (question.globalNote && summary !== `Note: ${clip(question.globalNote, 320)}`) {
      components.push({ id: "global-note", component: "Text", variant: "caption", text: `Global note: ${clip(question.globalNote, 320)}` });
      bodyChildren.push("global-note");
    }
  } else if (mode === "cancelled") {
    components.push({ id: "status-cancel", component: "Text", variant: "caption", text: "Question cancelled." });
    bodyChildren.push("status-cancel");
    if (question.globalNote) {
      components.push({ id: "global-note", component: "Text", variant: "caption", text: `Global note: ${clip(question.globalNote, 320)}` });
      bodyChildren.push("global-note");
    }
  } else if (mode === "live_interactive" && (sending || waiting)) {
    components.push({
      id: "status-wait",
      component: "Text",
      variant: "caption",
      text: sending
        ? (rawSingleClick ? "Sending key to terminal…" : "Sending answers to terminal…")
        : (rawSingleClick ? "Key sent — waiting for transcript…" : "Answers sent — waiting for transcript…"),
    });
    bodyChildren.push("status-wait");
  } else if (isMultiForm) {
    dataModel.canSubmit = Boolean(canSubmit);
    components.push({ id: "submit-label", component: "Text", variant: "body", text: picked ? "Send answer" : "Submit" });
    const submitBtn = {
      id: SUBMIT_ANSWERS_BUTTON_ID,
      component: "Button",
      variant: "primary",
      child: "submit-label",
      action: { event: { name: "submit_answers", context: {} } },
    };
    if (!canSubmit) {
      submitBtn["@checks"] = [{
        condition: { "@path": "/canSubmit" },
        message: picked ? "Select an option to send." : "Select an answer for each question to submit.",
      }];
    }
    components.push(submitBtn);
    components.push({ id: "jump-label", component: "Text", variant: "body", text: "Answer in the terminal" });
    components.push({
      id: JUMP_TERMINAL_BUTTON_ID,
      component: "Button",
      variant: "borderless",
      child: "jump-label",
      action: { event: { name: "open_terminal", context: {} } },
    });
    components.push({
      id: "actions-row",
      component: "Row",
      justify: "spaceBetween",
      align: "start",
      children: [SUBMIT_ANSWERS_BUTTON_ID, JUMP_TERMINAL_BUTTON_ID],
    });
    bodyChildren.push("actions-row");
  } else if (mode === "live_stopped") {
    // Decision 5: offer ONLY "Finish in the terminal". No Submit button, no retry button.
    components.push({ id: "jump-label", component: "Text", variant: "body", text: "Finish in the terminal" });
    components.push({
      id: JUMP_TERMINAL_BUTTON_ID,
      component: "Button",
      variant: "default",
      child: "jump-label",
      action: { event: { name: "open_terminal", context: {} } },
    });
    components.push({
      id: "term-row",
      component: "Row",
      justify: "start",
      align: "center",
      children: [JUMP_TERMINAL_BUTTON_ID],
    });
    bodyChildren.push("term-row");
  } else if (mode === "live_terminal") {
    components.push({ id: "jump-label", component: "Text", variant: "body", text: "Answer in the terminal" });
    components.push({
      id: JUMP_TERMINAL_BUTTON_ID,
      component: "Button",
      variant: "default",
      child: "jump-label",
      action: { event: { name: "open_terminal", context: {} } },
    });
    components.push({
      id: "term-row",
      component: "Row",
      justify: "start",
      align: "center",
      children: [JUMP_TERMINAL_BUTTON_ID],
    });
    bodyChildren.push("term-row");
  }

  components.push({ id: "body", component: "Column", children: bodyChildren });
  components.push({ id: "root", component: "Card", child: "body" });

  const frame = JSON.stringify({
    version: A2UI_VERSION,
    createSurface: {
      surfaceId: "q",
      catalogId: A2UI_BASIC_CATALOG,
      components,
      dataModel,
    },
  });

  const surfaces = new Surfaces();
  const applied = surfaces.apply(frame);
  if (!applied.ok) {
    // Fallback minimal read-only card so rendering never throws or vanishes on unexpected input.
    const fallback = new Surfaces();
    fallback.apply(JSON.stringify({
      version: A2UI_VERSION,
      createSurface: {
        surfaceId: "q",
        catalogId: A2UI_BASIC_CATALOG,
        components: [
          { id: "fb-text", component: "Text", variant: "body", text: clip(questions[0].question, 400) },
          { id: "root", component: "Card", child: "fb-text" },
        ],
        dataModel: {},
      },
    }));
    const surface = fallback.get("q");
    return {
      surface,
      tree: surfaceTree(surface),
      mode: "stale",
      interactive: false,
      singleClick,
      twoStep,
      multiForm: false,
      canSubmit: false,
      fallback: true,
      optionMeta,
    };
  }

  const surface = surfaces.get("q");
  return {
    surface,
    tree: surfaceTree(surface),
    mode,
    interactive: isInteractive,
    singleClick,
    twoStep,
    multiForm: isMultiForm,
    canSubmit,
    fallback: false,
    optionMeta,
  };
}
