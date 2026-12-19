// node --test mods-local/nvim-editor/test/chat-rpc.test.js
// Headless Neovim integration tests for scratch.lua `replace` and `undo_to` RPC ops,
// including all 4 owner example transformations, exact byte-for-byte single-`u` undo,
// stale-tick refusal, post-edit undo refusal, busy-mode refusal, and > 64 KiB private-file transfer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { callWithText, createRpc } from "../../_lib/editor/rpc.js";
import { stateOf } from "../../_lib/editor/state-read.js";
import { feedKeysExpr } from "./nvim-expr.js";

const NVIM = process.env.TENANT_EDITOR_TEST_NVIM || "nvim";
const PLUGIN = fileURLToPath(new URL("../nvim", import.meta.url));
const INIT_LUA = join(PLUGIN, "init.lua");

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

function harness(t, { key = "cr1", scratchName = "scratch-cr1.md" } = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "chatrpc-"));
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

test("ops.replace handles all 4 owner example transformations and single u restores byte for byte", options, async (t) => {
  const place = harness(t, { key: "ex1", scratchName: "scratch-ex1.md" });
  const initialScratch = [
    "#   Project Notes",
    "##   Tasks",
    "- [ ] Task B: read layout notes",
    "- [ ] Task A: fold of the Editor block",
    "- [x] Task C",
    "",
  ].join("\n");
  writeFileSync(place.scratchPath, initialScratch);
  const sibling = place.at("work", "keep-me.txt");
  writeFileSync(sibling, "untouched sibling file\n");

  const ed = await place.start();
  const sbufId = ed.first.scratch.id;

  const transformations = [
    {
      name: "clean up scratch.md markdown formatting",
      after: [
        "# Project Notes",
        "",
        "## Tasks",
        "",
        "- [ ] Task B: read layout notes",
        "- [ ] Task A: fold of the Editor block",
        "- [x] Task C",
      ].join("\n"),
    },
    {
      name: "reorder task list items. task a at top",
      after: [
        "# Project Notes",
        "",
        "## Tasks",
        "",
        "- [ ] Task A: fold of the Editor block",
        "- [ ] Task B: read layout notes",
        "- [x] Task C",
      ].join("\n"),
    },
    {
      name: "Create an inbox section for my ideas so they are stored.",
      after: [
        "# Project Notes",
        "",
        "## Tasks",
        "",
        "- [ ] Task A: fold of the Editor block",
        "- [ ] Task B: read layout notes",
        "- [x] Task C",
        "",
        "## Inbox",
        "",
        "- idea: pin a snippet",
        "- idea: shortcut for Add to Snippets",
      ].join("\n"),
    },
    {
      name: "process inbox items and prioritize",
      after: [
        "# Project Notes",
        "",
        "## Tasks",
        "",
        "- [ ] P1: shortcut for Add to Snippets",
        "- [ ] P2: fold of the Editor block",
        "- [ ] P3: pin a snippet",
        "- [ ] P4: read layout notes",
        "- [x] Task C",
        "",
        "## Inbox",
        "",
        "_Empty_",
      ].join("\n"),
    },
  ];

  for (const step of transformations) {
    const before = await ed.call({ op: "text", id: sbufId });
    assert.equal(before.ok, true, step.name);
    assert.equal(typeof before.instance, "string", step.name);
    assert.ok(before.instance.length > 0, step.name);
    assert.equal(before.buf, sbufId, step.name);

    const rep = await ed.call({
      op: "replace",
      tick: before.tick,
      instance: before.instance,
      buf: before.buf,
      text: step.after,
    });
    assert.equal(rep.ok, true, step.name);
    assert.equal(rep.changed, true, step.name);
    assert.equal(rep.instance, before.instance, step.name);
    assert.equal(rep.buf, sbufId, step.name);
    assert.ok(rep.tick > before.tick, step.name);
    assert.ok(rep.seq > rep.prev_seq, step.name);

    const mid = await ed.call({ op: "text", id: sbufId });
    assert.equal(mid.text, `${step.after}\n`, step.name);
    assert.equal(readFileSync(sibling, "utf8"), "untouched sibling file\n");

    // Pressing single `u` restores the previous buffer byte for byte.
    await ed.keys("u");
    await until(`single u restores before (${step.name})`, async () => {
      const got = await ed.call({ op: "text", id: sbufId });
      return got.ok && got.text === before.text;
    });
    const restored = await ed.call({ op: "text", id: sbufId });
    assert.equal(restored.text, before.text, `byte-for-byte undo failed for ${step.name}`);

    // Re-apply cleanly so the next transformation builds on the updated scratch page.
    const fresh = await ed.call({ op: "text", id: sbufId });
    const reapplied = await ed.call({
      op: "replace",
      tick: fresh.tick,
      instance: fresh.instance,
      buf: fresh.buf,
      text: step.after,
    });
    assert.equal(reapplied.ok, true, step.name);
  }

  await ed.end();
});

test("ops.replace refuses stale tick, empty, NUL, > 1 MiB, and busy mode; ops.undo_to reverts exact edit and refuses after later edit", options, async (t) => {
  const place = harness(t, { key: "ru1", scratchName: "scratch-ru1.md" });
  const otherFile = place.at("work", "other.md");
  writeFileSync(place.scratchPath, "# Original\nline one\n");
  writeFileSync(otherFile, "other buffer\n");

  const ed = await place.start();
  const sbufId = ed.first.scratch.id;

  // 1. User has unsaved edit in scratch -> ops.text reads unsaved text and fresh tick.
  await ed.expr("setline(2, 'unsaved local edit')");
  const snap1 = await ed.call({ op: "text", id: sbufId });
  assert.equal(snap1.ok, true);
  assert.equal(snap1.text, "# Original\nunsaved local edit\n");

  // 2. Typing changes tick -> replace with old tick refuses with "changed" and makes zero edits.
  await ed.expr("setline(2, 'typed during run')");
  assert.equal((await ed.call({ op: "open", path: otherFile })).ok, true);
  assert.equal(await ed.expr("expand('%:t')"), "other.md");

  const staleRes = await ed.call({
    op: "replace",
    tick: snap1.tick,
    instance: snap1.instance,
    buf: snap1.buf,
    text: "# Replaced",
  });
  assert.deepEqual(staleRes, { error: "changed" });
  // Refused replace does not steal focus from other.md or overwrite typed text.
  assert.equal(await ed.expr("expand('%:t')"), "other.md");
  assert.equal((await ed.call({ op: "text", id: sbufId })).text, "# Original\ntyped during run\n");

  // 3. Invalid payloads (missing tick/instance/buf, force bypass, empty, whitespace, NUL) refuse cleanly.
  const snap2 = await ed.call({ op: "text", id: sbufId });
  assert.match((await ed.call({ op: "replace", instance: snap2.instance, buf: snap2.buf, text: "# Missing tick" })).error, /tick/i);
  assert.match((await ed.call({ op: "replace", force: true, instance: snap2.instance, buf: snap2.buf, text: "# Force bypass" })).error, /tick/i);
  assert.match((await ed.call({ op: "replace", tick: snap2.tick, buf: snap2.buf, text: "# Missing inst" })).error, /instance/i);
  assert.match((await ed.call({ op: "replace", tick: snap2.tick, instance: snap2.instance, text: "# Missing buf" })).error, /buf/i);
  assert.deepEqual(
    await ed.call({ op: "replace", tick: snap2.tick, instance: "wrong-instance", buf: snap2.buf, text: "# Wrong inst" }),
    { error: "instance_changed" },
  );
  assert.deepEqual(
    await ed.call({ op: "replace", tick: snap2.tick, instance: snap2.instance, buf: snap2.buf + 99, text: "# Wrong buf" }),
    { error: "changed" },
  );
  assert.match((await ed.call({ op: "replace", tick: snap2.tick, instance: snap2.instance, buf: snap2.buf, text: "" })).error, /empty/i);
  assert.match((await ed.call({ op: "replace", tick: snap2.tick, instance: snap2.instance, buf: snap2.buf, text: "   \n\t  " })).error, /empty/i);
  assert.match((await ed.call({ op: "replace", tick: snap2.tick, instance: snap2.instance, buf: snap2.buf, text: "bad\0nul" })).error, /NUL/i);
  // Refused calls did not steal focus from other.md.
  assert.equal(await ed.expr("expand('%:t')"), "other.md");

  // 4. Busy mode refuses both replace and undo_to.
  await ed.keys("i");
  await until("insert mode", async () => (await ed.expr("mode()")) === "i");
  assert.deepEqual(
    await ed.call({ op: "replace", tick: snap2.tick, instance: snap2.instance, buf: snap2.buf, text: "# Busy" }),
    { error: "busy" },
  );
  assert.deepEqual(
    await ed.call({ op: "undo_to", tick: snap2.tick, seq: 1, prev_seq: 0, instance: snap2.instance, buf: snap2.buf }),
    { error: "busy" },
  );
  await ed.keys("<Esc>");
  await until("normal mode", async () => (await ed.expr("mode()")) === "n");

  // 5. Explicit Apply with fresh identity succeeds, shows scratch page, autosaves, and undo_to reverts even after autosave!
  const applied = await ed.call({
    op: "replace",
    tick: snap2.tick,
    instance: snap2.instance,
    buf: snap2.buf,
    text: "# Applied\nnew body",
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.instance, snap2.instance);
  assert.equal(applied.buf, snap2.buf);
  assert.equal(await ed.expr("expand('%:t')"), "scratch-ru1.md");
  await until("autosave wrote applied scratch", () => readFileSync(place.scratchPath, "utf8") === "# Applied\nnew body\n", 4_000);

  const undone = await ed.call({
    op: "undo_to",
    tick: applied.tick,
    seq: applied.seq,
    prev_seq: applied.prev_seq,
    instance: applied.instance,
    buf: applied.buf,
  });
  assert.equal(undone.ok, true);
  assert.equal(undone.instance, applied.instance);
  assert.equal(undone.buf, applied.buf);
  assert.equal((await ed.call({ op: "text", id: sbufId })).text, snap2.text);
  await until("autosave wrote undone scratch", () => readFileSync(place.scratchPath, "utf8") === "# Original\ntyped during run\n", 4_000);

  // 6. Apply again, then make a later manual edit -> undo_to MUST refuse with "changed" and keep later edit intact!
  const snap3 = await ed.call({ op: "text", id: sbufId });
  const applied2 = await ed.call({
    op: "replace",
    tick: snap3.tick,
    instance: snap3.instance,
    buf: snap3.buf,
    text: "# Second Apply\nline 2",
  });
  assert.equal(applied2.ok, true);
  await ed.expr("append('$', 'manual later line')");
  const afterManual = await ed.call({ op: "text", id: sbufId });
  assert.equal(afterManual.text, "# Second Apply\nline 2\nmanual later line\n");

  const refusedUndo = await ed.call({
    op: "undo_to",
    tick: applied2.tick,
    seq: applied2.seq,
    prev_seq: applied2.prev_seq,
    instance: applied2.instance,
    buf: applied2.buf,
  });
  assert.deepEqual(refusedUndo, { error: "changed" });
  assert.equal((await ed.call({ op: "text", id: sbufId })).text, "# Second Apply\nline 2\nmanual later line\n");

  await ed.end();
});

test("ops.replace handles > 64 KiB private-file transfer cleanly, cleans up temp dir, and reverts in one undo", options, async (t) => {
  const place = harness(t, { key: "lg1", scratchName: "scratch-lg1.md" });
  writeFileSync(place.scratchPath, "# Short original\n");
  const ed = await place.start();
  const sbufId = ed.first.scratch.id;
  const before = await ed.call({ op: "text", id: sbufId });
  assert.equal(before.ok, true);

  const bigLines = Array.from({ length: 1600 }, (_, i) => `- [ ] Task ${String(i + 1).padStart(4, "0")}: ${"x".repeat(50)}`);
  const bigText = `# Large Scratch\n${bigLines.join("\n")}`;
  assert.ok(Buffer.byteLength(bigText, "utf8") > 80 * 1024);

  const writeTextFile = async (filePath, text, expected) => {
    assert.equal(expected, null);
    writeFileSync(filePath, text, { encoding: "utf8", flag: "wx" });
    return null;
  };

  const rep = await callWithText({
    call: (req) => ed.call(req),
    execFn: ed.execFn,
    writeTextFile,
    runDir: place.runDir,
    op: "replace",
    text: bigText,
    args: { tick: before.tick, instance: before.instance, buf: before.buf },
  });
  assert.equal(rep.ok, true);
  assert.equal(rep.changed, true);

  // No leftover transfer dirs/files in runDir (only the Neovim socket).
  const leftover = readdirSync(place.runDir).filter((name) => name.startsWith(".rpc-xfer-"));
  assert.deepEqual(leftover, []);

  const after = await ed.call({ op: "text", id: sbufId });
  assert.equal(after.text, `${bigText}\n`);
  await until("autosave wrote >64 KiB scratch", () => readFileSync(place.scratchPath, "utf8") === `${bigText}\n`, 4_000);

  // One `u` restores exact original content byte for byte on buffer AND disk after autosave.
  await ed.keys("u");
  await until("single u restores original after >64 KiB replace", async () => {
    const got = await ed.call({ op: "text", id: sbufId });
    return got.ok && got.text === before.text;
  });
  await until("autosave restored >64 KiB original bytes on disk", () => readFileSync(place.scratchPath, "utf8") === "# Short original\n", 4_000);

  // Transfer file > 1 MiB refused before RPC.
  const tooBig = await callWithText({
    call: (req) => ed.call(req),
    execFn: ed.execFn,
    writeTextFile,
    runDir: place.runDir,
    op: "replace",
    text: "a".repeat(1024 * 1024 + 10),
    args: { tick: before.tick, instance: before.instance, buf: before.buf },
  });
  assert.match(tooBig.error, /1 MiB/i);
  assert.equal(existsSync(place.scratchPath), true);

  await ed.end();
});

test("no-final-LF 6-byte scratch preserves exact disk bytes through replace, autosave, manual u / undo_to, and second autosave", options, async (t) => {
  for (const mode of ["u", "undo_to", "manual_fixeol_u"]) {
    const place = harness(t, { key: `eol-${mode}`, scratchName: `scratch-${mode}.md` });
    writeFileSync(place.scratchPath, "before");
    assert.equal(readFileSync(place.scratchPath).length, 6);

    const ed = await place.start();
    const sbufId = ed.first.scratch.id;
    const before = await ed.call({ op: "text", id: sbufId });
    assert.equal(before.ok, true);
    assert.equal(before.text, "before");

    if (mode === "manual_fixeol_u") {
      // Even if fixeol was turned back on before replace, noeol buffer preserves exact 6 bytes.
      await ed.expr("execute('setlocal fixeol')");
    }

    const rep = await ed.call({
      op: "replace",
      tick: before.tick,
      instance: before.instance,
      buf: before.buf,
      text: "after",
    });
    assert.equal(rep.ok, true, mode);
    assert.equal(rep.changed, true, mode);

    // Wait for first autosave and verify exact disk bytes (no added trailing LF).
    await until(`first autosave (${mode})`, () => readFileSync(place.scratchPath, "utf8") === "after", 4_000);
    assert.deepEqual(readFileSync(place.scratchPath), Buffer.from("after", "utf8"));

    if (mode === "undo_to") {
      const und = await ed.call({
        op: "undo_to",
        tick: rep.tick,
        seq: rep.seq,
        prev_seq: rep.prev_seq,
        instance: rep.instance,
        buf: rep.buf,
      });
      assert.equal(und.ok, true, mode);
    } else {
      await ed.keys("u");
      await until(`manual u buffer restore (${mode})`, async () => {
        const cur = await ed.call({ op: "text", id: sbufId });
        return cur.ok && cur.text === "before";
      });
    }

    // Wait for second autosave and verify exact 6 bytes on disk (no trailing LF!).
    await until(`second autosave (${mode})`, () => readFileSync(place.scratchPath, "utf8") === "before", 4_000);
    const finalBytes = readFileSync(place.scratchPath);
    assert.equal(finalBytes.length, 6, `${mode}: expected exact 6 bytes, got ${JSON.stringify(finalBytes.toString("utf8"))}`);
    assert.deepEqual(finalBytes, Buffer.from("before", "utf8"));

    await ed.end();
  }
});

test("restarting Neovim with colliding tick refuses stale replace and undo_to; BufEnter hook mutation refuses both replace and undo_to without edits", options, async (t) => {
  // 1. Restart Neovim after changing file on disk -> tick collides (e.g. both == 2), instance differs -> refused!
  {
    const place = harness(t, { key: "rst1", scratchName: "scratch-rst1.md" });
    writeFileSync(place.scratchPath, "before");
    let ed = await place.start();
    const sbufId = ed.first.scratch.id;
    const before = await ed.call({ op: "text", id: sbufId });
    assert.equal(before.ok, true);

    const repBeforeRestart = await ed.call({
      op: "replace",
      tick: before.tick,
      instance: before.instance,
      buf: before.buf,
      text: "edited once",
    });
    assert.equal(repBeforeRestart.ok, true);

    await ed.end();
    writeFileSync(place.scratchPath, "new content on disk");
    ed = await place.start();
    const afterRestart = await ed.call({ op: "text", id: ed.first.scratch.id });
    assert.equal(afterRestart.ok, true);
    assert.equal(afterRestart.tick, before.tick, "colliding tick expected after fresh restart");
    assert.notEqual(afterRestart.instance, before.instance);

    const staleReplace = await ed.call({
      op: "replace",
      tick: before.tick,
      instance: before.instance,
      buf: before.buf,
      text: "stale overwrite",
    });
    assert.deepEqual(staleReplace, { error: "instance_changed" });
    assert.equal((await ed.call({ op: "text", id: ed.first.scratch.id })).text, "new content on disk");

    const staleUndo = await ed.call({
      op: "undo_to",
      tick: repBeforeRestart.tick,
      seq: repBeforeRestart.seq,
      prev_seq: repBeforeRestart.prev_seq,
      instance: repBeforeRestart.instance,
      buf: repBeforeRestart.buf,
    });
    assert.deepEqual(staleUndo, { error: "instance_changed" });
    assert.equal((await ed.call({ op: "text", id: ed.first.scratch.id })).text, "new content on disk");

    await ed.end();
  }

  // 2. BufEnter hook mutates scratch buffer when showing it -> replace MUST recheck inside callback and refuse!
  {
    const place = harness(t, { key: "be1", scratchName: "scratch-be1.md" });
    writeFileSync(place.scratchPath, "before\n");
    const ed = await place.start();
    const sbufId = ed.first.scratch.id;
    const before = await ed.call({ op: "text", id: sbufId });
    assert.equal(before.ok, true);

    await ed.expr(`execute("enew | autocmd BufEnter scratch-be1.md call setline(1, 'later')")`);
    const refusedRep = await ed.call({
      op: "replace",
      tick: before.tick,
      instance: before.instance,
      buf: before.buf,
      text: "after",
    });
    assert.deepEqual(refusedRep, { error: "changed" });
    const afterHook = await ed.call({ op: "text", id: sbufId });
    assert.equal(afterHook.text, "later\n");

    await ed.end();
  }

  // 3. BufEnter hook mutates scratch buffer when undo_to shows it -> undo_to MUST recheck and keep hook edit intact!
  {
    const place = harness(t, { key: "be2", scratchName: "scratch-be2.md" });
    writeFileSync(place.scratchPath, "before\n");
    const ed = await place.start();
    const sbufId = ed.first.scratch.id;
    const before = await ed.call({ op: "text", id: sbufId });
    const rep = await ed.call({
      op: "replace",
      tick: before.tick,
      instance: before.instance,
      buf: before.buf,
      text: "after",
    });
    assert.equal(rep.ok, true);

    await ed.expr(`execute("enew | autocmd BufEnter scratch-be2.md call setline(1, 'later')")`);
    const refusedUndo = await ed.call({
      op: "undo_to",
      tick: rep.tick,
      seq: rep.seq,
      prev_seq: rep.prev_seq,
      instance: rep.instance,
      buf: rep.buf,
    });
    assert.deepEqual(refusedUndo, { error: "changed" });
    const afterHook = await ed.call({ op: "text", id: sbufId });
    assert.equal(afterHook.text, "later\n");

    await ed.end();
  }
});
