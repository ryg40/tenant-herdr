// node --test mods-local/nvim-editor/test/snippets-sync.test.js
// Controller + view integration tests for close ordering (side->sync and sync->side),
// remote-space watch cancellation and 0-read guard, scratch-dir draft binding, to-editor
// pre-flush refusal, and delete draft cleanup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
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
import { setTimeout as sleep } from "node:timers/promises";
import { spaceKey as computeSpaceKey } from "../../_lib/editor/paths.js";
import { storePathOf } from "../../_lib/editor/scratch.js";
import { createSnippet } from "../../_lib/editor/snippets.js";
import { trackChildren } from "./children.js";

function makeElement(kind = "div", idArg = null) {
  const node = { kind, id: idArg, handlers: new Map(), kids: [] };
  const el = new Proxy(node, {
    get(target, prop) {
      if (prop === "__node") return target;
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "id") return (id) => { target.id = id; return el; };
      if (prop === "on_click") return (fn) => { target.handlers.set("on_click", fn); return el; };
      if (prop === "on_change") return (fn) => { target.handlers.set("on_change", fn); return el; };
      if (prop === "child") return (kid) => { target.kids.push(kid); return el; };
      if (prop === "children") return (kids) => { target.kids.push(...kids); return el; };
      if (prop === "when") return (on, fn) => (on ? fn(el) : el);
      return () => el;
    },
  });
  return el;
}

async function setupEnv(t, { initialSpace = "sp1", scratchDir, writeFailRef = { error: null } } = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "sn-sync-"));
  const appHomeDir = join(base, "app-home");
  const homeDir = join(base, "home");
  const dirA = scratchDir ?? join(base, "scratch-a");
  mkdirSync(appHomeDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dirA, { recursive: true });

  const prevLocalStorage = globalThis.localStorage;
  const storageMap = new Map();
  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
  };

  const allTextareaStates = [];
  const allocatedSnippetStates = [];
  const allocatedComposerStates = [];
  const reads = [];
  const watches = [];
  const execCalls = [];
  const notifications = [];
  const sharedMap = new Map([
    ["layout", "test-layout"],
    ["editor.features", { enabled: true, column: true, side: true, pickr: true, queue: true, tree: true, chrome: true }],
    ["editor.scratch", { dir: dirA }],
  ]);

  let activeSpace = initialSpace;
  const envState = {
    makeElement,
    appHome: () => appHomeDir,
    home: () => homeDir,
    spaces: () => [
      { id: "sp1", name: "Alpha", folder: join(base, "work"), active: activeSpace === "sp1" },
      { id: "remote/sp2", name: "Remote", folder: "/srv/work", active: activeSpace === "remote/sp2" },
    ],
    setActiveSpace(id) { activeSpace = id; },
    shared: (k) => (sharedMap.has(k) ? sharedMap.get(k) : null),
    setShared: (k, v) => { sharedMap.set(k, v); },
    terminals: () => [],
    machines: () => [{ name: null, layout: "ready" }],
    layout: () => ({ id: "root", children: [] }),
    focused: () => null,
    props: () => ({}),
    notifications,
    reads,
    watches,
    execCalls,
    readTextFile: async (path) => {
      reads.push(path);
      return existsSync(path) ? readFileSync(path, "utf8") : null;
    },
    writeTextFile: async (path, text, expected) => {
      if (writeFailRef.error) throw new Error(writeFailRef.error);
      const conflict = "The file changed outside Herdr. Reload before saving; your draft is still here.";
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
      const tmp = join(dirname(path), `.herdr-sync-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      try {
        writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
        renameSync(tmp, path);
      } catch (err) {
        try { unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
      }
      return null;
    },
    exec: async (cmd, args) => {
      execCalls.push([cmd, args]);
      if (cmd === "mkdir") {
        const target = args.at(-1);
        mkdirSync(target, { recursive: true });
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    watchFolder: (dir) => {
      let resolveWait;
      const p = new Promise((resolve) => { resolveWait = resolve; });
      const rec = { dir, cancelled: false };
      p.cancel = () => {
        rec.cancelled = true;
        resolveWait([]);
      };
      p.trigger = (changed) => resolveWait(changed);
      rec.promise = p;
      watches.push(rec);
      return p;
    },
    nextCommand: () => new Promise(() => {}),
    newTextareaState(opts, owner = "other") {
      let text = opts?.value ?? "";
      const listeners = new Map();
      const s = {
        owner,
        placeholder: opts?.placeholder ?? "",
        released: false,
        blurs: 0,
        value: () => text,
        set_value: (v) => { text = v; },
        set_soft_wrap: () => {},
        blur: () => { s.blurs += 1; },
        on: (ev, fn) => { listeners.set(ev, fn); return true; },
        release: () => { s.released = true; return true; },
        emit: (ev, event, cx) => listeners.get(ev)?.(event, cx),
      };
      allTextareaStates.push(s);
      if (owner === "chat") allocatedComposerStates.push(s);
      else if (owner === "snippets") allocatedSnippetStates.push(s);
      return s;
    },
  };

  globalThis.__snippetsSyncTest = envState;

  const stubs = {
    "gpui-kit": `
      export const div = () => globalThis.__snippetsSyncTest.makeElement("div");
      export const svg = () => globalThis.__snippetsSyncTest.makeElement("svg");
    `,
    herdr: `
      const s = () => globalThis.__snippetsSyncTest;
      export const appHome = () => s().appHome();
      export const closeOverlay = () => null;
      export const exec = (cmd, args, opts) => s().exec(cmd, args, opts);
      export const focused = () => s().focused();
      export const hc = async () => ({ code: 0, stdout: "", stderr: "" });
      export const home = () => s().home();
      export const layout = () => s().layout();
      export const machines = () => s().machines();
      export const nextCommand = () => s().nextCommand();
      export const notify = (n) => { s().notifications.push(n); return null; };
      export const openOverlay = () => "ov-1";
      export const panes = () => [];
      export const props = () => s().props();
      export const readTextFile = (p) => s().readTextFile(p);
      export const run = () => null;
      export const runResult = async () => ({ ok: true });
      export const setShared = (k, v) => s().setShared(k, v);
      export const settings = () => ({ theme: "obsidian-hairline", font_family: "JetBrains Mono", zoom: 1 });
      export const shared = (k) => s().shared(k);
      export const spaces = () => s().spaces();
      export const terminals = () => s().terminals();
      export const theme = () => new Proxy({}, { get: () => "#808080" });
      export const watchFolder = (d) => s().watchFolder(d);
      export const writeTextFile = (p, text, exp) => s().writeTextFile(p, text, exp);
    `,
  };

  const tag = `sn-sync=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "gpui-base") {
        const owner = context.parentURL?.includes("/views/chat.js")
          ? "chat"
          : context.parentURL?.includes("/views/snippets.js")
            ? "snippets"
            : "other";
        return { url: `stub-sync:gpui-base?owner=${owner}&${tag}`, shortCircuit: true };
      }
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-sync:${specifier}?${tag}`, shortCircuit: true };
      const res = next(specifier, context);
      if (res?.url?.startsWith("file:") && res.url.includes("/mods-local/") && !res.url.includes(tag)) {
        const sep = res.url.includes("?") ? "&" : "?";
        return { ...res, url: `${res.url}${sep}${tag}` };
      }
      return res;
    },
    load(url, context, next) {
      if (url.startsWith("stub-sync:")) {
        const parsed = new URL(url);
        const key = parsed.pathname;
        if (key === "gpui-base") {
          const owner = parsed.searchParams.get("owner") || "other";
          return {
            format: "module",
            source: `
              export const h_flex = () => globalThis.__snippetsSyncTest.makeElement("h_flex");
              export const v_flex = () => globalThis.__snippetsSyncTest.makeElement("v_flex");
              export const Checkbox = { new: (id) => globalThis.__snippetsSyncTest.makeElement("Checkbox", id) };
              export const Textarea = { new: (st) => { const e = globalThis.__snippetsSyncTest.makeElement("Textarea"); e.__node.state = st; return e; } };
              export const TextView = { markdown: (id, text) => { const e = globalThis.__snippetsSyncTest.makeElement("TextView", id); e.child(text); return e; } };
              export const TextareaState = { new: (opts) => globalThis.__snippetsSyncTest.newTextareaState(opts, ${JSON.stringify(owner)}) };
            `,
            shortCircuit: true,
          };
        }
        return { format: "module", source: stubs[key], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  const sync = await import(`${new URL("../sync.js", import.meta.url).href}?${tag}`);
  const side = await import(`${new URL("../views/side.js", import.meta.url).href}?${tag}`);
  const store = await import(`${new URL("../store.js", import.meta.url).href}?${tag}`);
  const draftsMod = await import(`${new URL("../snippet-drafts.js", import.meta.url).href}?${tag}`);

  const timers = [];
  const intervals = [];
  const makeCx = (onNotify = () => {}) => {
    const cx = {
      notify: () => onNotify(cx),
      stop_propagation() {},
      focus_handle() { return { focus() {} }; },
      write_to_clipboard() {},
      sleep: (ms) => sleep(Math.min(ms, 10)),
      spawn: (fn) => { Promise.resolve().then(() => fn(cx)).catch(() => {}); },
      timer: {
        after(ms, fn) {
          const rec = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } };
          timers.push(rec);
          return rec;
        },
        every(ms, fn) {
          const rec = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } };
          intervals.push(rec);
          return rec;
        },
      },
    };
    return cx;
  };

  const syncCopy = { role: "sync", checking: false, own: {} };
  const sideCopy = {
    role: "side",
    checking: false,
    own: {},
    get editor() { return store.current(); },
    call: (req) => store.controller().call(req),
    panel: (action) => store.controller().panel(action),
    command: (name) => store.controller().command(name),
    queue: (action) => store.controller().queue(action),
    navigate: (action) => store.controller().navigate(action),
    snippets: (action) => store.controller().snippets(action),
  };

  const sp1Key = computeSpaceKey(appHomeDir, "sp1");
  const cleanup = async () => {
    try { await sync.close(syncCopy); } catch { /* ignore */ }
    try { await side.close(sideCopy); } catch { /* ignore */ }
    draftsMod.snippetDrafts.clear();
    hooks.deregister();
    delete globalThis.__snippetsSyncTest;
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
    await editors.end();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  };
  t.after(cleanup);

  return {
    base, appHomeDir, dirA, sp1Key, envState,
    sync, side, store, snippetDrafts: draftsMod.snippetDrafts,
    syncCopy, sideCopy,
    createdStates: allocatedSnippetStates,
    composerStates: allocatedComposerStates,
    allTextareaStates,
    timers, intervals, makeCx,
  };
}

function writeSeed(dir, key, text) {
  const doc = {
    v: 1,
    spaces: {
      [key]: {
        name: "Alpha",
        file: "scratch-alpha.md",
        snippets: [createSnippet({ id: "s1", text, checked: true, height: 100 })],
        chat: [],
      },
    },
  };
  writeFileSync(storePathOf(dir), `${JSON.stringify(doc, null, 2)}\n`);
}

function readRows(dir, key) {
  return JSON.parse(readFileSync(storePathOf(dir), "utf8")).spaces[key].snippets.map((i) => i.text);
}

async function until(predicate, { timeoutMs = 1_000, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) {
      assert.fail(`Timed out after ${timeoutMs} ms waiting for ${label}`);
    }
    await sleep(5);
  }
}

async function settleWithin(promise, timeoutMs = 250) {
  return Promise.race([
    promise.then(() => "done"),
    sleep(timeoutMs).then(() => "stalled"),
  ]);
}

function panelNode(element, id) {
  const node = element?.__node;
  if (!node || node.id === id) return node;
  for (const child of node.kids) {
    const match = panelNode(child, id);
    if (match) return match;
  }
}

// Each Neovim of restartEditor.
const editors = trackChildren();

async function setupPanel(t) {
  const env = await setupEnv(t);
  const { envState, sync, syncCopy, side, sideCopy, sp1Key: key } = env;
  writeSeed(env.dirA, key, "initial");
  envState.terminals = () => [{
    address: "t1", state: "live", labels: { "tenant.editor.space": "sp1", "tenant.editor.key": key },
  }];
  const cx = env.makeCx(() => syncCopy.own.controller.wake());
  sync.init(syncCopy, cx);
  const ctrl = syncCopy.own.controller;
  await sleep(0); // Let the initial layout check finish before staging panel errors.
  await ctrl.snippetStore.load(env.dirA);
  sync.render(syncCopy, cx);
  const sideCx = env.makeCx();
  side.init(sideCopy, sideCx);
  const node = (id) => panelNode(side.render(sideCopy), id);
  function click(id) {
    const handler = node(id)?.handlers.get("on_click");
    assert.ok(handler, `Missing panel action: ${id}`);
    handler({}, sideCx);
  }
  return { ...env, ctrl, key, sideCx, node, click };
}

test("editor panel blocks operations and offers a restart for missing or older protocols", async (t) => {
  const { ctrl, key, sideCopy, node, envState } = await setupPanel(t);
  const [editor] = envState.terminals();
  for (const fields of [{}, { protocol: 0 }]) {
    envState.terminals = () => [{ ...editor, address: fields.protocol === undefined ? "t1" : "t2" }];
    const sent = [];
    ctrl.rpc.call = async (_, request) => {
      if (request.op === "ping") return { ok: true, key, pid: 123, ...fields };
      sent.push(request.op);
      return { ok: true };
    };
    await sideCopy.call({ op: "insert", text: "do not insert" });
    assert.ok(!sent.includes("insert"), "an incompatible editor received the insert");
    assert.ok(sideCopy.editor.notice);
    assert.ok(node("editor-side-restart"));
  }
});

test("editor panel refresh clears errors and preserves the composer and unsaved snippet", async (t) => {
  const env = await setupPanel(t);
  const { ctrl, key, side, sideCopy, sideCx, node, click } = env;
  ctrl.rpc.call = async () => ({ ok: true, key, pid: 123 });
  await sideCopy.call({ op: "ping" });
  ctrl.rpc.call = async () => ({ ok: true, key, pid: 456, protocol: 999 });
  ctrl.fail("editor failure");
  ctrl.refresh();
  sideCopy.own.error = "local failure";
  sideCopy.own.chat.errors.set(key, "chat failure");
  const composer = env.composerStates[0];
  const snippet = env.createdStates[0];
  composer.set_value("unsent");
  composer.emit("change", {}, sideCx);
  snippet.set_value("not saved yet");
  snippet.emit("change", {}, sideCx);
  click("editor-side-refresh");
  await until(() => !sideCopy.editor.notice, { label: "clear editor notice" });
  side.sync(sideCopy, sideCx);
  assert.ok(!node("editor-chat-error") && !node("editor-side-error"));
  assert.equal(sideCopy.own.chat.composer.value(), "unsent");
  assert.equal(snippet.value(), "not saved yet");
  await side.close(sideCopy);
  assert.deepEqual(readRows(env.dirA, key), ["not saved yet"]);
});

// A private Neovim with the real tenant_editor Lua modules, behind the panel's restart action.
async function restartEditor(t, { scratch = false } = {}) {
  const nvim = process.env.TENANT_EDITOR_TEST_NVIM || "nvim";
  try { execFileSync(nvim, ["--version"]); } catch { return null; }
  const panel = await setupPanel(t);
  const { base, envState, ctrl, key, sideCopy, click } = panel;
  const socket = join(base, `${key}.sock`);
  const env = { PATH: process.env.PATH, HOME: base, XDG_RUNTIME_DIR: base, TENANT_EDITOR_KEY: key };
  const lua = new URL("../nvim", import.meta.url).pathname;
  const args = ["--headless", "--clean", "-n", "--listen", socket];
  if (scratch) {
    env.XDG_STATE_HOME = base;
    env.TENANT_EDITOR_STATE = join(base, "state.json");
    env.TENANT_EDITOR_SCRATCH = join(base, "scratch-alpha.md");
    env.TENANT_EDITOR_FEATURES = JSON.stringify({ lazyvim: false });
    args.push("-u", join(lua, "init.lua"));
  } else {
    args.push("--cmd", `set rtp^=${lua}`, join(base, "note"));
  }
  const child = spawn(nvim, args, { env, cwd: base, stdio: "ignore" });
  editors.add(child);
  await until(() => existsSync(socket), { label: "private Neovim" });
  const expr = (text) => execFileSync(nvim, ["--server", socket, "--remote-expr", text],
    { env, encoding: "utf8", timeout: 3000 });
  const send = (keys) => execFileSync(nvim, ["--server", socket, "--remote-send", keys], { env, timeout: 3000 });
  const terminals = envState.terminals;
  envState.terminals = () => child.exitCode === null ? terminals() : [];
  ctrl.roots = { ...ctrl.roots, runtime: base };
  ctrl.nvim = nvim;
  ctrl.rpc.call = async () => ({ ok: true, key, pid: child.pid });
  const commands = [];
  envState.exec = async (cmd, argv) => {
    if (cmd !== nvim || argv[0] !== "--server" || argv[1] !== socket) throw new Error("not the private editor");
    commands.push(argv.join(" "));
    const result = spawnSync(cmd, argv, { env, encoding: "utf8", timeout: 3000 });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  await sideCopy.call({ op: "ping" });
  async function restart(label) {
    const before = sideCopy.editor.notice;
    click("editor-side-restart");
    await until(() => sideCopy.editor.notice !== before || child.exitCode !== null, { timeoutMs: 6000, label });
  }
  return { child, commands, expr, send, restart, nvim, env };
}

test("editor panel restart saves a single scratch window", async (t) => {
  const editor = await restartEditor(t, { scratch: true });
  if (!editor) return t.skip("no Neovim");
  const { child, expr, restart, nvim, env } = editor;
  assert.equal(expr("expand('%:p')"), env.TENANT_EDITOR_SCRATCH);
  assert.equal(expr("winnr('$')"), "1");
  assert.equal(expr("exists('#tenant_editor_scratch#QuitPre')"), "1");
  await restart("scratch restart");
  await until(() => child.exitCode !== null, { timeoutMs: 6000, label: "scratch quit" });
  assert.equal(child.exitCode, 0);

  // Restore the saved layout without the plugin opening its own start page.
  const session = join(env.XDG_STATE_HOME, "tenant-herdr-nvim", "sessions", `${env.TENANT_EDITOR_KEY}.vim`);
  const restored = execFileSync(nvim, [
    "--headless", "--clean", "-n", "-S", session,
    '+lua io.write(vim.fn.expand("%:p"), "\\n", #vim.api.nvim_list_wins())', "+qa",
  ], { env, cwd: env.HOME, encoding: "utf8", timeout: 3000 });
  assert.equal(restored, `${env.TENANT_EDITOR_SCRATCH}\n1`);
});

test("editor panel restart refuses unsaved files and quits normally after saving", async (t) => {
  const editor = await restartEditor(t);
  if (!editor) return t.skip("no Neovim");
  const { child, commands, expr, restart } = editor;
  expr("setline(1, 'keep these edits')");
  await restart("quit refusal");
  assert.equal(expr("getline(1)"), "keep these edits");
  assert.equal(expr("&modified"), "1");
  expr("execute('write')");
  await restart("normal quit");
  await until(() => child.exitCode !== null, { timeoutMs: 6000, label: "normal quit" });
  assert.equal(child.exitCode, 0);
  assert.doesNotMatch(commands.join("\n"), /\b(?:qa(?:ll)?|quit(?:all)?)!/i);
});

test("editor panel restart keeps an editor that holds an unsent mark", async (t) => {
  const editor = await restartEditor(t);
  if (!editor) return t.skip("no Neovim");
  const { child, expr, restart } = editor;
  expr("setline(1, 'marked line')");
  expr("execute('write')");
  const marks = "require(\"tenant_editor.marks\")";
  expr(`luaeval('${marks}.save({ buf = vim.api.nvim_get_current_buf(), from = 1, to = 1 }, "keep this comment")')`);
  await restart("mark refusal");
  assert.equal(child.exitCode, null, "the restart ended an editor with an unsent mark");
  assert.equal(expr(`luaeval('#${marks}.list()')`), "1");
});

test("editor panel restart keeps an editor with a typed command that has not run", async (t) => {
  const editor = await restartEditor(t);
  if (!editor) return t.skip("no Neovim");
  const { child, expr, send, restart } = editor;
  send(":echo 123");
  await until(() => expr("mode(1)") === "c", { label: "command-line mode" });
  await restart("input refusal");
  assert.equal(child.exitCode, null, "the restart ended an editor with a pending command");
  assert.equal(expr("getcmdline()"), "echo 123");
});

test("closing within 500 ms persists drafts in close order (a): side.close() then sync.close()", async (t) => {
  const env = await setupEnv(t);
  writeSeed(env.dirA, env.sp1Key, "initial A");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  assert.equal(env.createdStates.length, 1);
  assert.equal(env.createdStates[0].value(), "initial A");

  // Type without firing the 500ms debounce timer.
  env.createdStates[0].set_value("saved in side-then-sync order");
  env.createdStates[0].emit("change", {}, sideCx);

  // Close side FIRST, then sync IMMEDIATELY (before jobs loop ticks).
  const sideClosing = env.side.close(env.sideCopy);
  await env.sync.close(env.syncCopy);
  await sideClosing;

  const savedDoc = JSON.parse(readFileSync(storePathOf(env.dirA), "utf8"));
  assert.equal(savedDoc.spaces[env.sp1Key].snippets[0].text, "saved in side-then-sync order");
});

test("closing within 500 ms persists drafts in close order (b): sync.close() then side.close()", async (t) => {
  const env = await setupEnv(t);
  writeSeed(env.dirA, env.sp1Key, "initial B");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  assert.equal(env.createdStates.length, 1);
  assert.equal(env.createdStates[0].value(), "initial B");

  // Type without firing the 500ms debounce timer.
  env.createdStates[0].set_value("saved in sync-then-side order");
  env.createdStates[0].emit("change", {}, sideCx);

  // Close sync FIRST (sets controller to NO_CONTROLLER after flushing), THEN close side.
  await env.sync.close(env.syncCopy);
  await env.side.close(env.sideCopy);

  const savedDoc = JSON.parse(readFileSync(storePathOf(env.dirA), "utf8"));
  assert.equal(savedDoc.spaces[env.sp1Key].snippets[0].text, "saved in sync-then-side order");
});

test("overlapping Promise.all([sync.close, side.close]) settles within 250 ms and persists draft", async (t) => {
  const env = await setupEnv(t);
  writeSeed(env.dirA, env.sp1Key, "seed");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  env.createdStates[0].set_value("mine");
  env.createdStates[0].emit("change", {}, sideCx);

  const started = Date.now();
  const status = await settleWithin(
    Promise.all([env.sync.close(env.syncCopy), env.side.close(env.sideCopy)]),
    250,
  );
  assert.equal(status, "done");
  assert.ok(Date.now() - started < 250);
  assert.deepEqual(readRows(env.dirA, env.sp1Key), ["mine"]);
  assert.equal(env.snippetDrafts.listAll().length, 0);
});

test("overlapping Promise.all([side.close, sync.close]) settles within 250 ms and persists draft", async (t) => {
  const env = await setupEnv(t);
  writeSeed(env.dirA, env.sp1Key, "seed");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  env.createdStates[0].set_value("mine reverse");
  env.createdStates[0].emit("change", {}, sideCx);

  const started = Date.now();
  const status = await settleWithin(
    Promise.all([env.side.close(env.sideCopy), env.sync.close(env.syncCopy)]),
    250,
  );
  assert.equal(status, "done");
  assert.ok(Date.now() - started < 250);
  assert.deepEqual(readRows(env.dirA, env.sp1Key), ["mine reverse"]);
  assert.equal(env.snippetDrafts.listAll().length, 0);
});

test("starting in a remote space triggers 0 local snippet reads and 0 folder watches", async (t) => {
  const env = await setupEnv(t, { initialSpace: "remote/sp2" });
  writeSeed(env.dirA, env.sp1Key, "local only");
  const syncCx = env.makeCx();
  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  env.sync.render(env.syncCopy, syncCx);
  await ctrl.reloadSnippets();
  await until(() => ctrl.wakers.size >= 5, { label: "controller loops to park in remote space" });

  const snippetReads = env.envState.reads.filter((p) => p.endsWith("snippets.json"));
  const snippetWatches = env.envState.watches.filter((w) => w.dir === env.dirA);
  assert.deepEqual(snippetReads, []);
  assert.deepEqual(snippetWatches, []);
});

test("entering a remote space flushes previous local draft without stalling jobs, cancels snippet watch, and triggers 0 local reads/watches while remote", async (t) => {
  const env = await setupEnv(t, { initialSpace: "sp1" });
  writeSeed(env.dirA, env.sp1Key, "before remote");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  env.sync.render(env.syncCopy, syncCx);
  await until(
    () => env.envState.watches.some((w) => w.dir === env.dirA)
      && ctrl.snippetStore.stateFor(env.sp1Key, env.dirA).loaded,
    { label: "initial snippet load and folder watch" },
  );
  // Publish the snapshot after followSnippets finished loading snippets.json.
  env.sync.render(env.syncCopy, syncCx);

  // Local space loaded snippets.json and armed watchFolder(dirA).
  const localWatches = env.envState.watches.filter((w) => w.dir === env.dirA);
  assert.ok(localWatches.length >= 1);
  assert.equal(localWatches.at(-1).cancelled, false);

  env.side.init(env.sideCopy, sideCx);
  env.side.sync(env.sideCopy, sideCx);
  assert.equal(env.createdStates.length, 1);
  env.createdStates[0].set_value("flushed before going remote");
  env.createdStates[0].emit("change", {}, sideCx);

  // Switch to remote space: deliver snapshot to side.sync() BEFORE waking controller jobs (as main.js does).
  env.envState.setActiveSpace("remote/sp2");
  env.sync.render(env.syncCopy, syncCx);
  env.side.sync(env.sideCopy, sideCx);
  assert.equal(ctrl.jobs.length, 0);
  assert.equal(ctrl.snippetJobs.size, 0);
  assert.ok(env.createdStates.length >= 1);
  assert.equal(env.createdStates.every((s) => s.released), true);
  assert.equal(env.allTextareaStates.every((s) => s.released), true);

  // Run deferred 0ms wake timers and verify the controller job queue remains unblocked.
  for (const timer of env.timers.filter((rec) => rec.ms === 0 && !rec.cancelled)) timer.fn(syncCx);
  let laterJobRan = false;
  ctrl.job(() => { laterJobRan = true; });
  await until(
    () => readRows(env.dirA, env.sp1Key)[0] === "flushed before going remote"
      && localWatches.at(-1).cancelled
      && env.snippetDrafts.listAll().length === 0
      && laterJobRan,
    { label: "remote-switch draft flush, watch cancel, and follow-up job" },
  );
  assert.equal(ctrl.jobs.length, 0);
  assert.equal(ctrl.snippetJobs.size, 0);

  // Clear counters and exercise reloadSnippets + periodic timer while remote: must be 0 reads and 0 watches.
  await until(() => ctrl.wakers.size >= 5, { label: "controller loops to park before remote probe" });
  const readsBefore = env.envState.reads.length;
  const watchesBefore = env.envState.watches.length;
  await ctrl.reloadSnippets();
  for (const iv of env.intervals) iv.fn();
  await until(() => ctrl.wakers.size >= 5, { label: "controller loops to park after remote timer tick" });

  const readsAfter = env.envState.reads.slice(readsBefore).filter((p) => p.endsWith("snippets.json"));
  const watchesAfter = env.envState.watches.slice(watchesBefore).filter((w) => w.dir === env.dirA);
  assert.deepEqual(readsAfter, []);
  assert.deepEqual(watchesAfter, []);
});

test("changing editor.scratch.dir writes pending folder-A draft to folder A only, never folder B", async (t) => {
  const env = await setupEnv(t);
  const dirB = join(env.base, "scratch-b");
  mkdirSync(dirB, { recursive: true });
  writeSeed(env.dirA, env.sp1Key, "orig A");
  writeSeed(dirB, env.sp1Key, "orig B");

  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  // Edit snippet while scratchDir is dirA.
  env.createdStates[0].set_value("edited in folder A");
  env.createdStates[0].emit("change", {}, sideCx);

  // Switch editor.scratch.dir to dirB before debounce fires!
  env.envState.setShared("editor.scratch", { dir: dirB });
  env.sync.render(env.syncCopy, syncCx);
  env.side.sync(env.sideCopy, sideCx);

  // Non-update action bound to stale dirA is refused cleanly.
  const staleDirDel = await ctrl.snippetsAction(syncCx, env.sp1Key, {
    type: "delete",
    id: "s1",
    spaceKey: env.sp1Key,
    dir: env.dirA,
  });
  assert.equal(staleDirDel.ok, false);
  assert.match(staleDirDel.error, /Scratch folder changed/i);

  await env.sync.close(env.syncCopy);

  const docA = JSON.parse(readFileSync(storePathOf(env.dirA), "utf8"));
  const docB = JSON.parse(readFileSync(storePathOf(dirB), "utf8"));
  assert.equal(docA.spaces[env.sp1Key].snippets[0].text, "edited in folder A");
  assert.equal(docB.spaces[env.sp1Key].snippets[0].text, "orig B");
});

test("to-editor refuses to send stale disk text when pending draft flush fails, and delete discards draft only on success", async (t) => {
  const writeFailRef = { error: null };
  const env = await setupEnv(t, { writeFailRef });
  writeSeed(env.dirA, env.sp1Key, "old disk text");

  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  // Edit checked snippet s1, then make disk writes fail (simulating read-only folder).
  env.createdStates[0].set_value("unsaved newer text");
  env.createdStates[0].emit("change", {}, sideCx);
  writeFailRef.error = "EACCES: read-only folder";

  const toEdRes = await ctrl.snippetsAction(syncCx, env.sp1Key, {
    type: "to-editor",
    spaceKey: env.sp1Key,
    dir: env.dirA,
  });
  assert.equal(toEdRes.ok, false);
  assert.match(toEdRes.error, /read-only/i);
  assert.equal(env.snippetDrafts.has(env.dirA, env.sp1Key, "s1"), true);

  // Failed delete restores the pending draft instead of losing it.
  const failedDel = await ctrl.snippetsAction(syncCx, env.sp1Key, {
    type: "delete",
    id: "s1",
    spaceKey: env.sp1Key,
    dir: env.dirA,
  });
  assert.equal(failedDel.ok, false);
  assert.equal(env.snippetDrafts.has(env.dirA, env.sp1Key, "s1"), true);

  // Successful delete permanently clears the draft so close never resurrects s1.
  writeFailRef.error = null;
  const okDel = await ctrl.snippetsAction(syncCx, env.sp1Key, {
    type: "delete",
    id: "s1",
    spaceKey: env.sp1Key,
    dir: env.dirA,
  });
  assert.equal(okDel.ok, true);
  assert.equal(env.snippetDrafts.has(env.dirA, env.sp1Key, "s1"), false);

  await env.sync.close(env.syncCopy);
  const finalDoc = JSON.parse(readFileSync(storePathOf(env.dirA), "utf8"));
  assert.deepEqual(finalDoc.spaces[env.sp1Key].snippets, []);
});

test("editing back to a previously acknowledged value after an external refresh registers a fresh draft and persists", async (t) => {
  const env = await setupEnv(t);
  writeSeed(env.dirA, env.sp1Key, "seed");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  const state = env.createdStates[0];
  state.set_value("mine");
  state.emit("change", {}, sideCx);
  state.emit("blur", {}, sideCx);
  await until(
    () => readRows(env.dirA, env.sp1Key)[0] === "mine" && env.snippetDrafts.listAll().length === 0,
    { label: "first save of mine" },
  );
  env.side.sync(env.sideCopy, sideCx);

  // External writer changes disk to "external" and refresh applies clean snapshot.
  writeSeed(env.dirA, env.sp1Key, "external");
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.sync(env.sideCopy, sideCx);
  assert.equal(state.value(), "external");

  // User edits back to "mine": must compare against displayed "external", not stale acknowledged base.
  state.set_value("mine");
  state.emit("change", {}, sideCx);
  assert.equal(env.snippetDrafts.listAll().length, 1);
  assert.equal(env.snippetDrafts.listAll()[0].baseText, "external");

  // Subsequent refresh must preserve "mine" instead of erasing it back to "external".
  env.side.sync(env.sideCopy, sideCx);
  assert.equal(state.value(), "mine");

  state.emit("blur", {}, sideCx);
  await until(
    () => readRows(env.dirA, env.sp1Key)[0] === "mine" && env.snippetDrafts.listAll().length === 0,
    { label: "second save of mine after external edit" },
  );
});

test("delete immediately followed by side.close() never resurrects the deleted snippet", async (t) => {
  const env = await setupEnv(t);
  writeSeed(env.dirA, env.sp1Key, "seed");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  env.createdStates[0].set_value("mine");
  env.createdStates[0].emit("change", {}, sideCx);

  // Submit delete and immediately close side BEFORE the delete job runs on ctrl.jobs.
  const del = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
  const closing = env.side.close(env.sideCopy);
  ctrl.wake();

  const status = await settleWithin(Promise.all([del, closing]), 250);
  assert.equal(status, "done");
  const delRes = await del;
  assert.equal(delRes.ok, true);
  assert.deepEqual(delRes.items, []);
  assert.deepEqual(readRows(env.dirA, env.sp1Key), []);
  assert.equal(env.snippetDrafts.listAll().length, 0);
});

test("delete aborts an already-queued update-text before mutation and restores draft when delete fails", async (t) => {
  const writeFailRef = { error: null };
  const env = await setupEnv(t, { writeFailRef });
  writeSeed(env.dirA, env.sp1Key, "seed");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  let releaseGate = null;
  let gateArmed = false;
  const origWrite = env.envState.writeTextFile;
  env.envState.writeTextFile = async (path, text, expected) => {
    if (gateArmed && !releaseGate) {
      await new Promise((resolve) => { releaseGate = resolve; });
    }
    return origWrite(path, text, expected);
  };

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  // Hold the store queue open with a toggle-checked mutation so update-text queues behind it.
  gateArmed = true;
  const blocker = ctrl.snippetStore.mutate({
    dir: env.dirA,
    spaceKey: env.sp1Key,
    spaceName: "Alpha",
    op: { type: "toggle-checked", id: "s1", checked: false },
  });
  await until(() => typeof releaseGate === "function", { label: "store queue write gate" });

  // Queue an update-text via blur while the store queue is blocked, then submit delete!
  env.createdStates[0].set_value("mine queued");
  env.createdStates[0].emit("change", {}, sideCx);
  env.createdStates[0].emit("blur", {}, sideCx);

  // Make delete fail first to verify the held draft is restored without being marked acknowledged.
  writeFailRef.error = "EACCES: read-only";
  const failDel = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
  ctrl.wake();
  gateArmed = false;
  releaseGate();
  await blocker;
  const failRes = await failDel;
  assert.equal(failRes.ok, false);
  assert.equal(env.snippetDrafts.has(env.dirA, env.sp1Key, "s1"), true);
  assert.equal(env.snippetDrafts.get(env.dirA, env.sp1Key, "s1").draftText, "mine queued");
  // The queued update-text was aborted cleanly before mutating disk!
  assert.deepEqual(readRows(env.dirA, env.sp1Key), ["seed"]);

  // Now allow writes and delete again: row is removed and never resurrected.
  writeFailRef.error = null;
  const okDel = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
  ctrl.wake();
  const okRes = await okDel;
  assert.equal(okRes.ok, true);
  assert.deepEqual(readRows(env.dirA, env.sp1Key), []);
  await env.side.close(env.sideCopy);
  assert.deepEqual(readRows(env.dirA, env.sp1Key), []);
});

test("typing mine2 while mine is being forked chains save onto the retargeted ID and reconciles both rows", async (t) => {
  const env = await setupEnv(t);
  writeSeed(env.dirA, env.sp1Key, "seed");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  const state = env.createdStates[0];
  state.set_value("mine");
  state.emit("change", {}, sideCx);

  // External writer edits s1 before blur flushes "mine", and user types "mine2" mid-flight.
  writeSeed(env.dirA, env.sp1Key, "external");
  state.emit("blur", {}, sideCx);
  state.set_value("mine2");
  state.emit("change", {}, sideCx);
  ctrl.wake();

  await until(
    () => {
      const rows = readRows(env.dirA, env.sp1Key);
      return rows.length === 2 && rows[0] === "external" && rows[1] === "mine2"
        && env.snippetDrafts.listAll().length === 0;
    },
    { label: "retargeted chained save after fork" },
  );

  // Reconcile view rows: old row s1 shows "external" with stale debounce cancelled; forked row shows "mine2".
  env.side.sync(env.sideCopy, sideCx);
  const activeTimers = env.timers.filter((rec) => rec.ms === 500 && !rec.cancelled);
  assert.equal(activeTimers.length, 0);
  assert.deepEqual(env.createdStates.map((s) => s.value()), ["external", "mine2"]);
  assert.deepEqual(readRows(env.dirA, env.sp1Key), ["external", "mine2"]);
  assert.equal(env.snippetDrafts.listAll().length, 0);
});

test("failed chained save after fork keeps mine2 as a retryable draft on the forked row and recovers on retry", async (t) => {
  const writeFailRef = { error: null };
  const env = await setupEnv(t, { writeFailRef });
  writeSeed(env.dirA, env.sp1Key, "seed");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  // Succeed on the fork write (first write), then fail the chained write for "mine2" (second write).
  let writeCount = 0;
  const origWrite = env.envState.writeTextFile;
  env.envState.writeTextFile = async (path, text, expected) => {
    writeCount += 1;
    if (writeCount === 2) throw new Error("ENOSPC: disk full");
    return origWrite(path, text, expected);
  };

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  const state = env.createdStates[0];
  state.set_value("mine");
  state.emit("change", {}, sideCx);
  writeSeed(env.dirA, env.sp1Key, "external");
  state.emit("blur", {}, sideCx);
  state.set_value("mine2");
  state.emit("change", {}, sideCx);

  await until(
    () => env.snippetDrafts.listAll().length === 1 && env.snippetDrafts.listAll()[0].failed === true,
    { label: "failed chained save on retargeted fork draft" },
  );
  const failedDraft = env.snippetDrafts.listAll()[0];
  assert.notEqual(failedDraft.id, "s1");
  assert.equal(failedDraft.draftText, "mine2");
  assert.deepEqual(readRows(env.dirA, env.sp1Key), ["external", "mine"]);

  env.side.sync(env.sideCopy, sideCx);
  assert.deepEqual(env.createdStates.map((s) => s.value()), ["external", "mine2"]);

  // Retrying saves "mine2" onto the forked row cleanly.
  const retryRes = await ctrl.flushRegisteredDrafts({ dir: env.dirA, spaceKey: env.sp1Key, force: true });
  assert.equal(retryRes.ok, true);
  assert.deepEqual(readRows(env.dirA, env.sp1Key), ["external", "mine2"]);
  assert.equal(env.snippetDrafts.listAll().length, 0);
});

test("refresh during pending delete preserves draft and persists it on overlapping Promise.all([sync.close, side.close])", async (t) => {
  const env = await setupEnv(t);
  writeSeed(env.dirA, env.sp1Key, "seed");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  const state = env.createdStates[0];
  state.set_value("mine");
  state.emit("change", {}, sideCx);

  // Queue delete and deliver a snapshot refresh before the queued delete runs.
  const del = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
  env.side.sync(env.sideCopy, sideCx);
  assert.equal(state.value(), "mine");

  const status = await settleWithin(
    Promise.all([env.sync.close(env.syncCopy), env.side.close(env.sideCopy)]),
    250,
  );
  assert.equal(status, "done");
  const delRes = await del;
  assert.equal(delRes.ok, false);
  assert.match(delRes.error, /Editor closing/i);
  assert.deepEqual(readRows(env.dirA, env.sp1Key), ["mine"]);
  assert.deepEqual(env.snippetDrafts.listAll(), []);
});

test("refresh during pending delete preserves draft and persists it on overlapping Promise.all([side.close, sync.close])", async (t) => {
  const env = await setupEnv(t);
  writeSeed(env.dirA, env.sp1Key, "seed");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  const state = env.createdStates[0];
  state.set_value("mine");
  state.emit("change", {}, sideCx);

  // Queue delete and deliver a snapshot refresh before the queued delete runs.
  const del = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
  env.side.sync(env.sideCopy, sideCx);
  assert.equal(state.value(), "mine");

  const status = await settleWithin(
    Promise.all([env.side.close(env.sideCopy), env.sync.close(env.syncCopy)]),
    250,
  );
  assert.equal(status, "done");
  const delRes = await del;
  assert.equal(delRes.ok, false);
  assert.match(delRes.error, /Editor closing/i);
  assert.deepEqual(readRows(env.dirA, env.sp1Key), ["mine"]);
  assert.deepEqual(env.snippetDrafts.listAll(), []);
});

test("stale view capture after abortDelete never drops a restored draft on close", async (t) => {
  const env = await setupEnv(t);
  writeSeed(env.dirA, env.sp1Key, "seed");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  const state = env.createdStates[0];
  state.set_value("mine");
  state.emit("change", {}, sideCx);

  const del = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
  // Simulate a stale TextareaState holding lastSavedText without a user change event.
  state.set_value("seed");

  const status = await settleWithin(
    Promise.all([env.sync.close(env.syncCopy), env.side.close(env.sideCopy)]),
    250,
  );
  assert.equal(status, "done");
  const delRes = await del;
  assert.equal(delRes.ok, false);
  assert.match(delRes.error, /Editor closing/i);
  assert.deepEqual(readRows(env.dirA, env.sp1Key), ["mine"]);
  assert.deepEqual(env.snippetDrafts.listAll(), []);
});

test("failed delete restores draft against stale blur, genuine revert clears it, and successful delete after refresh removes row", async (t) => {
  const writeFailRef = { error: null };
  const env = await setupEnv(t, { writeFailRef });
  writeSeed(env.dirA, env.sp1Key, "seed");
  const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
  const sideCx = env.makeCx();

  env.sync.init(env.syncCopy, syncCx);
  const ctrl = env.syncCopy.own.controller;
  await ctrl.snippetStore.load(env.dirA);
  env.sync.render(env.syncCopy, syncCx);
  env.side.init(env.sideCopy, sideCx);

  const state = env.createdStates[0];
  state.set_value("mine");
  state.emit("change", {}, sideCx);

  writeFailRef.error = "EACCES: read-only";
  const failDel = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
  env.side.sync(env.sideCopy, sideCx);
  assert.equal(state.value(), "mine");
  ctrl.wake();
  const failRes = await failDel;
  assert.equal(failRes.ok, false);
  assert.equal(env.snippetDrafts.get(env.dirA, env.sp1Key, "s1")?.draftText, "mine");

  // Stale view handle holding "seed" on blur must heal to "mine" instead of erasing the restored draft.
  state.set_value("seed");
  state.emit("blur", {}, sideCx);
  await until(
    () => env.snippetDrafts.get(env.dirA, env.sp1Key, "s1")?.failed === true,
    { label: "failed blur flush preserving restored draft" },
  );
  assert.equal(state.value(), "mine");
  assert.equal(env.snippetDrafts.get(env.dirA, env.sp1Key, "s1")?.draftText, "mine");

  // Allow writes and verify a genuine user change back to "seed" clears the draft cleanly.
  writeFailRef.error = null;
  state.set_value("seed");
  state.emit("change", {}, sideCx);
  state.emit("blur", {}, sideCx);
  await until(
    () => env.snippetDrafts.listAll().length === 0,
    { label: "clean flush after genuine user revert" },
  );
  assert.deepEqual(readRows(env.dirA, env.sp1Key), ["seed"]);

  // Type again, queue delete, deliver refresh, let delete succeed, and close immediately: row stays deleted.
  state.set_value("mine again");
  state.emit("change", {}, sideCx);
  const okDel = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
  env.side.sync(env.sideCopy, sideCx);
  assert.equal(state.value(), "mine again");
  const sideClosing = env.side.close(env.sideCopy);
  ctrl.wake();
  const okStatus = await settleWithin(Promise.all([okDel, sideClosing]), 250);
  assert.equal(okStatus, "done");
  assert.equal((await okDel).ok, true);
  assert.deepEqual(readRows(env.dirA, env.sp1Key), []);
  assert.deepEqual(env.snippetDrafts.listAll(), []);
});

test("pending edit during delayed failed delete persists mine2 with refresh, without refresh, and from a clean row", async (t) => {
  for (const scenario of [
    { name: "dirty row with refresh", initialEdit: "mine", refresh: true },
    { name: "dirty row without refresh", initialEdit: "mine", refresh: false },
    { name: "clean row with refresh", initialEdit: null, refresh: true },
  ]) {
    await t.test(scenario.name, async (st) => {
      const writeFailRef = { error: "EACCES" };
      const env = await setupEnv(st, { writeFailRef });
      writeSeed(env.dirA, env.sp1Key, "seed");
      const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
      const sideCx = env.makeCx();

      env.sync.init(env.syncCopy, syncCx);
      const ctrl = env.syncCopy.own.controller;
      await ctrl.snippetStore.load(env.dirA);
      env.sync.render(env.syncCopy, syncCx);
      env.side.init(env.sideCopy, sideCx);

      const state = env.createdStates[0];
      const type = (text) => {
        state.set_value(text);
        state.emit("change", {}, sideCx);
      };

      if (scenario.initialEdit !== null) type(scenario.initialEdit);

      const del = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
      type("mine2");
      assert.equal(state.value(), "mine2");
      assert.deepEqual(env.snippetDrafts.listAll(), []);
      assert.equal(env.snippetDrafts.heldDeleteDraft(env.dirA, env.sp1Key, "s1")?.draftText, "mine2");
      assert.equal(env.snippetDrafts.heldDeleteDraft(env.dirA, env.sp1Key, "s1")?.discarded, true);

      if (scenario.refresh) {
        env.side.sync(env.sideCopy, sideCx);
        assert.equal(state.value(), "mine2");
      }

      ctrl.wake();
      const delRes = await del;
      assert.equal(delRes.ok, false);
      assert.equal(env.snippetDrafts.get(env.dirA, env.sp1Key, "s1")?.draftText, "mine2");

      writeFailRef.error = null;
      const status = await settleWithin(
        Promise.all([env.sync.close(env.syncCopy), env.side.close(env.sideCopy)]),
        250,
      );
      assert.equal(status, "done");
      assert.deepEqual(readRows(env.dirA, env.sp1Key), ["mine2"]);
      assert.deepEqual(env.snippetDrafts.listAll(), []);
    });
  }
});

test("pending edit during successful delete is discarded on immediate close, and clean or reverted failed deletes preserve external disk edits", async (t) => {
  await t.test("successful delete after pending edit leaves [] on disk even on immediate side.close()", async (st) => {
    const env = await setupEnv(st);
    writeSeed(env.dirA, env.sp1Key, "seed");
    const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
    const sideCx = env.makeCx();

    env.sync.init(env.syncCopy, syncCx);
    const ctrl = env.syncCopy.own.controller;
    await ctrl.snippetStore.load(env.dirA);
    env.sync.render(env.syncCopy, syncCx);
    env.side.init(env.sideCopy, sideCx);

    const state = env.createdStates[0];
    const del = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
    state.set_value("mine2");
    state.emit("change", {}, sideCx);
    const held = env.snippetDrafts.heldDeleteDraft(env.dirA, env.sp1Key, "s1");
    assert.equal(held?.draftText, "mine2");
    assert.equal(held?.discarded, true);

    ctrl.wake();
    const delRes = await del;
    assert.equal(delRes.ok, true);
    assert.equal(held.discarded, true);
    assert.equal(env.snippetDrafts.heldDeleteDraft(env.dirA, env.sp1Key, "s1"), null);

    // Immediate side.close() before any snapshot refresh must not resurrect s1.
    const status = await settleWithin(env.side.close(env.sideCopy), 250);
    assert.equal(status, "done");
    assert.deepEqual(readRows(env.dirA, env.sp1Key), []);
    assert.deepEqual(env.snippetDrafts.listAll(), []);
  });

  await t.test("clean row with no pending edit preserves external disk edit after failed delete", async (st) => {
    const writeFailRef = { error: "EACCES" };
    const env = await setupEnv(st, { writeFailRef });
    writeSeed(env.dirA, env.sp1Key, "seed");
    const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
    const sideCx = env.makeCx();

    env.sync.init(env.syncCopy, syncCx);
    const ctrl = env.syncCopy.own.controller;
    await ctrl.snippetStore.load(env.dirA);
    env.sync.render(env.syncCopy, syncCx);
    env.side.init(env.sideCopy, sideCx);

    const del = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
    writeSeed(env.dirA, env.sp1Key, "external");
    ctrl.wake();
    assert.equal((await del).ok, false);

    writeFailRef.error = null;
    const status = await settleWithin(
      Promise.all([env.sync.close(env.syncCopy), env.side.close(env.sideCopy)]),
      250,
    );
    assert.equal(status, "done");
    assert.deepEqual(readRows(env.dirA, env.sp1Key), ["external"]);
    assert.deepEqual(env.snippetDrafts.listAll(), []);
  });

  await t.test("reverting a dirty row back to base during pending delete clears held draft and preserves external disk edit", async (st) => {
    const writeFailRef = { error: "EACCES" };
    const env = await setupEnv(st, { writeFailRef });
    writeSeed(env.dirA, env.sp1Key, "seed");
    const syncCx = env.makeCx(() => env.sync.render(env.syncCopy, syncCx));
    const sideCx = env.makeCx();

    env.sync.init(env.syncCopy, syncCx);
    const ctrl = env.syncCopy.own.controller;
    await ctrl.snippetStore.load(env.dirA);
    env.sync.render(env.syncCopy, syncCx);
    env.side.init(env.sideCopy, sideCx);

    const state = env.createdStates[0];
    state.set_value("mine");
    state.emit("change", {}, sideCx);

    const del = env.sideCopy.snippets({ type: "delete", id: "s1", spaceKey: env.sp1Key, dir: env.dirA });
    state.set_value("seed");
    state.emit("change", {}, sideCx);
    assert.equal(env.snippetDrafts.heldDeleteDraft(env.dirA, env.sp1Key, "s1"), null);

    writeSeed(env.dirA, env.sp1Key, "external");
    ctrl.wake();
    assert.equal((await del).ok, false);

    writeFailRef.error = null;
    const status = await settleWithin(
      Promise.all([env.sync.close(env.syncCopy), env.side.close(env.sideCopy)]),
      250,
    );
    assert.equal(status, "done");
    assert.deepEqual(readRows(env.dirA, env.sp1Key), ["external"]);
    assert.deepEqual(env.snippetDrafts.listAll(), []);
  });
});
