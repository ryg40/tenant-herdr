// node --test mods-local/_lib/test/editor-tree-root.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_HISTORY,
  TREE_REVEAL_KEY,
  TREE_ROOT_KEY,
  beginHistoryStep,
  breadcrumbParts,
  clearTreeRoot,
  collapseBreadcrumbs,
  emptyHistory,
  finishHistoryStep,
  folderParts,
  formatRootDisplay,
  historyState,
  matchTreeReveal,
  nextTreeReveal,
  normalizeFolderPath,
  parentFolder,
  readTreeReveal,
  readTreeRootMap,
  recordVisit,
  revealTreeCommands,
  rollbackHistoryStep,
  setTreeRoot,
  treeRootFor,
} from "../editor/tree-root.js";

test("normalizeFolderPath and tree-root map validate paths and isolate spaces", () => {
  assert.equal(TREE_ROOT_KEY, "editor.tree-root");
  assert.equal(normalizeFolderPath("/"), "/");
  assert.equal(normalizeFolderPath("///"), "/");
  assert.equal(normalizeFolderPath("/a/b/c/"), "/a/b/c");
  assert.equal(normalizeFolderPath("/a//b///c"), "/a/b/c");

  for (const bad of ["", "rel/path", "./a", "../a", "/a/../b", "/a/./b", "/a\0b", "/a\nb", "~/x", null, 42, {}]) {
    assert.equal(normalizeFolderPath(bad), null, `should reject ${JSON.stringify(bad)}`);
  }

  assert.equal(parentFolder("/"), "/");
  assert.equal(parentFolder("/etc"), "/");
  assert.equal(parentFolder("/a/b/c/"), "/a/b");
  assert.equal(parentFolder("relative"), null);

  const dirty = {
    "sp-a": "/tmp/one/",
    "sp-b": "relative/bad",
    "sp-c": "/tmp/with\0nul",
    "sp-d": "/tmp/two/../three",
  };
  assert.deepEqual(readTreeRootMap(dirty), { "sp-a": "/tmp/one" });
  assert.equal(treeRootFor(dirty, "sp-a"), "/tmp/one");
  assert.equal(treeRootFor(dirty, "sp-b"), null);
  assert.equal(treeRootFor(dirty, "sp-missing"), null);

  // Per-space isolation and refusal on invalid path or key.
  assert.equal(setTreeRoot({}, "sp-a", "relative"), null);
  assert.equal(setTreeRoot({}, "sp-a", "/a/../b"), null);
  assert.equal(setTreeRoot({}, "__proto__", "/tmp"), null);

  const afterA = setTreeRoot(null, "sp-a", "/tmp/alpha/");
  const afterB = setTreeRoot(afterA, "sp-b", "/var/beta");
  assert.equal(treeRootFor(afterB, "sp-a"), "/tmp/alpha");
  assert.equal(treeRootFor(afterB, "sp-b"), "/var/beta");

  // Setting back to spaceFolder clears the space's custom entry without touching other spaces.
  const backHome = setTreeRoot(afterB, "sp-a", "/home/u/repo/", { spaceFolder: "/home/u/repo" });
  assert.equal(treeRootFor(backHome, "sp-a"), null);
  assert.equal(treeRootFor(backHome, "sp-b"), "/var/beta");

  const cleared = clearTreeRoot(backHome, "sp-b");
  assert.deepEqual(cleared, {});
});

test("setTreeRoot preserves every valid space entry beyond 100 spaces without evicting older spaces", () => {
  let roots = {};
  for (let i = 0; i <= 120; i++) {
    roots = setTreeRoot(roots, `s${i}-00000000`, `/dir${i}`);
  }
  assert.equal(Object.keys(roots).length, 121);
  assert.equal(roots["s0-00000000"], "/dir0");
  assert.equal(roots["s50-00000000"], "/dir50");
  assert.equal(roots["s100-00000000"], "/dir100");
  assert.equal(roots["s120-00000000"], "/dir120");

  // Updating or clearing one space keeps all other 120 entries untouched.
  const updated = setTreeRoot(roots, "s50-00000000", "/updated/50");
  assert.equal(Object.keys(updated).length, 121);
  assert.equal(updated["s0-00000000"], "/dir0");
  assert.equal(updated["s50-00000000"], "/updated/50");

  const cleared = setTreeRoot(updated, "s50-00000000", "/home/u/repo", { spaceFolder: "/home/u/repo" });
  assert.equal(Object.keys(cleared).length, 120);
  assert.equal(cleared["s0-00000000"], "/dir0");
  assert.equal(cleared["s120-00000000"], "/dir120");
});

test("tree-reveal helpers validate events, increment seq monotonically, and only close preview for active local space", () => {
  assert.equal(TREE_REVEAL_KEY, "editor.tree-reveal");
  assert.equal(readTreeReveal(null), null);
  assert.equal(readTreeReveal({ space: "__proto__", seq: 1 }), null);
  assert.equal(readTreeReveal({ space: "sp-a", seq: 0 }), null);
  assert.equal(readTreeReveal({ space: "sp-a", seq: 1.5 }), null);
  assert.equal(nextTreeReveal(null, "__proto__"), null);

  const e1 = nextTreeReveal(null, "sp-a");
  assert.deepEqual(e1, { space: "sp-a", seq: 1 });
  const e2 = nextTreeReveal(e1, "sp-a");
  assert.deepEqual(e2, { space: "sp-a", seq: 2 });
  const e3 = nextTreeReveal(e2, "sp-b");
  assert.deepEqual(e3, { space: "sp-b", seq: 3 });

  const localA = { mode: "space", spaceKey: "sp-a", on: null };
  const localB = { mode: "space", spaceKey: "sp-b", on: null };
  const remoteA = { mode: "pane", spaceKey: null, on: "vps" };

  // Seed seen token from initial persisted value: must not trigger on first render.
  let seen = matchTreeReveal(e1, null, null).seen;
  assert.deepEqual(matchTreeReveal(e1, seen, localA), { seen, closePreview: false });

  // New event for active local space closes preview once, then becomes a no-op on subsequent renders.
  const hit = matchTreeReveal(e2, seen, localA);
  assert.equal(hit.closePreview, true);
  seen = hit.seen;
  assert.equal(matchTreeReveal(e2, seen, localA).closePreview, false);

  // Event for another space does not close space A's preview, and advances seen so it cannot linger later.
  const other = matchTreeReveal(e3, seen, localA);
  assert.equal(other.closePreview, false);
  seen = other.seen;
  assert.equal(matchTreeReveal(e3, seen, localB).closePreview, false);

  // Event arriving while in a remote/pane context never closes preview.
  const e4 = nextTreeReveal(e3, "sp-a");
  const onRemote = matchTreeReveal(e4, seen, remoteA);
  assert.equal(onRemote.closePreview, false);
  seen = onRemote.seen;

  // Clearing shared value resets seen cleanly so a subsequent seq=1 event still fires.
  const cleared = matchTreeReveal(null, seen, localA);
  assert.deepEqual(cleared, { seen: null, closePreview: false });
  const afterReset = matchTreeReveal(nextTreeReveal(null, "sp-a"), cleared.seen, localA);
  assert.equal(afterReset.closePreview, true);
});

test("breadcrumbParts shows home as ~, preserves / outside home, and avoids home prefix collisions", () => {
  const home = "/home/alice";
  assert.deepEqual(breadcrumbParts("/home/alice/work/app/src/main.js", home), {
    folders: [
      { label: "~", path: "/home/alice" },
      { label: "work", path: "/home/alice/work" },
      { label: "app", path: "/home/alice/work/app" },
      { label: "src", path: "/home/alice/work/app/src" },
    ],
    file: "main.js",
  });
  assert.deepEqual(breadcrumbParts("/home/alice/notes.md", home), {
    folders: [{ label: "~", path: "/home/alice" }],
    file: "notes.md",
  });
  // Must not collapse /home/alice2 to ~2.
  assert.deepEqual(breadcrumbParts("/home/alice2/file.txt", home), {
    folders: [
      { label: "/", path: "/" },
      { label: "home", path: "/home" },
      { label: "alice2", path: "/home/alice2" },
    ],
    file: "file.txt",
  });
  assert.deepEqual(breadcrumbParts("/etc/hosts", home), {
    folders: [
      { label: "/", path: "/" },
      { label: "etc", path: "/etc" },
    ],
    file: "hosts",
  });
  assert.deepEqual(breadcrumbParts("/top.txt", home), {
    folders: [{ label: "/", path: "/" }],
    file: "top.txt",
  });
  assert.deepEqual(breadcrumbParts("relative.js", home), { folders: [], file: "" });
  assert.deepEqual(folderParts("/home/alice", home), [{ label: "~", path: "/home/alice" }]);
  assert.equal(formatRootDisplay("/home/alice/a/b", home), "~/a/b");
  assert.equal(formatRootDisplay("/home/alice2/a", home), "/home/alice2/a");
});

test("collapseBreadcrumbs keeps first and trailing parent folders and puts middle folders into hidden menu", () => {
  const { folders, file } = breadcrumbParts("/home/alice/work/monorepo/packages/editor/views/tabs.js", "/home/alice");
  assert.equal(folders.length, 6);

  const wide = collapseBreadcrumbs(folders, file, 800);
  assert.equal(wide.leading.length, 6);
  assert.deepEqual(wide.hidden, []);
  assert.deepEqual(wide.trailing, []);

  const medium = collapseBreadcrumbs(folders, file, 260);
  assert.deepEqual(medium.leading.map((s) => s.label), ["~"]);
  assert.ok(medium.hidden.length >= 1, "expected middle folders collapsed");
  assert.equal(medium.trailing.at(-1).label, "views");
  assert.deepEqual(
    [...medium.leading, ...medium.hidden, ...medium.trailing].map((s) => s.path),
    folders.map((s) => s.path),
  );

  const narrow = collapseBreadcrumbs(folders, file, 120);
  assert.deepEqual(narrow.leading.map((s) => s.label), ["~"]);
  assert.deepEqual(narrow.hidden.map((s) => s.label), ["work", "monorepo", "packages", "editor"]);
  assert.deepEqual(narrow.trailing.map((s) => s.label), ["views"]);

  // Two or fewer folders have no middle segments to collapse.
  const shallow = breadcrumbParts("/home/alice/work/file.md", "/home/alice");
  const shallowNarrow = collapseBreadcrumbs(shallow.folders, shallow.file, 80);
  assert.equal(shallowNarrow.leading.length, 2);
  assert.deepEqual(shallowNarrow.hidden, []);
});

test("file history supports back/forward without duplicates, clears forward stack, rolls back failures, and caps at 50", () => {
  let h = emptyHistory();
  assert.deepEqual(historyState(h), {
    canBack: false, canForward: false, backPath: null, forwardPath: null, index: -1, length: 0,
  });

  // Invalid paths are ignored; consecutive visits do not duplicate.
  h = recordVisit(h, "relative.md");
  h = recordVisit(h, "/");
  assert.equal(historyState(h).length, 0);

  h = recordVisit(h, "/repo/a.md");
  h = recordVisit(h, "/repo/a.md");
  h = recordVisit(h, "/repo/b.md");
  h = recordVisit(h, "/repo/c.md");
  assert.deepEqual(h.entries, ["/repo/a.md", "/repo/b.md", "/repo/c.md"]);
  assert.equal(historyState(h).canBack, true);
  assert.equal(historyState(h).canForward, false);
  assert.equal(historyState(h).backPath, "/repo/b.md");

  // Step back: Neovim reporting target while RPC is in flight must not duplicate or clear forward stack.
  const back1 = beginHistoryStep(h, -1);
  assert.equal(back1.target, "/repo/b.md");
  h = recordVisit(back1.next, "/repo/b.md");
  h = finishHistoryStep(h, back1);
  assert.deepEqual(h.entries, ["/repo/a.md", "/repo/b.md", "/repo/c.md"]);
  assert.equal(h.index, 1);
  assert.equal(historyState(h).canBack, true);
  assert.equal(historyState(h).canForward, true);
  assert.equal(historyState(h).forwardPath, "/repo/c.md");

  // Failed forward step rolls back index cleanly.
  const fwdFail = beginHistoryStep(h, 1);
  assert.equal(fwdFail.target, "/repo/c.md");
  h = rollbackHistoryStep(fwdFail.next, fwdFail);
  assert.equal(h.index, 1);
  assert.equal(h.pending, null);

  // Superseding visit during in-flight Forward (B -> C): C never appeared, so slice from confirmed B -> [A, B, D].
  // Late RPC failure or completion after supersede must preserve the newer visit.
  const fwdSuperseded = beginHistoryStep(h, 1);
  assert.equal(fwdSuperseded.target, "/repo/c.md");
  // A stale state update still reporting B while Forward is in flight keeps the pending step intact.
  const stillAtB = recordVisit(fwdSuperseded.next, "/repo/b.md");
  assert.deepEqual(stillAtB, fwdSuperseded.next);
  const movedAfterFwd = recordVisit(stillAtB, "/repo/other.md");
  assert.deepEqual(movedAfterFwd.entries, ["/repo/a.md", "/repo/b.md", "/repo/other.md"]);
  assert.equal(movedAfterFwd.index, 2);
  assert.equal(movedAfterFwd.pending, null);
  assert.equal(historyState(movedAfterFwd).backPath, "/repo/b.md");
  assert.equal(historyState(movedAfterFwd).canForward, false);
  assert.deepEqual(rollbackHistoryStep(movedAfterFwd, fwdSuperseded), movedAfterFwd);
  assert.deepEqual(finishHistoryStep(movedAfterFwd, fwdSuperseded), movedAfterFwd);

  // Successful forward step returns to c.md, then test superseding visit during in-flight Back (C -> B).
  const fwdOk = beginHistoryStep(h, 1);
  h = finishHistoryStep(recordVisit(fwdOk.next, "/repo/c.md"), fwdOk);
  assert.equal(h.index, 2);
  assert.equal(beginHistoryStep(h, 1), null);

  // Superseding visit during in-flight Back (C -> B): B never appeared, so slice from confirmed C -> [A, B, C, D].
  const backSuperseded = beginHistoryStep(h, -1);
  assert.equal(backSuperseded.target, "/repo/b.md");
  const stillAtC = recordVisit(backSuperseded.next, "/repo/c.md");
  assert.deepEqual(stillAtC, backSuperseded.next);
  const movedAfterBack = recordVisit(stillAtC, "/repo/other.md");
  assert.deepEqual(movedAfterBack.entries, ["/repo/a.md", "/repo/b.md", "/repo/c.md", "/repo/other.md"]);
  assert.equal(movedAfterBack.index, 3);
  assert.equal(movedAfterBack.pending, null);
  assert.equal(historyState(movedAfterBack).backPath, "/repo/c.md");
  assert.deepEqual(rollbackHistoryStep(movedAfterBack, backSuperseded), movedAfterBack);
  assert.deepEqual(finishHistoryStep(movedAfterBack, backSuperseded), movedAfterBack);

  // Confirmed back to b.md, then new file clears forward stack.
  const back2 = beginHistoryStep(h, -1);
  h = finishHistoryStep(recordVisit(back2.next, "/repo/b.md"), back2);
  h = recordVisit(h, "/repo/d.md");
  assert.deepEqual(h.entries, ["/repo/a.md", "/repo/b.md", "/repo/d.md"]);
  assert.equal(historyState(h).canForward, false);

  // History caps at MAX_HISTORY (50), dropping the oldest entries.
  let capped = emptyHistory();
  for (let i = 1; i <= MAX_HISTORY + 15; i++) {
    capped = recordVisit(capped, `/repo/f${i}.md`);
  }
  assert.equal(capped.entries.length, MAX_HISTORY);
  assert.equal(capped.entries[0], "/repo/f16.md");
  assert.equal(capped.entries.at(-1), `/repo/f${MAX_HISTORY + 15}.md`);
  assert.equal(capped.index, MAX_HISTORY - 1);
});

test("revealTreeCommands shows hidden rail/block, expands collapsed strip, unfolds folded tree, and leaves open rail width alone", () => {
  const layout = ({ rightHidden = false, active = "right-panels", rightSize = { px: 340 }, treeHidden = false, treeSize = { weight: 2 } } = {}) => ({
    id: "root",
    type: "row",
    children: [
      { id: "work-main", type: "column", size: { weight: 2 }, children: [{ id: "main", type: "block", content: { tab: "active" } }] },
      {
        id: "right",
        type: "stack",
        hidden: rightHidden,
        active,
        size: rightSize,
        children: [
          {
            id: "right-panels",
            type: "column",
            children: [
              { id: "tree", type: "block", hidden: treeHidden, content: { mod: "rail-files" }, size: treeSize, min: 42 },
            ],
          },
          {
            id: "right-strip",
            type: "column",
            children: [{ id: "rail-strip", type: "block", content: { mod: "rail-resize", props: { view: "strip" } } }],
          },
        ],
      },
    ],
  });

  // Already open and unfolded: no commands, custom px width preserved.
  const open = revealTreeCommands(layout());
  assert.deepEqual(open, { commands: [], railResizeSaved: null, foldsSaved: null });

  // Hidden rail + hidden tree + folded tree.
  const hiddenFolded = revealTreeCommands(
    layout({ rightHidden: true, treeHidden: true, treeSize: { px: 42 } }),
    { folds: { tree: { weight: 2 } } },
  );
  assert.deepEqual(hiddenFolded.commands, [
    ["layout.show", { id: "right" }],
    ["layout.show", { id: "tree" }],
    ["layout.resize", { id: "tree", weight: 2 }],
  ]);
  assert.equal(hiddenFolded.railResizeSaved, null);
  assert.deepEqual(hiddenFolded.foldsSaved, {});

  // Collapsed right strip + folded tree: restores weights BEFORE selecting right-panels, then unfolds tree.
  const collapsed = revealTreeCommands(
    layout({ active: "right-strip", rightSize: { px: 44 }, treeSize: { px: 42 } }),
    { railResize: { "tenant-hairline": { state: "collapsed", lastOpen: "half" } }, layoutName: "tenant-hairline", folds: { tree: { weight: 3 } } },
  );
  assert.deepEqual(collapsed.commands, [
    ["layout.resize", { id: "work-main", weight: 1 }],
    ["layout.resize", { id: "right", weight: 1 }],
    ["layout.select", { stack: "right", child: "right-panels" }],
    ["layout.resize", { id: "tree", weight: 3 }],
  ]);
  assert.deepEqual(collapsed.railResizeSaved, { "tenant-hairline": { state: "half", lastOpen: "half" } });
  assert.deepEqual(collapsed.foldsSaved, {});

  // Bare rail-files block with min 32 unfolds from 32px; layout without right rail is a clean no-op.
  const bareTree = layout({ treeSize: { px: 32 } });
  bareTree.children[1].children[0].children[0].min = 32;
  bareTree.children[1].children[0].children[0].content.props = { bare: true };
  const unfoldedBare = revealTreeCommands(bareTree, { folds: { tree: { px: 240 } } });
  assert.deepEqual(unfoldedBare.commands, [["layout.resize", { id: "tree", px: 240 }]]);
  assert.deepEqual(unfoldedBare.foldsSaved, {});

  assert.deepEqual(revealTreeCommands({ id: "root", type: "row", children: [] }), {
    commands: [],
    railResizeSaved: null,
    foldsSaved: null,
  });
});
