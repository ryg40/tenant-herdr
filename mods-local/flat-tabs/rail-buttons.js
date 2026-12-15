// The right-rail buttons of the tab bar: which block each button names, and the layout commands of
// one click. Pure functions of the layout tree, with no host import, so the tests load this file
// directly. Shared panel list, paths and marks live in `../_lib/rail-panels.js`.
import { EDITOR_SIDE_PANEL, RAIL, RAIL_MARKS, pathShown, pathTo, railMark, railPath } from "../_lib/rail-panels.js";
import { featureOn, featuresOf } from "../_lib/editor/features.js";
import { foldCommands, isFolded, railBlock } from "../_lib/fold.js";
import { OPEN_KEYS, newRequest } from "../_lib/rail-open.js";

export { RAIL, pathShown, railPath };

export const EDITOR_COMMAND = "nvim-editor.toggle";

// State of the tab-bar Editor toggle button: null while the editor feature is off, else the
// command it runs and whether the `editor` column is currently shown.
export function editorButtonState(root, featuresValue) {
  if (!featureOn(featuresOf(featuresValue), "column")) return null;
  const path = pathTo(root, (n) => n.id === "editor");
  return { command: EDITOR_COMMAND, on: Boolean(path && pathShown(path)) };
}

// The commands of one click. Shown: hide the block, and the whole rail with its last shown block.
// Not shown: show each hidden node on the way, and let each stack on the way select it.
export function railCommands(root, entry) {
  const path = railPath(root, entry);
  if (!path) return [];
  if (pathShown(path)) {
    const others = [...RAIL, EDITOR_SIDE_PANEL].filter((e) => e !== entry).map((e) => railPath(root, e)).filter((p) => p && pathShown(p));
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
