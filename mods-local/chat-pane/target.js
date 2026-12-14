// Pure target binding, instance identity, and agent classification for chat-pane.
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.

import {
  APP_OF,
  SESSION_ID_RE,
  foregroundAgentKind,
  isAbsolutePath,
  isLiveTerminal,
  liveTerminalKind,
  readDesktopChatRecord,
  splitAddress,
  terminalInstanceKey,
  terminalSessionMeta,
} from "../_lib/chat-target.js";
import { deliverChecked, deliveryPlan } from "../_lib/deliver.js";
import {
  OTHER_SESSION_REASON,
  TERMINAL_ENDED_REASON,
  TERMINAL_UNREAD_REASON,
  readTerminal,
} from "../_lib/stop.js";

export { splitAddress, terminalInstanceKey };

export const FILE_UNREAD_REASON = "the session file cannot be read";
export const FILE_CHANGED_REASON = "the session file changed";
export const OTHER_PROCESS_REASON = "another process runs in the terminal";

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

/** Core's non-negative integer turn counter on `terminal`, or null when absent. */
export function terminalTurn(terminal) {
  return typeof terminal?.turn === "number" && Number.isSafeInteger(terminal.turn) && terminal.turn >= 0
    ? terminal.turn
    : null;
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
      ended: true,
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
    pinnedPi,
    foregroundIdentity: foregroundIdentity(terminal),
    foregroundAgent: foregroundAgentKind(terminal),
    turn: terminalTurn(terminal),
    instanceKey: JSON.stringify([terminalInstanceKey(terminal, kind), pid, sessionId, piPath, claudePath]),
  };
}

/** A terminal of `hc`, as the app's terminals() gives it: `status` is a word, `report` the report. */
export function appTerminal(terminal) {
  const report = terminal.status ?? null;
  return { ...terminal, report, status: report?.state ?? null };
}

/** The chat target of one terminal in the app's shape (resolveBoundTarget). */
export function chatTarget(terminal) {
  return resolveBoundTarget({ mode: "terminal", address: terminal.address }, { terminals: [terminal] });
}

/**
 * The process in front of a terminal as one text: the terminal instance, and the PID, name and
 * command line of that process (not its folder). Null when no process is in front.
 */
export function foregroundIdentity(terminal) {
  const fg = terminal?.foreground;
  if (!fg || typeof fg !== "object" || !Number.isSafeInteger(fg.pid)) return null;
  return JSON.stringify([terminalInstanceKey(terminal, null), fg.pid, fg.name ?? null, fg.argv ?? null]);
}

/**
 * Refusal reason for a verify-only session file check against expected `{ path, fileId }`, read
 * offset, and optional initial header digest, or null when the file still matches.
 */
export function verifiedFileRefusal(check, file, read = 0, expectedHead = null) {
  // No file yet: a record can name a session before its agent writes the file.
  if (!file?.fileId || !check?.ok) return FILE_UNREAD_REASON;
  if (check.guessed !== false || check.path !== file.path || check.file_id !== file.fileId || !(check.size >= read)) {
    return FILE_CHANGED_REASON;
  }
  if (
    expectedHead
    && (!check.head || check.head.bytes !== expectedHead.bytes || check.head.sha256 !== expectedHead.sha256)
  ) {
    return FILE_CHANGED_REASON;
  }
  return null;
}

/**
 * Shared pre-action check for both the chat bridge and the chat view: verifies the session file
 * with the verify-only reader and reads a fresh terminal snapshot (`hc get`), matching terminal
 * identity, foreground process, record path, optional core turn, and file ID before invoking `act`.
 * `plan` (optional) gives the conditions of the act from the fresh target (deliverChecked).
 */
export function checkedTerminal({
  target,
  file,
  text = null,
  readOffset = 0,
  expectedForeground = target?.foregroundIdentity ?? null,
  requireForegroundAgent = false,
  expectedTurn = null,
  hcFn,
  verifyFile,
  checkLive,
  seen = {},
  plan = undefined,
  act,
}) {
  return deliverChecked({
    target,
    text,
    plan,
    expect: file,
    verify: async () => {
      seen.read = typeof readOffset === "function" ? readOffset() : readOffset;
      try {
        seen.checked = await verifyFile(target);
      } catch {
        seen.checked = null;
      }
      seen.fresh = await readTerminal(hcFn, target.address);
      // A file shorter than the part read before started again in place: not the file of the reads.
      return seen.checked?.ok && seen.checked.size >= seen.read ? seen.checked : null;
    },
    current: () => {
      seen.moved = checkLive();
      const { fresh } = seen;
      if (seen.moved !== null || !fresh) return null;
      if (foregroundIdentity(fresh) !== expectedForeground) return null;
      if (requireForegroundAgent && foregroundAgentKind(fresh) !== target.agent) return null;
      const freshTarget = chatTarget(appTerminal(fresh));
      if (expectedTurn !== null && freshTarget.turn !== expectedTurn) return null;
      return freshTarget;
    },
    send: act,
  });
}

/**
 * Refusal reason for a failed `checkedTerminal` check from the session file and fresh terminal
 * read, or null when those passed (so the caller falls through to `stopRefusal` or `seen.moved`).
 */
export function checkTerminalRefusal({ checked: check, read = 0, fresh }, { target, file }) {
  const fileErr = verifiedFileRefusal(check, file, read);
  if (fileErr) return fileErr;
  if (!fresh) return TERMINAL_UNREAD_REASON;
  if (fresh.state && fresh.state !== "live") return TERMINAL_ENDED_REASON;
  const named = fresh.records?.["desktop-chat"];
  if (!named || named.app !== APP_OF[target.agent] || named.title !== target.recordTitle) return OTHER_SESSION_REASON;
  const expectedPath = target.agent === "pi" ? target.piPath : target.claudePath;
  const freshPath = isAbsolutePath(named.msg) ? named.msg : null;
  if (freshPath !== expectedPath) return OTHER_SESSION_REASON;
  return null;
}

/**
 * The resolved Pi session path reported by `chat_read.py` when a Pi terminal's desktop-chat record
 * names a path under the Pi session roots that does not exist yet (not a guess, not ambiguous, no
 * read error), or null otherwise.
 */
export function acceptedPiMissingPath(target, res) {
  if (!target || target.kind !== "ready" || target.agent !== "pi" || target.pinnedPi) return null;
  if (typeof target.recordTitle !== "string" || !target.recordTitle || target.sessionId !== target.recordTitle) {
    return null;
  }
  if (!isAbsolutePath(target.piPath)) return null;
  if (!res || res.ok !== true || res.path !== null || res.file_id !== null) return null;
  if (res.reason !== "no_pi_session" || res.guessed !== false) return null;
  return typeof res.pi_missing_path === "string" && isAbsolutePath(res.pi_missing_path)
    ? res.pi_missing_path
    : null;
}

/**
 * True when `state` represents a hand-started Pi terminal whose desktop-chat record names a
 * missing session file under the Pi session roots and no session file has been verified yet.
 * Excludes menu-launched / pinned bindings (`binding.mode === "pane"`, `propStarting`, `pinnedPi`).
 */
export function isPiRecordNoFileYet(state, target) {
  if (!state || state.phase) return false;
  if (state.binding?.mode === "pane" || state.propStarting) return false;
  if (!target || target.kind !== "ready" || target.agent !== "pi" || target.pinnedPi) return false;
  const key = target.instanceKey ?? null;
  if (!key || key !== state.activeInstanceKey) return false;
  if (state.everVerified || state.verifiedInstanceKey || state.transcriptPath || state.transcriptFileId) return false;
  if (state.readError || state.transcriptGuessed || !state.transcriptMissing) return false;
  if (state.transcriptMissingReason !== "no_pi_session") return false;
  if (typeof target.recordTitle !== "string" || !target.recordTitle || target.sessionId !== target.recordTitle) {
    return false;
  }
  if (!isAbsolutePath(target.piPath)) return false;
  if (typeof state.piMissingPath !== "string" || !isAbsolutePath(state.piMissingPath)) return false;
  return state.piMissingInstanceKey === key;
}

/**
 * Extract the base terminal identity (`terminalInstanceKey(terminal, kind)`) from a full
 * `resolveBoundTarget` instanceKey, or null.
 */
export function terminalKeyFromInstanceKey(instanceKey) {
  if (typeof instanceKey !== "string" || !instanceKey) return null;
  try {
    const parsed = JSON.parse(instanceKey);
    return Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0] ? parsed[0] : null;
  } catch {
    return null;
  }
}

/**
 * True only when `terminalList` positively proves that the locked Pi terminal instance ended
 * (the address is present in the snapshot and every entry at that address is either non-live
 * or a different terminal instance). Absence from a partial list never proves termination.
 */
export function piFirstSendLockEnded(lock, terminalList) {
  if (!lock?.address || !Array.isArray(terminalList) || terminalList.length === 0) return false;
  const matches = terminalList.filter((t) => t && t.address === lock.address);
  if (matches.length === 0) return false;
  for (const term of matches) {
    if (!isLiveTerminal(term)) continue;
    if (!lock.terminalKey || terminalInstanceKey(term, "pi") === lock.terminalKey) return false;
  }
  return true;
}

/**
 * True when a first-send outcome proves nothing was typed (pre-send refusal, blank skip, or
 * confirmed core refusal before typing). False for confirmed sends, unconfirmed sends, or errors.
 */
export function piFirstSendKnownFailed(outcome) {
  if (!outcome || typeof outcome !== "object") return false;
  if (!outcome.sent) return true;
  const res = outcome.result;
  if (!res || typeof res !== "object") return false;
  if (res.skipped === true) return true;
  return res.ok === false && res.unconfirmed === false;
}

/**
 * Guarded delivery for the first message to a Pi terminal whose desktop-chat record names a
 * missing session file under the Pi session roots:
 * 1. Runs a fresh `hc get` (`readTerminal`), then `verifyFile(target)` (verify-only reader check),
 *    then a second fresh `hc get` after the reader so a wrong header appearing during the first
 *    `hc get` and a record path changing during `verifyFile` are both rejected.
 * 2. Requires the live view target (`isLive()`) and the fresh terminal from `hc get` to still be
 *    the same live hand-started Pi instance with the same session ID, path, and a sendable state.
 * 3. Allows delivery when the file is still missing at `piMissingPath`, or when Pi wrote the file
 *    meanwhile and the reader verified its session header at `piMissingPath` (and, if the view
 *    already bound a file identity via `boundFileId()`, requires `file_id` to match it).
 * 4. For local image sends, runs `beforeDeliver()` (hash check of each kept copy) AFTER `hc get`
 *    and `verifyFile`, followed immediately by synchronous `checkCurrent()` and `send`, protecting
 *    the checked image bytes through all earlier waits (matching `sendAfterCheck`).
 */
export async function deliverFirstPiMessage({
  target,
  text,
  piMissingPath,
  hcFn,
  verifyFile,
  isLive,
  boundFileId = null,
  beforeDeliver = null,
  beforeDeliverError = "An image of the message changed or is gone. Message not sent.",
  send,
}) {
  let freshTerminal = null;
  let verifiedCheck = null;
  const freshReadyTarget = () => {
    if (!freshTerminal || (freshTerminal.state && freshTerminal.state !== "live")) return null;
    const freshTarget = chatTarget(appTerminal(freshTerminal));
    if (
      freshTarget.kind !== "ready"
      || freshTarget.agent !== "pi"
      || freshTarget.pinnedPi
      || freshTarget.address !== target?.address
      || freshTarget.instanceKey !== target?.instanceKey
      || freshTarget.recordTitle !== target?.recordTitle
      || freshTarget.sessionId !== target?.sessionId
      || freshTarget.piPath !== target?.piPath
    ) {
      return null;
    }
    return freshTarget;
  };
  const checkCurrent = () => {
    const live = typeof isLive === "function" ? isLive() : null;
    if (!live || live.kind !== "ready" || live.agent !== "pi" || live.pinnedPi) return null;
    if (live.instanceKey !== target?.instanceKey || live.address !== target.address) return null;
    if (deliveryPlan(live) === null) return null;
    const bound = typeof boundFileId === "function"
      ? boundFileId()
      : (typeof boundFileId === "string" && boundFileId ? boundFileId : null);
    if (bound && verifiedCheck && (verifiedCheck.path !== piMissingPath || verifiedCheck.file_id !== bound)) {
      return null;
    }
    return freshReadyTarget();
  };
  const deliverSend = typeof beforeDeliver === "function"
    ? async (address, body) => {
      let unchanged = false;
      try { unchanged = Boolean(await beforeDeliver()); } catch { unchanged = false; }
      if (!unchanged) {
        return { ok: false, skipped: false, unconfirmed: false, error: beforeDeliverError };
      }
      let now = null;
      try { now = checkCurrent(); } catch { now = null; }
      const plan = now?.kind === "ready" && now.address === address ? deliveryPlan(now) : null;
      if (!plan) {
        return { ok: false, skipped: false, unconfirmed: false, error: "Send is off. Message not sent." };
      }
      return send(address, body, plan);
    }
    : send;
  return deliverChecked({
    target,
    text,
    expect: {
      noFileYet: true,
      piMissingPath,
      ...(boundFileId ? { boundFileId } : {}),
    },
    verify: async () => {
      freshTerminal = await readTerminal(hcFn, target.address);
      const firstFresh = freshReadyTarget();
      if (!firstFresh || deliveryPlan(firstFresh) === null) return null;
      const check = await verifyFile(target);
      verifiedCheck = check;
      freshTerminal = await readTerminal(hcFn, target.address);
      const secondFresh = freshReadyTarget();
      if (!secondFresh || deliveryPlan(secondFresh) === null) return null;
      return check;
    },
    current: checkCurrent,
    send: deliverSend,
  });
}

/**
 * Convenience one-shot resolution (bind + resolve) for callers that want both in one step.
 */
export function resolveTarget(input = {}) {
  const binding = bindTarget(input);
  return resolveBoundTarget(binding, input);
}
