// node --test mods-local/chat-pane/test/bridge-commands.test.js
// The commands of the chat bridge (bridge/handlers.mjs, bridge/commands.mjs), with a fake `hc`
// function: the terminal of a new read decides, not the terminal that the stream showed before, a
// command acts only on the session that the stream showed when the bridge read it, and only while
// the agent itself is in front of the terminal.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { OTHER_SESSION_REASON, TERMINAL_UNREAD_REASON } from "../../_lib/stop.js";
import { newestUnansweredToolCall, parseTranscript } from "../../_lib/transcript.js";
import { CLAIM_MAX_AGE_MS, claimFolder, claimQuestion } from "../bridge/claim.mjs";
import { Commands } from "../bridge/commands.mjs";
import { lineId } from "../bridge/fit.mjs";
import {
  ANSWERED_REASON, ANSWER_SENT_REASON, BLOCKED_REASON, CUSTOM_TEXT_REASON, LATE_REASON, NO_OPEN_QUESTION_REASON,
  NO_PROMPT_REASON, NOT_AN_OPTION_REASON, OTHER_BLOCK_REASON, OTHER_MACHINE_REASON, OTHER_PROCESS_REASON,
  PI_KEYS_REASON, SCREEN_REASON, bindCommand, streamHandlers,
} from "../bridge/handlers.mjs";
import { appTerminal, liveTerminal } from "../bridge/terminals.mjs";
import { Thread } from "../bridge/thread.mjs";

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
  assert.equal(answer.reason, BLOCKED_REASON);
});

test("prompt.send runs no hc send when the record names another session than the stream", async () => {
  assert.equal((await promptSend(terminal("idle"))).sent, true, "the same send goes with the record of the stream");
  const { answer, sent } = await promptSend(terminal("idle", OTHER_SID));
  assert.equal(sent, false);
  assert.equal(answer.result, "refused");
  assert.equal(answer.reason, OTHER_SESSION_REASON);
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
  const output = { opened: true, opening: Promise.resolve(), write: (type, row) => answers.set(row.id, row) };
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
  assert.equal(answers.get("second").result, "refused");
  assert.equal(answers.get("second").reason, LATE_REASON);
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
  for (const [now, reason] of [
    [otherForeground, OTHER_PROCESS_REASON],
    [{ ...terminal("working"), address: "t9" }, TERMINAL_UNREAD_REASON],
  ]) {
    const { answer, stopped } = await stop(now);
    assert.equal(stopped, false);
    assert.equal(answer.result, "refused");
    assert.equal(answer.reason, reason);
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
  for (const [type, reason] of [["prompt.send", NO_PROMPT_REASON], ["turn.stop", OTHER_PROCESS_REASON]]) {
    assert.equal((await run(type, null)).acted, true, `${type} acts when the stream saw no change`);
    // Another program in another process, and another program in the agent's process (the same PID).
    for (const now of [VIM, { ...VIM, pid: CLAUDE.pid }]) {
      const { answer, acted } = await run(type, now);
      assert.equal(acted, false, `${type}, ${now.pid}`);
      assert.equal(answer.result, "refused", `${type}, ${now.pid}`);
      assert.equal(answer.reason, reason, `${type}, ${now.pid}`);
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
  for (const [type, reason] of [["prompt.send", NO_PROMPT_REASON], ["turn.stop", OTHER_PROCESS_REASON]]) {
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
      assert.equal(answer.reason, reason, `${type}: ${name}`);
    }
  }
});

// question.answer: a Claude Code terminal blocked on `kind`, and a stream whose session has one
// question that waits (item "q1", options Red and Blue) in turn 1 of the session and of the core.
const ITEM = "q1";
const COLOUR = { question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] };
const pendingTurns = (questions) => [{
  id: 1, notice: null, reply: null,
  items: [{
    kind: "tool", status: "running", itemKey: ITEM, id: "call-1",
    question: { tool: "AskUserQuestion", harness: "claude", state: "pending", answers: [], questions },
  }],
}];
// A terminal blocked on `kind` with the agent `harness` in front and its record of the session.
const blockedOn = (kind, harness = "claude") => {
  const now = terminal("blocked");
  if (harness !== "pi") return { ...now, turn: 1, status: { ...now.status, kind } };
  const app = "pi";
  return { ...now, turn: 1, foreground: { argv: ["/usr/bin/pi"], name: "pi", pid: 11, cwd: "/work" },
    status: { app, state: "blocked", kind }, records: { "desktop-chat": { ...now.records["desktop-chat"], app } } };
};
// The screen of Claude Code with that question (`hc read --json --lines 0`), the cursor on Red.
const RULE = "─".repeat(60);
const SCREEN = [RULE, " ☐ Colour", "", "Which colour?", "",
  "❯ 1. Red", "  2. Blue", "  3. Type something.", RULE, "  4. Chat about this", "",
  "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n");
// The same screen with the custom-answer field open: the cursor on row 3, with a draft in it.
const EDITOR_SCREEN = SCREEN.replace("❯ 1. Red", "  1. Red").replace("  3. Type something.", "❯ 3. abc");
// A claim folder whose parent is a private folder of the test.
const tmpClaims = () => join(mkdtempSync(join(tmpdir(), "claims-")), "claims");

// One stream of the session SID on t8: `fx.shown` is what it showed of "q1", `fx.keys` each
// `hc keys`, `fx.screen` the screen of `hc read` (or a function of the keys so far). The thread
// shows question.answered after `answerAfter` keys (never with 0). `fx.clock`: the fake clock of the
// handler, which each sleep moves on.
function answerStream({ kind = "question", shown = { open: true, answered: null, turn: 1 }, answerAfter = 1,
  claimFolder = tmpClaims(), harness = "claude", questions = [COLOUR], turns: customTurns = null, item = ITEM,
  screen = SCREEN, onKeys = null } = {}) {
  const live = seen(blockedOn(kind, harness));
  const turns = customTurns ?? pendingTurns(questions);
  if (!customTurns) turns[0].items[0].question.harness = harness;
  const base = session(live);
  const shownSession = { ...base, ready: 1, reader: { ...base.reader, parser: { turns }, sizeOnDisk: () => 300 } };
  const fx = { keys: [], screen, shown, live, session: shownSession, clock: 0 };
  const thread = { question: (each) => (each === item ? fx.shown : null) };
  fx.hcFn = async (args) => {
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify(blockedOn(kind, harness)), stderr: "" };
    if (args[0] === "read") {
      const text = typeof fx.screen === "function" ? fx.screen(fx.keys.map((each) => each.at(-1))) : fx.screen;
      return { code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text }), stderr: "" };
    }
    if (args[0] === "keys") {
      fx.keys.push(args);
      await onKeys?.(fx);
      if (fx.keys.length === answerAfter) {
        fx.shown = { open: true, answered: { state: "answered" }, answeredAt: fx.clock, turn: fx.shown?.turn ?? 1 };
      }
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "" };
  };
  fx.stream = () => ({ canSend: true, session: fx.session, live, thread });
  fx.handlers = streamHandlers({ stream: fx.stream, hcFn: fx.hcFn, claimFolder,
    now: () => fx.clock, sleep: async (ms) => { fx.clock += ms; } });
  fx.run = (fields) => fx.handlers["question.answer"]({ id: 1, type: "question.answer", item, ...fields },
    new AbortController().signal, bindCommand(fx.stream()));
  return fx;
}
async function answer(fields, options = {}) {
  const fx = answerStream(options);
  const result = await fx.run(fields);
  return { result, keys: fx.keys };
}
const pick = (label) => ({ answers: [{ question_index: 0, selected: [label] }] });
// What one `hc keys` call means: its terminal, its keys and its conditions (any order of flags).
function keysCall(args) {
  const end = args.indexOf("--");
  const flags = {};
  for (let i = 1; i < end; i += 1) {
    if (args[i].startsWith("--if-")) flags[args[i]] = args[++i];
  }
  return { terminal: args[end + 1], keys: args.slice(end + 2), flags };
}

test("question.answer sends the guarded digit of a single-select pick to Claude Code", async () => {
  const { result, keys } = await answer(pick("Blue"));
  assert.equal(result.result, "accepted");
  assert.equal(keys.length, 1);
  assert.deepEqual(keysCall(keys[0]), {
    terminal: "t8", keys: ["2"],
    flags: { "--if-blocked": "question", "--if-app": "claude-code", "--if-record": `desktop-chat=${SID}` },
  });
});

test("question.answer sends no key to a permission prompt, nor for an item that is not on the stream", async () => {
  const permission = await answer(pick("Red"), { kind: "permission" });
  assert.equal(permission.result.result, "refused");
  assert.equal(permission.result.reason, OTHER_BLOCK_REASON);
  assert.deepEqual(permission.keys, []);
  const noItem = await answer(pick("Red"), { shown: null });
  assert.equal(noItem.result.result, "refused");
  assert.equal(noItem.result.reason, NO_OPEN_QUESTION_REASON);
  assert.deepEqual(noItem.keys, []);
});

test("question.answer sends no key for a label that is no option or for custom text", async () => {
  for (const [fields, reason] of [
    [pick("Green"), NOT_AN_OPTION_REASON],
    [{ answers: [{ question_index: 0, selected: ["Red"], custom_text: "Blue" }] }, CUSTOM_TEXT_REASON],
  ]) {
    const { result, keys } = await answer(fields);
    assert.equal(result.result, "refused", JSON.stringify(fields));
    assert.equal(result.reason, reason, JSON.stringify(fields));
    assert.deepEqual(keys, [], JSON.stringify(fields));
  }
});

test("a second question.answer of the same item is refused and sends no key", async () => {
  // The first answer is unconfirmed: its key went, the stream shows no question.answered in time.
  const claimFolder = tmpClaims();
  const first = answerStream({ answerAfter: 0, claimFolder });
  assert.equal((await first.run(pick("Red"))).result, "unconfirmed");
  assert.equal(first.keys.length, 1);
  // A new stream of the same item (a reconnect) while the claim lasts.
  const again = answerStream({ claimFolder });
  const againResult = await again.run(pick("Red"));
  assert.equal(againResult.result, "refused");
  assert.equal(againResult.reason, ANSWER_SENT_REASON);
  assert.deepEqual(again.keys, []);
  // An item that the stream shows as answered.
  const answered = await answer(pick("Red"), { shown: { open: true, answered: { state: "answered" }, turn: 1 } });
  assert.equal(answered.result.result, "refused");
  assert.equal(answered.result.reason, ANSWERED_REASON);
  assert.deepEqual(answered.keys, []);
});

test("two independent streams answer one item: only one sends keys", async () => {
  const claimFolder = tmpClaims();
  const first = answerStream({ claimFolder });
  const second = answerStream({ claimFolder });
  const results = await Promise.all([first.run(pick("Blue")), second.run(pick("Red"))]);
  assert.equal(first.keys.length + second.keys.length, 1);
  assert.deepEqual(results.map((result) => result.result).sort(), ["accepted", "refused"]);
  assert.equal(results.find((result) => result.result === "refused").reason, ANSWER_SENT_REASON);
});

test("two streams with other XDG_RUNTIME_DIR and TMPDIR values get the one claim folder under the home", async () => {
  const root = mkdtempSync(join(tmpdir(), "claim-roots-"));
  const saved = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, TMPDIR: process.env.TMPDIR };
  const folders = [];
  try {
    for (const name of ["a", "b"]) {
      process.env.XDG_RUNTIME_DIR = join(root, `xdg-${name}`);
      process.env.TMPDIR = join(root, `tmp-${name}`);
      folders.push(claimFolder({ home: join(root, "home") }));
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const home = join(root, "home", ".local", "state", "herdr-app-claims", "question-claims");
  assert.deepEqual(folders, [home, home]);
});

test("a takeover of a stale claim whose taker process is gone is recovered; a live taker still holds it", async () => {
  const folder = tmpClaims();
  const key = { instanceKey: "k", session: ["s"], item: ITEM };
  const first = claimQuestion(key, { folder });
  const old = (Date.now() - CLAIM_MAX_AGE_MS - 60_000) / 1000;
  utimesSync(first.claim.path, old, old);
  const info = lstatSync(first.claim.path);
  // Nine takers (more than the old limit of eight) that made their marks and exited before they
  // removed the stale claim.
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  for (let n = 0; n < 9; n += 1) {
    writeFileSync(`${first.claim.path}.${info.ino}-${Math.trunc(info.mtimeMs)}.takeover.${n}`,
      JSON.stringify({ pid: dead, start: null, at: Date.now() }), { mode: 0o600 });
  }
  assert.ok(claimQuestion(key, { folder }).claim);
  assert.equal(first.claim.held(), false, "the old owner sees that it lost the claim");
  // The same file state with a taker that still runs: no second taker.
  const second = claimQuestion({ ...key, item: "q2" }, { folder });
  utimesSync(second.claim.path, old, old);
  const again = lstatSync(second.claim.path);
  writeFileSync(`${second.claim.path}.${again.ino}-${Math.trunc(again.mtimeMs)}.takeover.0`,
    JSON.stringify({ pid: process.pid, start: null, at: Date.now() }), { mode: 0o600 });
  assert.equal(claimQuestion({ ...key, item: "q2" }, { folder }).reason, "taken");
  // A young mark without readable contents holds too: it is not taken as abandoned.
  writeFileSync(`${second.claim.path}.${again.ino}-${Math.trunc(again.mtimeMs)}.takeover.0`, "", { mode: 0o600 });
  assert.equal(claimQuestion({ ...key, item: "q2" }, { folder }).reason, "taken");
});

// A call of two questions: Colour (single-select), then Features (multi-select, its last tab) with
// the commit row `Submit` of Claude Code 2.1.337. The screen of each step follows the keys so far;
// `wrongBox`: after the first digit of Features the screen shows another box checked.
const FEATURES = { question: "Enable features?", header: "Features", multiSelect: true,
  options: [{ label: "Cache" }, { label: "Audit" }, { label: "Tracing" }] };
const mixedScreen = (wrongBox) => (keys) => {
  const bar = (colour, features) => `←  ${colour} Colour  ${features} Features  ✔ Submit  →`;
  const foot = "Enter to select · Tab/Arrow keys to navigate · Esc to cancel";
  if (keys.length === 0) {
    return [RULE, bar("☐", "☐"), "Which colour?", "❯ 1. Red", "  2. Blue", "  3. Type something.", RULE,
      "  4. Chat about this", foot].join("\n");
  }
  if (keys.includes("tab")) {
    return [RULE, bar("☒", "☒"), "Review your answers", " ● Which colour?", "   → Blue", " ● Enable features?",
      "   → Cache, Tracing", "❯ 1. Submit answers", "  2. Cancel"].join("\n");
  }
  let toggled = keys.slice(1).map((digit) => Number(digit) - 1);
  if (wrongBox && toggled.length > 0) toggled = [1];
  const at = toggled.length ? toggled.at(-1) : 0;
  return [RULE, bar("☒", toggled.length ? "☒" : "☐"), "Enable features?",
    ...FEATURES.options.map(({ label }, i) => `${i === at ? "❯" : " "} ${i + 1}. [${toggled.includes(i) ? "✔" : " "}] ${label}`),
    "  4. [ ] Type something", "     Submit", RULE, "  5. Chat about this", foot].join("\n");
};

test("a mixed call whose last tab is a multi-select with Submit is answered, and no key goes to a wrong screen", async () => {
  const fields = { answers: [{ question_index: 0, selected: ["Blue"] }, { question_index: 1, selected: ["Cache", "Tracing"] }] };
  const plan = ["2", "1", "3", "tab", "enter"];
  const fx = answerStream({ questions: [COLOUR, FEATURES], screen: mixedScreen(false), answerAfter: plan.length });
  assert.equal((await fx.run(fields)).result, "accepted");
  assert.deepEqual(fx.keys.map((args) => keysCall(args).keys[0]), plan);
  // The boxes on the screen are not the ones of the digits sent: no further digit, Tab or Enter.
  const wrong = answerStream({ questions: [COLOUR, FEATURES], screen: mixedScreen(true), answerAfter: plan.length });
  assert.equal((await wrong.run(fields)).result, "unconfirmed");
  assert.deepEqual(wrong.keys.map((args) => keysCall(args).keys[0]), ["2", "1"]);
});

test("question.answer sends no digit while an editor is open in the question", async () => {
  // Claude Code: the custom-answer field holds a draft.
  const fx = answerStream();
  fx.screen = EDITOR_SCREEN;
  const result = await fx.run(pick("Blue"));
  assert.equal(result.result, "refused");
  assert.equal(result.reason, SCREEN_REASON);
  assert.deepEqual(fx.keys, []);
});

test("question.answer refuses Pi with PI_KEYS_REASON and sends no key", async () => {
  const { result, keys } = await answer(pick("Blue"), { harness: "pi" });
  assert.equal(result.result, "refused");
  assert.equal(result.reason, PI_KEYS_REASON);
  assert.deepEqual(keys, []);
});

test("an answer is not accepted when the session starts again with the same item ID", async () => {
  // The key goes; then the session file starts again (only the ready generation changes) and its
  // new thread shows "q1" answered.
  const fx = answerStream({ onKeys: (now) => { now.session.ready = 2; } });
  const result = await fx.run(pick("Blue"));
  assert.equal(fx.keys.length, 1);
  assert.equal(result.result, "unconfirmed");
});

test("a question asked in a continued notice turn is answerable via Thread, and an interrupted or superseded turn stays refused", async () => {
  const questionMsg = (id, callId) => JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-06T15:49:00.000Z",
    message: {
      id,
      role: "assistant",
      stop_reason: "tool_use",
      content: [{
        type: "tool_use",
        id: callId,
        name: "AskUserQuestion",
        input: { questions: [COLOUR] },
      }],
    },
  });
  const shownFromThread = (turns, itemKey) => {
    const thread = new Thread({ write() {} });
    thread.start(turns);
    thread.write(turns, () => false);
    return thread.question(lineId(itemKey));
  };
  const priorTurn = [
    JSON.stringify({ type: "user", timestamp: "2026-12-06T15:48:00.000Z", message: { role: "user", content: "Start job" } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-12-06T15:48:05.000Z", message: { id: "m0", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Started." }] } }),
  ];

  // Background task ended (<task-notification>), continued by the agent with AskUserQuestion.
  const taskNoticeLines = [
    ...priorTurn,
    JSON.stringify({ type: "user", timestamp: "2026-12-06T15:48:50.000Z", message: { role: "user", content: "<task-notification><status>completed</status></task-notification>" } }),
    questionMsg("m1", "tu_bg_q1"),
  ];
  const bgSnap = parseTranscript(taskNoticeLines);
  const bgCall = newestUnansweredToolCall(bgSnap.turns);
  assert.equal(bgCall?.id, "tu_bg_q1");
  const bgShown = shownFromThread(bgSnap.turns, bgCall.itemKey);
  assert.equal(bgShown?.open, true);
  const bgAnswer = await answer(pick("Blue"), {
    turns: bgSnap.turns,
    item: lineId(bgCall.itemKey),
    shown: bgShown,
  });
  assert.equal(bgAnswer.result.result, "accepted");
  assert.equal(bgAnswer.keys.length, 1);

  // Conversation compacted (isCompactSummary), continued by the agent with AskUserQuestion.
  const cmpSnap = parseTranscript([
    ...priorTurn,
    JSON.stringify({ type: "user", isCompactSummary: true, timestamp: "2026-12-06T15:48:50.000Z", message: { role: "user", content: "Summary of earlier work." } }),
    questionMsg("m2", "tu_cmp_q1"),
  ]);
  assert.equal(newestUnansweredToolCall(cmpSnap.turns)?.id, "tu_cmp_q1");

  // Interrupted turn after the question: newestUnansweredToolCall is null and question.answer refuses.
  const interruptedSnap = parseTranscript([
    ...taskNoticeLines,
    JSON.stringify({ type: "user", timestamp: "2026-12-06T15:49:10.000Z", message: { role: "user", content: "[Request interrupted by user]" } }),
  ]);
  assert.equal(newestUnansweredToolCall(interruptedSnap.turns), null);
  const interruptedAnswer = await answer(pick("Blue"), {
    turns: interruptedSnap.turns,
    item: lineId(bgCall.itemKey),
    shown: bgShown,
  });
  assert.equal(interruptedAnswer.result.result, "refused");
  assert.equal(interruptedAnswer.result.reason, NO_OPEN_QUESTION_REASON);
  assert.deepEqual(interruptedAnswer.keys, []);

  // A tool call that arrives inside an interrupted turn is still refused.
  const interruptedCallSnap = parseTranscript([
    ...priorTurn,
    JSON.stringify({ type: "user", timestamp: "2026-12-06T15:49:10.000Z", message: { role: "user", content: "[Request interrupted by user]" } }),
    questionMsg("m3", "tu_int_q1"),
  ]);
  assert.equal(newestUnansweredToolCall(interruptedCallSnap.turns), null);
  const intItem = interruptedCallSnap.turns.at(-1).items[0];
  const intShown = shownFromThread(interruptedCallSnap.turns, intItem.itemKey);
  const intAnswer = await answer(pick("Blue"), {
    turns: interruptedCallSnap.turns,
    item: lineId(intItem.itemKey),
    shown: intShown,
  });
  assert.equal(intAnswer.result.result, "refused");
  assert.equal(intAnswer.result.reason, NO_OPEN_QUESTION_REASON);
  assert.deepEqual(intAnswer.keys, []);

  // Trailing empty notice turns after an earlier question never walk back to it.
  const oldQuestion = [
    JSON.stringify({ type: "user", timestamp: "2026-12-06T15:48:00.000Z", message: { role: "user", content: "Ask me" } }),
    questionMsg("m4", "tu_old_q1"),
  ];
  for (const trailing of [
    JSON.stringify({ type: "user", timestamp: "2026-12-06T15:48:50.000Z", message: { role: "user", content: "<task-notification><status>completed</status></task-notification>" } }),
    JSON.stringify({ type: "chat_pane_skipped", reason: "long_entry" }),
  ]) {
    const snap = parseTranscript([...oldQuestion, trailing]);
    assert.equal(newestUnansweredToolCall(snap.turns), null);
  }
});

test("non-coordinator and non-Claude remote streams refuse commands with other_machine and call no hc or claim", async () => {
  const cases = [
    { name: "remote Claude worker", terminal: { ...blockedOn("question"), address: "otherhost/t2b", labels: { "skill.role": "worker" } }, harness: "claude" },
    { name: "remote Claude with no role", terminal: { ...blockedOn("question"), address: "otherhost/t2c", labels: {} }, harness: "claude" },
    { name: "remote Pi coordinator", terminal: { ...blockedOn("question", "pi"), address: "otherhost/t2d", labels: { "skill.role": "coordinator" } }, harness: "pi" },
  ];
  for (const each of cases) {
    const live = seen(each.terminal);
    const turns = pendingTurns([COLOUR]);
    turns[0].items[0].question.harness = each.harness;
    const base = session(live);
    const shownSession = { ...base, ready: 1, reader: { ...base.reader, parser: { turns }, sizeOnDisk: () => 300 } };
    const thread = { question: (item) => (item === ITEM ? { open: true, answered: null, turn: 1 } : null) };
    const hcCalls = [];
    const claimFolder = tmpClaims();
    const stream = () => ({ canSend: false, session: shownSession, live, thread });
    const handlers = streamHandlers({
      stream,
      hcFn: async (args) => {
        hcCalls.push(args);
        return { code: 0, stdout: "{}", stderr: "" };
      },
      claimFolder,
      remote: true,
    });
    const bound = bindCommand(stream());
    const signal = new AbortController().signal;
    for (const command of [
      { id: "c1", type: "prompt.send", text: "Hello" },
      { id: "c2", type: "turn.stop" },
      { id: "c3", type: "question.answer", item: ITEM, ...pick("Blue") },
    ]) {
      const res = await handlers[command.type](command, signal, bound);
      assert.deepEqual(res, { result: "refused", reason: OTHER_MACHINE_REASON }, `${each.name}: ${command.type}`);
    }
    assert.deepEqual(hcCalls, [], each.name);
    assert.equal(existsSync(claimFolder) ? readdirSync(claimFolder).length : 0, 0, each.name);
  }
});

test("each key of a remote coordinator question.answer goes to <machine>/t.. with core conditions", async () => {
  const remoteTerm = {
    ...blockedOn("question"),
    address: "otherhost/t2a",
    labels: { "skill.role": "coordinator" },
  };
  const live = seen(remoteTerm);
  const fields = { answers: [{ question_index: 0, selected: ["Blue"] }, { question_index: 1, selected: ["Cache", "Tracing"] }] };
  const plan = ["2", "1", "3", "tab", "enter"];
  const turns = pendingTurns([COLOUR, FEATURES]);
  const head = { bytes: 42, sha256: "a".repeat(64) };
  const verified = { ...FILE, head };
  let checkCount = 0;
  // checkCount at the last screen read, and per key: a checkFile ran after that read and before the key.
  let checkAtRead = 0;
  const checkedBeforeKey = [];
  const shownSession = {
    live: true,
    ready: 1,
    target: live.target,
    reader: {
      file: { path: FILE.path, fileId: FILE.file_id },
      offset: 300,
      parser: { turns },
      verify: async () => verified,
      checkFile: async (target, file, checkedHead, { exactSize } = {}) => {
        assert.equal(target.machine, "otherhost");
        assert.equal(file.path, FILE.path);
        assert.deepEqual(checkedHead, head);
        assert.equal(exactSize, true);
        checkCount += 1;
        return null;
      },
    },
  };
  const fx = {
    keys: [],
    shown: { open: true, answered: null, turn: 1 },
    clock: 0,
  };
  const thread = { question: (item) => (item === ITEM ? fx.shown : null) };
  const screenOf = mixedScreen(false);
  const hcFn = async (args) => {
    if (args[0] === "get") {
      assert.equal(args.at(-1), "otherhost/t2a");
      return { code: 0, stdout: JSON.stringify(remoteTerm), stderr: "" };
    }
    if (args[0] === "read") {
      assert.equal(args.at(-1), "otherhost/t2a");
      checkAtRead = checkCount;
      const text = screenOf(fx.keys.map((each) => each.at(-1)));
      return { code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text }), stderr: "" };
    }
    if (args[0] === "keys") {
      // The checks before this key read the screen of its step, then ran a fresh checkFile.
      checkedBeforeKey.push(checkCount > checkAtRead);
      fx.keys.push(args);
      if (fx.keys.length === plan.length) {
        fx.shown = { open: true, answered: { state: "answered" }, answeredAt: fx.clock, turn: 1 };
      }
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "" };
  };
  const stream = () => ({ canSend: true, session: shownSession, live, thread });
  const handlers = streamHandlers({
    stream,
    hcFn,
    claimFolder: tmpClaims(),
    now: () => fx.clock,
    sleep: async (ms) => { fx.clock += ms; },
    remote: true,
  });
  const res = await handlers["question.answer"](
    { id: "r1", type: "question.answer", item: ITEM, ...fields },
    new AbortController().signal,
    bindCommand(stream()),
  );
  assert.equal(res.result, "accepted");
  assert.equal(fx.keys.length, plan.length);
  assert.deepEqual(checkedBeforeKey, plan.map(() => true), "a fresh checkFile runs after the screen read of each key");
  for (let i = 0; i < plan.length; i += 1) {
    assert.deepEqual(keysCall(fx.keys[i]), {
      terminal: "otherhost/t2a",
      keys: [plan[i]],
      flags: { "--if-blocked": "question", "--if-app": "claude-code", "--if-record": `desktop-chat=${SID}` },
    });
  }
});
