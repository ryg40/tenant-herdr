// node --test mods-local/chat-pane/test/question-card.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { TranscriptParser, newestUnansweredToolCall, parseTranscript } from "../../_lib/transcript.js";
import { classifyQuestionCard, deliverQuestionAnswers } from "../../_lib/question-keys.js";
import { nodes } from "../../_lib/a2ui/tree.js";
import { foldedEntries } from "../folded-history.js";
import { pendingQuestionsInActiveTurn } from "../thread-format.js";
import {
  buildQuestionCardSurface,
  classifyPickedQuestionCard,
  picksAfterTyping,
  classifyQuestionKey,
  makePickedSentLock,
  makeQuestionBinding,
  matchQuestionBinding,
  preparePickedQuestionSend,
  reconcilePickedSentLocks,
  selectQuestionDraft,
  sentQuestionLockKey,
  submitQuestionAction,
} from "../question-card.js";

test("Pi uses keys for labels only, one answer for a single choice, and labels plus text for multiple choices", () => {
  const options = [{ label: "A" }, { label: "B" }];
  const item = { question: { harness: "pi", questions: [
    { question: "One?", multiSelect: false, options }, { question: "Many?", multiSelect: true, options },
  ] } };
  const action = (draftPicks, draftTexts) => submitQuestionAction({ item, draftPicks, draftTexts });
  const picks = [1, [0, 1]];
  assert.equal(action(picks, ["", ""]).kind, "multi");
  assert.equal(action(picks, ["C", ""]), null);
  assert.equal(action([null, []], ["C", ""]), null);
  assert.deepEqual(picksAfterTyping(item.question, picks, 1, "D"), picks);
  const next = picksAfterTyping(item.question, picks, 0, "C");
  assert.deepEqual(action(next, ["C", "D"]), { kind: "text", answers: [
    { question_index: 0, selected: [], custom_text: "C" }, { question_index: 1, selected: ["A", "B"], custom_text: "D" },
  ] });
  assert.deepEqual(action([1, []], ["", "D"]).answers, [
    { question_index: 0, selected: ["B"], custom_text: null }, { question_index: 1, selected: [], custom_text: "D" },
  ]);
});

test("Pi text counts code points and shows an error without cutting or falling back to option keys", () => {
  const item = { question: { harness: "pi", questions: [{ question: "Which?", multiSelect: true, options: [{ label: "A" }] }] } };
  const valid = " \n\t" + "𐐀".repeat(1997);
  const state = { item, draftPicks: [[0]], mode: "live_interactive", picked: true };
  assert.equal(submitQuestionAction({ ...state, draftTexts: [valid] }).answers[0].custom_text, valid);
  assert.equal(classifyQuestionKey({ key: "1" }, { ...state, fieldFocused: true }), null);
  for (const text of [valid + "x", " \t\n", "a\0", "a\r", "a\x1b", "a\x7f", "a\x9f", "a\ud800"]) {
    assert.equal(submitQuestionAction({ ...state, draftTexts: [text] }), null);
    const card = buildQuestionCardSurface({ ...state, draftTexts: [text] });
    assert.equal(card.canSubmit, false);
    assert.ok([...nodes(card.tree)].find((node) => node.kind === "textField")?.message);
  }
});

test("a rendered send cannot follow changed text or another Pi request", () => {
  const item = { itemKey: "q", id: "call", question: { harness: "pi", questions: [{ options: [{ label: "A" }] }] } };
  const state = { instanceKey: "t", transcriptPath: "/t", transcriptFileId: "f", draftRevision: 1,
    draftPicks: null, draftTexts: ["text"], requestId: "a", activeItem: item };
  const binding = makeQuestionBinding({ ...state, item });
  assert.equal(preparePickedQuestionSend({ binding, current: state }).action.kind, "text");
  for (const change of [{ requestId: "b" }, { draftTexts: ["changed"] }]) {
    assert.equal(preparePickedQuestionSend({ binding, current: { ...state, ...change } }).ok, false);
  }
});

const SID_A = "11111111-4780-4000-8000-111111111111";
const SID_B = "22222222-4780-4000-8000-111111111111";

function pendingQuestionTurns({ sid = SID_A, callId = "tu_q1", prompt = "How long may one retry wait?" } = {}) {
  const parser = new TranscriptParser();
  parser.pushLines([
    JSON.stringify({
      type: "user",
      sessionId: sid,
      timestamp: "2026-12-01T14:30:00.000Z",
      message: { role: "user", content: "Fix retry jitter." },
    }),
    JSON.stringify({
      type: "assistant",
      sessionId: sid,
      timestamp: "2026-12-01T14:31:00.000Z",
      message: {
        id: `m-${callId}`,
        role: "assistant",
        stop_reason: "tool_use",
        content: [{
          type: "tool_use",
          id: callId,
          name: "AskUserQuestion",
          input: {
            questions: [{
              question: prompt,
              header: "Retry cap",
              multiSelect: false,
              options: [
                { label: "Cap at 30 seconds (Recommended)", description: "Avoid long checkout blocks." },
                { label: "Follow the server", description: "Use Retry-After with no limit." },
                { label: "Always 5 seconds", description: "Ignore Retry-After." },
              ],
            }],
          },
        }],
      },
    }),
  ]);
  return parser.turns;
}

function makeTarget({ sid = SID_A, instanceKey = "t8|1000|42", ...overrides } = {}) {
  return {
    kind: "ready",
    address: "t8",
    agent: "claude",
    instanceKey,
    status: "blocked",
    reportedState: "blocked",
    reportedApp: "claude-code",
    report: { state: "blocked", kind: "question", app: "claude-code" },
    sessionId: sid,
    recordTitle: sid,
    ...overrides,
  };
}

function makeSessionState({
  sid = SID_A,
  instanceKey = "t8|1000|42",
  path = `/tmp/projects/demo/${sid}.jsonl`,
  fileId = "inode-1",
  callId = "tu_q1",
  prompt = "How long may one retry wait?",
} = {}) {
  const turns = pendingQuestionTurns({ sid, callId, prompt });
  const item = turns[0].items[0];
  const target = makeTarget({ sid, instanceKey });
  const verifiedSession = { ok: true, guessed: false, reset: false, eof: true, path, file_id: fileId };
  return { turns, item, target, path, fileId, verifiedSession };
}

async function tryPickedSend({ binding, current, session, sentLock = null, hcFn }) {
  const prepared = preparePickedQuestionSend({
    binding,
    current,
    sentLock,
    keysSupported: true,
  });
  if (!prepared.ok) return { sent: false };
  return deliverQuestionAnswers({
    boundAddress: session.target.address,
    expectedInstanceKey: prepared.expectedInstanceKey,
    expectedSession: prepared.expectedSession,
    cardItemKey: prepared.cardItemKey,
    cardCallId: prepared.cardCallId,
    optionIndex: prepared.action.optionIndex,
    picks: prepared.action.picks,
    readFresh: async () => ({
      target: session.target,
      verifiedSession: session.verifiedSession,
      turns: session.turns,
    }),
    hcFn,
  });
}

test("a selection alone (click or number key) gives no answer to send, and a digit in the composer selects nothing", async () => {
  const session = makeSessionState();
  const keyCalls = [];
  const hcFn = async (args) => {
    if (args[0] === "keys") keyCalls.push(args);
    return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
  };

  // With no selection, there is no answer to send and Send runs no hc keys.
  assert.equal(submitQuestionAction({ item: session.item, draftPicks: null }), null);
  const emptyBinding = makeQuestionBinding({
    instanceKey: session.target.instanceKey,
    transcriptPath: session.path,
    transcriptFileId: session.fileId,
    item: session.item,
    draftRevision: 0,
    draftPicks: null,
  });
  const emptyRes = await tryPickedSend({
    binding: emptyBinding,
    current: {
      instanceKey: session.target.instanceKey,
      targetInstanceKey: session.target.instanceKey,
      transcriptPath: session.path,
      transcriptFileId: session.fileId,
      activeItem: session.item,
      draftRevision: 0,
      draftPicks: null,
    },
    session,
    hcFn,
  });
  assert.equal(emptyRes.sent, false);
  assert.equal(keyCalls.length, 0);

  // Clicking an option or pressing a plain digit selects locally and sends nothing.
  let draftPicks = selectQuestionDraft(session.item.question, null, { kind: "select", questionIndex: 0, optionIndex: 0 });
  const mode = classifyPickedQuestionCard({
    item: session.item,
    target: session.target,
    boundAddress: session.target.address,
    expectedInstanceKey: session.target.instanceKey,
    turns: session.turns,
    sessionVerified: true,
    keysSupported: true,
  });
  const digitAction = classifyQuestionKey({ key: "2", modifiers: {} }, {
    composerFocused: false,
    item: session.item,
    mode,
  });
  assert.ok(digitAction);
  draftPicks = selectQuestionDraft(session.item.question, draftPicks, digitAction);
  assert.equal(keyCalls.length, 0);

  // A digit while the composer is focused selects nothing.
  const whileTyping = classifyQuestionKey({ key: "3", modifiers: {} }, {
    composerFocused: true,
    item: session.item,
    mode,
  });
  assert.equal(whileTyping, null);
  assert.equal(keyCalls.length, 0);
});

test("a stale picked Send after a digit change or a session change sends no key", async () => {
  const sessionA = makeSessionState({ sid: SID_A, instanceKey: "t8|1", path: "/tmp/s1.jsonl", fileId: "f1", callId: "local-1" });
  const sessionB = makeSessionState({
    sid: SID_B,
    instanceKey: "t8|2",
    path: "/tmp/s2.jsonl",
    fileId: "f2",
    callId: "local-1",
    prompt: "Different session question?",
  });

  const keyCalls = [];
  const hcFn = async (args) => {
    if (args[0] === "keys") keyCalls.push(args);
    return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
  };

  // Paint option 1 on session A.
  let draftA = selectQuestionDraft(sessionA.item.question, null, { kind: "select", questionIndex: 0, optionIndex: 0 });
  let revA = 1;
  const paintedKeyA = makeQuestionBinding({
    instanceKey: sessionA.target.instanceKey,
    transcriptPath: sessionA.path,
    transcriptFileId: sessionA.fileId,
    item: sessionA.item,
  });
  const paintedSendA = makeQuestionBinding({
    instanceKey: sessionA.target.instanceKey,
    transcriptPath: sessionA.path,
    transcriptFileId: sessionA.fileId,
    item: sessionA.item,
    draftRevision: revA,
    draftPicks: draftA,
  });

  // Finding 2: digit "2" changes the draft before repaint; clicking the painted Send emits nothing.
  const modeA = classifyPickedQuestionCard({
    item: sessionA.item,
    target: sessionA.target,
    boundAddress: sessionA.target.address,
    expectedInstanceKey: sessionA.target.instanceKey,
    turns: sessionA.turns,
    sessionVerified: true,
    keysSupported: true,
  });
  const digit2 = classifyQuestionKey({ key: "2", modifiers: {} }, {
    composerFocused: false,
    item: sessionA.item,
    mode: modeA,
  });
  draftA = selectQuestionDraft(sessionA.item.question, draftA, digit2);
  revA += 1;

  const afterDigit = await tryPickedSend({
    binding: paintedSendA,
    current: {
      instanceKey: sessionA.target.instanceKey,
      targetInstanceKey: sessionA.target.instanceKey,
      transcriptPath: sessionA.path,
      transcriptFileId: sessionA.fileId,
      activeItem: sessionA.item,
      draftRevision: revA,
      draftPicks: draftA,
    },
    session: sessionA,
    hcFn,
  });
  assert.equal(afterDigit.sent, false);
  assert.equal(keyCalls.length, 0);

  // Finding 1: session B loads reusing the same call ID; old digit binding and old Send both refuse.
  const currentB = {
    instanceKey: sessionB.target.instanceKey,
    targetInstanceKey: sessionB.target.instanceKey,
    transcriptPath: sessionB.path,
    transcriptFileId: sessionB.fileId,
    activeItem: sessionB.item,
    draftRevision: 1,
    draftPicks: [0],
  };
  assert.equal(matchQuestionBinding(paintedKeyA, currentB).ok, false);
  const afterSessionSwitch = await tryPickedSend({
    binding: paintedSendA,
    current: currentB,
    session: sessionB,
    hcFn,
  });
  assert.equal(afterSessionSwitch.sent, false);
  assert.equal(keyCalls.length, 0);

  // Freshly painted Send on session A sends the painted option once.
  const freshSendA = makeQuestionBinding({
    instanceKey: sessionA.target.instanceKey,
    transcriptPath: sessionA.path,
    transcriptFileId: sessionA.fileId,
    item: sessionA.item,
    draftRevision: revA,
    draftPicks: draftA,
  });
  const freshRes = await tryPickedSend({
    binding: freshSendA,
    current: {
      instanceKey: sessionA.target.instanceKey,
      targetInstanceKey: sessionA.target.instanceKey,
      transcriptPath: sessionA.path,
      transcriptFileId: sessionA.fileId,
      activeItem: sessionA.item,
      draftRevision: revA,
      draftPicks: draftA,
    },
    session: sessionA,
    hcFn,
  });
  assert.equal(freshRes.sent, true);
  assert.equal(keyCalls.length, 1);
  assert.equal(keyCalls[0].at(-1), "2");
});

test("after one successful picked send, a second Send for the same question sends no key even after timeout", async () => {
  const session = makeSessionState();
  const keyCalls = [];
  const hcFn = async (args) => {
    if (args[0] === "keys") keyCalls.push(args);
    return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
  };

  const draftPicks = selectQuestionDraft(session.item.question, null, { kind: "select", questionIndex: 0, optionIndex: 1 });
  const binding = makeQuestionBinding({
    instanceKey: session.target.instanceKey,
    transcriptPath: session.path,
    transcriptFileId: session.fileId,
    item: session.item,
    draftRevision: 1,
    draftPicks,
  });
  const current = {
    instanceKey: session.target.instanceKey,
    targetInstanceKey: session.target.instanceKey,
    transcriptPath: session.path,
    transcriptFileId: session.fileId,
    activeItem: session.item,
    draftRevision: 1,
    draftPicks,
  };

  const first = await tryPickedSend({ binding, current, session, hcFn });
  assert.equal(first.sent, true);
  assert.equal(keyCalls.length, 1);

  const sentLocks = new Map();
  const sentAt = 10_000;
  const lock = makePickedSentLock({
    address: session.target.address,
    sessionId: session.target.sessionId,
    transcriptPath: session.path,
    itemKey: session.item.itemKey,
    callId: session.item.id,
    at: sentAt,
  });
  assert.ok(lock);
  sentLocks.set(lock.key, lock.entry);

  // While the transcript is not read to its end, reconcile must not delete the lock.
  reconcilePickedSentLocks(sentLocks, {
    address: session.target.address,
    sessionId: session.target.sessionId,
    transcriptPath: session.path,
    activeKeys: new Set(),
    transcriptReady: false,
    nowMs: sentAt + 1_000,
    timeoutMs: 12_000,
  });
  assert.ok(sentLocks.get(lock.key));

  // After a reset with a new file ID and after the 12-second wait ends, lock stays and no second Send runs.
  const resetSession = makeSessionState({ fileId: "inode-2" });
  assert.equal(
    reconcilePickedSentLocks(sentLocks, {
      address: resetSession.target.address,
      sessionId: resetSession.target.sessionId,
      transcriptPath: resetSession.path,
      activeKeys: new Set([resetSession.item.itemKey]),
      transcriptReady: true,
      nowMs: sentAt + 12_000,
      timeoutMs: 12_000,
    }),
    true,
  );
  const lockAfterResetKey = sentQuestionLockKey({
    address: resetSession.target.address,
    sessionId: resetSession.target.sessionId,
    transcriptPath: resetSession.path,
    itemKey: resetSession.item.itemKey,
    callId: resetSession.item.id,
  });
  const lockAfterTimeout = sentLocks.get(lockAfterResetKey);
  assert.ok(lockAfterTimeout);
  assert.notEqual(
    classifyPickedQuestionCard({
      item: resetSession.item,
      target: resetSession.target,
      boundAddress: resetSession.target.address,
      expectedInstanceKey: resetSession.target.instanceKey,
      turns: resetSession.turns,
      sessionVerified: true,
      keysSupported: true,
      sentLocked: true,
      waiting: false,
    }),
    "live_interactive",
  );

  const resetDraft = selectQuestionDraft(resetSession.item.question, null, { kind: "select", questionIndex: 0, optionIndex: 1 });
  const resetBinding = makeQuestionBinding({
    instanceKey: resetSession.target.instanceKey,
    transcriptPath: resetSession.path,
    transcriptFileId: resetSession.fileId,
    item: resetSession.item,
    draftRevision: 1,
    draftPicks: resetDraft,
  });
  const second = await tryPickedSend({
    binding: resetBinding,
    current: {
      instanceKey: resetSession.target.instanceKey,
      targetInstanceKey: resetSession.target.instanceKey,
      transcriptPath: resetSession.path,
      transcriptFileId: resetSession.fileId,
      activeItem: resetSession.item,
      draftRevision: 1,
      draftPicks: resetDraft,
    },
    session: resetSession,
    sentLock: lockAfterTimeout,
    hcFn,
  });
  assert.equal(second.sent, false);
  assert.equal(keyCalls.length, 1);

  // Once the transcript reaches EOF with a new question replacing the old one, the old lock clears and the new question can send.
  const nextSession = makeSessionState({ callId: "tu_q2", fileId: "inode-2", prompt: "Second question?" });
  assert.equal(
    reconcilePickedSentLocks(sentLocks, {
      address: nextSession.target.address,
      sessionId: nextSession.target.sessionId,
      transcriptPath: nextSession.path,
      activeKeys: new Set([nextSession.item.itemKey]),
      transcriptReady: true,
      nowMs: sentAt + 13_000,
      timeoutMs: 12_000,
    }),
    true,
  );
  assert.equal(sentLocks.has(lock.key), false);
  const nextDraft = selectQuestionDraft(nextSession.item.question, null, { kind: "select", questionIndex: 0, optionIndex: 0 });
  const nextBinding = makeQuestionBinding({
    instanceKey: nextSession.target.instanceKey,
    transcriptPath: nextSession.path,
    transcriptFileId: nextSession.fileId,
    item: nextSession.item,
    draftRevision: 2,
    draftPicks: nextDraft,
  });
  const nextSend = await tryPickedSend({
    binding: nextBinding,
    current: {
      instanceKey: nextSession.target.instanceKey,
      targetInstanceKey: nextSession.target.instanceKey,
      transcriptPath: nextSession.path,
      transcriptFileId: nextSession.fileId,
      activeItem: nextSession.item,
      draftRevision: 2,
      draftPicks: nextDraft,
    },
    session: nextSession,
    sentLock: sentLocks.get(sentQuestionLockKey({
      address: nextSession.target.address,
      sessionId: nextSession.target.sessionId,
      transcriptPath: nextSession.path,
      itemKey: nextSession.item.itemKey,
      callId: nextSession.item.id,
    })) ?? null,
    hcFn,
  });
  assert.equal(nextSend.sent, true);
  assert.equal(keyCalls.length, 2);
});

test("bridge and desktop pending-question rules agree on continued notice turns, interrupts, and trailing empty notices", () => {
  const questionLine = (msgId, callId) => JSON.stringify({
    type: "assistant",
    sessionId: SID_A,
    timestamp: "2026-12-06T15:49:00.000Z",
    message: {
      id: msgId,
      role: "assistant",
      stop_reason: "tool_use",
      content: [{
        type: "tool_use",
        id: callId,
        name: "AskUserQuestion",
        input: {
          questions: [{
            question: "Which target?",
            header: "Target",
            multiSelect: false,
            options: [{ label: "Local" }, { label: "Remote" }],
          }],
        },
      }],
    },
  });
  const donePrior = [
    JSON.stringify({ type: "user", sessionId: SID_A, timestamp: "2026-12-06T15:48:00.000Z", message: { role: "user", content: "Run check" } }),
    JSON.stringify({ type: "assistant", sessionId: SID_A, timestamp: "2026-12-06T15:48:10.000Z", message: { id: "m0", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } }),
  ];

  // Continued <task-notification> and compaction turns: bridge rule, desktop rule, and picked folded entries all expose the question.
  const continuedCases = [
    [
      "bg",
      JSON.stringify({ type: "user", sessionId: SID_A, timestamp: "2026-12-06T15:48:50.000Z", message: { role: "user", content: "<task-notification><status>completed</status></task-notification>" } }),
      "tu_bg_shared",
    ],
    [
      "compact",
      JSON.stringify({ type: "user", sessionId: SID_A, isCompactSummary: true, timestamp: "2026-12-06T15:48:50.000Z", message: { role: "user", content: "Summary." } }),
      "tu_cmp_shared",
    ],
  ];
  for (const [label, noticeLine, callId] of continuedCases) {
    const { turns } = parseTranscript([...donePrior, noticeLine, questionLine(`m-${label}`, callId)]);
    const bridgeCall = newestUnansweredToolCall(turns);
    const desktopList = pendingQuestionsInActiveTurn(turns);
    assert.equal(bridgeCall?.id, callId, label);
    assert.equal(desktopList.length, 1, label);
    assert.equal(desktopList[0].item, bridgeCall, label);

    const entries = foldedEntries(turns);
    const turnEntry = entries.find((e) => e.kind === "turn" && e.turn === turns.at(-1));
    assert.ok(turnEntry, `${label}: picked foldedEntries keeps the continued notice turn`);
    assert.ok(turnEntry.boxItems.some((b) => b.kind === "question" && b.item === bridgeCall), `${label}: question card is in boxItems`);
  }

  // Empty notice turns keep their existing foldedEntries behavior (bg dropped, compaction stays notice-only).
  const emptyBgEntries = foldedEntries(parseTranscript([
    ...donePrior,
    JSON.stringify({ type: "user", sessionId: SID_A, timestamp: "2026-12-06T15:48:50.000Z", message: { role: "user", content: "<task-notification><status>completed</status></task-notification>" } }),
  ]).turns);
  assert.equal(emptyBgEntries.some((e) => e.turn?.notice), false);
  const emptyCmpTurns = parseTranscript([
    ...donePrior,
    JSON.stringify({ type: "user", sessionId: SID_A, isCompactSummary: true, timestamp: "2026-12-06T15:48:50.000Z", message: { role: "user", content: "Summary." } }),
  ]).turns;
  const emptyCmpEntries = foldedEntries(emptyCmpTurns);
  assert.equal(emptyCmpEntries.some((e) => e.kind === "turn" && e.turn === emptyCmpTurns.at(-1)), false);
  assert.equal(emptyCmpEntries.some((e) => e.kind === "notice" && e.turn === emptyCmpTurns.at(-1)), true);

  // After [Request interrupted by user] (with or without a following tool call), both rules find none.
  const interruptedCases = [
    [
      ...donePrior,
      JSON.stringify({ type: "user", sessionId: SID_A, timestamp: "2026-12-06T15:48:50.000Z", message: { role: "user", content: "<task-notification><status>completed</status></task-notification>" } }),
      questionLine("m-int-1", "tu_int_1"),
      JSON.stringify({ type: "user", sessionId: SID_A, timestamp: "2026-12-06T15:49:10.000Z", message: { role: "user", content: "[Request interrupted by user]" } }),
    ],
    [
      ...donePrior,
      JSON.stringify({ type: "user", sessionId: SID_A, timestamp: "2026-12-06T15:49:10.000Z", message: { role: "user", content: "[Request interrupted by user]" } }),
      questionLine("m-int-2", "tu_int_2"),
    ],
  ];
  for (const lines of interruptedCases) {
    const { turns } = parseTranscript(lines);
    assert.equal(newestUnansweredToolCall(turns), null);
    assert.deepEqual(pendingQuestionsInActiveTurn(turns), []);
  }

  // Trailing empty notices after an earlier pending question never walk back to it.
  const target = makeTarget();
  const earlierQuestion = [
    JSON.stringify({ type: "user", sessionId: SID_A, timestamp: "2026-12-06T15:48:00.000Z", message: { role: "user", content: "Ask me" } }),
    questionLine("m-old", "tu_old_1"),
  ];
  for (const trailing of [
    JSON.stringify({ type: "user", sessionId: SID_A, timestamp: "2026-12-06T15:48:50.000Z", message: { role: "user", content: "<task-notification><status>completed</status></task-notification>" } }),
    JSON.stringify({ type: "chat_pane_skipped", reason: "long_entry" }),
  ]) {
    const { turns } = parseTranscript([...earlierQuestion, trailing]);
    const oldItem = turns[0].items[0];
    assert.equal(newestUnansweredToolCall(turns), null);
    assert.deepEqual(pendingQuestionsInActiveTurn(turns), []);
    assert.equal(classifyQuestionCard({
      item: oldItem,
      target,
      boundAddress: target.address,
      expectedInstanceKey: target.instanceKey,
      turns,
      sessionVerified: true,
      keysSupported: true,
    }), "stale");
    assert.equal(classifyPickedQuestionCard({
      item: oldItem,
      target,
      boundAddress: target.address,
      expectedInstanceKey: target.instanceKey,
      turns,
      sessionVerified: true,
      keysSupported: true,
    }), "stale");
  }
});
