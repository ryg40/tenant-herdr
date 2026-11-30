// node --test mods-local/_lib/test/send-safety.test.js
// Follow-up sends: the chat types only into an agent that reports a state a message may go in,
// with the core's `--if` conditions (state, app, session record), and never into a guessed Pi session.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { deliverChecked } from "../deliver.js";
import { sendMessage } from "../send.js";
// The target that the chat pane resolves from the terminal list (target.js stays in chat-pane).
import { resolveBoundTarget } from "../../chat-pane/target.js";

const READER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "chat_read.py");
const FILE = { ok: true, path: "/s/a.jsonl", file_id: "1:2", reason: null, guessed: false };
const EXPECT = { path: FILE.path, fileId: FILE.file_id };
const SID = "0d5c4e6a-2f1b-4c9e-9a57-3b2f8e1c7d40";
// A Claude Code chat whose terminal reports the desktop-chat record of its session.
const ready = (over = {}) => ({
  kind: "ready", agent: "claude", status: "idle", reportedState: "idle", reportedApp: "claude-code", instanceKey: "k1", address: "t8",
  sessionId: SID, recordTitle: SID, ...over,
});
// The options of an `hc send` call before its `--`, as option -> values.
function options(args) {
  const out = {};
  const head = args.slice(0, args.indexOf("--"));
  for (let i = 0; i < head.length; i += 1) {
    if (!head[i].startsWith("--")) continue;
    const value = head[i + 1] !== undefined && !head[i + 1].startsWith("--") ? head[i + 1] : true;
    (out[head[i]] ??= []).push(value);
  }
  return out;
}

// A stand-in for herdr-core (input.rs send_message): a blocked agent refuses with exit 9; `--if
// <state>` types only while the terminal still reports exactly that state, else exit 10.
function fakeCore(status) {
  const core = { status, typed: [], calls: [] };
  core.hcFn = async (args) => {
    core.calls.push(args);
    const at = args.indexOf("--if");
    const want = at === -1 || at > args.indexOf("--") ? null : args[at + 1];
    if (core.status === "blocked") {
      const error = { kind: "blocked", message: "t8 is blocked (permission)", hint: "read its screen first" };
      return { code: 9, stdout: "", stderr: JSON.stringify({ error }) };
    }
    if (want && core.status !== want) {
      const error = { kind: "status_mismatch", message: `t8 is ${core.status ?? "silent"}, not ${want}`, hint: "nothing was typed" };
      return { code: 10, stdout: "", stderr: JSON.stringify({ error }) };
    }
    core.typed.push(args[args.length - 1]);
    // The receipt of a send (herdr-core SendResult).
    return { code: 0, stdout: JSON.stringify({ held_ms: 0, hold_reason: null, started: true, status: core.status, turn: 0 }), stderr: "" };
  };
  return core;
}

async function deliverTo(target, { verify = async () => FILE, current = () => target } = {}) {
  const sent = [];
  const out = await deliverChecked({
    target, text: "more", expect: EXPECT, verify, current,
    send: async (...args) => { sent.push(args); return { ok: true }; },
  });
  return { out, sent };
}

test("a follow-up goes nowhere while the agent reports blocked, nothing, or an unknown state", async () => {
  for (const reportedState of ["blocked", null, undefined, "starting", "exited", ""]) {
    const { out, sent } = await deliverTo(ready({ reportedState, status: "idle" }));
    assert.equal(out.sent, false, `state ${reportedState}`);
    assert.deepEqual(sent, [], `state ${reportedState}`);
  }
  // A live agent program with no report (before its first one, or after it cleared it to exit)
  // reads "idle" as its status, but reports no state: nothing goes.
  const terminals = [{ address: "t8", state: "live", pid: 10, created_ms: 1, status: null, report: null,
    foreground: { argv: ["claude"], pid: 11 } }];
  const silent = resolveBoundTarget({ mode: "terminal", address: "t8" }, { terminals, panes: [], agents: [] });
  const { out, sent } = await deliverTo(silent);
  assert.equal(out.sent, false);
  assert.deepEqual(sent, []);
});

test("idle and working go with `hc send --if`, and its exit 10 is a refusal with nothing typed", async () => {
  for (const state of ["idle", "working"]) {
    const core = fakeCore(state);
    const res = await sendMessage({ address: "t8", text: "hi", condition: { state, app: "claude-code" }, hcFn: core.hcFn });
    assert.equal(res.ok, true);
    const args = core.calls[0];
    const options = args.slice(0, args.indexOf("--"));
    assert.equal(options[options.indexOf("--if") + 1], state);
  }
  // The agent starts a turn after the chat's last check: the core refuses, nothing is typed, and
  // the chat knows that the message did not go in (not "unconfirmed").
  const core = fakeCore("idle");
  const target = ready();
  const delivery = await deliverChecked({
    target, text: "hi", expect: EXPECT, verify: async () => FILE, current: () => target,
    send: (address, text, condition) => {
      core.status = "working";
      return sendMessage({ address, text, condition, hcFn: core.hcFn });
    },
  });
  assert.equal(delivery.result.ok, false);
  assert.equal(delivery.result.unconfirmed, false);
  assert.deepEqual(core.typed, []);
  // A condition that the core does not take, or none, sends nothing at all.
  for (const condition of [{ state: "blocked", app: "claude-code" }, { state: "", app: "claude-code" }, { state: "idle", app: null }, null]) {
    const other = fakeCore("idle");
    const res = await sendMessage({ address: "t8", text: "hi", condition, hcFn: other.hcFn });
    assert.equal(res.ok, false);
    assert.deepEqual(other.calls, []);
  }
});

test("done goes with --if done, the app and the session record, and exit 10 or exit 2 sends nothing", async () => {
  const id = SID;
  const target = ready({ reportedState: "done", status: "done" });
  for (const [code, kind] of [[10, "status_mismatch"], [2, null]]) {
    const calls = [];
    // exit 10: the core's check failed as typing started; exit 2: an hc without these options.
    const hcFn = async (args) => {
      calls.push(args);
      return { code, stdout: "", stderr: kind ? JSON.stringify({ error: { kind, message: "t8 is idle, not done" } }) : "error: unknown option" };
    };
    const delivery = await deliverChecked({
      target, text: "-x more", expect: EXPECT, verify: async () => FILE, current: () => target,
      send: (address, text, condition) => sendMessage({ address, text, condition, hcFn }),
    });
    assert.equal(calls.length, 1, `exit ${code}: one send, never a send without the conditions`);
    const args = calls[0];
    assert.equal(args[0], "send");
    const named = options(args);
    assert.deepEqual(named["--if"], ["done"]);
    assert.deepEqual(named["--if-app"], ["claude-code"]);
    assert.deepEqual(named["--if-record"], [`desktop-chat=${id}`]);
    assert.deepEqual(args.slice(args.indexOf("--")), ["--", "t8", "-x more"]);
    assert.equal(delivery.result.ok, false, `exit ${code}`);
    assert.equal(delivery.result.unconfirmed, false, `exit ${code}`);
    // A refusal that tells the owner why (exit 2: an hc to update), in any words.
    assert.equal(typeof delivery.result.error, "string", `exit ${code}`);
    assert.ok(delivery.result.error.trim(), `exit ${code}`);
  }
});

test("a lost reply from another machine is not confirmed, and the same error for a local terminal is a refusal", async () => {
  // herdr-core remote.rs: the line to the other machine dropped after the call went out.
  const error = { kind: "unavailable", message: "lost the line to otherbox during the call", hint: "it may have happened there; check, then retry" };
  const send = (address) => sendMessage({ address, text: "more", condition: { state: "done", app: "claude-code" },
    hcFn: async () => ({ code: 5, stdout: "", stderr: JSON.stringify({ error }) }) });
  const remote = await send("otherbox/t8");
  assert.equal(remote.ok, false);
  assert.equal(remote.unconfirmed, true);
  // The core's hint stays: it says what to check before another send.
  assert.ok(remote.detail.includes(error.hint), remote.detail);
  const local = await send("t8");
  assert.equal(local.ok, false);
  assert.equal(local.unconfirmed, false);
});

test("a follow-up sends nothing when the terminal instance, the chat's target or the session file changed", async () => {
  // Control: an unchanged target goes one time.
  const control = await deliverTo(ready());
  assert.equal(control.out.sent, true);
  assert.equal(control.sent.length, 1);
  // The core checks state, app and record, not these: the chat's own check before the send must.
  const changes = {
    "another terminal instance": { current: () => ready({ instanceKey: "k2" }) },
    "no current target": { current: () => null },
    "another session file identity": { verify: async () => ({ ...FILE, file_id: "1:3" }) },
  };
  for (const [name, change] of Object.entries(changes)) {
    const { out, sent } = await deliverTo(ready(), change);
    assert.equal(out.sent, false, name);
    assert.deepEqual(sent, [], name);
  }
});

test("a Claude Code follow-up with no desktop-chat record sends nothing", async () => {
  // A menu chat whose terminal reports done but no record (no hook, or /clear without one): the
  // launch ID's file still verifies, yet nothing proves that this session runs in the terminal.
  const binding = { mode: "pane", ref: { tab: "tb8", pane: "p8", terminal: "t8", agent: "claude", sessionId: SID } };
  const panes = [{ tab: "tb8", pane: "p8", terminal: "t8" }];
  const terminals = [{ address: "t8", state: "live", pid: 10, created_ms: 1, status: { state: "done", app: "claude-code" },
    report: { state: "done", app: "claude-code" }, foreground: { argv: ["claude"], pid: 11 } }];
  const target = resolveBoundTarget(binding, { terminals, panes, agents: [] });
  assert.equal(target.kind, "ready");
  const core = fakeCore("done");
  const delivery = await deliverChecked({
    target, text: "more", expect: EXPECT, verify: async () => FILE, current: () => target,
    send: (address, text, condition) => sendMessage({ address, text, condition, hcFn: core.hcFn }),
  });
  assert.equal(delivery.sent, false);
  assert.deepEqual(core.calls, []);
});

test("a Pi chat attached by hand sends nothing past a record that conflicts with its thread", async () => {
  const pi = (records) => [{ address: "t8", state: "live", pid: 10, created_ms: 1, status: { state: "done", app: "pi" },
    report: { state: "done", app: "pi" }, foreground: { argv: ["pi"], pid: 11 }, ...(records ? { records } : {}) }];
  const resolve = (records) => resolveBoundTarget({ mode: "terminal", address: "t8" }, { terminals: pi(records), panes: [], agents: [] });
  const record = (over) => ({ "desktop-chat": { app: "pi", title: "other", msg: "/s/other.jsonl", ...over } });
  const cases = {
    // The terminal's record is not a Pi session that the reader can verify.
    "a record of another app": { target: resolve(record({ app: "claude-code" })) },
    "a record with no absolute path": { target: resolve(record({ msg: "other.jsonl" })) },
    // The chat checked a thread before the terminal reported its record; the record names a session.
    "a record that came after the checked thread": { target: resolve(null), current: () => resolve(record({})) },
  };
  for (const [name, c] of Object.entries(cases)) {
    const sent = [];
    const out = await deliverChecked({
      target: c.target, text: "more", expect: EXPECT, verify: async () => FILE, current: c.current ?? (() => c.target),
      send: async (...a) => { sent.push(a); return { ok: true }; },
    });
    assert.equal(out.sent, false, name);
    assert.deepEqual(sent, [], name);
  }
});

test("the real reader marks a lone unrelated Pi session of the folder as guessed, and Send refuses it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "chat-send-guess-"));
  try {
    const cwd = path.join(home, "repo");
    fs.mkdirSync(cwd);
    // One Pi session of another Pi in the same folder, started after the terminal. No saved
    // record names this terminal, so only the folder and time fallback can find it.
    const dir = path.join(home, ".pi", "agent", "sessions", `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    fs.mkdirSync(dir, { recursive: true });
    const header = JSON.stringify({ type: "session", version: 3, id: "other", cwd, timestamp: new Date().toISOString() });
    fs.writeFileSync(path.join(dir, "other.jsonl"), `${header}\n`);
    const env = {
      ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, "state"),
      HERDR_SKILL_STATE_DIR: path.join(home, "state", "herdr-skill"), PI_CODING_AGENT_DIR: "",
    };
    const args = ["--agent", "pi", "--address", "t9", "--cwd", cwd, "--created-ms", String(Date.now() - 60_000)];
    const read = (extra) => JSON.parse(execFileSync("python3", ["-I", READER, ...args, ...extra], { encoding: "utf-8", env }));
    const res = read([]);
    assert.equal(res.ok, true);
    assert.ok(res.path);
    assert.equal(res.guessed, true);

    const target = ready({ agent: "pi" });
    const sent = [];
    const out = await deliverChecked({
      target, text: "hi", expect: { path: res.path, fileId: res.file_id },
      verify: async () => read(["--verify-only"]), current: () => target,
      send: async (...a) => { sent.push(a); return { ok: true }; },
    });
    assert.equal(out.sent, false);
    assert.deepEqual(sent, []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the real reader gives a saved Pi record write access only for the terminal that it was written for", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "chat-send-record-"));
  try {
    fs.mkdirSync(path.join(home, "repo"));
    const cwd = fs.realpathSync(path.join(home, "repo"));
    const dir = path.join(home, ".pi", "agent", "sessions", `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    // The Herdr skill saved this session for t9 310 s ago; its Pi wrote the file 300 s ago.
    const file = path.join(dir, "old.jsonl");
    const header = JSON.stringify({ type: "session", version: 3, id: "old", cwd, timestamp: new Date(now - 300_000).toISOString() });
    fs.writeFileSync(file, `${header}\n`);
    fs.utimesSync(file, (now - 300_000) / 1000, (now - 300_000) / 1000);
    const stateDir = path.join(home, "state", "herdr-skill");
    fs.mkdirSync(path.join(stateDir, "panes"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "panes", "t9.json"), JSON.stringify({
      pane_id: "t9", name: "pi-worker", harness: "pi", backend: "herdr-core", created_at_epoch: (now - 310_000) / 1000,
      pi_session: { pane_id: "t9", path: file, cwd, saved_at_epoch: (now - 300_000) / 1000 },
    }));
    const env = {
      ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, "state"),
      HERDR_SKILL_STATE_DIR: stateDir, PI_CODING_AGENT_DIR: "",
    };
    const read = (createdMs, extra = []) => JSON.parse(execFileSync("python3", ["-I", READER,
      "--agent", "pi", "--address", "t9", "--name", "pi-worker", "--cwd", cwd, "--created-ms", String(createdMs), ...extra,
    ], { encoding: "utf-8", env }));
    for (const extra of [[], ["--verify-only"]]) {
      // The terminal that the record was written for (315 s old): the thread stays writable.
      const current = read(now - 315_000, extra);
      assert.equal(current.ok, true);
      assert.equal(current.path, fs.realpathSync(file));
      assert.equal(current.guessed, false);
      // A new terminal at the same address (10 s old): the old record gives it no writable thread.
      const reused = read(now - 10_000, extra);
      assert.equal(reused.ok, true);
      assert.ok(reused.path === null || reused.guessed === true, JSON.stringify(reused));
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
