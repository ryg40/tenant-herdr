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
// The flag of a shell that runs one command: a wrapper (`bash -lc`, `zsh -ic`).
const WRAPPER_FLAG = /^-[il]*c$/;
// The programs that run an agent as a script (`node .../pi`, as src/programs.rs names it).
const INTERPRETERS = new Set(["node", "nodejs", "bun"]);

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

// A program as the word that starts it: its file name, without a login dash or ".exe", in lowercase.
function programName(word) {
  return String(word ?? "").split(/[\\/]/).pop().replace(/^-|\.exe$/gi, "").toLowerCase();
}

export function foregroundProgram(terminal) {
  return programName(terminal?.foreground?.argv?.[0] || terminal?.foreground?.name || "");
}

// The chat agent kind that a command line (argv) starts, or null: its program (`claude`, `pi`,
// `pi-bolt`), the script of an interpreter (`node .../pi`), or the command of a wrapper: the app's
// own form (`zsh -ic '"$@"; exec "$0" -i' zsh claude ...`, src/programs.rs) or a command text whose
// words name one agent (`bash -lc "exec claude"`).
function commandKind(argv) {
  const program = programName(argv[0]);
  const kind = chatAgentKind(program);
  if (kind || argv.length < 2) return kind;
  if (INTERPRETERS.has(program)) {
    const script = argv.slice(1).find((a) => !a.startsWith("-"));
    return script ? chatAgentKind(programName(script).replace(/\.[cm]?js$/, "")) : null;
  }
  const flag = SHELLS.has(program) ? argv.findIndex((a, i) => i > 0 && WRAPPER_FLAG.test(a)) : -1;
  if (flag < 0) return null;
  const text = argv[flag + 1] ?? "";
  if (text.includes('"$@"') || text.startsWith("command $argv[2..]")) return commandKind(argv.slice(flag + 3));
  const named = new Set(text.split(/[\s;&|()<>`'"]+/).map((word) => chatAgentKind(programName(word))).filter(Boolean));
  return named.size === 1 ? [...named][0] : null;
}

/**
 * The chat agent kind that the process in front of `terminal` shows itself, or null: its name
 * (`comm`) or its command line (commandKind), and both agree when both name one. Never the agent's
 * report: the core can keep a report after another program took the foreground. For a wrapper in
 * front, its command names the agent; which child of the wrapper runs now is not seen.
 */
export function foregroundAgentKind(terminal) {
  const fg = terminal?.foreground;
  if (!fg || typeof fg !== "object") return null;
  const argv = Array.isArray(fg.argv) ? fg.argv.filter((a) => typeof a === "string") : [];
  const kinds = new Set([chatAgentKind(programName(fg.name)), argv.length ? commandKind(argv) : null].filter(Boolean));
  return kinds.size === 1 ? [...kinds][0] : null;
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
    const wrapper = terminal.foreground?.argv?.some((a) => WRAPPER_FLAG.test(a));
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
