// shell.js: pure state decisions for the terminal below the editor.
// No import of "herdr" or "gpui-kit", so Node tests load this file directly.
import { featureOn } from "./features.js";
import { placedShells } from "./layout-edit.js";

/**
 * Space keys whose previously live shell has ended (absent from `liveShells` while not starting).
 * Returns an empty list until the core terminal list is `ready`.
 */
export function endedShellKeys(seenShells, liveShells, starting, ready) {
  if (!ready) return [];
  const ended = [];
  for (const [key, address] of seenShells) {
    if (!liveShells.has(key) && !starting.has(key)) ended.push({ key, address });
  }
  return ended;
}

/**
 * Whether `editor-shell` should be visible for the active space right now.
 * Returns false on a layout without `editor-shell`/`editor-shells`, on a remote space (`!key`),
 * when the editor column is off/hidden, or when the space hid its terminal.
 */
export function isShellVisible({ features, nodes, key, hidden, shellHidden, shells }) {
  if (!nodes?.shell || !nodes?.shells) return false;
  if (!featureOn(features, "column") || !key) return false;
  if (hidden?.[key] || shellHidden?.[key]) return false;
  if (nodes.shellEmpty) return true;
  const addr = shells?.get(key)?.address;
  return Boolean(addr && placedShells(nodes.shells).get(key) === addr);
}

/**
 * Whether `sync.js` should auto-start a shell for the active space (first time it shows).
 */
export function shouldAutoStartShell({ ready, features, nodes, space, key, hidden, shellHidden, shells, starting, queued, failed }) {
  if (!ready || !features?.enabled || !featureOn(features, "column")) return false;
  if (!nodes?.shell || !nodes?.shells) return false;
  if (!space || !key || hidden?.[key] || nodes.column?.hidden) return false;
  if (shellHidden?.[key]) return false;
  if (shells?.has(key) || starting?.has(key) || queued?.has(key) || failed?.has(key)) return false;
  return true;
}

/**
 * Outcome of the `nvim-editor.terminal` toggle command for the current state:
 *   "off"        editor master switch is off
 *   "no-layout"  layout has no editor or no shell nodes (stay silently off when only shell nodes lack)
 *   "column-off" editor column switch is off in settings
 *   "remote"     active space is on another machine
 *   "hide"       hide the visible shell (without ending its process)
 *   "show"       show (and start if needed) the shell; `openColumn` true if editor column was hidden
 */
export function planShellToggle({ features, nodes, space, key, hidden, shellHidden }) {
  if (!features?.enabled) return { action: "off" };
  if (!nodes || !space) return { action: "no-layout", missingShell: false };
  if (!nodes.shell || !nodes.shells) return { action: "no-layout", missingShell: true };
  if (!featureOn(features, "column")) return { action: "column-off" };
  if (!key) return { action: "remote" };
  const columnHidden = Boolean(nodes.column.hidden || hidden?.[key]);
  const shellShown = !columnHidden && !nodes.shell.hidden && !shellHidden?.[key];
  if (shellShown) return { action: "hide" };
  return { action: "show", openColumn: columnHidden };
}

/**
 * The display shortcut for `nvim-editor.terminal` from `keys()` and `platform`.
 */
export function terminalShortcut(keyList, platform) {
  const match = Array.isArray(keyList)
    ? keyList.find((entry) => entry?.section === "global" && entry?.action === "nvim-editor.terminal" && typeof entry?.keys === "string" && entry.keys)
    : null;
  if (match) return match.keys;
  return platform === "macos" ? "cmd-shift-t" : "alt-shift-t";
}

/**
 * Plans single-shell placement for `editor-shells` (only the currently shown space's live shell).
 * Tracks `mountedShells` (Set of `"<layout>\n<address>"`) and `endedShells` (Map to timestamp)
 * so intentional unmounts when switching spaces never trigger the `endedMs` cooldown, while
 * unexpected native `remove_slot` removals on shell exit are suppressed until `endedMs` passes.
 */
export function planShellPlacement({
  layoutName, shellsNode, liveShells, spaceIds, shownKey, starting, mountedShells, endedShells, nowMs, endedMs,
}) {
  const placed = placedShells(shellsNode);
  const wanted = new Map();
  const mountSlots = [];
  const unmountSlots = [];
  const shown = shownKey ? liveShells.get(shownKey) : null;
  if (shownKey && shown && spaceIds.has(shown.space)) {
    const { address } = shown;
    const slot = `${layoutName}\n${address}`;
    if (placed.get(shownKey) === address) {
      mountedShells.add(slot);
      endedShells.delete(slot);
      wanted.set(shownKey, address);
    } else if (mountedShells.has(slot)) {
      mountedShells.delete(slot);
      endedShells.set(slot, nowMs);
    } else if (!starting.has(shownKey) && (!endedShells.has(slot) || nowMs - endedShells.get(slot) >= endedMs)) {
      wanted.set(shownKey, address);
      mountSlots.push(slot);
    }
  }
  for (const [key, address] of placed) {
    if (address && wanted.get(key) !== address) {
      unmountSlots.push(`${layoutName}\n${address}`);
    }
  }
  return { wanted, mountSlots, unmountSlots };
}

/** Commits mounted/unmounted shell slot state after `layout.set` succeeds. */
export function commitShellPlacement({ mountedShells, endedShells, mountSlots, unmountSlots }) {
  for (const slot of unmountSlots) {
    mountedShells.delete(slot);
    endedShells.delete(slot);
  }
  for (const slot of mountSlots) {
    mountedShells.add(slot);
    endedShells.delete(slot);
  }
}
