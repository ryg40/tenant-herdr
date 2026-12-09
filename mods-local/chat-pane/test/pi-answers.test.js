// node --test mods-local/chat-pane/test/pi-answers.test.js
// The answer of a Pi question as data: the helper (request-answer.py) claims the answer file, the publisher
// (pi-requests.js) gives it to the question package and writes the receipt. Wrong answer, wrong target, lost
// answer, double answer, terminal escape, write scope.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import publishPiRequests from "../pi-requests.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(HERE, "../request-answer.py");
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(HERE, "../../../docs/fixtures/chat-requests", name), "utf8"));
const [RECORD, ANSWER, RECEIPT, RESPOND] = ["question-record-pi.json", "question-answer-pi.json", "question-receipt-pi.json",
  "request-respond-question.json"].map(fixture);
const SID = RECORD.session;
const QUESTIONS = [
  { question: "Which option?", header: "Choice", multiSelect: false, options: [{ label: "A", description: "First" }, { label: "B", description: "Second" }] },
  { question: "Which extras?", header: "Extras", multiSelect: true,
    options: [{ label: "X", description: "x" }, { label: "Y", description: "y" }, { label: "Z", description: "z" }] },
];
const ONE = QUESTIONS.slice(0, 1);

function scratch(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-answers-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const file = (spool, rec, kind) => path.join(spool, `${rec.id}.${kind}.json`);
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

// A Pi in terminal t1 with the publisher and a stand-in of the question package, which takes each answer
// event (kept in `events`) and accepts it inside the emit.
function piWith(t, spool) {
  const hooks = new Map();
  const bus = new Map();
  const events = [];
  const pi = { on: (name, fn) => hooks.set(name, fn), events: { on: (name, fn) => bus.set(name, fn), emit: (name, data) => bus.get(name)?.(data) } };
  publishPiRequests(pi, { env: { HC_TERMINAL_ID: "t1", HERDR_CHAT_REQUESTS_DIR: spool }, platform: "linux" });
  bus.set("rpiv:ask-user:answer", (data) => {
    events.push(data);
    pi.events.emit("rpiv:ask-user:answer-result", { ok: true, requestId: data.requestId, toolCallId: data.toolCallId });
  });
  hooks.get("session_start")({}, { mode: "tui", sessionManager: { getSessionId: () => SID } });
  t.after(() => hooks.get("session_shutdown")({}));
  return {
    events,
    ask(questions, toolCallId) {
      bus.get("rpiv:ask-user:prompt")({ toolCallId, questions });
      return fs.readdirSync(spool).filter((n) => /^req_[0-9a-f]{32}\.json$/.test(n)).map((n) => readJson(path.join(spool, n)))
        .find((r) => r.tool_call_id === toolCallId && r.status === "pending");
    },
    end: (toolCallId) => bus.get("rpiv:ask-user:blocked")({ active: false, toolCallId }),
  };
}

// The helper with `input` on stdin, as the bridge runs it.
function helper(spool, input) {
  return new Promise((resolve) => {
    const child = spawn("python3", ["-I", HELPER], { env: { PATH: process.env.PATH, HERDR_CHAT_REQUESTS_DIR: spool } });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", () => resolve(JSON.parse(out)));
    child.stdin.end(JSON.stringify(input));
  });
}

const input = (rec, answers = RESPOND.answers) => ({ v: 1, id: rec.id, session: rec.session, terminal: rec.terminal, decision: RESPOND.decision, answers });

// An answer file of `rec` written by another hand than the helper.
function writeAnswer(spool, rec, over = {}, mode = 0o600) {
  const p = file(spool, rec, "answer");
  fs.writeFileSync(p, JSON.stringify({ ...ANSWER, id: rec.id, session: rec.session, terminal: rec.terminal, ...over }), { mode });
  fs.chmodSync(p, mode);
}

// The receipt of `rec` once the poll wrote it, or null after 2 s.
async function receiptOf(spool, rec) {
  for (let end = Date.now() + 2_000; Date.now() < end;) {
    if (fs.existsSync(file(spool, rec, "receipt"))) return readJson(file(spool, rec, "receipt"));
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
}

const refused = (rec, code) => ({ ...RECEIPT, id: rec.id, session: rec.session, terminal: rec.terminal, applied: false, code });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The package finds an answer by `questionIndex` and takes `optionIndexes` as a set: an answer event in one order.
const inOrder = (e) => ({ ...e, answers: [...e.answers].sort((a, b) => a.questionIndex - b.questionIndex)
  .map((a) => ({ ...a, optionIndexes: [...a.optionIndexes].sort((x, y) => x - y) })) });

test("a label maps to its option index, and a label that the record does not hold is refused by the helper and the publisher", async (t) => {
  const spool = scratch(t);
  const pi = piWith(t, spool);
  const rec = pi.ask(QUESTIONS, "call_1|fc_1");
  const answers = [{ question_index: 1, selected: ["Z", "X"], custom_text: "More\n\twords" }, RESPOND.answers[0]];
  assert.deepEqual(await helper(spool, input(rec, answers)), { ok: true, result: "accepted", confirmed: true });
  assert.deepEqual(readJson(file(spool, rec, "answer")), { ...ANSWER, id: rec.id, session: SID, terminal: "t1", answers });
  assert.deepEqual(pi.events.map(inOrder), [{ toolCallId: "call_1|fc_1", requestId: rec.id,
    answers: [{ questionIndex: 0, optionIndexes: [1] }, { questionIndex: 1, optionIndexes: [0, 2], text: "More\n\twords" }] }]);
  assert.deepEqual(readJson(file(spool, rec, "receipt")), { ...RECEIPT, id: rec.id, session: SID, terminal: "t1" });

  const other = pi.ask(QUESTIONS, "call_2");
  const bad = [{ question_index: 0, selected: ["C"], custom_text: null }, answers[0]];
  assert.deepEqual(await helper(spool, input(other, bad)), { ok: false, result: "invalid" });
  assert.equal(fs.existsSync(file(spool, other, "answer")), false);
  writeAnswer(spool, other, { answers: bad });
  assert.deepEqual(await receiptOf(spool, other), refused(other, "invalid_answer"));
  assert.equal(pi.events.length, 1);
});

test("an answer file of another session, terminal or request gives no event", async (t) => {
  const spool = scratch(t);
  const pi = piWith(t, spool);
  for (const [i, over] of [{ session: "c0a1f6d2-52b7-4e0f-9c3d-5f6e7a8b9c02" }, { terminal: "t9" }, { id: "req_99999999999999999999999999999999" }].entries()) {
    const rec = pi.ask(ONE, `call_${i}`);
    writeAnswer(spool, rec, over);
    assert.deepEqual(await receiptOf(spool, rec), refused(rec, "invalid_payload"));
  }
  assert.deepEqual(pi.events, []);
});

test("a lost answer is never confirmed: no receipt, a closed record, an answer that the close finds unread", async (t) => {
  const spool = scratch(t);
  // A record whose publisher is gone: the claim stands, the receipt never comes.
  const now = Date.now();
  const gone = { ...RECORD, created_at: new Date(now).toISOString(), expires_at: new Date(now + 20_000).toISOString() };
  fs.writeFileSync(path.join(spool, `${gone.id}.json`), `${JSON.stringify(gone)}\n`, { mode: 0o600 });
  assert.deepEqual(await helper(spool, input(gone)), { ok: true, result: "accepted", confirmed: false });

  const pi = piWith(t, spool);
  const closed = pi.ask(ONE, "call_1");
  pi.end("call_1");
  assert.deepEqual(await helper(spool, input(closed)), { ok: false, result: "stale" });
  const unread = pi.ask(ONE, "call_2");
  writeAnswer(spool, unread);
  pi.end("call_2");
  assert.deepEqual(readJson(file(spool, unread, "receipt")), refused(unread, "not_found"));
  assert.deepEqual(pi.events, []);
});

test("new questions with the same call ID never get an answer to the old ones, also with no record of their own", async (t) => {
  const spool = scratch(t);
  const pi = piWith(t, spool);
  const turned = [{ ...ONE[0], options: [...ONE[0].options].reverse() }];
  const tooLong = [{ ...turned[0], header: "h".repeat(129) }];
  for (const [callId, next] of [["call_1", turned], ["call_2", tooLong]]) {
    const rec = pi.ask(ONE, callId);
    writeAnswer(spool, rec);
    pi.ask(next, callId);
    assert.deepEqual(await receiptOf(spool, rec), refused(rec, "not_found"));
  }
  await sleep(600);
  assert.deepEqual(pi.events, []);
});

test("a receipt before the claim gives replayed, and no event", async (t) => {
  const spool = scratch(t);
  const pi = piWith(t, spool);
  const rec = pi.ask(ONE, "call_1");
  fs.writeFileSync(file(spool, rec, "receipt"), JSON.stringify({ ...RECEIPT, id: rec.id, session: SID, terminal: "t1" }), { mode: 0o600 });
  assert.deepEqual(await helper(spool, input(rec)), { ok: false, result: "replayed" });
  writeAnswer(spool, rec);
  await sleep(600);
  assert.deepEqual(pi.events, []);
});

test("two helpers at once give one claim and one replayed", async (t) => {
  const spool = scratch(t);
  const pi = piWith(t, spool);
  const rec = pi.ask(ONE, "call_1");
  const replies = await Promise.all([helper(spool, input(rec)), helper(spool, input(rec))]);
  assert.deepEqual(replies.sort((a, b) => a.result.localeCompare(b.result)),
    [{ ok: true, result: "accepted", confirmed: true }, { ok: false, result: "replayed" }]);
  assert.equal(pi.events.length, 1);
});

test("ESC, BEL and a C1 character in typed text are refused by the helper and the publisher", async (t) => {
  const spool = scratch(t);
  const pi = piWith(t, spool);
  for (const [i, text] of ["a\x1b]0;title\x1b\\b", "a\x07b", "a\u009bb"].entries()) {
    const rec = pi.ask(ONE, `call_${i}`);
    const answers = [{ question_index: 0, selected: [], custom_text: text }];
    assert.deepEqual(await helper(spool, input(rec, answers)), { ok: false, result: "invalid" });
    assert.equal(fs.existsSync(file(spool, rec, "answer")), false);
    writeAnswer(spool, rec, { answers });
    assert.deepEqual(await receiptOf(spool, rec), refused(rec, "invalid_payload"));
  }
  assert.deepEqual(pi.events, []);
});

test("the publisher refuses an answer file that is a symlink or has mode 0644", async (t) => {
  const spool = scratch(t);
  const pi = piWith(t, spool);
  const linked = pi.ask(ONE, "call_1");
  const target = path.join(scratch(t), "answer.json");
  fs.writeFileSync(target, JSON.stringify({ ...ANSWER, id: linked.id, session: SID, terminal: "t1" }), { mode: 0o600 });
  fs.symlinkSync(target, file(spool, linked, "answer"));
  assert.deepEqual(await receiptOf(spool, linked), refused(linked, "invalid_payload"));
  const open = pi.ask(ONE, "call_2");
  writeAnswer(spool, open, {}, 0o644);
  assert.deepEqual(await receiptOf(spool, open), refused(open, "invalid_payload"));
  assert.deepEqual(pi.events, []);
});
