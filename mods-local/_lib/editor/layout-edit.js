// layout-edit.js: the layout nodes of the editor. Pure (no import of "herdr"): a tree of
// layout() goes in, and a new tree or a list of commands comes out.
//
// The layout file holds the fixed nodes. This file adds and removes only the children
// `editor-term-<key>` of the stack `editor-terms`: the terminal of the editor of one space each.

import { previewFor } from "./preview.js";

/** The ids of the fixed nodes. */
export const NODES = Object.freeze({
  sync: "editor-sync", column: "editor", tabs: "editor-tabs", terms: "editor-terms", empty: "editor-empty", preview: "editor-preview", status: "editor-status", side: "editor-side",
});
const TERM = "editor-term-";

/** The id of the terminal block of the editor with the key `key`. */
export const termId = (key) => TERM + key;

const isTerm = (node) => typeof node?.id === "string" && node.id.startsWith(TERM);

function find(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

/** The fixed nodes that the controller acts on, or null without the original nodes. Older layouts have no preview. */
export function editorNodes(root) {
  const column = find(root, NODES.column);
  const terms = find(column, NODES.terms);
  const side = find(root, NODES.side);
  if (!terms || terms.type !== "stack" || !find(terms, NODES.empty) || !side) return null;
  const preview = terms.children.some((child) => child.id === NODES.preview && child.content?.mod === "nvim-editor"
    && child.content.props?.role === "preview");
  return { column, terms, side, preview };
}

/** The id of the child that the stack shows. */
export const shownChild = (terms) =>
  (terms.children.some((child) => child.id === terms.active) ? terms.active : terms.children[0]?.id) ?? null;

/** The terminal blocks in the stack: a Map from the key to the address. */
export function placedTerminals(terms) {
  return new Map(terms.children.filter(isTerm).map((child) => [child.id.slice(TERM.length), child.content?.terminal ?? null]));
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
 * Select the preview or source only when the block holds this space's live terminal.
 * Otherwise select the empty view. No command if the right child already shows.
 */
export function selectCommands(nodes, editors, shown, options) {
  const address = editors.get(shown);
  const child = address && placedTerminals(nodes.terms).get(shown) === address
    ? stackChild(nodes, editors, shown, options) : NODES.empty;
  return shownChild(nodes.terms) === child ? [] : [["layout.select", { stack: NODES.terms, child }]];
}

/** The command that shows or hides `node`, or an empty list when it is so already. */
export function visibleCommands(node, visible) {
  if (!node.hidden === visible) return [];
  return [[visible ? "layout.show" : "layout.hide", { id: node.id }]];
}
