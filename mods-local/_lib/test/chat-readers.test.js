// node --test mods-local/_lib/test/chat-readers.test.js
// The chat readers: the transcript parser (transcript.js) and the session reader (chat_read.py).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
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

// Spawn a dummy `sleep` process whose argv[0] is `name` (and optionally holds open directory fds).
async function spawnFakeProc(name, { openDirs = [], env = {} } = {}) {
  const redirs = openDirs.map((_, i) => `exec ${i + 3}<"$${i + 2}"`).join("; ");
  const script = `${redirs ? `${redirs}; ` : ""}exec -a "$1" sleep 30`;
  const child = spawn("bash", ["-c", script, "holder", name, ...openDirs], {
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  for (let i = 0; i < 100; i += 1) {
    try {
      const cmdline = fs.readFileSync(`/proc/${child.pid}/cmdline`, "utf-8");
      if (cmdline.startsWith(`${name}\0`)) break;
    } catch {
      // Not exec'd yet or non-Linux.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return child;
}

function procStarttime(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
  const after = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
  return after[19];
}

function writeClaudeSession(root, slug, sid, prompt = "hello") {
  const dir = path.join(root, "projects", slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({
    type: "user",
    sessionId: sid,
    timestamp: "2026-11-30T10:00:00Z",
    message: { role: "user", content: prompt },
  })}\n`);
  return fs.realpathSync(file);
}

function writeClaudePidRecord(root, pid, sid, procStart) {
  const dir = path.join(root, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({
    pid,
    sessionId: sid,
    procStart,
    startedAt: Date.now(),
  }));
}

test("Claude Code fallback binds only to the terminal's Claude process and fails closed on ambiguity or another process", async (t) => {
  if (process.platform !== "linux") return t.skip("process lookup needs Linux /proc");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chat-claude-fb-"));
  const claudeRoot = path.join(tmp, ".claude");
  const customRoot = path.join(tmp, "custom-claude");
  const sid1 = "11111111-1111-4111-8111-111111111111";
  const sid2 = "22222222-2222-4222-8222-222222222222";
  const sid3 = "33333333-3333-4333-8333-333333333333";
  const sid4 = "44444444-4444-4444-8444-444444444444";

  const file1 = writeClaudeSession(claudeRoot, "-repo", sid1, "session one");
  const file2 = writeClaudeSession(claudeRoot, "-repo", sid2, "session two");
  const file3 = writeClaudeSession(customRoot, "-repo", sid3, "session three");
  const file4 = writeClaudeSession(claudeRoot, "-repo", sid4, "session four");

  const uid = process.getuid();
  const tasksDir4 = path.join(tmp, `claude-${uid}`, "-repo", sid4, "tasks");
  const tasksDirExtra = path.join(tmp, `claude-${uid}`, "-repo", sid2, "tasks");
  fs.mkdirSync(tasksDir4, { recursive: true });
  fs.mkdirSync(tasksDirExtra, { recursive: true });

  const claude1 = await spawnFakeProc("claude");
  const claude2 = await spawnFakeProc("claude");
  const claudeCustom = await spawnFakeProc("claude", { env: { CLAUDE_CONFIG_DIR: customRoot } });
  const claudeFdOnly = await spawnFakeProc("claude", { openDirs: [tasksDir4] });
  const claudeTwoFds = await spawnFakeProc("claude", { openDirs: [tasksDir4, tasksDirExtra] });
  const notClaude = await spawnFakeProc("sleep");
  const procs = [claude1, claude2, claudeCustom, claudeFdOnly, claudeTwoFds, notClaude];
  t.after(() => {
    for (const p of procs) {
      try { p.kill(); } catch { /* ignore */ }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  writeClaudePidRecord(claudeRoot, claude1.pid, sid1, procStarttime(claude1.pid));
  writeClaudePidRecord(claudeRoot, claude2.pid, sid2, procStarttime(claude2.pid));
  writeClaudePidRecord(customRoot, claudeCustom.pid, sid3, procStarttime(claudeCustom.pid));
  writeClaudePidRecord(claudeRoot, notClaude.pid, sid1, procStarttime(notClaude.pid));

  const env = { HOME: tmp, CLAUDE_CONFIG_DIR: "" };
  const shellPid = String(process.pid);

  // Two Claude Code processes in the same folder each get only their own file, marked guessed=true.
  const r1 = runReader(["--agent", "claude", "--pid", String(claude1.pid), "--shell-pid", shellPid], env);
  assert.equal(r1.ok, true);
  assert.equal(r1.path, file1);
  assert.equal(r1.guessed, true);

  const r2 = runReader(["--agent", "claude", "--pid", String(claude2.pid), "--shell-pid", shellPid], env);
  assert.equal(r2.ok, true);
  assert.equal(r2.path, file2);
  assert.equal(r2.guessed, true);

  // A Claude Code that a tool of the terminal's session started must not replace that session.
  const sidOuter = "55555555-5555-4555-8555-555555555555";
  const sidChild = "66666666-6666-4666-8666-666666666666";
  const fileOuter = writeClaudeSession(claudeRoot, "-repo", sidOuter, "outer session");
  writeClaudeSession(claudeRoot, "-repo", sidChild, "child session");
  const childPidFile = path.join(tmp, "child.pid");
  const outer = spawn("bash", ["-c",
    `exec -a claude bash -c '(exec -a claude sleep 30) & echo $! > "$1"; wait' holder "$1"`, "holder", childPidFile,
  ], { stdio: "ignore" });
  procs.push(outer);
  let childPid = 0;
  for (let i = 0; i < 100 && !childPid; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    try {
      const pid = Number(fs.readFileSync(childPidFile, "utf-8").trim());
      if (pid > 0 && fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8").startsWith("claude\0")) childPid = pid;
    } catch { /* not ready */ }
  }
  assert.ok(childPid > 0);
  t.after(() => { try { process.kill(childPid); } catch { /* ignore */ } });
  writeClaudePidRecord(claudeRoot, outer.pid, sidOuter, procStarttime(outer.pid));
  writeClaudePidRecord(claudeRoot, childPid, sidChild, procStarttime(childPid));
  const rNested = runReader(["--agent", "claude", "--pid", String(childPid), "--shell-pid", shellPid], env);
  assert.equal(rNested.path, fileOuter);

  // A link in a project folder cannot lead the fallback to a file outside the config roots.
  const sidLink = "77777777-7777-4777-8777-777777777777";
  const outside = path.join(tmp, "outside", "projects", "-x");
  fs.mkdirSync(outside, { recursive: true });
  fs.renameSync(writeClaudeSession(claudeRoot, "-link", sidLink, "outside"), path.join(outside, `${sidLink}.jsonl`));
  fs.symlinkSync(path.join(outside, `${sidLink}.jsonl`), path.join(claudeRoot, "projects", "-link", `${sidLink}.jsonl`));
  const claudeLink = await spawnFakeProc("claude");
  procs.push(claudeLink);
  writeClaudePidRecord(claudeRoot, claudeLink.pid, sidLink, procStarttime(claudeLink.pid));
  const rLink = runReader(["--agent", "claude", "--pid", String(claudeLink.pid), "--shell-pid", shellPid], env);
  assert.equal(rLink.path, null);

  // Process launched with a separate CLAUDE_CONFIG_DIR resolves through its own config root.
  const rCustom = runReader(["--agent", "claude", "--pid", String(claudeCustom.pid), "--shell-pid", shellPid], env);
  assert.equal(rCustom.ok, true);
  assert.equal(rCustom.path, file3);
  assert.equal(rCustom.guessed, true);

  // Open tasks fd fallback works when sessions/<pid>.json is absent, and fails closed with two open task fds.
  const rFd = runReader(["--agent", "claude", "--pid", String(claudeFdOnly.pid), "--shell-pid", shellPid], env);
  assert.equal(rFd.ok, true);
  assert.equal(rFd.path, file4);
  assert.equal(rFd.guessed, true);

  const rTwoFds = runReader(["--agent", "claude", "--pid", String(claudeTwoFds.pid), "--shell-pid", shellPid], env);
  assert.equal(rTwoFds.ok, true);
  assert.equal(rTwoFds.path, null);
  assert.equal(rTwoFds.reason, "ambiguous_claude_session");

  // A process of another terminal (not descending from shell-pid) or a non-Claude process gives no file.
  const otherTerm = runReader(["--agent", "claude", "--pid", String(claude1.pid), "--shell-pid", String(notClaude.pid)], env);
  assert.equal(otherTerm.ok, true);
  assert.equal(otherTerm.path, null);

  const nonClaude = runReader(["--agent", "claude", "--pid", String(notClaude.pid), "--shell-pid", shellPid], env);
  assert.equal(nonClaude.ok, true);
  assert.equal(nonClaude.path, null);

  // Stale PID reuse (wrong procStart in sessions/<pid>.json) gives no file.
  writeClaudePidRecord(claudeRoot, claude2.pid, sid2, "999999999999");
  const stalePid = runReader(["--agent", "claude", "--pid", String(claude2.pid), "--shell-pid", shellPid], env);
  assert.equal(stalePid.ok, true);
  assert.equal(stalePid.path, null);

  // Two distinct transcript files for the same session ID fail closed as ambiguous.
  writeClaudeSession(claudeRoot, "-repo-copy", sid1, "duplicate copy");
  const ambig = runReader(["--agent", "claude", "--pid", String(claude1.pid), "--shell-pid", shellPid], env);
  assert.equal(ambig.ok, true);
  assert.equal(ambig.path, null);
  assert.equal(ambig.reason, "ambiguous_claude_session");

  // Non-Linux systems without /proc fail closed cleanly.
  const darwinOut = execFileSync(
    "python3",
    [
      "-I", "-c",
      `import sys\nsys.platform = "darwin"\n${fs.readFileSync(READER_PATH, "utf-8")}`,
      "--agent", "claude", "--pid", String(claude1.pid), "--shell-pid", shellPid,
    ],
    { encoding: "utf-8", env: { ...process.env, ...env } },
  );
  const darwin = JSON.parse(darwinOut.trim());
  assert.equal(darwin.ok, true);
  assert.equal(darwin.path, null);
  assert.equal(darwin.reason, "claude_fallback_unsupported_system");
});

test("Claude Code terminal with a desktop-chat record wins over the process fallback and stays non-guessed", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chat-claude-rec-"));
  const claudeRoot = path.join(tmp, ".claude");
  const sidProc = "aaaaaaaa-1111-4111-8111-111111111111";
  const sidRec = "bbbbbbbb-2222-4222-8222-222222222222";
  const sidMissing = "cccccccc-3333-4333-8333-333333333333";

  writeClaudeSession(claudeRoot, "-repo", sidProc, "from process");
  const fileRec = writeClaudeSession(claudeRoot, "-repo", sidRec, "from record");

  // On systems without Linux /proc, a PID record alone must not select a transcript.
  const proc = process.platform === "linux" ? await spawnFakeProc("claude") : null;
  const pid = proc?.pid ?? process.pid;
  t.after(() => {
    proc?.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  writeClaudePidRecord(claudeRoot, pid, sidProc, proc ? procStarttime(pid) : undefined);

  const env = { HOME: tmp, CLAUDE_CONFIG_DIR: "" };
  const shellPid = String(process.pid);

  if (!proc) {
    const unsupported = runReader(["--agent", "claude", "--pid", String(pid), "--shell-pid", shellPid], env);
    assert.equal(unsupported.path, null);
    assert.equal(unsupported.reason, "claude_fallback_unsupported_system");
  }

  // Explicit desktop-chat record wins over sessions/<pid>.json and returns guessed=false.
  const withRec = runReader([
    "--agent", "claude",
    "--claude-id", sidRec,
    "--claude-path", fileRec,
    "--pid", String(pid),
    "--shell-pid", shellPid,
  ], env);
  assert.equal(withRec.ok, true);
  assert.equal(withRec.path, fileRec);
  assert.equal(withRec.guessed, false);

  // Missing file for an explicit record does not fall back to another session from the process.
  const missingRec = runReader([
    "--agent", "claude",
    "--claude-id", sidMissing,
    "--pid", String(pid),
    "--shell-pid", shellPid,
  ], env);
  assert.equal(missingRec.ok, true);
  assert.equal(missingRec.path, null);
  assert.equal(missingRec.guessed, false);
});

test("Claude Code fallback recognizes claude3 slot process and rejects unknown claude4 process", async (t) => {
  if (process.platform !== "linux") return t.skip("process lookup needs Linux /proc");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chat-claude3-proc-"));
  const claudeRoot = path.join(tmp, ".claude");
  const sid3 = "33333333-3333-4333-8333-333333333333";
  const sid4 = "44444444-4444-4444-8444-444444444444";
  const file3 = writeClaudeSession(claudeRoot, "-repo", sid3, "slot three");
  writeClaudeSession(claudeRoot, "-repo", sid4, "slot four");

  const proc3 = await spawnFakeProc("claude3");
  const proc4 = await spawnFakeProc("claude4");
  t.after(() => {
    for (const p of [proc3, proc4]) {
      try { p.kill(); } catch { /* ignore */ }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  writeClaudePidRecord(claudeRoot, proc3.pid, sid3, procStarttime(proc3.pid));
  writeClaudePidRecord(claudeRoot, proc4.pid, sid4, procStarttime(proc4.pid));

  const env = { HOME: tmp, CLAUDE_CONFIG_DIR: "" };
  const shellPid = String(process.pid);

  const r3 = runReader(["--agent", "claude", "--pid", String(proc3.pid), "--shell-pid", shellPid], env);
  assert.equal(r3.ok, true);
  assert.equal(r3.path, file3);
  assert.equal(r3.guessed, true);

  const r4 = runReader(["--agent", "claude", "--pid", String(proc4.pid), "--shell-pid", shellPid], env);
  assert.equal(r4.ok, true);
  assert.equal(r4.path, null);
});
