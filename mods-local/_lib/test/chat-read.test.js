// node --test mods-local/_lib/test/chat-read.test.js
// Tests the shared readTranscript bridge moved from chat-pane/host.js to _lib/chat-read.js,
// using the same registerHooks("herdr") test double as chat-pane/test/launch.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const LIB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const READER_FILE = path.join(LIB_DIR, "chat_read.py");
const READER_SOURCE = fs.readFileSync(READER_FILE, "utf-8");

const host = {
  calls: [],
  home: "/app-home",
  files: {},
  execFn: null,
};
globalThis.__libChatReadHost = host;

test("readTranscript runs chat_read.py as program text on another machine, passes claude pids, and refuses a missing reader", async (t) => {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "herdr" && context.parentURL && context.parentURL.includes("/_lib/chat-read.js")) {
        return { url: "stub:lib-chat-read-herdr", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url !== "stub:lib-chat-read-herdr") return nextLoad(url, context);
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const h = globalThis.__libChatReadHost;
          export const appHome = () => h.home;
          export const readTextFile = async (p) => { h.calls.push(["readTextFile", p]); return h.files[p] ?? null; };
          export const exec = async (cmd, args, options) => {
            h.calls.push(["exec", cmd, args, options]);
            if (typeof h.execFn === "function") return h.execFn(cmd, args, options);
            return { code: 0, stdout: "{}", stderr: "" };
          };
        `,
      };
    },
  });
  const { readTranscript } = await import("../chat-read.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lib-chat-read-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const sid = "11111111-2222-4333-8444-555555555555";
  const projDir = path.join(tmp, ".claude", "projects", "-remote-proj");
  fs.mkdirSync(projDir, { recursive: true });
  const sessionFile = path.join(projDir, `${sid}.jsonl`);
  const promptLine = JSON.stringify({
    type: "user",
    sessionId: sid,
    timestamp: "2026-11-29T12:00:00Z",
    message: { role: "user", content: "Remote prompt check" },
  });
  fs.writeFileSync(sessionFile, `${promptLine}\n`);

  const readerAt = path.join(tmp, "app-home", "mods", "_lib", "chat_read.py");
  host.home = path.join(tmp, "app-home");
  host.files = { [readerAt]: READER_SOURCE };
  host.calls = [];
  host.execFn = (cmd, args) => {
    const stdout = execFileSync(cmd, args, {
      encoding: "utf-8",
      env: { ...process.env, HOME: tmp },
    });
    return { code: 0, stdout, stderr: "" };
  };

  // Remote Claude Code read: runs on the other machine and returns the lines of the real reader.
  const remoteRes = await readTranscript({
    agent: "claude",
    sessionId: sid,
    claudePath: sessionFile,
    address: "t7",
    machine: "otherbox",
    offset: 0,
  });
  assert.equal(remoteRes.ok, true);
  assert.deepEqual(remoteRes.lines, [promptLine]);

  const remoteExec = host.calls.find((c) => c[0] === "exec");
  assert.equal(remoteExec[3]?.on, "otherbox");

  // Remote claude read passes --pid and --shell-pid alongside { on: machine }.
  host.calls = [];
  host.execFn = () => ({
    code: 0,
    stdout: JSON.stringify({ ok: true, path: null, reason: "no_claude_session", lines: [], eof: true }),
    stderr: "",
  });
  const claudePidRes = await readTranscript({
    agent: "claude",
    pid: 4242,
    shellPid: 4200,
    address: "t9",
    machine: "otherbox",
  });
  assert.equal(claudePidRes.ok, true);
  const claudePidExec = host.calls.find((c) => c[0] === "exec");
  assert.equal(claudePidExec[2][claudePidExec[2].indexOf("--pid") + 1], "4242");
  assert.equal(claudePidExec[2][claudePidExec[2].indexOf("--shell-pid") + 1], "4200");

  // Missing local chat_read.py: both remote and local reads fail cleanly instead of crashing.
  host.home = path.join(tmp, "missing-home");
  host.files = {};
  host.calls = [];
  host.execFn = () => ({ code: 2, stdout: "", stderr: "can't open file" });
  const missingRemote = await readTranscript({ agent: "claude", machine: "otherbox" });
  assert.equal(missingRemote.ok, false);
  const missingLocal = await readTranscript({ agent: "claude", machine: null });
  assert.equal(missingLocal.ok, false);
});
