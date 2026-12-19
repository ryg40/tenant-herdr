// node --test mods-local/_lib/test/editor-rpc.test.js
// A path or a comment reaches Neovim as data: the expression of the command line holds only
// hexadecimal digits of it, so no quote, newline or bar can end the string and start a command.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  callWithText,
  createRpc,
  hexOf,
  MAX_INLINE_EXPR_BYTES,
  MAX_TRANSFER_BYTES,
  remoteExpr,
} from "../editor/rpc.js";

const execNode = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { encoding: "utf8", timeout: 10_000 }, (error, stdout, stderr) => {
    resolve({ code: error ? error.code ?? 1 : 0, stdout: stdout ?? "", stderr: stderr ?? "" });
  });
});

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

test("callWithText sends small payloads inline, uses 0700 dir + create_new 0600 file for large payloads, verifies (dev,ino) cleanup, and refuses > 1 MiB", async (t) => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "rpc-xfer-"));
  const runDir = join(base, "run");
  mkdirSync(runDir, { mode: 0o700 });
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const calls = [];
  const execs = [];
  const written = [];
  const smallRes = await callWithText({
    call: async (req) => { calls.push(req); return { ok: true, line: 1 }; },
    execFn: async (cmd, args) => { execs.push([cmd, args]); return { code: 0, stdout: "", stderr: "" }; },
    writeTextFile: async (p, tText, exp) => { written.push([p, tText, exp]); return null; },
    runDir,
    op: "insert",
    text: "short snippet",
  });
  assert.deepEqual(smallRes, { ok: true, line: 1 });
  assert.deepEqual(calls, [{ op: "insert", text: "short snippet" }]);
  assert.equal(execs.length, 0);
  assert.equal(written.length, 0);

  // Text exceeding 1 MiB is refused cleanly with zero execs and zero file writes.
  const overLimit = "a".repeat(MAX_TRANSFER_BYTES + 1);
  let overExecs = 0;
  let overWrites = 0;
  const overRes = await callWithText({
    call: async () => { assert.fail("must not call Neovim above 1 MiB"); },
    execFn: async () => { overExecs += 1; return { code: 0, stdout: "", stderr: "" }; },
    writeTextFile: async () => { overWrites += 1; return null; },
    runDir,
    op: "insert",
    text: overLimit,
  });
  assert.match(overRes.error, /1 MiB/i);
  assert.equal(overExecs, 0);
  assert.equal(overWrites, 0);

  // Large text (> 64 KiB) uses a fresh 0700 dir + exclusive writeTextFile(..., null) + 0600 file and cleans up on error.
  const huge = "x".repeat(70 * 1024);
  assert.ok(remoteExpr({ op: "insert", text: huge }).length > MAX_INLINE_EXPR_BYTES);
  const largeCalls = [];
  const observedModes = [];
  const writeTextFileCreateNew = async (path, text, expected) => {
    written.push([path, text, expected]);
    assert.equal(expected, null, "must pass expected=null to use Rust create_new(true)");
    writeFileSync(path, text, { encoding: "utf8", flag: "wx", mode: 0o644 });
    return null;
  };
  const largeRes = await callWithText({
    call: async (req) => {
      largeCalls.push(req);
      const xferDir = dirname(req.file);
      observedModes.push({
        dirMode: statSync(xferDir).mode & 0o777,
        fileMode: statSync(req.file).mode & 0o777,
        fileIsSymlink: lstatSync(req.file).isSymbolicLink(),
        nlink: lstatSync(req.file).nlink,
      });
      return { error: "busy" };
    },
    execFn: execNode,
    writeTextFile: writeTextFileCreateNew,
    runDir,
    op: "insert",
    text: huge,
  });
  assert.deepEqual(largeRes, { error: "busy" });
  assert.equal(largeCalls.length, 1);
  assert.equal(largeCalls[0].op, "insert");
  assert.equal(largeCalls[0].text, undefined);
  assert.ok(largeCalls[0].file.startsWith(`${runDir}/.rpc-xfer-`));
  assert.ok(largeCalls[0].file.endsWith("/payload.txt"));
  assert.deepEqual(observedModes, [{ dirMode: 0o700, fileMode: 0o600, fileIsSymlink: false, nlink: 1 }]);
  // Both payload file and one-shot transfer directory were cleaned up.
  assert.deepEqual(readdirSync(runDir), []);

  // Cleanup verifies (dev, ino): if file was replaced before finally runs, finally must NOT unlink the replacement.
  let replacedPath = null;
  const replaceRes = await callWithText({
    call: async (req) => {
      replacedPath = req.file;
      // Create both files before the rename so the filesystem cannot reuse the payload inode.
      const replacement = `${req.file}.new`;
      writeFileSync(replacement, "replacement file", { mode: 0o600, flag: "wx" });
      renameSync(replacement, req.file);
      return { error: "busy" };
    },
    execFn: execNode,
    writeTextFile: writeTextFileCreateNew,
    runDir,
    op: "insert",
    text: huge,
  });
  assert.deepEqual(replaceRes, { error: "busy" });
  assert.equal(existsSync(replacedPath), true, "replacement file with different inode must not be unlinked");
  assert.equal(readFileSync(replacedPath, "utf8"), "replacement file");

  // Symlink runDir is refused without creating transfer dirs.
  const linkRun = join(base, "run-link");
  symlinkSync(runDir, linkRun);
  const linkRes = await callWithText({
    call: async () => { assert.fail("must not call Neovim when runDir is a symlink"); },
    execFn: execNode,
    writeTextFile: writeTextFileCreateNew,
    runDir: linkRun,
    op: "insert",
    text: huge,
  });
  assert.match(linkRes.error, /symlink|directory/i);
});
