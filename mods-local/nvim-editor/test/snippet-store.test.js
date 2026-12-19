// node --test mods-local/nvim-editor/test/snippet-store.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { storePathOf } from "../../_lib/editor/scratch.js";
import { createChatMessage, createSnippet } from "../../_lib/editor/snippets.js";
import {
  addMarksToSnippets,
  createSnippetStore,
  isStoreWatchEvent,
  sendSnippetsToEditor,
} from "../snippet-store.js";

const execNode = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { encoding: "utf8", timeout: 5_000 }, (error, stdout, stderr) => {
    resolve({ code: error ? error.code ?? 1 : 0, stdout: stdout ?? "", stderr: stderr ?? "" });
  });
});

function fixtureDir(t, label) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), `sn-store-${label}-`));
  t.after(() => {
    // Restore write permissions so cleanup always succeeds even after read-only tests.
    try { chmodSync(base, 0o755); } catch { /* ignore */ }
    try { chmodSync(join(base, "scratch"), 0o755); } catch { /* ignore */ }
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  return base;
}

/** Real filesystem CAS implementation matching src/mod_files.rs semantics. */
function diskIo() {
  let writes = 0;
  const conflict = "The file changed outside Herdr. Reload before saving; your draft is still here.";
  return {
    get writes() { return writes; },
    readTextFile: async (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
    writeTextFile: async (path, text, expected) => {
      writes += 1;
      if (expected === null) {
        try {
          writeFileSync(path, text, { encoding: "utf8", flag: "wx" });
        } catch (err) {
          if (err?.code === "EEXIST") throw new Error(conflict);
          throw err;
        }
        return null;
      }
      let cur = null;
      try {
        cur = readFileSync(path, "utf8");
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      if (cur !== expected) throw new Error(conflict);
      const tmp = join(dirname(path), `.herdr-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      try {
        writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
        renameSync(tmp, path);
      } catch (err) {
        try { unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
      }
      return null;
    },
  };
}

test("external concurrent edit to snippets.json loses neither side and preserves file, chat, and other spaces", async (t) => {
  const dir = join(fixtureDir(t, "concurrent"), "scratch");
  mkdirSync(dir);
  const storePath = storePathOf(dir);

  const initial = {
    v: 1,
    spaces: {
      sp1: {
        name: "Alpha",
        file: "scratch-alpha.md",
        snippets: [createSnippet({ id: "s-orig", text: "original", checked: false, height: 120 })],
        chat: [{ role: "user", text: "keep chat" }],
      },
      sp2: {
        name: "Beta",
        file: "scratch-beta.md",
        snippets: [createSnippet({ id: "b1", text: "other space", checked: true })],
        chat: [],
      },
    },
  };
  writeFileSync(storePath, `${JSON.stringify(initial, null, 2)}\n`);

  const io = diskIo();
  let injected = false;
  const racingWrite = async (path, text, expected) => {
    if (!injected) {
      injected = true;
      // Another program adds a snippet and edits s-orig while our write is in flight.
      const disk = JSON.parse(readFileSync(storePath, "utf8"));
      disk.spaces.sp1.snippets.unshift(createSnippet({ id: "s-external", text: "added externally", checked: true, height: 88 }));
      writeFileSync(storePath, `${JSON.stringify(disk, null, 2)}\n`);
    }
    return io.writeTextFile(path, text, expected);
  };

  let changes = 0;
  const store = createSnippetStore({
    readTextFile: io.readTextFile,
    writeTextFile: racingWrite,
    exec: execNode,
    onChange: () => { changes += 1; },
  });

  await store.load(dir);
  const res = await store.mutate({
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
    op: { type: "prepend", items: [createSnippet({ id: "s-local", text: "added locally", checked: true })] },
  });

  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.ok(changes >= 2);

  const finalDoc = JSON.parse(readFileSync(storePath, "utf8"));
  assert.deepEqual(
    finalDoc.spaces.sp1.snippets.map((s) => s.id),
    ["s-local", "s-external", "s-orig"],
  );
  assert.equal(finalDoc.spaces.sp1.file, "scratch-alpha.md");
  assert.deepEqual(finalDoc.spaces.sp1.chat, [{ role: "user", text: "keep chat" }]);
  assert.deepEqual(finalDoc.spaces.sp2.snippets.map((s) => s.id), ["b1"]);
});

test("read-only folder fails cleanly on Add to Snippets and leaves marks untouched", async (t) => {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  if (isRoot) return t.skip("running as root bypasses directory read-only mode");

  const dir = join(fixtureDir(t, "readonly"), "scratch");
  mkdirSync(dir, { mode: 0o755 });
  const storePath = storePathOf(dir);
  const before = `${JSON.stringify({ v: 1, spaces: { sp1: { name: "Alpha", file: "scratch-alpha.md", snippets: [], chat: [] } } }, null, 2)}\n`;
  writeFileSync(storePath, before);
  chmodSync(dir, 0o500);

  const io = diskIo();
  const store = createSnippetStore({
    readTextFile: io.readTextFile,
    writeTextFile: io.writeTextFile,
    exec: execNode,
  });

  const rpcCalls = [];
  const ask = async (req) => {
    rpcCalls.push(req);
    if (req.op === "marks_full") {
      return {
        ok: true,
        source: "marks",
        cwd: "/repo",
        items: [{ id: "m1", path: "/repo/a.js", from: 1, to: 3, comment: "Keep mark", text: "code()", truncated: false }],
      };
    }
    return { ok: true };
  };

  const res = await addMarksToSnippets({
    store,
    ask,
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
  });

  assert.equal(res.ok, false);
  assert.equal(typeof res.error, "string");
  // marks_clear / mark_remove MUST NOT have been called.
  assert.deepEqual(rpcCalls.map((c) => c.op), ["marks_full"]);
  assert.equal(readFileSync(storePath, "utf8"), before);
});

test("invalid JSON is never overwritten and leaves marks untouched", async (t) => {
  const dir = join(fixtureDir(t, "invalid-json"), "scratch");
  mkdirSync(dir);
  const storePath = storePathOf(dir);
  const broken = "{ broken json [";
  writeFileSync(storePath, broken);

  const io = diskIo();
  const store = createSnippetStore({
    readTextFile: io.readTextFile,
    writeTextFile: io.writeTextFile,
    exec: execNode,
  });

  const loaded = await store.load(dir);
  assert.equal(loaded.ok, false);
  assert.equal(loaded.invalid, true);
  assert.equal(typeof store.stateFor("sp1", dir).error, "string");

  const rpcCalls = [];
  const res = await addMarksToSnippets({
    store,
    ask: async (req) => {
      rpcCalls.push(req);
      return {
        ok: true,
        source: "marks",
        cwd: "/repo",
        items: [{ id: "m1", path: "/repo/a.js", from: 1, to: 1, comment: "Note", text: "x", truncated: false }],
      };
    },
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
  });

  assert.equal(res.ok, false);
  assert.equal(io.writes, 0);
  assert.deepEqual(rpcCalls.map((c) => c.op), ["marks_full"]);
  assert.equal(readFileSync(storePath, "utf8"), broken);
});

test("addMarksToSnippets creates missing dir, clears only captured mark ids, and sendSnippetsToEditor unchecks only inserted ids after success", async (t) => {
  const dir = join(fixtureDir(t, "happy"), "nested", "scratch");
  const io = diskIo();
  const store = createSnippetStore({
    readTextFile: io.readTextFile,
    writeTextFile: io.writeTextFile,
    exec: execNode,
  });

  const rpcCalls = [];
  let seq = 0;
  const addRes = await addMarksToSnippets({
    store,
    ask: async (req) => {
      rpcCalls.push(req);
      if (req.op === "marks_full") {
        return {
          ok: true,
          source: "marks",
          cwd: "/repo",
          pid: 4242,
          items: [
            { id: "m1", rev: 1, path: "/repo/a.js", from: 1, to: 2, comment: "First", text: "a()", truncated: false },
            { id: "m2", rev: 2, path: "/repo/b.js", from: 5, to: 5, comment: "Second", text: "b()", truncated: false },
          ],
        };
      }
      return { ok: true, removed: 2, skipped: 0 };
    },
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
    makeId: () => `s-${++seq}`,
  });

  assert.equal(addRes.ok, true);
  assert.equal(addRes.added, 2);
  assert.deepEqual(rpcCalls, [
    { op: "marks_full" },
    { op: "marks_clear", items: [{ id: "m1", rev: 1 }, { id: "m2", rev: 2 }], pid: 4242 },
  ]);

  // Add a third unchecked snippet below s-1.
  await store.mutate({
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
    op: { type: "insert-below", afterId: "s-1", item: createSnippet({ id: "s-3", text: "middle", checked: false }) },
  });

  // Busy insert leaves s-1 and s-2 checked!
  const busyRes = await sendSnippetsToEditor({
    store,
    insertText: async () => ({ error: "busy" }),
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
  });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.busy, true);
  assert.deepEqual(
    store.stateFor("sp1", dir).items.map((s) => [s.id, s.checked]),
    [["s-1", true], ["s-3", false], ["s-2", true]],
  );

  // Successful insert joins s-1 and s-2 with blank line and unchecks ONLY s-1 and s-2 (even if another checked snippet arrives externally!).
  let insertedPayload = null;
  const okRes = await sendSnippetsToEditor({
    store,
    insertText: async (text) => {
      insertedPayload = text;
      // External writer adds a checked snippet mid-flight while Neovim inserts.
      const disk = JSON.parse(readFileSync(storePathOf(dir), "utf8"));
      disk.spaces.sp1.snippets.push(createSnippet({ id: "s-ext", text: "keep checked", checked: true }));
      writeFileSync(storePathOf(dir), `${JSON.stringify(disk, null, 2)}\n`);
      return { ok: true, line: 3 };
    },
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
  });

  assert.equal(okRes.ok, true);
  assert.equal(okRes.line, 3);
  assert.equal(
    insertedPayload,
    "a.js:1-2\nFirst\n```\na()\n```\n\nb.js:5\nSecond\n```\nb()\n```",
  );
  assert.deepEqual(
    store.stateFor("sp1", dir).items.map((s) => [s.id, s.checked]),
    [["s-1", false], ["s-3", false], ["s-2", false], ["s-ext", true]],
  );
});

test("isStoreWatchEvent matches snippets.json and scratch root while ignoring unrelated files", () => {
  const dir = "/tmp/my-scratch";
  assert.equal(isStoreWatchEvent(["/tmp/my-scratch/snippets.json"], dir), true);
  assert.equal(isStoreWatchEvent(["/tmp/my-scratch"], dir), true);
  assert.equal(isStoreWatchEvent(["/tmp/my-scratch/scratch-app.md"], dir), false);
  assert.equal(isStoreWatchEvent(["/tmp/my-scratch/packets/run.md"], dir), false);
  assert.equal(isStoreWatchEvent([], dir), false);
});

test("CAS conflict on same row preserves both versions + external name, and externally deleted row rescues draft", async (t) => {
  const dir = join(fixtureDir(t, "row-conflict"), "scratch");
  mkdirSync(dir);
  const storePath = storePathOf(dir);

  const initial = {
    v: 1,
    spaces: {
      sp1: {
        name: "Alpha",
        file: "scratch-alpha.md",
        snippets: [createSnippet({ id: "s1", text: "original", checked: true, height: 110 })],
        chat: [],
      },
    },
  };
  writeFileSync(storePath, `${JSON.stringify(initial, null, 2)}\n`);

  const io = diskIo();
  let racedSameRow = false;
  const store = createSnippetStore({
    readTextFile: io.readTextFile,
    writeTextFile: async (path, text, expected) => {
      if (!racedSameRow) {
        racedSameRow = true;
        const disk = JSON.parse(readFileSync(storePath, "utf8"));
        disk.spaces.sp1.name = "Renamed Externally";
        disk.spaces.sp1.snippets[0].text = "external version";
        writeFileSync(storePath, `${JSON.stringify(disk, null, 2)}\n`);
      }
      return io.writeTextFile(path, text, expected);
    },
    exec: execNode,
  });

  await store.load(dir);
  const res = await store.mutate({
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
    op: { type: "update-text", id: "s1", baseText: "original", text: "local version" },
  });

  assert.equal(res.ok, true);
  assert.equal(res.conflict, "forked");
  assert.ok(res.createdId);
  assert.match(res.notice, /both versions/i);

  const diskAfterFork = JSON.parse(readFileSync(storePath, "utf8"));
  assert.equal(diskAfterFork.spaces.sp1.name, "Renamed Externally");
  assert.deepEqual(
    diskAfterFork.spaces.sp1.snippets.map((s) => s.text),
    ["external version", "local version"],
  );

  // Now simulate external delete of the forked row while a local edit is in flight.
  const forkedId = res.createdId;
  let racedDelete = false;
  const store2 = createSnippetStore({
    readTextFile: io.readTextFile,
    writeTextFile: async (path, text, expected) => {
      if (!racedDelete) {
        racedDelete = true;
        const disk = JSON.parse(readFileSync(storePath, "utf8"));
        disk.spaces.sp1.snippets = disk.spaces.sp1.snippets.filter((s) => s.id !== forkedId);
        writeFileSync(storePath, `${JSON.stringify(disk, null, 2)}\n`);
      }
      return io.writeTextFile(path, text, expected);
    },
    exec: execNode,
  });

  const rescue = await store2.mutate({
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
    op: { type: "update-text", id: forkedId, baseText: "local version", text: "rescued edit", checked: true },
  });
  assert.equal(rescue.ok, true);
  assert.equal(rescue.conflict, "recreated");
  assert.match(rescue.notice, /removed outside/i);
  const diskAfterRescue = JSON.parse(readFileSync(storePath, "utf8"));
  assert.equal(diskAfterRescue.spaces.sp1.name, "Renamed Externally");
  assert.deepEqual(
    diskAfterRescue.spaces.sp1.snippets.map((s) => s.text),
    ["rescued edit", "external version"],
  );
});

test("stale load(dirA) after load(dirB) or mutate is discarded, and slow mutate to old dir never clobbers new dir", async () => {
  const raw = (text) => JSON.stringify({ v: 1, spaces: { k: { name: "ext", snippets: [{ id: "x", text }] } } });
  let releaseOldLoad;
  const disk = new Map([
    ["/new/snippets.json", raw("new")],
    ["/old/snippets.json", raw("old")],
  ]);
  const store = createSnippetStore({
    readTextFile: (path) => {
      if (path === "/old/snippets.json" && !releaseOldLoad) {
        return new Promise((r) => { releaseOldLoad = r; });
      }
      return Promise.resolve(disk.get(path) ?? null);
    },
    writeTextFile: async (path, text, expected) => {
      const cur = disk.get(path) ?? null;
      if (cur !== expected) throw new Error("The file changed outside Herdr.");
      disk.set(path, text);
    },
  });

  // 1. Slow load('/old') resolving after load('/new') must not overwrite '/new'.
  const stale = store.load("/old");
  await store.load("/new");
  releaseOldLoad(raw("old"));
  const staleRes = await stale;
  assert.equal(staleRes.stale, true);
  assert.equal(store.stateFor("k", "/new").items[0].text, "new");
  assert.equal(store.currentDir(), "/new");

  // 2. Slow load('/new') finishing AFTER a newer mutate('/new') must not roll back the save.
  let releaseSameDirLoad;
  const storeSame = createSnippetStore({
    readTextFile: (path) => {
      if (!releaseSameDirLoad) {
        return new Promise((r) => { releaseSameDirLoad = r; });
      }
      return Promise.resolve(disk.get(path) ?? null);
    },
    writeTextFile: async (path, text, expected) => {
      const cur = disk.get(path) ?? null;
      if (cur !== expected) throw new Error("The file changed outside Herdr.");
      disk.set(path, text);
    },
  });
  const slowLoad = storeSame.load("/new");
  const mut = await storeSame.mutate({
    dir: "/new",
    spaceKey: "k",
    op: { type: "update-text", id: "x", baseText: "new", text: "saved-newer" },
  });
  assert.equal(mut.ok, true);
  releaseSameDirLoad(raw("new"));
  const slowLoadRes = await slowLoad;
  assert.equal(slowLoadRes.stale, true);
  assert.equal(storeSame.stateFor("k", "/new").items[0].text, "saved-newer");

  // 3. Mutate bound to '/old' after switching to '/new' writes '/old' without clobbering '/new'.
  const oldMut = await store.mutate({
    dir: "/old",
    spaceKey: "k",
    op: { type: "update-text", id: "x", baseText: "old", text: "updated-old" },
  });
  assert.equal(oldMut.ok, true);
  assert.equal(JSON.parse(disk.get("/old/snippets.json")).spaces.k.snippets[0].text, "updated-old");
  assert.equal(store.currentDir(), "/new");
  assert.equal(store.stateFor("k", "/new").items[0].text, "new");
});

test("duplicate snippet IDs are refused on load and mutate without displaying or modifying disk", async (t) => {
  const dir = join(fixtureDir(t, "dup-ids"), "scratch");
  mkdirSync(dir);
  const storePath = storePathOf(dir);
  const dupDoc = JSON.stringify({
    v: 1,
    spaces: {
      sp1: {
        name: "Alpha",
        snippets: [
          { id: "x", text: "one" },
          { id: "x", text: "two" },
        ],
      },
    },
  });
  writeFileSync(storePath, dupDoc);

  const io = diskIo();
  const store = createSnippetStore({
    readTextFile: io.readTextFile,
    writeTextFile: io.writeTextFile,
    exec: execNode,
  });

  const loaded = await store.load(dir);
  assert.equal(loaded.ok, false);
  assert.equal(loaded.invalid, true);
  assert.deepEqual(store.stateFor("sp1", dir).items, []);
  assert.match(store.stateFor("sp1", dir).error, /duplicate snippet id/i);

  const del = await store.mutate({ dir, spaceKey: "sp1", op: { type: "delete", id: "x" } });
  assert.equal(del.ok, false);
  assert.equal(del.invalid, true);
  assert.equal(io.writes, 0);
  assert.equal(readFileSync(storePath, "utf8"), dupDoc);
});

test("exceeding 1 MiB snippets.json is refused cleanly with code 'size', leaving disk and marks untouched", async (t) => {
  const dir = join(fixtureDir(t, "size-limit"), "scratch");
  mkdirSync(dir);
  const storePath = storePathOf(dir);

  // Seed 52 snippets of 19,800 bytes each (~1,030,000 bytes compact, just under 1 MiB).
  const seedSnippets = Array.from({ length: 52 }, (_, i) =>
    createSnippet({ id: `s-${i}`, text: "x".repeat(19_800), checked: false }));
  const initialRaw = `${JSON.stringify({ v: 1, spaces: { sp1: { name: "Alpha", snippets: seedSnippets, chat: [] } } })}\n`;
  assert.ok(Buffer.byteLength(initialRaw, "utf8") < 1024 * 1024);
  writeFileSync(storePath, initialRaw);

  const io = diskIo();
  const store = createSnippetStore({
    readTextFile: io.readTextFile,
    writeTextFile: io.writeTextFile,
    exec: execNode,
  });

  const rpcCalls = [];
  const res = await addMarksToSnippets({
    store,
    ask: async (req) => {
      rpcCalls.push(req);
      return {
        ok: true,
        source: "marks",
        cwd: "/repo",
        pid: 1234,
        items: [{ id: "m1", rev: 1, path: "/repo/big.js", from: 1, to: 100, comment: "Huge", text: "y".repeat(19_500), truncated: false }],
      };
    },
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
  });

  assert.equal(res.ok, false);
  assert.match(res.error, /1 MiB/i);
  assert.equal(io.writes, 0);
  assert.deepEqual(rpcCalls.map((c) => c.op), ["marks_full"]);
  assert.equal(readFileSync(storePath, "utf8"), initialRaw);
});

test("addMarksToSnippets reports marks_clear failures and skipped marks without failing saved snippets", async (t) => {
  const dir = join(fixtureDir(t, "clear-report"), "scratch");
  mkdirSync(dir);
  const io = diskIo();
  const store = createSnippetStore({
    readTextFile: io.readTextFile,
    writeTextFile: io.writeTextFile,
    exec: execNode,
  });

  const busyClear = await addMarksToSnippets({
    store,
    ask: async (req) => {
      if (req.op === "marks_full") {
        return {
          ok: true,
          source: "marks",
          cwd: "/repo",
          pid: 555,
          items: [{ id: "m1", rev: 1, path: "/repo/a.js", from: 1, to: 1, comment: "Note", text: "a()", truncated: false }],
        };
      }
      return { error: "stale editor instance" };
    },
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
  });
  assert.equal(busyClear.ok, true);
  assert.equal(busyClear.added, 1);
  assert.match(busyClear.clearError, /stale editor instance/i);

  const skippedClear = await addMarksToSnippets({
    store,
    ask: async (req) => {
      if (req.op === "marks_full") {
        return {
          ok: true,
          source: "marks",
          cwd: "/repo",
          pid: 555,
          items: [{ id: "m2", rev: 3, path: "/repo/b.js", from: 2, to: 2, comment: "Old", text: "b()", truncated: false }],
        };
      }
      return { ok: true, removed: 0, skipped: 1 };
    },
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
  });
  assert.equal(skippedClear.ok, true);
  assert.equal(skippedClear.skippedMarks, 1);
  assert.match(skippedClear.clearNotice, /1 mark changed while saving/i);
});

test("chat-append merges atomically with concurrent snippet edits on CAS conflict and chat-clear leaves snippets intact", async (t) => {
  const dir = join(fixtureDir(t, "chat-cas"), "scratch");
  mkdirSync(dir);
  const storePath = storePathOf(dir);

  const initial = {
    v: 1,
    spaces: {
      sp1: {
        name: "Alpha",
        file: "scratch-alpha.md",
        snippets: [createSnippet({ id: "s1", text: "original snippet", checked: true })],
        chat: [createChatMessage({ id: "c0", role: "user", text: "first", createdAt: 100 })],
      },
    },
  };
  writeFileSync(storePath, `${JSON.stringify(initial, null, 2)}\n`);

  const io = diskIo();
  let injected = false;
  const racingWrite = async (path, text, expected) => {
    if (!injected) {
      injected = true;
      const disk = JSON.parse(readFileSync(storePath, "utf8"));
      disk.spaces.sp1.snippets.unshift(createSnippet({ id: "s-race", text: "concurrent snippet", checked: false }));
      writeFileSync(storePath, `${JSON.stringify(disk, null, 2)}\n`);
    }
    return io.writeTextFile(path, text, expected);
  };

  const store = createSnippetStore({
    readTextFile: io.readTextFile,
    writeTextFile: racingWrite,
    exec: execNode,
  });

  await store.load(dir);
  const appended = await store.mutate({
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
    op: {
      type: "chat-append",
      messages: [
        createChatMessage({ id: "c1", role: "assistant", text: "replied", createdAt: 200, applied: true }),
      ],
    },
  });
  assert.equal(appended.ok, true);
  assert.equal(appended.changed, true);

  const afterAppend = JSON.parse(readFileSync(storePath, "utf8"));
  assert.deepEqual(afterAppend.spaces.sp1.snippets.map((s) => s.id), ["s-race", "s1"]);
  assert.deepEqual(afterAppend.spaces.sp1.chat.map((m) => m.id), ["c0", "c1"]);

  const cleared = await store.mutate({
    dir,
    spaceKey: "sp1",
    spaceName: "Alpha",
    op: { type: "chat-clear" },
  });
  assert.equal(cleared.ok, true);
  const afterClear = JSON.parse(readFileSync(storePath, "utf8"));
  assert.deepEqual(afterClear.spaces.sp1.snippets.map((s) => s.id), ["s-race", "s1"]);
  assert.deepEqual(afterClear.spaces.sp1.chat, []);
});
