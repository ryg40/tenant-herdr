// Folding a block of the right rail to its header: a click on the header of a panel makes its
// layout block as high as the header, and a second click gives the block its size back.
// Pure (no import of "herdr" or "gpui-kit"): it reads the tree that layout() gives and returns
// the commands to run. Each panel mod of the rail imports it from the shared folder: `../_lib/fold.js`.

/** The shared value that keeps the size of each folded block: `{ <block id>: { px } | { weight } }`. */
export const FOLD_KEY = "rail.folded";

/** Files can use a short bare header unless a saved layout requires the taller one. */
export function railFilesHead(bare, min) {
  return bare === true && (min ?? 0) <= 32 ? 32 : 42;
}

function find(node, test) {
  if (!node || typeof node !== "object") return null;
  if (test(node)) return node;
  for (const child of node.children ?? []) {
    const found = find(child, test);
    if (found) return found;
  }
  return null;
}

/** The block below the layout node `rail` whose id equals `mod`, else the first block of `mod`, or null. */
export function railBlock(root, mod, rail = "right") {
  const column = find(root, (node) => node.id === rail);
  if (!column) return null;
  return find(column, (node) => node.type === "block" && node.id === mod && node.content?.mod === mod)
    ?? find(column, (node) => node.type === "block" && node.content?.mod === mod && typeof node.id === "string");
}

/** True when `block` is as high as the header: folded. */
export function isFolded(block, head) {
  return Boolean(block) && block.size?.px === head;
}

// A size to go back to: a positive weight, or more pixels than the header.
function sizeOf(value, head) {
  if (value && Number.isFinite(value.weight) && value.weight > 0) return { weight: value.weight };
  if (value && Number.isFinite(value.px) && value.px > head) return { px: value.px };
  return null;
}

/**
 * One click on the header of the panel of `mod`, whose header is `head` px high.
 * `saved` is the value of FOLD_KEY (anything: it is checked). Returns `{ commands, saved }`:
 * the layout commands and the new value of FOLD_KEY, or null when the rail has no block of the mod.
 */
export function foldCommands(root, mod, head, saved) {
  const block = railBlock(root, mod);
  if (!block) return null;
  const kept = {};
  if (saved && typeof saved === "object" && !Array.isArray(saved)) {
    for (const [id, value] of Object.entries(saved)) if (sizeOf(value, 0)) kept[id] = value;
  }
  if (isFolded(block, head)) {
    const size = sizeOf(kept[block.id], head) ?? { weight: 1 };
    delete kept[block.id];
    return { commands: [["layout.resize", { id: block.id, ...size }]], saved: kept };
  }
  kept[block.id] = sizeOf(block.size, head) ?? { weight: 1 };
  return { commands: [["layout.resize", { id: block.id, px: head }]], saved: kept };
}
