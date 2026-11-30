// node --test mods-local/walkr/ (sessions.test.js loads this file)
// A click on the Walkr rail button with a count mark: which waiting session opens, and when.
import { test } from "node:test";
import assert from "node:assert/strict";
import { listOf, oldestWaiting, openPlan, readMachines } from "../sessions.js";

const row = (id, created, machine = null, status = "open") => ({ id, created, updated: null, status, title: id, repo: null, machine });
const A = "20260101T000000Z-aaaaaaaaaaaa";
const B = "20260102T000000Z-bbbbbbbbbbbb";
const C = "20260103T000000Z-cccccccccccc";
const D = "20251201T000000Z-dddddddddddd";

test("the oldest waiting session is the one of this computer with the oldest time, in any list order", () => {
  // The panel lists the newest first; the order of the rows does not decide.
  assert.equal(oldestWaiting([row(C, 3000), row(B, 2000), row(A, 1000)]).id, A);
  assert.equal(oldestWaiting([row(A, 1000), row(C, 3000), row(B, 2000)]).id, A);
  // Of two with the same time, the smaller ID is older, as the list shows it.
  assert.equal(oldestWaiting([row(B, 1000), row(A, 1000)]).id, A);
  // A row with no time counts as the oldest: the list shows it last.
  assert.equal(oldestWaiting([row(C, 3000), row(B, null), row(A, 1000)]).id, B);
});

test("a waiting session of another machine is never chosen: the oldest one that can open is", () => {
  assert.equal(oldestWaiting([row(C, 3000), row(B, 2000), row(D, 10, "vps")]).id, B);
  assert.equal(oldestWaiting([row(D, 10, "vps")]), null);
  // A saved session, a bad ID or no row is no candidate.
  assert.equal(oldestWaiting([row(A, 1, null, "submitted"), row("bad", 1), null]), null);
  assert.equal(oldestWaiting([]), null);
  assert.equal(oldestWaiting(undefined), null);
});

test("a request waits for the first good read and for a page lookup that runs, then opens the oldest", () => {
  const waiting = [row(C, 3000), row(B, 2000), row(D, 10, "vps")];
  assert.deepEqual(openPlan({ state: "loading", waiting: [], opening: null }), { wait: true });
  assert.deepEqual(openPlan({ state: "failed", waiting: [], opening: null }), { wait: true });
  assert.deepEqual(openPlan({ state: "ok", waiting, opening: { id: C } }), { wait: true });
  assert.equal(openPlan({ state: "ok", waiting, opening: null }).target.id, B);
});

test("a read with nothing to open gives no target: the panel only shows", () => {
  for (const state of ["absent", "refused", "no-python", "no-reader", "unsupported"]) {
    assert.deepEqual(openPlan({ state, waiting: [], opening: null }), { target: null }, state);
  }
  assert.deepEqual(openPlan({ state: "ok", waiting: [row(D, 10, "vps")], opening: null }), { target: null });
  assert.deepEqual(openPlan({ state: "ok", waiting: [], opening: null }), { target: null });
});

test("a failed read of this computer after a good one gives no target, also when another machine reads well", async () => {
  const good = { state: "ok", count: 2, waiting: [row(B, 2000), row(A, 1000)], history: [], limited: false, oldest: row(A, 1000) };
  const prior = new Map();
  const first = await readMachines({ names: [null], readMachine: () => good, prior });
  assert.equal(openPlan({ ...first, opening: null }).target.id, A);
  // The whole read failed: the view keeps the rows of the good one (failed), and opens none of them.
  assert.deepEqual(openPlan({ ...first, failed: true, opening: null }), { target: null });
  // This computer fails, another machine reads well: the rows of this computer are those of the good read.
  const remote = { state: "ok", count: 1, waiting: [row(C, 3000)], history: [], limited: false };
  const mixed = await readMachines({ names: [null, "vps"], readMachine: (machine) => (machine === null ? { state: "failed" } : remote), prior });
  assert.equal(mixed.state, "ok");
  assert.ok(mixed.waiting.some((item) => item.id === A), "the old rows stay on the screen");
  assert.deepEqual(openPlan({ ...mixed, opening: null }), { target: null });
});

test("a cut scan gives no target, and an oldest that its complete list disproves fails the read", () => {
  // A reader answer of this computer (readerReply): its rows have no machine.
  const bare = (id, created) => { const { machine: _, ...item } = row(id, created); return item; };
  const answer = (fields) => ({ reply: { state: "ok", count: 2, waiting: [bare(B, 2000), bare(A, 1000)], history: [], limited: false, oldest: bare(A, 1000), ...fields } });
  assert.equal(openPlan({ ...listOf(answer({})), opening: null }).target.id, A);
  // The folder held more entries than the reader read: the oldest session may be one it did not read.
  assert.deepEqual(openPlan({ ...listOf(answer({ limited: true })), opening: null }), { target: null });
  const { oldest: _, ...older } = answer({ limited: true }).reply;
  assert.deepEqual(openPlan({ ...listOf({ reply: older }), opening: null }), { target: null }, "also from a reader from before the field");
  // Every waiting row is listed and A is the oldest of them: B, or no oldest, is a wrong answer.
  assert.equal(listOf(answer({ oldest: bare(B, 2000) })).state, "failed");
  assert.equal(listOf(answer({ oldest: null })).state, "failed");
  // More waiting sessions than listed: the list cannot disprove an oldest past it.
  assert.equal(listOf(answer({ count: 3, oldest: bare(C, 500) })).state, "ok");
});
