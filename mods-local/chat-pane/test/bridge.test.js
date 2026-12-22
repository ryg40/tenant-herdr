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
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MODS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REPO = path.resolve(MODS, "..");
const SID = "7b8f4a21-3d19-4c6e-8b5a-91d2e3f4a501";
const NEXT_SID = "c0a1f6d2-52b7-4e0f-9c3d-5f6e7a8b9c02";

// Run the Python launcher and load the reader's modules before the first timed list. The empty
// scratch home has no sessions. Each bridge still verifies its own files with the real reader.
let python;
function prepareReader(home) {
  const interpreter = execFileSync("python3", ["-I", "-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
  execFileSync(interpreter, ["-I", path.join(home, "mods/_lib/chat_read.py"), "--agent", "claude", "--claude-id", SID, "--verify-only"], {
    env: { HOME: home },
  });
  return interpreter;
}

// The bin folder of the fake `hc` with this shell text, or with no `hc` when it is null.
function layout(t, hcText, parent = os.tmpdir()) {
  const home = fs.mkdtempSync(path.join(parent, "chat-bridge-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const name of ["_lib", "chat-pane"]) {
    fs.cpSync(path.join(MODS, name), path.join(home, "mods", name), { recursive: true });
  }
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  python ??= prepareReader(home);
  fs.symlinkSync(python, path.join(bin, "python3"));
  if (hcText !== null) fs.writeFileSync(path.join(bin, "hc"), `#!/bin/sh\n${hcText}\n`, { mode: 0o755 });
  return { home, bin };
}

function runList({ home, bin }, extraEnv = {}) {
  return spawnSync(process.execPath, [path.join(home, "mods/chat-pane/bridge/main.mjs"), "list"], {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: fs.existsSync(path.join(bin, "hc")) ? `${bin}:/usr/bin:/bin` : bin, HOME: home, ...extraEnv },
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
const sessionFile = ({ home }, sid) => path.join(home, ".claude/projects/p", `${sid}.jsonl`);
// `named`: the session that the entries name, when the file has another name.
function addToSession(run, sid, entries, named = sid) {
  fs.mkdirSync(path.dirname(sessionFile(run, sid)), { recursive: true });
  const lines = entries.map(([type, content, more]) => JSON.stringify({
    type, sessionId: named, timestamp: "2026-01-01T10:00:00Z", message: { role: type, content, ...more },
  }));
  fs.appendFileSync(sessionFile(run, sid), `${lines.join("\n")}\n`);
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

test("list names the chat of each terminal, and can_send and updated_at only where a record names the session", (t) => {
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
  const changed = Date.UTC(2026, 0, 1, 10);
  fs.utimesSync(sessionFile(run, SID), changed / 1000, changed / 1000);
  const res = runList(run);
  assert.equal(res.status, 0, res.stderr);
  const doc = JSON.parse(res.stdout);
  assert.equal(doc.v, 1);
  assert.deepEqual(Object.fromEntries(doc.terminals.map((x) => [x.address, [x.chat, x.can_send, x.updated_at]])), {
    t1: ["record", true, changed], t2: ["guessed", false, null], t3: ["none", false, null],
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

// A terminal with this `skill.role` and these more labels (a missing role gives no `skill.role`).
const roled = (address, role, labels = {}, more = {}) =>
  terminal(address, "bash", { labels: { ...(role ? { "skill.role": role } : {}), ...labels }, ...more });
const linksOf = (res) => Object.fromEntries(JSON.parse(res.stdout).terminals.map((x) => [x.address, x.coordinator]));

test("list links a task pane only to a live coordinator of its own machine", (t) => {
  const link = (value) => ({ "skill.coordinator": value });
  const run = layout(t, events([
    roled("t1", "coordinator"),
    roled("t2", "worker", link("t1")),
    roled("t3", "scout", {}, { parent: "t1" }),
    roled("t4", "worker", link("t2")),
    roled("t5", "retired-coordinator", {}, { parent: "t1" }),
    roled("t6", "reviewer", link("t5")),
    roled("t7", "worker", link("t7")),
    roled("t8", "worker", link("t9z")),
    roled("t9", "worker", link("otherhost/t2a"), { parent: "t1" }),
    roled("ta", "worker", link("junk"), { parent: "t1" }),
    roled("tb", "worker", link("t1234567890abcde"), { parent: "t1" }),
    roled("tc", "worker", link(" t1"), { parent: "t1" }),
    roled("td", "worker", link(7), { parent: "t1" }),
    roled("tf", "worker", {}, { parent: "t4" }),
    roled("tg", "worker", {}, { parent: "tg" }),
    roled("th", "worker", {}, { parent: "t9z" }),
    roled("tj", "worker", {}, { parent: "otherhost/t2a" }),
    roled("tk", null, {}, { parent: "t1" }),
    roled("tm", null, link("t1")),
    roled("tn", "coordinator", link("t1"), { parent: "t1" }),
    roled("tp", "worker", link("t2a")),
    // A label outside the bound gives null, also when it names a live coordinator.
    roled("t0", "coordinator"),
    roled("tq", "worker", link("t0")),
    roled("t1234567890abcd", "coordinator"),
    roled("tr", "worker", link("t1234567890abcd")),
    roled("t1234567890abcde", "coordinator"),
    roled("ts", "worker", link("t1234567890abcde")),
    roled("otherhost/t2a", "coordinator"),
    roled("otherhost/t2b", "worker", link("t2a")),
    roled("otherhost/t2c", "worker", link("t1")),
    roled("otherhost/t2d", "worker", {}, { parent: "otherhost/t2a" }),
    roled("otherhost/t2e", "worker", {}, { parent: "t1" }),
  ]));
  const res = runList(run);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(linksOf(res), {
    t1: null, t2: "t1", t3: "t1", t4: null, t5: null, t6: null, t7: null, t8: null, t9: null, ta: null,
    tb: null, tc: null, td: null, tf: null, tg: null, th: null, tj: null, tk: null, tm: "t1", tn: null,
    tp: null, t0: null, tq: null, t1234567890abcd: null, tr: "t1234567890abcd", t1234567890abcde: null, ts: null,
    "otherhost/t2a": null, "otherhost/t2b": "otherhost/t2a", "otherhost/t2c": null,
    "otherhost/t2d": "otherhost/t2a", "otherhost/t2e": null,
  });
});

test("list gives the same rows with and without coordinator links", (t) => {
  const linked = [
    roled("t1", "coordinator"),
    roled("t2", "worker", { "skill.coordinator": "t1" }),
    roled("t3", "scout", {}, { parent: "t1" }),
    roled("t4", "worker", { "skill.coordinator": "junk" }),
    roled("otherhost/t2a", "coordinator"),
    roled("otherhost/t2b", "worker", { "skill.coordinator": "t2a" }),
  ];
  const plain = linked.map(({ parent, labels, ...rest }) => {
    const { "skill.coordinator": _link, ...kept } = labels;
    return { ...rest, labels: kept };
  });
  const rows = (list) => {
    const res = runList(layout(t, events(list)));
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout).terminals;
  };
  const withLinks = rows(linked);
  const without = rows(plain);
  assert.ok(withLinks.some((row) => row.coordinator !== null));
  assert.ok(without.every((row) => row.coordinator === null));
  const strip = (list) => list.map(({ coordinator, ...rest }) => rest);
  assert.deepEqual(strip(withLinks), strip(without));
});

test("list rows have the fields and the links of the shared coordinator-link fixture", (t) => {
  const fixture = JSON.parse(fs.readFileSync(path.join(REPO, "docs/fixtures/coordinator-link/list.json"), "utf8"));
  // The core gives the `parent` of a terminal of another machine with that machine (herdr-core remote.rs).
  const run = layout(t, events([
    roled("t1", "coordinator", { "herdr.space": "sp1", where: "demo / 1" }),
    roled("t2", "worker", { "herdr.space": "sp1", where: "demo / 2", "skill.coordinator": "t1" }, { parent: "t1" }),
    roled("t3", "scout", {}, { parent: "t1" }),
    roled("t4", "reviewer", { "herdr.space": "sp1", where: "demo / 2", "skill.coordinator": "t9" }, { parent: "t9" }),
    roled("t5", null, { "herdr.space": "sp1", where: "demo / 3" }, { parent: "t1" }),
    roled("otherhost/t2a", "coordinator", { "herdr.space": "sp2", where: "remote-demo / 1" }),
    roled("otherhost/t2b", "worker", { "herdr.space": "sp2", where: "remote-demo / 1", "skill.coordinator": "t2a" }),
  ]));
  const res = runList(run);
  assert.equal(res.status, 0, res.stderr);
  const doc = JSON.parse(res.stdout);
  const keys = (rows) => rows.map((row) => Object.keys(row).sort());
  assert.deepEqual(keys(doc.terminals), keys(fixture.terminals));
  const links = (rows) => Object.fromEntries(rows.map((row) => [row.address, row.coordinator]));
  assert.deepEqual(links(doc.terminals), links(fixture.terminals));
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
  assert.deepEqual([row.chat, row.can_send, row.updated_at], ["record", false, null]);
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
  // macOS allows 104 bytes for a socket path, and the TMPDIR of scripts/test-mods can be longer.
  const parent = mac ? "/tmp" : os.tmpdir();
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
  ].join("\n"), parent);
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

test("a stream of a Pi terminal on another machine that is no coordinator ends at its start with other_machine and reads nothing there", { timeout: 20_000 }, async (t) => {
  for (const [label, labels] of [["worker", { "skill.role": "worker" }], ["no role", {}]]) {
    const pi = terminal("otherhost/t2b", "pi", {
      status: { app: "pi", state: "blocked", kind: "question" },
      labels,
      records: { "desktop-chat": { app: "pi", state: "blocked", title: SID, msg: `/h/.pi/agent/sessions/--work--/s_${SID}.jsonl` } },
    });
    // Each `hc` command but `events` is logged: a read on the other machine would be `hc exec`, an act
    // `hc keys`, `hc send` or `hc interrupt`.
    const run = layout(t, `[ "$1" = events ] || { echo "$*" >> "$HOME/hc.log"; exit 1; }\n${events([pi])}`);
    const { child, lines, until, ended } = runStream(t, run, "otherhost/t2b");
    await until((line) => line.type === "error");
    child.stdin.end();
    await ended;
    const [hello] = lines;
    assert.equal(hello.type, "hello", label);
    assert.equal(hello.can_send, false, label);
    assert.equal(hello.read_only_reason, "other_machine", label);
    assert.ok(lines.some((line) => line.type === "error" && line.code === "other_machine" && line.fatal === true), label);
    assert.equal(lines.some((line) => line.type === "session.snapshot" || line.type === "request.open"), false, label);
    const log = path.join(run.home, "hc.log");
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    assert.deepEqual(calls.filter((call) => /^(exec|keys|send|interrupt)\b/.test(call)), [], label);
  }
});

test("a remote Pi coordinator offers a hook for a question after a final reply", { timeout: 20_000 }, async (t) => {
  const run = layout(t, null);
  const rec = JSON.parse(fs.readFileSync(path.join(REPO, "docs/fixtures/chat-requests/question-record-pi.json"), "utf8"));
  const piPath = path.join(fs.realpathSync(run.home), `.pi/agent/sessions/--work--/2026-12-07T09-00-00-000Z_${rec.session}.jsonl`);
  fs.mkdirSync(path.dirname(piPath), { recursive: true });
  fs.copyFileSync(path.join(MODS, "_lib/test/fixtures/pi-question-after-reply.jsonl"), piPath);
  const pi = terminal(`otherhost/${rec.terminal}`, "pi", {
    status: { app: "pi", state: "blocked", kind: "question" },
    labels: { "skill.role": "coordinator" },
    records: { "desktop-chat": { app: "pi", state: "blocked", title: rec.session, msg: piPath } },
  });
  fs.writeFileSync(path.join(run.bin, "hc"), `#!/bin/sh\n${FAKE_HC_EXEC}\n${events([pi])}\n`, { mode: 0o755 });
  const spool = makeSpool(run);
  const now = Date.now();
  rec.created_at = new Date(now).toISOString();
  rec.expires_at = new Date(now + 20_000).toISOString();
  fs.writeFileSync(path.join(spool, `${rec.id}.json`), JSON.stringify(rec), { mode: 0o600 });

  const { until } = runStream(t, run, pi.address, { HERDR_CHAT_REQUESTS_DIR: spool });
  const request = await until((line) => line.type === "request.open");
  assert.equal(request.method, "hook");
  assert.equal(request.id, rec.id);
  assert.equal(request.item, `tool:${rec.tool_call_id}`);
});

test("a remote Pi stream whose terminal loses the coordinator role ends with other_machine and gives no session line after the loss", { timeout: 20_000 }, async (t) => {
  const run = layout(t, null);
  const home = fs.realpathSync(run.home);
  const piPath = path.join(home, `.pi/agent/sessions/--work--/2026-12-07T10-00-00-000Z_${SID}.jsonl`);
  fs.mkdirSync(path.dirname(piPath), { recursive: true });
  const entry = (id, role, text) => JSON.stringify({
    type: "message", id, timestamp: "2026-12-07T10:00:01.000Z",
    message: { role, content: [{ type: "text", text }], ...(role === "assistant" ? { stopReason: "stop" } : {}) },
  });
  fs.writeFileSync(piPath, `${[
    JSON.stringify({ type: "session", version: 3, id: SID, timestamp: "2026-12-07T10:00:00.000Z", cwd: "/work" }),
    entry("m1", "user", "Check the demo."),
    entry("m2", "assistant", "The demo passed."),
  ].join("\n")}\n`);
  const pi = terminal("otherhost/t2c", "pi", {
    status: { app: "pi", state: "idle" },
    labels: { "skill.role": "coordinator" },
    records: { "desktop-chat": { app: "pi", state: "idle", title: SID, msg: piPath } },
  });
  const loss = { jsonrpc: "2.0", method: "event", params: { type: "labels", terminal: "otherhost/t2c", seq: 2, data: { labels: {} } } };
  fs.writeFileSync(path.join(run.bin, "hc"), [
    "#!/bin/sh",
    FAKE_HC_EXEC,
    '[ "$1" = events ] || exit 1',
    print({ channel: null, seq: 1, terminals: [pi] }),
    waitForGo,
    print(loss),
    "exec sleep 30",
  ].join("\n"), { mode: 0o755 });
  const { lines, until, ended } = runStream(t, run, "otherhost/t2c");
  await within(until((line) => line.type === "session.ready"), 10_000, "the first read");
  assert.equal(lines[0].read_only_reason, "other_machine");
  // New content that a later read of the session would show.
  fs.appendFileSync(piPath, `${entry("m3", "assistant", "AFTER-ROLE-LOSS")}\n`);
  const before = lines.length;
  fs.writeFileSync(path.join(run.home, "go"), "");
  const error = await within(until((line) => line.type === "error"), 8_000, "the error after the loss");
  await within(ended, 5_000, "the end of the bridge");
  assert.equal(error.code, "other_machine");
  assert.equal(error.fatal, true);
  assert.deepEqual(lines.slice(before).filter((line) => !["request.closed", "error", "exit"].includes(line.type)), []);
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

function makeSpool(run) {
  const realHome = fs.realpathSync(run.home);
  const spool = path.join(realHome, "spool");
  fs.mkdirSync(spool, { mode: 0o700 });
  return spool;
}

function writePermRec(spool, id, terminalName, session, extra = {}) {
  const rec = {
    v: 1, type: "request.open", id, session, terminal: terminalName, kind: "permission", status: "pending",
    method: "terminal", tool: "Bash", arg: "git status", arg_truncated: false, created_at: new Date().toISOString(), ...extra,
  };
  fs.writeFileSync(path.join(spool, `${id}.json`), `${JSON.stringify(rec)}\n`, { mode: 0o600 });
}

test("a permission record of another terminal or session never shows on this terminal", (t) => {
  const t1 = terminal("t1", "claude", { status: { app: "claude-code", state: "blocked", kind: "permission" }, records: record(SID) });
  const run = layout(t, events([t1]));
  addToSession(run, SID, [["user", "Hello"]]);
  const spool = makeSpool(run);
  writePermRec(spool, "req_11111111111111111111111111111111", "t9", SID, { arg: "other-terminal" });
  writePermRec(spool, "req_22222222222222222222222222222222", "t1", NEXT_SID, { arg: "other-session" });
  const first = JSON.parse(runList(run, { HERDR_CHAT_REQUESTS_DIR: spool }).stdout).terminals[0];
  assert.equal(first.requests_state, "current");
  assert.notEqual(first.requests[0].id, "req_11111111111111111111111111111111");
  assert.notEqual(first.requests[0].id, "req_22222222222222222222222222222222");
  assert.notEqual(first.requests[0].arg, "other-terminal");
  assert.notEqual(first.requests[0].arg, "other-session");

  const mine = "req_33333333333333333333333333333333";
  writePermRec(spool, mine, "t1", SID, { arg: "my-command" });
  const second = JSON.parse(runList(run, { HERDR_CHAT_REQUESTS_DIR: spool }).stdout).terminals[0];
  assert.equal(second.requests[0].id, mine);
  assert.equal(second.requests[0].arg, "my-command");
});

test("a permission request shows only while blocked with kind permission and closes when that ends", { timeout: 20_000 }, async (t) => {
  const blocked = { app: "claude-code", state: "blocked", kind: "permission" };
  const run = layout(t, [
    print({ channel: null, seq: 1, terminals: [terminal("t1", "claude", { status: claude, records: record(SID) })] }),
    waitFor("go-block"), event("status", 2, { status: blocked, records: record(SID), reported: true }),
    waitFor("go-done"), event("status", 3, { status: { app: "claude-code", state: "done" }, records: record(SID), reported: true }),
    waitFor("go-block2"), event("status", 4, { status: blocked, records: record(SID), reported: true }),
    "exec sleep 30",
  ].join("\n"));
  addToSession(run, SID, [["user", "Hello"]]);
  const spool = makeSpool(run);
  const oldId = "req_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  writePermRec(spool, oldId, "t1", SID, { created_at: new Date(Date.now() - 60_000).toISOString(), arg: "stale" });

  const { child, lines, until, ended } = runStream(t, run, "t1", { HERDR_CHAT_REQUESTS_DIR: spool });
  await until((l) => l.type === "session.ready");
  assert.equal(lines.some((l) => l.type === "request.open"), false);

  const liveId = "req_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  writePermRec(spool, liveId, "t1", SID, { arg: "touch ./x" });
  fs.writeFileSync(path.join(run.home, "go-block"), "");
  const opened = await until((l) => l.type === "request.open" && l.id === liveId);
  assert.equal(opened.kind, "permission");
  assert.equal(opened.arg, "touch ./x");

  fs.writeFileSync(path.join(run.home, "go-done"), "");
  const closed = await until((l) => l.type === "request.closed" && l.id === liveId);
  assert.equal(closed.kind, "permission");

  fs.writeFileSync(path.join(run.home, "go-block2"), "");
  const fallback = await until((l) => l.type === "request.open" && l.seq > closed.seq);
  assert.notEqual(fallback.id, liveId);
  assert.notEqual(fallback.id, oldId);
  assert.notEqual(fallback.arg, "touch ./x");
  assert.notEqual(fallback.arg, "stale");
  child.stdin.end();
  await ended;
  assert.ok(lines.some((l) => l.type === "request.closed" && l.id === fallback.id && l.reason === "stdin_closed"));
});

test("a failed or timed-out spool read gives requests_state unknown or unavailable, never current", (t) => {
  const localRun = layout(t, events([terminal("t1", "claude", { status: { app: "claude-code", state: "blocked", kind: "permission" }, records: record(SID) })]));
  addToSession(localRun, SID, [["user", "Hello"]]);
  const spool = makeSpool(localRun);
  const link = path.join(fs.realpathSync(localRun.home), "spool-link");
  fs.symlinkSync(spool, link);
  const badLocal = JSON.parse(runList(localRun, { HERDR_CHAT_REQUESTS_DIR: link }).stdout).terminals[0];
  assert.equal(badLocal.requests_state, "unavailable");
  assert.deepEqual(badLocal.requests, []);

  const remoteTerm = terminal("otherhost/t2a", "claude", {
    status: { app: "claude-code", state: "blocked", kind: "permission" }, labels: { "skill.role": "coordinator" }, records: record(SID),
  });
  const timeoutSpool = [
    'if [ "$1" = exec ]; then',
    '  case " $* " in *" --verify-only "*) ;; *) echo \'{"code":-1,"stdout":"","stderr":"","timed_out":true}\'; exit 0 ;; esac',
    "fi",
    FAKE_HC_EXEC,
    events([remoteTerm]),
  ].join("\n");
  const remoteRun = layout(t, timeoutSpool);
  addToSession(remoteRun, SID, [["user", "Hello"]]);
  const timedOut = JSON.parse(runList(remoteRun).stdout).terminals[0];
  assert.equal(timedOut.requests_state, "unknown");
  assert.deepEqual(timedOut.requests, []);
});

test("list and stream offer the same Claude question hook and keep keys after its lease", { timeout: 15000 }, async (t) => {
  const fixture = (name) => JSON.parse(fs.readFileSync(path.join(REPO, "docs/fixtures/chat-requests", name + "-claude.json")));
  const input = fixture("question-input");
  const rec = fixture("question-record");
  const term = terminal(rec.terminal, "claude", { status: { app: "claude-code", state: "blocked", kind: "question" }, records: record(SID) });
  const run = layout(t, events([term]));
  addToSession(run, SID, [["user", "Choose"], ["assistant", [
    { type: "tool_use", name: input.tool_name, id: rec.tool_call_id, input: input.tool_input },
  ]]]);
  const spool = makeSpool(run);
  const env = { HERDR_CHAT_REQUESTS_DIR: spool };
  const file = path.join(spool, rec.id + ".json");
  const list = () => JSON.parse(runList(run, env).stdout).terminals[0].requests[0];
  rec.created_at = new Date().toISOString();
  rec.expires_at = new Date(Date.now() + 60000).toISOString();
  fs.writeFileSync(file, JSON.stringify(rec), { mode: 0o600 });
  const { until, child, ended } = runStream(t, run, rec.terminal, env);
  const line = await until((l) => l.type === "request.open");
  const row = list();
  assert.equal(line.method, "hook");
  assert.equal(row.id, rec.id);
  assert.deepEqual([row.id, row.method, row.respond], [line.id, line.method, line.respond]);
  rec.expires_at = new Date(Date.now() - 100).toISOString();
  fs.writeFileSync(file, JSON.stringify(rec));
  const after = await until((l) => l.type === "request.open" && l.seq > line.seq);
  const expired = list();
  assert.equal(after.method, "keys");
  assert.equal(after.respond.free_text, false);
  assert.deepEqual([expired.id, expired.method, expired.respond], [after.id, after.method, after.respond]);
  child.stdin.end();
  await ended;
});

test("a question call without an ID is never stable and gets no answer way, also after a replay of a shorter file", { timeout: 20_000 }, async (t) => {
  const status = { app: "claude-code", state: "blocked", kind: "question" };
  const run = layout(t, events([terminal("t1", "claude", { status, records: record(SID) })]));
  const question = { question: "Which one?", header: "Pick", multiSelect: false, options: [{ label: "A" }, { label: "B" }] };
  const asks = (id) => [["user", "Choose"], ["assistant", [{ type: "tool_use", ...id, name: "AskUserQuestion", input: { questions: [question] } }]]];
  const earlier = [["user", "Hello"], ["assistant", "Done."]];
  // Each version is written beside the file and renamed over it: always another inode, so the stream replays it.
  const write = (entries) => {
    addToSession(run, "next", entries, SID);
    fs.renameSync(sessionFile(run, "next"), sessionFile(run, SID));
  };
  write([...earlier, ...asks()]);
  const { child, lines, until, ended } = runStream(t, run);
  const next = async (type, after = 0) => {
    const { seq } = await until((line) => line.type === "session.ready" && line.seq > after);
    return { seq, line: lines.filter((line) => line.type === type && line.seq > after && line.seq < seq).at(-1) };
  };
  const long = await next("question.open");
  assert.equal(long.line.item_stable, false);
  assert.equal((await next("request.open")).line.method, "terminal");
  assert.equal(JSON.parse(runList(run).stdout).terminals[0].requests[0].method, "terminal");

  write(asks());
  const short = await next("question.open", long.seq);
  assert.equal(short.line.item_stable, false);
  assert.notEqual(short.line.item, long.line.item);

  write(asks({ id: "call-1" }));
  const named = await next("question.open", short.seq);
  assert.deepEqual([named.line.item, named.line.item_stable], ["tool:call-1", true]);
  assert.equal((await next("request.open", short.seq)).line.method, "keys");
  child.stdin.end();
  await ended;
});

test("the remote reader returns no field outside the bounded set", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "remote-reader-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spool = path.join(dir, "spool");
  fs.mkdirSync(spool, { mode: 0o700 });
  writePermRec(spool, "req_44444444444444444444444444444444", "t2a", SID, {
    secret_token: "TOP_SECRET_SHOULD_NEVER_LEAK", env: { AWS_SECRET_ACCESS_KEY: "AKIA_SECRET_999" }, raw_input: "PRIVATE_PAYLOAD",
  });
  const source = fs.readFileSync(path.join(MODS, "chat-pane/bridge/requests_read.py"), "utf8");
  const res = spawnSync("python3", ["-I", "-c", source, "t2a", SID], {
    encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, HERDR_CHAT_REQUESTS_DIR: spool },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.includes("TOP_SECRET_SHOULD_NEVER_LEAK"), false);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.records.length, 1);
  const allowed = new Set(["id", "session", "terminal", "kind", "status", "method", "tool", "arg", "arg_truncated", "created_at", "expires_at"]);
  for (const key of Object.keys(data.records[0])) assert.ok(allowed.has(key), `unexpected key: ${key}`);
});

test("closed or expired permission records are not shown as pending by requests_read.py or requests.mjs (L1)", async (t) => {
  const { sanitizeSpoolRecord, selectPermissionRecord } = await import("../bridge/requests.mjs");
  const run = layout(t, events([terminal("t1", "claude", { status: { app: "claude-code", state: "blocked", kind: "permission" }, records: record(SID) })]));
  addToSession(run, SID, [["user", "Hello"]]);
  const spool = makeSpool(run);
  const oldId = "req_55555555555555555555555555555555";
  const closedId = "req_66666666666666666666666666666666";
  const expId = "req_77777777777777777777777777777777";
  const now = Date.now();
  // Newer closed record masks an older pending record (never fall back to the older record).
  writePermRec(spool, oldId, "t1", SID, { created_at: new Date(now - 5_000).toISOString(), expires_at: new Date(now + 60_000).toISOString(), arg: "old" });
  writePermRec(spool, closedId, "t1", SID, { status: "closed", created_at: new Date(now - 1_000).toISOString(), expires_at: new Date(now + 60_000).toISOString(), arg: "closed" });
  const afterClosed = JSON.parse(runList(run, { HERDR_CHAT_REQUESTS_DIR: spool }).stdout).terminals[0];
  assert.notEqual(afterClosed.requests[0].id, oldId);
  assert.notEqual(afterClosed.requests[0].id, closedId);
  assert.equal(sanitizeSpoolRecord({ id: closedId, session: SID, terminal: "t1", kind: "permission", status: "closed", tool: "Bash", arg: "x", arg_truncated: false, created_at: new Date(now).toISOString() }, "t1", SID), null);

  // Newer expired pending record is also never shown as pending.
  writePermRec(spool, expId, "t1", SID, { created_at: new Date(now).toISOString(), expires_at: new Date(now - 500).toISOString(), arg: "expired" });
  const afterExpired = JSON.parse(runList(run, { HERDR_CHAT_REQUESTS_DIR: spool }).stdout).terminals[0];
  assert.notEqual(afterExpired.requests[0].id, expId);
  assert.notEqual(afterExpired.requests[0].id, oldId);
  const expRec = sanitizeSpoolRecord({ id: expId, session: SID, terminal: "t1", kind: "permission", status: "pending", tool: "Bash", arg: "x", arg_truncated: false, created_at: new Date(now).toISOString(), expires_at: new Date(now - 500).toISOString() }, "t1", SID);
  assert.equal(selectPermissionRecord([expRec], { nowMs: now }), null);
});
