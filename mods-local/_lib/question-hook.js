// Pure question-hook checks for the bridge and the desktop card. No Node or app host APIs.
import { utf8Bytes } from "./a2ui/surfaces.js";
import { callIdFits, cleanQuestions, okText, piQuestions } from "./question-record.js";
import { claudeQuestionResult } from "./transcript.js";

const REQ_ID_RE = /^req_[0-9a-f]{32}$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const validIso = (v) => typeof v === "string" && ISO_TS_RE.test(v) && Number.isFinite(Date.parse(v));

// A pending question record, with each text checked again.
export function sanitizeQuestionRecord(raw, terminal, session) {
  if (raw?.kind !== "question") return null;
  const { id, tool_call_id: call, created_at: created, expires_at: expires } = raw;
  const questions = cleanQuestions(raw.questions);
  if (!["pi", "claude"].includes(raw.agent) || raw.status !== "pending" || raw.terminal !== terminal || raw.session !== session
    || typeof id !== "string" || !REQ_ID_RE.test(id) || !callIdFits(call, utf8Bytes) || !questions || !validIso(created) || !validIso(expires)) return null;
  return { id, session, terminal, kind: "question", agent: raw.agent, status: "pending", tool_call_id: call, questions, created_at: created, expires_at: expires };
}

/** The lease of question record `rec` of spool read `spool` on the local clock (`performance.now()`).
 *  The host samples `nowMs` after the read starts (`sentAtMs`): a slow start or reply makes this lease
 *  shorter, never longer. RequestTracker.sync and list.mjs both use it. */
export const piLeaseMs = (spool, rec) => spool.sentAtMs + Date.parse(rec.expires_at) - spool.nowMs;

/** The question record of the running call `toolCallId`, when it is pending and not expired on the host clock.
 *  The reader gives the newest record of each call, so a record of another call hides none. */
export function selectQuestionRecord(records, { call, nowMs = Date.now() }) {
  const agent = call.question.harness === "claude" ? "claude" : "pi";
  const rec = records.find((r) => r.kind === "question" && r.agent === agent && r.tool_call_id === call.id);
  if (rec && agent === "claude") {
    // Both conversions produce the same canonical field order, including optional descriptions.
    const expected = piQuestions(call.question.questions);
    if (call.tool !== "AskUserQuestion" || !expected
        || JSON.stringify(expected) !== JSON.stringify(cleanQuestions(rec.questions))) return null;
  }
  return rec?.status === "pending" && Date.parse(rec.expires_at) > nowMs ? rec : null;
}

export const NO_ANSWERS_REASON = "no answers";
export const NO_SUCH_QUESTION_REASON = "no such question";
export const TWO_ANSWERS_REASON = "a question has two answers";
export const NOT_AN_OPTION_REASON = "a label is not an option of the question";
export const ONE_LABEL_REASON = "a single-select question needs exactly one label";
export const SOME_LABEL_REASON = "a multi-select question needs at least one label";
export const UNANSWERED_REASON = "a question has no answer";
// Hook answers keep labels and text separate.
export const TWO_LABELS_REASON = "a label is given twice";
export const TYPED_TEXT_REASON = "the typed answer is not valid";
// How long an answer waits for its question.answered line.
export const ANSWER_WAIT_MS = 15_000;

// The answers for a question record (the `questions` of its line), in
// the form of the answer file: { answers } or { reason }. Each question one time; labels of that question with
// no repeat; one choice: one label or a typed text; several: at least one of them. Nothing is cut.
export function hookAnswersOf(answers, questions) {
  if (!Array.isArray(answers) || answers.length === 0) return { reason: NO_ANSWERS_REASON };
  const out = questions.map(() => undefined);
  for (const answer of answers) {
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) return { reason: NO_SUCH_QUESTION_REASON };
    const index = answer.question_index;
    if (!Number.isSafeInteger(index) || index < 0 || index >= questions.length) return { reason: NO_SUCH_QUESTION_REASON };
    if (out[index] !== undefined) return { reason: TWO_ANSWERS_REASON };
    const { multi_select: multi, options } = questions[index];
    const text = answer.custom_text ?? null;
    if (text !== null && !okText(text, 2_000)) return { reason: TYPED_TEXT_REASON };
    const { selected } = answer;
    if (!Array.isArray(selected)) return { reason: multi ? SOME_LABEL_REASON : ONE_LABEL_REASON };
    if (selected.some((label) => !options.some((option) => option.label === label))) return { reason: NOT_AN_OPTION_REASON };
    if (new Set(selected).size !== selected.length) return { reason: TWO_LABELS_REASON };
    const count = selected.length + (text === null ? 0 : 1);
    if (count === 0 || (!multi && count !== 1)) return { reason: multi ? SOME_LABEL_REASON : ONE_LABEL_REASON };
    out[index] = { question_index: index, selected: [...selected], custom_text: text };
  }
  if (out.includes(undefined)) return { reason: UNANSWERED_REASON };
  return { answers: out };
}

export function matchesClaudeResult(question, { session, answers }) {
  const raw = claudeQuestionResult(question);
  if (raw?.source !== "hook" || (raw.sessionId !== undefined && raw.sessionId !== session)
    || (raw.session_id !== undefined && raw.session_id !== session)
    || (raw.session !== undefined && raw.session !== session)
    || !raw.answers || typeof raw.answers !== "object" || Array.isArray(raw.answers)
    || Object.keys(raw.answers).length !== answers.length) return false;
  return answers.every(({ question_index, selected, custom_text }) => {
    const key = question.questions[question_index].question;
    const joined = custom_text === null ? selected : [...selected, custom_text];
    return Object.hasOwn(raw.answers, key) && raw.answers[key] === joined.join(", ");
  });
}
