// Showing the Overview panel (in the left sidebar or right rail), folding it, entry clicks, the
// width of a folded sidebar's unfold, and the panel's height above the left rail's lists.
// Pure (no herdr imports): it reads the layout tree that layout() gives and returns the commands
// or click decision, so the tests can check it.

/** The layout node id of the Overview block when the entry's props name none. */
export const PANEL_ID = "overview";

/** The nodes from the root to the first node with the id `test` (or for which `test(node)` is true), or null. */
export function pathTo(node, test) {
  if (!node || typeof node !== "object") return null;
  if (typeof test === "function" ? test(node) : node.id === test) return [node];
  for (const child of node.children ?? []) {
    const rest = pathTo(child, test);
    if (rest) return [node, ...rest];
  }
  return null;
}

/** A layout block that shows this mod's panel view (`props.view` "panel", or no view). */
export const panelBlock = (mod) => (node) => node?.type === "block" && node.content?.mod === mod && (node.content.props?.view ?? "panel") === "panel";

/** A layout block that shows this mod's Hosts view (`props.view` "hosts"). */
export const hostsBlock = (mod) => (node) => node?.type === "block" && node.content?.mod === mod && node.content.props?.view === "hosts";

// The child a stack shows: its `active`, else its first child.
const activeOf = (stack) => stack.active ?? stack.children?.[0]?.id ?? null;

/** True when every node on `path` shows: none hidden, and each stack shows the next node. */
export function isShown(path) {
  if (!path?.length) return false;
  return path.every((node, i) => !node.hidden && (node.type !== "stack" || i === path.length - 1 || activeOf(node) === path[i + 1].id));
}

/**
 * True when some node for which `test(node)` is true shows (see isShown): every match counts, not
 * only the first one, as with two panel blocks of one mod in a layout.
 */
export function anyShown(tree, test) {
  // Its own stack, no recursion and no copy of the path. Only a node that can show goes on it: a
  // hidden node is skipped with all below it, and of a stack only the child it shows (activeOf,
  // as isShown) is followed. So each node reached has a shown path, as isShown wants it.
  const todo = [tree];
  const seen = new Set();
  while (todo.length) {
    const node = todo.pop();
    if (!node || typeof node !== "object" || node.hidden || seen.has(node)) continue;
    seen.add(node);
    if (test(node)) return true;
    if (!Array.isArray(node.children)) continue;
    const active = node.type === "stack" ? activeOf(node) : null;
    for (const child of node.children) if (node.type !== "stack" || child?.id === active) todo.push(child);
  }
  return false;
}

/**
 * The command that puts a shown panel away when no record says how (`path` ends at the panel): the
 * nearest stack above it selects its first other child (a panel that covers the lists), else the
 * panel itself hides (a panel in a column, above the lists). None for a stack without another child.
 */
function putAway(path) {
  const at = path.findLastIndex((n, i) => i < path.length - 1 && n.type === "stack");
  if (at < 0) return [["layout.hide", { id: path.at(-1).id }]];
  const child = (path[at].children ?? []).find((c) => c.id !== path[at + 1].id)?.id;
  return child ? [["layout.select", { stack: path[at].id, child }]] : [];
}

/**
 * The commands of one click on the entry, and the new back state (the record of the open click).
 * Not shown: each hidden node on the way is shown and each stack on the way selects it. Shown: the
 * click undoes what `back` records, or without it puts the panel away (putAway). `missing`: the
 * layout has no node `panel`.
 */
export function toggle(tree, back, panel = PANEL_ID) {
  // Take only well-formed entries of `back`. A record without one counts as none: an open click
  // always makes a change, so its record is never empty.
  const kept = {
    selects: (Array.isArray(back?.selects) ? back.selects : []).filter((s) => typeof s?.stack === "string" && typeof s?.child === "string"),
    shows: (Array.isArray(back?.shows) ? back.shows : []).filter((id) => typeof id === "string"),
  };
  const record = kept.selects.length || kept.shows.length ? kept : null;
  const path = pathTo(tree, panel);
  if (!path) return { commands: [], back: back ?? null, missing: true };
  const commands = [];
  const stacks = path.slice(0, -1).map((node, i) => ({ node, next: path[i + 1] })).filter(({ node }) => node.type === "stack");
  if (isShown(path)) {
    // Without a record: a sibling only in the nearest stack above the panel, or with no stack the
    // panel itself hidden; nothing else.
    if (!record) return { commands: putAway(path), back: null, missing: false };
    // With a record: exactly its selections and hides, no other stack. A recorded child that is
    // gone from its stack, or a node off the panel's path, is skipped.
    for (const { node, next } of stacks) {
      const earlier = record.selects.find((s) => s.stack === node.id)?.child;
      if (earlier && earlier !== next.id && (node.children ?? []).some((c) => c.id === earlier)) commands.push(["layout.select", { stack: node.id, child: earlier }]);
    }
    for (const id of [...record.shows].reverse()) if (path.some((n) => n.id === id)) commands.push(["layout.hide", { id }]);
    return { commands, back: null, missing: false };
  }
  // The open click records only the changes that it makes: each stack whose child it changes, with
  // the child before, and each node that it shows. A stack that already shows the panel's branch is
  // not recorded, and an earlier record is not carried over.
  const shows = path.filter((n) => n.hidden).map((n) => n.id);
  for (const id of shows) commands.push(["layout.show", { id }]);
  const selects = [];
  for (const { node, next } of stacks) {
    const now = activeOf(node);
    if (now === next.id) continue;
    if (typeof now === "string") selects.push({ stack: node.id, child: now });
    commands.push(["layout.select", { stack: node.id, child: next.id }]);
  }
  return { commands, back: { selects, shows }, missing: false };
}

/**
 * The commands that put this copy's panel away, as toggle's fallback puts it (putAway: hidden in
 * a column, its stack's first other child selected in a stack): its own block (ownPanel by
 * `props`) when it shows, for the close icon of a folded panel. With `asked` (a row click), only
 * when the block has `props.close_on_focus` true. Another copy's block never changes, and a copy
 * that cannot tell its block (two blocks with its props) changes none.
 */
export function closeOwn(tree, mod, props, asked = false) {
  const path = ownPanel(tree, mod, props);
  if (!isShown(path) || (asked && path.at(-1).content.props?.close_on_focus !== true)) return [];
  return putAway(path);
}

/** The commands of a row click of this copy's panel (closeOwn with `asked`). */
export const closeOnFocus = (tree, mod, props) => closeOwn(tree, mod, props, true);

// A value with its object keys in order, so that two props compare by their JSON text.
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);

/**
 * The path to the panel block of this copy: the one panel block of `mod` whose props equal `props`
 * (a copy gets only its props, not its block). Null when no block or more than one has them: no
 * copy can tell then which one it is.
 */
export function ownPanel(tree, mod, props) {
  const want = JSON.stringify(canon(props ?? {}));
  const found = [];
  const visit = (node, path) => {
    if (!node || typeof node !== "object") return;
    const here = [...path, node];
    if (panelBlock(mod)(node) && JSON.stringify(canon(node.content.props ?? {})) === want) found.push(here);
    for (const child of Array.isArray(node.children) ? node.children : []) visit(child, here);
  };
  visit(tree, []);
  return found.length === 1 ? found[0] : null;
}

// A node's share as the app counts it: 0 for a px size, its weight, 1 without a size.
const weightOf = (n) => (typeof n?.size?.px === "number" ? 0 : typeof n?.size?.weight === "number" ? n.size.weight : 1);
/** Under this difference (window px) the panel keeps its height, so a rounded pixel never resizes it. */
const FIT_SLACK = 2;
/**
 * How far (window px) a measured block can be off the share of its weight: the app puts each edge
 * on a whole pixel, and the panel's top sits on one below px-sized blocks (as in the templates).
 */
const SNAP = 0.5;
/**
 * What a block of the lists needs (layout px) when the layout gives it no px size and no `min`, by
 * its mod (`other` for any other mod): the values of the templates.
 */
const LIST_NEED = { "sidebar-switches": 32, "spaces-status": 90, "quota-meters": 60, overview: 90, "agents-local": 90, other: 60 };
/** The panel's floor: its head and this much of its list (layout px, about one row). */
const FLOOR_ROW = 48;

// The height (layout px) that a shown node of the lists needs: its px size, else its `min`, else
// for a column its shown children and the lines between them, for a row or stack its highest shown
// child, for a block LIST_NEED.
function need(n) {
  if (typeof n?.size?.px === "number") return n.size.px;
  if (typeof n?.min === "number") return n.min;
  const kids = (Array.isArray(n?.children) ? n.children : []).filter((c) => c && typeof c === "object" && !c.hidden);
  if (n?.type === "column") return kids.reduce((sum, c) => sum + need(c), 0) + Math.max(0, kids.length - 1) * ((+n.gap || 0) + (+n.divider?.width || 0));
  if (kids.length) return Math.max(...kids.map(need));
  return LIST_NEED[n?.content?.mod] ?? LIST_NEED.other;
}

// The column of a panel that fits (see fitCommand): the panel, its weight, the weights of the
// other shown weighted blocks and of the lists among them, and what the lists need (layout px).
// Null for every form that does not fit.
function fitColumn(path) {
  if (!isShown(path) || !path.some((n) => n.id === "sidebar") || path.at(-2)?.type !== "column") return null;
  const panel = path.at(-1);
  const weighted = (path.at(-2).children ?? []).filter((c) => c && typeof c === "object" && !c.hidden && weightOf(c) > 0);
  const isPanel = panelBlock(panel.content?.mod);
  if (weighted.find(isPanel) !== panel) return null;
  const lists = weighted.filter((c) => !isPanel(c));
  const own = weightOf(panel);
  const others = weighted.reduce((sum, c) => sum + weightOf(c), 0) - own;
  const listShare = lists.reduce((sum, c) => sum + weightOf(c), 0);
  if (!(own > 0) || !(listShare > 0) || weighted.some((c) => c.min !== undefined || c.max !== undefined)) return null;
  return { panel, own, others, listShare, need: lists.reduce((sum, c) => sum + need(c), 0) };
}

/**
 * What the lists beside the panel need (layout px, need()), as fitCommand reads it from the
 * layout; null where it never fits. A list switched on or off changes it but maybe no measured
 * size of the panel, so the panel fits again when this value changes (main.js render).
 */
export const listsNeed = (path) => fitColumn(path)?.need ?? null;

/**
 * The resize that fits a shown panel above the left rail's lists, by its weight. `sizes` are window
 * px: `block` (its height now), `view` (the part that shows its list) and `list` (the whole list);
 * its head is block - view, its content head + list. `zoom` turns the layout's px into window px.
 * The list area (the height that the column's weighted blocks share) is block × (all weights) /
 * (panel's weight), as the app shares a column. The panel asks for the smallest of its content,
 * half of the area, and the area less what the lists need (need(): the button row and the shown
 * list blocks). Below its floor (its head and FLOOR_ROW) it takes the floor, at most half of the
 * area, and its list scrolls. A resize asks for the height that the area asks for, but the block
 * is up to SNAP off its weight's share, so the area is off by up to SNAP × (all weights) / (panel's
 * weight). So a block from FIT_SLACK below what the lowest area of that error asks for up to
 * FIT_SLACK above that height sends no resize: two rounded heights never take turns.
 * One fit for a column: only the first shown panel block of the mod in it fits; another copy keeps
 * the size that the layout gives it and never resizes. Null when nothing changes, and for every
 * other form: a panel that does not show, sits in a stack (it covers the lists) or outside
 * `sidebar`, has a px size, has no weighted sibling, or a weighted block of the column with a
 * `min` or `max` (the shares are then not the weights).
 */
export function fitCommand(path, sizes, zoom = 1) {
  const col = fitColumn(path);
  if (!col) return null;
  const { panel, own, others, listShare } = col;
  const { block, view, list } = sizes ?? {};
  if (![block, view, list, zoom].every(Number.isFinite) || !(block > 0) || !(zoom > 0)) return null;
  const head = Math.max(0, block - view);
  const content = head + list;
  if (!(content > 0)) return null;
  // The lists get their weight's part of what the panel leaves: another panel copy keeps its weight.
  const target = (area) => {
    const room = area - (zoom * col.need * others) / listShare - FIT_SLACK;
    const floor = Math.min(content, head + FLOOR_ROW * zoom, area / 2);
    return Math.max(Math.min(content, area / 2, room), floor);
  };
  const area = (block * (own + others)) / own;
  const want = target(area);
  // A panel shrinks as before, but grows only by more than the rounding error of the area.
  if (block > target(area - (SNAP * (own + others)) / own) - FIT_SLACK && block < want + FIT_SLACK) return null;
  // At least 0.01: a weight of 0 would give no height, and a panel of no height cannot measure again.
  return ["layout.resize", { id: panel.id, weight: Math.max(0.01, Math.round((10000 * want * others) / (area - want)) / 10000) }];
}

/** Below this width (px) the sidebar draws its folded rail, as the shipped mods decide it. */
const RAIL_PX = 160;
/** The fold control's width for an unfold when it saved none (workspace-chrome-local). */
const UNFOLD_PX = 268;

/** True when the sidebar of `tree` is folded to its rail. */
export function narrowSidebar(tree) {
  const px = pathTo(tree, "sidebar")?.at(-1)?.size?.px;
  return typeof px === "number" && px < RAIL_PX;
}

/** True when the Overview panel node sits inside the `sidebar` node of `tree`. */
export function panelInSidebar(tree, panel = PANEL_ID) {
  const path = pathTo(tree, panel);
  return Boolean(path?.some((node) => node.id === "sidebar"));
}

/**
 * The width of an unfold, as the fold control takes it (toggleSidebar): the width that it saved
 * (shared "sidebar.width"), else its default. A saved value that is no number or would keep the
 * rail folded counts as none; the fold control saves only widths of an unfolded rail.
 */
export function unfoldWidth(saved) {
  return typeof saved === "number" && Number.isFinite(saved) && saved >= RAIL_PX ? saved : UNFOLD_PX;
}

/**
 * What one click on the Overview entry does (main.js onEntryClick toggles the panel after it):
 * 1. Panel shown -> fold (close) it, always, also when agents need you: no focus, and a folded
 *    sidebar stays folded.
 * 2. Panel closed and an alert waits -> focus the first pane of `queue` (the Needs you rows in
 *    panel order) and open the panel.
 * 3. Panel closed with no alert -> open the panel.
 * An open of a panel in a folded sidebar (`foldedSidebar`) also unfolds the sidebar.
 */
export function entryClick({ shown = false, queue = [], foldedSidebar = false } = {}) {
  if (shown) return { focus: null, unfold: false };
  const first = (Array.isArray(queue) ? queue : []).map((row) => row?.pane).find((pane) => typeof pane === "string" && pane);
  return { focus: first ?? null, unfold: Boolean(foldedSidebar) };
}
