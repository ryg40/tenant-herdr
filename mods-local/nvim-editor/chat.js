// chat.js: Mini chat runner controller (spec section 7).
// Orchestrates private descriptor-relative `0700`/`0600` run directories for `editor-run`,
// bounded space context gathering, live `state.json` polling, space-isolated completion,
// identity-bound `ops.replace` / `ops.undo_to` Neovim integration with two-step conflict
// review, per-space mutation locks, and persistent chat history in `snippets.json`.
// No direct import of "herdr" or "gpui-kit": all host operations are injected for Node testing.
import {
  MAX_PROMPT_HISTORY,
  MAX_PROMPT_TREE_ENTRIES,
  buildChatRequest,
  computeScratchDiff,
  parseChatAnswer,
} from "../_lib/editor/chat-request.js";
import {
  DEFAULT_CAPS,
  DEFAULT_MODEL_CHOICE,
  normalizeCaps,
  resolveModelLaunch,
  usableTable,
} from "../_lib/editor/model-choice.js";
import { callWithText } from "../_lib/editor/rpc.js";
import {
  MAX_CHAT_MESSAGES,
  createChatMessage,
  createChatMessageId,
} from "../_lib/editor/snippets.js";

import {
  CHAT_HELPER_ACTIONS,
  CHAT_STAGE_HELPERS,
  firstLine,
  listRailTree as listRailTreeShared,
  makeRunId as makeSharedRunId,
  parseJsonSafe,
  readResultText as readResultTextShared,
  writePrivateRunFiles as writePrivateRunFilesShared,
  writePrivateStopFile as writePrivateStopFileShared,
} from "./run-files.js";

export { CHAT_HELPER_ACTIONS, CHAT_STAGE_HELPERS };

export const DEFAULT_CHAT_TIMEOUT_SEC = 300;
export const DEFAULT_EXEC_TIMEOUT_MS = 320_000;
export const DEFAULT_POLL_INTERVAL_MS = 500;
export const MAX_EPHEMERAL_MESSAGES = 10;
export const MAX_PENDING_SNAPSHOTS = 3;
export const CONFLICT_REVIEW_NOTICE = "Scratch page changed; review the updated diff and click Apply again";

const BUSY_TEXT = "Neovim waits for a key";

function makeRunId(nowMs) {
  return makeSharedRunId("chat", nowMs);
}

function basenameOf(path) {
  if (typeof path !== "string" || !path) return "";
  const clean = path.replace(/\/+$/, "");
  const cut = clean.lastIndexOf("/");
  return cut >= 0 ? clean.slice(cut + 1) : clean;
}

function defaultScheduleTimer(ms, fn) {
  if (typeof globalThis.setTimeout === "function") {
    const id = globalThis.setTimeout(fn, ms);
    return { cancel: () => globalThis.clearTimeout(id) };
  }
  return { cancel: () => {} };
}

function hasValidIdentity(reply) {
  return Boolean(
    reply
    && !reply.error
    && typeof reply.text === "string"
    && Number.isInteger(reply.tick)
    && reply.tick >= 0
    && typeof reply.instance === "string"
    && reply.instance.length > 0
    && Number.isInteger(reply.buf)
    && reply.buf >= 1,
  );
}

/**
 * Creates the Mini chat controller.
 * All host/app dependencies are injected so Node integration tests can exercise real `editor-run`
 * + fake harnesses + real Neovim without importing `"herdr"` or `"gpui-kit"`.
 */
export function createChatController({
  exec,
  readTextFile,
  writeTextFile,
  store,
  getContext,
  ensureEditor,
  refreshModels,
  flushSnippetDrafts = null,
  ask,
  runnerPath,
  testHarnessBin = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  chatTimeoutSec = DEFAULT_CHAT_TIMEOUT_SEC,
  execTimeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
  scheduleTimer = defaultScheduleTimer,
  onChange = () => {},
  now = () => Date.now(),
  stateMap = null,
}) {
  const spaces = stateMap instanceof Map ? stateMap : new Map();
  const resolveStore = () => (typeof store === "function" ? store() : store);

  function runtimeOf(spaceKey) {
    if (!spaces.has(spaceKey)) {
      spaces.set(spaceKey, {
        activeRun: null,
        busyAction: null,
        msgMeta: new Map(),
        expandedDiffs: new Set(),
        historyOpen: false,
        ephemeralMessages: [],
        error: null,
        scratchFile: null,
      });
    }
    const rt = spaces.get(spaceKey);
    if (!(rt.msgMeta instanceof Map)) rt.msgMeta = new Map();
    if (!(rt.expandedDiffs instanceof Set)) rt.expandedDiffs = new Set();
    if (!Array.isArray(rt.ephemeralMessages)) rt.ephemeralMessages = [];
    if (rt.busyAction === undefined) rt.busyAction = null;
    if (rt.activeRun === undefined) rt.activeRun = null;
    if (rt.historyOpen === undefined) rt.historyOpen = false;
    if (rt.error === undefined) rt.error = null;
    return rt;
  }

  function requireActiveLocalSpace(requestedKey) {
    const ctx = typeof getContext === "function" ? getContext() : null;
    if (!ctx || ctx.isRemote || !ctx.spaceKey) {
      return { ok: false, error: "Available on local spaces only." };
    }
    if (ctx.enabled === false) {
      return { ok: false, error: "The editor is off." };
    }
    if (
      requestedKey !== null
      && requestedKey !== undefined
      && requestedKey !== ""
      && requestedKey !== ctx.spaceKey
    ) {
      return { ok: false, error: "Space changed" };
    }
    return { ok: true, ctx, spaceKey: ctx.spaceKey };
  }

  function pruneSpaceRuntime(rt, persistedMessages = null) {
    if (!rt) return;

    const lockedMsgId = rt.busyAction?.messageId ?? null;
    const activeUserMsgId = rt.activeRun?.userMsgId ?? null;

    if (Array.isArray(persistedMessages)) {
      const persistedIds = new Set(persistedMessages.map((m) => m.id));
      if (rt.ephemeralMessages.length > 0) {
        rt.ephemeralMessages = rt.ephemeralMessages.filter((m) => !persistedIds.has(m.id));
      }
      if (rt.ephemeralMessages.length > MAX_EPHEMERAL_MESSAGES) {
        rt.ephemeralMessages = rt.ephemeralMessages.slice(-MAX_EPHEMERAL_MESSAGES);
      }
      const keepIds = new Set(persistedIds);
      for (const m of rt.ephemeralMessages) keepIds.add(m.id);
      if (lockedMsgId) keepIds.add(lockedMsgId);
      if (activeUserMsgId) keepIds.add(activeUserMsgId);

      for (const id of [...rt.msgMeta.keys()]) {
        if (!keepIds.has(id)) {
          rt.msgMeta.delete(id);
          rt.expandedDiffs.delete(id);
        }
      }
      for (const id of [...rt.expandedDiffs]) {
        if (!keepIds.has(id)) rt.expandedDiffs.delete(id);
      }
    } else if (rt.ephemeralMessages.length > MAX_EPHEMERAL_MESSAGES) {
      const dropped = rt.ephemeralMessages.slice(0, rt.ephemeralMessages.length - MAX_EPHEMERAL_MESSAGES);
      rt.ephemeralMessages = rt.ephemeralMessages.slice(-MAX_EPHEMERAL_MESSAGES);
      for (const m of dropped) {
        if (m.id !== lockedMsgId) {
          rt.msgMeta.delete(m.id);
          rt.expandedDiffs.delete(m.id);
        }
      }
    }

    // Enforce hard cap on retained msgMeta entries even when no persistent store is attached.
    if (rt.msgMeta.size > MAX_CHAT_MESSAGES) {
      for (const id of [...rt.msgMeta.keys()]) {
        if (rt.msgMeta.size <= MAX_CHAT_MESSAGES) break;
        if (id === lockedMsgId) continue;
        rt.msgMeta.delete(id);
        rt.expandedDiffs.delete(id);
      }
    }

    // Bound full-page pending snapshots retained in memory so repeated unapplied proposals stay compact.
    const pendingIds = [];
    for (const [id, meta] of rt.msgMeta.entries()) {
      if (meta?.pending) pendingIds.push(id);
    }
    if (pendingIds.length > MAX_PENDING_SNAPSHOTS) {
      let excess = pendingIds.length - MAX_PENDING_SNAPSHOTS;
      for (const id of pendingIds) {
        if (excess <= 0) break;
        if (id === lockedMsgId) continue;
        const meta = rt.msgMeta.get(id);
        if (meta?.pending) {
          meta.pending = null;
          meta.dropped = true;
          meta.notice = "Older pending change expired to bound memory.";
          rt.expandedDiffs.delete(id);
          excess -= 1;
        }
      }
    }
  }

  function stateFor(spaceKey, scratchDir, { scratchFile = null } = {}) {
    if (!spaceKey || !scratchDir) {
      return {
        messages: [],
        running: null,
        busyAction: null,
        historyOpen: false,
        error: null,
        loaded: false,
        scratchFile: null,
      };
    }
    const rt = spaces.get(spaceKey) ? runtimeOf(spaceKey) : null;
    const activeStore = resolveStore();
    const stored = typeof activeStore?.chatFor === "function"
      ? activeStore.chatFor(spaceKey, scratchDir)
      : { messages: [], loaded: false, error: null };
    const persisted = Array.isArray(stored.messages) ? stored.messages : [];
    const seen = new Set(persisted.map((m) => m.id));
    let combined = [...persisted];
    if (rt?.ephemeralMessages?.length) {
      for (const msg of rt.ephemeralMessages) {
        if (!seen.has(msg.id)) {
          seen.add(msg.id);
          combined.push(msg);
        }
      }
    }
    if (combined.length > MAX_CHAT_MESSAGES) {
      combined = combined.slice(-MAX_CHAT_MESSAGES);
    }

    const messages = combined.map((msg) => {
      const meta = rt?.msgMeta.get(msg.id) ?? null;
      const canUndo = Boolean(meta?.undo && !meta.undone && !meta.undoBlocked && !msg.undone);
      const hasDiff = Boolean(meta?.diff?.changed);
      return {
        ...msg,
        ...(meta?.applied !== undefined ? { applied: meta.applied } : {}),
        ...(meta?.undone !== undefined ? { undone: meta.undone } : {}),
        ...(meta?.dropped !== undefined ? { dropped: meta.dropped } : {}),
        canUndo,
        undoBlocked: Boolean(meta?.undoBlocked),
        hasDiff,
        diffOpen: Boolean(hasDiff && rt?.expandedDiffs.has(msg.id)),
        diff: meta?.diff ?? null,
        pending: meta?.pending
          ? {
              summary: meta.pending.diff?.summary ?? "",
              reason: meta.pending.reason,
              previewShown: meta.pending.previewShown === true,
            }
          : null,
        notice: meta?.notice ?? null,
      };
    });

    const active = rt?.activeRun ?? null;
    const running = active
      ? {
          runId: active.runId,
          phase: active.phase,
          applying: Boolean(active.applying),
          stopping: Boolean(active.stopping),
          stopRequested: Boolean(active.stopRequested),
          stopFailed: Boolean(active.stopFailed),
          stopError: active.stopError ?? null,
          state: active.state,
          seconds: active.seconds,
          tokens: active.tokens,
          tokenCap: active.tokenCap,
          lastTool: active.lastTool,
          harness: active.harness,
          model: active.model,
          thinking: active.thinking,
        }
      : null;

    return {
      messages,
      running,
      busyAction: rt?.busyAction ? rt.busyAction.type : null,
      historyOpen: Boolean(rt?.historyOpen),
      error: rt?.error ?? stored.error ?? null,
      loaded: stored.loaded,
      scratchFile: scratchFile || rt?.scratchFile || null,
    };
  }

  function listRailTree(rootDir) {
    return listRailTreeShared({ exec, rootDir, maxEntries: MAX_PROMPT_TREE_ENTRIES });
  }

  function writePrivateRunFiles({ scratchDir, cwd, runId, runtimeDir, requestObj, promptText }) {
    return writePrivateRunFilesShared({
      exec,
      writeTextFile,
      scratchDir,
      cwd,
      runId,
      runtimeDir,
      requestObj,
      promptText,
      stagePrefix: "chat",
      now,
    });
  }

  function writeStopFile(runDir, { runDev = null, runIno = null } = {}) {
    return writePrivateStopFileShared({ exec, runDir, runDev, runIno });
  }

  function readResultText(resultPath) {
    return readResultTextShared({ readTextFile, exec, resultPath });
  }

  async function readCurrentScratch(
    targetKey,
    { scratchBufId = null, runtimeDir = null, spaceId = null, allowEnsure = true, forceRefreshBuf = false } = {},
  ) {
    let bufId = scratchBufId;
    let rDir = runtimeDir;
    let scratchFileName = null;

    if ((!bufId || !rDir || forceRefreshBuf) && allowEnsure && typeof ensureEditor === "function") {
      const ensured = await ensureEditor(spaceId, targetKey);
      if (!ensured?.ok) {
        return { ok: false, busy: false, error: ensured?.error || "Scratch editor is unavailable." };
      }
      bufId = ensured.scratchBufId;
      if (ensured.runtimeDir) rDir = ensured.runtimeDir;
      if (ensured.scratchFileName) scratchFileName = ensured.scratchFileName;
    }

    if (!bufId) {
      return { ok: false, busy: false, error: "Scratch buffer is unavailable." };
    }

    let reply = await ask(targetKey, { op: "text", id: bufId });
    if (
      reply?.error === "no such buffer"
      && !forceRefreshBuf
      && allowEnsure
      && typeof ensureEditor === "function"
    ) {
      const ensured = await ensureEditor(spaceId, targetKey);
      if (ensured?.ok && ensured.scratchBufId) {
        bufId = ensured.scratchBufId;
        if (ensured.runtimeDir) rDir = ensured.runtimeDir;
        if (ensured.scratchFileName) scratchFileName = ensured.scratchFileName;
        reply = await ask(targetKey, { op: "text", id: bufId });
      }
    }

    if (reply?.error) {
      return {
        ok: false,
        busy: reply.error === "busy",
        error: reply.error === "busy" ? BUSY_TEXT : reply.error,
      };
    }

    if (!hasValidIdentity(reply)) {
      return {
        ok: false,
        busy: false,
        error: "Editor did not return a verified scratch buffer identity.",
      };
    }

    const fromPath = basenameOf(reply.path);
    return {
      ok: true,
      text: reply.text,
      tick: reply.tick,
      instance: reply.instance,
      buf: reply.buf,
      path: reply.path ?? "",
      scratchFileName: fromPath || scratchFileName,
      runtimeDir: rDir,
    };
  }

  async function persistMessages(origin, messages) {
    const activeStore = resolveStore();
    const rt = runtimeOf(origin.spaceKey);
    if (!activeStore || typeof activeStore.mutate !== "function") {
      pruneSpaceRuntime(rt, null);
      return { ok: true };
    }
    const res = await activeStore.mutate({
      dir: origin.scratchDir,
      spaceKey: origin.spaceKey,
      spaceName: origin.spaceName,
      op: { type: "chat-append", messages },
    });
    if (!res.ok) {
      for (const msg of messages) {
        if (!rt.ephemeralMessages.some((m) => m.id === msg.id)) {
          rt.ephemeralMessages.push(msg);
        }
      }
      rt.error = res.error || "Could not persist chat history to snippets.json";
      pruneSpaceRuntime(rt, null);
    } else {
      pruneSpaceRuntime(rt, Array.isArray(res.messages) ? res.messages : null);
    }
    return res;
  }

  async function send({ text, spaceKey: requestedKey = null } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const { ctx } = guard;

    const requestText = typeof text === "string" ? text.trim() : "";
    if (!requestText) {
      return { ok: false, error: "Type a message first." };
    }

    // Freeze originating space metadata immediately so switching spaces mid-run stays 100% isolated.
    const origin = {
      spaceId: ctx.space,
      spaceKey: ctx.spaceKey,
      spaceName: ctx.spaceName || ctx.space || ctx.spaceKey,
      scratchDir: ctx.scratchDir,
      cwd: ctx.cwd,
      treeRoot: ctx.treeRoot || ctx.cwd,
      runtimeDir: ctx.runtimeDir || null,
      scratchBufId: ctx.scratchBufId ?? null,
      scratchFileName: ctx.scratchFileName || "scratch.md",
      modelChoice: ctx.modelChoice ?? DEFAULT_MODEL_CHOICE,
      caps: normalizeCaps(ctx.caps ?? DEFAULT_CAPS),
      machineModels: ctx.machineModels ?? null,
      marks: Array.isArray(ctx.marks) ? ctx.marks : [],
      queueItems: Array.isArray(ctx.queueItems) ? ctx.queueItems : [],
    };

    if (typeof origin.scratchDir !== "string" || !origin.scratchDir.startsWith("/")) {
      return { ok: false, error: "Scratch folder is not configured." };
    }
    if (typeof origin.cwd !== "string" || !origin.cwd.startsWith("/")) {
      return { ok: false, error: "Workspace folder is unavailable." };
    }

    const rt = runtimeOf(origin.spaceKey);
    if (rt.activeRun) {
      return { ok: false, error: "A chat request is already running in this space." };
    }
    if (rt.busyAction) {
      return { ok: false, error: "Another chat action is already in progress." };
    }

    const runId = makeRunId(now());
    const startedAt = now();
    const tokenCap = origin.caps.chat ?? DEFAULT_CAPS.chat;
    const lockToken = { type: "send", runId };
    rt.error = null;
    rt.busyAction = lockToken;
    const runRec = {
      runId,
      runDir: null,
      runDev: null,
      runIno: null,
      phase: "preparing",
      launched: false,
      applying: false,
      stopRequested: false,
      stopping: false,
      stopFailed: false,
      stopError: null,
      state: "running",
      seconds: 0,
      tokens: 0,
      tokenCap,
      lastTool: null,
      harness: origin.modelChoice.harness,
      model: origin.modelChoice.model,
      thinking: origin.modelChoice.thinking,
      userMsgId: null,
    };
    rt.activeRun = runRec;
    onChange();

    let pollHandle = null;
    let pollDone = false;
    const stopPolling = () => {
      pollDone = true;
      try { pollHandle?.cancel?.(); } catch { /* ignore */ }
      pollHandle = null;
    };

    let persistedUserMsg = null;

    const finalizeStoppedBeforeLaunch = async (runDir = null) => {
      if (persistedUserMsg) {
        const stopMsg = createChatMessage({
          id: createChatMessageId(now()),
          role: "assistant",
          text: "Stopped.",
          createdAt: now(),
          status: "stopped",
          tokens: 0,
          seconds: Math.round(((now() - startedAt) / 1000) * 100) / 100,
          model: `${origin.modelChoice.model} · ${origin.modelChoice.thinking}`,
        });
        await persistMessages(origin, [stopMsg]);
        return {
          ok: true,
          state: "stopped",
          stopped: true,
          runId,
          runDir,
          userMessage: persistedUserMsg,
          assistantMessage: stopMsg,
          applied: false,
          pending: false,
          refusalReason: null,
          error: null,
        };
      }
      return {
        ok: true,
        state: "stopped",
        stopped: true,
        runId,
        runDir,
        applied: false,
        pending: false,
        refusalReason: null,
        error: null,
      };
    };

    try {
      // 1. Flush snippet drafts and verify snippets.json loads cleanly BEFORE reading/sending context.
      if (typeof flushSnippetDrafts === "function") {
        const flushed = await flushSnippetDrafts({ dir: origin.scratchDir, spaceKey: origin.spaceKey });
        if (!flushed || flushed.ok === false) {
          const err = flushed?.error || "Could not save pending snippet edits.";
          rt.error = err;
          return { ok: false, error: err };
        }
      }
      if (rt.activeRun?.stopRequested) {
        return await finalizeStoppedBeforeLaunch();
      }

      const activeStore = resolveStore();
      if (activeStore) {
        if (typeof activeStore.drain === "function") {
          await activeStore.drain();
        }
        if (typeof activeStore.load === "function") {
          const loadRes = await activeStore.load(origin.scratchDir);
          if (!loadRes || loadRes.ok === false) {
            const err = loadRes?.error || "Could not load snippets.json.";
            rt.error = err;
            return { ok: false, error: err };
          }
        }
        if (typeof activeStore.stateFor === "function") {
          const storeState = activeStore.stateFor(origin.spaceKey, origin.scratchDir);
          if (!storeState || !storeState.loaded || storeState.error) {
            const err = storeState?.error || "Could not load snippets.json.";
            rt.error = err;
            return { ok: false, error: err };
          }
        }
      }
      if (rt.activeRun?.stopRequested) {
        return await finalizeStoppedBeforeLaunch();
      }

      // 2. Resolve model launch (lazily refreshing local machine model table if needed).
      let models = origin.machineModels;
      let resolved = resolveModelLaunch(origin.modelChoice, models);
      if (!resolved.ok && !usableTable(models) && typeof refreshModels === "function") {
        const refreshed = await refreshModels();
        if (refreshed?.machineModels) {
          models = refreshed.machineModels;
          resolved = resolveModelLaunch(origin.modelChoice, models);
        }
      }
      if (!resolved.ok) {
        const err = resolved.reason || "Selected model is unavailable on this machine.";
        rt.error = err;
        return { ok: false, error: err };
      }

      if (rt.activeRun?.stopRequested) {
        return await finalizeStoppedBeforeLaunch();
      }

      // 3. Ensure Neovim is running for the originating space and capture verified scratch (text, tick, instance, buf).
      let scratchBufId = origin.scratchBufId;
      let runtimeDir = origin.runtimeDir;
      let scratchFileName = origin.scratchFileName;
      const needEnsure = !scratchBufId || !ctx.editorLive || !runtimeDir;
      const curScratch = await readCurrentScratch(origin.spaceKey, {
        scratchBufId,
        runtimeDir,
        spaceId: origin.spaceId,
        allowEnsure: true,
        forceRefreshBuf: needEnsure,
      });
      if (!curScratch.ok) {
        const err = curScratch.busy ? BUSY_TEXT : `Could not read scratch page: ${curScratch.error}`;
        rt.error = err;
        return { ok: false, error: err };
      }
      const beforeText = curScratch.text;
      const beforeTick = curScratch.tick;
      const beforeInstance = curScratch.instance;
      const beforeBuf = curScratch.buf;
      scratchBufId = curScratch.buf;
      if (curScratch.runtimeDir) runtimeDir = curScratch.runtimeDir;
      if (curScratch.scratchFileName) scratchFileName = curScratch.scratchFileName;
      rt.scratchFile = scratchFileName;

      if (rt.activeRun?.stopRequested) {
        return await finalizeStoppedBeforeLaunch();
      }

      // 4. Collect checked snippets (keeping them checked!), last 10 persisted chat messages, and bounded rail tree.
      const storeForRead = resolveStore();
      let snippetItems;
      if (storeForRead && typeof storeForRead.stateFor === "function") {
        const storeState = storeForRead.stateFor(origin.spaceKey, origin.scratchDir);
        if (!storeState || !storeState.loaded || storeState.error) {
          const err = storeState?.error || "Could not load snippets.json.";
          rt.error = err;
          return { ok: false, error: err };
        }
        snippetItems = storeState.items;
      } else {
        snippetItems = Array.isArray(ctx.snippets) ? ctx.snippets : [];
      }
      const checkedSnippets = snippetItems.filter((s) => s?.checked === true && typeof s.text === "string" && s.text.length > 0);
      const historyBefore = storeForRead && typeof storeForRead.chatFor === "function"
        ? storeForRead.chatFor(origin.spaceKey, origin.scratchDir).messages
        : [];
      const last10 = historyBefore.slice(-MAX_PROMPT_HISTORY);
      const tree = await listRailTree(origin.treeRoot);

      if (rt.activeRun?.stopRequested) {
        return await finalizeStoppedBeforeLaunch();
      }

      // 5. Build structured prompt with per-request delimiters absent from the page and all inputs.
      const builtRequest = buildChatRequest({
        harness: resolved.harness,
        spaceName: origin.spaceName,
        scratchFileName,
        cwd: origin.cwd,
        treeRoot: origin.treeRoot,
        scratchText: beforeText,
        checkedSnippets,
        marks: origin.marks,
        queueItems: origin.queueItems,
        treeEntries: tree.entries,
        treeTruncated: tree.truncated,
        historyMessages: last10,
        requestText,
      });

      // 6. Persist the user message now so the exchange is visible immediately.
      const attachedCount = builtRequest.attachedSnippets?.includedCount ?? 0;
      const userMsg = createChatMessage({
        id: createChatMessageId(now()),
        role: "user",
        text: requestText,
        createdAt: now(),
        ...(attachedCount > 0 ? { snippetCount: attachedCount } : {}),
      });
      persistedUserMsg = userMsg;
      rt.activeRun.userMsgId = userMsg.id;
      await persistMessages(origin, [userMsg]);
      onChange({ reloadDir: origin.scratchDir });

      if (rt.activeRun?.stopRequested) {
        return await finalizeStoppedBeforeLaunch();
      }

      // 7. Atomically create private 0700 run dir + 0600 request.json / prompt.txt via verified dir_fd helper.
      const reqObj = {
        harness: resolved.harness,
        mode: "chat",
        model: resolved.model,
        thinking: resolved.thinking,
        ...(resolved.account ? { account: resolved.account } : {}),
        launcher: resolved.launcher,
        web: false,
        token_cap: tokenCap,
        timeout_sec: chatTimeoutSec,
      };

      const prepared = await writePrivateRunFiles({
        scratchDir: origin.scratchDir,
        cwd: origin.cwd,
        runId,
        runtimeDir,
        requestObj: reqObj,
        promptText: builtRequest.prompt,
      });
      if (!prepared.ok) {
        const failMsg = createChatMessage({
          id: createChatMessageId(now()),
          role: "assistant",
          text: prepared.error,
          createdAt: now(),
          status: "failed",
          model: `${origin.modelChoice.model} · ${origin.modelChoice.thinking}`,
        });
        await persistMessages(origin, [failMsg]);
        rt.error = prepared.error;
        return { ok: false, error: prepared.error, userMessage: userMsg, assistantMessage: failMsg };
      }

      const { runDir, runDev, runIno } = prepared;
      rt.activeRun.runDir = runDir;
      rt.activeRun.runDev = runDev;
      rt.activeRun.runIno = runIno;

      // Final pre-launch Stop check: if Stop was clicked during preparation, cancel cleanly WITHOUT spawning editor-run!
      if (rt.activeRun.stopRequested) {
        return await finalizeStoppedBeforeLaunch(runDir);
      }

      rt.activeRun.phase = "running";
      rt.activeRun.launched = true;
      onChange();

      // 8. Launch editor-run and poll state.json live every ~500 ms.
      const bin = typeof runnerPath === "function" ? runnerPath() : String(runnerPath || "");
      const runnerArgs = ["--run-dir", runDir];
      if (typeof testHarnessBin === "string" && testHarnessBin) {
        runnerArgs.push("--test-harness-bin", testHarnessBin);
      }

      const pollOnce = async () => {
        if (pollDone || !rt.activeRun || rt.activeRun.runId !== runId) return;
        const elapsed = Math.round(((now() - startedAt) / 1000) * 10) / 10;
        let dirty = elapsed !== rt.activeRun.seconds;
        if (dirty) rt.activeRun.seconds = elapsed;
        try {
          const rawState = await readTextFile(`${runDir}/state.json`);
          const st = parseJsonSafe(rawState);
          if (st && rt.activeRun && rt.activeRun.runId === runId) {
            if (typeof st.seconds === "number" && Number.isFinite(st.seconds) && st.seconds !== rt.activeRun.seconds) {
              rt.activeRun.seconds = st.seconds;
              dirty = true;
            }
            if (typeof st.tokens === "number" && Number.isFinite(st.tokens) && st.tokens !== rt.activeRun.tokens) {
              rt.activeRun.tokens = st.tokens;
              dirty = true;
            }
            const nextTool = typeof st.last_tool === "string" && st.last_tool ? st.last_tool : null;
            if (nextTool !== rt.activeRun.lastTool) {
              rt.activeRun.lastTool = nextTool;
              dirty = true;
            }
          }
        } catch { /* state.json may not exist yet */ }
        if (dirty) onChange();
        if (!pollDone) {
          pollHandle = scheduleTimer(pollIntervalMs, () => { pollOnce(); });
        }
      };
      pollHandle = scheduleTimer(pollIntervalMs, () => { pollOnce(); });

      let execResult = null;
      let execError = null;
      try {
        execResult = await exec(bin, runnerArgs, { timeout: execTimeoutMs });
      } catch (error) {
        execError = firstLine(error?.message ?? error) || "Could not run editor-run";
      } finally {
        stopPolling();
      }

      // 9. Read final state.json and result.txt, THEN re-read live runRec.stopRequested.
      const finalStateRaw = await readTextFile(`${runDir}/state.json`).catch(() => null);
      const finalState = parseJsonSafe(finalStateRaw);
      const finalTokens = typeof finalState?.tokens === "number" && Number.isFinite(finalState.tokens)
        ? finalState.tokens
        : (runRec.tokens ?? 0);
      const finalSeconds = typeof finalState?.seconds === "number" && Number.isFinite(finalState.seconds)
        ? finalState.seconds
        : Math.round(((now() - startedAt) / 1000) * 100) / 100;
      const stateError = typeof finalState?.error === "string" && finalState.error.trim()
        ? finalState.error.trim()
        : (execError || (execResult && execResult.code !== 0 ? firstLine(execResult.stderr) : null));
      const resultPath = typeof finalState?.result_path === "string" && finalState.result_path
        ? finalState.result_path
        : `${runDir}/result.txt`;

      const rawResult = await readResultText(resultPath);
      const stopRequestedAfterReads = Boolean(runRec.stopRequested);
      const rawStateName = typeof finalState?.state === "string"
        ? finalState.state
        : (stopRequestedAfterReads ? "stopped" : "failed");
      // Once Stop was requested (even during final reads), NEVER treat a late "done" completion as eligible for automatic edits.
      let stateName = stopRequestedAfterReads && rawStateName === "done" ? "stopped" : rawStateName;
      let parsed = parseChatAnswer(rawResult, {
        runState: stateName,
        beforeText,
        beginTag: builtRequest.beginTag,
        endTag: builtRequest.endTag,
      });

      // 10. Apply scratch edit cleanly (strictly to originating space and verified identity!),
      //     or attach pending conflict diff computed against the CURRENT scratch page.
      const assistantId = createChatMessageId(now());
      let applied = false;
      let changeSummary = null;
      let meta = null;

      if (!runRec.stopRequested && stateName === "done" && parsed.hasScratchChange && !parsed.unchanged) {
        const preRunDiff = computeScratchDiff(beforeText, parsed.proposedScratch);
        if (!runRec.stopRequested && preRunDiff.changed) {
          changeSummary = preRunDiff.summary;
          let stoppedBeforeReplace = false;
          const replaceReply = await callWithText({
            call: (req) => {
              // Final synchronous Stop gate right before committing ops.replace (covers large-text transfer awaits too).
              if (runRec.stopRequested) {
                stoppedBeforeReplace = true;
                return { ok: false, stopped: true };
              }
              runRec.applying = true;
              runRec.phase = "applying";
              onChange();
              return ask(origin.spaceKey, req);
            },
            execFn: exec,
            writeTextFile,
            runDir: runtimeDir,
            op: "replace",
            text: parsed.proposedScratch,
            args: { tick: beforeTick, instance: beforeInstance, buf: beforeBuf },
          });
          if (stoppedBeforeReplace || replaceReply?.stopped || (!runRec.applying && runRec.stopRequested)) {
            stateName = "stopped";
            changeSummary = null;
            applied = false;
            meta = null;
            parsed = parseChatAnswer(rawResult, {
              runState: "stopped",
              beforeText,
              beginTag: builtRequest.beginTag,
              endTag: builtRequest.endTag,
            });
          } else if (replaceReply?.ok === true) {
            if (replaceReply.changed !== false) {
              applied = true;
              meta = {
                applied: true,
                undone: false,
                dropped: false,
                undo: {
                  tick: replaceReply.tick,
                  seq: replaceReply.seq,
                  prevSeq: replaceReply.prev_seq,
                  instance: replaceReply.instance ?? beforeInstance,
                  buf: replaceReply.buf ?? beforeBuf,
                },
                diff: preRunDiff,
                notice: null,
                scratchDir: origin.scratchDir,
                spaceName: origin.spaceName,
              };
            }
          } else {
            const errCode = replaceReply?.error || "editor unavailable";
            const conflictReason = errCode === "instance_changed"
              ? "Neovim restarted during the run. Review the diff against the current page and Apply or Drop."
              : errCode === "changed"
                ? "Scratch page changed during the run. Review the diff against the current page and Apply or Drop."
                : errCode === "busy"
                  ? "Neovim was busy when chat finished. Review and Apply or Drop."
                  : `Could not apply automatically (${errCode}). Review and Apply or Drop.`;

            // Read the CURRENT scratch page so Show change immediately diffs against currentText
            // (clearly displaying deletions of any user-typed lines!).
            const curNow = await readCurrentScratch(origin.spaceKey, {
              scratchBufId,
              runtimeDir,
              spaceId: origin.spaceId,
              allowEnsure: errCode === "instance_changed",
              forceRefreshBuf: errCode === "instance_changed",
            });
            const conflictDiff = curNow.ok
              ? computeScratchDiff(curNow.text, parsed.proposedScratch)
              : preRunDiff;
            changeSummary = conflictDiff.summary;

            meta = {
              applied: false,
              undone: false,
              dropped: false,
              undo: null,
              diff: conflictDiff,
              pending: {
                afterText: parsed.proposedScratch,
                diff: conflictDiff,
                reason: conflictReason,
                scratchBufId: curNow.ok ? curNow.buf : scratchBufId,
                runtimeDir: curNow.ok ? (curNow.runtimeDir ?? runtimeDir) : runtimeDir,
                spaceId: origin.spaceId,
                reviewedTick: curNow.ok ? curNow.tick : null,
                reviewedInstance: curNow.ok ? curNow.instance : null,
                reviewedBuf: curNow.ok ? curNow.buf : null,
                reviewedText: curNow.ok ? curNow.text : null,
                previewShown: false,
              },
              notice: null,
              scratchDir: origin.scratchDir,
              spaceName: origin.spaceName,
            };
          }
        }
      }

      let replyText = parsed.reply;
      if (!replyText) {
        if (stateName === "done") {
          if (applied) replyText = `Updated ${scratchFileName}.`;
          else if (meta?.pending) replyText = `Prepared an update for ${scratchFileName}.`;
          else if (parsed.unchanged) replyText = "No changes were needed.";
          else if (parsed.refusalReason) replyText = parsed.refusalReason;
          else replyText = "(No response)";
        } else if (stateName === "stopped") {
          replyText = "Stopped.";
        } else if (stateName === "capped") {
          replyText = stateError || "Stopped at token cap.";
        } else {
          replyText = stateError || "Chat request failed.";
        }
      }

      const assistantMsg = createChatMessage({
        id: assistantId,
        role: "assistant",
        text: replyText,
        createdAt: now(),
        status: stateName,
        ...(changeSummary ? { changeSummary } : {}),
        ...(applied ? { applied: true } : {}),
        ...(parsed.refusalReason ? { refusalReason: parsed.refusalReason } : {}),
        tokens: finalTokens,
        seconds: finalSeconds,
        model: `${origin.modelChoice.model} · ${origin.modelChoice.thinking}`,
      });

      if (meta) {
        rt.msgMeta.set(assistantId, meta);
      }

      rt.activeRun = null;
      if (rt.busyAction === lockToken) rt.busyAction = null;
      await persistMessages(origin, [assistantMsg]);
      onChange({ reloadDir: origin.scratchDir });

      return {
        ok: stateName === "done" || stateName === "stopped" || stateName === "capped",
        state: stateName,
        runId,
        runDir,
        userMessage: userMsg,
        assistantMessage: assistantMsg,
        applied,
        pending: Boolean(meta?.pending),
        refusalReason: parsed.refusalReason,
        error: stateName === "failed" ? (stateError || replyText) : null,
      };
    } catch (error) {
      const msg = firstLine(error?.message ?? error) || "Chat failed unexpectedly.";
      rt.error = msg;
      return { ok: false, error: msg };
    } finally {
      stopPolling();
      if (rt.activeRun?.runId === runId) {
        rt.activeRun = null;
      }
      if (rt.busyAction === lockToken) {
        rt.busyAction = null;
      }
      pruneSpaceRuntime(rt, null);
      onChange({ reloadDir: origin.scratchDir });
    }
  }

  async function stop({ spaceKey: requestedKey = null } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const targetKey = guard.spaceKey;
    const rt = spaces.get(targetKey) ? runtimeOf(targetKey) : null;
    if (!rt?.activeRun) return { ok: false, error: "No chat run is active." };
    if (rt.activeRun.applying) {
      return { ok: false, error: "Scratch edit is already being applied." };
    }

    const targetRunId = rt.activeRun.runId;
    rt.activeRun.stopRequested = true;
    rt.activeRun.stopping = true;
    rt.activeRun.stopFailed = false;
    rt.activeRun.stopError = null;
    onChange();

    if (!rt.activeRun.launched || !rt.activeRun.runDir) {
      // Still in pre-launch preparation: send() checks stopRequested before launching and aborts cleanly.
      return { ok: true, stopping: true };
    }

    const res = await writeStopFile(rt.activeRun.runDir, {
      runDev: rt.activeRun.runDev,
      runIno: rt.activeRun.runIno,
    });
    if (!res.ok) {
      const err = res.error || "Could not write stop marker";
      if (rt.activeRun && rt.activeRun.runId === targetRunId) {
        // Keep stopRequested=true (never auto-apply), but re-enable Stop button for retry!
        rt.activeRun.stopping = false;
        rt.activeRun.stopFailed = true;
        rt.activeRun.stopError = err;
      }
      rt.error = err;
      onChange();
      return { ok: false, error: err };
    }
    return { ok: true, stopping: true };
  }

  async function toggleDiff({ spaceKey: requestedKey = null, messageId, open = null } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const { ctx, spaceKey: targetKey } = guard;
    if (!messageId) return { ok: false, error: "Invalid diff request." };

    const rt = spaces.get(targetKey) ? runtimeOf(targetKey) : null;
    const meta = rt?.msgMeta.get(messageId) ?? null;
    if (!rt || !meta) return { ok: false, error: "No diff available for this message." };

    const nextOpen = typeof open === "boolean" ? open : !rt.expandedDiffs.has(messageId);
    if (!nextOpen) {
      rt.expandedDiffs.delete(messageId);
      onChange();
      return { ok: true, open: false };
    }

    if (!meta.pending) {
      if (!meta.diff?.changed) return { ok: false, error: "No diff available for this message." };
      rt.expandedDiffs.add(messageId);
      onChange();
      return { ok: true, open: true, diff: meta.diff };
    }

    // Pending conflict: refresh the diff against the latest current scratch page and record fresh identity.
    if (rt.busyAction) {
      return { ok: false, error: "Another chat action is already in progress." };
    }
    const lockToken = { type: "review", messageId };
    rt.busyAction = lockToken;
    onChange();
    try {
      const cur = await readCurrentScratch(targetKey, {
        scratchBufId: meta.pending.scratchBufId ?? ctx.scratchBufId ?? null,
        runtimeDir: meta.pending.runtimeDir ?? ctx.runtimeDir ?? null,
        spaceId: meta.pending.spaceId ?? ctx.space ?? null,
      });
      if (!cur.ok) {
        meta.notice = cur.busy ? BUSY_TEXT : cur.error;
        onChange();
        return { ok: false, busy: cur.busy, error: meta.notice };
      }

      const diff = computeScratchDiff(cur.text, meta.pending.afterText);
      meta.diff = diff;
      meta.pending.diff = diff;
      meta.pending.scratchBufId = cur.buf;
      if (cur.runtimeDir) meta.pending.runtimeDir = cur.runtimeDir;
      meta.pending.reviewedTick = cur.tick;
      meta.pending.reviewedInstance = cur.instance;
      meta.pending.reviewedBuf = cur.buf;
      meta.pending.reviewedText = cur.text;
      meta.pending.previewShown = true;
      meta.notice = diff.changed ? null : "Scratch page already matches this proposal.";
      rt.expandedDiffs.add(messageId);
      onChange();
      return {
        ok: true,
        open: true,
        diff,
        reviewedTick: cur.tick,
        reviewedInstance: cur.instance,
        reviewedBuf: cur.buf,
      };
    } finally {
      if (rt.busyAction === lockToken) rt.busyAction = null;
      onChange();
    }
  }

  async function toggleHistory({ spaceKey: requestedKey = null, open = null } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const rt = runtimeOf(guard.spaceKey);
    rt.historyOpen = typeof open === "boolean" ? open : !rt.historyOpen;
    onChange();
    return { ok: true, open: rt.historyOpen };
  }

  async function apply({ spaceKey: requestedKey = null, messageId } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const { ctx, spaceKey: targetKey } = guard;
    if (!messageId) return { ok: false, error: "Invalid apply request." };

    const rt = spaces.get(targetKey) ? runtimeOf(targetKey) : null;
    if (!rt) return { ok: false, error: "No pending change to apply." };
    if (rt.activeRun) {
      return { ok: false, error: "Stop the running chat before applying a change." };
    }
    if (rt.busyAction) {
      return { ok: false, error: "Another chat action is already in progress." };
    }
    const meta = rt.msgMeta.get(messageId) ?? null;
    if (!meta?.pending) return { ok: false, error: "No pending change to apply." };

    // Reserve per-space mutation lock synchronously BEFORE any await.
    const lockToken = { type: "apply", messageId };
    rt.busyAction = lockToken;
    onChange();

    try {
      const cur = await readCurrentScratch(targetKey, {
        scratchBufId: meta.pending.scratchBufId ?? ctx.scratchBufId ?? null,
        runtimeDir: meta.pending.runtimeDir ?? ctx.runtimeDir ?? null,
        spaceId: meta.pending.spaceId ?? ctx.space ?? null,
      });
      if (!cur.ok) {
        meta.notice = cur.busy ? BUSY_TEXT : cur.error;
        onChange();
        return { ok: false, busy: cur.busy, error: meta.notice };
      }

      const matchesReviewed = meta.pending.previewShown === true
        && Number.isInteger(meta.pending.reviewedTick)
        && typeof meta.pending.reviewedInstance === "string"
        && meta.pending.reviewedInstance.length > 0
        && Number.isInteger(meta.pending.reviewedBuf)
        && meta.pending.reviewedTick === cur.tick
        && meta.pending.reviewedInstance === cur.instance
        && meta.pending.reviewedBuf === cur.buf;

      const diff = computeScratchDiff(cur.text, meta.pending.afterText);

      if (!matchesReviewed) {
        meta.diff = diff;
        meta.pending.diff = diff;
        meta.pending.scratchBufId = cur.buf;
        if (cur.runtimeDir) meta.pending.runtimeDir = cur.runtimeDir;
        meta.pending.reviewedTick = cur.tick;
        meta.pending.reviewedInstance = cur.instance;
        meta.pending.reviewedBuf = cur.buf;
        meta.pending.reviewedText = cur.text;
        meta.pending.previewShown = true;
        rt.expandedDiffs.add(messageId);
        meta.notice = CONFLICT_REVIEW_NOTICE;
        onChange();
        return {
          ok: false,
          needsReview: true,
          error: CONFLICT_REVIEW_NOTICE,
          diff,
          reviewedTick: cur.tick,
          reviewedInstance: cur.instance,
          reviewedBuf: cur.buf,
        };
      }

      const targetRuntimeDir = cur.runtimeDir ?? meta.pending.runtimeDir ?? ctx.runtimeDir ?? null;
      const replaceReply = await callWithText({
        call: (req) => ask(targetKey, req),
        execFn: exec,
        writeTextFile,
        runDir: targetRuntimeDir,
        op: "replace",
        text: meta.pending.afterText,
        args: {
          tick: meta.pending.reviewedTick,
          instance: meta.pending.reviewedInstance,
          buf: meta.pending.reviewedBuf,
        },
      });
      if (!replaceReply?.ok) {
        if (replaceReply?.error === "changed" || replaceReply?.error === "instance_changed") {
          const fresh = await readCurrentScratch(targetKey, {
            scratchBufId: meta.pending.scratchBufId,
            runtimeDir: targetRuntimeDir,
            spaceId: meta.pending.spaceId ?? ctx.space ?? null,
            forceRefreshBuf: replaceReply?.error === "instance_changed",
          });
          if (fresh.ok) {
            const freshDiff = computeScratchDiff(fresh.text, meta.pending.afterText);
            meta.diff = freshDiff;
            meta.pending.diff = freshDiff;
            meta.pending.scratchBufId = fresh.buf;
            if (fresh.runtimeDir) meta.pending.runtimeDir = fresh.runtimeDir;
            meta.pending.reviewedTick = fresh.tick;
            meta.pending.reviewedInstance = fresh.instance;
            meta.pending.reviewedBuf = fresh.buf;
            meta.pending.reviewedText = fresh.text;
            meta.pending.previewShown = true;
          } else {
            meta.pending.reviewedTick = null;
            meta.pending.reviewedInstance = null;
            meta.pending.reviewedBuf = null;
            meta.pending.reviewedText = null;
            meta.pending.previewShown = false;
          }
          rt.expandedDiffs.add(messageId);
          meta.notice = CONFLICT_REVIEW_NOTICE;
          onChange();
          return { ok: false, needsReview: true, error: CONFLICT_REVIEW_NOTICE };
        }
        const err = replaceReply?.error === "busy"
          ? BUSY_TEXT
          : (replaceReply?.error || "Could not apply scratch change.");
        meta.notice = err;
        onChange();
        return { ok: false, busy: replaceReply?.error === "busy", error: err };
      }

      meta.pending = null;
      meta.applied = true;
      meta.undone = false;
      meta.dropped = false;
      meta.diff = diff;
      meta.notice = null;
      meta.undo = replaceReply.changed === false
        ? null
        : {
            tick: replaceReply.tick,
            seq: replaceReply.seq,
            prevSeq: replaceReply.prev_seq,
            instance: replaceReply.instance ?? cur.instance,
            buf: replaceReply.buf ?? cur.buf,
          };

      const persistDir = meta.scratchDir ?? ctx.scratchDir;
      const activeStore = resolveStore();
      if (persistDir && typeof activeStore?.mutate === "function") {
        await activeStore.mutate({
          dir: persistDir,
          spaceKey: targetKey,
          spaceName: meta.spaceName ?? ctx.spaceName ?? targetKey,
          op: {
            type: "chat-update",
            id: messageId,
            patch: { applied: true, undone: false, dropped: false, changeSummary: diff.summary },
          },
        });
      }
      onChange({ reloadDir: persistDir });
      return {
        ok: true,
        tick: replaceReply.tick,
        seq: replaceReply.seq,
        instance: replaceReply.instance ?? cur.instance,
        buf: replaceReply.buf ?? cur.buf,
      };
    } finally {
      if (rt.busyAction === lockToken) rt.busyAction = null;
      onChange();
    }
  }

  async function drop({ spaceKey: requestedKey = null, messageId } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const { ctx, spaceKey: targetKey } = guard;
    if (!messageId) return { ok: false, error: "Invalid drop request." };

    const rt = spaces.get(targetKey) ? runtimeOf(targetKey) : null;
    if (!rt) return { ok: false, error: "No pending change to drop." };
    if (rt.activeRun) {
      return { ok: false, error: "Stop the running chat before dropping a change." };
    }
    if (rt.busyAction) {
      return { ok: false, error: "Another chat action is already in progress." };
    }
    const meta = rt.msgMeta.get(messageId) ?? null;
    if (!meta?.pending) return { ok: false, error: "No pending change to drop." };

    const lockToken = { type: "drop", messageId };
    rt.busyAction = lockToken;
    onChange();

    try {
      const persistDir = meta.scratchDir ?? ctx.scratchDir;
      const activeStore = resolveStore();
      if (persistDir && typeof activeStore?.mutate === "function") {
        const res = await activeStore.mutate({
          dir: persistDir,
          spaceKey: targetKey,
          spaceName: meta.spaceName ?? ctx.spaceName ?? targetKey,
          op: { type: "chat-update", id: messageId, patch: { applied: false, dropped: true } },
        });
        if (!res.ok) {
          meta.notice = res.error || "Could not save dropped state.";
          onChange();
          return res;
        }
      }
      meta.pending = null;
      meta.applied = false;
      meta.dropped = true;
      meta.notice = null;
      rt.expandedDiffs.delete(messageId);
      onChange({ reloadDir: persistDir });
      return { ok: true };
    } finally {
      if (rt.busyAction === lockToken) rt.busyAction = null;
      onChange();
    }
  }

  async function undo({ spaceKey: requestedKey = null, messageId } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const { ctx, spaceKey: targetKey } = guard;
    if (!messageId) return { ok: false, error: "Invalid undo request." };

    const rt = spaces.get(targetKey) ? runtimeOf(targetKey) : null;
    if (!rt) return { ok: false, error: "This change can no longer be undone." };
    if (rt.activeRun) {
      return { ok: false, error: "Stop the running chat before undoing a change." };
    }
    if (rt.busyAction) {
      return { ok: false, error: "Another chat action is already in progress." };
    }
    const meta = rt.msgMeta.get(messageId) ?? null;
    if (!meta?.undo || meta.undone) {
      return { ok: false, error: "This change can no longer be undone." };
    }

    const lockToken = { type: "undo", messageId };
    rt.busyAction = lockToken;
    onChange();

    try {
      const reply = await ask(targetKey, {
        op: "undo_to",
        tick: meta.undo.tick,
        seq: meta.undo.seq,
        prev_seq: meta.undo.prevSeq,
        instance: meta.undo.instance,
        buf: meta.undo.buf,
      });
      if (!reply?.ok) {
        if (reply?.error === "changed" || reply?.error === "instance_changed") {
          const msg = reply?.error === "instance_changed"
            ? "Neovim restarted after this change; undo refused."
            : "Scratch page was edited after this change; undo refused to preserve your later edit.";
          meta.undoBlocked = true;
          meta.undo = null;
          meta.notice = msg;
          onChange();
          return { ok: false, changed: true, error: msg };
        }
        const err = reply?.error === "busy" ? BUSY_TEXT : (reply?.error || "Could not undo scratch change.");
        meta.notice = err;
        onChange();
        return { ok: false, busy: reply?.error === "busy", error: err };
      }

      meta.undone = true;
      meta.applied = false;
      meta.undo = null;
      meta.notice = null;
      const persistDir = meta.scratchDir ?? ctx.scratchDir;
      const activeStore = resolveStore();
      if (persistDir && typeof activeStore?.mutate === "function") {
        await activeStore.mutate({
          dir: persistDir,
          spaceKey: targetKey,
          spaceName: meta.spaceName ?? ctx.spaceName ?? targetKey,
          op: { type: "chat-update", id: messageId, patch: { applied: false, undone: true } },
        });
      }
      onChange({ reloadDir: persistDir });
      return { ok: true, tick: reply.tick, seq: reply.seq };
    } finally {
      if (rt.busyAction === lockToken) rt.busyAction = null;
      onChange();
    }
  }

  async function clear({ spaceKey: requestedKey = null } = {}) {
    const guard = requireActiveLocalSpace(requestedKey);
    if (!guard.ok) return guard;
    const { ctx, spaceKey: targetKey } = guard;

    const rt = runtimeOf(targetKey);
    if (rt.activeRun) {
      return { ok: false, error: "Stop the running chat before starting a new one." };
    }
    if (rt.busyAction) {
      return { ok: false, error: "Wait for the current chat action to finish before starting a new one." };
    }

    const lockToken = { type: "clear" };
    rt.busyAction = lockToken;
    onChange();

    try {
      const activeStore = resolveStore();
      if (ctx.scratchDir && typeof activeStore?.mutate === "function") {
        const res = await activeStore.mutate({
          dir: ctx.scratchDir,
          spaceKey: targetKey,
          spaceName: ctx.spaceName || targetKey,
          op: { type: "chat-clear" },
        });
        if (!res.ok) {
          // Persist failed: keep msgMeta, undo handles, and pending proposals completely intact!
          rt.error = res.error || "Could not clear chat history.";
          onChange();
          return res;
        }
      }
      rt.msgMeta.clear();
      rt.expandedDiffs.clear();
      rt.historyOpen = false;
      rt.ephemeralMessages = [];
      rt.error = null;
      onChange({ reloadDir: ctx.scratchDir });
      return { ok: true };
    } finally {
      if (rt.busyAction === lockToken) rt.busyAction = null;
      onChange();
    }
  }

  return {
    stateFor,
    send,
    stop,
    apply,
    drop,
    undo,
    clear,
    toggleDiff,
    toggleHistory,
  };
}
