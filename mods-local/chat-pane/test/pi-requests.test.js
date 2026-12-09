// node --test mods-local/chat-pane/test/pi-requests.test.js
// The Pi question publisher (pi-requests.js) and the read of its records by the bridge (requests_read.py,
// requests.mjs): write scope, control characters, wrong target, dead publisher.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TranscriptParser } from "../../_lib/transcript.js";
import publishPiRequests from "../pi-requests.js";
import { RequestTracker, sanitizeSpoolRecord } from "../bridge/requests.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const READER = path.join(HERE, "../bridge/requests_read.py");
const RECORD = JSON.parse(fs.readFileSync(path.join(HERE, "../../../docs/fixtures/chat-requests/question-record-pi.json"), "utf8"));
const SID = "019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b";
const CALL = "call_abc123|fc_def456";
const QUESTIONS = [{ question: "Which option?", header: "Choice", multiSelect: false,
  options: [{ label: "A", description: "First", hasPreview: false }, { label: "B", description: "Second", hasPreview: false }] }];

function scratch(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-requests-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A Pi with the publisher loaded in terminal t1, its session started.
function piWith(t, env) {
  const hooks = new Map();
  const bus = new Map();
  const pi = { on: (name, fn) => hooks.set(name, fn), events: { on: (name, fn) => bus.set(name, fn) } };
  publishPiRequests(pi, { env: { HC_TERMINAL_ID: "t1", ...env }, platform: "linux" });
  hooks.get("session_start")({}, { mode: "tui", sessionManager: { getSessionId: () => SID } });
  t.after(() => hooks.get("session_shutdown")({}));
  return { ask: (questions, toolCallId = CALL) => bus.get("rpiv:ask-user:prompt")({ toolCallId, questions }),
    end: (toolCallId = CALL) => bus.get("rpiv:ask-user:blocked")({ active: false, toolCallId }) };
}

// The files (no folders) at any depth of `dir`.
const filesUnder = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => !fs.lstatSync(path.join(dir, f)).isDirectory());
const records = (spool) => fs.readdirSync(spool).filter((n) => /^req_[0-9a-f]{32}\.json$/.test(n))
  .map((n) => JSON.parse(fs.readFileSync(path.join(spool, n), "utf8")));

test("the publisher writes one record inside its own spool only, and none to an unsafe spool", (t) => {
  const home = scratch(t);
  const pi = piWith(t, { HOME: home });
  pi.ask(QUESTIONS);
  const spool = path.join(home, ".local/state/herdr-app/chat-requests");
  const recs = records(spool);
  assert.equal(recs.length, 1);
  const [rec] = recs;
  assert.equal(rec.status, "pending");
  assert.equal(rec.tool_call_id, CALL);
  assert.equal(fs.statSync(spool).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(spool, `${rec.id}.json`)).mode & 0o777, 0o600);
  // No file outside the spool.
  assert.deepEqual(filesUnder(home).filter((f) => !f.startsWith(".local/state/herdr-app/chat-requests/")), []);
  pi.end();
  assert.equal(records(spool)[0].status, "closed");
  // The spool gets mode 0755 after the record of call_2: the close leaves that record unchanged.
  pi.ask(QUESTIONS, "call_2");
  const second = () => records(spool).find((r) => r.tool_call_id === "call_2");
  const before = second();
  assert.equal(before.status, "pending");
  fs.chmodSync(spool, 0o755);
  pi.end("call_2");
  assert.deepEqual(second(), before);

  const base = scratch(t);
  const target = path.join(base, "target");
  fs.mkdirSync(target, { mode: 0o700 });
  fs.symlinkSync(target, path.join(base, "link"));
  const open = path.join(base, "open");
  fs.mkdirSync(open);
  fs.chmodSync(open, 0o755);
  const linkedHome = path.join(base, "home");
  fs.mkdirSync(linkedHome);
  fs.symlinkSync(target, path.join(linkedHome, ".local"));
  for (const env of [{ HERDR_CHAT_REQUESTS_DIR: path.join(base, "link") }, { HERDR_CHAT_REQUESTS_DIR: open }, { HOME: linkedHome }]) {
    piWith(t, env).ask(QUESTIONS);
  }
  assert.deepEqual(filesUnder(target), []);
  assert.deepEqual(filesUnder(open), []);
});

test("the publisher writes no record for a question text with a control character", (t) => {
  const spool = scratch(t);
  const pi = piWith(t, { HERDR_CHAT_REQUESTS_DIR: spool });
  const opt = QUESTIONS[0].options;
  // A blank optional text with a control character is refused too, not made null.
  const bad = ["\x1b]0;title\x07", "a\x07b", "a\u009bb", "a\rb", "a\x7fb", "a\ud800b", "\r", "\x0b\x0c"];
  for (const text of bad) {
    for (const q of [{ ...QUESTIONS[0], question: text }, { ...QUESTIONS[0], header: text },
      { ...QUESTIONS[0], options: [{ ...opt[0], label: text }, opt[1]] }, { ...QUESTIONS[0], options: [{ ...opt[0], description: text }, opt[1]] }]) {
      pi.ask([q]);
    }
  }
  pi.ask(QUESTIONS, "call\x1b[2J");
  assert.deepEqual(records(spool), []);
  pi.ask([{ ...QUESTIONS[0], question: "Line one\nline two\twith a tab?" }]);
  assert.equal(records(spool).length, 1);
});

const reader = (spool, terminal, session) => {
  const sentAtMs = performance.now();
  const res = spawnSync("python3", ["-I", READER, terminal, session, "question"], {
    encoding: "utf8", env: { PATH: process.env.PATH, HOME: spool, HERDR_CHAT_REQUESTS_DIR: spool },
  });
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  return { ok: true, nowMs: data.now_ms, sentAtMs, replyAtMs: performance.now(), records: data.records.map((r) => sanitizeSpoolRecord(r, terminal, session)).filter(Boolean) };
};

// The request lines of one stream read of terminal t1 blocked on the question of CALL, with this spool.
function linesOf(spool, status = { state: "blocked", kind: "question" }, turns = [{ id: 1, items: [{ kind: "tool", status: "running",
  itemKey: `tool:${CALL}`, id: CALL, tool: "ask_user_question", question: { state: "pending", questions: QUESTIONS } }] }],
tracker = new RequestTracker(), lines = []) {
  tracker.sync({
    terminal: { address: "t1", turn: 1, created_ms: 1 }, session: { verified: true, id: SID, live: true }, status,
    turns, thread: { question: (key) => (key === `tool:${CALL}` ? { open: true, answered: null } : null) },
    canKeys: false, spool, output: { write: (type, fields) => lines.push({ type, ...fields }) },
  });
  return lines;
}

function writeRec(spool, id, extra) {
  const now = Date.now();
  const rec = { ...RECORD, id, session: SID, terminal: "t1", tool_call_id: CALL,
    created_at: new Date(now).toISOString(), expires_at: new Date(now + 20_000).toISOString(), ...extra };
  fs.writeFileSync(path.join(spool, `${id}.json`), `${JSON.stringify(rec)}\n`, { mode: 0o600 });
}

test("a record of another terminal, session or tool call gives no request line of its record", (t) => {
  const spool = scratch(t);
  const ids = ["req_11111111111111111111111111111111", "req_22222222222222222222222222222222", "req_33333333333333333333333333333333"];
  writeRec(spool, ids[0], { terminal: "t9" });
  writeRec(spool, ids[1], { session: "c0a1f6d2-52b7-4e0f-9c3d-5f6e7a8b9c02" });
  const wrongCall = linesOf(reader(spool, "t1", SID));
  writeRec(spool, ids[2], { tool_call_id: "call_other|fc_other" });
  for (const lines of [wrongCall, linesOf(reader(spool, "t1", SID))]) {
    assert.equal(lines.some((l) => ids.includes(l.id)), false);
  }

  const mine = "req_44444444444444444444444444444444";
  writeRec(spool, mine, {});
  const [line] = linesOf(reader(spool, "t1", SID));
  assert.equal(line.id, mine);
  assert.equal(line.item, `tool:${CALL}`);
  assert.equal(line.method, "terminal");
  assert.equal(linesOf(reader(spool, "t1", SID), { state: "working", kind: null }).some((l) => l.id === mine), false);

  // A newer record of another call, then an invalid newer record of this call, hide no valid older record.
  const later = new Date(Date.now() + 1_000).toISOString();
  writeRec(spool, "req_66666666666666666666666666666666", { tool_call_id: "call_newer|fc_newer", created_at: later });
  assert.equal(linesOf(reader(spool, "t1", SID))[0].id, mine);
  writeRec(spool, "req_77777777777777777777777777777777", { created_at: later, questions: [{ ...RECORD.questions[0], header: "\x1b[2J" }] });
  assert.equal(linesOf(reader(spool, "t1", SID))[0].id, mine);

  // A Pi call with no record, its raw header over the bound of a record (the parser trims it): no question text.
  const parser = new TranscriptParser();
  parser.pushLines([{ type: "session", version: 3, id: SID, timestamp: "2026-12-07T09:00:00.000Z" },
    { type: "message", id: "m1", timestamp: "2026-12-07T09:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "Ask" }] } },
    { type: "message", id: "m2", timestamp: "2026-12-07T09:00:02.000Z", message: { role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id: CALL, name: "ask_user_question", arguments: { questions: [{ ...QUESTIONS[0], header: " ".repeat(129) }] } }] } },
  ].map((l) => JSON.stringify(l)));
  const [callLine] = linesOf({ ok: true, records: [], nowMs: Date.now() }, undefined, parser.turns);
  assert.equal(callLine.status, "pending");
  assert.deepEqual(callLine.questions, []);
});

test("an expired record of a dead publisher is never pending", (t) => {
  const spool = scratch(t);
  const id = "req_55555555555555555555555555555555";
  const now = Date.now();
  writeRec(spool, id, { created_at: new Date(now - 30_000).toISOString(), expires_at: new Date(now - 10_000).toISOString() });
  const read = reader(spool, "t1", SID);
  assert.deepEqual(read.records, []);
  const raw = JSON.parse(fs.readFileSync(path.join(spool, `${id}.json`), "utf8"));
  const lines = linesOf({ ...read, records: [sanitizeSpoolRecord(raw, "t1", SID)] });
  assert.equal(lines.some((l) => l.id === id), false);
});

// One stream of t1 blocked on the question of CALL: read() syncs one spool read, status() reports a status
// with no read, and each gives the lines written since the last of them, also by a lease that passed (take()).
function streamOf() {
  const tracker = new RequestTracker();
  const lines = [];
  const output = { write: (type, fields) => lines.push({ type, ...fields }) };
  return {
    read: (spool) => { linesOf(spool, undefined, undefined, tracker, lines); return lines.splice(0); },
    status: (status) => { tracker.noteStatus({ address: "t1", turn: 1 }, status, { verified: true, id: SID, live: true }, output); return lines.splice(0); },
    take: () => lines.splice(0),
  };
}
const HOST = Date.parse("2026-12-07T09:00:00.000Z");
const HELD = "req_88888888888888888888888888888888";
// A good spool read at host time HOST + `at`, of the record HELD with a lease of 20 s from then.
const goodRead = (at, extra = {}) => ({ ok: true, nowMs: HOST + at, sentAtMs: performance.now(), replyAtMs: performance.now(), records: [sanitizeSpoolRecord({
  ...RECORD, id: HELD, session: SID, terminal: "t1", tool_call_id: CALL, created_at: new Date(HOST).toISOString(),
  expires_at: new Date(HOST + at + 20_000).toISOString(), ...extra }, "t1", SID)].filter(Boolean) });
const opened = (lines) => lines.some((l) => l.type === "request.open" && l.id === HELD);
const closed = (lines) => lines.some((l) => l.type === "request.closed" && l.id === HELD && l.reason === "state_changed");

test("a failed spool read keeps the open line of a pending record, and the next good read writes nothing", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = streamOf();
  assert.ok(opened(s.read(goodRead(0))));
  assert.deepEqual(s.read({ ok: false, state: "unknown" }), []);
  assert.deepEqual(s.read(goodRead(1_000)), []);
});

test("a closed record in a good read ends its line at once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = streamOf();
  assert.ok(opened(s.read(goodRead(0))));
  assert.ok(closed(s.read(goodRead(1_000, { status: "closed" }))));
});

test("a status change away from the blocked question ends a record line before the next read", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = streamOf();
  assert.ok(opened(s.read(goodRead(0))));
  assert.ok(closed(s.status({ state: "working", kind: null })));
});

test("a good read that comes after the lease of its record opens no line of the record", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = streamOf();
  // The host saw 20 s of lease, but its read started 21 s before the sync.
  assert.equal(opened(s.read({ ...goodRead(0), sentAtMs: performance.now() - 21_000 })), false);
});

test("a record line ends at its last lease while the session reads fail, and a renewal moves the lease", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = streamOf();
  assert.ok(opened(s.read(goodRead(0))));
  t.mock.timers.tick(10_000);
  assert.deepEqual(s.read(goodRead(10_000)), []);
  // The session reads fail from now on: the stream syncs nothing. The first lease (20 s) passes; the
  // renewed lease (30 s) has not.
  t.mock.timers.tick(19_000);
  assert.deepEqual(s.take(), []);
  t.mock.timers.tick(1_000);
  assert.ok(closed(s.take()));
});
