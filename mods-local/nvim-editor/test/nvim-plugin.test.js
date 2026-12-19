// node --test mods-local/nvim-editor/test/nvim-plugin.test.js
// The Lua plugin in a real Neovim with no screen, each in its own scratch folders. It needs Linux or macOS and
// Neovim 0.11 or later. TENANT_EDITOR_TEST_NVIM: another Neovim binary. TENANT_EDITOR_TEST_ROOT: the
// folder for the scratch folders, which then stay there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRpc, remoteExpr } from "../../_lib/editor/rpc.js";
import { stateOf } from "../../_lib/editor/state-read.js";

const NVIM = process.env.TENANT_EDITOR_TEST_NVIM || "nvim";
const ROOT = process.env.TENANT_EDITOR_TEST_ROOT;
const PLUGIN = fileURLToPath(new URL("../nvim", import.meta.url));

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
  execFile(NVIM, args, { env, encoding: "utf8", timeout: 10_000 }, (error, stdout, stderr) => done({ code: error ? error.code ?? 1 : 0, stdout, stderr }));
});

async function until(what, check) {
  for (let i = 0; i < 500; i++) {
    const value = check();
    if (value) return value;
    await sleep(20);
  }
  assert.fail(`timeout: ${what}`);
}

/** Scratch folders, and the editors that start in them; all end with the test. */
function scratch(t) {
  // Neovim reports buffer names under the resolved folder, even when TMPDIR starts with a link.
  const base = mkdtempSync(join(realpathSync(ROOT || tmpdir()), "e-"));
  const at = (...names) => join(base, ...names);
  for (const name of ["c", "d", "s", "h", "r", "home", "work"]) mkdirSync(at(name));
  const socket = at("r", "k1.sock");
  const env = {
    PATH: process.env.PATH, LANG: "C.UTF-8", HOME: at("home"), NVIM_APPNAME: "tenant-herdr-nvim",
    XDG_CONFIG_HOME: at("c"), XDG_DATA_HOME: at("d"), XDG_STATE_HOME: at("s"), XDG_CACHE_HOME: at("h"), XDG_RUNTIME_DIR: at("r"),
    TENANT_EDITOR_KEY: "k1", TENANT_EDITOR_SPACE: "k1", TENANT_EDITOR_STATE: at("state", "k1.json"),
    TENANT_EDITOR_FEATURES: '{"enabled":true}', TEST_PLUGIN: PLUGIN,
  };
  const args = ["--headless", "--clean", "--cmd", "lua vim.opt.runtimepath:prepend(vim.env.TEST_PLUGIN)"];
  const running = new Set();
  t.after(async () => {
    for (const child of running) child.kill("SIGKILL");
    if (!ROOT) rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  const read = () => {
    try { return stateOf(readFileSync(env.TENANT_EDITOR_STATE, "utf8")); } catch { return null; }
  };
  return {
    at, env, args, read, session: at("s", "tenant-herdr-nvim", "sessions", "k1.vim"),
    async start() {
      const child = spawn(NVIM, [...args, "--listen", socket], { env, cwd: at("work"), stdio: "ignore" });
      running.add(child);
      const first = await until("the first state", read);
      const rpc = createRpc({ execFn: (_, rest) => run(rest, env), socketOf: () => socket });
      return {
        first,
        call: (request) => rpc.call("k1", request),
        expr: async (text) => (await run(["--server", socket, "--remote-expr", text], env)).stdout,
        async end(signal) {
          const ended = once(child, "exit");
          child.kill(signal);
          await ended;
          running.delete(child);
        },
      };
    },
  };
}

test("a reader never sees a part of the state file while events come fast", options, async (t) => {
  const place = scratch(t);
  const editor = await place.start();
  const started = Date.now();
  // 1.5 seconds of events, also with a file name that is no UTF-8. APFS (macOS) refuses the swap file
  // of such a name (E303), but the buffer keeps the name: the error must not stop the events.
  await editor.expr(`luaeval("(function()
    local count, timer = 0, vim.uv.new_timer()
    timer:start(0, 1, vim.schedule_wrap(function()
      count = count + 1
      if count > 1000 then return timer:stop() end
      if count % 10 == 0 then pcall(vim.cmd.edit, ('long name of a file %d \\255.txt'):format(count)) end
      vim.api.nvim_buf_set_lines(0, 0, 0, false, { 'line' })
      vim.api.nvim_win_set_cursor(0, { 1, count % 4 })
      if count == 1000 then vim.cmd.edit('last.txt') end
    end))
  end)()")`.replaceAll("\n", " "));
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let last;
  do {
    const state = JSON.parse(decoder.decode(readFileSync(place.env.TENANT_EDITOR_STATE)));
    assert.ok(!last || state.seq >= last.seq);
    last = state;
    await sleep(1);
  } while (!last.buffers.some((buffer) => buffer.name === "last.txt" && buffer.current) && Date.now() - started < 20_000);
  assert.ok(last.buffers.some((buffer) => buffer.name === "last.txt" && buffer.current), "the last event is in the file");
});

test("open takes a path as data: it opens exactly that file and runs nothing", options, async (t) => {
  const place = scratch(t);
  const names = [
    "it's \"quoted\" |!touch pwned|.txt", "');call system('touch pwned')|('.txt", "a\nb|silent !touch pwned\r.txt",
    "+!touch pwned", "$HOME `touch pwned` %:p # <cfile> [a-z]*.txt", "ü 漢 😀.txt",
  ];
  for (const name of names) writeFileSync(place.at("work", name), `text of ${name.length}\nsecond\n`);
  // `:edit term://touch pwned` starts a program.
  mkdirSync(place.at("work", "term:"));
  writeFileSync(place.at("work", "term:", "touch pwned"), "text of term\nsecond\n");
  const before = readdirSync(place.at("work")).sort();
  const editor = await place.start();

  for (const name of [...names, "term://touch pwned"]) {
    const path = place.at("work") + "/" + name;
    assert.equal((await editor.call({ op: "open", path, line: 2, col: 3 })).ok, true, name);
    const shown = await until(name, () => place.read()?.buffers.find((buffer) => buffer.current && normalize(buffer.path) === normalize(path)));
    assert.equal(shown.modified, false);
    assert.equal(await editor.expr("join(getline(1, '$'), '/')"), readFileSync(path, "utf8").trimEnd().replaceAll("\n", "/"));
    assert.equal(await editor.expr("getcurpos()[1:2]->string()"), "[2, 3]");
  }
  // No file of the person: refused before Neovim reads it.
  execFileSync("mkfifo", [place.at("pipe")]);
  for (const path of [place.at("work"), place.at("pipe"), place.at("none.txt"), "it's relative", "", null, 7, "/a\0b"]) {
    assert.equal(typeof (await editor.call({ op: "open", path })).error, "string", String(path));
  }
  assert.equal(place.read().buffers.length, names.length + 1);
  // The session names the files again.
  await editor.end("SIGTERM");
  await place.start();
  await until("the files of the session", () => place.read()?.buffers.length === names.length + 1);
  assert.deepEqual(readdirSync(place.at("work")).sort(), before);
});

test("text reads an unsaved file buffer without entering it and refuses bad ids and oversized buffers", options, async (t) => {
  const place = scratch(t);
  const path = place.at("work", "guide.md");
  writeFileSync(path, "saved\n");
  const editor = await place.start();
  const { id } = await editor.call({ op: "open", path });
  await editor.expr("setline(1, ['# Draft', 'café'])");
  const tick = Number(await editor.expr("b:changedtick"));
  await until("the changed tick of the modified buffer", () => {
    const state = place.read();
    return state?.tick === tick && state.buffers.some((buf) => buf.current && buf.id === id && buf.modified);
  });
  await editor.expr("execute('new')");
  const position = () => editor.expr("string([win_getid(), bufnr(), mode(), getcurpos()])");
  const before = await position();
  const reply = await editor.call({ op: "text", id });
  assert.equal(reply.path, path);
  assert.equal(reply.tick, tick);
  assert.equal(reply.text, "# Draft\ncafé\n");
  assert.equal(await position(), before);
  assert.equal(readFileSync(path, "utf8"), "saved\n");

  // Inspect the raw errors: replyOf() would discard any text included by mistake.
  const refused = async (id) => {
    const reply = JSON.parse(await editor.expr(remoteExpr({ op: "text", id })));
    assert.equal(typeof reply.error, "string");
    assert.equal(reply.text, undefined);
  };
  await refused(Number(await editor.expr("nvim_create_buf(v:false, v:true)")));
  await refused("1 | let g:ran = 1");
  assert.equal(await editor.expr("exists('g:ran')"), "0");
  await editor.expr(`setbufline(${id}, 1, repeat('é', 524289))`);
  await refused(id);
  assert.equal((await editor.call({ op: "ping" })).key, "k1");
});

test("close keeps unsaved changes and marks; send treats file names as data", options, async (t) => {
  const place = scratch(t);
  const outbox = place.env.TENANT_EDITOR_OUTBOX = place.at("outbox");
  mkdirSync(outbox);
  writeFileSync(place.at("work", "a.txt"), "saved\n");
  writeFileSync(place.at("work", "b.txt"), "other\n");
  const editor = await place.start();
  const { id } = await editor.call({ op: "open", path: place.at("work", "a.txt") });
  await editor.expr("setline(1, 'not saved')");
  await editor.call({ op: "open", path: place.at("work", "b.txt") });

  assert.deepEqual(await editor.call({ op: "close", id }), { error: "modified" });
  assert.equal(await editor.expr(`getbufline(${id}, 1)[0]`), "not saved");
  for (const other of [id + 100, 0, -1, 1.5, "1", null]) {
    assert.equal(typeof (await editor.call({ op: "close", id: other })).error, "string", String(other));
  }
  await until("the modified flag", () => place.read()?.buffers.find((buffer) => buffer.id === id)?.modified);

  await editor.call({ op: "buffer", id });
  await editor.expr("execute('write')");
  assert.deepEqual(await editor.call({ op: "close", id }), { ok: true });
  assert.equal(readFileSync(place.at("work", "a.txt"), "utf8"), "not saved\n");
  await until("the closed buffer is gone", () => !place.read()?.buffers.some((buffer) => buffer.id === id));

  for (const path of [place.at("work", "!touch x;#"), place.at("outside.txt")]) {
    writeFileSync(path, "line\n");
    const { id } = await editor.call({ op: "open", path });
    const mark = await editor.expr(`luaeval("require('tenant_editor.marks').save({buf=${id},from=1,to=1},'note')")`);
    assert.deepEqual(await editor.call({ op: "close", id }), { error: "marks" });
    assert.equal((await editor.call({ op: "send", mode: "now" })).ok, true);
    const request = readdirSync(outbox).map((name) => JSON.parse(readFileSync(join(outbox, name), "utf8")))
      .find((item) => item.marks.includes(mark));
    assert.ok(request.text.includes(path === place.at("outside.txt") ? path : "!touch x;#"));
    assert.doesNotMatch(request.text, /^[!/]/);
  }
});

test("a bad argument gives an error, and the editor goes on", options, async (t) => {
  const editor = await scratch(t).start();
  await editor.expr("luaeval(\"require('tenant_editor.rpc').register('fails', function() error('no') end)\")");
  const hex = (text, encoding) => `'${Buffer.from(text, encoding).toString("hex")}'`;
  for (const argument of [
    "''", "'7'", "'zz'", "'7b7'", "'ff00'", "1", "[]", "{}", "v:null", hex("null"), hex("[]"), hex('"x"'), hex("{"), hex('{"op":1}'), hex('{"op":null}'),
    hex('{"op":"none"}'), hex('{"op":"fails"}'), hex('{"op":"__index"}'), hex('{"op":"open"}'), hex('{"op":"open","path":"/\xff\xfe"}', "latin1"),
    hex('{"op":"open","path":"/etc/hostname","line":1e999}'), hex('{"op":"buffer","id":{}}'), hex("[".repeat(50_000)),
  ]) {
    const reply = JSON.parse(await editor.expr(`v:lua.require'tenant_editor.rpc'.call(${argument})`));
    assert.equal(typeof reply.error, "string", argument.slice(0, 60));
    assert.equal(reply.ok, undefined);
  }
  assert.equal((await editor.call({ op: "ping" })).key, "k1");
});

test("the files of the session come back after the terminal goes, and a broken session stops no start", options, async (t) => {
  const place = scratch(t);
  const files = ["a b.txt", "c|d%.txt"].map((name) => place.at("work", name));
  for (const file of files) writeFileSync(file, "one\ntwo\n");
  const paths = () => place.read()?.buffers.map((buffer) => buffer.path).sort();

  let editor = await place.start();
  for (const path of files) await editor.call({ op: "open", path });
  await editor.end("SIGHUP");
  assert.equal(existsSync(place.env.TENANT_EDITOR_STATE), false);

  editor = await place.start();
  await until("the files of the session", () => paths()?.length === files.length);
  assert.deepEqual(paths(), files);

  // A Neovim in a terminal of the editor has the same environment: it is not the editor.
  const saved = readFileSync(place.session, "utf8");
  await run([...place.args, "-c", "quitall"], { ...place.env, NVIM: place.at("r", "k1.sock") });
  assert.deepEqual(paths(), files);
  assert.equal(readFileSync(place.session, "utf8"), saved);

  await editor.end("SIGTERM");
  truncateSync(place.session, Math.floor(readFileSync(place.session).length / 2));
  writeFileSync(place.session, `${readFileSync(place.session, "utf8")}\ncall writefile([], 'pwned')\n`);
  editor = await place.start();
  assert.equal((await editor.call({ op: "ping" })).ok, true);
  assert.deepEqual(paths(), []);
  assert.equal(existsSync(place.at("work", "pwned")), false);
  assert.equal(existsSync(`${place.session}.bad`), true);
});
