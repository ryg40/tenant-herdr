// Question bounds shared by the Pi publisher, the bridge and the desktop card.
// Each C0 character but tab and new line, DEL and C1: they can drive the terminal.
const BAD_TEXT_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]/u;
// The length first: a long text is refused before it is read.
const okRaw = (v, max) => typeof v === "string" && v.length <= 2 * max && !BAD_TEXT_RE.test(v) && [...v].length <= max;
export const okText = (v, max, nullable = false) => (v == null ? nullable : okRaw(v, max) && v.trim() !== "");
// An optional text of a call: null when absent or blank, undefined when the raw text breaks a rule.
const optText = (v, max) => (v == null ? null : !okRaw(v, max) ? undefined : v.trim() === "" ? null : v);

/** The tool call ID of a record: 1 to 1,024 bytes, no control character. */
export const callIdFits = (v, bytes) => typeof v === "string" && v.length > 0
  && !/[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(v) && bytes(v) <= 1_024;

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
