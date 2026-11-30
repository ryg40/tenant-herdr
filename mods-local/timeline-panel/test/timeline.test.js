// node --test mods-local/timeline-panel/test/timeline.test.js
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { parseTranscript } from "../../_lib/transcript.js";
import {
  TimelineSession,
  promptPreview,
  promptTurns,
  resolveTimelineTarget,
} from "../timeline-helpers.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const LIB_DIR = path.resolve(TEST_DIR, "..", "..", "_lib");
const READER_FILE = path.join(LIB_DIR, "chat_read.py");
const READER_SOURCE = fs.readFileSync(READER_FILE, "utf-8");

// Same registerHooks("herdr") test double used by chat-pane/test/launch.test.js so readTranscript
// can be exercised locally and as remote program text (`-I -c` with `{ on: machine }`).
const host = {
  calls: [],
  home: "/app-home",
  files: {},
  execFn: null,
};
globalThis.__timelineReadHost = host;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr" && context.parentURL && context.parentURL.includes("/_lib/chat-read.js")) {
      return { url: "stub:timeline-chat-read-herdr", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url !== "stub:timeline-chat-read-herdr") return nextLoad(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: `
        const h = globalThis.__timelineReadHost;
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

const { readTranscript } = await import("../../_lib/chat-read.js");

test("rows of one session keep owner and agent senders, replies, changed files, and command counts on their own prompt", () => {
  // 1. Claude Code: owner prompt + pasted <hc from=...> agent prompt, each with its own edits, commands, tokens, and reply.
  const claudeLines = [
    JSON.stringify({
      type: "user",
      timestamp: "2026-11-29T10:00:00.000Z",
      message: { role: "user", content: "Update alpha and run tests" },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-29T10:00:02.000Z",
      message: {
        id: "msg_c1",
        role: "assistant",
        stop_reason: "tool_use",
        usage: { input_tokens: 100, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500, output_tokens: 120 },
        content: [
          { type: "tool_use", id: "tu_1", name: "Edit", input: { file_path: "/repo/src/alpha.js" } },
          { type: "tool_use", id: "tu_2", name: "Write", input: { file_path: "/repo/src/beta.js" } },
          { type: "tool_use", id: "tu_3", name: "Bash", input: { command: "git status -sb" } },
          { type: "tool_use", id: "tu_4", name: "Bash", input: { command: "npm test" } },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-29T10:00:08.000Z",
      message: {
        id: "msg_c2",
        role: "assistant",
        stop_reason: "end_turn",
        usage: { input_tokens: 200, cache_read_input_tokens: 4500, cache_creation_input_tokens: 300, output_tokens: 80 },
        content: [{ type: "text", text: "Alpha and beta updated; tests pass." }],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: "2026-11-29T10:01:00.000Z",
      message: {
        role: "user",
        content: '<pasted_content id="n1">\n<hc from="t1v1 coordinator">Fix gamma and verify syntax</hc>\n</pasted_content id="n1">',
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-29T10:01:03.000Z",
      message: {
        id: "msg_c3",
        role: "assistant",
        stop_reason: "tool_use",
        usage: { input_tokens: 150, cache_read_input_tokens: 5000, cache_creation_input_tokens: 250, output_tokens: 45 },
        content: [
          { type: "tool_use", id: "tu_5", name: "Edit", input: { file_path: "/repo/src/gamma.js" } },
          { type: "tool_use", id: "tu_6", name: "Bash", input: { command: "node --check /repo/src/gamma.js" } },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-29T10:01:06.000Z",
      message: {
        id: "msg_c4",
        role: "assistant",
        stop_reason: "end_turn",
        usage: { input_tokens: 100, cache_read_input_tokens: 5200, cache_creation_input_tokens: 0, output_tokens: 35 },
        content: [{ type: "text", text: "Gamma fixed and verified." }],
      },
    }),
  ];

  const claudeSnap = parseTranscript(claudeLines);
  const claudeRows = promptTurns(claudeSnap.turns);
  assert.equal(claudeRows.length, 2);
  // Newest first: row 0 is #2 (agent), row 1 is #1 (owner).
  const [cAgentRow, cOwnerRow] = claudeRows;

  const cOwnerPreview = promptPreview(cOwnerRow.turn);
  const cAgentPreview = promptPreview(cAgentRow.turn);
  assert.equal(cOwnerPreview.sender, null);
  assert.equal(cAgentPreview.sender, "t1v1 coordinator");

  assert.equal(cOwnerRow.turn.reply, "Alpha and beta updated; tests pass.");
  assert.deepEqual(cOwnerRow.turn.changedFiles, ["/repo/src/alpha.js", "/repo/src/beta.js"]);
  assert.equal(cOwnerRow.turn.commands.length, 2);
  assert.equal(cOwnerRow.turn.outputTokens, 200);

  assert.equal(cAgentRow.turn.reply, "Gamma fixed and verified.");
  assert.deepEqual(cAgentRow.turn.changedFiles, ["/repo/src/gamma.js"]);
  assert.equal(cAgentRow.turn.commands.length, 1);
  assert.equal(cAgentRow.turn.outputTokens, 80);

  // 2. Pi: owner prompt + unfolded multi-note agent prompt (hcNote is null, hcFrom carries sender).
  const piLines = [
    JSON.stringify({ type: "session", version: 3, id: "pi-1", timestamp: "2026-11-29T11:00:00.000Z" }),
    JSON.stringify({
      type: "message",
      id: "m1",
      timestamp: "2026-11-29T11:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "Edit pi target" }] },
    }),
    JSON.stringify({
      type: "message",
      id: "m2",
      timestamp: "2026-11-29T11:00:02.000Z",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "p1", name: "edit", arguments: { path: "/repo/pi.js" } },
          { type: "toolCall", id: "p2", name: "bash", arguments: { command: "echo pi" } },
        ],
      },
    }),
    JSON.stringify({
      type: "message",
      id: "m3",
      timestamp: "2026-11-29T11:00:04.000Z",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Pi edit complete." }] },
    }),
    JSON.stringify({
      type: "message",
      id: "m4",
      timestamp: "2026-11-29T11:00:10.000Z",
      message: { role: "user", content: '<hc from="t4 reviewer">First</hc><hc from="t5 scout">Second</hc>' },
    }),
    JSON.stringify({
      type: "message",
      id: "m5",
      timestamp: "2026-11-29T11:00:12.000Z",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Noted both." }] },
    }),
  ];
  const piRows = promptTurns(parseTranscript(piLines).turns);
  assert.equal(piRows.length, 2);
  assert.equal(promptPreview(piRows[1].turn).sender, null);
  assert.deepEqual(piRows[1].turn.changedFiles, ["/repo/pi.js"]);
  assert.equal(piRows[1].turn.commands.length, 1);
  assert.equal(piRows[1].turn.reply, "Pi edit complete.");

  assert.equal(promptPreview(piRows[0].turn).sender, "t4 reviewer");
  assert.ok(promptPreview(piRows[0].turn).fullText.includes("Second"));
  assert.deepEqual(piRows[0].turn.changedFiles, []);
  assert.equal(piRows[0].turn.commands.length, 0);
  assert.equal(piRows[0].turn.reply, "Noted both.");
});

test("after a change of the session file (/resume, fork, or new session in the terminal), the panel shows no row of the old session", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "timeline-switch-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const writeClaude = (sid, prompt, reply) => {
    const dir = path.join(tmp, ".claude", "projects", "-proj");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(file, [
      JSON.stringify({ type: "user", sessionId: sid, timestamp: "2026-11-29T12:00:00Z", message: { role: "user", content: prompt } }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        timestamp: "2026-11-29T12:00:05Z",
        message: { id: `m_${sid}`, role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: reply }] },
      }),
    ].join("\n") + "\n");
    return file;
  };

  const sidA = "aaaaaaaa-1111-4222-8333-000000000001";
  const sidB = "bbbbbbbb-1111-4222-8333-000000000002";
  const fileA = writeClaude(sidA, "Old remote session A prompt", "Reply A");
  const fileB = writeClaude(sidB, "New remote session B prompt", "Reply B");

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

  const session = new TimelineSession();
  const makeRemoteClaude = (sid, file) => resolveTimelineTarget({
    focused: { terminal: "otherbox/t7" },
    terminals: [{
      address: "otherbox/t7",
      state: "live",
      pid: 1000,
      created_ms: 1700000000000,
      status: "done",
      report: { app: "claude-code", state: "done" },
      foreground: { name: "claude", argv: ["claude"], pid: 1010 },
      records: { "desktop-chat": { app: "claude-code", title: sid, msg: file } },
    }],
    lastAddress: session.lastAddress,
  });

  // 1. Remote terminal read of session A via readTranscript (`-I -c` with `{ on: "otherbox" }`).
  const targetA = makeRemoteClaude(sidA, fileA);
  assert.equal(targetA.machine, "otherbox");
  assert.equal(targetA.bare, "t7");
  await session.pollTarget(targetA, readTranscript);
  assert.deepEqual(session.rows().map((r) => promptPreview(r.turn).firstLine), ["Old remote session A prompt"]);

  // 2. New session in the same terminal (sessionId in desktop-chat record switches to B).
  const targetB = makeRemoteClaude(sidB, fileB);
  await session.pollTarget(targetB, readTranscript);
  assert.deepEqual(session.rows().map((r) => promptPreview(r.turn).firstLine), ["New remote session B prompt"]);

  // 3. agy session in one terminal: /fork (no transcript yet -> clears old rows), then fork writes,
  //    then /resume switches the transcript file while target.key stays identical.
  const writeAgy = (name, prompt, reply) => {
    const file = path.join(tmp, `${name}.jsonl`);
    fs.writeFileSync(file, [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-11-29T12:10:00Z", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-29T12:10:02Z", model: "gemini-3.8-flash-low", output_tokens: 5, content: reply }),
    ].join("\n") + "\n");
    return file;
  };
  const agyParent = writeAgy("agy-parent", "Parent agy prompt", "Parent reply");
  const agyFork = writeAgy("agy-fork", "Fork agy prompt", "Fork reply");
  const agyResumed = writeAgy("agy-resumed", "Resumed agy prompt", "Resumed reply");

  const agyTarget = resolveTimelineTarget({
    focused: { terminal: "t2" },
    terminals: [{
      address: "t2",
      state: "live",
      pid: 2000,
      created_ms: 1700000001000,
      status: "idle",
      foreground: { name: "agy", argv: ["agy"], pid: 2050 },
    }],
    lastAddress: session.lastAddress,
  });

  // Drive real chat_read.py against whichever file the agy process points to (same target.key!).
  let activeAgyFile = agyParent;
  const agyRead = async (req) => {
    if (activeAgyFile === null) {
      return { ok: true, path: null, reason: "no_agy_transcript", file_id: null, reset: false, offset: 0, size: 0, eof: true, lines: [] };
    }
    const args = ["-I", READER_FILE, "--file", activeAgyFile, "--offset", String(req.offset || 0)];
    if (req.path) args.push("--path", req.path);
    if (req.fileId) args.push("--file-id", req.fileId);
    return JSON.parse(execFileSync("python3", args, { encoding: "utf-8" }).trim());
  };

  await session.pollTarget(agyTarget, agyRead);
  assert.deepEqual(session.rows().map((r) => promptPreview(r.turn).firstLine), ["Parent agy prompt"]);

  // Right after /fork, before a prompt: reader reports no_agy_transcript -> zero rows of parent remain.
  activeAgyFile = null;
  await session.pollTarget(agyTarget, agyRead);
  assert.deepEqual(session.rows(), []);

  // After the first prompt in the fork: shows only the fork's row.
  activeAgyFile = agyFork;
  await session.pollTarget(agyTarget, agyRead);
  assert.deepEqual(session.rows().map((r) => promptPreview(r.turn).firstLine), ["Fork agy prompt"]);

  // After /resume to another conversation in the same agy process: chat_read.py sees path change,
  // resets to offset 0, and the panel shows zero rows from the fork or parent.
  activeAgyFile = agyResumed;
  await session.pollTarget(agyTarget, agyRead);
  assert.deepEqual(session.rows().map((r) => promptPreview(r.turn).firstLine), ["Resumed agy prompt"]);
});

test("a read that started before two session switches adds no row and keeps the offset", async () => {
  const session = new TimelineSession();
  const target = (key) => ({ mode: "file", file: key, key });
  let finish;
  const wait = session.pollTarget(target("A"), () => new Promise((resolve) => { finish = resolve; }));
  session.syncTarget(target("B"));
  session.syncTarget(target("A"));
  const line = JSON.stringify({ type: "user", timestamp: "2026-11-29T12:00:00Z", message: { role: "user", content: "late chunk" } });
  finish({ ok: true, path: "A", offset: 99, eof: true, lines: [line] });
  await wait;
  assert.deepEqual(session.rows(), []);
  assert.equal(session.transcriptOffset, 0);
});
