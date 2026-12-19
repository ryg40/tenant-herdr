// The module "herdr" for the files of _lib that run outside the app: the functions that
// _lib/chat-read.js imports, with the behavior of the app (src/mods.rs, src/mod_files.rs). An
// import of any other name of the app fails when the file loads.
import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import module from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeError } from "./output.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXEC_LIMIT = 30_000;
const EXEC_MAX = 600_000;
const EXEC_OUTPUT = 8 * 1024 * 1024;
// The JSON wrapper of `hc exec --json` base64-encodes stdout and stderr (4/3 expansion).
const REMOTE_OUTPUT = 12 * 1024 * 1024;
const REMOTE_GRACE_MS = 5_000;
const TEXT_LIMIT = 1024 * 1024;
// The programs that run now, each with a promise that settles when it has ended.
const children = new Map();

/**
 * The environment for `hc` so it never starts a core on its own (hc.mjs).
 */
export function hcEnv() {
  // A folder can be made there when it is not the null device, as on Windows.
  if (!statSync("/dev/null", { throwIfNoEntry: false })?.isCharacterDevice()) {
    throw new BridgeError("unsupported", "The chat bridge cannot keep hc from starting a core on this system.");
  }
  return { ...process.env, XDG_STATE_HOME: "/dev/null" };
}

/** From here on, `import ... from "herdr"` gives this file. Call it before an import of _lib. */
export function supplyHost() {
  if (typeof module.registerHooks !== "function") {
    throw new BridgeError("old_node", `The chat bridge needs Node 22.15 or later. This is Node ${process.versions.node}.`);
  }
  module.registerHooks({
    resolve: (specifier, context, next) =>
      specifier === "herdr" ? { url: import.meta.url, shortCircuit: true } : next(specifier, context),
  });
}

function realPath(file) {
  try {
    return realpathSync(file);
  } catch {
    return null;
  }
}

/**
 * The Herdr home that the bridge runs from. chat-read.js takes the reader from its mods/_lib, so it
 * counts only when that is the folder that the JavaScript comes from. The place of the program
 * wins (as it was started: a link keeps its place), then HERDR_APP_HOME.
 */
export function appHome() {
  const lib = realPath(path.join(HERE, "../../_lib"));
  const started = process.argv[1] ? path.resolve(path.dirname(process.argv[1]), "../../..") : null;
  for (const home of [started, path.resolve(HERE, "../../.."), process.env.HERDR_APP_HOME]) {
    if (home && lib && realPath(path.join(home, "mods/_lib")) === lib) return home;
  }
  throw new Error("The chat bridge runs only from <Herdr home>/mods/chat-pane/bridge: install the local mods.");
}

function execTimeout(value) {
  if (value === undefined || value === null) return EXEC_LIMIT;
  if (Number.isFinite(value) && value > 0) return Math.min(value, EXEC_MAX);
  throw new Error("timeout must be a positive number of milliseconds");
}

// The first `maxBytes` of a stream, as in the app: the rest is read and dropped. `cut()` is true when
// bytes were dropped.
function collect(stream, maxBytes = EXEC_OUTPUT) {
  const chunks = [];
  let room = maxBytes;
  stream.on("data", (chunk) => {
    if (room <= 0) {
      room -= chunk.length;
      return;
    }
    chunks.push(chunk.subarray(0, room));
    room -= chunk.length;
  });
  const text = () => Buffer.concat(chunks).toString("utf8");
  text.cut = () => room < 0;
  return text;
}

/**
 * Settles when `child` has ended (then Node has reaped it), or when it never started. Only `exit`
 * counts: an `error` of a started child (as ABORT_ERR when its signal aborts) comes before it has
 * ended. The caller bounds the wait: it ends the child with SIGKILL.
 */
export function ended(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", resolve));
}

function stopProgram(child) {
  child.kill("SIGKILL");
  // A program that it started can hold the pipes open.
  child.stdin?.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
}

function runLocal(command, args, { cwd = null, limit, env = null, maxBytes = EXEC_OUTPUT, input = null }) {
  return new Promise((resolve, reject) => {
    const hasInput = input !== null && input !== undefined;
    const child = spawn(command, args, {
      cwd: cwd ?? homedir(), env: env ?? process.env, stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
    });
    children.set(child, ended(child));
    const stdout = collect(child.stdout, maxBytes);
    const stderr = collect(child.stderr, maxBytes);
    const timer = setTimeout(() => {
      stopProgram(child);
      reject(new Error(`${command} took longer than ${limit / 1000} s and was stopped`));
    }, limit);
    child.on("error", (error) => {
      children.delete(child);
      clearTimeout(timer);
      const err = new Error(`cannot run ${command}: ${error.message}`);
      err.notStarted = true;
      reject(err);
    });
    child.on("close", (code) => {
      children.delete(child);
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: stdout(), stderr: stderr(), stdoutCut: stdout.cut() });
    });
    if (hasInput) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

function parseJsonObject(text) {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function runRemote(machine, command, args, { cwd = null, limit, input = null }) {
  const hasInput = input !== null && input !== undefined;
  const hcArgs = ["exec"];
  if (hasInput) hcArgs.push("-i");
  hcArgs.push("--json", "--on", machine, "--timeout", String(limit / 1000));
  if (cwd) hcArgs.push("--cwd", cwd);
  hcArgs.push("--", command, ...args);
  const env = hcEnv();
  delete env.HC_TERMINAL_ID;
  // Let the remote timeout end the program and deliver its result before the local wrapper expires.
  const res = await runLocal("hc", hcArgs, { limit: limit + REMOTE_GRACE_MS, env, maxBytes: REMOTE_OUTPUT, input });
  const data = parseJsonObject(res.stdout.trim()) ?? parseJsonObject(res.stderr.trim());
  if (!data) throw new Error(`hc exec: ${res.stderr.trim() || `exited ${res.code}`}`);
  if (data.error) {
    const message = typeof data.error === "object" ? data.error.message : String(data.error);
    throw new Error(message || "hc exec failed");
  }
  if (data.timed_out === true) {
    throw new Error(`${command} took longer than ${limit / 1000} s on ${machine} and was stopped`);
  }
  const decode = (raw) => (typeof raw === "string" ? Buffer.from(raw, "base64") : Buffer.alloc(0));
  const outBuf = decode(data.stdout);
  const errBuf = decode(data.stderr);
  return {
    code: typeof data.code === "number" ? data.code : -1,
    stdout: outBuf.subarray(0, EXEC_OUTPUT).toString("utf8"),
    stderr: errBuf.subarray(0, EXEC_OUTPUT).toString("utf8"),
    stdoutCut: outBuf.length > EXEC_OUTPUT,
  };
}

/**
 * Runs a program on this machine, or on another machine through `hc exec --on <machine>`:
 * { code, stdout, stderr, stdoutCut }. Rejects on a timeout and when it cannot start.
 * `env`: the environment of the program (only the bridge sets it for local runs), else that of the bridge.
 */
export async function exec(command, args = [], { cwd = null, on = null, timeout = null, env = null, input = null } = {}) {
  const limit = execTimeout(timeout);
  if (typeof on === "string" && on) return runRemote(on, command, args, { cwd, limit, input });
  if (on) throw new Error("The chat bridge runs on another machine only with a machine name.");
  return runLocal(command, args, { cwd, limit, env, input });
}

/** Ends each program that exec() runs now. Settles when each one has ended. */
export function stopPrograms() {
  const ends = [...children.values()];
  children.forEach((_, child) => stopProgram(child));
  return Promise.all(ends);
}

/** The UTF-8 text of a file on this machine (up to 1 MiB), or null when it is absent. */
export async function readTextFile(file, { on = null } = {}) {
  if (on) throw new Error("The chat bridge reads no file on another machine.");
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    if (err?.code === "EISDIR" || err?.code === "ENXIO" || err?.code === "EOPNOTSUPP") {
      throw new Error("Not a regular file");
    }
    throw err;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error("Not a regular file");
    if (info.size > TEXT_LIMIT) throw new Error("Text file exceeds 1 MiB");
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(info.size > 0 ? info.size + 1 : 4096, 65_536));
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > TEXT_LIMIT) throw new Error("Text file exceeds 1 MiB");
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
