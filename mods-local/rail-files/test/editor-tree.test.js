// node --test mods-local/rail-files/test/editor-tree.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { OPEN_KEY, freshRequest } from "../../_lib/editor/open-request.js";
import { editorPaths, editorRoots } from "../../_lib/editor/paths.js";
import { decideFileClick, loadSpaceState, saveSpaceState } from "../editor-tree.js";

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
