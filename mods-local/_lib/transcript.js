// Pure transcript parser and display formatters for Claude Code and Pi JSONL session files, and
// the transcript_full.jsonl log of an agy (Antigravity CLI) conversation.
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.

const HC_FROM_RE = /^<hc\s+from="([^"]+)"[^>]*>/;
const INTERRUPT_RE = /^\s*\[Request interrupted by user\b[^\]]*\]\s*$/i;
const INTERRUPTED_NOTICE = "Request interrupted";
const COMMAND_NAME_RE = /<command-name>([\s\S]*?)<\/command-name>/;
const COMMAND_MESSAGE_RE = /<command-message>([\s\S]*?)<\/command-message>/;
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ARG_PREVIEW_MAX = 140;
const MAX_STORED_OUTPUT_CHARS = 120_000;
const MAX_STORED_OUTPUT_LINES = 1500;
const DEFAULT_PREVIEW_LINES = 6;
const DEFAULT_FOLD_THRESHOLD = 8;
const DEFAULT_MAX_FOLDED_LINE_CHARS = 480;

const SHELL_TOOLS = new Set(["bash", "shell", "run_command", "exec", "sh", "zsh"]);
const READ_TOOLS = new Set(["read", "read_file", "view_file"]);
const FILE_WRITE_TOOLS = new Set([
  "edit", "write", "multiedit", "notebookedit", "edit_file", "write_file",
  "replace_file_content", "multi_replace_file_content",
]);
// agy 1.5.20 rows: one for each step of the conversation, in order, written once.
const AGY_ROW_TYPES = new Set(["USER_INPUT", "PLANNER_RESPONSE", "GENERIC", "SYSTEM_MESSAGE"]);
// Greedy: a typed prompt can hold the closing tag itself.
const AGY_REQUEST_RE = /<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>/;
const AGY_RESULT_HEAD_RE = /^(?:(?:Created|Completed) At: [^\n]*\n)+/;
const AGY_FAILED_RE = /ERROR|FAIL|CANCEL|ABORT/i;

// Structured user-question tools across supported harnesses.
const QUESTION_TOOLS = Object.freeze({
  AskUserQuestion: "claude",
  ask_user_question: "pi",
  ask_question: "agy",
});

const QUESTION_CANCEL_RE = /^\s*(?:User declined to answer|The user doesn't want to proceed|User rejected|Cancelled|Canceled)\b/i;

export function questionToolHarness(tool) {
  return typeof tool === "string" && Object.hasOwn(QUESTION_TOOLS, tool) ? QUESTION_TOOLS[tool] : null;
}

function normalizeQuestionOption(raw) {
  if (typeof raw === "string") {
    const label = raw.trim();
    return label ? { label, description: null, preview: null } : null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label) return null;
  const description = typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : null;
  const preview = typeof raw.preview === "string" && raw.preview.trim() ? raw.preview.trim() : null;
  return { label, description, preview };
}

// The raw `questions` input of each parsed Pi question call, off the item (its JSON stays as is): the
// chat-pane bridge checks the raw text, which parseQuestionCall trims and drops, with the bounds of a Pi record.
const PI_RAW_QUESTIONS = new WeakMap();

/** The raw `questions` input of the Pi question call parsed as `question` (`item.question`), or undefined. */
export const piRawQuestions = (question) => PI_RAW_QUESTIONS.get(question);

// The bridge needs the exact joined values and who answered, never a split or trimmed display value.
const CLAUDE_RESULTS = new WeakMap();
export const claudeQuestionResult = (question) => CLAUDE_RESULTS.get(question);

// JSON.parse drops duplicate keys. Only for potential hook proof, check each
// object separately so a repeated key cannot hide a marker or a call ID.
function duplicateResultKey(line) {
  const objects = [];
  for (const [token] of line.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const seen = objects[objects.length - 1];
      const key = JSON.parse(token.slice(0, -1));
      if (seen.has(key)) return true;
      seen.add(key);
    }
  }
  return false;
}

// The public item follows tool_use_id. Only unambiguous main-session results
// can also prove that the hook delivered an answer.
function boundClaudeResult(row, block) {
  const session = row.sessionId ?? row.session_id ?? row.session;
  if (typeof session !== "string" || !session || typeof block.tool_use_id !== "string" || !block.tool_use_id) return false;
  for (const part of [row, block]) {
    if (part.agentId != null || part.agent_id != null) return false;
    for (const key of ["isSidechain", "is_sidechain", "isMeta"]) {
      if (part[key] !== undefined && part[key] !== false) return false;
    }
    for (const key of ["sessionId", "session_id", "session"]) {
      if (part[key] !== undefined && part[key] !== session) return false;
    }
    for (const key of ["tool_use_id", "toolUseId", "toolUseID", "tool_call_id", "toolCallId", "call_id", "callId"]) {
      if (part[key] !== undefined && part[key] !== block.tool_use_id) return false;
    }
  }
  return true;
}

function parseQuestionCall(tool, input) {
  const harness = questionToolHarness(tool);
  if (!harness || !input || typeof input !== "object" || Array.isArray(input)) return null;
  if (!Array.isArray(input.questions) || input.questions.length === 0) return null;
  const questions = [];
  for (const rawQ of input.questions) {
    if (!rawQ || typeof rawQ !== "object" || Array.isArray(rawQ)) continue;
    const text = typeof rawQ.question === "string" ? rawQ.question.trim() : "";
    if (!text) continue;
    const header = typeof rawQ.header === "string" && rawQ.header.trim() ? rawQ.header.trim() : null;
    const multiSelect = Boolean(rawQ.multiSelect ?? rawQ.is_multi_select);
    const options = [];
    if (Array.isArray(rawQ.options)) {
      for (const rawOpt of rawQ.options) {
        const opt = normalizeQuestionOption(rawOpt);
        if (opt) options.push(opt);
      }
    }
    questions.push({ question: text, header, multiSelect, options });
  }
  if (questions.length === 0) return null;
  const question = {
    tool,
    harness,
    questions,
    state: "pending",
    answers: [],
    globalNote: null,
    cancelReason: null,
  };
  if (harness === "pi") PI_RAW_QUESTIONS.set(question, input.questions);
  return question;
}

function parseMultiAnswerValue(options, rawValue) {
  const labels = options.map((o) => o.label);
  const labelSet = new Set(labels);
  const selected = [];
  const customParts = [];
  const pushItem = (piece) => {
    const clean = String(piece ?? "").trim();
    if (!clean) return;
    if (labelSet.has(clean)) {
      if (!selected.includes(clean)) selected.push(clean);
    } else {
      customParts.push(clean);
    }
  };
  if (Array.isArray(rawValue)) {
    for (const entry of rawValue) pushItem(entry);
    return { selected, customText: customParts.length ? customParts.join(", ") : null };
  }
  const str = typeof rawValue === "string" ? rawValue.trim() : "";
  if (!str) return { selected: [], customText: null };
  if (labelSet.has(str)) return { selected: [str], customText: null };

  // Match longest known option labels from left to right first so labels containing commas survive.
  const sortedLabels = [...labels].sort((a, b) => b.length - a.length);
  let rest = str;
  while (rest.length > 0) {
    let matched = null;
    for (const label of sortedLabels) {
      if (rest === label) {
        matched = label;
        rest = "";
        break;
      }
      if (rest.startsWith(`${label}, `)) {
        matched = label;
        rest = rest.slice(label.length + 2).trimStart();
        break;
      }
      if (rest.startsWith(`${label},`)) {
        matched = label;
        rest = rest.slice(label.length + 1).trimStart();
        break;
      }
    }
    if (matched !== null) {
      if (!selected.includes(matched)) selected.push(matched);
      continue;
    }
    const comma = rest.indexOf(",");
    if (comma === -1) {
      pushItem(rest);
      break;
    }
    pushItem(rest.slice(0, comma));
    rest = rest.slice(comma + 1).trimStart();
  }
  return { selected, customText: customParts.length ? customParts.join(", ") : null };
}

function normalizeAnswerEntry(q, qi, rawValue, notes = null) {
  const cleanNotes = typeof notes === "string" && notes.trim() ? notes.trim() : null;
  if (rawValue === undefined || rawValue === null) {
    return { questionIndex: qi, question: q.question, kind: "unanswered", selected: [], customText: null, notes: cleanNotes, raw: null };
  }
  if (q.multiSelect) {
    const { selected, customText } = parseMultiAnswerValue(q.options, rawValue);
    const raw = Array.isArray(rawValue)
      ? rawValue.map((v) => String(v ?? "").trim()).filter(Boolean).join(", ") || null
      : (typeof rawValue === "string" && rawValue.trim() ? rawValue.trim() : null);
    if (selected.length === 0 && !customText) {
      return { questionIndex: qi, question: q.question, kind: "unanswered", selected: [], customText: null, notes: cleanNotes, raw: null };
    }
    return { questionIndex: qi, question: q.question, kind: "multi", selected, customText, notes: cleanNotes, raw };
  }
  const str = typeof rawValue === "string" ? rawValue.trim() : String(rawValue).trim();
  if (!str) {
    return { questionIndex: qi, question: q.question, kind: "unanswered", selected: [], customText: null, notes: cleanNotes, raw: null };
  }
  const matchedOption = q.options.some((o) => o.label === str);
  return {
    questionIndex: qi,
    question: q.question,
    kind: matchedOption ? "option" : "custom",
    selected: matchedOption ? [str] : [],
    customText: matchedOption ? null : str,
    notes: cleanNotes,
    raw: str,
  };
}

function extractEnvelopeAnswer(text, questionText) {
  if (typeof text !== "string" || !text || typeof questionText !== "string" || !questionText) return null;
  const prefix = `"${questionText}"="`;
  const start = text.indexOf(prefix);
  if (start === -1) return null;
  let i = start + prefix.length;
  while (i < text.length) {
    const quote = text.indexOf('"', i);
    if (quote === -1) return null;
    const after = text.slice(quote + 1);
    if (
      after === ""
      || after.startsWith(".")
      || after.startsWith(",")
      || after.startsWith(" You can now continue")
      || /^\s+"/.test(after)
    ) {
      return text.slice(start + prefix.length, quote);
    }
    i = quote + 1;
  }
  return null;
}

function applyQuestionResult(question, { toolUseResult = null, details = null, isError = false, parsedOutText = "" }) {
  if (!question) return;
  const text = typeof parsedOutText === "string" ? parsedOutText.trim() : "";

  // Pi (rpiv ask_user_question): structured details object.
  if (details && typeof details === "object" && !Array.isArray(details)
      && ("cancelled" in details || Array.isArray(details.answers) || typeof details.error === "string")) {
    const globalNote = typeof details.globalNote === "string" && details.globalNote.trim() ? details.globalNote.trim() : null;
    question.globalNote = globalNote;
    const rawAnswers = Array.isArray(details.answers) ? details.answers : [];
    const answers = question.questions.map((q, qi) => {
      const a = rawAnswers.find((entry) => entry && typeof entry === "object" && entry.questionIndex === qi)
        ?? rawAnswers.find((entry) => entry && typeof entry === "object" && entry.question === q.question)
        ?? null;
      if (!a) {
        return { questionIndex: qi, question: q.question, kind: "unanswered", selected: [], customText: null, notes: null, raw: null };
      }
      const notes = typeof a.notes === "string" && a.notes.trim() ? a.notes.trim() : null;
      if (a.kind === "multi") {
        const selected = Array.isArray(a.selected)
          ? a.selected.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim())
          : [];
        const customText = typeof a.answer === "string" && a.answer.trim() ? a.answer.trim() : null;
        const parts = [...selected, ...(customText ? [customText] : [])];
        if (parts.length === 0) {
          return { questionIndex: qi, question: q.question, kind: "unanswered", selected: [], customText: null, notes, raw: null };
        }
        return { questionIndex: qi, question: q.question, kind: "multi", selected, customText, notes, raw: parts.join(", ") };
      }
      if (a.kind === "custom") {
        const customText = typeof a.answer === "string" && a.answer.trim() ? a.answer.trim() : null;
        if (!customText) {
          return { questionIndex: qi, question: q.question, kind: "unanswered", selected: [], customText: null, notes, raw: null };
        }
        return { questionIndex: qi, question: q.question, kind: "custom", selected: [], customText, notes, raw: customText };
      }
      return normalizeAnswerEntry(q, qi, a.answer ?? null, notes);
    });
    question.answers = answers;
    if (details.cancelled === true || Boolean(details.error) || isError) {
      question.state = "cancelled";
      question.cancelReason = typeof details.error === "string" && details.error ? details.error : (text || "Cancelled");
      return;
    }
    const anyAnswered = answers.some((a) => a.kind !== "unanswered") || Boolean(globalNote);
    question.state = anyAnswered ? "answered" : "cancelled";
    question.cancelReason = anyAnswered ? null : (text || "Cancelled");
    return;
  }

  // Claude Code (AskUserQuestion): error/rejection or structured toolUseResult.answers map.
  if (isError) {
    question.state = "cancelled";
    question.answers = [];
    question.cancelReason = text || "Cancelled";
    return;
  }

  if (toolUseResult && typeof toolUseResult === "object" && !Array.isArray(toolUseResult)
      && toolUseResult.answers && typeof toolUseResult.answers === "object") {
    const ansMap = toolUseResult.answers;
    const annMap = toolUseResult.annotations && typeof toolUseResult.annotations === "object" ? toolUseResult.annotations : {};
    const answers = question.questions.map((q, qi) => {
      const val = Object.hasOwn(ansMap, q.question) ? ansMap[q.question] : undefined;
      const ann = Object.hasOwn(annMap, q.question) ? annMap[q.question] : null;
      const notes = ann && typeof ann === "object" && typeof ann.notes === "string" && ann.notes.trim() ? ann.notes.trim() : null;
      return normalizeAnswerEntry(q, qi, val, notes);
    });
    question.answers = answers;
    const anyAnswered = answers.some((a) => a.kind !== "unanswered");
    question.state = anyAnswered ? "answered" : "cancelled";
    question.cancelReason = anyAnswered ? null : (text || "Cancelled");
    return;
  }

  // Fallback: text envelope or plain result (e.g. agy or multi-result user entry).
  if (QUESTION_CANCEL_RE.test(text)) {
    question.state = "cancelled";
    question.answers = [];
    question.cancelReason = text;
    return;
  }
  const envelopeAnswers = question.questions.map((q, qi) => normalizeAnswerEntry(q, qi, extractEnvelopeAnswer(text, q.question), null));
  if (envelopeAnswers.some((a) => a.kind !== "unanswered")) {
    question.answers = envelopeAnswers;
    question.state = "answered";
    question.cancelReason = null;
    return;
  }
  if (text) {
    if (question.questions.length === 1) {
      question.answers = [normalizeAnswerEntry(question.questions[0], 0, text, null)];
    } else {
      question.answers = [];
      question.globalNote = text;
    }
    question.state = "answered";
    question.cancelReason = null;
    return;
  }
  question.state = "cancelled";
  question.answers = [];
  question.cancelReason = "Cancelled";
}

// A Pi prompt without text adds no public turn. Only items after that prompt can be live
// while the displayed turn still carries the earlier reply.
const PI_HIDDEN_PROMPT_START = new WeakMap();
// A Claude Code Stop hook block continues the finished turn without a new user turn. Only items
// from later assistant work after that block can be live while the earlier reply stays on the turn.
const CLAUDE_STOP_HOOK_START = new WeakMap();
const CLAUDE_FINAL_STOP_REASONS = new Set(["end_turn", "max_tokens", "stop_sequence", "refusal"]);

function isClaudeStopHookFeedback(d) {
  if (!d || d.isSidechain || !d.isMeta) return false;
  if (d.hookFeedback && typeof d.hookFeedback === "object" && d.hookFeedback.event === "Stop") return true;
  if (d.rowSource !== undefined && d.rowSource !== "hook") return false;
  const msg = d.message;
  if (!msg || typeof msg !== "object" || msg.role !== "user") return false;
  return typeof msg.content === "string" && msg.content.trimStart().startsWith("Stop hook feedback:");
}

/**
 * The active (last) turn of `turns` when it is still open for live tool calls and questions,
 * or null. A finished turn stays closed unless a hidden Pi prompt or later Claude Code assistant
 * work after a Stop hook block follows its reply. In that case only the items after that boundary
 * are in the returned view. An interrupted notice is closed. Other notices are open only for their
 * own items; this never walks back to an earlier turn.
 */
export function activeOpenTurn(turns) {
  if (!Array.isArray(turns) || turns.length === 0) return null;
  const lastTurn = turns[turns.length - 1];
  if (!lastTurn || lastTurn.notice === INTERRUPTED_NOTICE) return null;
  if (!lastTurn.reply) return lastTurn;
  const start = PI_HIDDEN_PROMPT_START.get(lastTurn) ?? CLAUDE_STOP_HOOK_START.get(lastTurn);
  return start === undefined ? null : { ...lastTurn, items: lastTurn.items.slice(start) };
}

/**
 * The newest unanswered tool call in `activeOpenTurn(turns)`, or null.
 */
export function newestUnansweredToolCall(turns) {
  const lastTurn = activeOpenTurn(turns);
  if (!lastTurn) return null;
  const items = Array.isArray(lastTurn.items) ? lastTurn.items : [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item && item.kind === "tool" && item.status === "running") {
      return item;
    }
  }
  return null;
}

export function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  if (bytes < 1000 * 1000) return `${(bytes / 1000).toFixed(1)} kB`;
  return `${(bytes / (1000 * 1000)).toFixed(1)} MB`;
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m} m ${rem} s` : `${m} m`;
}

export function formatToolDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  const seconds = ms / 1000;
  if (seconds < 60) return `Took ${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds - mins * 60;
  return `Took ${mins}m ${rem.toFixed(1)}s`;
}

export function formatTokens(count) {
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return "0";
  if (count < 1000) return `${Math.round(count)}`;
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) {
    const k = count / 1000;
    return k < 100 ? `${k.toFixed(1)}k` : `${Math.round(k)}k`;
  }
  return `${(count / 1_000_000).toFixed(2)}M`;
}

export function withAlpha(color, alpha) {
  if (typeof color !== "string") return color;
  const s = color.trim();
  if (!s.startsWith("#")) return color;
  const raw = s.slice(1);
  let r;
  let g;
  let b;
  if (raw.length === 3) {
    r = raw[0] + raw[0];
    g = raw[1] + raw[1];
    b = raw[2] + raw[2];
  } else if (raw.length === 6 || raw.length === 8) {
    r = raw.slice(0, 2);
    g = raw.slice(2, 4);
    b = raw.slice(4, 6);
  } else {
    return color;
  }
  if (!/^[0-9a-fA-F]{6}$/.test(r + g + b)) return color;
  const clamped = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1));
  const aHex = Math.round(clamped * 255).toString(16).padStart(2, "0");
  return `#${r}${g}${b}${aHex}`;
}

const NON_ASCII_RE = /[^\x00-\x7f]/;

export function stripAnsi(text) {
  if (typeof text !== "string" || !text) return "";
  if (!text.includes("\x1b")) return text;
  return text.replace(ANSI_OSC_RE, "").replace(ANSI_CSI_RE, "");
}

function utf8Length(text) {
  if (typeof text !== "string" || !text) return 0;
  if (!NON_ASCII_RE.test(text)) return text.length;
  // The engine of a mod has no TextEncoder: count UTF-8 bytes by UTF-16 code units.
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function estimateTextTokens(text) {
  return typeof text === "string" && text ? Math.ceil(text.length / 4) : 0;
}

function estimateContentTokens(content) {
  if (typeof content === "string") return estimateTextTokens(content);
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "image" || part.type === "image_url" || part.type === "input_image") {
        total += 1024;
      } else if (typeof part.text === "string") {
        total += estimateTextTokens(part.text);
      } else if (typeof part.content === "string") {
        total += estimateTextTokens(part.content);
      } else {
        try { total += estimateTextTokens(JSON.stringify(part)); } catch { /* ignore */ }
      }
    }
    return total;
  }
  if (content && typeof content === "object") {
    try { return estimateTextTokens(JSON.stringify(content)); } catch { return 0; }
  }
  return 0;
}

function contentByteSize(content) {
  if (typeof content === "string") return utf8Length(content);
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      if (typeof part.text === "string") total += utf8Length(part.text);
      else if (typeof part.content === "string") total += utf8Length(part.content);
      else {
        try { total += utf8Length(JSON.stringify(part)); } catch { /* ignore */ }
      }
    }
    return total;
  }
  if (content && typeof content === "object") {
    try { return utf8Length(JSON.stringify(content)); } catch { return 0; }
  }
  return 0;
}

function extractText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

export function extractToolOutput(content, toolUseResult = null) {
  let raw = "";
  if (typeof content === "string") {
    raw = content;
  } else if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      if (typeof part.text === "string") {
        parts.push(part.text);
      } else if (typeof part.content === "string") {
        parts.push(part.content);
      } else if (part.type === "image") {
        parts.push("[image]");
      } else {
        try { parts.push(JSON.stringify(part)); } catch { /* ignore */ }
      }
    }
    raw = parts.join("\n");
  } else if (content && typeof content === "object") {
    try { raw = JSON.stringify(content, null, 2); } catch { raw = ""; }
  }

  if (!raw && toolUseResult && typeof toolUseResult === "object") {
    const out = typeof toolUseResult.stdout === "string" ? toolUseResult.stdout : "";
    const err = typeof toolUseResult.stderr === "string" ? toolUseResult.stderr : "";
    if (out && err) raw = out.endsWith("\n") ? `${out}${err}` : `${out}\n${err}`;
    else raw = out || err;
  }

  let cleaned = stripAnsi(raw);
  if (cleaned.includes("\r")) cleaned = cleaned.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  cleaned = cleaned.replace(/\n+$/, "");
  if (!cleaned) return { text: "", totalLines: 0, truncated: false };

  const allLines = cleaned.split("\n");
  const totalLines = allLines.length;
  let truncated = false;
  let stored = cleaned;

  if (totalLines > MAX_STORED_OUTPUT_LINES) {
    stored = allLines.slice(0, MAX_STORED_OUTPUT_LINES).join("\n");
    truncated = true;
  }
  if (stored.length > MAX_STORED_OUTPUT_CHARS) {
    stored = stored.slice(0, MAX_STORED_OUTPUT_CHARS);
    truncated = true;
  }

  return { text: stored, totalLines, truncated };
}

export function foldToolOutput(output, {
  expanded = false,
  totalLines = null,
  truncated = false,
  previewLines = DEFAULT_PREVIEW_LINES,
  foldThreshold = DEFAULT_FOLD_THRESHOLD,
  maxFoldedLineChars = DEFAULT_MAX_FOLDED_LINE_CHARS,
} = {}) {
  if (typeof output !== "string" || !output) {
    return {
      visibleLines: [],
      shownLines: 0,
      storedLines: 0,
      totalLines: 0,
      omittedLines: 0,
      expandableLines: 0,
      hiddenLines: 0,
      hiddenChars: 0,
      folded: false,
      canToggle: false,
      truncated: false,
    };
  }
  const lines = output.split("\n");
  const storedLines = lines.length;
  const count = typeof totalLines === "number" && totalLines > storedLines ? totalLines : storedLines;
  const omittedLines = Math.max(0, count - storedLines);
  const isTruncated = Boolean(truncated || omittedLines > 0);
  const exceedsStoredLines = storedLines > foldThreshold;
  let hiddenChars = 0;
  for (let i = 0; i < storedLines; i += 1) {
    const len = lines[i].length;
    if (len > maxFoldedLineChars) hiddenChars += len - maxFoldedLineChars;
  }
  const exceedsWidth = hiddenChars > 0;
  const canToggle = exceedsStoredLines || exceedsWidth;

  if (!canToggle) {
    return {
      visibleLines: lines,
      shownLines: storedLines,
      storedLines,
      totalLines: count,
      omittedLines,
      expandableLines: 0,
      hiddenLines: 0,
      hiddenChars: 0,
      folded: false,
      canToggle: false,
      truncated: isTruncated,
    };
  }

  if (!expanded) {
    const shown = exceedsStoredLines ? lines.slice(0, previewLines) : lines;
    const clippedLines = shown.map((line) => (
      line.length > maxFoldedLineChars ? `${line.slice(0, maxFoldedLineChars)}…` : line
    ));
    const expandableLines = Math.max(0, storedLines - shown.length);
    const hiddenLines = Math.max(0, count - shown.length);
    return {
      visibleLines: clippedLines,
      shownLines: clippedLines.length,
      storedLines,
      totalLines: count,
      omittedLines,
      expandableLines,
      hiddenLines,
      hiddenChars: expandableLines > 0 ? 0 : hiddenChars,
      folded: true,
      canToggle: true,
      truncated: isTruncated,
    };
  }

  return {
    visibleLines: lines,
    shownLines: storedLines,
    storedLines,
    totalLines: count,
    omittedLines,
    expandableLines: 0,
    hiddenLines: 0,
    hiddenChars: 0,
    folded: false,
    canToggle: true,
    truncated: isTruncated,
  };
}

export function formatSlashCommand(text) {
  if (typeof text !== "string") return text;
  if (!text.includes("<command-name>") && !text.includes("<command-message>")) return text;
  const nameMatch = COMMAND_NAME_RE.exec(text);
  const msgMatch = COMMAND_MESSAGE_RE.exec(text);
  const rawName = (nameMatch ? nameMatch[1] : (msgMatch ? msgMatch[1] : "")).trim();
  if (!rawName) return text;
  const cmd = rawName.startsWith("/") ? rawName : `/${rawName}`;
  const argsMatch = COMMAND_ARGS_RE.exec(text);
  const args = argsMatch ? argsMatch[1].trim() : "";
  return args ? `${cmd} ${args}` : cmd;
}

export function isInterruptMessage(text) {
  return typeof text === "string" && INTERRUPT_RE.test(text);
}

export function summarizeToolArgs(input) {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return clipInline(input, ARG_PREVIEW_MAX);
  if (typeof input !== "object") return clipInline(String(input), ARG_PREVIEW_MAX);

  // Pick the most informative single field first (command, path, query, url, pattern, file_path, etc.).
  const priority = [
    "command", "cmd", "file_path", "path", "Path", "TargetFile", "code", "query", "Query",
    "url", "uri", "target_uri", "pattern", "skill", "prompt", "description", "CommandLine",
    "SearchPath", "question", "name",
  ];
  for (const key of priority) {
    const v = input[key];
    if (typeof v === "string" && v.trim()) return clipInline(v, ARG_PREVIEW_MAX);
  }
  const pairs = [];
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null || v === "") continue;
    const str = typeof v === "string" ? v : JSON.stringify(v);
    pairs.push(`${k}=${str}`);
    if (pairs.join(" ").length >= ARG_PREVIEW_MAX) break;
  }
  return clipInline(pairs.join(" "), ARG_PREVIEW_MAX);
}

function clipInline(text, max) {
  const single = String(text ?? "").replace(/\s+/g, " ").trim();
  if (single.length <= max) return single;
  return `${single.slice(0, Math.max(0, max - 1))}…`;
}

function clipMultilineHeader(text, maxLines = 6, maxChars = 600) {
  const norm = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!norm) return "";
  const lines = norm.split("\n");
  let body = lines.length > maxLines
    ? `${lines.slice(0, maxLines).join("\n")}\n… (${lines.length - maxLines} more lines)`
    : norm;
  if (body.length > maxChars) body = `${body.slice(0, maxChars - 1)}…`;
  return body;
}

export function formatToolHeader(tool, input) {
  const name = typeof tool === "string" && tool.trim() ? tool.trim() : "tool";
  const lower = name.toLowerCase();

  if (SHELL_TOOLS.has(lower)) {
    const rawCmd = typeof input === "string"
      ? input
      : (input && typeof input === "object"
        ? (input.command ?? input.cmd ?? input.CommandLine ?? "")
        : "");
    const cmd = typeof rawCmd === "string" ? clipMultilineHeader(rawCmd, 6, 700) : "";
    return cmd ? `$ ${cmd}` : `$ ${name}`;
  }

  if (READ_TOOLS.has(lower)) {
    const rawPath = typeof input === "string"
      ? input
      : (input && typeof input === "object"
        ? (input.file_path ?? input.path ?? input.Path ?? input.TargetFile ?? "")
        : "");
    const filePath = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!filePath) return "read";
    let range = "";
    if (input && typeof input === "object") {
      const offset = typeof input.offset === "number" && Number.isFinite(input.offset) ? input.offset : null;
      const limit = typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : null;
      if (offset !== null && limit !== null && limit > 0) {
        range = `:${offset}-${offset + limit - 1}`;
      } else if (offset !== null) {
        range = `:${offset}`;
      }
    }
    return `read ${filePath}${range}`;
  }

  if (input && typeof input === "object" && typeof input.code === "string" && input.code.trim()) {
    const code = clipMultilineHeader(input.code, 4, 400);
    return code.includes("\n") ? `${name}\n${code}` : `${name} ${code}`;
  }

  const arg = summarizeToolArgs(input);
  return arg ? `${name} ${arg}` : name;
}

export function parseHcSender(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trimStart();
  const match = HC_FROM_RE.exec(trimmed);
  return match ? match[1] : null;
}

// Parts adapted from flockbook (https://github.com/minchenlee/flockbook, commit d59799e):
//   xplat/herdr-core/src/conversation/mod.rs
//
// MIT License — Copyright (c) 2026 Minchen Lee
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software
// and associated documentation files (the "Software"), to deal in the Software without restriction,
// including without limitation the rights to use, copy, modify, merge, publish, distribute,
// sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in all copies or
// substantial portions of the Software.

const PASTED_START_RE = /^<pasted_content(?:\s+id="([^"]*)")?>/;
const PASTED_TAG_RE = /<(\/?)pasted_content(?:\s+id="([^"]*)")?>/g;
const HC_NOTE_RE = /^<hc((?:\s+[\w-]+="[^"]*")*)\s*>([\s\S]*)$/;
const HC_ATTR_FROM_RE = /\sfrom="([^"]+)"/;
const HC_TAG_RE = /<\/hc\s*>|<hc(?:\s[^>]*)?>/g;

function findMatchingPastedClose(afterOpen, id) {
  if (id !== undefined) {
    const exact = `</pasted_content id="${id}">`;
    const exactIdx = afterOpen.indexOf(exact);
    if (exactIdx >= 0) return { index: exactIdx, length: exact.length };
  }
  PASTED_TAG_RE.lastIndex = 0;
  let depth = 1;
  let m;
  while ((m = PASTED_TAG_RE.exec(afterOpen)) !== null) {
    if (m[1] === "/") {
      if (depth === 1 && m[2] !== undefined && m[2] !== id) return null;
      depth -= 1;
      if (depth === 0) return { index: m.index, length: m[0].length };
    } else {
      depth += 1;
    }
  }
  return null;
}

function unwrapSinglePastedContent(text) {
  const trimmed = text.trim();
  const open = PASTED_START_RE.exec(trimmed);
  if (!open) return trimmed;
  const afterOpen = trimmed.slice(open[0].length);
  const close = findMatchingPastedClose(afterOpen, open[1]);
  if (!close) return null;
  if (afterOpen.slice(close.index + close.length).trim()) return null;
  return afterOpen.slice(0, close.index).trim();
}

// Claude Code keeps a pasted text of more than one line (what `hc send` pastes) as
// `<pasted_content id="...">...</pasted_content id="...">` in its transcript. The text inside,
// when one such envelope (with its id) is the whole entry; else null. Only for Claude Code
// entries: other harnesses keep what was sent. A candidate only: the entry has no field that
// marks a paste (`promptSource` is "typed" for a paste and for typed text alike), so a view
// shows it only when it sent that text itself (chat-pane image-attachments.js sentMessageText).
function claudePastedText(text) {
  const trimmed = String(text ?? "").trim();
  const open = PASTED_START_RE.exec(trimmed);
  if (!open || open[1] === undefined) return null;
  return unwrapSinglePastedContent(trimmed);
}

export function parseHcNote(text) {
  if (typeof text !== "string") return null;
  const candidate = unwrapSinglePastedContent(text);
  if (!candidate) return null;
  const match = HC_NOTE_RE.exec(candidate);
  if (!match) return null;
  const attrs = match[1] ?? "";
  const fromMatch = HC_ATTR_FROM_RE.exec(attrs);
  if (!fromMatch) return null;
  const from = fromMatch[1];
  if (!from.trim()) return null;
  const rest = match[2] ?? "";
  HC_TAG_RE.lastIndex = 0;
  let depth = 1;
  let closeMatch = null;
  let m;
  while ((m = HC_TAG_RE.exec(rest)) !== null) {
    if (m[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0) {
        closeMatch = m;
        break;
      }
    } else if (!m[0].endsWith("/>")) {
      depth += 1;
    }
  }
  if (!closeMatch) return null;
  if (rest.slice(closeMatch.index + closeMatch[0].length).trim()) return null;
  const body = rest.slice(0, closeMatch.index).replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
  return { from, text: body };
}

export function formatHcSender(sender, max = 56) {
  const clean = String(sender ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "agent";
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1))}…`;
}

export function stepLabel(step) {
  if (!step) return "";
  if (step.kind === "result") {
    return `${step.tool} ${formatBytes(step.size ?? 0)}`;
  }
  return step.arg ? `${step.tool} ${step.arg}` : step.tool;
}

export function activitySummary(turn, { working = false, nowMs = Date.now(), fallbackStartMs = null } = {}) {
  const steps = Array.isArray(turn?.steps) ? turn.steps : [];
  const count = steps.length;
  const stepWord = count === 1 ? "step" : "steps";
  const start = turn?.startedAt ?? fallbackStartMs;
  const end = working ? nowMs : (turn?.endedAt ?? start);
  const sec = start !== null && end !== null ? Math.max(0, Math.round((end - start) / 1000)) : 0;
  const dur = formatDuration(sec);
  if (working) {
    const last = count > 0 ? stepLabel(steps[count - 1]) : null;
    return {
      title: `Working / ${dur}, ${count} ${stepWord}`,
      lastStep: last ? `last step: ${last}` : null,
      seconds: sec,
      steps: count,
    };
  }
  return {
    title: `Worked for ${dur}, ${count} ${stepWord}`,
    lastStep: null,
    seconds: sec,
    steps: count,
  };
}

function finiteNumber(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function optionalPositiveNumber(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** Shared context token formula of chat-pane and timeline-panel: input + cache read + cache write + output. */
export function contextTokensOf({ input = 0, cacheRead = 0, cacheWrite = 0, output = 0 } = {}) {
  return finiteNumber(input) + finiteNumber(cacheRead) + finiteNumber(cacheWrite) + finiteNumber(output);
}

/** Whole context window percentage (0..100), or null when contextTokens or contextWindow is absent. */
export function contextPercent(usage) {
  if (!usage || !(usage.contextTokens > 0) || !(usage.contextWindow > 0)) return null;
  return Math.min(100, Math.round((usage.contextTokens / usage.contextWindow) * 100));
}

export function buildFooterStats({ model = null, thinkingLevel = null, usage = null } = {}) {
  const leftParts = [];
  if (typeof model === "string" && model.trim()) leftParts.push(model.trim());
  const thinking = typeof thinkingLevel === "string" && thinkingLevel.trim() ? thinkingLevel.trim() : null;

  const rightParts = [];
  if (usage && usage.hasUsage) {
    if (usage.input > 0) rightParts.push(`↑${formatTokens(usage.input)}`);
    if (usage.output > 0) rightParts.push(`↓${formatTokens(usage.output)}`);
    if (usage.cacheRead > 0) rightParts.push(`R${formatTokens(usage.cacheRead)}`);
    if (usage.cacheWrite > 0) rightParts.push(`W${formatTokens(usage.cacheWrite)}`);
    if (typeof usage.costUsd === "number" && usage.costUsd > 0) {
      rightParts.push(`$${usage.costUsd.toFixed(2)}`);
    }
    if (usage.contextTokens > 0) {
      const pct = contextPercent(usage);
      if (pct !== null) {
        rightParts.push(`${formatTokens(usage.contextTokens)}/${formatTokens(usage.contextWindow)} ${pct}%`);
      } else {
        rightParts.push(`ctx ${formatTokens(usage.contextTokens)}`);
      }
    }
  }

  const hasContent = leftParts.length > 0 || Boolean(thinking) || rightParts.length > 0;
  return {
    hasContent,
    model: leftParts[0] ?? null,
    thinkingLevel: thinking,
    rightText: rightParts.join(" "),
  };
}

function isFailedStopReason(reason) {
  return reason === "error" || reason === "aborted";
}

export class TranscriptParser {
  constructor() {
    this.reset();
  }

  reset() {
    // The generation of the transcript rises on each reset, never on an append: the native views
    // of a replaced transcript get new IDs, so they keep no selection or text of the old one.
    this.generation = (this.generation ?? 0) + 1;
    this.turns = [];
    this.totalBlocks = 0;
    this.model = null;
    this.modelProvider = null;
    this.modelId = null;
    this.thinkingLevel = null;
    this.format = null;
    this.toolNames = new Map();
    this.toolItemsById = new Map();
    this.writeCalls = new Map();
    this.writeById = new Map();
    this.toolTurnById = new Map();
    this.claudeMessages = new Map();
    this.claudeStopHookPending = null;
    this.piMessages = new Map();
    this.piFinishedTurn = null;
    this.agyOpenCalls = [];
    this.openNoIdAttempt = null;
    this.usageByKey = new Map();
    this.usageTotals = {
      uncachedInput: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      summedCost: 0,
    };
    this.reportedCostUsd = null;
    this.latestContextTokens = 0;
    this.latestContextWindow = null;
    this.pendingContextWindow = null;
    this.sessionStartedAt = null;
    this.contextEstimates = { sys: 0, prompt: 0, assistant: 0, think: 0, tools: 0 };
    this.sysInferred = false;
    this.usageSeq = 0;
    this.linesSeen = 0;
    this.parseErrors = 0;
    this.nextTurnId = 1;
    this.nextItemSeq = 1;
  }

  noteSessionTime(ts) {
    if (typeof ts === "number" && Number.isFinite(ts)) {
      if (this.sessionStartedAt === null || ts < this.sessionStartedAt) {
        this.sessionStartedAt = ts;
      }
    }
  }

  resetContextEstimatesForCompaction(summaryText = "") {
    const keepSys = this.contextEstimates?.sys > 0 ? this.contextEstimates.sys : 0;
    this.contextEstimates = {
      sys: keepSys,
      prompt: estimateTextTokens(summaryText),
      assistant: 0,
      think: 0,
      tools: 0,
    };
    this.sysInferred = keepSys > 0;
  }

  syncTurnBlockCount(turn) {
    if (!turn) return;
    const header = (turn.notice || turn.hcFrom || turn.user) ? 1 : 0;
    let visibleItems = 0;
    for (const item of turn.items) {
      if (item && (item.kind === "tool" || (item.kind === "text" && item.text))) visibleItems += 1;
    }
    const body = visibleItems > 0 ? visibleItems : (turn.reply ? 1 : 0);
    const next = header + body;
    const prev = turn.blockCount || 0;
    if (next !== prev) {
      turn.blockCount = next;
      this.totalBlocks += next - prev;
    }
  }

  // Records the model of a Pi record. Provider and model compare apart; a
  // record without a provider matches the known model by its id or full name.
  // Returns true when the identity changed.
  setPiModel(provider, modelId) {
    const nextProvider = typeof provider === "string" && provider ? provider : null;
    const prevProvider = this.modelProvider;
    const prevId = this.modelId;
    let same;
    if (prevId === null) {
      same = this.model === null;
    } else if (nextProvider !== null && prevProvider !== null) {
      same = nextProvider === prevProvider && modelId === prevId;
    } else if (nextProvider === null && prevProvider !== null) {
      same = modelId === prevId || modelId === `${prevProvider}/${prevId}`;
    } else if (nextProvider !== null && prevProvider === null) {
      same = modelId === prevId || prevId === `${nextProvider}/${modelId}`;
    } else {
      same = modelId === prevId;
    }
    this.model = nextProvider ? `${nextProvider}/${modelId}` : modelId;
    if (!same || nextProvider !== null || prevProvider === null) {
      this.modelProvider = nextProvider;
      this.modelId = modelId;
    }
    return !same;
  }

  clearContextForModelChange(nextWindow = null) {
    this.latestContextTokens = 0;
    this.latestContextWindow = null;
    this.pendingContextWindow = optionalPositiveNumber(nextWindow);
  }

  ensureTurn(ts) {
    if (this.turns.length === 0) {
      this.turns.push({
        id: this.nextTurnId++,
        user: null,
        rawUser: null,
        hcFrom: null,
        hcNote: null,
        notice: null,
        isOwner: false,
        startedAt: ts,
        endedAt: ts,
        steps: [],
        items: [],
        queued: [],
        changedFiles: [],
        commands: [],
        usageByKey: new Map(),
        outputTokens: 0,
        reply: null,
        replyMsgId: null,
        runningTools: 0,
        blockCount: 0,
      });
    }
    const turn = this.turns[this.turns.length - 1];
    if (turn.startedAt === null && ts !== null) turn.startedAt = ts;
    return turn;
  }

  pushNoticeTurn(notice, ts) {
    this.claudeStopHookPending = null;
    const turn = {
      id: this.nextTurnId++,
      user: null,
      rawUser: null,
      hcFrom: null,
      hcNote: null,
      notice,
      isOwner: false,
      startedAt: ts,
      endedAt: ts,
      steps: [],
      items: [],
      queued: [],
      changedFiles: [],
      commands: [],
      usageByKey: new Map(),
      outputTokens: 0,
      reply: null,
      replyMsgId: null,
      runningTools: 0,
      blockCount: 0,
    };
    this.turns.push(turn);
    this.syncTurnBlockCount(turn);
    return turn;
  }

  // `claude`: a user entry of Claude Code. The text inside its paste envelope goes to
  // `pastedUser` (a candidate, see claudePastedText), apart from `user` and `rawUser`.
  startUserTurn(text, ts, { claude = false } = {}) {
    this.claudeStopHookPending = null;
    // Claude Code writes the end of a background task as a user entry; the owner did not type it.
    if (/^\s*<task-notification>/.test(text)) return this.pushNoticeTurn("Background task ended", ts);
    const hcFrom = parseHcSender(text);
    const hcNote = parseHcNote(text);
    const displayText = hcFrom ? null : formatSlashCommand(text);
    const turn = {
      id: this.nextTurnId++,
      user: displayText,
      rawUser: text,
      pastedUser: claude && !hcFrom && !hcNote ? claudePastedText(text) : null,
      hcFrom,
      hcNote,
      notice: null,
      isOwner: !hcFrom && !hcNote,
      startedAt: ts,
      endedAt: ts,
      steps: [],
      items: [],
      queued: [],
      changedFiles: [],
      commands: [],
      usageByKey: new Map(),
      outputTokens: 0,
      reply: null,
      replyMsgId: null,
      runningTools: 0,
      blockCount: 0,
    };
    this.turns.push(turn);
    this.syncTurnBlockCount(turn);
    return turn;
  }

  touchEnd(turn, ts) {
    if (ts === null) return;
    if (turn.startedAt === null) turn.startedAt = ts;
    if (turn.endedAt === null || ts >= turn.endedAt) turn.endedAt = ts;
  }

  pushStep(turn, step) {
    this.touchEnd(turn, step.at);
    const offsetSec = turn.startedAt !== null && step.at !== null
      ? Math.max(0, Math.round((step.at - turn.startedAt) / 1000))
      : 0;
    turn.steps.push({ ...step, offsetSec });
  }

  recordTurnTool(turn, { id, tool, input }) {
    const lower = String(tool ?? "").toLowerCase();
    if (FILE_WRITE_TOOLS.has(lower) && input && typeof input === "object") {
      const rawPath = input.file_path ?? input.path ?? input.notebook_path ?? input.Path ?? input.TargetFile;
      if (typeof rawPath === "string" && rawPath.trim()) {
        const filePath = rawPath.trim();
        if (!turn.changedFiles.includes(filePath)) turn.changedFiles.push(filePath);
        if (id) {
          const key = `${turn.id}\n${filePath}`;
          const calls = this.writeCalls.get(key) ?? new Set();
          calls.add(id);
          this.writeCalls.set(key, calls);
          this.writeById.set(id, { turn, filePath, key });
        }
      }
    }
    if (SHELL_TOOLS.has(lower)) {
      const rawCmd = typeof input === "string"
        ? input
        : (input && typeof input === "object"
          ? (input.command ?? input.cmd ?? input.CommandLine ?? "")
          : "");
      const cmd = typeof rawCmd === "string" ? rawCmd.trim() : "";
      turn.commands.push({ id: id ?? null, tool, command: cmd || tool });
    }
  }

  pushToolCallItem(turn, { id, tool, input, arg, ts }) {
    if (id && this.toolItemsById.has(id)) {
      return this.toolItemsById.get(id);
    }
    this.recordTurnTool(turn, { id, tool, input });
    const question = parseQuestionCall(tool, input);
    const item = {
      kind: "tool",
      itemKey: id ? `tool:${id}` : `tool:${turn.id}:${this.nextItemSeq++}`,
      id: id ?? null,
      tool,
      arg,
      header: formatToolHeader(tool, input),
      status: "running",
      output: "",
      totalLines: 0,
      truncated: false,
      size: 0,
      startedAt: ts,
      endedAt: null,
      durationMs: null,
      ...(question ? { question } : {}),
    };
    turn.items.push(item);
    turn.runningTools += 1;
    if (id) {
      this.toolItemsById.set(id, item);
      this.toolTurnById.set(id, turn);
    }
    this.syncTurnBlockCount(turn);
    return item;
  }

  // A write that failed changed no file: its path leaves the list when no other write of it is left.
  dropFailedWrite(id) {
    const write = id ? this.writeById.get(id) : null;
    if (!write) return;
    this.writeById.delete(id);
    const calls = this.writeCalls.get(write.key);
    if (!calls) return;
    calls.delete(id);
    if (calls.size > 0) return;
    this.writeCalls.delete(write.key);
    const at = write.turn.changedFiles.indexOf(write.filePath);
    if (at >= 0) write.turn.changedFiles.splice(at, 1);
  }

  applyToolResultItem(turn, { id, tool, content, toolUseResult = null, details = null, isError = false, ts = null, durationMs = null, size = null }) {
    if (isError) this.dropFailedWrite(id);
    const parsedOut = extractToolOutput(content, toolUseResult);
    const byteSize = typeof size === "number" ? size : contentByteSize(content);
    let item = id ? this.toolItemsById.get(id) : null;
    if (!item) {
      item = {
        kind: "tool",
        itemKey: id ? `tool:${id}` : `tool:${turn.id}:${this.nextItemSeq++}`,
        id: id ?? null,
        tool,
        arg: "",
        header: formatToolHeader(tool, null),
        status: isError ? "error" : "ok",
        output: parsedOut.text,
        totalLines: parsedOut.totalLines,
        truncated: parsedOut.truncated,
        size: byteSize,
        startedAt: null,
        endedAt: ts,
        durationMs: null,
      };
      turn.items.push(item);
      if (id) {
        this.toolItemsById.set(id, item);
        this.toolTurnById.set(id, turn);
      }
      this.syncTurnBlockCount(turn);
    } else {
      if (item.status === "running") {
        const ownerTurn = (id && this.toolTurnById.get(id)) || turn;
        if (ownerTurn && typeof ownerTurn.runningTools === "number") {
          ownerTurn.runningTools = Math.max(0, ownerTurn.runningTools - 1);
        }
      }
      item.status = isError ? "error" : "ok";
      item.output = parsedOut.text;
      item.totalLines = parsedOut.totalLines;
      item.truncated = parsedOut.truncated;
      item.size = byteSize;
      item.endedAt = ts;
      if (item.question) {
        applyQuestionResult(item.question, {
          toolUseResult,
          details,
          isError,
          parsedOutText: parsedOut.text,
        });
      }
    }

    if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) {
      item.durationMs = durationMs;
    } else if (item.startedAt !== null && ts !== null && ts >= item.startedAt) {
      item.durationMs = ts - item.startedAt;
    }
    return item;
  }

  pushThinkingItem(turn, text, msgId = null, ts = null) {
    const clean = typeof text === "string" ? text.trim() : "";
    if (!clean) return;
    const prev = turn.items.length > 0 ? turn.items[turn.items.length - 1] : null;
    if (prev && prev.kind === "thinking" && msgId && prev.msgId === msgId) {
      if (prev.text === clean) return;
      prev.text = `${prev.text}\n\n${clean}`;
      if (ts !== null && prev.ts === null) prev.ts = ts;
      return;
    }
    turn.items.push({
      kind: "thinking",
      itemKey: `think:${turn.id}:${this.nextItemSeq++}`,
      msgId,
      text: clean,
      ts,
    });
  }

  pushAssistantTextItem(turn, text, msgId = null, ts = null) {
    if (!text) return;
    const prev = turn.items.length > 0 ? turn.items[turn.items.length - 1] : null;
    if (prev && prev.kind === "text" && msgId && prev.msgId === msgId) {
      if (prev.text === text) return prev.itemKey;
      prev.text = `${prev.text}\n\n${text}`;
      if (ts !== null && prev.ts === null) prev.ts = ts;
      return prev.itemKey;
    }
    const itemKey = `text:${turn.id}:${this.nextItemSeq++}`;
    turn.items.push({
      kind: "text",
      itemKey,
      msgId,
      text,
      ts,
    });
    this.syncTurnBlockCount(turn);
    return itemKey;
  }

  dropAssistantTextItems(turn, msgId) {
    if (!turn || !msgId || !Array.isArray(turn.items) || turn.items.length === 0) return;
    const next = turn.items.filter((item) => !(item && (item.kind === "text" || item.kind === "thinking") && item.msgId === msgId));
    if (next.length !== turn.items.length) {
      turn.items = next;
      this.syncTurnBlockCount(turn);
    }
  }

  // A failed stop ends its attempt and hides the text of that attempt: with a message ID, the text
  // of that ID in the turn; with none, only the open record with no ID right before it in the same
  // turn (noteNoIdRecord). The text of another, completed reply stays.
  failAttempt(turn, acc, msgId, openNoId) {
    acc.failed = true;
    acc.texts = [];
    if (msgId) {
      this.dropAssistantTextItems(turn, msgId);
      if (turn.replyMsgId === msgId) {
        turn.reply = null;
        turn.replyMsgId = null;
        turn.finalReplyItemKey = null;
        this.syncTurnBlockCount(turn);
      }
      return;
    }
    if (!openNoId || openNoId.turn !== turn) return;
    const dropped = new Set(openNoId.items);
    turn.items = turn.items.filter((item) => !dropped.has(item));
    if (openNoId.reply !== null && turn.replyMsgId === null && turn.reply === openNoId.reply) turn.reply = null;
    this.syncTurnBlockCount(turn);
  }

  // A record with no message ID and no stop reason is still open: keep its text items, so that a
  // failure with no ID as the next assistant record of the same turn can hide them. Any other
  // assistant record, user record or Pi message ends it.
  noteNoIdRecord(turn, msgId, stopReason, firstItem, reply) {
    this.openNoIdAttempt = !msgId && stopReason == null
      ? { turn, items: turn.items.slice(firstItem).filter((item) => item.kind === "text" || item.kind === "thinking"), reply }
      : null;
  }

  recordUsage(key, entry, turn = null) {
    if (!entry) return;
    const mapKey = key || `u:${++this.usageSeq}`;
    const prev = this.usageByKey.get(mapKey);
    if (prev) {
      this.usageTotals.uncachedInput -= prev.input;
      this.usageTotals.output -= prev.output;
      this.usageTotals.cacheRead -= prev.cacheRead;
      this.usageTotals.cacheWrite -= prev.cacheWrite;
      this.usageTotals.summedCost -= prev.costUsd;
    }
    this.usageByKey.set(mapKey, entry);
    this.usageTotals.uncachedInput += entry.input;
    this.usageTotals.output += entry.output;
    this.usageTotals.cacheRead += entry.cacheRead;
    this.usageTotals.cacheWrite += entry.cacheWrite;
    this.usageTotals.summedCost += entry.costUsd;
    if (turn && turn.usageByKey) {
      const prevOut = turn.usageByKey.get(mapKey) ?? 0;
      const nextOut = entry.output;
      if (nextOut !== prevOut) {
        turn.usageByKey.set(mapKey, nextOut);
        turn.outputTokens = Math.max(0, (turn.outputTokens || 0) + (nextOut - prevOut));
      }
    }
    if (entry.contextTokens > 0) {
      this.latestContextTokens = entry.contextTokens;
      // Fresh usage takes its own window, else the latest window reported for this model.
      if (entry.contextWindow) {
        this.latestContextWindow = entry.contextWindow;
        this.pendingContextWindow = entry.contextWindow;
      } else if (this.pendingContextWindow !== null) {
        this.latestContextWindow = this.pendingContextWindow;
      }
    } else if (entry.contextWindow) {
      this.pendingContextWindow = entry.contextWindow;
    }
    if (!this.sysInferred) {
      const promptInput = entry.input + entry.cacheRead + entry.cacheWrite;
      if (promptInput > 0) {
        const nonSys = this.contextEstimates.prompt
          + this.contextEstimates.assistant
          + this.contextEstimates.think
          + this.contextEstimates.tools;
        this.contextEstimates.sys = Math.max(0, promptInput - nonSys);
        this.sysInferred = true;
      }
    }
  }

  usageSummary() {
    const uncachedInput = Math.max(0, this.usageTotals.uncachedInput);
    const output = Math.max(0, this.usageTotals.output);
    const cacheRead = Math.max(0, this.usageTotals.cacheRead);
    const cacheWrite = Math.max(0, this.usageTotals.cacheWrite);
    const summedCost = Math.max(0, this.usageTotals.summedCost);
    const input = uncachedInput + cacheRead + cacheWrite;
    const costUsd = this.reportedCostUsd !== null ? this.reportedCostUsd : summedCost;
    const hasUsage = this.usageByKey.size > 0 || this.reportedCostUsd !== null;
    return {
      hasUsage,
      input,
      uncachedInput,
      output,
      cacheRead,
      cacheWrite,
      costUsd,
      contextTokens: this.latestContextTokens,
      contextWindow: this.latestContextWindow,
      estimates: { ...this.contextEstimates },
      sessionStartedAt: this.sessionStartedAt,
    };
  }

  pushLines(lines) {
    if (!Array.isArray(lines)) return;
    for (const line of lines) {
      if (typeof line !== "string") continue;
      const trimmed = line.trim();
      if (!trimmed) continue;
      this.linesSeen += 1;
      let d;
      try {
        d = JSON.parse(trimmed);
      } catch {
        this.parseErrors += 1;
        continue;
      }
      if (!d || typeof d !== "object" || Array.isArray(d)) {
        this.parseErrors += 1;
        continue;
      }
      this.consumeEntry(d, trimmed);
    }
  }

  consumeEntry(d, line) {
    const type = d.type;
    if (type === "chat_pane_skipped") {
      this.pushNoticeTurn("one long entry skipped", null);
      return;
    }
    // Detect Pi format: "session", "model_change", "thinking_level_change", "compaction", "message".
    if (type === "session") {
      this.format = "pi";
      this.noteSessionTime(parseTimestamp(d.timestamp));
      return;
    }
    if (type === "compaction") {
      this.format = "pi";
      this.noteSessionTime(parseTimestamp(d.timestamp));
      this.resetContextEstimatesForCompaction(typeof d.summary === "string" ? d.summary : "");
      return;
    }
    if (type === "model_change") {
      this.format = "pi";
      const nextWindow = optionalPositiveNumber(d.contextWindow ?? d.context_window);
      // Usage measured before any model was named belongs to no known model.
      const unattributed = this.modelId === null && this.latestContextTokens > 0;
      const changed = typeof d.modelId === "string" && d.modelId
        ? this.setPiModel(d.provider, d.modelId)
        : true;
      if (changed || unattributed) {
        // A new model: clear both context fields, keep session totals, and wait for its usage.
        this.clearContextForModelChange(nextWindow);
      } else if (nextWindow !== null) {
        // The same model again: keep the measurement; a reported window waits for fresh usage.
        this.pendingContextWindow = nextWindow;
      }
      return;
    }
    if (type === "thinking_level_change") {
      this.format = "pi";
      if (typeof d.thinkingLevel === "string" && d.thinkingLevel.trim()) {
        this.thinkingLevel = d.thinkingLevel.trim();
      }
      return;
    }
    if (type === "cost-state") {
      this.format = this.format ?? "claude";
      if (typeof d.totalCostUSD === "number" && Number.isFinite(d.totalCostUSD) && d.totalCostUSD >= 0) {
        this.reportedCostUsd = d.totalCostUSD;
      }
      return;
    }
    if (type === "message") {
      this.format = "pi";
      this.consumePiMessage(d);
      return;
    }
    if (type === "attachment") {
      this.format = this.format ?? "claude";
      this.consumeClaudeAttachment(d);
      return;
    }
    if (type === "user") {
      this.format = "claude";
      this.consumeClaudeUser(d, line);
      return;
    }
    if (type === "assistant") {
      this.format = "claude";
      this.consumeClaudeAssistant(d);
      return;
    }
    if (AGY_ROW_TYPES.has(type) && Number.isInteger(d.step_index)) {
      this.format = "agy";
      this.consumeAgyRow(d);
      return;
    }
    // Known metadata/system entry types in Claude Code or Pi: ignore without error.
  }

  noteClaudeStopHookBlock() {
    const turn = this.turns.at(-1);
    if (!turn || turn.notice === INTERRUPTED_NOTICE || !turn.reply) return;
    if (this.claudeStopHookPending?.turn === turn) return;
    this.claudeStopHookPending = { turn, start: turn.items.length };
  }

  consumeClaudeAttachment(d) {
    if (d.isSidechain) return;
    const a = d.attachment;
    if (!a || typeof a !== "object") return;
    if (a.type === "hook_blocking_error" && a.hookEvent === "Stop") {
      this.noteClaudeStopHookBlock();
      return;
    }
    if (a.type !== "queued_command") return;
    const originKind = a.origin && typeof a.origin === "object" ? a.origin.kind : "human";
    if (originKind !== undefined && originKind !== "human") return;
    const text = typeof a.prompt === "string" ? a.prompt.trim() : "";
    if (!text || isInterruptMessage(text) || /^\s*<task-notification>/.test(text)) return;
    if (this.turns.length === 0) return;
    const ts = parseTimestamp(d.timestamp);
    const turn = this.turns[this.turns.length - 1];
    // The time stays on the queued item: a queued prompt is no work of the turn.
    turn.queued.push({ at: ts, text, pasted: claudePastedText(text) });
  }

  consumeClaudeUser(d, line) {
    this.openNoIdAttempt = null;
    if (d.isSidechain) return;
    if (d.isMeta) {
      if (isClaudeStopHookFeedback(d)) this.noteClaudeStopHookBlock();
      return;
    }
    const ts = parseTimestamp(d.timestamp);
    this.noteSessionTime(ts);
    if (d.isCompactSummary) {
      this.resetContextEstimatesForCompaction(extractText(d.message?.content));
      this.pushNoticeTurn("Conversation compacted", ts);
      return;
    }
    const msg = d.message;
    if (!msg || typeof msg !== "object" || msg.role !== "user") return;
    const content = msg.content;

    if (typeof content === "string") {
      const text = content.trim();
      if (!text) return;
      if (isInterruptMessage(text)) {
        this.pushNoticeTurn(INTERRUPTED_NOTICE, ts);
        return;
      }
      this.contextEstimates.prompt += estimateTextTokens(text);
      this.startUserTurn(text, ts, { claude: true });
      return;
    }
    if (!Array.isArray(content)) return;

    const toolResults = content.filter((b) => b && typeof b === "object" && b.type === "tool_result");
    if (toolResults.length > 0) {
      const turn = this.ensureTurn(ts);
      const tur = d.toolUseResult && typeof d.toolUseResult === "object" ? d.toolUseResult : null;
      const explicitMs = tur && typeof tur.durationMs === "number" && Number.isFinite(tur.durationMs)
        ? tur.durationMs
        : null;
      for (const res of toolResults) {
        const tool = this.toolNames.get(res.tool_use_id) || "tool";
        const byteSize = contentByteSize(res.content);
        this.contextEstimates.tools += estimateContentTokens(res.content);
        this.pushStep(turn, {
          kind: "result",
          at: ts,
          tool,
          size: byteSize,
          isError: Boolean(res.is_error),
        });
        const item = this.applyToolResultItem(turn, {
          id: typeof res.tool_use_id === "string" ? res.tool_use_id : null,
          tool,
          content: res.content,
          toolUseResult: toolResults.length === 1 ? tur : null,
          isError: Boolean(res.is_error),
          ts,
          durationMs: toolResults.length === 1 ? explicitMs : null,
          size: byteSize,
        });
        if (item.question?.harness === "claude") {
          const source = d.permissionDecision?.source;
          const answers = !res.is_error && toolResults.length === 1 ? tur?.answers : null;
          const ambiguous = source === "hook" && answers && (!line || !boundClaudeResult(d, res) || duplicateResultKey(line));
          CLAUDE_RESULTS.set(item.question, { source, sessionId: d.sessionId, session_id: d.session_id,
            session: d.session, answers: ambiguous ? null : answers });
        }
      }
      const trailing = extractText(content);
      if (trailing && isInterruptMessage(trailing)) {
        this.pushNoticeTurn(INTERRUPTED_NOTICE, ts);
      }
      return;
    }

    const text = extractText(content);
    if (!text) return;
    if (isInterruptMessage(text)) {
      this.pushNoticeTurn(INTERRUPTED_NOTICE, ts);
      return;
    }
    this.contextEstimates.prompt += estimateContentTokens(content);
    this.startUserTurn(text, ts, { claude: true });
  }

  consumeClaudeAssistant(d) {
    const openNoId = this.openNoIdAttempt;
    this.openNoIdAttempt = null;
    if (d.isSidechain) return;
    const msg = d.message;
    if (!msg || typeof msg !== "object" || msg.role !== "assistant") return;
    const ts = parseTimestamp(d.timestamp);
    this.noteSessionTime(ts);
    if (typeof msg.model === "string" && msg.model) {
      if (this.model !== null && msg.model !== this.model) {
        this.clearContextForModelChange(null);
      }
      this.model = msg.model;
    }
    const effort = typeof d.perTurnEffort === "string" && d.perTurnEffort.trim()
      ? d.perTurnEffort.trim()
      : (typeof d.effort === "string" && d.effort.trim() ? d.effort.trim() : null);
    if (effort) this.thinkingLevel = effort;

    const msgId = typeof msg.id === "string" && msg.id ? msg.id : null;
    let acc = msgId ? this.claudeMessages.get(msgId) : null;
    // A failed stop ended that attempt: a later record of the same ID is a retry in the current turn.
    if (acc && acc.failed) acc = null;
    const turn = acc ? acc.turn : this.ensureTurn(ts);
    if (!acc) {
      acc = { turn, texts: [], hasToolUse: false, failed: false };
      if (msgId) this.claudeMessages.set(msgId, acc);
    }
    if (msg.usage && typeof msg.usage === "object") {
      const u = msg.usage;
      const input = finiteNumber(u.input_tokens);
      const output = finiteNumber(u.output_tokens);
      const cacheRead = finiteNumber(u.cache_read_input_tokens);
      const cacheWrite = finiteNumber(u.cache_creation_input_tokens);
      const contextTokens = contextTokensOf({ input, cacheRead, cacheWrite, output });
      const contextWindow = optionalPositiveNumber(u.context_window ?? u.contextWindow ?? d.contextWindow);
      this.recordUsage(msgId ? `claude:${msgId}` : null, {
        input,
        output,
        cacheRead,
        cacheWrite,
        costUsd: 0,
        contextTokens,
        contextWindow,
      }, turn);
    }
    this.touchEnd(turn, ts);
    const firstItem = turn.items.length;

    const isFailedStop = isFailedStopReason(msg.stop_reason);
    if (isFailedStop) this.failAttempt(turn, acc, msgId, openNoId);

    const content = msg.content;
    if (typeof content === "string") {
      const text = content.trim();
      if (text && !isFailedStop) {
        acc.texts.push(text);
        this.contextEstimates.assistant += estimateTextTokens(text);
        acc.lastTextKey = this.pushAssistantTextItem(turn, text, msgId, ts);
      }
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking") {
          const rawThinking = typeof block.thinking === "string"
            ? block.thinking
            : (typeof block.text === "string" ? block.text : "");
          if (rawThinking.trim() && !isFailedStop) {
            this.contextEstimates.think += estimateTextTokens(rawThinking);
            this.pushThinkingItem(turn, rawThinking, msgId, ts);
          }
          continue;
        }
        if (block.type === "tool_use") {
          acc.hasToolUse = true;
          const name = typeof block.name === "string" && block.name ? block.name : "tool";
          const id = typeof block.id === "string" && block.id ? block.id : null;
          if (id) this.toolNames.set(id, name);
          const arg = summarizeToolArgs(block.input);
          this.contextEstimates.assistant += estimateTextTokens(name) + estimateContentTokens(block.input);
          this.pushStep(turn, {
            kind: "call",
            at: ts,
            tool: name,
            arg,
          });
          this.pushToolCallItem(turn, { id, tool: name, input: block.input, arg, ts });
        } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          if (!isFailedStop) {
            const text = block.text.trim();
            acc.texts.push(text);
            this.contextEstimates.assistant += estimateTextTokens(text);
            acc.lastTextKey = this.pushAssistantTextItem(turn, text, msgId, ts);
          }
        }
      }
    }

    const isToolStop = msg.stop_reason === "tool_use" || acc.hasToolUse;
    const isFinalStop = !isToolStop && !isFailedStop && CLAUDE_FINAL_STOP_REASONS.has(msg.stop_reason);
    let reply = null;
    if (isToolStop || isFailedStop) {
      if (msgId && turn.replyMsgId === msgId) {
        // A later entry of the same message id added a tool call (or failed): not the final reply.
        turn.reply = null;
        turn.replyMsgId = null;
        turn.finalReplyItemKey = null;
        this.syncTurnBlockCount(turn);
      }
      if (!isFailedStop && this.claudeStopHookPending?.turn === turn) {
        CLAUDE_STOP_HOOK_START.set(turn, this.claudeStopHookPending.start);
        this.claudeStopHookPending = null;
      }
    } else if (acc.texts.length > 0) {
      reply = acc.texts.join("\n\n");
      turn.reply = reply;
      turn.replyMsgId = msgId;
      // Only an explicit stop proves a reply. Keep its position even when it spans several items.
      turn.finalReplyItemKey = msg.stop_reason === "end_turn" ? acc.lastTextKey : null;
      CLAUDE_STOP_HOOK_START.delete(turn);
      if (this.claudeStopHookPending?.turn === turn) this.claudeStopHookPending = null;
      this.syncTurnBlockCount(turn);
    } else if (isFinalStop) {
      CLAUDE_STOP_HOOK_START.delete(turn);
      if (this.claudeStopHookPending?.turn === turn) this.claudeStopHookPending = null;
    } else if (turn.items.length > firstItem && this.claudeStopHookPending?.turn === turn) {
      CLAUDE_STOP_HOOK_START.set(turn, this.claudeStopHookPending.start);
      this.claudeStopHookPending = null;
    }
    this.noteNoIdRecord(turn, msgId, msg.stop_reason, firstItem, reply);
  }

  // A row of an agy transcript_full.jsonl. A USER_INPUT holds the typed text in <USER_REQUEST>. A
  // PLANNER_RESPONSE holds the text of the model and its tool_calls, which have no IDs: the next
  // GENERIC row holds the result of the oldest open call. A SYSTEM_MESSAGE (the text of a hook, the
  // message of a subagent) is neither a prompt of the owner nor a reply.
  consumeAgyRow(d) {
    const ts = parseTimestamp(d.created_at);
    this.noteSessionTime(ts);
    const content = typeof d.content === "string" ? d.content : "";
    const failed = typeof d.status === "string" && AGY_FAILED_RE.test(d.status);
    if (d.type === "USER_INPUT") {
      // A call with no result before the next prompt keeps no claim on a later result.
      this.agyOpenCalls = [];
      const request = AGY_REQUEST_RE.exec(content);
      const text = (request ? request[1] : content).trim();
      if (text) {
        this.contextEstimates.prompt += estimateTextTokens(text);
        this.startUserTurn(text, ts);
      }
      return;
    }
    if (d.type === "GENERIC") {
      const call = this.agyOpenCalls.shift();
      if (!call) return;
      const turn = this.toolTurnById.get(call.id) || this.ensureTurn(ts);
      const output = content.replace(AGY_RESULT_HEAD_RE, "");
      const byteSize = contentByteSize(output);
      this.contextEstimates.tools += estimateTextTokens(output);
      this.pushStep(turn, { kind: "result", at: ts, tool: call.tool, size: byteSize, isError: failed });
      this.applyToolResultItem(turn, { id: call.id, tool: call.tool, content: output, isError: failed, ts, size: byteSize });
      return;
    }
    if (d.type !== "PLANNER_RESPONSE") return;

    const msgId = `agy:${d.step_index}`;
    const turn = this.ensureTurn(ts);
    this.touchEnd(turn, ts);
    if (typeof d.model === "string" && d.model) {
      if (this.model !== null && d.model !== this.model) this.clearContextForModelChange(null);
      this.model = d.model;
    }
    if ("input_tokens" in d || "cache_read_tokens" in d || "output_tokens" in d) {
      const input = finiteNumber(d.input_tokens);
      const cacheRead = finiteNumber(d.cache_read_tokens);
      const output = finiteNumber(d.output_tokens);
      this.recordUsage(msgId, {
        input,
        output,
        cacheRead,
        cacheWrite: 0,
        costUsd: 0,
        contextTokens: contextTokensOf({ input, cacheRead, cacheWrite: 0, output }),
        contextWindow: null,
      }, turn);
    }
    if (!failed && typeof d.thinking === "string" && d.thinking.trim()) {
      this.contextEstimates.think += estimateTextTokens(d.thinking);
      this.pushThinkingItem(turn, d.thinking, msgId, ts);
    }
    const calls = failed || !Array.isArray(d.tool_calls) ? [] : d.tool_calls;
    calls.forEach((call, k) => {
      if (!call || typeof call !== "object") return;
      const name = typeof call.name === "string" && call.name ? call.name : "tool";
      const input = call.args && typeof call.args === "object" ? call.args : null;
      const id = `${msgId}:${k}`;
      if (this.toolItemsById.has(id)) return;
      this.toolNames.set(id, name);
      const arg = summarizeToolArgs(input);
      this.contextEstimates.assistant += estimateTextTokens(name) + estimateContentTokens(input);
      this.pushStep(turn, { kind: "call", at: ts, tool: name, arg });
      this.pushToolCallItem(turn, { id, tool: name, input, arg, ts });
      this.agyOpenCalls.push({ id, tool: name });
    });
    const text = content.trim();
    if (!text || failed) return;
    this.contextEstimates.assistant += estimateTextTokens(text);
    this.pushAssistantTextItem(turn, text, msgId);
    if (calls.length === 0) {
      turn.reply = text;
      turn.replyMsgId = msgId;
      this.syncTurnBlockCount(turn);
    }
  }

  consumePiMessage(d) {
    const openNoId = this.openNoIdAttempt;
    this.openNoIdAttempt = null;
    const msg = d.message;
    if (!msg || typeof msg !== "object") return;
    const ts = parseTimestamp(d.timestamp ?? msg.timestamp);
    this.noteSessionTime(ts);
    const role = msg.role;

    if (role === "user") {
      this.piFinishedTurn = null;
      const text = extractText(msg.content);
      if (text) {
        this.contextEstimates.prompt += estimateContentTokens(msg.content);
        this.startUserTurn(text, ts);
      } else {
        const turn = this.turns.at(-1);
        if (turn?.reply) PI_HIDDEN_PROMPT_START.set(turn, turn.items.length);
      }
      return;
    }

    if (role === "toolResult") {
      const turn = this.ensureTurn(ts);
      const id = typeof msg.toolCallId === "string" && msg.toolCallId ? msg.toolCallId : null;
      const tool = (typeof msg.toolName === "string" && msg.toolName)
        || (id ? this.toolNames.get(id) : null)
        || "tool";
      const explicitMs = typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs)
        ? msg.durationMs
        : null;
      const byteSize = contentByteSize(msg.content);
      this.contextEstimates.tools += estimateContentTokens(msg.content);
      this.pushStep(turn, {
        kind: "result",
        at: ts,
        tool,
        size: byteSize,
        isError: Boolean(msg.isError),
      });
      this.applyToolResultItem(turn, {
        id,
        tool,
        content: msg.content,
        details: msg.details && typeof msg.details === "object" ? msg.details : null,
        isError: Boolean(msg.isError),
        ts,
        durationMs: explicitMs,
        size: byteSize,
      });
      return;
    }

    if (role === "assistant") {
      if (typeof msg.model === "string" && msg.model) {
        if (this.setPiModel(msg.provider, msg.model)) {
          this.clearContextForModelChange(null);
        }
      }
      if (typeof msg.thinkingLevel === "string" && msg.thinkingLevel.trim()) {
        this.thinkingLevel = msg.thinkingLevel.trim();
      }
      const rawId = typeof msg.id === "string" && msg.id
        ? msg.id
        : (typeof d.id === "string" && d.id ? d.id : null);
      const msgId = rawId ? `pi:${rawId}` : null;
      let acc = msgId ? this.piMessages.get(msgId) : null;
      // A failed stop ended that attempt: a later record of the same ID is a retry in the current turn.
      if (acc && acc.failed) acc = null;
      const stopReason = msg.stopReason;
      const isFailedStop = isFailedStopReason(stopReason);
      let turn = acc ? acc.turn : this.ensureTurn(ts);
      if (!acc) {
        // Pi can wake without a user row. Wait for new work, not a wake or a failed attempt.
        if (!isFailedStop && turn.reply && turn === this.piFinishedTurn) {
          turn = this.pushNoticeTurn("The agent continued", ts);
        }
        acc = { turn, texts: [], hasToolCall: false, failed: false };
        if (msgId) this.piMessages.set(msgId, acc);
      }
      if (msg.usage && typeof msg.usage === "object") {
        const u = msg.usage;
        const input = finiteNumber(u.input);
        const output = finiteNumber(u.output);
        const cacheRead = finiteNumber(u.cacheRead);
        const cacheWrite = finiteNumber(u.cacheWrite);
        const costUsd = finiteNumber(u.cost?.total);
        const total = finiteNumber(u.totalTokens) || contextTokensOf({ input, cacheRead, cacheWrite, output });
        const contextWindow = optionalPositiveNumber(u.contextWindow ?? u.context_window ?? d.contextWindow);
        const key = typeof d.id === "string" && d.id ? `pi:${d.id}` : null;
        this.recordUsage(key, {
          input,
          output,
          cacheRead,
          cacheWrite,
          costUsd,
          contextTokens: total,
          contextWindow,
        }, turn);
      }
      this.touchEnd(turn, ts);
      const firstItem = turn.items.length;

      if (isFailedStop) this.failAttempt(turn, acc, msgId, openNoId);

      const content = msg.content;
      if (typeof content === "string") {
        const text = content.trim();
        if (text && !isFailedStop) {
          acc.texts.push(text);
          this.contextEstimates.assistant += estimateTextTokens(text);
          acc.lastTextKey = this.pushAssistantTextItem(turn, text, msgId, ts);
        }
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "thinking") {
            const rawThinking = typeof block.thinking === "string"
              ? block.thinking
              : (typeof block.text === "string" ? block.text : "");
            if (rawThinking.trim() && !isFailedStop) {
              this.contextEstimates.think += estimateTextTokens(rawThinking);
              this.pushThinkingItem(turn, rawThinking, msgId, ts);
            }
            continue;
          }
          if (block.type === "toolCall") {
            acc.hasToolCall = true;
            const name = typeof block.name === "string" && block.name ? block.name : "tool";
            const id = typeof block.id === "string" && block.id ? block.id : null;
            if (id) this.toolNames.set(id, name);
            const arg = summarizeToolArgs(block.arguments);
            this.contextEstimates.assistant += estimateTextTokens(name) + estimateContentTokens(block.arguments);
            this.pushStep(turn, {
              kind: "call",
              at: ts,
              tool: name,
              arg,
            });
            this.pushToolCallItem(turn, { id, tool: name, input: block.arguments, arg, ts });
          } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
            if (!isFailedStop) {
              const text = block.text.trim();
              acc.texts.push(text);
              this.contextEstimates.assistant += estimateTextTokens(text);
              acc.lastTextKey = this.pushAssistantTextItem(turn, text, msgId, ts);
            }
          }
        }
      }

      const isToolStop = stopReason === "toolUse" || acc.hasToolCall;
      let reply = null;
      if (isToolStop || isFailedStop) {
        if (msgId && turn.replyMsgId === msgId) {
          turn.reply = null;
          turn.replyMsgId = null;
          turn.finalReplyItemKey = null;
          this.syncTurnBlockCount(turn);
        }
      } else if (acc.texts.length > 0) {
        reply = acc.texts.join("\n\n");
        turn.reply = reply;
        turn.replyMsgId = msgId;
        turn.finalReplyItemKey = stopReason === "stop" ? acc.lastTextKey : null;
        PI_HIDDEN_PROMPT_START.delete(turn);
        // A length limit ends the reply too. Text without a stop reason can still be streaming.
        if (turn === this.turns.at(-1)) {
          this.piFinishedTurn = stopReason === "stop" || stopReason === "length" ? turn : null;
        }
        this.syncTurnBlockCount(turn);
      }
      this.noteNoIdRecord(turn, msgId, stopReason, firstItem, reply);
    }
  }

  snapshot() {
    let steps = 0;
    let replies = 0;
    for (const t of this.turns) {
      steps += t.steps.length;
      if (t.reply) replies += 1;
    }
    return {
      turns: this.turns,
      model: this.model,
      thinkingLevel: this.thinkingLevel,
      format: this.format,
      usage: this.usageSummary(),
      stats: {
        lines: this.linesSeen,
        turns: this.turns.length,
        steps,
        replies,
        parseErrors: this.parseErrors,
      },
    };
  }
}

export function parseTranscript(input) {
  const parser = new TranscriptParser();
  const lines = Array.isArray(input) ? input : String(input ?? "").split(/\r?\n/);
  parser.pushLines(lines);
  return parser.snapshot();
}
