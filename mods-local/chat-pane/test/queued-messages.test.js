// node --test mods-local/chat-pane/test/queued-messages.test.js
// Tests optimistic queued messages in chat mode: immediate appearance, transcript replacement
// without doubling, two equal texts in sequence, and refused sends showing nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { TranscriptParser } from "../../_lib/transcript.js";
import { deliverChecked, deliveryPlan } from "../../_lib/deliver.js";
import { sendMessage } from "../../_lib/send.js";
import {
  IDLE_EXPIRY_MS,
  PendingMessageQueue,
  runGuardedQueuedSend,
} from "../queued-messages.js";

const SID = "7b8f4a21-3d19-4c6e-8b5a-91d2e3f4a501";
const FILE = { ok: true, path: "/tmp/projects/demo/" + SID + ".jsonl", file_id: "10:42", reason: null, guessed: false };
const EXPECT = { path: FILE.path, fileId: FILE.file_id };

function claudeTarget({ state = "working", status = state, record = true } = {}) {
  return {
    kind: "ready",
    address: "t1",
    agent: "claude",
    status,
    reportedState: state,
    reportedApp: "claude-code",
    sessionId: SID,
    recordTitle: record ? SID : null,
    instanceKey: `ready:t1|claude|${SID}`,
  };
}

function claudeUserLine(text, ts) {
  return JSON.stringify({
    type: "user",
    timestamp: new Date(ts).toISOString(),
    sessionId: SID,
    message: { role: "user", content: text },
  });
}

function claudeQueuedAttachmentLine(text, ts) {
  return JSON.stringify({
    type: "attachment",
    timestamp: new Date(ts).toISOString(),
    sessionId: SID,
    attachment: { type: "queued_command", prompt: text, origin: { kind: "human" } },
  });
}

function okHc() {
  return async () => ({
    code: 0,
    stdout: JSON.stringify({ held_ms: 0, hold_reason: null, started: true, status: "working", turn: 2 }),
    stderr: "",
  });
}

test("sent message shows at once as queued, is replaced without doubling when the transcript holds it, and two equal texts both show", async () => {
  const parser = new TranscriptParser();
  const baseTs = Date.UTC(2026, 10, 30, 18, 0, 0);
  // Seed an active earlier turn (agent is working on it).
  parser.pushLines([claudeUserLine("Initial prompt", baseTs)]);

  const queue = new PendingMessageQueue();
  const target = claudeTarget({ state: "working" });
  const visibleTexts = (working = true) => [
    ...parser.turns.map((t) => t.user),
    ...queue.visibleItems({ working }).map((q) => q.text),
  ];

  // Defer hc send so we can verify the message renders at once before delivery settles.
  let releaseFirstSend = null;
  const hcGate = new Promise((resolve) => {
    releaseFirstSend = resolve;
  });
  const firstSendPromise = runGuardedQueuedSend({
    queue,
    canSendNow: deliveryPlan(target) !== null,
    target,
    text: "run tests",
    turns: parser.turns,
    now: () => baseTs + 1000,
    deliver: () => deliverChecked({
      target,
      text: "run tests",
      expect: EXPECT,
      verify: async () => FILE,
      current: () => target,
      send: (address, body, condition) => sendMessage({
        address,
        text: body,
        condition,
        hcFn: async () => {
          await hcGate;
          return {
            code: 0,
            stdout: JSON.stringify({ held_ms: 0, hold_reason: null, started: true, status: "working", turn: 2 }),
            stderr: "",
          };
        },
      }),
    }),
  });

  // Immediately after clicking Send, before verify/hc return and before transcript writes:
  assert.deepEqual(queue.visibleItems({ working: true }).map((q) => ({ text: q.text, queued: q.showQueuedMark })), [
    { text: "run tests", queued: true },
  ]);

  releaseFirstSend();
  const firstOut = await firstSendPromise;
  assert.equal(firstOut.queued, true);
  assert.equal(firstOut.sent, true);

  // Send a second identical text while still working on the earlier turn.
  const secondOut = await runGuardedQueuedSend({
    queue,
    canSendNow: deliveryPlan(target) !== null,
    target,
    text: "run tests",
    turns: parser.turns,
    now: () => baseTs + 2000,
    deliver: () => deliverChecked({
      target,
      text: "run tests",
      expect: EXPECT,
      verify: async () => FILE,
      current: () => target,
      send: (address, body, condition) => sendMessage({ address, text: body, condition, hcFn: okHc() }),
    }),
  });
  assert.equal(secondOut.queued, true);

  // Both equal queued messages show alongside the initial turn.
  assert.deepEqual(visibleTexts(true), ["Initial prompt", "run tests", "run tests"]);
  assert.equal(queue.visibleItems({ working: true }).every((q) => q.showQueuedMark), true);

  // Transcript absorbs the first "run tests": replaced (not doubled), and the second stays queued.
  parser.pushLines([claudeUserLine("run tests", baseTs + 3000)]);
  queue.reconcile(parser.turns, { working: true, nowMs: baseTs + 3500, pollCompleted: true });
  assert.deepEqual(visibleTexts(true), ["Initial prompt", "run tests", "run tests"]);
  assert.equal(queue.size, 1);

  // A subsequent poll before the second turn arrives must NOT falsely drop the second queued message.
  queue.reconcile(parser.turns, { working: true, nowMs: baseTs + 4500, pollCompleted: true });
  assert.deepEqual(visibleTexts(true), ["Initial prompt", "run tests", "run tests"]);
  assert.equal(queue.size, 1);

  // Transcript absorbs the second "run tests": both are now transcript turns, zero queued remain.
  parser.pushLines([claudeUserLine("run tests", baseTs + 5000)]);
  queue.reconcile(parser.turns, { working: true, nowMs: baseTs + 5500, pollCompleted: true });
  assert.deepEqual(visibleTexts(true), ["Initial prompt", "run tests", "run tests"]);
  assert.equal(queue.size, 0);

  // Claude Code queued_command attachment also replaces the optimistic entry without doubling,
  // and later promoting that attachment to a user turn does not eat a subsequent identical send.
  await runGuardedQueuedSend({
    queue,
    canSendNow: true,
    target,
    text: "same again",
    turns: parser.turns,
    now: () => baseTs + 6000,
    deliver: () => deliverChecked({
      target,
      text: "same again",
      expect: EXPECT,
      verify: async () => FILE,
      current: () => target,
      send: (address, body, condition) => sendMessage({ address, text: body, condition, hcFn: okHc() }),
    }),
  });
  await runGuardedQueuedSend({
    queue,
    canSendNow: true,
    target,
    text: "same again",
    turns: parser.turns,
    now: () => baseTs + 6500,
    deliver: () => deliverChecked({
      target,
      text: "same again",
      expect: EXPECT,
      verify: async () => FILE,
      current: () => target,
      send: (address, body, condition) => sendMessage({ address, text: body, condition, hcFn: okHc() }),
    }),
  });
  // First arrives as queued_command attachment -> absorbs #1, leaves #2 queued.
  parser.pushLines([claudeQueuedAttachmentLine("same again", baseTs + 7000)]);
  queue.reconcile(parser.turns, { working: true, nowMs: baseTs + 7100, pollCompleted: true });
  assert.equal(queue.size, 1);
  // That attachment promotes to a real user turn -> #2 must STILL remain queued until its own turn arrives.
  parser.pushLines([claudeUserLine("same again", baseTs + 8000)]);
  queue.reconcile(parser.turns, { working: true, nowMs: baseTs + 8100, pollCompleted: true });
  assert.equal(queue.size, 1);

  // If the agent returns to idle and the transcript never takes #2 after the grace window, it expires.
  queue.reconcile(parser.turns, { working: false, nowMs: baseTs + 9000, pollCompleted: true });
  assert.equal(queue.size, 1);
  // A timer tick with no fresh read of the transcript never expires it.
  queue.reconcile(parser.turns, { working: false, nowMs: baseTs + 9000 + IDLE_EXPIRY_MS, pollCompleted: false });
  assert.equal(queue.size, 1);
  const exp = queue.reconcile(parser.turns, { working: false, nowMs: baseTs + 9000 + IDLE_EXPIRY_MS, pollCompleted: true });
  assert.equal(exp.expired.length, 1);
  assert.equal(queue.size, 0);
});

test("a refused send shows no queued message", async () => {
  const parser = new TranscriptParser();
  const baseTs = Date.UTC(2026, 10, 30, 18, 10, 0);
  parser.pushLines([claudeUserLine("Working turn", baseTs)]);
  const queue = new PendingMessageQueue();

  // 1. Blocked agent refused by deliveryPlan before any send.
  const blocked = claudeTarget({ state: "blocked" });
  let hcCount = 0;
  const blockedOut = await runGuardedQueuedSend({
    queue,
    canSendNow: deliveryPlan(blocked) !== null,
    target: blocked,
    text: "should not queue",
    turns: parser.turns,
    now: () => baseTs + 1000,
    deliver: async () => {
      hcCount += 1;
      return { sent: true, result: { ok: true } };
    },
  });
  assert.equal(blockedOut.queued, false);
  assert.equal(blockedOut.sent, false);
  assert.equal(hcCount, 0);
  assert.equal(queue.size, 0);

  // 2. Read-only agy target refused before send.
  const agyTarget = { kind: "ready", address: "t2", agent: "agy", status: "idle", reportedState: "idle", reportedApp: "antigravity" };
  const agyOut = await runGuardedQueuedSend({
    queue,
    canSendNow: deliveryPlan(agyTarget) !== null,
    target: agyTarget,
    text: "read only",
    turns: parser.turns,
    now: () => baseTs + 2000,
    deliver: async () => ({ sent: true, result: { ok: true } }),
  });
  assert.equal(agyOut.queued, false);
  assert.equal(queue.size, 0);

  // 3. Async guard refusal during verify (session file changed / guessed) leaves no queued message.
  const ready = claudeTarget({ state: "working" });
  const verifyFailed = await runGuardedQueuedSend({
    queue,
    canSendNow: deliveryPlan(ready) !== null,
    target: ready,
    text: "verify fails",
    turns: parser.turns,
    now: () => baseTs + 3000,
    deliver: () => deliverChecked({
      target: ready,
      text: "verify fails",
      expect: EXPECT,
      verify: async () => ({ ...FILE, guessed: true }),
      current: () => ready,
      send: (address, body, condition) => sendMessage({ address, text: body, condition, hcFn: okHc() }),
    }),
  });
  assert.equal(verifyFailed.queued, false);
  assert.equal(verifyFailed.sent, false);
  assert.equal(queue.size, 0);

  // 4. Core refusal (exit 10 status_mismatch before typing) leaves no queued message.
  const coreRefused = await runGuardedQueuedSend({
    queue,
    canSendNow: deliveryPlan(ready) !== null,
    target: ready,
    text: "state changed",
    turns: parser.turns,
    now: () => baseTs + 4000,
    deliver: () => deliverChecked({
      target: ready,
      text: "state changed",
      expect: EXPECT,
      verify: async () => FILE,
      current: () => ready,
      send: (address, body, condition) => sendMessage({
        address,
        text: body,
        condition,
        hcFn: async () => ({
          code: 10,
          stdout: "",
          stderr: JSON.stringify({ error: { kind: "status_mismatch", message: "blocked now" } }),
        }),
      }),
    }),
  });
  assert.equal(coreRefused.queued, false);
  assert.equal(coreRefused.sent, true);
  assert.equal(coreRefused.result.ok, false);
  assert.equal(queue.size, 0);

  // 5. Unconfirmed send (started: false) also leaves no queued message.
  const unconfirmed = await runGuardedQueuedSend({
    queue,
    canSendNow: deliveryPlan(ready) !== null,
    target: ready,
    text: "unconfirmed",
    turns: parser.turns,
    now: () => baseTs + 5000,
    deliver: () => deliverChecked({
      target: ready,
      text: "unconfirmed",
      expect: EXPECT,
      verify: async () => FILE,
      current: () => ready,
      send: (address, body, condition) => sendMessage({
        address,
        text: body,
        condition,
        hcFn: async () => ({
          code: 0,
          stdout: JSON.stringify({ held_ms: 0, hold_reason: null, started: false, status: "idle", turn: 2 }),
          stderr: "",
        }),
      }),
    }),
  });
  assert.equal(unconfirmed.queued, false);
  assert.equal(unconfirmed.result.unconfirmed, true);
  assert.equal(queue.size, 0);
});
