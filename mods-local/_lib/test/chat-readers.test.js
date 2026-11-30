// node --test mods-local/_lib/test/chat-readers.test.js
// The chat readers: the transcript parser (transcript.js) and the session reader (chat_read.py).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseTranscript } from "../transcript.js";

const LIB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const READER_PATH = path.join(LIB_DIR, "chat_read.py");

function runReader(args, env = {}) {
  const out = execFileSync("python3", ["-I", READER_PATH, ...args], {
    encoding: "utf-8",
    env: { ...process.env, ...env },
  });
  return JSON.parse(out.trim());
}

test("Claude Code fixture parses turns, tool sequence, final reply, and peer messages", () => {
  const lines = [
    JSON.stringify({
      type: "user",
      timestamp: "2026-11-25T10:00:00.000Z",
      message: { role: "user", content: "Check the build status and summarize." },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-25T10:00:02.000Z",
      message: {
        id: "msg_1",
        role: "assistant",
        stop_reason: "tool_use",
        content: [
          { type: "thinking", thinking: "Internal reasoning that must not appear." },
          { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "just test" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: "2026-11-25T10:00:07.000Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "all 12 tests passed" },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-25T10:00:10.000Z",
      message: {
        id: "msg_2",
        role: "assistant",
        stop_reason: "end_turn",
        content: [
          { type: "text", text: "The build is green: all 12 tests passed." },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: "2026-11-25T10:01:00.000Z",
      message: {
        role: "user",
        content: '<hc from="t4 reviewer-1">Please re-check the diff.</hc>',
      },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-25T10:01:05.000Z",
      message: {
        id: "msg_3",
        role: "assistant",
        stop_reason: "end_turn",
        content: [
          { type: "text", text: "Diff looks clean." },
        ],
      },
    }),
  ];

  const snap = parseTranscript(lines);
  assert.equal(snap.stats.parseErrors, 0);
  assert.equal(snap.turns.length, 2);

  const [t1, t2] = snap.turns;
  assert.equal(t1.isOwner, true);
  assert.equal(t1.user, "Check the build status and summarize.");
  assert.equal(t1.hcFrom, null);
  assert.equal(t1.steps.length, 2);
  assert.equal(t1.steps[0].kind, "call");
  assert.equal(t1.steps[0].tool, "Bash");
  assert.equal(t1.steps[1].kind, "result");
  assert.equal(t1.steps[1].tool, "Bash");
  assert.equal(t1.steps[1].size, 19);
  assert.equal(t1.reply, "The build is green: all 12 tests passed.");

  assert.equal(t2.isOwner, false);
  assert.equal(t2.hcFrom, "t4 reviewer-1");
  assert.equal(t2.steps.length, 0);
  assert.equal(t2.reply, "Diff looks clean.");
});

test("Pi fixture parses turns, tool sequence, final reply, and peer messages", () => {
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "sess-1",
      timestamp: "2026-11-25T11:00:00.000Z",
      cwd: "/tmp/example",
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-11-25T11:00:01.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "List the open files." }],
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-11-25T11:00:03.000Z",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "thinking", thinking: "Hidden thought." },
          { type: "toolCall", id: "tc_1", name: "read_dir", arguments: { path: "src" } },
        ],
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-11-25T11:00:05.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc_1",
        toolName: "read_dir",
        content: [{ type: "text", text: "a.js\nb.js\n" }],
        isError: false,
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-11-25T11:00:09.000Z",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "text", text: "Found `a.js` and `b.js` in `src`." },
        ],
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-11-25T11:00:20.000Z",
      message: {
        role: "user",
        content: '<hc from="t9 worker-2">Done with step 1.</hc>',
      },
    }),
  ];

  const snap = parseTranscript(lines);
  assert.equal(snap.stats.parseErrors, 0);
  assert.equal(snap.turns.length, 2);

  const [t1, t2] = snap.turns;
  assert.equal(t1.isOwner, true);
  assert.equal(t1.user, "List the open files.");
  assert.equal(t1.hcFrom, null);
  assert.equal(t1.steps.length, 2);
  assert.equal(t1.steps[0].kind, "call");
  assert.equal(t1.steps[0].tool, "read_dir");
  assert.equal(t1.steps[1].kind, "result");
  assert.equal(t1.steps[1].tool, "read_dir");
  assert.equal(t1.steps[1].size, 10);
  assert.equal(t1.reply, "Found `a.js` and `b.js` in `src`.");

  assert.equal(t2.isOwner, false);
  assert.equal(t2.hcFrom, "t9 worker-2");
  assert.equal(t2.reply, null);
});

test("Reader does not guess another session for Claude or Pi", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "chat-pane-test-"));
  try {
    const fakeCwd = path.join(tmpHome, "repo");
    fs.mkdirSync(fakeCwd, { recursive: true });

    // Claude case: two session files in one project folder and no session ID.
    const slug = fakeCwd.replace(/[^A-Za-z0-9-]/g, "-");
    const claudeProj = path.join(tmpHome, ".claude", "projects", slug);
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(path.join(claudeProj, "aaaa-1111.jsonl"), '{"type":"user"}\n');
    fs.writeFileSync(path.join(claudeProj, "bbbb-2222.jsonl"), '{"type":"user"}\n');

    const claudeRes = runReader(
      ["--agent", "claude", "--cwd", fakeCwd],
      { HOME: tmpHome },
    );
    assert.equal(claudeRes.ok, true);
    assert.equal(claudeRes.path, null);

    // Pi case: two candidate session files for the same cwd written after terminal start.
    const piDirName = `--${fakeCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
    const piSessDir = path.join(tmpHome, ".pi", "agent", "sessions", piDirName);
    fs.mkdirSync(piSessDir, { recursive: true });
    const hdr = JSON.stringify({ type: "session", version: 3, cwd: fakeCwd, timestamp: new Date().toISOString() });
    fs.writeFileSync(path.join(piSessDir, "one.jsonl"), `${hdr}\n`);
    fs.writeFileSync(path.join(piSessDir, "two.jsonl"), `${hdr}\n`);

    const piRes = runReader(
      ["--agent", "pi", "--address", "t9", "--cwd", fakeCwd, "--created-ms", String(Date.now() - 60_000)],
      { HOME: tmpHome, XDG_STATE_HOME: path.join(tmpHome, "state") },
    );
    assert.equal(piRes.ok, true);
    assert.equal(piRes.path, null);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("the reader finds <sessionId>.jsonl under CLAUDE_CONFIG_DIR and refuses an unrelated file", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chat-pane-claude-id-"));
  try {
    const id = "0d5c4e6a-2f1b-4c9e-9a57-3b2f8e1c7d40";
    const config = path.join(tmp, "claude-config");
    const session = (root, name, sid) => {
      const dir = path.join(root, "projects", "-work");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, name);
      fs.writeFileSync(file, `${JSON.stringify({ type: "mode", sessionId: sid })}\n`);
      return file;
    };
    const mine = session(config, `${id}.jsonl`, id);
    session(config, "11111111-2222-4333-8444-555555555555.jsonl", "11111111-2222-4333-8444-555555555555");
    const env = { HOME: tmp, CLAUDE_CONFIG_DIR: config };
    const found = runReader(["--agent", "claude", "--claude-id", id], env);
    assert.equal(found.ok, true);
    assert.equal(found.path, fs.realpathSync(mine));

    // A file of that name that names another session, here or in ~/.claude, is not this session.
    fs.writeFileSync(mine, `${JSON.stringify({ type: "mode", sessionId: "another" })}\n`);
    session(path.join(tmp, ".claude"), `${id}.jsonl`, "another");
    assert.equal(runReader(["--agent", "claude", "--claude-id", id], env).path, null);
    // A reported path of another shape is no candidate, even when its first record names the session.
    const odd = path.join(tmp, "notes.jsonl");
    fs.writeFileSync(odd, `${JSON.stringify({ type: "mode", sessionId: id })}\n`);
    assert.equal(runReader(["--agent", "claude", "--claude-id", id, "--claude-path", odd], env).path, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("A record longer than the chunk limit gives no fragment", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-pane-long-"));
  try {
    const file = path.join(tmpDir, "session.jsonl");
    const first = JSON.stringify({ type: "user", message: { role: "user", content: "first" } });
    const huge = JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(6000) } });
    const last = JSON.stringify({ type: "user", message: { role: "user", content: "last" } });
    fs.writeFileSync(file, `${first}\n${huge}\n${last}\n`);

    let offset = 0;
    let fileId = null;
    const allLines = [];
    for (let i = 0; i < 10; i += 1) {
      const args = ["--file", file, "--offset", String(offset), "--max-bytes", "4096"];
      if (fileId) args.push("--file-id", fileId);
      const res = runReader(args);
      assert.equal(res.ok, true);
      fileId = res.file_id;
      offset = res.offset;
      allLines.push(...res.lines);
      if (res.eof) break;
    }

    assert.equal(allLines.length, 3);
    const parsed = allLines.map((line) => JSON.parse(line));
    assert.equal(parsed[0].message.content, "first");
    assert.equal(allLines[1].includes("x".repeat(100)), false);
    assert.equal(parsed[2].message.content, "last");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("A Pi session created before terminal start and appended after gives no path", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "chat-pane-pi-older-"));
  try {
    const fakeCwd = path.join(tmpHome, "repo");
    fs.mkdirSync(fakeCwd, { recursive: true });
    const piDirName = `--${fakeCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
    const piSessDir = path.join(tmpHome, ".pi", "agent", "sessions", piDirName);
    fs.mkdirSync(piSessDir, { recursive: true });

    const now = Date.now();
    const olderIso = new Date(now - 120_000).toISOString();
    const terminalCreatedMs = now - 10_000;
    const hdr = JSON.stringify({ type: "session", version: 3, cwd: fakeCwd, timestamp: olderIso });
    const msg = JSON.stringify({
      type: "message",
      timestamp: new Date(now).toISOString(),
      message: { role: "user", content: [{ type: "text", text: "appended later" }] },
    });
    fs.writeFileSync(path.join(piSessDir, "older.jsonl"), `${hdr}\n${msg}\n`);

    const res = runReader(
      ["--agent", "pi", "--address", "t9", "--cwd", fakeCwd, "--created-ms", String(terminalCreatedMs)],
      { HOME: tmpHome, XDG_STATE_HOME: path.join(tmpHome, "state") },
    );
    assert.equal(res.ok, true);
    assert.equal(res.path, null);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
