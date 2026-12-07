// The `hc` command of herdr-core. The bridge reads the terminals from `hc events`: its first line
// holds each terminal in full, and no read of it changes the core. `hc ls` gives short terminals
// with no records, and `hc get` marks a terminal as seen by its parent (the caller's terminal).
import { spawn } from "node:child_process";
import { addAbortSignal } from "node:stream";
import { ended as childEnded, exec, hcEnv } from "./host.mjs";
import { parseObject, splitLines } from "./lines.mjs";
import { BridgeError } from "./output.mjs";

// The exit codes of `hc` for the error kinds "not_found" and "unavailable".
const NOT_FOUND_EXIT = 3;
const UNAVAILABLE_EXIT = 5;
// The time for the first line. Below the 5 s that servr gives the mode `list`.
export const SNAPSHOT_MS = 4_000;
// The longest answer of `hc connect` that the bridge reads: a core document holds at most 1 MiB.
const ANSWER_BYTES = 4 * 1024 * 1024;

/**
 * Runs `hc` for a command of the stream (`get`, `send`, `interrupt`): { code, stdout, stderr }, as
 * exec() of host.mjs, so the end of the bridge ends it too. It runs as from no terminal: with the
 * HC_TERMINAL_ID of the program that started the bridge, a send would come from that terminal
 * (the core tags the text with its name), and a read would count as seen by it.
 */
export function runHc(args) {
  const env = hcEnv();
  delete env.HC_TERMINAL_ID;
  return exec("hc", args, { env });
}

/**
 * Runs `hc events` and yields each JSON line: the first one is { seq, terminals: [...] }, each later
 * one a notification { method, params }. The child ends when the loop over it ends and when `signal`
 * aborts. Throws when `hc` cannot start, when it ends, and the reason of `signal` when that aborts.
 */
export async function* hcEvents(args = [], { signal } = {}) {
  const child = spawn("hc", ["events", "--json", ...args], {
    env: hcEnv(), stdio: ["ignore", "pipe", "inherit"], signal, killSignal: "SIGKILL",
  });
  const ended = new Promise((resolve) => {
    child.on("error", (error) => resolve({ error }));
    child.on("exit", (code) => resolve({ code }));
  });
  try {
    for await (const line of splitLines(signal ? addAbortSignal(signal, child.stdout) : child.stdout)) {
      const event = parseObject(line);
      if (event) yield event;
      else console.error(`hc events: ${line}`);
    }
    const { error, code } = await ended;
    signal?.throwIfAborted();
    if (error) throw new BridgeError("no_hc", "The command hc (herdr-core) cannot start. It must be on the PATH.");
    if (code === NOT_FOUND_EXIT) throw new BridgeError("no_terminal", "The Herdr core has no such terminal.");
    if (code === UNAVAILABLE_EXIT) throw new BridgeError("no_core", "No Herdr core answers.");
    throw new BridgeError("hc_failed", "The command hc events ended.");
  } catch (error) {
    // The abort also breaks the read of the pipe, with an error of its own.
    signal?.throwIfAborted();
    throw error;
  } finally {
    // It only reads, so it needs no time to end. A program that it started can hold the pipe open.
    child.kill("SIGKILL");
    child.stdout.destroy();
    await childEnded(child);
  }
}

/**
 * One read-only call of the API of the core through `hc connect` (as the app makes it):
 * { answer, ended }. `answer` settles with the `result` as soon as the answer is read, or null when
 * the core gives an error, an answer of another shape, or no answer; it rejects with the reason of
 * `signal` when that aborts. The child ends with the answer, and `ended` settles when it has ended.
 */
export function hcCall(method, params, { signal } = {}) {
  const env = hcEnv();
  delete env.HC_TERMINAL_ID;
  const child = spawn("hc", ["connect"], { env, stdio: ["pipe", "pipe", "ignore"], signal, killSignal: "SIGKILL" });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
  const answer = (async () => {
    try {
      const stdout = signal ? addAbortSignal(signal, child.stdout) : child.stdout;
      for await (const line of splitLines(stdout, ANSWER_BYTES)) {
        const reply = parseObject(line);
        // Only the answer to this call: any other line ends the call with no result.
        if (reply?.jsonrpc !== "2.0" || reply.id !== 1) return null;
        return reply.result ?? null;
      }
      return null;
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      child.kill("SIGKILL");
      child.stdin.destroy();
      child.stdout.destroy();
    }
  })();
  const ended = answer.then(() => {}, () => {}).then(() => childEnded(child));
  return { answer, ended };
}

export const hcTimeout = () => new BridgeError("hc_timeout", "The command hc gave no terminals in time.");

/** Each terminal that the core knows now, in the shape of `hc`: on this machine and on connected
 *  ones. When `stop` aborts, it rejects with its reason. */
export async function allTerminals({ signal: stop } = {}) {
  const late = AbortSignal.timeout(SNAPSHOT_MS);
  const signal = stop ? AbortSignal.any([late, stop]) : late;
  try {
    for await (const { terminals } of hcEvents([], { signal })) {
      if (Array.isArray(terminals)) return terminals;
    }
  } catch (error) {
    if (error !== signal.reason) throw error;
    if (stop?.aborted) throw stop.reason;
    throw hcTimeout();
  }
}
