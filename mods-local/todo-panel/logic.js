// Pure helpers for the To-do panel (no herdr or gpui-kit imports).
// Handles per-project Markdown list storage, @due dates, overdue counts, and guarded sends
// through the shared send rules in mods-local/_lib/.
import { deliveryPlan } from "../_lib/deliver.js";
import { AGENT_CHANGED_LINE, sendMessage } from "../_lib/send.js";

export const FILE_PREFIX = "todo-";
export const FILE_SUFFIX = ".md";
export const OVERDUE_KEY = "todo-panel.overdue";

// The refusal lines of chat-pane (mods-local/chat-pane/main.js).
export const BLOCKED_LINE = "Answer the question in the terminal first.";
export const NO_REPORTED_STATE_LINE = "The agent reports no state that a message can go in. Send is off.";

const ITEM_RE = /^- \[([ xX])\] (.*)$/;
const PROJECT_RE = /^<!-- project: (.*) -->$/;
const COMMENT_RE = /<!--[\s\S]*?-->/g;
const DUE_COMMENT_RE = /^<!-- due: (\d{4}-\d{2}-\d{2}) -->$/;
const DONE_COMMENT_RE = /^<!-- done: (\d{4}-\d{2}-\d{2}) -->$/;

const COLOR_TOKENS = ["ansi6", "ansi4", "ansi5", "ansi3", "ansi2", "ansi1"];
const WEEKDAYS = [
  ["sun", "sunday"],
  ["mon", "monday"],
  ["tue", "tues", "tuesday"],
  ["wed", "wednesday"],
  ["thu", "thur", "thurs", "thursday"],
  ["fri", "friday"],
  ["sat", "saturday"],
];
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const pad2 = (n) => String(n).padStart(2, "0");

export function normalizeFolder(folder) {
  if (typeof folder !== "string") return null;
  const trimmed = folder.trim();
  if (!trimmed) return null;
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

export function projectName(folder) {
  const clean = normalizeFolder(folder);
  if (!clean) return "This project";
  if (clean === "/") return "/";
  const parts = clean.split("/").filter(Boolean);
  return parts.at(-1) || clean;
}

// Stable 32-bit FNV-1a hash so two projects with the same basename never collide.
export function hash32(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function projectFileName(folder) {
  const clean = normalizeFolder(folder);
  if (!clean) return null;
  const base = projectName(clean).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project";
  return `${FILE_PREFIX}${base.slice(0, 32)}-${hash32(clean)}${FILE_SUFFIX}`;
}

export function isListFileName(name) {
  return typeof name === "string"
    && name.startsWith(FILE_PREFIX)
    && name.endsWith(FILE_SUFFIX)
    && !name.includes("/")
    && !name.includes("\\");
}

export function listFileMatchesProject(fileName, project) {
  const expected = projectFileName(project);
  return Boolean(expected && fileName === expected);
}

// Resolve a git checkout's main root from `show-toplevel` and `git-common-dir`.
// Linked worktrees share the main checkout's common `.git` directory, so they share one list.
export function resolveMainCheckout(cwd, topOut, commonOut) {
  const cleanCwd = normalizeFolder(cwd);
  const top = normalizeFolder(topOut);
  const common = normalizeFolder(commonOut);
  if (!top || !common) return { project: cleanCwd, isWorktree: false };
  const mainRoot = common.endsWith("/.git") ? normalizeFolder(common.slice(0, -5)) : top;
  const project = mainRoot || top;
  return { project, isWorktree: Boolean(project && top && project !== top) };
}

export function projectColorToken(folder, spaceColors = {}, spaceList = [], gitRoots = new Map()) {
  const clean = normalizeFolder(folder);
  if (!clean) return "accent";
  if (spaceColors && typeof spaceColors === "object" && Array.isArray(spaceList)) {
    for (const s of spaceList) {
      if (s?.machine) continue;
      const sf = normalizeFolder(s?.folder);
      if (!sf) continue;
      const mapped = gitRoots.get(sf)?.project ?? sf;
      if (mapped === clean || sf === clean) {
        const token = spaceColors[s.id];
        if (typeof token === "string" && token) return token;
      }
    }
  }
  let h = 0;
  for (let i = 0; i < clean.length; i++) h = (h * 31 + clean.charCodeAt(i)) >>> 0;
  return COLOR_TOKENS[h % COLOR_TOKENS.length];
}

export function dayKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function startOfDay(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date, days) {
  const next = startOfDay(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function parseIsoDate(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str ?? "");
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
  const dt = new Date(y, mo, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo || dt.getDate() !== d) return null;
  return dt;
}

function resolveDueWord(word, now = new Date()) {
  const w = (word ?? "").toLowerCase();
  if (!w) return null;
  const today = startOfDay(now);
  if (w === "today") return dayKey(today);
  if (w === "tomorrow" || w === "tmr" || w === "tmrw") return dayKey(addDays(today, 1));
  if (w === "yesterday") return dayKey(addDays(today, -1));
  const iso = parseIsoDate(w);
  if (iso) return dayKey(iso);
  const dowIdx = WEEKDAYS.findIndex((names) => names.includes(w));
  if (dowIdx >= 0) {
    const delta = (dowIdx - today.getDay() + 7) % 7 || 7;
    return dayKey(addDays(today, delta));
  }
  return null;
}

// Extracts one simple @due word (@today, @tomorrow, @fri, @YYYY-MM-DD) from input text.
export function parseAddText(raw, now = new Date()) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { text: "", due: null };
  const parts = trimmed.split(/\s+/);
  let due = null;
  let dueIndex = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!parts[i].startsWith("@") || parts[i].length < 2) continue;
    const resolved = resolveDueWord(parts[i].slice(1), now);
    if (resolved) {
      due = resolved;
      dueIndex = i;
      break;
    }
  }
  const kept = dueIndex >= 0 ? parts.filter((_, i) => i !== dueIndex) : parts;
  return { text: kept.join(" ").trim(), due };
}

export function isOverdue(due, now = new Date()) {
  if (!due || !parseIsoDate(due)) return false;
  return due < dayKey(now);
}

export function formatDue(due, now = new Date()) {
  const dt = parseIsoDate(due);
  if (!dt) return "";
  const today = startOfDay(now);
  const diff = Math.round((dt.getTime() - today.getTime()) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  if (diff < -1) return `${Math.abs(diff)}d late`;
  if (diff > 1 && diff <= 6) return SHORT_DAYS[dt.getDay()];
  return `${SHORT_MONTHS[dt.getMonth()]} ${dt.getDate()}`;
}

export function formatDoneOn(doneOn, now = new Date()) {
  const dt = parseIsoDate(doneOn);
  if (!dt) return "";
  const diff = Math.round((dt.getTime() - startOfDay(now).getTime()) / 86_400_000);
  if (diff === 0) return "today";
  if (diff === -1) return "yesterday";
  return `${SHORT_MONTHS[dt.getMonth()]} ${dt.getDate()}`;
}

function sanitizeText(text) {
  return String(text ?? "").replace(/[\r\n]+/g, " ").trim();
}

function sameStringArray(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function parseItemLine(line) {
  const m = ITEM_RE.exec(line);
  if (!m) return null;
  const done = m[1].toLowerCase() === "x";
  const body = m[2];
  let due = null;
  let doneOn = null;
  const extraComments = [];
  // Parse comments from the original line only. Joined text is not new metadata.
  const parts = [];
  let start = 0;
  for (const match of body.matchAll(COMMENT_RE)) {
    const comment = match[0];
    parts.push(body.slice(start, match.index));
    start = match.index + comment.length;
    const dueMatch = DUE_COMMENT_RE.exec(comment);
    if (dueMatch && parseIsoDate(dueMatch[1]) && due === null) {
      due = dueMatch[1];
      continue;
    }
    const doneMatch = DONE_COMMENT_RE.exec(comment);
    if (doneMatch && parseIsoDate(doneMatch[1]) && done && doneOn === null) {
      doneOn = doneMatch[1];
      continue;
    }
    extraComments.push(comment);
  }
  parts.push(body.slice(start));
  const text = parts.join("").replace(/\s+/g, " ").trim();
  if (!text) return null;
  return { done, text, due, doneOn, extraComments };
}

function formatItemLine(item) {
  const text = sanitizeText(item?.text);
  if (!text) return null;
  const done = Boolean(item.done);
  const due = item.due && parseIsoDate(item.due) ? item.due : null;
  const doneOn = done && item.doneOn && parseIsoDate(item.doneOn) ? item.doneOn : null;
  if (typeof item.raw === "string") {
    const parsed = parseItemLine(item.raw);
    if (
      parsed
      && parsed.done === done
      && parsed.text === text
      && parsed.due === due
      && parsed.doneOn === doneOn
      && sameStringArray(parsed.extraComments, item.extraComments)
    ) {
      return item.raw;
    }
  }
  const mark = done ? "x" : " ";
  const dueTag = due ? ` <!-- due: ${due} -->` : "";
  const doneTag = doneOn ? ` <!-- done: ${doneOn} -->` : "";
  const extra = Array.isArray(item.extraComments) && item.extraComments.length > 0
    ? ` ${item.extraComments.join(" ")}`
    : "";
  return `- [${mark}] ${text}${dueTag}${doneTag}${extra}`;
}

// Parse a Markdown list while keeping every physical line (including lines the panel does not
// understand: headings, blank lines, notes, unknown comments, empty checkboxes) for round-trip writes.
export function parseTodoMarkdown(raw) {
  if (typeof raw !== "string") return { project: null, items: [], lines: [] };
  const rawLines = raw === "" ? [] : raw.replace(/\r?\n$/, "").split(/\r?\n/);
  let project = null;
  const items = [];
  const lines = [];
  let nextId = 0;

  for (const line of rawLines) {
    if (project === null) {
      const pm = PROJECT_RE.exec(line);
      if (pm) project = normalizeFolder(pm[1]);
    }
    const parsed = parseItemLine(line);
    if (!parsed) {
      lines.push({ type: "raw", raw: line });
      continue;
    }
    const lineId = nextId++;
    items.push({
      lineId,
      done: parsed.done,
      text: parsed.text,
      due: parsed.due,
      doneOn: parsed.doneOn,
      extraComments: parsed.extraComments,
      raw: line,
    });
    lines.push({ type: "item", lineId });
  }

  const rawCounts = new Map();
  for (const item of items) {
    rawCounts.set(item.raw, (rawCounts.get(item.raw) ?? 0) + 1);
  }
  const rawSeen = new Map();
  for (const item of items) {
    const occurrence = rawSeen.get(item.raw) ?? 0;
    rawSeen.set(item.raw, occurrence + 1);
    item.occurrence = occurrence;
    item.occurrenceCount = rawCounts.get(item.raw);
  }

  return { project, items, lines };
}

export function serializeTodoMarkdown(project, items, baseLines = null) {
  const cleanProject = normalizeFolder(project);
  if (!cleanProject) throw new Error("A project path is required to save a to-do list.");

  const list = Array.isArray(items) ? items : [];
  if (!Array.isArray(baseLines) || baseLines.length === 0) {
    const out = [
      "<!-- todo-panel -->",
      `<!-- project: ${cleanProject} -->`,
    ];
    for (const item of list) {
      const formatted = formatItemLine(item);
      if (formatted !== null) out.push(formatted);
    }
    return `${out.join("\n")}\n`;
  }

  const byId = new Map();
  for (const item of list) {
    if (item && Number.isInteger(item.lineId) && !byId.has(item.lineId)) {
      byId.set(item.lineId, item);
    }
  }
  const consumed = new Set();
  const out = [];
  let hasProjectHeader = false;

  for (const entry of baseLines) {
    if (entry?.type === "raw") {
      if (PROJECT_RE.test(entry.raw)) hasProjectHeader = true;
      out.push(entry.raw);
      continue;
    }
    if (entry?.type === "item" && byId.has(entry.lineId)) {
      consumed.add(entry.lineId);
      const formatted = formatItemLine(byId.get(entry.lineId));
      if (formatted !== null) out.push(formatted);
    }
  }

  if (!hasProjectHeader) {
    out.unshift("<!-- todo-panel -->", `<!-- project: ${cleanProject} -->`);
  }

  for (const item of list) {
    if (item && Number.isInteger(item.lineId) && consumed.has(item.lineId)) continue;
    const formatted = formatItemLine(item);
    if (formatted !== null) out.push(formatted);
  }

  return `${out.join("\n")}\n`;
}

// Stable identity for a to-do across reloads: its exact raw line plus its position and total
// count among equal lines in the same list.
export function todoTarget(item) {
  if (!item || typeof item.raw !== "string") return null;
  return {
    raw: item.raw,
    occurrence: Number.isInteger(item.occurrence) ? item.occurrence : null,
    occurrenceCount: Number.isInteger(item.occurrenceCount) ? item.occurrenceCount : null,
  };
}

export function targetKey(fileName, target) {
  if (typeof fileName !== "string" || !fileName || !target || typeof target.raw !== "string") return null;
  const occ = Number.isInteger(target.occurrence) ? target.occurrence : 0;
  const cnt = Number.isInteger(target.occurrenceCount) ? target.occurrenceCount : 1;
  return `${fileName}\0${cnt}\0${occ}\0${target.raw}`;
}

export function resolveTarget(items, target) {
  if (!Array.isArray(items) || !target || typeof target.raw !== "string") {
    return { ok: false, index: -1, reason: "missing", error: "That to-do changed or was removed. Nothing changed." };
  }
  const matches = [];
  for (let i = 0; i < items.length; i++) {
    if (items[i]?.raw === target.raw) matches.push(i);
  }
  if (matches.length === 0) {
    return { ok: false, index: -1, reason: "missing", error: "That to-do changed or was removed. Nothing changed." };
  }
  if (Number.isInteger(target.occurrenceCount) && Number.isInteger(target.occurrence)) {
    if (matches.length !== target.occurrenceCount || target.occurrence < 0 || target.occurrence >= matches.length) {
      return { ok: false, index: -1, reason: "ambiguous", error: "That to-do is no longer unique after reload. Nothing changed." };
    }
    return { ok: true, index: matches[target.occurrence] };
  }
  if (matches.length > 1) {
    return { ok: false, index: -1, reason: "ambiguous", error: "That to-do is no longer unique after reload. Nothing changed." };
  }
  return { ok: true, index: matches[0] };
}

export function findTargetIndex(items, target) {
  const res = resolveTarget(items, target);
  return res.ok ? res.index : -1;
}

// Choose a project's list file in storageDir, verify its project header before changing anything,
// apply one action (add, toggle, edit, delete), and write through writeFile(path, nextRaw, expected).
export async function mutateProjectList({
  storageDir,
  project,
  cachedEntry = null,
  action,
  readFile,
  writeFile,
}) {
  const cleanProject = normalizeFolder(project);
  const fileName = projectFileName(cleanProject);
  if (!cleanProject || !fileName) {
    return { ok: false, reason: "no_project", error: "Focus a local terminal before changing a project list." };
  }
  const cleanDir = normalizeFolder(storageDir);
  if (!cleanDir) {
    return { ok: false, reason: "no_storage", error: "Storage folder is unavailable." };
  }
  const filePath = cleanDir === "/" ? `/${fileName}` : `${cleanDir}/${fileName}`;

  let raw = null;
  if (cachedEntry && typeof cachedEntry.raw === "string") {
    if (cachedEntry.fileName && cachedEntry.fileName !== fileName) {
      return { ok: false, reason: "project_mismatch", error: "List file belongs to another project. Nothing changed." };
    }
    raw = cachedEntry.raw;
  } else {
    try {
      const diskRaw = await readFile(filePath);
      if (typeof diskRaw === "string") {
        raw = diskRaw;
      } else if (diskRaw !== null && diskRaw !== undefined) {
        return { ok: false, reason: "read_error", error: "Could not read list file." };
      }
    } catch (err) {
      return { ok: false, reason: "read_error", error: String(err?.message ?? err ?? "Could not read list file.") };
    }
  }

  let parsed = null;
  if (raw !== null) {
    parsed = parseTodoMarkdown(raw);
    if (parsed.project !== cleanProject) {
      return {
        ok: false,
        reason: "project_mismatch",
        error: parsed.project
          ? "List file belongs to another project. Nothing changed."
          : "List file has no matching project header. Nothing changed.",
      };
    }
  }

  const baseItems = (parsed?.items ?? []).map((x) => ({
    ...x,
    extraComments: Array.isArray(x.extraComments) ? [...x.extraComments] : [],
  }));

  let nextItems;
  if (action?.type === "add") {
    const text = sanitizeText(action.text);
    if (!text) {
      return { ok: false, reason: "empty", error: "To-do text cannot be empty." };
    }
    nextItems = [...baseItems, { done: false, text, due: action.due ?? null, doneOn: null, extraComments: [] }];
  } else if (action?.type === "toggle") {
    const match = resolveTarget(baseItems, action.target);
    if (!match.ok) return { ok: false, reason: match.reason, error: match.error };
    const cur = baseItems[match.index];
    const today = action.today ?? dayKey();
    baseItems[match.index] = { ...cur, done: !cur.done, doneOn: cur.done ? null : today };
    nextItems = baseItems;
  } else if (action?.type === "edit") {
    const text = sanitizeText(action.text);
    if (!text) {
      return { ok: false, reason: "empty", error: "To-do text cannot be empty. Use × to delete." };
    }
    const match = resolveTarget(baseItems, action.target);
    if (!match.ok) return { ok: false, reason: match.reason, error: match.error };
    baseItems[match.index] = { ...baseItems[match.index], text, due: action.due ?? null };
    nextItems = baseItems;
  } else if (action?.type === "delete") {
    const match = resolveTarget(baseItems, action.target);
    if (!match.ok) return { ok: false, reason: match.reason, error: match.error };
    nextItems = baseItems.filter((_, i) => i !== match.index);
  } else {
    return { ok: false, reason: "invalid_action", error: "Unknown to-do action." };
  }

  const nextRaw = serializeTodoMarkdown(cleanProject, nextItems, parsed?.lines ?? null);
  try {
    await writeFile(filePath, nextRaw, raw);
  } catch (err) {
    return {
      ok: false,
      reason: "write_error",
      reload: true,
      error: String(err?.message ?? err ?? "Could not save list."),
    };
  }

  const reparsed = parseTodoMarkdown(nextRaw);
  return {
    ok: true,
    fileName,
    path: filePath,
    entry: {
      fileName,
      path: filePath,
      project: reparsed.project ?? cleanProject,
      items: reparsed.items,
      lines: reparsed.lines,
      raw: nextRaw,
    },
  };
}

// Count open overdue to-dos across all loaded project lists.
export function countOverdue(lists, now = new Date()) {
  let count = 0;
  for (const list of Object.values(lists ?? {})) {
    if (!list?.project || !Array.isArray(list.items)) continue;
    for (const item of list.items) {
      if (!item?.done && isOverdue(item?.due, now)) count += 1;
    }
  }
  return count;
}

// Build sorted rows for the active tab ("here" or "all").
export function selectRows({ lists, tab, hereProject }) {
  const entries = Object.values(lists ?? {});
  const allRows = [];
  for (const list of entries) {
    if (!list?.project || !Array.isArray(list.items)) continue;
    list.items.forEach((item, index) => {
      allRows.push({
        ...item,
        fileName: list.fileName,
        project: list.project,
        projectName: projectName(list.project),
        index,
      });
    });
  }
  const filtered = tab === "here"
    ? (hereProject ? allRows.filter((r) => r.project === hereProject) : [])
    : allRows;

  const dueKey = (r) => (r.due ? `0-${r.due}` : "1-9999-99-99");
  const open = filtered
    .filter((r) => !r.done)
    .sort((a, b) => {
      if (tab === "all" && hereProject) {
        const ah = a.project === hereProject ? 0 : 1;
        const bh = b.project === hereProject ? 0 : 1;
        if (ah !== bh) return ah - bh;
      }
      return dueKey(a).localeCompare(dueKey(b))
        || a.projectName.localeCompare(b.projectName)
        || a.index - b.index;
    });

  const done = filtered
    .filter((r) => r.done)
    .sort((a, b) => (b.doneOn ?? "").localeCompare(a.doneOn ?? "") || b.index - a.index);

  const totalOpen = allRows.filter((r) => !r.done).length;
  const hereOpen = hereProject ? allRows.filter((r) => !r.done && r.project === hereProject).length : 0;

  return { open, done, totalOpen, hereOpen };
}

function reportedStateOf(agent, terminal) {
  if (terminal) {
    const raw = terminal.status;
    return (typeof raw === "string" && raw)
      || (raw && typeof raw === "object" && typeof raw.state === "string" && raw.state)
      || (typeof terminal.report?.state === "string" && terminal.report.state)
      || null;
  }
  return typeof agent?.status === "string" && agent.status ? agent.status : null;
}

function reportedAppOf(agent, terminal) {
  if (terminal) {
    const raw = terminal.status;
    return (raw && typeof raw === "object" && typeof raw.app === "string" && raw.app)
      || (typeof terminal.report?.app === "string" && terminal.report.app)
      || null;
  }
  return typeof agent?.app === "string" && agent.app ? agent.app : null;
}

// Guarded send condition from the agent's own report via the shared deliveryPlan (_lib/deliver.js).
export function agentSendCondition(agent, terminal) {
  const address = typeof agent?.address === "string" ? agent.address.trim() : (typeof terminal?.address === "string" ? terminal.address.trim() : "");
  if (!address) return { ok: false, reason: "No target terminal." };
  if (address.includes("/")) return { ok: false, reason: "Remote agents are not supported." };
  if (terminal?.state && terminal.state !== "live") {
    return { ok: false, reason: `Terminal ${address} is not live.` };
  }
  const reportedState = reportedStateOf(agent, terminal);
  const reportedApp = reportedAppOf(agent, terminal);
  const condition = deliveryPlan({ reportedState, reportedApp });
  if (!condition) {
    return {
      ok: false,
      reason: reportedState === "blocked" ? BLOCKED_LINE : NO_REPORTED_STATE_LINE,
    };
  }
  return { ok: true, condition };
}

// Send one to-do text to a local running agent through the shared send rules (_lib/deliver.js and
// _lib/send.js). Refuses blocked agents, non-ready states, remote targets, and state changes before
// or at typing time with the messages of chat-pane.
export async function sendTodoToAgent({ address, text, agent = null, terminal = null, condition = null, hcFn }) {
  const cleanAddress = typeof address === "string" ? address.trim() : "";
  if (!cleanAddress) {
    return { ok: false, skipped: false, unconfirmed: false, error: "No target terminal." };
  }
  if (cleanAddress.includes("/")) {
    return { ok: false, skipped: false, unconfirmed: false, error: "Remote agents are not supported." };
  }
  const cleanText = String(text ?? "").trim();
  if (!cleanText) {
    return { ok: false, skipped: true, unconfirmed: false };
  }

  let plan = null;
  if (agent || terminal) {
    const live = agentSendCondition(agent ?? { address: cleanAddress }, terminal);
    if (!live.ok) {
      return { ok: false, skipped: false, unconfirmed: false, error: live.reason };
    }
    if (condition && (live.condition.state !== condition.state || live.condition.app !== condition.app)) {
      return { ok: false, skipped: false, unconfirmed: false, error: AGENT_CHANGED_LINE };
    }
    plan = live.condition;
  } else {
    plan = deliveryPlan({ reportedState: condition?.state, reportedApp: condition?.app });
    if (!plan) {
      return {
        ok: false,
        skipped: false,
        unconfirmed: false,
        error: condition?.state === "blocked" ? BLOCKED_LINE : NO_REPORTED_STATE_LINE,
      };
    }
  }

  return sendMessage({ address: cleanAddress, text: cleanText, condition: plan, hcFn });
}

// Local running agents for the Send picker, sorted with same-project agents first.
export function listRunningAgents({ agents = [], terminals = [], spaces = [], panes = [], todoProject = null, gitRoots = new Map() } = {}) {
  const termByAddr = new Map();
  for (const t of terminals) {
    if (t?.address) termByAddr.set(t.address, t);
  }
  const spaceById = new Map();
  for (const s of spaces) {
    if (s?.id) spaceById.set(s.id, s);
  }
  const paneById = new Map();
  for (const p of panes) {
    if (p?.pane) paneById.set(p.pane, p);
  }

  const rows = [];
  for (const a of agents) {
    if (!a?.address || a.address.includes("/")) continue;
    const term = termByAddr.get(a.address) ?? null;
    if (term?.state && term.state !== "live") continue;
    const sp = spaceById.get(a.space) ?? null;
    if (sp?.machine) continue;
    const pane = paneById.get(a.pane) ?? null;
    const cwd = normalizeFolder(pane?.cwd ?? term?.cwd ?? sp?.folder ?? null);
    const agentProject = (cwd && gitRoots.get(cwd)?.project) || cwd;
    const sameProject = Boolean(todoProject && agentProject && agentProject === todoProject);
    const check = agentSendCondition(a, term);
    const label = a.pane_name || a.tab_name || a.program?.name || a.address;
    rows.push({
      address: a.address,
      label,
      program: a.program ?? null,
      status: reportedStateOf(a, term) ?? "idle",
      app: reportedAppOf(a, term),
      spaceName: a.space_name || sp?.name || "",
      cwd,
      sameProject,
      sendable: check.ok,
      condition: check.ok ? check.condition : null,
      reason: check.ok ? null : check.reason,
      focused: Boolean(a.focused),
    });
  }

  return rows.sort((a, b) =>
    Number(b.sameProject) - Number(a.sameProject)
    || Number(b.sendable) - Number(a.sendable)
    || Number(b.focused) - Number(a.focused),
  );
}
