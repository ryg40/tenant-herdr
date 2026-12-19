// node --test mods-local/_lib/test/editor-shell.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { featuresOf } from "../editor/features.js";
import { editorNodes, withShells } from "../editor/layout-edit.js";
import {
  commitShellPlacement, endedShellKeys, isShellVisible, planShellPlacement, planShellToggle, shouldAutoStartShell,
  terminalShortcut,
} from "../editor/shell.js";

const role = (id, name, more = {}) => ({ id, type: "block", content: { mod: "nvim-editor", props: { role: name } }, ...more });

const layoutTree = ({ withShell = true, columnHidden = false, shellHidden = false, withShellEmpty = true } = {}) => ({
  id: "root", type: "row", children: [
    {
      id: "editor", type: "column", hidden: columnHidden, children: [
        role("editor-tabs", "tabs"),
        withShell
          ? {
              id: "editor-body", type: "column", children: [
                { id: "editor-terms", type: "stack", active: "editor-empty", children: [role("editor-empty", "empty")] },
                {
                  id: "editor-shell", type: "column", hidden: shellHidden, children: [
                    role("editor-shell-bar", "shell"),
                    {
                      id: "editor-shells", type: "stack",
                      ...(withShellEmpty ? { active: "editor-shells-empty", children: [role("editor-shells-empty", "shell-empty")] } : { children: [] }),
                    },
                  ],
                },
              ],
            }
          : { id: "editor-terms", type: "stack", active: "editor-empty", children: [role("editor-empty", "empty")] },
        role("editor-status", "status"),
      ],
    },
    role("editor-side", "side", { hidden: true }),
  ],
});

test("visibility and toggle state stay per space and leave layouts without shell nodes off", () => {
  const features = featuresOf({ enabled: true });
  const nodes = editorNodes(layoutTree());
  const shells = new Map([["a", { address: "t1" }]]);

  // Visible by default on local spaces; hiding space a leaves space b visible.
  assert.equal(isShellVisible({ features, nodes, key: "a", hidden: {}, shellHidden: {}, shells }), true);
  assert.equal(isShellVisible({ features, nodes, key: "a", hidden: {}, shellHidden: { a: true }, shells }), false);
  assert.equal(isShellVisible({ features, nodes, key: "b", hidden: {}, shellHidden: { a: true }, shells }), true);
  // Remote space (`key: null`) and layouts without shell nodes keep the terminal off.
  assert.equal(isShellVisible({ features, nodes, key: null, hidden: {}, shellHidden: {}, shells }), false);
  assert.equal(isShellVisible({ features, nodes: editorNodes(layoutTree({ withShell: false })), key: "a", hidden: {}, shellHidden: {}, shells }), false);

  assert.deepEqual(planShellToggle({ features, nodes, space: "spA", key: "a", hidden: {}, shellHidden: {} }), { action: "hide" });
  assert.deepEqual(planShellToggle({ features, nodes, space: "spA", key: "a", hidden: {}, shellHidden: { a: true } }), { action: "show", openColumn: false });
  assert.deepEqual(
    planShellToggle({ features, nodes: editorNodes(layoutTree({ columnHidden: true })), space: "spA", key: "a", hidden: { a: true }, shellHidden: {} }),
    { action: "show", openColumn: true },
  );
  assert.deepEqual(planShellToggle({ features, nodes, space: "box/sp1", key: null, hidden: {}, shellHidden: {} }), { action: "remote" });
  assert.deepEqual(
    planShellToggle({ features, nodes: editorNodes(layoutTree({ withShell: false })), space: "spA", key: "a", hidden: {}, shellHidden: {} }),
    { action: "no-layout", missingShell: true },
  );
});

test("exited shells are detected only when ready and not starting, and never auto-restart once hidden", () => {
  const seen = new Map([["a", "t10"], ["b", "t11"]]);
  const live = new Map([["b", { address: "t11" }]]);
  assert.deepEqual(endedShellKeys(seen, live, new Set(), false), []);
  assert.deepEqual(endedShellKeys(seen, live, new Set(["a"]), true), []);
  assert.deepEqual(endedShellKeys(seen, live, new Set(), true), [{ key: "a", address: "t10" }]);

  const features = featuresOf({ enabled: true });
  const nodes = editorNodes(layoutTree());
  const base = {
    ready: true, features, nodes, space: "spA", key: "a",
    hidden: {}, shellHidden: {}, shells: new Map(),
    starting: new Set(), queued: new Set(), failed: new Set(),
  };
  assert.equal(shouldAutoStartShell(base), true);
  assert.equal(shouldAutoStartShell({ ...base, shellHidden: { a: true } }), false);
  assert.equal(shouldAutoStartShell({ ...base, shells: new Map([["a", { address: "t10" }]]) }), false);
  assert.equal(shouldAutoStartShell({ ...base, failed: new Set(["a"]) }), false);
  assert.equal(shouldAutoStartShell({ ...base, key: null, space: "box/spA" }), false);
  assert.equal(shouldAutoStartShell({ ...base, nodes: editorNodes(layoutTree({ columnHidden: true })) }), false);
  assert.equal(shouldAutoStartShell({ ...base, nodes: editorNodes(layoutTree({ withShell: false })) }), false);
});

test("a hand-authored shell stack without editor-shells-empty stays hidden until its own shell is placed", () => {
  const features = featuresOf({ enabled: true });
  const raw = layoutTree({ withShellEmpty: false });
  const withOther = withShells(raw, new Map([["b", "t2"]]), "b");
  const nodes = editorNodes(withOther);
  assert.equal(isShellVisible({ features, nodes, key: "a", hidden: {}, shellHidden: {}, shells: new Map([["b", { address: "t2" }]]) }), false);
  const withBoth = withShells(withOther, new Map([["a", "t1"], ["b", "t2"]]), "a");
  assert.equal(isShellVisible({ features, nodes: editorNodes(withBoth), key: "a", hidden: {}, shellHidden: {}, shells: new Map([["a", { address: "t1" }]]) }), true);
});

test("terminal shortcut reads active keys and falls back by platform", () => {
  assert.equal(terminalShortcut([{ section: "global", keys: "alt-shift-t", action: "nvim-editor.terminal" }], "linux"), "alt-shift-t");
  assert.equal(terminalShortcut([{ section: "global", keys: "ctrl-`", action: "nvim-editor.terminal" }], "macos"), "ctrl-`");
  assert.equal(terminalShortcut([], "macos"), "cmd-shift-t");
  assert.equal(terminalShortcut([], "linux"), "alt-shift-t");
});

test("planShellPlacement remounts switched-away shells immediately while suppressing native remove_slot exits", () => {
  const spaceIds = new Set(["spA", "spB"]);
  const live = new Map([
    ["a", { address: "t1", space: "spA" }],
    ["b", { address: "t2", space: "spB" }],
  ]);
  const mountedShells = new Set();
  const endedShells = new Map();
  let tree = layoutTree();

  // Mount beta at t=1000.
  let plan = planShellPlacement({
    layoutName: "tenant-hairline", shellsNode: editorNodes(tree).shells, liveShells: live, spaceIds,
    shownKey: "b", starting: new Set(), mountedShells, endedShells, nowMs: 1_000, endedMs: 3_000,
  });
  assert.deepEqual([...plan.wanted], [["b", "t2"]]);
  tree = withShells(tree, plan.wanted, "b");
  commitShellPlacement({ mountedShells, endedShells, mountSlots: plan.mountSlots, unmountSlots: plan.unmountSlots });
  assert.equal(mountedShells.has("tenant-hairline\nt2"), true);

  // Switch beta -> alpha at t=1200: beta is intentionally unmounted, not marked ended.
  plan = planShellPlacement({
    layoutName: "tenant-hairline", shellsNode: editorNodes(tree).shells, liveShells: live, spaceIds,
    shownKey: "a", starting: new Set(), mountedShells, endedShells, nowMs: 1_200, endedMs: 3_000,
  });
  assert.deepEqual([...plan.wanted], [["a", "t1"]]);
  assert.deepEqual(plan.unmountSlots, ["tenant-hairline\nt2"]);
  tree = withShells(tree, plan.wanted, "a");
  commitShellPlacement({ mountedShells, endedShells, mountSlots: plan.mountSlots, unmountSlots: plan.unmountSlots });
  assert.equal(mountedShells.has("tenant-hairline\nt2"), false);
  assert.equal(endedShells.has("tenant-hairline\nt2"), false);
  assert.equal(mountedShells.has("tenant-hairline\nt1"), true);

  // Switch back alpha -> beta at t=1400 (well within 3000ms ENDED_MS): beta remounts immediately.
  plan = planShellPlacement({
    layoutName: "tenant-hairline", shellsNode: editorNodes(tree).shells, liveShells: live, spaceIds,
    shownKey: "b", starting: new Set(), mountedShells, endedShells, nowMs: 1_400, endedMs: 3_000,
  });
  assert.deepEqual([...plan.wanted], [["b", "t2"]]);
  tree = withShells(tree, plan.wanted, "b");
  commitShellPlacement({ mountedShells, endedShells, mountSlots: plan.mountSlots, unmountSlots: plan.unmountSlots });

  // Switch back to alpha, wait 60s, then native remove_slot removes alpha while terminals() still reports stale t1.
  plan = planShellPlacement({
    layoutName: "tenant-hairline", shellsNode: editorNodes(tree).shells, liveShells: live, spaceIds,
    shownKey: "a", starting: new Set(), mountedShells, endedShells, nowMs: 1_600, endedMs: 3_000,
  });
  tree = withShells(tree, plan.wanted, "a");
  commitShellPlacement({ mountedShells, endedShells, mountSlots: plan.mountSlots, unmountSlots: plan.unmountSlots });
  const afterNativeRemove = layoutTree(); // editor-shell-a vanished unexpectedly
  plan = planShellPlacement({
    layoutName: "tenant-hairline", shellsNode: editorNodes(afterNativeRemove).shells, liveShells: live, spaceIds,
    shownKey: "a", starting: new Set(), mountedShells, endedShells, nowMs: 61_600, endedMs: 3_000,
  });
  assert.deepEqual([...plan.wanted], []);
  assert.equal(endedShells.get("tenant-hairline\nt1"), 61_600);

  // Still suppressed 500ms later while stale t1 lingers.
  plan = planShellPlacement({
    layoutName: "tenant-hairline", shellsNode: editorNodes(afterNativeRemove).shells, liveShells: live, spaceIds,
    shownKey: "a", starting: new Set(), mountedShells, endedShells, nowMs: 62_100, endedMs: 3_000,
  });
  assert.deepEqual([...plan.wanted], []);

  // A freshly started shell t3 on alpha mounts right away.
  const liveFresh = new Map([["a", { address: "t3", space: "spA" }], ["b", { address: "t2", space: "spB" }]]);
  plan = planShellPlacement({
    layoutName: "tenant-hairline", shellsNode: editorNodes(afterNativeRemove).shells, liveShells: liveFresh, spaceIds,
    shownKey: "a", starting: new Set(), mountedShells, endedShells, nowMs: 62_200, endedMs: 3_000,
  });
  assert.deepEqual([...plan.wanted], [["a", "t3"]]);
});
