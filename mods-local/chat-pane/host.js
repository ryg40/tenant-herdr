// Host bridge for chat-pane: re-exports the shared reader bridge (mods/_lib/chat-read.js),
// sends messages via hc(), and runs the window commands of a draft chat's first Send.
// Never called while checking() is true.
import { appHome, exec, hc, readTextFile, runResult, window } from "herdr";
import * as host from "herdr";
import { readCardRequest, sendCardAnswer } from "./pi-card.js";
import { randomUUID } from "crypto";
import { sendMessage } from "../_lib/send.js";
import { PI_PROFILE_READER_SCRIPT, isRelativePathCommand, parsePiProfile } from "./draft-options.js";

export { readTranscript } from "../_lib/chat-read.js";

export const cardRequest = (target, item) => readCardRequest(host, target, item);
export const answerCard = (args) => sendCardAnswer(host, args);

/** `hc send` with the conditions of send.js; the core types only while they all still hold. */
export function sendToTerminal(address, text, condition) {
  return sendMessage({ address, text, condition, hcFn: (args) => hc(args) });
}

/** Run `hc` directly (used by guarded key answers in ../_lib/question-keys.js). */
export function runHc(args) {
  return hc(args);
}

function absolute(path) {
  return window()?.platform === "windows" ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path) : path.startsWith("/");
}

// The window runs the command and gives its reply, the one `herdr-app do` prints. An error reply
// is thrown with the reply (error.reply): startup.js tells a no-spawn error of tab.new by it.
export async function appCommand(command, args) {
  const reply = await runResult(command, args);
  if (!reply || typeof reply !== "object" || reply.error) {
    const error = new Error(reply?.error || `No confirmed ${command} reply. Check the tab before starting again.`);
    if (reply && typeof reply === "object" && typeof reply.error === "string") error.reply = reply;
    throw error;
  }
  return reply;
}

/**
 * A fresh session ID for the agent of a first Send, and the path of the file that reports the
 * live session (its ID and file) in a desktop-chat record, on the machine of the space: for Pi
 * the extension pi-session.js, for Claude Code (with `hook`) the hook claude-session.py. It throws
 * when that file is not in the installed chat-pane there: the chat then starts nothing.
 */
export async function prepareSession(machine, kind, { hook = false } = {}) {
  const id = randomUUID();
  const name = kind === "pi" ? "pi-session.js" : kind === "claude" && hook ? "claude-session.py" : null;
  if (!name) return { id };
  const path = await installedFile(machine, name);
  return kind === "pi" ? { id, extension: path } : { id, hook: path };
}

// The absolute path of `name` in the installed chat-pane of `machine` (null: this one).
async function installedFile(machine, name) {
  if (!machine) {
    // The agent starts in another folder: the path must not depend on the folder.
    const home = appHome();
    const path = `${home}/mods/chat-pane/${name}`;
    if (!absolute(home)) throw new Error("Desktop Chat requires an absolute app home.");
    if (await readTextFile(path) === null) throw new Error(`Install chat-pane first: ${path} is missing.`);
    return path;
  }
  // Only the other machine knows where its Herdr home is.
  const script = `import os, sys, json
from pathlib import Path
home = Path(os.environ.get('HERDR_APP_HOME') or Path(os.environ.get('XDG_CONFIG_HOME') or Path.home()/'.config')/'herdr-app')
p = home/'mods'/'chat-pane'/sys.argv[1]
if not p.is_absolute() or not p.is_file(): sys.exit('Install chat-pane on the machine of this space first: ' + str(p) + ' is missing.')
print(json.dumps(str(p)))`;
  const res = await exec("python3", ["-I", "-c", script, name], { on: machine });
  if (res.code !== 0) throw new Error(res.stderr.trim() || "Cannot prepare the chat session.");
  const path = JSON.parse(res.stdout);
  if (typeof path !== "string") throw new Error("Cannot prepare the chat session.");
  return path;
}

/**
 * Reads the Pi profile's enabled models and defaults on `machine` (null: this machine) without
 * writing files or running any launcher. Returns empty defaults on any failure so the draft still
 * offers Default and starts normally.
 */
export async function readPiProfile(machine, run) {
  const cmd = Array.isArray(run) && typeof run[0] === "string" ? run[0] : "";
  if (isRelativePathCommand(cmd)) return parsePiProfile(null);
  try {
    const res = await exec("python3", ["-I", "-c", PI_PROFILE_READER_SCRIPT, cmd], { on: machine ?? null, timeout: 5000 });
    if (!res || res.code !== 0) return parsePiProfile(null);
    return parsePiProfile(res.stdout);
  } catch {
    return parsePiProfile(null);
  }
}
