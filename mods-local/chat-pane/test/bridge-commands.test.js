// node --test mods-local/chat-pane/test/bridge-commands.test.js
// The commands of the chat bridge (bridge/handlers.mjs, bridge/commands.mjs), with a fake `hc`
// function: the terminal of a new read decides, not the terminal that the stream showed before, a
// command acts only on the session that the stream showed when the bridge read it, and only while
// the agent itself is in front of the terminal.
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { Commands } from "../bridge/commands.mjs";
import { bindCommand, streamHandlers } from "../bridge/handlers.mjs";
import { appTerminal, liveTerminal } from "../bridge/terminals.mjs";

const SID = "7b8f4a21-3d19-4c6e-8b5a-91d2e3f4a501";
const OTHER_SID = "c0a1f6d2-52b7-4e0f-9c3d-5f6e7a8b9c02";
const FILE = { ok: true, path: "/h/.claude/projects/p/a.jsonl", file_id: "1:2", size: 300, guessed: false };

// A Claude Code terminal as `hc get` gives it, in `state`, with the desktop-chat record of `sid`.
const terminal = (state, sid = SID) => ({
  address: "t8", state: "live", created_ms: 1, pid: 10, status: { app: "claude-code", state },
  records: { "desktop-chat": { app: "claude-code", state: "idle", title: sid, msg: FILE.path } },
  foreground: { argv: ["/usr/bin/claude"], name: "claude", pid: 11, cwd: "/work" },
});
const CLAUDE = terminal("working").foreground;
const VIM = { argv: ["/usr/bin/vim"], name: "vim", pid: 12, cwd: "/work" };

// What the stream saw run in a terminal (`hc get` shape), as stream.mjs keeps it.
const seen = (now, before = null) => liveTerminal(appTerminal(now), before);
// A session of the stream after its session.ready, whose target is the one of `live`.
const session = (live) => ({
  live: true,
  target: live.target,
  reader: { file: { path: FILE.path, fileId: FILE.file_id }, offset: 300, verify: async () => FILE, onDisk: () => true },
});
// A fake `hc`: `get` gives what `now()` gives, after `wait`; each other call is logged in `acts`.
function fakeHc(now, acts, wait = null) {
  return async (args) => {
    if (args[0] === "get") {
      await wait?.();
      return { code: 0, stdout: JSON.stringify(now()), stderr: "" };
    }
    acts.push(args[0]);
    const reply = args[0] === "send" ? { turn: 1, status: "working", started: true } : { outcome: "stopped", key: "esc" };
    return { code: 0, stdout: JSON.stringify(reply), stderr: "" };
  };
}
// Runs one command of `type` on a stream that gives `stream()`; true when `hc send` or `hc interrupt` ran.
async function act(type, stream, hcNow, acts = [], wait = null) {
  const handlers = streamHandlers({ stream, hcFn: fakeHc(hcNow, acts, wait) });
  const answer = await handlers[type]({ id: 1, type, text: "Hello" }, new AbortController().signal, bindCommand(stream()));
  return { answer, acted: acts.some((name) => name === "send" || name === "interrupt") };
}

// prompt.send to a stream of the session SID whose terminal was `working`, while a new read of the
// terminal gives `now`. Its answer, and whether `hc send` ran.
async function promptSend(now) {
  const live = seen(terminal("working"));
  const shown = session(live);
  const { answer, acted } = await act("prompt.send", () => ({ canSend: true, session: shown, live }), () => now);
  return { answer, sent: acted };
}

test("prompt.send runs no hc send while the agent is blocked", async () => {
  assert.equal((await promptSend(terminal("working"))).sent, true, "the same send goes while it works");
  const { answer, sent } = await promptSend(terminal("blocked"));
  assert.equal(sent, false);
  assert.equal(answer.result, "refused");
});

test("prompt.send runs no hc send when the record names another session than the stream", async () => {
  assert.equal((await promptSend(terminal("idle"))).sent, true, "the same send goes with the record of the stream");
  const { answer, sent } = await promptSend(terminal("idle", OTHER_SID));
  assert.equal(sent, false);
  assert.equal(answer.result, "refused");
});

async function until(done) {
  for (let i = 0; i < 1_000 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.ok(done());
}

test("a prompt read while the stream showed one session runs no hc send after the stream moved to another", async () => {
  const lives = { [SID]: seen(terminal("working", SID)), [OTHER_SID]: seen(terminal("working", OTHER_SID)) };
  const sessions = { [SID]: session(lives[SID]), [OTHER_SID]: session(lives[OTHER_SID]) };
  let shown = SID;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const sent = [];
  const hcFn = async (args) => {
    // The terminal names the session that the stream shows.
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify(terminal("idle", shown)), stderr: "" };
    sent.push(args.at(-1));
    if (sent.length === 1) await held;
    return { code: 0, stdout: JSON.stringify({ turn: 1, status: "idle", started: true }), stderr: "" };
  };
  const stream = () => ({ canSend: true, session: sessions[shown], live: lives[shown] });
  const answers = new Map();
  const output = { opened: true, opening: Promise.resolve(), write: (type, row) => answers.set(row.id, row.result) };
  const commands = new Commands(output, streamHandlers({ stream, hcFn }), { bind: () => bindCommand(stream()) });
  const input = new PassThrough();
  const reading = commands.read(input);
  const line = (id) => `${JSON.stringify({ id, type: "prompt.send", text: id })}\n`;
  // Both come while the stream shows SID; the first send waits in the core.
  input.write(line("first") + line("second"));
  await until(() => sent.length === 1);
  shown = OTHER_SID;
  release();
  input.end(line("third"));
  await reading;
  await until(() => ["first", "second", "third"].every((id) => answers.has(id)));
  assert.deepEqual(sent, ["first", "third"], "a prompt read under the new session goes");
  assert.equal(answers.get("second"), "refused");
});

test("turn.stop runs no hc interrupt when the new read shows another foreground process or another address", async () => {
  const stop = async (now) => {
    const live = seen(terminal("working"));
    const shown = session(live);
    const { answer, acted } = await act("turn.stop", () => ({ canSend: true, session: shown, live }), () => now);
    return { answer, stopped: acted };
  };
  assert.equal((await stop(terminal("working"))).stopped, true, "the key goes to the agent of the stream");
  // A program that took the agent's place still has the agent's report and record.
  const otherForeground = { ...terminal("working"), foreground: { argv: ["/usr/bin/vim"], name: "vim", pid: 12, cwd: "/work" } };
  for (const now of [otherForeground, { ...terminal("working"), address: "t9" }]) {
    const { answer, stopped } = await stop(now);
    assert.equal(stopped, false);
    assert.equal(answer.result, "refused");
  }
});

test("a held hc get reply does not win over a foreground change that the stream saw: no hc send and no hc interrupt", async () => {
  // `now`: the process in front that the stream sees while the reply waits, or null for no change.
  const run = async (type, now) => {
    let live = seen(terminal("working"));
    const shown = session(live);
    let asked = false;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    // The reply holds the terminal of the moment of the read: the agent in front.
    const answering = act(type, () => ({ canSend: true, session: shown, live }), () => terminal("working"), [], () => {
      asked = true;
      return held;
    });
    await until(() => asked);
    if (now) live = seen({ ...terminal("working"), foreground: now }, live);
    release();
    return answering;
  };
  for (const type of ["prompt.send", "turn.stop"]) {
    assert.equal((await run(type, null)).acted, true, `${type} acts when the stream saw no change`);
    // Another program in another process, and another program in the agent's process (the same PID).
    for (const now of [VIM, { ...VIM, pid: CLAUDE.pid }]) {
      const { answer, acted } = await run(type, now);
      assert.equal(acted, false, `${type}, ${now.pid}`);
      assert.equal(answer.result, "refused", `${type}, ${now.pid}`);
    }
  }
});

test("a process in front that is not the agent, with the agent's old report and record, gets no hc send and no hc interrupt", async () => {
  // `before`: the process in front that the stream saw; `now`: the one of the new read.
  const run = (type, before, now) => {
    const live = seen({ ...terminal("working"), foreground: before });
    const shown = session(live);
    return act(type, () => ({ canSend: true, session: shown, live }), () => ({ ...terminal("working"), foreground: now }));
  };
  for (const type of ["prompt.send", "turn.stop"]) {
    assert.equal((await run(type, CLAUDE, CLAUDE)).acted, true, `${type} goes to the agent in front`);
    const cases = {
      "another program in front at both reads": [VIM, VIM],
      "another program in the agent's process (the same PID)": [CLAUDE, { ...VIM, pid: CLAUDE.pid }],
      "no process in front at both reads": [null, null],
    };
    for (const [name, [before, now]] of Object.entries(cases)) {
      const { answer, acted } = await run(type, before, now);
      assert.equal(acted, false, `${type}: ${name}`);
      assert.equal(answer.result, "refused", `${type}: ${name}`);
    }
  }
});
