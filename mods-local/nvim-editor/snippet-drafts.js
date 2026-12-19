// snippet-drafts.js: shared in-memory draft registry for snippet edits, decoupled from view
// instance state so unacknowledged/failed drafts survive view refreshes, space switches, and
// any close order between `side` and `sync`. Pure (no import of "herdr" or "gpui-kit").
import { DEFAULT_SNIPPET_HEIGHT, clampSnippetHeight } from "../_lib/editor/snippets.js";

export function normalizeDraftDir(dir) {
  if (typeof dir !== "string" || !dir) return null;
  return dir.replace(/\/+$/, "") || "/";
}

export function draftKeyOf(dir, spaceKey, id) {
  return `${normalizeDraftDir(dir) ?? ""}\0${String(spaceKey ?? "")}\0${String(id ?? "")}`;
}

/**
 * Creates a draft registry tracking per-snippet unsaved edits keyed by `(dir, spaceKey, id)`.
 * Each draft keeps a monotonic `rev`, `submittedRev`, `ackedRev`, `baseText`, `draftText`,
 * `inFlight`, `failed`, and `error`.
 */
export function createDraftRegistry() {
  const drafts = new Map();
  const deleting = new Map();
  const deleteEpochs = new Map();
  const listeners = new Set();

  function emit() {
    for (const fn of [...listeners]) {
      try { fn(); } catch { /* listener error */ }
    }
  }

  function isDeleting(dir, spaceKey, id) {
    if (!spaceKey || !id) return false;
    const rec = deleting.get(draftKeyOf(dir, spaceKey, id));
    return Boolean(rec && rec.tokens.size > 0);
  }

  function heldDeleteDraft(dir, spaceKey, id) {
    if (!spaceKey || !id) return null;
    const rec = deleting.get(draftKeyOf(dir, spaceKey, id));
    return rec && rec.tokens.size > 0 && !rec.succeeded ? rec.held : null;
  }

  function deleteEpoch(dir, spaceKey, id) {
    if (!spaceKey || !id) return 0;
    return deleteEpochs.get(draftKeyOf(dir, spaceKey, id)) ?? 0;
  }

  function beginDelete(dir, spaceKey, id) {
    if (!spaceKey || !id) return null;
    const cleanDir = normalizeDraftDir(dir);
    const key = draftKeyOf(cleanDir, spaceKey, id);
    deleteEpochs.set(key, (deleteEpochs.get(key) ?? 0) + 1);
    const heldNow = drafts.get(key) ?? null;
    if (heldNow) {
      heldNow.discarded = true;
      heldNow.restoredFromDelete = false;
      drafts.delete(key);
    }
    let rec = deleting.get(key);
    if (!rec) {
      rec = { tokens: new Set(), held: heldNow, succeeded: false };
      deleting.set(key, rec);
    } else if (heldNow && !rec.held) {
      rec.held = heldNow;
    }
    const token = { key, dir: cleanDir, spaceKey, id, active: true };
    rec.tokens.add(token);
    emit();
    return token;
  }

  function finishDelete(token) {
    if (!token || !token.active) return;
    token.active = false;
    const rec = deleting.get(token.key);
    if (rec) {
      rec.succeeded = true;
      rec.held = null;
      rec.tokens.delete(token);
      if (rec.tokens.size === 0) deleting.delete(token.key);
    }
    emit();
  }

  function abortDelete(token) {
    if (!token || !token.active) return;
    token.active = false;
    const rec = deleting.get(token.key);
    if (rec) {
      rec.tokens.delete(token);
      if (rec.tokens.size === 0) {
        deleting.delete(token.key);
        if (!rec.succeeded && rec.held && !drafts.has(token.key)) {
          rec.held.discarded = false;
          rec.held.restoredFromDelete = true;
          drafts.set(token.key, rec.held);
        }
      }
    }
    emit();
  }

  function get(dir, spaceKey, id) {
    if (!spaceKey || !id) return null;
    return drafts.get(draftKeyOf(dir, spaceKey, id)) ?? null;
  }

  function has(dir, spaceKey, id) {
    return get(dir, spaceKey, id) !== null;
  }

  function listAll() {
    return [...drafts.values()].filter((d) => !d.discarded);
  }

  function listForSpace(dir, spaceKey) {
    if (!spaceKey) return [];
    const wantDir = dir === undefined ? undefined : normalizeDraftDir(dir);
    return listAll().filter((d) => d.spaceKey === spaceKey && (wantDir === undefined || d.dir === wantDir));
  }

  function listFailed(dir, spaceKey) {
    return listForSpace(dir, spaceKey).filter((d) => d.failed === true);
  }

  function recordChange({ dir = null, spaceKey, id, baseText = "", draftText = "", checked, height }) {
    if (typeof spaceKey !== "string" || !spaceKey || typeof id !== "string" || !id) return null;
    const cleanDir = normalizeDraftDir(dir);
    if (isDeleting(cleanDir, spaceKey, id)) return null;
    const key = draftKeyOf(cleanDir, spaceKey, id);
    const text = typeof draftText === "string" ? draftText : "";
    const base = typeof baseText === "string" ? baseText : "";
    const existing = drafts.get(key);

    if (!existing) {
      if (text === base) return null;
      const draft = {
        key,
        dir: cleanDir,
        spaceKey,
        id,
        baseText: base,
        draftText: text,
        rev: 1,
        submittedRev: 0,
        ackedRev: 0,
        inFlight: null,
        flushPending: false,
        failed: false,
        error: null,
        checked: checked === true,
        height: clampSnippetHeight(height ?? DEFAULT_SNIPPET_HEIGHT),
        conflict: null,
        discarded: false,
        restoredFromDelete: false,
      };
      drafts.set(key, draft);
      emit();
      return draft;
    }

    existing.discarded = false;
    existing.restoredFromDelete = false;
    if (typeof checked === "boolean") existing.checked = checked;
    if (typeof height === "number" && Number.isFinite(height)) existing.height = clampSnippetHeight(height);

    // If user typed back to the exact known disk text while nothing is in flight or failed, clear cleanly.
    if (!existing.inFlight && !existing.failed && text === existing.baseText) {
      existing.draftText = text;
      existing.ackedRev = existing.rev;
      drafts.delete(key);
      emit();
      return null;
    }

    if (text === existing.draftText && !existing.failed) {
      return existing;
    }
    existing.draftText = text;
    existing.rev += 1;
    existing.failed = false;
    existing.error = null;
    emit();
    return existing;
  }

  function recordPendingDeleteChange({ dir = null, spaceKey, id, baseText = "", draftText = "", checked, height }) {
    if (typeof spaceKey !== "string" || !spaceKey || typeof id !== "string" || !id) return null;
    const cleanDir = normalizeDraftDir(dir);
    const key = draftKeyOf(cleanDir, spaceKey, id);
    const rec = deleting.get(key);
    if (!rec || rec.tokens.size === 0 || rec.succeeded) return null;
    const text = typeof draftText === "string" ? draftText : "";
    const base = typeof baseText === "string" ? baseText : "";
    const existing = rec.held;

    if (!existing) {
      if (text === base) return null;
      const held = {
        key,
        dir: cleanDir,
        spaceKey,
        id,
        baseText: base,
        draftText: text,
        rev: 1,
        submittedRev: 0,
        ackedRev: 0,
        inFlight: null,
        flushPending: false,
        failed: false,
        error: null,
        checked: checked === true,
        height: clampSnippetHeight(height ?? DEFAULT_SNIPPET_HEIGHT),
        conflict: null,
        discarded: true,
        restoredFromDelete: false,
      };
      rec.held = held;
      emit();
      return held;
    }

    existing.discarded = true;
    existing.restoredFromDelete = false;
    if (typeof checked === "boolean") existing.checked = checked;
    if (typeof height === "number" && Number.isFinite(height)) existing.height = clampSnippetHeight(height);

    // If user typed back to the exact known disk text while nothing is in flight or failed, clear cleanly.
    if (!existing.inFlight && !existing.failed && text === existing.baseText) {
      existing.draftText = text;
      existing.ackedRev = existing.rev;
      rec.held = null;
      emit();
      return null;
    }

    if (text === existing.draftText && !existing.failed) {
      return existing;
    }
    existing.draftText = text;
    existing.rev += 1;
    existing.failed = false;
    existing.error = null;
    emit();
    return existing;
  }

  function updateMeta(dir, spaceKey, id, { checked, height } = {}) {
    const existing = get(dir, spaceKey, id);
    if (!existing) return;
    if (typeof checked === "boolean") existing.checked = checked;
    if (typeof height === "number" && Number.isFinite(height)) existing.height = clampSnippetHeight(height);
  }

  function take(dir, spaceKey, id) {
    if (!spaceKey || !id) return null;
    const key = draftKeyOf(dir, spaceKey, id);
    const existing = drafts.get(key) ?? null;
    if (!existing) return null;
    existing.discarded = true;
    drafts.delete(key);
    emit();
    return existing;
  }

  function restore(draft) {
    if (!draft || typeof draft.key !== "string") return;
    draft.discarded = false;
    drafts.set(draft.key, draft);
    emit();
  }

  function discard(dir, spaceKey, id) {
    return take(dir, spaceKey, id);
  }

  async function flushDraft(draft, saveFn, { force = false } = {}) {
    if (!draft || draft.discarded || isDeleting(draft.dir, draft.spaceKey, draft.id)) {
      return { ok: true, skipped: true };
    }

    while (draft.inFlight) {
      draft.flushPending = true;
      const prev = await draft.inFlight;
      if (draft.discarded || isDeleting(draft.dir, draft.spaceKey, draft.id)) {
        return { ok: true, skipped: true };
      }
      if (draft.rev <= draft.ackedRev && !draft.failed) return prev;
      if (draft.failed && draft.rev === draft.submittedRev && !force) return prev;
    }

    if (draft.discarded || isDeleting(draft.dir, draft.spaceKey, draft.id)) {
      return { ok: true, skipped: true };
    }

    if (draft.rev <= draft.ackedRev && !draft.failed) {
      if (drafts.get(draft.key) === draft) {
        drafts.delete(draft.key);
        emit();
      }
      return { ok: true, skipped: true };
    }

    if (draft.failed && draft.rev === draft.submittedRev && !force) {
      return { ok: false, error: draft.error || "Could not save snippet" };
    }

    const runSave = async () => {
      const submittedRev = draft.rev;
      const submittedText = draft.draftText;
      const submittedBase = draft.baseText;
      draft.submittedRev = submittedRev;
      draft.flushPending = false;
      draft.failed = false;
      draft.error = null;
      emit();

      const payload = {
        type: "update-text",
        id: draft.id,
        text: submittedText,
        baseText: submittedBase,
        spaceKey: draft.spaceKey,
        checked: draft.checked,
        height: draft.height,
      };
      if (draft.dir) payload.dir = draft.dir;

      let res;
      try {
        res = await saveFn(payload);
      } catch (error) {
        res = { ok: false, error: String(error?.message ?? error) };
      }

      if (draft.discarded) return { ok: true, skipped: true };
      if (res && res.ok === true && res.skipped === true) {
        emit();
        return res;
      }

      if (res && res.ok === true) {
        draft.ackedRev = Math.max(draft.ackedRev, submittedRev);
        draft.failed = false;
        draft.error = null;
        draft.restoredFromDelete = false;
        const savedText = typeof res.savedText === "string" ? res.savedText : submittedText;
        if (res.conflict === "forked" || res.conflict === "recreated") {
          if (draft.rev === submittedRev) {
            draft.conflict = res.conflict;
            if (drafts.get(draft.key) === draft) drafts.delete(draft.key);
          } else if (typeof res.createdId === "string" && res.createdId) {
            // Re-target subsequent in-flight edits onto the newly created snippet so we never fork twice.
            if (drafts.get(draft.key) === draft) drafts.delete(draft.key);
            draft.id = res.createdId;
            draft.key = draftKeyOf(draft.dir, draft.spaceKey, draft.id);
            draft.baseText = savedText;
            draft.conflict = null;
            drafts.set(draft.key, draft);
          }
        } else {
          draft.baseText = savedText;
          draft.conflict = null;
          if (draft.rev === submittedRev) {
            if (drafts.get(draft.key) === draft) drafts.delete(draft.key);
          }
        }
        emit();
        return res;
      }

      draft.failed = true;
      draft.error = (res && typeof res.error === "string" && res.error)
        ? res.error
        : "Could not save snippet";
      emit();
      return { ok: false, error: draft.error, code: res?.code };
    };

    const promise = runSave().finally(() => {
      if (draft.inFlight === promise) draft.inFlight = null;
    });
    draft.inFlight = promise;
    const result = await promise;

    const retargeted = (result.conflict === "forked" || result.conflict === "recreated")
      && typeof result.createdId === "string"
      && Boolean(result.createdId);
    if (!draft.discarded && !isDeleting(draft.dir, draft.spaceKey, draft.id)
      && draft.rev > draft.ackedRev && result.ok && !result.skipped
      && (draft.flushPending || retargeted)) {
      return flushDraft(draft, saveFn, { force });
    }
    return result;
  }

  async function flushMatching(predicate, saveFn, { force = false } = {}) {
    const failedAtRev = new Map();
    let saved = 0;
    let failed = 0;
    let firstError = null;

    for (;;) {
      const candidates = listAll().filter((d) => {
        if (!predicate(d)) return false;
        if (d.rev <= d.ackedRev && !d.failed) return false;
        if (failedAtRev.get(d.key) === d.rev) return false;
        return true;
      });
      if (candidates.length === 0) break;

      for (const draft of candidates) {
        const res = await flushDraft(draft, saveFn, { force });
        if (res.ok) {
          if (!res.skipped) saved += 1;
        } else {
          failed += 1;
          failedAtRev.set(draft.key, draft.rev);
          if (!firstError) firstError = res.error || "Could not save snippet";
        }
      }
    }

    return failed === 0
      ? { ok: true, saved, failed: 0 }
      : { ok: false, saved, failed, error: firstError };
  }

  function subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }

  function clear() {
    drafts.clear();
    deleting.clear();
    deleteEpochs.clear();
    emit();
  }

  return {
    get,
    has,
    isDeleting,
    heldDeleteDraft,
    deleteEpoch,
    beginDelete,
    finishDelete,
    abortDelete,
    listAll,
    listForSpace,
    listFailed,
    recordChange,
    recordPendingDeleteChange,
    updateMeta,
    take,
    restore,
    discard,
    flushDraft,
    flushMatching,
    subscribe,
    clear,
  };
}

/** Module-level draft registry shared between `views/snippets.js` and `sync.js`. */
export const snippetDrafts = createDraftRegistry();
