// node --test mods-local/chat-pane/test/pi-first-send.test.js
// First message from chat view to a hand-started Pi with a desktop-chat record and no session file yet.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { deliverChecked } from "../../_lib/deliver.js";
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
};
globalThis.__piFirstSendViewHost = viewHost;

const STUB_EXPORTS = {
  herdr: [
    "agents", "appHome", "checking", "closeOverlay", "focused", "home", "layout", "openOverlay",
    "panes", "props", "run", "settings", "setShared", "shared", "spaces", "terminals", "theme",
    "watchFolder", "window", "exec", "hc", "readTextFile", "runResult",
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
      while (tasks.length > 0) {
        await tasks.shift()();
      }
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
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-first-send-refuse-"));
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
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-first-send-view-"));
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
