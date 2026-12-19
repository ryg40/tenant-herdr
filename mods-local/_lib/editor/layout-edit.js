// layout-edit.js: the layout nodes of the editor. Pure (no import of "herdr"): a tree of
// layout() goes in, and a new tree or a list of commands comes out.
//
// The layout file holds the fixed nodes. This file adds and removes only the children
// `editor-term-<key>` of the stack `editor-terms` and `editor-shell-<key>` of the stack
// `editor-shells`: the editor and terminal of one space each.

import { previewFor } from "./preview.js";

/** The ids of the fixed nodes. */
export const NODES = Object.freeze({
  sync: "editor-sync",
  column: "editor",
  body: "editor-body",
  tabs: "editor-tabs",
  terms: "editor-terms",
  empty: "editor-empty",
  preview: "editor-preview",
  shell: "editor-shell",
  shellBar: "editor-shell-bar",
  shells: "editor-shells",
  shellEmpty: "editor-shells-empty",
  status: "editor-status",
  side: "editor-side",
});
const TERM = "editor-term-";
const SHELL = "editor-shell-";

/** The id of the terminal block of the editor with the key `key`. */
export const termId = (key) => TERM + key;

/** The id of the terminal block of the editor shell with the key `key`. */
export const shellId = (key) => SHELL + key;

const isTerm = (node) => typeof node?.id === "string" && node.id.startsWith(TERM);
const isShell = (node) => typeof node?.id === "string" && node.id.startsWith(SHELL)
  && node.id !== NODES.shellBar && node.id !== NODES.shellEmpty && node.content?.mod !== "nvim-editor";

function find(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

/** The fixed nodes that the controller acts on, or null without the original nodes. Older layouts have no preview or shell. */
export function editorNodes(root) {
  const column = find(root, NODES.column);
  const terms = find(column, NODES.terms);
  const side = find(root, NODES.side);
  if (!terms || terms.type !== "stack" || !find(terms, NODES.empty) || !side) return null;
  const preview = terms.children.some((child) => child.id === NODES.preview && child.content?.mod === "nvim-editor"
    && child.content.props?.role === "preview");
  const shellNode = find(column, NODES.shell);
  const shellsStack = shellNode?.type === "stack"
    ? shellNode
    : (shellNode?.type === "column" ? find(shellNode, NODES.shells) : null);
  const hasShell = Boolean(shellNode && shellsStack?.type === "stack");
  const shellEmpty = hasShell && shellsStack.children.some((child) =>
    child.id === NODES.shellEmpty && child.content?.mod === "nvim-editor" && child.content.props?.role === "shell-empty");
  return {
    column, terms, side, preview,
    shell: hasShell ? shellNode : null,
    shells: hasShell ? shellsStack : null,
    shellEmpty,
  };
}

/** The id of the child that the stack shows. */
export const shownChild = (terms) =>
  (terms.children.some((child) => child.id === terms.active) ? terms.active : terms.children[0]?.id) ?? null;

/** The terminal blocks in the stack: a Map from the key to the address. */
export function placedTerminals(terms) {
  return new Map(terms.children.filter(isTerm).map((child) => [child.id.slice(TERM.length), child.content?.terminal ?? null]));
}

/** The shell terminal blocks in the stack: a Map from the key to the address. */
export function placedShells(shells) {
  if (!shells || !Array.isArray(shells.children)) return new Map();
  return new Map(shells.children.filter(isShell).map((child) => [child.id.slice(SHELL.length), child.content?.terminal ?? null]));
}

// `node` with the node `id` replaced by `edit(node)`. Every other node stays the same object.
function replaced(node, id, edit) {
  if (node.id === id) return edit(node);
  if (!Array.isArray(node.children)) return node;
  const children = node.children.map((child) => replaced(child, id, edit));
  return children.some((child, i) => child !== node.children[i]) ? { ...node, children } : node;
}

function stackChild(nodes, editors, shown, options) {
  if (!editors.has(shown)) return NODES.empty;
  return previewFor(nodes, shown, options)?.active ? NODES.preview : termId(shown);
}

function shellStackChild(nodes, shells, shown) {
  if (shells.has(shown)) return shellId(shown);
  return nodes.shellEmpty ? NODES.shellEmpty : undefined;
}

/**
 * `root` with exactly the terminal blocks of `editors` (a Map from the key to the address) in the
 * stack, or null when it has them already or lacks the fixed nodes. A block with another address
 * goes and comes back with the right one. Each other child of the stack stays, and each other node
 * of the tree is the same object. `shown` is the key of the shown space: the stack then shows its
 * block, or the empty view when it has none, so no other block slides into view.
 */
export function withTerminals(root, editors, shown, options) {
  const nodes = editorNodes(root);
  if (!nodes) return null;
  const placed = placedTerminals(nodes.terms);
  if (placed.size === editors.size && [...editors].every(([key, address]) => placed.get(key) === address)) return null;
  return replaced(root, NODES.terms, (terms) => {
    const kept = terms.children.filter((child) => !isTerm(child) || editors.get(child.id.slice(TERM.length)) === child.content?.terminal);
    const added = [...editors].filter(([key, address]) => placed.get(key) !== address)
      .map(([key, address]) => ({ id: termId(key), type: "block", content: { terminal: address } }));
    return { ...terms, children: [...kept, ...added], active: stackChild(nodes, editors, shown, options) };
  });
}

/**
 * `root` with only the shown space's live shell block in `editor-shells` (from `shells`, a Map
 * from space key to address), or null when `editor-shells` already matches or is absent. Keeping
 * other spaces' shells out of the stack keeps their processes alive in herdr-core via labels while
 * preventing native `remove_slot` from selecting another space's shell when the shown shell exits.
 * A layout without `editor-shell` / `editor-shells` is never touched.
 */
export function withShells(root, shells, shown) {
  const nodes = editorNodes(root);
  if (!nodes?.shells) return null;
  const shownAddress = shown ? shells.get(shown) : null;
  const target = shownAddress ? new Map([[shown, shownAddress]]) : new Map();
  const placed = placedShells(nodes.shells);
  if (placed.size === target.size && [...target].every(([key, address]) => placed.get(key) === address)) return null;
  return replaced(root, nodes.shells.id, (stack) => {
    const kept = stack.children.filter((child) => !isShell(child) || target.get(child.id.slice(SHELL.length)) === child.content?.terminal);
    const added = [...target].filter(([key, address]) => placed.get(key) !== address)
      .map(([key, address]) => ({ id: shellId(key), type: "block", content: { terminal: address } }));
    const active = shellStackChild(nodes, target, shown);
    const next = { ...stack, children: [...kept, ...added] };
    if (active === undefined) delete next.active;
    else next.active = active;
    return next;
  });
}

/**
 * Select the preview or source only when the block holds this space's live terminal.
 * Otherwise select the empty view. No command if the right child already shows.
 */
export function selectCommands(nodes, editors, shown, options) {
  const address = editors.get(shown);
  const child = address && placedTerminals(nodes.terms).get(shown) === address
    ? stackChild(nodes, editors, shown, options) : NODES.empty;
  return shownChild(nodes.terms) === child ? [] : [["layout.select", { stack: NODES.terms, child }]];
}

/**
 * Select the shell block only when `editor-shells` holds this space's live shell terminal.
 * Otherwise select the shell empty view (if present). No command without the shell stack or when
 * the right child already shows.
 */
export function selectShellCommands(nodes, shells, shown) {
  if (!nodes?.shells) return [];
  const address = shells.get(shown);
  const child = address && placedShells(nodes.shells).get(shown) === address
    ? shellId(shown)
    : (nodes.shellEmpty ? NODES.shellEmpty : null);
  if (!child) return [];
  return shownChild(nodes.shells) === child ? [] : [["layout.select", { stack: nodes.shells.id, child }]];
}

/** The command that shows or hides `node`, or an empty list when it is so already. */
export function visibleCommands(node, visible) {
  if (!node.hidden === visible) return [];
  return [[visible ? "layout.show" : "layout.hide", { id: node.id }]];
}

const TRANSIENT_HOST_ERROR = /no command runs during|is quitting|window closed|no window takes commands/i;

function stripNodeTransients(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "hidden" || key === "active" || key === "size") continue;
    if ((key === "children" || key === "floating") && Array.isArray(value)) {
      out[key] = value.map(stripNodeTransients);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Structural signature of a layout tree, ignoring transient click state (`hidden`, `active`,
 * `size`) only on layout nodes so `align()` updates or divider drags do not re-trigger a refused
 * `layout.set`, while edits inside mod `content.props` (including `props.size`) stay significant.
 */
export function layoutSignature(root) {
  return JSON.stringify(stripNodeTransients(root));
}

/** Whether `name` with the same layout structure already refused `layout.set`. */
export function isLayoutRefused(refused, name, root) {
  return Boolean(name && refused.has(name) && refused.get(name) === layoutSignature(root));
}

/**
 * Sends `tree` via `runResult("layout.set", { layout: tree })`.
 * Catches both returned `{ error }` / `{ ok: false }` refusals and thrown host-argument errors
 * (for example QuickJS's depth-16 TypeError), records the layout structure in `refused`, and
 * calls `onRefused(message, noticeId)` without rethrowing into a retry loop.
 */
export async function applyLayoutSet({ name, root, tree, refused, runResult, isClosed, onRefused }) {
  if (!tree) return { ok: true, skipped: true };
  const sig = layoutSignature(root);
  if (name && refused.get(name) === sig) return { ok: false, skipped: true };
  let reply;
  try {
    reply = await runResult("layout.set", { layout: tree });
  } catch (error) {
    if (isClosed?.()) return { ok: false, closed: true };
    const message = error?.message || String(error);
    if (TRANSIENT_HOST_ERROR.test(message)) return { ok: false, transient: true, error: message };
    if (name) refused.set(name, sig);
    onRefused?.(message, `refused:${name}:${message}`);
    return { ok: false, error: message };
  }
  if (!reply || reply.error || reply.ok === false) {
    if (isClosed?.()) return { ok: false, closed: true };
    const message = reply?.error || "layout.set was refused";
    if (name) refused.set(name, sig);
    onRefused?.(message, `refused:${name}:${message}`);
    return { ok: false, error: message };
  }
  if (name) refused.delete(name);
  return { ok: true };
}
