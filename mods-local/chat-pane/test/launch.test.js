// node --test mods-local/chat-pane/
// The first Send of a draft Desktop Chat: it starts the agent once, with the message after `--`.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DraftLaunch, draftTabToClose, launchAgentChat, launchArgv } from "../startup.js";
import { createSentRecord, beginSentMessage, endSentMessage, findSentMessage } from "../image-attachments.js";
import { createImageStore } from "../image-files.js";
import { PI_PROFILE_READER_SCRIPT, parsePiProfile } from "../draft-options.js";
import { bindTarget, resolveBoundTarget } from "../target.js";
import { deliveryPlan } from "../../_lib/deliver.js";
import { sendMessage } from "../../_lib/send.js";

// host.js imports "herdr", which only the app has: this stub records the calls of host.js.
const host = { calls: [], home: "/app-home", files: {} };
globalThis.__chatPaneHost = host;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr") return { url: "stub:chat-pane-herdr", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url !== "stub:chat-pane-herdr") return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: `
      const h = globalThis.__chatPaneHost;
      export const appHome = () => h.home;
      export const window = () => ({ platform: "linux" });
      export const exec = async (...args) => { h.calls.push(["exec", ...args]); return h.execResult ?? { code: 0, stdout: "{}", stderr: "" }; };
      export const hc = async (...args) => { h.calls.push(["hc", ...args]); return { code: 1, stdout: "", stderr: "" }; };
      export const runResult = async (...args) => { h.calls.push(["runResult", ...args]); return null; };
      export const readTextFile = async (path) => { h.calls.push(["readTextFile", path]); return h.files[path] ?? null; };
    ` };
  },
});
const { prepareSession, readPiProfile } = await import("../host.js");

const UUID = "0d5c4e6a-2f1b-4c9e-9a57-3b2f8e1c7d40";
const DRAFT = "7e1f0c2a-9b3d-4e5f-8a6b-1c2d3e4f5a6b";
const pending = (key, run) => ({ id: DRAFT, agent: { key, name: key === "pi" ? "Pi" : "Claude Code", run }, space: { id: "sp1", machine: null } });
const opened = { tab: "tab8", pane: "p8", terminal: "t8" };
// The draft's own tab and pane on this viewer, as plus-menu recorded them from its tab.new reply.
const draftPane = { tab: "tab7", pane: "p7", terminal: null, mod: "chat-pane" };
function placeIn(id, machine) {
  const q = (bare) => (machine ? `${machine}/${bare}` : bare);
  const own = { ...draftPane, tab: q(draftPane.tab), pane: q(draftPane.pane) };
  return {
    listPanes: () => [own, opened],
    listSpaces: () => [{ id, machine, tabs: [{ id: own.tab }, { id: opened.tab }] }],
    draftTab: (draft) => (draft === DRAFT ? { tab: own.tab, pane: own.pane } : null),
  };
}
// The claims of drafts, as shared state keeps them: a copy goes in and comes out.
function memoryClaims(start = {}) {
  const store = structuredClone(start);
  return { get: (id) => (id in store ? structuredClone(store[id]) : null), set: (id, v) => { store[id] = structuredClone(v); }, clear: (id) => { delete store[id]; } };
}
const io = (over = {}) => ({
  claims: memoryClaims(),
  prepareSession: async (_machine, kind) => (kind === "pi" ? { id: UUID, extension: "/app-home/mods/chat-pane/pi-session.js" }
    : { id: UUID, hook: "/app-home/mods/chat-pane/claude-session.py" }),
  command: async (name) => (name === "tab.new" ? { space: "sp1", tab: opened.tab, terminal: opened.terminal } : { pane: "p9" }),
  ...placeIn("sp1", null),
  zoom: () => {},
  ...over,
});

test("a draft starts its agent once: a Send while it launches, or after it opened a tab, does nothing", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const draft = new DraftLaunch({ pending: pending("claude", ["claude"]), ...io({
    command: async (name) => {
      calls.push(name);
      if (name === "tab.new") { await gate; return { space: "sp1", tab: opened.tab, terminal: opened.terminal }; }
      return { pane: "p9" };
    },
  }) });
  const first = draft.send("hello");
  assert.equal(draft.busy, true);
  assert.equal((await draft.send("hello")).skipped, true);
  release();
  assert.equal((await first).ok, true);
  assert.equal((await draft.send("hello again")).skipped, true);
  assert.deepEqual(calls.filter((c) => c === "tab.new"), ["tab.new"]);

  // tab.new went out and failed: a terminal may run anyway, so this draft starts no other one.
  const tries = [];
  const failed = new DraftLaunch({ pending: pending("claude", ["claude"]), ...io({
    command: async (name) => { tries.push(name); throw new Error("No confirmed tab.new reply."); },
  }) });
  assert.equal((await failed.send("hello")).ok, false);
  assert.equal((await failed.send("hello")).skipped, true);
  assert.deepEqual(tries, ["tab.new"]);
});

test("a draft whose ID has a claim starts nothing: in a view after a reload, or from a claim found on disk", async () => {
  // The first view sends and its tab.new is still out; then the mod reloads: a new view of the
  // same draft (the same props) with the same shared state.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const claims = memoryClaims();
  const command = async (name) => {
    calls.push(name);
    if (name === "tab.new") { await gate; return { space: "sp1", tab: opened.tab, terminal: opened.terminal }; }
    return { pane: "p9" };
  };
  const prepareSession = async (...a) => { calls.push("prepare"); return io().prepareSession(...a); };
  const first = new DraftLaunch({ pending: pending("claude", ["claude"]), ...io({ claims, command, prepareSession }) });
  const launching = first.send("hello");
  const reloaded = new DraftLaunch({ pending: pending("claude", ["claude"]), ...io({ claims, command, prepareSession }) });
  assert.equal(reloaded.busy, true);
  const again = await reloaded.send("hello");
  assert.equal(again.ok, false);
  release();
  assert.equal((await launching).ok, true);
  assert.deepEqual(calls.filter((c) => c === "tab.new"), ["tab.new"]);
  // After an app restart: the claim of an earlier launch is all that is left of it.
  const restartCalls = [];
  const restarted = new DraftLaunch({ pending: pending("pi", ["pi"]), ...io({
    claims: memoryClaims({ [DRAFT]: { at: 1, nonce: "n", agent: "pi", text: "hello", state: "launching" } }),
    command: async (name) => { restartCalls.push(name); return {}; },
  }) });
  assert.equal((await restarted.send("hello")).ok, false);
  assert.deepEqual(restartCalls.filter((c) => c === "tab.new"), []);
});

test("after a launch that worked, the claim keeps no message text and still blocks a second Send of the draft", async () => {
  const text = "my private first message";
  const claims = memoryClaims();
  const calls = [];
  const command = async (name) => { calls.push(name); return name === "tab.new" ? { space: "sp1", tab: opened.tab, terminal: opened.terminal } : { pane: "p9" }; };
  const first = new DraftLaunch({ pending: pending("claude", ["claude"]), ...io({ claims, command }) });
  assert.equal((await first.send(text)).ok, true);
  const kept = claims.get(DRAFT);
  assert.notEqual(kept, null);
  assert.ok(!JSON.stringify(kept).includes(text), JSON.stringify(kept));
  // A reload or an app restart: a new view of the same draft with the same shared state.
  const again = new DraftLaunch({ pending: pending("claude", ["claude"]), ...io({ claims, command }) });
  assert.equal(again.busy, true);
  assert.equal((await again.send(text)).ok, false);
  assert.deepEqual(calls.filter((c) => c === "tab.new"), ["tab.new"]);
});

test("a first Send on another viewer, whose own space has the draft's saved space ID, starts nothing and frees the claim", async () => {
  // Viewer A opened the draft in its space sp1. Viewer B shows that space as otherbox/sp1, has an
  // sp1 of its own, and no record of the draft's tab (its shared state is its own).
  const own = { ...draftPane, tab: "otherbox/tab7", pane: "otherbox/p7" };
  const calls = [];
  const claims = memoryClaims();
  const draft = new DraftLaunch({ pending: pending("claude", ["claude"]), ...io({
    claims,
    listPanes: () => [{ tab: "tab1", pane: "p1", terminal: "t1", focused: true }, own],
    listSpaces: () => [{ id: "sp1", machine: null, active: true, tabs: [{ id: "tab1" }] },
      { id: "otherbox/sp1", machine: "otherbox", tabs: [{ id: own.tab }] }],
    draftTab: () => null,
    prepareSession: async () => { calls.push("prepare"); return { id: UUID, hook: "/h" }; },
    command: async (name, args) => { calls.push([name, args?.space ?? null]); return { space: "sp1", tab: opened.tab, terminal: opened.terminal }; },
  }) });
  const result = await draft.send("hello");
  assert.equal(result.ok, false);
  assert.equal(result.opened, false);
  assert.deepEqual(calls, []);
  // The claim is free: the window that made the draft can still send it.
  assert.equal(claims.get(DRAFT), null);
  assert.equal(draft.busy, false);
});

test("a stale record of the draft's tab that names another chat-only tab closes nothing", async () => {
  let launched = null;
  const draft = new DraftLaunch({ pending: pending("claude", ["claude"]), ...io({ onLaunched: (text, place) => { launched = { text, place }; } }) });
  assert.equal((await draft.send("hello")).ok, true);
  // Another chat-only tab, with its own unsent text in its view; the record now names it.
  const other = { tab: "tab9", pane: "p9", terminal: null, mod: "chat-pane" };
  const panes = [draftPane, other, opened];
  const close = draftTabToClose({ place: launched.place, where: { tab: other.tab, pane: other.pane }, panes, text: "hello", sentText: launched.text });
  assert.equal(close.tab, undefined);
  // Control: the record that names the draft's own tab closes that tab.
  const own = draftTabToClose({ place: launched.place, where: { tab: draftPane.tab, pane: draftPane.pane }, panes, text: "hello", sentText: launched.text });
  assert.equal(own.tab, draftPane.tab);
});

test("a first message that starts with - goes after --, as the task, never as an option", async () => {
  const text = "-v --dangerously-skip-permissions hello";
  for (const [key, run] of [["claude", ["claude", "--model", "x"]], ["pi", ["pi"]]]) {
    let args = null;
    const result = await launchAgentChat({ pending: pending(key, run), text, ...io({
      command: async (name, a) => {
        if (name === "tab.new") { args = a; return { space: "sp1", tab: opened.tab, terminal: opened.terminal }; }
        return { pane: "p9" };
      },
    }) });
    assert.equal(result.ok, true, key);
    assert.equal(args.task, text, key);
    assert.equal(args.argv.at(-1), "--", key);
    assert.deepEqual(args.argv.slice(0, run.length), run, key);
    assert.ok(!args.argv.some((a) => a.includes("hello")), key);
    assert.equal(args.argv[args.argv.indexOf("--session-id") + 1], UUID, key);
  }
});

// Moved from plus-menu (the launch moved to the first Send of the draft): the bound chat keeps
// the pane that tab.new opened, on every viewer.
test("a Desktop Chat send follows the pane from tab.new across viewers", async () => {
  let props;
  const launch = await launchAgentChat({ pending: pending("claude", ["claude"]), text: "hi", ...io({
    listPanes: () => [{ tab: "tab1", pane: "p1", terminal: "t1", focused: true }, draftPane, opened],
    command: async (name, args) => {
      if (name === "tab.new") return { space: "sp1", tab: opened.tab, terminal: opened.terminal };
      assert.equal(name, "pane.split");
      assert.equal(args.pane, opened.pane);
      props = args.props;
      return { pane: "p9" };
    },
    zoom: (pane) => assert.equal(pane, "p9"),
  }) });
  assert.equal(launch.ok, true);
  // On another viewer the focused local terminal has the same bare address.
  const panes = [{ tab: "tab2", pane: "p2", terminal: "t8", focused: true },
    { tab: "otherbox/tab8", pane: "otherbox/p8", terminal: "otherbox/t8" }];
  // Both report the session record of claude-session.py: a Claude Code send needs it.
  const record = { "desktop-chat": { app: "claude-code", title: UUID, msg: `/x/projects/p/${UUID}.jsonl` } };
  const terminals = panes.map((p) => ({ address: p.terminal, state: "live", status: "done", report: { app: "claude-code", state: "done" }, records: record }));
  const binding = bindTarget({ propBinding: props.binding, propTerminal: props.terminal });
  const target = resolveBoundTarget(binding, { panes, terminals });
  const sent = [];
  // The core's receipt of a send (SendResult); then a JSON object that is no receipt.
  const replies = [{ held_ms: 0, hold_reason: null, started: true, status: "done", turn: 2 }, { ok: true, pane: "otherbox/p8" }];
  const send = (reply) => sendMessage({ address: target.address, text: "hello", condition: deliveryPlan(target), hcFn: async (args) => {
    sent.push(args.at(-2)); return { code: 0, stdout: JSON.stringify(reply) };
  } });
  assert.equal((await send(replies[0])).ok, true);
  assert.deepEqual(sent, ["otherbox/t8"]);
  // Exit 0 with another object: not sent, so the composer keeps the text (main.js clears it only on ok).
  const other = await send(replies[1]);
  assert.equal(other.ok, false);
  assert.equal(other.unconfirmed, true);
});

// Moved from plus-menu with piLaunch (now prepareSession of chat-pane/host.js).
test("a local Pi chat gets a fresh session ID and needs the installed extension, with no program run", async () => {
  host.calls = [];
  host.home = "/app-home";
  const extension = "/app-home/mods/chat-pane/pi-session.js";
  host.files = { [extension]: "// pi-session" };
  const first = await prepareSession(null, "pi");
  const second = await prepareSession(undefined, "pi");
  assert.equal(first.extension, extension);
  assert.match(first.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(first.id, second.id);
  host.files = {};
  await assert.rejects(prepareSession(null, "pi"), /Install chat-pane/);
  host.home = "relative/home";
  host.files = { "relative/home/mods/chat-pane/pi-session.js": "// pi-session" };
  await assert.rejects(prepareSession(null, "pi"), /absolute app home/);
  assert.deepEqual(host.calls.filter((c) => c[0] !== "readTextFile"), []);
});

// The words of a hook command as sh splits them (Claude Code runs hook commands with a shell).
const shellWords = (command) => execFileSync("/bin/sh", ["-c", 'eval "set -- $1"; printf "%s\\0" "$@"', "sh", command], { encoding: "utf8" })
  .split("\0").slice(0, -1);

test("a Claude Code first Send passes the session hook with --settings before --, and keeps an own --settings", async () => {
  const hook = "/app home/it's/mods/chat-pane/claude-session.py";
  const launch = async (key, run, prepared) => {
    let args = null;
    const result = await launchAgentChat({ pending: pending(key, run), text: "-p hello", ...io({
      prepareSession: async () => prepared,
      command: async (name, a) => {
        if (name === "tab.new") { args = a; return { space: "sp1", tab: opened.tab, terminal: opened.terminal }; }
        return { pane: "p9" };
      },
    }) });
    assert.equal(result.ok, true, key);
    return args;
  };
  const claude = await launch("claude", ["claude"], { id: UUID, hook });
  const at = claude.argv.indexOf("--settings");
  assert.ok(at >= 0 && at < claude.argv.indexOf("--"));
  assert.equal(claude.argv.indexOf("--"), claude.argv.length - 1);
  assert.equal(claude.task, "-p hello");
  const settings = JSON.parse(claude.argv[at + 1]);
  for (const event of ["SessionStart", "SessionEnd"]) {
    const [command, ...more] = settings.hooks[event].flatMap((m) => m.hooks.map((h) => h.command));
    assert.deepEqual(more, [], event);
    assert.deepEqual(shellWords(command), ["python3", "-I", hook], event);
  }
  const permHook = "/app home/it's/mods/chat-pane/permission-request.py";
  const permMatches = settings.hooks.PermissionRequest
    .filter((g) => g.matcher === undefined)
    .flatMap((g) => g.hooks)
    .filter((h) => {
      const words = shellWords(h.command);
      return words.length === 3 && words[0] === "python3" && words[1] === "-I" && words[2] === permHook;
    });
  assert.equal(permMatches.length, 1);
  assert.equal(permMatches[0].timeout, 630);
  const pi = await launch("pi", ["pi"], { id: UUID, extension: "/app-home/mods/chat-pane/pi-session.js" });
  assert.ok(!pi.argv.some((a) => a.startsWith("--settings")));
  // Claude Code keeps only the last --settings: the owner's own one stays, and no second one goes.
  for (const run of [["claude", "--settings", "/mine.json"], ["claude", "--settings={}"]]) {
    const own = await launch("claude", run, { id: UUID, hook });
    assert.deepEqual(own.argv.filter((a) => a.startsWith("--settings")), run.slice(1, 2));
    assert.deepEqual(own.argv.slice(0, run.length), run);
  }
});

test("claude-session.py orders the runs of its hook by one clock of all processes: a later run starts later", () => {
  // A run writes nothing over the record of an event that started after it. On macOS, Python 3.9
  // starts time.monotonic() at 0 in each process: a later run there could count as earlier.
  const hook = path.join(import.meta.dirname, "..", "claude-session.py");
  const started = () => Number(execFileSync("python3", ["-I", "-c",
    "import importlib.util, sys; s = importlib.util.spec_from_file_location('hook', sys.argv[1]); "
    + "m = importlib.util.module_from_spec(s); s.loader.exec_module(m); print(repr(m.STARTED))", hook], { encoding: "utf8" }));
  const first = started();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  const second = started();
  assert.ok(second - first >= 0.15, `${first} then ${second}`);
});

test("a Claude Code first Send starts nothing when claude-session.py is not on the machine of the space", async () => {
  // The two machines differ: the file is only on the other one, so a check on the wrong machine finds it.
  const local = "/app-home/mods/chat-pane/claude-session.py";
  const cases = [
    [null, {}, { code: 0, stdout: JSON.stringify("/remote-home/mods/chat-pane/claude-session.py"), stderr: "" }],
    ["otherbox", { [local]: "# hook" }, { code: 1, stdout: "", stderr: "Install chat-pane on the machine of this space first." }],
  ];
  for (const [machine, files, execResult] of cases) {
    host.calls = [];
    host.home = "/app-home";
    host.files = files;
    host.execResult = execResult;
    const calls = [];
    const space = { id: machine ? `${machine}/sp1` : "sp1", machine };
    const draft = new DraftLaunch({
      pending: { ...pending("claude", ["claude"]), space },
      ...io({ ...placeIn(space.id, machine), prepareSession, command: async (name) => { calls.push(name); return {}; } }),
    });
    const result = await draft.send("hello");
    assert.equal(result.ok, false, String(machine));
    assert.equal(result.opened, false, String(machine));
    assert.deepEqual(calls.filter((c) => c === "tab.new" || c === "pane.split"), [], String(machine));
    assert.equal(draft.busy, false, String(machine));
    if (machine) {
      // The check of the file ran on the machine of the space.
      const checks = host.calls.filter((c) => c[0] === "exec" && c[2].includes("claude-session.py"));
      assert.ok(checks.length > 0 && checks.every((c) => c[3]?.on === machine), JSON.stringify(host.calls));
    }
  }
  host.execResult = null;
});

test("a first Send starts nothing when the agent command holds --: no claim, no tab, for Claude Code and Pi", async () => {
  for (const [key, run] of [["claude", ["claude", "--", "--model", "x"]], ["pi", ["pi", "--"]]]) {
    const claims = memoryClaims();
    const calls = [];
    const draft = new DraftLaunch({ pending: pending(key, run), ...io({
      claims, command: async (name) => { calls.push(name); return name === "tab.new" ? { space: "sp1", tab: opened.tab, terminal: opened.terminal } : { pane: "p9" }; },
    }) });
    const result = await draft.send("hello");
    assert.equal(result.ok, false, key);
    assert.equal(result.opened, false, key);
    assert.deepEqual(calls.filter((c) => c === "tab.new" || c === "pane.split"), [], key);
    assert.equal(claims.get(DRAFT), null, key);
    assert.equal(draft.state, "draft", key);
    // The card shows a reason (any words).
    assert.ok(typeof draft.error === "string" && draft.error.trim(), key);
  }
});

test("launchArgv puts chosen options before --, adds none for Default, and adds no duplicate of options in run", () => {
  const piSession = { id: UUID, extension: "/app-home/mods/chat-pane/pi-session.js" };
  const claudeSession = { id: UUID, hook: null };
  const piBase = ["pi", "--session-id", UUID, "--extension", piSession.extension, "--"];
  const claudeBase = ["claude", "--session-id", UUID, "--"];

  // Default (null): matches the pre-change base argv with no option added.
  assert.deepEqual(launchArgv(["pi"], "pi", piSession, { model: null, thinking: null }), piBase);
  assert.deepEqual(launchArgv(["claude"], "claude", claudeSession, { model: null, effort: null }), claudeBase);

  // Chosen Pi options stand before --.
  assert.deepEqual(
    launchArgv(["pi"], "pi", piSession, {
      model: "openai-codex/gpt-6.2-sol",
      thinking: "high",
      offeredModels: ["openai-codex/gpt-6.2-sol"],
    }),
    ["pi", "--session-id", UUID, "--extension", piSession.extension, "--model", "openai-codex/gpt-6.2-sol", "--thinking", "high", "--"],
  );

  // Chosen Claude Code options stand before --.
  assert.deepEqual(
    launchArgv(["claude"], "claude", claudeSession, { model: "sonnet", effort: "high" }),
    ["claude", "--session-id", UUID, "--model", "sonnet", "--effort", "high", "--"],
  );

  // Options already present in run (--flag or --flag=) are never duplicated.
  const piWithModel = launchArgv(["pi", "--model", "p/fixed"], "pi", piSession, {
    model: "p/other",
    thinking: "low",
    offeredModels: ["p/other"],
  });
  assert.deepEqual(piWithModel.filter((a) => a === "--model" || a.startsWith("--model=")), ["--model"]);
  assert.equal(piWithModel[piWithModel.indexOf("--model") + 1], "p/fixed");
  assert.equal(piWithModel[piWithModel.indexOf("--thinking") + 1], "low");

  const piWithEq = launchArgv(["pi", "--model=p/fixed", "--thinking=medium"], "pi", piSession, {
    model: "p/other",
    thinking: "max",
    offeredModels: ["p/other"],
  });
  assert.deepEqual(piWithEq.filter((a) => a === "--model" || a.startsWith("--model=")), ["--model=p/fixed"]);
  assert.deepEqual(piWithEq.filter((a) => a === "--thinking" || a.startsWith("--thinking=")), ["--thinking=medium"]);

  const claudeWithEffort = launchArgv(["claude", "--effort=low"], "claude", claudeSession, { model: "opus", effort: "max" });
  assert.deepEqual(claudeWithEffort.filter((a) => a === "--effort" || a.startsWith("--effort=")), ["--effort=low"]);
  assert.equal(claudeWithEffort[claudeWithEffort.indexOf("--model") + 1], "opus");
});

test("launchArgv adds no option for a value that the draft did not offer", () => {
  const piSession = { id: UUID, extension: "/app-home/mods/chat-pane/pi-session.js" };
  const claudeSession = { id: UUID, hook: null };
  const piBase = ["pi", "--session-id", UUID, "--extension", piSession.extension, "--"];
  const claudeBase = ["claude", "--session-id", UUID, "--"];

  assert.deepEqual(launchArgv(["pi"], "pi", piSession, { model: "p/not-offered", thinking: "turbo", offeredModels: ["p/offered"] }), piBase);
  assert.deepEqual(launchArgv(["pi"], "pi", piSession, { model: "p/offered" }), piBase);
  assert.deepEqual(launchArgv(["claude"], "claude", claudeSession, { model: "p/other", effort: "extreme" }), claudeBase);
});

test("parsePiProfile drops invalid model IDs and caps the list at 200 entries", () => {
  const okMax = `p/${"b".repeat(198)}`;
  const parsed = parsePiProfile({
    defaultThinkingLevel: "turbo",
    enabledModels: [
      "p/ok",
      "p/has\x00null",
      "p/has space",
      "-flag",
      "*sonnet*",
      `p/${"a".repeat(199)}`,
      okMax,
    ],
  });
  assert.deepEqual(parsed.models, ["p/ok", okMax]);
  assert.equal(parsed.defaultThinking, null);

  const capped = parsePiProfile({
    defaultProvider: "p",
    defaultModel: "m210",
    enabledModels: Array.from({ length: 220 }, (_, i) => `p/m${i}`),
  });
  assert.equal(capped.models.length, 200);
  assert.equal(capped.models[0], "p/m210");
});

test("Pi profile reader returns enabledModels with profile default first from a scratch profile folder", async () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "chat-pane-pi-profile-"));
  try {
    const profileDir = path.join(scratch, "profile");
    const envDir = path.join(scratch, "env-profile");
    const homeAgentDir = path.join(scratch, ".pi", "agent");
    const binDir = path.join(scratch, "bin");
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(envDir, { recursive: true });
    mkdirSync(homeAgentDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    // 1. Launcher PI_CODING_AGENT_DIR wins; default model is moved to the front of enabledModels.
    writeFileSync(path.join(profileDir, "settings.json"), JSON.stringify({
      defaultProvider: "acme",
      defaultModel: "beta",
      defaultThinkingLevel: "high",
      enabledModels: ["acme/alpha", "acme/beta", "other/gamma", "acme/alpha"],
    }));
    const launcher = path.join(binDir, "pi-launcher");
    writeFileSync(launcher, `#!/bin/sh\nexport PI_CODING_AGENT_DIR=${profileDir}\nexit 99\n`);
    chmodSync(launcher, 0o755);

    const runReader = (cmd, extraEnv = {}) => {
      const stdout = execFileSync("python3", ["-I", "-c", PI_PROFILE_READER_SCRIPT, cmd], {
        encoding: "utf8",
        env: { HOME: scratch, PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`, ...extraEnv },
      });
      return parsePiProfile(stdout);
    };

    writeFileSync(path.join(envDir, "settings.json"), JSON.stringify({
      enabledModels: ["envp/m1"],
    }));
    const fromLauncher = runReader("pi-launcher", { PI_CODING_AGENT_DIR: envDir });
    assert.deepEqual(fromLauncher.models, ["acme/beta", "acme/alpha", "other/gamma"]);
    assert.equal(fromLauncher.defaultModel, "acme/beta");
    assert.equal(fromLauncher.defaultThinking, "high");

    // 2. Fallback to PI_CODING_AGENT_DIR env when launcher has no PI_CODING_AGENT_DIR line.
    const plainLauncher = path.join(binDir, "plain-pi");
    writeFileSync(plainLauncher, "#!/bin/sh\nexit 99\n");
    chmodSync(plainLauncher, 0o755);
    assert.deepEqual(runReader("plain-pi", { PI_CODING_AGENT_DIR: envDir }).models, ["envp/m1"]);
    // A relative profile folder depends on the start folder of the agent: no guess, Default only.
    assert.deepEqual(runReader("plain-pi", { PI_CODING_AGENT_DIR: "env-profile" }).models, []);

    // 3. Fallback to ~/.pi/agent when neither launcher nor env sets PI_CODING_AGENT_DIR.
    writeFileSync(path.join(homeAgentDir, "settings.json"), JSON.stringify({
      enabledModels: ["homep/h1"],
    }));
    assert.deepEqual(runReader("plain-pi").models, ["homep/h1"]);

    // 4. Missing or unreadable profile falls back with no model and no throw.
    const missing = runReader("plain-pi", { PI_CODING_AGENT_DIR: path.join(scratch, "does-not-exist") });
    assert.deepEqual(missing.models, []);

    // 5. Remote space executes the reader on the space's machine.
    host.calls = [];
    host.execResult = {
      code: 0,
      stdout: JSON.stringify({ enabledModels: ["rem/a"] }),
      stderr: "",
    };
    const remote = await readPiProfile("otherbox", ["pi"]);
    assert.deepEqual(remote.models, ["rem/a"]);
    const remoteExec = host.calls.find((c) => c[0] === "exec");
    assert.equal(remoteExec?.[3]?.on, "otherbox");
    host.execResult = null;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a draft with images starts no agent when a kept copy fails its check, placement changes, verify is missing, or the space is on another machine", async () => {
  const img = {
    path: "/app-home/data/chat-pane/images/img-1-abcdef.png",
    name: "Pasted image",
    bytes: 128,
    type: "png",
    sha256: "a".repeat(64),
  };

  // 1. Local draft whose kept copy fails verification right before tab.new: no tab.new, and a retry succeeds.
  const localCalls = [];
  const localDraft = new DraftLaunch({
    pending: pending("pi", ["pi"]),
    ...io({
      command: async (name) => {
        localCalls.push(name);
        return name === "tab.new" ? { space: "sp1", tab: opened.tab, terminal: opened.terminal } : { pane: "p9" };
      },
    }),
  });
  const badVerify = await localDraft.send("check this", {}, {
    images: [img],
    verify: async () => false,
  });
  assert.ok(typeof badVerify.refusal === "string" && badVerify.refusal.length > 0);
  assert.deepEqual(localCalls.filter((c) => c === "tab.new"), []);
  const retry = await localDraft.send("check this", {}, {
    images: [img],
    verify: async () => true,
  });
  assert.equal(retry.ok, true);

  // 2. Remote draft with an image: refused with no tab.new.
  const remoteCalls = [];
  const remoteSpace = { id: "otherbox/sp1", machine: "otherbox" };
  const remoteDraft = new DraftLaunch({
    pending: { ...pending("claude", ["claude"]), space: remoteSpace },
    ...io({
      ...placeIn(remoteSpace.id, "otherbox"),
      command: async (name) => {
        remoteCalls.push(name);
        return name === "tab.new" ? { space: remoteSpace.id, tab: "otherbox/tab8", terminal: "otherbox/t8" } : { pane: "otherbox/p9" };
      },
    }),
  });
  const remoteRefused = await remoteDraft.send("check this", {}, {
    images: [img],
    verify: async () => true,
  });
  assert.ok(typeof remoteRefused.refusal === "string" && remoteRefused.refusal.length > 0);
  assert.deepEqual(remoteCalls.filter((c) => c === "tab.new"), []);

  // 3. Placement changes while verify waits: no tab.new.
  let panesNow = [draftPane, opened];
  const movedCalls = [];
  const movedDraft = new DraftLaunch({
    pending: pending("pi", ["pi"]),
    ...io({
      listPanes: () => panesNow,
      command: async (name) => {
        movedCalls.push(name);
        return name === "tab.new" ? { space: "sp1", tab: opened.tab, terminal: opened.terminal } : { pane: "p9" };
      },
    }),
  });
  await movedDraft.send("check this", {}, {
    images: [img],
    verify: async () => {
      panesNow = [opened];
      return true;
    },
  });
  assert.deepEqual(movedCalls.filter((c) => c === "tab.new"), []);

  // 4. Images without a verify function: launchAgentChat refuses with no tab.new.
  const noVerifyCalls = [];
  await launchAgentChat({
    pending: pending("pi", ["pi"]),
    text: "check this",
    images: [img],
    ...io({
      command: async (name) => {
        noVerifyCalls.push(name);
        return name === "tab.new" ? { space: "sp1", tab: opened.tab, terminal: opened.terminal } : { pane: "p9" };
      },
    }),
  });
  assert.deepEqual(noVerifyCalls.filter((c) => c === "tab.new"), []);
});

test("an image draft opens during a save and preserves both sends after the old pane closes", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "draft-save-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (bin, args) => ({ code: 0, stdout: execFileSync(bin, args, { encoding: "utf8" }) });
  const abandoned = Promise.withResolvers();
  const next = Promise.withResolvers();
  let pane = "old";
  const images = createImageStore({ exec: (bin, args) => {
    // A write of the sent record: its arguments after the app home (Linux script or macOS program).
    const at = args.indexOf(home);
    if (args[at + 1] === "sent" && args.length > at + 2) {
      if (pane === "old") {
        abandoned.resolve(() => run(bin, args));
        return new Promise(() => {}); // Closing the pane cancels the reply, not necessarily the command.
      }
      return next.promise.then(() => run(bin, args));
    }
    return run(bin, args);
  } });
  // Without a folder no write starts, and the wait below would never end.
  assert.ok((await images.open(home)).dir, "the folder opens");
  images.endSent(images.beginSent({ terminal: "t1", text: "earlier" }), true);
  const finishOldWrite = await abandoned.promise;
  pane = "new";
  const img = { path: `${images.store.dir}/img-1-aaaaaa.png`, bytes: 20, type: "png" };
  const commands = [];
  let save;
  const launch = await launchAgentChat({
    ...io(), pending: pending("pi", ["pi"]), text: "later", images: [img], verify: async () => true,
    beginSent: images.beginSent,
    endSent: (...args) => (save = images.endSent(...args)),
    command: (name, args) => { commands.push(name); return io().command(name, args); },
  });
  assert.ok(launch.ok && commands.includes("pane.split"));
  next.resolve();
  assert.ok(await save);
  finishOldWrite(); // A late host rename must not overwrite the new file.
  const disk = await createImageStore({ exec: run }).open(home);
  assert.ok(findSentMessage(disk.sent, "t1", "earlier"));
  assert.deepEqual(findSentMessage(disk.sent, opened.terminal, `later\n\n[image: ${img.path}]`)?.paths, [img.path]);
});

test("the bound view saves the first image after the draft and the shared refresh owner close", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "draft-reopen-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (bin, args) => ({ code: 0, stdout: execFileSync(bin, args, { encoding: "utf8" }) });
  let owner = null;
  let now = Date.now();
  const replies = { A: [], B: [], draft: [] };
  const timers = { A: [], B: [] };
  const images = createImageStore({ now: () => now, exec: (bin, args) => owner === null ? run(bin, args)
    : new Promise((resolve) => replies[owner].push(() => resolve(run(bin, args)))) });
  // QuickJS drains promise jobs under the owner of each host callback, not the owner of each waiter.
  const event = async (view, callback) => {
    owner = view;
    callback();
    await new Promise((resolve) => setImmediate(resolve));
    owner = null;
  };
  const openView = (view) => event(view, () => {
    void images.open(home, now, (save) => { timers[view].push(save); });
  });
  const tick = (view) => event(view, () => { for (const save of timers[view].splice(0)) save(); });

  await images.open(home);
  now += 61_000;
  await openView("A"); // Start a new folder refresh, then leave its first reply pending.
  const img = { path: `${images.store.dir}/img-1-aaaaaa.png`, bytes: 20, type: "png" };
  const draft = new DraftLaunch({ ...io(), pending: pending("pi", ["pi"]) });
  let launch;
  await event("draft", () => {
    launch = draft.send("first", {}, {
      images: [img], verify: async () => true, beginSent: images.beginSent, endSent: images.endSent,
    });
  });
  assert.ok((await launch).ok); // Close the draft without settling any of its disk replies.
  await openView("B");
  let ready = false;
  images.ready(home).then(() => { ready = true; });
  for (let i = 0; !ready && replies.A.length && i < 20; i++) await event("A", replies.A.shift());
  assert.ok(ready, "the shared folder refresh finished");
  await tick("A");
  assert.ok(replies.A[0], "A closes with a save in progress");
  // Never deliver another reply to A. B stays open and gets its ordinary timer and disk replies.
  await tick("B");
  for (let i = 0; replies.B.length && i < 20; i++) await event("B", replies.B.shift());
  const disk = await createImageStore({ exec: run }).open(home);
  assert.deepEqual(findSentMessage(disk.sent, opened.terminal, `first\n\n[image: ${img.path}]`)?.paths, [img.path]);
});

test("a draft first Send with images puts the message, an empty line, and [image: <path>] lines in task and records them", async () => {
  const img1 = {
    path: "/app-home/data/chat-pane/images/img-1000-abcdef.png",
    name: "Pasted image",
    bytes: 256,
    type: "png",
    sha256: "b".repeat(64),
  };
  const img2 = {
    path: "/app-home/data/chat-pane/images/img-1001-123456-shot.jpg",
    name: "shot.jpg",
    bytes: 512,
    type: "jpeg",
    sha256: "c".repeat(64),
  };

  // Text + two images: task has text, empty line, and one [image: <path>] line per copy.
  let tabArgs = null;
  const sent = createSentRecord();
  const draft = new DraftLaunch({
    pending: pending("pi", ["pi"]),
    ...io({
      command: async (name, args) => {
        if (name === "tab.new") {
          tabArgs = args;
          return { space: "sp1", tab: opened.tab, terminal: opened.terminal };
        }
        return { pane: "p9" };
      },
    }),
  });
  await draft.send("What is in these?", {}, {
    images: [img1, img2],
    verify: async () => true,
    beginSent: (entry) => beginSentMessage(sent, entry),
    endSent: (token, delivered) => endSentMessage(sent, token, delivered),
  });
  const expectedTask = `What is in these?\n\n[image: ${img1.path}]\n[image: ${img2.path}]`;
  assert.equal(tabArgs.task, expectedTask);
  const recorded = findSentMessage(sent, opened.terminal, expectedTask);
  assert.deepEqual(recorded?.paths, [img1.path, img2.path]);

  // Image-only draft (empty composer text): task holds only the [image: <path>] line.
  let imageOnlyTask = null;
  const imageOnly = new DraftLaunch({
    pending: pending("claude", ["claude"]),
    ...io({
      command: async (name, args) => {
        if (name === "tab.new") {
          imageOnlyTask = args.task;
          return { space: "sp1", tab: opened.tab, terminal: opened.terminal };
        }
        return { pane: "p9" };
      },
    }),
  });
  await imageOnly.send("", {}, {
    images: [img1],
    verify: async () => true,
  });
  assert.equal(imageOnlyTask, `[image: ${img1.path}]`);

  // Text starting with U+0085 (trimmed by Rust str::trim): tab.new task and sent record match.
  let nelTask = null;
  let nelRecordedText = null;
  const nelSent = createSentRecord();
  const nelDraft = new DraftLaunch({
    pending: pending("pi", ["pi"]),
    ...io({
      command: async (name, args) => {
        if (name === "tab.new") {
          nelTask = args.task;
          return { space: "sp1", tab: opened.tab, terminal: opened.terminal };
        }
        return { pane: "p9" };
      },
    }),
  });
  await nelDraft.send("\u0085What is in this?", {}, {
    images: [img1],
    verify: async () => true,
    beginSent: (entry) => {
      nelRecordedText = entry.text;
      return beginSentMessage(nelSent, entry);
    },
    endSent: (token, delivered) => endSentMessage(nelSent, token, delivered),
  });
  const expectedNel = `What is in this?\n\n[image: ${img1.path}]`;
  assert.equal(nelTask, expectedNel);
  assert.equal(nelRecordedText, nelTask);
  assert.deepEqual(findSentMessage(nelSent, opened.terminal, expectedNel)?.paths, [img1.path]);
});
