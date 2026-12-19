// snippet-store.js: persistent `<scratch dir>/snippets.json` store with atomic CAS writes,
// read-reapply-write conflict retries, folder watch filtering, and transaction-safe mark/editor
// flows. No import of "herdr" or "gpui-kit": callers inject host functions so Node tests load it.
import { CONFLICT_RETRIES, STORE_FILE, storePathOf } from "../_lib/editor/scratch.js";
import {
  DEFAULT_SNIPPET_HEIGHT,
  MAX_STORE_BYTES,
  applySpaceChatOp,
  applySpaceSnippetOp,
  chatForSpace,
  createSnippet,
  createSnippetId,
  fitSpaceChatToStoreLimit,
  formatMarkSnippet,
  joinCheckedSnippets,
  parseSnippetsDoc,
  serializeSnippetsDoc,
  snippetsForSpace,
  utf8ByteLength,
} from "../_lib/editor/snippets.js";

const trimmed = (path) => String(path ?? "").replace(/\/+$/, "") || "/";
const isAbsolutePath = (path) => typeof path === "string" && /^\/[^\0\r\n]*$/.test(path);

function isConflictError(error) {
  const msg = String(error?.message ?? error ?? "");
  return /file changed (outside|while saving)|file exists|EEXIST|stale/i.test(msg);
}

/** True when a `watchFolder(scratchDir)` batch may have affected `<scratchDir>/snippets.json`. */
export function isStoreWatchEvent(changed, dir) {
  if (!Array.isArray(changed) || changed.length === 0 || !isAbsolutePath(dir)) return false;
  const cleanDir = trimmed(dir);
  const storePath = storePathOf(cleanDir);
  const suffix = `/${STORE_FILE}`;
  for (const raw of changed) {
    if (typeof raw !== "string" || !raw) continue;
    const p = trimmed(raw);
    if (p === storePath || p === cleanDir) return true;
    // Handles symlinked scratch directories where the watcher reports canonical paths.
    if (p.endsWith(suffix)) {
      const parent = p.slice(0, -suffix.length);
      if (parent && !parent.slice(cleanDir.length).includes("/")) return true;
    }
  }
  return false;
}

/**
 * Creates a persistent snippet store backed by `<dir>/snippets.json`.
 * Host dependencies (`readTextFile`, `writeTextFile`, `exec`, `onChange`) are injected.
 */
export function createSnippetStore({ readTextFile, writeTextFile, exec, onChange = () => {} }) {
  let activeDir = null;
  let opGen = 0;
  let rawText = undefined;
  let doc = { v: 1, spaces: {} };
  let loaded = false;
  let lastError = null;
  let queue = Promise.resolve();

  function setActiveDir(dir) {
    const clean = isAbsolutePath(dir) ? trimmed(dir) : null;
    if (clean !== activeDir) {
      activeDir = clean;
      rawText = undefined;
      doc = { v: 1, spaces: {} };
      loaded = false;
      lastError = null;
      return true;
    }
    return false;
  }

  function stateFor(spaceKey, dir) {
    if (!spaceKey || !isAbsolutePath(dir)) {
      return { items: [], loaded: false, error: null };
    }
    const clean = trimmed(dir);
    if (clean !== activeDir) {
      return { items: [], loaded: false, error: null };
    }
    return {
      items: snippetsForSpace(doc, spaceKey),
      loaded,
      error: lastError,
    };
  }

  function chatFor(spaceKey, dir) {
    if (!spaceKey || !isAbsolutePath(dir)) {
      return { messages: [], loaded: false, error: null };
    }
    const clean = trimmed(dir);
    if (clean !== activeDir) {
      return { messages: [], loaded: false, error: null };
    }
    return {
      messages: chatForSpace(doc, spaceKey),
      loaded,
      error: lastError,
    };
  }

  function runningSnippets(dir) {
    if (!isAbsolutePath(dir)) return [];
    const clean = trimmed(dir);
    if (clean !== activeDir || !loaded || lastError) return [];
    const out = [];
    for (const [sKey, entry] of Object.entries(doc?.spaces ?? {})) {
      if (!entry || typeof entry !== "object" || !Array.isArray(entry.snippets)) continue;
      const items = snippetsForSpace(doc, sKey);
      for (const snippet of items) {
        if (snippet?.run?.status === "running" && snippet.run.delivered !== true) {
          out.push({
            spaceKey: sKey,
            spaceName: typeof entry.name === "string" && entry.name ? entry.name : sKey,
            snippet,
          });
        }
      }
    }
    return out;
  }

  async function load(dir) {
    if (!isAbsolutePath(dir)) {
      return { ok: false, invalid: false, error: "Invalid scratch directory" };
    }
    const clean = trimmed(dir);
    const dirChanged = setActiveDir(clean);
    const myGen = ++opGen;
    const storePath = storePathOf(clean);
    let raw;
    try {
      raw = await readTextFile(storePath);
    } catch (error) {
      const msg = `Could not read ${STORE_FILE}: ${error?.message ?? error}`;
      if (clean !== activeDir || myGen !== opGen) {
        return { ok: false, invalid: false, stale: true, error: msg };
      }
      const changed = dirChanged || !loaded || lastError !== msg;
      loaded = true;
      lastError = msg;
      if (changed) onChange();
      return { ok: false, invalid: false, error: msg };
    }

    if (clean !== activeDir || myGen !== opGen) {
      return { ok: true, stale: true, changed: false };
    }

    if (!dirChanged && loaded && raw === rawText && lastError === null) {
      return { ok: true, changed: false };
    }

    const parsed = parseSnippetsDoc(raw, storePath);
    if (!parsed.ok) {
      const changed = dirChanged || !loaded || raw !== rawText || lastError !== parsed.error;
      rawText = raw;
      doc = { v: 1, spaces: {} };
      loaded = true;
      lastError = parsed.error;
      if (changed) onChange();
      return { ok: false, invalid: true, error: parsed.error };
    }

    const changed = dirChanged || !loaded || raw !== rawText || lastError !== null;
    rawText = raw;
    doc = parsed.doc;
    loaded = true;
    lastError = null;
    if (changed) onChange();
    return { ok: true, changed };
  }

  async function ensureDir(dir) {
    if (typeof exec !== "function") return { ok: true };
    try {
      const res = await exec("mkdir", ["-p", "--", dir]);
      if (res?.code !== 0) {
        const detail = String(res?.stderr ?? "").trim() || "mkdir failed";
        return { ok: false, error: `Could not create scratch folder ${dir}: ${detail}` };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: `Could not create scratch folder ${dir}: ${error?.message ?? error}` };
    }
  }

  async function mutateNow({ dir, spaceKey, spaceName = null, op, shouldAbort = null, prepareOp = null }) {
    const aborted = () => typeof shouldAbort === "function" && shouldAbort() === true;
    if (aborted()) {
      return { ok: true, skipped: true, changed: false };
    }
    if (!isAbsolutePath(dir)) {
      return { ok: false, invalid: false, error: "Invalid scratch directory" };
    }
    if (typeof spaceKey !== "string" || !spaceKey) {
      return { ok: false, invalid: false, error: "Invalid space key" };
    }
    const cleanDir = trimmed(dir);
    const storePath = storePathOf(cleanDir);
    if (activeDir === null) activeDir = cleanDir;
    const effectiveOp = op?.type === "update-text" && !op.conflictId
      ? { ...op, conflictId: createSnippetId() }
      : op?.type === "enhance-finish" && !op.insertedId
        ? { ...op, insertedId: createSnippetId() }
        : op;

    for (let attempt = 0; attempt < CONFLICT_RETRIES; attempt += 1) {
      if (aborted()) {
        return { ok: true, skipped: true, changed: false };
      }
      let raw;
      try {
        raw = await readTextFile(storePath);
      } catch (error) {
        const msg = `Could not read ${STORE_FILE}: ${error?.message ?? error}`;
        return { ok: false, invalid: false, error: msg };
      }
      if (aborted()) {
        return { ok: true, skipped: true, changed: false };
      }

      const parsed = parseSnippetsDoc(raw, storePath);
      if (!parsed.ok) {
        if (cleanDir === activeDir) {
          opGen += 1;
          rawText = raw;
          doc = { v: 1, spaces: {} };
          loaded = true;
          lastError = parsed.error;
          onChange();
        }
        return { ok: false, invalid: true, error: parsed.error };
      }

      const computeStep = (candidateOp) => {
        const isChatOp = typeof candidateOp?.type === "string" && candidateOp.type.startsWith("chat-");
        const applied = isChatOp
          ? applySpaceChatOp(parsed.doc, { spaceKey, spaceName, op: candidateOp })
          : applySpaceSnippetOp(parsed.doc, { spaceKey, spaceName, op: candidateOp });
        if (!applied.ok) {
          return {
            done: true,
            result: {
              ok: false,
              invalid: false,
              code: applied.code,
              ...(applied.conflict ? { conflict: true } : {}),
              error: applied.error,
            },
          };
        }

        if (!applied.changed) {
          if (cleanDir === activeDir) {
            const updated = !loaded || rawText !== raw || lastError !== null;
            opGen += 1;
            rawText = raw;
            doc = parsed.doc;
            loaded = true;
            lastError = null;
            if (updated) onChange();
          }
          return {
            done: true,
            result: {
              ok: true,
              changed: false,
              ...(isChatOp ? { messages: applied.messages } : { items: applied.items, truncated: applied.truncated === true }),
              ...(applied.savedText !== undefined ? { savedText: applied.savedText } : {}),
              ...(applied.alreadyDelivered ? { alreadyDelivered: true } : {}),
            },
          };
        }

        let nextDoc = applied.doc;
        let nextText;
        let chatTrimmed = 0;
        if (isChatOp) {
          const fitted = fitSpaceChatToStoreLimit(nextDoc, spaceKey, {
            maxBytes: MAX_STORE_BYTES,
            requireNonEmpty: candidateOp.type === "chat-append",
          });
          if (!fitted.ok) {
            return {
              done: true,
              result: {
                ok: false,
                invalid: false,
                code: fitted.code,
                error: fitted.error,
              },
            };
          }
          nextDoc = fitted.doc;
          nextText = fitted.text;
          chatTrimmed = fitted.trimmed;
        } else {
          nextText = serializeSnippetsDoc(nextDoc);
          const nextBytes = utf8ByteLength(nextText);
          if (nextBytes > MAX_STORE_BYTES) {
            return {
              done: true,
              result: {
                ok: false,
                invalid: false,
                code: "size",
                error: `${STORE_FILE} would exceed the 1 MiB file limit (${nextBytes} bytes). Shorten or remove a snippet first.`,
              },
            };
          }
        }

        if (nextText === raw) {
          if (cleanDir === activeDir) {
            opGen += 1;
            rawText = raw;
            doc = nextDoc;
            loaded = true;
            lastError = null;
            onChange();
          }
          return {
            done: true,
            result: {
              ok: true,
              changed: false,
              ...(isChatOp
                ? { messages: chatForSpace(nextDoc, spaceKey), trimmed: chatTrimmed }
                : { items: applied.items, truncated: applied.truncated === true }),
              ...(applied.savedText !== undefined ? { savedText: applied.savedText } : {}),
            },
          };
        }

        return { done: false, isChatOp, applied, nextDoc, nextText, chatTrimmed };
      };

      let attemptOp = typeof prepareOp === "function"
        ? (prepareOp(effectiveOp, { attempt, doc: parsed.doc, preWrite: false }) ?? effectiveOp)
        : effectiveOp;
      let step = computeStep(attemptOp);
      if (step.done) return step.result;

      const made = await ensureDir(cleanDir);
      if (!made.ok) {
        return { ok: false, invalid: false, error: made.error };
      }
      if (aborted()) {
        return { ok: true, skipped: true, changed: false };
      }

      if (typeof prepareOp === "function") {
        const recheckedOp = prepareOp(effectiveOp, { attempt, doc: parsed.doc, preWrite: true }) ?? attemptOp;
        if (recheckedOp !== attemptOp && Boolean(recheckedOp.editedLocally) !== Boolean(attemptOp.editedLocally)) {
          attemptOp = recheckedOp;
          step = computeStep(attemptOp);
          if (step.done) return step.result;
        }
      }

      const { isChatOp, applied, nextDoc, nextText, chatTrimmed } = step;

      try {
        await writeTextFile(storePath, nextText, raw);
        if (cleanDir === activeDir) {
          opGen += 1;
          rawText = nextText;
          doc = nextDoc;
          loaded = true;
          lastError = null;
          onChange();
        }
        return {
          ok: true,
          changed: true,
          ...(isChatOp
            ? { messages: chatForSpace(nextDoc, spaceKey), trimmed: chatTrimmed }
            : { items: applied.items, truncated: applied.truncated === true }),
          ...(applied.savedText !== undefined ? { savedText: applied.savedText } : {}),
          ...(applied.conflict ? { conflict: applied.conflict } : {}),
          ...(applied.createdId ? { createdId: applied.createdId } : {}),
          ...(applied.targetId ? { targetId: applied.targetId } : {}),
          ...(applied.mode ? { mode: applied.mode } : {}),
          ...(applied.notice ? { notice: applied.notice } : {}),
        };
      } catch (error) {
        if (isConflictError(error) && attempt + 1 < CONFLICT_RETRIES) continue;
        return {
          ok: false,
          invalid: false,
          error: `Could not save ${STORE_FILE}: ${error?.message ?? error}`,
        };
      }
    }

    return {
      ok: false,
      invalid: false,
      error: `Could not save ${STORE_FILE}: repeated conflicts`,
    };
  }

  function mutate(params) {
    const task = queue.catch(() => {}).then(() => mutateNow(params));
    queue = task;
    return task;
  }

  async function drain() {
    let cur = queue;
    for (;;) {
      await cur.catch(() => {});
      if (queue === cur) break;
      cur = queue;
    }
  }

  return {
    stateFor,
    chatFor,
    runningSnippets,
    load,
    mutate,
    drain,
    currentDir: () => activeDir,
  };
}

/**
 * Captures marks (or current visual selection / Pickr block) from Neovim via `marks_full`,
 * formats and persists them to `snippets.json`, and ONLY after disk write succeeds clears
 * the exact consumed mark IDs in Neovim.
 */
export async function addMarksToSnippets({
  store,
  ask,
  dir,
  spaceKey,
  spaceName,
  fallbackCwd = "",
  makeId = createSnippetId,
}) {
  const reply = await ask({ op: "marks_full" });
  if (reply?.error) {
    return { ok: false, busy: reply.error === "busy", error: reply.error };
  }
  const items = Array.isArray(reply?.items) ? reply.items : [];
  if (items.length === 0) {
    return { ok: false, empty: true, error: "No marks or selected block to add to Snippets." };
  }
  const cwd = typeof reply.cwd === "string" && reply.cwd ? reply.cwd : fallbackCwd;
  const newSnippets = items.map((item) => createSnippet({
    id: makeId(),
    text: formatMarkSnippet(item, cwd),
    checked: true,
    height: DEFAULT_SNIPPET_HEIGHT,
    original: null,
    run: null,
  }));

  const saved = await store.mutate({
    dir,
    spaceKey,
    spaceName,
    op: { type: "prepend", items: newSnippets },
  });
  if (!saved.ok) {
    // Disk write failed (read-only folder, invalid JSON, cap exceeded): leave marks intact.
    return { ok: false, error: saved.error };
  }

  if (reply.source === "marks") {
    const capturedItems = items
      .filter((item) => typeof item.id === "string" && item.id)
      .map((item) => (Number.isInteger(item.rev) ? { id: item.id, rev: item.rev } : { id: item.id }));
    const capturedPid = Number.isInteger(reply.pid) ? reply.pid : undefined;
    if (capturedItems.length > 0) {
      const clearReq = { op: "marks_clear", items: capturedItems };
      if (capturedPid !== undefined) clearReq.pid = capturedPid;
      const clearReply = await ask(clearReq);
      if (clearReply?.error) {
        const clearError = clearReply.error === "busy"
          ? "Snippets saved, but Neovim was busy and marks could not be cleared."
          : `Snippets saved, but marks could not be cleared: ${clearReply.error}`;
        return { ok: true, added: newSnippets.length, source: reply.source, clearError };
      }
      const skipped = Number.isInteger(clearReply?.skipped) ? clearReply.skipped : 0;
      if (skipped > 0) {
        const clearNotice = skipped === 1
          ? "Snippets saved; 1 mark changed while saving and was kept in Neovim."
          : `Snippets saved; ${skipped} marks changed while saving and were kept in Neovim.`;
        return { ok: true, added: newSnippets.length, source: reply.source, skippedMarks: skipped, clearNotice };
      }
    }
  }
  return { ok: true, added: newSnippets.length, source: reply.source };
}

/**
 * Joins checked snippets in list order, inserts them into the scratch page via `insertText`,
 * and ONLY after insertion succeeds unchecks those exact snippet IDs on disk.
 */
export async function sendSnippetsToEditor({
  store,
  insertText,
  dir,
  spaceKey,
  spaceName,
}) {
  if (typeof store.drain === "function") await store.drain();
  const loaded = await store.load(dir);
  if (!loaded.ok) {
    return { ok: false, error: loaded.error };
  }
  const { items } = store.stateFor(spaceKey, dir);
  const { ids, text } = joinCheckedSnippets(items);
  if (ids.length === 0 || !text) {
    return { ok: false, empty: true, error: "Check at least one non-empty snippet first." };
  }

  const reply = await insertText(text);
  if (reply?.error) {
    return { ok: false, busy: reply.error === "busy", error: reply.error };
  }

  const unchecked = await store.mutate({
    dir,
    spaceKey,
    spaceName,
    op: { type: "uncheck-ids", ids },
  });
  if (!unchecked.ok) {
    return { ok: true, line: reply?.line ?? null, uncheckError: unchecked.error };
  }
  return { ok: true, line: reply?.line ?? null, ids };
}
