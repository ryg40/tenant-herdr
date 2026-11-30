// The right-rail buttons of the tab bar: which block each button names, and the layout commands of
// one click. Pure functions of the layout tree, with no host import, so the tests load this file
// directly.
import { RAIL_MARKS, isFolded, railMark } from "./rail-mark.js";
import { foldCommands, railBlock } from "../_lib/fold.js";
import { OPEN_KEYS, newRequest } from "../_lib/rail-open.js";

// The blocks of the right rail that the header toggles: the node id in the layout, else the first
// block below the node `right` that shows the mod (`mods`: one of them; Files is the shipped
// `files` or its rail copy `rail-files`). The opt-in panels come last, in the order in which
// `scripts/mods-local layout-plan` appends their blocks to the rail (its PANELS: the same ids and
// titles); a layout without their block shows no button for them.
export const RAIL = [
  { id: "tree", mods: ["files", "rail-files"], label: "Files", icon: "mods/flat-tabs/rail-files.svg" },
  { id: "artifacts", mod: "artifacts", label: "Artifactr", icon: "mods/flat-tabs/rail-artifacts.svg" },
  { id: "walkr", mod: "walkr", label: "Walkr", icon: "mods/flat-tabs/rail-walkr.svg" },
  { id: "todo-panel", mod: "todo-panel", label: "To-do", icon: "mods/flat-tabs/rail-todo.svg" },
  { id: "timeline-panel", mod: "timeline-panel", label: "Timeline", icon: "mods/flat-tabs/rail-timeline.svg" },
];

// The nodes from `node` down to the first one that `test` accepts, or null.
function pathTo(node, test) {
  if (!node || typeof node !== "object") return null;
  if (test(node)) return [node];
  for (const child of node.children ?? []) {
    const rest = pathTo(child, test);
    if (rest) return [node, ...rest];
  }
  return null;
}

// True when every node on the path shows: none hidden, and each stack shows the next node.
export const pathShown = (path) => path.every((n, i) => !n.hidden && (n.type !== "stack" || i === path.length - 1 || (n.active ?? n.children?.[0]?.id) === path[i + 1].id));

// The path from the root to the rail block of `entry`: by its id inside `right`, else by its mod.
export function railPath(root, entry) {
  const inRight = (test) => { const outer = pathTo(root, (n) => n.id === "right"); const inner = outer && pathTo(outer.at(-1), test); return inner ? [...outer, ...inner.slice(1)] : null; };
  return inRight((n) => n.id === entry.id && n.type === "block") ?? inRight((n) => n.type === "block" && (entry.mods ?? [entry.mod]).includes(n.content?.mod));
}

// The commands of one click. Shown: hide the block, and the whole rail with its last shown block.
// Not shown: show each hidden node on the way, and let each stack on the way select it.
export function railCommands(root, entry) {
  const path = railPath(root, entry);
  if (!path) return [];
  if (pathShown(path)) {
    const others = RAIL.filter((e) => e !== entry).map((e) => railPath(root, e)).filter((p) => p && pathShown(p));
    const commands = [["layout.hide", { id: path.at(-1).id }]];
    if (others.length === 0 && path.some((n) => n.id === "right")) commands.push(["layout.hide", { id: "right" }]);
    return commands;
  }
  const commands = [];
  path.forEach((n, i) => {
    if (n.hidden) commands.push(["layout.show", { id: n.id }]);
    if (n.type === "stack" && i < path.length - 1 && (n.active ?? n.children?.[0]?.id) !== path[i + 1].id) commands.push(["layout.select", { stack: n.id, child: path[i + 1].id }]);
  });
  return commands;
}

/**
 * One click on the button of `entry`, decided at the time of the click. `mark` is the shared value
 * of the count mark of its mod (RAIL_MARKS), `startedAt` the start time of this tab bar, `folds`
 * the shared value of FOLD_KEY (fold.js).
 *
 * Without a mark (also while the panel is open, as then no mark shows), or when the block that
 * the button names does not show its mod: `{ commands }` of railCommands, as before. With a mark:
 * the commands that show the block and give a folded block its size back, so the panel is open
 * and stays open; `request` `{ key, value }`, the open request for the panel copy of that block
 * (rail-open.js), to write BEFORE the commands run; and `folds`, the new value of FOLD_KEY, when
 * the block was folded.
 */
export function railClick(root, entry, mark, now, startedAt, folds, random = Math.random) {
  const spec = RAIL_MARKS[entry.mod];
  const key = OPEN_KEYS[entry.mod];
  const path = railPath(root, entry);
  const block = path?.at(-1);
  // One block for the commands, the fold and the request: the block of this button, if it shows the mod.
  if (!spec || !key || block?.type !== "block" || block.content?.mod !== entry.mod) return { commands: railCommands(root, entry), request: null, folds: null };
  const on = pathShown(path);
  const folded = isFolded(block, spec.head);
  if (railMark(mark, now, on && !folded, startedAt) === null) return { commands: railCommands(root, entry), request: null, folds: null };
  const commands = on ? [] : railCommands(root, entry);
  let next = null;
  if (folded) {
    // The fold helper finds the block by the mod; it must be the block of this button. A block
    // that cannot open gets no request: no page opens beside a folded panel.
    const unfold = railBlock(root, entry.mod)?.id === block.id ? foldCommands(root, entry.mod, spec.head, folds) : null;
    if (!unfold) return { commands: railCommands(root, entry), request: null, folds: null };
    commands.push(...unfold.commands); next = unfold.saved;
  }
  return { commands, request: { key, value: newRequest(now, block.id, random) }, folds: next };
}
