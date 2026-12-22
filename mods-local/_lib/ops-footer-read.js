// Host bridge for ops-footer data in chat mode: reads ops-footer settings, Git repository facts,
// and optional agy session metadata cache on the terminal's machine (using `{ on: machine }` for
// remote terminals). Never called while checking() is true, and never writes any file.
import { exec, home, readTextFile } from "herdr";
import {
  agyConversationIdFromPath,
  claudeSessionIdFromPath,
  mergeAnthropicUsagePollSeconds,
  mergeOpsFooterSettings,
  parseAgySessionMeta,
  parseGitPorcelainV2,
  parseWorktreeCount,
} from "./ops-footer.js";

const GIT_TIMEOUT_MS = 4_000;
const FOOTER_FILE = "ops-footer/settings.json";
const USAGE_FILE = "anthropic-usage/settings.json";
// The default Pi profile is the first folder of these names, as in tenant-pi (`codex-cache.mjs`) and `quota_read.py`.
const PROFILE_NAMES = ["tenant-pi", "tenant-pi-full", "main"];
// Prints that name, or an empty line when there is none. Only a missing path counts as absent: any other error, also
// of a settings file (the host gives null for a remote file that it cannot read), ends the script with exit code 1.
// The first argument is the home folder of this machine; on another machine it is empty and its own home counts.
const PROFILE_SCRIPT = `
import os, stat, sys
home = sys.argv[1] or os.path.expanduser("~")
def mode(path):
    try:
        return os.stat(path).st_mode
    except (FileNotFoundError, NotADirectoryError):
        return 0
folders = [os.path.join(home, ".pi/profiles", name) for name in sys.argv[2:]]
profile = next((folder for folder in folders if stat.S_ISDIR(mode(folder))), None)
for folder in filter(None, (os.path.join(home, ".pi/agent"), profile)):
    for name in ("${FOOTER_FILE}", "${USAGE_FILE}"):
        path = os.path.join(folder, name)
        if stat.S_ISREG(mode(path)):
            with open(path, "rb") as file:
                file.read(1)
print(os.path.basename(profile or ""))
`;

/** The text of a file in the home folder of the machine, or null when it is absent. Throws when the host reports an error. */
async function homeText(relPath, machine) {
  // Remote readTextFile executes in the remote user's home directory (src/mods.rs).
  const text = await (machine ? readTextFile(relPath, { on: machine }) : readTextFile(`${home()}/${relPath}`));
  return typeof text === "string" ? text : null;
}

async function readHomeFile(relPath, machine = null) {
  try {
    return await homeText(relPath, machine);
  } catch {
    return null;
  }
}

/** The name of the default Pi profile, or null when there is none. Throws when it or a settings file cannot be read. */
async function defaultProfile(machine) {
  const args = ["-I", "-c", PROFILE_SCRIPT, machine ? "" : home(), ...PROFILE_NAMES];
  const result = await exec("python3", args, machine ? { on: machine } : {});
  const name = result?.code === 0 ? String(result.stdout).trim() : undefined;
  if (name === "") return null;
  if (!PROFILE_NAMES.includes(name)) throw new Error("Could not find the Pi profile");
  return name;
}

/**
 * Reads the footer settings from the terminal's machine: `settings` of ops-footer (`maximumRows`,
 * `antigravityUsage`) and `claudePollSeconds` of anthropic-usage (null when no file sets it). A file of the
 * default Pi profile overrides the global one. The files are untrusted input: an absent or damaged file counts
 * for nothing. Returns undefined when the profile check or a read fails, so callers keep their last settings.
 */
export async function readFooterSettings({ machine = null } = {}) {
  try {
    const profile = await defaultProfile(machine);
    const both = (relPath) => Promise.all([
      homeText(`.pi/agent/${relPath}`, machine),
      profile && homeText(`.pi/profiles/${profile}/${relPath}`, machine),
    ]);
    const [footer, usage] = await Promise.all([both(FOOTER_FILE), both(USAGE_FILE)]);
    return { settings: mergeOpsFooterSettings(...footer), claudePollSeconds: mergeAnthropicUsagePollSeconds(...usage) };
  } catch {
    return undefined;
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
