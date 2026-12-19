// node --test mods-local/_lib/test/editor-scratch.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { closeSync, constants, existsSync, ftruncateSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SCRATCH_KEY,
  checkScratchFile,
  chooseScratchFile,
  defaultScratchDir,
  ensureScratchEntry,
  formatSavedAgo,
  isSafeScratchFile,
  readScratchDir,
  scratchDirOf,
  scratchSlug,
  storePathOf,
} from "../editor/scratch.js";
import { stateOf } from "../editor/state-read.js";

const APP = "/home/u/.config/herdr-app";

test("scratch directory uses editor.scratch.dir when absolute and falls back to appHome default", () => {
  assert.equal(defaultScratchDir(APP), `${APP}/data/nvim-editor/scratch`);
  assert.equal(scratchDirOf({ dir: "/srv/notes/scratch/" }, APP), "/srv/notes/scratch");
  assert.equal(readScratchDir((k) => (k === SCRATCH_KEY ? { dir: "/var/tmp/sc" } : null), APP), "/var/tmp/sc");
  for (const bad of [null, undefined, "", [], { dir: "" }, { dir: "relative/dir" }, { dir: "/a\0b" }, { dir: "/a\nb" }, { dir: 42 }]) {
    assert.equal(scratchDirOf(bad, APP), `${APP}/data/nvim-editor/scratch`, JSON.stringify(bad));
  }
});

test("space names normalize to lowercase slugs and colliding names get key prefixes", () => {
  assert.equal(scratchSlug("herdr-app"), "herdr-app");
  assert.equal(scratchSlug("My Project 2!"), "my-project-2");
  assert.equal(scratchSlug("Foo_Bar.Baz/Qux"), "foo_bar.baz-qux");
  assert.equal(scratchSlug("  ---Alpha---  "), "alpha");
  assert.equal(scratchSlug("~"), "space");
  assert.equal(scratchSlug("..."), "space");
  assert.equal(scratchSlug(""), "space");
  assert.ok(scratchSlug("x".repeat(200)).length <= 60);

  const first = chooseScratchFile({ spaceName: "Herdr App", spaceKey: "sp1-11223344", usedFiles: new Set() });
  assert.equal(first, "scratch-herdr-app.md");

  const second = chooseScratchFile({ spaceName: "herdr-app", spaceKey: "sp2-aabbccdd", usedFiles: new Set([first]) });
  assert.equal(second, "scratch-herdr-app-sp2-aa.md");

  // Two keys that share the same 6-char prefix still never collide.
  const kA = "workspace1-11111111";
  const kB = "workspace2-22222222";
  const f1 = chooseScratchFile({ spaceName: "demo", spaceKey: kA, usedFiles: new Set(["scratch-demo.md"]) });
  const f2 = chooseScratchFile({ spaceName: "demo", spaceKey: kB, usedFiles: new Set(["scratch-demo.md", f1]) });
  assert.equal(f1, "scratch-demo-worksp.md");
  assert.equal(f2, "scratch-demo-22222222.md");
  assert.notEqual(f1, f2);

  // Case-insensitive collision check (macOS APFS).
  const ci = chooseScratchFile({ spaceName: "Demo", spaceKey: "k9-abcdef01", usedFiles: new Set(["SCRATCH-DEMO.MD"]) });
  assert.equal(ci, "scratch-demo-k9-abc.md");

  assert.equal(isSafeScratchFile("scratch-a.md"), true);
  for (const bad of ["", ".", "..", "a/b.md", "a\\b.md", "a\0b.md", "a\nb.md"]) {
    assert.equal(isSafeScratchFile(bad), false, JSON.stringify(bad));
  }
});

function memoryFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  const writes = [];
  return {
    files,
    writes,
    readTextFile: async (path) => (files.has(path) ? files.get(path) : null),
    writeTextFile: async (path, text, expected) => {
      writes.push({ path, expected });
      const cur = files.has(path) ? files.get(path) : null;
      if (cur !== expected) throw new Error("The file changed outside Herdr. Reload before saving; your draft is still here.");
      files.set(path, text);
      return null;
    },
  };
}

test("ensureScratchEntry writes name and file once, keeps file on rename, and resolves clashes", async () => {
  const fs = memoryFs();
  const dir = "/tmp/scratch-test";
  const storePath = storePathOf(dir);

  const r1 = await ensureScratchEntry({ ...fs, dir, spaceKey: "sp1-11111111", spaceName: "Herdr App" });
  assert.deepEqual(r1, { ok: true, file: "scratch-herdr-app.md", path: `${dir}/scratch-herdr-app.md`, written: true });

  const saved1 = JSON.parse(fs.files.get(storePath));
  assert.deepEqual(saved1, {
    v: 1,
    spaces: { "sp1-11111111": { name: "Herdr App", file: "scratch-herdr-app.md" } },
  });

  // Same space and name: no write.
  const r1Again = await ensureScratchEntry({ ...fs, dir, spaceKey: "sp1-11111111", spaceName: "Herdr App" });
  assert.deepEqual(r1Again, { ok: true, file: "scratch-herdr-app.md", path: `${dir}/scratch-herdr-app.md`, written: false });

  // Renamed space keeps its original file name, and preserves future fields (snippets, chat).
  const withSnippets = JSON.parse(fs.files.get(storePath));
  withSnippets.spaces["sp1-11111111"].snippets = [{ id: "s1", text: "keep me" }];
  withSnippets.spaces["sp1-11111111"].chat = [{ role: "user", text: "hi" }];
  fs.files.set(storePath, JSON.stringify(withSnippets, null, 2));

  const renamed = await ensureScratchEntry({ ...fs, dir, spaceKey: "sp1-11111111", spaceName: "Renamed Space" });
  assert.deepEqual(renamed, { ok: true, file: "scratch-herdr-app.md", path: `${dir}/scratch-herdr-app.md`, written: true });
  const afterRename = JSON.parse(fs.files.get(storePath));
  assert.equal(afterRename.spaces["sp1-11111111"].name, "Renamed Space");
  assert.equal(afterRename.spaces["sp1-11111111"].file, "scratch-herdr-app.md");
  assert.deepEqual(afterRename.spaces["sp1-11111111"].snippets, [{ id: "s1", text: "keep me" }]);
  assert.deepEqual(afterRename.spaces["sp1-11111111"].chat, [{ role: "user", text: "hi" }]);

  // Second space with the same slug gets `-<first 6 chars of space key>`.
  const r2 = await ensureScratchEntry({ ...fs, dir, spaceKey: "sp2-abcdef12", spaceName: "herdr-app" });
  assert.deepEqual(r2, { ok: true, file: "scratch-herdr-app-sp2-ab.md", path: `${dir}/scratch-herdr-app-sp2-ab.md`, written: true });
});

test("ensureScratchEntry retries on write conflict and merges concurrent changes", async () => {
  const dir = "/tmp/scratch-conflict";
  const storePath = storePathOf(dir);
  const fs = memoryFs();
  let injected = false;
  const racingWrite = async (path, text, expected) => {
    if (!injected) {
      injected = true;
      // Simulate another writer creating snippets.json with a colliding space before our write lands.
      fs.files.set(storePath, JSON.stringify({
        v: 1,
        spaces: { "other-00000000": { name: "work", file: "scratch-work.md" } },
      }, null, 2));
    }
    return fs.writeTextFile(path, text, expected);
  };

  const res = await ensureScratchEntry({
    readTextFile: fs.readTextFile,
    writeTextFile: racingWrite,
    dir,
    spaceKey: "sp9-12345678",
    spaceName: "work",
  });
  assert.equal(res.ok, true);
  assert.equal(res.file, "scratch-work-sp9-12.md");
  const finalDoc = JSON.parse(fs.files.get(storePath));
  assert.equal(finalDoc.spaces["other-00000000"].file, "scratch-work.md");
  assert.equal(finalDoc.spaces["sp9-12345678"].file, "scratch-work-sp9-12.md");
});

test("ensureScratchEntry never overwrites invalid JSON or unsupported formats, and stops on non-conflict errors", async () => {
  const dir = "/tmp/scratch-invalid";
  const storePath = storePathOf(dir);

  for (const broken of ["{not json", "[]", '{"v":99,"spaces":{}}', '{"v":1,"spaces":[]}']) {
    const fs = memoryFs({ [storePath]: broken });
    const res = await ensureScratchEntry({ ...fs, dir, spaceKey: "sp1-11111111", spaceName: "demo" });
    assert.equal(res.ok, false, broken);
    assert.equal(res.invalid, true, broken);
    assert.equal(fs.writes.length, 0, `must never write over ${broken}`);
    assert.equal(fs.files.get(storePath), broken);
  }

  // Non-conflict write error (e.g. EACCES) fails immediately without retry storm.
  let attempts = 0;
  const roRes = await ensureScratchEntry({
    readTextFile: async () => null,
    writeTextFile: async () => { attempts += 1; throw new Error("Permission denied (os error 13)"); },
    dir,
    spaceKey: "sp1-11111111",
    spaceName: "demo",
  });
  assert.equal(roRes.ok, false);
  assert.equal(roRes.invalid, false);
  assert.equal(attempts, 1);

  // Repeated conflicts stop after CONFLICT_RETRIES and report failure.
  let conflictAttempts = 0;
  const conflictRes = await ensureScratchEntry({
    readTextFile: async () => null,
    writeTextFile: async () => { conflictAttempts += 1; throw new Error("The file changed outside Herdr."); },
    dir,
    spaceKey: "sp1-11111111",
    spaceName: "demo",
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.invalid, false);
  assert.equal(conflictAttempts, 6);
});

test("stateOf parses scratch metadata and formatSavedAgo formats relative save times", () => {
  const parsed = stateOf(JSON.stringify({
    v: 1, key: "k1", pid: 10, seq: 2, cwd: "/tmp", mode: "n", tick: 1,
    buffers: [], cursor: { line: 1, col: 1, lines: 1 }, diagnostics: {},
    scratch: { id: 3, saved_at: 1700000000500, hide: 2, conflict: true },
  }));
  assert.deepEqual(parsed.scratch, { id: 3, saved_at: 1700000000500, hide: 2, conflict: true });

  const without = stateOf(JSON.stringify({ v: 1, key: "k1", buffers: [] }));
  assert.equal(without.scratch, null);

  const now = 1700000060000;
  assert.equal(formatSavedAgo(now - 200, now), "saved now");
  assert.equal(formatSavedAgo(now - 1000, now), "saved 1 s ago");
  assert.equal(formatSavedAgo(now - 59_000, now), "saved 59 s ago");
  assert.equal(formatSavedAgo(now - 60_000, now), "saved 1 m ago");
  assert.equal(formatSavedAgo(now - 3_600_000, now), "saved 1 h ago");
  assert.equal(formatSavedAgo(now - 86_400_000, now), "saved 1 d ago");
  assert.equal(formatSavedAgo(null, now), null);
});

function fixtureDir(t, label) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), `ed-sc-${label}-`));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  return base;
}

function diskStoreOps() {
  let writeCount = 0;
  const conflict = "The file changed outside Herdr. Reload before saving; your draft is still here.";
  return {
    get writes() { return writeCount; },
    readTextFile: async (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
    writeTextFile: async (path, text, expected) => {
      writeCount += 1;
      if (expected === null) {
        try {
          writeFileSync(path, text, { encoding: "utf8", flag: "wx" });
        } catch (err) {
          if (err?.code === "EEXIST") throw new Error(conflict);
          throw err;
        }
        return null;
      }
      if (typeof expected !== "string") throw new Error(conflict);
      let fd;
      try {
        fd = openSync(path, constants.O_RDWR);
      } catch (err) {
        if (err?.code === "ENOENT") throw new Error(conflict);
        throw err;
      }
      try {
        if (readFileSync(fd, "utf8") !== expected) throw new Error(conflict);
        ftruncateSync(fd, 0);
        const buf = Buffer.from(text, "utf8");
        for (let off = 0; off < buf.length;) {
          off += writeSync(fd, buf, off, buf.length - off, off);
        }
      } finally {
        closeSync(fd);
      }
      return null;
    },
  };
}

const execNode = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { encoding: "utf8", timeout: 5_000 }, (error, stdout, stderr) => {
    resolve({ code: error ? error.code ?? 1 : 0, stdout: stdout ?? "", stderr: stderr ?? "" });
  });
});

test("isSafeScratchFile accepts only scratch naming rule names and rejects snippets.json", () => {
  for (const good of [
    "scratch-a.md",
    "scratch-herdr-app.md",
    "scratch-foo_bar.baz-qux.md",
    "scratch-demo-22222222.md",
    "scratch-.hidden.md",
  ]) {
    assert.equal(isSafeScratchFile(good), true, good);
  }
  for (const bad of [
    "snippets.json",
    "SNIPPETS.JSON",
    "scratch.md",
    "notes.md",
    "scratch-.md",
    "scratch-..md",
    "scratch-...md",
    "scratch--a.md",
    "scratch-a-.md",
    "SCRATCH-A.MD",
    "scratch-Alpha.md",
    "scratch-a b.md",
    "../scratch-a.md",
    "sub/scratch-a.md",
    `scratch-${"x".repeat(200)}.md`,
  ]) {
    assert.equal(isSafeScratchFile(bad), false, JSON.stringify(bad));
  }
});

test("ensureScratchEntry refuses snippets.json, invalid stored names, and duplicate space files in separate fixture folders", async (t) => {
  // Fixture 1: stored file is snippets.json -> refused, file untouched.
  {
    const dir = join(fixtureDir(t, "snippets-self"), "scratch");
    mkdirSync(dir);
    const storePath = storePathOf(dir);
    const raw = `${JSON.stringify({ v: 1, spaces: { sp1: { name: "alpha", file: "snippets.json" } } }, null, 2)}\n`;
    writeFileSync(storePath, raw);
    const io = diskStoreOps();
    const res = await ensureScratchEntry({ ...io, dir, spaceKey: "sp1", spaceName: "alpha" });
    assert.equal(res.ok, false);
    assert.equal(res.invalid, true);
    assert.equal(io.writes, 0);
    assert.equal(readFileSync(storePath, "utf8"), raw);
  }

  // Fixture 2: stored file violates scratch naming rule (e.g. notes.md) -> refused, file untouched.
  {
    const dir = join(fixtureDir(t, "bad-name"), "scratch");
    mkdirSync(dir);
    const storePath = storePathOf(dir);
    const raw = `${JSON.stringify({ v: 1, spaces: { sp1: { name: "alpha", file: "notes.md" } } }, null, 2)}\n`;
    writeFileSync(storePath, raw);
    const io = diskStoreOps();
    const res = await ensureScratchEntry({ ...io, dir, spaceKey: "sp1", spaceName: "alpha" });
    assert.equal(res.ok, false);
    assert.equal(res.invalid, true);
    assert.equal(io.writes, 0);
    assert.equal(readFileSync(storePath, "utf8"), raw);
  }

  // Fixture 3: two spaces assigned the same file -> refused for existing and new spaces, file untouched.
  {
    const dir = join(fixtureDir(t, "dup-file"), "scratch");
    mkdirSync(dir);
    const storePath = storePathOf(dir);
    const raw = `${JSON.stringify({
      v: 1,
      spaces: {
        sp1: { name: "alpha", file: "scratch-alpha.md" },
        sp2: { name: "beta", file: "scratch-alpha.md" },
      },
    }, null, 2)}\n`;
    writeFileSync(storePath, raw);
    const io = diskStoreOps();
    for (const key of ["sp1", "sp2", "sp3"]) {
      const res = await ensureScratchEntry({ ...io, dir, spaceKey: key, spaceName: key });
      assert.equal(res.ok, false, `duplicate must be refused for ${key}`);
      assert.equal(res.invalid, true);
    }
    assert.equal(io.writes, 0);
    assert.equal(readFileSync(storePath, "utf8"), raw);
  }
});

test("checkScratchFile and ensureScratchEntry refuse leaf symlinks and hard links while allowing a symlinked folder", async (t) => {
  // Fixture 1: scratch file symlinks to a file in another folder -> refused, snippets.json not written.
  {
    const base = fixtureDir(t, "link-out");
    const dir = join(base, "scratch");
    const outside = join(base, "outside");
    mkdirSync(dir);
    mkdirSync(outside);
    const target = join(outside, "secret.md");
    writeFileSync(target, "keep secret\n");
    symlinkSync(target, join(dir, "scratch-alpha.md"));

    const io = diskStoreOps();
    const res = await ensureScratchEntry({
      ...io,
      dir,
      spaceKey: "sp1-11111111",
      spaceName: "alpha",
      checkFile: (d, f) => checkScratchFile(execNode, d, f),
    });
    assert.equal(res.ok, false);
    assert.equal(io.writes, 0);
    assert.equal(existsSync(storePathOf(dir)), false);
    assert.equal(readFileSync(target, "utf8"), "keep secret\n");
  }

  // Fixture 2: dangling symlink to another folder -> refused.
  {
    const base = fixtureDir(t, "link-dangling");
    const dir = join(base, "scratch");
    const outside = join(base, "outside");
    mkdirSync(dir);
    mkdirSync(outside);
    symlinkSync(join(outside, "missing.md"), join(dir, "scratch-alpha.md"));

    const check = await checkScratchFile(execNode, dir, "scratch-alpha.md");
    assert.equal(check.ok, false);
  }

  // Fixture 3: sibling folder sharing prefix (<base>/scratch-evil vs <base>/scratch) -> refused.
  {
    const base = fixtureDir(t, "link-prefix");
    const dir = join(base, "scratch");
    const evil = join(base, "scratch-evil");
    mkdirSync(dir);
    mkdirSync(evil);
    const target = join(evil, "scratch-alpha.md");
    writeFileSync(target, "evil\n");
    symlinkSync(target, join(dir, "scratch-alpha.md"));

    const check = await checkScratchFile(execNode, dir, "scratch-alpha.md");
    assert.equal(check.ok, false);
  }

  // Fixture 4: symlink to snippets.json inside the same folder -> refused.
  {
    const base = fixtureDir(t, "link-store");
    const dir = join(base, "scratch");
    mkdirSync(dir);
    const store = storePathOf(dir);
    writeFileSync(store, '{"v":1,"spaces":{}}\n');
    symlinkSync(store, join(dir, "scratch-alpha.md"));

    const check = await checkScratchFile(execNode, dir, "scratch-alpha.md");
    assert.equal(check.ok, false);
  }

  // Fixture 5: leaf symlink to another file in the same folder (e.g. reserved scratch.md) -> refused.
  {
    const base = fixtureDir(t, "link-same-dir");
    const dir = join(base, "scratch");
    mkdirSync(dir);
    const reserved = join(dir, "scratch.md");
    writeFileSync(reserved, "keep reserved\n");
    symlinkSync(reserved, join(dir, "scratch-alpha.md"));

    const io = diskStoreOps();
    const res = await ensureScratchEntry({
      ...io,
      dir,
      spaceKey: "sp1-11111111",
      spaceName: "alpha",
      checkFile: (d, f) => checkScratchFile(execNode, d, f),
    });
    assert.equal(res.ok, false);
    assert.equal(io.writes, 0);
    assert.equal(readFileSync(reserved, "utf8"), "keep reserved\n");
  }

  // Fixture 6: regular file with multiple hard links (linked to an outside file) -> refused.
  {
    const base = fixtureDir(t, "hard-link");
    const dir = join(base, "scratch");
    const outside = join(base, "outside");
    mkdirSync(dir);
    mkdirSync(outside);
    const target = join(outside, "shared.md");
    writeFileSync(target, "keep shared\n");
    linkSync(target, join(dir, "scratch-alpha.md"));

    const io = diskStoreOps();
    const res = await ensureScratchEntry({
      ...io,
      dir,
      spaceKey: "sp1-11111111",
      spaceName: "alpha",
      checkFile: (d, f) => checkScratchFile(execNode, d, f),
    });
    assert.equal(res.ok, false);
    assert.equal(io.writes, 0);
    assert.equal(readFileSync(target, "utf8"), "keep shared\n");
  }

  // Fixture 7: scratch folder itself is a symlink, scratch file is regular inside the resolved folder -> accepted.
  {
    const base = fixtureDir(t, "dir-link");
    const realDir = join(base, "real-scratch");
    const linkDir = join(base, "linked-scratch");
    mkdirSync(realDir);
    symlinkSync(realDir, linkDir);
    writeFileSync(join(realDir, "scratch-alpha.md"), "ok\n");

    const io = diskStoreOps();
    const res = await ensureScratchEntry({
      ...io,
      dir: linkDir,
      spaceKey: "sp1-11111111",
      spaceName: "alpha",
      checkFile: (d, f) => checkScratchFile(execNode, d, f),
    });
    assert.equal(res.ok, true);
    assert.equal(res.file, "scratch-alpha.md");
  }
});
