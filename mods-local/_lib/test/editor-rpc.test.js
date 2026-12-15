// node --test mods-local/_lib/test/editor-rpc.test.js
// A path or a comment reaches Neovim as data: the expression of the command line holds only
// hexadecimal digits of it, so no quote, newline or bar can end the string and start a command.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRpc, hexOf, remoteExpr } from "../editor/rpc.js";

const HOSTILE = [
  "/tmp/it's \"quoted\".txt", "/tmp/a\nb\r.txt", "/tmp/a|!touch pwned|.txt", "/tmp/').x|call system('id", "/tmp/ü 漢 😀 \u2028.txt",
  "/tmp/%s%d %\\x27 $HOME `id` <CR>", "/tmp/lone \ud800 surrogate",
];

test("the argument holds only hexadecimal digits, and they give the same request back", () => {
  const wrapper = (expr) => expr.replace(/[0-9a-f]{16,}/i, "");
  const fixed = wrapper(remoteExpr({ op: "open", path: "", line: 3 }));
  for (const path of HOSTILE) {
    const expr = remoteExpr({ op: "open", path, line: 3 });
    assert.equal(wrapper(expr), fixed);
    const [hex] = expr.match(/[0-9a-f]{16,}/i) ?? [];
    assert.ok(hex, expr);
    const back = JSON.parse(Buffer.from(hex, "hex").toString("utf8"));
    assert.deepEqual(back, { op: "open", path, line: 3 });
  }
  assert.equal(hexOf("\0\n'|é"), Buffer.from("\0\n'|é", "utf8").toString("hex"));
});

test("only a reply with ok counts as done: each failure gives an error and never rejects", async () => {
  const reply = (execFn) => createRpc({ execFn, socketOf: (key) => (key === "s1" ? "/run/s1.sock" : null) });
  const done = (stdout, code = 0, stderr = "") => async () => ({ code, stdout, stderr });
  assert.deepEqual(await reply(done('{"ok":true,"n":1}\n')).call("s1", { op: "ping" }), { ok: true, n: 1 });
  assert.deepEqual(await reply(done('{"error":"modified"}')).call("s1", { op: "close", id: 3 }), { error: "modified" });
  for (const execFn of [
    done(""), done("not json"), done("[]"), done("{}"), done('{"ok":true}', 1), done("", 1, "E247: Failed to connect"),
    async () => { throw new Error("cannot run nvim: no such file"); },
  ]) {
    assert.equal(typeof (await reply(execFn).call("s1", { op: "ping" })).error, "string");
  }
  const slow = reply(async () => { throw new Error("nvim took longer than 2 s and was stopped"); });
  assert.deepEqual(await slow.call("s1", { op: "ping" }), { error: "busy" });
  // A busy Neovim still holds its socket: the controller must not remove it.
  assert.equal(await slow.answers("s1"), true);
  assert.equal(await reply(done("", 1, "E247: Failed to connect")).answers("s1"), false);
  let ran = 0;
  assert.equal(typeof (await reply(async () => { ran += 1; }).call("other", { op: "ping" })).error, "string");
  assert.equal(ran, 0);
});
