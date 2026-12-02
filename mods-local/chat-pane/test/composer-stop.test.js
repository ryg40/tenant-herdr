// node --test mods-local/chat-pane/test/composer-stop.test.js
// Tests Stop safety in composer-stop.js: pre-key view guard, fresh terminal/file/turn verification,
// stale button refusal after eligibility or turn change, and superseded request lock ownership.
import test from "node:test";
import assert from "node:assert/strict";
import { buildStopScope, observeStopTarget, prepareStopClick, stopViewTurn } from "../composer-stop.js";
import { appTerminal, chatTarget } from "../target.js";

const SID_A = "0d5c4e6a-2f1b-4c9e-9a57-3b2f8e1c7d40";
const SID_B = "1e6d5f7b-3a2c-4d0f-8b68-4c3a9f2d8e51";
const PATH = "/tmp/s/a.jsonl";
const FILE_ID = "dev:1";

function rawTerminal(sid = SID_A, overrides = {}) {
  return {
    address: "peer.test/t8",
    state: "live",
    pid: 10,
    created_ms: 100,
    status: { app: "claude-code", state: "working" },
    cwd: "/work/a",
    foreground: { pid: 11, name: "claude", argv: ["/usr/bin/claude"], cwd: "/work/a" },
    records: { "desktop-chat": { app: "claude-code", state: "idle", title: sid, msg: PATH } },
    ...overrides,
  };
}

function makeView(sid = SID_A, overrides = {}, rawOverrides = {}) {
  const target = chatTarget(appTerminal(rawTerminal(sid, rawOverrides)));
  return {
    closed: false,
    isCheck: false,
    draft: false,
    chatMode: true,
    pickedTheme: true,
    phase: null,
    target,
    activeInstanceKey: target.instanceKey,
    verifiedInstanceKey: target.instanceKey,
    transcriptPath: PATH,
    transcriptFileId: FILE_ID,
    transcriptGuessed: false,
    readError: null,
    turnSeq: 0,
    ...overrides,
  };
}

const okFile = (overrides = {}) => ({ ok: true, guessed: false, path: PATH, file_id: FILE_ID, size: 100, ...overrides });

async function ranInterrupt(mutateDuringGet) {
  let view = makeView();
  const scope = buildStopScope(view);
  assert.ok(scope);
  const calls = [];
  const hcFn = async (args) => {
    calls.push(args);
    if (args[0] === "get") {
      if (mutateDuringGet) view = mutateDuringGet(view);
      return { code: 0, stdout: JSON.stringify(rawTerminal()), stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify({ outcome: "stopped", key: "esc" }), stderr: "" };
  };
  await stopViewTurn({
    scope,
    hcFn,
    verifyFile: async () => okFile(),
    readViewState: () => view,
  });
  return calls.some((args) => args[0] === "interrupt");
}

test("view stop guard blocks hc interrupt if the pane closes or its verified session changes during hc get", async () => {
  assert.equal(await ranInterrupt(null), true, "unchanged verified working pane sends interrupt");
  assert.equal(await ranInterrupt((s) => ({ ...s, closed: true })), false, "closed pane");
  assert.equal(await ranInterrupt((s) => ({ ...s, verifiedInstanceKey: "other-key" })), false, "other verified session");
  assert.equal(await ranInterrupt((s) => ({ ...s, transcriptFileId: "dev:2" })), false, "replaced transcript file");
  assert.equal(
    await ranInterrupt((s) => ({ ...s, target: { ...s.target, reportedState: "idle" } })),
    false,
    "pane no longer working",
  );
  // E2: newer view shows a non-agent process at the same PID while held hc get returns the old Claude reply.
  assert.equal(
    await ranInterrupt((s) => ({
      ...s,
      target: chatTarget(appTerminal(rawTerminal(SID_A, {
        foreground: { pid: 11, name: "vim", argv: ["/usr/bin/vim"], cwd: "/work/a" },
      }))),
    })),
    false,
    "newer view shows non-agent foreground at same pid",
  );
  // E2: non-agent foreground at both snapshots hides Stop and refuses even with a matching scope.
  const vimRaw = rawTerminal(SID_A, {
    foreground: { pid: 11, name: "vim", argv: ["/usr/bin/vim"], cwd: "/work/a" },
  });
  const vimView = makeView(SID_A, {}, { foreground: vimRaw.foreground });
  assert.equal(buildStopScope(vimView), null, "non-agent foreground hides Stop");
  const vimCalls = [];
  await stopViewTurn({
    scope: {
      target: vimView.target,
      address: vimView.target.address,
      record: vimView.target.recordTitle,
      app: "claude-code",
      bindKey: vimView.target.instanceKey,
      foregroundIdentity: vimView.target.foregroundIdentity,
      sessionPath: PATH,
      fileId: FILE_ID,
      turnSeq: 0,
      turn: vimView.target.turn,
    },
    hcFn: async (args) => {
      vimCalls.push(args);
      return { code: 0, stdout: JSON.stringify(vimRaw), stderr: "" };
    },
    verifyFile: async () => okFile(),
    readViewState: () => vimView,
  });
  assert.equal(vimCalls.some((args) => args[0] === "interrupt"), false, "non-agent foreground sends no interrupt");
});

test("fresh terminal identity, record path, or on-disk session file mismatch refuses without hc interrupt", async () => {
  async function ranWithFresh(freshOverride, fileOverride, { initialRaw = {}, onGet = null } = {}) {
    const view = makeView(SID_A, {}, initialRaw);
    const scope = buildStopScope(view);
    assert.ok(scope);
    let currentFile = okFile(fileOverride);
    const calls = [];
    const hcFn = async (args) => {
      calls.push(args);
      if (args[0] === "get") {
        if (onGet) currentFile = onGet(currentFile);
        return { code: 0, stdout: JSON.stringify(rawTerminal(SID_A, { ...initialRaw, ...freshOverride })), stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify({ outcome: "stopped", key: "esc" }), stderr: "" };
    };
    await stopViewTurn({
      scope,
      hcFn,
      verifyFile: async () => currentFile,
      readViewState: () => view,
    });
    return calls.some((args) => args[0] === "interrupt");
  }

  assert.equal(
    await ranWithFresh({ created_ms: 101, pid: 20, foreground: { pid: 21, name: "claude", argv: ["/usr/bin/claude"] } }, {}),
    false,
    "replaced terminal at same address",
  );
  assert.equal(
    await ranWithFresh({ foreground: { pid: 11, name: "vim", argv: ["/usr/bin/vim"] } }, {}),
    false,
    "different foreground process with same pid",
  );
  assert.equal(
    await ranWithFresh({ records: { "desktop-chat": { app: "claude-code", state: "idle", title: SID_A, msg: `${PATH}.next` } } }, {}),
    false,
    "record path changed while session title stayed the same",
  );
  assert.equal(
    await ranWithFresh({}, { file_id: "dev:99" }),
    false,
    "on-disk transcript file replaced before view polled",
  );
  // E1: on-disk session file replaced while hc get is in flight (after the first verify-only read succeeded).
  assert.equal(
    await ranWithFresh({}, {}, { onGet: () => okFile({ file_id: "dev:99" }) }),
    false,
    "on-disk transcript file replaced during hc get",
  );
  // E3: fresh hc get reports a later core turn while both snapshots still report working.
  assert.equal(
    await ranWithFresh({ turn: 8 }, {}, { initialRaw: { turn: 7 } }),
    false,
    "fresh hc get reports a later core turn",
  );
});

test("old Stop button scope refuses without hc interrupt after eligibility or turn changes", async () => {
  for (const mutate of [
    (v) => { v.pickedTheme = false; },
    (v) => { v.readError = "Could not read transcript."; },
    (v) => { v.transcriptGuessed = true; },
    (v) => { v.turnSeq += 1; },
    (v) => { v.target = chatTarget(appTerminal(rawTerminal(SID_A, { turn: 8 }))); },
  ]) {
    const view = makeView(SID_A, {}, { turn: 7 });
    const oldScope = buildStopScope(view);
    assert.ok(oldScope);
    mutate(view);
    const calls = [];
    const lock = { activeStop: null, stopNotice: null };
    const started = prepareStopClick({
      lock,
      scope: oldScope,
      readViewState: () => view,
      hcFn: async (args) => {
        calls.push(args);
        return { code: 0, stdout: JSON.stringify(rawTerminal(SID_A, { turn: 7 })), stderr: "" };
      },
      verifyFile: async () => okFile(),
    });
    if (started) await started.run();
    assert.equal(calls.some((args) => args[0] === "interrupt"), false);
  }

  // Test each in-flight guard on its own while hc get waits.
  for (const mutateInFlight of [
    (view) => { view.turnSeq += 1; },
    (_view, lock) => { lock.activeStop = null; },
  ]) {
    const view = makeView();
    const scope = buildStopScope(view);
    const lock = { activeStop: null, stopNotice: null };
    const heldGet = Promise.withResolvers();
    const calls = [];
    const started = prepareStopClick({
      lock,
      scope,
      readViewState: () => view,
      hcFn: async (args) => {
        calls.push(args);
        if (args[0] === "get") return heldGet.promise;
        return { code: 0, stdout: JSON.stringify({ outcome: "stopped", key: "esc" }), stderr: "" };
      },
      verifyFile: async () => okFile(),
    });
    assert.ok(started);
    const running = started.run();
    await new Promise(setImmediate);
    mutateInFlight(view, lock);
    heldGet.resolve({ code: 0, stdout: JSON.stringify(rawTerminal()), stderr: "" });
    await running;
    assert.equal(calls.some((args) => args[0] === "interrupt"), false);
  }
});

test("superseded Stop sends no key and does not unlock a newer Stop during overlap", async () => {
  // 1. E4: rendered A -> B -> A target transition between periodic syncs revokes A's in-flight request and old callback.
  {
    const targetA = chatTarget(appTerminal(rawTerminal(SID_A)));
    const targetB = chatTarget(appTerminal(rawTerminal(SID_B)));
    const state = {
      ...makeView(SID_A),
      target: targetA,
      activeStop: null,
      stopNotice: null,
      stopTurnSeq: 0,
      lastStopReportedState: "working",
    };
    const readViewState = () => {
      observeStopTarget(state, state.target);
      return { ...state, turnSeq: state.stopTurnSeq };
    };
    const scopeA = buildStopScope(readViewState());
    assert.ok(scopeA);
    const heldGet = Promise.withResolvers();
    const asked = Promise.withResolvers();
    const interrupts = [];
    const started = prepareStopClick({
      lock: state,
      scope: scopeA,
      readViewState,
      hcFn: async (args) => {
        if (args[0] === "get") {
          asked.resolve();
          return heldGet.promise;
        }
        interrupts.push(state.target.recordTitle);
        return { code: 0, stdout: JSON.stringify({ outcome: "stopped", key: "esc" }), stderr: "" };
      },
      verifyFile: async () => okFile(),
    });
    assert.ok(started);
    const task = started.run();
    await asked.promise;
    // Render observes B then A while activeInstanceKey still points to A (before periodic sync).
    state.target = targetB;
    observeStopTarget(state, targetB);
    state.target = targetA;
    observeStopTarget(state, targetA);
    heldGet.resolve({ code: 0, stdout: JSON.stringify(rawTerminal(SID_A)), stderr: "" });
    await task;
    assert.equal(
      prepareStopClick({
        lock: state,
        scope: scopeA,
        readViewState,
        hcFn: async () => {
          interrupts.push("stale-callback");
          return { code: 0, stdout: JSON.stringify(rawTerminal(SID_A)), stderr: "" };
        },
        verifyFile: async () => okFile(),
      }),
      null,
      "old A callback stays revoked after A -> B -> A",
    );
    assert.deepEqual(interrupts, []);
  }

  // 2. Late completion of A while B is in flight does not unlock B for an extra interrupt.
  {
    let view = makeView(SID_A);
    const lock = { activeStop: null, stopNotice: null };
    const replies = [Promise.withResolvers(), Promise.withResolvers()];
    const interrupted = [];
    const hcFn = async (args) => {
      if (args[0] === "get") {
        return { code: 0, stdout: JSON.stringify(rawTerminal(view.target.recordTitle)), stderr: "" };
      }
      interrupted.push(view.target.recordTitle);
      return replies[interrupted.length - 1].promise;
    };
    const click = (scope) => prepareStopClick({
      lock,
      scope,
      readViewState: () => view,
      hcFn,
      verifyFile: async () => okFile(),
    });

    const reqA = click(buildStopScope(view));
    assert.ok(reqA);
    const taskA = reqA.run();
    await new Promise(setImmediate);
    assert.deepEqual(interrupted, [SID_A]);

    // Switch to B and start B's Stop.
    view = makeView(SID_B, { turnSeq: 1 });
    lock.activeStop = null;
    const scopeB = buildStopScope(view);
    const reqB = click(scopeB);
    assert.ok(reqB);
    const taskB = reqB.run();
    await new Promise(setImmediate);
    assert.deepEqual(interrupted, [SID_A, SID_B]);

    // Duplicate click on B while B is pending is blocked.
    assert.equal(click(scopeB), null);

    // A's delayed reply returns while B is still pending; A must not unlock B.
    replies[0].resolve({ code: 0, stdout: JSON.stringify({ outcome: "stopped", key: "esc" }), stderr: "" });
    await taskA;
    assert.equal(click(scopeB), null);
    assert.deepEqual(interrupted, [SID_A, SID_B]);

    // Resolve B cleanly.
    replies[1].resolve({ code: 0, stdout: JSON.stringify({ outcome: "stopped", key: "esc" }), stderr: "" });
    await taskB;
  }
});
