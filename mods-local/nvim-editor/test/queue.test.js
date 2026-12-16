// node --test mods-local/nvim-editor/test/queue.test.js
// Real scratch outbox; only the terminal list, localStorage and hc are stand-ins.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execFile } from "node:child_process";
import { createQueue, filesIn } from "../queue.js";

const terminal = (status = "idle", app = "pi", extra = {}) => ({
  address: "t1", state: "live", turn: 3, status, report: { state: status, app },
  labels: { "herdr.space": "a", "skill.role": "coordinator" }, ...extra,
});
const receipt = (turn = 3, started = true) => ({ code: 0, stdout: JSON.stringify({ status: "idle", turn, started }) });
const request = (id, fields = {}) => ({ v: 1, id, text: id, mode: "queue", marks: ["m1"], ...fields });

function setup(t) {
  const outbox = fs.mkdtempSync(join(tmpdir(), "editor-outbox-"));
  t.after(() => fs.rmSync(outbox, { recursive: true, force: true }));
  const entries = [{ key: "key-a", space: "a", outbox }];
  const calls = [];
  const store = new Map();
  const storage = {
    map: store,
    getItem(key) { return this.map.get(key) ?? null; },
    setItem(key, value) { this.map.set(key, value); },
    flush: async () => {},
  };
  const host = {
    storage, onChange() {}, terminals: () => [terminal()],
    readTextFile: (path) => fs.promises.readFile(path, "utf8"),
    hc: async (args) => { calls.push(args); return receipt(); },
  };
  const write = (name, body) => {
    const path = join(outbox, name);
    fs.writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
    return path;
  };
  let n = 0;
  const add = (id, fields) => write(`key-a--100-${++n}.json`, request(id, fields));
  return { host, storage, store, calls, entries, outbox, add, write, queue: createQueue(host) };
}

test("only complete requests for this space go in, in file order and once per ID", async (t) => {
  const { host, entries, outbox, write, queue, calls } = setup(t);
  const other = write("key-a--other--2-1.json", request("other"));
  const temp = write(".tmp-key-a--1-1.json", request("temp"));
  const bad = ["{", request("wrong", { v: 2 }), request("unknown", { mode: "other" }),
    request("bad", { marks: 1 }), request(""), request("big", { text: "é".repeat(50_001) })];
  bad.forEach((body, i) => write(`key-a--1-${i}.json`, body));
  write("key-a--3-10.json", request("second"));
  const first = write("key-a--3-2.json", request("first"));
  write("key-a--4-1.json", request("first"));
  await queue.tick(entries);
  assert.deepEqual(calls.map((a) => a.at(-1)), ["first"]);
  assert.ok(queue.items("key-a").reason);
  assert.ok(fs.existsSync(other) && fs.existsSync(temp));
  assert.ok(!fs.existsSync(first));
  for (const [i, body] of bad.entries()) {
    const name = `key-a--1-${i}.json`;
    assert.ok(!fs.existsSync(join(outbox, name)));
    assert.equal(fs.readFileSync(join(outbox, "bad", name), "utf8"), typeof body === "string" ? body : JSON.stringify(body));
  }
  const loaded = createQueue(host);
  assert.deepEqual(loaded.keys(), [{ key: "key-a", space: "a" }]);
  write("key-a--5-1.json", request("first"));
  host.terminals = () => [terminal("done", "pi", { turn: 4 })];
  await loaded.tick(entries);
  await loaded.tick(entries);
  assert.deepEqual(calls.map((a) => a.at(-1)), ["first", "second"]);
  assert.deepEqual(loaded.keys(), []);
});

test("an old outbox file cannot replay a sent message before or after its preview expires", async (t) => {
  const { entries, queue, calls, add, outbox } = setup(t);
  const fields = { mode: "now", text: "long message ".repeat(12) };
  add("old", fields);
  await queue.tick(entries);
  assert.deepEqual(calls.map((a) => a.at(-1)), [fields.text]);
  const replay = async () => {
    const before = calls.slice();
    const path = add("old", fields);
    await queue.tick(entries);
    assert.deepEqual(calls, before);
    assert.ok(!fs.existsSync(path));
    assert.ok(!fs.existsSync(join(outbox, "bad", basename(path))));
  };
  assert.ok(queue.items("key-a").some((row) => row.id === "old"));
  await replay();
  for (let i = 0; i < 20; i++) {
    add(String(i), { mode: "now" });
    await queue.tick(entries);
  }
  assert.ok(!queue.items("key-a").some((row) => row.id === "old"));
  await replay();
});

test("no send without a live, local, unblocked coordinator and a valid delivery condition", async (t) => {
  for (const target of [null, terminal("blocked"), terminal("idle", "agy"), terminal("done", "antigravity"),
    terminal("idle", "pi", { program: { key: "antigravity" } }), terminal("idle", "claude-code"),
    terminal("idle", "pi", { state: "exited" }), terminal("idle", "pi", { address: "elsewhere/t1" }),
    terminal("idle", "pi", { foreground: { argv: ["bash"] } }),
    terminal("idle", "pi", { records: { "desktop-chat": { title: "session", app: "claude-code" } } }),
    terminal("idle", "pi", { report: null, program: { key: "pi" } })]) {
    const { host, entries, queue, calls, add } = setup(t);
    add("queued");
    host.terminals = () => target ? [target] : [];
    await queue.tick(entries);
    add("now", { mode: "now" });
    await queue.tick(entries);
    const rows = queue.items("key-a");
    assert.equal(rows.find((i) => i.id === "now").state, "refused");
    const row = rows.find((i) => i.id === "queued");
    assert.equal(row.state, "pending");
    assert.ok(row.reason);
    assert.deepEqual(calls, []);
  }
});

test("queued sends use the receipt turn, not the pre-send snapshot or a seen/unseen change", async (t) => {
  const { host, entries, queue, calls, add } = setup(t);
  add("first");
  add("second");
  host.hc = async (args) => { calls.push(args); return receipt(9); };
  await queue.tick(entries);
  queue.remove("key-a", "first");
  const loaded = createQueue(host);
  for (const [status, turn] of [["done", 4], ["idle", 9], ["working", 10], ["blocked", 10]]) {
    host.terminals = () => [terminal(status, "pi", { turn })];
    await loaded.tick(entries);
    assert.deepEqual(calls.map((a) => a.at(-1)), ["first"]);
  }
  host.terminals = () => [terminal("done", "pi", { turn: 10 })];
  await loaded.tick(entries);
  assert.deepEqual(calls.map((a) => a.at(-1)), ["first", "second"]);
});

test("a handoff pauses across reload and only Resume accepts the new address and its counter", async (t) => {
  const { host, entries, queue, calls, add } = setup(t);
  add("first");
  add("second");
  await queue.tick(entries);
  host.terminals = () => [];
  await queue.tick(entries);
  host.terminals = () => [terminal("idle", "pi", { address: "t2", turn: 80 })];
  await queue.tick(entries);
  const loaded = createQueue(host);
  await loaded.tick(entries);
  assert.ok(loaded.items("key-a").paused);
  const second = loaded.items("key-a").find((i) => i.id === "second");
  assert.equal(second.state, "pending");
  assert.ok(second.reason);
  add("now", { mode: "now" });
  await loaded.tick(entries);
  assert.equal(loaded.items("key-a").find((i) => i.id === "now").state, "pending");
  assert.deepEqual(calls.map((a) => a.at(-2)), ["t1"]);
  host.terminals = () => [terminal("idle", "pi", { address: "t2", turn: 0 })];
  loaded.resume("key-a");
  await loaded.tick(entries);
  assert.deepEqual(calls.map((a) => a.slice(-2)), [["t1", "first"], ["t2", "now"]]);
  host.terminals = () => [terminal("done", "pi", { address: "t2", turn: 4 })];
  await loaded.tick(entries);
  assert.deepEqual(calls.at(-1).slice(-2), ["t2", "second"]);

  // With only receipts left, Send now follows the new coordinator without Resume.
  host.terminals = () => [terminal("idle", "pi", { address: "t3", turn: 0 })];
  add("new", { mode: "now" });
  await loaded.tick(entries);
  assert.deepEqual(calls.at(-1).slice(-2), ["t3", "new"]);

  // A manual pause survives both the next handoff and Clear.
  add("waiting");
  await loaded.tick(entries);
  loaded.pause("key-a");
  host.terminals = () => [terminal("idle", "pi", { address: "t4" })];
  await loaded.tick(entries);
  loaded.clear("key-a");
  await loaded.tick(entries);
  assert.ok(loaded.items("key-a").paused);
  add("held", { mode: "now" });
  await loaded.tick(entries);
  assert.deepEqual(calls.at(-1).slice(-2), ["t3", "new"]);
  loaded.resume("key-a");
  await loaded.tick(entries);
  assert.deepEqual(calls.at(-1).slice(-2), ["t4", "held"]);
});

test("queue off during a send holds pending items but still accepts Send now", async (t) => {
  const { host, entries, queue, calls, add, storage } = setup(t);
  add("wait");
  host.terminals = () => [terminal("working")];
  await queue.tick(entries);
  host.terminals = () => [terminal()];
  storage.flush = async () => { host.queueEnabled = () => false; };
  await queue.tick(entries);
  await queue.tick(entries);
  assert.deepEqual(calls, []);
  add("immediate", { mode: "now" });
  await queue.tick(entries);
  assert.deepEqual(calls.map((a) => a.at(-1)), ["immediate"]);
  assert.equal(queue.items("key-a")[0].state, "pending");
  storage.flush = async () => {};
  host.queueEnabled = () => true;
  host.terminals = () => [terminal("done", "pi", { turn: 4 })];
  await queue.tick(entries);
  assert.deepEqual(calls.map((a) => a.at(-1)), ["immediate", "wait"]);
});

test("an address change during the disk write stops even the first send", async (t) => {
  const { host, entries, queue, calls, add, storage } = setup(t);
  add("first");
  host.terminals = () => [terminal("working")];
  await queue.tick(entries);
  host.terminals = () => [terminal()];
  storage.flush = async () => { host.terminals = () => [terminal("idle", "pi", { address: "t8" })]; };
  await queue.tick(entries);
  assert.ok(queue.items("key-a").paused);
  assert.equal(queue.items("key-a")[0].state, "pending");
  assert.deepEqual(calls, []);
});

test("a Pi session first seen during the send flush cannot hand a retry to another session without Resume", async (t) => {
  const { host, entries, queue, calls, add, storage } = setup(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  host.terminals = () => [terminal("working")];
  add("queued");
  await queue.tick(entries);

  let session;
  host.terminals = () => [terminal("idle", "pi", {
    records: session ? { "desktop-chat": { app: "pi", title: session } } : {},
  })];
  storage.flush = async () => { session ??= "A"; };
  host.hc = async (args) => {
    calls.push(args[args.indexOf("--if-record") + 1]);
    if (session === "B") return receipt();
    session = "B";
    return { code: 10 };
  };
  await queue.tick(entries);
  await queue.tick(entries);
  now += 10_000;
  await queue.tick(entries);
  assert.deepEqual(calls, ["desktop-chat=A"]);
  const rows = queue.items("key-a");
  assert.ok(rows.paused);
  assert.equal(rows.find((row) => row.id === "queued").state, "pending");
  queue.resume("key-a");
  await queue.tick(entries);
  assert.deepEqual(calls, ["desktop-chat=A", "desktop-chat=B"]);
});

test("two simultaneous ticks, a hotkey and Remove cannot duplicate an in-flight send", async (t) => {
  const { queue, calls, entries, add, host } = setup(t);
  add("reply");
  const sent = Promise.withResolvers();
  const reply = Promise.withResolvers();
  host.hc = (args) => { calls.push(args); sent.resolve(); return reply.promise; };
  const a = queue.tick(entries);
  const b = queue.tick(entries);
  await sent.promise;
  queue.remove("key-a", "reply");
  queue.clear("key-a");
  add("hotkey", { mode: "now" });
  const hotkey = queue.tick(entries);
  assert.deepEqual(calls.map((a) => a.at(-1)), ["reply"]);
  reply.resolve(receipt());
  await Promise.all([a, b, hotkey]);
  await queue.tick(entries);
  assert.deepEqual(calls.map((a) => a.at(-1)), ["reply", "hotkey"]);
  assert.equal(queue.items("key-a")[0].state, "sent");
});

test("a restart before a receipt stops the queue until explicit Retry or Remove", async (t) => {
  const { queue, calls, entries, add, host, storage, store } = setup(t);
  add("first", { mode: "now" });
  add("later");
  let disk;
  storage.flush = async () => { disk = store.get("queue"); };
  let crash;
  host.hc = async (args) => { calls.push(args); crash = disk; return receipt(); };
  await queue.tick(entries);
  for (const action of ["retry", "remove"]) {
    store.set("queue", crash);
    const loaded = createQueue(host);
    await loaded.tick(entries);
    loaded.resume("key-a");
    await loaded.tick(entries);
    assert.equal(loaded.items("key-a")[0].state, "unconfirmed");
    add("other", { mode: "now" });
    await loaded.tick(entries);
    assert.equal(loaded.items("key-a").find((row) => row.id === "other").state, "pending");
    assert.deepEqual(calls.map((a) => a.at(-1)), ["first"]);
    loaded.remove("key-a", "other");
    loaded[action]("key-a", "first");
    host.hc = async (args) => { calls.push(args); return receipt(); };
    await loaded.tick(entries);
    assert.equal(calls.pop().at(-1), action === "retry" ? "first" : "later");
  }
});

test("a send needs the queue owner's store to journal the request", async (t) => {
  const { host, entries, queue, storage, store, add, calls } = setup(t);
  host.terminals = () => [terminal("working")];
  add("waiting");
  await queue.tick(entries);
  const other = new Map();
  const ownWrites = t.mock.method(store, "set");
  const otherWrites = t.mock.method(other, "set");
  storage.map = other;
  host.terminals = () => [terminal()];
  await queue.tick(entries);
  assert.deepEqual(calls, []);
  assert.equal(ownWrites.mock.callCount(), 0);
  assert.equal(otherWrites.mock.callCount(), 0);
  storage.map = store;
  await queue.tick(entries);
  await queue.tick(entries);
  assert.deepEqual(calls.map((a) => a.at(-1)), ["waiting"]);
});

test("a failed import flush keeps the original file; a failed send flush types nothing", async (t) => {
  const { host, entries, queue, storage, add, calls } = setup(t);
  const path = add("keep");
  storage.flush = async () => { throw new Error("disk full"); };
  await queue.tick(entries);
  assert.ok(fs.existsSync(path));
  assert.deepEqual(calls, []);
  host.terminals = () => [terminal("working")];
  storage.flush = async () => {};
  const loaded = createQueue(host);
  await loaded.tick(entries);
  assert.ok(!fs.existsSync(path));
  host.terminals = () => [terminal()];
  storage.flush = async () => { throw new Error("disk full"); };
  await loaded.tick(entries);
  assert.deepEqual(calls, []);
  storage.flush = async () => {};
  await loaded.tick(entries);
  assert.deepEqual(calls.map((a) => a.at(-1)), ["keep"]);
});

test("a failed receipt write cannot undo Pause or replay an accepted send", async (t) => {
  const { queue, calls, host, entries, add, storage } = setup(t);
  add("accepted");
  add("later");
  storage.flush = async () => {
    if (calls.length) {
      queue.pause("key-a");
      throw new Error("disk full");
    }
  };
  await queue.tick(entries);
  storage.flush = async () => {};
  host.terminals = () => [terminal("done", "pi", { turn: 4 })];
  await queue.tick(entries);
  assert.ok(queue.items("key-a").paused);
  assert.deepEqual(calls.map((a) => a.at(-1)), ["accepted"]);
});

test("only pre-typing refusals retry automatically; a typed but unconfirmed message stops the space", async (t) => {
  const { host, entries, queue, calls, add } = setup(t);
  add("first");
  add("later");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const replies = [{ code: 10 }, { code: 12 }, receipt(3, false)];
  host.hc = async (args) => { calls.push(args); return replies.shift(); };
  for (const state of ["pending", "pending", "unconfirmed", "unconfirmed"]) {
    await queue.tick(entries);
    const [row] = queue.items("key-a");
    assert.equal(row.state, state);
    now += 10_000;
    assert.ok(row.reason);
  }
  assert.deepEqual(calls.map((a) => a.at(-1)), ["first", "first", "first"]);
});

test("Send now can interrupt working, but uses the current state, app and child record", async (t) => {
  const { host, entries, queue, calls, add } = setup(t);
  host.terminals = () => [terminal("working", "claude-code", {
    records: { "desktop-chat": { app: "claude-code", title: "session-42" } },
  })];
  add("queued");
  add("now", { mode: "now", text: "--option\ntext" });
  await queue.tick(entries);
  await queue.tick(entries);
  assert.deepEqual(calls, [["send", "--json", "--if", "working", "--if-app", "claude-code",
    "--if-record", "desktop-chat=session-42", "--", "t1", "--option\ntext"]]);
  assert.equal(queue.items("key-a").find((row) => row.id === "queued").state, "pending");
});

test("a pause in one space never sends its text to the other coordinator", async (t) => {
  const { host, entries, queue, calls, add, write, outbox } = setup(t);
  entries.push({ space: "b", key: "key-b", outbox });
  host.terminals = () => [terminal(), terminal("done", "pi", {
    address: "t9", labels: { "herdr.space": "b", "skill.role": "coordinator" },
  })];
  await queue.tick(entries);
  queue.pause("key-a");
  add("for a");
  write("key-b--100-1.json", request("for b"));
  await queue.tick(entries);
  assert.deepEqual(calls.map((a) => a.slice(-2)), [["t9", "for b"]]);
  queue.resume("key-a");
  await queue.tick(entries);
  assert.deepEqual(calls.map((a) => a.slice(-2)), [["t9", "for b"], ["t1", "for a"]]);
});

test("when fs cannot read the outbox, the system find lists the same requests, and a failure loses none", async (t) => {
  const { outbox, add, write } = setup(t);
  add("one");
  add("two");
  write("key-b--7-1.json", request("other space"));
  write(".tmp-key-a--1-1.json", request("temp"));
  fs.mkdirSync(join(outbox, "bad"));
  write("bad/key-a--1-1.json", request("bad"));
  const exec = (cmd, args, { cwd }) => new Promise((done) => {
    execFile(cmd, args, { cwd, encoding: "utf8" }, (error, stdout, stderr) => done({ code: error ? error.code ?? 1 : 0, stdout, stderr }));
  });
  const refused = async () => { throw new Error("outside HOME"); };
  const names = (list) => list.map((match) => match[0]);
  assert.deepEqual(names(await filesIn(outbox, exec, refused)), names(await filesIn(outbox, exec)));
  assert.deepEqual(names(await filesIn(outbox, exec)), ["key-b--7-1.json", "key-a--100-1.json", "key-a--100-2.json"]);
  await assert.rejects(filesIn(outbox, async () => ({ code: 1, stdout: "", stderr: "find: unknown primary" }), refused), /outside HOME/);
});
