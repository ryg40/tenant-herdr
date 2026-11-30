// The Walkr page from the status answer of the servr server: only the exact loopback page
// becomes a link, and a server that does not run gives the Start button.
import test from "node:test";
import assert from "node:assert/strict";
import { siteOf, missingProgram, lanOf } from "../site.js";
import { mergeLists, rowKey } from "../sessions.js";

const status = (change = {}) => JSON.stringify({
  state: "running", schema: 2, host: "127.0.0.1", port: 6790, modules: ["artifactr", "walkr"],
  pages: { root: "http://127.0.0.1:6790/", artifactr: "http://127.0.0.1:6790/artifactr", walkr: "http://127.0.0.1:6790/walkr" },
  walkr: { socket: "closed" }, ...change,
});

test("a running server gives its Walkr page as the link", () => {
  assert.deepEqual(siteOf(status()), { state: "running", url: "http://127.0.0.1:6790/walkr", label: "127.0.0.1:6790/walkr", live: false });
  assert.equal(siteOf(status({ walkr: { socket: "open" } })).live, true);
});

test("a stopped server, and a server without the Walkr page, give the Start button", () => {
  assert.equal(siteOf(status({ state: "stopped" })).state, "stopped");
  assert.equal(siteOf(status({ pages: { artifactr: "http://127.0.0.1:6790/artifactr" } })).state, "stopped");
});

test("an address that is not the exact page of the loopback server is no link", () => {
  for (const change of [
    { pages: { walkr: "http://example.org/walkr" } },
    { pages: { walkr: "http://127.0.0.1:6790/walkr?next=http://example.org" } },
    { pages: { walkr: "http://127.0.0.1:6791/walkr" } },
    { pages: { walkr: "https://127.0.0.1:6790/walkr" } },
    { pages: { walkr: 7 } },
    { host: "192.0.2.7", pages: { walkr: "http://192.0.2.7:6790/walkr" } },
    { port: 0 }, { schema: 3 }, { state: "other" },
  ]) assert.equal(siteOf(status(change)).state, "failed", JSON.stringify(change));
  for (const text of ["", "not json", "[]", "x".repeat(5000), null]) assert.equal(siteOf(text).state, "failed");
});

test("only a missing program lets the next place run", () => {
  assert.equal(missingProgram(new Error("cannot run servr: No such file or directory (os error 2)")), true);
  assert.equal(missingProgram(new Error("timed out")), false);
});

test("the lists of the machines become one list, newest first, and a machine that fails is named", () => {
  const row = (id, created, status = "submitted") => ({ id, created, status, title: id, repo: null });
  const merged = mergeLists([
    { machine: null, read: { state: "absent" } },
    { machine: "far", read: { state: "ok", count: 1, limited: false, waiting: [row("b", 20, "open")], history: [row("a", 10), row("c", 30)] } },
    { machine: "gone", read: { state: "failed" } },
  ]);
  assert.equal(merged.state, "ok");
  assert.equal(merged.count, 1);
  assert.deepEqual(merged.history.map((r) => [r.id, r.machine]), [["c", "far"], ["a", "far"]]);
  assert.deepEqual(merged.waiting.map((r) => r.machine), ["far"]);
  assert.deepEqual(merged.faults, [{ machine: "gone", state: "failed" }]);
  assert.equal(mergeLists([{ machine: null, read: { state: "failed" } }]).state, "failed");
  // The same session ID on two machines gives two rows with two keys.
  assert.notEqual(rowKey(null, "a"), rowKey("far", "a"));
});

test("a session that this computer and another machine hold gives one row, of this computer", () => {
  const row = (id, created, status = "submitted") => ({ id, created, status, title: id, repo: null });
  const merged = mergeLists([
    { machine: null, read: { state: "ok", count: 1, limited: false, waiting: [row("w", 5, "open")], history: [row("a", 1)] } },
    { machine: "far", read: { state: "ok", count: 2, limited: false, waiting: [row("w", 5, "open"), row("x", 6, "open")], history: [row("a", 1), row("b", 2)] } },
  ]);
  assert.equal(merged.count, 2);
  assert.deepEqual(merged.waiting.map((r) => [r.id, r.machine]), [["x", "far"], ["w", null]]);
  assert.deepEqual(merged.history.map((r) => [r.id, r.machine]), [["b", "far"], ["a", null]]);
});

test("a session that got its pick is the first row of the history, also when it is old", () => {
  const row = (id, created, updated) => ({ id, created, updated, status: "submitted", title: id, repo: null });
  const merged = mergeLists([{ machine: null, read: { state: "ok", count: 0, limited: false, waiting: [],
    history: [row("new", 300, 310), row("old-picked-now", 100, 900), row("no-update", 200, null)] } }]);
  assert.deepEqual(merged.history.map((r) => r.id), ["old-picked-now", "new", "no-update"]);
});

test("the network address comes from the prop lan and is an https address with a host name only", () => {
  assert.deepEqual(lanOf({ lan: "https://walkr.example.test/walkr" }), { url: "https://walkr.example.test/walkr", label: "walkr.example.test/walkr" });
  assert.equal(lanOf({ lan: "https://walkr.example.test" }).label, "walkr.example.test");
  for (const lan of ["http://walkr.example.test/walkr", "https://user@walkr.example.test/", "https://walkr.example.test:8443/", "https://192.0.2.7/walkr",
    "https://walkr.example.test/walkr?x=1", "https://walkr.example.test/walkr#a", "https://localhost/walkr", 7, null, "https://a.example.test/" + "x".repeat(200)]) {
    assert.equal(lanOf({ lan }), null, String(lan));
  }
  assert.equal(lanOf(null), null);
  assert.equal(lanOf({}), null);
});
