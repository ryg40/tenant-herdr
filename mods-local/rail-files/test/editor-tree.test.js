// node --test mods-local/rail-files/test/editor-tree.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPEN_KEY, freshRequest } from "../../_lib/editor/open-request.js";
import { editorPaths, editorRoots } from "../../_lib/editor/paths.js";
import { TREE_REVEAL_KEY, TREE_ROOT_KEY, nextTreeReveal, setTreeRoot } from "../../_lib/editor/tree-root.js";
import {
  DIRECTORY_LIST_SCRIPT,
  decideFileClick,
  fallbackFromRootError,
  followEditorFile,
  loadSpaceState,
  resolveContext,
  saveSpaceState,
} from "../editor-tree.js";

const ROOTS = editorRoots({ appHome: "/home/u/.config/herdr-app", home: "/home/u" });

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
  };
}

test("refuses an editor open request when the feature is off, for a remote space, or on a modifier click", () => {
  const now = 1_700_000_000_000;
  const cases = [
    { label: "column off", features: { enabled: true, tree: true, column: false }, spaceId: "s1", machine: null },
    { label: "master switch off", features: { enabled: false, tree: true }, spaceId: "s1", machine: null },
    { label: "tree switch off", features: { enabled: true, tree: false }, spaceId: "s1", machine: null },
    { label: "remote space id", features: { enabled: true, tree: true }, spaceId: "vps/s1", machine: null },
    { label: "remote machine", features: { enabled: true, tree: true }, spaceId: "s1", machine: "vps" },
    { label: "shift preview click", features: { enabled: true, tree: true }, spaceId: "s1", machine: null, modifiers: { shift: true } },
    { label: "alt preview click", features: { enabled: true, tree: true }, spaceId: "s1", machine: null, modifiers: { alt: true } },
    { label: "ctrl preview click", features: { enabled: true, tree: true }, spaceId: "s1", machine: null, modifiers: { control: true } },
    { label: "cmd preview click", features: { enabled: true, tree: true }, spaceId: "s1", machine: null, modifiers: { platform: true } },
  ];
  for (const c of cases) {
    const result = decideFileClick({
      features: { column: true, ...c.features },
      spaceId: c.spaceId,
      machine: c.machine,
      root: "/home/u/repo",
      relPath: "src/main.js",
      modifiers: c.modifiers ?? null,
      now,
      roots: ROOTS,
    });
    assert.equal(result.action, "preview", c.label);
    assert.equal(result.request, undefined, c.label);
  }

  const allowed = decideFileClick({
    features: { enabled: true, tree: true, column: true },
    spaceId: "s1",
    machine: null,
    root: "/home/u/repo",
    relPath: "src/main.js",
    modifiers: { shift: false, alt: false, control: false, platform: false },
    now,
    random: () => 0.25,
    roots: ROOTS,
  });
  assert.equal(allowed.action, "open");
  assert.equal(allowed.key, OPEN_KEY);
  const parsed = freshRequest(allowed.request, now, now - 1);
  assert.deepEqual(parsed, {
    id: allowed.request.id,
    space: "s1",
    path: "/home/u/repo/src/main.js",
    line: null,
    col: null,
  });
});

test("stored open folders of space A are not shown for space B", () => {
  const storage = memoryStorage();
  const keyA = editorPaths(ROOTS, "space-a").key;
  const keyB = editorPaths(ROOTS, "space-b").key;

  assert.equal(saveSpaceState(storage, keyA, { folders: ["src", "src/ui"], selected: "src/ui/app.js" }), true);
  assert.deepEqual(loadSpaceState(storage, keyB), { folders: [], selected: null });

  assert.equal(saveSpaceState(storage, keyB, { folders: ["docs"], selected: "docs/index.md" }), true);
  assert.deepEqual(loadSpaceState(storage, keyA), { folders: ["src", "src/ui"], selected: "src/ui/app.js" });
  assert.deepEqual(loadSpaceState(storage, keyB), { folders: ["docs"], selected: "docs/index.md" });
});

test("custom tree root isolates spaces, rejects invalid or remote roots, and opens outside-space files in the same space", () => {
  const features = { enabled: true, tree: true, column: true };
  const keyA = editorPaths(ROOTS, "space-a").key;
  const keyB = editorPaths(ROOTS, "space-b").key;

  let treeRoots = setTreeRoot({}, keyA, "/tmp/outside-notes/");
  treeRoots = { ...treeRoots, [keyB]: "relative/invalid" };

  // Space A uses its chosen custom root outside the space; Space B ignores invalid value and keeps its space folder.
  const ctxA = resolveContext({
    activeSpace: { id: "space-a", folder: "/home/u/repo-a", machine: null },
    features,
    treeRoots,
    roots: ROOTS,
  });
  assert.equal(ctxA.mode, "space");
  assert.equal(ctxA.cwd, "/tmp/outside-notes");
  assert.equal(ctxA.spaceFolder, "/home/u/repo-a");
  assert.equal(ctxA.isCustomRoot, true);
  assert.equal(ctxA.customRoot, "/tmp/outside-notes");

  const ctxB = resolveContext({
    activeSpace: { id: "space-b", folder: "/home/u/repo-b", machine: null },
    features,
    treeRoots,
    roots: ROOTS,
  });
  assert.equal(ctxB.mode, "space");
  assert.equal(ctxB.cwd, "/home/u/repo-b");
  assert.equal(ctxB.isCustomRoot, false);
  assert.equal(ctxB.customRoot, null);

  // Remote space ignores custom roots and stays in pane mode.
  const ctxRemote = resolveContext({
    activeSpace: { id: "vps/space-a", folder: "/srv/app", machine: "vps" },
    features,
    treeRoots: { [keyA]: "/tmp/outside-notes", "vps/space-a": "/etc" },
    roots: ROOTS,
  });
  assert.equal(ctxRemote.mode, "pane");
  assert.equal(ctxRemote.cwd, "/srv/app");
  assert.equal(ctxRemote.isCustomRoot, false);

  // Clicking a file in the outside-space root opens it in Space A's editor; modifier click still previews.
  const now = 1_700_000_000_000;
  const openOutside = decideFileClick({
    features,
    spaceId: ctxA.spaceId,
    spaceKey: ctxA.spaceKey,
    machine: ctxA.on,
    root: ctxA.cwd,
    relPath: "sub/note.md",
    modifiers: null,
    now,
    random: () => 0.5,
    roots: ROOTS,
  });
  assert.equal(openOutside.action, "open");
  assert.equal(openOutside.request.space, "space-a");
  assert.equal(openOutside.request.path, "/tmp/outside-notes/sub/note.md");

  const previewOutside = decideFileClick({
    features,
    spaceId: ctxA.spaceId,
    spaceKey: ctxA.spaceKey,
    machine: ctxA.on,
    root: ctxA.cwd,
    relPath: "sub/note.md",
    modifiers: { alt: true },
    now,
    roots: ROOTS,
  });
  assert.equal(previewOutside.action, "preview");

  // Custom root at "/" joins cleanly without double slashes; custom root equal to spaceFolder is not flagged custom.
  const ctxRoot = resolveContext({
    activeSpace: { id: "space-a", folder: "/home/u/repo-a", machine: null },
    features,
    treeRoots: { [keyA]: "/" },
    roots: ROOTS,
  });
  assert.equal(ctxRoot.cwd, "/");
  assert.equal(ctxRoot.isCustomRoot, true);
  const openAtRoot = decideFileClick({
    features,
    spaceId: ctxRoot.spaceId,
    spaceKey: ctxRoot.spaceKey,
    machine: ctxRoot.on,
    root: ctxRoot.cwd,
    relPath: "etc/hosts",
    modifiers: null,
    now,
    random: () => 0.25,
    roots: ROOTS,
  });
  assert.equal(openAtRoot.action, "open");
  assert.equal(openAtRoot.request.path, "/etc/hosts");

  const ctxSame = resolveContext({
    activeSpace: { id: "space-a", folder: "/home/u/repo-a", machine: null },
    features,
    treeRoots: { [keyA]: "/home/u/repo-a/" },
    roots: ROOTS,
  });
  assert.equal(ctxSame.cwd, "/home/u/repo-a");
  assert.equal(ctxSame.isCustomRoot, false);
});

test("followEditorFile tracks the current file only when below the active tree root", () => {
  const state = {
    buffers: [
      { id: 1, path: "/home/u/repo/src/ui/tabs.js", current: true },
      { id: 2, path: "/tmp/outside/note.md", current: false },
    ],
  };

  const inside = followEditorFile(state, "/home/u/repo");
  assert.equal(inside.relFile, "src/ui/tabs.js");
  assert.deepEqual(inside.ancestors, ["src", "src/ui"]);

  const deeper = followEditorFile(state, "/home/u/repo/src");
  assert.equal(deeper.relFile, "ui/tabs.js");
  assert.deepEqual(deeper.ancestors, ["ui"]);

  const outside = followEditorFile(state, "/tmp/outside");
  assert.equal(outside.absFile, "/home/u/repo/src/ui/tabs.js");
  assert.equal(outside.relFile, null);
  assert.deepEqual(outside.ancestors, []);
});

test("deleted or unreadable custom root clears editor.tree-root for that space only and never loops on space folder", () => {
  const features = { enabled: true, tree: true };
  const keyA = editorPaths(ROOTS, "space-a").key;
  const keyB = editorPaths(ROOTS, "space-b").key;
  const treeRoots = { [keyA]: "/tmp/deleted-dir", [keyB]: "/tmp/valid-b" };

  const ctxCustom = resolveContext({
    activeSpace: { id: "space-a", folder: "/home/u/repo-a", machine: null },
    features,
    treeRoots,
    roots: ROOTS,
  });
  const fb = fallbackFromRootError({
    context: ctxCustom,
    treeRoots,
    error: new Error("Cannot list this folder"),
    homeDir: "/home/u",
  });
  assert.equal(fb.fallback, true);
  assert.equal(fb.key, TREE_ROOT_KEY);
  assert.deepEqual(fb.nextRoots, { [keyB]: "/tmp/valid-b" });
  assert.ok(fb.notice.includes("/tmp/deleted-dir"));

  // After clearing space-a's entry, resolving again lands on the space folder; an error there does not loop.
  const ctxSpace = resolveContext({
    activeSpace: { id: "space-a", folder: "/home/u/repo-a", machine: null },
    features,
    treeRoots: fb.nextRoots,
    roots: ROOTS,
  });
  assert.equal(ctxSpace.cwd, "/home/u/repo-a");
  assert.equal(ctxSpace.isCustomRoot, false);
  const noLoop = fallbackFromRootError({
    context: ctxSpace,
    treeRoots: fb.nextRoots,
    error: new Error("Cannot list this folder"),
    homeDir: "/home/u",
  });
  assert.equal(noLoop.fallback, false);
});

function parseListing(stdout) {
  const fields = stdout.split("\0");
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  }
  return out;
}

test("DIRECTORY_LIST_SCRIPT handles ..notes, special names, empty dir, /, missing dir, and unreadable dir", () => {
  // Confirm rail-files/main.js executes DIRECTORY_LIST_SCRIPT directly.
  const mainSource = readFileSync(new URL("../main.js", import.meta.url), "utf8");
  assert.match(mainSource, /DIRECTORY_LIST_SCRIPT/);
  assert.match(mainSource, /exec\("sh",\s*\["-c",\s*DIRECTORY_LIST_SCRIPT,\s*"files",\s*path\]/);

  const base = mkdtempSync(join(tmpdir(), "rail-files-dir-"));
  const unreadable = join(base, "no-read");
  try {
    // Folder containing only ..notes (matches last glob "$d"/..?* with n <= 500) must exit 0.
    const onlyDoubleDot = join(base, "only-double-dot");
    mkdirSync(onlyDoubleDot);
    writeFileSync(join(onlyDoubleDot, "..notes"), "x");
    const rOnly = spawnSync("sh", ["-c", DIRECTORY_LIST_SCRIPT, "files", onlyDoubleDot], { encoding: "utf8" });
    assert.equal(rOnly.status, 0);
    assert.deepEqual(parseListing(rOnly.stdout), [{ name: "..notes", dir: false }]);

    // Mixed fixture with special characters, ..notes, dotfile, subdirectory, and skipped .git.
    const mixed = join(base, "mixed");
    mkdirSync(mixed);
    writeFileSync(join(mixed, "a ' * ?"), "");
    writeFileSync(join(mixed, "..notes"), "");
    writeFileSync(join(mixed, ".env"), "");
    mkdirSync(join(mixed, "sub"));
    mkdirSync(join(mixed, ".git"));
    const rMixed = spawnSync("sh", ["-c", DIRECTORY_LIST_SCRIPT, "files", mixed], { encoding: "utf8" });
    assert.equal(rMixed.status, 0);
    const items = parseListing(rMixed.stdout).sort((a, b) => a.name.localeCompare(b.name));
    assert.deepEqual(items, [
      { name: "..notes", dir: false },
      { name: ".env", dir: false },
      { name: "a ' * ?", dir: false },
      { name: "sub", dir: true },
    ]);

    // Empty directory exits 0 with no entries.
    const empty = join(base, "empty");
    mkdirSync(empty);
    const rEmpty = spawnSync("sh", ["-c", DIRECTORY_LIST_SCRIPT, "files", empty], { encoding: "utf8" });
    assert.equal(rEmpty.status, 0);
    assert.deepEqual(parseListing(rEmpty.stdout), []);

    // Root "/" exits 0 and yields entries without error.
    const rRoot = spawnSync("sh", ["-c", DIRECTORY_LIST_SCRIPT, "files", "/"], { encoding: "utf8" });
    assert.equal(rRoot.status, 0);
    assert.ok(parseListing(rRoot.stdout).length > 0);

    // Missing path and regular file exit 1.
    const rMissing = spawnSync("sh", ["-c", DIRECTORY_LIST_SCRIPT, "files", join(base, "does-not-exist")], { encoding: "utf8" });
    assert.equal(rMissing.status, 1);
    const filePath = join(base, "plain-file");
    writeFileSync(filePath, "hi");
    const rFile = spawnSync("sh", ["-c", DIRECTORY_LIST_SCRIPT, "files", filePath], { encoding: "utf8" });
    assert.equal(rFile.status, 1);

    // Unreadable directory (chmod 000) exits 1 when not running as root.
    if (typeof process.getuid !== "function" || process.getuid() !== 0) {
      mkdirSync(unreadable);
      chmodSync(unreadable, 0o000);
      const rUnreadable = spawnSync("sh", ["-c", DIRECTORY_LIST_SCRIPT, "files", unreadable], { encoding: "utf8" });
      assert.equal(rUnreadable.status, 1);
    }
  } finally {
    try { chmodSync(unreadable, 0o700); } catch { /* ignore */ }
    rmSync(base, { recursive: true, force: true });
  }
});

test("rail-files closes an open preview when editor.tree-reveal targets the active local space, even with unchanged root", async () => {
  const el = () => {
    const proxy = new Proxy({}, {
      get(_t, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        if (prop === "when") return (on, fn) => (on ? fn(proxy) : proxy);
        return () => proxy;
      },
    });
    return proxy;
  };
  let released = 0;
  const state = {
    spaces: [{ id: "space-a", folder: "/home/u/repo-a", active: true, machine: null }],
    shared: {
      "editor.features": { enabled: true, tree: true, column: true },
      // Pre-existing reveal event from before mount must not close a later preview.
      [TREE_REVEAL_KEY]: { space: editorPaths(ROOTS, "space-a").key, seq: 4 },
    },
    el,
    onRelease: () => { released += 1; },
  };
  globalThis.__railFilesRevealTest = state;

  const stubs = {
    "gpui-kit": `
      export class View {}
      export const div = () => globalThis.__railFilesRevealTest.el();
      export const svg = () => globalThis.__railFilesRevealTest.el();
    `,
    "gpui-base": `
      export const v_flex = () => globalThis.__railFilesRevealTest.el();
      export const h_flex = () => globalThis.__railFilesRevealTest.el();
      export const Editor = { new: () => globalThis.__railFilesRevealTest.el() };
      export const EditorState = { new: () => ({ release: () => globalThis.__railFilesRevealTest.onRelease() }) };
    `,
    herdr: `
      const s = () => globalThis.__railFilesRevealTest;
      export const spaces = () => s().spaces;
      export const terminals = () => [];
      export const panes = () => [];
      export const focused = () => null;
      export const exec = async () => ({ code: 0, stdout: "", stderr: "" });
      export const readTextFile = async () => "hello";
      export const watchFolder = () => Object.assign(new Promise(() => {}), { cancel() {} });
      export const theme = () => new Proxy({}, { get: () => "#808080" });
      export const settings = () => ({ font_family: "JetBrains Mono", font_size: 13 });
      export const window = () => ({ active: true, platform: "linux" });
      export const props = () => ({});
      export const layout = () => ({ id: "root", type: "row", children: [] });
      export const run = () => null;
      export const shared = (k) => s().shared[k] ?? null;
      export const setShared = (k, v) => { s().shared[k] = v; return null; };
      export const appHome = () => "/home/u/.config/herdr-app";
      export const home = () => "/home/u";
      export const checking = () => false;
      export const notify = () => "n1";
    `,
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-rf:${specifier}`, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.startsWith("stub-rf:")) {
        return { format: "module", source: stubs[url.slice("stub-rf:".length)], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  const cx = {
    spawn: () => {},
    notify: () => {},
    timer: { every: () => {} },
    stop_propagation: () => {},
  };

  try {
    const mod = await import(`${new URL("../main.js", import.meta.url).href}?reveal-test=${Date.now()}`);
    const Files = mod.default;
    const view = new Files();
    view.init({}, cx);
    const keyA = view.context.spaceKey;
    const keyB = editorPaths(ROOTS, "space-b").key;

    // Open a file preview via modifier-click style call.
    view.file = "README.md";
    view.code = { release: () => { released += 1; } };
    view.render(cx);
    assert.equal(view.file, "README.md", "stale pre-mount reveal must not close preview");

    // Reveal event for another space leaves space A's preview open.
    state.shared[TREE_REVEAL_KEY] = nextTreeReveal(state.shared[TREE_REVEAL_KEY], keyB);
    view.render(cx);
    assert.equal(view.file, "README.md", "reveal for another space must not close preview");

    // Reveal event for space A (same root, no root change) closes preview immediately and releases code.
    state.shared[TREE_REVEAL_KEY] = nextTreeReveal(state.shared[TREE_REVEAL_KEY], keyA);
    view.render(cx);
    assert.equal(view.file, null, "same-root reveal for active local space must close preview");
    assert.equal(released, 1);

    // Remote space preview is unaffected by any reveal event.
    state.spaces = [{ id: "vps/space-a", folder: "/srv/app", active: true, machine: "vps" }];
    view.render(cx);
    view.file = "remote.txt";
    state.shared[TREE_REVEAL_KEY] = nextTreeReveal(state.shared[TREE_REVEAL_KEY], keyA);
    view.render(cx);
    assert.equal(view.file, "remote.txt", "remote space preview must stay open");

    view.close();
  } finally {
    hooks.deregister();
    delete globalThis.__railFilesRevealTest;
  }
});
