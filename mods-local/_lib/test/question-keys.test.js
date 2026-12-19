// node --test mods-local/_lib/test/question-keys.test.js
// Guarded question-answer key sending and blocked non-question prompt safety.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseTranscript } from "../transcript.js";
import {
  QUESTION_SCROLL_BOTTOM_KEY,
  SAFE_QUESTION_KEYS,
  classifyQuestionCard,
  deliverQuestionAnswers,
  deliverQuestionKey,
  isSafeQuestionKey,
  isScreenReasonCode,
  probeKeysConditionsSupport,
  questionKeysForSubmission,
  questionScreensBeforeKeys,
  sendQuestionKeySequence,
  sendQuestionKeys,
  sendQuestionScrollBottomKey,
  verifyQuestionScreenRead,
  verifyQuestionScreenStep,
} from "../question-keys.js";
import { nodes } from "../a2ui/tree.js";
import { buildTurnBoxItems } from "../../chat-pane/folded-history.js";
import {
  JUMP_TERMINAL_BUTTON_ID,
  SUBMIT_ANSWERS_BUTTON_ID,
  buildQuestionCardSurface,
} from "../../chat-pane/question-card.js";

const SID = "3b7c8d9e-1a2b-4c5d-8e9f-0123456789ab";
const SESSION = { ok: true, path: "/sessions/demo.jsonl", file_id: "7:99", guessed: false, reset: false, eof: true };
const EXPECT = { path: SESSION.path, fileId: SESSION.file_id };

function hcReadJson(text, over = {}) {
  return {
    code: 0,
    stdout: JSON.stringify({ complete: true, how: "screen", text, ...over }),
    stderr: "",
  };
}

// The recorded screens of the screen check: docs/fixtures/question-screens/<name>.json holds one
// screen of a question dialog at one step of its key plan, with its question, picks, key plan and
// verdict (MANIFEST.json and `node scripts/question-screens.mjs --check` keep the set of files).
// The table test below checks the verdict of each file, the form test the recorded order of each
// complete form; the other tests take their screens here.
const SCREENS_DIR = new URL("../../../docs/fixtures/question-screens/", import.meta.url);
const SCREEN_FILES = new Map(readdirSync(SCREENS_DIR)
  .filter((name) => name.endsWith(".json") && name !== "MANIFEST.json")
  .sort()
  .map((name) => [name.slice(0, -".json".length), JSON.parse(readFileSync(new URL(name, SCREENS_DIR), "utf8"))]));

// The fixture file `name` (without ".json"); an error when there is none.
function fixture(name) {
  const file = SCREEN_FILES.get(name);
  if (!file) throw new Error(`no question screen fixture ${name}`);
  return file;
}

const screenOf = (name) => fixture(name).read.text;
const screensOf = (names) => Object.fromEntries(Object.entries(names).map(([key, name]) => [key, screenOf(name)]));
// The question of fixture `name` as the transcript parser gives it.
const questionOf = (name) => ({ state: "pending", harness: fixture(name).harness, questions: fixture(name).question.questions });

// The complete forms: a dialog recorded before each key of the key plan of its picks. The `form` of
// each of its files ({name, index, count}) gives the place of that screen in the recorded order, so
// the order comes from the recording and not from the code under test. `form` is null in the other
// files (a refused screen, or a form not recorded at every step).
const FORM_FILES = new Map();
for (const [name, file] of SCREEN_FILES) {
  if (file.form === null) continue;
  if (!FORM_FILES.has(file.form.name)) FORM_FILES.set(file.form.name, []);
  FORM_FILES.get(file.form.name).push([name, file]);
}

// The form `name` as recorded: its question, picks and key plan, and the names, steps and screens of
// its files in recorded order. An error when a place is missing or doubled, or when its files differ
// in their question, picks or key plan.
function recordedForm(name) {
  const entries = FORM_FILES.get(name);
  assert.ok(entries, `no recorded form ${name}`);
  const [, first] = entries[0];
  const files = Array.from({ length: first.form.count }, (_, index) => {
    const found = entries.filter(([, file]) => file.form.index === index);
    assert.equal(found.length, 1, `${name}: one file at index ${index}`);
    return found[0];
  });
  assert.equal(entries.length, files.length, `${name}: ${entries.length} files for ${first.form.count} places`);
  for (const [fileName, file] of files) {
    assert.ok(fileName.startsWith(`${name}-`), `${fileName}: a file of ${name}`);
    assert.equal(file.form.count, first.form.count, `${fileName}: count`);
    assert.deepEqual(file.expect, { ok: true }, `${fileName}: verdict`);
    for (const key of ["harness", "question", "picks", "keys"]) assert.deepEqual(file[key], first[key], `${fileName}: ${key}`);
  }
  return {
    name,
    harness: first.harness,
    question: { state: "pending", harness: first.harness, questions: first.question.questions },
    picks: first.picks,
    keys: first.keys,
    files: files.map(([fileName]) => fileName),
    steps: files.map(([, file]) => file.step),
    screens: files.map(([, file]) => file.read.text),
  };
}

// Short copies of real screens recorded in sandbox `qguard`: Claude Code 2.1.333, and Pi 1.7.0 with
// rpiv 2.16.0 (`real-screens-probe.json` & round-5 3Q mixed).
const REAL_SCREENS = screensOf({
  claude2qStart: "claude-2.1.333-two-single-q1-ok",
  claude2qStartNoDesc: "claude-2.1.333-two-single-plain-q1-ok",
  claude2qCursorDown: "claude-2.1.333-two-single-q1-cursor-down",
  claude2qAfterQ1: "claude-2.1.333-two-single-q2-ok",
  claude2qAfterQ1NoDesc: "claude-2.1.333-two-single-plain-q2-ok",
  claude2qBackOnQ1Answered: "claude-2.1.333-two-single-q1-answered",
  claude2qReview: "claude-2.1.333-two-single-review-ok",
  claudeMultiStart: "claude-2.1.333-one-multi-q1-ok",
  claudeMultiStartNoDesc: "claude-2.1.333-one-multi-plain-q1-ok",
  claudeMultiCursorDown: "claude-2.1.333-one-multi-q1-cursor-down",
  claudeMultiAfterToggle1: "claude-2.1.333-one-multi-q1-box-checked",
  claudeMultiReview: "claude-2.1.333-one-multi-review-ok",
  claudeMixed3qStart: "claude-2.1.333-three-mixed-q1-ok",
  claudeMixed3qQ2: "claude-2.1.333-three-mixed-q2-ok",
  claudeMixed3qQ3: "claude-2.1.333-three-mixed-q3-ok",
  claudeMixed3qReview: "claude-2.1.333-three-mixed-review-ok",
  pi2qStart: "pi-1.7.0-two-single-q1-ok",
  pi2qStartNoDesc: "pi-1.7.0-two-single-plain-q1-ok",
  pi2qCursorDown: "pi-1.7.0-two-single-q1-cursor-down",
  pi2qAfterQ1: "pi-1.7.0-two-single-q2-ok",
  pi2qAfterQ1NoDesc: "pi-1.7.0-two-single-plain-q2-ok",
  pi2qBackOnQ1Answered: "pi-1.7.0-two-single-q1-answered",
  pi2qReview: "pi-1.7.0-two-single-review-ok",
  piMultiStart: "pi-1.7.0-one-multi-q1-ok",
  piMultiStartNoDesc: "pi-1.7.0-one-multi-plain-q1-ok",
  piMultiCursorDown: "pi-1.7.0-one-multi-q1-cursor-down",
  piMultiAfterToggle1: "pi-1.7.0-one-multi-q1-box-checked",
  piMultiSubmitFocused: "pi-1.7.0-one-multi-submit-ok",
  piMultiSubmitFocusedNoDesc: "pi-1.7.0-one-multi-plain-submit-ok",
  piMixed3qStart: "pi-1.7.0-three-mixed-q1-ok",
  piMixed3qQ2: "pi-1.7.0-three-mixed-q2-ok",
  piMixed3qQ3: "pi-1.7.0-three-mixed-q3-ok",
  piMixed3qReview: "pi-1.7.0-three-mixed-review-ok",
});

// Dialog part of real Claude Code 2.1.334 screens (`hc read --json --lines 0`) recorded in sandbox `qbar`
// (tenant-pi ticket 485). Claude Code draws `│ ` before each line of a question text over 80 cells.
const BAR_SCREENS = screensOf({
  claudeBar2qStart200: "claude-2.1.334-two-long-c200-q1-ok",
  claudeBar2qQ2At200: "claude-2.1.334-two-long-c200-q2-ok",
  claudeBar2qReview200: "claude-2.1.334-two-long-c200-review-ok",
  claudeBar2qStart100: "claude-2.1.334-two-long-c100-q1-ok",
  claudeBar2qQ2At100: "claude-2.1.334-two-long-c100-q2-ok",
  claudeBar2qReview100: "claude-2.1.334-two-long-c100-review-ok",
  claudeBarMultiStart100: "claude-2.1.334-one-multi-long-c100-q1-ok",
  claudeBarMultiReview100: "claude-2.1.334-one-multi-long-c100-review-ok",
  claudeBarMediumStart200: "claude-2.1.334-medium-short-c200-q1-ok",
  claudeBarMediumQ2At200: "claude-2.1.334-medium-short-c200-q2-ok",
  claudeBarMediumReview200: "claude-2.1.334-medium-short-c200-review-ok",
});

test("each recorded question screen gives its recorded verdict at its step, and the picks of its file give the recorded key plan", () => {
  assert.ok(SCREEN_FILES.size > 0);
  for (const [name, file] of SCREEN_FILES) {
    assert.equal(file.v, 1, name);
    const question = { state: "pending", harness: file.harness, questions: file.question.questions };
    if (file.picks === null) {
      assert.equal(file.keys, null, name);
    } else {
      assert.deepEqual(questionKeysForSubmission({ harness: file.harness, question, picks: file.picks }), file.keys, `${name}: key plan`);
      const steps = questionScreensBeforeKeys({ harness: file.harness, question, picks: file.picks });
      assert.ok(steps.some((step) => isDeepStrictEqual(step, file.step)), `${name}: a step of the key plan`);
    }
    const res = verifyQuestionScreenRead({ harness: file.harness, question, screenRead: file.read, step: file.step });
    assert.deepEqual(res.ok ? { ok: true } : { ok: false, code: res.reason }, file.expect, name);
  }
});

// The bridge reads the screen before key i and checks it at step i: a step in another place would
// check each screen at the wrong key, even with the right keys.
test("each complete recorded form gives the steps of its key plan in recorded order, and each screen passes at its own index", () => {
  assert.ok(FORM_FILES.size > 0);
  for (const name of FORM_FILES.keys()) {
    const form = recordedForm(name);
    const plan = { harness: form.harness, question: form.question, picks: form.picks };
    assert.deepEqual(questionKeysForSubmission(plan), form.keys, `${name}: key plan`);
    const steps = questionScreensBeforeKeys(plan);
    assert.deepEqual(steps, form.steps, `${name}: the steps in recorded order`);
    form.screens.forEach((screen, i) => {
      const res = verifyQuestionScreenRead({ ...plan, screenRead: hcReadJson(screen), step: steps[i] });
      assert.equal(res.ok, true, `${form.files[i]} at index ${i}: ${res.reason}`);
    });
  }
});

function claudePendingLines({ questions, extraAfter = [] } = {}) {
  const qs = questions ?? [{
    question: "Pick a color?",
    header: "Color",
    multiSelect: false,
    options: [
      { label: "Red", description: "Warm" },
      { label: "Blue", description: "Cool" },
    ],
  }];
  return [
    JSON.stringify({ type: "user", timestamp: "2026-11-30T10:00:00Z", message: { role: "user", content: "Ask me" } }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-30T10:00:01Z",
      message: {
        id: "msg_q1",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu_q1", name: "AskUserQuestion", input: { questions: qs } }],
      },
    }),
    ...extraAfter,
  ];
}

function piPendingLines({ questions, extraAfter = [] } = {}) {
  const qs = questions ?? [{
    question: "Pick a fruit?",
    header: "Fruit",
    multiSelect: false,
    options: [
      { label: "Apple", description: "Crisp" },
      { label: "Pear", description: "Sweet" },
    ],
  }];
  return [
    JSON.stringify({ type: "session", version: 3, id: "pi-s1", timestamp: "2026-11-30T10:00:00Z" }),
    JSON.stringify({ type: "message", id: "m1", timestamp: "2026-11-30T10:00:01Z", message: { role: "user", content: [{ type: "text", text: "Ask me" }] } }),
    JSON.stringify({
      type: "message",
      id: "m2",
      timestamp: "2026-11-30T10:00:02Z",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "tc_q1", name: "ask_user_question", arguments: { questions: qs } }],
      },
    }),
    ...extraAfter,
  ];
}

function targetOf(agent, over = {}) {
  const app = agent === "claude" ? "claude-code" : agent === "pi" ? "pi" : "antigravity";
  return {
    kind: "ready",
    address: "t8",
    agent,
    status: "blocked",
    reportedState: "blocked",
    reportedApp: app,
    report: { state: "blocked", kind: "question", app, msg: "Waiting for your answer" },
    sessionId: agent === "claude" ? SID : "pi-s1",
    recordTitle: agent === "claude" ? SID : "pi-s1",
    instanceKey: `ready:t8|${agent}`,
    ...over,
  };
}

test("question key guard sends option keys only when all conditions hold, refuses each missing condition, and never targets another terminal or sends Esc", async () => {
  // Proven harnesses (Pi and Claude Code) with all conditions met send the exact 1-based digit key.
  for (const [agent, lines] of [["pi", piPendingLines()], ["claude", claudePendingLines()]]) {
    const snap = parseTranscript(lines);
    const cardItem = snap.turns[0].items[0];
    const target = targetOf(agent);
    const calls = [];
    const out = await deliverQuestionKey({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: cardItem.itemKey,
      cardCallId: cardItem.id,
      optionIndex: 1,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        calls.push(args);
        return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
      },
    });
    assert.equal(out.sent, true, `${agent} positive control`);
    const expectedApp = agent === "claude" ? "claude-code" : "pi";
    const expectedRec = agent === "claude" ? SID : "pi-s1";
    assert.deepEqual(
      calls,
      [["keys", "--json", "--if-blocked", "question", "--if-app", expectedApp, "--if-record", `desktop-chat=${expectedRec}`, "--", "t8", "2"]],
      `${agent} sends guarded option 2 digit`,
    );
  }

  // Missing any single condition blocks all key delivery.
  const baseSnap = parseTranscript(claudePendingLines());
  const baseCard = baseSnap.turns[0].items[0];
  const baseTarget = targetOf("claude");

  const answeredSnap = parseTranscript(claudePendingLines({
    extraAfter: [JSON.stringify({
      type: "user",
      timestamp: "2026-11-30T10:00:05Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_q1", content: "answered" }] },
      toolUseResult: { answers: { "Pick a color?": "Blue" } },
    })],
  }));

  const newerToolSnap = parseTranscript(claudePendingLines({
    extraAfter: [JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-30T10:00:03Z",
      message: {
        id: "msg_b",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu_bash", name: "Bash", input: { command: "ls" } }],
      },
    })],
  }));

  const interruptedSnap = parseTranscript(claudePendingLines({
    extraAfter: [JSON.stringify({
      type: "user",
      timestamp: "2026-11-30T10:00:04Z",
      message: { role: "user", content: "[Request interrupted by user]" },
    })],
  }));

  const multiQuestionSnap = parseTranscript(claudePendingLines({
    questions: [
      { question: "First?", header: "One", multiSelect: false, options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] },
      { question: "Second?", header: "Two", multiSelect: false, options: [{ label: "C", description: "c" }, { label: "D", description: "d" }] },
    ],
  }));

  const multiSelectSnap = parseTranscript(piPendingLines({
    questions: [
      { question: "Pick many?", header: "Many", multiSelect: true, options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] },
    ],
  }));

  const agySnap = parseTranscript([
    JSON.stringify({ type: "USER_INPUT", step_index: 0, created_at: "2026-11-30T10:00:00Z", content: "<USER_REQUEST>Ask</USER_REQUEST>" }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      created_at: "2026-11-30T10:00:01Z",
      content: "",
      tool_calls: [{ name: "ask_question", args: { questions: [{ question: "Pick?", options: ["Yes", "No"], is_multi_select: false }] } }],
    }),
  ]);

  const refusals = [
    ["not blocked (idle)", { target: targetOf("claude", { status: "idle", reportedState: "idle" }) }],
    ["report kind permission", { target: targetOf("claude", { report: { state: "blocked", kind: "permission", app: "claude-code" } }) }],
    ["report kind missing", { target: targetOf("claude", { report: { state: "blocked", app: "claude-code" } }) }],
    ["different terminal address", { boundAddress: "t8", target: targetOf("claude", { address: "t9" }) }],
    ["instance changed", { expectedInstanceKey: "ready:t8|old" }],
    ["session file changed", { verifiedSession: { ...SESSION, file_id: "7:100" } }],
    ["transcript not read to its end", { verifiedSession: { ...SESSION, eof: false } }],
    ["guessed Pi session", { target: targetOf("pi"), turns: parseTranscript(piPendingLines()).turns, cardItemKey: "tool:tc_q1", cardCallId: "tc_q1", verifiedSession: { ...SESSION, guessed: true } }],
    ["missing Claude session record", { target: targetOf("claude", { recordTitle: null }) }],
    ["already answered card", { turns: answeredSnap.turns }],
    ["newer unanswered tool call exists", { turns: newerToolSnap.turns }],
    ["interrupted session", { turns: interruptedSnap.turns }],
    ["multi-question form", { turns: multiQuestionSnap.turns, cardItemKey: multiQuestionSnap.turns[0].items[0].itemKey, cardCallId: "tu_q1" }],
    ["multi-select form", { target: targetOf("pi"), turns: multiSelectSnap.turns, cardItemKey: multiSelectSnap.turns[0].items[0].itemKey, cardCallId: "tc_q1" }],
    ["unproven harness (agy)", { target: targetOf("agy"), turns: agySnap.turns, cardItemKey: agySnap.turns[0].items[0].itemKey, cardCallId: agySnap.turns[0].items[0].id }],
    ["out-of-range option index", { optionIndex: 5 }],
    ["second click while in flight", { inFlight: true }],
  ];

  for (const [label, override] of refusals) {
    const calls = [];
    const target = override.target ?? baseTarget;
    const turns = override.turns ?? baseSnap.turns;
    const verifiedSession = override.verifiedSession ?? SESSION;
    const out = await deliverQuestionKey({
      boundAddress: override.boundAddress ?? "t8",
      expectedInstanceKey: override.expectedInstanceKey ?? target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: override.cardItemKey ?? baseCard.itemKey,
      cardCallId: override.cardCallId ?? baseCard.id,
      optionIndex: override.optionIndex ?? 0,
      inFlight: override.inFlight ?? false,
      readFresh: async () => ({ target, verifiedSession, turns }),
      hcFn: async (args) => {
        calls.push(args);
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    assert.equal(out.sent, false, label);
    assert.deepEqual(calls, [], label);
  }

  // Esc and non-digit keys are always refused even at the low-level key sender.
  const directCalls = [];
  for (const badKeys of [["esc"], ["0"], ["1", "esc"], []]) {
    const res = await sendQuestionKeys({
      address: "t8",
      keys: badKeys,
      hcFn: async (args) => { directCalls.push(args); return { code: 0, stdout: "", stderr: "" }; },
    });
    assert.equal(res.ok, false, JSON.stringify(badKeys));
  }
  assert.deepEqual(directCalls, []);
});

test("permission prompts and blocked states without a pending question call produce no answer buttons", async () => {
  // Permission prompt on a Bash tool call: no question card in the turn, no keys sent.
  const bashSnap = parseTranscript([
    JSON.stringify({ type: "user", timestamp: "2026-11-30T10:00:00Z", message: { role: "user", content: "Run tests" } }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-30T10:00:01Z",
      message: {
        id: "m_perm",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu_bash", name: "Bash", input: { command: "rm -rf /tmp/x" } }],
      },
    }),
  ]);
  const bashBoxItems = buildTurnBoxItems(bashSnap.turns[0]);
  assert.equal(bashBoxItems.some((item) => item.kind === "question"), false);

  // Blocked MCP/auth prompt reporting kind "question" without any question tool call: no question card, no keys.
  const mcpSnap = parseTranscript([
    JSON.stringify({ type: "user", timestamp: "2026-11-30T10:00:00Z", message: { role: "user", content: "Check mail" } }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-30T10:00:01Z",
      message: {
        id: "m_mcp",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu_mcp", name: "mcp__demo__confirm", input: { action: "send" } }],
      },
    }),
  ]);
  assert.equal(buildTurnBoxItems(mcpSnap.turns[0]).some((item) => item.kind === "question"), false);

  const calls = [];
  const mcpOut = await deliverQuestionKey({
    boundAddress: "t8",
    expectedInstanceKey: "ready:t8|claude",
    expectedSession: EXPECT,
    cardItemKey: "tool:tu_mcp",
    cardCallId: "tu_mcp",
    optionIndex: 0,
    readFresh: async () => ({ target: targetOf("claude"), verifiedSession: SESSION, turns: mcpSnap.turns }),
    hcFn: async (args) => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; },
  });
  assert.equal(mcpOut.sent, false);
  assert.deepEqual(calls, []);

  // Earlier answered question while a later permission prompt blocks the terminal: card stays read-only with no buttons.
  const answeredThenPermSnap = parseTranscript(claudePendingLines({
    extraAfter: [
      JSON.stringify({
        type: "user",
        timestamp: "2026-11-30T10:00:02Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_q1", content: "answered" }] },
        toolUseResult: { answers: { "Pick a color?": "Blue" } },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-30T10:00:03Z",
        message: {
          id: "m_bash2",
          role: "assistant",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "tu_bash2", name: "Bash", input: { command: "git status" } }],
        },
      }),
    ],
  }));
  const permTarget = targetOf("claude", {
    report: { state: "blocked", kind: "permission", app: "claude-code", msg: "Allow Bash?" },
  });
  const earlierQ = answeredThenPermSnap.turns[0].items[0];
  const mode = classifyQuestionCard({
    item: earlierQ,
    target: permTarget,
    boundAddress: "t8",
    expectedInstanceKey: permTarget.instanceKey,
    turns: answeredThenPermSnap.turns,
    sessionVerified: true,
  });
  const built = buildQuestionCardSurface({ item: earlierQ, mode });
  const allNodes = [...nodes(built.tree)];
  assert.equal(allNodes.some((n) => n.kind === "button"), false);
  assert.equal(allNodes.some((n) => n.kind === "choicePicker" && !n.readOnly), false);

  // Multi-select live question renders CheckBoxes and no interactive ChoicePicker.
  const multiSnap = parseTranscript(piPendingLines({
    questions: [{
      question: "Enable features?",
      header: "Features",
      multiSelect: true,
      options: [
        { label: "Cache", description: "Faster reads" },
        { label: "Audit", description: "Log actions" },
      ],
    }],
  }));
  const multiItem = multiSnap.turns[0].items[0];
  const piTarget = targetOf("pi");
  const multiMode = classifyQuestionCard({
    item: multiItem,
    target: piTarget,
    boundAddress: "t8",
    expectedInstanceKey: piTarget.instanceKey,
    turns: multiSnap.turns,
    sessionVerified: true,
  });
  const multiBuilt = buildQuestionCardSurface({ item: multiItem, mode: multiMode });
  const multiNodes = [...nodes(multiBuilt.tree)];
  assert.equal(multiNodes.some((n) => n.kind === "checkBox"), true);
  assert.equal(multiNodes.some((n) => n.kind === "choicePicker"), false);
});

test("every hc keys call carries core conditions and no path sends keys without them", async () => {
  // Pi without desktop-chat record still requires --if-blocked question and --if-app pi (omits --if-record).
  const piSnap = parseTranscript(piPendingLines());
  const piCard = piSnap.turns[0].items[0];
  const piNoRec = targetOf("pi", { recordTitle: null, sessionId: null });
  const piCalls = [];
  const piOut = await deliverQuestionKey({
    boundAddress: "t8",
    expectedInstanceKey: piNoRec.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: piCard.itemKey,
    cardCallId: piCard.id,
    optionIndex: 0,
    readFresh: async () => ({ target: piNoRec, verifiedSession: SESSION, turns: piSnap.turns }),
    hcFn: async (args) => {
      piCalls.push(args);
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    },
  });
  assert.equal(piOut.sent, true);
  assert.deepEqual(piCalls, [["keys", "--json", "--if-blocked", "question", "--if-app", "pi", "--", "t8", "1"]]);

  // Low-level senders refuse every missing or invalid condition even for valid keys.
  const badConditions = [
    null,
    undefined,
    {},
    { app: "claude-code" },
    { blocked: "permission", app: "claude-code" },
    { blocked: "question", app: "" },
    { blocked: "question", app: "claude-code\n" },
    { blocked: "question", app: "claude-code", record: "bad\nrecord" },
  ];
  const badCalls = [];
  const spyHc = async (args) => { badCalls.push(args); return { code: 0, stdout: "{}", stderr: "" }; };
  for (const condition of badConditions) {
    const r1 = await sendQuestionKeys({ address: "t8", keys: ["1"], condition, hcFn: spyHc });
    assert.equal(r1.ok, false, `sendQuestionKeys refuses ${JSON.stringify(condition)}`);
    const r2 = await sendQuestionKeySequence({ address: "t8", keys: ["1", "enter"], condition, hcFn: spyHc });
    assert.equal(r2.ok, false, `sendQuestionKeySequence refuses ${JSON.stringify(condition)}`);
  }
  assert.deepEqual(badCalls, []);
});

test("core without keys conditions (probe, exit 2, needs_update) sends no key and renders read-only card", async () => {
  // Proactive hc --help probe detects old hc (missing --if-blocked) vs guarded hc.
  const oldProbe = await probeKeysConditionsSupport(async () => ({
    code: 0,
    stdout: "Usage: hc keys [OPTIONS] <TERMINAL> <KEYS>...\nOptions:\n  --json\n",
    stderr: "",
  }));
  assert.equal(oldProbe.supported, false);

  const newProbe = await probeKeysConditionsSupport(async () => ({
    code: 0,
    stdout: "Options:\n  --json\n  --if-blocked <KIND>\n  --if-app <APP>\n  --if-record <ID=TITLE>\n",
    stderr: "",
  }));
  assert.equal(newProbe.supported, true);

  // When keysSupported is false, cards render read-only with only jump-terminal and deliver refuses with zero calls.
  const snap = parseTranscript(claudePendingLines({
    questions: [
      { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] },
      { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small" }, { label: "Large" }] },
    ],
  }));
  const card = snap.turns[0].items[0];
  const target = targetOf("claude");
  const mode = classifyQuestionCard({
    item: card,
    target,
    boundAddress: "t8",
    expectedInstanceKey: target.instanceKey,
    turns: snap.turns,
    sessionVerified: true,
    keysSupported: false,
  });
  assert.equal(mode, "live_terminal");
  const built = buildQuestionCardSurface({ item: card, mode });
  const allNodes = [...nodes(built.tree)];
  assert.equal(allNodes.some((n) => n.kind === "choicePicker" && !n.readOnly), false);
  assert.equal(allNodes.some((n) => n.kind === "button" && n.id === SUBMIT_ANSWERS_BUTTON_ID), false);
  assert.equal(allNodes.some((n) => n.kind === "button" && n.id === JUMP_TERMINAL_BUTTON_ID), true);

  const zeroCalls = [];
  const blockedOut = await deliverQuestionAnswers({
    boundAddress: "t8",
    expectedInstanceKey: target.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: card.itemKey,
    cardCallId: card.id,
    picks: [1, 0],
    keysSupported: false,
    readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
    hcFn: async (args) => { zeroCalls.push(args); return { code: 0, stdout: "{}", stderr: "" }; },
  });
  assert.equal(blockedOut.sent, false);
  assert.equal(blockedOut.unsupportedCore, true);
  assert.deepEqual(zeroCalls, []);

  // Runtime exit 2 (old hc) and needs_update (old remote core) stop at step 0 with unsupportedCore=true.
  for (const [label, res, expectedScope] of [
    ["exit 2 old hc", { code: 2, stdout: "", stderr: "error: unexpected argument '--if-blocked'" }, "hc"],
    ["needs_update old core", { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "needs_update", message: "core lacks keys_conditions" } }) }, "machine"],
  ]) {
    const keyCalls = [];
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks: [1, 0],
      keysSupported: true,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") return hcReadJson(REAL_SCREENS.claude2qStartNoDesc);
        keyCalls.push(args);
        return res;
      },
    });
    assert.equal(out.sent, false, label);
    assert.equal(out.unsupportedCore, true, label);
    assert.equal(out.unsupportedScope, expectedScope, label);
    assert.equal(out.stoppedMidSequence, false, label);
    assert.equal(keyCalls.length, 1, `${label} stops on first refusal`);
  }
});

test("sender refuses every key outside the hard allowlist and Esc always", async () => {
  const validCondition = { blocked: "question", app: "claude-code", record: SID };
  const calls = [];
  const spyHc = async (args) => { calls.push(args); return { code: 0, stdout: "{}", stderr: "" }; };
  const disallowed = [
    ["esc"],
    ["Esc"],
    ["ESC"],
    ["space"],
    [" "],
    ["down"],
    ["left"],
    ["right"],
    ["0"],
    ["10"],
    ["a"],
    ["ctrl+c"],
    ["1", "esc"],
    ["tab", "space"],
    ["1", "down", "enter"],
    [],
  ];
  for (const keys of disallowed) {
    const r1 = await sendQuestionKeys({ address: "t8", keys, condition: validCondition, hcFn: spyHc });
    assert.equal(r1.ok, false, `sendQuestionKeys refuses ${JSON.stringify(keys)}`);
    const r2 = await sendQuestionKeySequence({ address: "t8", keys, condition: validCondition, hcFn: spyHc });
    assert.equal(r2.ok, false, `sendQuestionKeySequence refuses ${JSON.stringify(keys)}`);
  }
  assert.deepEqual(calls, []);
});

test("multi-step sequence stops at the first refused or failed step, sends no further key, and locks card to Finish in the terminal", async () => {
  const snap = parseTranscript(claudePendingLines({
    questions: [
      { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] },
      { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small" }, { label: "Medium" }, { label: "Large" }] },
    ],
  }));
  const card = snap.turns[0].items[0];
  const target = targetOf("claude");

  // Step 0 succeeds ("2"), step 1 is refused by core with exit 10 (status_mismatch): step 2 ("enter") never runs.
  const calls1 = [];
  let reads1 = 0;
  const out1 = await deliverQuestionAnswers({
    boundAddress: "t8",
    expectedInstanceKey: target.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: card.itemKey,
    cardCallId: card.id,
    picks: [1, 2],
    readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
    hcFn: async (args) => {
      if (args[0] === "read") {
        reads1 += 1;
        return hcReadJson(reads1 === 1 ? REAL_SCREENS.claude2qStartNoDesc : REAL_SCREENS.claude2qAfterQ1NoDesc);
      }
      calls1.push(args);
      if (calls1.length === 1) return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
      return { code: 10, stdout: "", stderr: JSON.stringify({ error: { kind: "status_mismatch", message: "not blocked" } }) };
    },
  });
  assert.equal(out1.sent, false);
  assert.equal(out1.sentCount, 1);
  assert.equal(out1.failedStep, 1);
  assert.equal(out1.stoppedMidSequence, true);
  assert.equal(calls1.length, 2);
  assert.deepEqual(calls1.map((c) => c[c.length - 1]), ["2", "3"]);

  // Mid-sequence checkBetween failure after step 0 stops before step 1 without calling hc keys again.
  const calls2 = [];
  const out2 = await deliverQuestionAnswers({
    boundAddress: "t8",
    expectedInstanceKey: target.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: card.itemKey,
    cardCallId: card.id,
    picks: [1, 2],
    readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
    checkBetween: () => ({ ok: false, reason: "mid_sequence_state_changed" }),
    hcFn: async (args) => {
      if (args[0] === "read") return hcReadJson(REAL_SCREENS.claude2qStartNoDesc);
      calls2.push(args);
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    },
  });
  assert.equal(out2.sent, false);
  assert.equal(out2.sentCount, 1);
  assert.equal(out2.stoppedMidSequence, true);
  assert.equal(calls2.length, 1);
  assert.equal(calls2[0][calls2[0].length - 1], "2");

  // Stopped card locks all controls read-only and offers only Finish in the terminal (no Submit, no retry).
  const stoppedMode = classifyQuestionCard({
    item: card,
    target,
    boundAddress: "t8",
    expectedInstanceKey: target.instanceKey,
    turns: snap.turns,
    sessionVerified: true,
    keysSupported: true,
    stopped: true,
  });
  assert.equal(stoppedMode, "live_stopped");
  const built = buildQuestionCardSurface({ item: card, mode: stoppedMode, draftPicks: [1, 2], errorText: out1.error });
  const allNodes = [...nodes(built.tree)];
  const buttons = allNodes.filter((n) => n.kind === "button");
  assert.deepEqual(buttons.map((b) => b.id), [JUMP_TERMINAL_BUTTON_ID]);
  assert.equal(allNodes.some((n) => n.kind === "choicePicker" && !n.readOnly), false);
});

test("proven key sequences for multi-question and multi-select forms on Claude Code and Pi", async () => {
  const twoSingleQs = [
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] },
    { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small" }, { label: "Medium" }, { label: "Large" }] },
  ];
  const oneMultiQs = [
    { question: "Enable features?", header: "Features", multiSelect: true, options: [{ label: "Cache" }, { label: "Audit" }, { label: "Tracing" }] },
  ];
  const mixedThreeQs = [
    { question: "Enable features?", header: "Features", multiSelect: true, options: [{ label: "Cache" }, { label: "Audit" }, { label: "Tracing" }] },
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] },
    { question: "Target platforms?", header: "Targets", multiSelect: true, options: [{ label: "Linux" }, { label: "macOS" }] },
  ];

  const cases = [
    ["claude 2-question single-select", "claude", claudePendingLines({ questions: twoSingleQs }), [1, 2], ["2", "3", "enter"], [REAL_SCREENS.claude2qStartNoDesc, REAL_SCREENS.claude2qAfterQ1NoDesc, REAL_SCREENS.claude2qReview]],
    ["pi 2-question single-select", "pi", piPendingLines({ questions: twoSingleQs }), [1, 2], ["2", "3", "enter"], [REAL_SCREENS.pi2qStartNoDesc, REAL_SCREENS.pi2qAfterQ1NoDesc, REAL_SCREENS.pi2qReview]],
    ["claude 1-question multi-select", "claude", claudePendingLines({ questions: oneMultiQs }), [[2, 0]], ["1", "3", "tab", "enter"], [REAL_SCREENS.claudeMultiStartNoDesc, REAL_SCREENS.claudeMultiReview]],
    ["pi 1-question multi-select", "pi", piPendingLines({ questions: oneMultiQs }), [[2, 0]], ["1", "3", "up", "enter"], [REAL_SCREENS.piMultiStartNoDesc, REAL_SCREENS.piMultiSubmitFocusedNoDesc]],
    ["claude 3-question mixed", "claude", claudePendingLines({ questions: mixedThreeQs }), [[0, 2], 1, [1]], ["1", "3", "tab", "2", "2", "tab", "enter"], [REAL_SCREENS.claudeMixed3qStart, REAL_SCREENS.claudeMixed3qQ2, REAL_SCREENS.claudeMixed3qQ3, REAL_SCREENS.claudeMixed3qReview]],
    ["pi 3-question mixed", "pi", piPendingLines({ questions: mixedThreeQs }), [[0, 2], 1, [1]], ["1", "3", "tab", "2", "2", "tab", "enter"], [REAL_SCREENS.piMixed3qStart, REAL_SCREENS.piMixed3qQ2, REAL_SCREENS.piMixed3qQ3, REAL_SCREENS.piMixed3qReview]],
  ];

  for (const [label, agent, lines, picks, expectedKeys, screens] of cases) {
    const snap = parseTranscript(lines);
    const card = snap.turns[0].items[0];
    const target = targetOf(agent);
    const expectedApp = agent === "claude" ? "claude-code" : "pi";
    const expectedRec = agent === "claude" ? SID : "pi-s1";
    const keyCalls = [];
    let readIdx = 0;
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") {
          const text = screens[Math.min(readIdx, screens.length - 1)];
          readIdx += 1;
          return hcReadJson(text);
        }
        keyCalls.push(args);
        return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
      },
    });
    assert.equal(out.sent, true, label);
    assert.deepEqual(
      keyCalls,
      expectedKeys.map((k) => [
        "keys", "--json", "--if-blocked", "question", "--if-app", expectedApp, "--if-record", `desktop-chat=${expectedRec}`, "--", "t8", k,
      ]),
      label,
    );
  }

  // Unproven forms (>9 options, 0 options, empty multi-select pick, agy multi-question) send nothing and stay read-only.
  const tenOptionsSnap = parseTranscript(claudePendingLines({
    questions: [{
      question: "Pick one?",
      header: "Many",
      multiSelect: false,
      options: Array.from({ length: 10 }, (_, i) => ({ label: `Opt ${i + 1}` })),
    }],
  }));
  const zeroOptionsSnap = parseTranscript(claudePendingLines({
    questions: [{ question: "Write anything?", header: "Free", multiSelect: false, options: [] }],
  }));
  const oneMultiSnap = parseTranscript(claudePendingLines({ questions: oneMultiQs }));
  const target = targetOf("claude");

  for (const [label, snap, picks] of [
    [">9 options", tenOptionsSnap, [0]],
    ["0 options (free text)", zeroOptionsSnap, [0]],
    ["empty multi-select pick", oneMultiSnap, [[]]],
  ]) {
    const card = snap.turns[0].items[0];
    const calls = [];
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => { calls.push(args); return { code: 0, stdout: "{}", stderr: "" }; },
    });
    assert.equal(out.sent, false, label);
    assert.deepEqual(calls, [], label);
  }
  assert.equal(
    classifyQuestionCard({
      item: tenOptionsSnap.turns[0].items[0],
      target,
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      turns: tenOptionsSnap.turns,
      sessionVerified: true,
    }),
    "live_terminal",
  );
});

test("screen guard sends no hc keys when dialog is not at its start across Claude Code and Pi forms", async () => {
  const twoSingleDescQs = [
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Warm primary" }, { label: "Blue", description: "Cool primary" }] },
    { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small", description: "Compact" }, { label: "Medium", description: "Standard" }, { label: "Large", description: "Spacious" }] },
  ];
  const oneMultiDescQs = [
    { question: "Enable features?", header: "Features", multiSelect: true, options: [{ label: "Cache", description: "Faster reads" }, { label: "Audit", description: "Log actions" }, { label: "Tracing", description: "Collect spans" }] },
  ];

  const nonStartCases = [
    // Claude Code 2-question single-select
    ["claude 2q after q1 pick (q2 active)", "claude", claudePendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.claude2qAfterQ1],
    ["claude 2q back on q1 answered", "claude", claudePendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.claude2qBackOnQ1Answered],
    ["claude 2q review step", "claude", claudePendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.claude2qReview],
    ["claude 2q cursor moved down", "claude", claudePendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.claude2qCursorDown],
    // Claude Code 1-question multi-select
    ["claude multi box checked", "claude", claudePendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.claudeMultiAfterToggle1],
    ["claude multi review step", "claude", claudePendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.claudeMultiReview],
    ["claude multi cursor moved down", "claude", claudePendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.claudeMultiCursorDown],
    // Pi + rpiv 2-question single-select
    ["pi 2q after q1 pick (q2 active)", "pi", piPendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.pi2qAfterQ1],
    ["pi 2q back on q1 answered", "pi", piPendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.pi2qBackOnQ1Answered],
    ["pi 2q review step", "pi", piPendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.pi2qReview],
    ["pi 2q cursor moved down", "pi", piPendingLines({ questions: twoSingleDescQs }), [1, 2], REAL_SCREENS.pi2qCursorDown],
    // Pi + rpiv 1-question multi-select
    ["pi multi box checked", "pi", piPendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.piMultiAfterToggle1],
    ["pi multi submit focused", "pi", piPendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.piMultiSubmitFocused],
    ["pi multi cursor moved down", "pi", piPendingLines({ questions: oneMultiDescQs }), [[0, 2]], REAL_SCREENS.piMultiCursorDown],
  ];

  for (const [label, agent, lines, picks, screenText] of nonStartCases) {
    const snap = parseTranscript(lines);
    const card = snap.turns[0].items[0];
    const target = targetOf(agent);
    const keyCalls = [];
    const readCalls = [];
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") {
          readCalls.push(args);
          return hcReadJson(screenText);
        }
        keyCalls.push(args);
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    assert.equal(out.sent, false, label);
    assert.equal(out.stoppedMidSequence, false, `${label} does not lock stopped`);
    assert.deepEqual(readCalls, [["read", "--json", "--lines", "0", "--", "t8"]], `${label} reads screen`);
    assert.deepEqual(keyCalls, [], `${label} sends zero hc keys`);
  }
});

test("screen guard fails closed and sends no hc keys on unknown, unreadable, cut, another-program, or wrong-question screens", async () => {
  const twoSingleDescQs = [
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Warm primary" }, { label: "Blue", description: "Cool primary" }] },
    { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small", description: "Compact" }, { label: "Medium", description: "Standard" }, { label: "Large", description: "Spacious" }] },
  ];
  const otherCallQs = [
    { question: "Pick a drink?", header: "Drink", multiSelect: false, options: [{ label: "Tea", description: "Hot" }, { label: "Coffee", description: "Strong" }] },
    { question: "Pick a cup?", header: "Cup", multiSelect: false, options: [{ label: "Small", description: "8 oz" }, { label: "Large", description: "16 oz" }] },
  ];

  // The made-up screens are the files <agent>-none-two-single-q1-<case>.
  const badReads = (agent) => [
    ["empty screen", hcReadJson(screenOf(`${agent}-none-two-single-q1-empty`))],
    ["hc read exit 1", { code: 1, stdout: "", stderr: "no screen" }],
    ["invalid json", { code: 0, stdout: "not json", stderr: "" }],
    ["incomplete read", hcReadJson(REAL_SCREENS.claude2qStart, { complete: false })],
    ["non-screen fallback", hcReadJson(REAL_SCREENS.claude2qStart, { how: "log" })],
    ["alternate screen / another program", hcReadJson(screenOf(`${agent}-none-two-single-q1-alt-screen`))],
    ["shell prompt", hcReadJson(screenOf(`${agent}-none-two-single-q1-shell`))],
    ["cut claude screen (missing top border & tab bar)", hcReadJson(screenOf(`${agent}-none-two-single-q1-cut`))],
    ["clipped tab bar (narrow terminal)", hcReadJson(REAL_SCREENS.claude2qStart.replace("✔ Submit  →", "✔ Sub…"))],
    ["clipped option label (narrow terminal)", hcReadJson(REAL_SCREENS.pi2qStart.replace("2. Blue", "2. Blu…"))],
    ["pi notes editor open", hcReadJson(REAL_SCREENS.pi2qStart.replace("  3. Type something.", "  3. Type something.\n  Notes:\n  draft"))],
    ["wrong harness screen on claude", hcReadJson(REAL_SCREENS.pi2qStart)],
    ["wrong harness screen on pi", hcReadJson(REAL_SCREENS.claude2qStart)],
  ];

  for (const [agent, lines] of [
    ["claude", claudePendingLines({ questions: twoSingleDescQs })],
    ["pi", piPendingLines({ questions: twoSingleDescQs })],
  ]) {
    const snap = parseTranscript(lines);
    const card = snap.turns[0].items[0];
    const target = targetOf(agent);
    for (const [label, readRes] of badReads(agent)) {
      if (label === "wrong harness screen on claude" && agent !== "claude") continue;
      if (label === "wrong harness screen on pi" && agent !== "pi") continue;
      const keyCalls = [];
      const out = await deliverQuestionAnswers({
        boundAddress: "t8",
        expectedInstanceKey: target.instanceKey,
        expectedSession: EXPECT,
        cardItemKey: card.itemKey,
        cardCallId: card.id,
        picks: [1, 2],
        readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
        hcFn: async (args) => {
          if (args[0] === "read") return readRes;
          keyCalls.push(args);
          return { code: 0, stdout: "{}", stderr: "" };
        },
      });
      assert.equal(out.sent, false, `${agent}: ${label}`);
      assert.equal(out.stoppedMidSequence, false, `${agent}: ${label} not stopped`);
      assert.deepEqual(keyCalls, [], `${agent}: ${label} sends no hc keys`);
    }

    // Text of another question call on screen sends no hc keys.
    const otherSnap = parseTranscript(agent === "claude" ? claudePendingLines({ questions: otherCallQs }) : piPendingLines({ questions: otherCallQs }));
    const otherCard = otherSnap.turns[0].items[0];
    const wrongCallKeys = [];
    const wrongCallOut = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: otherCard.itemKey,
      cardCallId: otherCard.id,
      picks: [0, 1],
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: otherSnap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") return hcReadJson(agent === "claude" ? REAL_SCREENS.claude2qStart : REAL_SCREENS.pi2qStart);
        wrongCallKeys.push(args);
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    assert.equal(wrongCallOut.sent, false, `${agent}: other question call`);
    assert.deepEqual(wrongCallKeys, [], `${agent}: other question call sends no hc keys`);
  }

  // Mid-sequence screen mismatch (dialog stays on Q1 after key 0) stops before key 1 and never sends Esc.
  const cSnap = parseTranscript(claudePendingLines({ questions: twoSingleDescQs }));
  const cCard = cSnap.turns[0].items[0];
  const cTarget = targetOf("claude");
  const midKeys = [];
  const midOut = await deliverQuestionAnswers({
    boundAddress: "t8",
    expectedInstanceKey: cTarget.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: cCard.itemKey,
    cardCallId: cCard.id,
    picks: [1, 2],
    readFresh: async () => ({ target: cTarget, verifiedSession: SESSION, turns: cSnap.turns }),
    hcFn: async (args) => {
      if (args[0] === "read") return hcReadJson(REAL_SCREENS.claude2qStart);
      midKeys.push(args);
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    },
  });
  assert.equal(midOut.sent, false);
  assert.equal(midOut.stoppedMidSequence, true);
  assert.equal(midOut.sentCount, 1);
  assert.deepEqual(midKeys.map((a) => a[a.length - 1]), ["2"]);
});

test("recorded start screens let proven Claude Code and Pi key sequences run and allow retry once dialog returns to start", async () => {
  const twoSingleDescQs = [
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Warm primary" }, { label: "Blue", description: "Cool primary" }] },
    { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small", description: "Compact" }, { label: "Medium", description: "Standard" }, { label: "Large", description: "Spacious" }] },
  ];
  const oneMultiDescQs = [
    { question: "Enable features?", header: "Features", multiSelect: true, options: [{ label: "Cache", description: "Faster reads" }, { label: "Audit", description: "Log actions" }, { label: "Tracing", description: "Collect spans" }] },
  ];

  const cases = [
    ["claude 2q", "claude", claudePendingLines({ questions: twoSingleDescQs }), [1, 2], ["2", "3", "enter"], [REAL_SCREENS.claude2qStart, REAL_SCREENS.claude2qAfterQ1, REAL_SCREENS.claude2qReview]],
    ["pi 2q", "pi", piPendingLines({ questions: twoSingleDescQs }), [1, 2], ["2", "3", "enter"], [REAL_SCREENS.pi2qStart, REAL_SCREENS.pi2qAfterQ1, REAL_SCREENS.pi2qReview]],
    ["claude multi", "claude", claudePendingLines({ questions: oneMultiDescQs }), [[0, 2]], ["1", "3", "tab", "enter"], [REAL_SCREENS.claudeMultiStart, REAL_SCREENS.claudeMultiReview]],
    ["pi multi", "pi", piPendingLines({ questions: oneMultiDescQs }), [[0, 2]], ["1", "3", "up", "enter"], [REAL_SCREENS.piMultiStart, REAL_SCREENS.piMultiSubmitFocused]],
  ];

  for (const [label, agent, lines, picks, expectedKeys, screens] of cases) {
    const snap = parseTranscript(lines);
    const card = snap.turns[0].items[0];
    const target = targetOf(agent);
    const keyCalls = [];
    let readIdx = 0;
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") {
          const text = screens[Math.min(readIdx, screens.length - 1)];
          readIdx += 1;
          return hcReadJson(text);
        }
        keyCalls.push(args);
        return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
      },
    });
    assert.equal(out.sent, true, label);
    assert.deepEqual(keyCalls.map((a) => a[a.length - 1]), expectedKeys, label);
  }

  // First Submit refused on a toggled multi-select dialog; after restoring start screen, retry passes.
  const mSnap = parseTranscript(claudePendingLines({ questions: oneMultiDescQs }));
  const mCard = mSnap.turns[0].items[0];
  const mTarget = targetOf("claude");
  let currentScreens = [REAL_SCREENS.claudeMultiAfterToggle1];
  let screenPtr = 0;
  const retryKeys = [];
  const runSubmit = () => deliverQuestionAnswers({
    boundAddress: "t8",
    expectedInstanceKey: mTarget.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: mCard.itemKey,
    cardCallId: mCard.id,
    picks: [[0, 2]],
    readFresh: async () => ({ target: mTarget, verifiedSession: SESSION, turns: mSnap.turns }),
    hcFn: async (args) => {
      if (args[0] === "read") {
        const text = currentScreens[Math.min(screenPtr, currentScreens.length - 1)];
        screenPtr += 1;
        return hcReadJson(text);
      }
      retryKeys.push(args);
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    },
  });
  const firstTry = await runSubmit();
  assert.equal(firstTry.sent, false);
  assert.equal(firstTry.stoppedMidSequence, false);
  assert.deepEqual(retryKeys, []);

  currentScreens = [REAL_SCREENS.claudeMultiStart, REAL_SCREENS.claudeMultiReview];
  screenPtr = 0;
  const secondTry = await runSubmit();
  assert.equal(secondTry.sent, true);
  assert.deepEqual(retryKeys.map((a) => a[a.length - 1]), ["1", "3", "tab", "enter"]);

  // Single-question single-select keeps its 1-click path with no hc read call.
  const singleSnap = parseTranscript(claudePendingLines());
  const singleCard = singleSnap.turns[0].items[0];
  const singleCalls = [];
  const singleOut = await deliverQuestionKey({
    boundAddress: "t8",
    expectedInstanceKey: mTarget.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: singleCard.itemKey,
    cardCallId: singleCard.id,
    optionIndex: 1,
    readFresh: async () => ({ target: mTarget, verifiedSession: SESSION, turns: singleSnap.turns }),
    hcFn: async (args) => {
      singleCalls.push(args);
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    },
  });
  assert.equal(singleOut.sent, true);
  assert.equal(singleCalls.some((a) => a[0] === "read"), false);
});

// The questions of the bar screens (their files hold them).
const BAR_TWO_LONG_QS = questionOf("claude-2.1.334-two-long-c200-q1-ok").questions;

test("Claude Code bar before a question text over 80 cells passes at the start, at question switches and on Review, and the card sends its key plan", async () => {
  const longMultiQs = questionOf("claude-2.1.334-one-multi-long-c100-q1-ok").questions;
  const mediumThenShortQs = questionOf("claude-2.1.334-medium-short-c200-q1-ok").questions;
  const cases = [
    ["2 long questions, 200 columns", BAR_TWO_LONG_QS, [1, 0], ["2", "1", "enter"], [BAR_SCREENS.claudeBar2qStart200, BAR_SCREENS.claudeBar2qQ2At200, BAR_SCREENS.claudeBar2qReview200]],
    ["2 long questions, 100 columns (4 lines each)", BAR_TWO_LONG_QS, [1, 0], ["2", "1", "enter"], [BAR_SCREENS.claudeBar2qStart100, BAR_SCREENS.claudeBar2qQ2At100, BAR_SCREENS.claudeBar2qReview100]],
    ["1 long multi-select, 100 columns", longMultiQs, [[0, 2]], ["1", "3", "tab", "enter"], [BAR_SCREENS.claudeBarMultiStart100, BAR_SCREENS.claudeBarMultiReview100]],
    ["1 barred line, then a question with no bar, 200 columns", mediumThenShortQs, [0, 1], ["1", "2", "enter"], [BAR_SCREENS.claudeBarMediumStart200, BAR_SCREENS.claudeBarMediumQ2At200, BAR_SCREENS.claudeBarMediumReview200]],
  ];

  for (const [label, questions, picks, expectedKeys, screens] of cases) {
    const snap = parseTranscript(claudePendingLines({ questions }));
    const card = snap.turns[0].items[0];
    const target = targetOf("claude");
    const keyCalls = [];
    let readIdx = 0;
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") {
          const text = screens[Math.min(readIdx, screens.length - 1)];
          readIdx += 1;
          return hcReadJson(text);
        }
        keyCalls.push(args);
        return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
      },
    });
    assert.equal(out.sent, true, label);
    assert.equal(readIdx, screens.length, `${label} reads each step`);
    assert.deepEqual(
      keyCalls,
      expectedKeys.map((k) => [
        "keys", "--json", "--if-blocked", "question", "--if-app", "claude-code", "--if-record", `desktop-chat=${SID}`, "--", "t8", k,
      ]),
      label,
    );
  }
});

test("Claude Code bar before an option row, on only some lines of a question text, on a Review answer line, or on a Pi screen is refused", async () => {
  const snap = parseTranscript(claudePendingLines({ questions: BAR_TWO_LONG_QS }));
  const card = snap.turns[0].items[0];
  const target = targetOf("claude");
  const start = BAR_SCREENS.claudeBar2qStart200;
  for (const [label, screenText] of [
    ["bar before option row 1", start.replace("❯ 1. Install now", "│ ❯ 1. Install now")],
    ["bar before option row 2", start.replace("  2. Not now", "│   2. Not now")],
    ["bar on only the first question line", start.replace("│ (all panes", "(all panes")],
  ]) {
    const keyCalls = [];
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks: [1, 0],
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") return hcReadJson(screenText);
        keyCalls.push(args);
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    assert.notEqual(screenText, start, label);
    assert.equal(out.sent, false, label);
    assert.equal(out.stoppedMidSequence, false, label);
    assert.deepEqual(keyCalls, [], `${label} sends zero hc keys`);
  }

  const review = BAR_SCREENS.claudeBar2qReview200;
  const reviewStep = { kind: "review", picks: [1, 0] };
  for (const [label, screenText] of [
    ["bar before a Review answer line", review.replace("   → Not now", " │ → Not now")],
    ["bar on only the first line of a Review heading", review.replace(" │   window (all panes", "     window (all panes")],
  ]) {
    assert.notEqual(screenText, review, label);
    const res = verifyQuestionScreenStep({ harness: "claude", question: { questions: BAR_TWO_LONG_QS }, screenText, step: reviewStep });
    assert.equal(res.reason, "screen_review_mismatch", label);
  }

  // The bar is accepted for Claude Code only: the same bar on a Pi screen stays a mismatch.
  const piQs = [
    { question: "Pick a color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Warm primary" }, { label: "Blue", description: "Cool primary" }] },
    { question: "Pick a size?", header: "Size", multiSelect: false, options: [{ label: "Small", description: "Compact" }, { label: "Medium", description: "Standard" }, { label: "Large", description: "Spacious" }] },
  ];
  const piBarred = REAL_SCREENS.pi2qStart.replace(" Pick a color?", "│ Pick a color?");
  assert.notEqual(piBarred, REAL_SCREENS.pi2qStart);
  assert.equal(verifyQuestionScreenStep({ harness: "pi", question: { questions: piQs }, screenText: REAL_SCREENS.pi2qStart }).ok, true);
  assert.equal(verifyQuestionScreenStep({ harness: "pi", question: { questions: piQs }, screenText: piBarred }).reason, "screen_question_mismatch");
});

// Dialog part of a real Claude Code 2.1.334 screen of the owner's pane while the chat view was shown:
// the terminal was 70 columns wide, and the question text takes 5 lines (tenant-pi ticket 485).
test("Claude Code question text of 5 lines in a 70-column terminal passes at the start, and 13 lines are refused", () => {
  const { question: { questions }, step, read: { text: captured } } = fixture("claude-2.1.334-two-long-c70-q1-ok");
  assert.deepEqual(
    verifyQuestionScreenStep({ harness: "claude", question: { questions }, screenText: captured, step }),
    { ok: true },
  );
  // The same screen with the question text on 13 barred lines in place of its 5.
  const words = questions[0].question.split(" ");
  const thirteen = Array.from({ length: 13 }, (_, i) => `│ ${words.slice(i * 5, i === 12 ? undefined : i * 5 + 5).join(" ")}`);
  assert.equal(thirteen.map((l) => l.slice(2)).join(" "), questions[0].question);
  const lines = captured.split("\n");
  const first = lines.findIndex((l) => l.startsWith("│ "));
  assert.deepEqual(lines.slice(first, first + 6).map((l) => l.startsWith("│ ")), [true, true, true, true, true, false]);
  const longer = [...lines.slice(0, first), ...thirteen, ...lines.slice(first + 5)].join("\n");
  assert.equal(
    verifyQuestionScreenStep({ harness: "claude", question: { questions }, screenText: longer, step }).reason,
    "screen_unrecognized",
  );
});

// The dialog part of a real Claude Code 2.1.339 screen (`hc read --json --lines 0`, a 70-column
// terminal as behind the chat view) of the question that the card refused on 2026-12-07. Host names
// and project names are replaced by words of the same length, so each line wraps as captured.
const ASK_FILE = "claude-2.1.339-one-single-c70-q1-ok";
const ASK_QUESTION = questionOf(ASK_FILE);
const ASK_SCREEN = screenOf(ASK_FILE);

test("Claude Code 2.1.339 start screen of one single-select question passes the check before the first key", () => {
  const form = { harness: "claude", question: ASK_QUESTION, picks: [0] };
  const [step] = questionScreensBeforeKeys(form);
  assert.equal(verifyQuestionScreenRead({ ...form, screenRead: hcReadJson(ASK_SCREEN), step }).ok, true);
});

test("Claude Code 2.1.339 single-select question with its custom-answer field open, or a draft in it, is refused", () => {
  const form = { harness: "claude", question: ASK_QUESTION, picks: [0] };
  const [step] = questionScreensBeforeKeys(form);
  // As captured: the cursor on the field with a draft (another footer), then the draft left behind.
  const open = moveCursor(ASK_SCREEN, 1, 4)
    .replace("  ❯ 4. Type something else", "  ❯ 4. abc")
    .replace("  ↑/↓ to navigate · Enter to select · Esc to cancel", "  Enter to submit · ctrl+g to edit in nano · Esc to cancel");
  const draft = ASK_SCREEN.replace("    4. Type something else", "    4. abc");
  for (const screen of [open, draft]) {
    assert.notEqual(screen, ASK_SCREEN);
    assert.equal(verifyQuestionScreenRead({ ...form, screenRead: hcReadJson(screen), step }).ok, false);
  }
});

// The dialog parts of real Claude Code 2.1.339 screens (`hc read --json --lines 0`, 70 columns) of a
// call of 3 questions with a multi-select question in the middle, at the steps of the bridge's key
// plan for the picks Blue, Small + Large, Round; and of one multi-select question after Tab.
const ASK3_QUESTION = questionOf("claude-2.1.339-three-mixed-c70-q1-ok");
const ASK3_PICKS = fixture("claude-2.1.339-three-mixed-c70-q1-ok").picks;
const ASK3_START = screenOf("claude-2.1.339-three-mixed-c70-q1-ok");
const ASK3_TOGGLED = screenOf("claude-2.1.339-three-mixed-c70-q2-box1-ok");
const ASK3_REVIEW = screenOf("claude-2.1.339-three-mixed-c70-review-ok");
const ASK_MULTI_QUESTION = questionOf("claude-2.1.339-one-multi-c70-review-ok");
const ASK_MULTI_SUBMIT = screenOf("claude-2.1.339-one-multi-c70-review-ok");

// The first step of the key plan for ASK3_PICKS that `match` accepts.
function ask3Step(match) {
  return questionScreensBeforeKeys({ harness: "claude", question: ASK3_QUESTION, picks: ASK3_PICKS }).find(match);
}

function ask3Check(screen, step) {
  return verifyQuestionScreenRead({ harness: "claude", question: ASK3_QUESTION, screenRead: hcReadJson(screen), step }).ok;
}

const isToggledWith = (count) => (s) => s.kind === "toggled" && s.checked.length === count;

test("Claude Code 2.1.339 screens of several questions pass before the first key and after a toggle", () => {
  const start = ask3Step((s) => s.kind === "question" && s.questionIndex === 0);
  assert.deepEqual(start, { kind: "question", questionIndex: 0 });
  assert.equal(ask3Check(ASK3_START, start), true);
  // The key after the first digit of the multi-select question: Small checked, its tab marked.
  const toggled = ask3Step(isToggledWith(1));
  assert.deepEqual(toggled, { kind: "toggled", questionIndex: 1, checked: [0] });
  assert.equal(ask3Check(ASK3_TOGGLED, toggled), true);
});

test("Claude Code 2.1.339 Review step passes only with the summary of the picks", () => {
  const review = ask3Step((s) => s.kind === "review");
  assert.equal(review.kind, "review");
  assert.equal(ask3Check(ASK3_REVIEW, review), true);
  const other = ASK3_REVIEW.replace("Color:  Blue", "Color:  Red");
  assert.notEqual(other, ASK3_REVIEW);
  assert.equal(ask3Check(other, review), false);
  // A wrapped answer goes on in the row right below it, never after a blank line.
  const split = ASK3_REVIEW.replace("  Sizes:  Small, Large", "  Sizes:  Small,\n\n           Large");
  assert.notEqual(split, ASK3_REVIEW);
  assert.equal(ask3Check(split, review), false);
  // One multi-select question has no Review step: Tab puts the cursor on its Submit row.
  const form = { harness: "claude", question: ASK_MULTI_QUESTION, picks: [[0, 2]] };
  const last = questionScreensBeforeKeys(form).at(-1);
  const check = (picks) => verifyQuestionScreenRead({ ...form, screenRead: hcReadJson(ASK_MULTI_SUBMIT), step: { ...last, picks } }).ok;
  assert.equal(check(last.picks), true);
  assert.equal(check([[0]]), false);
});

test("Claude Code 2.1.339 multi-select screen with a wrong box set is refused", () => {
  // The screen before Tab must show Small and Large; this one shows Small only.
  const smallLarge = ask3Step(isToggledWith(2));
  assert.deepEqual(smallLarge, { kind: "toggled", questionIndex: 1, checked: [0, 2] });
  assert.equal(ask3Check(ASK3_TOGGLED, smallLarge), false);
  const small = ask3Step(isToggledWith(1));
  assert.deepEqual(small, { kind: "toggled", questionIndex: 1, checked: [0] });
  const medium = ASK3_TOGGLED.replace("1. [✔] Small", "1. [ ] Small").replace("2. [ ] Medium", "2. [✔] Medium");
  assert.notEqual(medium, ASK3_TOGGLED);
  assert.equal(ask3Check(medium, small), false);
  // A box number past the options is refused, though no such box can show.
  assert.equal(ask3Check(ASK3_TOGGLED, { ...small, checked: [0, 99] }), false);
});

// The dialog parts of real Claude Code 2.1.346 screens (`hc read --json --lines 0`, a 70-column
// terminal, 2026-12-12) at each step of the bridge's key plan: one single-select question (its
// text wider than 80 cells, so with the `│ ` bar), one multi-select question for the picks Cheese +
// Basil, and two questions for the picks Blue, Small + Large. 2.1.346 draws the Ask form of 2.1.339
// and writes the key names of each footer in lower case. The screens of each form are in recorded
// order (the form test checks each at its own index).
const ASK346_FORMS = [
  recordedForm("claude-2.1.346-one-single-c70"),
  recordedForm("claude-2.1.346-one-multi-c70"),
  recordedForm("claude-2.1.346-two-mixed-c70"),
];
const [ASK346_SINGLE] = ASK346_FORMS[0].screens;
const [ASK346_MULTI_START, , , ASK346_MULTI_SUBMIT] = ASK346_FORMS[1].screens;
const [ASK346_TWO_START, ASK346_TWO_SECOND, ASK346_TWO_TOGGLED_1, ASK346_TWO_TOGGLED_13, ASK346_TWO_REVIEW] = ASK346_FORMS[2].screens;
// The cursor on the custom-answer row: its field is open, and the footer names its keys.
const ASK346_SINGLE_OTHER = screenOf("claude-2.1.346-one-single-c70-q1-other-open");

// The checks of `form` at each step of its key plan, with each screen changed by `edit`. The steps
// must be the recorded steps in recorded order, so that a refusal comes from the edit and not from a
// screen checked at another step.
function ask346Checks(form, edit = (screen) => screen) {
  const steps = questionScreensBeforeKeys({ harness: "claude", question: form.question, picks: form.picks });
  assert.deepEqual(steps, form.steps, `${form.name}: the steps in recorded order`);
  return steps.map((step, i) => verifyQuestionScreenRead({
    harness: "claude", question: form.question, screenRead: hcReadJson(edit(form.screens[i])), step,
  }));
}

const lastLine = (screen) => screen.split("\n").at(-1);
const withFooter = (screen, footer) => [...screen.split("\n").slice(0, -1), footer].join("\n");

// `screen` of the Ask form with the cursor moved from option row `from` to option row `to`: only the
// row prefixes `  ❯ <from>. ` and `    <to>. ` change, whatever the text of the options.
function moveCursor(screen, from, to) {
  const moved = screen
    .replace(new RegExp(`^  ❯ ${from}\\. `, "m"), `    ${from}. `)
    .replace(new RegExp(`^    ${to}\\. `, "m"), `  ❯ ${to}. `);
  assert.match(moved, new RegExp(`^  ❯ ${to}\\. `, "m"));
  assert.doesNotMatch(moved, new RegExp(`^  ❯ ${from}\\. `, "m"));
  return moved;
}

test("Claude Code 2.1.346 screens differ from 2.1.339 only in the footer, and the footer of either client passes", () => {
  // The 2.1.339 spelling of each footer: the same words with the key names capitalized.
  const as339 = (screen) => withFooter(screen, lastLine(screen)
    .replace("enter to", "Enter to").replace("space to", "Space to").replace("esc to", "Esc to"));
  for (const form of ASK346_FORMS) {
    for (const screen of form.screens) assert.notEqual(as339(screen), screen);
    ask346Checks(form, as339).forEach((res, i) => assert.equal(res.ok, true, `${form.name}, screen ${i + 1}: ${res.reason}`));
  }
  // The same screens of 2.1.339 above (ASK_MULTI_SUBMIT, the start and Review of ASK3) end in that spelling.
  assert.equal(lastLine(as339(ASK346_MULTI_SUBMIT)), lastLine(ASK_MULTI_SUBMIT));
  assert.equal(as339(ASK346_MULTI_SUBMIT), ASK_MULTI_SUBMIT);
  assert.equal(lastLine(as339(ASK346_TWO_START)), lastLine(ASK3_START));
  assert.equal(lastLine(as339(ASK346_TWO_REVIEW)), lastLine(ASK3_REVIEW));
  assert.equal(lastLine(as339(ASK346_TWO_TOGGLED_1)), lastLine(ASK3_TOGGLED));
});

test("Claude Code Ask footers that mix the two spellings, change a word, or belong to another step are refused", () => {
  // Each key name of a footer in either case: only all lower case (2.1.346) or all capitalized
  // (2.1.339) is a footer that a client writes.
  const keyWords = ["enter", "space", "esc"];
  const cap = (word) => word[0].toUpperCase() + word.slice(1);
  for (const form of ASK346_FORMS) {
    form.screens.forEach((screen, i) => {
      const footer = lastLine(screen);
      const words = keyWords.filter((w) => footer.includes(`${w} to`));
      assert.equal(words.length, 2, footer);
      for (let mask = 0; mask < 4; mask += 1) {
        let mixed = footer;
        words.forEach((w, wi) => { if (mask & (1 << wi)) mixed = mixed.replace(`${w} to`, `${cap(w)} to`); });
        const res = ask346Checks(form, (s) => (s === screen ? withFooter(s, mixed) : s))[i];
        assert.equal(res.ok, mask === 0 || mask === 3, `${form.name}, screen ${i + 1}: ${mixed}`);
      }
      // Other words, case or marks than a client writes.
      for (const wrong of [
        footer.replace("to navigate", "to Navigate"),
        footer.replace(" · esc to cancel", " · ESC to cancel"),
        footer.replace(" · esc to cancel", ""),
        footer.replace("esc to cancel", "esc to cancel · ctrl+] to collapse"),
        footer.replaceAll(" · ", " - "),
        footer.toUpperCase(),
      ]) {
        assert.notEqual(wrong, footer);
        const res = ask346Checks(form, (s) => (s === screen ? withFooter(s, wrong) : s))[i];
        assert.equal(res.ok, false, `${form.name}, screen ${i + 1}: ${wrong}`);
      }
    });
  }
  // The footer of another step on a 2.1.346 screen, in either spelling.
  const single = ASK346_FORMS[0];
  const multi = ASK346_FORMS[1];
  const two = ASK346_FORMS[2];
  const swaps = [
    [single, 0, lastLine(ASK346_MULTI_START)],
    [single, 0, lastLine(ASK346_TWO_START)],
    [single, 0, lastLine(ASK_MULTI_SUBMIT)],
    [multi, 0, lastLine(ASK346_SINGLE)],
    [multi, 1, lastLine(ASK346_MULTI_SUBMIT)],
    [multi, 3, lastLine(ASK346_MULTI_START)],
    [multi, 3, lastLine(ASK346_TWO_REVIEW)],
    [two, 0, lastLine(ASK346_SINGLE)],
    [two, 1, lastLine(ASK346_TWO_START)],
    [two, 2, lastLine(ASK346_MULTI_START)],
    [two, 4, lastLine(ASK346_TWO_SECOND)],
    [two, 4, lastLine(ASK346_MULTI_SUBMIT)],
    [two, 4, lastLine(ASK3_TOGGLED)],
  ];
  for (const [form, i, footer] of swaps) {
    assert.notEqual(footer, lastLine(form.screens[i]));
    const res = ask346Checks(form, (s) => (s === form.screens[i] ? withFooter(s, footer) : s))[i];
    assert.equal(res.ok, false, `${form.name}, screen ${i + 1}: ${footer}`);
  }
});

test("Claude Code 2.1.346 single-select question with its custom-answer field open, or a draft in it, is refused", () => {
  const form = { harness: "claude", question: ASK346_FORMS[0].question, picks: ASK346_FORMS[0].picks };
  const [step] = questionScreensBeforeKeys(form);
  const draft = ASK346_SINGLE.replace("    4. Type something else", "    4. abc");
  for (const screen of [ASK346_SINGLE_OTHER, draft]) {
    assert.notEqual(screen, ASK346_SINGLE);
    assert.equal(verifyQuestionScreenRead({ ...form, screenRead: hcReadJson(screen), step }).ok, false);
  }
  // The open field with the footer of the start screen is refused too: the cursor is not on option 1.
  const moved = withFooter(ASK346_SINGLE_OTHER, lastLine(ASK346_SINGLE));
  assert.equal(verifyQuestionScreenRead({ ...form, screenRead: hcReadJson(moved), step }).reason, "screen_cursor_moved");
});

test("Claude Code 2.1.346 screens with a wrong box set, a wrong Review answer, or a moved cursor are refused", () => {
  const two = ASK346_FORMS[2];
  const multi = ASK346_FORMS[1];
  const cases = [
    // Before the second digit: Small and Large checked, though only Small was pressed.
    [two, 2, (s) => (s === ASK346_TWO_TOGGLED_1 ? ASK346_TWO_TOGGLED_13 : s)],
    // Medium in place of Large.
    [two, 3, (s) => s.replace("2. [ ] Medium", "2. [✔] Medium").replace("3. [✔] Large", "3. [ ] Large")],
    [two, 4, (s) => s.replace("Color:  Blue", "Color:  Red")],
    [two, 4, (s) => moveCursor(s, 1, 2)],
    [multi, 3, (s) => s.replace("3. [✔] Basil", "3. [ ] Basil")],
    [multi, 0, (s) => moveCursor(s, 1, 2)],
  ];
  for (const [form, i, edit] of cases) {
    assert.notEqual(edit(form.screens[i]), form.screens[i]);
    const res = ask346Checks(form, (s) => (s === form.screens[i] ? edit(s) : s))[i];
    assert.equal(res.ok, false, `${form.name}, screen ${i + 1}`);
  }
});

// Real Claude Code 2.1.346 screens of narrow terminals (the files claude-2.1.346-*-c64-* and -c46-*;
// the form test checks each form in recorded order), the dialog part before each key of the key plan.
// A terminal narrower than the whole footer gets a cut footer: no `↑/↓ to navigate`, then no
// `←/→ to switch`. The check refused these good screens, so a card of several questions sent no key
// from the chat (2026-12-13). This form: 3 single-select questions at 64 columns, in recorded order.
const NARROW_THREE = recordedForm("claude-2.1.346-three-single-c64");

// deliverQuestionAnswers for `questions` and `picks` on terminal t8, with the screen reads given by
// `screenAt(readIndex)`; returns its result and the hc keys calls.
async function deliverOnScreens(questions, picks, screenAt) {
  const snap = parseTranscript(claudePendingLines({ questions }));
  const card = snap.turns[0].items[0];
  const target = targetOf("claude");
  const keyCalls = [];
  let readIdx = 0;
  const out = await deliverQuestionAnswers({
    boundAddress: "t8",
    expectedInstanceKey: target.instanceKey,
    expectedSession: EXPECT,
    cardItemKey: card.itemKey,
    cardCallId: card.id,
    picks,
    readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
    hcFn: async (args) => {
      if (args[0] === "read") {
        const text = screenAt(readIdx);
        readIdx += 1;
        return hcReadJson(text);
      }
      keyCalls.push(args);
      return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
    },
  });
  return { out, keyCalls };
}

const keyCall = (k) => ["keys", "--json", "--if-blocked", "question", "--if-app", "claude-code", "--if-record", `desktop-chat=${SID}`, "--", "t8", k];

test("a card of 3 questions in a 64-column Claude Code 2.1.346 terminal is answered with its key plan", async () => {
  const three = NARROW_THREE;
  const { out, keyCalls } = await deliverOnScreens(three.question.questions, three.picks, (i) => three.screens[Math.min(i, three.screens.length - 1)]);
  assert.equal(out.sent, true);
  assert.deepEqual(keyCalls, three.keys.map(keyCall));
});

test("a narrow Claude Code 2.1.346 screen with the footer of another step, a mixed or cut-short footer, or a moved cursor gets no key", async () => {
  const three = NARROW_THREE;
  const first = three.screens[0];
  const wrong = [
    withFooter(first, "  ←/→ to switch · space to toggle · esc to cancel"),
    withFooter(first, "  enter to confirm · esc to cancel"),
    withFooter(first, "  ↑/↓ to navigate · enter to select · esc to cancel"),
    withFooter(first, "  ←/→ to switch · Enter to select · Esc to cancel"),
    withFooter(first, "  ←/→ to switch · enter to select"),
    withFooter(first, "  esc to cancel"),
    moveCursor(first, 1, 2),
  ];
  for (const screen of wrong) {
    assert.notEqual(screen, first);
    const { out, keyCalls } = await deliverOnScreens(three.question.questions, three.picks, () => screen);
    assert.equal(out.sent, false, lastLine(screen));
    assert.deepEqual(keyCalls, [], lastLine(screen));
  }
});

// Real Claude Code 2.1.352 screens (full-screen mode, 2026-12-17): 2.1.352 draws the same Ask form
// and lower-case / cut footers as 2.1.346.
const ASK352_SINGLE_FORMS = [188, 70, 64, 46].map((c) => recordedForm(`claude-2.1.352-one-single-c${c}`));
const ASK352_MULTI_FORMS = [70, 46].map((c) => recordedForm(`claude-2.1.352-one-multi-c${c}`));
const ASK352_THREE_FORMS = [188, 70, 64, 46].map((c) => recordedForm(`claude-2.1.352-three-mixed-c${c}`));
const ASK352_SINGLE_OTHER = screenOf("claude-2.1.352-one-single-c188-q1-other-open");
const ASK352_SINGLE_SCROLLED = screenOf("claude-2.1.352-one-single-c188-q1-scrolled");
const ASK352_SINGLE_TRANSCRIPT = screenOf("claude-2.1.352-one-single-c188-q1-transcript");

test("Claude Code 2.1.352 single-select screens at 188, 70, 64 and 46 columns match, and open custom-answer, transcript, or scrolled-up screens return their exact reason", () => {
  for (const form of ASK352_SINGLE_FORMS) {
    const plan = { harness: "claude", question: form.question, picks: form.picks };
    const [step] = questionScreensBeforeKeys(plan);
    assert.deepEqual(verifyQuestionScreenRead({ ...plan, screenRead: hcReadJson(form.screens[0]), step }), { ok: true }, form.name);
  }
  const wide = ASK352_SINGLE_FORMS[0];
  const plan = { harness: "claude", question: wide.question, picks: wide.picks };
  const [step] = questionScreensBeforeKeys(plan);
  const draft = wide.screens[0].replace("    4. Type something else", "    4. abc");
  const otherDraft = ASK352_SINGLE_OTHER.replace("  ❯ 4. Type something else", "  ❯ 4. abc");
  const scrolledMoved = moveCursor(ASK352_SINGLE_SCROLLED, 1, 2);
  const scrolledDraft = ASK352_SINGLE_SCROLLED.replace("    4. Type something else", "    4. abc");
  const scrolledOverlay46 = withFooter(wide.screens[0], "  en Waiting for your answer (ctrl+end) ↓");
  const transcript70 = ASK352_SINGLE_TRANSCRIPT.replace(
    lastLine(ASK352_SINGLE_TRANSCRIPT),
    "  dialog waiting · Showing detailed transcript · ctrl+o to toggle · ?…",
  );
  const transcript46 = ASK352_SINGLE_TRANSCRIPT.replace(
    lastLine(ASK352_SINGLE_TRANSCRIPT),
    "  dialog waiting · Showing detailed transcrip…",
  );
  assert.notEqual(draft, wide.screens[0]);
  assert.notEqual(otherDraft, ASK352_SINGLE_OTHER);
  for (const [label, screen, wantReason] of [
    ["open custom-answer field (untouched)", ASK352_SINGLE_OTHER, "screen_cursor_moved"],
    ["open custom-answer field with draft", otherDraft, "screen_other_modified"],
    ["scrolled-up fullscreen viewport", ASK352_SINGLE_SCROLLED, "screen_scrolled"],
    ["scrolled-up with cursor on option 2", scrolledMoved, "screen_cursor_moved"],
    ["scrolled-up with draft in row 4", scrolledDraft, "screen_other_modified"],
    ["scrolled-up partial 46-col overlay", scrolledOverlay46, "screen_unrecognized"],
    ["detailed transcript view (ctrl+o, 188 cols)", ASK352_SINGLE_TRANSCRIPT, "screen_transcript_open"],
    ["detailed transcript view (ctrl+o, 70 cols)", transcript70, "screen_transcript_open"],
    ["detailed transcript view (ctrl+o, 46 cols)", transcript46, "screen_transcript_open"],
    ["draft in custom-answer row", draft, "screen_other_modified"],
    ["cursor on option 2", moveCursor(wide.screens[0], 1, 2), "screen_cursor_moved"],
  ]) {
    const res = verifyQuestionScreenRead({ ...plan, screenRead: hcReadJson(screen), step });
    assert.equal(res.ok, false, label);
    assert.equal(res.reason, wantReason, label);
    assert.equal(isScreenReasonCode(res.reason), true, `${label}: known enum code`);
  }
});

test("Claude Code 2.1.352 multi-select and 3-question mixed forms deliver their key plans across widths, recover once from scrolled-up, and send no key on other refusals", async () => {
  for (const form of [...ASK352_MULTI_FORMS, ...ASK352_THREE_FORMS]) {
    // deliverQuestionAnswers reads before key 0 and before each verifyBefore step, not before intra-question toggles.
    const steps = questionScreensBeforeKeys({ harness: "claude", question: form.question, picks: form.picks });
    assert.deepEqual(steps, form.steps, `${form.name}: steps`);
    const readScreens = form.screens.filter((_, i) => i === 0 || form.steps[i].kind !== "toggled");
    const { out, keyCalls } = await deliverOnScreens(
      form.question.questions,
      form.picks,
      (i) => readScreens[Math.min(i, readScreens.length - 1)],
    );
    assert.equal(out.sent, true, form.name);
    assert.deepEqual(keyCalls, form.keys.map(keyCall), form.name);
  }

  // Scrolled-up 3-question and multi-select forms recover by sending ctrl+end once, then the normal keys.
  const three188 = ASK352_THREE_FORMS[0];
  const first = three188.screens[0];
  const scrolledFirst = withFooter(first, lastLine(ASK352_SINGLE_SCROLLED));
  const threeReadScreens = three188.screens.filter((_, i) => i === 0 || three188.steps[i].kind !== "toggled");
  {
    const recoveredScreens = [scrolledFirst, ...threeReadScreens];
    const { out, keyCalls } = await deliverOnScreens(
      three188.question.questions,
      three188.picks,
      (i) => recoveredScreens[Math.min(i, recoveredScreens.length - 1)],
    );
    assert.equal(out.sent, true, "3Q scrolled recovers after ctrl+end");
    assert.deepEqual(keyCalls, [keyCall(QUESTION_SCROLL_BOTTOM_KEY), ...three188.keys.map(keyCall)]);
  }
  const multi70 = ASK352_MULTI_FORMS[0];
  const scrolledMulti = withFooter(multi70.screens[0], lastLine(ASK352_SINGLE_SCROLLED));
  const multiReadScreens = multi70.screens.filter((_, i) => i === 0 || multi70.steps[i].kind !== "toggled");
  {
    const recoveredScreens = [scrolledMulti, ...multiReadScreens];
    const { out, keyCalls } = await deliverOnScreens(
      multi70.question.questions,
      multi70.picks,
      (i) => recoveredScreens[Math.min(i, recoveredScreens.length - 1)],
    );
    assert.equal(out.sent, true, "multi-select scrolled recovers after ctrl+end");
    assert.deepEqual(keyCalls, [keyCall(QUESTION_SCROLL_BOTTOM_KEY), ...multi70.keys.map(keyCall)]);
  }

  // Second failed read after ctrl+end refuses with screen_scrolled, sending ctrl+end only once and zero answer keys.
  {
    const { out, keyCalls } = await deliverOnScreens(three188.question.questions, three188.picks, () => scrolledFirst);
    assert.equal(out.sent, false);
    assert.equal(out.reason, "screen_scrolled");
    assert.equal(out.screenCheckFailed, true);
    assert.equal(out.sentCount, 0);
    assert.deepEqual(keyCalls, [keyCall(QUESTION_SCROLL_BOTTOM_KEY)]);
  }

  // Non-recoverable failures (including scrolled-up with a moved cursor or overlaid footer) send zero keys, no ctrl+end.
  const wrong = [
    moveCursor(scrolledFirst, 1, 2),
    withFooter(first, "  en Waiting for your answer (ctrl+end) ↓"),
    withFooter(first, "  ↑/↓ to navigate · ←/→ to switch · Enter to select · esc to cancel"),
    withFooter(first, "  ↑/↓ to navigate · enter to select · esc to cancel"),
    moveCursor(first, 1, 2),
    ASK352_SINGLE_TRANSCRIPT,
  ];
  for (const screen of wrong) {
    assert.notEqual(screen, first);
    const { out, keyCalls } = await deliverOnScreens(three188.question.questions, three188.picks, () => screen);
    assert.equal(out.sent, false, lastLine(screen));
    assert.deepEqual(keyCalls, [], lastLine(screen));
  }

  // Every other recorded refused fixture refuses with zero keys (no recovery key).
  for (const [name, file] of SCREEN_FILES) {
    if (file.expect.ok || file.expect.code === "screen_scrolled") continue;
    if (file.step.kind !== "question" || file.step.questionIndex !== 0) continue;
    const qs = file.question.questions;
    if (qs.length === 1 && !qs[0].multiSelect) continue;
    const snap = parseTranscript(file.harness === "claude" ? claudePendingLines({ questions: qs }) : piPendingLines({ questions: qs }));
    const card = snap.turns[0].items[0];
    const target = targetOf(file.harness);
    const keyCalls = [];
    const out = await deliverQuestionAnswers({
      boundAddress: "t8",
      expectedInstanceKey: target.instanceKey,
      expectedSession: EXPECT,
      cardItemKey: card.itemKey,
      cardCallId: card.id,
      picks: file.picks,
      readFresh: async () => ({ target, verifiedSession: SESSION, turns: snap.turns }),
      hcFn: async (args) => {
        if (args[0] === "read") return { code: 0, stdout: JSON.stringify(file.read), stderr: "" };
        keyCalls.push(args);
        return { code: 0, stdout: JSON.stringify({ status: "blocked", turn: 1 }), stderr: "" };
      },
    });
    assert.equal(out.sent, false, `${name}: refused`);
    assert.equal(out.reason, file.expect.code, `${name}: exact code`);
    assert.deepEqual(keyCalls, [], `${name}: zero keys including no recovery key`);
  }
});

test("ctrl+end stays outside SAFE_QUESTION_KEYS and sendQuestionScrollBottomKey fails closed on bad inputs or core refusals", async () => {
  assert.equal(isSafeQuestionKey(QUESTION_SCROLL_BOTTOM_KEY), false);
  assert.equal(SAFE_QUESTION_KEYS.includes(QUESTION_SCROLL_BOTTOM_KEY), false);
  const condition = { blocked: "question", app: "claude-code", record: SID };
  const asAnswerKey = await sendQuestionKeys({
    address: "t8",
    keys: [QUESTION_SCROLL_BOTTOM_KEY],
    condition,
    hcFn: async () => { throw new Error("must not call hc"); },
  });
  assert.equal(asAnswerKey.ok, false);
  assert.equal(asAnswerKey.reason, "unsafe_keys");

  for (const [label, args, wantReason] of [
    ["no address", { address: "  ", condition, hcFn: async () => ({ code: 0 }) }, "no_address"],
    ["no condition", { address: "t8", condition: null, hcFn: async () => ({ code: 0 }) }, "no_condition"],
    ["no sender", { address: "t8", condition, hcFn: null }, "no_sender"],
    ["no response", { address: "t8", condition, hcFn: async () => null }, "no_response"],
    ["status_mismatch", { address: "t8", condition, hcFn: async () => ({ code: 10, stdout: "", stderr: "" }) }, "status_mismatch"],
    ["draft_held", { address: "t8", condition, hcFn: async () => ({ code: 12, stdout: "", stderr: "" }) }, "draft_held"],
    ["exec_error", { address: "t8", condition, hcFn: async () => { throw new Error("boom"); } }, "exec_error"],
  ]) {
    const res = await sendQuestionScrollBottomKey(args);
    assert.equal(res.ok, false, label);
    assert.equal(res.reason, wantReason, label);
  }
});

// Real Claude Code 2.1.352 plan-mode screens (`--permission-mode plan`, 2026-12-18).
const PLAN352_SINGLE_188 = recordedForm("claude-2.1.352-plan-one-single-c188");
const PLAN352_SINGLE_46 = recordedForm("claude-2.1.352-plan-one-single-c46");
const PLAN352_SINGLE_46_WRAP2 = recordedForm("claude-2.1.352-plan-one-single-wrap2-c46");
const PLAN352_THREE_188 = recordedForm("claude-2.1.352-plan-three-mixed-c188");
const PLAN352_SINGLE_SCROLLED = screenOf("claude-2.1.352-plan-one-single-c188-q1-scrolled");
const PLAN352_SINGLE_OTHER = screenOf("claude-2.1.352-plan-one-single-c188-q1-other-open");
const PLAN352_EXIT_188 = screenOf("claude-2.1.352-plan-one-single-c188-q1-exit-plan");
const PLAN352_EXIT_46 = screenOf("claude-2.1.352-plan-one-single-c46-q1-exit-plan");

test("plan-mode question screens pass across widths and send their keys, including after one scrolled-up recovery", async () => {
  for (const form of [PLAN352_SINGLE_188, PLAN352_SINGLE_46, PLAN352_SINGLE_46_WRAP2]) {
    const plan = { harness: "claude", question: form.question, picks: form.picks };
    const [step] = questionScreensBeforeKeys(plan);
    assert.deepEqual(verifyQuestionScreenRead({ ...plan, screenRead: hcReadJson(form.screens[0]), step }), { ok: true }, form.name);
  }

  const three = PLAN352_THREE_188;
  const readScreens = three.screens.filter((_, i) => i === 0 || three.steps[i].kind !== "toggled");
  const { out, keyCalls } = await deliverOnScreens(
    three.question.questions,
    three.picks,
    (i) => readScreens[Math.min(i, readScreens.length - 1)],
  );
  assert.equal(out.sent, true);
  assert.deepEqual(keyCalls, three.keys.map(keyCall));

  // Scrolled-up plan-mode screen recovers via ctrl+end once, then sends the normal key plan.
  const scrolledThree = withFooter(three.screens[0], lastLine(PLAN352_SINGLE_SCROLLED));
  const recovered = [scrolledThree, ...readScreens];
  const rec = await deliverOnScreens(
    three.question.questions,
    three.picks,
    (i) => recovered[Math.min(i, recovered.length - 1)],
  );
  assert.equal(rec.out.sent, true);
  assert.deepEqual(rec.keyCalls, [keyCall(QUESTION_SCROLL_BOTTOM_KEY), ...three.keys.map(keyCall)]);
});

test("plan-mode screens with a moved cursor or a draft refuse with zero keys", async () => {
  const single = PLAN352_SINGLE_188;
  const singlePlan = { harness: "claude", question: single.question, picks: single.picks };
  const [singleStep] = questionScreensBeforeKeys(singlePlan);
  const singleMoved = moveCursor(single.screens[0], 1, 2);
  const singleDraft = single.screens[0].replace("    4. Type something else", "    4. custom draft");
  const otherDraft = PLAN352_SINGLE_OTHER.replace("  ❯ 4. Type something else", "  ❯ 4. custom draft");
  assert.notEqual(singleMoved, single.screens[0]);
  assert.notEqual(singleDraft, single.screens[0]);
  assert.notEqual(otherDraft, PLAN352_SINGLE_OTHER);
  for (const [label, screen, wantCode] of [
    ["single-select cursor moved", singleMoved, "screen_cursor_moved"],
    ["single-select open custom-answer row", PLAN352_SINGLE_OTHER, "screen_cursor_moved"],
    ["single-select draft in row 4", singleDraft, "screen_other_modified"],
    ["single-select draft in open custom-answer row", otherDraft, "screen_other_modified"],
    ["single-select scrolled with moved cursor", moveCursor(PLAN352_SINGLE_SCROLLED, 1, 2), "screen_cursor_moved"],
    ["single-select scrolled with draft", PLAN352_SINGLE_SCROLLED.replace("    4. Type something else", "    4. custom draft"), "screen_other_modified"],
  ]) {
    const res = verifyQuestionScreenRead({ ...singlePlan, screenRead: hcReadJson(screen), step: singleStep });
    assert.equal(res.ok, false, label);
    assert.equal(res.reason, wantCode, label);
  }

  const three = PLAN352_THREE_188;
  const q1 = three.screens[0];
  const q1Moved = moveCursor(q1, 1, 2);
  const q1Draft = q1.replace("    3. Type something else", "    3. custom draft");
  const q1Scrolled = withFooter(q1, lastLine(PLAN352_SINGLE_SCROLLED));
  const q1ScrolledMoved = moveCursor(q1Scrolled, 1, 2);
  const q1ScrolledDraft = q1Scrolled.replace("    3. Type something else", "    3. custom draft");
  for (const [label, screen, wantCode] of [
    ["3Q cursor moved", q1Moved, "screen_cursor_moved"],
    ["3Q draft", q1Draft, "screen_other_modified"],
    ["3Q scrolled with moved cursor", q1ScrolledMoved, "screen_cursor_moved"],
    ["3Q scrolled with draft", q1ScrolledDraft, "screen_other_modified"],
  ]) {
    const { out, keyCalls } = await deliverOnScreens(three.question.questions, three.picks, () => screen);
    assert.equal(out.sent, false, label);
    assert.equal(out.reason, wantCode, label);
    assert.deepEqual(keyCalls, [], label);
  }
});

test("plan approval screen (ExitPlanMode) is never treated as a question and sends zero keys", async () => {
  // 1. Transcript with ExitPlanMode produces no question item and deliverQuestionKey sends zero keys.
  const exitPlanSnap = parseTranscript([
    JSON.stringify({ type: "user", timestamp: "2026-12-18T04:00:00Z", message: { role: "user", content: "Write a plan" } }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-18T04:00:01Z",
      message: {
        id: "m_exit_plan",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{
          type: "tool_use",
          id: "tu_exit_plan",
          name: "ExitPlanMode",
          input: { plan: "# Demo plan\n1. Step one\n2. Step two\n", planFilePath: "/home/example/.claude/plans/demo-plan-meadow-pebble.md" },
        }],
      },
    }),
  ]);
  assert.equal(buildTurnBoxItems(exitPlanSnap.turns[0]).some((item) => item.kind === "question"), false);
  const directCalls = [];
  const directOut = await deliverQuestionKey({
    boundAddress: "t8",
    expectedInstanceKey: "ready:t8|claude",
    expectedSession: EXPECT,
    cardItemKey: "tool:tu_exit_plan",
    cardCallId: "tu_exit_plan",
    optionIndex: 0,
    readFresh: async () => ({ target: targetOf("claude"), verifiedSession: SESSION, turns: exitPlanSnap.turns }),
    hcFn: async (args) => { directCalls.push(args); return { code: 0, stdout: "{}", stderr: "" }; },
  });
  assert.equal(directOut.sent, false);
  assert.deepEqual(directCalls, []);

  // 2. Recorded ExitPlanMode screens (188 and 46 cols) fail screen verification and send zero keys even if a question call is open.
  const three = PLAN352_THREE_188;
  for (const [label, screen] of [
    ["ExitPlanMode 188 cols", PLAN352_EXIT_188],
    ["ExitPlanMode 46 cols", PLAN352_EXIT_46],
  ]) {
    const { out, keyCalls } = await deliverOnScreens(three.question.questions, three.picks, () => screen);
    assert.equal(out.sent, false, label);
    assert.deepEqual(keyCalls, [], label);
  }
});
