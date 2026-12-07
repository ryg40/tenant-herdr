// Pure turn projection and fold state helpers for chat-pane's chat mode ("Folded history").
// Combines compact 1-line older-turn rows with a calm Claude/Codex conversation flow
// (compact right-aligned user bubble, quiet inline thinking and tool disclosure lines,
// and plain Markdown replies) for the newest turn and any clicked older turn.
// No import from "gpui-kit", "gpui-base", or "herdr", so Node can test and probe it directly.
import { CONTEXT_THRESHOLDS } from "../_lib/ops-footer.js";
import { formatDuration } from "../_lib/transcript.js";
import { buildToolChips, noteSender, oneLine } from "./boxes.js";
import { imageDisplayName, sentMessageText, splitMessageImages } from "./image-attachments.js";

export const DEFAULT_VISIBLE_TURNS = 60;

export const PICKED_CONTEXT_MARKS = Object.freeze([
  Object.freeze({ percent: CONTEXT_THRESHOLDS.prepare, label: "plan", stageWord: "PLAN", tone: "plan" }),
  Object.freeze({ percent: CONTEXT_THRESHOLDS.transition, label: "warn", stageWord: "WARN", tone: "warn" }),
  Object.freeze({ percent: CONTEXT_THRESHOLDS.critical, label: "crit", stageWord: "CRIT", tone: "crit" }),
]);

/**
 * Single rule for the displayed context percentage, stage word, and 60%/75%/90% threshold marks.
 * Clamps the used/window ratio to 0..1 first and floors the percentage so display, badge, and
 * marks always agree. Returns percent null and stageWord null when window is not a finite > 0.
 */
export function contextStageForPercent(used, window) {
  const hasWindow = typeof window === "number" && Number.isFinite(window) && window > 0;
  let percent = null;
  if (hasWindow) {
    const u = typeof used === "number" && Number.isFinite(used) && used >= 0 ? used : 0;
    const ratio = Math.min(1, Math.max(0, u / window));
    if (ratio >= 1) {
      percent = 100;
    } else if (ratio <= 0) {
      percent = 0;
    } else {
      const scaled = Number.isFinite(u * 100) ? (u * 100) / window : ratio * 100;
      percent = Math.min(100, Math.floor(scaled));
    }
  }
  let stageWord = null;
  let tone = null;
  const marks = PICKED_CONTEXT_MARKS.map((mark) => {
    const past = percent !== null && percent >= mark.percent;
    if (past) {
      stageWord = mark.stageWord;
      tone = mark.tone;
    }
    return { ...mark, past };
  });
  return { percent, stageWord, tone, marks };
}

// Records that Claude Code writes as user text, not owner prompts.
const SYSTEM_NOISE_RE = /^\s*(?:<local-command-(?:stdout|stderr|caveat)>|<system-reminder>|<bash-(?:input|stdout|stderr)>|Caveat: The messages below were generated)/;

const pad2 = (n) => String(n).padStart(2, "0");

export function formatHm(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatWhen(ms, nowMs = Date.now()) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date(nowMs);
  const startOfDay = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);
  const hm = formatHm(ms);
  if (diffDays === 0) return hm;
  if (diffDays === 1) return `yesterday ${hm}`;
  if (diffDays > 1 && diffDays < 7) {
    return `${["sun", "mon", "tue", "wed", "thu", "fri", "sat"][d.getDay()]} ${hm}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
}

export function formatWorked(startedAt, endedAt) {
  if (typeof startedAt !== "number" || typeof endedAt !== "number") return "";
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return "";
  const sec = Math.max(0, Math.round((endedAt - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const rem = sec % 60;
    return rem ? `${m}m${rem}s` : `${m}m`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return m ? `${h}h${m}m` : `${h}h`;
}

export function plainLine(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/^#+\s*|^>\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function compactSenderName(from) {
  const name = noteSender(from);
  const roleMatch = /(?:^|[-_/])(coordinator|worker\d*|reviewer|researcher|scout)(?:-\d+)?$/i.exec(name);
  if (name.length > 14 && roleMatch) return roleMatch[1].toLowerCase();
  return name;
}

export function senderChipInfo(turn) {
  const rawFrom = turn?.hcNote?.from ?? turn?.hcFrom ?? null;
  if (rawFrom) {
    return {
      label: compactSenderName(rawFrom),
      fullLabel: noteSender(rawFrom),
      isOwner: false,
    };
  }
  return {
    label: "You",
    fullLabel: "You",
    isOwner: true,
  };
}

// `pastedUser` / `pasted`: the text inside a Claude Code paste envelope (_lib/transcript.js).
// Claude Code's entry has no field that marks a paste (its `promptSource` is "typed" for both).
// `sent`: the sent record of the thread's terminal (image-attachments.js sentRecordView). An
// entry whose whole text is a message of it is not unwrapped; else an envelope around such a
// message shows as the text inside; else the entry shows as the parser shows it (sentMessageText).

/** The text of a queued Claude Code entry as the thread shows it. */
export function queuedShownText(q, sent = null) {
  const text = String(q?.text ?? "");
  return sentMessageText({ raw: text, pasted: q?.pasted, fallback: text }, sent).text;
}

/**
 * The one-line form of a queued entry of an older turn: its text without the image lines of
 * its recorded message, or the names of those images when it has no text.
 */
export function queuedCompactText(q, sent = null) {
  const text = String(q?.text ?? "");
  const shown = sentMessageText({ raw: text, pasted: q?.pasted, fallback: text }, sent);
  const split = splitMessageImages(shown.text, shown.message?.paths);
  if (!split) return shown.text;
  return split.displayText.trim() ? split.displayText : split.paths.map((p) => imageDisplayName(p)).join(", ");
}

/**
 * The text and the title line of a turn. `sent` (the sent record of the thread's terminal): an
 * entry that is a recorded message, or a paste envelope around one, shows as that message, and
 * only the image lines of that message are images (the title then names the first one when the
 * message has no text). Any other `[image: ...]` line stays text.
 */
export function promptPreview(turn, sent = null) {
  const sender = turn?.hcNote?.from ?? turn?.hcFrom ?? null;
  const shown = turn?.hcNote
    ? { text: turn.hcNote.text, message: null }
    : sentMessageText({ raw: turn?.rawUser, pasted: turn?.pastedUser, fallback: turn?.user ?? turn?.rawUser ?? "" }, sent);
  const normalized = String(shown.text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/^\n+|\n+$/g, "");
  const fullText = normalized.trim() ? normalized : "";
  // A message with images (ticket 486): its text, or the name of its first image.
  const split = splitMessageImages(fullText, shown.message?.paths);
  const displayText = split ? split.displayText : fullText;
  const lines = displayText ? displayText.split("\n").map((l) => l.trim()).filter(Boolean) : [];
  const rawFirst = lines[0] ?? (split?.paths?.length ? imageDisplayName(split.paths[0]) : "");
  const firstLine = plainLine(rawFirst) || (sender ? `Message from ${noteSender(sender)}` : (turn?.notice ? plainLine(turn.notice) : "(empty prompt)"));
  return { firstLine, sender, fullText };
}

function finiteMs(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Quiet one-line label for a thinking block, using real transcript timestamps when available.
 * Never invents a duration.
 */
export function thinkingSummaryLabel(item, { working = false } = {}) {
  const dur = finiteMs(item?.durationMs);
  if (dur !== null && dur >= 1000) {
    return `Thought for ${formatDuration(Math.max(1, Math.round(dur / 1000)))}`;
  }
  return working ? "Thinking" : "Thought";
}

/**
 * Quiet one-line summary for a grouped set of tool calls (e.g. "Ran 3 commands"
 * or "Read 2 files · Ran 3 commands").
 */
export function toolGroupSummary(group) {
  const chips = Array.isArray(group?.chips) ? group.chips : [];
  const items = Array.isArray(group?.items) ? group.items : [];
  const text = chips.map((c) => oneLine(c.text)).filter(Boolean).join(" · ") || "Used tools";
  const icon = chips[0]?.icon || "mods/workspace-chrome/layers.svg";
  const running = chips.some((c) => c.running);
  const hasError = chips.some((c) => c.hasError);
  let totalDurationMs = 0;
  let hasDuration = false;
  for (const it of items) {
    const d = finiteMs(it?.durationMs);
    if (d !== null && d >= 0) {
      totalDurationMs += d;
      hasDuration = true;
    }
  }
  return {
    text,
    icon,
    running,
    hasError,
    durationMs: hasDuration ? totalDurationMs : null,
  };
}

/**
 * Build ordered body entries for ONE opened turn:
 * adjacent tool calls group into one quiet summary (`buildToolChips`), interleaved with
 * thinking disclosures and Markdown text blocks.
 */
export function buildTurnBoxItems(turn) {
  const out = [];
  const items = Array.isArray(turn?.items) ? turn.items : [];
  let toolRun = [];
  let hasVisibleBody = false;
  let prevTs = finiteMs(turn?.startedAt);

  const flushTools = () => {
    if (!toolRun.length) return;
    const first = toolRun[0];
    out.push({
      kind: "tool_group",
      id: `tg:${first.itemKey}`,
      groupKey: first.itemKey,
      chips: buildToolChips(toolRun),
      items: toolRun,
    });
    toolRun = [];
  };

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) continue;
    if (item.kind === "tool" && item.question) {
      hasVisibleBody = true;
      flushTools();
      out.push({
        kind: "question",
        id: `q:${item.itemKey || `${turn.id}-${i}`}`,
        itemKey: item.itemKey || `q:${turn.id}-${i}`,
        item,
      });
      prevTs = finiteMs(item.endedAt) ?? finiteMs(item.startedAt) ?? prevTs;
    } else if (item.kind === "tool") {
      hasVisibleBody = true;
      toolRun.push(item);
      prevTs = finiteMs(item.endedAt) ?? finiteMs(item.startedAt) ?? prevTs;
    } else if (item.kind === "thinking" && item.text) {
      flushTools();
      const key = item.itemKey || `think:${turn.id}-${i}`;
      const thinkTs = finiteMs(item.ts);
      const next = items[i + 1];
      const nextTs = finiteMs(next?.startedAt) ?? finiteMs(next?.ts);
      let durationMs = finiteMs(item.durationMs);
      if (durationMs === null && thinkTs !== null && prevTs !== null && thinkTs > prevTs && thinkTs - prevTs <= 3_600_000) {
        durationMs = thinkTs - prevTs;
      } else if (durationMs === null && thinkTs !== null && nextTs !== null && nextTs > thinkTs && nextTs - thinkTs <= 3_600_000) {
        durationMs = nextTs - thinkTs;
      }
      out.push({
        kind: "thinking",
        id: `think:${key}`,
        itemKey: key,
        text: item.text,
        preview: oneLine(item.text),
        lineCount: item.text.split("\n").length,
        durationMs,
      });
      if (thinkTs !== null) prevTs = thinkTs;
    } else if (item.kind === "text" && item.text) {
      hasVisibleBody = true;
      flushTools();
      out.push({
        kind: "text",
        id: `text:${item.itemKey || `${turn.id}-${i}`}`,
        item,
        index: i,
        text: item.text,
      });
      const textTs = finiteMs(item.ts);
      if (textTs !== null) prevTs = textTs;
    }
  }
  flushTools();

  if (!hasVisibleBody && turn?.reply) {
    out.push({
      kind: "reply",
      id: `reply:${turn.id}`,
      text: turn.reply,
    });
  }
  return out;
}

/**
 * Project parsed turns into chronological entries for Mix 1 "Folded history":
 * oldest turns at top (folded by default), newest turn at bottom (open by default).
 */
export function foldedEntries(turns) {
  if (!Array.isArray(turns)) return [];
  const entries = [];
  let number = 0;

  for (const turn of turns) {
    if (!turn) continue;
    const items = Array.isArray(turn.items) ? turn.items : [];
    const toolItems = items.filter((it) => it && it.kind === "tool");
    const textItems = items.filter((it) => it && it.kind === "text" && it.text);
    const thinkingItems = items.filter((it) => it && it.kind === "thinking" && it.text);
    const hasOutput = toolItems.length > 0 || textItems.length > 0 || thinkingItems.length > 0 || Boolean(turn.reply);
    if (turn.notice) {
      if (turn.notice !== "Background task ended") {
        entries.push({ kind: "notice", id: `notice:${turn.id}`, turn, text: turn.notice });
      }
      if (!hasOutput) continue;
    }
    const hasPrompt = Boolean(turn.hcNote || turn.hcFrom || turn.user || turn.rawUser);
    if (!hasPrompt && !hasOutput) continue;
    if (hasPrompt && !hasOutput && turn.isOwner && SYSTEM_NOISE_RE.test(turn.rawUser ?? turn.user ?? "")) continue;

    number += 1;
    const hasError = toolItems.some((it) => it.status === "error");
    const isRunning = (typeof turn.runningTools === "number" && turn.runningTools > 0)
      || toolItems.some((it) => it.status !== "ok" && it.status !== "error");

    entries.push({
      kind: "turn",
      id: `turn:${turn.id}`,
      turn,
      number,
      toolCount: toolItems.length,
      hasError,
      isRunning,
      hasReply: textItems.length > 0 || Boolean(turn.reply),
      boxItems: buildTurnBoxItems(turn),
    });
  }
  return entries;
}

export function turnStateMark(entry, { isLatest = false, working = false, nowMs = Date.now() } = {}) {
  const live = (isLatest && working) || entry.isRunning;
  if (live) {
    const dur = formatWorked(entry.turn.startedAt, nowMs);
    return { kind: "working", text: dur || "…", label: "working", hadToolError: false };
  }
  if (entry.hasError && !entry.hasReply) {
    return { kind: "error", text: "err", label: "tool failed", hadToolError: true };
  }
  if (entry.hasReply) {
    const dur = formatWorked(entry.turn.startedAt, entry.turn.endedAt);
    const errNote = entry.hasError ? " · tool error" : "";
    return {
      kind: "done",
      text: dur,
      label: dur ? `done in ${dur}${errNote}` : `done${errNote}`,
      hadToolError: Boolean(entry.hasError),
    };
  }
  if (entry.toolCount > 0) {
    return { kind: "done", text: `${entry.toolCount}t`, label: "tools ran", hadToolError: Boolean(entry.hasError) };
  }
  return { kind: "pending", text: "—", label: "no reply yet", hadToolError: false };
}

/** True when a turn entry should render opened in the full Variant A boxes look. */
export function isTurnExpanded(turnId, { isLatest = false, openTurns = null, collapsedLatest = false } = {}) {
  if (isLatest) return !collapsedLatest;
  return Boolean(openTurns?.has(turnId));
}

export function shortTip(text, max = 88) {
  const clean = oneLine(text);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(12, max - 1))}…`;
}
