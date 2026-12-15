// Shared definitions of the right-rail panels, their icons, layout lookup and count marks.
// Pure (no import of "herdr" or "gpui-kit"), so mods and Node tests load this file directly.

// The blocks of the right rail that the header and collapsed strip act on: the node id in the
// layout, else the first block below the node `right` that shows the mod (`mods`: one of them;
// Files is the shipped `files` or its rail copy `rail-files`). The opt-in panels come last, in
// the order in which `scripts/mods-local layout-plan` appends their blocks to the rail (its
// PANELS: the same ids and titles); a layout without their block shows no button for them.
export const RAIL = [
  { id: "tree", mods: ["files", "rail-files"], label: "Files", icon: "mods/flat-tabs/rail-files.svg" },
  { id: "artifacts", mod: "artifacts", label: "Artifactr", icon: "mods/flat-tabs/rail-artifacts.svg" },
  { id: "walkr", mod: "walkr", label: "Walkr", icon: "mods/flat-tabs/rail-walkr.svg" },
  { id: "todo-panel", mod: "todo-panel", label: "To-do", icon: "mods/flat-tabs/rail-todo.svg" },
  { id: "timeline-panel", mod: "timeline-panel", label: "Timeline", icon: "mods/flat-tabs/rail-timeline.svg" },
];

// The editor side panel sits statically inside `right-panels` (hidden while `editor.features` is
// off). Kept separate from `RAIL` so rail consumers that do not read `editor.features` (such as
// `rail-resize`'s collapsed strip) never show it while the feature is off; `flat-tabs` still
// counts a visible `editor-side` block when deciding whether hiding another rail panel empties
// `right`.
export const EDITOR_SIDE_PANEL = {
  id: "editor-side",
  mod: "nvim-editor",
  role: "side",
  label: "Editor",
  icon: "mods/flat-tabs/rail-editor.svg",
};

/** Right-rail mods that show a count mark: shared key `{ count, at }` and folded header height in px. */
export const RAIL_MARKS = {
  walkr: { key: "walkr.waiting", head: 42 },
  artifacts: { key: "artifacts.new", head: 42 },
  "todo-panel": { key: "todo-panel.overdue", head: 42, label: "overdue" },
};

/** A published count older than 3 minutes is treated as stale. */
export const RAIL_MARK_MAX_AGE_MS = 3 * 60_000;

/**
 * Returns the short text for a rail button mark (`"1"`..`"9"`, `"9+"`), or `null` when
 * the block is open, the shared value is malformed, older than `startedAt`, or stale,
 * or the count is 0.
 */
export function railMark(value, now, open, startedAt = -Infinity) {
  if (open || !Number.isFinite(now)) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { count, at } = value;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1) return null;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  if (Number.isNaN(startedAt) || at < startedAt) return null;
  if (now - at > RAIL_MARK_MAX_AGE_MS || at - now > 60_000) return null;
  return count > 9 ? "9+" : String(count);
}

/** The nodes from `node` down to the first one that `test` accepts, or null. */
export function pathTo(node, test) {
  if (!node || typeof node !== "object") return null;
  if (test(node)) return [node];
  for (const child of node.children ?? []) {
    const rest = pathTo(child, test);
    if (rest) return [node, ...rest];
  }
  return null;
}

/** True when every node on the path shows: none hidden, and each stack shows the next node. */
export const pathShown = (path) => path.every((n, i) => !n.hidden && (n.type !== "stack" || i === path.length - 1 || (n.active ?? n.children?.[0]?.id) === path[i + 1].id));

/** The path from the root to the rail block of `entry`: by its id inside `right`, else by its mod. */
export function railPath(root, entry, railId = "right") {
  const inRight = (test) => {
    const outer = pathTo(root, (n) => n.id === railId);
    const inner = outer && pathTo(outer.at(-1), test);
    return inner ? [...outer, ...inner.slice(1)] : null;
  };
  return inRight((n) => n.id === entry.id && n.type === "block")
    ?? inRight((n) => n.type === "block"
      && (entry.mods ?? [entry.mod]).includes(n.content?.mod)
      && (entry.role === undefined || n.content?.props?.role === entry.role));
}
