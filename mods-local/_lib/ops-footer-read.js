// Host bridge for ops-footer data in chat mode: reads ops-footer settings, Git repository facts,
// and optional agy session metadata cache on the terminal's machine (using `{ on: machine }` for
// remote terminals). Never called while checking() is true, and never writes any file.
import { exec, home, readTextFile } from "herdr";
import {
  DEFAULT_OPS_FOOTER_SETTINGS,
  agyConversationIdFromPath,
  claudeSessionIdFromPath,
  mergeAnthropicUsagePollSeconds,
  mergeOpsFooterSettings,
  parseAgySessionMeta,
  parseGitPorcelainV2,
  parseWorktreeCount,
} from "./ops-footer.js";

const GIT_TIMEOUT_MS = 4_000;
const GLOBAL_SETTINGS_REL = ".pi/agent/ops-footer/settings.json";
const PROFILE_SETTINGS_RELS = [
  ".pi/profiles/tenant-pi/ops-footer/settings.json",
  ".pi/profiles/tenant-pi-full/ops-footer/settings.json",
];
const GLOBAL_ANTHROPIC_USAGE_REL = ".pi/agent/anthropic-usage/settings.json";
const PROFILE_ANTHROPIC_USAGE_RELS = [
  ".pi/profiles/tenant-pi/anthropic-usage/settings.json",
  ".pi/profiles/tenant-pi-full/anthropic-usage/settings.json",
];

async function readHomeFile(relPath, machine = null) {
  try {
    if (machine) {
      // Remote readTextFile executes in the remote user's home directory (src/mods.rs).
      const text = await readTextFile(relPath, { on: machine });
      return typeof text === "string" ? text : null;
    }
    const base = home();
    if (typeof base !== "string" || !base) return null;
    const text = await readTextFile(`${base}/${relPath}`);
    return typeof text === "string" ? text : null;
  } catch {
    return null;
  }
}

/**
 * Reads ops-footer settings (`maximumRows`, `antigravityUsage`) from the terminal's machine.
 * Treats files as untrusted input and falls back cleanly to defaults when unreadable or damaged.
 */
export async function readOpsFooterSettings({ machine = null } = {}) {
  try {
    const globalRaw = await readHomeFile(GLOBAL_SETTINGS_REL, machine);
    let profileRaw = null;
    for (const rel of PROFILE_SETTINGS_RELS) {
      profileRaw = await readHomeFile(rel, machine);
      if (profileRaw !== null) break;
    }
    return mergeOpsFooterSettings(globalRaw, profileRaw);
  } catch {
    return { ...DEFAULT_OPS_FOOTER_SETTINGS };
  }
}

/**
 * Reads `pollSeconds` from the terminal machine's `anthropic-usage/settings.json` (global and
 * Pi profile override), treated as untrusted input. Returns null when absent or unreadable.
 */
export async function readClaudeUsagePollSeconds({ machine = null } = {}) {
  try {
    const globalRaw = await readHomeFile(GLOBAL_ANTHROPIC_USAGE_REL, machine);
    let profileRaw = null;
    for (const rel of PROFILE_ANTHROPIC_USAGE_RELS) {
      profileRaw = await readHomeFile(rel, machine);
      if (profileRaw !== null) break;
    }
    return mergeAnthropicUsagePollSeconds(globalRaw, profileRaw);
  } catch {
    return null;
  }
}

/**
 * Reads Git branch, dirty/ahead/behind counters, and worktree count for `cwd` on `machine`.
 * Uses `--no-optional-locks` so it never contends with Git index locks. Returns `{ isRepo: false }`
 * if unreadable, timed out, or not a Git working tree.
 */
export async function readGitInfo({ cwd = null, machine = null } = {}) {
  if (typeof cwd !== "string" || !cwd.trim()) return { isRepo: false };
  const opts = machine
    ? { cwd, on: machine, timeout: GIT_TIMEOUT_MS }
    : { cwd, timeout: GIT_TIMEOUT_MS };
  try {
    const status = await exec("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch"], opts);
    if (!status || status.code !== 0) return { isRepo: false };
    const info = parseGitPorcelainV2(status.stdout);
    try {
      const wt = await exec("git", ["worktree", "list", "--porcelain"], opts);
      if (wt && wt.code === 0) {
        info.worktreeCount = parseWorktreeCount(wt.stdout);
      }
    } catch { /* worktree count is optional */ }
    return info;
  } catch {
    return { isRepo: false };
  }
}

/**
 * Reads optional agy session metadata cache (`.cache/claude-pi-footer/agy-session-<id>.json`)
 * when an agy transcript path names a validated conversation ID. Never throws.
 */
export async function readAgySessionMeta({ transcriptPath = null, machine = null } = {}) {
  const id = agyConversationIdFromPath(transcriptPath);
  if (!id) return null;
  const raw = await readHomeFile(`.cache/claude-pi-footer/agy-session-${id}.json`, machine);
  return parseAgySessionMeta(raw);
}

/**
 * Reads the session cache of the Claude Code status line of the kit
 * (`.cache/claude-pi-footer/session-<id>.json`) on the terminal's machine. Only the context window
 * size is used: Claude Code gives it to its status line and writes it to no other file. Never throws.
 */
export async function readClaudeSessionMeta({ transcriptPath = null, machine = null } = {}) {
  const id = claudeSessionIdFromPath(transcriptPath);
  if (!id) return null;
  const raw = await readHomeFile(`.cache/claude-pi-footer/session-${id}.json`, machine);
  const meta = parseAgySessionMeta(raw);
  return meta && meta.contextWindow ? { contextWindow: meta.contextWindow } : null;
}
