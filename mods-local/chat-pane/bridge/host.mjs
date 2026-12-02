// The module "herdr" for the files of _lib that run outside the app: the functions that
// _lib/chat-read.js imports, with the behavior of the app (src/mods.rs, src/mod_files.rs). An
// import of any other name of the app fails when the file loads.
import { spawn } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import module from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeError } from "./output.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXEC_LIMIT = 30_000;
const EXEC_MAX = 600_000;
const EXEC_OUTPUT = 8 * 1024 * 1024;
const TEXT_LIMIT = 1024 * 1024;
// The programs that run now.
const children = new Set();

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

// The first 8 MiB of a stream, as in the app: the rest is read and dropped.
function collect(stream) {
  const chunks = [];
  let room = EXEC_OUTPUT;
  stream.on("data", (chunk) => {
    if (room <= 0) return;
    chunks.push(chunk.subarray(0, room));
    room -= chunk.length;
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

function stopProgram(child) {
  child.kill("SIGKILL");
  // A program that it started can hold the pipes open.
  child.stdout.destroy();
  child.stderr.destroy();
}

/**
 * Runs a program on this machine: { code, stdout, stderr }. Rejects on a timeout and when it cannot
 * start. `env`: the environment of the program (only the bridge sets it), else that of the bridge.
 */
export async function exec(command, args = [], { cwd = null, on = null, timeout = null, env = null } = {}) {
  if (on) throw new Error("The chat bridge runs nothing on another machine.");
  const limit = execTimeout(timeout);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: cwd ?? homedir(), env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    const timer = setTimeout(() => {
      stopProgram(child);
      reject(new Error(`${command} took longer than ${limit / 1000} s and was stopped`));
    }, limit);
    child.on("error", (error) => {
      children.delete(child);
      clearTimeout(timer);
      reject(new Error(`cannot run ${command}: ${error.message}`));
    });
    child.on("close", (code) => {
      children.delete(child);
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: stdout(), stderr: stderr() });
    });
  });
}

/** Ends each program that exec() runs now. */
export function stopPrograms() {
  children.forEach(stopProgram);
}

/** The UTF-8 text of a file on this machine (up to 1 MiB), or null when it is absent. */
export async function readTextFile(file, { on = null } = {}) {
  if (on) throw new Error("The chat bridge reads no file on another machine.");
  const info = statSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile()) throw new Error("Not a regular file");
  if (info.size > TEXT_LIMIT) throw new Error("Text file exceeds 1 MiB");
  return readFileSync(file, "utf8");
}
