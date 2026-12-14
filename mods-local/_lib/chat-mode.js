// Shared pure helpers for toggling chat mode on an agent terminal pane in place.
// Used by pane-local (pane header toggle), chat-pane (Mix 1 folded-history view + Terminal flip),
// and flat-tabs (clean tab labels while zoomed + `flat-tabs.toggle-chat` keybinding/command).
// No import from "gpui-kit", "gpui-base", or "herdr", so Node can test and probe it directly.
import { isLiveTerminal, liveTerminalKind } from "./chat-target.js";
import { coordinatorOf } from "./coordinator.js";

export const CHAT_MODE_PAIRS = "chat-pane.mode-pairs";
export const CHAT_MODE_META = "chat-pane.mode-meta";
export const CHAT_MODE_STATE = "chat-pane.mode-state";

export function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/**
 * Keep only valid chat-mode pair records whose chat pane still exists as a `chat-pane` mod pane.
 * - Default (`keepOrphaned: false`): keeps only live pairs where both `chatPane` and `termPane`
 *   still exist in the same tab and `termPane.terminal === entry.terminal`.
 * - With `keepOrphaned: true`: also retains entries whose `chatPane` is still open in its tab
 *   after `termPane` disappeared (for example, the paired terminal exited or was parked), tagged
 *   with `orphaned: true`. Damaged, stale, cross-tab, wrong-mod, or reused-pane entries are dropped.
 * Keyed by `chatPane` id.
 */
export function pruneModePairs(rawPairs, paneList = [], { keepOrphaned = false } = {}) {
  const src = asRecord(rawPairs);
  const panes = Array.isArray(paneList) ? paneList : [];
  const byId = new Map();
  for (const p of panes) {
    if (p && typeof p.pane === "string") byId.set(p.pane, p);
  }
  const out = {};
  for (const [chatId, entry] of Object.entries(src)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const cId = typeof entry.chatPane === "string" && entry.chatPane ? entry.chatPane : chatId;
    const tId = typeof entry.termPane === "string" && entry.termPane ? entry.termPane : null;
    const term = typeof entry.terminal === "string" && entry.terminal ? entry.terminal : null;
    if (!cId || !tId || !term) continue;
    const cPane = byId.get(cId);
    if (!cPane || cPane.terminal !== null || cPane.mod !== "chat-pane") continue;
    if (typeof entry.tab === "string" && entry.tab && cPane.tab !== entry.tab) continue;

    const tPane = byId.get(tId);
    const wasZoomed = Boolean(entry.wasZoomed);
    if (tPane) {
      if (tPane.terminal !== term || cPane.tab !== tPane.tab) continue;
      out[cId] = { chatPane: cId, termPane: tId, terminal: term, tab: cPane.tab, wasZoomed };
    } else if (keepOrphaned) {
      out[cId] = { chatPane: cId, termPane: tId, terminal: term, tab: cPane.tab, wasZoomed, orphaned: true };
    }
  }
  return out;
}

/** Find an existing live chat-mode pair for a terminal pane id, or null. */
export function pairForTerminalPane(rawPairs, termPaneId, paneList = []) {
  if (typeof termPaneId !== "string" || !termPaneId) return null;
  const pairs = pruneModePairs(rawPairs, paneList);
  for (const entry of Object.values(pairs)) {
    if (entry.termPane === termPaneId) return entry;
  }
  return null;
}

/** Find the live chat-mode pair for a chat-pane id, or null. */
export function pairForChatPane(rawPairs, chatPaneId, paneList = []) {
  if (typeof chatPaneId !== "string" || !chatPaneId) return null;
  const pairs = pruneModePairs(rawPairs, paneList);
  return pairs[chatPaneId] ?? null;
}

/**
 * Find the chat-mode entry (live pair or orphaned after its paired terminal exited) for a
 * `chat-pane` id, or null for non-chat-mode panes (Desktop Chat, draft launch, Boxes/Classic).
 */
export function modeEntryForChatPane(rawPairs, chatPaneId, paneList = []) {
  if (typeof chatPaneId !== "string" || !chatPaneId) return null;
  const entries = pruneModePairs(rawPairs, paneList, { keepOrphaned: true });
  return entries[chatPaneId] ?? null;
}

/**
 * Find a chat-mode entry (live or orphaned) by its original terminal pane id or terminal address.
 */
export function modeEntryForTerminal(rawPairs, { termPaneId = null, terminal = null } = {}, paneList = []) {
  const entries = pruneModePairs(rawPairs, paneList, { keepOrphaned: true });
  if (typeof termPaneId === "string" && termPaneId) {
    for (const entry of Object.values(entries)) {
      if (entry.termPane === termPaneId) return entry;
    }
  }
  if (typeof terminal === "string" && terminal) {
    for (const entry of Object.values(entries)) {
      if (entry.terminal === terminal) return entry;
    }
  }
  return null;
}

/**
 * Prune a terminal-keyed map (such as `CHAT_MODE_META` or `CHAT_MODE_STATE`) to entries whose
 * terminal is still live (or named in `keepKeys`). Leaves the map untouched if `terminalList` is
 * not an array or is empty (for example during a brief reconnect).
 */
export function pruneByLiveTerminals(rawMap, terminalList = null, keepKeys = []) {
  const src = asRecord(rawMap);
  if (!Array.isArray(terminalList) || terminalList.length === 0) return { ...src };
  const live = new Set();
  for (const t of terminalList) {
    if (t && typeof t.address === "string" && isLiveTerminal(t)) live.add(t.address);
  }
  for (const k of keepKeys) {
    if (typeof k === "string" && k) live.add(k);
  }
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    if (live.has(k)) out[k] = v;
  }
  return out;
}

/** True when `tabId` is currently zoomed on a registered chat-mode chat-pane (so the tab bar hides "Z"). */
export function isChatModeZoomedTab(tabId, rawPairs, paneList = []) {
  if (typeof tabId !== "string" || !tabId) return false;
  const panes = Array.isArray(paneList) ? paneList : [];
  const zoomed = panes.find((p) => p && p.tab === tabId && p.zoomed);
  if (!zoomed || zoomed.terminal !== null || zoomed.mod !== "chat-pane") return false;
  return Boolean(modeEntryForChatPane(rawPairs, zoomed.pane, panes));
}

/** Check whether a terminal pane runs a live supported chat agent (Claude Code, Pi, or agy). */
export function canEnterChatMode(pane, terminalList = []) {
  if (!pane || typeof pane.pane !== "string" || !pane.terminal) {
    return { ok: false, reason: "Pane is not a terminal." };
  }
  const terms = Array.isArray(terminalList) ? terminalList : [];
  const terminal = terms.find((t) => t && t.address === pane.terminal) ?? null;
  if (!terminal || !isLiveTerminal(terminal)) {
    return { ok: false, reason: "Terminal is not live." };
  }
  const kind = liveTerminalKind(terminal, { allowAgy: true });
  if (!kind) {
    return { ok: false, reason: "Terminal is not running a supported chat agent." };
  }
  return {
    ok: true,
    kind,
    pane: pane.pane,
    tab: pane.tab,
    terminal: pane.terminal,
    terminalObj: terminal,
  };
}

/**
 * Plan entering chat mode for a terminal pane:
 * - focus the already-paired chat-pane if it is already zoomed (never toggle zoom off);
 * - zoom the already-paired chat-pane if one exists unzoomed in the tab;
 * - otherwise split a new chat-pane mod off this terminal pane and zoom it, recording whether
 *   the terminal pane was zoomed before the flip so flip-back restores the tab state.
 */
export function enterChatModePlan({ termPane, panes = [], pairs = null } = {}) {
  if (!termPane || typeof termPane.pane !== "string" || !termPane.terminal) {
    return { kind: "none", reason: "No terminal pane to switch to chat mode." };
  }
  const paneList = Array.isArray(panes) ? panes : [];
  const existing = pairForTerminalPane(pairs, termPane.pane, paneList);
  if (existing) {
    const existingPane = paneList.find((p) => p && p.pane === existing.chatPane) ?? null;
    if (existingPane?.zoomed) {
      return {
        kind: "focus",
        chatPane: existing.chatPane,
        termPane: existing.termPane,
        terminal: existing.terminal,
        wasZoomed: Boolean(existing.wasZoomed),
      };
    }
    return {
      kind: "zoom",
      chatPane: existing.chatPane,
      termPane: existing.termPane,
      terminal: existing.terminal,
      wasZoomed: Boolean(existing.wasZoomed || termPane.zoomed),
    };
  }
  const wasZoomed = Boolean(termPane.zoomed);
  return {
    kind: "split",
    pane: termPane.pane,
    tab: termPane.tab,
    terminal: termPane.terminal,
    wasZoomed,
    props: {
      terminal: termPane.terminal,
      chatMode: true,
      termPane: termPane.pane,
      wasZoomed,
    },
  };
}

/**
 * Commands to flip from a chat-mode chat-pane back to its live terminal in the same place,
 * restoring the tab's pre-flip pane count and zoom state (`wasZoomed`).
 * Never closes a lone pane (which would close the whole tab) and never closes a terminal pane.
 */
export function exitChatModeCommands({
  chatPaneId = null,
  termPaneId = null,
  terminal = null,
  wasZoomed = false,
  panes = [],
  terminals = null,
} = {}) {
  const list = Array.isArray(panes) ? panes : [];
  const chatPane = typeof chatPaneId === "string" && chatPaneId
    ? list.find((p) => p && p.pane === chatPaneId && p.terminal === null && p.mod === "chat-pane") ?? null
    : null;

  const expectedTerm = typeof terminal === "string" && terminal.trim() ? terminal.trim() : null;
  const byTermPaneId = typeof termPaneId === "string" && termPaneId
    ? list.find((p) => p && p.pane === termPaneId && Boolean(p.terminal) && (!expectedTerm || p.terminal === expectedTerm)) ?? null
    : null;
  const termPane = byTermPaneId
    ?? (expectedTerm
      ? list.find((p) => p && p.terminal === expectedTerm && (!chatPane || p.tab === chatPane.tab))
        ?? list.find((p) => p && p.terminal === expectedTerm)
      : null);

  const termLive = !expectedTerm
    ? false
    : Array.isArray(terminals)
      ? terminals.some((t) => t && t.address === expectedTerm && isLiveTerminal(t))
      : true;

  if (chatPane) {
    const tabPanes = list.filter((p) => p && p.tab === chatPane.tab);
    if (tabPanes.length >= 2) {
      const remaining = tabPanes.length - 1;
      const otherZoomed = tabPanes.find((p) => p.pane !== chatPane.pane && p.zoomed) ?? null;
      const cmds = [];
      // Core's remove_pane only clears zoom if the closed pane was the zoomed one; unzoom before
      // closing if removing chatPane leaves a single pane so the lone pane is not left marked zoomed.
      if (otherZoomed && remaining === 1) {
        cmds.push(["pane.zoom", { pane: otherZoomed.pane }]);
      }
      cmds.push(["pane.close", { pane: chatPane.pane }]);
      if (termPane && termPane.pane) {
        cmds.push(["pane.focus", { pane: termPane.pane }]);
        if (termPane.tab === chatPane.tab && remaining >= 2) {
          // After pane.close + pane.focus(termPane), the tab is zoomed iff another pane was zoomed.
          const currentlyZoomed = Boolean(otherZoomed);
          const wantZoomed = Boolean(wasZoomed);
          if (wantZoomed !== currentlyZoomed) {
            cmds.push(["pane.zoom", { pane: termPane.pane }]);
          }
        }
      } else if (expectedTerm && termLive) {
        cmds.push(["terminal.peek", { terminal: expectedTerm }]);
      }
      return cmds;
    }
  }

  if (termPane && termPane.pane) {
    const zoomed = list.find((p) => p && p.tab === termPane.tab && p.zoomed) ?? null;
    if (zoomed && zoomed.pane && zoomed.pane !== termPane.pane) {
      if (wasZoomed) {
        return [["pane.focus", { pane: termPane.pane }]];
      }
      return [
        ["pane.zoom", { pane: zoomed.pane }],
        ["pane.focus", { pane: termPane.pane }],
      ];
    }
    return [["pane.focus", { pane: termPane.pane }]];
  }

  if (expectedTerm && termLive) {
    return [["terminal.peek", { terminal: expectedTerm }]];
  }
  return [];
}

/**
 * Resolve what a global `flat-tabs.toggle-chat` command should flip:
 * 1. If the active tab is currently zoomed on a registered chat-mode pane, exit back to its terminal.
 * 2. If the active tab is zoomed on a non-chat-mode `chat-pane` (Desktop Chat), leave it alone.
 * 3. If the focused pane is a registered (unzoomed) chat-mode pane, exit back to its terminal.
 * 4. Otherwise enter chat mode on the focused supported agent pane in the active tab.
 * 5. Else enter chat mode on the first supported agent pane in the active tab.
 * 6. Else enter chat mode on the active space's set coordinator pane (if it runs a supported agent).
 */
export function toggleChatTarget({
  spaces = [],
  panes = [],
  terminals = [],
  focused = null,
  pairs = null,
} = {}) {
  const spaceList = Array.isArray(spaces) ? spaces : [];
  const paneList = Array.isArray(panes) ? panes : [];
  const termList = Array.isArray(terminals) ? terminals : [];

  const activeSpace = (focused?.space ? spaceList.find((s) => s && s.id === focused.space) : null)
    ?? spaceList.find((s) => s && s.active)
    ?? null;
  if (!activeSpace) return { action: "none", reason: "No active space." };

  const activeTab = (focused?.tab ? (activeSpace.tabs ?? []).find((t) => t && t.id === focused.tab) : null)
    ?? (activeSpace.tabs ?? []).find((t) => t && t.active)
    ?? null;

  if (activeTab) {
    const tabPanes = paneList.filter((p) => p && p.tab === activeTab.id);
    const zoomedChat = tabPanes.find((p) => p.zoomed && p.terminal === null && p.mod === "chat-pane") ?? null;
    if (zoomedChat) {
      const entry = modeEntryForChatPane(pairs, zoomedChat.pane, paneList);
      if (entry) {
        return {
          action: "exit",
          chatPaneId: zoomedChat.pane,
          termPaneId: entry.orphaned ? null : entry.termPane,
          terminal: entry.terminal,
          wasZoomed: Boolean(entry.wasZoomed),
        };
      }
      return { action: "none", reason: "This tab already shows a Desktop Chat pane." };
    }

    const focusedPane = (focused?.pane ? tabPanes.find((p) => p.pane === focused.pane) : null)
      ?? tabPanes.find((p) => p.focused)
      ?? null;
    if (focusedPane && focusedPane.terminal === null && focusedPane.mod === "chat-pane") {
      const entry = modeEntryForChatPane(pairs, focusedPane.pane, paneList);
      if (entry) {
        return {
          action: "exit",
          chatPaneId: focusedPane.pane,
          termPaneId: entry.orphaned ? null : entry.termPane,
          terminal: entry.terminal,
          wasZoomed: Boolean(entry.wasZoomed),
        };
      }
    }
    if (focusedPane && canEnterChatMode(focusedPane, termList).ok) {
      return { action: "enter", termPane: focusedPane, needsTabSelect: false };
    }

    for (const p of tabPanes) {
      if (canEnterChatMode(p, termList).ok) {
        return { action: "enter", termPane: p, needsTabSelect: false };
      }
    }
  }

  const coord = coordinatorOf(activeSpace.id, termList);
  if (coord) {
    const spaceTabIds = new Set((activeSpace.tabs ?? []).map((t) => t && t.id).filter(Boolean));
    const coordPane = paneList.find((p) => p && p.terminal === coord.address && spaceTabIds.has(p.tab)) ?? null;
    if (coordPane && canEnterChatMode(coordPane, termList).ok) {
      return {
        action: "enter",
        termPane: coordPane,
        needsTabSelect: coordPane.tab !== activeTab?.id,
      };
    }
  }

  return { action: "none", reason: "Focus a Claude Code, Pi, or agy terminal to toggle chat mode." };
}

/** True when the active tab block in `root` uses `pane-local` as its pane header mod. */
export function layoutUsesPaneLocal(root) {
  const walk = (node) => {
    if (!node || typeof node !== "object" || node.hidden) return null;
    if (node.content?.tab && node.content.pane) {
      return node.content.pane?.header?.content?.mod === "pane-local";
    }
    let children = node.children ?? [];
    if (node.type === "stack") {
      const visible = children.filter((c) => c && !c.hidden);
      children = [visible.find((c) => c.id === node.active) ?? visible[0]];
    }
    for (const child of children) {
      const hit = walk(child);
      if (hit !== null) return hit;
    }
    return null;
  };
  return walk(root) === true;
}
