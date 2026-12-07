// node --test mods-local/chat-pane/test/bridge.test.js
// The chat bridge (bridge/main.mjs) as a program: it runs from the installed layout
// (<home>/mods/_lib and <home>/mods/chat-pane) in a scratch folder, with a fake `hc` first on the
// PATH. No real core is asked.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MODS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REPO = path.resolve(MODS, "..");
const SID = "7b8f4a21-3d19-4c6e-8b5a-91d2e3f4a501";
const NEXT_SID = "c0a1f6d2-52b7-4e0f-9c3d-5f6e7a8b9c02";

// The bin folder of the fake `hc` with this shell text, or with no `hc` when it is null.
function layout(t, hcText) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "chat-bridge-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const name of ["_lib", "chat-pane"]) {
    fs.cpSync(path.join(MODS, name), path.join(home, "mods", name), { recursive: true });
  }
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  if (hcText !== null) fs.writeFileSync(path.join(bin, "hc"), `#!/bin/sh\n${hcText}\n`, { mode: 0o755 });
  return { home, bin };
}

function runList({ home, bin }) {
  return spawnSync(process.execPath, [path.join(home, "mods/chat-pane/bridge/main.mjs"), "list"], {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: fs.existsSync(path.join(bin, "hc")) ? `${bin}:/usr/bin:/bin` : bin, HOME: home },
  });
}

// A terminal as `hc events` gives it. `hc events` runs on after its first line.
const terminal = (address, program, more) => ({
  address, state: "live", name: null, title: "", cwd: "/work", created_ms: 1, pid: 10, status: null, records: {},
  foreground: { argv: [`/usr/bin/${program}`], name: program, pid: 11, cwd: "/work" }, ...more,
});
const print = (value) => `cat <<'EOF'\n${JSON.stringify(value)}\nEOF`;
const events = (terminals) => `${print({ channel: null, seq: 1, terminals })}\nexec sleep 30`;
const event = (type, seq, data) => print({ jsonrpc: "2.0", method: "event", params: { type, terminal: "t1", seq, data } });
// Holds the fake `hc` until the test makes the file $HOME/<name>.
const waitFor = (name) => `while [ -d "$HOME" ] && [ ! -e "$HOME/${name}" ]; do sleep 0.05; done`;
const waitForGo = waitFor("go");
const claude = { app: "claude-code", state: "working" };

// The desktop-chat record of a made-up Claude Code session, and its file with these entries.
const record = (sid) => ({
  "desktop-chat": { app: "claude-code", state: "idle", title: sid, msg: `/h/.claude/projects/p/${sid}.jsonl` },
});
function addToSession({ home }, sid, entries) {
  const folder = path.join(home, ".claude/projects/p");
  fs.mkdirSync(folder, { recursive: true });
  const lines = entries.map(([type, content, more]) => JSON.stringify({
    type, sessionId: sid, timestamp: "2026-01-01T10:00:00Z", message: { role: type, content, ...more },
  }));
  fs.appendFileSync(path.join(folder, `${sid}.jsonl`), `${lines.join("\n")}\n`);
}

// The bridge in the mode `stream`. `until(test)` gives the first line that passes the test. The
// cleanup ends what is left of its process group: the bridge, its fake `hc` and the session reader.
function runStream(t, { home, bin }, address = "t1", extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(home, "mods/chat-pane/bridge/main.mjs"), "stream", address], {
    stdio: ["pipe", "pipe", "inherit"],
    detached: true,
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      HERDR_CHAT_REMOTE_SLOTS_DIR: path.join(home, "remote-slots"),
      ...extraEnv,
    },
  });
  const lines = [];
  const waits = new Set();
  let rest = Buffer.alloc(0);
  child.stdout.on("data", (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    for (let end = rest.indexOf(10); end !== -1; end = rest.indexOf(10)) {
      lines.push({ bytes: end + 1, ...JSON.parse(rest.subarray(0, end).toString("utf8")) });
      rest = rest.subarray(end + 1);
    }
    for (const check of waits) check();
  });
  const ended = new Promise((resolve) => child.on("close", resolve));
  t.after(async () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Nothing is left.
    }
    await ended;
  });
  const until = (passes) => new Promise((resolve, reject) => {
    const check = () => {
      const line = lines.find(passes);
      if (!line) return;
      waits.delete(check);
      resolve(line);
    };
    waits.add(check);
    check();
    ended.then(() => reject(new Error("the bridge ended before that line")));
  });
  return { child, lines, until, ended };
}

const isRunning = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test("list names the chat of each terminal, and can_send only where a record names the session", (t) => {
  const run = layout(t, events([
    // The program in front is not named "claude": only the report says which agent runs.
    terminal("t1", "node", {
      status: claude,
      records: { "desktop-chat": { app: "claude-code", state: "idle", title: SID, msg: `/h/.claude/projects/p/${SID}.jsonl` } },
    }),
    terminal("t2", "claude", { status: claude }),
    terminal("t3", "bash"),
  ]));
  addToSession(run, SID, [["user", "Hello"]]);
  const res = runList(run);
  assert.equal(res.status, 0, res.stderr);
  const doc = JSON.parse(res.stdout);
  assert.equal(doc.v, 1);
  assert.deepEqual(Object.fromEntries(doc.terminals.map((x) => [x.address, [x.chat, x.can_send]])), {
    t1: ["record", true], t2: ["guessed", false], t3: ["none", false],
  });
});

test("list gives the report kind for a blocked terminal and null for others", (t) => {
  const run = layout(t, events([
    terminal("t1", "claude", { status: { app: "claude-code", state: "blocked", kind: "question" } }),
    terminal("t2", "claude", { status: { app: "claude-code", state: "blocked" } }),
    terminal("t3", "claude", { status: { app: "claude-code", state: "idle", kind: "question" } }),
    terminal("t4", "bash"),
  ]));
  const res = runList(run);
  assert.equal(res.status, 0, res.stderr);
  const kinds = Object.fromEntries(JSON.parse(res.stdout).terminals.map((x) => [x.address, x.kind]));
  assert.deepEqual(kinds, { t1: "question", t2: null, t3: null, t4: null });
});

// A fake `hc` for an idle Claude Code terminal t1 with the record of SID: `events` gives it, runs the
// shell lines `later`, and runs on; `get` gives it, and `send` gives a receipt.
function agentHc(t, later = []) {
  const t1 = terminal("t1", "claude", { status: { app: "claude-code", state: "idle" }, records: record(SID) });
  return layout(t, [
    'case "$1" in',
    `get) ${print(t1)}`,
    ";;",
    `send) ${print({ turn: 1, status: "working", started: true })}`,
    ";;",
    `*) ${print({ channel: null, seq: 1, terminals: [t1] })}`,
    ...later,
    "exec sleep 30",
    ";;",
    "esac",
  ].join("\n"));
}
const ask = (child, id) => child.stdin.write(`${JSON.stringify({ id, type: "prompt.send", text: "Hello" })}\n`);

test("with no session file of the record, hello and the list say can_send false, and hello names the reason", { timeout: 20_000 }, async (t) => {
  const run = agentHc(t);
  const row = JSON.parse(runList(run).stdout).terminals.find((x) => x.address === "t1");
  assert.deepEqual([row.chat, row.can_send], ["record", false]);
  const { child, lines, until, ended } = runStream(t, run);
  await until((line) => line.type === "session.ready");
  child.stdin.end();
  await ended;
  const hello = lines.find((line) => line.type === "hello");
  assert.deepEqual([hello.can_send, hello.read_only_reason], [false, "no_session_file"]);
});

test("when the session file appears, one more hello says can_send true, and a prompt.send then goes", { timeout: 20_000 }, async (t) => {
  const run = agentHc(t);
  const { child, until } = runStream(t, run);
  await until((line) => line.type === "session.ready");
  ask(child, "before");
  assert.equal((await until((line) => line.id === "before")).result, "refused");
  addToSession(run, SID, [["user", "Hello"], ["assistant", "Hi", { id: "m1" }]]);
  const hello = await until((line) => line.type === "hello" && line.seq > 1);
  assert.deepEqual([hello.can_send, hello.read_only_reason], [true, null]);
  assert.ok((await until((line) => line.type === "turn.start")).seq > hello.seq, "the hello comes before the turns of the file");
  ask(child, "after");
  assert.equal((await until((line) => line.id === "after")).result, "accepted");
});

test("after the terminal named another session, the return to the first one with its file keeps the stream read-only", { timeout: 20_000 }, async (t) => {
  const status = (seq, sid) => event("status", seq, { status: { app: "claude-code", state: "idle" }, records: record(sid), reported: true });
  const run = agentHc(t, [waitFor("go-next"), status(2, NEXT_SID), waitFor("go-back"), status(3, SID)]);
  const { child, lines, until } = runStream(t, run);
  await until((line) => line.type === "session.ready" && line.session === SID);
  fs.writeFileSync(path.join(run.home, "go-next"), "");
  const next = await until((line) => line.type === "session.ready" && line.session === NEXT_SID);
  addToSession(run, SID, [["user", "Hello"], ["assistant", "Hi", { id: "m1" }]]);
  fs.writeFileSync(path.join(run.home, "go-back"), "");
  await until((line) => line.type === "session.ready" && line.session === SID && line.seq > next.seq);
  ask(child, "back");
  assert.equal((await until((line) => line.id === "back")).result, "refused");
  assert.deepEqual(lines.filter((line) => line.type === "hello" && line.can_send), [], "no hello says can_send true");
});

test("standard output holds only the JSON document when hc writes a warning", (t) => {
  const res = runList(layout(t, `echo "warning: one" >&2\necho "warning: two"\n${events([terminal("t1", "bash")])}`));
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotThrow(() => JSON.parse(res.stdout), res.stdout);
});

test("with no hc, and with no core, the output is one error line and the exit code is not 0", (t) => {
  for (const hcText of [null, `echo '{"error":{"kind":"unavailable"}}' >&2; exit 5`]) {
    const res = runList(layout(t, hcText));
    const line = JSON.parse(res.stdout);
    assert.equal(line.type, "error");
    assert.equal(line.fatal, true);
    assert.ok(line.code && line.text);
    assert.notEqual(res.status, 0);
    assert.notEqual(res.status, null, "it ended by itself");
  }
});

test("a turn with items above the line limit goes out in cut lines inside it", { timeout: 20_000 }, async (t) => {
  const run = layout(t, events([terminal("t1", "claude", { status: claude, records: record(SID) })]));
  const tool = { type: "tool_use", id: "i".repeat(150_000), name: "Bash", input: { command: "make" } };
  const ask = {
    type: "tool_use", id: "call-2", name: "AskUserQuestion",
    input: { questions: [{ question: "Which one?", options: [{ label: "A", description: "\u{1F600}".repeat(100_000) }] }] },
  };
  addToSession(run, SID, [
    ["user", "A short prompt."],
    ["user", "p\u00e9".repeat(150_000)],
    ["assistant", [{ type: "text", text: '"\\'.repeat(150_000) }], { id: "m1" }],
    ["assistant", [{ type: "text", text: "A short text." }, tool], { id: "m2" }],
    ["user", [{ type: "tool_result", tool_use_id: tool.id, content: "\u0001".repeat(110_000) }]],
    ["assistant", [ask], { id: "m3" }],
  ]);
  const { child, lines, until, ended } = runStream(t, run);
  await until((line) => line.type === "session.ready");
  child.stdin.end();
  await ended;
  for (const line of lines) assert.ok(line.bytes <= 262_144, `${line.type}: ${line.bytes} bytes`);
  const line = (what, test) => lines.find(test) ?? assert.fail(`no line with ${what}`);
  const end = line("the output", (x) => x.type === "tool.end" && x.output.startsWith("\u0001"));
  for (const long of [
    line("the long prompt", (x) => x.user?.text.startsWith("p\u00e9")),
    line("the long text", (x) => x.type === "message" && x.text.startsWith('"\\')),
    end,
    line("the question", (x) => x.questions?.[0]?.question === "Which one?"),
  ]) assert.equal(long.cut, true, long.type);
  for (const short of [
    line("the short prompt", (x) => x.user?.text === "A short prompt."),
    line("the short text", (x) => x.text === "A short text."),
  ]) assert.equal(short.cut, undefined, short.type);
  // The ID of an item is the same in each line that names it, whatever else the line holds.
  assert.equal(end.item, line("the call", (x) => x.type === "tool.start" && x.arg === "make").item);
});

test("the bridge exits when standard input closes, and its hc events child ends with it", { timeout: 20_000 }, async (t) => {
  const run = layout(t, `echo $$ > "$HOME/hc.pid"\n${events([terminal("t1", "claude", { status: claude, records: record(SID) })])}`);
  addToSession(run, SID, [["user", "Hello"]]);
  const { child, lines, until, ended } = runStream(t, run);
  await until((line) => line.type === "session.ready");
  const pid = Number(fs.readFileSync(path.join(run.home, "hc.pid"), "utf8"));
  assert.ok(isRunning(pid));
  const closed = performance.now();
  child.stdin.end();
  await ended;
  assert.ok(performance.now() - closed < 2_000);
  assert.equal(lines.at(-1).type, "exit");
  // A killed process stays in the table until its new parent collects it.
  for (let i = 0; i < 20 && isRunning(pid); i += 1) await new Promise((done) => setTimeout(done, 50));
  assert.equal(isRunning(pid), false);
});

test("a changed session ID gives session.changed before any line of the new session", { timeout: 20_000 }, async (t) => {
  const first = { channel: null, seq: 1, terminals: [terminal("t1", "claude", { status: claude, records: record(SID) })] };
  const status = (seq, records) => event("status", seq, { status: claude, records, reported: true });
  // As /clear does it: the record goes, then the record of the new session comes.
  const run = layout(t, [
    print(first), waitForGo, status(2, {}), "sleep 0.2", status(3, record(NEXT_SID)), "exec sleep 30",
  ].join("\n"));
  addToSession(run, SID, [["user", "OLD-MARKER prompt"], ["assistant", "OLD-MARKER answer", { id: "m1" }]]);
  addToSession(run, NEXT_SID, [["user", "NEW-MARKER prompt"], ["assistant", "NEW-MARKER answer", { id: "m1" }]]);
  const { child, lines, until, ended } = runStream(t, run);
  await until((line) => line.type === "session.ready");
  fs.writeFileSync(path.join(run.home, "go"), "");
  await until((line) => line.type === "session.ready" && line.session === NEXT_SID);
  child.stdin.end();
  await ended;
  const at = lines.findIndex((line) => line.type === "session.changed");
  assert.deepEqual([lines[at].previous, lines[at].session], [SID, NEXT_SID]);
  const [before, after] = [JSON.stringify(lines.slice(0, at)), JSON.stringify(lines.slice(at))];
  assert.match(before, /OLD-MARKER/);
  assert.doesNotMatch(before, /NEW-MARKER/);
  assert.doesNotMatch(after, /OLD-MARKER/);
  assert.match(after, /NEW-MARKER/);
});

test("the last entry of the session reaches the stream when the terminal ends right after it", { timeout: 20_000 }, async (t) => {
  const idle = { status: { app: "claude-code", state: "idle" }, records: record(SID) };
  const run = layout(t, [
    print({ channel: null, seq: 1, terminals: [terminal("t1", "claude", idle)] }), waitForGo,
    // As the core does it: the end of the program clears its status first.
    event("status", 2, { status: null, records: {}, reported: true }),
    event("finished", 3, { reason: "exited", exit_code: 0, signal: null, finished_ms: 5 }), "exec sleep 30",
  ].join("\n"));
  addToSession(run, SID, [["user", "Hello"]]);
  const { lines, until, ended } = runStream(t, run);
  await until((line) => line.type === "session.ready");
  addToSession(run, SID, [["assistant", "LAST-MARKER", { id: "m1" }]]);
  fs.writeFileSync(path.join(run.home, "go"), "");
  await ended;
  const last = lines.find((line) => line.text === "LAST-MARKER") ?? assert.fail("the last entry is lost");
  assert.ok(lines.some((line) => line.type === "turn.end" && line.turn === last.turn && line.seq > last.seq));
  assert.equal(lines.at(-1).reason, "terminal_ended");
});

function runScreen({ home, bin }, address) {
  return spawnSync(process.execPath, [path.join(home, "mods/chat-pane/bridge/main.mjs"), "screen", address], {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
  });
}

// A fake `hc` that writes each of its command lines to $HOME/hc.log and answers `read` with `text`.
const screenHc = (t, text) => layout(t, [
  'echo "$*" >> "$HOME/hc.log"',
  `[ "$1" = read ] && ${print({ complete: true, how: "screen", text })}`,
].join("\n"));
const hcCalls = ({ home }) => {
  const log = path.join(home, "hc.log");
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
};

test("screen refuses a terminal of another machine, and runs no hc command but read", (t) => {
  const run = screenHc(t, "$ ls\nfile\n");
  const refused = runScreen(run, "box/t1");
  assert.notEqual(refused.status, 0);
  assert.equal(JSON.parse(refused.stdout).code, "other_machine");
  assert.deepEqual(hcCalls(run), []);

  const res = runScreen(run, "t1");
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).text, "$ ls\nfile\n");
  assert.deepEqual(hcCalls(run).map((line) => line.split(" ")[0]), ["read"]);
});

test("screen keeps the last part of a long text within the limit, with cut true", (t) => {
  // The limit that docs/chat-stream.md publishes. With characters of 3 bytes, the cut falls inside one.
  const LIMIT = 65_536;
  const text = `\x1b[31mstart\x1b[0m\n${"€".repeat(30_000)}the end\n`;
  const res = runScreen(screenHc(t, text), "t1");
  assert.equal(res.status, 0, res.stderr);
  const doc = JSON.parse(res.stdout);
  assert.equal(doc.cut, true);
  assert.ok(Buffer.byteLength(doc.text, "utf8") <= LIMIT);
  assert.ok(doc.text.endsWith("€the end\n"));
  assert.ok(!doc.text.includes("\x1b") && !doc.text.includes("�"));
});

test("screen drops the payload of a control string and keeps the text after its end", (t) => {
  // 7-bit and 8-bit forms, ended by BEL, ESC \ and U+009C; a BEL inside DCS is payload. Then an ESC
  // sequence with an intermediate byte (ESC SP P ends at P), a DCS with a C1 character that does not
  // end it, and a line feed inside CSI (a terminal executes it).
  const text = "a\x1b]0;HIDE1\x07b\x1b]2;HIDE2\u009Cc\u009D0;HIDE3\x1b\\d\x1bPHIDE4\x07HIDE5\x1b\\e\u0090HIDE6\u009Cf\x1b_HIDE7\x1b\\g"
    + "\x1b Ph\x1bPq\u0080HIDE8\x1b\\i\x1b[3\n1mj";
  const res = runScreen(screenHc(t, text), "t1");
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).text, "abcdefghi\nj");
});

// Settles with the value of `promise`, or fails after `ms`.
const within = (promise, ms, what) => Promise.race([promise, new Promise((_, reject) => {
  setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms).unref();
})]);

test("screen ends its hc child on SIGTERM and gives the error stopped", async (t) => {
  const run = layout(t, 'echo $$ > "$HOME/hc.pid"\nexec sleep 30');
  const pidFile = path.join(run.home, "hc.pid");
  // A test-owned group leader stays alive until teardown so the process group id stays valid even
  // after the bridge exits and is reaped. Limit: if the holder itself exits first, teardown skips
  // group cleanup and a live fake `hc` can outlive the test (no bare-PID kill).
  const holderScript = [
    'const { spawn } = require("node:child_process");',
    'const send = (msg) => { if (process.connected) process.send(msg); };',
    'const bridge = spawn(process.execPath, process.argv.slice(1), { stdio: ["ignore", "pipe", "inherit"] });',
    'let stdout = "";',
    'bridge.stdout.on("data", (chunk) => { stdout += chunk; });',
    'bridge.on("error", (error) => send({ error: error.message }));',
    'bridge.on("close", (code, signal) => send({ code, signal, stdout }));',
    'bridge.on("spawn", () => send({ started: true }));',
    'process.on("message", (msg) => {',
    '  if (msg !== "stop") return;',
    '  if (bridge.exitCode !== null || bridge.signalCode !== null || !bridge.kill("SIGTERM")) {',
    '    send({ stopped: false, code: bridge.exitCode, signal: bridge.signalCode });',
    '    return;',
    '  }',
    '  send({ stopped: true });',
    '});',
    'process.on("disconnect", () => { try { process.kill(-process.pid, "SIGKILL"); } catch {} process.exit(1); });',
    'setInterval(() => {}, 60_000);',
  ].join("\n");
  const holder = spawn(process.execPath, [
    "-e", holderScript,
    path.join(run.home, "mods/chat-pane/bridge/main.mjs"), "screen", "t1",
  ], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { PATH: `${run.bin}:/usr/bin:/bin`, HOME: run.home },
    detached: true,
  });
  const holderExited = new Promise((resolve) => holder.once("exit", resolve));
  let tearingDown = false;
  t.after(async () => {
    tearingDown = true;
    // While Node has not reaped `holder`, the id of its group cannot belong to another program.
    if (holder.pid && holder.exitCode === null && holder.signalCode === null) {
      try { process.kill(-holder.pid, "SIGKILL"); } catch {}
      await within(holderExited, 3_000, "group holder teardown");
    }
  });
  let stdout = "";
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const closed = Promise.withResolvers();
  for (const deferred of [started, stopped, closed]) deferred.promise.catch(() => {});
  const rejectAll = (error) => {
    if (tearingDown) return;
    for (const deferred of [started, stopped, closed]) deferred.reject(error);
  };
  holder.on("message", (msg) => {
    if (msg.error) rejectAll(new Error(msg.error));
    if (msg.started) started.resolve();
    if ("stopped" in msg) stopped.resolve(msg);
    if ("code" in msg && "stdout" in msg) {
      stdout = msg.stdout;
      closed.resolve(msg.code);
    }
  });
  holder.once("error", rejectAll);
  holder.once("exit", (code, signal) => rejectAll(new Error(`group holder exited (${code ?? signal})`)));
  await within(started.promise, 3_000, "the bridge");
  // The fake publishes its PID when it runs. Before the 4 s timeout of the mode: the stop, not the
  // timeout, ends it.
  let pid = null;
  for (const until = performance.now() + 3_000; !pid && performance.now() < until;) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    pid = Number(fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim()) || null;
  }
  assert.ok(pid, "hc read did not start within 3 s");
  if (holder.connected) holder.send("stop");
  const stop = await within(stopped.promise, 3_000, "stopping the bridge");
  assert.equal(stop.stopped, true, `bridge already exited before SIGTERM (${stop.code ?? stop.signal ?? "unknown"})`);
  assert.equal(await within(closed.promise, 3_000, "the bridge"), 1);
  assert.equal(JSON.parse(stdout).code, "stopped");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("list sends the window only ls and the core only doc.get, and on macOS runs no hc connect", async (t) => {
  // On macOS `hc connect` can restart the core: there the names come from the window and `where`.
  const mac = process.platform === "darwin";
  const run = layout(t, [
    'echo "$1" >> "$HOME/hc.log"',
    'if [ "$1" = connect ]; then',
    // It records the request, and before it replies it starts a reader that records each further
    // request until the bridge closes the input (also after the bridge has ended this fake).
    'IFS= read -r line; printf "%s\\n" "$line" >> "$HOME/rpc.log"',
    '(cat >> "$HOME/rpc.log"; : > "$HOME/rpc.end") <&0 &',
    print({ jsonrpc: "2.0", id: 1, result: { value: { spaces: [{ id: "spA", name: "core-a" }, { id: "spB", name: "core-b" }] } } }),
    "wait",
    "fi",
    events([
      terminal("t1", "bash", { labels: { "herdr.space": "spA", where: "where-a / 1" } }),
      terminal("t2", "bash", { labels: { "herdr.space": "spB", where: "where-b / 1" } }),
    ]),
  ].join("\n"));
  const requests = [];
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    let rest = "";
    socket.on("data", (data) => {
      const lines = (rest + data).split("\n");
      rest = lines.pop();
      for (const line of lines.filter(Boolean)) {
        requests.push(JSON.parse(line));
        socket.write(`${JSON.stringify({ spaces: [{ id: "spA", name: "window-a" }] })}\n`);
      }
    });
    socket.on("end", () => { if (rest) requests.push(rest); });
  });
  await new Promise((resolve) => server.listen(path.join(run.home, "herdr-app.sock"), resolve));
  t.after(() => server.close());
  const child = spawn(process.execPath, [path.join(run.home, "mods/chat-pane/bridge/main.mjs"), "list"], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { PATH: `${run.bin}:/usr/bin:/bin`, HOME: run.home },
  });
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  assert.equal(await within(new Promise((resolve) => child.on("close", resolve)), 10_000, "the bridge"), 0);
  const spaces = Object.fromEntries(JSON.parse(stdout).terminals.map((row) => [row.address, row.space]));
  assert.deepEqual(spaces, { t1: "window-a", t2: mac ? "where-b" : "core-b" });
  assert.deepEqual(requests, [{ ls: true }]);
  const read = (name) => {
    const file = path.join(run.home, name);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  };
  assert.deepEqual(read("hc.log").sort(), mac ? ["events"] : ["connect", "events"]);
  // The reader of the fake has recorded the whole input of the bridge.
  for (const until = performance.now() + 3_000; !mac && !fs.existsSync(path.join(run.home, "rpc.end"));) {
    assert.ok(performance.now() < until, "the input of hc connect did not end within 3 s");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const rpc = read("rpc.log").map((line) => JSON.parse(line));
  assert.deepEqual(rpc.map((call) => [call.method, call.params]), mac ? [] : [["doc.get", { name: "herdr-app" }]]);
});

// Fake `hc` helper that implements `hc exec --json --on <machine> ... -- <cmd> <args...>` locally
// for remote stream tests, returning the same base64 JSON envelope as real `hc exec --json`.
const FAKE_HC_EXEC = [
  'if [ "$1" = exec ]; then',
  `  exec "${process.execPath}" -e '`,
  '    const { spawnSync } = require("node:child_process");',
  '    const sep = process.argv.indexOf("--");',
  '    const [cmd, ...args] = process.argv.slice(sep + 1);',
  '    const r = spawnSync(cmd, args, { maxBuffer: 12 * 1024 * 1024 });',
  '    process.stdout.write(JSON.stringify({',
  '      code: r.status ?? -1,',
  '      stdout: (r.stdout || Buffer.alloc(0)).toString("base64"),',
  '      stderr: (r.stderr || Buffer.alloc(0)).toString("base64"),',
  '      timed_out: false,',
  '    }) + "\\n");',
  '  \' "$@"',
  "fi",
].join("\n");

// Structural shape of a JSON value: object keys sorted, arrays reduced to element shapes, primitives
// reduced to their JSON type name (numbers/strings/booleans/null).
function shapeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return value.map(shapeOf);
  if (typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, shapeOf(value[key])]));
  }
  return typeof value;
}

test("remote list and stream start match the shared remote-coordinator fixture shape", { timeout: 20_000 }, async (t) => {
  const fixtureDir = path.join(REPO, "docs/fixtures/remote-coordinator");
  const listFixture = JSON.parse(fs.readFileSync(path.join(fixtureDir, "list.json"), "utf8"));
  const streamFixture = fs.readFileSync(path.join(fixtureDir, "stream.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const readonlyFixture = fs.readFileSync(path.join(fixtureDir, "stream-readonly.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const remoteSid = streamFixture[1].session;
  const readonlySid = readonlyFixture[1].session;
  const localTerm = terminal("t1", "claude", {
    name: "demo-coordinator-1",
    title: "Demo coordinator",
    cwd: "/work/demo",
    status: { app: "claude-code", state: "idle" },
    labels: { "herdr.space": "sp1", where: "demo / 1", "skill.role": "coordinator" },
    records: record(SID),
  });
  const remoteTerm = terminal("otherhost/t2a", "claude", {
    name: "remote-demo-coordinator-1",
    title: "Remote demo coordinator",
    cwd: "/work/remote-demo",
    status: { app: "claude-code", state: "blocked", kind: "question" },
    labels: { "herdr.space": "sp2", where: "remote-demo / 1", "skill.role": "coordinator" },
    records: record(remoteSid),
  });
  const remoteWorker = terminal("otherhost/t2b", "claude", {
    name: "remote-demo-worker-1",
    title: "Remote demo worker",
    cwd: "/work/remote-demo",
    status: { app: "claude-code", state: "idle" },
    labels: { "herdr.space": "sp2", where: "remote-demo / 2", "skill.role": "worker" },
    records: record(readonlySid),
  });
  const run = layout(t, `${FAKE_HC_EXEC}\n${events([localTerm, remoteTerm])}`);
  addToSession(run, SID, [["user", "Start"]]);
  const ask = {
    type: "tool_use",
    id: "call-1",
    name: "AskUserQuestion",
    input: {
      questions: [{
        question: "Which check should run?",
        header: "Check",
        multiSelect: false,
        options: [
          { label: "Unit", description: "Run unit checks." },
          { label: "Lint", description: "Run lint checks." },
        ],
      }],
    },
  };
  addToSession(run, remoteSid, [
    ["user", "Run the demo check."],
    ["assistant", [{ type: "text", text: "Pick one check to run." }, ask], { id: "m1", model: "demo-model-1" }],
  ]);

  const listRes = runList(run);
  assert.equal(listRes.status, 0, listRes.stderr);
  const listDoc = JSON.parse(listRes.stdout);
  assert.deepEqual(shapeOf(listDoc), shapeOf(listFixture));
  const remoteRow = listDoc.terminals.find((row) => row.address === "otherhost/t2a");
  assert.equal(remoteRow.role, "coordinator");
  assert.equal(remoteRow.can_send, true);

  const { child, lines, until, ended } = runStream(t, run, "otherhost/t2a");
  await until((line) => line.type === "session.ready");
  child.stdin.end();
  await ended;
  const start = lines
    .slice(0, lines.findIndex((line) => line.type === "session.ready") + 1)
    .map(({ bytes, ...rest }) => rest);
  assert.deepEqual(shapeOf(start), shapeOf(streamFixture));
  assert.equal(start[0].can_send, true);
  assert.equal(start[0].read_only_reason, null);

  // Read-only remote worker stream matches stream-readonly.jsonl and reports can_send false in list.
  const roRun = layout(t, `${FAKE_HC_EXEC}\n${events([remoteWorker])}`);
  addToSession(roRun, readonlySid, [
    ["user", "Check the demo status."],
    ["assistant", "The demo check passed.", { id: "m1", model: "demo-model-1" }],
  ]);
  const roList = JSON.parse(runList(roRun).stdout);
  assert.equal(roList.terminals[0].can_send, false);
  const ro = runStream(t, roRun, "otherhost/t2b");
  await ro.until((line) => line.type === "session.ready");
  ro.child.stdin.end();
  await ro.ended;
  const roStart = ro.lines
    .slice(0, ro.lines.findIndex((line) => line.type === "session.ready") + 1)
    .map(({ bytes, ...rest }) => rest);
  assert.deepEqual(shapeOf(roStart), shapeOf(readonlyFixture));
  assert.equal(roStart[0].can_send, false);
  assert.equal(roStart[0].read_only_reason, "other_machine");
});

test("a remote prompt.send or turn.stop is refused on a changed or unread remote file, sends no hc command, and the stream goes on", { timeout: 20_000 }, async (t) => {
  const workTerm = terminal("otherhost/t2a", "claude", {
    status: { app: "claude-code", state: "working" },
    labels: { "skill.role": "coordinator" },
    records: record(SID),
  });
  // The fake `hc exec` changes the reply of every verify-only read as $HOME/mutate.json says.
  const hcScript = [
    'case "$1" in',
    "send)",
    '  echo "$*" >> "$HOME/act.log"',
    `  ${print({ turn: 1, status: "working", started: true })}`,
    "  ;;",
    "interrupt)",
    '  echo "$*" >> "$HOME/act.log"',
    `  ${print({ outcome: "stopped", key: "esc" })}`,
    "  ;;",
    `get) ${print(workTerm)}`,
    "  ;;",
    "exec)",
    `  exec "${process.execPath}" -e '`,
    '    const fs = require("node:fs");',
    '    const path = require("node:path");',
    '    const { spawnSync } = require("node:child_process");',
    '    const sep = process.argv.indexOf("--");',
    '    const [cmd, ...args] = process.argv.slice(sep + 1);',
    '    const r = spawnSync(cmd, args, { maxBuffer: 12 * 1024 * 1024 });',
    '    let stdout = r.stdout || Buffer.alloc(0);',
    '    const mutFile = path.join(process.env.HOME, "mutate.json");',
    '    const mut = args.includes("--verify-only") && fs.existsSync(mutFile)',
    '      ? JSON.parse(fs.readFileSync(mutFile, "utf8")) : {};',
    '    if (mut.file_id) {',
    '      const parsed = JSON.parse(stdout.toString("utf8"));',
    '      parsed.file_id = mut.file_id;',
    '      stdout = Buffer.from(JSON.stringify(parsed) + "\\n", "utf8");',
    '    }',
    '    process.stdout.write(JSON.stringify({',
    '      code: r.status ?? -1,',
    '      stdout: stdout.toString("base64"),',
    '      stderr: (r.stderr || Buffer.alloc(0)).toString("base64"),',
    '      timed_out: Boolean(mut.timedOut),',
    '    }) + "\\n");',
    '  \' "$@"',
    "  ;;",
    `*) ${events([workTerm])}`,
    "  ;;",
    "esac",
  ].join("\n");

  const run = layout(t, hcScript);
  const setMutation = (mut) => {
    const file = path.join(run.home, "mutate.json");
    if (mut === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, JSON.stringify(mut));
  };
  const actLog = path.join(run.home, "act.log");
  const acted = () => (fs.existsSync(actLog) ? fs.readFileSync(actLog, "utf8").split("\n").filter(Boolean) : []);
  addToSession(run, SID, [["user", "Start"], ["assistant", "Working.", { id: "m1" }]]);
  const work = runStream(t, run, "otherhost/t2a");
  const hello = await work.until((line) => line.type === "hello");
  assert.deepEqual([hello.can_send, hello.read_only_reason], [true, null]);
  await work.until((line) => line.type === "session.ready");
  const send = async (cmd) => {
    work.child.stdin.write(`${JSON.stringify(cmd)}\n`);
    return work.until((line) => line.type === "command.result" && line.id === cmd.id);
  };

  setMutation({ file_id: "999:999" });
  const changed = await send({ id: "send-changed", type: "prompt.send", text: "Follow up" });
  assert.equal(changed.result, "refused", JSON.stringify(changed));
  setMutation({ timedOut: true });
  const timedOut = await send({ id: "stop-timeout", type: "turn.stop" });
  assert.equal(timedOut.result, "refused", JSON.stringify(timedOut));
  assert.deepEqual(acted(), [], "no hc send or hc interrupt ran on a failed remote verify");

  setMutation(null);
  assert.equal((await send({ id: "send-ok", type: "prompt.send", text: "Go" })).result, "accepted");
  work.child.stdin.end();
  await work.ended;
});

test("the third concurrent remote stream gets error busy and ends", { timeout: 20_000 }, async (t) => {
  const terms = ["otherhost/t1", "otherhost/t2", "otherhost/t3"].map((address) => terminal(address, "claude", {
    status: { app: "claude-code", state: "idle" },
    labels: { "skill.role": "coordinator" },
    records: record(SID),
  }));
  const run = layout(t, `${FAKE_HC_EXEC}\n${events(terms)}`);
  addToSession(run, SID, [["user", "Hello"], ["assistant", "Hi", { id: "m1" }]]);

  const first = runStream(t, run, "otherhost/t1");
  const second = runStream(t, run, "otherhost/t2");
  await Promise.all([
    first.until((line) => line.type === "session.ready"),
    second.until((line) => line.type === "session.ready"),
  ]);

  const third = runStream(t, run, "otherhost/t3");
  const thirdCode = await within(third.ended, 10_000, "third remote stream");
  assert.notEqual(thirdCode, 0);
  const busyError = third.lines.find((line) => line.type === "error");
  assert.equal(busyError?.code, "busy");
  assert.equal(busyError?.fatal, true);
  assert.equal(third.lines.at(-1)?.type, "exit");

  first.child.stdin.end();
  await within(first.ended, 5_000, "first remote stream");

  const fourth = runStream(t, run, "otherhost/t3");
  await fourth.until((line) => line.type === "session.ready");
  second.child.stdin.end();
  fourth.child.stdin.end();
  await Promise.all([within(second.ended, 5_000, "second"), within(fourth.ended, 5_000, "fourth")]);
});
