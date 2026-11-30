// Pure helpers and session controller for timeline-panel: prompt previews, reply summaries,
// time/path formatting, header token stats, target resolution, and incremental session state.
// No GPUI or Herdr host imports, so Node tests run it directly.
import {
  SESSION_ID_RE,
  isAbsolutePath,
  isLiveTerminal,
  liveTerminalKind,
  normalizedStatus,
  readDesktopChatRecord,
  sessionAgentKind,
  splitAddress,
  terminalInstanceKey,
  terminalSessionMeta,
} from "../_lib/chat-target.js";
import { TranscriptParser, contextPercent, formatTokens } from "../_lib/transcript.js";

export const MAX_CHUNKS_PER_POLL = 16;

// Records that Claude Code writes as user text. A whole tag name must match, so a prompt of the
// owner that only starts like one (`<bash-example> ...`) keeps its row.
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
    return rem ? `${m}m ${rem}s` : `${m}m`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return m ? `${h}h ${m}m` : `${h}h`;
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

export function firstSentence(reply, max = 140) {
  const flat = plainLine(reply);
  if (!flat) return "";
  const parts = flat.split(/(?<=[.!?])\s+/);
  let out = parts[0] ?? "";
  if (out.length < 25 && parts[1]) out = `${out} ${parts[1]}`;
  return out.length > max ? `${out.slice(0, Math.max(1, max - 1))}…` : out;
}

/** Header token summary using the shared usage totals and context formula of _lib/transcript.js. */
export function headerStatsText(usage) {
  if (!usage || !usage.hasUsage) return "";
  const parts = [`↓ ${formatTokens(usage.output)}`];
  if (usage.contextTokens > 0) {
    const pct = contextPercent(usage);
    if (pct !== null) {
      parts.push(`ctx ${formatTokens(usage.contextTokens)} (${pct}%)`);
    } else {
      parts.push(`ctx ${formatTokens(usage.contextTokens)}`);
    }
  }
  return parts.join(" · ");
}

/**
 * Prompt text and sender chip for one parsed turn of _lib/transcript.js.
 * A prompt of another agent keeps its sender chip: turn.hcNote?.from ?? turn.hcFrom.
 */
export function promptPreview(turn) {
  const sender = turn?.hcNote?.from ?? turn?.hcFrom ?? null;
  const source = turn?.hcNote
    ? turn.hcNote.text
    : (turn?.user ?? turn?.rawUser ?? "");
  const normalized = String(source ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/^\n+|\n+$/g, "");
  const fullText = normalized.trim() ? normalized : "";
  const lines = fullText ? fullText.split("\n").map((l) => l.trim()).filter(Boolean) : [];
  const rawFirst = lines[0] ?? "";
  const firstLine = plainLine(rawFirst) || (sender ? `Message from ${sender}` : "(empty prompt)");
  return { firstLine, sender, fullText };
}

export function promptTurns(turns) {
  if (!Array.isArray(turns)) return [];
  const filtered = [];
  let number = 0;
  for (const turn of turns) {
    if (!turn || turn.notice) continue;
    const hasPrompt = Boolean(turn.hcNote || turn.hcFrom || turn.user || turn.rawUser);
    if (!hasPrompt) continue;
    if (turn.isOwner && SYSTEM_NOISE_RE.test(turn.rawUser ?? turn.user ?? "")) continue;
    number += 1;
    filtered.push({ turn, number });
  }
  return filtered.reverse();
}

export function shortPath(filePath, homeDir = "") {
  const s = String(filePath ?? "");
  if (homeDir && s.startsWith(`${homeDir}/`)) return `~${s.slice(homeDir.length)}`;
  return s;
}

export function commandPreview(command, max = 120) {
  const lines = String(command ?? "").replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  const first = lines[0] ?? "";
  const suffix = lines.length > 1 ? ` (+${lines.length - 1} lines)` : "";
  const combined = `${first}${suffix}`;
  return combined.length > max ? `${combined.slice(0, Math.max(1, max - 1))}…` : combined;
}

export function baseName(filePath) {
  const parts = String(filePath ?? "").split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? String(filePath ?? "");
}

function defaultMissingReason(agent) {
  if (agent === "pi") return "no_pi_session";
  if (agent === "agy") return "no_agy_session";
  return "no_claude_session";
}

export function resolveTimelineTarget({
  propFile = null,
  propAgent = null,
  focused = null,
  agents = [],
  terminals = [],
  panes = [],
  lastAddress = null,
} = {}) {
  const file = typeof propFile === "string" ? propFile.trim() : "";
  if (file) {
    const agent = sessionAgentKind(propAgent, { allowAgy: true }) ?? "claude";
    return {
      mode: "file",
      file,
      agent,
      label: baseName(file),
      status: "file",
      key: `file:${agent}:${file}`,
    };
  }

  const agentList = Array.isArray(agents) ? agents : [];
  const termList = Array.isArray(terminals) ? terminals : [];
  const paneList = Array.isArray(panes) ? panes : [];

  const findTerminal = (addr) => termList.find((t) => t && t.address === addr) ?? null;
  const findAgent = (addr) => agentList.find((a) => a && a.address === addr) ?? null;

  const focusedCandidate = focused?.agent ?? focused?.shown ?? focused?.terminal ?? null;
  let focusedAddr = null;
  if (focusedCandidate) {
    const candTerm = findTerminal(focusedCandidate);
    const candKind = isLiveTerminal(candTerm) ? liveTerminalKind(candTerm, { allowAgy: true }) : null;
    if (candKind || findAgent(focusedCandidate)) {
      focusedAddr = focusedCandidate;
    }
  }

  let address = focusedAddr;
  if (!address && lastAddress) {
    const prevTerm = findTerminal(lastAddress);
    if (isLiveTerminal(prevTerm) || findAgent(lastAddress)) {
      address = lastAddress;
    }
  }

  if (!address) {
    return {
      mode: "none",
      address: null,
      note: "Focus a Claude Code, Pi, or agy agent terminal, or set props.file.",
      key: "none",
    };
  }

  const terminal = findTerminal(address);
  const agentObj = findAgent(address);
  const pane = paneList.find((p) => p && p.terminal === address) ?? null;
  const label = agentObj?.tab_name || pane?.name || terminal?.name || terminal?.program?.name || agentObj?.program?.name || address;

  if (terminal && !isLiveTerminal(terminal)) {
    return {
      mode: "none",
      address: null,
      note: "Focus a Claude Code, Pi, or agy agent terminal, or set props.file.",
      key: "none",
    };
  }

  const kind = terminal
    ? liveTerminalKind(terminal, { allowAgy: true })
    : sessionAgentKind(agentObj?.app || agentObj?.program?.key || "", { allowAgy: true });

  if (!kind) {
    return {
      mode: "unsupported",
      address,
      label,
      note: "Timeline follows Claude Code, Pi, and agy agents.",
      key: `unsupported:${address}`,
    };
  }

  const meta = terminal
    ? terminalSessionMeta(terminal, pane, agentObj)
    : {
        ...splitAddress(address),
        pid: null,
        shellPid: null,
        cwd: pane?.cwd ?? null,
        fgCwd: null,
        createdMs: null,
        terminalName: null,
        status: normalizedStatus(null, agentObj),
      };

  const { raw, record } = readDesktopChatRecord(terminal, kind);
  let sessionId = null;
  let claudePath = null;
  let piPath = null;
  if (kind === "claude") {
    if (record && SESSION_ID_RE.test(record.title)) {
      sessionId = record.title;
      if (isAbsolutePath(record.msg)) claudePath = record.msg;
    }
  } else if (kind === "pi" && raw) {
    if (!record || !SESSION_ID_RE.test(record.title) || !isAbsolutePath(record.msg)) {
      return {
        mode: "unsupported",
        address,
        label,
        note: "This Pi terminal reports a session that cannot be verified.",
        key: `unsupported:${address}:pi-record`,
      };
    }
    sessionId = record.title;
    piPath = record.msg;
  }

  const baseKey = terminal ? terminalInstanceKey(terminal, kind) : `agent:${address}|${kind}`;
  return {
    mode: "agent",
    address,
    machine: meta.machine,
    bare: meta.bare,
    agent: kind,
    label,
    status: meta.status,
    pid: meta.pid,
    shellPid: meta.shellPid,
    sessionId,
    claudePath,
    piPath,
    cwd: meta.cwd,
    fgCwd: meta.fgCwd,
    createdMs: meta.createdMs,
    terminalName: meta.terminalName,
    key: JSON.stringify([baseKey, meta.pid, sessionId, claudePath, piPath]),
  };
}

/**
 * Pure session state controller for TimelinePanel: tracks the focused target, parses incremental
 * chunks from readTranscript, and clears all rows when the target or session file changes.
 */
export class TimelineSession {
  constructor({ maxChunks = MAX_CHUNKS_PER_POLL } = {}) {
    this.maxChunks = maxChunks;
    this.parser = new TranscriptParser();
    this.lastAddress = null;
    this.targetKey = null;
    this.target = null;
    this.transcriptPath = null;
    this.transcriptFileId = null;
    this.transcriptOffset = 0;
    this.reading = false;
    this.error = null;
    this.missingReason = null;
    this.openId = null;
    this.at = 0;
    this.expandedPrompts = new Set();
    this.expandedCommands = new Set();
  }

  clearTranscript() {
    // A read that started before this reset must not land in the new parser.
    this.generation = (this.generation || 0) + 1;
    this.parser.reset();
    this.transcriptPath = null;
    this.transcriptFileId = null;
    this.transcriptOffset = 0;
    this.openId = null;
    this.at = 0;
    this.expandedPrompts.clear();
    this.expandedCommands.clear();
  }

  syncTarget(target) {
    if (target?.mode === "agent" && target.address) {
      this.lastAddress = target.address;
    }
    const nextKey = target?.key ?? null;
    if (nextKey !== this.targetKey) {
      this.targetKey = nextKey;
      this.target = target;
      this.clearTranscript();
      this.error = null;
      this.missingReason = null;
      return true;
    }
    this.target = target;
    return false;
  }

  applyReadResult(res) {
    if (!res || !res.ok) {
      this.error = res?.error || "Failed to read transcript.";
      this.missingReason = null;
      return { changed: true, done: true };
    }
    this.error = null;
    if (!res.path) {
      const reason = res.reason || defaultMissingReason(this.target?.agent);
      const hadState = this.transcriptPath !== null
        || this.transcriptFileId !== null
        || this.parser.turns.length > 0
        || this.missingReason !== reason;
      if (hadState) {
        this.clearTranscript();
        this.missingReason = reason;
      }
      return { changed: hadState, done: true };
    }

    let changed = false;
    if (this.missingReason !== null) {
      this.missingReason = null;
      changed = true;
    }
    const switched = Boolean(res.reset)
      || (this.transcriptPath !== null && res.path !== this.transcriptPath)
      || (this.transcriptFileId !== null && typeof res.file_id === "string" && res.file_id !== this.transcriptFileId);
    if (switched) {
      this.parser.reset();
      this.openId = null;
      this.at = 0;
      this.expandedPrompts.clear();
      this.expandedCommands.clear();
      changed = true;
    }
    this.transcriptPath = res.path;
    this.transcriptFileId = typeof res.file_id === "string" ? res.file_id : null;
    this.transcriptOffset = typeof res.offset === "number" ? res.offset : this.transcriptOffset;
    const gotLines = Array.isArray(res.lines) && res.lines.length > 0;
    if (gotLines) {
      this.parser.pushLines(res.lines);
      changed = true;
    }
    return { changed, done: Boolean(res.eof || !gotLines) };
  }

  async pollTarget(target, readFn, { isClosed = () => false } = {}) {
    let changed = this.syncTarget(target);
    if (target?.mode !== "file" && target?.mode !== "agent") return changed;
    if (this.reading) return changed;

    this.reading = true;
    const keyAtStart = target.key;
    const stale = (gen) => isClosed() || this.targetKey !== keyAtStart || this.generation !== gen;
    try {
      for (let chunk = 0; chunk < this.maxChunks; chunk += 1) {
        if (isClosed() || this.targetKey !== keyAtStart) return changed;
        const gen = this.generation;
        const req = target.mode === "file"
          ? {
              file: target.file,
              agent: target.agent,
              path: this.transcriptPath,
              fileId: this.transcriptFileId,
              offset: this.transcriptOffset,
            }
          : {
              agent: target.agent,
              sessionId: target.sessionId,
              claudePath: target.claudePath,
              piPath: target.piPath,
              pid: target.pid,
              shellPid: target.shellPid,
              createdMs: target.createdMs,
              terminalName: target.terminalName,
              cwd: target.cwd,
              fgCwd: target.fgCwd,
              address: target.bare,
              machine: target.machine,
              path: this.transcriptPath,
              fileId: this.transcriptFileId,
              offset: this.transcriptOffset,
            };
        const res = await readFn(req);
        if (stale(gen)) return changed;
        const step = this.applyReadResult(res);
        if (step.changed) changed = true;
        if (step.done) break;
      }
      return changed;
    } finally {
      this.reading = false;
    }
  }

  snapshot() {
    return this.parser.snapshot();
  }

  rows() {
    return promptTurns(this.parser.turns);
  }
}
