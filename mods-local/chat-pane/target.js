// Pure target binding, instance identity, and agent classification for chat-pane.
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.

import {
  SESSION_ID_RE,
  isAbsolutePath,
  isLiveTerminal,
  liveTerminalKind,
  readDesktopChatRecord,
  splitAddress,
  terminalInstanceKey,
  terminalSessionMeta,
} from "../_lib/chat-target.js";

export { splitAddress, terminalInstanceKey };

export const UNSUPPORTED_AGENT_LINE = "This agent has no chat view yet. Use its terminal.";
export const NO_CLAUDE_SESSION_LINE = "No Claude Code session file found for this terminal.";
export const NO_CLAUDE_RECORD_FALLBACK_LINE =
  "No session record and no matching Claude Code session file found for this terminal. Install the hook (scripts/mods-local claude-hook), then run /compact or restart the session.";
export const AMBIGUOUS_CLAUDE_SESSION_LINE =
  "More than one Claude Code session file matched this terminal. Install the hook (scripts/mods-local claude-hook), then run /compact or restart the session.";
export const CLAUDE_FALLBACK_UNSUPPORTED_LINE =
  "No session record found, and process lookup is unavailable on this system. Install the hook (scripts/mods-local claude-hook), then run /compact or restart the session.";
export const NO_PI_SESSION_LINE = "No Pi session file found for this terminal.";
export const AMBIGUOUS_PI_SESSION_LINE = "Chat cannot tell which Pi session belongs to this terminal.";
export const STARTUP_GRACE_MS = 60_000;
export const CLAUDE_SESSION_CHANGED_LINE = "This Claude Code terminal runs another session now. Use Terminal.";
export const PI_RECORD_UNVERIFIED_LINE = "This Pi terminal reports a session that the chat cannot verify. Use Terminal.";

/** Human-facing agent name for a supported chat harness key. */
export function agentDisplayName(kind) {
  if (kind === "claude") return "Claude Code";
  if (kind === "pi") return "Pi";
  if (kind === "agy") return "agy";
  return "Agent";
}

// The state that the agent itself reports now, or null. An agent has none before its first report
// and clears it before it exits; a shell never has one. normalizedStatus() reads "idle" then.
function reportedState(terminal) {
  const raw = terminal?.status;
  const word = typeof raw === "string" ? raw : (raw && typeof raw === "object" ? raw.state : null) ?? terminal?.report?.state;
  return typeof word === "string" && word ? word : null;
}

// The app that the agent itself reports in its root report, or null.
function reportedApp(terminal) {
  const raw = terminal?.status;
  const app = raw && typeof raw === "object" ? raw.app : terminal?.report?.app;
  return typeof app === "string" && app ? app : null;
}

// The whole root report (state, app, kind, msg) when the agent gives one as an object, else null.
function statusReport(terminal) {
  const raw = terminal?.status;
  if (raw && typeof raw === "object") return raw;
  return terminal?.report && typeof terminal.report === "object" ? terminal.report : null;
}

function boundPane(binding, panes) {
  const fields = ["tab", "pane", "terminal"];
  const ref = binding.ref;
  if (!ref || !fields.every((k) => typeof ref[k] === "string" && /^[^/\s\x00-\x1f]+$/.test(ref[k]))) return null;
  const matches = panes.filter((p) => {
    const { machine } = splitAddress(p.tab);
    const prefix = machine ? `${machine}/` : "";
    return fields.every((k) => p[k] === prefix + ref[k]);
  });
  return matches.length === 1 ? matches[0] : null;
}

function stripStatusGlyph(text) {
  return String(text ?? "")
    .replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "")
    .replace(/^\[ [!.] \] /, "")
    .trim();
}

function looksLikePathOrFile(raw, cleaned) {
  const withoutGlyph = String(raw ?? "").replace(/^[^\p{L}\p{N}~/]+/u, "").trim();
  if (/^[~/]|^[A-Za-z]:\\/.test(withoutGlyph)) return true;
  if (!cleaned) return true;
  if (cleaned.includes("@")) return true;
  if (/[\\/]/.test(cleaned)) return true;
  if (/^[^\s]+\.(jsonl|json|md|txt|js|ts|py|rs|sh|log)$/i.test(cleaned)) return true;
  return false;
}

export function terminalDisplayName(terminal, pane, agent, address) {
  const candidates = [
    pane?.name,
    agent?.pane_name,
    terminal?.name,
    terminal?.title,
    pane?.title,
    agent?.title,
    terminal?.program?.name,
    address,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return address || "terminal";
}

/**
 * Terminal label shown beside the agent name in the header.
 * Prefers explicit pane/terminal names, then a telling title (not a path, file name, or
 * duplicate of the agent name), and falls back to the terminal address.
 */
export function terminalHeaderLabel(terminal, pane, agent, address, agentName) {
  const agentLower = String(agentName ?? "").toLowerCase();
  const progKey = String(terminal?.program?.key ?? agent?.program?.key ?? "").toLowerCase();

  for (const explicit of [pane?.name, agent?.pane_name, terminal?.name]) {
    if (typeof explicit === "string" && explicit.trim()) {
      const trimmed = explicit.trim();
      if (!looksLikePathOrFile(trimmed, trimmed) && trimmed.toLowerCase() !== agentLower) return trimmed;
    }
  }

  for (const rawTitle of [terminal?.title, pane?.title, agent?.title]) {
    if (typeof rawTitle !== "string" || !rawTitle.trim()) continue;
    const cleaned = stripStatusGlyph(rawTitle);
    if (looksLikePathOrFile(rawTitle, cleaned)) continue;
    const lower = cleaned.toLowerCase();
    if (lower === agentLower || lower === progKey || cleaned === address) continue;
    return cleaned;
  }

  return address || "terminal";
}

function activeSpaceId(spaces, focused) {
  if (typeof focused?.space === "string" && focused.space) return focused.space;
  const active = Array.isArray(spaces) ? spaces.find((s) => s && s.active) : null;
  return typeof active?.id === "string" && active.id ? active.id : null;
}

function fileDisplayName(filePath) {
  const base = String(filePath).split(/[\\/]/).filter(Boolean).pop();
  return base || filePath;
}

/**
 * True while a newly started agent terminal is still within its startup window and has not
 * yet written its first session file (never true once a session was verified or Pi is ambiguous).
 */
export function isStartingSession({
  propStarting = false,
  createdMs = null,
  mountedAt = 0,
  nowMs = Date.now(),
  everVerified = false,
  missingReason = null,
  graceMs = STARTUP_GRACE_MS,
} = {}) {
  if (everVerified) return false;
  if (
    missingReason === "ambiguous_pi_session"
    || missingReason === "ambiguous_claude_session"
    || missingReason === "claude_fallback_unsupported_system"
  ) return false;
  if (typeof createdMs === "number" && Number.isFinite(createdMs)) {
    const age = nowMs - createdMs;
    return age >= -5_000 && age < graceMs;
  }
  if (propStarting) {
    return nowMs - mountedAt < graceMs;
  }
  return false;
}

/**
 * Human-readable reason shown when no verified session file is ready yet.
 * Gives Claude Code and Pi distinct messages, and shows "Starting <agent>..." on fresh launches.
 */
export function missingSessionMessage({
  agent = null,
  missingReason = null,
  starting = false,
  agentName = null,
  hasRecord = false,
} = {}) {
  if (starting) {
    return `Starting ${agentName || agentDisplayName(agent)}…`;
  }
  if (agent === "pi" || missingReason === "ambiguous_pi_session" || missingReason === "no_pi_session") {
    return missingReason === "ambiguous_pi_session" ? AMBIGUOUS_PI_SESSION_LINE : NO_PI_SESSION_LINE;
  }
  if (missingReason === "ambiguous_claude_session") {
    return AMBIGUOUS_CLAUDE_SESSION_LINE;
  }
  if (missingReason === "claude_fallback_unsupported_system") {
    return CLAUDE_FALLBACK_UNSUPPORTED_LINE;
  }
  if (!hasRecord && (agent === "claude" || missingReason === "no_claude_session")) {
    return NO_CLAUDE_RECORD_FALLBACK_LINE;
  }
  return NO_CLAUDE_SESSION_LINE;
}

/**
 * Commands to reveal the bound real terminal while leaving this chat pane bound to it.
 * - When the terminal has a pane in a zoomed tab (zoomed on another pane such as chat),
 *   un-zoom that pane and focus the terminal pane.
 * - When the terminal has a pane in an unzoomed tab (or is already zoomed), focus its pane.
 * - When the terminal is hidden (no pane in `panes`), open Herdr's native peek overlay.
 */
export function showTerminalCommands(address, panes = [], binding = null) {
  if (typeof address !== "string" || !address.trim()) return [];
  const addr = address.trim();
  const list = Array.isArray(panes) ? panes : [];
  const termPane = binding?.mode === "pane" ? boundPane(binding, list) : list.find((p) => p && p.terminal === addr) ?? null;
  if (binding?.mode === "pane" && termPane?.terminal !== addr) return [];
  if (termPane && typeof termPane.pane === "string" && termPane.pane) {
    const zoomed = list.find((p) => p && p.tab === termPane.tab && p.zoomed) ?? null;
    if (zoomed && zoomed.pane && zoomed.pane !== termPane.pane) {
      return [
        ["pane.zoom", { pane: zoomed.pane }],
        ["pane.focus", { pane: termPane.pane }],
      ];
    }
    return [["pane.focus", { pane: termPane.pane }]];
  }
  return [["terminal.peek", { terminal: addr }]];
}

/**
 * Bind this chat pane ONCE at creation time.
 * After binding, changes to focus or active space never retarget this pane.
 *
 * Returns one of:
 *   { mode: "pane", ref: { tab, pane, terminal, agent, sessionId? } }
 *   { mode: "terminal", address: string }
 *   { mode: "file", file: string, agent: "claude" | "pi" }
 *   { mode: "none", message: string }
 */
export function bindTarget({
  propBinding = undefined,
  propTerminal = null,
  propFile = null,
  propAgent = null,
  terminals = [],
  spaces = [],
  panes = [],
  focused = null,
} = {}) {
  if (propBinding !== undefined) return { mode: "pane", ref: propBinding };
  const explicit = typeof propTerminal === "string" && propTerminal.trim() ? propTerminal.trim() : null;
  if (explicit) {
    return { mode: "terminal", address: explicit };
  }

  const filePath = typeof propFile === "string" ? propFile.trim() : "";
  const fileAgent = typeof propAgent === "string" ? propAgent.trim().toLowerCase() : "";
  if (isAbsolutePath(filePath) && (fileAgent === "claude" || fileAgent === "pi")) {
    return { mode: "file", file: filePath, agent: fileAgent };
  }

  const spaceId = activeSpaceId(spaces, focused);
  if (!spaceId) {
    return {
      mode: "none",
      message: "No focused space with a coordinator terminal. Set the prop `terminal` to choose one.",
    };
  }

  const spaceList = Array.isArray(spaces) ? spaces : [];
  const paneList = Array.isArray(panes) ? panes : [];
  const list = Array.isArray(terminals) ? terminals : [];

  const space = spaceList.find((s) => s && s.id === spaceId) ?? null;
  const spaceTabs = new Set((space?.tabs ?? []).map((t) => t && t.id).filter(Boolean));
  const paneTerminals = new Set(
    paneList.filter((p) => p && p.terminal && spaceTabs.has(p.tab)).map((p) => p.terminal),
  );

  const matches = list.filter((t) => {
    if (!isLiveTerminal(t)) return false;
    const labels = t.labels || {};
    if (labels["skill.role"] !== "coordinator") return false;
    return paneTerminals.has(t.address);
  });

  if (matches.length === 0) {
    return {
      mode: "none",
      message: "No live coordinator terminal in this space. Set the prop `terminal` to choose one.",
    };
  }
  if (matches.length > 1) {
    return {
      mode: "none",
      message: "More than one coordinator terminal in this space. Set the prop `terminal` to choose one.",
    };
  }

  return { mode: "terminal", address: matches[0].address };
}

/**
 * Resolve the current state of an already-bound target.
 * Never reads focused() or spaces(): only inspects the bound terminal or file.
 *
 * Returns one of:
 *   { kind: "none", message: string, address?: string, instanceKey: null }
 *   { kind: "unsupported", address, machine, bare, name, status, message: UNSUPPORTED_AGENT_LINE, instanceKey: null }
 *   { kind: "file", file, fileName, agent: "claude"|"pi", agentName, terminalLabel: null, name, program: null, status: "file", address: null, machine: null, bare: null, instanceKey: string }
 *   { kind: "ready", address, machine, bare, agent: "claude"|"pi", agentName, terminalLabel, name, terminalName, program, status,
 *     reportedState and reportedApp (the agent's own report, or null), report (that report as an object, or null),
 *     recordTitle (the session ID of its desktop-chat record when it names this chat's session, or null),
 *     sessionId, piPath, claudePath,
 *     pid, shellPid, createdMs, cwd, fgCwd, instanceKey: string }
 */
export function resolveBoundTarget(binding, {
  terminals = [],
  panes = [],
  agents = [],
  allowAgy = false,
  expectedPaneId = null,
} = {}) {
  if (!binding || binding.mode === "none") {
    return {
      kind: "none",
      message: binding?.message || "No target terminal. Set the prop `terminal` to choose one.",
      instanceKey: null,
    };
  }

  if (binding.mode === "file") {
    const label = agentDisplayName(binding.agent);
    return {
      kind: "file",
      file: binding.file,
      fileName: fileDisplayName(binding.file),
      agent: binding.agent,
      agentName: label,
      terminalLabel: null,
      name: label,
      program: null,
      status: "file",
      address: null,
      machine: null,
      bare: null,
      instanceKey: `file:${binding.agent}:${binding.file}`,
    };
  }

  const list = Array.isArray(terminals) ? terminals : [];
  const paneList = Array.isArray(panes) ? panes : [];
  const agentList = Array.isArray(agents) ? agents : [];

  const menu = binding.mode === "pane";
  const pane = menu ? boundPane(binding, paneList) : paneList.find((p) => p && p.terminal === binding.address);
  if (menu && !pane) return { kind: "none", message: "Cannot identify the bound terminal pane.", instanceKey: null };
  if (!menu && typeof expectedPaneId === "string" && expectedPaneId && pane && pane.pane !== expectedPaneId) {
    return {
      kind: "none",
      address: binding.address,
      message: `Bound terminal pane ${expectedPaneId} is no longer holding ${binding.address}.`,
      instanceKey: null,
    };
  }
  const address = menu ? pane.terminal : binding.address;
  const terminal = list.find((t) => t && t.address === address) ?? null;
  if (!terminal) {
    return {
      kind: "none",
      address,
      message: `Terminal ${address} is not running.`,
      instanceKey: null,
    };
  }
  if (!isLiveTerminal(terminal)) {
    return {
      kind: "none",
      address,
      message: `Terminal ${address} is not live.`,
      instanceKey: null,
    };
  }

  const agent = agentList.find((a) => a && a.address === address) ?? null;
  const meta = terminalSessionMeta(terminal, pane, agent);
  const { machine, bare, status } = meta;
  const name = terminalDisplayName(terminal, pane, agent, address);
  const kind = liveTerminalKind(terminal, { allowAgy });
  const program = terminal.program ?? agent?.program ?? pane?.program ?? null;

  if (!kind || (menu && kind !== binding.ref.agent)) {
    return {
      kind: "unsupported",
      address,
      machine,
      bare,
      name,
      program,
      status,
      message: menu || !terminal.report?.app ? "No live chat agent in this terminal. Send is off." : UNSUPPORTED_AGENT_LINE,
      instanceKey: null,
    };
  }

  const pinnedPi = menu && kind === "pi";
  const { raw, record } = readDesktopChatRecord(terminal, kind);
  let sessionId = null;
  let recordTitle = null;
  let claudePath = null;
  let piPath = null;
  if (pinnedPi) {
    sessionId = binding.ref.sessionId;
    if (!sessionId || !record || record.title !== sessionId || !isAbsolutePath(record.msg)) {
      return { kind: "unsupported", address, instanceKey: null, message: "Cannot verify this Pi session. Use Terminal." };
    }
    recordTitle = record.title;
    piPath = record.msg;
  } else if (kind === "pi" && raw) {
    // A Pi that the chat did not start, with pi-session.js: its live record names the session, and
    // the reader verifies its path and header as for a menu Pi (no folder guess). A record that
    // names no session that the reader can check is refused.
    if (!record || !SESSION_ID_RE.test(record.title) || !isAbsolutePath(record.msg)) {
      return { kind: "unsupported", address, instanceKey: null, message: PI_RECORD_UNVERIFIED_LINE };
    }
    sessionId = record.title;
    recordTitle = record.title;
    piPath = record.msg;
  } else if (kind === "claude") {
    // A menu chat keeps its launch ID for its thread. claude-session.py reports the live session:
    // another one (after /clear, for example) is not this chat's. A Claude Code that the chat did
    // not start is known only by that record. Without the record the thread stays readable, and
    // nothing is sent (deliver.js).
    const launched = menu && typeof binding.ref.sessionId === "string" ? binding.ref.sessionId : null;
    if (raw && (!record || (launched && record.title !== launched))) {
      return { kind: "unsupported", address, instanceKey: null, message: CLAUDE_SESSION_CHANGED_LINE };
    }
    sessionId = launched ?? (record && SESSION_ID_RE.test(record.title) ? record.title : null);
    recordTitle = record && record.title === sessionId ? record.title : null;
    claudePath = recordTitle && isAbsolutePath(record.msg) ? record.msg : null;
  }
  const agentName = agentDisplayName(kind);
  const terminalLabel = terminalHeaderLabel(terminal, pane, agent, address, agentName);
  const { pid, shellPid, cwd, fgCwd, createdMs, terminalName } = meta;

  return {
    kind: "ready",
    address,
    machine,
    bare,
    agent: kind,
    agentName,
    terminalLabel,
    name,
    terminalName,
    program,
    status,
    reportedState: reportedState(terminal),
    reportedApp: reportedApp(terminal),
    report: statusReport(terminal),
    recordTitle,
    pid,
    shellPid,
    createdMs,
    cwd,
    fgCwd,
    sessionId, piPath, claudePath,
    instanceKey: JSON.stringify([terminalInstanceKey(terminal, kind), pid, sessionId, piPath, claudePath]),
  };
}

/**
 * Convenience one-shot resolution (bind + resolve) for callers that want both in one step.
 */
export function resolveTarget(input = {}) {
  const binding = bindTarget(input);
  return resolveBoundTarget(binding, input);
}
