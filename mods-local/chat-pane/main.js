// Chat pane: a native GPUI front end for one live Claude Code or Pi agent terminal.
// Binds once to one terminal, reads its transcript incrementally, and sends via `hc send`.
// A draft from the menu (props.pendingLaunch) has no terminal yet: its first Send starts the agent
// with that message (startup.js) and closes the draft tab.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, Textarea, TextareaState } from "gpui-base";
import {
  agents,
  checking,
  closeOverlay,
  focused,
  home,
  layout,
  openOverlay,
  panes,
  props,
  run,
  settings,
  setShared,
  shared,
  spaces,
  terminals,
  theme,
  watchFolder,
  window as herdrWindow,
} from "herdr";
import {
  CHAT_MODE_META,
  CHAT_MODE_PAIRS,
  CHAT_MODE_STATE,
  asRecord,
  exitChatModeCommands,
  layoutUsesPaneLocal,
  modeEntryForTerminal,
  pruneByLiveTerminals,
  pruneModePairs,
} from "../_lib/chat-mode.js";
import {
  bindTarget,
  isStartingSession,
  missingSessionMessage,
  resolveBoundTarget,
  showTerminalCommands,
} from "./target.js";
import {
  TranscriptParser,
  formatDuration,
  newestUnansweredToolCall,
} from "../_lib/transcript.js";
import {
  THREAD_BLOCK_PAGE,
  chatLook,
  renderFooter,
  renderJumpToLatest,
  renderThreadDescriptor,
  renderWorkingRow,
  selectVisibleThreadBlocks,
} from "./render.js";
import { appCommand, prepareSession, readTranscript, runHc, sendToTerminal } from "./host.js";
import { DELIVERY_UNCONFIRMED_LINE } from "../_lib/send.js";
import { deliverChecked, deliveryPlan } from "../_lib/deliver.js";
import {
  STOPPED_MID_SEQUENCE_LINE,
  classifyQuestionCard,
  deliverQuestionAnswers,
  isDraftComplete,
  isSingleClickQuestion,
  probeKeysConditionsSupport,
  setDraftSinglePick,
  toggleDraftMultiPick,
} from "../_lib/question-keys.js";
import { DraftLaunch, draftTabToClose, startupStep, startupText } from "./startup.js";
import { renderStartupActions } from "./startup-view.js";
import {
  CHAT_VIEW_BOXES,
  CHAT_VIEW_CLASSIC,
  READ_GUTTER,
  READ_MAX_W,
  buildBoxEntries,
  columnWidth,
  readChatView,
  writeChatView,
} from "./boxes.js";
import {
  renderBoxEntry,
  renderContextMenuView,
} from "./boxes-view.js";
import {
  DEFAULT_VISIBLE_TURNS,
  foldedEntries,
  isTurnExpanded,
} from "./folded-history.js";
import {
  foldedLook,
  renderChatModeComposer,
  renderChatModeJumpToBottom,
  renderChatModeWorkingRow,
  renderFoldedNotice,
  renderFoldedTurnRow,
  renderOpenedTurnBoxes,
  renderOpsFooter,
  renderQueuedMessageRow,
} from "./folded-view.js";
import {
  PendingMessageQueue,
  runGuardedQueuedSend,
} from "./queued-messages.js";
import {
  REFRESH_MS as QUOTA_REFRESH_MS,
  buildRows as buildQuotaRows,
} from "../_lib/quota-sources.js";
import { readQuotaFiles } from "../_lib/quota-read.js";
import { DEFAULT_OPS_FOOTER_SETTINGS } from "../_lib/ops-footer.js";
import {
  readAgySessionMeta,
  readClaudeSessionMeta,
  readClaudeUsagePollSeconds,
  readGitInfo,
  readOpsFooterSettings,
} from "../_lib/ops-footer-read.js";
import { harnessColors } from "../_lib/harness-colors.js";
import {
  COMPOSER_KEY_BINDINGS,
  COMPOSER_KEY_CONTEXT,
  COMPOSER_SUBMIT_ACTION,
  composerSendHint,
  composerSendTooltip,
  handleComposerKeyDown,
  handleComposerSubmit,
  safeComposerText,
} from "./composer-keys.js";

const POLL_WORKING_MS = 1000;
const POLL_IDLE_MS = 3000;
const GIT_WORKING_MS = 4000;
const GIT_IDLE_MS = 15_000;
const PRE_LIVE_GRACE_MS = 10_000;
const QUESTION_AWAIT_TIMEOUT_MS = 12_000;
const QUESTION_STEP_DELAY_MS = 65;
const COLUMN_MAX_W = 780;
const TRANSCRIPT_CACHE_MAX = 8;
const STOPPED_CARD_CACHE_MAX = 32;

// Module-level guarded-keys capability state (probed once via `hc keys --help` on chat-mode mount;
// fail-closed while pending or when local `hc` lacks `--if-blocked`).
let hcKeysConditionsState = null;
let hcKeysProbeInFlight = null;
// Machines whose daemon returned `needs_update` (no `keys_conditions` feature): cards stay read-only.
const unsupportedKeyMachines = new Set();
// Multi-step question cards whose key sequence stopped partway through (keyed by `${instanceKey}|${itemKey}`),
// kept across chat-mode flips so a half-sent sequence can never be retried.
const stoppedQuestionCards = new Map();
// Bounded LRU cache of chat-mode parsed transcripts across Terminal <-> Chat flips so repeat flips
// render immediately (read-only until the fresh incremental poll proves the file and offset).
const chatModeTranscriptCache = new Map();

function machineKeyOf(target) {
  return typeof target?.machine === "string" && target.machine ? target.machine : "__local__";
}

function dirnameOf(filePath) {
  if (typeof filePath !== "string" || !filePath) return null;
  const idx = filePath.lastIndexOf("/");
  return idx > 0 ? filePath.slice(0, idx) : null;
}

function targetWakeKey(target) {
  if (!target || typeof target !== "object") return "none";
  return `${target.kind ?? ""}|${target.instanceKey ?? ""}|${target.status ?? ""}|${target.reportedState ?? ""}|${target.report?.kind ?? ""}|${target.recordTitle ?? ""}`;
}

function setStoppedQuestionCard(key, error) {
  if (!key) return;
  stoppedQuestionCards.delete(key);
  stoppedQuestionCards.set(key, { error: error || STOPPED_MID_SEQUENCE_LINE });
  while (stoppedQuestionCards.size > STOPPED_CARD_CACHE_MAX) {
    const oldest = stoppedQuestionCards.keys().next().value;
    if (oldest === undefined) break;
    stoppedQuestionCards.delete(oldest);
  }
}

function saveTranscriptCache(instanceKey, entry) {
  if (!instanceKey || !entry?.parser || !entry.path || !entry.fileId) return;
  chatModeTranscriptCache.delete(instanceKey);
  chatModeTranscriptCache.set(instanceKey, entry);
  while (chatModeTranscriptCache.size > TRANSCRIPT_CACHE_MAX) {
    const oldest = chatModeTranscriptCache.keys().next().value;
    if (oldest === undefined) break;
    chatModeTranscriptCache.delete(oldest);
  }
}

function takeTranscriptCache(instanceKey) {
  if (!instanceKey || !chatModeTranscriptCache.has(instanceKey)) return null;
  const entry = chatModeTranscriptCache.get(instanceKey);
  chatModeTranscriptCache.delete(instanceKey);
  return entry;
}

const STATUS_LABEL = {
  working: "working",
  done: "done",
  idle: "idle",
  blocked: "blocked",
  file: "file",
  starting: "starting",
};

const COMPOSER_PLACEHOLDER = "Send a message to the agent";
const TERMINAL_CHANGED_LINE = "The terminal changed.";
// Send stays off while the startup card shows: the first message went with the start.
const STARTUP_SEND_LINE = {
  starting: "Send turns on when the agent has read your first message.",
  trust: "Answer the trust question in the terminal first.",
  question: "Answer the question in the terminal first.",
  failed: "The agent is not running. Send is off.",
  unverified: "Send is off: the start could not be verified.",
};
const PI_BEST_MATCH_LINE =
  "Pi names no session for a terminal. This thread is the only Pi session of this folder that started after the terminal.";
const PI_GUESSED_LINE = "This Pi thread is a best match, so the chat sends nothing. Use Terminal.";
const CLAUDE_READONLY_LINE =
  "Read-only: no session record yet. Run /compact or restart Claude Code in the terminal to send.";
const CLAUDE_READONLY_COMPOSER_LINE = "Read-only: no session record yet. Use Terminal to send.";
const BLOCKED_LINE = "Answer the question in the terminal first.";
const NO_REPORTED_STATE_LINE = "The agent reports no state that a message can go in. Send is off.";
// Shared state of drafts, by their durable ID: the tab and pane that plus-menu opened for it
// (plus-menu launch.js DRAFT_TABS writes it), and the claim of its one launch (startup.js).
const DRAFT_TABS = "chat-pane.draft-tabs";
const DRAFT_CLAIMS = "chat-pane.draft-claims";

function sharedMap(key) {
  const value = shared(key);
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

const draftClaims = {
  get: (id) => sharedMap(DRAFT_CLAIMS)[id] ?? null,
  set: (id, claim) => setShared(DRAFT_CLAIMS, { ...sharedMap(DRAFT_CLAIMS), [id]: claim }),
  clear: (id) => {
    const { [id]: _gone, ...rest } = sharedMap(DRAFT_CLAIMS);
    setShared(DRAFT_CLAIMS, rest);
  },
};

// The card of a Claude Code chat whose terminal reports no session record now (deliver.js sends
// nothing then). `menu`: a chat that the + menu started (it keeps its launch ID, so its thread
// stays readable); else a chat attached by hand, which knows its session only by the record.
function noClaudeRecord(menu) {
  const why = "The chat sends to Claude Code only while its session hook (claude-session.py of chat-pane) "
    + "names the session in the terminal. ";
  if (menu) {
    return {
      title: "Send is off: no record of this session now",
      detail: why + "The terminal reports no record of this session now. You can still read the thread. "
        + "A Desktop Chat from the + menu passes the hook when it starts Claude Code, but two options of the "
        + "menu's Claude Code command stop that: its own --settings without the hook, and --bare (it skips "
        + "every settings hook). Then change that command and start a new Desktop Chat. Else the hook did not "
        + "report this session, or it cleared the record to be safe: Send turns on only when it reports this "
        + "session again.",
    };
  }
  return {
    title: "Send is off: no Claude Code session record now",
    detail: why + "The terminal reports no record of a Claude Code session now. A Claude Code started in a "
      + "terminal needs the hook in the Claude Code settings (scripts/mods-local claude-hook --config DIR --apply adds it), and a command with --bare "
      + "skips it. Add the hook or remove --bare, then start a new Claude Code session.",
  };
}

function statusColor(t, status) {
  if (status === "working" || status === "starting") return t.working ?? t.accent;
  if (status === "blocked") return t.blocked ?? t.accent;
  if (status === "done") return t.done ?? t.accent;
  return t.idle ?? t.dim;
}

function renderAgentIcon(t, program, size, dotColor = null) {
  if (program?.icon) {
    return program.tint
      ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
      : image(program.icon).w(size).h(size).flex_none();
  }
  return div().w(7).h(7).flex_none().rounded_full().bg(dotColor ?? t.accent ?? t.foreground);
}

export default class ChatPane extends View {
  init(_given, cx) {
    this.isCheck = checking();
    this.closed = false;
    this.mountedAt = Date.now();
    const p = this.isCheck ? {} : (props() ?? {});
    this.isContextMenu = Boolean(p.contextMenu);
    if (this.isContextMenu) {
      this.menuItems = Array.isArray(p.items) ? p.items : [];
      this.menuOverlay = p.overlay ?? null;
      this.menuFocus = cx.focus_handle();
      try { this.menuFocus.focus(); } catch { /* ignore */ }
      return;
    }

    this.parser = new TranscriptParser();
    this.pendingQueue = new PendingMessageQueue();
    this.scroll = ScrollHandle.new();
    this.pinnedToBottom = true;
    this.scrollUpDistance = 0;
    this.hoveredMessageId = null;
    this.workingPulse = true;
    this.lastWorkingTail = false;
    this.lastPolledStatus = null;
    this.composerHasText = false;
    this.visibleBlocks = THREAD_BLOCK_PAGE;
    this.expandedTools = new Set();
    this.openGroups = new Set();
    this.openCalls = new Set();
    this.openThinking = new Set();
    this.openNotes = new Set();
    this.openTurns = new Set();
    this.collapsedLatest = false;
    this.visibleTurns = DEFAULT_VISIBLE_TURNS;
    this.copiedCodeId = null;
    this.lastMetaJson = "";
    this.lastNewestTurnId = null;
    this.chatMode = Boolean(p.chatMode);
    this.termPaneId = typeof p.termPane === "string" && p.termPane ? p.termPane : null;
    this.wasZoomed = Boolean(p.wasZoomed);
    this.paneWidth = 0;
    this.footerWidth = 0;
    this.lastHairline = null;
    this.lastViewMode = null;
    this.localHomeDir = this.isCheck ? null : (() => { try { return home(); } catch { return null; } })();
    this.footerSettings = { ...DEFAULT_OPS_FOOTER_SETTINGS };
    this.claudePollSeconds = null;
    this.quotaFiles = {};
    this.quotaRows = [];
    this.quotaBusy = false;
    this.quotaMachine = undefined;
    this.gitInfo = { isRepo: false };
    this.gitBusy = false;
    this.gitKey = "";
    this.lastGitReadAt = 0;
    this.agySessionMeta = null;
    this.agyMetaPath = null;
    this.agyMetaBusy = false;
    this.lastFooterTick = Math.floor(Date.now() / 30_000);

    // Bind on each start of a copy: a reload of keys.json drops the bindings of a mod
    // (src/keys.rs, install), and a new copy then brings Enter back.
    if (!this.isCheck) {
      try {
        cx.bind_keys(COMPOSER_KEY_BINDINGS);
      } catch { /* fallback to on_key_down */ }
    }

    this.propStarting = Boolean(p.starting);
    this.propAgentName = typeof p.agentName === "string" && p.agentName.trim() ? p.agentName.trim() : null;
    this.launchedMs = typeof p.launchedMs === "number" && Number.isFinite(p.launchedMs) ? p.launchedMs : null;
    // Startup of a menu launch (startup.js): sticky facts, and the phase that render() drew last.
    this.launch = { seenAgent: false, everReady: false, sawStart: false, trustAt: null };
    this.phase = null;
    this.draft = null;
    this.draftSentText = null;
    this.draftNote = null;
    if (!this.isCheck && p.pendingLaunch && typeof p.pendingLaunch === "object") {
      const pending = p.pendingLaunch;
      this.propAgentName = typeof pending.agent?.name === "string" && pending.agent.name ? pending.agent.name : this.propAgentName;
      this.draft = new DraftLaunch({
        pending, prepareSession, command: appCommand, listPanes: panes, listSpaces: spaces, claims: draftClaims,
        // This window's record of the draft's tab: the first Send starts the agent only in its space.
        draftTab: (id) => sharedMap(DRAFT_TABS)[id] ?? null,
        zoom: (pane) => run("pane.zoom", { pane }),
        // The agent's tab shows the chat now: the draft tab goes, when it is still only this draft.
        onLaunched: (text, place) => this.closeDraft(text, place),
      });
    }

    this.activeInstanceKey = null;
    this.verifiedInstanceKey = null;
    this.everSeenLive = false;
    this.everVerified = false;
    this.workingSince = null;
    this.wasStartupView = false;
    this.displayedTarget = null;
    this.transcriptPath = null;
    this.transcriptOffset = 0;
    this.transcriptFileId = null;
    this.transcriptMissing = false;
    this.transcriptMissingReason = null;
    this.transcriptGuessed = false;
    this.readError = null;
    this.sendError = null;
    this.sendErrorDetail = null;
    this.sendSeq = 0;
    this.sending = false;
    this.reading = false;
    this.questionSendInFlight = null;
    this.questionAwaiting = new Map();
    this.questionErrors = new Map();
    this.questionDrafts = new Map();
    this.questionSurfaceCache = new Map();
    this.foldedEntriesCache = null;
    this.pollWake = null;
    this.pollWakePending = false;
    this.pollLoopStarted = false;
    this.lastWakeKey = null;
    this.transcriptWatch = null;
    this.transcriptWatchDir = null;
    this.transcriptWatchGen = 0;

    this.binding = this.createInitialBinding();
    this.composer = this.createComposer();
    // A draft that may have started an agent (a claim of an earlier view): its message goes back into the box, to copy.
    const claim = this.draft?.claimedElsewhere ? this.draft.claim : null;
    if (claim && typeof claim.text === "string") {
      try { this.composer.set_value(claim.text); } catch { /* the card still shows it */ }
    }
    if (this.draft) {
      cx.spawn(async (cx) => {
        await cx.sleep(50);
        try { if (!this.closed) this.composer.focus(); } catch { /* the owner clicks into it */ }
      });
      return;
    }
    const initialTarget = this.resolveCurrentTarget();
    this.syncTargetState(initialTarget, Date.now());
    this.lastWakeKey = targetWakeKey(initialTarget);
    if (this.chatMode && !this.isCheck) {
      this.hydrateCachedTranscript(initialTarget);
      this.restoreChatModeState(initialTarget);
    }
    this.wasStartupView = this.isPreLiveStarting(initialTarget, Date.now())
      || this.isStartingTarget(initialTarget, true, Date.now());

    if (this.isCheck) return;
    if (this.chatMode) {
      this.ensureKeysConditionsProbe(cx);
      this.syncChatModeMeta(initialTarget);
      if (this.transcriptPath) {
        this.ensureTranscriptWatch(initialTarget, cx);
      }
      this.refreshFooterQuota(initialTarget, cx);
      this.refreshFooterGit(initialTarget, cx, { force: true });
      cx.timer.every(QUOTA_REFRESH_MS, (timerCx) => {
        if (this.closed) return;
        this.refreshFooterQuota(this.resolveCurrentTarget(), timerCx);
      });
    }

    cx.timer.every(1000, (cx) => {
      if (this.closed) return;
      const nowMs = Date.now();
      const target = this.resolveCurrentTarget();
      const changed = this.syncTargetState(target, nowMs);
      const isCurrentTarget = Boolean(target.instanceKey) && target.instanceKey === this.activeInstanceKey;
      const working = target.kind === "ready" && target.status === "working";
      if (working) this.workingPulse = !this.workingPulse;
      const queueChanged = this.chatMode && isCurrentTarget
        ? this.reconcilePending(target, nowMs, { pollCompleted: false })
        : false;
      const questionChanged = this.chatMode && isCurrentTarget
        ? this.reconcileQuestionState(target, nowMs)
        : false;
      const startupNow = this.isPreLiveStarting(target, nowMs)
        || (target.kind === "ready" && !this.transcriptPath && this.isStartingTarget(target, isCurrentTarget, nowMs));
      const startupEnded = this.wasStartupView && !startupNow;
      this.wasStartupView = startupNow;
      const phaseChanged = this.startupPhaseNow(target, nowMs) !== this.phase;
      const footerTick = Math.floor(nowMs / 30_000);
      const footerTicked = this.chatMode && footerTick !== this.lastFooterTick;
      if (footerTicked) this.lastFooterTick = footerTick;
      if (changed || working || queueChanged || questionChanged || startupEnded || phaseChanged || footerTicked) {
        if (this.chatMode) this.syncChatModeMeta(target);
        cx.notify();
      }
    });

    this.pollLoopStarted = true;
    cx.spawn(async (cx) => {
      while (!this.closed) {
        const nowMs = Date.now();
        const target = this.resolveCurrentTarget();
        if (this.syncTargetState(target, nowMs)) {
          if (this.chatMode) this.syncChatModeMeta(target);
          cx.notify();
        }
        if (this.chatMode) {
          this.refreshFooterGit(target, cx);
          const nextMachine = target?.machine ?? null;
          if (this.quotaMachine !== undefined && nextMachine !== this.quotaMachine) {
            this.refreshFooterQuota(target, cx);
          }
        }
        if (target.kind === "ready" || target.kind === "file") {
          await this.pollOnce(target, cx);
        }
        if (this.closed) break;
        const afterNow = Date.now();
        const afterTarget = this.resolveCurrentTarget();
        const isCurrentTarget = Boolean(afterTarget.instanceKey) && afterTarget.instanceKey === this.activeInstanceKey;
        const fastPoll = afterTarget.kind === "file"
          || (afterTarget.kind === "ready" && afterTarget.status === "working")
          || (this.chatMode && afterTarget.kind === "ready" && afterTarget.status === "blocked")
          || (this.chatMode && (this.pendingQueue.size > 0 || this.questionSendInFlight !== null || this.questionAwaiting.size > 0))
          || this.isPreLiveStarting(afterTarget, afterNow)
          || (afterTarget.kind === "ready" && !this.transcriptPath && this.isStartingTarget(afterTarget, isCurrentTarget, afterNow));
        await this.sleepPoll(cx, fastPoll ? POLL_WORKING_MS : POLL_IDLE_MS);
      }
    });
  }

  close() {
    if (this.chatMode && !this.isCheck) {
      this.saveCachedTranscript();
      this.saveChatModeState();
      this.clearChatModeMetaOnClose();
    }
    this.closed = true;
    this.stopTranscriptWatch();
    this.wakePoll();
    try { this.composer?.release(); } catch { /* ignore */ }
    try { this.scroll?.release(); } catch { /* ignore */ }
  }

  wakePoll() {
    if (typeof this.pollWake === "function") {
      const resolve = this.pollWake;
      this.pollWake = null;
      this.pollWakePending = false;
      resolve();
    } else if (this.pollLoopStarted && !this.closed) {
      this.pollWakePending = true;
    }
  }

  async sleepPoll(cx, ms) {
    if (this.closed) return;
    if (this.pollWakePending) {
      this.pollWakePending = false;
      return;
    }
    let settled = false;
    await new Promise((resolve) => {
      const done = () => {
        if (settled) return;
        settled = true;
        if (this.pollWake === done) this.pollWake = null;
        resolve();
      };
      this.pollWake = done;
      cx.sleep(ms).then(done, done);
    });
  }

  stopTranscriptWatch() {
    this.transcriptWatchGen += 1;
    const active = this.transcriptWatch;
    this.transcriptWatch = null;
    this.transcriptWatchDir = null;
    if (active) {
      try { active.cancel(); } catch { /* ignore */ }
    }
  }

  ensureTranscriptWatch(target, cx) {
    if (this.isCheck || this.closed || !this.chatMode) return;
    if (!target || target.machine || !this.transcriptPath) {
      this.stopTranscriptWatch();
      return;
    }
    const dir = dirnameOf(this.transcriptPath);
    if (!dir) {
      this.stopTranscriptWatch();
      return;
    }
    if (this.transcriptWatchDir === dir && this.transcriptWatch) return;
    this.stopTranscriptWatch();
    this.transcriptWatchDir = dir;
    const watchGen = this.transcriptWatchGen;
    cx.spawn(async () => {
      while (!this.closed && this.transcriptWatchGen === watchGen && this.transcriptWatchDir === dir) {
        let watch;
        try {
          watch = watchFolder(dir);
        } catch {
          return;
        }
        this.transcriptWatch = watch;
        let paths;
        try {
          paths = await watch;
        } catch {
          if (this.transcriptWatch === watch) this.transcriptWatch = null;
          return;
        }
        if (this.transcriptWatch === watch) this.transcriptWatch = null;
        if (this.closed || this.transcriptWatchGen !== watchGen) return;
        if (Array.isArray(paths) && paths.length > 0) {
          const tp = this.transcriptPath;
          if (!tp || paths.includes(tp) || paths.includes(dir)) {
            this.wakePoll();
          }
        }
      }
    });
  }

  hydrateCachedTranscript(target) {
    if (!this.chatMode || this.isCheck || !target || target.kind !== "ready" || !target.instanceKey) return;
    const cached = takeTranscriptCache(target.instanceKey);
    if (!cached) return;
    this.parser = cached.parser;
    this.transcriptPath = cached.path;
    this.transcriptFileId = cached.fileId;
    this.transcriptOffset = cached.offset;
    this.transcriptGuessed = Boolean(cached.guessed);
    this.lastNewestTurnId = cached.lastNewestTurnId ?? null;
    // Keep verifiedInstanceKey null until the fresh incremental pollOnce confirms the file & offset.
    this.verifiedInstanceKey = null;
    this.everVerified = false;
    this.foldedEntriesCache = null;
    this.questionSurfaceCache.clear();
  }

  saveCachedTranscript() {
    if (!this.chatMode || this.isCheck) return;
    if (!this.activeInstanceKey || !this.transcriptPath || !this.transcriptFileId || this.readError) return;
    if (!this.parser || this.parser.turns.length === 0) return;
    saveTranscriptCache(this.activeInstanceKey, {
      parser: this.parser,
      path: this.transcriptPath,
      fileId: this.transcriptFileId,
      offset: this.transcriptOffset,
      guessed: this.transcriptGuessed,
      lastNewestTurnId: this.lastNewestTurnId,
    });
  }

  ensureKeysConditionsProbe(cx) {
    if (!this.chatMode || this.isCheck || hcKeysConditionsState !== null) return;
    if (!hcKeysProbeInFlight) {
      hcKeysProbeInFlight = probeKeysConditionsSupport(runHc)
        .then((res) => {
          hcKeysConditionsState = Boolean(res?.supported);
          return hcKeysConditionsState;
        })
        .catch(() => {
          hcKeysConditionsState = false;
          return false;
        })
        .finally(() => {
          hcKeysProbeInFlight = null;
        });
    }
    const pending = hcKeysProbeInFlight;
    cx.spawn(async (spawnCx) => {
      await pending;
      if (!this.closed) spawnCx.notify();
    });
  }

  isQuestionKeysSupported(target) {
    if (this.isCheck) return false;
    if (hcKeysConditionsState !== true) return false;
    if (unsupportedKeyMachines.has(machineKeyOf(target))) return false;
    return true;
  }

  stoppedCardKey(itemKey) {
    if (!itemKey || !this.activeInstanceKey) return null;
    return `${this.activeInstanceKey}|${itemKey}`;
  }

  stoppedErrorFor(itemKey) {
    const key = this.stoppedCardKey(itemKey);
    return key ? (stoppedQuestionCards.get(key)?.error ?? null) : null;
  }

  getFoldedEntries(turns) {
    if (!Array.isArray(turns) || turns.length === 0) return [];
    if (turns === this.parser.turns) {
      const lines = this.parser.linesSeen;
      const gen = this.parser.generation;
      if (
        this.foldedEntriesCache
        && this.foldedEntriesCache.turns === turns
        && this.foldedEntriesCache.linesSeen === lines
        && this.foldedEntriesCache.generation === gen
      ) {
        return this.foldedEntriesCache.entries;
      }
      const entries = foldedEntries(turns);
      this.foldedEntriesCache = { turns, linesSeen: lines, generation: gen, entries };
      return entries;
    }
    return foldedEntries(turns);
  }

  chatModeStateKey(address = null) {
    if (typeof address === "string" && address) return address;
    if (this.binding?.mode === "terminal" && this.binding.address) return this.binding.address;
    if (this.binding?.mode === "file" && this.binding.file) return `file:${this.binding.file}`;
    return null;
  }

  restoreChatModeState(target = null) {
    const key = this.chatModeStateKey(target?.address ?? null);
    if (!key) return;
    const saved = asRecord(shared(CHAT_MODE_STATE))[key];
    if (!saved || typeof saved !== "object") return;
    if (
      typeof saved.instanceKey === "string"
      && saved.instanceKey
      && typeof target?.instanceKey === "string"
      && target.instanceKey
      && saved.instanceKey !== target.instanceKey
    ) {
      return;
    }
    if (typeof saved.draft === "string" && saved.draft) {
      try {
        this.composer?.set_value(saved.draft);
        this.composerHasText = saved.draft.trim().length > 0;
      } catch { /* ignore */ }
    }
    if (Array.isArray(saved.openTurns)) {
      for (const id of saved.openTurns) {
        if (typeof id === "string" || typeof id === "number") this.openTurns.add(id);
      }
    }
    if (Array.isArray(saved.openGroups)) {
      for (const id of saved.openGroups) {
        if (typeof id === "string") this.openGroups.add(id);
      }
    }
    if (Array.isArray(saved.openCalls)) {
      for (const id of saved.openCalls) {
        if (typeof id === "string") this.openCalls.add(id);
      }
    }
    if (Array.isArray(saved.openThinking)) {
      for (const id of saved.openThinking) {
        if (typeof id === "string") this.openThinking.add(id);
      }
    }
    if (Array.isArray(saved.expandedTools)) {
      for (const id of saved.expandedTools) {
        if (typeof id === "string") this.expandedTools.add(id);
      }
    }
    this.collapsedLatest = Boolean(saved.collapsedLatest);
  }

  saveChatModeState(address = null) {
    if (!this.chatMode || this.isCheck) return;
    const key = this.chatModeStateKey(address);
    if (!key) return;
    let draft = "";
    try { draft = this.composer?.value() ?? ""; } catch { draft = ""; }
    const termList = terminals();
    const store = pruneByLiveTerminals(shared(CHAT_MODE_STATE), termList);
    const hasState = Boolean(draft)
      || this.openTurns.size > 0
      || this.openGroups.size > 0
      || this.openCalls.size > 0
      || this.openThinking.size > 0
      || this.expandedTools.size > 0
      || this.collapsedLatest;
    if (!hasState) {
      delete store[key];
    } else {
      store[key] = {
        instanceKey: this.activeInstanceKey ?? null,
        draft,
        openTurns: [...this.openTurns],
        openGroups: [...this.openGroups],
        openCalls: [...this.openCalls],
        openThinking: [...this.openThinking],
        expandedTools: [...this.expandedTools],
        collapsedLatest: this.collapsedLatest,
      };
    }
    setShared(CHAT_MODE_STATE, store);
  }

  clearChatModeMetaOnClose() {
    const addr = this.chatModeStateKey();
    if (!addr) return;
    const raw = asRecord(shared(CHAT_MODE_META));
    if (!(addr in raw)) return;
    const next = pruneByLiveTerminals(raw, terminals());
    delete next[addr];
    setShared(CHAT_MODE_META, next);
  }

  syncChatModeMeta(target) {
    if (!this.chatMode || this.isCheck) return;
    const addr = target?.address;
    if (typeof addr !== "string" || !addr) return;
    const isCurrent = Boolean(target.instanceKey) && target.instanceKey === this.activeInstanceKey;
    const turns = isCurrent ? this.parser.turns : [];
    const entries = this.getFoldedEntries(turns).filter((e) => e.kind === "turn");
    const next = {
      turnCount: entries.length,
      agentName: target.agentName ?? this.propAgentName ?? "Agent",
      label: target.terminalLabel ?? target.address ?? "",
      status: target.status ?? "idle",
    };
    const json = JSON.stringify([addr, next]);
    if (json === this.lastMetaJson) return;
    this.lastMetaJson = json;
    const all = pruneByLiveTerminals(shared(CHAT_MODE_META), terminals(), [addr]);
    all[addr] = next;
    setShared(CHAT_MODE_META, all);
  }

  createInitialBinding() {
    if (this.isCheck) {
      return { mode: "terminal", address: "t1" };
    }
    const p = props();
    if (p?.pendingLaunch) return { mode: "none", message: "This chat has no agent yet." };
    // Old menu tabs saved a viewer-relative address. Another viewer cannot recover it safely.
    if (p?.starting && !p.binding) return { mode: "none", message: "Reopen Desktop Chat to bind its terminal pane." };
    if (p?.chatMode) {
      const explicit = typeof p?.terminal === "string" && p.terminal.trim() ? p.terminal.trim() : null;
      if (!explicit) return { mode: "none", message: "Chat mode requires a bound terminal." };
      return { mode: "terminal", address: explicit };
    }
    return bindTarget({
      propBinding: p?.binding,
      propTerminal: p?.terminal ?? null,
      propFile: p?.file ?? null,
      propAgent: p?.agent ?? null,
      terminals: terminals(),
      spaces: spaces(),
      panes: panes(),
      focused: focused(),
    });
  }

  createComposer() {
    const state = TextareaState.new({ placeholder: COMPOSER_PLACEHOLDER, value: "", rows: 2 });
    state.set_auto_grow(2, 6);
    state.set_soft_wrap(true);
    state.on("change", (_event, cx) => {
      let dirty = false;
      const nextHasText = safeComposerText(state).trim().length > 0;
      if (nextHasText !== this.composerHasText) {
        this.composerHasText = nextHasText;
        dirty = true;
      }
      if (this.sendError || this.sendErrorDetail) {
        this.sendError = null;
        this.sendErrorDetail = null;
        dirty = true;
      }
      if (dirty) cx.notify();
    });
    return state;
  }

  resolveCurrentTarget() {
    if (this.isCheck) {
      return {
        kind: "ready",
        address: "t1",
        machine: null,
        bare: "t1",
        agent: "claude",
        agentName: "Claude Code",
        terminalLabel: "coordinator",
        name: "coordinator",
        terminalName: "coordinator",
        program: null,
        status: "idle",
        pid: null,
        shellPid: null,
        createdMs: null,
        cwd: null,
        fgCwd: null,
        instanceKey: "ready:t1|claude|id=|created=|pid=",
      };
    }
    return resolveBoundTarget(this.binding, {
      terminals: terminals(),
      panes: panes(),
      agents: agents(),
      allowAgy: this.chatMode,
      expectedPaneId: this.chatMode ? this.termPaneId : null,
    });
  }

  isPreLiveStarting(target, nowMs) {
    return Boolean(
      this.propStarting
      && !this.everSeenLive
      && (this.binding?.mode === "terminal" || this.binding?.mode === "pane")
      && target?.kind === "none"
      && nowMs - this.mountedAt < PRE_LIVE_GRACE_MS,
    );
  }

  isStartingTarget(target, isCurrentTarget, nowMs) {
    if (!target || target.kind !== "ready") return false;
    return isStartingSession({
      propStarting: this.propStarting,
      createdMs: target.createdMs,
      mountedAt: this.mountedAt,
      nowMs,
      everVerified: isCurrentTarget && this.everVerified,
      missingReason: isCurrentTarget ? this.transcriptMissingReason : null,
    });
  }

  // The startup card of a menu launch, or null (startup.js). Ready: the reader verified the
  // session file of this agent once; the first message went with the start.
  startupPhaseNow(target, nowMs) {
    if (this.isCheck || this.draft) return null;
    if (this.isPreLiveStarting(target, nowMs)) return "starting";
    const key = target?.instanceKey ?? null;
    const ready = target?.kind === "ready" && Boolean(key) && key === this.activeInstanceKey
      && this.verifiedInstanceKey === key && Boolean(this.transcriptPath);
    const step = startupStep(this.launch, {
      launched: this.propStarting && this.binding?.mode === "pane",
      target, ready, nowMs,
      startedMs: target?.createdMs ?? this.launchedMs ?? this.mountedAt,
    });
    this.launch = step.launch;
    return step.phase;
  }

  clearTranscriptState() {
    this.verifiedInstanceKey = null;
    this.everVerified = false;
    this.transcriptPath = null;
    this.transcriptOffset = 0;
    this.transcriptFileId = null;
    this.transcriptMissing = false;
    this.transcriptMissingReason = null;
    this.transcriptGuessed = false;
    this.readError = null;
    this.visibleBlocks = THREAD_BLOCK_PAGE;
    this.visibleTurns = DEFAULT_VISIBLE_TURNS;
    this.expandedTools.clear();
    this.openGroups?.clear();
    this.openCalls?.clear();
    this.openThinking?.clear();
    this.openNotes?.clear();
    this.openTurns?.clear();
    this.agySessionMeta = null;
    this.agyMetaPath = null;
    this.collapsedLatest = false;
    this.lastNewestTurnId = null;
    this.pinnedToBottom = true;
    this.scrollUpDistance = 0;
    this.hoveredMessageId = null;
    this.pendingQueue?.reset();
    this.questionSendInFlight = null;
    this.questionAwaiting?.clear();
    this.questionErrors?.clear();
    this.questionDrafts?.clear();
    this.questionSurfaceCache?.clear();
    this.foldedEntriesCache = null;
    this.stopTranscriptWatch();
    this.parser.reset();
  }

  reconcileQuestionState(target, nowMs = Date.now()) {
    if (!this.chatMode) return false;
    let changed = false;
    const latest = newestUnansweredToolCall(this.parser.turns);
    const activeKey = latest && latest.question && latest.question.state === "pending" ? latest.itemKey : null;
    const blockedQuestion = target?.kind === "ready"
      && target.status === "blocked"
      && target.reportedState === "blocked"
      && target.report?.kind === "question";

    for (const [itemKey, entry] of [...this.questionAwaiting.entries()]) {
      if (itemKey !== activeKey) {
        this.questionAwaiting.delete(itemKey);
        this.questionErrors.delete(itemKey);
        this.questionDrafts.delete(itemKey);
        changed = true;
      } else if (nowMs - entry.at >= QUESTION_AWAIT_TIMEOUT_MS) {
        this.questionAwaiting.delete(itemKey);
        if (blockedQuestion) {
          if (entry.multiStep) {
            setStoppedQuestionCard(
              this.stoppedCardKey(itemKey),
              "Answers were not recorded in the transcript yet. Finish in the terminal.",
            );
          } else {
            this.questionErrors.set(
              itemKey,
              "Answer was not recorded in the transcript yet. Try again or answer in the terminal.",
            );
          }
        }
        changed = true;
      }
    }
    for (const itemKey of [...this.questionErrors.keys()]) {
      if (itemKey !== activeKey) {
        this.questionErrors.delete(itemKey);
        changed = true;
      }
    }
    for (const itemKey of [...this.questionDrafts.keys()]) {
      if (itemKey !== activeKey) {
        this.questionDrafts.delete(itemKey);
        changed = true;
      }
    }
    if (this.activeInstanceKey) {
      const prefix = `${this.activeInstanceKey}|`;
      const keepKey = activeKey ? `${prefix}${activeKey}` : null;
      for (const fullKey of [...stoppedQuestionCards.keys()]) {
        if (fullKey.startsWith(prefix) && fullKey !== keepKey) {
          stoppedQuestionCards.delete(fullKey);
          changed = true;
        }
      }
    }
    return changed;
  }

  reconcilePending(target, nowMs = Date.now(), { pollCompleted = false } = {}) {
    if (!this.chatMode || !this.pendingQueue) return false;
    const working = target?.kind === "ready" && target.status === "working";
    const { changed, expired } = this.pendingQueue.reconcile(this.parser.turns, {
      working,
      nowMs,
      pollCompleted,
    });
    if (expired.length > 0 && !this.sendError) {
      this.sendError = "A sent message did not appear in the transcript. Check the terminal.";
      this.sendErrorDetail = null;
    }
    return changed;
  }

  syncTargetState(target, nowMs = Date.now()) {
    this.displayedTarget = target;
    let changed = false;
    const nextWake = targetWakeKey(target);
    if (this.pollLoopStarted && nextWake !== this.lastWakeKey) {
      this.lastWakeKey = nextWake;
      this.wakePoll();
    } else if (!this.pollLoopStarted) {
      this.lastWakeKey = nextWake;
    }
    if (target && (target.kind === "ready" || target.kind === "unsupported")) {
      if (!this.everSeenLive) {
        this.everSeenLive = true;
        changed = true;
      }
    }

    const nextKey = target?.instanceKey ?? null;
    if (nextKey !== this.activeInstanceKey) {
      this.activeInstanceKey = nextKey;
      this.clearTranscriptState();
      this.sendError = null;
      this.sendErrorDetail = null;
      this.workingSince = target?.kind === "ready" && target.status === "working" ? nowMs : null;
      return true;
    }

    if (target?.kind === "ready" && target.status === "working") {
      if (this.workingSince === null) {
        this.workingSince = nowMs;
        changed = true;
      }
    } else if (this.workingSince !== null) {
      this.workingSince = null;
      changed = true;
    }

    return changed;
  }

  async pollOnce(target, cx) {
    if (this.reading || this.closed) return;
    const bindKey = target?.instanceKey ?? null;
    if (!bindKey || bindKey !== this.activeInstanceKey) return;
    this.reading = true;
    try {
      let anyUpdate = false;
      for (let chunk = 0; chunk < 20; chunk += 1) {
        const res = await readTranscript({ ...target, address: target.bare,
          path: this.transcriptPath, fileId: this.transcriptFileId, offset: this.transcriptOffset });
        const live = this.resolveCurrentTarget();
        if (this.closed || bindKey !== this.activeInstanceKey || live.instanceKey !== bindKey) return;
        if (!res.ok) {
          this.readError = res.error || "Could not read transcript.";
          cx.notify();
          return;
        }
        this.readError = null;
        if (!res.path) {
          const reason = res.reason ?? null;
          const hadState = this.transcriptPath !== null
            || this.verifiedInstanceKey !== null
            || this.parser.turns.length > 0
            || !this.transcriptMissing
            || this.transcriptMissingReason !== reason;
          if (hadState) {
            const keptEverVerified = this.everVerified;
            this.clearTranscriptState();
            this.everVerified = keptEverVerified;
            this.transcriptMissing = true;
            this.transcriptMissingReason = reason;
            anyUpdate = true;
          }
          break;
        }

        if (this.transcriptMissing) {
          this.transcriptMissing = false;
          this.transcriptMissingReason = null;
          anyUpdate = true;
        }
        const switched = Boolean(res.reset)
          || (this.transcriptPath !== null && res.path !== this.transcriptPath)
          || (this.transcriptFileId !== null && typeof res.file_id === "string" && res.file_id !== this.transcriptFileId);
        if (switched) {
          this.parser.reset();
          this.pendingQueue?.reset();
          this.expandedTools.clear();
          this.openGroups?.clear();
          this.openCalls?.clear();
          this.openThinking?.clear();
          this.openNotes?.clear();
          this.openTurns?.clear();
          this.agySessionMeta = null;
          this.agyMetaPath = null;
          this.collapsedLatest = false;
          this.lastNewestTurnId = null;
          this.visibleBlocks = THREAD_BLOCK_PAGE;
          this.visibleTurns = DEFAULT_VISIBLE_TURNS;
          this.pinnedToBottom = true;
          this.scrollUpDistance = 0;
          this.hoveredMessageId = null;
          this.questionSendInFlight = null;
          this.questionAwaiting?.clear();
          this.questionErrors?.clear();
          this.questionDrafts?.clear();
          this.questionSurfaceCache?.clear();
          this.foldedEntriesCache = null;
          anyUpdate = true;
        }
        if (this.verifiedInstanceKey !== bindKey || this.transcriptPath !== res.path) {
          anyUpdate = true;
        }
        this.transcriptPath = res.path;
        this.verifiedInstanceKey = bindKey;
        this.everVerified = true;
        this.ensureTranscriptWatch(live, cx);
        // A reader without the field counts as a guess: Send stays off (fail closed).
        const guessed = res.guessed !== false;
        if (guessed !== this.transcriptGuessed) {
          this.transcriptGuessed = guessed;
          anyUpdate = true;
        }
        if (typeof res.offset === "number") this.transcriptOffset = res.offset;
        if (typeof res.file_id === "string") this.transcriptFileId = res.file_id;
        const gotLines = Array.isArray(res.lines) && res.lines.length > 0;
        if (gotLines) {
          this.parser.pushLines(res.lines);
          anyUpdate = true;
        }
        if (res.eof || !gotLines) break;
      }
      if (this.chatMode && this.transcriptPath) {
        const liveNow = this.resolveCurrentTarget();
        if (liveNow.instanceKey === bindKey) {
          if (this.reconcilePending(liveNow, Date.now(), { pollCompleted: true })) {
            anyUpdate = true;
          }
          if (this.reconcileQuestionState(liveNow, Date.now())) {
            anyUpdate = true;
          }
        }
      }
      const enteredWorking = this.chatMode && target.status === "working" && this.lastPolledStatus !== "working";
      this.lastPolledStatus = target.status ?? null;
      if (anyUpdate || enteredWorking) {
        if (anyUpdate && this.chatMode) {
          const turnEntries = this.getFoldedEntries(this.parser.turns).filter((e) => e.kind === "turn");
          const latestId = turnEntries.length > 0 ? turnEntries[turnEntries.length - 1].turn.id : null;
          if (this.lastNewestTurnId !== null && latestId !== null && latestId !== this.lastNewestTurnId) {
            this.collapsedLatest = false;
          }
          if (latestId !== null) this.lastNewestTurnId = latestId;
          this.syncChatModeMeta(target);
          if ((target.agent === "agy" || target.agent === "claude") && this.transcriptPath) {
            this.refreshAgyMeta(target, cx);
          }
        }
        if (this.pinnedToBottom) {
          this.scrollToBottom(target, this.viewMode(), { toEnd: true });
          if (this.chatMode) {
            // Re-anchor once GPUI finishes measuring newly parsed turns and Markdown replies.
            cx.spawn(async (scrollCx) => {
              await scrollCx.sleep(35);
              if (this.closed || !this.pinnedToBottom) return;
              this.scrollToBottom(target, this.viewMode(), { toEnd: true });
              scrollCx.notify();
            });
          }
        }
      }
      if (anyUpdate || target.status === "working") {
        cx.notify();
      }
    } finally {
      this.reading = false;
    }
  }

  hasPendingWorkingBlock(target, turns) {
    if (!target || target.kind !== "ready" || target.status !== "working") return false;
    if (turns.length === 0) return Boolean(this.transcriptPath);
    const last = turns[turns.length - 1];
    return selectVisibleThreadBlocks([last], { maxBlocks: 1, isWorking: true, pendingWorking: true }).pendingWorking;
  }

  countThreadChildren(target, turns) {
    const isWorking = target?.kind === "ready" && target.status === "working";
    const pendingWorking = turns.length === 0 ? this.hasPendingWorkingBlock(target, turns) : isWorking;
    return selectVisibleThreadBlocks(turns, {
      maxBlocks: this.visibleBlocks,
      isWorking,
      pendingWorking,
      totalBlocks: turns === this.parser.turns ? this.parser.totalBlocks : null,
    }).totalChildren;
  }

  viewMode() {
    return this.isCheck ? CHAT_VIEW_BOXES : readChatView(shared);
  }

  setViewMode(mode, cx) {
    if (this.isCheck) return;
    const next = writeChatView(setShared, mode);
    if (this.pinnedToBottom) {
      this.scrollToBottom(this.displayedTarget, next);
    }
    cx.notify();
  }

  chatModeShowsPendingWorking(target, entries) {
    if (!target || target.kind !== "ready" || target.status !== "working") return false;
    const turnEntries = entries.filter((e) => e.kind === "turn");
    if (turnEntries.length === 0) return Boolean(this.transcriptPath);
    const latest = turnEntries[turnEntries.length - 1];
    const expanded = isTurnExpanded(latest.turn.id, {
      isLatest: true,
      openTurns: this.openTurns,
      collapsedLatest: this.collapsedLatest,
    });
    const latestShowsWorking = expanded && (!latest.hasReply || latest.isRunning);
    return !latestShowsWorking;
  }

  scrollToBottom(target = this.displayedTarget, mode = this.viewMode(), { toEnd = false } = {}) {
    if (this.chatMode) {
      const entries = this.getFoldedEntries(this.parser.turns);
      const pendingCount = this.pendingQueue ? this.pendingQueue.size : 0;
      const showPendingWorking = this.chatModeShowsPendingWorking(target, entries);
      if (entries.length === 0 && pendingCount === 0 && !showPendingWorking) return;
      const hiddenCount = Math.max(0, entries.length - this.visibleTurns);
      const visibleCount = entries.length - hiddenCount;
      const turnEntries = entries.filter((e) => e.kind === "turn");
      const latestId = turnEntries.length > 0 ? turnEntries[turnEntries.length - 1].turn.id : null;
      const openOlderCount = turnEntries.filter((e) => e.turn.id !== latestId && this.openTurns.has(e.turn.id)).length;
      const prefix = (hiddenCount > 0 ? 1 : 0) + (openOlderCount > 0 ? 1 : 0);
      const total = prefix + visibleCount + (showPendingWorking ? 1 : 0) + pendingCount + 1; // +1 bottom sentinel
      this.scrollUpDistance = 0;
      try {
        this.scroll?.scroll_to_item(Math.max(0, total - 1));
      } catch { /* ignore */ }
      return;
    }
    if (mode !== CHAT_VIEW_CLASSIC) {
      const turns = this.parser.turns;
      const isWorking = target?.kind === "ready" && target.status === "working";
      const pendingWorking = turns.length === 0 ? this.hasPendingWorkingBlock(target, turns) : isWorking;
      const all = buildBoxEntries(turns, { isWorking, pendingWorking, nowMs: Date.now() });
      const shown = all.length > this.visibleBlocks ? this.visibleBlocks : all.length;
      const count = (all.length > this.visibleBlocks ? 1 : 0) + shown + (all.length > 0 ? 1 : 0);
      if (count === 0) return;
      try {
        this.scroll?.scroll_to_item(count - 1);
      } catch { /* ignore */ }
      return;
    }
    const count = this.countThreadChildren(target, this.parser.turns);
    if (count === 0) return;
    try {
      this.scroll?.scroll_to_item(count - 1);
    } catch { /* ignore */ }
  }

  chatModeExitPlan(address = null) {
    const paneList = panes();
    const termList = terminals();
    const rawPairs = asRecord(shared(CHAT_MODE_PAIRS));
    const addr = address || (this.binding?.mode === "terminal" ? this.binding.address : null);
    const entry = modeEntryForTerminal(rawPairs, { termPaneId: this.termPaneId, terminal: addr }, paneList);
    const termPane = (this.termPaneId ? paneList.find((p) => p && p.pane === this.termPaneId && Boolean(p.terminal)) : null)
      ?? (addr ? paneList.find((p) => p && p.terminal === addr) : null)
      ?? null;
    const chatPane = entry?.chatPane
      ?? (termPane
        ? paneList.find((p) => p && p.tab === termPane.tab && p.terminal === null && p.mod === "chat-pane" && p.zoomed)?.pane
        : null)
      ?? null;
    const cmds = exitChatModeCommands({
      chatPaneId: chatPane ?? null,
      termPaneId: entry?.orphaned ? null : (termPane?.pane ?? this.termPaneId),
      terminal: addr,
      wasZoomed: Boolean(entry?.wasZoomed ?? this.wasZoomed),
      panes: paneList,
      terminals: termList,
    });
    return { cmds, chatPane, rawPairs, paneList };
  }

  openTerminal(address) {
    if (this.isCheck) return;
    if (this.chatMode) {
      if (address) this.saveChatModeState(address);
      const { cmds, chatPane, rawPairs, paneList } = this.chatModeExitPlan(address);
      const pruned = pruneModePairs(rawPairs, paneList, { keepOrphaned: true });
      const closesSelf = chatPane && cmds.some(([name, args]) => name === "pane.close" && args?.pane === chatPane);
      if (closesSelf) delete pruned[chatPane];
      if (JSON.stringify(pruned) !== JSON.stringify(rawPairs)) {
        setShared(CHAT_MODE_PAIRS, pruned);
      }
      for (const [name, args] of cmds) {
        run(name, args);
      }
      return;
    }
    if (!address) return;
    const cmds = showTerminalCommands(address, panes(), this.binding);
    for (const [name, args] of cmds) {
      run(name, args);
    }
  }

  // The readiness rule of Send: a verified session file that the reader did not guess, and a
  // state that the agent itself reports and that a message may go in (deliver.js deliveryPlan).
  canSend(target = this.resolveCurrentTarget()) {
    if (this.isCheck || this.sending) return false;
    if (this.draft) return !this.draft.busy;
    // Send stays off while the startup card shows (the owner's rule: no message waits for a start).
    if (this.phase) return false;
    if (!target || target.kind !== "ready") return false;
    if (target.agent !== "claude" && target.agent !== "pi") return false;
    const key = target.instanceKey ?? null;
    if (!key || key !== this.activeInstanceKey) return false;
    if (this.verifiedInstanceKey !== key || !this.transcriptPath || !this.transcriptFileId) return false;
    if (this.readError || this.transcriptGuessed) return false;
    return deliveryPlan(target) !== null;
  }

  sendDisabledReason(target, isCurrentTarget, nowMs, { hasLiveInteractiveQuestion = false, hasStoppedQuestion = false } = {}) {
    if (this.sending) return null;
    if (this.draft) {
      if (!this.draft.id) return "Send is off: this draft has no ID.";
      if (this.draft.claimedElsewhere) return "Send is off: this draft may have started an agent.";
      return this.draft.state === "launching" ? `Starting ${this.propAgentName ?? "the agent"}…` : this.draft.busy ? "Send is off." : null;
    }
    if (this.phase) return STARTUP_SEND_LINE[this.phase] ?? null;
    if (target?.kind === "file") return "Preview only — live send requires a bound agent terminal.";
    if (!isCurrentTarget || !target || target.kind !== "ready") return TERMINAL_CHANGED_LINE;
    if (target.agent === "agy") return "Read-only for agy — use Terminal to send.";
    if (this.readError) return this.readError;
    if (!this.transcriptPath || this.verifiedInstanceKey !== target.instanceKey) {
      const starting = this.isStartingTarget(target, isCurrentTarget, nowMs);
      return missingSessionMessage({
        agent: target.agent,
        missingReason: this.transcriptMissingReason,
        starting,
        agentName: target.agentName,
        hasRecord: Boolean(target.recordTitle || target.sessionId),
      });
    }
    if (this.transcriptGuessed) {
      return target.agent === "claude" ? CLAUDE_READONLY_COMPOSER_LINE : PI_GUESSED_LINE;
    }
    if (deliveryPlan(target) === null) {
      if (this.claudeRecordMissing(target)) {
        return "Send is off: no Claude Code session record now (run scripts/mods-local claude-hook).";
      }
      if (target.reportedState === "blocked" || target.status === "blocked") {
        const kind = target.report?.kind ?? null;
        if (kind === "permission") return "Approve or deny the permission prompt in the terminal first.";
        if (kind === "auth") return "Complete authentication in the terminal first.";
        if (hasStoppedQuestion) return "Finish answering the question in the terminal.";
        if (hasLiveInteractiveQuestion) return "Answer the question above, or open the terminal first.";
        return BLOCKED_LINE;
      }
      return NO_REPORTED_STATE_LINE;
    }
    return null;
  }

  // After a launch that worked: close the draft's tab (`place`, the draft's own pane that the Send
  // found from plus-menu's record for its ID) only when the record still names it, it still holds
  // only this chat pane, and the text is the one that was sent. Else the tab stays, with a note.
  closeDraft(sentText, place) {
    const where = this.draft?.id ? sharedMap(DRAFT_TABS)[this.draft.id] : null;
    let text = null;
    try { text = this.composer?.value() ?? null; } catch { /* unknown: the tab stays */ }
    const close = draftTabToClose({ place, where, panes: panes(), text, sentText });
    if (close.tab) {
      run("tab.close", { id: close.tab });
      return;
    }
    this.draftNote = close.keep === "edited" ? "The text changed after Send, so this tab stays open. You can close it."
      : close.keep === "changed" ? "This tab holds more than the draft now, so it stays open. You can close it."
        : "Its chat is in the agent's tab. You can close this tab.";
  }

  // The first Send of a draft: the agent starts with this message as its task (startup.js). The
  // launch is the one the draft makes; Send is off from here on until it failed before tab.new.
  handleDraftSend(cx) {
    if (!this.draft || this.draft.busy) return;
    let text = "";
    try {
      text = this.composer?.value() ?? "";
    } catch {
      return;
    }
    if (!text.trim()) return;
    this.draftSentText = text;
    const launching = this.draft.send(text);
    this.sendError = null;
    this.sendErrorDetail = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const result = await launching;
      if (this.closed) return;
      // A failure before tab.new (renderDraft shows it as a card): the owner may send again.
      cx.notify();
    });
  }

  handleSend(cx) {
    if (this.draft) {
      this.handleDraftSend(cx);
      return;
    }
    const target = this.resolveCurrentTarget();
    if (!this.canSend(target)) return;
    const bindKey = target.instanceKey;
    const sessionPath = this.transcriptPath;
    const fileId = this.transcriptFileId;

    let sentText = "";
    try {
      sentText = this.composer?.value() ?? "";
    } catch {
      return;
    }
    if (!sentText.trim()) return;

    const sendId = ++this.sendSeq;
    this.sending = true;
    this.sendError = null;
    this.sendErrorDetail = null;

    const deliver = () => deliverChecked({
      target, text: sentText,
      expect: { path: sessionPath, fileId },
      verify: () => readTranscript({ ...target, address: target.bare, verifyOnly: true }),
      current: () => {
        const atSend = this.resolveCurrentTarget();
        const same = !this.closed && atSend.instanceKey === bindKey && this.activeInstanceKey === bindKey
          && !this.readError && !this.transcriptGuessed
          && this.transcriptPath === sessionPath && this.transcriptFileId === fileId;
        return same ? atSend : null;
      },
      send: sendToTerminal,
    });

    if (this.chatMode) {
      // runGuardedQueuedSend executes up to `await deliver()` synchronously, so the queued
      // bubble appears on this very frame before deliverChecked finishes.
      const sendPromise = runGuardedQueuedSend({
        queue: this.pendingQueue,
        canSendNow: true,
        target,
        text: sentText,
        turns: this.parser.turns,
        onEnqueue: () => {
          this.pinnedToBottom = true;
          this.scrollUpDistance = 0;
          this.scrollToBottom(target, this.viewMode(), { toEnd: true });
          cx.notify();
          cx.spawn(async (scrollCx) => {
            await scrollCx.sleep(35);
            if (this.closed || !this.pinnedToBottom) return;
            this.scrollToBottom(target, this.viewMode(), { toEnd: true });
            scrollCx.notify();
          });
        },
        deliver,
        isStillCurrent: () => {
          if (this.closed) return false;
          const live = this.resolveCurrentTarget();
          return live.kind === "ready"
            && live.instanceKey === bindKey
            && bindKey === this.activeInstanceKey
            && this.transcriptPath === sessionPath
            && this.transcriptFileId === fileId;
        },
      });
      cx.spawn(async (spawnCx) => {
        let outcome;
        try {
          outcome = await sendPromise;
        } catch (err) {
          if (this.closed) return;
          this.sending = false;
          if (sendId === this.sendSeq) {
            this.sendError = DELIVERY_UNCONFIRMED_LINE;
            this.sendErrorDetail = String(err?.message ?? err ?? "").split(/\r?\n/)[0] || null;
          }
          spawnCx.notify();
          return;
        }
        if (this.closed) return;
        const { sent, result } = outcome;
        if (!sent) {
          this.sending = false;
          this.syncTargetState(this.resolveCurrentTarget());
          this.verifiedInstanceKey = null;
          this.sendError = "Session not verified. Message not sent.";
          spawnCx.notify();
          return;
        }
        this.sending = false;
        const live = this.resolveCurrentTarget();
        const sameSession = live.kind === "ready"
          && live.instanceKey === bindKey
          && bindKey === this.activeInstanceKey
          && this.transcriptPath === sessionPath && this.transcriptFileId === fileId;
        if (!sameSession) {
          spawnCx.notify();
          return;
        }
        if (result?.ok) {
          this.sendError = null;
          this.sendErrorDetail = null;
          try {
            if ((this.composer?.value() ?? "") === sentText) {
              this.composer?.set_value("");
              this.composerHasText = false;
            }
          } catch { /* ignore */ }
          this.saveChatModeState(live.address);
          this.pinnedToBottom = true;
          this.scrollUpDistance = 0;
          this.scrollToBottom(live, this.viewMode(), { toEnd: true });
          // Promptly check the transcript once the core confirmed delivery.
          spawnCx.spawn(async (pollCx) => {
            await pollCx.sleep(150);
            if (this.closed) return;
            const nowTarget = this.resolveCurrentTarget();
            if (nowTarget.kind === "ready" && nowTarget.instanceKey === bindKey) {
              await this.pollOnce(nowTarget, pollCx);
            }
          });
        } else if (!result?.skipped && sendId === this.sendSeq) {
          this.sendError = result?.error || DELIVERY_UNCONFIRMED_LINE;
          this.sendErrorDetail = result?.detail || null;
        }
        spawnCx.notify();
      });
      return;
    }

    cx.notify();

    cx.spawn(async (cx) => {
      // Rediscover the session without advancing the poll's cursor. Then check the live target
      // again: the terminal or agent may have changed during the read. The core types only while
      // the agent still reports the checked state, app and session record (deliver.js).
      const { sent, result } = await deliver();
      if (this.closed) return;
      if (!sent) {
        this.sending = false;
        this.syncTargetState(this.resolveCurrentTarget());
        this.verifiedInstanceKey = null;
        this.sendError = "Session not verified. Message not sent.";
        cx.notify();
        return;
      }
      this.sending = false;
      const live = this.resolveCurrentTarget();
      const sameSession = live.kind === "ready"
        && live.instanceKey === bindKey
        && bindKey === this.activeInstanceKey
        && this.transcriptPath === sessionPath && this.transcriptFileId === fileId;
      if (!sameSession) {
        cx.notify();
        return;
      }
      if (result.ok) {
        this.sendError = null;
        this.sendErrorDetail = null;
        try {
          if ((this.composer?.value() ?? "") === sentText) {
            this.composer?.set_value("");
          }
        } catch { /* ignore */ }
        this.pinnedToBottom = true;
        this.scrollToBottom(live, this.viewMode(), { toEnd: true });
      } else if (!result.skipped && sendId === this.sendSeq) {
        this.sendError = result.error || DELIVERY_UNCONFIRMED_LINE;
        this.sendErrorDetail = result.detail || null;
      }
      cx.notify();
    });
  }

  handleSelectQuestionOption(item, questionIndex, optionIndex, cx) {
    if (this.isCheck || this.closed || !this.chatMode) return;
    const cardItemKey = item?.itemKey ?? null;
    if (!cardItemKey || !item?.question) return;
    if (this.questionSendInFlight !== null || this.questionAwaiting.has(cardItemKey) || this.stoppedErrorFor(cardItemKey)) {
      return;
    }
    const prev = this.questionDrafts.get(cardItemKey) ?? null;
    const next = setDraftSinglePick(item.question, prev, questionIndex, optionIndex);
    this.questionDrafts.set(cardItemKey, next);
    this.questionErrors.delete(cardItemKey);
    cx.notify();
  }

  handleToggleQuestionOption(item, questionIndex, optionIndex, checked, cx) {
    if (this.isCheck || this.closed || !this.chatMode) return;
    const cardItemKey = item?.itemKey ?? null;
    if (!cardItemKey || !item?.question) return;
    if (this.questionSendInFlight !== null || this.questionAwaiting.has(cardItemKey) || this.stoppedErrorFor(cardItemKey)) {
      return;
    }
    const prev = this.questionDrafts.get(cardItemKey) ?? null;
    const next = toggleDraftMultiPick(item.question, prev, questionIndex, optionIndex, checked);
    this.questionDrafts.set(cardItemKey, next);
    this.questionErrors.delete(cardItemKey);
    cx.notify();
  }

  handleAnswerQuestion(item, optionIndex, cx) {
    this.submitQuestionKeys(item, { optionIndex }, cx);
  }

  handleSubmitQuestion(item, cx) {
    if (this.isCheck || this.closed || !this.chatMode) return;
    const cardItemKey = item?.itemKey ?? null;
    if (!cardItemKey || !item?.question) return;
    const picks = this.questionDrafts.get(cardItemKey) ?? null;
    if (!isDraftComplete(item.question, picks)) return;
    this.submitQuestionKeys(item, { picks }, cx);
  }

  submitQuestionKeys(item, { optionIndex = null, picks = null }, cx) {
    if (this.isCheck || this.closed || !this.chatMode) return;
    const cardItemKey = item?.itemKey ?? null;
    if (!cardItemKey) return;
    // Ignore duplicate clicks while sending, waiting for transcript, or after a mid-sequence stop.
    if (this.questionSendInFlight !== null || this.questionAwaiting.has(cardItemKey) || this.stoppedErrorFor(cardItemKey)) {
      return;
    }

    const initialTarget = this.resolveCurrentTarget();
    if (!this.isQuestionKeysSupported(initialTarget)) return;
    const boundAddress = this.binding?.mode === "terminal"
      ? this.binding.address
      : (initialTarget.kind === "ready" ? initialTarget.address : null);
    const expectedInstanceKey = this.activeInstanceKey;
    const expectedSession = { path: this.transcriptPath, fileId: this.transcriptFileId };
    const cardCallId = item?.id ?? null;
    const multiStep = picks !== null || !isSingleClickQuestion(item?.question);

    this.questionSendInFlight = { itemKey: cardItemKey, optionIndex, picks, startedAt: Date.now() };
    this.questionErrors.delete(cardItemKey);
    cx.notify();

    cx.spawn(async (spawnCx) => {
      try {
        const outcome = await deliverQuestionAnswers({
          boundAddress,
          expectedInstanceKey,
          expectedSession,
          cardItemKey,
          cardCallId,
          optionIndex,
          picks,
          inFlight: false,
          keysSupported: this.isQuestionKeysSupported(initialTarget),
          stopped: Boolean(this.stoppedErrorFor(cardItemKey)),
          readFresh: async () => {
            const preTarget = this.resolveCurrentTarget();
            if (this.closed || preTarget.kind !== "ready" || preTarget.instanceKey !== expectedInstanceKey) {
              return { target: preTarget, verifiedSession: null, turns: this.parser.turns };
            }
            // Wait briefly if a background poll is already reading so offsets stay consistent.
            let waited = 0;
            while (this.reading && waited < 1000 && !this.closed) {
              await spawnCx.sleep(25);
              waited += 25;
            }
            // A poll that still reads after the wait: refuse the send, do not read beside it.
            if (this.reading) return { target: preTarget, verifiedSession: null, turns: this.parser.turns };
            let verifiedSession = null;
            if (!this.closed) {
              this.reading = true;
              try {
                for (let chunk = 0; chunk < 10; chunk += 1) {
                  const res = await readTranscript({
                    ...preTarget,
                    address: preTarget.bare,
                    path: this.transcriptPath,
                    fileId: this.transcriptFileId,
                    offset: this.transcriptOffset,
                  });
                  verifiedSession = res;
                  if (!res?.ok || !res.path || res.reset
                      || res.path !== expectedSession.path
                      || res.file_id !== expectedSession.fileId) {
                    break;
                  }
                  if (typeof res.offset === "number") this.transcriptOffset = res.offset;
                  const gotLines = Array.isArray(res.lines) && res.lines.length > 0;
                  if (gotLines) this.parser.pushLines(res.lines);
                  if (res.eof || !gotLines) break;
                }
              } finally {
                this.reading = false;
              }
            }
            const liveTarget = this.closed ? null : this.resolveCurrentTarget();
            return { target: liveTarget, verifiedSession, turns: this.parser.turns };
          },
          checkBetween: ({ address, condition }) => {
            if (this.closed) return { ok: false, reason: "pane_closed" };
            const liveTarget = this.resolveCurrentTarget();
            const liveRecord = typeof liveTarget?.recordTitle === "string" && liveTarget.recordTitle
              ? liveTarget.recordTitle
              : null;
            const ok = Boolean(
              liveTarget
              && liveTarget.kind === "ready"
              && liveTarget.address === address
              && liveTarget.instanceKey === expectedInstanceKey
              && liveTarget.status === "blocked"
              && liveTarget.reportedState === "blocked"
              && liveTarget.report?.kind === "question"
              && liveTarget.reportedApp === condition.app
              && liveRecord === (condition.record ?? null),
            );
            return ok ? { ok: true } : { ok: false, reason: "mid_sequence_state_changed" };
          },
          sleepFn: (ms) => spawnCx.sleep(ms),
          stepDelayMs: QUESTION_STEP_DELAY_MS,
          hcFn: runHc,
        });

        // The stop and the "core does not check" facts live at module level: record them also when
        // the view closed during the sequence, so a flip back never offers a second Submit.
        if (!outcome.sent && outcome.unsupportedCore) {
          if (outcome.unsupportedScope === "hc") {
            hcKeysConditionsState = false;
          } else {
            const seenTarget = this.closed ? null : this.resolveCurrentTarget();
            unsupportedKeyMachines.add(machineKeyOf(seenTarget?.kind === "ready" ? seenTarget : initialTarget));
          }
        }
        if (!outcome.sent && outcome.stoppedMidSequence && expectedInstanceKey) {
          setStoppedQuestionCard(
            `${expectedInstanceKey}|${cardItemKey}`,
            outcome.error || STOPPED_MID_SEQUENCE_LINE,
          );
        }
        if (this.closed) return;
        this.questionSendInFlight = null;
        if (outcome.sent) {
          this.questionErrors.delete(cardItemKey);
          this.questionAwaiting.set(cardItemKey, { at: Date.now(), optionIndex, multiStep });
          this.wakePoll();
          spawnCx.notify();
          // Promptly check the transcript for the recorded answer.
          spawnCx.spawn(async (pollCx) => {
            for (const delay of [200, 550, 1200]) {
              await pollCx.sleep(delay);
              if (this.closed || !this.questionAwaiting.has(cardItemKey)) return;
              const nowT = this.resolveCurrentTarget();
              if (nowT.kind === "ready" && nowT.instanceKey === expectedInstanceKey) {
                await this.pollOnce(nowT, pollCx);
              }
            }
          });
          return;
        }

        const nowTarget = this.resolveCurrentTarget();
        if (outcome.stoppedMidSequence) this.questionErrors.delete(cardItemKey);
        this.reconcileQuestionState(nowTarget, Date.now());
        if (!outcome.skipped && !outcome.stoppedMidSequence && !outcome.unsupportedCore && outcome.error) {
          const latest = newestUnansweredToolCall(this.parser.turns);
          if (latest && latest.itemKey === cardItemKey && latest.question?.state === "pending") {
            this.questionErrors.set(cardItemKey, outcome.error);
          }
        }
        spawnCx.notify();
      } catch (err) {
        if (this.closed) return;
        this.questionSendInFlight = null;
        const msg = String(err?.message ?? err ?? "").split(/\r?\n/)[0].trim() || "Could not send answer.";
        this.questionErrors.set(cardItemKey, msg);
        spawnCx.notify();
      }
    });
  }

  refreshFooterQuota(target, cx) {
    if (!this.chatMode || this.isCheck || this.closed || this.quotaBusy) return;
    const machine = target?.machine ?? null;
    this.quotaBusy = true;
    this.quotaMachine = machine;
    cx.spawn(async (spawnCx) => {
      try {
        const [nextSettings, nextPollSeconds, files] = await Promise.all([
          readOpsFooterSettings({ machine }),
          readClaudeUsagePollSeconds({ machine }),
          readQuotaFiles({ machine }),
        ]);
        if (this.closed || this.quotaMachine !== machine) return;
        if (nextSettings) this.footerSettings = nextSettings;
        if (nextPollSeconds !== undefined) this.claudePollSeconds = nextPollSeconds;
        if (files !== undefined) this.quotaFiles = files;
        try {
          this.quotaRows = buildQuotaRows(this.quotaFiles, Date.now(), {
            claudePollSeconds: this.claudePollSeconds,
          });
        } catch { /* keep last rows */ }
      } catch { /* keep last footer data */ } finally {
        this.quotaBusy = false;
      }
      if (!this.closed) spawnCx.notify();
    });
  }

  refreshFooterGit(target, cx, { force = false } = {}) {
    if (!this.chatMode || this.isCheck || this.closed || this.gitBusy) return;
    const cwd = target?.fgCwd ?? target?.cwd ?? null;
    const machine = target?.machine ?? null;
    const key = `${machine ?? ""}|${cwd ?? ""}`;
    if (!cwd) {
      if (this.gitKey !== key || this.gitInfo?.isRepo) {
        this.gitKey = key;
        this.gitInfo = { isRepo: false };
        cx.notify();
      }
      return;
    }
    const nowMs = Date.now();
    const interval = target?.status === "working" ? GIT_WORKING_MS : GIT_IDLE_MS;
    if (!force && key === this.gitKey && nowMs - this.lastGitReadAt < interval) return;
    this.gitBusy = true;
    this.gitKey = key;
    this.lastGitReadAt = nowMs;
    cx.spawn(async (spawnCx) => {
      try {
        const info = await readGitInfo({ cwd, machine });
        if (this.closed || this.gitKey !== key) return;
        const prev = JSON.stringify(this.gitInfo);
        const next = JSON.stringify(info);
        if (prev !== next) {
          this.gitInfo = info;
          spawnCx.notify();
        }
      } catch { /* non-fatal: keep last known git info */ } finally {
        this.gitBusy = false;
      }
    });
  }

  refreshAgyMeta(target, cx) {
    if (!this.chatMode || this.isCheck || this.closed) return;
    const path = this.transcriptPath;
    if (!path) return;
    // A read of an earlier session that still runs must not hold back the read of this one.
    if (this.agyMetaBusy && this.agyMetaPath === path) return;
    const machine = target?.machine ?? null;
    this.agyMetaBusy = true;
    this.agyMetaPath = path;
    cx.spawn(async (spawnCx) => {
      try {
        const readMeta = target?.agent === "claude" ? readClaudeSessionMeta : readAgySessionMeta;
        const meta = await readMeta({ transcriptPath: path, machine });
        if (this.closed || this.transcriptPath !== path) return;
        const prev = JSON.stringify(this.agySessionMeta);
        const next = JSON.stringify(meta);
        if (prev !== next) {
          this.agySessionMeta = meta;
          spawnCx.notify();
        }
      } catch { /* ignore unreadable agy session cache */ } finally {
        if (this.agyMetaPath === path) this.agyMetaBusy = false;
      }
    });
  }

  toggleThinking(itemKey, cx) {
    if (this.openThinking.has(itemKey)) this.openThinking.delete(itemKey);
    else this.openThinking.add(itemKey);
    if (this.chatMode) this.saveChatModeState();
    cx.notify();
  }

  toggleTool(itemKey, cx) {
    if (this.expandedTools.has(itemKey)) this.expandedTools.delete(itemKey);
    else this.expandedTools.add(itemKey);
    if (this.chatMode) this.saveChatModeState();
    cx.notify();
  }

  toggleGroup(groupKey, cx) {
    if (this.openGroups.has(groupKey)) this.openGroups.delete(groupKey);
    else this.openGroups.add(groupKey);
    if (this.chatMode) this.saveChatModeState();
    cx.notify();
  }

  toggleCall(itemKey, cx) {
    if (this.openCalls.has(itemKey)) this.openCalls.delete(itemKey);
    else this.openCalls.add(itemKey);
    if (this.chatMode) this.saveChatModeState();
    cx.notify();
  }

  toggleNote(turnId, cx) {
    if (this.openNotes.has(turnId)) this.openNotes.delete(turnId);
    else this.openNotes.add(turnId);
    cx.notify();
  }

  toggleTurn(turnId, isLatest, cx) {
    if (isLatest) {
      this.collapsedLatest = !this.collapsedLatest;
    } else if (this.openTurns.has(turnId)) {
      this.openTurns.delete(turnId);
    } else {
      this.openTurns.add(turnId);
    }
    if (this.chatMode) {
      this.saveChatModeState();
      this.syncChatModeMeta(this.displayedTarget);
    }
    cx.notify();
  }

  foldAllOlder(cx) {
    this.openTurns.clear();
    if (this.chatMode) {
      this.saveChatModeState();
      this.syncChatModeMeta(this.displayedTarget);
    }
    cx.notify();
  }

  copyCode(id, text, cx) {
    try {
      cx?.write_to_clipboard?.(String(text ?? ""));
    } catch { /* ignore */ }
    this.copiedCodeId = id;
    cx.notify();
    cx.spawn(async (copyCx) => {
      await copyCx.sleep(1500);
      if (this.closed || this.copiedCodeId !== id) return;
      this.copiedCodeId = null;
      copyCx.notify();
    });
  }

  setHoveredMessage(id, hovered, cx) {
    if (hovered) {
      if (this.hoveredMessageId !== id) {
        this.hoveredMessageId = id;
        cx.notify();
      }
    } else if (this.hoveredMessageId === id) {
      this.hoveredMessageId = null;
      cx.notify();
    }
  }

  appZoom() {
    const z = Number(settings?.()?.zoom);
    return Number.isFinite(z) && z > 0 ? z : 1;
  }

  logicalPaneWidth() {
    if (this.paneWidth > 0) return this.paneWidth / this.appZoom();
    return 800;
  }

  readingColWidth() {
    return columnWidth(this.logicalPaneWidth());
  }

  openCopyMenu(items, m = chatLook()) {
    const list = (Array.isArray(items) ? items : []).filter((it) => it && it.label);
    if (!list.length) return;
    const base = m?.hairline ? 12 : 16;
    const step = m?.hairline ? 26 : 30;
    openOverlay({
      mod: "chat-pane",
      kind: "popup",
      at: "pointer",
      width: 185,
      height: base + list.length * step,
      props: { contextMenu: true, items: list },
    });
  }

  renderViewSwitch(t, m, viewMode) {
    const options = [
      { id: CHAT_VIEW_BOXES, label: "Boxes", tip: "Boxes view: grouped tool chips, folded notes, framed tables and 760 px column (all chat panes)" },
      { id: CHAT_VIEW_CLASSIC, label: "Classic", tip: "Classic view: full-width blocks for each tool call (all chat panes)" },
    ];
    const items = options.map((opt, i) => {
      const active = viewMode === opt.id;
      const chip = div().id(`chat-view-${opt.id}`).h_full().flex().flex_none().items_center()
        .tooltip(opt.tip)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          if (!active) this.setViewMode(opt.id, cx);
        })
        .child(opt.label);
      if (m.hairline) {
        return chip.px(7).text_size(m.metaSize)
          .when(i > 0, (el) => el.border_l(1).border_color(t.border))
          .when(active, (el) => el.bg(t.raised ?? t.surface).font_medium().text_color(t.foreground))
          .when(!active, (el) => el.text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover ?? t.raised).text_color(t.foreground)));
      }
      return chip.px(8).rounded_full().text_size(11).font_semibold()
        .when(active, (el) => el.bg(t.raised ?? t.surface).text_color(t.foreground))
        .when(!active, (el) => el.text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover ?? t.raised).text_color(t.foreground)));
    });
    if (m.hairline) {
      return h_flex().id("chat-view-switch").h(m.controlHeight).flex_none().items_center().overflow_hidden()
        .rounded(m.controlRadius).border_1().border_color(t.border).bg(t.canvas ?? t.background)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .children(items);
    }
    return h_flex().id("chat-view-switch").h(24).flex_none().items_center().gap(1).p(2)
      .rounded_full().border_1().border_color(t.border).bg(t.canvas ?? t.background)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .children(items);
  }

  renderTerminalButton(t, id, address, { emphasis = false } = {}) {
    return h_flex().id(id).flex_none().h(24).px(11).items_center().justify_center()
      .rounded_full().border_1()
      .border_color(emphasis ? t.blocked : t.border)
      .bg(emphasis ? t.background : (t.surface ?? t.raised))
      .text_size(11.5).font_semibold().text_color(t.foreground)
      .cursor_pointer().hover((s) => s.bg(t.hover ?? t.raised))
      .tooltip("Show the bound terminal")
      .on_click(() => this.openTerminal(address))
      .child("Terminal");
  }

  renderHeader(t, target, turns, nowMs, { statusOverride = null, m = chatLook(), viewMode = this.viewMode() } = {}) {
    const status = statusOverride ?? STATUS_LABEL[target.status] ?? target.status ?? "idle";
    const chipColor = statusColor(t, status);
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    let elapsedText = "";
    if (status === "working") {
      const openTurn = lastTurn && !lastTurn.reply && !lastTurn.notice ? lastTurn : null;
      const startMs = openTurn?.startedAt ?? this.workingSince;
      if (startMs !== null) {
        const sec = Math.max(0, Math.round((nowMs - startMs) / 1000));
        elapsedText = `elapsed ${formatDuration(sec)}`;
      }
    } else if (lastTurn && lastTurn.startedAt !== null) {
      const end = lastTurn.endedAt ?? lastTurn.startedAt;
      const sec = Math.max(0, Math.round((end - lastTurn.startedAt) / 1000));
      elapsedText = formatDuration(sec);
    }

    const title = target.agentName ?? this.propAgentName ?? target.name ?? "Agent";
    const subtitle = target.kind === "ready"
      ? (target.terminalLabel ?? target.address ?? null)
      : (statusOverride === "starting" ? (target.address ?? null) : null);

    return h_flex().id("chat-header").h(44).flex_none().px(16).gap(10).items_center()
      .border_b(1).border_color(t.border).bg(t.chrome ?? t.surface ?? t.background)
      .child(
        h_flex().flex_1().min_w(0).gap(8).items_center()
          .child(renderAgentIcon(t, target.program, 16, chipColor))
          .child(div().flex_none().text_size(13.5).font_semibold().text_color(t.foreground).child(title))
          .when(Boolean(subtitle), (el) => el.child(
            div().min_w(0).max_w(260).px(9).py(2).rounded_full()
              .border_1().border_color(t.border).bg(t.surface ?? t.raised)
              .truncate().text_size(11.5).text_color(t.muted).child(subtitle),
          )),
      )
      .child(
        h_flex().flex_none().gap(8).items_center()
          .child(this.renderViewSwitch(t, m, viewMode))
          .child(
            h_flex().flex_none().h(24).px(10).gap(6).items_center().rounded_full()
              .bg(t.raised ?? t.surface).border_1().border_color(t.border)
              .when(status === "working" || status === "starting", (el) => el.child(
                svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(chipColor).spin(900),
              ))
              .when(status === "blocked" || status === "done", (el) => el.child(
                div().w(6).h(6).flex_none().rounded_full().bg(chipColor),
              ))
              .child(div().text_size(11.5).font_semibold().text_color(chipColor).child(status)),
          )
          .when(Boolean(elapsedText), (el) => el.child(
            div().flex_none().text_size(12).text_color(t.muted).child(elapsedText),
          ))
          .when(Boolean(target.address), (el) => el.child(
            this.renderTerminalButton(t, "chat-header-terminal", target.address),
          )),
      );
  }

  emptyThreadState(target, isCurrentTarget, nowMs) {
    const agentLabel = target.agentName ?? target.name;
    const err = isCurrentTarget ? this.readError : null;
    if (err) {
      return { title: "Could not read transcript", detail: err, isError: true, starting: false };
    }
    const starting = target.kind === "ready"
      && !this.transcriptPath
      && this.isStartingTarget(target, isCurrentTarget, nowMs);
    if (starting) {
      return {
        title: `Starting ${agentLabel}…`,
        detail: "Waiting for the agent to open its session file. Send turns on once verified.",
        isError: false,
        starting: true,
      };
    }
    if (isCurrentTarget && this.transcriptMissing) {
      const msg = missingSessionMessage({
        agent: target.agent,
        missingReason: this.transcriptMissingReason,
        starting: false,
        agentName: agentLabel,
        hasRecord: Boolean(target.recordTitle || target.sessionId),
      });
      const title = this.transcriptMissingReason === "ambiguous_pi_session"
        ? "Cannot match Pi session"
        : "No session file yet";
      return { title, detail: msg, isError: false, starting: false };
    }
    const hasPath = isCurrentTarget && Boolean(this.transcriptPath);
    if (hasPath) {
      // The invitation to send follows the readiness rule of the composer (canSend); with Send
      // off the card is neutral, and the composer gives the reason.
      const invite = target.kind !== "file" && this.canSend(target);
      return {
        title: invite ? `${agentLabel} is ready` : "No messages yet",
        detail: invite
          ? `Send a message below to start talking with ${agentLabel}.`
          : target.kind === "file" ? "This transcript has no messages yet." : "This thread has no messages yet.",
        isError: false,
        starting: false,
      };
    }
    return {
      title: target.kind === "file" ? "Loading transcript…" : `Starting ${agentLabel}…`,
      detail: target.kind === "file"
        ? "Reading the session transcript."
        : "Waiting for the agent transcript.",
      isError: false,
      starting: target.kind !== "file",
    };
  }

  renderEmptyCard(t, target, { title, detail, isError = false, starting = false, actions = null }) {
    return v_flex().id("chat-thread-empty").flex_1().min_h(0).w_full().overflow_y_scrollbar()
      .items_center().justify_center().px(24).py(12)
      .child(
        v_flex().flex_none().w_full().max_w(380).items_center().gap(10).p(20)
          .rounded(16).border_1().border_color(t.border).bg(t.surface ?? t.raised)
          .child(
            h_flex().w(36).h(36).items_center().justify_center().rounded_full()
              .border_1().border_color(t.border).bg(t.raised ?? t.background)
              .child(
                starting
                  ? svg("mods/workspace-chrome/spinner.svg").size(16).flex_none().text_color(t.working ?? t.accent).spin(900)
                  : renderAgentIcon(t, target.program, 18, isError ? t.blocked : (t.accent ?? t.foreground)),
              ),
          )
          .child(
            div().text_size(14).font_semibold().text_center()
              .text_color(isError ? t.blocked : t.foreground)
              .child(title),
          )
          .child(
            div().w_full().min_w(0).whitespace_normal().text_center()
              .text_size(12.5).line_height("18px")
              .text_color(isError ? t.blocked : t.muted)
              .child(detail),
          )
          .when(Boolean(actions), (el) => el.child(actions)),
      );
  }

  // A draft from the menu: no terminal yet. The first Send starts the agent with the message.
  renderDraft(t, nowMs) {
    const agentName = this.propAgentName ?? "the agent";
    const state = this.draft.state;
    const claim = this.draft.claimedElsewhere ? this.draft.claim : null;
    const shown = { kind: "draft", agentName, terminalLabel: null, program: null, status: "new", address: null };
    const message = typeof claim?.text === "string" ? claim.text : "";
    const card = !this.draft.id
      ? { title: "This draft cannot start an agent", detail: "It has no draft ID. Open a new Desktop Chat from the + menu.", isError: true }
      : claim
        ? {
          // A view after a reload or a restart knows that a start was begun, not that it worked.
          title: "This draft may have started an agent",
          detail: "A start was begun from this draft before, so it starts no other one. Look for the agent's tab."
            + (message ? ` The message was: ${message.length > 600 ? `${message.slice(0, 600)}…` : message}`
              + " (the whole message is in the box below, to copy)" : ""),
        }
        : state === "launched" && this.draft.error
          ? { title: `Could not open the ${agentName} chat`, detail: this.draft.error, isError: true }
          : state === "draft" && this.draft.error
            ? {
              title: `Cannot start ${agentName}`,
              detail: `${this.draft.error} Nothing started.${this.draft.newDraft ? "" : " Send again when it is fixed."}`,
              isError: true,
            }
            : state === "launched"
              ? { title: `${agentName} started`, detail: this.draftNote ?? "Its chat is in the agent's tab. You can close this tab." }
              : state === "launching"
                ? { title: `Starting ${agentName}…`, detail: "The agent starts with your message in a new tab.", starting: true }
                : { title: `New ${agentName} chat`, detail: `Write your first message below. Send starts ${agentName} with it in this space.` };
    const status = claim ? "started" : state === "draft" ? "new" : state === "launching" ? "starting" : this.draft.error ? "stopped" : "started";
    return v_flex().id("chat-pane").size_full().min_h(0).overflow_hidden()
      .bg(t.background).text_color(t.foreground).text_size(13.5)
      .child(this.renderHeader(t, shown, [], nowMs, { statusOverride: status }))
      .child(this.renderEmptyCard(t, shown, card))
      .child(this.renderComposer(t, shown, null, false, nowMs));
  }

  // A menu chat before the reader verified its session (startup.js decides the phase).
  renderStartup(t, target, phase, nowMs) {
    const agentName = target.agentName ?? this.propAgentName ?? "The agent";
    const shown = { ...target, agentName };
    const text = startupText(phase, { agentName, folder: target.fgCwd ?? target.cwd ?? null });
    const actions = renderStartupActions(t, phase, { onTerminal: () => this.openTerminal(target.address) });
    // A start that could not be verified shows the live status of the terminal.
    const status = phase === "starting" ? "starting" : phase === "failed" ? "stopped" : phase === "unverified" ? null : "blocked";
    return v_flex().id("chat-pane").size_full().min_h(0).overflow_hidden()
      .bg(t.background).text_color(t.foreground).text_size(13.5)
      .child(this.renderHeader(t, shown, [], nowMs, { statusOverride: status }))
      .child(this.renderEmptyCard(t, shown, { ...text, starting: phase === "starting", isError: phase === "failed", actions }))
      .when(target.kind === "ready", (el) => el.child(this.renderComposer(t, shown, null, false, nowMs)));
  }

  renderThread(t, mono, m, target, turns, isCurrentTarget, nowMs) {
    const isWorking = target.kind === "ready" && target.status === "working";
    const allowEmptyPending = turns.length === 0 && this.hasPendingWorkingBlock(target, turns);
    if (turns.length === 0 && !allowEmptyPending) {
      return this.renderEmptyCard(t, target, this.emptyThreadState(target, isCurrentTarget, nowMs));
    }

    const selection = selectVisibleThreadBlocks(turns, {
      maxBlocks: this.visibleBlocks,
      isWorking,
      pendingWorking: turns.length === 0 ? allowEmptyPending : isWorking,
      totalBlocks: turns === this.parser.turns ? this.parser.totalBlocks : null,
    });

    const children = [];
    if (selection.hasHidden) {
      children.push(
        h_flex().id("chat-show-earlier-row").w_full().min_w(0).justify_center().py(4)
          .child(
            h_flex().id("chat-show-earlier").h(m.hairline ? 24 : 28).px(14).items_center().justify_center()
              .rounded(m.controlRadius).border_1().border_color(t.border).bg(t.surface ?? t.raised)
              .text_size(m.metaSize).text_color(t.muted).cursor_pointer()
              .hover((s) => s.bg(t.hover ?? t.raised).text_color(t.foreground))
              .on_click((_e, cx) => {
                this.visibleBlocks += THREAD_BLOCK_PAGE;
                cx.notify();
              })
              .child(selection.hiddenBlocks > 0 ? `Show earlier (${selection.hiddenBlocks} more)` : "Show earlier"),
          ),
      );
    }

    const onToggleTool = (itemKey, cx) => this.toggleTool(itemKey, cx);
    for (let i = 0; i < selection.blocks.length; i += 1) {
      const el = renderThreadDescriptor(t, mono, m, selection.blocks[i], {
        nowMs,
        workingSince: this.workingSince,
        expandedTools: this.expandedTools,
        onToggleTool,
        generation: this.parser.generation,
      });
      if (el) children.push(el);
    }

    if (selection.pendingWorking) {
      children.push(renderWorkingRow(
        t,
        mono,
        m,
        { startedAt: this.workingSince ?? nowMs, endedAt: nowMs, steps: [] },
        { nowMs, fallbackStartMs: this.workingSince, id: "chat-turn-pending" },
      ));
    }

    // Tiny 1px sentinel so ScrollHandle.scroll_to_item always lands at the true bottom.
    children.push(div().id("chat-bottom-sentinel").flex_none().w_full().h(1));

    return v_flex().id("chat-thread").flex_1().min_h(0).w_full().min_w(0)
      .px(m.threadPadX).py(m.threadPadY).gap(m.threadGap)
      .overflow_y_scrollbar().track_scroll(this.scroll)
      .on_scroll_wheel((event, cx) => {
        if (event.delta.y > 0 && this.pinnedToBottom) {
          this.pinnedToBottom = false;
          cx.notify();
        } else if (event.delta.y < 0 && !this.pinnedToBottom) {
          this.pinnedToBottom = true;
          cx.notify();
        }
      })
      .children(children);
  }

  renderBoxesThread(t, mono, m, target, turns, isCurrentTarget, nowMs) {
    const isWorking = target.kind === "ready" && target.status === "working";
    const allowEmptyPending = turns.length === 0 && this.hasPendingWorkingBlock(target, turns);
    if (turns.length === 0 && !allowEmptyPending) {
      return this.renderEmptyCard(t, target, this.emptyThreadState(target, isCurrentTarget, nowMs));
    }

    const allEntries = buildBoxEntries(turns, {
      isWorking,
      pendingWorking: turns.length === 0 ? allowEmptyPending : isWorking,
      nowMs,
    });
    const hiddenCount = Math.max(0, allEntries.length - this.visibleBlocks);
    const visible = hiddenCount > 0 ? allEntries.slice(allEntries.length - this.visibleBlocks) : allEntries;
    const colW = this.readingColWidth();
    const wrapBlock = (el) => div().w_full().max_w(READ_MAX_W).min_w(0).child(el);

    const children = [];
    if (hiddenCount > 0) {
      children.push(wrapBlock(
        h_flex().id("chat-show-earlier-row").w_full().min_w(0).justify_center().py(4)
          .child(
            h_flex().id("chat-show-earlier").h(m.hairline ? 24 : 28).px(14).items_center().justify_center()
              .rounded(m.controlRadius).border_1().border_color(t.border).bg(t.surface ?? t.raised)
              .text_size(m.metaSize).text_color(t.muted).cursor_pointer()
              .hover((s) => s.bg(t.hover ?? t.raised).text_color(t.foreground))
              .on_click((_e, cx) => {
                this.visibleBlocks += THREAD_BLOCK_PAGE;
                cx.notify();
              })
              .child(`Show earlier (${hiddenCount} more)`),
          ),
      ));
    }

    const handlers = {
      colWidth: colW,
      nowMs,
      workingSince: this.workingSince,
      openGroups: this.openGroups,
      openCalls: this.openCalls,
      openNotes: this.openNotes,
      expandedTools: this.expandedTools,
      generation: this.parser.generation,
      onToggleGroup: (key, cx) => this.toggleGroup(key, cx),
      onToggleCall: (key, cx) => this.toggleCall(key, cx),
      onToggleToolOutput: (key, cx) => this.toggleTool(key, cx),
      onToggleNote: (id, cx) => this.toggleNote(id, cx),
      onOpenMenu: (items) => this.openCopyMenu(items, m),
    };

    for (let i = 0; i < visible.length; i += 1) {
      const el = renderBoxEntry(t, mono, m, visible[i], handlers);
      if (el) children.push(wrapBlock(el));
    }
    children.push(div().id("chat-bottom-sentinel").flex_none().w_full().h(1));

    return v_flex().id("chat-thread").flex_1().min_h(0).w_full().min_w(0)
      .px(READ_GUTTER).py(m.threadPadY).gap(m.threadGap)
      .items_center()
      .overflow_y_scrollbar().track_scroll(this.scroll)
      .on_size_change((size, cx) => {
        if (Math.abs((size?.width ?? 0) - this.paneWidth) >= 2) {
          this.paneWidth = size.width;
          cx.notify();
        }
      })
      .on_scroll_wheel((event, cx) => {
        if (event.delta.y > 0 && this.pinnedToBottom) {
          this.pinnedToBottom = false;
          cx.notify();
        } else if (event.delta.y < 0 && !this.pinnedToBottom) {
          this.pinnedToBottom = true;
          cx.notify();
        }
      })
      .children(children);
  }

  // A Claude Code chat whose terminal reports no desktop-chat record of its session: readable only.
  claudeRecordMissing(target) {
    return !this.isCheck && !this.draft && !this.phase && target?.kind === "ready" && target.agent === "claude"
      && !target.recordTitle;
  }

  renderComposer(t, target, model, isCurrentTarget, nowMs) {
    if (this.claudeRecordMissing(target)) {
      const card = noClaudeRecord(this.binding?.mode === "pane");
      return h_flex().id("chat-composer-wrap").flex_none().w_full().justify_center().px(18).pb(14).pt(8)
        .child(
          v_flex().id("chat-no-record").w_full().max_w(COLUMN_MAX_W).min_w(0).px(14).py(12).gap(4)
            .rounded(16).border_1().border_color(t.border).bg(t.surface ?? t.raised)
            .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(card.title))
            .child(
              div().w_full().min_w(0).whitespace_normal().text_size(12).line_height("17px").text_color(t.muted)
                .child(card.detail),
            ),
        );
    }
    const canSend = this.canSend(target);
    const disabledReason = canSend ? null : this.sendDisabledReason(target, isCurrentTarget, nowMs);
    const metaParts = [];
    if (model) metaParts.push(model);
    if (target.address) metaParts.push(target.address);
    const meta = metaParts.join(" · ");
    const mac = !this.isCheck && herdrWindow()?.platform === "macos";
    const sendHint = composerSendHint();
    const sendTip = composerSendTooltip(mac);

    return h_flex().id("chat-composer-wrap").flex_none().w_full().justify_center().px(18).pb(14).pt(8)
      .child(
        v_flex().w_full().max_w(COLUMN_MAX_W).min_w(0).gap(7)
          .when(target.status === "blocked", (el) => el.child(
            h_flex().id("chat-blocked-notice").w_full().min_w(0).px(12).py(8).gap(10).items_center()
              .rounded(12).border_1().border_color(t.blocked).bg(t.raised ?? t.surface)
              .child(div().w(7).h(7).flex_none().rounded_full().bg(t.blocked))
              .child(
                div().flex_1().min_w(0).whitespace_normal().text_size(12.5).text_color(t.blocked)
                  .child("The agent asks a question in its terminal."),
              )
              .when(Boolean(target.address), (el2) => el2.child(
                this.renderTerminalButton(t, "chat-blocked-terminal", target.address, { emphasis: true }),
              )),
          ))
          .when(Boolean(disabledReason), (el) => el.child(
            div().id("chat-send-disabled").px(4).text_size(12).text_color(t.muted).truncate().child(disabledReason),
          ))
          .when(Boolean(this.sendError), (el) => el.child(
            v_flex().id("chat-send-error").px(4).gap(2)
              .child(div().text_size(12).text_color(t.blocked).truncate().child(this.sendError))
              .when(Boolean(this.sendErrorDetail) && this.sendErrorDetail !== this.sendError, (el2) => el2.child(
                div().id("chat-send-error-detail").text_size(11.5).text_color(t.dim).truncate().child(this.sendErrorDetail),
              )),
          ))
          .child(
            h_flex().id("chat-composer-box").w_full().min_w(0).px(14).py(10).gap(10).items_end()
              .rounded(16).border_1().border_color(t.input ?? t.border).bg(t.surface ?? t.background)
              .child(
                // While a draft starts its agent the text shows, but cannot change (startup.js).
                this.draft?.state === "launching"
                  ? div().id("chat-draft-sent").flex_1().min_w(0).whitespace_normal().text_size(13.5).text_color(t.muted)
                    .child(this.draftSentText ?? "")
                  : div().flex_1().min_w(0)
                    .key_context(COMPOSER_KEY_CONTEXT)
                    .on_action(COMPOSER_SUBMIT_ACTION, (_event, cx) => {
                      cx?.stop_propagation?.();
                      handleComposerSubmit({
                        canSend: () => this.canSend(),
                        text: safeComposerText(this.composer),
                        onSend: (sendCx) => this.handleSend(sendCx),
                        cx,
                      });
                    })
                    .on_key_down((event, cx) => {
                      handleComposerKeyDown(event, cx, {
                        canSend: () => this.canSend(),
                        getText: () => safeComposerText(this.composer),
                        onSend: (sendCx) => this.handleSend(sendCx),
                      });
                    })
                    .child(Textarea.new(this.composer).w_full().text_size(13.5).text_color(t.foreground)),
              )
              .child(
                h_flex().id("chat-send-btn").flex_none().h(32).px(16).items_center().justify_center()
                  .rounded_full().bg(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.accent_foreground)
                  .text_size(12.5).font_semibold()
                  .when(!canSend, (el) => el.opacity(0.45).tooltip(disabledReason || "Send is off"))
                  .when(canSend, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85))
                    .tooltip(sendTip)
                    .on_click((_e, cx) => this.handleSend(cx)))
                  .child(this.sending ? "Sending…" : "Send"),
              ),
          )
          .child(
            h_flex().w_full().min_w(0).px(6).gap(10).justify_between().items_center()
              .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(meta))
              .child(div().flex_none().text_size(11).text_color(t.dim).child(sendHint)),
          ),
      );
  }

  renderFoldedHistoryThread(t, mono, fm, target, turns, entries, pendingItems, isCurrentTarget, nowMs, colors = null, questionCtx = null) {
    const isWorking = target.kind === "ready" && target.status === "working";
    const reduceMotion = !this.isCheck && Boolean(settings?.()?.reduce_motion);
    const showPendingWorking = this.chatModeShowsPendingWorking(target, entries);
    if (entries.length === 0 && !showPendingWorking && pendingItems.length === 0) {
      return this.renderEmptyCard(t, target, this.emptyThreadState(target, isCurrentTarget, nowMs));
    }

    const turnEntries = entries.filter((e) => e.kind === "turn");
    const latestTurnId = turnEntries.length > 0 ? turnEntries[turnEntries.length - 1].turn.id : null;
    const openOlderCount = turnEntries.filter((e) => e.turn.id !== latestTurnId && this.openTurns.has(e.turn.id)).length;
    const hiddenCount = Math.max(0, entries.length - this.visibleTurns);
    const visible = hiddenCount > 0 ? entries.slice(entries.length - this.visibleTurns) : entries;
    const colW = this.readingColWidth();
    const wrapBlock = (el) => div().w_full().max_w(READ_MAX_W).min_w(0).child(el);

    const children = [];
    if (hiddenCount > 0) {
      children.push(wrapBlock(
        h_flex().id("fh-show-earlier-row").w_full().min_w(0).justify_center().pb(8)
          .child(
            h_flex().id("fh-show-earlier").h(fm.controlHeight).px(12).items_center().justify_center()
              .rounded(fm.controlRadius).border_1().border_color(t.border).bg(t.surface ?? t.raised)
              .text_size(fm.metaSize).text_color(t.muted).cursor_pointer()
              .hover((s) => s.bg(t.hover ?? t.raised).text_color(t.foreground))
              .on_click((_e, cx) => {
                this.visibleTurns += DEFAULT_VISIBLE_TURNS;
                cx.notify();
              })
              .child(`Show earlier (${hiddenCount} more)`),
          ),
      ));
    }

    if (openOlderCount > 0) {
      children.push(wrapBlock(
        h_flex().id("fh-history-bar").w_full().min_w(0).pb(6).items_center().justify_between()
          .child(div().text_size(fm.labelSize).text_color(t.dim).child("Earlier turns"))
          .child(
            h_flex().id("fh-fold-older").h(22).px(8).items_center().justify_center()
              .rounded(fm.chipRadius).border_1().border_color(t.border).bg(t.surface ?? t.chrome)
              .text_size(fm.labelSize).text_color(t.muted).cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Collapse opened older turns back to one line each")
              .on_click((_e, cx) => this.foldAllOlder(cx))
              .child(openOlderCount === 1 ? "Fold older turn" : `Fold ${openOlderCount} older turns`),
          ),
      ));
    }

    for (const entry of visible) {
      if (entry.kind === "notice") {
        children.push(wrapBlock(renderFoldedNotice(t, fm, entry)));
        continue;
      }
      const isLatest = entry.turn.id === latestTurnId;
      const expanded = isTurnExpanded(entry.turn.id, {
        isLatest,
        openTurns: this.openTurns,
        collapsedLatest: this.collapsedLatest,
      });
      if (expanded) {
        children.push(wrapBlock(renderOpenedTurnBoxes(t, mono, fm, entry, {
          isLatest,
          working: isWorking,
          nowMs,
          workingSince: this.workingSince,
          colWidth: colW,
          generation: this.parser.generation,
          colors,
          openGroups: this.openGroups,
          openCalls: this.openCalls,
          openThinking: this.openThinking,
          expandedTools: this.expandedTools,
          hoveredId: this.hoveredMessageId,
          copiedId: this.copiedCodeId,
          pulseOn: this.workingPulse,
          reduceMotion,
          questionCtx,
          onToggleTurn: (id, latest, cx) => this.toggleTurn(id, latest, cx),
          onToggleGroup: (key, cx) => this.toggleGroup(key, cx),
          onToggleCall: (key, cx) => this.toggleCall(key, cx),
          onToggleThinking: (key, cx) => this.toggleThinking(key, cx),
          onToggleToolOutput: (key, cx) => this.toggleTool(key, cx),
          onHoverMessage: (id, hovered, cx) => this.setHoveredMessage(id, hovered, cx),
          onCopy: (id, text, cx) => this.copyCode(id, text, cx),
          onOpenMenu: (items) => this.openCopyMenu(items, fm),
        })));
      } else {
        children.push(wrapBlock(renderFoldedTurnRow(t, mono, fm, entry, {
          isLatest,
          working: isWorking,
          nowMs,
          colors,
          onToggleTurn: (id, latest, cx) => this.toggleTurn(id, latest, cx),
        })));
      }
    }

    if (showPendingWorking) {
      children.push(wrapBlock(renderChatModeWorkingRow(
        t,
        mono,
        fm,
        { startedAt: this.workingSince ?? nowMs, endedAt: nowMs, steps: [] },
        {
          nowMs,
          fallbackStartMs: this.workingSince,
          id: "fh-turn-pending",
          colors,
          pulseOn: this.workingPulse,
          reduceMotion,
        },
      )));
    }

    for (const qItem of pendingItems) {
      children.push(wrapBlock(
        div().w_full().min_w(0).pt(fm.hairline ? 8 : 10)
          .child(renderQueuedMessageRow(t, mono, fm, qItem, {
            colWidth: colW,
            colors,
            hoveredId: this.hoveredMessageId,
            copiedId: this.copiedCodeId,
            onHoverMessage: (id, hovered, cx) => this.setHoveredMessage(id, hovered, cx),
            onCopy: (id, text, cx) => this.copyCode(id, text, cx),
            onOpenMenu: (items) => this.openCopyMenu(items, fm),
          })),
      ));
    }

    children.push(div().id("fh-bottom-sentinel").flex_none().w_full().h(20));

    return v_flex().id("chat-thread").flex_1().min_h(0).w_full().min_w(0)
      .px(fm.threadPadX).pt(fm.threadPadY).pb(4).gap(fm.threadGap)
      .items_center()
      .overflow_y_scrollbar().track_scroll(this.scroll)
      .on_size_change((size, cx) => {
        if (Math.abs((size?.width ?? 0) - this.paneWidth) >= 2) {
          this.paneWidth = size.width;
          cx.notify();
        }
      })
      .on_scroll_wheel((event, cx) => {
        const dy = event?.delta?.y ?? 0;
        if (dy > 0) {
          this.scrollUpDistance += dy;
          if (this.pinnedToBottom && this.scrollUpDistance > 16) {
            this.pinnedToBottom = false;
            cx.notify();
          }
        } else if (dy < 0 && this.scrollUpDistance > 0) {
          this.scrollUpDistance = Math.max(0, this.scrollUpDistance + dy);
          if (this.scrollUpDistance === 0 && !this.pinnedToBottom) {
            this.pinnedToBottom = true;
            cx.notify();
          }
        }
      })
      .children(children);
  }

  renderChatModeFallbackHeader(t, fm, target, turnCount) {
    const title = target.agentName ?? this.propAgentName ?? "Chat";
    const subtitle = target.terminalLabel ?? target.address ?? target.fileName ?? null;
    return h_flex().id("fh-fallback-header").h(34).flex_none().px(14).gap(8).items_center()
      .border_b(1).border_color(t.border).bg(fm.hairline ? t.chrome : (t.chrome ?? t.surface))
      .child(renderAgentIcon(t, target.program, 14, statusColor(t, target.status)))
      .child(div().flex_none().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
      .when(Boolean(subtitle) && subtitle !== title, (el) => el.child(
        div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(subtitle),
      ))
      .when(!subtitle || subtitle === title, (el) => el.child(div().flex_1().min_w(0)))
      .when(turnCount > 0, (el) => el.child(
        div().flex_none().px(6).h(18).flex().items_center().rounded(fm.badgeRadius)
          .border_1().border_color(t.border).text_size(10.5).text_color(t.muted)
          .child(`${turnCount} ${turnCount === 1 ? "turn" : "turns"}`),
      ))
      .when(Boolean(target.address), (el) => el.child(
        h_flex().id("fh-header-terminal").flex_none().h(fm.controlHeight).px(9).gap(5).items_center()
          .rounded(fm.controlRadius).border_1().border_color(t.border).bg(t.surface ?? t.raised)
          .text_size(fm.metaSize).font_medium().text_color(t.foreground)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(() => this.openTerminal(target.address))
          .child(svg("mods/workspace-chrome/terminal.svg").size(11.5).flex_none().text_color(t.muted))
          .child("Terminal"),
      ));
  }

  renderChatModeFallbackState(t, target) {
    const fm = foldedLook();
    const hasPaneHeader = !this.isCheck && layoutUsesPaneLocal(layout());
    const { cmds } = this.isCheck ? { cmds: [] } : this.chatModeExitPlan(target.address ?? null);
    const showsTerminal = cmds.some(([name]) => name === "pane.focus" || name === "terminal.peek");
    const closesOnly = !showsTerminal && cmds.some(([name]) => name === "pane.close");
    const actionLabel = showsTerminal ? "Terminal" : closesOnly ? "Close chat" : null;
    const detail = !actionLabel && target.kind === "none"
      ? "The bound terminal exited. Close this tab when you are done."
      : null;

    return v_flex().id(`chat-pane-${target.kind}`).size_full().min_h(0).overflow_hidden()
      .bg(t.background).text_color(t.muted).text_size(fm.bodySize)
      .when(!hasPaneHeader, (el) => el.child(this.renderChatModeFallbackHeader(t, fm, target, 0)))
      .child(
        v_flex().flex_1().min_h(0).w_full().items_center().justify_center().px(20).gap(10)
          .child(div().text_center().text_color(t.foreground).child(target.message))
          .when(Boolean(detail), (el) => el.child(
            div().text_center().text_size(fm.metaSize).text_color(t.dim).child(detail),
          ))
          .when(Boolean(actionLabel), (el) => el.child(
            h_flex().id(`chat-${target.kind}-action`).flex_none().h(fm.controlHeight).px(11).gap(6).items_center()
              .rounded(fm.controlRadius).border_1().border_color(t.border).bg(t.surface ?? t.raised)
              .text_size(fm.metaSize).font_semibold().text_color(t.foreground)
              .cursor_pointer().hover((s) => s.bg(t.hover ?? t.raised))
              .on_click(() => this.openTerminal(target.address ?? null))
              .when(showsTerminal, (b) => b.child(svg("mods/workspace-chrome/terminal.svg").size(11.5).flex_none().text_color(t.muted)))
              .child(actionLabel),
          )),
      );
  }

  renderChatMode(t, mono, target, turns, isCurrentTarget, nowMs) {
    const fm = foldedLook();
    if (this.lastHairline !== null && this.lastHairline !== fm.hairline && this.pinnedToBottom) {
      this.scrollToBottom(target);
    }
    this.lastHairline = fm.hairline;

    const colors = harnessColors(target?.agent, t);
    const agyMeta = isCurrentTarget && (target?.agent === "agy" || target?.agent === "claude") ? this.agySessionMeta : null;
    const model = isCurrentTarget ? (this.parser.model || agyMeta?.model || null) : null;
    const modelProvider = isCurrentTarget ? this.parser.modelProvider : null;
    const modelId = isCurrentTarget ? this.parser.modelId : null;
    const thinkingLevel = isCurrentTarget ? (this.parser.thinkingLevel || agyMeta?.effort || null) : null;
    const rawUsage = isCurrentTarget ? this.parser.usageSummary() : null;
    const usage = rawUsage && agyMeta
      ? {
        ...rawUsage,
        contextWindow: rawUsage.contextWindow ?? agyMeta.contextWindow ?? null,
        costUsd: rawUsage.costUsd > 0 ? rawUsage.costUsd : (agyMeta.costUsd ?? 0),
        hasUsage: rawUsage.hasUsage || (typeof agyMeta.costUsd === "number" && agyMeta.costUsd > 0),
      }
      : rawUsage;
    const hasPaneHeader = !this.isCheck && layoutUsesPaneLocal(layout());
    const entries = this.getFoldedEntries(turns);
    const isWorking = target.kind === "ready" && target.status === "working";
    const workingTail = isCurrentTarget && this.chatModeShowsPendingWorking(target, entries);
    if (workingTail && !this.lastWorkingTail && this.pinnedToBottom) {
      this.scrollToBottom(target, this.viewMode(), { toEnd: true });
    }
    this.lastWorkingTail = workingTail;
    const pendingItems = isCurrentTarget && this.pendingQueue
      ? this.pendingQueue.visibleItems({ working: isWorking })
      : [];
    const turnCount = entries.filter((e) => e.kind === "turn").length;
    const canSend = this.canSend(target);
    const mac = !this.isCheck && herdrWindow()?.platform === "macos";
    const footerW = this.footerWidth > 0 ? Math.round(this.footerWidth / this.appZoom()) : this.readingColWidth();
    const showJump = !this.pinnedToBottom && (turns.length > 0 || pendingItems.length > 0);
    const sessionVerified = Boolean(
      isCurrentTarget
      && target.kind === "ready"
      && this.verifiedInstanceKey === target.instanceKey
      && this.transcriptPath
      && this.transcriptFileId
      && !this.transcriptGuessed
      && !this.readError,
    );
    const keysSupported = this.isQuestionKeysSupported(target);
    const boundAddress = this.binding?.mode === "terminal"
      ? this.binding.address
      : (target.kind === "ready" ? target.address : null);
    const stoppedByKey = new Map();
    if (this.activeInstanceKey && stoppedQuestionCards.size > 0) {
      const prefix = `${this.activeInstanceKey}|`;
      for (const [fullKey, entry] of stoppedQuestionCards.entries()) {
        if (fullKey.startsWith(prefix)) {
          stoppedByKey.set(fullKey.slice(prefix.length), entry.error);
        }
      }
    }
    const questionCtx = {
      target,
      boundAddress,
      expectedInstanceKey: this.activeInstanceKey,
      turns,
      sessionVerified,
      keysSupported,
      inFlightKey: this.questionSendInFlight?.itemKey ?? null,
      awaitingKeys: this.questionAwaiting,
      errorByKey: this.questionErrors,
      draftByKey: this.questionDrafts,
      stoppedByKey,
      surfaceCache: this.questionSurfaceCache,
      onAnswerQuestion: (qItem, optIdx, cx) => this.handleAnswerQuestion(qItem, optIdx, cx),
      onSelectOption: (qItem, qi, optIdx, cx) => this.handleSelectQuestionOption(qItem, qi, optIdx, cx),
      onToggleOption: (qItem, qi, optIdx, checked, cx) => this.handleToggleQuestionOption(qItem, qi, optIdx, checked, cx),
      onSubmitQuestion: (qItem, cx) => this.handleSubmitQuestion(qItem, cx),
      onTerminal: target.address ? () => this.openTerminal(target.address) : null,
    };
    const newestPending = isCurrentTarget ? newestUnansweredToolCall(turns) : null;
    const newestPendingMode = newestPending?.question
      ? classifyQuestionCard({
        item: newestPending,
        target,
        boundAddress,
        expectedInstanceKey: this.activeInstanceKey,
        turns,
        sessionVerified,
        keysSupported,
        stopped: stoppedByKey.has(newestPending.itemKey),
      })
      : null;
    const hasLiveInteractiveQuestion = newestPendingMode === "live_interactive";
    const hasStoppedQuestion = newestPendingMode === "live_stopped";
    const disabledReason = canSend
      ? null
      : this.sendDisabledReason(target, isCurrentTarget, nowMs, { hasLiveInteractiveQuestion, hasStoppedQuestion });

    return v_flex().id("chat-pane").size_full().min_h(0).overflow_hidden()
      .bg(t.background).text_color(t.foreground).text_size(fm.bodySize)
      .when(!hasPaneHeader, (el) => el.child(this.renderChatModeFallbackHeader(t, fm, target, turnCount)))
      .when(target.kind === "ready" && target.agent === "pi" && !target.sessionId && isCurrentTarget && Boolean(this.transcriptPath), (el) => el.child(
        div().id("chat-pi-notice").flex_none().w_full().px(16).py(5)
          .border_b(1).border_color(t.border).bg(t.surface ?? t.background)
          .text_size(11.5).text_color(t.dim)
          .child(PI_BEST_MATCH_LINE),
      ))
      .when(target.kind === "ready" && target.agent === "claude" && isCurrentTarget && Boolean(this.transcriptPath) && this.transcriptGuessed, (el) => el.child(
        h_flex().id("chat-claude-readonly-notice").flex_none().w_full().min_w(0).px(16).py(5).gap(10).items_center().justify_between()
          .border_b(1).border_color(t.border).bg(t.surface ?? t.background)
          .child(
            div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted)
              .child(CLAUDE_READONLY_LINE),
          )
          .when(Boolean(target.address), (el2) => el2.child(
            h_flex().id("chat-claude-readonly-terminal").flex_none().h(fm.controlHeight).px(9).gap(5).items_center()
              .rounded(fm.controlRadius).border_1().border_color(t.border).bg(t.background)
              .text_size(fm.labelSize).font_semibold().text_color(t.foreground)
              .cursor_pointer().hover((s) => s.bg(t.hover ?? t.raised))
              .tooltip("Open the terminal to send or run /compact")
              .on_click(() => this.openTerminal(target.address))
              .child(svg("mods/workspace-chrome/terminal.svg").size(11).flex_none().text_color(t.muted))
              .child("Terminal"),
          )),
      ))
      .child(
        v_flex().id("fh-thread-shell").relative().flex_1().min_h(0).w_full().min_w(0)
          .child(this.renderFoldedHistoryThread(t, mono, fm, target, turns, entries, pendingItems, isCurrentTarget, nowMs, colors, questionCtx))
          .when(showJump, (el) => el.child(
            h_flex().id("fh-jump-float").absolute().bottom(12).left(0).right(0).justify_center()
              .child(renderChatModeJumpToBottom(t, fm, (_e, cx) => {
                this.pinnedToBottom = true;
                this.scrollUpDistance = 0;
                this.scrollToBottom(target, this.viewMode(), { toEnd: true });
                cx.notify();
              }, { colors })),
          )),
      )
      .when(isCurrentTarget && Boolean(this.readError) && turns.length > 0, (el) => el.child(
        div().id("chat-read-error").flex_none().w_full().px(16).py(4)
          .text_size(12).text_color(t.blocked).truncate().child(`The thread may be old: ${this.readError}`),
      ))
      .child(renderChatModeComposer(t, mono, fm, {
        composer: this.composer,
        target,
        canSend,
        canSendLive: () => this.canSend(),
        sending: this.sending,
        disabledReason,
        sendError: this.sendError,
        sendErrorDetail: this.sendErrorDetail,
        hasLiveInteractiveQuestion,
        hasStoppedQuestion,
        mac,
        onSend: (cx) => this.handleSend(cx),
        onTerminal: target.address ? () => this.openTerminal(target.address) : null,
      }))
      .child(renderOpsFooter(t, mono, fm, {
        target,
        nowMs,
        workingSince: this.workingSince,
        sessionStartedAt: isCurrentTarget ? this.parser.sessionStartedAt : null,
        model,
        modelProvider,
        modelId,
        thinkingLevel,
        usage,
        git: this.gitInfo,
        homeDir: target?.machine ? null : this.localHomeDir,
        quotaRows: this.quotaRows,
        footerSettings: this.footerSettings,
        widthPx: footerW,
        onWidthChange: (w, cx) => {
          if (Math.abs(w - this.footerWidth) >= 2) {
            this.footerWidth = w;
            cx.notify();
          }
        },
      }));
  }

  render() {
    const t = theme();
    if (this.isContextMenu) {
      const m = chatLook();
      return renderContextMenuView(t, m, {
        items: this.menuItems,
        overlay: this.menuOverlay,
        handle: this.menuFocus,
        onCopy: (item, cx) => {
          try { cx?.write_to_clipboard?.(String(item?.text ?? "")); } catch { /* ignore */ }
        },
        onClose: (overlay) => {
          if (overlay) closeOverlay(overlay);
        },
      });
    }
    const nowMs = Date.now();
    if (this.draft) return this.renderDraft(t, nowMs);
    const target = this.resolveCurrentTarget();
    const wakeKey = targetWakeKey(target);
    if (this.pollLoopStarted && wakeKey !== this.lastWakeKey) {
      this.lastWakeKey = wakeKey;
      this.wakePoll();
    }

    this.phase = this.startupPhaseNow(target, nowMs);
    if (this.phase) return this.renderStartup(t, target, this.phase, nowMs);

    if (target.kind === "unsupported") {
      if (this.chatMode) return this.renderChatModeFallbackState(t, target);
      return v_flex().id("chat-pane-unsupported").size_full().items_center().justify_center()
        .bg(t.background).text_color(t.muted).text_size(13).px(20).gap(12)
        .child(div().text_center().child(target.message))
        .when(Boolean(target.address), (el) => el.child(
          this.renderTerminalButton(t, "chat-unsupported-terminal", target.address),
        ));
    }

    if (target.kind === "none") {
      if (this.chatMode) return this.renderChatModeFallbackState(t, target);
      return v_flex().id("chat-pane-none").size_full().items_center().justify_center()
        .bg(t.background).text_color(t.dim).text_size(13).px(20)
        .child(div().text_center().child(target.message));
    }

    const mono = settings()?.font_family ?? "JetBrains Mono";
    const isCurrentTarget = Boolean(target.instanceKey) && target.instanceKey === this.activeInstanceKey;
    const turns = isCurrentTarget ? this.parser.turns : [];

    if (this.chatMode) {
      return this.renderChatMode(t, mono, target, turns, isCurrentTarget, nowMs);
    }

    const m = chatLook();
    const viewMode = this.viewMode();
    if (
      ((this.lastHairline !== null && this.lastHairline !== m.hairline)
        || (this.lastViewMode !== null && this.lastViewMode !== viewMode))
      && this.pinnedToBottom
    ) {
      this.scrollToBottom(target, viewMode);
    }
    this.lastHairline = m.hairline;
    this.lastViewMode = viewMode;
    const model = isCurrentTarget ? this.parser.model : null;
    const thinkingLevel = isCurrentTarget ? this.parser.thinkingLevel : null;
    const usage = isCurrentTarget ? this.parser.usageSummary() : null;
    const footer = renderFooter(t, mono, m, { model, thinkingLevel, usage });

    return v_flex().id("chat-pane").size_full().min_h(0).overflow_hidden()
      .bg(t.background).text_color(t.foreground).text_size(13.5)
      .child(this.renderHeader(t, target, turns, nowMs, { m, viewMode }))
      .when(target.kind === "ready" && target.agent === "pi" && !target.sessionId && isCurrentTarget && Boolean(this.transcriptPath), (el) => el.child(
        div().id("chat-pi-notice").flex_none().w_full().px(16).py(5)
          .border_b(1).border_color(t.border).bg(t.surface ?? t.background)
          .text_size(11.5).text_color(t.dim)
          .child(PI_BEST_MATCH_LINE),
      ))
      .when(target.kind === "ready" && target.agent === "claude" && isCurrentTarget && Boolean(this.transcriptPath) && this.transcriptGuessed, (el) => el.child(
        h_flex().id("chat-claude-readonly-notice").flex_none().w_full().min_w(0).px(16).py(5).gap(10).items_center().justify_between()
          .border_b(1).border_color(t.border).bg(t.surface ?? t.background)
          .child(
            div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted)
              .child(CLAUDE_READONLY_LINE),
          )
          .when(Boolean(target.address), (el2) => el2.child(
            this.renderTerminalButton(t, "chat-claude-readonly-terminal", target.address),
          )),
      ))
      .child(
        viewMode === CHAT_VIEW_CLASSIC
          ? this.renderThread(t, mono, m, target, turns, isCurrentTarget, nowMs)
          : this.renderBoxesThread(t, mono, m, target, turns, isCurrentTarget, nowMs),
      )
      .when(!this.pinnedToBottom && turns.length > 0, (el) => el.child(
        renderJumpToLatest(t, m, (_e, cx) => {
          this.pinnedToBottom = true;
          this.scrollToBottom();
          cx.notify();
        }),
      ))
      .when(isCurrentTarget && Boolean(this.readError) && turns.length > 0, (el) => el.child(
        div().id("chat-read-error").flex_none().w_full().px(16).py(4)
          .text_size(12).text_color(t.blocked).truncate().child(`The thread may be old: ${this.readError}`),
      ))
      .when(target.kind === "ready", (el) => el.child(this.renderComposer(t, target, model, isCurrentTarget, nowMs)))
      .when(Boolean(footer), (el) => el.child(footer));
  }
}
