// node --test mods-local/chat-pane/test/bridge.test.js
// The chat bridge (bridge/main.mjs) as a program: it runs from the installed layout
// (<home>/mods/_lib and <home>/mods/chat-pane) in a scratch folder, with a fake `hc` first on the
// PATH. No real core is asked.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MODS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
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
function runStream(t, { home, bin }) {
  const child = spawn(process.execPath, [path.join(home, "mods/chat-pane/bridge/main.mjs"), "stream", "t1"], {
    stdio: ["pipe", "pipe", "inherit"],
    detached: true,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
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
