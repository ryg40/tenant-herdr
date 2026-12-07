// node --test mods-local/chat-pane/test/bridge-session.test.js
// The remote branch of SessionReader.checkFile (bridge/session.mjs): one fresh verify-only read
// (a fake `verify` here) decides whether the session file of the reads before is still the same.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// session.mjs imports _lib/chat-read.js, which imports "herdr" (only the app or the bridge host has
// it). The test loads its own copy of that graph (the tag), with a "herdr" that this test never
// calls: the other test files of this folder run in the same process and keep their own copies.
const TAG = "?bridgeSessionTest=1";
const HERDR = "stub:bridge-session-herdr";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!context.parentURL?.includes(TAG)) return nextResolve(specifier, context);
    if (specifier === "herdr") return { url: HERDR, shortCircuit: true };
    const resolved = nextResolve(specifier, context);
    return resolved.url.startsWith("file:") && !resolved.url.includes(TAG) ? { ...resolved, url: `${resolved.url}${TAG}` } : resolved;
  },
  load(url, context, nextLoad) {
    if (url !== HERDR) return nextLoad(url, context);
    const source = 'const none = () => { throw new Error("no app in this test"); };\n'
      + "export const appHome = none, exec = none, readTextFile = none;\n";
    return { format: "module", shortCircuit: true, source };
  },
});
const { SessionReader } = await import(`../bridge/session.mjs${TAG}`);

const PATH = "/h/.claude/projects/p/a.jsonl";
const FILE_ID = "1:2";
const OFFSET = 300;
const HEAD = { bytes: 42, sha256: "a".repeat(64) };
const TARGET = { agent: "claude", machine: "otherhost", bare: "t2a" };
const VERIFIED = { ok: true, guessed: false, path: PATH, file_id: FILE_ID, size: OFFSET, head: HEAD };

// A reader that took one read of PATH up to OFFSET, with `verify` as the remote verify-only read.
function readerWith(verify) {
  const reader = new SessionReader();
  reader.take({ ok: true, guessed: false, path: PATH, file_id: FILE_ID, offset: OFFSET, eof: true, lines: [] });
  reader.verify = verify;
  return reader;
}

test("the remote checkFile gives the word of each changed, larger or unread verify reply", async () => {
  const cases = [
    ["another file id", async () => ({ ...VERIFIED, file_id: "9:9" }), {}, "changed"],
    ["another head sha256 with the same bytes", async () => ({ ...VERIFIED, head: { ...HEAD, sha256: "b".repeat(64) } }), {}, "changed"],
    ["a shorter size", async () => ({ ...VERIFIED, size: OFFSET - 1 }), {}, "changed"],
    ["a larger size with exactSize", async () => ({ ...VERIFIED, size: OFFSET + 10 }), { exactSize: true }, "unread_lines"],
    ["verify throws", async () => { throw new Error("timed out"); }, {}, "unread"],
    ["ok false", async () => ({ ok: false, error: "no file" }), {}, "unread"],
    ["the same file", async () => VERIFIED, { exactSize: true }, null],
  ];
  for (const [name, verify, options, word] of cases) {
    const reader = readerWith(verify);
    assert.equal(await reader.checkFile(TARGET, reader.file, HEAD, options), word, name);
  }
});

test("the remote checkFile asks verify for the session path of the reads before on that machine", async () => {
  const asked = [];
  const reader = readerWith(async (target) => {
    asked.push(target);
    return VERIFIED;
  });
  assert.equal(await reader.checkFile(TARGET, reader.file, HEAD), null);
  assert.deepEqual(asked, [{ ...TARGET, claudePath: PATH }]);
});
