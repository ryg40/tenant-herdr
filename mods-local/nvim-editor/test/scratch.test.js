// node --test mods-local/nvim-editor/test/scratch.test.js
// Headless Neovim integration tests for scratch.lua: start page, autosave, external reload/conflict,
// and quit rules (:q, :wq, :x, ZZ, :q!, ZQ, splits, :qa).
// Optional env vars:
//   TENANT_EDITOR_TEST_NVIM          alternate nvim binary (e.g. nvim 0.13.0)
//   TENANT_EDITOR_TEST_LAZY_CONFIG   XDG_CONFIG_HOME containing tenant-herdr-nvim/lazy-lock.json + startup.json
//   TENANT_EDITOR_TEST_LAZY_DATA     XDG_DATA_HOME containing tenant-herdr-nvim/lazy/*
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRpc } from "../../_lib/editor/rpc.js";
import { stateOf } from "../../_lib/editor/state-read.js";
import { feedKeysExpr, luaEvalExpr } from "./nvim-expr.js";

const NVIM = process.env.TENANT_EDITOR_TEST_NVIM || "nvim";
const PLUGIN = fileURLToPath(new URL("../nvim", import.meta.url));
const INIT_LUA = join(PLUGIN, "init.lua");
const LAZY_CONFIG = process.env.TENANT_EDITOR_TEST_LAZY_CONFIG || "";
const LAZY_DATA = process.env.TENANT_EDITOR_TEST_LAZY_DATA || "";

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

const run = (args, env) => new Promise((done) => {
  execFile(NVIM, args, { env, encoding: "utf8", timeout: 10_000 }, (error, stdout, stderr) => done({
    code: error ? error.code ?? 1 : 0, stdout, stderr,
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

function harness(t, { key = "k1", scratchName = "scratch-k1.md", scratchPath: customScratchPath = null, lazyvim = false, waitForScratch = true, fsizeLimit = null, nvimArgs = [] } = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "sc-"));
  const at = (...names) => join(base, ...names);
  for (const name of ["c", "d", "s", "h", "r", "home", "work", "scratch"]) mkdirSync(at(name));
  const socket = at("r", `${key}.sock`);
  const scratchPath = customScratchPath || at("scratch", scratchName);
  const env = {
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    HOME: at("home"),
    NVIM_APPNAME: "tenant-herdr-nvim",
    XDG_CONFIG_HOME: lazyvim && LAZY_CONFIG ? LAZY_CONFIG : at("c"),
    XDG_DATA_HOME: lazyvim && LAZY_DATA ? LAZY_DATA : at("d"),
    XDG_STATE_HOME: at("s"),
    XDG_CACHE_HOME: at("h"),
    XDG_RUNTIME_DIR: at("r"),
    TENANT_EDITOR_KEY: key,
    TENANT_EDITOR_SPACE: key,
    TENANT_EDITOR_STATE: at("state", `${key}.json`),
    TENANT_EDITOR_FEATURES: JSON.stringify({ enabled: true, lazyvim }),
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
    at, env, scratchPath, read,
    async start() {
      const args = lazyvim
        ? ["--headless", ...nvimArgs, "-u", INIT_LUA, "--listen", socket]
        : ["--headless", "--clean", ...nvimArgs, "-u", INIT_LUA, "--listen", socket];
      const child = fsizeLimit != null
        ? spawn("python3", [
          "-c",
          "import os, resource, signal, sys; signal.signal(signal.SIGXFSZ, signal.SIG_IGN); lim = int(sys.argv[1]); resource.setrlimit(resource.RLIMIT_FSIZE, (lim, lim)); os.execvp(sys.argv[2], sys.argv[2:])",
          String(fsizeLimit),
          NVIM,
          ...args,
        ], { env, cwd: at("work"), stdio: "ignore" })
        : spawn(NVIM, args, { env, cwd: at("work"), stdio: "ignore" });
      running.add(child);
      const exited = once(child, "exit").then(([code, signal]) => {
        running.delete(child);
        return { code, signal };
      });
      const first = await until(waitForScratch ? "first state with scratch" : "first state", () => {
        const s = read();
        return waitForScratch ? (s?.scratch?.id ? s : null) : (s ? s : null);
      }, 20_000);
      const rpc = createRpc({ execFn: (_, rest) => run(rest, env), socketOf: () => socket });
      return {
        child, exited, first,
        call: (request) => rpc.call(key, request),
        expr: async (text) => (await run(["--server", socket, "--remote-expr", text], env)).stdout,
        keys: async (seq) => {
          await run(["--server", socket, "--remote-expr", feedKeysExpr(seq)], env);
        },
        alive: () => child.exitCode === null && child.signalCode === null,
        async end(signal = "SIGTERM") {
          if (child.exitCode === null && child.signalCode === null) child.kill(signal);
          await exited;
        },
      };
    },
  };
}

test("Ctrl-Z in Normal mode explains the shortcut without suspending the editor", options, async (t) => {
  const ed = await harness(t).start();
  // The server can still answer RPC while the terminal client is suspended.
  await ed.expr("execute('autocmd VimSuspend * let g:suspended = 1')");
  await ed.keys("<C-z>");
  assert.equal(await ed.expr("exists('g:suspended')"), "0", "Ctrl-Z must not trigger VimSuspend");
  assert.equal(await ed.expr("mode()"), "n");
  assert.match(await ed.expr("execute('messages')"), /Ctrl-Z/i);
});

test("start page opens per space, restores session behind scratch, honors open requests, and refuses rpc close", options, async (t) => {
  const p1 = harness(t, { key: "sp1", scratchName: "scratch-alpha.md" });
  const p2 = harness(t, { key: "sp2", scratchName: "scratch-beta.md" });
  writeFileSync(p1.at("work", "a.txt"), "hello a\n");
  writeFileSync(p2.at("work", "b.txt"), "hello b\n");

  const e1 = await p1.start();
  const e2 = await p2.start();

  assert.equal(existsSync(p1.scratchPath), true);
  assert.equal(existsSync(p2.scratchPath), true);
  assert.equal(normalize(e1.first.buffers[0].path), normalize(p1.scratchPath));
  assert.equal(e1.first.buffers[0].current, true);
  assert.equal(e1.first.buffers[0].filetype, "markdown");
  assert.equal(normalize(e2.first.buffers[0].path), normalize(p2.scratchPath));
  assert.equal(e2.first.buffers[0].current, true);

  // RPC close refuses the scratch buffer.
  const closeReply = await e1.call({ op: "close", id: e1.first.scratch.id });
  assert.deepEqual(closeReply, { error: "scratch" });

  // Open another file: it shows as current, while scratch stays pinned at index 0.
  assert.equal((await e1.call({ op: "open", path: p1.at("work", "a.txt") })).ok, true);
  const withOther = await until("a.txt current with scratch first", () => {
    const s = p1.read();
    return s && s.buffers.length === 2
      && normalize(s.buffers[0].path) === normalize(p1.scratchPath) && !s.buffers[0].current
      && normalize(s.buffers[1].path) === normalize(p1.at("work", "a.txt")) && s.buffers[1].current
      ? s : null;
  });
  assert.equal(withOther.buffers[0].id, withOther.scratch.id);

  // Restart Neovim: session loads a.txt too, but scratch is the one that shows.
  await e1.end("SIGTERM");
  const e1Again = await p1.start();
  const restored = await until("session loaded behind scratch", () => {
    const s = p1.read();
    return s && s.buffers.length === 2
      && normalize(s.buffers[0].path) === normalize(p1.scratchPath) && s.buffers[0].current
      && s.buffers.some((b) => normalize(b.path) === normalize(p1.at("work", "a.txt")))
      ? s : null;
  });
  assert.equal(restored.buffers[0].id, restored.scratch.id);
  await e1Again.end();

  // Open request at first start shows that file while keeping scratch pinned first.
  assert.equal((await e2.call({ op: "open", path: p2.at("work", "b.txt") })).ok, true);
  await until("b.txt shown at first start", () => {
    const s = p2.read();
    return s && s.buffers[0].id === s.scratch.id && s.buffers.some((b) => b.current && b.name === "b.txt");
  });
});

test("autosave saves only the scratch page after 1s, on BufLeave, and on VimLeavePre", options, async (t) => {
  const place = harness(t, { key: "as1", scratchName: "scratch-auto.md" });
  writeFileSync(place.at("work", "other.txt"), "original\n");
  const ed = await place.start();

  // Type in insert mode and stay in insert mode; after ~1s it autosaves without leaving insert mode.
  await ed.keys("ihello from insert");
  await until("insert mode active", async () => (await ed.expr("mode()")) === "i");
  await until("autosaved to disk", () => readFileSync(place.scratchPath, "utf8").trim() === "hello from insert", 5_000);
  assert.equal(await ed.expr("mode()"), "i", "autosave keeps insert mode");
  const afterAuto = await until("saved_at published", () => {
    const s = place.read();
    return s?.scratch?.saved_at && !s.buffers[0].modified ? s : null;
  });
  assert.ok(afterAuto.scratch.saved_at > 0);
  await ed.keys("<Esc>");

  // Edit scratch and immediately leave buffer (open other.txt): saves on BufLeave without waiting 1s.
  await ed.expr("setline(1, 'saved on leave')");
  assert.equal((await ed.call({ op: "open", path: place.at("work", "other.txt") })).ok, true);
  await until("saved on BufLeave", () => readFileSync(place.scratchPath, "utf8").trim() === "saved on leave", 1_500);

  // Other files do NOT autosave after 1.5s.
  await ed.expr("setline(1, 'unsaved other')");
  await sleep(1_500);
  assert.equal(readFileSync(place.at("work", "other.txt"), "utf8"), "original\n");
  assert.equal(await ed.expr("&modified"), "1");

  // Save scratch on VimLeavePre when exiting with :qa!.
  await ed.call({ op: "buffer", id: afterAuto.scratch.id });
  await ed.expr("setline(1, 'saved on exit')");
  await ed.keys(":qa!<CR>");
  await ed.exited;
  assert.equal(readFileSync(place.scratchPath, "utf8").trim(), "saved on exit");
});

async function runQuitRuleSuite(t, { lazyvim }) {
  const place = harness(t, { key: lazyvim ? "ql1" : "qp1", scratchName: "scratch-quit.md", lazyvim });
  const fileA = place.at("work", "a.txt");
  writeFileSync(fileA, "base\n");
  const ed = await place.start();
  if (lazyvim) {
    assert.equal(await ed.expr("luaeval('package.loaded[\"lazyvim.config\"] and package.loaded[\"lazyvim.config\"].did_init or false')"), "true");
    assert.equal(await ed.expr("&confirm"), "1");
  }

  const waitFileAOpen = (label) => until(label, async () => {
    const s = place.read();
    const other = s && s.buffers.length === 2
      && s.buffers[0].id === s.scratch.id && !s.buffers[0].current
      ? s.buffers.find((b) => normalize(b.path) === normalize(fileA) && b.current)
      : null;
    return other && (await ed.expr("expand('%:t')")) === "a.txt" ? other.id : null;
  });

  const waitScratchAfterQuit = (label, closedBufId) => until(label, async () => {
    const s = place.read();
    if (!s || s.buffers.length !== 1 || s.buffers[0].id !== s.scratch.id || !s.buffers[0].current) {
      return false;
    }
    return (await ed.expr(`expand('%:t') ==# 'scratch-quit.md' && winnr('$') == 1 && !buflisted(${closedBufId})`)) === "1";
  });

  // 1. Open a.txt, change it, :q -> E37 error, file stays modified, disk unchanged.
  assert.equal((await ed.call({ op: "open", path: fileA })).ok, true);
  let fileABufId = await waitFileAOpen("a.txt published before :q");
  await ed.expr("setline(1, 'dirty q')");
  await ed.expr("let v:errmsg = ''");
  await ed.keys(":q<CR>");
  await until("E37 on :q", async () => (await ed.expr("v:errmsg")).includes("E37"));
  assert.equal(ed.alive(), true);
  assert.equal(await ed.expr("expand('%:t')"), "a.txt");
  assert.equal(await ed.expr("&modified"), "1");
  assert.equal(readFileSync(fileA, "utf8"), "base\n");
  if (lazyvim) assert.equal(await ed.expr("&confirm"), "1", "confirm restored after E37");

  // 2. :wq writes file, closes buffer, shows scratch.
  await ed.keys(":wq<CR>");
  await waitScratchAfterQuit("scratch shown after :wq", fileABufId);
  assert.equal(readFileSync(fileA, "utf8"), "dirty q\n");

  // 3. :x writes file, closes buffer, shows scratch.
  assert.equal((await ed.call({ op: "open", path: fileA })).ok, true);
  fileABufId = await waitFileAOpen("a.txt published before :x");
  await ed.expr("setline(1, 'saved x')");
  await ed.keys(":x<CR>");
  await waitScratchAfterQuit("scratch shown after :x", fileABufId);
  assert.equal(readFileSync(fileA, "utf8"), "saved x\n");

  // 4. ZZ writes file, closes buffer, shows scratch.
  assert.equal((await ed.call({ op: "open", path: fileA })).ok, true);
  fileABufId = await waitFileAOpen("a.txt published before ZZ");
  await ed.expr("setline(1, 'saved ZZ')");
  await ed.keys("ZZ");
  await waitScratchAfterQuit("scratch shown after ZZ", fileABufId);
  assert.equal(readFileSync(fileA, "utf8"), "saved ZZ\n");

  // 5. :q! drops changes, closes buffer, shows scratch.
  assert.equal((await ed.call({ op: "open", path: fileA })).ok, true);
  fileABufId = await waitFileAOpen("a.txt published before :q!");
  await ed.expr("setline(1, 'discarded qbang')");
  await ed.keys(":q!<CR>");
  await waitScratchAfterQuit("scratch shown after :q!", fileABufId);
  assert.equal(readFileSync(fileA, "utf8"), "saved ZZ\n");

  // 6. ZQ drops changes, closes buffer, shows scratch.
  assert.equal((await ed.call({ op: "open", path: fileA })).ok, true);
  fileABufId = await waitFileAOpen("a.txt published before ZQ");
  await ed.expr("setline(1, 'discarded ZQ')");
  await ed.keys("ZQ");
  await waitScratchAfterQuit("scratch shown after ZQ", fileABufId);
  assert.equal(readFileSync(fileA, "utf8"), "saved ZZ\n");

  // 7. Split: :q closes only the split, does not hide.
  await ed.expr(`execute('vsplit ' . fnameescape(${JSON.stringify(fileA)}))`);
  await until("two windows", async () => Number(await ed.expr("winnr('$')")) === 2);
  await ed.keys(":q<CR>");
  await until("one window after closing split", async () => Number(await ed.expr("winnr('$')")) === 1);
  assert.equal(place.read().scratch.hide, 0);
  assert.equal(await ed.expr("expand('%:t')"), "scratch-quit.md");

  // 8. :q on scratch page saves, keeps Neovim alive, bumps hide, preserves cursor.
  await ed.expr("setline(1, ['line one', 'line two'])");
  await ed.expr("cursor(2, 5)");
  await ed.keys(":q<CR>");
  await until("hide=1 after :q on scratch", () => place.read()?.scratch?.hide === 1);
  assert.equal(ed.alive(), true);
  assert.equal(readFileSync(place.scratchPath, "utf8"), "line one\nline two\n");
  assert.equal(await ed.expr("string(getcurpos()[1:2])"), "[2, 5]");

  // 9. :q! on scratch page ALSO saves, keeps Neovim alive, bumps hide.
  await ed.expr("setline(1, 'saved on qbang')");
  await ed.keys(":q!<CR>");
  await until("hide=2 after :q! on scratch", () => place.read()?.scratch?.hide === 2);
  assert.equal(ed.alive(), true);
  assert.equal(readFileSync(place.scratchPath, "utf8"), "saved on qbang\nline two\n");

  // 10. ZZ on scratch page saves, keeps Neovim alive, bumps hide.
  await ed.expr("setline(1, 'saved on ZZ')");
  await ed.keys("ZZ");
  await until("hide=3 after ZZ on scratch", () => place.read()?.scratch?.hide === 3);
  assert.equal(ed.alive(), true);
  assert.equal(readFileSync(place.scratchPath, "utf8"), "saved on ZZ\nline two\n");

  // 11. :qa ends Neovim cleanly.
  await ed.keys(":qa<CR>");
  await ed.exited;
  assert.equal(ed.alive(), false);
}

test("quit rules hold with plain Neovim (lazyvim off)", options, async (t) => {
  await runQuitRuleSuite(t, { lazyvim: false });
});

test("quit rules hold with LazyVim on", {
  skip: missing() || (!LAZY_CONFIG || !LAZY_DATA ? "set TENANT_EDITOR_TEST_LAZY_CONFIG and TENANT_EDITOR_TEST_LAZY_DATA to run" : false),
  timeout: 60_000,
}, async (t) => {
  await runQuitRuleSuite(t, { lazyvim: true });
});

test("external edits reload when clean and pause autosave without data loss when both changed", options, async (t) => {
  const place = harness(t, { key: "cf1", scratchName: "scratch-conflict.md" });
  writeFileSync(place.scratchPath, "v1\n");
  const ed = await place.start();

  // Clean buffer reloads external disk changes automatically.
  writeFileSync(place.scratchPath, "v2 from outside\n");
  await until("buffer reloaded external edit", async () => (await ed.expr("getline(1)")) === "v2 from outside", 4_000);
  assert.equal(await ed.expr("&modified"), "0");

  // Both buffer and disk change: nothing overwritten, autosave stops, conflict reported.
  await ed.expr("setline(1, 'local unsaved draft')");
  writeFileSync(place.scratchPath, "external concurrent edit\n");
  await until("conflict detected", () => place.read()?.scratch?.conflict === true, 4_000);
  await sleep(1_400);
  assert.equal(readFileSync(place.scratchPath, "utf8"), "external concurrent edit\n", "disk file not overwritten");
  assert.equal(await ed.expr("getline(1)"), "local unsaved draft", "buffer text not lost");

  // :q during conflict neither overwrites disk nor hides.
  await ed.expr("execute('let v:errmsg = \"\" | messages clear')");
  await ed.keys(":q<CR>");
  await until("conflict refusal shown after :q", async () => {
    const errmsg = (await ed.expr("v:errmsg")).trim();
    const msgs = await ed.expr("execute('messages')");
    return (errmsg.length > 0 || /conflict|:e!|:w!|refus/i.test(msgs))
      && Number(await ed.expr("winnr('$')")) === 1;
  }, 3_000);
  await sleep(150);
  assert.equal(ed.alive(), true);
  assert.equal(Number(await ed.expr("winnr('$')")), 1);
  assert.equal(await ed.expr("expand('%:t')"), "scratch-conflict.md");
  assert.equal(readFileSync(place.scratchPath, "utf8"), "external concurrent edit\n");
  assert.equal(await ed.expr("getline(1)"), "local unsaved draft");
  assert.equal(await ed.expr("&modified"), "1");
  assert.equal(place.read().scratch.hide, 0);

  // :e! resolves conflict by reloading disk and resumes autosave.
  await ed.keys(":e!<CR>");
  await until("conflict cleared after :e!", () => place.read()?.scratch?.conflict === false);
  assert.equal(await ed.expr("getline(1)"), "external concurrent edit");

  await ed.expr("setline(1, 'autosaved after reload')");
  await until("autosave resumed after :e!", () => readFileSync(place.scratchPath, "utf8").trim() === "autosaved after reload", 4_000);

  // Conflict again, resolved by :w! (overwrites disk and resumes autosave).
  await ed.expr("setline(1, 'local wins')");
  writeFileSync(place.scratchPath, "other external\n");
  await until("second conflict detected", () => place.read()?.scratch?.conflict === true, 4_000);
  await ed.keys(":w!<CR>");
  await until("conflict cleared after :w!", () => place.read()?.scratch?.conflict === false);
  assert.equal(readFileSync(place.scratchPath, "utf8").trim(), "local wins");
});

test(":saveas and :file detach the renamed buffer and restore scratch pin and role", options, async (t) => {
  const place = harness(t, { key: "rn1", scratchName: "scratch-rename.md" });
  writeFileSync(place.scratchPath, "initial scratch\n");
  const ed = await place.start();
  const origId = ed.first.scratch.id;
  const saveasTarget = place.at("work", "other-saveas.md");
  const fileTarget = place.at("work", "other-file.md");

  // 1. :saveas renames the current buffer to another file; detach it and restore scratch role & pin.
  await ed.expr("setline(1, 'saved copy')");
  await ed.expr(`execute('saveas ' . fnameescape(${JSON.stringify(saveasTarget)}))`);
  assert.equal(readFileSync(saveasTarget, "utf8"), "saved copy\n");
  assert.equal(readFileSync(place.scratchPath, "utf8"), "initial scratch\n");

  const afterSaveas = await until("scratch role moved off renamed buffer after :saveas", () => {
    const s = place.read();
    return s && s.scratch?.id && s.scratch.id !== origId
      && s.buffers[0]?.id === s.scratch.id
      && normalize(s.buffers[0].path) === normalize(place.scratchPath)
      ? s : null;
  }, 3_000);
  const secondId = afterSaveas.scratch.id;

  // Editing the renamed buffer must NOT autosave to other-saveas.md (neither on timer nor BufLeave).
  await ed.expr("setline(1, 'local unsaved on saveas target')");
  await sleep(1_400);
  assert.equal(readFileSync(saveasTarget, "utf8"), "saved copy\n", "autosave must not write renamed :saveas buffer");
  assert.equal(await ed.expr("&modified"), "1");
  await ed.call({ op: "buffer", id: secondId });
  await sleep(200);
  assert.equal(readFileSync(saveasTarget, "utf8"), "saved copy\n", "BufLeave must not write renamed :saveas buffer");
  assert.equal(readFileSync(place.scratchPath, "utf8"), "initial scratch\n");

  // RPC close refuses the restored scratch buffer, and allows closing the detached buffer once clean.
  assert.deepEqual(await ed.call({ op: "close", id: secondId }), { error: "scratch" });
  await ed.call({ op: "buffer", id: origId });
  await ed.expr("execute('edit!')");
  assert.equal((await ed.call({ op: "close", id: origId })).ok, true);

  // Restored scratch buffer still autosaves to the real scratch file.
  await ed.call({ op: "buffer", id: secondId });
  await ed.expr("setline(1, 'restored scratch edit')");
  await until("restored scratch autosaves", () => readFileSync(place.scratchPath, "utf8").trim() === "restored scratch edit", 4_000);

  // 2. :file renames the scratch buffer without writing; detach it and restore scratch role & pin.
  await ed.expr("setline(1, 'draft for file rename')");
  await ed.expr(`execute('file ' . fnameescape(${JSON.stringify(fileTarget)}))`);

  const afterFile = await until("scratch role moved off renamed buffer after :file", () => {
    const s = place.read();
    return s && s.scratch?.id && s.scratch.id !== secondId
      && s.buffers[0]?.id === s.scratch.id
      && normalize(s.buffers[0].path) === normalize(place.scratchPath)
      ? s : null;
  }, 3_000);

  await sleep(1_400);
  assert.equal(existsSync(fileTarget), false, "autosave must not create or write :file target");
  await ed.call({ op: "buffer", id: afterFile.scratch.id });
  await sleep(200);
  assert.equal(existsSync(fileTarget), false, "BufLeave must not create or write :file target");
  assert.equal(readFileSync(place.scratchPath, "utf8").trim(), "restored scratch edit");

  // Restored scratch buffer after :file still autosaves to scratch_path.
  await ed.expr("setline(1, 'scratch after file')");
  await until("scratch after :file autosaves", () => readFileSync(place.scratchPath, "utf8").trim() === "scratch after file", 4_000);
});

test("second writer between Neovim write and save snapshot reloads clean buffer or marks conflict when modified", options, async (t) => {
  const place = harness(t, { key: "rc1", scratchName: "scratch-race.md" });
  writeFileSync(place.scratchPath, "v0\n");
  const ed = await place.start();

  // Case A: clean buffer after Neovim writes and a second writer immediately overwrites the file.
  const hookClean = `
    (function()
      local p = _A
      vim.api.nvim_create_autocmd("BufWritePost", {
        once = true,
        callback = function()
          local f = assert(io.open(p, "wb"))
          f:write("external clean\\n")
          f:close()
        end,
      })
      vim.api.nvim_buf_set_lines(0, 0, -1, false, { "local clean" })
      return require("tenant_editor.scratch").save()
    end)()
  `;
  await ed.expr(luaEvalExpr(hookClean, place.scratchPath));
  await until("clean buffer reloads interleaved external write", async () => (await ed.expr("getline(1)")) === "external clean", 3_000);
  assert.equal(readFileSync(place.scratchPath, "utf8"), "external clean\n");
  assert.equal(await ed.expr("&modified"), "0");
  assert.equal(place.read().scratch.conflict, false);

  // Autosave still works cleanly after reload.
  await ed.expr("setline(1, 'after reload')");
  await until("autosave works after interleaved reload", () => readFileSync(place.scratchPath, "utf8").trim() === "after reload", 4_000);

  // Case B: modified buffer after Neovim writes and a second writer overwrites disk -> conflict, autosave stops.
  const hookDirty = `
    (function()
      local p = _A
      vim.api.nvim_create_autocmd("BufWritePost", {
        once = true,
        callback = function(ev)
          local f = assert(io.open(p, "wb"))
          f:write("external dirty\\n")
          f:close()
          vim.api.nvim_buf_set_lines(ev.buf, 0, -1, false, { "local dirty after write" })
        end,
      })
      vim.api.nvim_buf_set_lines(0, 0, -1, false, { "local before dirty write" })
      return require("tenant_editor.scratch").save()
    end)()
  `;
  const saveRes = await ed.expr(luaEvalExpr(hookDirty, place.scratchPath));
  assert.equal(saveRes, "false");
  await until("conflict marked on modified post-write mismatch", () => place.read()?.scratch?.conflict === true, 3_000);
  await sleep(1_400);
  assert.equal(readFileSync(place.scratchPath, "utf8"), "external dirty\n", "autosave stopped and kept external disk text");
  assert.equal(await ed.expr("getline(1)"), "local dirty after write", "buffer kept local modified text");
  assert.equal(await ed.expr("&modified"), "1", "buffer stays marked modified during conflict");

  // Case C: clear conflict with :e!, then second writer overwrites during BufWritePost and user edits right after save() before scheduled reload runs.
  await ed.keys(":e!<CR>");
  await until("conflict cleared before case C", () => place.read()?.scratch?.conflict === false, 3_000);
  const hookAfterReturn = `
    (function()
      local p = _A
      vim.api.nvim_create_autocmd("BufWritePost", {
        once = true,
        callback = function()
          local f = assert(io.open(p, "wb"))
          f:write("external race c\\n")
          f:close()
        end,
      })
      vim.api.nvim_buf_set_lines(0, 0, -1, false, { "local before c" })
      local ok = require("tenant_editor.scratch").save()
      vim.api.nvim_buf_set_lines(0, 0, -1, false, { "local edited right after save" })
      return ok
    end)()
  `;
  assert.equal(await ed.expr(luaEvalExpr(hookAfterReturn, place.scratchPath)), "false");
  await until("conflict marked when edited right after mismatched save", () => place.read()?.scratch?.conflict === true, 3_000);
  await sleep(1_400);
  assert.equal(readFileSync(place.scratchPath, "utf8"), "external race c\n", "autosave stopped after immediate post-save edit");
  assert.equal(await ed.expr("getline(1)"), "local edited right after save");
});

test("repeated synchronous :q with hidden and confirm true preserves both options", options, async (t) => {
  const place = harness(t, { key: "rq1", scratchName: "scratch-repq.md" });
  const fileA = place.at("work", "dirty.txt");
  writeFileSync(fileA, "base\n");
  const ed = await place.start();

  assert.equal((await ed.call({ op: "open", path: fileA })).ok, true);
  await ed.expr("setline(1, 'unsaved text')");

  const doubleQuit = `
    (function()
      vim.o.hidden = true
      vim.o.confirm = true
      local ok1, err1 = pcall(vim.cmd, "q")
      local ok2, err2 = pcall(vim.cmd, "q")
      return vim.json.encode({ ok1 = ok1, err1 = tostring(err1), ok2 = ok2, err2 = tostring(err2) })
    end)()
  `;
  const res = JSON.parse(await ed.expr(luaEvalExpr(doubleQuit)));
  assert.equal(res.ok1, false);
  assert.match(res.err1, /E37/);
  assert.equal(res.ok2, false);
  assert.match(res.err2, /E37/);

  // Wait for scheduled callbacks to run and check both options are restored to true.
  await until("hidden and confirm restored after repeated :q", async () =>
    (await ed.expr("&hidden")) === "1" && (await ed.expr("&confirm")) === "1", 3_000);
  assert.equal(await ed.expr("&hidden"), "1", "hidden must remain true after repeated :q");
  assert.equal(await ed.expr("&confirm"), "1", "confirm must remain true after repeated :q");
  assert.equal(ed.alive(), true);
  assert.equal(await ed.expr("expand('%:t')"), "dirty.txt");
  assert.equal(await ed.expr("&modified"), "1");
  assert.equal(readFileSync(fileA, "utf8"), "base\n");
});

test("FileChangedShell applies only to scratch so ordinary files keep Vim W12 warning on :checktime", options, async (t) => {
  const place = harness(t, { key: "fc1", scratchName: "scratch-fcs.md" });
  const ordinary = place.at("work", "ordinary.txt");
  writeFileSync(ordinary, "v1\n");
  const ed = await place.start();

  // Open an ordinary file, modify it, change it externally, and run :checktime -> Vim W12 warning fires.
  assert.equal((await ed.call({ op: "open", path: ordinary })).ok, true);
  await ed.expr("setline(1, 'local ordinary edit')");
  writeFileSync(ordinary, "external ordinary edit\n");
  const future = new Date(Date.now() + 5_000);
  utimesSync(ordinary, future, future);

  const checkLua = `
    (function()
      vim.v.warningmsg = ""
      vim.fn.execute("checktime")
      return vim.v.warningmsg
    end)()
  `;
  const warning = await ed.expr(luaEvalExpr(checkLua));
  assert.match(warning, /W12/, "ordinary modified file must keep Vim's W12 warning on :checktime");
  assert.equal(await ed.expr("getline(1)"), "local ordinary edit");
  assert.equal(await ed.expr("&modified"), "1");
  assert.equal(readFileSync(ordinary, "utf8"), "external ordinary edit\n");

  // A buffer renamed off scratch with :saveas! also keeps Vim's W12 warning on :checktime.
  const renamed = place.at("work", "renamed.md");
  await ed.call({ op: "buffer", id: ed.first.scratch.id });
  await ed.expr("setline(1, 'renamed base')");
  await ed.expr(`execute('saveas! ' . fnameescape(${JSON.stringify(renamed)}))`);
  await ed.expr("setline(1, 'local renamed edit')");
  writeFileSync(renamed, "external renamed edit\n");
  const later = new Date(Date.now() + 10_000);
  utimesSync(renamed, later, later);
  const renamedWarn = await ed.expr(luaEvalExpr(checkLua));
  assert.match(renamedWarn, /W12/, "renamed former scratch buffer must keep Vim's W12 warning on :checktime");
  assert.equal(await ed.expr("getline(1)"), "local renamed edit");
  assert.equal(await ed.expr("&modified"), "1");
  assert.equal(readFileSync(renamed, "utf8"), "external renamed edit\n");
});

test("scratch.lua refuses invalid scratch names and symlinks outside the resolved scratch folder", options, async (t) => {
  // Fixture 1: snippets.json as TENANT_EDITOR_SCRATCH -> refused, not opened or overwritten.
  {
    const place = harness(t, { key: "fx1", scratchName: "snippets.json", waitForScratch: false });
    const orig = JSON.stringify({ v: 1, spaces: {} }) + "\n";
    writeFileSync(place.scratchPath, orig);
    const ed = await place.start();
    await sleep(250);
    const st = place.read();
    assert.equal(st.scratch, null, "snippets.json must not activate scratch");
    assert.equal(readFileSync(place.scratchPath, "utf8"), orig);
    await ed.end();
  }

  // Fixture 2: symlink pointing outside the resolved scratch folder -> refused before open.
  {
    const place = harness(t, { key: "fx2", scratchName: "scratch-escape.md", waitForScratch: false });
    const outsideDir = place.at("outside");
    mkdirSync(outsideDir);
    const outsideFile = join(outsideDir, "secret.md");
    writeFileSync(outsideFile, "outside secret\n");
    symlinkSync(outsideFile, place.scratchPath);
    const ed = await place.start();
    await sleep(250);
    const st = place.read();
    assert.equal(st.scratch, null, "symlink out of scratch folder must not activate scratch");
    assert.equal(st.buffers.some((b) => normalize(b.path) === normalize(outsideFile)), false);
    assert.equal(readFileSync(outsideFile, "utf8"), "outside secret\n");
    await ed.end();
  }

  // Fixture 3: dangling symlink pointing outside the resolved scratch folder -> refused, target not created.
  {
    const place = harness(t, { key: "fx3", scratchName: "scratch-dangling.md", waitForScratch: false });
    const outsideDir = place.at("outside");
    mkdirSync(outsideDir);
    const outsideNew = join(outsideDir, "new-outside.md");
    symlinkSync(outsideNew, place.scratchPath);
    const ed = await place.start();
    await sleep(250);
    assert.equal(place.read().scratch, null, "dangling symlink out of scratch folder must not activate scratch");
    assert.equal(existsSync(outsideNew), false, "dangling symlink target must not be created");
    await ed.end();
  }

  // Fixture 4: symlink to snippets.json inside the scratch folder -> refused.
  {
    const place = harness(t, { key: "fx4", scratchName: "scratch-idxlink.md", waitForScratch: false });
    const idx = place.at("scratch", "snippets.json");
    writeFileSync(idx, '{"v":1,"spaces":{}}\n');
    symlinkSync(idx, place.scratchPath);
    const ed = await place.start();
    await sleep(250);
    assert.equal(place.read().scratch, null, "symlink to snippets.json must not activate scratch");
    assert.equal(readFileSync(idx, "utf8"), '{"v":1,"spaces":{}}\n');
    await ed.end();
  }

  // Fixture 5: scratch file replaced with an outside symlink AFTER opening -> save refuses and leaves target untouched.
  {
    const place = harness(t, { key: "fx5", scratchName: "scratch-swap.md" });
    const outsideDir = place.at("outside");
    mkdirSync(outsideDir);
    const outsideFile = join(outsideDir, "target.md");
    writeFileSync(outsideFile, "keep outside\n");
    writeFileSync(place.scratchPath, "orig\n");
    const ed = await place.start();
    unlinkSync(place.scratchPath);
    symlinkSync(outsideFile, place.scratchPath);
    await ed.expr("setline(1, 'should not overwrite outside')");
    const saved = await ed.expr("luaeval('require(\"tenant_editor.scratch\").save()')");
    assert.equal(saved, "false", "save must refuse when scratch path became an outside symlink");
    await sleep(1_200);
    assert.equal(readFileSync(outsideFile, "utf8"), "keep outside\n");
    await ed.end();
  }

  // Fixture 6: positive control — scratch folder itself is a symlink, scratch file is regular inside the resolved folder.
  {
    const realBase = mkdtempSync(join(realpathSync(tmpdir()), "sc-real-"));
    t.after(() => rmSync(realBase, { recursive: true, force: true, maxRetries: 5 }));
    const realScratch = join(realBase, "real-scratch");
    const linkedScratch = join(realBase, "linked-scratch");
    mkdirSync(realScratch);
    symlinkSync(realScratch, linkedScratch);
    const place = harness(t, { key: "fx6", scratchPath: join(linkedScratch, "scratch-linked-dir.md") });
    const ed = await place.start();
    await ed.expr("setline(1, 'ok inside resolved dir')");
    await until("autosave works when scratch dir itself is a symlink", () =>
      readFileSync(join(realScratch, "scratch-linked-dir.md"), "utf8").trim() === "ok inside resolved dir", 4_000);
    await ed.end();
  }
});

test("link swap on open scratch keeps buffer, window, and Neovim alive on :q!", options, async (t) => {
  const place = harness(t, { key: "sw1", scratchName: "scratch-swapquit.md" });
  const outsideDir = place.at("outside");
  mkdirSync(outsideDir);
  const outsideFile = join(outsideDir, "outside.md");
  writeFileSync(outsideFile, "keep outside\n");
  writeFileSync(place.scratchPath, "base\n");

  const ed = await place.start();
  await ed.expr("setline(1, 'unsaved edit after swap')");
  unlinkSync(place.scratchPath);
  symlinkSync(outsideFile, place.scratchPath);

  await ed.expr("execute('let v:errmsg = \"\" | messages clear')");
  await ed.keys(":q!<CR>");
  await until("refusal shown after :q! on link swap", async () => {
    const errmsg = (await ed.expr("v:errmsg")).trim();
    const msgs = await ed.expr("execute('messages')");
    return (errmsg.length > 0 || /refus|symlink|link/i.test(msgs))
      && Number(await ed.expr("winnr('$')")) === 1;
  }, 3_000);
  await sleep(150);
  assert.equal(ed.alive(), true, ":q! after link swap must keep Neovim alive");
  assert.equal(Number(await ed.expr("winnr('$')")), 1);
  assert.equal(await ed.expr("expand('%:t')"), "scratch-swapquit.md");
  assert.equal(await ed.expr("getline(1)"), "unsaved edit after swap");
  assert.equal(await ed.expr("&modified"), "1");
  assert.equal(place.read().scratch.hide, 0, "refused save must not hide the column before recovery");
  assert.equal(readFileSync(outsideFile, "utf8"), "keep outside\n");
  await ed.end();
});

test("link swap on open scratch refuses forced :wq! while allowing :w copy to another name", options, async (t) => {
  const place = harness(t, { key: "sw2", scratchName: "scratch-swapwq.md" });
  const outsideDir = place.at("outside");
  mkdirSync(outsideDir);
  const outsideFile = join(outsideDir, "outside.md");
  const rescueFile = place.at("work", "rescue.md");
  writeFileSync(outsideFile, "keep outside\n");
  writeFileSync(place.scratchPath, "base\n");

  const ed = await place.start();
  await ed.expr("setline(1, 'unsaved edit before wq')");
  unlinkSync(place.scratchPath);
  symlinkSync(outsideFile, place.scratchPath);

  await ed.expr("execute('let v:errmsg = \"\"')");
  await ed.keys(":wq!<CR>");
  await until("refusal error after :wq! on link swap", async () => (await ed.expr("v:errmsg")).trim().length > 0, 3_000);
  assert.equal(ed.alive(), true, ":wq! after link swap must keep Neovim alive");
  assert.equal(readFileSync(outsideFile, "utf8"), "keep outside\n", ":wq! must not write to symlink target");
  assert.equal(await ed.expr("getline(1)"), "unsaved edit before wq");
  assert.equal(await ed.expr("&modified"), "1");

  // Explicit :w to another file still lets the person rescue the text.
  await ed.expr(`execute('w ' . fnameescape(${JSON.stringify(rescueFile)}))`);
  assert.equal(readFileSync(rescueFile, "utf8"), "unsaved edit before wq\n");
  assert.equal(readFileSync(outsideFile, "utf8"), "keep outside\n");
  await ed.end();
});

test("scratch.lua refuses leaf symlinks in the same folder and hard links at open and write", options, async (t) => {
  // Leaf symlink in the same folder (e.g. scratch-alias.md -> reserved scratch.md) refused at open.
  {
    const place = harness(t, { key: "lf1", scratchName: "scratch-alias.md", waitForScratch: false });
    const reserved = place.at("scratch", "scratch.md");
    writeFileSync(reserved, "reserved original\n");
    symlinkSync(reserved, place.scratchPath);
    const ed = await place.start();
    await sleep(250);
    assert.equal(place.read().scratch, null, "leaf symlink in same folder must not activate scratch");
    assert.equal(readFileSync(reserved, "utf8"), "reserved original\n");
    await ed.end();
  }

  // Hard link added to an open scratch file refused on save and on forced :wq!.
  {
    const place = harness(t, { key: "hl1", scratchName: "scratch-hard.md" });
    const outsideDir = place.at("outside");
    mkdirSync(outsideDir);
    const hardOther = join(outsideDir, "hard-other.md");
    writeFileSync(place.scratchPath, "base hard\n");
    const ed = await place.start();
    linkSync(place.scratchPath, hardOther);
    await ed.expr("setline(1, 'should not write hard link')");
    const saved = await ed.expr("luaeval('require(\"tenant_editor.scratch\").save()')");
    assert.equal(saved, "false", "save must refuse when scratch file has multiple hard links");
    await ed.expr("let v:errmsg = ''");
    await ed.keys(":wq!<CR>");
    await until("refusal error after :wq! on hard link", async () => (await ed.expr("v:errmsg")).trim().length > 0, 3_000);
    assert.equal(ed.alive(), true, ":wq! on hard-linked scratch must keep Neovim alive");
    assert.equal(readFileSync(hardOther, "utf8"), "base hard\n", "hard-linked outside file must stay unchanged");
    assert.equal(await ed.expr("getline(1)"), "should not write hard link");
    await ed.end();
  }
});

test("write race above 2 MiB never reports false success and preserves external or conflicting edits", options, async (t) => {
  const place = harness(t, { key: "lg1", scratchName: "scratch-large.md" });
  writeFileSync(place.scratchPath, "base\n");
  const ed = await place.start();

  // Case A: clean > 2 MiB write raced by external writer in BufWritePost -> returns false, no saved_at, reloads external.
  const raceClean = `
    (function()
      local p = _A
      vim.api.nvim_buf_set_lines(0, 0, -1, false, { string.rep("z", 2100000) })
      vim.api.nvim_create_autocmd("BufWritePost", {
        once = true,
        callback = function()
          local f = assert(io.open(p, "wb"))
          f:write("external large\\n")
          f:close()
        end,
      })
      return require("tenant_editor.scratch").save()
    end)()
  `;
  const saveOk = await ed.expr(luaEvalExpr(raceClean, place.scratchPath));
  assert.equal(saveOk, "false", "raced >2 MiB save must not report success");
  assert.equal(place.read().scratch.saved_at, null, "raced >2 MiB save must not set saved_at");
  const outcome = await until("raced >2 MiB buffer reloads cleanly or keeps modified draft with conflict", async () => {
    const st = place.read();
    const line = await ed.expr("getline(1)");
    const mod = await ed.expr("&modified");
    if (line === "external large" && mod === "0" && st?.scratch?.conflict === false) return "reloaded";
    if (line.length === 2100000 && mod === "1" && st?.scratch?.conflict === true) return "conflict";
    return null;
  }, 3_000);
  assert.equal(readFileSync(place.scratchPath, "utf8"), "external large\n");
  if (outcome === "conflict") {
    await ed.keys(":e!<CR>");
    await until("conflict cleared before normal >2 MiB save", () => place.read()?.scratch?.conflict === false, 3_000);
  }

  // Case B: normal > 2 MiB save without a race succeeds and sets saved_at.
  const normalLarge = `
    (function()
      vim.api.nvim_buf_set_lines(0, 0, -1, false, { string.rep("a", 2100000) })
      return require("tenant_editor.scratch").save()
    end)()
  `;
  assert.equal(await ed.expr(luaEvalExpr(normalLarge)), "true");
  assert.equal(readFileSync(place.scratchPath, "utf8").length, 2100001);
  await until("saved_at published after verified >2 MiB save", () => Number(place.read()?.scratch?.saved_at) > 0, 3_000);
  await ed.end();
});

test(":w newname on a modified scratch page writes a copy without conflict and next edit saves to scratch", options, async (t) => {
  const place = harness(t, { key: "cp1", scratchName: "scratch-copy.md" });
  const copyFile = place.at("work", "copy.md");
  writeFileSync(place.scratchPath, "base\n");
  const ed = await place.start();

  await ed.expr("setline(1, 'draft one')");
  await ed.expr(`execute('w ' . fnameescape(${JSON.stringify(copyFile)}))`);
  assert.equal(readFileSync(copyFile, "utf8"), "draft one\n");
  assert.equal(readFileSync(place.scratchPath, "utf8"), "base\n");
  assert.equal(await ed.expr("&modified"), "1");
  assert.equal(place.read().scratch.conflict, false, ":w copy must not mark scratch in conflict");

  const saved = await ed.expr("luaeval('require(\"tenant_editor.scratch\").save()')");
  assert.equal(saved, "true", "scratch save after :w copy must succeed");
  assert.equal(readFileSync(place.scratchPath, "utf8"), "draft one\n");

  // Next edit autosaves to scratch and leaves the copy unchanged.
  await ed.expr("setline(1, 'draft two')");
  await until("next edit autosaves to scratch", () => readFileSync(place.scratchPath, "utf8") === "draft two\n", 4_000);
  assert.equal(readFileSync(copyFile, "utf8"), "draft one\n", "copy file must remain unchanged");
  await ed.end();
});

test("UTF-16LE with BOM writes exact encoded bytes and lossy Latin-1 refuses without corrupting disk", options, async (t) => {
  // UTF-16LE with BOM round-trips exact UTF-16LE bytes.
  {
    const place = harness(t, { key: "u16", scratchName: "scratch-utf16.md" });
    writeFileSync(place.scratchPath, Buffer.from([0xff, 0xfe, 0x62, 0x00, 0x61, 0x00, 0x73, 0x00, 0x65, 0x00, 0x0a, 0x00]));
    const ed = await place.start();
    assert.equal(await ed.expr("&fileencoding"), "utf-16le");
    assert.equal(await ed.expr("&bomb"), "1");
    await ed.expr("setline(1, 'mine')");
    assert.equal(await ed.expr("luaeval('require(\"tenant_editor.scratch\").save()')"), "true");
    assert.equal(await ed.expr("&modified"), "0");
    assert.deepEqual(
      readFileSync(place.scratchPath),
      Buffer.from([0xff, 0xfe, 0x6d, 0x00, 0x69, 0x00, 0x6e, 0x00, 0x65, 0x00, 0x0a, 0x00]),
    );
    await until("saved_at published for UTF-16LE save", () => Number(place.read()?.scratch?.saved_at) > 0, 3_000);
    await ed.end();
  }

  // Latin-1 writes exact Latin-1 bytes for representable text and refuses lossy edits without touching disk.
  {
    const place = harness(t, { key: "lat", scratchName: "scratch-latin1.md" });
    writeFileSync(place.scratchPath, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const ed = await place.start();
    assert.equal(await ed.expr("&fileencoding"), "latin1");

    await ed.expr("setline(1, 'café résumé')");
    assert.equal(await ed.expr("luaeval('require(\"tenant_editor.scratch\").save()')"), "true");
    const goodLatin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x72, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x0a]);
    assert.deepEqual(readFileSync(place.scratchPath), goodLatin);

    await ed.expr("execute('messages clear')");
    await ed.expr("setline(1, 'café 中文')");
    assert.equal(await ed.expr("luaeval('require(\"tenant_editor.scratch\").save()')"), "false");
    assert.deepEqual(readFileSync(place.scratchPath), goodLatin, "lossy Latin-1 save must leave disk untouched");
    assert.equal(await ed.expr("getline(1)"), "café 中文");
    assert.equal(await ed.expr("&modified"), "1");
    assert.equal(place.read().scratch.conflict, false, "lossy encoding refusal must not mark disk conflict");
    const msgs = await ed.expr("execute('messages')");
    assert.ok(msgs.trim().length > 0, "lossy encoding refusal must report an error");
    assert.equal(msgs.includes(":e!"), false, "lossy encoding refusal must not propose :e!");

    // Switching the buffer to UTF-8 saves the exact UTF-8 bytes cleanly.
    await ed.expr("execute('setlocal fileencoding=utf-8')");
    assert.equal(await ed.expr("luaeval('require(\"tenant_editor.scratch\").save()')"), "true");
    assert.deepEqual(readFileSync(place.scratchPath), Buffer.from("café 中文\n", "utf8"));
    await ed.end();
  }
});

test("short write leaves scratch file untouched, removes temp file, keeps draft modified, and reports write error", options, async (t) => {
  const place = harness(t, { key: "swr", scratchName: "scratch-short.md", fsizeLimit: 8192 });
  const initial = Buffer.from("base\n", "utf8");
  writeFileSync(place.scratchPath, initial);
  const ed = await place.start();

  await ed.expr("execute('setlocal noswapfile')");
  await ed.expr("execute('messages clear')");
  await ed.expr("luaeval('vim.api.nvim_buf_set_lines(0, 0, -1, false, { string.rep(\"x\", 32768) })')");
  assert.equal(await ed.expr("luaeval('require(\"tenant_editor.scratch\").save()')"), "false");

  assert.deepEqual(readFileSync(place.scratchPath), initial, "short write must leave original file untouched");
  assert.deepEqual(readdirSync(place.at("scratch")), ["scratch-short.md"], "failed write must remove temp file");
  assert.equal(Number(await ed.expr("strlen(getline(1))")), 32768);
  assert.equal(await ed.expr("&modified"), "1");
  assert.equal(place.read().scratch.conflict, false, "short write must not mark disk conflict");
  assert.equal(place.read().scratch.saved_at, null);
  const msgs = await ed.expr("execute('messages')");
  assert.ok(msgs.trim().length > 0, "short write must show the write error outside silent");
  assert.equal(msgs.includes(":e!"), false, "short write error must not propose :e!");
  assert.equal(msgs.includes("Disk conflict"), false, "short write error must not show conflict message");

  // Explicit :w on the same short write also raises an error without altering disk or leaving temp files.
  const explicitRes = JSON.parse(await ed.expr(luaEvalExpr(
    '(function() vim.g.after_short = 0; local ok, err = pcall(vim.cmd, "w | let g:after_short = 1"); return vim.json.encode({ ok = ok, after = vim.g.after_short, err = tostring(err) }) end)()'
  )));
  assert.equal(explicitRes.ok, false);
  assert.equal(explicitRes.after, 0);
  assert.equal(explicitRes.err.includes(":e!"), false);
  assert.deepEqual(readFileSync(place.scratchPath), initial);
  assert.deepEqual(readdirSync(place.at("scratch")), ["scratch-short.md"]);
  await ed.end();
});

test("refused explicit write raises a Neovim error and stops chained commands", options, async (t) => {
  const place = harness(t, { key: "exp", scratchName: "scratch-explicit.md" });
  writeFileSync(place.scratchPath, "base\n");
  const ed = await place.start();

  await ed.expr("setline(1, 'local draft')");
  writeFileSync(place.scratchPath, "external\n");
  assert.equal(await ed.expr("luaeval('require(\"tenant_editor.scratch\").save()')"), "false");
  await until("conflict marked before explicit writes", () => place.read()?.scratch?.conflict === true, 3_000);

  // Programmatic :w | next stops after the refused write.
  const chained = JSON.parse(await ed.expr(luaEvalExpr(
    '(function() vim.g.after_cmd = 0; local ok = pcall(vim.cmd, "w | let g:after_cmd = 1"); return vim.json.encode({ ok = ok, after = vim.g.after_cmd }) end)()'
  )));
  assert.equal(chained.ok, false);
  assert.equal(chained.after, 0);

  // Interactive :w | next stops after the refused write.
  await ed.expr("execute('let g:after_keys = 0 | let v:errmsg = \"\"')");
  await ed.keys(":w | let g:after_keys = 1<CR>");
  await until("error raised on refused interactive :w", async () => (await ed.expr("v:errmsg")).trim().length > 0, 3_000);
  assert.equal(await ed.expr("g:after_keys"), "0");
  assert.equal(readFileSync(place.scratchPath, "utf8"), "external\n");
  assert.equal(await ed.expr("getline(1)"), "local draft");
  assert.equal(await ed.expr("&modified"), "1");

  // Refused :wq, :x, and ZZ raise errors and keep Neovim and the draft alive.
  for (const seq of [":wq<CR>", ":x<CR>", "ZZ"]) {
    await ed.expr("execute('let v:errmsg = \"\"')");
    await ed.keys(seq);
    await until(`error raised on refused ${seq}`, async () => (await ed.expr("v:errmsg")).trim().length > 0, 3_000);
    assert.equal(ed.alive(), true, `refused ${seq} must keep Neovim alive`);
    assert.equal(await ed.expr("&modified"), "1");
    assert.equal(readFileSync(place.scratchPath, "utf8"), "external\n");
    assert.equal(place.read().scratch.hide, 0);
  }

  // Forced :w! succeeds and lets the chained command run.
  const forced = JSON.parse(await ed.expr(luaEvalExpr(
    '(function() vim.g.after_force = 0; local ok = pcall(vim.cmd, "w! | let g:after_force = 1"); return vim.json.encode({ ok = ok, after = vim.g.after_force }) end)()'
  )));
  assert.equal(forced.ok, true);
  assert.equal(forced.after, 1);
  assert.equal(readFileSync(place.scratchPath, "utf8"), "local draft\n");
  assert.equal(await ed.expr("&modified"), "0");
  await until("conflict cleared after forced :w!", () => place.read()?.scratch?.conflict === false, 3_000);
  await ed.end();
});

test("one empty line writes one newline while an empty buffer writes zero bytes", options, async (t) => {
  const place = harness(t, { key: "emp", scratchName: "scratch-empty.md" });
  const ed = await place.start();

  // Brand-new empty buffer saves as 0 bytes.
  await ed.expr("execute('w')");
  assert.deepEqual(readFileSync(place.scratchPath), Buffer.alloc(0), "untouched empty buffer must save as 0 bytes");

  // Replacing content with a single empty line writes one newline, matching native Neovim.
  await ed.expr("setline(1, 'base')");
  await ed.expr("execute('w')");
  assert.deepEqual(readFileSync(place.scratchPath), Buffer.from("base\n", "utf8"));

  await ed.expr("setline(1, '')");
  await ed.expr("execute('w')");
  assert.deepEqual(readFileSync(place.scratchPath), Buffer.from([0x0a]), "one empty line must save as 0x0a");
  assert.equal(await ed.expr("&modified"), "0");

  // Deleting the only line produces an empty buffer that saves as 0 bytes.
  await ed.expr("setline(1, 'base')");
  await ed.expr("execute('w')");
  await ed.expr("execute('normal! dd')");
  await ed.expr("execute('w')");
  assert.deepEqual(readFileSync(place.scratchPath), Buffer.alloc(0), "dd-emptied buffer must save as 0 bytes");
  assert.equal(await ed.expr("&modified"), "0");
  await ed.end();
});

test("five scratch saves leave no extra buffers and restore cpoptions", options, async (t) => {
  const place = harness(t, { key: "nb1", scratchName: "scratch-nobufs.md" });
  writeFileSync(place.scratchPath, "base\n");
  const ed = await place.start();

  const initialCpo = await ed.expr("&cpoptions");
  const initialBufs = JSON.parse(await ed.expr("luaeval('vim.json.encode(vim.api.nvim_list_bufs())')"));

  for (let i = 1; i <= 5; i += 1) {
    await ed.expr(`setline(1, 'save ${i}')`);
    await ed.expr("execute('w')");
    assert.equal(readFileSync(place.scratchPath, "utf8"), `save ${i}\n`);
  }

  // Autosave / M.save() also leaves no extra buffer.
  await ed.expr("setline(1, 'save 6')");
  assert.equal(await ed.expr("luaeval('require(\"tenant_editor.scratch\").save()')"), "true");
  assert.equal(readFileSync(place.scratchPath, "utf8"), "save 6\n");

  const afterBufs = JSON.parse(await ed.expr("luaeval('vim.json.encode(vim.api.nvim_list_bufs())')"));
  assert.deepEqual(afterBufs, initialBufs, "five saves must not leave extra buffers");
  assert.equal(await ed.expr("&cpoptions"), initialCpo, "cpoptions must be restored after writes");
  assert.deepEqual(readdirSync(place.at("scratch")), ["scratch-nobufs.md"]);

  // Lossy non-UTF-8 save (round-trip check path) also leaves no extra buffer and restores cpoptions.
  await ed.expr("execute('setlocal fileencoding=latin1')");
  await ed.expr("setline(1, 'café 中文')");
  assert.equal(await ed.expr("luaeval('require(\"tenant_editor.scratch\").save()')"), "false");
  assert.deepEqual(
    JSON.parse(await ed.expr("luaeval('vim.json.encode(vim.api.nvim_list_bufs())')")),
    initialBufs,
    "non-UTF-8 encoding verification must not leave extra buffers",
  );
  assert.equal(await ed.expr("&cpoptions"), initialCpo);
  await ed.end();
});

test("persistent undo writes the scratch undo file and survives restart without failing text saves on undo errors", options, async (t) => {
  const place = harness(t, { key: "un1", scratchName: "scratch-undo.md" });
  const undoDir = place.at("undo");
  mkdirSync(undoDir, { recursive: true });
  const undoArgs = ["--cmd", "set undofile", "--cmd", `set undodir=${undoDir}//`];
  const undoPlace = harness(t, {
    key: "un2",
    scratchName: "scratch-undo.md",
    scratchPath: place.scratchPath,
    nvimArgs: undoArgs,
  });
  writeFileSync(place.scratchPath, "v0\n");

  const ed1 = await undoPlace.start();
  assert.equal(await ed1.expr("&undofile"), "1");
  const undoPath = await ed1.expr(`undofile(${JSON.stringify(place.scratchPath)})`);
  assert.ok(undoPath.startsWith(undoDir), "undofile() must resolve inside the configured undo folder");

  const waitUndoFile = async (label) => {
    // Drain the scheduled post-BufWriteCmd :wundo refresh before statting undoPath:
    // Neovim's :wundo unlinks and recreates the undo file non-atomically.
    const drained = await ed1.expr(
      "luaeval('(function() local done = false; vim.schedule(function() done = true end); return vim.wait(2000, function() return done end, 10) and 1 or 0 end)()')",
    );
    assert.equal(drained, "1", `${label}: scheduled undo refresh must drain`);
    await until(label, () => {
      try {
        return existsSync(undoPath) && statSync(undoPath).size > 0;
      } catch {
        return false;
      }
    }, 2_000);
  };

  // Save via explicit :w, then autosave, then explicit :w right before exit.
  await ed1.expr("execute(['normal! ccv1', 'let &l:undolevels = &l:undolevels'])");
  await ed1.expr("execute('w')");
  assert.equal(readFileSync(place.scratchPath, "utf8"), "v1\n");
  await waitUndoFile("explicit save must write the scratch undo file");

  await ed1.expr("execute(['normal! ccv2', 'let &l:undolevels = &l:undolevels'])");
  await until("autosave writes v2", () => readFileSync(place.scratchPath, "utf8") === "v2\n", 4_000);
  await until("buffer clean after autosave", async () => (await ed1.expr("&modified")) === "0", 2_000);

  await ed1.expr("execute(['normal! ccv3', 'let &l:undolevels = &l:undolevels'])");
  await ed1.expr("execute('w')");
  assert.equal(readFileSync(place.scratchPath, "utf8"), "v3\n");
  await waitUndoFile("second explicit save must write the scratch undo file");

  await ed1.keys(":qa<CR>");
  await ed1.exited;

  // Restart and undo all the way back through saved revisions.
  const ed2 = await undoPlace.start();
  assert.equal(await ed2.expr("getline(1)"), "v3");
  assert.equal(await ed2.expr("&modified"), "0");

  await ed2.expr("execute('undo')");
  assert.equal(await ed2.expr("getline(1)"), "v2");
  assert.equal(await ed2.expr("&modified"), "1", "undoing last saved change must mark buffer modified");

  await ed2.expr("execute('undo')");
  assert.equal(await ed2.expr("getline(1)"), "v1");
  assert.equal(await ed2.expr("&modified"), "1");

  await ed2.expr("execute('undo')");
  assert.equal(await ed2.expr("getline(1)"), "v0");
  assert.equal(await ed2.expr("&modified"), "1");

  await ed2.expr("execute(['redo', 'redo', 'redo'])");
  assert.equal(await ed2.expr("getline(1)"), "v3");
  assert.equal(await ed2.expr("&modified"), "0", "redoing back to saved state must restore unmodified flag");

  // Existing non-undo file at the undo path is not clobbered, and its refusal does not fail the text save.
  writeFileSync(undoPath, "not an undo file\n");
  await ed2.expr("execute(['normal! ccv4', 'let &l:undolevels = &l:undolevels'])");
  const saveAfterBadUndo = JSON.parse(await ed2.expr(luaEvalExpr(
    '(function() vim.g.after_bad_undo = 0; local ok, err = pcall(vim.cmd, "w | let g:after_bad_undo = 1"); return vim.json.encode({ ok = ok, after = vim.g.after_bad_undo, err = tostring(err or "") }) end)()'
  )));
  assert.equal(saveAfterBadUndo.ok, true, "undo write refusal must not fail the text save");
  assert.equal(saveAfterBadUndo.after, 1, "chained command after text save must still run");
  assert.equal(readFileSync(place.scratchPath, "utf8"), "v4\n");
  assert.equal(await ed2.expr("&modified"), "0");
  assert.equal(readFileSync(undoPath, "utf8"), "not an undo file\n", "non-undo file must not be overwritten");
  assert.equal(undoPlace.read().scratch.conflict, false);
  await ed2.end();
});
