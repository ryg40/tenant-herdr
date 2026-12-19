// Pure terminal-screen verifier for multi-question and multi-select question cards.
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.
//
// Reads a live terminal screen via `hc read --json --lines 0 -- <address>` and verifies with a
// fail-closed harness-specific parser (Claude Code `AskUserQuestion` or Pi + rpiv
// `ask_user_question`) that the screen shows THIS exact transcript question call at its start
// (or at an expected mid-sequence transition step). Any unknown layout, clipped tab bar, wrapped tab
// bar (except the Ask form of Claude Code 2.1.339, 2.1.346 and 2.1.352, whose tab bar may take up to 4
// lines), clipped option, scrolled view, checked box, answered tab, moved cursor, open notes/input
// editor, Review step, alternate program, or incomplete read returns `{ ok: false }` so zero keys
// go out.

export const SCREEN_STDOUT_LIMIT = 1048576;

export const SCREEN_UNREADABLE_LINE =
  "Could not read the terminal screen. Nothing was sent. Answer in the terminal.";
export const SCREEN_REVIEW_ACTIVE_LINE =
  "The terminal dialog is already at the Submit step. Nothing was sent. Answer in the terminal.";
export const SCREEN_CHECKED_BOX_LINE =
  "A box is already checked in the terminal. Nothing was sent. Answer in the terminal.";
export const SCREEN_PAST_START_LINE =
  "The terminal dialog is past its start. Nothing was sent. Answer in the terminal.";
export const SCREEN_CURSOR_MOVED_LINE =
  "The cursor in the terminal is not on option 1. Move it back, then send again.";
export const SCREEN_OTHER_MODIFIED_LINE =
  "A typed answer is open in the terminal.";
export const SCREEN_SCROLLED_LINE =
  "The terminal view is scrolled up. Scroll it to the bottom, then send again.";
export const SCREEN_TRANSCRIPT_OPEN_LINE =
  "The transcript view (ctrl+o) is open in the terminal.";
export const SCREEN_UNRECOGNIZED_LINE =
  "Could not confirm this dialog is at its start on screen. Nothing was sent. Answer in the terminal.";

// Fixed safe reason codes returned by verifyQuestionScreenRead / readQuestionScreen.
// Never includes terminal screen text.
export const SCREEN_REASON_CODES = Object.freeze([
  "screen_unreadable",
  "screen_invalid_json",
  "screen_incomplete",
  "screen_not_exact",
  "screen_empty",
  "screen_control_chars",
  "screen_read_error",
  "screen_scrolled",
  "screen_cursor_moved",
  "screen_other_modified",
  "screen_transcript_open",
  "screen_review_active",
  "screen_checked_box",
  "screen_question_answered",
  "screen_wrong_question",
  "screen_question_mismatch",
  "screen_option_mismatch",
  "screen_checkbox_mismatch",
  "screen_unexpected_trailing",
  "screen_missing_header",
  "screen_tab_mismatch",
  "screen_header_mismatch",
  "screen_review_mismatch",
  "screen_ambiguous_questions",
  "screen_unrecognized",
  "unproven_harness",
]);
const SCREEN_REASON_CODE_SET = new Set(SCREEN_REASON_CODES);

export function isScreenReasonCode(code) {
  return typeof code === "string" && SCREEN_REASON_CODE_SET.has(code);
}

const RULE_LINE_RE = /^\s*─{20,}\s*$/;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const SINGLE_OPT_RE = /^(\s*)(❯)?\s*([1-9][0-9]?)\.\s+(.+)$/;
const MULTI_OPT_RE = /^(\s*)(❯)?\s*([1-9][0-9]?)\.\s+\[([ ✔✓xX])\]\s+(.+)$/;
const COMMIT_ROW_RE = /^(\s*)(❯)?\s*(Submit|Next)\s*$/;
const SCROLL_INFO_RE = /^\s*\(\d+\/\d+\)\s*$/;
const OVERFLOW_GLYPH_RE = /[↑↓↕]/;
const SUBMIT_ANSWERS_RE = /^(\s*)(❯)?\s*1\.\s+Submit answers\s*$/;
const CANCEL_ANSWERS_RE = /^(\s*)(❯)?\s*2\.\s+Cancel\s*$/;
// A terminal behind the chat view can be about 70 columns wide: a question text of about 300 characters
// takes 5 lines there. The exact comparison of the joined text is the guard; this is only a bound.
const MAX_QUESTION_WRAP_LINES = 12;
const MAX_DESCRIPTION_WRAP_LINES = 8;
// Claude Code (2.1.331 to 2.1.352 at least) draws a dim left bar and one space before each line of a
// question text that holds a newline or is wider than 80 cells, on its question step and before its
// Review heading. Accepted only there, on every line of that text at once.
const CLAUDE_GUTTER = "│ ";
// Claude Code 2.1.339 draws the dialog in a new form (the Ask form): below the last rule
// `Ask · <header>` for one question, or the tab bar `Ask  <h1>   <h2>   Submit` (` ✔` after each
// answered header; in a narrow terminal it goes on over more lines); no rule below the options; the
// last row `Type something else`; and a footer that starts with `↑/↓ to navigate` and names the step.
// Claude Code 2.1.346 and 2.1.352 draw the same Ask form and write the key names of each footer in
// lower case; in a narrow terminal they cut the footer (CLAUDE_ASK_NARROW_FOOTERS). A step accepts
// only the exact footer of that step in one of these clients, never a mix of the two.
const CLAUDE_ASK_FOOTER_START = "↑/↓ to navigate";
const CLAUDE_ASK_FOOTER_SETS = Object.freeze([
  // Claude Code 2.1.339.
  Object.freeze({
    single: "↑/↓ to navigate · Enter to select · Esc to cancel",
    multi: "↑/↓ to navigate · Space to toggle · Esc to cancel",
    // One multi-select question with the cursor on its Submit row (after Tab).
    submit: "↑/↓ to navigate · Enter to confirm · Esc to cancel",
    // Several questions: a single-select question or the Review step, then a multi-select question.
    tabsSingle: "↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel",
    tabsMulti: "↑/↓ to navigate · ←/→ to switch · Space to toggle · Esc to cancel",
  }),
  // Claude Code 2.1.346 (70 columns, 2026-12-12) and 2.1.352 (188 and 70 columns, 2026-12-17).
  Object.freeze({
    single: "↑/↓ to navigate · enter to select · esc to cancel",
    multi: "↑/↓ to navigate · space to toggle · esc to cancel",
    submit: "↑/↓ to navigate · enter to confirm · esc to cancel",
    tabsSingle: "↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel",
    tabsMulti: "↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel",
  }),
]);

// Claude Code 2.1.346 and 2.1.352 in a terminal too narrow for the whole footer of a step: they
// leave out the first hint, then the next one, until the rest fits (`↑/↓ to navigate`, then
// `←/→ to switch`); the hint of the step and `esc to cancel` stay. With its indent, the whole
// footer takes 67 cells for several questions, 51 or 52 for one. Real screens (2.1.346 on
// 2026-12-13; 2.1.352 on 2026-12-17): cut at 64, 52, 46 and 40 columns, whole at 70 columns and
// wider.
const CLAUDE_ASK_NARROW_FOOTERS = Object.freeze({
  single: Object.freeze(["enter to select · esc to cancel"]),
  multi: Object.freeze(["space to toggle · esc to cancel"]),
  submit: Object.freeze(["enter to confirm · esc to cancel"]),
  tabsSingle: Object.freeze(["←/→ to switch · enter to select · esc to cancel", "enter to select · esc to cancel"]),
  tabsMulti: Object.freeze(["←/→ to switch · space to toggle · esc to cancel", "space to toggle · esc to cancel"]),
});

// Claude Code 2.1.352 full-screen viewport scrolled up: replaces the dialog footer with this exact
// pill while the dialog rows above it can remain visible. Never passes as ok; triggers one guarded
// scroll-to-bottom recovery only when all dialog rows for the expected step are otherwise in place.
const CLAUDE_ASK_SCROLLED_FOOTER = "Waiting for your answer (ctrl+end) ↓";

// Claude Code 2.1.339, 2.1.346 and 2.1.352 footers when the custom-answer row ("Type something else")
// is focused. Never passes as ok; lets verifyClaudeAskScreen inspect the body to report whether the
// cursor moved onto the untouched row (`screen_cursor_moved`) or a typed draft is open
// (`screen_other_modified`).
const CLAUDE_ASK_OTHER_FOOTERS = Object.freeze(new Set([
  "↑/↓ to navigate · Enter to submit · ctrl+g to edit in nano · Esc to cancel",
  "↑/↓ to navigate · Enter to confirm · ctrl+g to edit in nano · Esc to cancel",
  "Enter to submit · ctrl+g to edit in nano · Esc to cancel",
  "Enter to confirm · ctrl+g to edit in nano · Esc to cancel",
  "↑/↓ to navigate · enter to submit · ctrl+g to edit in nano · esc to cancel",
  "↑/↓ to navigate · enter to confirm · ctrl+g to edit in nano · esc to cancel",
  "enter to submit · ctrl+g to edit in nano · esc to cancel",
  "enter to confirm · ctrl+g to edit in nano · esc to cancel",
]));

// Claude Code detailed transcript view (ctrl+o) while a dialog is waiting (188, 70 and 46 cols).
const CLAUDE_TRANSCRIPT_PREFIX = "dialog waiting · Showing detailed transcript";
const CLAUDE_TRANSCRIPT_MIN_PREFIX_LEN = "dialog waiting · Showing ".length;

// True when `footer` is exactly the footer of step `kind` (a key of CLAUDE_ASK_FOOTER_SETS) in
// one client, whole or cut in a narrow terminal (CLAUDE_ASK_NARROW_FOOTERS).
function isAskFooter(footer, kind) {
  return CLAUDE_ASK_FOOTER_SETS.some((set) => set[kind] === footer)
    || (CLAUDE_ASK_NARROW_FOOTERS[kind] ?? []).includes(footer);
}

// True when `footer` is one of the exact open custom-answer footers of Claude Code 2.1.339/346/352.
function isAskOtherFooter(footer) {
  return CLAUDE_ASK_OTHER_FOOTERS.has(footer);
}

// True when the last line of a screen selects the Ask form: a footer that starts with
// `↑/↓ to navigate`, a cut footer of 2.1.346/2.1.352, or an open custom-answer footer.
function isAskFormFooter(footer) {
  return footer.startsWith(CLAUDE_ASK_FOOTER_START)
    || Object.values(CLAUDE_ASK_NARROW_FOOTERS).some((forms) => forms.includes(footer))
    || isAskOtherFooter(footer);
}

// True when the last line shows Claude Code's detailed transcript view (ctrl+o) while waiting.
function isClaudeTranscriptFooter(footer) {
  return footer === CLAUDE_TRANSCRIPT_PREFIX
    || footer.startsWith(`${CLAUDE_TRANSCRIPT_PREFIX} · `)
    || (footer.endsWith("…")
      && footer.length >= CLAUDE_TRANSCRIPT_MIN_PREFIX_LEN
      && CLAUDE_TRANSCRIPT_PREFIX.startsWith(footer.slice(0, -1)));
}

const CLAUDE_ASK_OTHER = "Type something else";
const CLAUDE_ASK_MARK = " ✔";
// Four headers of 12 characters take 2 lines at 70 columns.
const MAX_ASK_TAB_LINES = 4;
// Claude Code 2.1.352 in plan mode (`--permission-mode plan`) draws `  Planning: <path>` and one
// blank line immediately below the top rule, above `  Ask · <header>` or the Ask tab bar. At 70
// and 46 columns a long path wraps onto contiguous 2-space-indented lines (either starting on the
// `Planning:` line or immediately after `  Planning:`), up to 4 lines total.
const MAX_ASK_PLAN_LINES = 4;
const CLAUDE_ASK_PLAN_FIRST_RE = /^  Planning:(?: (\S.*))?$/;
const CLAUDE_ASK_PLAN_CONT_RE = /^  \S/;
const CLAUDE_ASK_PLAN_PATH_RE = /^(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/]|[^/\s\\]+[\\/]).*[^/\\\s]\.md$/;

function askHeadAfterPlanLine(lines, startIdx, lastIdx) {
  const firstRaw = lines[startIdx].trimEnd();
  const m = CLAUDE_ASK_PLAN_FIRST_RE.exec(firstRaw);
  if (!m) return -1;
  let planEnd = startIdx + 1;
  while (planEnd < lastIdx && lines[planEnd].trim() !== "") planEnd += 1;
  const count = planEnd - startIdx;
  // Require 1..MAX_ASK_PLAN_LINES lines, a non-empty path, and exactly one blank line before Ask.
  if (count < 1 || count > MAX_ASK_PLAN_LINES) return -1;
  if (planEnd + 1 >= lastIdx || lines[planEnd].trim() !== "" || lines[planEnd + 1].trim() === "") return -1;
  const parts = [];
  if (m[1] !== undefined) {
    if (m[1].includes("❯") || OVERFLOW_GLYPH_RE.test(m[1])) return -1;
    parts.push(m[1]);
  } else if (count < 2) {
    return -1;
  }
  for (let i = startIdx + 1; i < planEnd; i += 1) {
    const cont = lines[i].trimEnd();
    if (!CLAUDE_ASK_PLAN_CONT_RE.test(cont) || cont.startsWith("  Planning:")) return -1;
    const rest = cont.slice(2);
    if (rest.includes("❯") || OVERFLOW_GLYPH_RE.test(rest)) return -1;
    parts.push(rest);
  }
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i].endsWith(".md")) return -1;
  }
  const pathText = parts.join("");
  if (/\s{2,}/.test(pathText) || !CLAUDE_ASK_PLAN_PATH_RE.test(pathText)) return -1;
  return planEnd + 1;
}

function normText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function fail(reason, error) {
  return { ok: false, reason, error };
}

function splitLines(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
    lines.pop();
  }
  return lines;
}

function findLastRule(lines, beforeIdx = lines.length) {
  for (let i = Math.min(beforeIdx, lines.length) - 1; i >= 0; i -= 1) {
    if (RULE_LINE_RE.test(lines[i])) return i;
  }
  return -1;
}

function nextNonBlank(lines, fromIdx, endIdx = lines.length) {
  for (let i = Math.max(0, fromIdx); i < Math.min(endIdx, lines.length); i += 1) {
    if (lines[i].trim() !== "") return i;
  }
  return -1;
}

function piTabLabel(q, index) {
  const h = normText(q?.header);
  return h || `Q${index + 1}`;
}

function questionBodySignature(q) {
  const opts = Array.isArray(q?.options) ? q.options.map((o) => normText(o?.label)) : [];
  return JSON.stringify([normText(q?.question), Boolean(q?.multiSelect), opts]);
}

function hasAmbiguousLaterQuestion(questions, qi) {
  const sig = questionBodySignature(questions[qi]);
  for (let j = qi + 1; j < questions.length; j += 1) {
    if (questionBodySignature(questions[j]) === sig) return true;
  }
  return false;
}

function expectedAnswerSummary(q, pick) {
  const opts = Array.isArray(q?.options) ? q.options : [];
  if (q?.multiSelect) {
    if (!Array.isArray(pick) || pick.length === 0) return null;
    const sorted = [...pick].sort((a, b) => a - b);
    const labels = [];
    for (const idx of sorted) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= opts.length) return null;
      labels.push(normText(opts[idx]?.label));
    }
    return labels.join(", ");
  }
  if (!Number.isInteger(pick) || pick < 0 || pick >= opts.length) return null;
  return normText(opts[pick]?.label);
}

/**
 * CLI args for `hc` to read only the live screen (no scrollback history) of `address` as JSON.
 * Uses `--` so an address starting with `-` is never parsed as an option.
 */
export function questionScreenReadArgs(address) {
  const addr = typeof address === "string" ? address.trim() : "";
  if (!addr || /[\r\n]/.test(addr)) return null;
  return ["read", "--json", "--lines", "0", "--", addr];
}

/**
 * Strictly parse an `hc read --json --lines 0 -- <address>` result.
 * Requires exit code 0, bounded JSON payload, `complete === true`, `how === "screen"`,
 * non-empty string `text`, and no raw terminal control/escape bytes.
 */
export function parseQuestionScreenRead(res) {
  if (!res || typeof res !== "object") {
    return fail("screen_unreadable", SCREEN_UNREADABLE_LINE);
  }
  if (res.code !== 0 || typeof res.stdout !== "string" || res.stdout.length === 0 || res.stdout.length > SCREEN_STDOUT_LIMIT) {
    return fail("screen_unreadable", SCREEN_UNREADABLE_LINE);
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    return fail("screen_invalid_json", SCREEN_UNREADABLE_LINE);
  }
  return validateParsedScreenObject(parsed);
}

function validateParsedScreenObject(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return fail("screen_invalid_json", SCREEN_UNREADABLE_LINE);
  }
  if (parsed.complete !== true) {
    return fail("screen_incomplete", SCREEN_UNREADABLE_LINE);
  }
  if (parsed.how !== "screen") {
    return fail("screen_not_exact", SCREEN_UNREADABLE_LINE);
  }
  if (typeof parsed.text !== "string" || parsed.text.trim().length === 0) {
    return fail("screen_empty", SCREEN_UNREADABLE_LINE);
  }
  if (CONTROL_CHAR_RE.test(parsed.text)) {
    return fail("screen_control_chars", SCREEN_UNREADABLE_LINE);
  }
  return { ok: true, text: parsed.text, how: parsed.how, complete: true };
}

/**
 * Read the bound terminal's active screen via `hc read --json --lines 0 -- <address>`.
 */
export async function readQuestionScreen({ address, hcFn }) {
  const args = questionScreenReadArgs(address);
  if (!args || typeof hcFn !== "function") {
    return fail("screen_unreadable", SCREEN_UNREADABLE_LINE);
  }
  try {
    const res = await hcFn(args);
    return parseQuestionScreenRead(res);
  } catch {
    return fail("screen_read_error", SCREEN_UNREADABLE_LINE);
  }
}

function isDescriptionLine(line) {
  if (!/^\s{2,}\S/.test(line)) return false;
  if (line.includes("❯")) return false;
  if (SINGLE_OPT_RE.test(line) || MULTI_OPT_RE.test(line)) return false;
  if (SCROLL_INFO_RE.test(line)) return false;
  const t = normText(line);
  if (t.startsWith("Notes:") || t.startsWith("Note for this answer:") || t.startsWith("Global note:")) {
    return false;
  }
  return true;
}

/**
 * Verify a question body region (between tab bar/header and bottom horizontal rule):
 * - Question prompt text matches `q.question`
 * - Option rows `1..N` match `q.options` in exact order with no clipping or answered `✔` mark
 * - Row `N+1` is untouched `"Type something."` (or `"Type something"` on Claude multi-select)
 * - Multi-select ends with `"Submit"` (1 question) or `"Next"` (2+ questions)
 * - Cursor `❯` is strictly on option `1.` (for `mode === "question"`) or on `Submit` (for
 *   `mode === "submit_row"`)
 * - Checkboxes are all `[ ]` (for `mode === "question"`) or match `selectedSet` exactly (for
 *   `mode === "submit_row"`)
 * - No extra non-blank lines appear after the last expected row (catches notes editor, saved
 *   notes, stacked preview pane, scroll indicators, or extra rows).
 * `otherLabel` and `commitLabel` (Claude Code 2.1.339, 2.1.346 and 2.1.352) name the only label of
 * the custom row and of the row below it; null keeps the labels of the older forms.
 */
function verifyQuestionBody({
  bodyLines,
  questions,
  questionIndex,
  harness,
  mode = "question",
  selectedIndices = null,
  otherLabel = null,
  commitLabel = null,
}) {
  const q = questions[questionIndex];
  const opts = Array.isArray(q?.options) ? q.options : [];
  const n = opts.length;
  if (!q || n < 1 || n > 9) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  // Trim leading and trailing blank lines inside body.
  let start = 0;
  let end = bodyLines.length;
  while (start < end && bodyLines[start].trim() === "") start += 1;
  while (end > start && bodyLines[end - 1].trim() === "") end -= 1;
  const slice = bodyLines.slice(start, end);
  if (slice.length === 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  if (slice.some((l) => normText(l) === "Review your answers")) {
    return fail("screen_review_active", SCREEN_REVIEW_ACTIVE_LINE);
  }

  // Locate option 1 row.
  const firstOptIdx = slice.findIndex((l) => /^\s*(?:❯\s+)?1\.\s+/.test(l));
  if (firstOptIdx <= 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  // Verify question text above option 1.
  let qLines = slice.slice(0, firstOptIdx).map((l) => l.trim()).filter(Boolean);
  if (harness === "claude" && qLines.some((l) => l.startsWith(CLAUDE_GUTTER))) {
    if (!qLines.every((l) => l.startsWith(CLAUDE_GUTTER))) {
      return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
    }
    qLines = qLines.map((l) => l.slice(CLAUDE_GUTTER.length));
  }
  if (qLines.length === 0 || qLines.length > MAX_QUESTION_WRAP_LINES) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  const expectedQ = normText(q.question);
  if (!expectedQ) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  if (qLines.some((l) => OVERFLOW_GLYPH_RE.test(l) && !expectedQ.includes(l))) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  const joinedQ = normText(qLines.join(" "));
  if (joinedQ !== expectedQ) {
    // Distinguish "another question of this same call is active" from an unrelated screen.
    const matchesOtherQ = questions.some((other, idx) => idx !== questionIndex && normText(other?.question) === joinedQ);
    return matchesOtherQ
      ? fail("screen_wrong_question", SCREEN_PAST_START_LINE)
      : fail("screen_question_mismatch", SCREEN_UNRECOGNIZED_LINE);
  }

  const isMulti = Boolean(q.multiSelect);
  // "toggled": a multi-select question between two keys of an answer. The boxes of `selectedIndices`
  // are checked and no other; the cursor is on one authored option row (a digit names its row).
  const toggled = mode === "toggled";
  if (toggled && (!isMulti || !Array.isArray(selectedIndices) || selectedIndices.length === 0)) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  // Each box to check names one authored option, once.
  if (Array.isArray(selectedIndices)) {
    const seen = new Set();
    for (const idx of selectedIndices) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= n || seen.has(idx)) {
        return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
      }
      seen.add(idx);
    }
  }
  const selectedSet = (mode === "submit_row" || toggled) && Array.isArray(selectedIndices)
    ? new Set(selectedIndices)
    : null;
  let cursor = firstOptIdx;
  let sawCheckedBox = false;
  let sawAnsweredMark = false;
  let sawMovedCursor = false;
  let optionPointers = 0;

  // Walk authored options 1..N in exact order.
  for (let oi = 0; oi < n; oi += 1) {
    while (cursor < slice.length && slice[cursor].trim() === "") cursor += 1;
    if (cursor >= slice.length) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

    const line = slice[cursor];
    const expectedNum = oi + 1;
    const expectedLabel = normText(opts[oi]?.label);
    if (!expectedLabel) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

    if (isMulti) {
      const m = MULTI_OPT_RE.exec(line);
      if (!m || Number(m[3]) !== expectedNum) {
        return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
      }
      const hasPointer = Boolean(m[2]);
      const box = m[4];
      const rawLabel = normText(m[5]);
      if (rawLabel !== expectedLabel) {
        return fail("screen_option_mismatch", SCREEN_UNRECOGNIZED_LINE);
      }
      if (mode === "submit_row") {
        if (hasPointer) return fail("screen_cursor_moved", SCREEN_CURSOR_MOVED_LINE);
        const wantChecked = Boolean(selectedSet?.has(oi));
        if (wantChecked ? box !== "✔" : box !== " ") {
          return fail("screen_checkbox_mismatch", SCREEN_UNRECOGNIZED_LINE);
        }
      } else if (toggled) {
        if (selectedSet.has(oi) ? box === " " : box !== " ") {
          return fail("screen_checkbox_mismatch", SCREEN_UNRECOGNIZED_LINE);
        }
        if (hasPointer) optionPointers += 1;
      } else {
        if (box !== " ") sawCheckedBox = true;
        if (oi === 0 ? !hasPointer : hasPointer) sawMovedCursor = true;
      }
    } else {
      const m = SINGLE_OPT_RE.exec(line);
      if (!m || Number(m[3]) !== expectedNum) {
        return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
      }
      const hasPointer = Boolean(m[2]);
      const rawLabel = normText(m[4]);
      if (/^\[[ ✔✓xX]\]/.test(rawLabel)) {
        return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
      }
      if (rawLabel === `${expectedLabel} ✔`) {
        sawAnsweredMark = true;
      } else if (rawLabel !== expectedLabel) {
        return fail("screen_option_mismatch", SCREEN_UNRECOGNIZED_LINE);
      }
      if (oi === 0 ? !hasPointer : hasPointer) sawMovedCursor = true;
    }

    cursor += 1;

    // Skip optional wrapped description lines of this option only when the option has a description.
    const hasDesc = Boolean(normText(opts[oi]?.description));
    let descCount = 0;
    while (cursor < slice.length) {
      const next = slice[cursor];
      if (next.trim() === "") break;
      const nextNum = oi + 2;
      const isNextRow = isMulti
        ? (MULTI_OPT_RE.test(next) && Number(MULTI_OPT_RE.exec(next)[3]) === nextNum)
        : (SINGLE_OPT_RE.test(next) && Number(SINGLE_OPT_RE.exec(next)[3]) === nextNum);
      if (isNextRow) break;
      if (!hasDesc || !isDescriptionLine(next) || descCount >= MAX_DESCRIPTION_WRAP_LINES) {
        return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
      }
      descCount += 1;
      cursor += 1;
    }
  }

  // Row N+1: untouched "Type something." / "Type something" row.
  while (cursor < slice.length && slice[cursor].trim() === "") cursor += 1;
  if (cursor >= slice.length) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  const otherLine = slice[cursor];
  const otherNum = n + 1;
  if (isMulti) {
    const m = MULTI_OPT_RE.exec(otherLine);
    if (!m || Number(m[3]) !== otherNum) {
      return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
    }
    const hasPointer = Boolean(m[2]);
    const box = m[4];
    const label = normText(m[5]);
    const validOther = otherLabel !== null ? label === otherLabel
      : harness === "claude" ? (label === "Type something" || label === "Type something.")
      : label === "Type something.";
    if (!validOther) return fail("screen_other_modified", SCREEN_OTHER_MODIFIED_LINE);
    if (box !== " ") sawCheckedBox = true;
    if (hasPointer) sawMovedCursor = true;
  } else {
    const m = SINGLE_OPT_RE.exec(otherLine);
    if (!m || Number(m[3]) !== otherNum) {
      return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
    }
    const hasPointer = Boolean(m[2]);
    const label = normText(m[4]);
    if (label.endsWith("✔")) {
      sawAnsweredMark = true;
    } else if (label !== (otherLabel ?? "Type something.")) {
      return fail("screen_other_modified", SCREEN_OTHER_MODIFIED_LINE);
    }
    if (hasPointer) sawMovedCursor = true;
  }
  cursor += 1;

  // Multi-select questions also render a commit row: "Submit" (1Q) or "Next" (2+Q). Claude Code
  // 2.1.337 shows "Submit" on the last question of 2+Q too (`last ? "Submit" : "Next"`).
  if (isMulti) {
    while (cursor < slice.length && slice[cursor].trim() === "") cursor += 1;
    if (cursor >= slice.length) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
    const cm = COMMIT_ROW_RE.exec(slice[cursor]);
    const wantCommit = commitLabel !== null ? [commitLabel] : questions.length === 1 ? ["Submit"] : ["Next"];
    if (commitLabel === null && harness === "claude" && questions.length > 1 && questionIndex === questions.length - 1) {
      wantCommit.push("Submit");
    }
    if (!cm || !wantCommit.includes(cm[3])) {
      return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
    }
    const hasPointer = Boolean(cm[2]);
    if (mode === "submit_row") {
      if (!hasPointer) return fail("screen_cursor_moved", SCREEN_CURSOR_MOVED_LINE);
    } else if (hasPointer) {
      sawMovedCursor = true;
    }
    cursor += 1;
  }

  // No unexpected lines may remain before the bottom border (catches notes, scroll info, preview).
  while (cursor < slice.length && slice[cursor].trim() === "") cursor += 1;
  if (cursor < slice.length) {
    return fail("screen_unexpected_trailing", SCREEN_UNRECOGNIZED_LINE);
  }

  if (sawCheckedBox) return fail("screen_checked_box", SCREEN_CHECKED_BOX_LINE);
  if (sawAnsweredMark) return fail("screen_question_answered", SCREEN_PAST_START_LINE);
  if (sawMovedCursor) return fail("screen_cursor_moved", SCREEN_CURSOR_MOVED_LINE);
  // The cursor on the Type something row is an open text field: a digit would go into it.
  if (toggled && optionPointers !== 1) return fail("screen_cursor_moved", SCREEN_CURSOR_MOVED_LINE);

  return { ok: true };
}

function verifyTabBar({ line, questions, answeredCount, uncheckedMark, checkedMark, submitToken, labelOf }) {
  const norm = normText(line);
  const expectedParts = questions.map((q, i) => {
    const label = labelOf(q, i);
    if (!label) return null;
    const mark = i < answeredCount ? checkedMark : uncheckedMark;
    return `${mark} ${label}`;
  });
  if (expectedParts.some((p) => p === null)) {
    return fail("screen_missing_header", SCREEN_UNRECOGNIZED_LINE);
  }
  const expected = `← ${expectedParts.join(" ")} ${submitToken} →`;
  if (norm === expected) return { ok: true };

  // Distinguish "same dialog, but one or more tabs already answered" for clearer messaging.
  if (answeredCount === 0 && norm.startsWith("← ") && norm.endsWith(` ${submitToken} →`)) {
    const normalizedMarks = norm.replaceAll(checkedMark, uncheckedMark);
    if (normalizedMarks === expected) {
      return fail("screen_question_answered", SCREEN_PAST_START_LINE);
    }
  }
  return fail("screen_tab_mismatch", SCREEN_UNRECOGNIZED_LINE);
}

function verifyReviewSummaryLines({ lines, questions, picks, labelOf, claudeGutter = false }) {
  if (!Array.isArray(picks) || picks.length !== questions.length) {
    return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
  }
  const entries = [];
  for (const raw of lines) {
    let t = normText(raw);
    if (!t) continue;
    // Claude Code bars each line of a heading, never an answer line; a mix in one heading is refused.
    const barred = claudeGutter && t.startsWith(CLAUDE_GUTTER);
    if (barred) t = t.slice(CLAUDE_GUTTER.length);
    if (t.startsWith("● ")) {
      entries.push({ heading: t.slice(2).trim(), answer: null, barred });
    } else if (t.startsWith("→ ")) {
      if (barred || entries.length === 0 || entries[entries.length - 1].answer !== null) {
        return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
      }
      entries[entries.length - 1].answer = t.slice(2).trim();
    } else if (entries.length > 0) {
      // Allow wrapped continuation of a long heading or answer, but reject notes lines.
      if (t.startsWith("Notes:") || t.startsWith("Note for this answer:") || t.startsWith("Global note:")) {
        return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
      }
      const cur = entries[entries.length - 1];
      if (cur.answer === null ? barred !== cur.barred : barred) {
        return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
      }
      if (cur.answer === null) cur.heading = `${cur.heading} ${t}`.trim();
      else cur.answer = `${cur.answer} ${t}`.trim();
    } else {
      return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
    }
  }
  if (entries.length !== questions.length) {
    return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
  }
  for (let i = 0; i < questions.length; i += 1) {
    const wantHeading = labelOf(questions[i], i);
    const wantAnswer = expectedAnswerSummary(questions[i], picks[i]);
    if (!wantHeading || !wantAnswer) return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
    if (entries[i].heading !== wantHeading || entries[i].answer !== wantAnswer) {
      return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
    }
  }
  return { ok: true };
}

// The header of one question in the Ask form (Claude Code 2.1.339, 2.1.346 and 2.1.352): `Ask · <header>`.
function verifyAskHeader(head, q) {
  const header = normText(q?.header);
  return header && head === `Ask · ${header}` ? { ok: true } : fail("screen_tab_mismatch", SCREEN_UNRECOGNIZED_LINE);
}

// The tab bar of several questions in the Ask form, its lines joined: `Ask <h1> <h2> ... Submit`
// with ` ✔` after each of the first `answeredCount` headers and after no other one.
function verifyAskTabBar(head, questions, answeredCount) {
  const parts = [];
  for (let i = 0; i < questions.length; i += 1) {
    const header = normText(questions[i]?.header);
    if (!header) return fail("screen_missing_header", SCREEN_UNRECOGNIZED_LINE);
    parts.push(i < answeredCount ? `${header}${CLAUDE_ASK_MARK}` : header);
  }
  const expected = `Ask ${parts.join(" ")} Submit`;
  if (head === expected) return { ok: true };
  const marks = (text) => text.split(CLAUDE_ASK_MARK).length - 1;
  const unmarked = (text) => text.replaceAll(CLAUDE_ASK_MARK, "");
  return unmarked(head) === unmarked(expected) && marks(head) > marks(expected)
    ? fail("screen_question_answered", SCREEN_PAST_START_LINE)
    : fail("screen_tab_mismatch", SCREEN_UNRECOGNIZED_LINE);
}

// The summary of the Review step in the Ask form: one row `<header>:  <answer>` for each question in
// order; a long answer goes on in the rows right below it, indented more than its header row. A notes
// line is refused, as in verifyReviewSummaryLines. Each answer must be the exact text of its pick.
function verifyAskReviewSummary(lines, questions, picks) {
  if (!Array.isArray(picks) || picks.length !== questions.length) {
    return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
  }
  const answers = [];
  let headerIndent = 0;
  let blankAfterRow = false;
  for (const raw of lines) {
    const t = normText(raw);
    if (!t) {
      if (answers.length > 0) blankAfterRow = true;
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    const header = normText(questions[answers.length]?.header);
    if (header && t.startsWith(`${header}: `)) {
      answers.push(t.slice(header.length + 2));
      headerIndent = indent;
      blankAfterRow = false;
    } else if (answers.length > 0) {
      if (blankAfterRow || indent <= headerIndent
          || t.startsWith("Notes:") || t.startsWith("Note for this answer:") || t.startsWith("Global note:")) {
        return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
      }
      answers[answers.length - 1] = `${answers[answers.length - 1]} ${t}`;
    } else {
      return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
    }
  }
  if (answers.length !== questions.length) return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
  for (let i = 0; i < questions.length; i += 1) {
    const want = expectedAnswerSummary(questions[i], picks[i]);
    if (!want || answers[i] !== want) return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
  }
  return { ok: true };
}

// The reasons of a question body that win over a tab bar mismatch: they name the state more exactly.
const BODY_FIRST_REASONS = new Set([
  "screen_checked_box", "screen_wrong_question", "screen_question_answered", "screen_review_active",
]);

/**
 * The Ask form of Claude Code 2.1.339, 2.1.346 and 2.1.352 (see CLAUDE_ASK_FOOTER_SETS), for the steps of
 * verifyClaudeQuestionScreen. The footer must be the one of the step. Differences to the older form:
 * - One multi-select question has no Review step: Tab moves the cursor to its `Submit` row, and
 *   Enter there submits. Its `review` step is that screen: the boxes of `picks[0]` and no other
 *   checked, the cursor on `Submit`.
 * - A multi-select question of several shows `Next`, also the last one.
 * - The Review step of several questions shows `<header>:  <answer>` rows, then `❯ 1. Submit answers`,
 *   `2. Cancel` and the footer.
 */
function verifyClaudeAskScreen({ qs, lines, step }) {
  const lastIdx = lines.length - 1;
  const rawLast = lines[lastIdx].trim();
  const footer = normText(lines[lastIdx]);
  const scrolled = rawLast === CLAUDE_ASK_SCROLLED_FOOTER;
  const otherFooter = isAskOtherFooter(footer);
  const several = qs.length > 1;
  const ruleIdx = findLastRule(lines, lastIdx);
  let headIdx = ruleIdx < 0 ? -1 : nextNonBlank(lines, ruleIdx + 1, lastIdx);
  if (headIdx < 0) return fail("screen_tab_mismatch", SCREEN_UNRECOGNIZED_LINE);
  // Plan mode (`--permission-mode plan`, Claude Code 2.1.352) inserts one `  Planning: <path>`
  // line (wrapped in narrow terminals) and one blank line directly below the top rule.
  if (headIdx === ruleIdx + 1) {
    const afterPlan = askHeadAfterPlanLine(lines, headIdx, lastIdx);
    if (afterPlan >= 0) headIdx = afterPlan;
  }
  // The header or the tab bar runs to the first blank line.
  let bodyIdx = headIdx + 1;
  while (bodyIdx < lastIdx && lines[bodyIdx].trim() !== "") bodyIdx += 1;
  if (bodyIdx - headIdx > (several ? MAX_ASK_TAB_LINES : 1)) return fail("screen_tab_mismatch", SCREEN_UNRECOGNIZED_LINE);
  const head = normText(lines.slice(headIdx, bodyIdx).join(" "));
  const body = lines.slice(bodyIdx, lastIdx);
  const rows = body.filter((l) => l.trim() !== "");
  const submitRow = rows.length >= 2 ? SUBMIT_ANSWERS_RE.exec(rows[rows.length - 2]) : null;
  const cancelRow = rows.length >= 2 ? CANCEL_ANSWERS_RE.exec(rows[rows.length - 1]) : null;
  const isReview = Boolean(submitRow && cancelRow);

  if (step?.kind === "review") {
    if (!several) {
      const picked = Array.isArray(step.picks) && step.picks.length === 1 ? step.picks[0] : null;
      if (!qs[0]?.multiSelect || (!isAskFooter(footer, "submit") && !scrolled) || !Array.isArray(picked) || picked.length === 0) {
        return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
      }
      const headCheck = verifyAskHeader(head, qs[0]);
      if (!headCheck.ok) return headCheck;
      const bodyCheck = verifyQuestionBody({
        bodyLines: body, questions: qs, questionIndex: 0, harness: "claude", mode: "submit_row",
        selectedIndices: picked, otherLabel: CLAUDE_ASK_OTHER, commitLabel: "Submit",
      });
      if (!bodyCheck.ok) return bodyCheck;
      return scrolled ? fail("screen_scrolled", SCREEN_SCROLLED_LINE) : { ok: true };
    }
    if ((!isAskFooter(footer, "tabsSingle") && !scrolled) || !isReview) return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
    if (!submitRow[2] || cancelRow[2]) return fail("screen_cursor_moved", SCREEN_CURSOR_MOVED_LINE);
    const tabCheck = verifyAskTabBar(head, qs, qs.length);
    if (!tabCheck.ok) return tabCheck;
    const submitIdx = body.findLastIndex((l) => SUBMIT_ANSWERS_RE.test(l));
    const summaryCheck = verifyAskReviewSummary(body.slice(0, submitIdx), qs, step.picks);
    if (!summaryCheck.ok) return summaryCheck;
    return scrolled ? fail("screen_scrolled", SCREEN_SCROLLED_LINE) : { ok: true };
  }

  if (step?.kind !== "question" && step?.kind !== "toggled") {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  const qi = step.questionIndex ?? 0;
  if (!Number.isInteger(qi) || qi < 0 || qi >= qs.length) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  if (several && hasAmbiguousLaterQuestion(qs, qi)) {
    return fail("screen_ambiguous_questions", SCREEN_UNRECOGNIZED_LINE);
  }
  if (isReview) return fail("screen_review_active", SCREEN_REVIEW_ACTIVE_LINE);
  const multi = Boolean(qs[qi]?.multiSelect);
  const footerKind = several
    ? (multi ? "tabsMulti" : "tabsSingle")
    : (multi ? "multi" : "single");
  // Another footer: another dialog or step (except the exact scrolled-up footer and open
  // custom-answer footer, whose dialog rows are checked below; neither ever returns ok).
  if (!isAskFooter(footer, footerKind) && !scrolled && !otherFooter) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  const toggled = step.kind === "toggled";
  // A checked box marks its own tab too (seen on 2.1.339, 2.1.346 and 2.1.352).
  const headCheck = several ? verifyAskTabBar(head, qs, toggled ? qi + 1 : qi) : verifyAskHeader(head, qs[0]);
  const bodyCheck = verifyQuestionBody({
    bodyLines: body,
    questions: qs,
    questionIndex: qi,
    harness: "claude",
    mode: toggled ? "toggled" : "question",
    selectedIndices: toggled ? step.checked : null,
    otherLabel: CLAUDE_ASK_OTHER,
    commitLabel: several ? "Next" : "Submit",
  });
  if (!bodyCheck.ok) return BODY_FIRST_REASONS.has(bodyCheck.reason) || headCheck.ok ? bodyCheck : headCheck;
  if (!headCheck.ok) return headCheck;
  if (scrolled) return fail("screen_scrolled", SCREEN_SCROLLED_LINE);
  if (otherFooter) return fail("screen_other_modified", SCREEN_OTHER_MODIFIED_LINE);
  return { ok: true };
}

/**
 * Pure fail-closed verifier for Claude Code `AskUserQuestion` screens (proven on v2.1.333 and,
 * with the `│ ` bar before each line of a question text wider than 80 cells, on v2.1.334; on
 * v2.1.339, v2.1.346 and v2.1.352 in its Ask form, verifyClaudeAskScreen, chosen by its footer).
 * Supports:
 * - `step = { kind: "question", questionIndex }`: verifies active question `questionIndex`
 *   (all earlier tabs `☒`, current and later tabs `☐`, question text + options + untouched
 *   `Type something`, cursor `❯` on option `1.`, no box checked, no `✔` answer mark).
 * - `step = { kind: "toggled", questionIndex, checked }`: as "question" for a multi-select question
 *   between two keys of an answer: exactly the boxes of `checked` (0-based) are checked, and the
 *   cursor is on one authored option row.
 * - `step = { kind: "review", picks }`: verifies Review tab (`☒` on every tab, `Review your
 *   answers`, exact summary of `picks`, and `❯ 1. Submit answers` focused).
 */
export function verifyClaudeQuestionScreen({ question, screenText, step = { kind: "question", questionIndex: 0 } }) {
  const qs = Array.isArray(question?.questions) ? question.questions : [];
  if (qs.length < 1) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  if (typeof screenText !== "string" || !screenText.trim() || CONTROL_CHAR_RE.test(screenText)) {
    return fail("screen_unreadable", SCREEN_UNREADABLE_LINE);
  }
  const lines = splitLines(screenText);
  if (lines.length === 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  const lastIdx = lines.length - 1;
  const lastRaw = lines[lastIdx].trim();
  const lastFooter = normText(lines[lastIdx]);
  if (isClaudeTranscriptFooter(lastFooter)) {
    return fail("screen_transcript_open", SCREEN_TRANSCRIPT_OPEN_LINE);
  }
  if (lines.length < 4) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  // Claude Code 2.1.339, 2.1.346 and 2.1.352: the footer selects the Ask form, so no part of the
  // older form passes there. The exact scrolled-up fullscreen footer enters verifyClaudeAskScreen
  // only to verify that every dialog row is in place before returning `screen_scrolled`.
  if (isAskFormFooter(lastFooter) || lastRaw === CLAUDE_ASK_SCROLLED_FOOTER) {
    return verifyClaudeAskScreen({ qs, lines, step });
  }
  const secondLastIdx = lines.length - 2;
  const isReviewBottom = SUBMIT_ANSWERS_RE.test(lines[secondLastIdx]) && CANCEL_ANSWERS_RE.test(lines[lastIdx]);

  if (step?.kind === "review") {
    if (!isReviewBottom) return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
    const sm = SUBMIT_ANSWERS_RE.exec(lines[secondLastIdx]);
    const cm = CANCEL_ANSWERS_RE.exec(lines[lastIdx]);
    if (!sm?.[2] || cm?.[2]) return fail("screen_cursor_moved", SCREEN_CURSOR_MOVED_LINE);

    const topRuleIdx = findLastRule(lines, secondLastIdx);
    if (topRuleIdx < 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
    const tabIdx = nextNonBlank(lines, topRuleIdx + 1, secondLastIdx);
    if (tabIdx < 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
    const tabCheck = verifyTabBar({
      line: lines[tabIdx],
      questions: qs,
      answeredCount: qs.length,
      uncheckedMark: "☐",
      checkedMark: "☒",
      submitToken: "✔ Submit",
      labelOf: (q) => normText(q?.header),
    });
    if (!tabCheck.ok) return tabCheck;

    const reviewHdrIdx = nextNonBlank(lines, tabIdx + 1, secondLastIdx);
    if (reviewHdrIdx < 0 || normText(lines[reviewHdrIdx]) !== "Review your answers") {
      return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
    }
    return verifyReviewSummaryLines({
      lines: lines.slice(reviewHdrIdx + 1, secondLastIdx),
      questions: qs,
      picks: step.picks,
      labelOf: (q) => normText(q?.question),
      claudeGutter: true,
    });
  }

  if (step?.kind !== "question" && step?.kind !== "toggled") {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  const qi = step.questionIndex ?? 0;
  if (!Number.isInteger(qi) || qi < 0 || qi >= qs.length) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  if (qs.length > 1 && hasAmbiguousLaterQuestion(qs, qi)) {
    return fail("screen_ambiguous_questions", SCREEN_UNRECOGNIZED_LINE);
  }
  if (isReviewBottom) {
    return fail("screen_review_active", SCREEN_REVIEW_ACTIVE_LINE);
  }

  // Last non-blank line must be the Claude Code dialog footer hint.
  const expectedFooter = qs.length === 1
    ? "Enter to select · ↑/↓ to navigate · Esc to cancel"
    : "Enter to select · Tab/Arrow keys to navigate · Esc to cancel";
  if (normText(lines[lastIdx]) !== expectedFooter) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }

  const bottomRuleIdx = findLastRule(lines, lastIdx);
  if (bottomRuleIdx < 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  // Between bottomRuleIdx and footer: only optional unfocused "<N+2>. Chat about this".
  const q = qs[qi];
  const chatNum = (Array.isArray(q?.options) ? q.options.length : 0) + 2;
  const betweenBottom = lines.slice(bottomRuleIdx + 1, lastIdx).filter((l) => l.trim() !== "");
  if (betweenBottom.length > 1) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  let chatLineMatch = null;
  if (betweenBottom.length === 1) {
    chatLineMatch = SINGLE_OPT_RE.exec(betweenBottom[0]);
    if (!chatLineMatch || normText(chatLineMatch[4]) !== "Chat about this") {
      return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
    }
  }

  const topRuleIdx = findLastRule(lines, bottomRuleIdx);
  if (topRuleIdx < 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  const tabIdx = nextNonBlank(lines, topRuleIdx + 1, bottomRuleIdx);
  if (tabIdx < 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  // Check body first when tab bar has answered marks so a checked box or active later question gets its exact reason.
  // One single-select question (seen on v2.1.337): a header line `☐ <header>` with no Submit tab.
  const singleHeader = qs.length === 1 && !qs[0]?.multiSelect;
  const tabCheck = singleHeader
    ? (normText(qs[0]?.header) && normText(lines[tabIdx]) === `☐ ${normText(qs[0].header)}`
      ? { ok: true }
      : fail("screen_tab_mismatch", SCREEN_UNRECOGNIZED_LINE))
    : verifyTabBar({
      line: lines[tabIdx],
      questions: qs,
      // A checked box marks its own tab too (seen on v2.1.337).
      answeredCount: step.kind === "toggled" ? qi + 1 : qi,
      uncheckedMark: "☐",
      checkedMark: "☒",
      submitToken: "✔ Submit",
      labelOf: (item) => normText(item?.header),
    });
  const bodyCheck = verifyQuestionBody({
    bodyLines: lines.slice(tabIdx + 1, bottomRuleIdx),
    questions: qs,
    questionIndex: qi,
    harness: "claude",
    mode: step.kind === "toggled" ? "toggled" : "question",
    selectedIndices: step.kind === "toggled" ? step.checked : null,
  });
  if (!bodyCheck.ok) {
    if (bodyCheck.reason === "screen_checked_box" || bodyCheck.reason === "screen_wrong_question"
        || bodyCheck.reason === "screen_question_answered" || bodyCheck.reason === "screen_review_active") {
      return bodyCheck;
    }
    return tabCheck.ok ? bodyCheck : tabCheck;
  }
  if (!tabCheck.ok) return tabCheck;
  if (chatLineMatch) {
    if (Number(chatLineMatch[3]) !== chatNum) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
    if (chatLineMatch[2]) return fail("screen_cursor_moved", SCREEN_CURSOR_MOVED_LINE);
  }
  return { ok: true };
}

function isPiQuestionFooterHint(line, { multiSelect }) {
  const t = normText(line);
  if (!t.startsWith("Enter to select · ↑/↓ to navigate")) return false;
  if (t.includes("Shift+Enter") || t.includes("Ctrl+U")) return false;
  if (t.includes("n to add a note") && !t.includes("n to add notes")) return false;
  if (t.includes("Review your answers")) return false;
  if (multiSelect && !t.includes("Space to toggle")) return false;
  if (!multiSelect && t.includes("Space to toggle")) return false;
  return true;
}

/**
 * Pure fail-closed verifier for Pi + `@juicesharp/rpiv-ask-user-question` screens (proven on v2.16.0).
 * Supports:
 * - `step = { kind: "question", questionIndex }`: verifies active question `questionIndex`
 *   (tab bar with `■`/`□` on 2+Q or header badge on 1Q multi-select, question text + options +
 *   untouched `Type something.` + `Submit`/`Next` on multi-select, cursor `❯` on option `1.`,
 *   no box checked, no `✔` answer mark, no notes/input mode active).
 * - `step = { kind: "pi_single_multi_submit", picks }`: verifies 1Q multi-select right before
 *   final `Enter` (exact checkboxes `[✔]` for `picks[0]` and `[ ]` for others, `❯ Submit` focused).
 * - `step = { kind: "review", picks }`: verifies 2+Q Review tab (`■` on every tab, `Review your
 *   answers`, exact summary of `picks`, `Ready to submit your answers?`, `❯ 1. Submit answers`).
 */
export function verifyPiQuestionScreen({ question, screenText, step = { kind: "question", questionIndex: 0 } }) {
  const qs = Array.isArray(question?.questions) ? question.questions : [];
  if (qs.length < 1) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  if (typeof screenText !== "string" || !screenText.trim() || CONTROL_CHAR_RE.test(screenText)) {
    return fail("screen_unreadable", SCREEN_UNREADABLE_LINE);
  }
  const lines = splitLines(screenText);
  if (lines.length < 4) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  const bottomRuleIdx = findLastRule(lines, lines.length);
  if (bottomRuleIdx < 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  const afterBottom = lines.slice(bottomRuleIdx + 1).filter((l) => l.trim() !== "");
  if (afterBottom.length === 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  const firstAfter = normText(afterBottom[0]);
  const isReviewFooter = firstAfter === "Ready to submit your answers?"
    || firstAfter.startsWith("You have not answered all questions:")
    || (afterBottom.length >= 2 && SUBMIT_ANSWERS_RE.test(afterBottom[1]) && CANCEL_ANSWERS_RE.test(afterBottom[2] ?? ""));

  const topRuleIdx = findLastRule(lines, bottomRuleIdx);
  if (topRuleIdx < 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  if (step?.kind === "review") {
    if (qs.length < 2) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
    if (firstAfter !== "Ready to submit your answers?") {
      return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
    }
    if (afterBottom.length < 4) return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
    const sm = SUBMIT_ANSWERS_RE.exec(afterBottom[1]);
    const cm = CANCEL_ANSWERS_RE.exec(afterBottom[2]);
    if (!sm?.[2] || cm?.[2]) return fail("screen_cursor_moved", SCREEN_CURSOR_MOVED_LINE);
    const hint = normText(afterBottom[3]);
    if (!hint.startsWith("Enter to select · ↑/↓ to navigate") || hint.includes("Shift+Enter")) {
      return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
    }

    const tabIdx = nextNonBlank(lines, topRuleIdx + 1, bottomRuleIdx);
    if (tabIdx < 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
    const tabCheck = verifyTabBar({
      line: lines[tabIdx],
      questions: qs,
      answeredCount: qs.length,
      uncheckedMark: "□",
      checkedMark: "■",
      submitToken: "✓ Submit",
      labelOf: piTabLabel,
    });
    if (!tabCheck.ok) return tabCheck;

    const reviewHdrIdx = nextNonBlank(lines, tabIdx + 1, bottomRuleIdx);
    if (reviewHdrIdx < 0 || normText(lines[reviewHdrIdx]) !== "Review your answers") {
      return fail("screen_review_mismatch", SCREEN_UNRECOGNIZED_LINE);
    }
    return verifyReviewSummaryLines({
      lines: lines.slice(reviewHdrIdx + 1, bottomRuleIdx),
      questions: qs,
      picks: step.picks,
      labelOf: piTabLabel,
    });
  }

  const isSingleMultiSubmit = step?.kind === "pi_single_multi_submit";
  if (step?.kind !== "question" && !isSingleMultiSubmit) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  if (isReviewFooter) {
    return fail("screen_review_active", SCREEN_REVIEW_ACTIVE_LINE);
  }

  const qi = isSingleMultiSubmit ? 0 : (step.questionIndex ?? 0);
  if (!Number.isInteger(qi) || qi < 0 || qi >= qs.length) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  if (isSingleMultiSubmit && (qs.length !== 1 || !qs[0]?.multiSelect)) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  if (!isSingleMultiSubmit && qs.length > 1 && hasAmbiguousLaterQuestion(qs, qi)) {
    return fail("screen_ambiguous_questions", SCREEN_UNRECOGNIZED_LINE);
  }

  const q = qs[qi];
  if (!isPiQuestionFooterHint(afterBottom[0], { multiSelect: Boolean(q?.multiSelect) })) {
    return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);
  }
  if (afterBottom.slice(1).some((l) => {
    const t = normText(l);
    return t === "Review your answers" || SUBMIT_ANSWERS_RE.test(l);
  })) {
    return fail("screen_review_active", SCREEN_REVIEW_ACTIVE_LINE);
  }

  const firstInsideIdx = nextNonBlank(lines, topRuleIdx + 1, bottomRuleIdx);
  if (firstInsideIdx < 0) return fail("screen_unrecognized", SCREEN_UNRECOGNIZED_LINE);

  let bodyStartIdx = firstInsideIdx;
  let tabCheck = { ok: true };

  if (qs.length >= 2) {
    tabCheck = verifyTabBar({
      line: lines[firstInsideIdx],
      questions: qs,
      answeredCount: qi,
      uncheckedMark: "□",
      checkedMark: "■",
      submitToken: "✓ Submit",
      labelOf: piTabLabel,
    });
    bodyStartIdx = firstInsideIdx + 1;
  } else {
    // 1-question multi-select renders an inline header badge when header is non-empty (no tab bar).
    const headerText = normText(q?.header);
    if (headerText) {
      if (normText(lines[firstInsideIdx]) !== headerText) {
        return fail("screen_header_mismatch", SCREEN_UNRECOGNIZED_LINE);
      }
      bodyStartIdx = firstInsideIdx + 1;
    }
  }

  const bodyCheck = verifyQuestionBody({
    bodyLines: lines.slice(bodyStartIdx, bottomRuleIdx),
    questions: qs,
    questionIndex: qi,
    harness: "pi",
    mode: isSingleMultiSubmit ? "submit_row" : "question",
    selectedIndices: isSingleMultiSubmit ? step.picks?.[0] : null,
  });
  if (!bodyCheck.ok) {
    if (bodyCheck.reason === "screen_checked_box" || bodyCheck.reason === "screen_wrong_question"
        || bodyCheck.reason === "screen_question_answered" || bodyCheck.reason === "screen_review_active") {
      return bodyCheck;
    }
    return tabCheck.ok ? bodyCheck : tabCheck;
  }
  if (!tabCheck.ok) return tabCheck;
  return { ok: true };
}

/**
 * Pure dispatcher that verifies a parsed screen string for a specific harness and dialog step.
 * Fails closed for any unproven harness.
 */
export function verifyQuestionScreenStep({ harness, question, screenText, step = { kind: "question", questionIndex: 0 } }) {
  if (harness === "claude") {
    return verifyClaudeQuestionScreen({ question, screenText, step });
  }
  if (harness === "pi") {
    return verifyPiQuestionScreen({ question, screenText, step });
  }
  return fail("unproven_harness", SCREEN_UNRECOGNIZED_LINE);
}

/**
 * Parse a screen read (`hc read --json` result, raw JSON `{ complete, how, text }`, or
 * already-validated `{ ok, text }`) and verify it against `step` for `harness` and `question`.
 */
export function verifyQuestionScreenRead({ harness, question, screenRead, step = { kind: "question", questionIndex: 0 } }) {
  let screen;
  if (screenRead && typeof screenRead === "object" && typeof screenRead.ok === "boolean") {
    screen = screenRead.ok
      ? validateParsedScreenObject({
        complete: screenRead.complete ?? true,
        how: screenRead.how ?? "screen",
        text: screenRead.text,
      })
      : fail(screenRead.reason || "screen_unreadable", screenRead.error || SCREEN_UNREADABLE_LINE);
  } else if (screenRead && typeof screenRead === "object" && "code" in screenRead) {
    screen = parseQuestionScreenRead(screenRead);
  } else {
    screen = validateParsedScreenObject(screenRead);
  }
  if (!screen.ok) return screen;
  return verifyQuestionScreenStep({
    harness,
    question,
    screenText: screen.text,
    step,
  });
}

/**
 * Verify that a terminal screen read proves `question` is currently at its untouched
 * start on screen for `harness`.
 */
export function verifyQuestionScreenAtStart({ harness, question, screenRead }) {
  return verifyQuestionScreenRead({
    harness,
    question,
    screenRead,
    step: { kind: "question", questionIndex: 0 },
  });
}
