// Pure boxes-view logic for chat-pane: view-mode persistence, grouped tool chips,
// time separators, Markdown code/table block splitting, and table column widths.
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.
//
// Parts adapted from flockbook (https://github.com/minchenlee/flockbook, commit d59799e):
//   herdr-app/mods/flockbook/blocks.js, mdblocks.js, estimate.js, chat.js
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

import { sentMessageText } from "./image-attachments.js";

export const CHAT_VIEW_KEY = "chat-pane.view";
export const CHAT_VIEW_BOXES = "boxes";
export const CHAT_VIEW_CLASSIC = "classic";

export const READ_MAX_W = 760;
export const READ_GUTTER = 24;
export const TIME_GAP_MS = 15 * 60 * 1000;

export const CHIP_H = 26;
export const CHIP_PAD_Y = 4;
export const CHIP_GAP = 4;
export const OPEN_INDENT = 12;
export const CALL_ROW_H = 26;
export const TIME_SEP_H = 34;
export const ROW_PAD_Y = 5;

export function resolveChatView(stored) {
  if (typeof stored !== "string") return CHAT_VIEW_BOXES;
  return stored.trim().toLowerCase() === CHAT_VIEW_CLASSIC ? CHAT_VIEW_CLASSIC : CHAT_VIEW_BOXES;
}

export function readChatView(readShared) {
  if (typeof readShared !== "function") return CHAT_VIEW_BOXES;
  try {
    return resolveChatView(readShared(CHAT_VIEW_KEY));
  } catch {
    return CHAT_VIEW_BOXES;
  }
}

export function writeChatView(writeShared, mode) {
  const next = resolveChatView(mode);
  if (typeof writeShared === "function") {
    writeShared(CHAT_VIEW_KEY, next);
  }
  return next;
}

export function columnWidth(paneWidth) {
  const w = typeof paneWidth === "number" && Number.isFinite(paneWidth) && paneWidth > 0 ? paneWidth : 800;
  return Math.max(240, Math.min(READ_MAX_W, Math.floor(w - READ_GUTTER * 2)));
}

export function oneLine(text) {
  const lines = String(text ?? "").split(/\r\n|\r|\n/).map((l) => l.replace(/\t/g, " ").trim());
  const i = lines.findIndex(Boolean);
  if (i < 0) return "";
  return lines.slice(i + 1).some(Boolean) ? `${lines[i]} …` : lines[i];
}

export function noteSender(from) {
  const parts = String(from ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length > 1) return parts.slice(1).join(" ");
  return parts[0] || "agent";
}

// Tool label grouping adapted from flockbook xplat/herdr-core/src/conversation/mod.rs (`label`, `chips`).
export function toolChipMeta(toolName) {
  const raw = typeof toolName === "string" && toolName.trim() ? toolName.trim() : "tool";
  const lower = raw.toLowerCase();
  if (lower === "bash" || lower === "bashoutput" || lower === "monitor" || lower === "shell" || lower === "run_command" || lower === "exec" || lower === "sh" || lower === "zsh") {
    return { icon: "mods/workspace-chrome/terminal.svg", singular: "Ran a command", plural: "Ran %d commands" };
  }
  if (lower === "read" || lower === "read_file" || lower === "view_file") {
    return { icon: "mods/workspace-chrome/file-text.svg", singular: "Read a file", plural: "Read %d files" };
  }
  if (lower === "edit" || lower === "multiedit" || lower === "notebookedit") {
    return { icon: "mods/workspace-chrome/square-pen.svg", singular: "Edited a file", plural: "Edited %d files" };
  }
  if (lower === "write" || lower === "write_file") {
    return { icon: "mods/workspace-chrome/square-pen.svg", singular: "Wrote a file", plural: "Wrote %d files" };
  }
  if (lower === "grep" || lower === "glob" || lower === "find" || lower === "ls") {
    return { icon: "mods/workspace-chrome/search.svg", singular: "Searched the code", plural: "Searched the code %d times" };
  }
  if (lower === "webfetch" || lower === "websearch") {
    return { icon: "mods/workspace-chrome/search.svg", singular: "Searched the web", plural: "Searched the web %d times" };
  }
  if (lower === "agent" || lower === "task") {
    return { icon: "mods/workspace-chrome/layers.svg", singular: "Delegated a task", plural: "Delegated %d tasks" };
  }
  if (lower === "todowrite") {
    return { icon: "mods/workspace-chrome/check.svg", singular: "Updated the to-do list", plural: null };
  }
  if (raw.startsWith("mcp__")) {
    return { icon: "mods/workspace-chrome/layers.svg", singular: "Used a connector", plural: "Used connectors %d times" };
  }
  return { icon: "mods/workspace-chrome/layers.svg", singular: `Used ${raw}`, plural: null };
}

export function buildToolChips(items) {
  const order = [];
  const byKey = new Map();
  for (const item of items) {
    const meta = toolChipMeta(item.tool);
    const key = meta.singular;
    let group = byKey.get(key);
    if (!group) {
      group = { key, meta, items: [], running: false, hasError: false };
      byKey.set(key, group);
      order.push(group);
    }
    group.items.push(item);
    if (item.status !== "ok" && item.status !== "error") group.running = true;
    if (item.status === "error") group.hasError = true;
  }
  return order.map((g) => {
    const count = g.items.length;
    const text = count > 1 && g.meta.plural ? g.meta.plural.replace("%d", String(count)) : g.meta.singular;
    return {
      key: g.key,
      icon: g.meta.icon,
      text,
      count,
      running: g.running,
      hasError: g.hasError,
    };
  });
}

function sameLocalDay(aMs, bMs) {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatClock(d) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatTimeSeparator(tsMs, nowMs = Date.now()) {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs)) return "";
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  const clock = formatClock(d);
  if (sameLocalDay(tsMs, nowMs)) return clock;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear()
    && d.getMonth() === yesterday.getMonth()
    && d.getDate() === yesterday.getDate()
  ) {
    return `Yesterday ${clock}`;
  }
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${clock}`;
}

function turnNeedsWorkingRow(turn) {
  if (!turn || turn.notice) return false;
  if (!turn.reply) return true;
  if (typeof turn.runningTools === "number") return turn.runningTools > 0;
  return Array.isArray(turn.items) && turn.items.some((it) => it && it.kind === "tool" && it.status === "running");
}

function finiteTs(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// `sent`: the sent record of the thread's terminal (image-attachments.js sentRecordView); a
// Claude Code paste envelope shows as the text inside only when that text is a message of it
// and the whole entry is not (sentMessageText).
export function buildBoxEntries(turns, {
  isWorking = false,
  pendingWorking = false,
  nowMs = Date.now(),
  sent = null,
} = {}) {
  const list = Array.isArray(turns) ? turns : [];
  const raw = [];
  let toolRun = [];

  const flushTools = () => {
    if (!toolRun.length) return;
    const first = toolRun[0];
    const last = toolRun[toolRun.length - 1];
    const ts = finiteTs(first.startedAt) ?? finiteTs(first.endedAt) ?? finiteTs(first._turnTs);
    const endTs = finiteTs(last.endedAt) ?? finiteTs(last.startedAt) ?? ts;
    raw.push({
      kind: "tool_group",
      id: `tg:${first.itemKey}`,
      groupKey: first.itemKey,
      chips: buildToolChips(toolRun),
      items: toolRun,
      ts,
      endTs,
    });
    toolRun = [];
  };

  for (let tIdx = 0; tIdx < list.length; tIdx += 1) {
    const turn = list[tIdx];
    const isLast = tIdx === list.length - 1;
    const turnTs = finiteTs(turn.startedAt);

    if (turn.notice) {
      flushTools();
      raw.push({ kind: "notice", id: `notice:${turn.id}`, turn, text: turn.notice, ts: turnTs, endTs: turnTs });
    } else if (turn.hcNote) {
      flushTools();
      raw.push({ kind: "hc_note", id: `hc:${turn.id}`, turn, note: turn.hcNote, text: turn.hcNote.text, ts: turnTs, endTs: turnTs });
    } else if (turn.hcFrom && !turn.user && turn.rawUser) {
      // A prompt of another agent that does not fold (two notes, a note with
      // text after it): the whole prompt, under its sender, not in the owner band.
      flushTools();
      raw.push({ kind: "hc_note", id: `hc:${turn.id}`, turn, note: { from: turn.hcFrom, text: turn.rawUser }, text: turn.rawUser, ts: turnTs, endTs: turnTs });
    } else if (turn.user || turn.rawUser) {
      flushTools();
      // A Claude Code paste envelope around a message that this view sent shows as that message.
      const text = sentMessageText({ raw: turn.rawUser, pasted: turn.pastedUser, fallback: turn.user || turn.rawUser }, sent).text;
      raw.push({ kind: "user", id: `user:${turn.id}`, turn, text, ts: turnTs, endTs: turnTs });
    } else if (turn.hcFrom) {
      flushTools();
      raw.push({ kind: "hc_note", id: `hc:${turn.id}`, turn, note: { from: turn.hcFrom, text: "" }, text: "", ts: turnTs, endTs: turnTs });
    }

    const items = Array.isArray(turn.items) ? turn.items : [];
    let hasVisibleItems = false;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item) continue;
      if (item.kind === "tool") {
        hasVisibleItems = true;
        toolRun.push({ ...item, _turnTs: turnTs });
      } else if (item.kind === "text" && item.text) {
        hasVisibleItems = true;
        flushTools();
        const ts = finiteTs(item.ts) ?? finiteTs(turn.endedAt) ?? turnTs;
        raw.push({
          kind: "text",
          id: `text:${item.itemKey || `${turn.id}-${i}`}`,
          turn,
          item,
          index: i,
          text: item.text,
          ts,
          endTs: ts,
        });
      }
    }

    if (!hasVisibleItems && turn.reply) {
      flushTools();
      const ts = finiteTs(turn.endedAt) ?? turnTs;
      raw.push({ kind: "reply", id: `reply:${turn.id}`, turn, text: turn.reply, ts, endTs: ts });
    }

    if (isLast && isWorking && turnNeedsWorkingRow(turn)) {
      flushTools();
      raw.push({ kind: "working", id: `working:${turn.id}`, turn, ts: null, endTs: null });
    }
  }
  flushTools();

  const lastTurn = list.length > 0 ? list[list.length - 1] : null;
  const hasTurnWorking = Boolean(isWorking && lastTurn && turnNeedsWorkingRow(lastTurn));
  if (isWorking && pendingWorking && (list.length === 0 || !hasTurnWorking)) {
    raw.push({ kind: "pending_working", id: "pending:working", ts: null, endTs: null });
  }

  const out = [];
  let prevTs = null;
  for (const entry of raw) {
    const curTs = entry.ts;
    if (prevTs !== null && curTs !== null && (curTs - prevTs >= TIME_GAP_MS || !sameLocalDay(curTs, prevTs))) {
      out.push({
        kind: "time_sep",
        id: `sep:${entry.id}`,
        label: formatTimeSeparator(curTs, nowMs),
      });
    }
    out.push(entry);
    if (entry.endTs !== null) prevTs = entry.endTs;
    else if (curTs !== null) prevTs = curTs;
  }
  return out;
}

// --- Markdown block splitting (code fences and tables), adapted from flockbook `blocks.js` ---

const OPEN_FENCE = /^\s*(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const TILDE_FENCE = /^\s*(~{3,})\s*(\S*).*$/;
const closesFence = (line, fence) => {
  const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return Boolean(m) && m[1][0] === fence[0] && m[1].length >= fence.length;
};

export const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
export const tableStarts = (lines, i) => /^\s*\|/.test(lines[i]) && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]);

const alignOf = (cell) => {
  const c = cell.trim();
  return c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "left";
};

export function tableCells(line) {
  let s = String(line ?? "").trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const out = [];
  let cur = "";
  let code = false;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === "\\" && s[i + 1] === "|") { cur += "|"; i += 1; continue; }
    if (c === "`") code = !code;
    if (c === "|" && !code) { out.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  out.push(cur.trim());
  return out;
}

export function splitBlocks(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const out = [];
  let md = [];
  let mdStart = 0;
  let pos = 0;
  const flush = () => {
    if (md.length && md.join("\n").trim()) out.push({ k: "md", text: md.join("\n"), start: mdStart });
    md = [];
  };
  const starts = [];
  for (const l of lines) {
    starts.push(pos);
    pos += l.length + 1;
  }
  for (let i = 0; i < lines.length; i += 1) {
    const f = OPEN_FENCE.exec(lines[i]) ?? TILDE_FENCE.exec(lines[i]);
    if (f) {
      flush();
      const body = [];
      i += 1;
      while (i < lines.length && !closesFence(lines[i], f[1])) body.push(lines[i++]);
      out.push({ k: "code", lang: f[2] || "", text: body.join("\n"), lines: body });
      continue;
    }
    if (tableStarts(lines, i)) {
      flush();
      const head = tableCells(lines[i]);
      const align = tableCells(lines[i + 1]).map(alignOf);
      const rows = [];
      i += 2;
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(tableCells(lines[i++]));
      i -= 1;
      out.push({ k: "table", head, align, rows });
      continue;
    }
    if (!md.length) mdStart = starts[i];
    md.push(lines[i]);
  }
  flush();
  return out;
}

export function codeCopyText(block) {
  return String(block?.text ?? "").split("\n").map((l) => l.replace(/\r$/, "")).join("\n");
}

const NBSP = "\u00a0";
export function codeMarkdown(text) {
  return codeCopyText({ text }).split("\n").map((l) => {
    const e = l.replace(/\t/g, "    ").replace(/[!-/:-@[-`{-~]/g, "\\$&");
    return e.replace(/^ +/, (s) => NBSP.repeat(s.length)) || NBSP;
  }).join("\\\n");
}

// --- Table column widths from content, adapted from flockbook `estimate.js` ---

const isWide = (c) => c >= 0x1100 && (c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
  (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6));

export function textWidth(text, fs = 12.5) {
  let w = 0;
  for (const ch of String(text ?? "").replace(/\*\*|__|`/g, "")) {
    w += isWide(ch.charCodeAt(0)) ? fs : fs * 0.6;
  }
  return Math.ceil(w);
}

export function colWidths(width, rows, n, fs = 12.5) {
  if (!n || n <= 0) return [];
  const inner = Math.max(n * 16, Math.floor((width || 600) - 2));
  const minCol = Math.min(64, Math.max(16, Math.floor(inner / n)));
  const want = Array.from({ length: n }, (_v, c) => (
    Math.max(minCol, ...rows.map((r) => textWidth(r[c] ?? "", fs) + 22 + 4))
  ));
  const total = want.reduce((a, b) => a + b, 0);
  let ws;
  if (total <= inner) {
    ws = want.map((w) => w + ((inner - total) * w) / total);
  } else {
    const fixed = new Set();
    for (;;) {
      const room = inner - [...fixed].reduce((a, c) => a + want[c], 0);
      const open = want.map((_w, c) => c).filter((c) => !fixed.has(c));
      const wantOpen = open.reduce((a, c) => a + want[c], 0);
      const fits = open.filter((c) => want[c] <= room / open.length);
      if (!fits.length) {
        ws = want.map((w, c) => (fixed.has(c) ? w : Math.max(minCol, (room * w) / Math.max(1, wantOpen))));
        break;
      }
      fits.forEach((c) => fixed.add(c));
    }
  }
  const out = ws.map(Math.floor);
  const sum = out.reduce((a, b) => a + b, 0);
  if (sum < inner) out[n - 1] += inner - sum;
  else if (sum > inner) {
    const scale = inner / sum;
    for (let i = 0; i < n; i += 1) out[i] = Math.max(16, Math.floor(out[i] * scale));
    const rem = inner - out.reduce((a, b) => a + b, 0);
    if (rem > 0) out[n - 1] += rem;
  }
  return out;
}
