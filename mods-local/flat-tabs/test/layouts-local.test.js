// Structural check of the two templates in layouts-local/: each parses, each mod that a block
// names has a view (main.js) in mods-local/ or defaults/mods/, no block names the retired
// role-set mod, and the inner spacing of tenant-hairline.json is zero. It sits under
// mods-local/flat-tabs/test/ so scripts/test-mods --unit runs it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TEMPLATES = ["tenant-pill.json", "tenant-hairline.json"];

const isFile = (path) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

// Each node of the tree and each block that floats over a node.
function* nodes(node) {
  if (!node || typeof node !== "object") return;
  yield node;
  for (const child of node.children ?? []) yield* nodes(child);
  for (const float of node.floating ?? []) yield* nodes(float);
}

// The mods that a node names: its content, the header of the panes of its tab block, its header,
// and a root `toast` mod.
const modsOf = (node) =>
  [node.content?.mod, node.content?.pane?.header?.content?.mod, node.header?.content?.mod, node.toast].filter((mod) => mod !== undefined);

// The app reads an absent gap, padding, pane gap or pane radius as zero
// (src/window/pane_size.rs `gap` and `padding`, src/window.rs `frame_pane`).
const zero = (value) => value === undefined || value === 0;
const zeroPadding = (value) => zero(value) || (Array.isArray(value) && value.length === 2 && value.every((v) => v === 0));

export function checkTemplates({ layoutsDir, modRoots }) {
  for (const file of TEMPLATES) {
    const doc = JSON.parse(readFileSync(join(layoutsDir, file), "utf8"));
    for (const node of nodes(doc)) {
      const where = `${file}: node ${node.id}`;
      for (const mod of modsOf(node)) {
        assert.notEqual(mod, "role-set", `${where} names the retired role-set mod`);
        assert.ok(modRoots.some((root) => isFile(join(root, mod, "main.js"))), `${where} names ${mod}, which has no main.js`);
      }
      if (file !== "tenant-hairline.json") continue;
      assert.ok(zero(node.gap), `${where} has a gap`);
      assert.ok(zeroPadding(node.padding), `${where} has a padding`);
      const pane = node.content?.pane;
      assert.ok(zero(pane?.gap) && zero(pane?.radius), `${where} has a pane gap or a pane radius`);
    }
  }
}

test("the two layout templates load their mods, omit role-set, and hairline has no inner spacing", () => {
  const repo = (path) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
  checkTemplates({ layoutsDir: repo("layouts-local"), modRoots: [repo("mods-local"), repo("defaults/mods")] });
});
