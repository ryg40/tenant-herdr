// editor-tree.js: pure state, context, click decision and state-file helpers for rail-files when
// the per-space editor tree feature is on. No import of "herdr" or "gpui-kit",
// so Node tests load this file directly.
import { featureOn } from "../_lib/editor/features.js";
import { OPEN_KEY, openRequest } from "../_lib/editor/open-request.js";
import { editorPaths, editorRoots } from "../_lib/editor/paths.js";
import { TREE_ROOT_KEY, clearTreeRoot, formatRootDisplay, treeRootFor } from "../_lib/editor/tree-root.js";

/** Key in the mod's localStorage holding per-space `{ folders, selected }`. */
export const STORAGE_KEY = "rail-files.spaces";

/**
 * POSIX `sh -c` listing script for `rail-files`.
 * Checks directory existence and read/search permissions up front, prints NUL-delimited
 * `kind\0name\0` pairs for up to 501 entries (skipping `.git`), and ends with `test -d "$1"`
 * so a short listing whose last glob matched (e.g. `..notes`) exits 0 rather than returning
 * the false status of `[ "$n" -gt 500 ] && break`.
 */
export const DIRECTORY_LIST_SCRIPT = 'd=${1%/}; test -d "$1" && test -r "$1" && test -x "$1" || exit 1; n=0; for p in "$d"/* "$d"/.[!.]* "$d"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';

const MAX_SPACES = 100;
const MAX_FOLDERS = 500;
const FALLBACK_ROOTS = editorRoots({ appHome: "/app", home: "/tmp" });

/** True when `value` is a clean relative POSIX path below a tree root. */
export function isValidRelativePath(value) {
  if (typeof value !== "string" || !value || value.includes("\0") || value.startsWith("/") || value.endsWith("/")) return false;
  return value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

/** Strips trailing slashes from a folder path, keeping `"/"` for root, or returns null when empty. */
export function normalizeRoot(root) {
  if (typeof root !== "string" || !root) return null;
  return root.replace(/\/+$/, "") || "/";
}

/** Joins `root` and relative `relPath` without producing a double slash for `"/"`. */
export function joinPath(root, relPath) {
  const base = normalizeRoot(root);
  if (!base || typeof relPath !== "string" || !relPath) return null;
  return base === "/" ? `/${relPath}` : `${base}/${relPath}`;
}

/** Relative path of absolute `absPath` inside absolute `root`, or null when outside or invalid. */
export function relativePath(absPath, root) {
  if (typeof absPath !== "string" || !absPath.startsWith("/") || absPath.includes("\0")) return null;
  if (typeof root !== "string" || !root.startsWith("/") || root.includes("\0")) return null;
  const base = normalizeRoot(root);
  const target = normalizeRoot(absPath);
  if (!base || !target || target === base) return null;
  let rel;
  if (base === "/") rel = target.slice(1);
  else if (target.startsWith(`${base}/`)) rel = target.slice(base.length + 1);
  else return null;
  return isValidRelativePath(rel) ? rel : null;
}

/** Ancestor folder relative paths of `relPath`, outermost first (`"a/b/c.js"` -> `["a", "a/b"]`). */
export function ancestorFolders(relPath) {
  if (!isValidRelativePath(relPath)) return [];
  const parts = relPath.split("/");
  const out = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/** Absolute path of the editor's current buffer (`current: true`) from a parsed state file, or null. */
export function currentEditorFile(state) {
  if (!Array.isArray(state?.buffers)) return null;
  const buf = state.buffers.find((b) => b?.current === true && typeof b.path === "string" && b.path.startsWith("/") && !b.path.includes("\0"));
  return buf ? buf.path : null;
}

function stateDirOf(statePath) {
  if (typeof statePath !== "string") return null;
  const cut = statePath.lastIndexOf("/");
  return cut > 0 ? statePath.slice(0, cut) : cut === 0 ? "/" : null;
}

function basenameOf(path) {
  const clean = String(path).replace(/\/+$/, "");
  const cut = clean.lastIndexOf("/");
  return cut >= 0 ? clean.slice(cut + 1) : clean;
}

/** True when a `watchFolder` batch in `state/` can affect `statePath` (symlink-safe). */
export function isStateChange(changed, stateDir, statePath) {
  if (!Array.isArray(changed) || !changed.length || !statePath) return false;
  const file = basenameOf(statePath);
  const dir = stateDir ? basenameOf(stateDir) : null;
  return changed.some((p) => {
    if (typeof p !== "string" || !p) return false;
    if (p === stateDir || p === statePath) return true;
    if (dir && p.replace(/\/+$/, "").endsWith(`/${dir}`)) return true;
    const name = basenameOf(p);
    return name === file || name.startsWith(`${file}.`);
  });
}

/**
 * Resolves the tree context:
 * - `"space"` mode when `enabled` and `tree` are on for a local space with a non-null space key:
 *   root is the chosen custom root from `editor.tree-root` when valid, else the space folder
 *   (or the editor start folder when the space has none).
 * - `"pane"` mode otherwise (feature off, no active space, or remote space): exact shipped behavior.
 */
export function resolveContext({
  activeSpace = null,
  fallbackFolder = null,
  focused = null,
  panes = [],
  features = {},
  treeRoots = null,
  roots = FALLBACK_ROOTS,
}) {
  if (featureOn(features, "tree") && activeSpace && !activeSpace.machine) {
    const paths = editorPaths(roots, activeSpace.id);
    if (paths) {
      const spaceFolder = normalizeRoot(activeSpace.folder || fallbackFolder);
      const chosen = treeRootFor(treeRoots, paths.key);
      const cwd = chosen ?? spaceFolder;
      const isCustomRoot = Boolean(chosen && chosen !== spaceFolder);
      return {
        mode: "space",
        key: `space:${paths.key}:${cwd ?? ""}`,
        spaceId: activeSpace.id,
        spaceKey: paths.key,
        spaceFolder,
        customRoot: isCustomRoot ? chosen : null,
        isCustomRoot,
        cwd,
        on: null,
        statePath: paths.state,
        stateDir: stateDirOf(paths.state),
      };
    }
  }
  const pane = focused?.pane ? panes.find((p) => p.pane === focused.pane) : null;
  const on = focused?.pane === null
    ? (focused.terminal?.includes("/") ? focused.terminal.split("/")[0] : null)
    : activeSpace?.machine ?? null;
  const cwd = pane?.cwd || focused?.cwd || activeSpace?.folder || null;
  const spaceId = activeSpace?.id ?? null;
  return {
    mode: "pane",
    key: `pane:${JSON.stringify({ cwd: cwd ?? undefined, on, space: spaceId ?? undefined })}`,
    spaceId,
    spaceKey: null,
    spaceFolder: null,
    customRoot: null,
    isCustomRoot: false,
    cwd,
    on,
    statePath: null,
    stateDir: null,
  };
}

/**
 * Resolves the editor's current buffer against `treeRoot`.
 * Only returns `relFile` and `ancestors` when the current file sits strictly below `treeRoot`.
 */
export function followEditorFile(state, treeRoot) {
  const absFile = currentEditorFile(state);
  if (!absFile || !treeRoot) return { absFile: absFile ?? null, relFile: null, ancestors: [] };
  const relFile = relativePath(absFile, treeRoot);
  if (!relFile) return { absFile, relFile: null, ancestors: [] };
  return { absFile, relFile, ancestors: ancestorFolders(relFile) };
}

/**
 * Handles a root listing failure. When viewing a custom root in a local space, clears that
 * space's `editor.tree-root` entry so the tree falls back cleanly to the space folder without
 * looping, and returns a user-facing notice.
 */
export function fallbackFromRootError({ context = null, treeRoots = null, error = null, homeDir = null }) {
  if (context?.mode === "space" && context.spaceKey && context.isCustomRoot) {
    const shown = formatRootDisplay(context.customRoot || context.cwd, homeDir) || context.cwd || "Chosen folder";
    return {
      fallback: true,
      key: TREE_ROOT_KEY,
      nextRoots: clearTreeRoot(treeRoots, context.spaceKey),
      notice: `Folder unavailable (${shown}) — showing space folder`,
    };
  }
  return {
    fallback: false,
    error: String(error || "Cannot list this folder"),
  };
}

/**
 * Decides what a click on a file row does.
 * Refuses to build an open request when the feature is off, the space is remote (machine set or
 * spaceKey is null), a modifier key is held (keeps the read-only preview reachable), or the path
 * cannot form an absolute file path.
 */
export function decideFileClick({
  features = {},
  spaceId = null,
  spaceKey,
  machine = null,
  root = null,
  relPath = null,
  modifiers = null,
  now = Date.now(),
  random = Math.random,
  roots = FALLBACK_ROOTS,
}) {
  const previewModifier = Boolean(modifiers && (modifiers.shift || modifiers.alt || modifiers.control || modifiers.platform));
  if (previewModifier || !featureOn(features, "tree") || !featureOn(features, "column") || machine) {
    return { action: "preview", relPath };
  }
  const resolvedKey = spaceKey !== undefined ? spaceKey : (editorPaths(roots, spaceId)?.key ?? null);
  if (!resolvedKey || typeof spaceId !== "string" || !spaceId) {
    return { action: "preview", relPath };
  }
  const absPath = isValidRelativePath(relPath) ? joinPath(root, relPath) : null;
  if (!absPath || !absPath.startsWith("/") || absPath.includes("\0")) {
    return { action: "preview", relPath };
  }
  return {
    action: "open",
    key: OPEN_KEY,
    request: openRequest(now, { space: spaceId, path: absPath }, random),
    relPath,
  };
}

function sanitizeEntry(entry) {
  const seen = new Set();
  const folders = [];
  const raw = entry?.folders instanceof Set ? [...entry.folders] : Array.isArray(entry?.folders) ? entry.folders : [];
  for (const item of raw) {
    if (isValidRelativePath(item) && !seen.has(item)) {
      seen.add(item);
      folders.push(item);
      if (folders.length >= MAX_FOLDERS) break;
    }
  }
  const selected = isValidRelativePath(entry?.selected) ? entry.selected : null;
  return { folders, selected };
}

function readSpaceMap(storage) {
  const map = Object.create(null);
  if (!storage || typeof storage.getItem !== "function") return map;
  let raw;
  try { raw = storage.getItem(STORAGE_KEY); } catch { return map; }
  if (typeof raw !== "string" || !raw) return map;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return map; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return map;
  for (const [k, v] of Object.entries(parsed)) {
    if (!k || !v || typeof v !== "object" || Array.isArray(v)) continue;
    map[k] = sanitizeEntry(v);
  }
  return map;
}

/** Loads `{ folders, selected }` stored for `spaceKey` from `storage`. Never leaks another space. */
export function loadSpaceState(storage, spaceKey) {
  if (typeof spaceKey !== "string" || !spaceKey) return { folders: [], selected: null };
  const map = readSpaceMap(storage);
  if (!Object.hasOwn(map, spaceKey)) return { folders: [], selected: null };
  const { folders, selected } = map[spaceKey];
  return { folders: [...folders], selected };
}

/** Saves `{ folders, selected }` for `spaceKey` into `storage`, keeping all other spaces intact. */
export function saveSpaceState(storage, spaceKey, state) {
  if (!storage || typeof storage.setItem !== "function" || typeof spaceKey !== "string" || !spaceKey) return false;
  const map = readSpaceMap(storage);
  delete map[spaceKey];
  map[spaceKey] = sanitizeEntry(state);
  const keys = Object.keys(map);
  if (keys.length > MAX_SPACES) {
    for (const old of keys.slice(0, keys.length - MAX_SPACES)) delete map[old];
  }
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}
