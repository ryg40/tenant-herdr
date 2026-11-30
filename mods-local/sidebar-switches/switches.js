// The switches of the left rail: which block each button names, its state, and the layout command
// of one click. Pure (no import of "herdr" or "gpui-kit"): it reads the tree that layout() gives,
// with the saved clicks already on it, so the tests load this file directly.

/**
 * The components that have a button, in the order of the row. Spaces has none: it always shows.
 * A button finds its block inside the layout node `sidebar`: a block of one of `mods` (and of
 * `view`, when the entry names one), the block with the entry's id first.
 */
export const SWITCHES = [
  { id: "quota", mods: ["quota-meters"], label: "Quota", icon: "mods/sidebar-switches/quota.svg" },
  { id: "hosts", mods: ["overview"], view: "hosts", label: "Hosts", icon: "mods/sidebar-switches/hosts.svg" },
  { id: "agents", mods: ["agents-local", "agents"], label: "Agents", icon: "mods/sidebar-switches/agents.svg" },
];

// Every node below `node` (itself included) that `test` accepts, depth first.
function walk(node, test, out = []) {
  if (!node || typeof node !== "object") return out;
  if (test(node)) out.push(node);
  for (const child of Array.isArray(node.children) ? node.children : []) walk(child, test, out);
  return out;
}

/** The left rail: the first layout node with the id `sidebar`, or null. */
export const railOf = (root) => walk(root, (node) => node.id === "sidebar")[0] ?? null;

/** The block of `entry` in the left rail of `root`, or null when the rail has none. */
export function switchBlock(root, entry) {
  const rail = railOf(root);
  if (!rail) return null;
  const blocks = walk(rail, (node) => node.type === "block" && typeof node.id === "string"
    && entry.mods.includes(node.content?.mod) && (!entry.view || node.content?.props?.view === entry.view));
  return blocks.find((block) => block.id === entry.id) ?? blocks[0] ?? null;
}

/**
 * The state of the component of `entry`: true when its block is on (not hidden), false when off,
 * null when the left rail has no block for it (no button then).
 */
export function switchState(root, entry) {
  const block = switchBlock(root, entry);
  return block ? !block.hidden : null;
}

/** The commands of one click on the button of `entry`: hide a block that is on, show one that is off; none without a block. */
export function switchCommands(root, entry) {
  const block = switchBlock(root, entry);
  if (!block) return [];
  return [[block.hidden ? "layout.show" : "layout.hide", { id: block.id }]];
}
