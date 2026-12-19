// node --test mods-local/_lib/test/editor-layout-edit.test.js
// layout.set writes the whole layout file of the person, so an edit of the editor must change the
// terminal blocks of its own stack and nothing else. And a block of another space must never be
// the one that shows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { featuresOf } from "../editor/features.js";
import {
  applyLayoutSet, editorNodes, isLayoutRefused, layoutSignature, placedShells, placedTerminals, selectCommands,
  selectShellCommands, shellId, termId, withShells, withTerminals,
} from "../editor/layout-edit.js";

const role = (id, name, more = {}) => ({ id, type: "block", content: { mod: "nvim-editor", props: { role: name } }, ...more });
// A personal layout: own sizes, an own block inside the column and one in the stack, own names that look alike.
const personal = () => ({
  id: "root", type: "row", theme: { light: "paper", dark: "moss" }, colors: { accent: "#a7b4c6" },
  floating: [{ id: "editor-sync", content: { mod: "nvim-editor", props: { role: "sync" } }, edge: "right", align: "end" }],
  children: [
    { id: "editor-notes", type: "block", content: { mod: "notes" }, size: { px: 211.5 } },
    { id: "work-body", type: "row", divider: { width: 1, color: "border" }, children: [
      { id: "work-main", type: "column", children: [{ id: "main", type: "block", content: { tab: "active", pane: { gap: 3 } } }] },
      { id: "editor", type: "column", hidden: true, size: { px: 517 }, children: [
        role("editor-tabs", "tabs"), { id: "mine", type: "block", content: { terminal: "t9" } },
        { id: "editor-terms", type: "stack", active: "editor-empty", children: [role("editor-empty", "empty"), { id: "own-child", type: "block", content: { mod: "notes" } }] },
        role("editor-status", "status"),
      ] },
      { id: "right", type: "stack", active: "right-panels", children: [{ id: "right-panels", type: "column", children: [role("editor-side", "side", { hidden: true })] }] },
    ] },
  ],
});

test("terminal blocks come and go in the stack only: every other node keeps its content", () => {
  const before = personal();
  const one = withTerminals(before, new Map([["a-1", "t3"], ["b-2", "t4"]]), "a-1");
  assert.deepEqual(before, personal());
  assert.deepEqual([...placedTerminals(editorNodes(one).terms)], [["a-1", "t3"], ["b-2", "t4"]]);
  // After the last editor is gone the tree is the one from before.
  assert.deepEqual(withTerminals(one, new Map(), "a-1"), personal());
  // A changed address replaces that block only.
  const moved = withTerminals(one, new Map([["a-1", "t3"], ["b-2", "t7"]]), "a-1");
  assert.deepEqual(withTerminals(moved, new Map(), null), personal());
  assert.equal(withTerminals(one, new Map([["a-1", "t3"], ["b-2", "t4"]]), "b-2"), null);
});

test("the stack never shows the block of another space or of a terminal that is gone", () => {
  const tree = withTerminals(personal(), new Map([["a-1", "t3"], ["b-2", "t4"]]), "a-1");
  const nodes = editorNodes(tree);
  const child = (editors, shown) => selectCommands(nodes, editors, shown)[0]?.[1].child ?? editorNodes(tree).terms.active;
  const live = new Map([["a-1", "t3"], ["b-2", "t4"]]);
  assert.equal(child(live, "a-1"), termId("a-1"));
  assert.equal(child(live, "b-2"), termId("b-2"));
  for (const shown of ["c-3", null, undefined]) assert.equal(child(live, shown), "editor-empty");
  // The terminal of the block ended, or its address now belongs to another program.
  assert.equal(child(new Map([["b-2", "t4"]]), "a-1"), "editor-empty");
  assert.equal(child(new Map([["a-1", "t30"], ["b-2", "t4"]]), "a-1"), "editor-empty");
  // Removing the shown block shows the empty view, not its neighbour.
  assert.equal(editorNodes(withTerminals(tree, new Map([["b-2", "t4"]]), "a-1")).terms.active, "editor-empty");
});

const selectedChild = (commands) => commands.find(([name]) => name === "layout.select")?.[1].child;

const previewOptions = (patch) => ({
  features: featuresOf({ enabled: true, ...patch }),
  modes: { a: true },
  state: { buffers: [{ path: "/docs/README.md", current: true }] },
});

test("neither placement nor selection can show preview with either switch off", () => {
  const tree = personal();
  editorNodes(tree).terms.children.push(role("editor-preview", "preview"));
  const live = new Map([["a", "t3"]]);
  const active = editorNodes(withTerminals(tree, live, "a", previewOptions()));
  assert.equal(active.terms.active, "editor-preview");
  for (const patch of [{ preview: false }, { enabled: false }]) {
    const off = previewOptions(patch);
    assert.equal(editorNodes(withTerminals(tree, live, "a", off)).terms.active, termId("a"));
    assert.equal(selectedChild(selectCommands(active, live, "a", off)), termId("a"));
  }
});

test("an older layout without a preview block ignores a saved preview mode", () => {
  const tree = personal();
  const live = new Map([["a", "t3"]]);
  const nodes = editorNodes(withTerminals(tree, live, "a", previewOptions()));
  assert.equal(nodes.terms.active, termId("a"));
  nodes.terms.active = "editor-empty";
  assert.equal(selectedChild(selectCommands(nodes, live, "a", previewOptions())), termId("a"));
});

test("a layout without the fixed nodes is never edited", () => {
  for (const gone of ["editor", "editor-terms", "editor-empty", "editor-side"]) {
    const strip = (node) => (node.children ? { ...node, children: node.children.filter((c) => c.id !== gone).map(strip) } : node);
    assert.equal(editorNodes(strip(personal())), null);
    assert.equal(withTerminals(strip(personal()), new Map([["a-1", "t3"]]), "a-1"), null);
  }
});

const personalWithShell = (asColumn = false) => {
  const tree = personal();
  const col = tree.children[1].children[1];
  const terms = col.children[2];
  terms.size = { weight: 0.8 };
  const shellNode = asColumn
    ? {
        id: "editor-shell", type: "column", hidden: true, size: { weight: 0.2 }, resizable: false, children: [
          role("editor-shell-bar", "shell", { size: { px: 24 } }),
          {
            id: "editor-shells", type: "stack", active: "editor-shells-empty", children: [
              role("editor-shells-empty", "shell-empty"),
              { id: "own-shell-child", type: "block", content: { mod: "notes" } },
            ],
          },
        ],
      }
    : {
        id: "editor-shell", type: "stack", hidden: true, size: { weight: 0.2 }, active: "editor-shells-empty",
        header: { content: { mod: "nvim-editor", props: { role: "shell" } }, height: 24, position: "top" },
        children: [
          role("editor-shells-empty", "shell-empty"),
          { id: "own-shell-child", type: "block", content: { mod: "notes" } },
        ],
      };
  col.children[2] = {
    id: "editor-body", type: "column", size: { weight: 1 }, children: [terms, shellNode],
  };
  return tree;
};

test("a layout without the shell nodes stays valid and leaves the terminal off", () => {
  const tree = personal();
  const nodes = editorNodes(tree);
  assert.ok(nodes);
  assert.equal(nodes.shell, null);
  assert.equal(nodes.shells, null);
  assert.equal(nodes.shellEmpty, false);
  assert.equal(withShells(tree, new Map([["a-1", "t9"]]), "a-1"), null);
  assert.deepEqual(selectShellCommands(nodes, new Map([["a-1", "t9"]]), "a-1"), []);
});

test("shell stack mounts only the shown space's shell and keeps other spaces out of the stack", () => {
  for (const asColumn of [false, true]) {
    const before = personalWithShell(asColumn);
    const live = new Map([["a-1", "t10"], ["b-2", "t11"]]);
    const onA = withShells(before, live, "a-1");
    assert.deepEqual(before, personalWithShell(asColumn));
    const nodesA = editorNodes(onA);
    assert.ok(nodesA?.shell && nodesA.shells && nodesA.shellEmpty);
    // Only the shown space's shell is placed; b-2 stays alive in core without a sibling block.
    assert.deepEqual([...placedShells(nodesA.shells)], [["a-1", "t10"]]);
    assert.equal(nodesA.shells.active, shellId("a-1"));
    assert.equal(withShells(onA, live, "a-1"), null);

    // Before layout.set swaps blocks on space switch, selectShellCommands selects empty rather than showing a-1 in b-2.
    const selectedOnA = (shells, shown) => selectShellCommands(nodesA, shells, shown)[0]?.[1].child ?? nodesA.shells.active;
    assert.equal(selectedOnA(live, "a-1"), shellId("a-1"));
    assert.equal(selectedOnA(live, "b-2"), "editor-shells-empty");
    for (const shown of ["c-3", null, undefined]) assert.equal(selectedOnA(live, shown), "editor-shells-empty");
    assert.equal(selectedOnA(new Map([["b-2", "t11"]]), "a-1"), "editor-shells-empty");
    assert.equal(selectedOnA(new Map([["a-1", "t99"], ["b-2", "t11"]]), "a-1"), "editor-shells-empty");

    // Switching shown to b-2 unmounts a-1 and mounts only b-2.
    const onB = withShells(onA, live, "b-2");
    const nodesB = editorNodes(onB);
    assert.deepEqual([...placedShells(nodesB.shells)], [["b-2", "t11"]]);
    assert.equal(nodesB.shells.active, shellId("b-2"));
    assert.equal(withShells(onB, live, "b-2"), null);

    // Switching to a space with no shell (or removing all) restores the tree to no mounted shell blocks.
    const onNone = withShells(onB, live, "c-3");
    assert.equal(editorNodes(onNone).shells.active, "editor-shells-empty");
    assert.deepEqual([...placedShells(editorNodes(onNone).shells)], []);
    assert.deepEqual(withShells(onB, new Map(), "b-2"), personalWithShell(asColumn));

    // Editor terminals inside editor-body still work independently alongside the single mounted shell.
    const both = withTerminals(onA, new Map([["a-1", "t3"]]), "a-1");
    assert.deepEqual([...placedTerminals(editorNodes(both).terms)], [["a-1", "t3"]]);
    assert.deepEqual([...placedShells(editorNodes(both).shells)], [["a-1", "t10"]]);
  }
});

// Mirrors src/layout.rs remove_slot + remove_inner for Stack:
// removes child `id` at index i; if active === id, selects children[i] ?? children[last] ?? undefined.
function simulateNativeRemoveSlot(node, id) {
  if (!Array.isArray(node.children)) return node;
  const idx = node.children.findIndex((child) => child.id === id);
  if (idx >= 0) {
    const children = node.children.filter((_, i) => i !== idx);
    const next = { ...node, children };
    if (node.type === "stack" && node.active === id) {
      const fallback = children[idx] ?? children[children.length - 1];
      if (fallback) next.active = fallback.id;
      else delete next.active;
    }
    return next;
  }
  const children = node.children.map((child) => simulateNativeRemoveSlot(child, id));
  return children.some((child, i) => child !== node.children[i]) ? { ...node, children } : node;
}

test("native remove_slot on an exited shell leaves only editor-shells-empty and never selects another space's shell", () => {
  const cleanTree = (asColumn) => {
    const tree = personalWithShell(asColumn);
    const shells = editorNodes(tree).shells;
    shells.children = shells.children.filter((c) => c.id === "editor-shells-empty");
    return tree;
  };
  for (const asColumn of [false, true]) {
    const liveBoth = new Map([["a-1", "t10"], ["b-2", "t11"]]);
    const onA = withShells(cleanTree(asColumn), liveBoth, "a-1");
    const onB = withShells(onA, liveBoth, "b-2");
    const backOnA = withShells(onB, liveBoth, "a-1");

    // Native Rust remove_slot fires immediately when space A's shell exits, before any controller tick.
    const afterExit = simulateNativeRemoveSlot(backOnA, shellId("a-1"));
    const afterNodes = editorNodes(afterExit);
    assert.deepEqual(afterNodes.shells.children.map((c) => c.id), ["editor-shells-empty"]);
    assert.equal(afterNodes.shells.active, "editor-shells-empty");
    assert.notEqual(afterNodes.shells.active, shellId("b-2"));

    // Switching to space B mounts B's still-live shell cleanly.
    const liveOnlyB = new Map([["b-2", "t11"]]);
    const switchedToB = withShells(afterExit, liveOnlyB, "b-2");
    const nodesB = editorNodes(switchedToB);
    assert.deepEqual(nodesB.shells.children.map((c) => c.id), ["editor-shells-empty", shellId("b-2")]);
    assert.equal(nodesB.shells.active, shellId("b-2"));
    assert.deepEqual([...placedShells(nodesB.shells)], [["b-2", "t11"]]);
  }
});

test("applyLayoutSet catches thrown depth/conversion errors and suppresses retries until layout structure changes", async () => {
  const deep = personalWithShell(false);
  editorNodes(deep).terms.children[0].content.props.custom = { value: 1 };
  const tree = withTerminals(deep, new Map([["a-1", "t3"]]), "a-1");
  const refused = new Map();
  const notices = [];
  let calls = 0;

  const throwingRun = async () => {
    calls += 1;
    throw new TypeError("a host argument may not nest more than 16 levels deep");
  };

  // First attempt catches the thrown TypeError, records refusal, and reports once.
  const first = await applyLayoutSet({
    name: "personal",
    root: deep,
    tree,
    refused,
    runResult: throwingRun,
    isClosed: () => false,
    onRefused: (message, id) => notices.push({ message, id }),
  });
  assert.equal(first.ok, false);
  assert.match(first.error, /16 levels deep/);
  assert.equal(calls, 1);
  assert.equal(notices.length, 1);
  assert.equal(isLayoutRefused(refused, "personal", deep), true);

  // Subsequent attempts on the same layout (including after align() toggles hidden/active or divider resize) do not retry.
  const toggled = JSON.parse(JSON.stringify(deep));
  editorNodes(toggled).column.hidden = false;
  editorNodes(toggled).shells.active = "editor-shells-empty";
  editorNodes(toggled).shells.size = { weight: 0.35 };
  assert.equal(layoutSignature(toggled), layoutSignature(deep));
  assert.equal(isLayoutRefused(refused, "personal", toggled), true);
  const second = await applyLayoutSet({
    name: "personal",
    root: toggled,
    tree,
    refused,
    runResult: throwingRun,
    isClosed: () => false,
    onRefused: (message, id) => notices.push({ message, id }),
  });
  assert.equal(second.ok, false);
  assert.equal(second.skipped, true);
  assert.equal(calls, 1);
  assert.equal(notices.length, 1);

  // Returned { error } / { ok: false } refusals also record refusal without retrying.
  const returnedRun = async () => {
    calls += 1;
    return { ok: false, error: "Only supported click/look fields can change" };
  };
  const third = await applyLayoutSet({
    name: "shipped",
    root: deep,
    tree,
    refused,
    runResult: returnedRun,
    isClosed: () => false,
    onRefused: (message, id) => notices.push({ message, id }),
  });
  assert.equal(third.ok, false);
  assert.equal(isLayoutRefused(refused, "shipped", deep), true);
  assert.equal(calls, 2);

  // Transient closing errors do not poison refused or notify.
  const transient = await applyLayoutSet({
    name: "other",
    root: deep,
    tree,
    refused,
    runResult: async () => { throw new Error("the window closed before the command ran"); },
    isClosed: () => false,
    onRefused: (message, id) => notices.push({ message, id }),
  });
  assert.equal(transient.ok, false);
  assert.equal(transient.transient, true);
  assert.equal(isLayoutRefused(refused, "other", deep), false);
  assert.equal(notices.length, 2);

  // Once the user edits the layout structurally (removing the deep custom prop), placement retries and clears refused.
  const fixed = JSON.parse(JSON.stringify(deep));
  delete editorNodes(fixed).terms.children[0].content.props.custom;
  assert.equal(isLayoutRefused(refused, "personal", fixed), false);
  const recovered = await applyLayoutSet({
    name: "personal",
    root: fixed,
    tree: withTerminals(fixed, new Map([["a-1", "t3"]]), "a-1"),
    refused,
    runResult: async () => {
      calls += 1;
      return { ok: true };
    },
    isClosed: () => false,
    onRefused: (message, id) => notices.push({ message, id }),
  });
  assert.equal(recovered.ok, true);
  assert.equal(calls, 3);
  assert.equal(refused.has("personal"), false);
});

test("layoutSignature keeps content.props.size intact so editing it clears applyLayoutSet refusal", async () => {
  const deep = personalWithShell(false);
  editorNodes(deep).terms.children[0].content.props.size = { custom: 1 };
  const refused = new Map();
  let calls = 0;

  const first = await applyLayoutSet({
    name: "personal",
    root: deep,
    tree: withTerminals(deep, new Map([["a-1", "t3"]]), "a-1"),
    refused,
    runResult: async () => {
      calls += 1;
      throw new TypeError("a host argument may not nest more than 16 levels deep");
    },
    isClosed: () => false,
  });
  assert.equal(first.ok, false);
  assert.equal(isLayoutRefused(refused, "personal", deep), true);

  // Editing or removing `content.props.size` changes the signature and lets placement retry.
  const edited = JSON.parse(JSON.stringify(deep));
  editorNodes(edited).terms.children[0].content.props.size = { custom: 2 };
  assert.notEqual(layoutSignature(edited), layoutSignature(deep));
  assert.equal(isLayoutRefused(refused, "personal", edited), false);

  const removed = JSON.parse(JSON.stringify(deep));
  delete editorNodes(removed).terms.children[0].content.props.size;
  assert.notEqual(layoutSignature(removed), layoutSignature(deep));
  assert.equal(isLayoutRefused(refused, "personal", removed), false);

  const retried = await applyLayoutSet({
    name: "personal",
    root: removed,
    tree: withTerminals(removed, new Map([["a-1", "t3"]]), "a-1"),
    refused,
    runResult: async () => {
      calls += 1;
      return { ok: true };
    },
    isClosed: () => false,
  });
  assert.equal(retried.ok, true);
  assert.equal(calls, 2);
  assert.equal(refused.has("personal"), false);
});

function maxDepth(value, depth = 0) {
  if (value === null || typeof value !== "object") return depth;
  const kids = Array.isArray(value) ? value : Object.values(value);
  return kids.reduce((best, child) => Math.max(best, maxDepth(child, depth + 1)), depth);
}

test("fork layouts with placed editor and shell blocks stay within QuickJS host-argument depth 16", () => {
  for (const name of ["tenant-hairline.json", "tenant-pill.json"]) {
    const path = fileURLToPath(new URL(`../../../layouts-local/${name}`, import.meta.url));
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    const withEd = withTerminals(raw, new Map([["sp1-12345678", "t1"]]), "sp1-12345678");
    const withBoth = withShells(withEd, new Map([["sp1-12345678", "t2"]]), "sp1-12345678");
    assert.ok(withBoth, `${name} should accept both editor and shell blocks`);
    const depth = maxDepth({ layout: withBoth });
    assert.ok(depth <= 16, `${name}: layout.set arg depth ${depth} exceeds QuickJS limit 16`);
  }
});
