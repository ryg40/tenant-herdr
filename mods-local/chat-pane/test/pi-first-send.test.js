// node --test mods-local/chat-pane/test/pi-first-send.test.js
// First message from chat view to a hand-started Pi with a desktop-chat record and no session file yet.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { deliverChecked } from "../../_lib/deliver.js";
import { DEFAULT_OPS_FOOTER_SETTINGS } from "../../_lib/ops-footer.js";
import { sendMessage } from "../../_lib/send.js";
import {
  acceptedPiMissingPath,
  appTerminal,
  chatTarget,
  deliverFirstPiMessage,
  isPiRecordNoFileYet,
  piFirstSendLockEnded,
  resolveBoundTarget,
  terminalKeyFromInstanceKey,
} from "../target.js";
import { PendingMessageQueue } from "../queued-messages.js";
import { CHAT_MODE_STATE } from "../../_lib/chat-mode.js";
import { TranscriptParser, newestUnansweredToolCall } from "../../_lib/transcript.js";
import { makeQuestionBinding } from "../question-card.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const READER = path.resolve(TEST_DIR, "..", "..", "_lib", "chat_read.py");
const SID_A = "01a23dfe-30ff-7586-988b-ad560803b9dc";
const SID_B = "11b23dfe-30ff-7586-988b-ad560803b9dd";
const GRAPH_TAG = "?piFirstSendTest=1";

// Isolated module graph for loading real ChatPane (`main.js`) without touching stubs of other tests.
const viewHost = {
  terminals: () => [],
  appHome: () => os.tmpdir(),
  exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  hc: async () => ({ code: 1, stdout: "", stderr: "" }),
  readTextFile: async () => fs.readFileSync(READER, "utf-8"),
  writeTextFile: async () => {},
};
globalThis.__piFirstSendViewHost = viewHost;

const STUB_EXPORTS = {
  herdr: [
    "agents", "appHome", "checking", "closeOverlay", "focused", "home", "layout", "openOverlay",
    "panes", "props", "run", "settings", "setShared", "shared", "spaces", "terminals", "theme",
    "watchFolder", "window", "exec", "hc", "readTextFile", "writeTextFile", "runResult",
  ],
  "gpui-kit": ["View", "div", "image", "svg"],
  "gpui-base": [
    "v_flex", "h_flex", "ScrollHandle", "Textarea", "TextareaState", "TextView",
    "Popover", "Input", "Slider", "SliderTrack", "SliderIndicator", "SliderThumb", "Tabs", "Tab",
  ],
};

let chatPanePromise = null;
function loadChatPane() {
  if (!chatPanePromise) {
    // Register lazily inside the test so this hook sits above any earlier file's catch-all
    // module hooks while scoping strictly to `?piFirstSendTest=1` imports.
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (!context.parentURL || !context.parentURL.includes(GRAPH_TAG)) {
          return nextResolve(specifier, context);
        }
        if (specifier in STUB_EXPORTS) {
          return { url: `stub:pi-first-send:${specifier}`, shortCircuit: true };
        }
        const resolved = nextResolve(specifier, context);
        if (resolved.url.startsWith("file:") && resolved.url.endsWith(".js") && !resolved.url.includes(GRAPH_TAG)) {
          return { ...resolved, url: `${resolved.url}${GRAPH_TAG}` };
        }
        return resolved;
      },
      load(url, context, nextLoad) {
        if (!url.startsWith("stub:pi-first-send:")) return nextLoad(url, context);
        const spec = url.slice("stub:pi-first-send:".length);
        const source = STUB_EXPORTS[spec]
          .map((name) => (
            name === "View"
              ? "export class View {}"
              : name === "TextareaState"
              ? "export const TextareaState = { new: () => { let text = ''; return { value: () => text, set_value: v => { text = v; }, set_auto_grow() {}, set_soft_wrap() {}, on() {} }; } };"
              : `export const ${name} = (...args) => globalThis.__piFirstSendViewHost.${name}?.(...args);`
          ))
          .join("\n");
        return { format: "module", shortCircuit: true, source };
      },
    });
    chatPanePromise = import(`../main.js${GRAPH_TAG}`).then((mod) => mod.default);
  }
  return chatPanePromise;
}

// Use the resolved paths that chat_read.py returns when a test supplies the expected path itself.
function piHome(label) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pi-first-send-${label}-`));
}

function piEnv(tmpHome) {
  return {
    HOME: tmpHome,
    PI_CODING_AGENT_DIR: "",
    XDG_STATE_HOME: path.join(tmpHome, "state"),
    HERDR_SKILL_STATE_DIR: path.join(tmpHome, "state", "herdr-skill"),
  };
}

function runReaderRaw(args, env) {
  try {
    const out = execFileSync("python3", ["-I", READER, ...args], {
      encoding: "utf-8",
      env: { ...process.env, ...env },
    });
    return { code: 0, json: JSON.parse(out.trim()) };
  } catch (err) {
    const stdout = String(err.stdout ?? "").trim();
    return { code: err.status ?? 1, json: stdout ? JSON.parse(stdout) : null };
  }
}

function runReader(args, env) {
  return runReaderRaw(args, env).json;
}

function rawPiTerminal({
  address = "t12",
  sid = SID_A,
  piPath,
  state = "idle",
  app = "pi",
  termState = "live",
  withRecord = true,
  id = 400,
  pid = 400,
  fgPid = 401,
  createdMs = 1_700_000_000_000,
} = {}) {
  return {
    address,
    state: termState,
    id,
    pid,
    created_ms: createdMs,
    status: state ? { state, app } : null,
    foreground: { pid: fgPid, name: "pi", argv: ["pi"] },
    ...(withRecord
      ? { records: { "desktop-chat": { app: "pi", title: sid, msg: piPath, state: "idle" } } }
      : {}),
  };
}

const OK_RECEIPT = {
  code: 0,
  stdout: JSON.stringify({ held_ms: 0, hold_reason: null, started: true, status: "idle", turn: 1 }),
  stderr: "",
};

function fakeHc({ getTerminal, sendResult = null, onGet = null } = {}) {
  const calls = [];
  const hcFn = async (args) => {
    calls.push(args);
    if (args[0] === "get") {
      await onGet?.(args);
      const term = typeof getTerminal === "function" ? getTerminal(args) : getTerminal;
      if (!term) return { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "not_found" } }) };
      return { code: 0, stdout: JSON.stringify(term), stderr: "" };
    }
    if (args[0] === "send") {
      if (typeof sendResult === "function") return sendResult(args);
      if (sendResult) return sendResult;
      return OK_RECEIPT;
    }
    return { code: 1, stdout: "", stderr: "" };
  };
  return { calls, hcFn };
}

function makeCx() {
  const tasks = [];
  const cx = {
    notified: 0,
    notify() { cx.notified += 1; },
    sleep: async () => {},
    spawn(fn) { tasks.push(() => fn(cx)); },
    async drain() {
      for (let i = 0; i < 1000 && tasks.length > 0; i += 1) await tasks.shift()();
      assert.equal(tasks.length, 0, "mock host tasks did not settle");
    },
  };
  return cx;
}

function makeView(ChatPane, raw, { chatMode = false, binding = null, propStarting = false } = {}) {
  const view = Object.create(ChatPane.prototype);
  const target = chatTarget(appTerminal(raw));
  Object.assign(view, {
    binding: binding ?? { mode: "terminal", address: raw.address },
    propStarting,
    phase: null,
    activeInstanceKey: target.instanceKey,
    everVerified: false,
    verifiedInstanceKey: null,
    transcriptPath: null,
    transcriptFileId: null,
    readError: null,
    transcriptGuessed: false,
    transcriptMissing: true,
    transcriptMissingReason: "no_pi_session",
    piMissingPath: target.piPath,
    piMissingInstanceKey: target.instanceKey,
    resolveCurrentTarget: () => target,
    text: "first",
    composer: {
      value: () => view.text,
      set_value: (val) => { view.text = val; },
    },
    composerImages: [],
    sendSeq: 0,
    sending: false,
    sendError: null,
    sendErrorDetail: null,
    closed: false,
    chatMode,
    pendingQueue: new PendingMessageQueue(),
    parser: { turns: [] },
    imageTrayShown: () => false,
    viewMode: () => null,
    saveChatModeState: () => {},
    scrollToBottom: () => {},
    wakePoll: () => {},
    syncTargetState: () => {},
    pollOnce: async () => {},
  });
  return { view, target };
}

function installViewHost({ terminalList, env, onGet = null, onSend = null, onExec = null } = {}) {
  const sendCalls = [];
  const execCalls = [];
  let list = terminalList;
  viewHost.terminals = () => list;
  viewHost.appHome = () => env.HOME;
  viewHost.readTextFile = async () => fs.readFileSync(READER, "utf-8");
  viewHost.exec = async (_bin, args, options) => {
    execCalls.push({ args, options });
    if (onExec) {
      const override = await onExec(args, options);
      if (override !== undefined) return override;
    }
    const piPathIdx = args.indexOf("--pi-path");
    const piIdIdx = args.indexOf("--pi-id");
    const readerArgs = ["--agent", "pi", "--pi-id", args[piIdIdx + 1], "--pi-path", args[piPathIdx + 1], "--verify-only"];
    const res = runReaderRaw(readerArgs, env);
    return { code: res.code, stdout: JSON.stringify(res.json), stderr: "" };
  };
  viewHost.hc = async (args) => {
    if (args[0] === "get") {
      await onGet?.(args);
      const term = list.find((t) => t.address === args[2]);
      if (!term) return { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "not_found" } }) };
      return { code: 0, stdout: JSON.stringify(term), stderr: "" };
    }
    if (args[0] === "send") {
      sendCalls.push(args);
      if (onSend) return onSend(args);
      return OK_RECEIPT;
    }
    throw new Error(`unexpected hc command: ${args[0]}`);
  };
  return {
    sendCalls,
    execCalls,
    sendsTo(address) {
      return sendCalls.filter((c) => c.includes(address)).length;
    },
    setTerminals(next) { list = next; },
  };
}

test("first send delivers with matching record condition, accepts matching appeared file, and refuses mid-send path, header, or image changes", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-first-send-order-"));
  try {
    const agentDir = path.join(tmpHome, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const piPath = path.join(agentDir, "sessions", "first.jsonl");
    const otherPath = path.join(agentDir, "sessions", "other.jsonl");
    const env = piEnv(tmpHome);

    const raw = rawPiTerminal({ piPath });
    const target = resolveBoundTarget(
      { mode: "terminal", address: "t12" },
      { terminals: [appTerminal(raw)], panes: [], agents: [] },
    );
    const missingPath = acceptedPiMissingPath(
      target,
      runReader(["--agent", "pi", "--pi-id", SID_A, "--pi-path", piPath], env),
    );
    const verify = (t) => runReader(["--agent", "pi", "--pi-id", t.sessionId, "--pi-path", t.piPath, "--verify-only"], env);

    // 1. First send succeeds with matching --if-record condition.
    const hcOk = fakeHc({ getTerminal: raw });
    const outcome = await deliverFirstPiMessage({
      target,
      text: "hello first",
      piMissingPath: missingPath,
      hcFn: hcOk.hcFn,
      beforeDeliver: async () => true,
      verifyFile: async (t) => verify(t),
      isLive: () => target,
      send: (address, text, condition) => sendMessage({ address, text, condition, hcFn: hcOk.hcFn }),
    });
    assert.equal(outcome.result?.ok, true);
    const sendCall = hcOk.calls.find((c) => c[0] === "send");
    assert.ok(sendCall?.includes(`desktop-chat=${SID_A}`));

    // 2. Local image changing during hc get or during verify-only refuses with no send.
    for (const stage of ["get", "verify"]) {
      let imageValid = true;
      const hcImg = fakeHc({
        getTerminal: raw,
        onGet: () => { if (stage === "get") imageValid = false; },
      });
      await deliverFirstPiMessage({
        target,
        text: "image race",
        piMissingPath: missingPath,
        hcFn: hcImg.hcFn,
        beforeDeliver: async () => imageValid,
        verifyFile: async (t) => {
          if (stage === "verify") imageValid = false;
          return verify(t);
        },
        isLive: () => target,
        send: (address, text, condition) => sendMessage({ address, text, condition, hcFn: hcImg.hcFn }),
      });
      assert.equal(hcImg.calls.filter((c) => c[0] === "send").length, 0, `image mutated during ${stage}`);
    }

    // 3. Record path changing during verify-only (with stale app snapshot) refuses with no send.
    let currentRaw = raw;
    const hcPathDuringVerify = fakeHc({ getTerminal: () => currentRaw });
    await deliverFirstPiMessage({
      target,
      text: "path drift during verify",
      piMissingPath: missingPath,
      hcFn: hcPathDuringVerify.hcFn,
      verifyFile: async (t) => {
        const res = verify(t);
        currentRaw = rawPiTerminal({ sid: SID_A, piPath: otherPath });
        return res;
      },
      isLive: () => target,
      send: (address, text, condition) => sendMessage({ address, text, condition, hcFn: hcPathDuringVerify.hcFn }),
    });
    assert.equal(hcPathDuringVerify.calls.filter((c) => c[0] === "send").length, 0);

    // 4. File created with wrong header while hc get is in flight refuses with no send.
    fs.mkdirSync(path.dirname(piPath), { recursive: true });
    const hcMidWrong = fakeHc({
      getTerminal: raw,
      onGet: () => {
        fs.writeFileSync(piPath, `${JSON.stringify({ type: "session", id: SID_B })}\n`);
      },
    });
    await deliverFirstPiMessage({
      target,
      text: "mid wrong",
      piMissingPath: missingPath,
      hcFn: hcMidWrong.hcFn,
      verifyFile: async (t) => verify(t),
      isLive: () => target,
      send: (address, text, condition) => sendMessage({ address, text, condition, hcFn: hcMidWrong.hcFn }),
    });
    assert.equal(hcMidWrong.calls.filter((c) => c[0] === "send").length, 0);

    // 5. Matching header present on disk is accepted; wrong header is refused.
    fs.writeFileSync(piPath, `${JSON.stringify({ type: "session", id: SID_A })}\n`);
    const hcAppeared = fakeHc({ getTerminal: raw });
    const appeared = await deliverFirstPiMessage({
      target,
      text: "appeared ok",
      piMissingPath: missingPath,
      hcFn: hcAppeared.hcFn,
      verifyFile: async (t) => verify(t),
      isLive: () => target,
      send: (address, text, condition) => sendMessage({ address, text, condition, hcFn: hcAppeared.hcFn }),
    });
    assert.equal(appeared.result?.ok, true);

    fs.writeFileSync(piPath, `${JSON.stringify({ type: "session", id: SID_B })}\n`);
    const hcBadHeader = fakeHc({ getTerminal: raw });
    await deliverFirstPiMessage({
      target,
      text: "bad header",
      piMissingPath: missingPath,
      hcFn: hcBadHeader.hcFn,
      verifyFile: async (t) => verify(t),
      isLive: () => target,
      send: (address, text, condition) => sendMessage({ address, text, condition, hcFn: hcBadHeader.hcFn }),
    });
    assert.equal(hcBadHeader.calls.filter((c) => c[0] === "send").length, 0);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("invalid paths, fresh target changes, non-Pi/no-record/guessed, aged menu binding, and missing fileId refuse", async () => {
  const tmpHome = piHome("refuse");
  try {
    const agentDir = path.join(tmpHome, ".pi", "agent");
    const sessionsDir = path.join(agentDir, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const piPathA = path.join(sessionsDir, "a.jsonl");
    const piPathB = path.join(sessionsDir, "b.jsonl");
    const env = piEnv(tmpHome);

    const rawA = rawPiTerminal({ piPath: piPathA });
    const targetA = resolveBoundTarget(
      { mode: "terminal", address: "t12" },
      { terminals: [appTerminal(rawA)], panes: [], agents: [] },
    );
    const pollA = runReader(["--agent", "pi", "--pi-id", SID_A, "--pi-path", piPathA], env);
    const missingA = acceptedPiMissingPath(targetA, pollA);
    assert.ok(missingA);

    // 1. Fresh hc get showing changed ID, changed path, blocked state, missing state, or missing terminal sends nothing.
    for (const [label, freshTerm] of Object.entries({
      "changed session ID": rawPiTerminal({ sid: SID_B, piPath: piPathA }),
      "changed path": rawPiTerminal({ sid: SID_A, piPath: piPathB }),
      "blocked state": rawPiTerminal({ sid: SID_A, piPath: piPathA, state: "blocked" }),
      "no reported state": rawPiTerminal({ sid: SID_A, piPath: piPathA, state: null }),
      "terminal missing": null,
    })) {
      const hc = fakeHc({ getTerminal: freshTerm });
      await deliverFirstPiMessage({
        target: targetA,
        text: "blocked",
        piMissingPath: missingA,
        hcFn: hc.hcFn,
        verifyFile: async (t) => runReader(["--agent", "pi", "--pi-id", t.sessionId, "--pi-path", t.piPath, "--verify-only"], env),
        isLive: () => targetA,
        send: (address, text, condition) => sendMessage({ address, text, condition, hcFn: hc.hcFn }),
      });
      assert.equal(hc.calls.filter((c) => c[0] === "send").length, 0, label);
    }

    // 2. Invalid path ancestors, traversal, trailing dot, outside roots, dangling symlink, existing dir, trailing slash refuse.
    const regularFile = path.join(sessionsDir, "a-file");
    fs.writeFileSync(regularFile, "x");
    const danglingAncestor = path.join(sessionsDir, "dangling-parent");
    fs.symlinkSync(path.join(sessionsDir, "no-such-dir"), danglingAncestor);
    const fileSymlinkAncestor = path.join(sessionsDir, "file-link");
    fs.symlinkSync(regularFile, fileSymlinkAncestor);
    const outsideDir = path.join(tmpHome, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideLink = path.join(sessionsDir, "outside-parent");
    fs.symlinkSync(outsideDir, outsideLink);
    const outsidePath = path.join(outsideDir, "outside.jsonl");
    const directDangling = path.join(sessionsDir, "dangling.jsonl");
    fs.symlinkSync(outsidePath, directDangling);

    for (const [label, badPath] of [
      ["non-directory parent", `${regularFile}/first.jsonl`],
      ["dangling symlink ancestor", `${danglingAncestor}/first.jsonl`],
      ["symlink-to-file ancestor", `${fileSymlinkAncestor}/first.jsonl`],
      ["dotdot traversal", `${sessionsDir}/missing/../first.jsonl`],
      ["dotdot escape", `${sessionsDir}/../outside.jsonl`],
      ["trailing dot leaf", `${sessionsDir}/missing/.`],
      ["outside roots", outsidePath],
      ["outside through symlink", `${outsideLink}/first.jsonl`],
      ["direct dangling symlink", directDangling],
      ["existing directory", sessionsDir],
      ["trailing slash", `${piPathA}/`],
    ]) {
      const res = runReader(["--agent", "pi", "--pi-id", SID_A, "--pi-path", badPath], env);
      assert.equal(res?.ok, false, label);
    }

    // On POSIX, a literal directory name containing `..` surrounded by backslashes is not traversal.
    if (process.platform !== "win32") {
      const literalDir = path.join(sessionsDir, "literal\\..\\name");
      fs.mkdirSync(literalDir, { recursive: true });
      const literalFile = path.join(literalDir, "match.jsonl");
      fs.writeFileSync(literalFile, `${JSON.stringify({ type: "session", id: SID_A })}\n`);
      const literalRes = runReader(["--agent", "pi", "--pi-id", SID_A, "--pi-path", literalFile, "--verify-only"], env);
      assert.equal(literalRes?.ok, true);
      assert.equal(literalRes?.path, literalFile);
    }

    // 3. No-record Pi, guessed Pi, Claude Code, aged pinned menu Pi, and missing fileId all send nothing.
    const noRecTarget = resolveBoundTarget(
      { mode: "terminal", address: "t12" },
      { terminals: [appTerminal(rawPiTerminal({ withRecord: false }))], panes: [], agents: [] },
    );
    const noRecPoll = runReader(["--agent", "pi", "--address", "t12", "--created-ms", String(Date.now() - 10_000)], env);
    const claudeTarget = resolveBoundTarget(
      { mode: "terminal", address: "t13" },
      {
        terminals: [appTerminal({
          address: "t13",
          state: "live",
          pid: 500,
          created_ms: 1_700_000_000_000,
          status: { state: "idle", app: "claude-code" },
          foreground: { pid: 501, name: "claude", argv: ["claude"] },
          records: { "desktop-chat": { app: "claude-code", title: SID_A, msg: path.join(tmpHome, "c.jsonl"), state: "idle" } },
        })],
        panes: [],
        agents: [],
      },
    );
    const menuBinding = { mode: "pane", ref: { tab: "tb1", pane: "p1", terminal: "t12", agent: "pi", sessionId: SID_A } };
    const menuTarget = resolveBoundTarget(menuBinding, {
      terminals: [appTerminal(rawA)],
      panes: [{ tab: "tb1", pane: "p1", terminal: "t12" }],
      agents: [],
    });
    assert.equal(isPiRecordNoFileYet({
      binding: menuBinding,
      propStarting: true,
      phase: null,
      activeInstanceKey: menuTarget.instanceKey,
      everVerified: false,
      verifiedInstanceKey: null,
      transcriptPath: null,
      transcriptFileId: null,
      readError: null,
      transcriptGuessed: false,
      transcriptMissing: true,
      transcriptMissingReason: "no_pi_session",
      piMissingPath: missingA,
      piMissingInstanceKey: menuTarget.instanceKey,
    }, menuTarget), false);

    let sends = 0;
    const countSend = async () => { sends += 1; return { ok: true }; };
    for (const call of [
      { target: noRecTarget, expect: { noFileYet: true, piMissingPath: missingA }, verify: () => noRecPoll },
      { target: targetA, expect: { noFileYet: true, piMissingPath: missingA }, verify: () => ({ ...pollA, guessed: true }) },
      {
        target: claudeTarget,
        expect: { noFileYet: true, piMissingPath: claudeTarget.claudePath },
        verify: () => ({ ok: true, path: null, file_id: null, reason: "no_pi_session", guessed: false, pi_missing_path: claudeTarget.claudePath }),
      },
      { target: menuTarget, expect: { noFileYet: true, piMissingPath: missingA }, verify: () => pollA },
      { target: targetA, expect: { path: missingA, fileId: null }, verify: () => pollA },
    ]) {
      await deliverChecked({
        target: call.target,
        text: "no",
        expect: call.expect,
        verify: async () => call.verify(),
        current: () => call.target,
        send: countSend,
      });
    }
    assert.equal(sends, 0);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("real ChatPane lock lifecycle: retention past cap and partial snapshots, draft_held retry, exception cleanup, bound file_id check, and remote dispatch", async () => {
  const ChatPane = await loadChatPane();
  const tmpHome = piHome("view");
  try {
    const sessionsDir = path.join(tmpHome, ".pi", "agent", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const env = piEnv(tmpHome);

    const terminals = Array.from({ length: 48 }, (_, i) => rawPiTerminal({
      address: `t${i + 200}`,
      piPath: path.join(sessionsDir, `t${i + 200}.jsonl`),
      id: i + 1000,
      pid: i + 1000,
      fgPid: i + 2000,
    }));
    const remoteRaw = rawPiTerminal({
      address: "otherbox/t99",
      piPath: path.join(sessionsDir, "remote.jsonl"),
      id: 9099,
      pid: 9099,
      fgPid: 9199,
    });
    const allTerminals = [...terminals, remoteRaw];

    let sendHandler = null;
    let getHandler = null;
    let execHandler = null;
    const h = installViewHost({
      terminalList: allTerminals,
      env,
      onGet: (args) => getHandler?.(args),
      onSend: (args) => (sendHandler ? sendHandler(args) : OK_RECEIPT),
      onExec: (args, options) => (execHandler ? execHandler(args, options) : undefined),
    });

    // 1. Confirmed send blocks a second send even after >32 other unresolved sends and partial terminal snapshots.
    const { view: viewA } = makeView(ChatPane, terminals[0], { chatMode: true });
    const cx = makeCx();
    viewA.handleSend(cx);
    await cx.drain();

    for (const otherTerm of terminals.slice(1, 36)) {
      const { view } = makeView(ChatPane, otherTerm);
      view.handleSend(cx);
      await cx.drain();
    }
    viewA.text = "duplicate after many sends";
    viewA.handleSend(cx);
    await cx.drain();
    assert.equal(h.sendsTo(terminals[0].address), 1);

    h.setTerminals(allTerminals.filter((t) => t.address !== terminals[0].address));
    const { view: viewOther } = makeView(ChatPane, terminals[36]);
    viewOther.handleSend(cx);
    await cx.drain();
    h.setTerminals(allTerminals);
    viewA.handleSend(cx);
    await cx.drain();
    assert.equal(h.sendsTo(terminals[0].address), 1);

    // Positive end proof (same address finished or replaced instance) allows pruning.
    const lockA = { address: terminals[0].address, terminalKey: terminalKeyFromInstanceKey(viewA.activeInstanceKey) };
    assert.equal(piFirstSendLockEnded(lockA, [{ ...terminals[0], state: "finished" }]), true);
    assert.equal(
      piFirstSendLockEnded(
        lockA,
        [rawPiTerminal({ address: terminals[0].address, piPath: terminals[0].records["desktop-chat"].msg, id: 88888, pid: 88888 })],
      ),
      true,
    );

    // 2. draft_held (exit 12) keeps composer text and releases the lock so a retry succeeds.
    const { view: heldView } = makeView(ChatPane, terminals[37], { chatMode: true });
    sendHandler = () => ({
      code: 12,
      stdout: "",
      stderr: JSON.stringify({ error: { kind: "draft_held", message: "draft held in terminal" } }),
    });
    heldView.handleSend(cx);
    await cx.drain();
    assert.equal(heldView.text, "first");
    assert.equal(heldView.canSend(), true);
    sendHandler = null;
    heldView.handleSend(cx);
    await cx.drain();
    assert.equal(h.sendsTo(terminals[37].address), 2);

    // 3. Unconfirmed send (started: false) blocks a duplicate send.
    const { view: unconfView } = makeView(ChatPane, terminals[38], { chatMode: true });
    sendHandler = () => ({
      code: 0,
      stdout: JSON.stringify({ held_ms: 0, hold_reason: null, started: false, status: "idle", turn: 1 }),
      stderr: "",
    });
    unconfView.handleSend(cx);
    await cx.drain();
    sendHandler = null;
    assert.equal(unconfView.canSend(), false);
    unconfView.handleSend(cx);
    await cx.drain();
    assert.equal(h.sendsTo(terminals[38].address), 1);

    // 4. Pre-send exception releases the lock, keeps composer text, and allows a retry in both chatMode values.
    for (const [idx, chatMode] of [[39, true], [40, false]]) {
      const { view: errView } = makeView(ChatPane, terminals[idx], { chatMode });
      const origResolve = errView.resolveCurrentTarget;
      let shouldThrow = true;
      errView.resolveCurrentTarget = () => {
        if (shouldThrow && errView.sending) {
          shouldThrow = false;
          throw new Error("pre-send check boom");
        }
        return origResolve();
      };
      errView.handleSend(cx);
      await cx.drain();
      assert.equal(errView.text, "first", `chatMode=${chatMode}`);
      assert.equal(h.sendsTo(terminals[idx].address), 0, `chatMode=${chatMode}`);
      assert.equal(errView.canSend(), true, `chatMode=${chatMode}`);
      errView.handleSend(cx);
      await cx.drain();
      assert.equal(h.sendsTo(terminals[idx].address), 1, `chatMode=${chatMode}`);
    }

    // Post-send exception (transport started, then delivery promise rejects) keeps lock and clears busy state.
    const { view: postThrowView } = makeView(ChatPane, terminals[41], { chatMode: true });
    sendHandler = () => { throw new Error("post-send transport boom"); };
    postThrowView.handleSend(cx);
    await cx.drain();
    sendHandler = null;
    assert.equal(postThrowView.canSend(), false);
    postThrowView.handleSend(cx);
    await cx.drain();
    assert.equal(h.sendsTo(terminals[41].address), 1);

    // 5. Bound file_id mismatch after poll bound file A refuses send; matching file_id control allows it.
    const { view: swapView, target: swapTarget } = makeView(ChatPane, terminals[42]);
    const swapPath = swapTarget.piPath;
    const hdr = `${JSON.stringify({ type: "session", id: SID_A })}\n`;
    fs.writeFileSync(swapPath, hdr);
    const oldId = runReader(["--agent", "pi", "--pi-id", SID_A, "--pi-path", swapPath, "--verify-only"], env).file_id;
    fs.writeFileSync(`${swapPath}.replacement`, hdr);
    const newId = runReader(["--agent", "pi", "--pi-id", SID_A, "--pi-path", `${swapPath}.replacement`, "--verify-only"], env).file_id;
    assert.notEqual(oldId, newId);
    fs.renameSync(`${swapPath}.replacement`, swapPath);
    getHandler = () => {
      Object.assign(swapView, {
        transcriptPath: swapPath,
        transcriptFileId: oldId,
        verifiedInstanceKey: swapTarget.instanceKey,
      });
    };
    swapView.handleSend(cx);
    await cx.drain();
    getHandler = null;
    assert.equal(h.sendsTo(terminals[42].address), 0);

    // Matching bound file_id control on the same path succeeds.
    const { view: matchView, target: matchTarget } = makeView(ChatPane, terminals[43]);
    const matchPath = matchTarget.piPath;
    fs.writeFileSync(matchPath, hdr);
    const matchId = runReader(["--agent", "pi", "--pi-id", SID_A, "--pi-path", matchPath, "--verify-only"], env).file_id;
    getHandler = () => {
      Object.assign(matchView, {
        transcriptPath: matchPath,
        transcriptFileId: matchId,
        verifiedInstanceKey: matchTarget.instanceKey,
      });
    };
    matchView.handleSend(cx);
    await cx.drain();
    getHandler = null;
    assert.equal(h.sendsTo(terminals[43].address), 1);
    fs.rmSync(swapPath, { force: true });
    fs.rmSync(matchPath, { force: true });

    // 6. Qualified remote (machine/bare) first dispatch routes reader to target machine and blocks retry on lost reply.
    const { view: remoteView } = makeView(ChatPane, remoteRaw);
    const execStart = h.execCalls.length;
    sendHandler = () => ({
      code: 5,
      stdout: "",
      stderr: JSON.stringify({ error: { kind: "unavailable", message: "lost line", hint: "check before retry" } }),
    });
    remoteView.handleSend(cx);
    await cx.drain();
    sendHandler = null;
    assert.ok(h.execCalls.slice(execStart).some((call) => call.options?.on === "otherbox"));
    const remoteSend = h.sendCalls.filter((c) => c.includes("otherbox/t99"));
    assert.equal(remoteSend.length, 1);
    assert.ok(remoteSend[0].includes(`desktop-chat=${SID_A}`));
    remoteView.handleSend(cx);
    await cx.drain();
    assert.equal(h.sendsTo("otherbox/t99"), 1);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

function installImageHost({ picker, removed = [], savedRecord, onKeep, onRemove } = {}) {
  const hash = "a".repeat(64);
  const magic = "89504e470d0a1a0a";
  viewHost.exec = async (cmd, args) => {
    if (cmd === "python3" && savedRecord) {
      return { code: 0, stdout: JSON.stringify(savedRecord()) };
    }
    const script = args[1];
    const rest = args.slice(3);
    if (script.includes("--file-selection")) return picker();
    if (["map", "sent"].includes(rest[1])) return { code: 0, stdout: rest.length === 2 ? "none\n" : "ok\n" };
    if (script.includes("echo \"kept")) {
      onKeep?.(rest[1], `${rest[2]}.png`);
      return { code: 0, stdout: `kept 20 ${magic} ${rest[2]}.png 1 1 ${hash} 1:1:20:1:1\n` };
    }
    if (rest[1] === "send") return { code: 0, stdout: rest.slice(4).map((name) => `ok ${name} 20 ${magic} ${hash} 1:1:20:1:1\n`).join("") };
    if (script.includes("rm -f --")) {
      removed.push(...rest.slice(1));
      for (const name of rest.slice(1)) onRemove?.(name);
    }
    return { code: 0, stdout: "ok\n" };
  };
}

test("an image picked while one session is active never goes to the next session", async () => {
  const ChatPane = await loadChatPane();
  const rawA = rawPiTerminal({ address: "t35", sid: SID_A, piPath: "/example/a.jsonl" });
  const rawB = rawPiTerminal({ address: "t35", sid: SID_B, piPath: "/example/b.jsonl" });
  const removed = [];
  async function run(changeDuringPick) {
    const { view } = makeView(ChatPane, rawA);
    let live = chatTarget(appTerminal(rawA));
    view.resolveCurrentTarget = () => live;
    delete view.syncTargetState;
    delete view.imageTrayShown;
    Object.assign(view, {
      imageInput: true,
      appHomeDir: "/example",
      expandedTools: new Set(),
      observeStopTurn: () => false,
      parser: { turns: [], reset() {} },
      draft: null,
    });
    const toB = () => {
      live = chatTarget(appTerminal(rawB));
      view.syncTargetState(live);
    };
    viewHost.hc = fakeHc({ getTerminal: () => live.sessionId === SID_A ? rawA : rawB }).hcFn;
    installImageHost({ removed, picker: () => {
      if (changeDuringPick) toB();
      return { code: 0, stdout: "/fixtures/note.png\n", stderr: "picker zenity 0" };
    } });
    const cx = makeCx();
    view.handlePickImages(cx);
    await cx.drain();
    if (!changeDuringPick) {
      assert.equal(view.composerImages.length, 1, "picked in A, kept while A is active");
      toB();
    }
    Object.assign(view, { verifiedInstanceKey: live.instanceKey, transcriptPath: "/example/b.jsonl", transcriptFileId: "2:2" });
    const dispatched = [];
    view.dispatchSend = (_cx, { target, sentText, sentImages }) => dispatched.push([target.sessionId, sentText, sentImages]);
    view.handleSend(cx);
    await cx.drain();
    assert.equal(view.composerImages.length, 0, `changeDuringPick=${changeDuringPick}`);
    assert.ok(view.imageRefusal, `changeDuringPick=${changeDuringPick}`);
    assert.deepEqual(dispatched, [[SID_B, "first", []]], `changeDuringPick=${changeDuringPick}`);
    for (let i = 0; i < 100 && removed.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(removed.length, 1, `kept copy deleted, changeDuringPick=${changeDuringPick}`);
    removed.length = 0;
  }

  await run(true);
  await run(false);
});

test("saved-only Pi refuses image input and staged delivery but can still send text", async () => {
  const ChatPane = await loadChatPane();
  const raw = { ...rawPiTerminal({ address: "otherbox/t35", withRecord: false }), cwd: "/example/repo" };
  const { view, target } = makeView(ChatPane, raw);
  const saved = { ok: true, guessed: false, path: "/example/a.jsonl", file_id: "1:1" };
  Object.assign(view, { imageInput: true, appHomeDir: "/example", verifiedInstanceKey: target.instanceKey,
    transcriptPath: saved.path, transcriptFileId: saved.file_id });
  delete view.imageTrayShown;
  const inputs = [];
  const transport = fakeHc({ getTerminal: raw });
  viewHost.hc = transport.hcFn;
  installImageHost({ savedRecord: () => saved, picker: () => { inputs.push("picker"); },
    onKeep: (kind) => inputs.push(kind) });
  const cx = makeCx();
  for (const input of ["handlePickImages", "handlePasteImage"]) {
    view.imageRefusal = null;
    view[input](cx);
    await cx.drain();
    assert.match(view.imageRefusal ?? "", /pi-session\.js/);
  }
  assert.deepEqual(inputs, []);
  assert.deepEqual(view.composerImages, []);
  // A tray from before the live-record requirement must not send or copy remotely.
  view.composerImages = [{ path: "/example/old.png", sessionKey: JSON.stringify([target.instanceKey, saved.path, saved.file_id]) }];
  view.imageRefusal = null;
  view.handleSend(cx);
  await cx.drain();
  assert.match(view.imageRefusal ?? "", /pi-session\.js/);
  assert.deepEqual(transport.calls.filter(([cmd]) => ["put", "send"].includes(cmd)), []);
  assert.deepEqual(view.composerImages, []);
  assert.equal(view.text, "first");
  view.handleSend(cx);
  await cx.drain();
  const calls = transport.calls.filter(([cmd]) => cmd === "send");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].at(-1), "first");
  assert.ok(!calls[0].includes("--if-record"));
});

test("a clipboard copy survives unavailable identity proof and retries only in its original conversation", async (t) => {
  const ChatPane = await loadChatPane();
  for (const same of [true, false]) {
    await t.test(same ? "same record" : "different record", async (t) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "image-session-"));
      t.after(() => fs.rmSync(home, { recursive: true, force: true }));
      const dir = path.join(home, "data/chat-pane/images");
      fs.mkdirSync(dir, { recursive: true });
      const a = rawPiTerminal({ piPath: "/example/a.jsonl" });
      const b = rawPiTerminal({ sid: SID_B, piPath: "/example/b.jsonl" });
      const saved = { ok: true, guessed: false, path: "/example/a.jsonl", file_id: "1:1" };
      const { view, target } = makeView(ChatPane, a);
      Object.assign(view, { imageInput: true, appHomeDir: home, verifiedInstanceKey: target.instanceKey,
        transcriptPath: saved.path, transcriptFileId: saved.file_id });
      delete view.imageTrayShown;
      const bytes = Buffer.alloc(20, 42);
      const removed = [];
      let live = a;
      let unavailable = false;
      const transport = fakeHc({ getTerminal: () => live, onGet: () => {
        if (unavailable) throw new Error("fixture: terminal check timed out");
      } });
      viewHost.hc = transport.hcFn;
      installImageHost({ savedRecord: () => saved, removed,
        onKeep: (_kind, name) => fs.writeFileSync(path.join(dir, name), bytes),
        onRemove: (name) => fs.rmSync(path.join(dir, name)),
      });
      const cx = makeCx();
      view.handlePasteImage(cx);
      await cx.drain();
      const [kept] = view.composerImages;
      assert.equal(kept?.sessionKey, target.instanceKey);
      unavailable = true;
      view.handleSend(cx);
      await cx.drain();
      assert.ok(view.imageRefusal);
      assert.deepEqual(view.composerImages, [kept]);
      assert.deepEqual(removed, []);
      assert.deepEqual(fs.readFileSync(kept.path), bytes);
      assert.deepEqual(transport.calls.filter(([cmd]) => ["put", "send"].includes(cmd)), []);

      // The app snapshot still says A. The fresh core response decides the retry.
      live = same ? a : b;
      unavailable = false;
      view.handleSend(cx);
      await cx.drain();
      const sent = transport.calls.filter(([cmd]) => cmd === "send");
      assert.deepEqual(view.composerImages, []);
      if (same) {
        assert.equal(sent.length, 1);
        assert.ok(sent[0].includes(`desktop-chat=${SID_A}`));
        assert.ok(sent[0].at(-1).includes(kept.path));
        assert.deepEqual(removed, []);
        assert.deepEqual(fs.readFileSync(kept.path), bytes);
      } else {
        assert.deepEqual(sent, []);
        assert.deepEqual(removed, [path.basename(kept.path)]);
        assert.ok(!fs.existsSync(kept.path));
      }
    });
  }
});

test("a timeout after paste and an unavailable transcript poll preserve the original tray entry", async () => {
  const ChatPane = await loadChatPane();
  const raw = rawPiTerminal({ piPath: "/example/a.jsonl" });
  const { view, target } = makeView(ChatPane, raw);
  Object.assign(view, { imageInput: true, appHomeDir: "/example" });
  delete view.imageTrayShown;
  delete view.pollOnce;
  const removed = [];
  let unavailable = false;
  const transport = fakeHc({ getTerminal: () => unavailable ? null : raw });
  viewHost.hc = transport.hcFn;
  installImageHost({ removed, onKeep: () => { unavailable = true; },
    savedRecord: () => ({ ok: false, error: "fixture: reader unavailable" }) });
  const cx = makeCx();
  view.handlePasteImage(cx);
  await cx.drain();
  const [copy] = view.composerImages;
  assert.equal(copy?.sessionKey, target.instanceKey);
  assert.ok(view.imageRefusal);
  await view.pollOnce(target, cx);
  assert.ok(view.readError);
  view.handleSend(cx);
  await cx.drain();
  assert.deepEqual(view.composerImages, [copy]);
  assert.deepEqual(removed, []);
  assert.ok(!transport.calls.some(([cmd]) => ["put", "send"].includes(cmd)));
});

test("a changed core record stops the next remote copy even while the app still shows the old session", async () => {
  const ChatPane = await loadChatPane();
  const raw = { ...rawPiTerminal({ address: "otherbox/t36", piPath: "/example/a.jsonl" }), cwd: "/example" };
  const other = rawPiTerminal({ address: raw.address, sid: SID_B, piPath: "/example/b.jsonl" });
  const { view, target } = makeView(ChatPane, raw);
  Object.assign(view, { imageInput: true, appHomeDir: "/example", transcriptPath: target.piPath,
    transcriptFileId: "1:1", verifiedInstanceKey: target.instanceKey });
  delete view.imageTrayShown;
  const removed = [], puts = [];
  const transport = fakeHc({ getTerminal: () => puts.length ? other : raw });
  viewHost.hc = (args) => {
    if (args[0] !== "put") return transport.hcFn(args);
    puts.push(args.at(-1));
    return { code: 0, stdout: JSON.stringify({ path: `/remote/${path.basename(args.at(-1))}` }) };
  };
  installImageHost({ removed });
  const cx = makeCx();
  view.handlePasteImage(cx);
  await cx.drain();
  view.handlePasteImage(cx);
  await cx.drain();
  const names = view.composerImages.map((img) => img.path);
  assert.equal(names.length, 2);
  view.handleSend(cx);
  await cx.drain();
  assert.deepEqual(puts, names.slice(0, 1));
  assert.deepEqual(view.composerImages, []);
  assert.deepEqual(removed, names.map((p) => path.basename(p)));
  assert.ok(!transport.calls.some(([cmd]) => cmd === "send"));
});

test("live Claude and first-message Pi send images with a conversation guard", async (t) => {
  const ChatPane = await loadChatPane();
  for (const agent of ["claude", "pi"]) {
    await t.test(agent, async () => {
      const file = `/example/${agent}.jsonl`;
      const raw = rawPiTerminal({ address: "t80", piPath: file });
      if (agent === "claude") {
        raw.foreground = { pid: 401, name: "claude", argv: ["claude"] };
        raw.status.app = raw.records["desktop-chat"].app = "claude-code";
      }
      const { view, target } = makeView(ChatPane, raw);
      const record = agent === "pi"
        ? { ok: true, guessed: false, reason: "no_pi_session", path: null, file_id: null, pi_missing_path: file }
        : { ok: true, guessed: false, path: file, file_id: "1:1" };
      Object.assign(view, { imageInput: true, appHomeDir: "/example", transcriptPath: record.path,
        transcriptFileId: record.file_id, verifiedInstanceKey: record.path ? target.instanceKey : null });
      delete view.imageTrayShown;
      const transport = fakeHc({ getTerminal: raw });
      viewHost.hc = transport.hcFn;
      installImageHost({ savedRecord: () => record });
      const cx = makeCx();
      view.handlePasteImage(cx);
      await cx.drain();
      const [copy] = view.composerImages;
      assert.ok(copy);
      view.handleSend(cx);
      await cx.drain();
      const sends = transport.calls.filter(([cmd]) => cmd === "send");
      assert.equal(sends.length, 1);
      assert.ok(sends[0].includes(`desktop-chat=${SID_A}`));
      assert.ok(sends[0].at(-1).includes(copy.path));
      assert.deepEqual(view.composerImages, []);
      if (agent === "pi") assert.equal(view.canSend(), false, "no duplicate first send before Pi writes its file");
    });
  }
});

test("an absent terminal keeps the copy, a confirmed exit removes it, and a local draft needs no terminal", async () => {
  const ChatPane = await loadChatPane();
  const raw = rawPiTerminal({ piPath: "/example/a.jsonl" });
  const { view } = makeView(ChatPane, raw);
  delete view.syncTargetState;
  delete view.imageTrayShown;
  Object.assign(view, { imageInput: true, appHomeDir: "/example", expandedTools: new Set(),
    observeStopTurn: () => false, parser: { turns: [], reset() {} } });
  const removed = [];
  installImageHost({ removed });
  const transport = fakeHc({ getTerminal: raw });
  viewHost.hc = transport.hcFn;
  const cx = makeCx();
  view.handlePasteImage(cx);
  await cx.drain();
  const [copy] = view.composerImages;
  assert.ok(copy);
  const absent = resolveBoundTarget(view.binding, { terminals: [] });
  view.syncTargetState(absent);
  assert.deepEqual(view.composerImages, [copy]);
  assert.deepEqual(removed, []);
  const ended = chatTarget(appTerminal({ ...raw, state: "exited" }));
  view.syncTargetState(ended);
  assert.deepEqual(view.composerImages, []);
  assert.deepEqual(removed, [path.basename(copy.path)]);

  const { view: draft } = makeView(ChatPane, raw);
  Object.assign(draft, { draft: { id: "draft-a", state: "draft" }, draftKind: "pi", activeInstanceKey: null,
    imageInput: true, appHomeDir: "/example", observeStopTurn: () => false });
  delete draft.syncTargetState;
  delete draft.imageTrayShown;
  transport.calls.length = 0;
  draft.handlePasteImage(cx);
  await cx.drain();
  draft.syncTargetState(absent);
  assert.equal(draft.composerImages.length, 1);
  assert.equal(draft.composerImages[0].sessionKey, null);
  assert.deepEqual(transport.calls, []);
});

test("a paste with a missing cached session key cannot reach a later session", async () => {
  const ChatPane = await loadChatPane();
  const { view } = makeView(ChatPane, rawPiTerminal({ piPath: "/example/a.jsonl" }));
  const next = chatTarget(appTerminal(rawPiTerminal({ sid: SID_B, piPath: "/example/b.jsonl" })));
  installImageHost();
  delete view.imageTrayShown;
  Object.assign(view, { activeInstanceKey: null, imageInput: true, appHomeDir: "/example" });
  const cx = makeCx();
  view.handlePasteImage(cx);
  await cx.drain();

  // B is now verified in the same terminal. Send must still deliver the original text alone.
  Object.assign(view, { resolveCurrentTarget: () => next, activeInstanceKey: next.instanceKey,
    verifiedInstanceKey: next.instanceKey, transcriptPath: next.piPath, transcriptFileId: "2:2" });
  const messages = [];
  view.dispatchSend = (_cx, { target, sentText }) => messages.push([target.sessionId, sentText]);
  view.handleSend(cx);
  await cx.drain();
  assert.deepEqual(messages, [[SID_B, "first"]]);
});

test("Send drops stale and unbound tray entries without a session sync", async () => {
  const ChatPane = await loadChatPane();
  const { view, target } = makeView(ChatPane, rawPiTerminal({ sid: SID_B, piPath: "/example/b.jsonl" }));
  const previous = chatTarget(appTerminal(rawPiTerminal({ piPath: "/example/a.jsonl" })));
  delete view.imageTrayShown;
  Object.assign(view, { imageInput: true, verifiedInstanceKey: target.instanceKey,
    transcriptPath: target.piPath, transcriptFileId: "2:2" });
  const messages = [];
  view.dispatchSend = (_cx, message) => messages.push(message);
  for (const sessionKey of [previous.instanceKey, null]) {
    view.composerImages = [{ path: "/example/note.png", sessionKey }];
    const cx = makeCx();
    view.handleSend(cx);
    await cx.drain();
    assert.deepEqual(view.composerImages, [], `stale tray entry: ${sessionKey}`);
    assert.deepEqual(messages, []);
    assert.equal(view.composer.value(), "first");
  }
});

test("closing a pane frees its first-send lock before dispatch and keeps it unconfirmed after dispatch", async () => {
  const ChatPane = await loadChatPane();
  const tmpHome = piHome("close");
  const never = () => new Promise(() => {});
  const waitFor = async (cond) => {
    for (let i = 0; i < 1000 && !cond(); i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(cond());
  };
  try {
    const sessionsDir = path.join(tmpHome, ".pi", "agent", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const env = piEnv(tmpHome);
    const before = rawPiTerminal({ address: "t61", piPath: path.join(sessionsDir, "before.jsonl"), id: 610, pid: 610, fgPid: 611 });
    const after = rawPiTerminal({ address: "t62", piPath: path.join(sessionsDir, "after.jsonl"), id: 620, pid: 620, fgPid: 621 });
    let holdGet = false;
    let holdSend = false;
    let gets = 0;
    const h = installViewHost({
      terminalList: [before, after],
      env,
      onGet: () => { gets += 1; return holdGet ? never() : undefined; },
      onSend: () => (holdSend ? never() : OK_RECEIPT),
      // The image store of the test before is open: its record writes are not under test here.
      onExec: (args) => (args.includes("--pi-id") ? undefined : { code: 1, stdout: "", stderr: "" }),
    });

    // Closed while its first `hc get` is pending: nothing went out, so a new pane may send.
    holdGet = true;
    const { view: first } = makeView(ChatPane, before);
    first.stopTranscriptWatch = () => {};
    const firstCx = makeCx();
    first.handleSend(firstCx);
    firstCx.drain();
    await waitFor(() => gets > 0);
    first.close();
    holdGet = false;
    const { view: next } = makeView(ChatPane, before);
    assert.equal(next.piFirstSendLockPhase(), null);
    assert.equal(next.canSend(), true);
    const nextCx = makeCx();
    next.handleSend(nextCx);
    await nextCx.drain();
    assert.equal(h.sendsTo("t61"), 1);

    // Closed while its `hc send` is pending: the message may have gone, so no second send.
    holdSend = true;
    const { view: sender } = makeView(ChatPane, after);
    sender.stopTranscriptWatch = () => {};
    const senderCx = makeCx();
    sender.handleSend(senderCx);
    senderCx.drain();
    await waitFor(() => h.sendsTo("t62") > 0);
    sender.close();
    holdSend = false;
    const { view: again } = makeView(ChatPane, after);
    assert.equal(again.piFirstSendLockPhase(), "unconfirmed");
    assert.equal(again.canSend(), false);
    again.handleSend(makeCx());
    assert.equal(h.sendsTo("t62"), 1);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// Use the same module graph as ChatPane: the raw Claude proof lives in a private WeakMap.
async function claudeCards(t, address, multi = false) {
  const ChatPane = await loadChatPane();
  const { TranscriptParser } = await import(`../../_lib/transcript.js${GRAPH_TAG}`);
  const { cardQuestion, cardOutcomeLabel } = await import(`../question-card.js${GRAPH_TAG}`);
  const raw = rawPiTerminal({ address, piPath: "/claude/main.jsonl", state: "blocked", app: "claude-code" });
  raw.status.kind = "question";
  raw.records["desktop-chat"].app = "claude-code";
  raw.foreground = { pid: 401, name: "claude", argv: ["claude"] };
  const q = { question: "Which?", header: "Choose", multiSelect: multi,
    options: [{ label: "A", description: "First" }, { label: "B", description: "Second" }] };
  const record = { id: "req_" + "a".repeat(32), terminal: address, session: SID_A, tool_call_id: "ask",
    kind: "question", agent: "claude", status: "pending", created_at: new Date(0).toISOString(),
    expires_at: new Date(60000).toISOString(), questions: [{ ...structuredClone(q), multi_select: multi }] };
  const io = { records: [record], fresh: raw, latency: 0, confirmed: true, dispatches: [], reads: [], now: 100 };
  t.mock.method(performance, "now", () => io.now);
  const saved = { ...viewHost };
  t.after(() => Object.assign(viewHost, saved));
  const ok = (data) => ({ code: 0, stdout: JSON.stringify(data) });
  const staged = new Map();
  Object.assign(viewHost, {
    terminals: () => [raw],
    readTextFile: () => fs.readFileSync(path.resolve(TEST_DIR, "../request-answer.py"), "utf8"),
    writeTextFile: async (file, text) => staged.set(file, JSON.parse(text)),
    hc: async (args) => {
      if (args[0] === "get") return ok(io.fresh);
      io.dispatches.push(args);
      return ok({});
    },
    exec: async (_cmd, args) => {
      if (args[1].endsWith("requests_read.py")) {
        io.reads.push(args.at(-1));
        io.now += io.latency;
        return ok({ ok: true, now_ms: 0, records: io.records });
      }
      if (args[1].endsWith("chat_read.py")) return ok({ ok: true, guessed: false, eof: true,
        path: "/claude/main.jsonl", file_id: "f", size: 123, offset: 123, lines: [] });
      if (args[1].endsWith("request-answer.py")) {
        io.dispatches.push(args[2] === "--file" && staged.get(args[3]));
        await io.onHelper?.();
        return ok(io.refusal ?? { ok: true, result: "accepted", confirmed: io.confirmed });
      }
      return ok("/private/herdr-answer-test/answer");
    },
  });
  function card() {
    const { view, target } = makeView(ChatPane, raw, { chatMode: true });
    const parser = new TranscriptParser();
    parser.pushLines([{ type: "user", message: { role: "user", content: "Ask" } },
      { type: "assistant", message: { role: "assistant", content: [
        { type: "tool_use", id: "ask", name: "AskUserQuestion", input: { questions: [q] } },
      ] } }].map((r) => JSON.stringify(r)));
    const item = newestUnansweredToolCall(parser.turns);
    Object.assign(view, { parser, transcriptPath: target.claudePath, transcriptFileId: "f", transcriptMissing: false,
      transcriptAtEof: true, transcriptOffset: 123, verifiedInstanceKey: target.instanceKey, questionDraftRev: 0,
      questionSendInFlight: null, questionErrors: new Map(), questionAwaiting: new Map(), questionDrafts: new Map(),
      isPickedChatTheme: () => true, isQuestionKeysSupported: () => true });
    const ctx = () => view.buildQuestionCtx({ target });
    function result(value, extra = {}) {
      parser.pushLines([JSON.stringify({ type: "user", sessionId: SID_A,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "ask", content: "answered" }] },
        permissionDecision: { source: "hook" }, toolUseResult: { answers: { "Which?": value } }, ...extra })]);
    }
    return { view, result, shown: () => cardQuestion(item.question), label: () => cardOutcomeLabel(cardQuestion(item.question)), error: () =>
      ctx().sentByKey.get(item.itemKey)?.error ?? ctx().errorByKey.get(item.itemKey),
      async refresh() {
        const cx = makeCx();
        view.refreshTextCard(target, cx, Number.MAX_SAFE_INTEGER);
        await cx.drain();
        return Boolean(ctx().textCard?.request);
      },
      send(text = "") {
        view.textCard?.fields[0].set_value(text);
        view.questionDrafts.set(item.itemKey, multi ? [[0]] : text ? null : [0]);
        const binding = makeQuestionBinding({ ...view.currentQuestionBindingState(target, item.itemKey), item });
        const cx = makeCx();
        cx.sleep = async (ms) => { io.now += ms; io.onWait?.(); };
        view.handleSubmitQuestion(item, cx, binding);
        return cx.drain();
      },
    };
  }
  return { card, io, record };
}

test("Claude card offers text only for the bound, live question record and a fresh blocked question", async (t) => {
  const { card, io, record } = await claudeCards(t, "t91");
  const current = card();
  for (const change of [{ terminal: "t99" }, { session: SID_B }, { tool_call_id: "other" }, { agent: "pi" },
    { kind: "permission" }, { status: "closed" }, { expires_at: new Date(0).toISOString() },
    { questions: [{ ...record.questions[0], header: "Another" }] }]) {
    io.records = [{ ...record, ...change }];
    assert.equal(await current.refresh(), false, JSON.stringify(change));
  }
  io.records = [];
  assert.equal(await current.refresh(), false);
  io.records = [record];
  io.latency = 60001;
  assert.equal(await current.refresh(), false, "lease lost in transit");
  io.latency = 0;
  const fresh = io.fresh;
  io.fresh = { ...fresh, status: { ...fresh.status, kind: "permission" } };
  assert.equal(await current.refresh(), false);
  io.fresh = fresh;
  current.view.transcriptGuessed = true;
  assert.equal(await current.refresh(), false);
  current.view.transcriptGuessed = false;
  assert.ok(await current.refresh());
  assert.ok(io.reads.every((selector) => selector === "claude-question"));
  record.status = "closed";
  assert.equal(await current.refresh(), false);
  await current.send("custom");
  assert.deepEqual(io.dispatches, []);
});

test("Claude card sends one structured multi answer; two clicks and other text and key views cannot send again", async (t) => {
  const { card, io, record } = await claudeCards(t, "t92", true);
  const first = card(), second = card();
  await first.refresh();
  await second.refresh();
  const gate = Promise.withResolvers();
  io.onHelper = () => gate.promise;
  const sending = first.send("tea, B");
  await new Promise((resolve) => setImmediate(resolve));
  await first.send("tea, B");
  await second.send("other");
  await second.send();
  first.result("A, tea, B");
  gate.resolve();
  await sending;
  assert.deepEqual(io.dispatches, [{ v: 1, id: record.id, terminal: "t92", session: SID_A, decision: "accept",
    agent: "claude", tool_call_id: "ask", answers: [{ question_index: 0, selected: ["A"], custom_text: "tea, B" }] }]);
  assert.equal(first.shown().cardOutcome, "accepted");
  assert.deepEqual(first.shown().answers[0].selected, ["A"]);
  assert.equal(first.shown().answers[0].customText, "tea, B");
});

test("Claude labels use only guarded keys and take the slot before another card can send text", async (t) => {
  const { card, io } = await claudeCards(t, "t93");
  const keys = card(), text = card();
  await keys.refresh();
  await text.refresh();
  await keys.send();
  await text.send("other");
  assert.deepEqual(io.dispatches, [["keys", "--json", "--if-blocked", "question", "--if-app", "claude-code",
    "--if-record", `desktop-chat=${SID_A}`, "--", "t93", "1"]]);
});

test("Claude card requires a receipt and exact hook proof from the bound session; a terminal answer wins", async (t) => {
  let next = 100;
  for (const mode of ["hook", "no receipt", "no proof", "wrong answer", "sessionId", "session_id", "session", "terminal", "closed"]) {
    const { card, io } = await claudeCards(t, "t" + next++);
    const current = card();
    assert.ok(await current.refresh());
    const extra = mode.startsWith("session") ? { sessionId: undefined, [mode]: SID_B }
      : mode === "terminal" ? { permissionDecision: { source: "user_temporary" } } : {};
    const result = () => current.result(mode === "terminal" ? "B" : mode === "wrong answer" ? "tea " : "tea", extra);
    if (mode === "no receipt") { io.confirmed = false; io.onHelper = result; }
    else if (mode === "closed") io.refusal = { ok: false, result: "stale" };
    else if (mode !== "no proof") io.onWait = result;
    await current.send("tea");
    assert.deepEqual(io.dispatches.map((d) => d.answers), [[{ question_index: 0, selected: [], custom_text: "tea" }]], mode);
    if (mode === "no proof" || mode === "closed") {
      assert.ok(current.error(), mode);
      assert.ok(current.label(), mode);
      if (mode === "closed") continue;
      current.result("tea"); // Even the right proof is too late.
    }
    assert.equal(current.shown().cardOutcome, mode === "hook" ? "accepted" : mode === "terminal" ? "terminal" : "unconfirmed", mode);
    if (mode === "terminal") assert.deepEqual(current.shown().answers[0].selected, ["B"]);
  }
});

// Independent ChatPane views of one terminal. Only the host I/O is simulated.
async function questionViews(t, address) {
  const ChatPane = await loadChatPane();
  let piPath = "/pi/session.jsonl";
  const raw = rawPiTerminal({ address, piPath, state: "blocked" });
  raw.status.kind = "question";
  const question = { question: "Which?", header: "Choice", multiSelect: false,
    options: [{ label: "A", description: "First" }, { label: "B", description: "Second" }] };
  const request = { id: "req_" + "a".repeat(32), terminal: address, session: SID_A, tool_call_id: "ask",
    kind: "question", agent: "pi", status: "pending", expires_at: new Date(Date.now() + 60000).toISOString(),
    questions: [{ ...question, multi_select: false }] };
  const read = Promise.withResolvers(), receipt = Promise.withResolvers();
  const reads = [read.promise];
  let size = 123;
  const dispatches = [];
  const ok = (data) => ({ code: 0, stdout: JSON.stringify(data) });
  const store = new Map();
  const savedCalls = (key = address) => (store.get(CHAT_MODE_STATE)?.[key]?.sentQuestions ?? []).map((s) => s.callId);
  const saved = { ...viewHost };
  t.after(() => {
    delete viewHost.shared;
    delete viewHost.setShared;
    Object.assign(viewHost, saved);
  });
  Object.assign(viewHost, {
    terminals: () => [raw],
    shared: (key) => structuredClone(store.get(key)),
    setShared: (key, value) => store.set(key, structuredClone(value)),
    readTextFile: () => fs.readFileSync(path.resolve(TEST_DIR, "../request-answer.py"), "utf8"),
    hc: async (args) => {
      if (args[0] === "get") return ok(raw);
      dispatches.push(args);
      return ok({});
    },
    exec: async (_cmd, args) => {
      if (args[1].endsWith("chat_read.py")) {
        const lines = args.includes("--verify-only") ? [] : (await reads.shift() ?? []);
        for (const line of lines) size += Buffer.byteLength(line) + 1;
        return ok({ ok: true, guessed: false, eof: true, path: piPath, file_id: "f", size, offset: size, lines });
      }
      if (args[1].endsWith("requests_read.py")) return ok({ ok: true, now_ms: Date.now(), records: [request] });
      if (args.includes("--file")) {
        dispatches.push("helper");
        await receipt.promise;
        return ok({ ok: true, result: "accepted", confirmed: false });
      }
      return ok("/mock/herdr-answer-test/answer");
    },
  });
  const call = (id) => JSON.stringify({ type: "message", id: `m-${id}`, message: {
    role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id, name: "ask_user_question", arguments: { questions: [question] } },
    ],
  } });
  const history = (lines) => [
    JSON.stringify({ type: "session", version: 3, id: raw.records?.["desktop-chat"]?.title ?? SID_A }),
    JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "Ask" } }),
    ...lines,
  ];
  function observer(lines = []) {
    const { view, target } = makeView(ChatPane, raw, { chatMode: true });
    delete view.saveChatModeState;
    const parser = new TranscriptParser();
    if (lines) parser.pushLines(history(lines));
    Object.assign(view, {
      parser, transcriptPath: piPath, transcriptFileId: "f", transcriptMissing: false,
      transcriptAtEof: true, transcriptOffset: !lines ? 0 : lines.length ? 123 : 85, verifiedInstanceKey: target.instanceKey,
      questionSendInFlight: null, questionErrors: new Map(), questionAwaiting: new Map(), questionDrafts: new Map(),
      openTurns: new Set(), openGroups: new Set(), openCalls: new Set(), openThinking: new Set(),
      openQuestions: new Set(), expandedTools: new Set(), lastNewestTurnId: null,
      isPickedChatTheme: () => true, isQuestionKeysSupported: () => true,
    });
    view.restoreChatModeState(target);
    return { view, target, tick: () => view.reconcileQuestionState(target),
      poll: () => ChatPane.prototype.pollOnce.call(view, target, makeCx()) };
  }
  function card(text = "", field = true, { view, target } = observer([call("ask")])) {
    const item = newestUnansweredToolCall(view.parser.turns);
    const piCard = { item, request, fields: [{ value: () => text }] };
    view.textCard = field ? piCard : null;
    view.questionDrafts.set(item.itemKey, text ? null : [0]);
    const binding = makeQuestionBinding({ ...view.currentQuestionBindingState(target, item.itemKey), item });
    return {
      setField: (present) => { view.textCard = present ? piCard : null; },
      send() {
        const cx = makeCx();
        view.handleSubmitQuestion(item, cx, binding);
        return cx.drain();
      },
      error: () => view.buildQuestionCtx({ target }).errorByKey.get(item.itemKey),
    };
  }
  function moveSession(sid, file) {
    piPath = file;
    raw.records = sid ? { "desktop-chat": { app: "pi", title: sid, msg: file, state: "idle" } } : undefined;
  }
  return { card, dispatches, read, reads, receipt, observer, call, savedCalls, raw, history, moveSession };
}

test("Pi send slot survives a provisional reply and its later failure", async (t) => {
  const { card, dispatches, read, reads, receipt, observer, call, savedCalls } = await questionViews(t, "t86");
  receipt.resolve();
  await card("custom").send();
  const next = observer([call("ask")]);
  read.resolve([JSON.stringify({ type: "message", id: "part", message: {
    role: "assistant", content: [{ type: "text", text: "Working" }],
  } })]);
  await next.poll();
  const during = savedCalls();
  reads.push([JSON.stringify({ type: "message", id: "part", message: {
    role: "assistant", stopReason: "error", content: [],
  } })]);
  await next.poll();
  await card("", false, next).send();
  assert.deepEqual(dispatches, ["helper"]);
  assert.deepEqual(during, ["ask"]);
  assert.deepEqual(savedCalls(), ["ask"]);
});

test("Pi send slot clears on a final reply with two blocks and no message ID", async (t) => {
  const { card, read, receipt, observer, call, savedCalls } = await questionViews(t, "t87");
  receipt.resolve();
  await card("custom").send();
  assert.deepEqual(savedCalls(), ["ask"]);
  read.resolve([JSON.stringify({ type: "message", message: {
    role: "assistant", stopReason: "stop", content: [{ type: "text", text: "One" }, { type: "text", text: "Two" }],
  } })]);
  await observer([call("ask")]).poll();
  assert.deepEqual(savedCalls(), []);
});

test("Pi send slot survives a partial terminal list while another terminal sends", async (t) => {
  const { card, dispatches, read, receipt, raw, savedCalls } = await questionViews(t, "t81");
  const returning = card();
  receipt.resolve();
  await card("custom").send();
  read.resolve([]);
  raw.address = "t82";
  await card().send();
  const during = savedCalls();
  raw.address = "t81";
  await returning.send();
  assert.deepEqual(dispatches.map((d) => Array.isArray(d) ? d.at(-2) : d), ["helper", "t82"]);
  assert.deepEqual(during, ["ask"]);
  assert.deepEqual(savedCalls(), ["ask"]);
  assert.deepEqual(savedCalls("t82"), ["ask"]);
});

for (const [address, kind, notice] of [
  ["t83", "skipped line", { type: "chat_pane_skipped", reason: "long_entry" }],
  ["t84", "task notification", { type: "message", message: { role: "user", content: "<task-notification>done</task-notification>" } }],
]) {
  test(`Pi send slot survives a ${kind} after the call`, async (t) => {
    const { card, dispatches, read, receipt, observer, call, savedCalls } = await questionViews(t, address);
    const other = card();
    receipt.resolve();
    await card("custom").send();
    read.resolve([JSON.stringify(notice)]);
    await observer([call("ask")]).poll();
    await other.send();
    assert.deepEqual(dispatches, ["helper"]);
    assert.deepEqual(savedCalls(), ["ask"]);
  });
}

test("Pi send slot survives a path change until a different verified session replaces it", async (t) => {
  const { card, dispatches, read, observer, call, savedCalls, history, moveSession } = await questionViews(t, "t85");
  moveSession(null, "/pi/first.jsonl");
  read.resolve(history([call("ask")]));
  const first = observer(null);
  await first.poll();
  await card("", false, first).send();
  assert.equal(dispatches.length, 1);
  moveSession(SID_A, "/pi/moved.jsonl");
  const moved = observer([call("ask")]);
  await moved.poll();
  await card("", false, moved).send();
  assert.equal(dispatches.length, 1);
  assert.deepEqual(savedCalls(), ["ask"]);
  moveSession(SID_B, "/pi/next.jsonl");
  const next = observer([call("ask")]);
  await next.poll();
  assert.deepEqual(savedCalls(), []);
  await card("", false, next).send();
  assert.equal(dispatches.length, 2);
});

for (const delayed of [false, true]) {
  test(`Pi send slot survives an older ${delayed ? "poll after an unknown result" : "timer during dispatch"}`, async (t) => {
    const { card, dispatches, read, receipt, observer, savedCalls } = await questionViews(t, delayed ? "t76" : "t75");
    const old = observer(), sender = card("custom"), third = card();
    const poll = delayed ? old.poll() : null;
    const answering = sender.send();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(savedCalls(), ["ask"]);
    if (delayed) {
      receipt.resolve();
      await answering;
    }
    read.resolve([]);
    if (delayed) {
      await poll;
      // Even a later verified EOF is insufficient if the reader still lacks this call.
      await old.poll();
    } else old.tick();
    await third.send();
    assert.deepEqual(dispatches, ["helper"]);
    assert.deepEqual(savedCalls(), ["ask"]);
    receipt.resolve();
    await answering;
  });
}

test("Pi send slot clears when a fresh view reads the result and the next call", async (t) => {
  const { card, dispatches, read, receipt, observer, call, savedCalls } = await questionViews(t, "t77");
  receipt.resolve();
  await card("custom").send();
  assert.deepEqual(savedCalls(), ["ask"]);
  const next = observer();
  read.resolve([call("ask"), JSON.stringify({ type: "message", id: "result", message: {
    role: "toolResult", toolCallId: "ask", toolName: "ask_user_question", content: [],
  } }), call("next")]);
  await next.poll();
  assert.deepEqual(savedCalls(), []);
  await card("", false, next).send();
  await card("", false, observer([call("next")])).send();
  assert.deepEqual(dispatches.map((d) => Array.isArray(d) ? d[0] : d), ["helper", "keys"]);
  assert.deepEqual(savedCalls(), ["next"]);
});

for (const labelFirst of [true, false]) {
  test(`Pi question views share one send slot: ${labelFirst ? "delayed label then text" : "text then label"} with a lost receipt`, async (t) => {
    const { card, dispatches, read, receipt } = await questionViews(t, labelFirst ? "t71" : "t72");
    const label = card(), text = card("custom");
    const pending = labelFirst ? label.send() : null;
    const answering = text.send();
    // Let the helper start while the label read (if any) and receipt are on hold.
    await new Promise((resolve) => setImmediate(resolve));
    read.resolve();
    await (pending ?? label.send());
    assert.deepEqual(dispatches, ["helper"]);
    assert.ok(label.error());
    await card().send();
    assert.equal(dispatches.length, 1);
    receipt.resolve();
    await answering;
    await card().send();
    assert.equal(dispatches.length, 1);
  });
}

for (const appeared of [true, false]) {
  test(`Pi label click keeps its guarded key when an empty field ${appeared ? "appears" : "disappears"}`, async (t) => {
    const address = appeared ? "t73" : "t74";
    const { card, dispatches, read } = await questionViews(t, address);
    const label = card("", !appeared);
    label.setField(appeared);
    read.resolve();
    await label.send();
    assert.deepEqual(dispatches, [["keys", "--json", "--if-blocked", "question", "--if-app", "pi",
      "--if-record", `desktop-chat=${SID_A}`, "--", address, "1"]]);
  });
}

test("a failed profile check keeps the footer settings of the machine", async (t) => {
  const ChatPane = await loadChatPane();
  const { exec, readTextFile } = viewHost;
  t.after(() => Object.assign(viewHost, { exec, readTextFile }));
  const files = {
    ".pi/profiles/main/ops-footer/settings.json": '{"maximumRows":4}',
    ".pi/profiles/main/anthropic-usage/settings.json": '{"pollSeconds":120}',
  };
  viewHost.readTextFile = async (file) => files[file] ?? null;
  const view = Object.assign(Object.create(ChatPane.prototype), { chatMode: true, quotaFiles: {} });
  const refresh = async (machine, check) => {
    viewHost.exec = async () => check();
    let done;
    view.refreshFooterQuota({ machine }, { spawn: (run) => { done = run({ notify() {} }); } });
    await done;
    return [view.footerSettings.maximumRows, view.claudePollSeconds];
  };
  assert.deepEqual(await refresh("box", () => ({ code: 0, stdout: "main\n", stderr: "" })), [4, 120]);
  assert.deepEqual(await refresh("box", () => { throw new Error("timeout"); }), [4, 120]);
  // An absent profile is an answer, and the settings of one machine never count for another.
  assert.deepEqual(await refresh("box", () => ({ code: 0, stdout: "", stderr: "" })), [DEFAULT_OPS_FOOTER_SETTINGS.maximumRows, null]);
  await refresh("box", () => ({ code: 0, stdout: "main\n", stderr: "" }));
  assert.deepEqual(await refresh("other", () => { throw new Error("offline"); }), [DEFAULT_OPS_FOOTER_SETTINGS.maximumRows, null]);
});

test("footer settings that cannot be read are a failed read, not absent", { skip: process.getuid?.() === 0 }, async (t) => {
  await loadChatPane();
  const { readFooterSettings } = await import(`../../_lib/ops-footer-read.js${GRAPH_TAG}`);
  const home = piHome("footer");
  const profiles = path.join(home, ".pi/profiles");
  const file = path.join(profiles, "main/ops-footer/settings.json");
  const { exec, readTextFile } = viewHost;
  t.after(() => {
    Object.assign(viewHost, { exec, readTextFile });
    fs.chmodSync(profiles, 0o700);
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"maximumRows":4}');
  viewHost.exec = async (command, args) => {
    const { status, stdout } = spawnSync(command, args, { encoding: "utf8", env: { ...process.env, HOME: home } });
    return { code: status, stdout };
  };
  // Like the host for another machine: null for each file that it cannot read.
  viewHost.readTextFile = async (rel) => {
    try { return fs.readFileSync(path.join(home, rel), "utf8"); } catch { return null; }
  };
  const read = () => readFooterSettings({ machine: "box" });
  assert.equal((await read()).settings.maximumRows, 4);
  for (const target of [profiles, file]) {
    const { mode } = fs.statSync(target);
    fs.chmodSync(target, 0);
    assert.equal(await read(), undefined);
    fs.chmodSync(target, mode);
  }
});
