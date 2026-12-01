// Shared session reader bridge: runs mods/_lib/chat_read.py via exec() on this machine or as
// program text (`python3 -I -c`) on another machine. Never called while checking() is true.
import { appHome, exec, readTextFile } from "herdr";

const READER_NAME = "chat_read.py";
const READ_TIMEOUT = 10_000;
// The install tool puts the reader in with the other shared modules of _lib.
export const MISSING_READER_LINE =
  "chat_read.py is missing from mods/_lib: install the local mods again (scripts/mods-local install).";

let cachedPath = null;
let cachedSource = null;

function localReaderPath() {
  return `${appHome()}/mods/_lib/${READER_NAME}`;
}

// The text of the reader in mods/_lib of this app home, or null when it is missing or empty.
async function localReader() {
  const text = await readTextFile(localReaderPath());
  return typeof text === "string" && text.trim() ? text : null;
}

async function readerSource() {
  const path = localReaderPath();
  if (cachedSource === null || cachedPath !== path) {
    const text = await localReader();
    if (text === null) throw new Error(MISSING_READER_LINE);
    cachedPath = path;
    cachedSource = text;
  }
  return cachedSource;
}

export async function readTranscript({
  agent = null,
  file = null,
  sessionId = null,
  piPath = null,
  verifyOnly = false,
  claudePath = null,
  createdMs = null,
  terminalName = null,
  cwd = null,
  fgCwd = null,
  address = null,
  pid = null,
  shellPid = null,
  machine = null,
  path = null,
  fileId = null,
  offset = 0,
} = {}) {
  const args = ["--offset", String(Math.max(0, offset || 0))];
  if (typeof agent === "string" && agent) args.push("--agent", agent);
  if (typeof file === "string" && file) args.push("--file", file);
  if (sessionId && agent === "pi") {
    args.push("--pi-id", sessionId);
    if (typeof piPath === "string" && piPath) args.push("--pi-path", piPath);
  }
  if (sessionId && agent === "claude") {
    args.push("--claude-id", sessionId);
    if (typeof claudePath === "string" && claudePath) args.push("--claude-path", claudePath);
  }
  if (agent === "agy" || agent === "claude") {
    if (typeof pid === "number" && Number.isFinite(pid) && pid > 0) args.push("--pid", String(pid));
    if (typeof shellPid === "number" && Number.isFinite(shellPid) && shellPid > 0) {
      args.push("--shell-pid", String(shellPid));
    }
  }
  if (verifyOnly) args.push("--verify-only");
  if (typeof createdMs === "number" && Number.isFinite(createdMs) && createdMs > 0) {
    args.push("--created-ms", String(createdMs));
  }
  if (typeof terminalName === "string" && terminalName) args.push("--name", terminalName);
  if (typeof cwd === "string" && cwd) args.push("--cwd", cwd);
  if (typeof fgCwd === "string" && fgCwd) args.push("--fg-cwd", fgCwd);
  if (typeof address === "string" && address) args.push("--address", address);
  if (typeof path === "string" && path) args.push("--path", path);
  if (typeof fileId === "string" && fileId) args.push("--file-id", fileId);

  try {
    const program = machine ? ["-I", "-c", await readerSource()] : ["-I", localReaderPath()];
    const options = machine ? { timeout: READ_TIMEOUT, on: machine } : { timeout: READ_TIMEOUT };
    const { code, stdout, stderr } = await exec("python3", [...program, ...args], options);
    const raw = String(stdout ?? "").trim();
    if (!raw) {
      // For a missing reader on this machine, python3 names only the path.
      if (!machine && await localReader() === null) return { ok: false, error: MISSING_READER_LINE };
      return { ok: false, error: String(stderr ?? "").trim().split(/\r?\n/)[0] || `reader exited ${code}` };
    }
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || (code !== 0 && data.ok)) {
      return { ok: false, error: "invalid reader response" };
    }
    return data;
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err).split(/\r?\n/)[0] || "failed to read transcript" };
  }
}
