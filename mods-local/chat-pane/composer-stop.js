// Pure composer tray data, Stop button scope/validity, and view-guarded stop helper for chat-pane.
// Reuses the bridge's pre-action terminal/file checks (`target.js`) and `../_lib/stop.js` (`stopTurn`).
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.
import { APP_OF } from "../_lib/chat-target.js";
import { formatLocationParts, parseModelIdentity } from "../_lib/ops-footer.js";
import {
  NO_RECEIPT_REASON,
  NOT_WORKING_REASON,
  OTHER_SESSION_REASON,
  TERMINAL_ENDED_REASON,
  stopRefusal,
  stopTurn,
} from "../_lib/stop.js";
import {
  FILE_CHANGED_REASON,
  OTHER_PROCESS_REASON,
  checkTerminalRefusal,
  checkedTerminal,
  terminalTurn,
  verifiedFileRefusal,
} from "./target.js";

/** Machine + folder key scoping a Git status result to a specific target directory. */
export function gitTargetKey(target) {
  const cwd = target?.fgCwd ?? target?.cwd ?? null;
  const machine = target?.machine ?? null;
  return `${machine ?? ""}|${cwd ?? ""}`;
}

/**
 * Extracts the five tray values for the picked composer from live pane state.
 * Unknown or absent values stay null/0 so the view leaves them out instead of inventing them.
 */
export function buildComposerTrayData({
  target = null,
  model = null,
  modelProvider = null,
  modelId = null,
  thinkingLevel = null,
  git = null,
  homeDir = null,
} = {}) {
  const identity = parseModelIdentity({ model, modelProvider, modelId, agent: target?.agent });
  const trayModel = identity.model || null;
  const rawThink = typeof thinkingLevel === "string" ? thinkingLevel.trim() : "";
  const trayThinking = rawThink && rawThink.toLowerCase() !== "off" ? rawThink : null;
  const cwd = target?.fgCwd ?? target?.cwd ?? null;
  const loc = formatLocationParts({ cwd, homeDir, git });
  const trayFolder = loc.dirName || null;
  const isRepo = Boolean(git && git.isRepo);
  const trayBranch = isRepo && typeof git.branch === "string" && git.branch ? git.branch : null;
  const rawChanged = isRepo ? ((git.staged || 0) + (git.modified || 0) + (git.untracked || 0)) : 0;
  const trayChanged = trayBranch && rawChanged > 0 ? rawChanged : 0;
  const trayPane = typeof target?.address === "string" && target.address.trim() ? target.address.trim() : null;
  return {
    model: trayModel,
    thinking: trayThinking,
    folder: trayFolder,
    branch: trayBranch,
    changed: trayChanged,
    pane: trayPane,
  };
}

function turnStillMatches(scopeTurn, liveTurn, reportedState, { requireWorking, noticeKind }) {
  if (scopeTurn === null || scopeTurn === undefined) return true;
  if (typeof liveTurn !== "number" || !Number.isSafeInteger(liveTurn)) return false;
  if (liveTurn === scopeTurn) return true;
  if (requireWorking || noticeKind === "still_working") return false;
  // Core increments `turn` when leaving `working`: keep a non-working notice of its own ended turn.
  return liveTurn === scopeTurn + 1 && reportedState !== "working";
}

/**
 * One validity check shared by Stop render, click dispatch, pre-key guard, lock ownership, and
 * notice publication/display. Returns null when `scope` is still live in `view`, else a refusal reason.
 */
export function stopScopeRefusal(
  scope,
  view,
  { requireWorking = true, owner = null, activeStop = undefined, noticeKind = null } = {},
) {
  if (!scope || !view || view.closed || view.isCheck || view.draft) return TERMINAL_ENDED_REASON;
  if (!view.chatMode || !view.pickedTheme || view.phase) return OTHER_SESSION_REASON;
  const live = view.target;
  if (!live || live.kind !== "ready" || live.address !== scope.address) return TERMINAL_ENDED_REASON;
  if (
    !scope.bindKey
    || live.instanceKey !== scope.bindKey
    || view.activeInstanceKey !== scope.bindKey
    || view.verifiedInstanceKey !== scope.bindKey
    || !APP_OF[live.agent]
    || live.recordTitle !== scope.record
    || APP_OF[live.agent] !== scope.app
  ) {
    return OTHER_SESSION_REASON;
  }
  if (
    !scope.foregroundIdentity
    || live.foregroundIdentity !== scope.foregroundIdentity
    || live.foregroundAgent !== live.agent
  ) {
    return OTHER_PROCESS_REASON;
  }
  if (
    !scope.sessionPath
    || !scope.fileId
    || view.transcriptPath !== scope.sessionPath
    || view.transcriptFileId !== scope.fileId
    || view.transcriptGuessed
    || view.readError
  ) {
    return FILE_CHANGED_REASON;
  }
  if ((view.turnSeq ?? 0) !== scope.turnSeq) return NOT_WORKING_REASON;
  if (!turnStillMatches(scope.turn ?? null, live.turn ?? null, live.reportedState, { requireWorking, noticeKind })) {
    return NOT_WORKING_REASON;
  }
  if (owner !== null && activeStop !== owner) return OTHER_SESSION_REASON;
  if (requireWorking && live.reportedState !== "working") return NOT_WORKING_REASON;
  if (noticeKind === "still_working" && live.reportedState !== "working") return NOT_WORKING_REASON;
  return null;
}

/**
 * Captures the Stop button scope from live view state when the view is eligible to stop a working
 * turn; returns null otherwise.
 */
export function buildStopScope(view) {
  const t = view?.target;
  if (!t || t.kind !== "ready" || !APP_OF[t.agent] || typeof t.recordTitle !== "string" || !t.recordTitle) {
    return null;
  }
  const scope = {
    target: t,
    address: t.address,
    record: t.recordTitle,
    app: APP_OF[t.agent],
    bindKey: t.instanceKey,
    foregroundIdentity: t.foregroundIdentity ?? null,
    sessionPath: view.transcriptPath,
    fileId: view.transcriptFileId,
    turnSeq: view.turnSeq ?? 0,
    turn: terminalTurn(t),
  };
  return stopScopeRefusal(scope, view) === null ? scope : null;
}

/**
 * Shared binding-change and turn-change observer for both render and periodic sync.
 * Revokes Stop authority the first time the view observes a different binding, a new working turn
 * (including via core's `turn` counter), or a live scope refusal under `stopScopeRefusal`.
 */
export function observeStopTarget(state, target, { pickedTheme = undefined } = {}) {
  if (!state || state.closed) return false;
  const nextKey = target?.instanceKey ?? null;
  const nextReported = target?.kind === "ready" ? target.reportedState : null;
  const nextTurn = target?.kind === "ready" ? terminalTurn(target) : null;
  const expectedKey = state.stopBindingKey !== undefined ? state.stopBindingKey : state.activeInstanceKey;
  let changed = false;

  if (nextKey !== expectedKey) {
    state.stopBindingKey = nextKey;
    state.activeStop = null;
    state.stopNotice = null;
    state.stopTurnSeq = (state.stopTurnSeq ?? 0) + 1;
    state.lastStopReportedState = nextReported;
    state.lastStopWorkingTurn = nextReported === "working" ? nextTurn : null;
    return true;
  }

  state.stopBindingKey = nextKey;
  const prevWorkingTurn = state.lastStopWorkingTurn ?? null;
  if (
    nextReported === "working"
    && (state.lastStopReportedState !== "working"
      || (nextTurn !== null && prevWorkingTurn !== null && nextTurn !== prevWorkingTurn))
  ) {
    state.stopTurnSeq = (state.stopTurnSeq ?? 0) + 1;
    if (state.activeStop && state.activeStop.scope?.turnSeq !== state.stopTurnSeq) {
      state.activeStop = null;
    }
    changed = true;
  }
  state.lastStopReportedState = nextReported;
  if (nextReported === "working") {
    state.lastStopWorkingTurn = nextTurn;
  }

  if (state.activeStop || state.stopNotice) {
    const view = {
      closed: Boolean(state.closed),
      isCheck: Boolean(state.isCheck),
      draft: Boolean(state.draft),
      chatMode: Boolean(state.chatMode),
      pickedTheme: pickedTheme !== undefined
        ? Boolean(pickedTheme)
        : (typeof state.isPickedChatTheme === "function" ? Boolean(state.isPickedChatTheme()) : Boolean(state.pickedTheme)),
      phase: state.phase ?? null,
      target,
      activeInstanceKey: state.activeInstanceKey ?? null,
      verifiedInstanceKey: state.verifiedInstanceKey ?? null,
      transcriptPath: state.transcriptPath ?? null,
      transcriptFileId: state.transcriptFileId ?? null,
      transcriptGuessed: Boolean(state.transcriptGuessed),
      readError: state.readError ?? null,
      turnSeq: state.stopTurnSeq ?? 0,
    };
    if (state.activeStop && stopScopeRefusal(state.activeStop.scope, view, { requireWorking: false }) !== null) {
      state.activeStop = null;
      changed = true;
    }
    if (
      state.stopNotice
      && stopScopeRefusal(state.stopNotice.scope, view, { requireWorking: false, noticeKind: state.stopNotice.kind }) !== null
    ) {
      state.stopNotice = null;
      changed = true;
    }
  }
  return changed;
}

/**
 * Stops the running turn for `scope` through the shared bridge terminal/file checks (`checkedTerminal`)
 * and `_lib/stop.js` (`stopTurn`), refusing without `hc interrupt` if the fresh `hc get`, verify-only
 * transcript read (checked again after `hc get`), live view scope, core turn, or lock ownership no longer match.
 */
export async function stopViewTurn({
  scope,
  hcFn,
  verifyFile,
  readViewState,
  readOffset = 0,
  owner = null,
  getActiveStop = null,
}) {
  const checkLive = () => stopScopeRefusal(scope, readViewState?.(), {
    requireWorking: true,
    owner,
    activeStop: owner !== null ? getActiveStop?.() : undefined,
  });
  const initial = checkLive();
  if (initial) return { result: "refused", reason: initial };

  const target = scope.target;
  const file = { path: scope.sessionPath, fileId: scope.fileId };
  const rule = { record: scope.record, app: scope.app };
  const expectedTurn = scope.turn ?? null;
  const seen = {};
  const outcome = await checkedTerminal({
    target,
    file,
    readOffset,
    expectedForeground: scope.foregroundIdentity ?? target?.foregroundIdentity ?? null,
    requireForegroundAgent: true,
    expectedTurn,
    hcFn,
    verifyFile,
    checkLive,
    seen,
    act: async (address) => {
      const preKeyErr = stopRefusal(seen.fresh, rule) ?? checkLive();
      if (preKeyErr) return { result: "refused", reason: preKeyErr };
      const finalRead = typeof readOffset === "function" ? readOffset() : readOffset;
      let finalCheck = null;
      try {
        finalCheck = await verifyFile(target);
      } catch {
        finalCheck = null;
      }
      const finalFileErr = verifiedFileRefusal(finalCheck, file, finalRead, seen.checked?.head ?? null);
      if (finalFileErr) return { result: "refused", reason: finalFileErr };
      return stopTurn({
        address,
        ...rule,
        hcFn,
        terminal: seen.fresh,
        beforeKey: checkLive,
      });
    },
  });
  if (outcome.sent) return outcome.result;
  const freshTurnMismatch = expectedTurn !== null && terminalTurn(seen.fresh) !== expectedTurn;
  return {
    result: "refused",
    reason: checkTerminalRefusal(seen, { target, file })
      ?? stopRefusal(seen.fresh, rule)
      ?? seen.moved
      ?? (freshTurnMismatch ? NOT_WORKING_REASON : null)
      ?? OTHER_PROCESS_REASON,
  };
}

/**
 * Dispatches one Stop click against `lock` (`{ activeStop, stopNotice }`) using the single scope
 * validity rule for dispatch, lock ownership, key sending, owner-only release, and notice scoping.
 * Returns null when the click is ineligible or a stop for the same live scope is already in flight.
 */
export function prepareStopClick({
  lock,
  scope = null,
  readViewState,
  hcFn,
  verifyFile,
  readOffset = 0,
}) {
  const view = readViewState?.();
  const targetScope = scope ?? buildStopScope(view);
  if (stopScopeRefusal(targetScope, view) !== null) return null;
  if (lock.activeStop && stopScopeRefusal(lock.activeStop.scope, view, { requireWorking: false }) === null) {
    return null;
  }

  const owner = { scope: targetScope };
  lock.activeStop = owner;
  lock.stopNotice = null;

  const run = async () => {
    let outcome;
    try {
      outcome = await stopViewTurn({
        scope: targetScope,
        hcFn,
        verifyFile,
        readViewState,
        readOffset,
        owner,
        getActiveStop: () => lock.activeStop,
      });
    } catch {
      outcome = { result: "unconfirmed", reason: NO_RECEIPT_REASON };
    }
    const after = readViewState?.();
    const wasOwner = lock.activeStop === owner;
    if (wasOwner) {
      lock.activeStop = null;
    }
    if (!wasOwner || !after || after.closed) {
      return { outcome, released: wasOwner, published: false };
    }
    const formatted = formatStopOutcome(outcome);
    if (stopScopeRefusal(targetScope, after, { requireWorking: false, noticeKind: formatted.kind }) === null) {
      lock.stopNotice = { ...formatted, scope: targetScope };
      return { outcome, released: true, published: true };
    }
    return { outcome, released: true, published: false };
  };

  return { owner, run };
}

/** Formats the outcome of `stopTurn` into a calm one-line status descriptor for the composer. */
export function formatStopOutcome(outcome) {
  if (!outcome || typeof outcome !== "object") {
    return { tone: "warn", kind: "unconfirmed", text: "Stop not confirmed. Check the terminal." };
  }
  if (outcome.result === "accepted") {
    if (outcome.reason === "stopped") {
      return { tone: "ok", kind: "stopped", text: "Stopped." };
    }
    if (outcome.reason === "still_working") {
      return { tone: "warn", kind: "still_working", text: "Stop sent: the agent is still working." };
    }
    if (outcome.reason === "exited") {
      return { tone: "ok", kind: "exited", text: "Stopped: the terminal exited." };
    }
    return { tone: "warn", kind: "unknown", text: "Stop sent: outcome unknown. Check the terminal." };
  }
  if (outcome.result === "refused") {
    const reason = typeof outcome.reason === "string" && outcome.reason.trim() ? outcome.reason.trim() : "";
    return {
      tone: "muted",
      kind: "refused",
      text: reason ? `Stop refused: ${reason}.` : "Stop refused.",
    };
  }
  const reason = typeof outcome.reason === "string" && outcome.reason.trim() ? outcome.reason.trim() : "";
  return {
    tone: "warn",
    kind: "unconfirmed",
    text: reason ? `Stop not confirmed: ${reason}. Check the terminal.` : "Stop not confirmed. Check the terminal.",
  };
}
