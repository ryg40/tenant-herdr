// tree-root.js: pure helpers for the per-space rail tree root (`editor.tree-root`),
// editor path breadcrumbs with narrow `…` collapsing, in-memory file navigation history,
// and revealing/unfolding the right-rail Files block. No import of "herdr" or "gpui-kit",
// so mods and Node tests load this file directly.
import { foldCommands, isFolded, railBlock, railFilesHead } from "../fold.js";
import { RAIL, railPath } from "../rail-panels.js";
import { isRailCollapsed, restoreOpenPlan } from "../rail-resize.js";

/** Shared key holding `{ <space key>: "<absolute folder>" }`. */
export const TREE_ROOT_KEY = "editor.tree-root";

/** Shared key holding `{ space: <space key>, seq: <positive integer> }` for explicit tree reveals. */
export const TREE_REVEAL_KEY = "editor.tree-reveal";

/** Maximum entries kept in memory per space for Back/Forward file navigation. */
export const MAX_HISTORY = 50;

const TREE_ENTRY = RAIL.find((entry) => entry.id === "tree")
  ?? { id: "tree", mods: ["files", "rail-files"], label: "Files" };

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidKey(key) {
  return typeof key === "string" && key.length > 0 && !UNSAFE_KEYS.has(key);
}

/**
 * Validates and normalizes an absolute POSIX folder path.
 * Rejects non-strings, relative paths, NUL/CR/LF bytes, and `.` or `..` segments.
 * Collapses repeated slashes and strips trailing slashes while keeping `"/"`.
 */
export function normalizeFolderPath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || /[\0\r\n]/.test(value)) return null;
  const stripped = value.replace(/\/+$/, "") || "/";
  if (stripped === "/") return "/";
  const parts = [];
  for (const part of stripped.slice(1).split("/")) {
    if (!part) continue;
    if (part === "." || part === "..") return null;
    parts.push(part);
  }
  return parts.length ? `/${parts.join("/")}` : "/";
}

/** Parent folder of an absolute path, clamped at `"/"`, or null for an invalid path. */
export function parentFolder(path) {
  const norm = normalizeFolderPath(path);
  if (!norm) return null;
  if (norm === "/") return "/";
  const cut = norm.lastIndexOf("/");
  return cut > 0 ? norm.slice(0, cut) : "/";
}

/** Sanitizes the raw shared value of `editor.tree-root` into a plain `{ [spaceKey]: absPath }` map. */
export function readTreeRootMap(raw) {
  const map = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidKey(k)) continue;
    const norm = normalizeFolderPath(v);
    if (norm) map[k] = norm;
  }
  return map;
}

/** Chosen custom tree root for `spaceKey`, or null when unset or invalid. */
export function treeRootFor(raw, spaceKey) {
  if (!isValidKey(spaceKey) || !raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!Object.hasOwn(raw, spaceKey)) return null;
  return normalizeFolderPath(raw[spaceKey]);
}

/**
 * Produces the next `editor.tree-root` shared map after setting `spaceKey` to `folder`.
 * Returns null when `spaceKey` or `folder` is invalid.
 * When `spaceFolder` is given and matches `folder`, clears `spaceKey` so the space returns
 * cleanly to its default folder without keeping a redundant custom entry.
 */
export function setTreeRoot(raw, spaceKey, folder, { spaceFolder = null } = {}) {
  if (!isValidKey(spaceKey)) return null;
  const norm = normalizeFolderPath(folder);
  if (!norm) return null;
  const next = readTreeRootMap(raw);
  const base = spaceFolder ? normalizeFolderPath(spaceFolder) : null;
  if (base && norm === base) {
    delete next[spaceKey];
  } else {
    next[spaceKey] = norm;
  }
  return next;
}

/** Produces the next `editor.tree-root` shared map with `spaceKey` removed. */
export function clearTreeRoot(raw, spaceKey) {
  const next = readTreeRootMap(raw);
  if (isValidKey(spaceKey)) delete next[spaceKey];
  return next;
}

/** Validates a raw `editor.tree-reveal` shared value into `{ space, seq }`, or null. */
export function readTreeReveal(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!isValidKey(raw.space)) return null;
  if (!Number.isSafeInteger(raw.seq) || raw.seq < 1) return null;
  return { space: raw.space, seq: raw.seq };
}

/** Builds the next `editor.tree-reveal` event for `spaceKey`, incrementing `seq`. */
export function nextTreeReveal(prev, spaceKey) {
  if (!isValidKey(spaceKey)) return null;
  const current = readTreeReveal(prev);
  const seq = current && current.seq < Number.MAX_SAFE_INTEGER ? current.seq + 1 : 1;
  return { space: spaceKey, seq };
}

/**
 * Checks whether a raw `editor.tree-reveal` value represents a new reveal targeting the active
 * local space context. Always returns the latest opaque `seen` token to remember for the next
 * render so non-matching events cannot linger and close a future preview after switching spaces.
 */
export function matchTreeReveal(raw, lastSeen, context) {
  const event = readTreeReveal(raw);
  const seen = event ? `${event.space}:${event.seq}` : null;
  if (!event || seen === lastSeen) {
    return { seen, closePreview: false };
  }
  const matchesLocalSpace = Boolean(
    context
    && context.mode === "space"
    && !context.on
    && isValidKey(context.spaceKey)
    && context.spaceKey === event.space,
  );
  return { seen, closePreview: matchesLocalSpace };
}

/** Formats an absolute folder path for display, replacing `homeDir` prefix with `~`. */
export function formatRootDisplay(folderPath, homeDir = null) {
  const norm = normalizeFolderPath(folderPath);
  if (!norm) return "";
  const normHome = normalizeFolderPath(homeDir);
  if (normHome && normHome !== "/") {
    if (norm === normHome) return "~";
    if (norm.startsWith(`${normHome}/`)) return `~${norm.slice(normHome.length)}`;
  }
  return norm;
}

/**
 * Clickable folder segments for an absolute folder path, outermost first.
 * Shows the home folder as `~` when the path is at or inside `homeDir`.
 */
export function folderParts(folderPath, homeDir = null) {
  const norm = normalizeFolderPath(folderPath);
  if (!norm) return [];
  const normHome = normalizeFolderPath(homeDir);
  if (normHome && normHome !== "/" && (norm === normHome || norm.startsWith(`${normHome}/`))) {
    const out = [{ label: "~", path: normHome }];
    if (norm.length > normHome.length) {
      let cur = normHome;
      for (const part of norm.slice(normHome.length + 1).split("/")) {
        cur = `${cur}/${part}`;
        out.push({ label: part, path: cur });
      }
    }
    return out;
  }
  const out = [{ label: "/", path: "/" }];
  if (norm !== "/") {
    let cur = "";
    for (const part of norm.slice(1).split("/")) {
      cur = `${cur}/${part}`;
      out.push({ label: part, path: cur });
    }
  }
  return out;
}

/**
 * Splits an absolute file path into clickable ancestor folder segments and the file basename.
 * Returns `{ folders: [], file: "" }` for invalid paths or `"/"`.
 */
export function breadcrumbParts(filePath, homeDir = null) {
  const norm = normalizeFolderPath(filePath);
  if (!norm || norm === "/") return { folders: [], file: "" };
  const cut = norm.lastIndexOf("/");
  const dir = cut > 0 ? norm.slice(0, cut) : "/";
  const file = norm.slice(cut + 1);
  return { folders: folderParts(dir, homeDir), file };
}

/**
 * Collapses middle folder segments into `hidden` (for the `…` menu) when the path line exceeds
 * `availWidthPx`, keeping the first segment (`~` or `/`) and as many trailing parent folders
 * (closest to the file) as fit.
 */
export function collapseBreadcrumbs(folders, file, availWidthPx, options = {}) {
  const list = Array.isArray(folders) ? folders : [];
  if (list.length <= 2 || typeof availWidthPx !== "number" || !Number.isFinite(availWidthPx) || availWidthPx <= 0) {
    return { leading: [...list], hidden: [], trailing: [] };
  }
  const charWidth = options.charWidth ?? 6.8;
  const buttonPad = options.buttonPad ?? 12;
  const minButton = options.minButton ?? 20;
  const sepWidth = options.sepWidth ?? 15;
  const ellipsisWidth = options.ellipsisWidth ?? 24;
  const fileMaxWidth = options.fileMaxWidth ?? 170;

  const segWidth = (seg) => Math.max(minButton, Math.ceil(String(seg.label ?? "").length * charWidth + buttonPad));
  const fileWidth = file ? Math.min(fileMaxWidth, Math.ceil(String(file).length * charWidth + 8)) : 0;
  const tailFileCost = fileWidth > 0 ? sepWidth + fileWidth : 0;

  const fullWidth = list.reduce((sum, seg, i) => sum + (i > 0 ? sepWidth : 0) + segWidth(seg), 0) + tailFileCost;
  if (fullWidth <= availWidthPx) {
    return { leading: [...list], hidden: [], trailing: [] };
  }

  const first = list[0];
  let tailStart = list.length - 1;
  let used = segWidth(first) + sepWidth + ellipsisWidth + sepWidth + segWidth(list[tailStart]) + tailFileCost;
  while (tailStart > 2) {
    const extra = sepWidth + segWidth(list[tailStart - 1]);
    if (used + extra > availWidthPx) break;
    used += extra;
    tailStart -= 1;
  }

  return {
    leading: [first],
    hidden: list.slice(1, tailStart),
    trailing: list.slice(tailStart),
  };
}

// ---- Per-space in-memory file navigation history ----------------------------

/** Empty history record for one space. */
export function emptyHistory() {
  return { entries: [], index: -1, pending: null };
}

function normalizePending(raw, entriesLength) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const target = normalizeFolderPath(raw.target);
  if (!target || target === "/") return null;
  if (!Number.isInteger(raw.prevIndex) || raw.prevIndex < -1 || raw.prevIndex >= entriesLength) return null;
  if (!Number.isInteger(raw.nextIndex) || raw.nextIndex < 0 || raw.nextIndex >= entriesLength) return null;
  return { target, prevIndex: raw.prevIndex, nextIndex: raw.nextIndex };
}

function normalizeHistory(history) {
  if (!history || !Array.isArray(history.entries)) return emptyHistory();
  const entries = history.entries;
  const index = Number.isInteger(history.index) && history.index >= -1 && history.index < entries.length
    ? history.index
    : entries.length - 1;
  const pending = normalizePending(history.pending, entries.length);
  return { entries, index, pending };
}

/**
 * Records a visit to `filePath`.
 * Ignores invalid paths, deduplicates consecutive visits to the current entry (including the
 * target of an in-flight Back/Forward step), bases any superseding visit during an in-flight
 * step on the last confirmed index (`pending.prevIndex`), truncates any forward stack on new
 * navigation, and caps the history at `maxEntries` (default 50).
 */
export function recordVisit(history, filePath, maxEntries = MAX_HISTORY) {
  const h = normalizeHistory(history);
  const norm = normalizeFolderPath(filePath);
  if (!norm || norm === "/") return h;
  if (h.pending) {
    if (norm === h.pending.target && h.index === h.pending.nextIndex && h.entries[h.index] === norm) {
      return { entries: h.entries, index: h.index, pending: null };
    }
    if (h.pending.prevIndex >= 0 && h.entries[h.pending.prevIndex] === norm) {
      return h;
    }
    const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_HISTORY;
    const base = h.pending.prevIndex >= 0 ? h.entries.slice(0, h.pending.prevIndex + 1) : [];
    const next = [...base, norm];
    const entries = next.length > limit ? next.slice(next.length - limit) : next;
    return { entries, index: entries.length - 1, pending: null };
  }
  if (h.index >= 0 && h.entries[h.index] === norm) {
    return h;
  }
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_HISTORY;
  const base = h.index >= 0 ? h.entries.slice(0, h.index + 1) : [];
  const next = [...base, norm];
  const entries = next.length > limit ? next.slice(next.length - limit) : next;
  return { entries, index: entries.length - 1, pending: null };
}

/**
 * Begins stepping `delta` (-1 for Back, +1 for Forward) in `history`.
 * Optimistically advances `index` and records `{ target, prevIndex, nextIndex }` in `pending`
 * so the resulting Neovim state update confirms the target without duplicating, while a
 * superseding visit before confirmation slices from the last confirmed `prevIndex`.
 * Returns null when out of bounds.
 */
export function beginHistoryStep(history, delta) {
  const h = normalizeHistory(history);
  if (!Number.isInteger(delta) || delta === 0 || h.index < 0) return null;
  const nextIndex = h.index + delta;
  if (nextIndex < 0 || nextIndex >= h.entries.length) return null;
  const target = h.entries[nextIndex];
  const prevIndex = h.pending ? h.pending.prevIndex : h.index;
  const pending = { target, prevIndex, nextIndex };
  return {
    target,
    prevIndex,
    nextIndex,
    entriesRef: h.entries,
    next: { entries: h.entries, index: nextIndex, pending },
  };
}

function samePendingStep(h, step) {
  return Boolean(
    step
    && h.entries === step.entriesRef
    && h.pending
    && h.pending.target === step.target
    && h.pending.prevIndex === step.prevIndex
    && h.pending.nextIndex === step.nextIndex
    && h.index === step.nextIndex,
  );
}

/** Clears the pending mark once a Back/Forward RPC completes successfully. */
export function finishHistoryStep(history, step) {
  const h = normalizeHistory(history);
  if (!samePendingStep(h, step)) return h;
  return { entries: h.entries, index: h.index, pending: null };
}

/**
 * Reverts an optimistic Back/Forward step if the RPC failed before Neovim switched to `step.target`.
 * Leaves `history` untouched if another visit or state change already superseded the pending step.
 */
export function rollbackHistoryStep(history, step) {
  const h = normalizeHistory(history);
  if (!samePendingStep(h, step)) return h;
  return { entries: h.entries, index: step.prevIndex, pending: null };
}

/** Read-only navigation capability summary for views. */
export function historyState(history) {
  const h = normalizeHistory(history);
  const canBack = h.index > 0;
  const canForward = h.index >= 0 && h.index < h.entries.length - 1;
  return {
    canBack,
    canForward,
    backPath: canBack ? h.entries[h.index - 1] : null,
    forwardPath: canForward ? h.entries[h.index + 1] : null,
    index: h.index,
    length: h.entries.length,
  };
}

// ---- Revealing and unfolding the right-rail Files block ---------------------

/**
 * Plans layout commands and shared updates to ensure the right rail and its `Files` (`tree`)
 * block are visible, expanded (if collapsed to the strip), and unfolded (if folded to its header).
 * Leaves an already-open rail's width untouched.
 */
export function revealTreeCommands(root, { railResize = null, layoutName = null, folds = null, railId = "right" } = {}) {
  const path = railPath(root, TREE_ENTRY, railId);
  if (!path) return { commands: [], railResizeSaved: null, foldsSaved: null };

  const commands = [];
  const seen = new Set();
  const pushUnique = (cmd) => {
    const sig = `${cmd[0]}:${JSON.stringify(cmd[1])}`;
    if (!seen.has(sig)) {
      seen.add(sig);
      commands.push(cmd);
    }
  };

  let railResizeSaved = null;
  if (isRailCollapsed(root, railId)) {
    const restore = restoreOpenPlan(root, railResize, layoutName, railId);
    if (restore) {
      for (const cmd of restore.commands) pushUnique(cmd);
      railResizeSaved = restore.saved;
    }
  }

  path.forEach((node, i) => {
    if (node.hidden) pushUnique(["layout.show", { id: node.id }]);
    if (node.type === "stack" && i < path.length - 1) {
      const active = node.active ?? node.children?.[0]?.id;
      if (active !== path[i + 1].id) {
        pushUnique(["layout.select", { stack: node.id, child: path[i + 1].id }]);
      }
    }
  });

  let foldsSaved = null;
  const block = path.at(-1);
  const mod = block?.content?.mod;
  const head = mod === "rail-files" ? railFilesHead(block.content?.props?.bare, block.min) : 42;
  if (block && typeof mod === "string" && isFolded(block, head)) {
    const unfold = railBlock(root, mod, railId)?.id === block.id
      ? foldCommands(root, mod, head, folds)
      : null;
    if (unfold) {
      for (const cmd of unfold.commands) pushUnique(cmd);
      foldsSaved = unfold.saved;
    }
  }

  return { commands, railResizeSaved, foldsSaved };
}
