// Pure terminal address, live agent classification, and session metadata helpers shared by
// chat-pane and timeline-panel. No import from "gpui-kit", "gpui-base", or "herdr".
import { chatAgentKind } from "./chat-agent.js";

// The child record that pi-session.js and claude-session.py report: the session ID in its title.
export const DESKTOP_CHAT_RECORD = "desktop-chat";
export const APP_OF = { claude: "claude-code", pi: "pi" };
export const SESSION_ID_RE = /^[A-Za-z0-9-]+$/;

const SHELLS = new Set([
  "sh", "bash", "dash", "ash", "csh", "zsh", "fish", "ksh", "tcsh", "nu", "cmd", "pwsh", "powershell",
]);

/** Split a Herdr address or space id like "otherbox/t7" into { machine, bare }. */
export function splitAddress(addr) {
  if (typeof addr !== "string" || !addr.trim()) return { machine: null, bare: "" };
  const trimmed = addr.trim();
  const slash = trimmed.indexOf("/");
  if (slash === -1) return { machine: null, bare: trimmed };
  return {
    machine: trimmed.slice(0, slash) || null,
    bare: trimmed.slice(slash + 1),
  };
}

export function isAbsolutePath(value) {
  return typeof value === "string" && /^(\/|[A-Za-z]:[\\/])/.test(value);
}

export function isLiveTerminal(terminal) {
  return Boolean(terminal) && (!terminal.state || terminal.state === "live");
}

export function normalizedStatus(terminal, agent) {
  const raw = terminal?.status ?? agent?.status ?? null;
  if (typeof raw === "string" && raw) return raw;
  if (raw && typeof raw === "object" && typeof raw.state === "string" && raw.state) return raw.state;
  return "idle";
}

export function foregroundProgram(terminal) {
  const word = terminal?.foreground?.argv?.[0] || terminal?.foreground?.name || "";
  return String(word).split(/[\\/]/).pop().replace(/^-|\.exe$/gi, "").toLowerCase();
}

export function sessionAgentKind(key, { allowAgy = false } = {}) {
  const chatKind = chatAgentKind(key);
  if (chatKind) return chatKind;
  if (allowAgy) {
    switch (String(key ?? "").toLowerCase()) {
      case "agy":
      case "antigravity":
      case "antigravity-cli":
        return "agy";
      default:
        return null;
    }
  }
  return null;
}

// Core can retain the launch argv after the agent exits. Never classify from it.
export function liveTerminalKind(terminal, { allowAgy = false } = {}) {
  if (!terminal) return null;
  const program = foregroundProgram(terminal);
  if (SHELLS.has(program)) {
    // A wrapper can lead the agent's foreground group. A plain interactive shell cannot.
    const wrapper = terminal.foreground?.argv?.some((a) => /^-[il]*c$/.test(a));
    if (!wrapper) return null;
  }
  return sessionAgentKind(terminal.report?.app || program, { allowAgy });
}

/**
 * Read the desktop-chat child record reported by pi-session.js or claude-session.py on `terminal`.
 * Returns { raw, record }, where `record` is non-null only when its app matches `kind`.
 */
export function readDesktopChatRecord(terminal, kind) {
  const raw = terminal?.records?.[DESKTOP_CHAT_RECORD];
  const expectedApp = APP_OF[kind];
  const record = expectedApp && raw && typeof raw === "object" && raw.app === expectedApp && typeof raw.title === "string"
    ? raw
    : null;
  return { raw, record };
}

/**
 * Build an instance key from the identity fields exposed by herdr-core via terminals():
 * address, harness kind, optional id, created_ms, and shell pid.
 */
export function terminalInstanceKey(terminal, kind) {
  if (!terminal || typeof terminal.address !== "string") return null;
  const id = typeof terminal.id === "string" || typeof terminal.id === "number" ? String(terminal.id) : "";
  const created = typeof terminal.created_ms === "number" && Number.isFinite(terminal.created_ms)
    ? String(terminal.created_ms)
    : (typeof terminal.started_at === "string" || typeof terminal.started_at === "number" ? String(terminal.started_at) : "");
  const pid = typeof terminal.pid === "number" && Number.isFinite(terminal.pid) ? String(terminal.pid) : "";
  return `ready:${terminal.address}|${kind ?? ""}|id=${id}|created=${created}|pid=${pid}`;
}

/** Common terminal metadata needed to read a live terminal's transcript on its machine. */
export function terminalSessionMeta(terminal, pane, agent) {
  const { machine, bare } = splitAddress(terminal?.address);
  const fg = terminal?.foreground && typeof terminal.foreground === "object" ? terminal.foreground : {};
  const shellPid = typeof terminal?.pid === "number" ? terminal.pid : null;
  const pid = typeof fg.pid === "number" ? fg.pid : shellPid;
  const cwd = typeof terminal?.cwd === "string" && terminal.cwd ? terminal.cwd : (pane?.cwd ?? null);
  const fgCwd = typeof fg.cwd === "string" && fg.cwd ? fg.cwd : null;
  const createdMs = typeof terminal?.created_ms === "number" && Number.isFinite(terminal.created_ms)
    ? terminal.created_ms
    : null;
  const terminalName = typeof terminal?.name === "string" && terminal.name ? terminal.name : null;
  const status = normalizedStatus(terminal, agent);
  return { machine, bare, pid, shellPid, cwd, fgCwd, createdMs, terminalName, status };
}
