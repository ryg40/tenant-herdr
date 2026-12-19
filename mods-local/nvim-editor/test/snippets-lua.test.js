// node --test mods-local/nvim-editor/test/snippets-lua.test.js
// Headless Neovim integration tests for marks_full (marks.lua), insert (scratch.lua),
// and large-text private-file RPC transfer (_lib/editor/rpc.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { callWithText, createRpc } from "../../_lib/editor/rpc.js";
import { codePointLength, formatMarkSnippet, TRUNCATION_NOTE } from "../../_lib/editor/snippets.js";
import { stateOf } from "../../_lib/editor/state-read.js";
import { feedKeysExpr, luaEvalExpr } from "./nvim-expr.js";

const NVIM = process.env.TENANT_EDITOR_TEST_NVIM || "nvim";
const PLUGIN = fileURLToPath(new URL("../nvim", import.meta.url));
const INIT_LUA = join(PLUGIN, "init.lua");

function casWriteFile(p, text, expected, createMode) {
  const conflict = "The file changed outside Herdr.";
  if (expected === null) {
    try {
      writeFileSync(p, text, createMode === undefined
        ? { encoding: "utf8", flag: "wx" }
        : { encoding: "utf8", flag: "wx", mode: createMode });
    } catch (err) {
      if (err?.code === "EEXIST") throw new Error(conflict);
      throw err;
    }
    return null;
  }
  if (typeof expected !== "string") throw new Error(conflict);
  let fd;
  try {
    fd = openSync(p, constants.O_RDWR);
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
}

function missing() {
  if (!["linux", "darwin"].includes(process.platform)) return "the editor runs on Linux and macOS";
  try {
    const [, major, minor] = execFileSync(NVIM, ["--version"], { encoding: "utf8" }).match(/^NVIM v(\d+)\.(\d+)/);
    return Number(major) > 0 || Number(minor) >= 11 ? false : "Neovim is older than 0.11";
  } catch {
    return "no Neovim";
  }
}
const options = { skip: missing(), timeout: 60_000 };

const runBin = (cmd, args, env) => new Promise((done) => {
  execFile(cmd, args, { env, encoding: "utf8", timeout: 10_000 }, (error, stdout, stderr) => done({
    code: error ? error.code ?? 1 : 0, stdout: stdout ?? "", stderr: stderr ?? "",
  }));
});

async function until(what, check, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`timeout: ${what}`);
}

function harness(t, { key = "sn1", scratchName = "scratch-sn1.md" } = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "snlua-"));
  const at = (...names) => join(base, ...names);
  for (const name of ["c", "d", "s", "h", "r", "home", "work", "scratch"]) {
    mkdirSync(at(name), { mode: name === "r" ? 0o700 : 0o755 });
  }
  const runDir = at("r");
  const socket = at("r", `${key}.sock`);
  const scratchPath = at("scratch", scratchName);
  const env = {
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    HOME: at("home"),
    NVIM_APPNAME: "tenant-herdr-nvim",
    XDG_CONFIG_HOME: at("c"),
    XDG_DATA_HOME: at("d"),
    XDG_STATE_HOME: at("s"),
    XDG_CACHE_HOME: at("h"),
    XDG_RUNTIME_DIR: runDir,
    TENANT_EDITOR_KEY: key,
    TENANT_EDITOR_SPACE: key,
    TENANT_EDITOR_STATE: at("state", `${key}.json`),
    TENANT_EDITOR_FEATURES: JSON.stringify({ enabled: true, lazyvim: false }),
    TENANT_EDITOR_SCRATCH: scratchPath,
  };
  const running = new Set();
  t.after(() => {
    for (const child of running) child.kill("SIGKILL");
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  const read = () => {
    try { return stateOf(readFileSync(env.TENANT_EDITOR_STATE, "utf8")); } catch { return null; }
  };

  return {
    at, env, runDir, socket, scratchPath, read,
    async start() {
      const child = spawn(NVIM, ["--headless", "--clean", "-u", INIT_LUA, "--listen", socket], {
        env, cwd: at("work"), stdio: "ignore",
      });
      running.add(child);
      const exited = once(child, "exit").then(([code, signal]) => {
        running.delete(child);
        return { code, signal };
      });
      const first = await until("first state with scratch", () => {
        const s = read();
        return s?.scratch?.id ? s : null;
      }, 20_000);
      const rpc = createRpc({ execFn: (_, rest) => runBin(NVIM, rest, env), socketOf: () => socket });
      return {
        child, exited, first,
        call: (request) => rpc.call(key, request),
        execFn: (cmd, args) => runBin(cmd, args, env),
        expr: async (text) => (await runBin(NVIM, ["--server", socket, "--remote-expr", text], env)).stdout,
        keys: async (seq) => {
          await runBin(NVIM, ["--server", socket, "--remote-expr", feedKeysExpr(seq)], env);
        },
        async end(signal = "SIGTERM") {
          if (child.exitCode === null && child.signalCode === null) child.kill(signal);
          await exited;
        },
      };
    },
  };
}

test("marks_full returns full 400-line mark text up to 20,000 UTF-32 chars, supports selective clear, and falls back to selection or pickr", options, async (t) => {
  const place = harness(t, { key: "mf1", scratchName: "scratch-mf1.md" });
  const shortFile = place.at("work", "short400.txt");
  const longFile = place.at("work", "long400.txt");
  const shortLines = Array.from({ length: 400 }, (_, i) => `row-${i + 1}`);
  const longLines = Array.from({ length: 400 }, (_, i) => `L${String(i + 1).padStart(3, "0")}:${"é".repeat(65)}`);
  writeFileSync(shortFile, `${shortLines.join("\n")}\n`);
  writeFileSync(longFile, `${longLines.join("\n")}\n`);

  const ed = await place.start();

  // Open short 400-line file and add a mark spanning lines 1..400.
  assert.equal((await ed.call({ op: "open", path: shortFile })).ok, true);
  await ed.expr(`luaeval("require('tenant_editor.marks').save({ buf = vim.api.nvim_get_current_buf(), from = 1, to = 400 }, 'Inspect all 400 lines')")`);

  // State file keeps mark text capped at 200 chars.
  const stateWithMark = await until("state with mark", () => {
    const s = place.read();
    return s?.pickr?.marks?.length === 1 ? s : null;
  });
  assert.equal(codePointLength(stateWithMark.pickr.marks[0].text), 200);

  // marks_full returns all 400 lines without truncation.
  const shortReply = await ed.call({ op: "marks_full" });
  assert.equal(shortReply.ok, true);
  assert.equal(shortReply.source, "marks");
  assert.equal(shortReply.items.length, 1);
  assert.equal(shortReply.items[0].truncated, false);
  assert.equal(shortReply.items[0].text, shortLines.join("\n"));

  // Add a second mark on the long 400-line file (> 20,000 UTF-32 chars).
  assert.equal((await ed.call({ op: "open", path: longFile })).ok, true);
  await ed.expr(`luaeval("require('tenant_editor.marks').save({ buf = vim.api.nvim_get_current_buf(), from = 1, to = 400 }, 'Long 400-line block')")`);

  const bothReply = await ed.call({ op: "marks_full" });
  assert.equal(bothReply.ok, true);
  assert.equal(bothReply.items.length, 2);
  const longItem = bothReply.items.find((it) => normalize(it.path) === normalize(longFile));
  assert.ok(longItem);
  assert.equal(longItem.truncated, true);
  assert.equal(codePointLength(longItem.text), 20_000);
  const formattedLong = formatMarkSnippet(longItem, bothReply.cwd);
  assert.ok(codePointLength(formattedLong) <= 20_000);
  assert.ok(formattedLong.includes(TRUNCATION_NOTE));

  // Selective marks_clear removes only the requested id and preserves the other mark.
  const clearOne = await ed.call({ op: "marks_clear", ids: [longItem.id] });
  assert.equal(clearOne.ok, true);
  const afterClearOne = await ed.call({ op: "marks_full" });
  assert.equal(afterClearOne.items.length, 1);
  assert.equal(normalize(afterClearOne.items[0].path), normalize(shortFile));

  // Clear remaining mark; now 0 marks exist -> test visual selection fallback.
  assert.equal((await ed.call({ op: "marks_clear" })).ok, true);
  assert.equal((await ed.call({ op: "open", path: shortFile, line: 10 })).ok, true);
  await ed.keys("V2j");
  await until("visual line mode", async () => (await ed.expr("mode()")) === "V");
  const selReply = await ed.call({ op: "marks_full" });
  assert.equal(selReply.ok, true);
  assert.equal(selReply.source, "selection");
  assert.equal(selReply.items.length, 1);
  assert.equal(selReply.items[0].comment, "");
  assert.equal(selReply.items[0].from, 10);
  assert.equal(selReply.items[0].to, 12);
  assert.equal(selReply.items[0].text, "row-10\nrow-11\nrow-12");

  // Exit visual mode -> normal mode falls back to pickr.current().
  await ed.keys("<Esc>");
  await until("normal mode", async () => (await ed.expr("mode()")) === "n");
  const pickrReply = await ed.call({ op: "marks_full" });
  assert.equal(pickrReply.ok, true);
  assert.equal(pickrReply.source, "pickr");
  assert.equal(pickrReply.items.length, 1);
  assert.equal(pickrReply.items[0].comment, "");
  assert.ok(pickrReply.items[0].text.includes("row-10"));

  // Blank buffer with 0 marks -> source "none", empty items array.
  const blankFile = place.at("work", "blank.txt");
  writeFileSync(blankFile, "   \n\n");
  assert.equal((await ed.call({ op: "open", path: blankFile, line: 1 })).ok, true);
  const noneReply = await ed.call({ op: "marks_full" });
  assert.equal(noneReply.ok, true);
  assert.equal(noneReply.source, "none");
  assert.deepEqual(noneReply.items, []);

  await ed.end();
});

test("insert replaces empty scratch cleanly, inserts below cursor when another file is active, reverts in one undo, and refuses busy modes", options, async (t) => {
  const place = harness(t, { key: "in1", scratchName: "scratch-in1.md" });
  const otherFile = place.at("work", "other.js");
  writeFileSync(otherFile, "const a = 1;\n");

  const ed = await place.start();

  // 1. Empty scratch page: replaces the single empty line cleanly, one `u` restores empty buffer.
  const firstInsert = await ed.call({ op: "insert", text: "# Header\nline two\nfooter" });
  assert.equal(firstInsert.ok, true);
  assert.equal(firstInsert.line, 1);
  assert.equal(await ed.expr("join(getline(1, '$'), '|')"), "# Header|line two|footer");
  await ed.keys("u");
  await until("undo empty scratch insert", async () => (await ed.expr("join(getline(1, '$'), '|')")) === "");

  // 2. Populate scratch, place cursor on line 2, switch to another file, then insert two snippets.
  await ed.expr("setline(1, ['# Notes', 'cursor line', 'footer'])");
  await ed.expr("cursor(2, 1)");
  assert.equal(await ed.expr("line('.')"), "2");
  assert.equal((await ed.call({ op: "open", path: otherFile })).ok, true);
  assert.equal(await ed.expr("expand('%:t')"), "other.js");

  const twoSnippets = "alpha.js:1-2\n```\nalpha()\n```\n\nbeta.js:5\n```\nbeta()\n```";
  const insReply = await ed.call({ op: "insert", text: twoSnippets });
  assert.equal(insReply.ok, true);
  assert.equal(insReply.line, 3);
  assert.equal(await ed.expr("expand('%:t')"), "scratch-in1.md");
  assert.equal(
    await ed.expr('join(getline(1, "$"), "\n")'),
    `# Notes\ncursor line\n${twoSnippets}\nfooter`,
  );

  // Autosave writes the inserted text to disk.
  await until("autosaved inserted scratch text", () => {
    const disk = readFileSync(place.scratchPath, "utf8");
    return disk.includes("alpha()") && disk.includes("beta()");
  }, 5_000);

  // One single `u` reverts the entire multi-snippet insertion cleanly.
  await ed.keys("u");
  await until("single undo reverts both snippets", async () =>
    (await ed.expr("join(getline(1, '$'), '|')")) === "# Notes|cursor line|footer");

  // 3. Busy modes return `busy` immediately without waiting for a key.
  await ed.keys("i");
  await until("insert mode", async () => (await ed.expr("mode()")) === "i");
  const busyInsert = await ed.call({ op: "insert", text: "must not insert" });
  assert.deepEqual(busyInsert, { error: "busy" });
  await ed.keys("<Esc>");
  await until("normal after insert", async () => (await ed.expr("mode()")) === "n");
  assert.equal(await ed.expr("join(getline(1, '$'), '|')"), "# Notes|cursor line|footer");

  // Replace mode -> busy.
  await ed.keys("R");
  await until("replace mode", async () => (await ed.expr("mode()")) === "R");
  assert.deepEqual(await ed.call({ op: "insert", text: "nope" }), { error: "busy" });
  await ed.keys("<Esc>");
  await until("normal after replace", async () => (await ed.expr("mode()")) === "n");

  // Select mode -> busy.
  await ed.keys("gh");
  await until("select mode", async () => (await ed.expr("mode()")) === "s");
  assert.deepEqual(await ed.call({ op: "insert", text: "nope" }), { error: "busy" });
  await ed.keys("<Esc>");
  await until("normal after select", async () => (await ed.expr("mode()")) === "n");

  // Cmdline mode -> busy.
  await ed.keys(":");
  await until("cmdline mode", async () => (await ed.expr("mode()")) === "c");
  assert.deepEqual(await ed.call({ op: "insert", text: "nope" }), { error: "busy" });
  await ed.keys("<Esc>");
  await until("normal after cmdline", async () => (await ed.expr("mode()")) === "n");

  await ed.end();
});

test("insert private-file transfer handles > 64 KiB payloads, unlinks temp files, and refuses unsafe paths", options, async (t) => {
  const place = harness(t, { key: "pf1", scratchName: "scratch-pf1.md" });
  const ed = await place.start();

  // Mock writeTextFile implementing Rust create_new(true) when expected === null.
  const observedExpected = [];
  const observedModes = [];
  const writeTextFile = async (path, text, expected) => {
    observedExpected.push(expected);
    return casWriteFile(path, text, expected, 0o644);
  };

  // Large payload (> 64 KiB) goes through one-shot 0700 subdir + 0600 file in runDir, inserts cleanly, cleans up.
  const lines = Array.from({ length: 1000 }, (_, i) => `chunk-${String(i + 1).padStart(4, "0")}-${"z".repeat(68)}`);
  const bigText = lines.join("\n");
  assert.ok(Buffer.byteLength(bigText, "utf8") > 75 * 1024);

  const bigReply = await callWithText({
    call: (req) => {
      observedModes.push({
        dirMode: statSync(dirname(req.file)).mode & 0o777,
        fileMode: statSync(req.file).mode & 0o777,
      });
      return ed.call(req);
    },
    execFn: ed.execFn,
    writeTextFile,
    runDir: place.runDir,
    op: "insert",
    text: bigText,
  });
  assert.equal(bigReply.ok, true);
  assert.equal(bigReply.line, 1);
  assert.deepEqual(observedExpected, [null]);
  assert.deepEqual(observedModes, [{ dirMode: 0o700, fileMode: 0o600 }]);
  assert.equal(await ed.expr("line('$')"), "1000");
  assert.equal(await ed.expr("getline(1)"), lines[0]);
  assert.equal(await ed.expr("getline(1000)"), lines[999]);
  // Temp file and transfer dir were both cleaned up.
  assert.deepEqual(readdirSync(place.runDir).filter((f) => f.startsWith(".rpc-")), []);

  // One `u` reverts all 1000 inserted lines.
  await ed.keys("u");
  await until("undo 80 KiB insert", async () => (await ed.expr("join(getline(1, '$'), '|')")) === "");

  // Failure probe 1: busy mode with large payload cleans up temp file in JS finally.
  await ed.keys("i");
  await until("insert mode for busy probe", async () => (await ed.expr("mode()")) === "i");
  const busyBig = await callWithText({
    call: (req) => ed.call(req),
    execFn: ed.execFn,
    writeTextFile,
    runDir: place.runDir,
    op: "insert",
    text: bigText,
  });
  assert.deepEqual(busyBig, { error: "busy" });
  assert.deepEqual(readdirSync(place.runDir).filter((f) => f.startsWith(".rpc-")), []);
  await ed.keys("<Esc>");
  await until("normal mode after busy probe", async () => (await ed.expr("mode()")) === "n");

  // Failure probe 2: file outside runtime dir is refused and NOT unlinked.
  const outsideFile = place.at("work", "secret.txt");
  writeFileSync(outsideFile, "keep me\n", { mode: 0o600 });
  chmodSync(outsideFile, 0o600);
  const outsideRes = await ed.call({ op: "insert", file: outsideFile });
  assert.equal(typeof outsideRes.error, "string");
  assert.equal(existsSync(outsideFile), true);
  assert.equal(readFileSync(outsideFile, "utf8"), "keep me\n");

  // Failure probe 3: symlink inside runtime dir is refused and neither link nor target is unlinked.
  const linkPath = join(place.runDir, "link.tmp");
  symlinkSync(outsideFile, linkPath);
  const linkRes = await ed.call({ op: "insert", file: linkPath });
  assert.equal(typeof linkRes.error, "string");
  assert.equal(existsSync(outsideFile), true);

  // Failure probe 4: wrong mode (0644) inside runtime dir is refused.
  const loosePath = join(place.runDir, "loose.tmp");
  writeFileSync(loosePath, "loose", { mode: 0o644 });
  chmodSync(loosePath, 0o644);
  const looseRes = await ed.call({ op: "insert", file: loosePath });
  assert.equal(typeof looseRes.error, "string");
  assert.equal(existsSync(loosePath), true);

  // Failure probe 5: hard link (nlink > 1) inside runtime dir is refused.
  const hardPath = join(place.runDir, "hard.tmp");
  linkSync(outsideFile, hardPath);
  const hardRes = await ed.call({ op: "insert", file: hardPath });
  assert.equal(typeof hardRes.error, "string");
  assert.equal(existsSync(outsideFile), true);

  // Failure probe 6: FIFO inside runtime dir is refused without blocking and NOT unlinked.
  const fifoPath = join(place.runDir, "pipe.tmp");
  execFileSync("mkfifo", ["-m", "0600", fifoPath]);
  const fifoRes = await ed.call({ op: "insert", file: fifoPath });
  assert.equal(typeof fifoRes.error, "string");
  assert.equal(existsSync(fifoPath), true);

  // Failure probe 7: file inside a non-0700 (0755) transfer subdir is refused and NOT unlinked.
  const looseDir = join(place.runDir, ".rpc-xfer-loose");
  mkdirSync(looseDir, { mode: 0o755 });
  chmodSync(looseDir, 0o755);
  const looseSubFile = join(looseDir, "payload.txt");
  writeFileSync(looseSubFile, "keep loose dir file", { mode: 0o600 });
  chmodSync(looseSubFile, 0o600);
  const looseDirRes = await ed.call({ op: "insert", file: looseSubFile });
  assert.match(looseDirRes.error, /0700/);
  assert.equal(existsSync(looseSubFile), true);

  // Failure probe 8: file > 1 MiB inside a valid 0700 transfer subdir is refused and NOT unlinked.
  const privDir = join(place.runDir, ".rpc-xfer-ok");
  mkdirSync(privDir, { mode: 0o700 });
  chmodSync(privDir, 0o700);
  const tooBigFile = join(privDir, "payload.txt");
  writeFileSync(tooBigFile, "a".repeat(1024 * 1024 + 1), { mode: 0o600 });
  chmodSync(tooBigFile, 0o600);
  const tooBigRes = await ed.call({ op: "insert", file: tooBigFile });
  assert.match(tooBigRes.error, /1 MiB/);
  assert.equal(existsSync(tooBigFile), true);

  // Failure probe 9: symlinked transfer subdir is refused and target file is NOT unlinked.
  const outsidePrivDir = place.at("work", "outside-priv");
  mkdirSync(outsidePrivDir, { mode: 0o700 });
  chmodSync(outsidePrivDir, 0o700);
  const outsideTarget = join(outsidePrivDir, "payload.txt");
  writeFileSync(outsideTarget, "outside secret", { mode: 0o600 });
  chmodSync(outsideTarget, 0o600);
  const linkSubDir = join(place.runDir, ".rpc-xfer-link");
  symlinkSync(outsidePrivDir, linkSubDir);
  const linkSubRes = await ed.call({ op: "insert", file: join(linkSubDir, "payload.txt") });
  assert.equal(typeof linkSubRes.error, "string");
  assert.equal(existsSync(outsideTarget), true);
  assert.equal(readFileSync(outsideTarget, "utf8"), "outside secret");

  await ed.end();
});

test("marks_clear checks rev + pid so editing a mark on the same range mid-flight never loses the newer comment", options, async (t) => {
  const place = harness(t, { key: "mr1", scratchName: "scratch-mr1.md" });
  const file = place.at("work", "note.txt");
  writeFileSync(file, "line one\nline two\n");
  const ed = await place.start();

  assert.equal((await ed.call({ op: "open", path: file })).ok, true);
  const saveMark = (comment) => ed.expr(
    luaEvalExpr("require('tenant_editor.marks').save({ buf = vim.api.nvim_get_current_buf(), from = 1, to = 1 }, _A)", comment),
  );

  // 1. Direct RPC verification: updating same line range reuses m1 but increments rev.
  await saveMark("old comment");
  const cap1 = await ed.call({ op: "marks_full" });
  assert.equal(cap1.ok, true);
  assert.equal(cap1.source, "marks");
  assert.equal(Number.isInteger(cap1.pid), true);
  assert.equal(cap1.items.length, 1);
  assert.equal(cap1.items[0].id, "m1");
  assert.equal(Number.isInteger(cap1.items[0].rev), true);
  const oldRev = cap1.items[0].rev;

  await saveMark("new comment");
  const cap2 = await ed.call({ op: "marks_full" });
  assert.equal(cap2.items[0].id, "m1");
  assert.ok(cap2.items[0].rev > oldRev);

  // Clearing with old rev skips m1 and leaves "new comment" intact!
  const staleRevClear = await ed.call({
    op: "marks_clear",
    items: [{ id: "m1", rev: oldRev }],
    pid: cap1.pid,
  });
  assert.deepEqual(staleRevClear, { ok: true, removed: 0, skipped: 1 });
  const afterStaleRev = await ed.call({ op: "marks_full" });
  assert.equal(afterStaleRev.source, "marks");
  assert.equal(afterStaleRev.items[0].comment, "new comment");

  // Clearing with a wrong pid is refused ("stale editor instance") and leaves the mark intact!
  const wrongPidClear = await ed.call({
    op: "marks_clear",
    items: [{ id: "m1", rev: cap2.items[0].rev }],
    pid: cap1.pid + 99999,
  });
  assert.deepEqual(wrongPidClear, { error: "stale editor instance" });
  assert.equal((await ed.call({ op: "marks_full" })).items[0].comment, "new comment");

  // 2. End-to-end addMarksToSnippets where user updates the mark while disk write runs.
  const { addMarksToSnippets, createSnippetStore } = await import("../snippet-store.js");
  const scratchDir = place.at("scratch");
  let midFlightUpdated = false;
  const store = createSnippetStore({
    readTextFile: async (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
    writeTextFile: async (p, text, expected) => {
      if (!midFlightUpdated) {
        midFlightUpdated = true;
        await saveMark("updated mid-flight");
      }
      return casWriteFile(p, text, expected);
    },
    exec: ed.execFn,
  });

  const addRes = await addMarksToSnippets({
    store,
    ask: (req) => ed.call(req),
    dir: scratchDir,
    spaceKey: "mr1",
    spaceName: "MR1",
  });
  assert.equal(addRes.ok, true);
  assert.equal(addRes.added, 1);
  assert.equal(addRes.skippedMarks, 1);
  assert.match(addRes.clearNotice, /1 mark changed while saving/i);

  // Old comment reached snippets.json, while updated comment survived in Neovim!
  const savedItems = store.stateFor("mr1", scratchDir).items;
  assert.equal(savedItems.length, 1);
  assert.ok(savedItems[0].text.includes("new comment"));
  const remaining = await ed.call({ op: "marks_full" });
  assert.equal(remaining.source, "marks");
  assert.equal(remaining.items.length, 1);
  assert.equal(remaining.items[0].comment, "updated mid-flight");

  // Clearing with the latest rev removes it cleanly.
  const finalClear = await ed.call({
    op: "marks_clear",
    items: [{ id: remaining.items[0].id, rev: remaining.items[0].rev }],
    pid: remaining.pid,
  });
  assert.deepEqual(finalClear, { ok: true, removed: 1, skipped: 0 });
  assert.equal((await ed.call({ op: "marks_full" })).source, "pickr");

  await ed.end();
});
