// views/snippets.js: Snippets section of the right-rail Editor block plus the `"snippet-delete"`
// confirmation popup overlay.
//
// Manages retained `TextareaState` handles strictly outside `render()` (in `initSnippets`,
// `syncSnippets`, and `closeSnippets`), debounces text edits by 500 ms with immediate flush on
// blur / space switch / Snippets to Editor, and supports vertical resize dragging clamped to
// 44..600 px via `on_window_mouse_move` and `on_window_mouse_up`.
import { div } from "gpui-kit";
import { v_flex, h_flex, Checkbox, Textarea, TextareaState } from "gpui-base";
import { closeOverlay, openOverlay, props, settings, theme } from "herdr";
import {
  DEFAULT_SNIPPET_HEIGHT,
  MAX_SNIPPETS,
  clampSnippetHeight,
} from "../../_lib/editor/snippets.js";
import {
  MAX_SPACE_ENHANCE_RUNS,
  buildEnhancePopup,
  formatCompactCap,
  formatLargeStageLabel,
} from "../../_lib/editor/enhance.js";
import { DEFAULT_CAPS, DEFAULT_MODEL_CHOICE } from "../../_lib/editor/model-choice.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../../_lib/look.js";
import { normalizeDraftDir, snippetDrafts } from "../snippet-drafts.js";

const DEBOUNCE_MS = 500;
const COPIED_FLASH_MS = 1200;
const ENHANCE_POPUP_WIDTH = 316;
const ENHANCE_POPUP_HEIGHT = 314;

function hexColor(color) {
  if (typeof color !== "string") return null;
  const text = color.startsWith("#") ? color : `#${color}`;
  return /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(text) ? text : null;
}

function alphaColor(color, aa) {
  const h = hexColor(color);
  return h ? h.slice(0, 7) + aa : color;
}

function formatRunTokens(tokens, cap) {
  const tokStr = typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 10000
    ? `${Math.round(tokens / 1000)}k`
    : (typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 1000
      ? `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`
      : String(Math.max(0, Math.round(Number(tokens) || 0))));
  const capStr = formatCompactCap(cap);
  return capStr !== "0" ? `${tokStr}/${capStr}` : tokStr;
}

function formatRunLevel(level) {
  if (level === "medium") return "Medium";
  if (level === "large") return "Large";
  return "Small";
}

function formatRunSummaryLine(run) {
  const levelLabel = formatRunLevel(run.level);
  const parts = [levelLabel];
  if (run.level === "large") {
    const stage = typeof run.stageLabel === "string" && run.stageLabel
      ? run.stageLabel
      : formatLargeStageLabel({ phase: run.phase || "plan" });
    parts.push(stage);
  } else if (run.role) {
    parts.push(run.role);
  } else if (run.level === "medium") {
    parts.push("choosing role");
  }
  const sec = Math.max(0, Math.round(Number(run.seconds) || 0));
  parts.push(`${sec}s`);
  parts.push(formatRunTokens(run.tokens, run.tokenCap ?? run.cap));
  return parts.join(" · ");
}

function zoomFactor() {
  try {
    const z = settings()?.zoom;
    if (typeof z === "number" && Number.isFinite(z) && z > 0) return z;
  } catch { /* settings unavailable */ }
  return 1;
}

const writtenPx = (px) => px / zoomFactor();

function anchorFromEvent(event) {
  const b = event?.bounds;
  if (b) {
    return { x: Math.max(8, Math.round(b.x)), y: Math.max(8, Math.round(b.y + b.height + 4)) };
  }
  if (event?.position) {
    return { x: Math.max(8, Math.round(event.position.x)), y: Math.max(8, Math.round(event.position.y + 8)) };
  }
  return "pointer";
}

function ownOf(copy) {
  if (!copy.own.snippets) {
    copy.own.snippets = {
      states: new Map(),
      spaceKey: null,
      scratchDir: null,
      asyncCx: null,
      unsubscribeDrafts: null,
      drag: null,
      hoveredHandle: null,
      copiedId: null,
      copiedTimer: null,
    };
  }
  return copy.own.snippets;
}

function cancelEntryTimer(entry) {
  try { entry.timer?.cancel?.(); } catch { /* ignore */ }
  entry.timer = null;
}

function safeReadValue(state, fallback = "") {
  try { return state.value(); } catch { return fallback; }
}

function safeSetValue(entry, nextText) {
  entry.syncing = true;
  try {
    entry.state.set_value(nextText);
  } catch { /* state released */ } finally {
    entry.syncing = false;
  }
}

function safeRelease(state) {
  try { state?.release?.(); } catch { /* ignore */ }
}

function safeBlur(entry) {
  if (!entry?.state) return false;
  try {
    entry.state.blur?.();
    return true;
  } catch {
    return false;
  }
}

function lockDeletingEntry(own, entry) {
  cancelEntryTimer(entry);
  if (own.drag?.id === entry.id) own.drag = null;
  if (own.hoveredHandle === entry.id) own.hoveredHandle = null;
  if (entry.focused) {
    entry.focused = false;
    if (!safeBlur(entry)) entry.focused = true;
  }
}

function captureEntryDraft(copy, entry, { closing = false } = {}) {
  if (!entry || copy.checking) return null;
  if (snippetDrafts.isDeleting(entry.dir, entry.spaceKey, entry.id)) return null;
  const fallback = entry.draftRef?.draftText ?? entry.lastSavedText;
  const liveVal = safeReadValue(entry.state, fallback);
  const existing = snippetDrafts.get(entry.dir, entry.spaceKey, entry.id);
  if (existing) {
    if (liveVal !== existing.draftText) {
      // Never allow a stale view capture (for example after abortDelete restores a held draft,
      // during view close, or from a handle that no longer owns the active draft) to overwrite
      // or drop the authoritative draft in the registry.
      const staleDiskCapture = liveVal === entry.lastSavedText || liveVal === existing.baseText;
      if (existing.restoredFromDelete || ((closing || entry.draftRef !== existing) && staleDiskCapture)) {
        entry.draftRef = existing;
        if (!closing) safeSetValue(entry, existing.draftText);
        return existing;
      }
      const updated = snippetDrafts.recordChange({
        dir: entry.dir,
        spaceKey: entry.spaceKey,
        id: entry.id,
        baseText: existing.baseText,
        draftText: liveVal,
        checked: entry.checked,
        height: entry.height,
      });
      entry.draftRef = updated ?? null;
      return updated;
    }
    entry.draftRef = existing;
    return existing;
  }

  // If this entry's draft was discarded by an in-flight/completed delete, never resurrect it.
  if (entry.draftRef?.discarded) return null;

  // If the draft was retargeted to a forked/recreated snippet ID, it no longer belongs to this entry.
  if (entry.draftRef && entry.draftRef.id !== entry.id) {
    entry.draftRef = null;
    return null;
  }

  // If the controller already flushed and acknowledged this exact text (e.g., sync.close() ran
  // before side.close()), do not re-register or re-dispatch a stale save.
  if (entry.draftRef && entry.draftRef.ackedRev >= entry.draftRef.rev && liveVal === entry.draftRef.draftText) {
    if (!entry.draftRef.conflict) entry.lastSavedText = liveVal;
    entry.draftRef = null;
    return null;
  }

  if (liveVal === entry.lastSavedText) return null;
  const created = snippetDrafts.recordChange({
    dir: entry.dir,
    spaceKey: entry.spaceKey,
    id: entry.id,
    baseText: entry.lastSavedText,
    draftText: liveVal,
    checked: entry.checked,
    height: entry.height,
  });
  entry.draftRef = created;
  return created;
}

function scheduleEntryDebounce(copy, own, entry, cx) {
  cancelEntryTimer(entry);
  const timerOwner = own.asyncCx ?? cx;
  if (timerOwner?.timer?.after) {
    entry.timer = timerOwner.timer.after(DEBOUNCE_MS, () => {
      entry.timer = null;
      if (own.states.get(entry.id) === entry) {
        flushSnippetEntry(copy, entry);
      }
    });
  }
}

/** Immediately persists any unsaved local edit for one snippet entry. */
export function flushSnippetEntry(copy, entry, { force = false, closing = false } = {}) {
  if (!entry) return Promise.resolve({ ok: true, skipped: true });
  cancelEntryTimer(entry);
  if (copy.checking) return Promise.resolve({ ok: true, skipped: true });
  const own = ownOf(copy);
  const draft = captureEntryDraft(copy, entry, { closing });
  if (!draft) return Promise.resolve({ ok: true, skipped: true });
  return snippetDrafts.flushDraft(draft, (payload) => copy.snippets(payload), { force }).then((res) => {
    if (draft.id !== entry.id) {
      // The draft was retargeted to a newly forked/recreated snippet ID; stop targeting the old row
      // and reconcile both handles against the latest snapshot.
      cancelEntryTimer(entry);
      if (entry.draftRef === draft) entry.draftRef = null;
      if (own.states.get(entry.id) === entry && !snippetDrafts.get(entry.dir, entry.spaceKey, entry.id)) {
        const latestOld = Array.isArray(copy.editor?.snippets?.items)
          ? copy.editor.snippets.items.find((it) => it.id === entry.id)
          : null;
        if (latestOld) {
          const currentVal = safeReadValue(entry.state, latestOld.text);
          if (currentVal !== latestOld.text) safeSetValue(entry, latestOld.text);
          entry.lastSavedText = latestOld.text;
        }
      }
      const targetEntry = own.states.get(draft.id);
      if (targetEntry && res.ok) {
        if (draft.ackedRev >= draft.rev) {
          targetEntry.lastSavedText = draft.baseText;
          if (targetEntry.draftRef === draft) targetEntry.draftRef = null;
          if (res.truncated && typeof res.savedText === "string") {
            const currentVal = safeReadValue(targetEntry.state, res.savedText);
            if (currentVal !== res.savedText) safeSetValue(targetEntry, res.savedText);
            targetEntry.lastSavedText = res.savedText;
          }
        } else if (!draft.discarded && !draft.inFlight && !targetEntry.timer) {
          scheduleEntryDebounce(copy, own, targetEntry, own.asyncCx);
        }
      }
      own.asyncCx?.notify?.();
      return res;
    }

    if (res.ok && !res.skipped) {
      if (draft.ackedRev >= draft.rev) {
        if (entry.draftRef === draft) entry.draftRef = null;
        if (res.conflict === "forked" || res.conflict === "recreated") {
          if (own.states.get(entry.id) === entry && !snippetDrafts.get(entry.dir, entry.spaceKey, entry.id)) {
            const latestItem = Array.isArray(copy.editor?.snippets?.items)
              ? copy.editor.snippets.items.find((it) => it.id === entry.id)
              : null;
            if (latestItem) {
              const currentVal = safeReadValue(entry.state, latestItem.text);
              if (currentVal !== latestItem.text) safeSetValue(entry, latestItem.text);
              entry.lastSavedText = latestItem.text;
            }
          }
        } else {
          entry.lastSavedText = draft.baseText;
          if (own.states.get(entry.id) === entry && !snippetDrafts.get(entry.dir, entry.spaceKey, entry.id)
            && res.truncated && typeof res.savedText === "string") {
            const currentVal = safeReadValue(entry.state, res.savedText);
            if (currentVal !== res.savedText) safeSetValue(entry, res.savedText);
            entry.lastSavedText = res.savedText;
          }
        }
      } else if (!draft.discarded && !draft.inFlight && own.states.get(entry.id) === entry && !entry.timer) {
        // User typed more while the previous save was in flight: keep dirty and schedule another save.
        scheduleEntryDebounce(copy, own, entry, own.asyncCx);
      }
    } else if (
      res.ok && res.skipped
      && !draft.discarded
      && !snippetDrafts.isDeleting(entry.dir, entry.spaceKey, entry.id)
      && !draft.inFlight && !draft.failed
      && draft.rev > draft.ackedRev
      && own.states.get(entry.id) === entry
      && !entry.timer
    ) {
      // A queued save was skipped during a pending delete that later aborted: reschedule save.
      scheduleEntryDebounce(copy, own, entry, own.asyncCx);
    }
    own.asyncCx?.notify?.();
    return res;
  });
}

/** Flushes all dirty snippet edits (called before space switch, close, or Snippets to Editor). */
export async function flushAllDirtySnippets(copy, { force = false, spaceKey, dir } = {}) {
  if (copy.checking) return { ok: true, saved: 0, failed: 0 };
  const own = copy.own?.snippets;
  const wantDir = dir === undefined ? undefined : normalizeDraftDir(dir);
  if (own) {
    for (const entry of [...own.states.values()]) {
      if (spaceKey !== undefined && entry.spaceKey !== spaceKey) continue;
      if (wantDir !== undefined && entry.dir !== wantDir) continue;
      cancelEntryTimer(entry);
      captureEntryDraft(copy, entry);
    }
  }
  const res = await snippetDrafts.flushMatching(
    (d) => (spaceKey === undefined || d.spaceKey === spaceKey)
      && (wantDir === undefined || d.dir === wantDir),
    (payload) => copy.snippets(payload),
    { force },
  );
  own?.asyncCx?.notify?.();
  return res;
}

function retrySnippetDraft(copy, own, dir, spaceKey, id, cx) {
  if (copy.checking) return Promise.resolve({ ok: true, skipped: true });
  const entry = own.states.get(id);
  if (entry) {
    return flushSnippetEntry(copy, entry, { force: true }).then((res) => {
      cx?.notify?.();
      return res;
    });
  }
  const draft = snippetDrafts.get(dir, spaceKey, id);
  if (!draft) return Promise.resolve({ ok: true, skipped: true });
  return snippetDrafts.flushDraft(draft, (payload) => copy.snippets(payload), { force: true }).then((res) => {
    cx?.notify?.();
    own.asyncCx?.notify?.();
    return res;
  });
}

function runToEditor(copy, clickCx, ui, { spaceKey, dir }) {
  if (copy.checking) return;
  copy.own.error = null;
  clickCx.notify();
  flushAllDirtySnippets(copy, { force: true, spaceKey, dir }).then((flushed) => {
    if (!flushed.ok) {
      copy.own.error = flushed.error || "Could not save pending snippet edits.";
      clickCx.notify();
      return;
    }
    const action = { type: "to-editor", spaceKey };
    if (dir) action.dir = dir;
    ui.runSnippets(copy, clickCx, action);
  });
}

function releaseAllStates(own, { flush = false, copy = null, closing = false } = {}) {
  const entries = [...own.states.values()];
  const prevDir = own.scratchDir;
  const prevSpaceKey = own.spaceKey;
  const flushes = [];
  if (flush && copy) {
    for (const entry of entries) {
      flushes.push(flushSnippetEntry(copy, entry, { closing }));
    }
    if (prevSpaceKey && !copy.checking) {
      for (const draft of snippetDrafts.listForSpace(prevDir, prevSpaceKey)) {
        if (!own.states.has(draft.id)) {
          flushes.push(snippetDrafts.flushDraft(draft, (payload) => copy.snippets(payload)));
        }
      }
    }
  }
  own.states.clear();
  for (const entry of entries) {
    cancelEntryTimer(entry);
    safeRelease(entry.state);
  }
  return Promise.all(flushes);
}

function createEntry(copy, own, dir, spaceKey, item, activeDraft = null) {
  const initialText = activeDraft ? activeDraft.draftText : item.text;
  const state = TextareaState.new({
    placeholder: "Empty snippet. Type here.",
    value: initialText,
    rows: 3,
  });
  state.set_soft_wrap(true);
  const entry = {
    id: item.id,
    dir,
    spaceKey,
    state,
    focused: false,
    syncing: false,
    timer: null,
    lastSavedText: item.text,
    checked: item.checked === true,
    height: clampSnippetHeight(item.height),
    draftRef: activeDraft ?? null,
  };
  state.on("focus", (_ev, focusCx) => {
    if (own.states.get(item.id) !== entry) return;
    if (!copy.checking && snippetDrafts.isDeleting(entry.dir, entry.spaceKey, entry.id)) {
      entry.focused = false;
      if (!safeBlur(entry)) entry.focused = true;
      focusCx.notify();
      return;
    }
    if (!entry.focused) {
      entry.focused = true;
      focusCx.notify();
    }
  });
  state.on("change", (_ev, changeCx) => {
    if (entry.syncing || copy.checking || own.states.get(item.id) !== entry) return;
    const text = safeReadValue(entry.state, entry.lastSavedText);
    const deletingNow = snippetDrafts.isDeleting(entry.dir, entry.spaceKey, entry.id);
    const active = deletingNow ? null : snippetDrafts.get(entry.dir, entry.spaceKey, entry.id);
    let knownBase = entry.lastSavedText;
    if (active) {
      knownBase = active.baseText;
    } else if (
      entry.draftRef
      && !entry.draftRef.discarded
      && entry.draftRef.id === entry.id
      && !entry.draftRef.conflict
      && entry.draftRef.ackedRev >= entry.draftRef.rev
    ) {
      knownBase = entry.draftRef.baseText;
      entry.lastSavedText = knownBase;
      entry.draftRef = null;
    } else if (!deletingNow && entry.draftRef && (entry.draftRef.id !== entry.id || entry.draftRef.discarded)) {
      entry.draftRef = null;
    }
    if (deletingNow) {
      cancelEntryTimer(entry);
      const heldDraft = snippetDrafts.heldDeleteDraft(entry.dir, entry.spaceKey, entry.id);
      const baseText = heldDraft ? heldDraft.baseText : knownBase;
      const held = snippetDrafts.recordPendingDeleteChange({
        dir: entry.dir,
        spaceKey: entry.spaceKey,
        id: entry.id,
        baseText,
        draftText: text,
        checked: entry.checked,
        height: entry.height,
      });
      if (held) {
        entry.draftRef = held;
      } else if (text === baseText) {
        entry.lastSavedText = baseText;
        entry.draftRef = null;
      } else if (!entry.draftRef?.discarded) {
        entry.draftRef = { discarded: true };
      }
      return;
    }
    const draft = snippetDrafts.recordChange({
      dir: entry.dir,
      spaceKey: entry.spaceKey,
      id: entry.id,
      baseText: knownBase,
      draftText: text,
      checked: entry.checked,
      height: entry.height,
    });
    if (draft) {
      entry.draftRef = draft;
      scheduleEntryDebounce(copy, own, entry, changeCx);
    } else {
      cancelEntryTimer(entry);
      entry.lastSavedText = knownBase;
      entry.draftRef = null;
    }
  });
  state.on("blur", (_ev, blurCx) => {
    if (own.states.get(item.id) !== entry) return;
    const wasFocused = entry.focused;
    entry.focused = false;
    cancelEntryTimer(entry);
    const draft = captureEntryDraft(copy, entry);
    if (draft) flushSnippetEntry(copy, entry);
    if (wasFocused) blurCx.notify();
  });
  own.states.set(item.id, entry);
  return entry;
}

/** Initializes snippet state and creates initial `TextareaState` handles (legal in `init`). */
export function initSnippets(copy, cx) {
  const own = ownOf(copy);
  own.asyncCx = cx;
  if (!copy.checking && !own.unsubscribeDrafts) {
    own.unsubscribeDrafts = snippetDrafts.subscribe(() => {
      for (const entry of own.states.values()) {
        if (snippetDrafts.isDeleting(entry.dir, entry.spaceKey, entry.id)) {
          lockDeletingEntry(own, entry);
        }
      }
      own.asyncCx?.notify?.();
    });
  }
  syncSnippets(copy, cx);
}

/**
 * Reconciles retained `TextareaState` handles with `copy.editor.snippets.items`.
 * Must be called outside `render()` (from `init` or `main.js` `changed()` loop).
 */
export function syncSnippets(copy, cx) {
  const own = ownOf(copy);
  if (cx) own.asyncCx = cx;
  const editor = copy.editor ?? {};
  const nextKey = typeof editor.key === "string" && editor.key ? editor.key : null;
  const nextDir = nextKey ? normalizeDraftDir(editor.scratchDir) : null;
  const items = nextKey && Array.isArray(editor.snippets?.items) ? editor.snippets.items : [];

  if (nextKey !== own.spaceKey || nextDir !== own.scratchDir) {
    releaseAllStates(own, { flush: true, copy });
    own.drag = null;
    own.hoveredHandle = null;
    own.spaceKey = nextKey;
    own.scratchDir = nextDir;
  }

  const wantedIds = new Set(items.map((item) => item.id));
  for (const [id, entry] of [...own.states.entries()]) {
    if (!wantedIds.has(id)) {
      cancelEntryTimer(entry);
      const activeDraft = copy.checking ? null : snippetDrafts.get(entry.dir, entry.spaceKey, id);
      if (activeDraft && !activeDraft.inFlight && !activeDraft.failed) {
        flushSnippetEntry(copy, entry);
      }
      own.states.delete(id);
      safeRelease(entry.state);
      if (own.drag?.id === id) own.drag = null;
    }
  }

  if (!nextKey) return;
  for (const item of items) {
    const deletingItem = !copy.checking && snippetDrafts.isDeleting(nextDir, nextKey, item.id);
    const activeDraft = copy.checking || deletingItem ? null : snippetDrafts.get(nextDir, nextKey, item.id);
    const heldDraft = deletingItem ? snippetDrafts.heldDeleteDraft(nextDir, nextKey, item.id) : null;
    const existing = own.states.get(item.id);
    if (!existing) {
      const created = createEntry(copy, own, nextDir, nextKey, item, activeDraft ?? heldDraft);
      if (activeDraft && !activeDraft.inFlight && !activeDraft.failed && activeDraft.rev > activeDraft.ackedRev) {
        scheduleEntryDebounce(copy, own, created, cx);
      }
      continue;
    }
    existing.checked = item.checked === true;
    existing.height = clampSnippetHeight(item.height);
    if (deletingItem) {
      // Keep the row's TextareaState value and draft reference intact while a delete is pending
      // so a snapshot refresh cannot treat the row as clean and clobber a held draft on abort.
      lockDeletingEntry(own, existing);
      if (heldDraft) {
        existing.draftRef = heldDraft;
        const currentVal = safeReadValue(existing.state, heldDraft.draftText);
        if (currentVal !== heldDraft.draftText) safeSetValue(existing, heldDraft.draftText);
      }
      continue;
    }
    if (activeDraft) {
      // Never clobber unacknowledged, in-flight, or failed drafts with stale disk text.
      existing.draftRef = activeDraft;
      const currentVal = safeReadValue(existing.state, activeDraft.draftText);
      if (currentVal !== activeDraft.draftText) safeSetValue(existing, activeDraft.draftText);
      if (!activeDraft.inFlight && !activeDraft.failed && activeDraft.rev > activeDraft.ackedRev && !existing.timer) {
        scheduleEntryDebounce(copy, own, existing, cx);
      }
      continue;
    }
    // Applying a clean disk snapshot: drop any stale timer or previously acknowledged draft ref
    // so subsequent edits compare against the current displayed disk text.
    cancelEntryTimer(existing);
    existing.draftRef = null;
    const currentVal = safeReadValue(existing.state, item.text);
    if (currentVal !== item.text) safeSetValue(existing, item.text);
    existing.lastSavedText = item.text;
  }
}

/** Flushes unsaved edits and releases every retained `TextareaState` handle on view close. */
export function closeSnippets(copy) {
  const own = copy.own?.snippets;
  if (!own) return Promise.resolve();
  try { own.copiedTimer?.cancel?.(); } catch { /* ignore */ }
  own.copiedTimer = null;
  try { own.unsubscribeDrafts?.(); } catch { /* ignore */ }
  own.unsubscribeDrafts = null;
  own.drag = null;
  return releaseAllStates(own, { flush: true, copy, closing: true });
}

function commitDrag(copy, own, cx) {
  const drag = own.drag;
  if (!drag) return;
  own.drag = null;
  if (!copy.checking && drag.height !== drag.startHeight
    && !snippetDrafts.isDeleting(drag.dir, drag.spaceKey, drag.id)) {
    snippetDrafts.updateMeta(drag.dir, drag.spaceKey, drag.id, { height: drag.height });
    const action = {
      type: "resize",
      id: drag.id,
      height: drag.height,
      spaceKey: drag.spaceKey,
    };
    if (drag.dir) action.dir = drag.dir;
    copy.snippets(action);
  }
  cx?.notify?.();
}

/** Tracks vertical drag resizing across the window (`on_window_mouse_move`). */
export function handleSnippetResizeMove(copy, event, cx) {
  const own = copy.own?.snippets;
  if (!own?.drag) return;
  const btn = event?.pressed_button;
  if (btn !== undefined && btn !== "left") {
    if (btn === null) {
      commitDrag(copy, own, cx);
    } else {
      own.drag = null;
      cx?.notify?.();
    }
    return;
  }
  const y = event?.position?.y;
  if (typeof y !== "number" || !Number.isFinite(y)) return;
  const delta = writtenPx(y) - own.drag.startY;
  const nextHeight = clampSnippetHeight(own.drag.startHeight + delta);
  if (nextHeight !== own.drag.height) {
    own.drag.height = nextHeight;
    cx?.notify?.();
  }
}

/** Finishes vertical drag resizing on left mouse release (`on_window_mouse_up`). */
export function handleSnippetResizeUp(copy, event, cx) {
  const own = copy.own?.snippets;
  if (!own?.drag) return;
  const y = event?.position?.y;
  if (typeof y === "number" && Number.isFinite(y)) {
    const delta = writtenPx(y) - own.drag.startY;
    own.drag.height = clampSnippetHeight(own.drag.startHeight + delta);
  }
  commitDrag(copy, own, cx);
}

function gutterMiniButton({ id, label, t, hairline, disabled, tip, onClick }) {
  const base = h_flex().id(id).size(17).flex_none().items_center().justify_center()
    .rounded(hairline ? S.radius.chip : 5).border_1()
    .text_size(11).font_medium()
    .when(Boolean(tip), (el) => el.tooltip(tip));
  if (disabled) {
    return base.border_color(t.border).bg(t.surface).text_color(t.dim).opacity(0.55).cursor_default().child(label);
  }
  return base.border_color(t.border).bg(t.raised).text_color(t.foreground).cursor_pointer()
    .hover((s) => s.bg(t.hover).border_color(t.input))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); })
    .child(label);
}

function rowActionPill({ id, label, t, hairline, active = false, disabled = false, tip = null, onClick }) {
  const radius = hairline ? S.radius.chip : 999;
  const base = h_flex().id(id).w_full().h(hairline ? 20 : 22).px(6).flex_none()
    .items_center().justify_center().rounded(radius).border_1()
    .text_size(hairline ? S.fontSize.label : 10.5)
    .when(Boolean(tip), (el) => el.tooltip(tip));
  if (disabled) {
    return base.border_color(t.border).bg(hairline ? t.canvas : t.surface)
      .text_color(t.dim).opacity(0.55).cursor_default().child(label);
  }
  if (active) {
    return base.border_color(t.accent).bg(t.hover).text_color(t.accent).font_medium()
      .cursor_pointer().on_click((e, cx) => onClick(cx, e)).child(label);
  }
  return base.border_color(t.border).bg(t.raised).text_color(t.foreground).font_medium()
    .cursor_pointer().hover((s) => s.bg(t.hover))
    .on_click((e, cx) => onClick(cx, e))
    .child(label);
}

function inlineChipButton({ id, label, t, hairline, active = false, danger = false, disabled = false, tip = null, onClick }) {
  const tone = danger ? (t.ansi1 ?? t.blocked ?? t.accent) : t.accent;
  const base = h_flex().id(id)
    .h(18).px(5).flex_none().items_center().justify_center()
    .rounded(hairline ? S.radius.chip : 999).border_1()
    .text_size(hairline ? 10 : 9.5).font_medium()
    .when(Boolean(tip), (el) => el.tooltip(tip));
  if (disabled) {
    return base.border_color(t.border).bg(hairline ? t.canvas : t.surface)
      .text_color(t.dim).opacity(0.6).cursor_default().child(label);
  }
  if (active || danger) {
    return base.border_color(tone).bg(alphaColor(tone, hairline ? "18" : "24"))
      .text_color(danger ? tone : t.foreground).cursor_pointer()
      .hover((s) => s.bg(alphaColor(tone, "30")))
      .on_click((e, cx) => { cx.stop_propagation(); onClick(cx, e); })
      .child(label);
  }
  return base.border_color(t.border).bg(t.raised).text_color(t.foreground)
    .cursor_pointer().hover((s) => s.bg(t.hover))
    .on_click((e, cx) => { cx.stop_propagation(); onClick(cx, e); })
    .child(label);
}

function renderSnippetRow(item, { copy, own, t, mono, hairline, remoteOnly, enabled, spaceKey, scratchDir, atCap, activeRun, activeSpaceRuns, ui }) {
  const entry = own.states.get(item.id) ?? null;
  const deleting = !copy.checking && spaceKey ? snippetDrafts.isDeleting(scratchDir, spaceKey, item.id) : false;
  const heldDraft = deleting ? snippetDrafts.heldDeleteDraft(scratchDir, spaceKey, item.id) : null;
  const draft = !copy.checking && !deleting && spaceKey ? snippetDrafts.get(scratchDir, spaceKey, item.id) : null;
  const draftFailed = draft?.failed === true;
  const draftError = draftFailed && typeof draft.error === "string" ? draft.error : null;
  const rowDisabled = remoteOnly || deleting;
  const rowDisabledTip = remoteOnly ? "Available on local spaces only" : (deleting ? "Deleting snippet…" : null);
  const draggingThis = !deleting && own.drag?.id === item.id;
  const hoveredHandle = !rowDisabled && own.hoveredHandle === item.id;
  const displayHeight = draggingThis
    ? own.drag.height
    : clampSnippetHeight(item.height ?? DEFAULT_SNIPPET_HEIGHT);
  const focused = !deleting && entry?.focused === true;
  const copied = !deleting && own.copiedId === item.id;
  const hasOriginal = typeof item.original === "string";
  const showingOriginal = hasOriginal && item.showingOriginal === true;
  const isRunning = Boolean(activeRun) || (item.run?.status === "running" && item.run?.delivered !== true);
  const effectiveRun = activeRun || (isRunning ? item.run : null);
  const terminalRun = !isRunning && item.run && (
    item.run.status === "capped" || item.run.status === "stopped" || item.run.status === "failed"
  ) ? item.run : null;
  const danger = t.ansi1 ?? t.blocked ?? t.accent;
  const warn = t.blocked ?? t.ansi3 ?? t.accent;
  const runAccent = t.working ?? t.accent;

  const dispatchEnhance = (clickCx, action) => {
    if (typeof ui?.runEnhance === "function") {
      return ui.runEnhance(copy, clickCx, action);
    }
    return Promise.resolve(copy.enhance?.(action));
  };

  const checkbox = Checkbox.new(`editor-snippet-check-${item.id}`)
    .checked(item.checked === true)
    .disabled(rowDisabled)
    .accessibility_label("Select snippet")
    .size(15).flex().flex_none().items_center().justify_center()
    .rounded(4).border_1()
    .when(item.checked === true, (el) => el
      .bg(t.accent).border_color(t.accent)
      .text_color(t.accent_foreground ?? t.solid_foreground)
      .text_size(10).font_bold().child("✓"))
    .when(item.checked !== true, (el) => el.bg(t.surface).border_color(t.input))
    .when(!rowDisabled, (el) => el.cursor_pointer().hover((s) => s.border_color(t.accent)))
    .when(rowDisabled, (el) => el.opacity(0.55).cursor_default())
    .tooltip(rowDisabledTip ?? (item.checked ? "Uncheck snippet" : "Check snippet for Snippets to Editor"))
    .on_change((nextChecked, changeCx) => {
      if (copy.checking || remoteOnly || (spaceKey && snippetDrafts.isDeleting(scratchDir, spaceKey, item.id))) return;
      if (entry) entry.checked = nextChecked;
      snippetDrafts.updateMeta(scratchDir, spaceKey, item.id, { checked: nextChecked });
      copy.snippets({ type: "toggle-checked", id: item.id, checked: nextChecked, spaceKey });
      changeCx.notify();
    });

  const leftGutter = v_flex().w(20).flex_none().gap(3).items_center().pt(2)
    .child(checkbox)
    .child(gutterMiniButton({
      id: `editor-snippet-add-${item.id}`,
      label: "+",
      t,
      hairline,
      disabled: rowDisabled,
      tip: rowDisabledTip ?? (atCap ? `Snippet limit (${MAX_SNIPPETS}) reached` : "Add empty snippet below"),
      onClick: (_e, clickCx) => {
        if (copy.checking || remoteOnly || (spaceKey && snippetDrafts.isDeleting(scratchDir, spaceKey, item.id))) return;
        flushAllDirtySnippets(copy, { spaceKey, dir: scratchDir });
        const action = { type: "insert-below", afterId: item.id, spaceKey };
        if (scratchDir) action.dir = scratchDir;
        copy.snippets(action);
        clickCx.notify();
      },
    }))
    .child(gutterMiniButton({
      id: `editor-snippet-del-${item.id}`,
      label: "−",
      t,
      hairline,
      disabled: rowDisabled,
      tip: rowDisabledTip ?? "Delete snippet",
      onClick: (e) => {
        if (copy.checking || remoteOnly || (spaceKey && snippetDrafts.isDeleting(scratchDir, spaceKey, item.id))) return;
        openOverlay({
          mod: "nvim-editor",
          kind: "popup",
          frame: "none",
          width: 224,
          height: 86,
          at: anchorFromEvent(e),
          props: {
            role: "snippet-delete",
            snippetId: item.id,
            spaceKey,
            ...(scratchDir ? { dir: scratchDir } : {}),
          },
        });
      },
    }));

  const readOnlyText = heldDraft
    ? heldDraft.draftText
    : (entry ? safeReadValue(entry.state, item.text) : (item.text ?? ""));
  const textBody = entry && !deleting
    ? Textarea.new(entry.state)
        .w_full()
        .h(displayHeight)
        .px(6)
        .py(4)
        .font_family(mono)
        .text_size(hairline ? S.fontSize.small : 11.5)
        .text_color(t.foreground)
    : div()
        .id(`editor-snippet-readonly-${item.id}`)
        .w_full()
        .h(displayHeight)
        .px(6)
        .py(4)
        .overflow_hidden()
        .whitespace_normal()
        .font_family(mono)
        .text_size(hairline ? S.fontSize.small : 11.5)
        .text_color(deleting ? t.dim : (readOnlyText ? t.foreground : t.dim))
        .when(deleting, (el) => el.opacity(0.6).cursor_default().tooltip("Deleting snippet…"))
        .child(readOnlyText || "Empty snippet");

  const resizeHandle = h_flex().id(`editor-snippet-resize-${item.id}`)
    .w_full().h(10).flex_none().items_center().justify_center()
    .border_t(1).border_color(t.border)
    .bg(draggingThis ? t.hover : t.chrome)
    .when(!rowDisabled, (el) => el.cursor_ns_resize().on_mouse_down("left", (e, downCx) => {
      if (copy.checking || remoteOnly || (spaceKey && snippetDrafts.isDeleting(scratchDir, spaceKey, item.id))) return;
      downCx.stop_propagation();
      const y = e?.position?.y;
      if (typeof y !== "number" || !Number.isFinite(y)) return;
      own.drag = {
        id: item.id,
        dir: scratchDir,
        spaceKey,
        startY: writtenPx(y),
        startHeight: displayHeight,
        height: displayHeight,
      };
      downCx.notify();
    }))
    .when(deleting, (el) => el.opacity(0.55).cursor_default())
    .tooltip(rowDisabledTip ?? "Drag to resize snippet (44–600 px)")
    .on_hover((hovered, hoverCx) => {
      if (rowDisabled) {
        if (own.hoveredHandle === item.id) {
          own.hoveredHandle = null;
          hoverCx.notify();
        }
        return;
      }
      const next = hovered ? item.id : (own.hoveredHandle === item.id ? null : own.hoveredHandle);
      if (next !== own.hoveredHandle) {
        own.hoveredHandle = next;
        hoverCx.notify();
      }
    })
    .child(div().w(26).h(2).rounded_full().bg(draggingThis || hoveredHandle ? t.accent : t.dim));

  const unsavedRowBar = draftFailed
    ? h_flex().id(`editor-snippet-unsaved-${item.id}`)
        .w_full().px(6).py(3).gap(6).flex_none().items_center()
        .border_t(1).border_color(danger).bg(t.chrome)
        .child(div().flex_1().min_w(0).truncate()
          .text_size(hairline ? S.fontSize.label : 10.5).text_color(danger)
          .when(Boolean(draftError), (el) => el.tooltip(draftError))
          .child(draftError ? `Unsaved: ${draftError}` : "Unsaved edit"))
        .child(h_flex().id(`editor-snippet-retry-${item.id}`)
          .h(18).px(6).flex_none().items_center().justify_center()
          .rounded(hairline ? S.radius.chip : 999).border_1().border_color(danger)
          .bg(t.raised).text_size(hairline ? S.fontSize.label : 10).font_medium().text_color(t.foreground)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .tooltip("Retry saving this snippet")
          .on_click((_e, clickCx) => {
            retrySnippetDraft(copy, own, scratchDir, spaceKey, item.id, clickCx);
          })
          .child("Retry"))
    : null;

  const runStatusBar = effectiveRun
    ? (() => {
        const applying = Boolean(effectiveRun.applying);
        const stopFailed = Boolean(effectiveRun.stopFailed);
        const stopping = Boolean(effectiveRun.stopping) && !stopFailed;
        const stopLabel = applying
          ? "Applying"
          : stopping
            ? "Stopping…"
            : stopFailed
              ? "Retry Stop"
              : "Stop";
        const stopDisabled = rowDisabled || !enabled || applying || stopping;
        const showLabel = effectiveRun.level === "small" && effectiveRun.tailOpen ? "Hide" : "Show";
        const showTip = effectiveRun.level === "small"
          ? (effectiveRun.tailOpen ? "Hide live output preview" : "Show last lines of Small output")
          : "Focus the Editor tab pane";
        const summaryLine = formatRunSummaryLine(effectiveRun);
        const capDetail = effectiveRun.level === "large"
          ? ` (${formatCompactCap(effectiveRun.tokenCap ?? effectiveRun.cap)}/pane cap)`
          : "";
        const runTip = effectiveRun.stopError
          ? `Stop failed: ${effectiveRun.stopError}`
          : effectiveRun.lastTool
            ? `${summaryLine}${capDetail} · tool: ${effectiveRun.lastTool}`
            : `${summaryLine}${capDetail}`;
        return h_flex().id(`editor-snippet-run-${item.id}`)
          .w_full().px(5).py(3).gap(4).flex_none().items_center()
          .border_t(1).border_color(stopFailed ? danger : alphaColor(runAccent, "55"))
          .bg(alphaColor(stopFailed ? danger : runAccent, hairline ? "10" : "18"))
          .child(div().flex_1().min_w(0).truncate()
            .text_size(hairline ? 10 : 9.5)
            .text_color(stopFailed ? danger : warn)
            .tooltip(runTip)
            .child(`◌ ${summaryLine}`))
          .child(inlineChipButton({
            id: `editor-snippet-run-show-${item.id}`,
            label: showLabel,
            t,
            hairline,
            active: Boolean(effectiveRun.tailOpen),
            disabled: rowDisabled || !enabled,
            tip: showTip,
            onClick: (clickCx) => {
              if (copy.checking || rowDisabled || !enabled) return;
              dispatchEnhance(clickCx, { type: "show", snippetId: item.id, spaceKey });
            },
          }))
          .child(inlineChipButton({
            id: `editor-snippet-run-stop-${item.id}`,
            label: stopLabel,
            t,
            hairline,
            danger: !applying && !stopping,
            disabled: stopDisabled,
            tip: applying
              ? "Applying Enhance result"
              : stopFailed
                ? (effectiveRun.stopError || "Retry stopping this run")
                : "Stop this Enhance run",
            onClick: (clickCx) => {
              if (copy.checking || stopDisabled) return;
              dispatchEnhance(clickCx, { type: "stop", snippetId: item.id, spaceKey });
            },
          }));
      })()
    : null;

  const smallTailBox = effectiveRun && effectiveRun.level === "small" && effectiveRun.tailOpen
    ? div().id(`editor-snippet-run-tail-${item.id}`)
        .w_full().max_h(112).px(6).py(4).overflow_hidden().whitespace_normal()
        .border_t(1).border_color(t.border).bg(hairline ? t.canvas : t.chrome)
        .font_family(mono).text_size(hairline ? S.fontSize.label : 10).text_color(t.muted)
        .child(effectiveRun.tail || "Waiting for output…")
    : null;

  const terminalStatusBar = terminalRun
    ? (() => {
        const isError = terminalRun.status === "failed";
        const tone = isError ? danger : warn;
        const prefix = `${formatRunLevel(terminalRun.level)} ${terminalRun.status}`;
        const detail = terminalRun.reason ? `${prefix}: ${terminalRun.reason}` : prefix;
        const hasKeptPartPane = terminalRun.partPanes
          && typeof terminalRun.partPanes === "object"
          && Object.keys(terminalRun.partPanes).length > 0;
        const canInspectPane = (terminalRun.level === "medium" || terminalRun.level === "large")
          && (Boolean(terminalRun.paneId) || Boolean(hasKeptPartPane));
        return h_flex().id(`editor-snippet-run-status-${item.id}`)
          .w_full().px(6).py(3).gap(5).flex_none().items_center()
          .border_t(1).border_color(alphaColor(tone, "66"))
          .bg(alphaColor(tone, hairline ? "10" : "18"))
          .child(div().flex_1().min_w(0).whitespace_normal()
            .text_size(hairline ? S.fontSize.label : 10)
            .text_color(hairline ? tone : t.foreground)
            .tooltip(detail)
            .child(detail))
          .when(canInspectPane, (el) => el.child(inlineChipButton({
            id: `editor-snippet-run-inspect-${item.id}`,
            label: "Show",
            t,
            hairline,
            disabled: rowDisabled || !enabled,
            tip: `Focus the kept-open ${formatRunLevel(terminalRun.level)} pane`,
            onClick: (clickCx) => {
              if (copy.checking || rowDisabled || !enabled) return;
              dispatchEnhance(clickCx, { type: "show", snippetId: item.id, spaceKey });
            },
          })))
          .when(!rowDisabled && enabled, (el) => el.child(div()
            .id(`editor-snippet-run-dismiss-${item.id}`)
            .px(3).flex_none().text_size(11).text_color(t.muted).cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .tooltip("Dismiss run notice")
            .on_click((_e, clickCx) => {
              if (copy.checking) return;
              dispatchEnhance(clickCx, { type: "dismissStatus", snippetId: item.id, spaceKey });
            })
            .child("×")));
      })()
    : null;

  const middleBox = v_flex().flex_1().min_w(0)
    .rounded(hairline ? S.radius.card : 8)
    .border_1()
    .border_color(draftFailed ? danger : (isRunning ? runAccent : (draggingThis || focused ? t.accent : t.input)))
    .bg(t.surface)
    .overflow_hidden()
    .child(textBody)
    .when(Boolean(runStatusBar), (el) => el.child(runStatusBar))
    .when(Boolean(smallTailBox), (el) => el.child(smallTailBox))
    .when(Boolean(terminalStatusBar), (el) => el.child(terminalStatusBar))
    .when(Boolean(unsavedRowBar), (el) => el.child(unsavedRowBar))
    .child(resizeHandle);

  const enhanceApplying = Boolean(effectiveRun?.applying);
  const enhanceStopFailed = Boolean(effectiveRun?.stopFailed);
  const enhanceStopping = Boolean(effectiveRun?.stopping) && !enhanceStopFailed;
  const enhanceDisabled = rowDisabled || !enabled || enhanceApplying || enhanceStopping;
  const enhanceLabel = effectiveRun
    ? (enhanceApplying ? "Applying" : (enhanceStopping ? "Stopping" : (enhanceStopFailed ? "Retry" : "Stop")))
    : "Enhance";
  const enhanceTip = rowDisabledTip
    ?? (!enabled
      ? "Editor is off"
      : effectiveRun
        ? (enhanceApplying
          ? "Applying Enhance result"
          : enhanceStopFailed
            ? (effectiveRun.stopError || "Retry stopping this Enhance run")
            : "Stop Enhance run")
        : activeSpaceRuns >= MAX_SPACE_ENHANCE_RUNS
          ? `Enhance limit (${MAX_SPACE_ENHANCE_RUNS} per space) reached`
          : "Enhance this snippet (Small, Medium, or Large)");

  const originalDisabled = rowDisabled || !enabled || isRunning;
  const originalTip = rowDisabledTip
    ?? (isRunning
      ? "Wait for Enhance to finish"
      : showingOriginal
        ? "Showing original text — click to restore enhanced text"
        : "Restore original text before Enhance");

  const rightActions = v_flex().w(62).flex_none().gap(4)
    .child(rowActionPill({
      id: `editor-snippet-copy-${item.id}`,
      label: copied ? "Copied" : "COPY",
      t,
      hairline,
      active: copied,
      disabled: deleting,
      tip: deleting ? "Deleting snippet…" : "Copy snippet text to clipboard",
      onClick: (clickCx) => {
        if (copy.checking || (spaceKey && snippetDrafts.isDeleting(scratchDir, spaceKey, item.id))) return;
        const liveText = entry ? safeReadValue(entry.state, item.text) : (item.text ?? "");
        clickCx.write_to_clipboard(liveText);
        if (!copy.checking) {
          own.copiedId = item.id;
          try { own.copiedTimer?.cancel?.(); } catch { /* ignore */ }
          const timerOwner = own.asyncCx ?? clickCx;
          if (timerOwner?.timer?.after) {
            own.copiedTimer = timerOwner.timer.after(COPIED_FLASH_MS, () => {
              own.copiedTimer = null;
              if (own.copiedId === item.id) {
                own.copiedId = null;
                own.asyncCx?.notify?.();
              }
            });
          }
          clickCx.notify();
        }
      },
    }))
    .child(rowActionPill({
      id: `editor-snippet-enhance-${item.id}`,
      label: enhanceLabel,
      t,
      hairline,
      active: Boolean(effectiveRun),
      disabled: enhanceDisabled,
      tip: enhanceTip,
      onClick: (clickCx, e) => {
        if (copy.checking || enhanceDisabled) return;
        if (effectiveRun) {
          dispatchEnhance(clickCx, { type: "stop", snippetId: item.id, spaceKey });
          return;
        }
        openOverlay({
          mod: "nvim-editor",
          kind: "popup",
          frame: "none",
          width: ENHANCE_POPUP_WIDTH,
          height: ENHANCE_POPUP_HEIGHT,
          at: anchorFromEvent(e),
          props: {
            role: "enhance",
            snippetId: item.id,
            spaceKey,
          },
        });
      },
    }))
    .when(hasOriginal, (el) => el.child(rowActionPill({
      id: `editor-snippet-original-${item.id}`,
      label: "Original",
      t,
      hairline,
      active: showingOriginal,
      disabled: originalDisabled,
      tip: originalTip,
      onClick: (clickCx) => {
        if (copy.checking || originalDisabled) return;
        dispatchEnhance(clickCx, { type: "toggleOriginal", snippetId: item.id, spaceKey });
      },
    })));

  return h_flex().id(`editor-snippet-${item.id}`).w_full().min_w(0).gap(6).items_start()
    .child(leftGutter)
    .child(middleBox)
    .child(rightActions);
}

export function renderSnippets(copy, { t, mono, hairline, editor, ui }) {
  const own = ownOf(copy);
  const remoteOnly = Boolean(editor.space && !editor.key);
  const enabled = editor.features?.enabled !== false;
  const spaceKey = typeof editor.key === "string" && editor.key ? editor.key : null;
  const scratchDir = spaceKey ? normalizeDraftDir(editor.scratchDir) : null;
  const spaceName = editor.shell?.spaceName || editor.space || null;
  const snippets = editor.snippets ?? { items: [], loaded: false, error: null };
  const enhanceState = editor.enhance ?? { activeCount: 0, runs: {}, error: null };
  const activeRuns = enhanceState.runs && typeof enhanceState.runs === "object" ? enhanceState.runs : {};
  const activeSpaceRuns = typeof enhanceState.activeCount === "number" ? enhanceState.activeCount : Object.keys(activeRuns).length;
  const items = !remoteOnly && Array.isArray(snippets.items) ? snippets.items : [];
  const storeError = !remoteOnly && typeof snippets.error === "string" && snippets.error ? snippets.error : null;
  const enhanceError = !remoteOnly && typeof enhanceState.error === "string" && enhanceState.error
    ? enhanceState.error
    : null;
  const failedDrafts = !copy.checking && !remoteOnly && spaceKey
    ? snippetDrafts.listFailed(scratchDir, spaceKey)
    : [];
  const danger = t.ansi1 ?? t.blocked ?? t.accent;

  const checkedCount = items.filter((item) => item.checked === true).length;
  const canSendToEditor = !remoteOnly && enabled && checkedCount > 0;
  const atCap = items.length >= MAX_SNIPPETS;

  const countLabel = spaceName && !remoteOnly ? `${items.length} · ${spaceName}` : String(items.length);
  const toEditorTip = remoteOnly
    ? "Available on local spaces only"
    : !enabled
      ? "Editor is off"
      : checkedCount === 0
        ? "Check at least one snippet to insert into the scratch page"
        : `Insert ${checkedCount} checked ${checkedCount === 1 ? "snippet" : "snippets"} into the scratch page`;

  const failedSummary = failedDrafts.length === 1
    ? `1 unsaved snippet edit: ${failedDrafts[0].error || "Save failed"}`
    : `${failedDrafts.length} unsaved snippet edits failed to save.`;

  return v_flex().id("editor-snippets-section").w_full().min_w(0).gap(8)
    .child(h_flex().w_full().min_w(0).gap(6).items_center()
      .child(div().flex_none().text_size(hairline ? S.fontSize.label : 11).font_semibold().text_color(t.dim)
        .child(hairline ? "SNIPPETS" : "Snippets"))
      .child(div().flex_1().min_w(0).truncate().font_family(mono)
        .text_size(hairline ? S.fontSize.label : 10.5).text_color(t.muted)
        .child(countLabel))
      .child(ui.actionButton({
        id: "editor-snippets-to-editor",
        label: "Snippets to Editor",
        t,
        hairline,
        primary: true,
        disabled: !canSendToEditor,
        tip: toEditorTip,
        onClick: (clickCx) => {
          if (copy.checking || !canSendToEditor) return;
          runToEditor(copy, clickCx, ui, { spaceKey, dir: scratchDir });
        },
      })))
    .when(Boolean(storeError), (el) => el.child(
      ui.renderBanner("editor-snippets-error", storeError, t.ansi1 ?? t.blocked ?? t.foreground, t, hairline, null),
    ))
    .when(Boolean(enhanceError), (el) => el.child(
      h_flex().id("editor-enhance-error").w_full().min_w(0).px(8).py(5).gap(6).items_start()
        .rounded(hairline ? S.radius.card : 8)
        .bg(ui.alpha(danger, hairline ? "14" : "1f"))
        .border_1().border_color(ui.alpha(danger, "66"))
        .child(div().flex_1().min_w(0).whitespace_normal()
          .text_size(hairline ? S.fontSize.small : 11.5).text_color(hairline ? danger : t.foreground)
          .child(enhanceError))
        .when(!remoteOnly && enabled, (row) => row.child(
          div().id("editor-enhance-error-dismiss").flex_none().px(3)
            .text_size(12).text_color(t.muted).cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .tooltip("Dismiss Enhance error")
            .on_click((_e, clickCx) => {
              if (copy.checking) return;
              if (typeof ui?.runEnhance === "function") {
                ui.runEnhance(copy, clickCx, { type: "dismissError", spaceKey });
              } else {
                copy.enhance?.({ type: "dismissError", spaceKey });
              }
            })
            .child("×"),
        )),
    ))
    .when(failedDrafts.length > 0, (el) => el.child(
      h_flex().id("editor-snippets-unsaved-banner").w_full().min_w(0).px(8).py(5).gap(6).items_center()
        .rounded(hairline ? S.radius.card : 8)
        .bg(ui.alpha(danger, hairline ? "14" : "1f"))
        .border_1().border_color(ui.alpha(danger, "66"))
        .child(div().flex_1().min_w(0).whitespace_normal()
          .text_size(hairline ? S.fontSize.small : 11.5).text_color(hairline ? danger : t.foreground)
          .child(failedSummary))
        .child(ui.subtleButton({
          id: "editor-snippets-retry-all",
          label: "Retry save",
          t,
          hairline,
          disabled: false,
          tip: "Retry saving all unsaved snippet edits",
          onClick: (clickCx) => {
            flushAllDirtySnippets(copy, { force: true, spaceKey, dir: scratchDir }).then(() => {
              clickCx.notify();
            });
          },
        })),
    ))
    .when(items.length === 0, (el) => el.child(
      h_flex().w_full().min_w(0).py(4).gap(8).items_center()
        .child(div().flex_1().min_w(0).whitespace_normal()
          .text_size(hairline ? S.fontSize.small : 11.5).text_color(t.dim)
          .child(remoteOnly
            ? "Snippets are available on local spaces only."
            : "No snippets yet. Use Add to Snippets or add an empty box."))
        .when(!remoteOnly && enabled, (row) => row.child(
          ui.subtleButton({
            id: "editor-snippet-add-empty",
            label: "+ New",
            t,
            hairline,
            disabled: false,
            tip: "Add an empty snippet",
            onClick: (clickCx) => {
              if (copy.checking) return;
              ui.runSnippets(copy, clickCx, { type: "insert-below", afterId: null, spaceKey });
            },
          }),
        )),
    ))
    .children(items.map((item) => renderSnippetRow(item, {
      copy,
      own,
      t,
      mono,
      hairline,
      remoteOnly,
      enabled,
      spaceKey,
      scratchDir,
      atCap,
      activeRun: activeRuns[item.id] ?? null,
      activeSpaceRuns,
      ui,
    })));
}

// ---- Overlay role: "snippet-delete" ------------------------------------------------------------

export function initDeletePopup(copy, cx) {
  if (copy.checking) return;
  copy.own.handle = cx.focus_handle();
  copy.own.handle.focus();
}

export function renderDeletePopup(copy) {
  const t = theme();
  const hairline = isHairline();
  const p = copy.checking
    ? { overlay: "sample-overlay", snippetId: "s1", spaceKey: "sample" }
    : (props() ?? {});
  const danger = t.ansi1 ?? t.blocked ?? t.accent;
  const dangerInk = t.solid_foreground ?? t.background;

  const dismiss = () => {
    if (!copy.checking && p.overlay) closeOverlay(p.overlay);
  };
  const confirmDelete = () => {
    if (!copy.checking && p.snippetId) {
      const action = { type: "delete", id: p.snippetId, spaceKey: p.spaceKey ?? null };
      if (p.dir) action.dir = p.dir;
      copy.snippets(action);
    }
    dismiss();
  };

  return v_flex().id("editor-snippet-delete-popup")
    .when(Boolean(copy.own.handle), (el) => el.track_focus(copy.own.handle))
    .w_full().p(hairline ? 10 : 12).gap(10)
    .rounded(hairline ? S.radius.card : 10)
    .border_1().border_color(danger)
    .bg(t.popover)
    .text_color(t.foreground)
    .on_key_down((e, keyCx) => {
      if (e?.key === "escape") {
        keyCx.stop_propagation();
        dismiss();
      }
    })
    .child(div().text_size(hairline ? S.fontSize.body : 12.5).font_semibold().text_color(t.foreground)
      .child("Delete this snippet?"))
    .child(h_flex().w_full().gap(6).items_center().justify_end()
      .child(h_flex().id("editor-snippet-delete-keep")
        .h(hairline ? S.controlHeight : 24).px(10).flex_none().items_center().justify_center()
        .rounded(hairline ? S.radius.control : 999)
        .border_1().border_color(t.input).bg(t.raised)
        .text_size(hairline ? S.fontSize.small : 11).font_medium().text_color(t.foreground)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click(() => dismiss())
        .child("Keep"))
      .child(h_flex().id("editor-snippet-delete-confirm")
        .h(hairline ? S.controlHeight : 24).px(10).flex_none().items_center().justify_center()
        .rounded(hairline ? S.radius.control : 999)
        .bg(danger).text_color(dangerInk)
        .text_size(hairline ? S.fontSize.small : 11).font_semibold()
        .cursor_pointer().hover((s) => s.opacity(0.9))
        .on_click(() => confirmDelete())
        .child("Delete")));
}

export function closeDeletePopup() {}

// ---- Overlay role: "enhance" -------------------------------------------------------------------

function monoFont() {
  try {
    const f = settings()?.font_family;
    if (typeof f === "string" && f) return f;
  } catch { /* settings unavailable */ }
  return "JetBrains Mono";
}

export function initEnhancePopup(copy, cx) {
  if (copy.checking) return;
  copy.own.handle = cx.focus_handle();
  copy.own.handle.focus();
}

export function renderEnhancePopup(copy) {
  const t = theme();
  const hairline = isHairline();
  const mono = monoFont();
  const p = copy.checking
    ? { overlay: "sample-enhance-overlay", snippetId: "s1", spaceKey: "sample" }
    : (props() ?? {});
  const editor = copy?.editor ?? {};
  const remoteOnly = Boolean(editor.space && !editor.key);
  const enabled = editor.features?.enabled !== false;
  const enhanceState = editor.enhance ?? { activeCount: 0, runs: {}, error: null };
  const activeRuns = enhanceState.runs && typeof enhanceState.runs === "object" ? enhanceState.runs : {};
  const activeSpaceRuns = typeof enhanceState.activeCount === "number"
    ? enhanceState.activeCount
    : Object.keys(activeRuns).length;
  const snippetItem = Array.isArray(editor.snippets?.items)
    ? editor.snippets.items.find((s) => s.id === p.snippetId) ?? null
    : null;
  const snippetRunning = Boolean(
    p.snippetId && (activeRuns[p.snippetId] || (snippetItem?.run?.status === "running" && snippetItem.run.delivered !== true)),
  );
  const popup = buildEnhancePopup({
    modelChoice: editor.model?.choice ?? DEFAULT_MODEL_CHOICE,
    caps: editor.model?.caps ?? DEFAULT_CAPS,
    activeSpaceRuns,
    snippetRunning,
    remoteOnly: remoteOnly || !enabled,
  });

  const warnColor = t.blocked ?? t.ansi3 ?? t.accent;
  const dismiss = () => {
    if (!copy.checking && p.overlay) closeOverlay(p.overlay);
  };
  const startLevel = (level) => {
    dismiss();
    if (!copy.checking && p.snippetId && (level === "small" || level === "medium" || level === "large")) {
      Promise.resolve(copy.enhance?.({
        type: "start",
        snippetId: p.snippetId,
        level,
        spaceKey: p.spaceKey ?? editor.key ?? null,
      })).catch(() => {});
    }
  };

  return v_flex().id("editor-enhance-popup")
    .when(Boolean(copy.own.handle), (el) => el.track_focus(copy.own.handle))
    .w_full().p(hairline ? 8 : 10).gap(hairline ? 6 : 8)
    .rounded(hairline ? S.radius.card : 10)
    .border_1().border_color(t.accent)
    .bg(t.popover)
    .text_color(t.foreground)
    .on_key_down((e, keyCx) => {
      if (e?.key === "escape") {
        keyCx.stop_propagation();
        dismiss();
      }
    })
    .child(h_flex().w_full().min_w(0).gap(6).items_center()
      .child(div().flex_none().text_size(hairline ? S.fontSize.body : 12).font_semibold().text_color(t.foreground)
        .child("Enhance"))
      .child(div().flex_1().min_w(0).truncate().font_family(mono)
        .text_size(hairline ? S.fontSize.label : 10).text_color(t.muted)
        .child(popup.modelLabel)))
    .when(Boolean(popup.agyNote), (el) => el.child(
      div().id("editor-enhance-agy-note").w_full().px(6).py(3)
        .rounded(hairline ? S.radius.chip : 6)
        .bg(alphaColor(warnColor, hairline ? "14" : "1f"))
        .border_1().border_color(alphaColor(warnColor, "66"))
        .text_size(hairline ? S.fontSize.label : 10).text_color(warnColor)
        .child(popup.agyNote),
    ))
    .children(popup.options.map((opt) => {
      const card = v_flex().id(`editor-enhance-opt-${opt.level}`)
        .w_full().min_w(0).px(8).py(6).gap(2)
        .rounded(hairline ? S.radius.card : 8)
        .border_1()
        .when(Boolean(opt.disabledReason), (el) => el.tooltip(opt.disabledReason))
        .child(h_flex().w_full().min_w(0).gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate()
            .text_size(hairline ? S.fontSize.body : 12).font_semibold()
            .text_color(opt.disabled ? t.dim : t.foreground)
            .child(opt.label))
          .child(div().flex_none().px(5).py(1)
            .rounded(hairline ? S.radius.chip : 999)
            .border_1().border_color(t.border).bg(t.surface)
            .font_family(mono).text_size(hairline ? S.fontSize.label : 9.5)
            .text_color(opt.disabled ? t.dim : t.muted)
            .child(opt.capLabel)))
        .child(div().w_full().min_w(0).whitespace_normal()
          .text_size(hairline ? S.fontSize.label : 10.5)
          .text_color(opt.disabled ? t.dim : t.muted)
          .child(`${opt.summary} · ${opt.where}`))
        .when(Boolean(opt.warning), (el) => el.child(
          div().id(`editor-enhance-warn-${opt.level}`).w_full().min_w(0).whitespace_normal()
            .text_size(hairline ? S.fontSize.label : 10).text_color(warnColor)
            .child(opt.warning),
        ))
        .when(opt.disabled && Boolean(opt.disabledReason), (el) => el.child(
          div().id(`editor-enhance-note-${opt.level}`).w_full().min_w(0).whitespace_normal()
            .text_size(hairline ? S.fontSize.label : 10).text_color(t.dim)
            .child(opt.disabledReason),
        ));

      if (opt.disabled) {
        return card.border_color(t.border).bg(hairline ? t.canvas : t.surface).opacity(0.6).cursor_default();
      }
      return card.border_color(t.border).bg(t.surface).cursor_pointer()
        .hover((s) => s.bg(t.hover).border_color(t.accent))
        .on_click((_e, clickCx) => {
          clickCx.stop_propagation();
          startLevel(opt.level);
        });
    }));
}

export function closeEnhancePopup() {}
