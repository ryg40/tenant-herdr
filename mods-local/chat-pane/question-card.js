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
  isDraftComplete,
  isSingleClickQuestion,
} from "../_lib/question-keys.js";

const MAX_QUESTIONS = 12;
const MAX_OPTIONS = 12;

export const JUMP_TERMINAL_BUTTON_ID = "jump-terminal";
export const SUBMIT_ANSWERS_BUTTON_ID = "submit-answers";
export const LIVE_PICKER_ID = "q0-pick";

function clip(text, max) {
  const s = String(text ?? "").trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1))}…`;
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
}) {
  const question = item?.question;
  if (!question || !Array.isArray(question.questions) || question.questions.length === 0) {
    return null;
  }

  const questions = question.questions.slice(0, MAX_QUESTIONS);
  const answers = Array.isArray(question.answers) ? question.answers : [];
  const singleClick = isSingleClickQuestion(question);
  const isInteractive = mode === "live_interactive" && !sending && !waiting;
  const isMultiForm = mode === "live_interactive" && !singleClick;
  const canSubmit = isMultiForm && isInteractive && isDraftComplete(question, draftPicks);
  const rawError = mode === "live_stopped"
    ? (typeof errorText === "string" && errorText.trim() ? errorText : STOPPED_MID_SEQUENCE_LINE)
    : errorText;
  const cleanError = typeof rawError === "string" && rawError.trim() ? clip(rawError, 260) : null;
  const showError = Boolean(cleanError && (mode === "live_interactive" || mode === "live_stopped"));

  const components = [];
  const bodyChildren = [];
  const dataModel = {};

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
            label: clip(opt.label, 240),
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
        && !singleClick
        && Number.isInteger(draftForQ)
        && draftForQ >= 0
        && draftForQ < opts.length
      ) {
        chosenValues = [String(draftForQ)];
      }
      qData.selected = chosenValues;

      const pickerOptions = opts.map((o, oi) => ({
        label: clip(o.label, 240),
        value: String(oi),
      }));
      const optionDetails = opts
        .map((o, oi) => (o.description ? { value: String(oi), description: clip(o.description, 480) } : null))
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
        ? (singleClick ? "Sending key to terminal…" : "Sending answers to terminal…")
        : (singleClick ? "Key sent — waiting for transcript…" : "Answers sent — waiting for transcript…"),
    });
    bodyChildren.push("status-wait");
  } else if (isMultiForm) {
    dataModel.canSubmit = Boolean(canSubmit);
    components.push({ id: "submit-label", component: "Text", variant: "body", text: "Submit" });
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
        message: "Select an answer for each question to submit.",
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
      multiForm: false,
      canSubmit: false,
      fallback: true,
    };
  }

  const surface = surfaces.get("q");
  return {
    surface,
    tree: surfaceTree(surface),
    mode,
    interactive: isInteractive,
    singleClick,
    multiForm: isMultiForm,
    canSubmit,
    fallback: false,
  };
}
