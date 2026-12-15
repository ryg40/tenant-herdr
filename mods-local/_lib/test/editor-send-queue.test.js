// node --test mods-local/_lib/test/editor-send-queue.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { empty, enqueue, next, observe, refused, remove, sending, sent } from "../editor/send-queue.js";

const item = (id, text = id) => ({ id, mode: "queue", text });
const target = { address: "t1", app: "pi", status: "idle", turn: 4 };

test("refusing excess items or UTF-8 bytes keeps every earlier message intact", () => {
  const text = "𐍈".repeat(25_000);
  let q = enqueue(empty("space"), item("first", text));
  assert.equal(q.items[0].text, text);
  const tooLong = enqueue(q, item("too-long", text + "x"));
  assert.ok(tooLong.notice);
  assert.deepEqual(tooLong.items, q.items);
  for (let i = 1; i < 200; i++) q = enqueue(q, item(String(i)));
  const full = enqueue(q, item("too-many"));
  assert.ok(full.notice);
  assert.equal(full.items.length, 200);
  assert.deepEqual(full.items, q.items);
});

test("a new session in the same terminal still needs a turn above the last receipt", () => {
  const first = { ...target, created: 1, record: "one", turn: 5 };
  const second = { ...first, record: "two" };
  let q = observe(enqueue(empty("space"), item("a")), first);
  q = sent(sending(q, "a", first.address), "a", 5);
  q = enqueue(observe(q, second), item("b"));
  assert.ok(next(q, second).wait);
  assert.equal(next(q, { ...second, turn: 6 }).send.id, "b");
});

test("a repeated outcome cannot change an earlier receipt or release the next send", () => {
  let q = observe(enqueue(enqueue(empty("space"), item("a")), item("b")), target);
  q = sending(q, next(q, target).send.id, target.address);
  assert.ok(next(q, target).wait);
  q = sent(q, "a", 7);
  q = sent(q, "a", 2);
  q = refused(q, "a", "late failure");
  assert.equal(q.items[0].state, "sent");
  q = remove(q, "a");
  for (const turn of [4, 7, null, undefined, "8"]) assert.ok(next(q, { ...target, turn }).wait);
  assert.ok(next(q, { ...target, address: "t2", turn: 10 }).wait);
  assert.equal(next(q, { ...target, turn: 8 }).send.id, "b");
});
