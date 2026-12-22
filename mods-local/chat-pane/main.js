// Chat pane: a native GPUI front end for one live Claude Code or Pi agent terminal.
// Binds once to one terminal, reads its transcript incrementally, and sends via `hc send`.
// A draft from the menu (props.pendingLaunch) has no terminal yet: its first Send starts the agent
// with that message (startup.js) and closes the draft tab.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, Textarea, TextareaState } from "gpui-base";
import {
  agents,
  appHome,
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
  acceptedPiMissingPath,
  appTerminal,
  bindTarget,
  chatTarget,
  deliverFirstPiMessage,
  isPiRecordNoFileYet,
  isStartingSession,
  missingSessionMessage,
  piFirstSendKnownFailed,
  piFirstSendLockEnded,
  resolveBoundTarget,
  showTerminalCommands,
  terminalKeyFromInstanceKey,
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
import { answerCard, appCommand, cardRequest, prepareSession, readPiProfile, readTranscript, runHc, sendToTerminal } from "./host.js";
import { cardTarget } from "./pi-card.js";
import { chatAgentKind } from "../_lib/chat-agent.js";
import { SESSION_ID_RE } from "../_lib/chat-target.js";
import { parsePiProfile } from "./draft-options.js";
import { DELIVERY_UNCONFIRMED_LINE } from "../_lib/send.js";
import { deliverChecked, deliveryPlan } from "../_lib/deliver.js";
import { readTerminal } from "../_lib/stop.js";
import {
  STOPPED_MID_SEQUENCE_LINE,
  classifyQuestionCard,
  deliverQuestionAnswers,
  isSingleClickQuestion,
  probeKeysConditionsSupport,
  setDraftSinglePick,
  toggleDraftMultiPick,
} from "../_lib/question-keys.js";
import { DraftLaunch, draftTabToClose, startupStep, startupText, trimDraftTask } from "./startup.js";
import { renderDraftPickers, renderStartupActions } from "./startup-view.js";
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
  renderComposerImages,
  renderFoldedNotice,
  renderFoldedTurnRow,
  renderImagePickButton,
  renderImageRefusal,
  renderOpenedTurnBoxes,
  renderOpsFooter,
  renderQueuedMessageRow,
  renderThreadImages,
} from "./folded-view.js";
import {
  DEFAULT_VISIBLE_ROWS,
  MAX_WINDOW_ROWS,
  WINDOW_PAGE_STEP,
  buildChatThreadRows,
  computeThreadWindow,
  isTurnInViewport,
  liveDisplayPendingQuestions,
  matchPendingQuestionRowIndex,
  pendingQuestionsInActiveTurn,
  pickViewportAnchor,
} from "./thread-format.js";
import {
  renderPickedThreadRow,
  renderThreadHeader,
} from "./thread-view.js";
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
  readFooterSettings,
  readGitInfo,
} from "../_lib/ops-footer-read.js";
import { harnessColors } from "../_lib/harness-colors.js";
import { chatTokens, hasChatTokens } from "./chat-theme.js";
import {
  CHANGED_LINE,
  IMAGE_SESSION_UNVERIFIED_LINE,
  PI_IMAGE_RECORD_LINE,
  REMOTE_DRAFT_IMAGE_LINE,
  SESSION_CHANGED_IMAGE_LINE,
  imageSendGate,
  imagesDir,
  keptNameOf,
  removableImagePaths,
  resolveThreadImage,
  sendAfterCheck,
  sendImageMessage,
  sentRecordVersion,
  sentRecordView,
} from "./image-attachments.js";
import {
  beginSentRecord,
  endSentRecord,
  hasClipboardImage,
  imageStore,
  keepClipboardImage,
  openImageStore,
  pickAndKeepImages,
  putImage,
  readyImageStore,
  recordRemoteImages,
  removeKeptImages,
  requestImageDraw,
  runImageChecks,
  verifyKeptImages,
} from "./image-store.js";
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
import {
  buildComposerTrayData,
  buildStopScope,
  gitTargetKey,
  observeStopTarget,
  prepareStopClick,
  stopScopeRefusal,
} from "./composer-stop.js";
import {
  PICKED_SENT_TIMEOUT_LINE,
  beginClaudeAnswer,
  classifyPickedQuestionCard,
  classifyQuestionKey,
  draftPicksEqual,
  makePickedSentLock,
  makeQuestionBinding,
  matchPillJumpTarget,
  matchQuestionBinding,
  picksAfterTyping,
  preparePickedQuestionSend,
  questionFieldLabel,
  reconcilePickedSentLocks,
  sentQuestionLockKey,
  submitQuestionAction,
} from "./question-card.js";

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
// A disconnected machine might never report its exits. Refuse new claims rather than evict an open call.
const QUESTION_SLOT_MAX = 1024;
const PRE_DISPATCH_REFUSAL_REASONS = new Set([
  "usage", "needs_update", "status_mismatch", "draft_held", "invalid_params",
  "no_address", "unsafe_keys", "no_condition", "no_sender",
]);
let sentLockSeq = 0;

// Module-level guarded-keys capability state (probed once via `hc keys --help` on chat-mode mount;
// fail-closed while pending or when local `hc` lacks `--if-blocked`).
let hcKeysConditionsState = null;
let hcKeysProbeInFlight = null;
// Machines whose daemon returned `needs_update` (no `keys_conditions` feature): cards stay read-only.
const unsupportedKeyMachines = new Set();
// Multi-step question cards whose key sequence stopped partway through (keyed by `${instanceKey}|${itemKey}`),
// kept across chat-mode flips so a half-sent sequence can never be retried.
const stoppedQuestionCards = new Map();
const QUESTION_ALREADY_SENT = "Another answer is on its way or was already sent.";
// All views and themes share one slot for keys and text (keyed by `sentQuestionLockKey`),
// kept across chat-mode remounts until the call ends, the session changes or the terminal exits.
const sentPickedQuestionCards = new Map();
// Bounded LRU cache of chat-mode parsed transcripts across Terminal <-> Chat flips so repeat flips
// render immediately (read-only until the fresh incremental poll proves the file and offset).
const chatModeTranscriptCache = new Map();
// First-message locks for Pi terminals with a desktop-chat record and no session file yet
// (ticket 500): at most one first message goes out per instance until the file is verified or the
// send is known as failed. Survives Terminal <-> Chat flips.
const piFirstSendLocks = new Map();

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

// A partial snapshot can omit an entire machine. Only unanimous exit reports end its slots.
function exitedAddresses(terminalList) {
  const exited = new Set();
  if (!Array.isArray(terminalList)) return exited;
  const ended = (t) => t?.state === "finished" || t?.state === "exited";
  for (const t of terminalList) if (ended(t)) exited.add(t.address);
  for (const t of terminalList) if (t && !ended(t)) exited.delete(t.address);
  return exited;
}

function pruneExitedQuestionSlots(exited) {
  if (!exited.size) return;
  for (const [key, entry] of sentPickedQuestionCards) {
    if (exited.has(entry.address)) sentPickedQuestionCards.delete(key);
  }
}

function piHeaderId(line) {
  try {
    const header = JSON.parse(line);
    if (header?.type === "session" && typeof header.id === "string" && SESSION_ID_RE.test(header.id)) return header.id;
  } catch { /* No verified identity in this line. */ }
  return null;
}

function mayBeSameSession(entry, scope) {
  return !entry.sessionId || !scope.sessionId || entry.sessionId === scope.sessionId;
}

// Walk back to a real user prompt or final reply, across any display-only notices.
// The caller separately requires the exact call in this parser before using these keys.
function openQuestionKeys(turns) {
  const open = new Set();
  for (let i = turns.length - 1; i >= 0; --i) {
    const turn = turns[i];
    for (let j = turn.items.length - 1; j >= 0; --j) {
      const item = turn.items[j];
      if (turn.finalReplyItemKey && item.itemKey === turn.finalReplyItemKey) return open;
      if (item.question && item.status !== "ok" && item.status !== "error") open.add(item.itemKey);
    }
    if (turn.rawUser) break;
  }
  return open;
}

function pruneEndedPiFirstSendLocks(terminalList) {
  if (!Array.isArray(terminalList) || terminalList.length === 0 || piFirstSendLocks.size === 0) return;
  for (const [k, item] of [...piFirstSendLocks.entries()]) {
    if (item?.phase === "sending") continue;
    if (piFirstSendLockEnded(item, terminalList)) {
      piFirstSendLocks.delete(k);
    }
  }
}

function setPiFirstSendLock(instanceKey, entry, terminalList = null) {
  if (!instanceKey || !entry) return;
  pruneEndedPiFirstSendLocks(terminalList);
  piFirstSendLocks.delete(instanceKey);
  piFirstSendLocks.set(instanceKey, entry);
}

function clearPiFirstSendLock(instanceKey) {
  if (!instanceKey) return;
  piFirstSendLocks.delete(instanceKey);
}

// A closed pane's first sends never settle (the host drops its pending calls). A lock whose
// `hc send` did not start is freed: no message went out. A dispatched one with no receipt is
// `unconfirmed`, as a send with no receipt is.
function releasePiFirstSendLocksOf(owner) {
  for (const [k, item] of [...piFirstSendLocks.entries()]) {
    if (item?.owner !== owner || item.phase !== "sending") continue;
    item.owner = null;
    if (item.dispatched) item.phase = "unconfirmed";
    else piFirstSendLocks.delete(k);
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

function bandStatusChip(c, status) {
  if (status === "blocked") {
    return { bg: c.live, border: c.liveLine, fg: c.liveInk, dot: c.liveInk };
  }
  if (status === "working" || status === "starting") {
    return { bg: c.bandSoft, border: c.bandLine, fg: c.bandWarn, dot: c.live };
  }
  if (status === "done" || status === "file") {
    return { bg: c.bandSoft, border: c.bandLine, fg: c.bandOk, dot: c.bandOk };
  }
  return { bg: c.bandSoft, border: c.bandLine, fg: c.bandMuted, dot: c.bandMuted };
}

function renderAgentIcon(t, program, size, dotColor = null, tintColor = null) {
  if (program?.icon) {
    return program.tint
      ? svg(program.icon).size(size).flex_none().text_color(tintColor ?? t.foreground)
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
    this.closedRunningTools = new Set();
    this.openThinking = new Set();
    this.openQuestions = new Set();
    this.openNotes = new Set();
    this.openTurns = new Set();
    this.paneFocus = !this.isCheck ? cx.focus_handle() : null;
    this.collapsedLatest = false;
    this.visibleTurns = DEFAULT_VISIBLE_TURNS;
    this.foldVersion = 0;
    this.lastPickedTheme = null;
    this.resetPickedThreadState();
    this.copiedCodeId = null;
    this.lastMetaJson = "";
    this.lastNewestTurnId = null;
    this.chatMode = Boolean(p.chatMode);
    this.termPaneId = typeof p.termPane === "string" && p.termPane ? p.termPane : null;
    this.wasZoomed = Boolean(p.wasZoomed);
    this.paneWidth = 0;
    this.threadViewportHeight = 0;
    this.footerWidth = 0;
    this.lastHairline = null;
    this.lastViewMode = null;
    this.localHomeDir = this.isCheck ? null : (() => { try { return home(); } catch { return null; } })();
    // Image input: Linux and macOS, running chats and local Desktop Chat drafts.
    // A paste of an image (Ctrl+V, Cmd+V on macOS) and the picker keep a copy in
    // <appHome>/data/chat-pane/images/; Windows pastes text as before.
    this.appHomeDir = this.isCheck ? null : (() => { try { return appHome(); } catch { return null; } })();
    const platform = this.isCheck ? null : herdrWindow()?.platform;
    this.imageInput = (platform === "linux" || platform === "macos") && Boolean(imagesDir(this.appHomeDir));
    this.composerImages = [];
    this.imageRefusal = null;
    this.imageBusy = false;
    this.remotePasteProbe = false;
    this.imageSending = false;
    // Kept copies that the thread or the tray will draw: the store checks each one with a full
    // decode before its first draw, and checks the drawn ones again from the poll (no full path
    // in an asset warning). One check runs per store; this view waits on it without the poll.
    this.imageCheckRunning = false;
    this.seenImageVersion = -1;
    // The tray rows at the last size of the thread: the bottom stays pinned when they change.
    this.viewportTrayKey = null;
    this.footerSettings = { ...DEFAULT_OPS_FOOTER_SETTINGS };
    this.claudePollSeconds = null;
    this.quotaFiles = {};
    this.quotaRows = [];
    this.quotaBusy = false;
    this.quotaMachine = undefined;
    this.gitInfo = { isRepo: false };
    this.gitInfoKey = "";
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
    this.draftKind = null;
    this.draftRun = [];
    this.draftMachine = null;
    this.draftModel = null;
    this.draftSecondary = null;
    this.draftOpenPicker = null;
    this.draftPiProfile = parsePiProfile(null);
    this.draftSentText = null;
    this.draftNote = null;
    if (!this.isCheck && p.pendingLaunch && typeof p.pendingLaunch === "object") {
      const pending = p.pendingLaunch;
      this.propAgentName = typeof pending.agent?.name === "string" && pending.agent.name ? pending.agent.name : this.propAgentName;
      this.draftKind = chatAgentKind(pending.agent?.key);
      this.draftRun = Array.isArray(pending.agent?.run) ? pending.agent.run : [];
      this.draftMachine = pending.space?.machine ?? null;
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
    this.transcriptAtEof = false;
    this.transcriptMissing = false;
    this.transcriptMissingReason = null;
    this.piMissingPath = null;
    this.piMissingInstanceKey = null;
    this.transcriptGuessed = false;
    this.readError = null;
    this.sendError = null;
    this.sendErrorDetail = null;
    this.sendSeq = 0;
    this.sending = false;
    this.composerFocused = false;
    this.activeStop = null;
    this.stopBindingKey = null;
    this.stopTurnSeq = 0;
    this.stopNotice = null;
    this.lastStopReportedState = null;
    this.lastStopWorkingTurn = null;
    this.reading = false;
    this.questionSendInFlight = null;
    this.questionAwaiting = new Map();
    this.questionErrors = new Map();
    this.questionDrafts = new Map();
    this.textCard = null;
    this.questionDraftRev = 0;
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
    const initialTarget = this.draft ? null : this.resolveCurrentTarget();
    const composerPlaceholder = this.chatMode && this.isPickedChatTheme()
      ? `Message ${initialTarget?.agentName ?? this.propAgentName ?? "the agent"}`
      : COMPOSER_PLACEHOLDER;
    this.composer = this.createComposer(composerPlaceholder);
    // A draft that may have started an agent (a claim of an earlier view): its message goes back into the box, to copy.
    const claim = this.draft?.claimedElsewhere ? this.draft.claim : null;
    if (claim && typeof claim.text === "string") {
      try { this.composer.set_value(claim.text); } catch { /* the card still shows it */ }
    }
    let queuedSave = null;
    const retryImageSave = () => {
      const save = queuedSave;
      queuedSave = null;
      if (save) void save();
    };
    if (this.imageInput) {
      cx.spawn(async (storeCx) => {
        await openImageStore(this.appHomeDir, (save) => { queuedSave = save; });
        if (!this.closed) storeCx.notify();
      });
    }
    if (this.draft) {
      if (this.imageInput) {
        this.pollLoopStarted = true;
        cx.spawn(async (pollCx) => {
          while (!this.closed) {
            retryImageSave();
            if (this.composerImages.length > 0) {
              this.startImageChecks(pollCx);
              if (this.imageViewVersion(null) !== this.seenImageVersion) {
                pollCx.notify();
              }
            }
            await this.sleepPoll(pollCx, POLL_IDLE_MS);
          }
        });
      }
      cx.spawn(async (cx) => {
        await cx.sleep(50);
        try { if (!this.closed) this.composer.focus(); } catch { /* the owner clicks into it */ }
      });
      if (this.draftKind === "pi" && this.draft.id && !claim) {
        cx.spawn(async (cx) => {
          const profile = await readPiProfile(this.draftMachine, this.draftRun);
          if (this.closed) return;
          this.draftPiProfile = profile;
          cx.notify();
        });
      }
      return;
    }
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
      retryImageSave();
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
      if (this.chatMode && isCurrentTarget) this.refreshTextCard(target, cx, nowMs);
      const startupNow = this.isPreLiveStarting(target, nowMs)
        || (target.kind === "ready" && !this.transcriptPath
          && !(isCurrentTarget && this.isPiRecordNoFileYet(target))
          && this.isStartingTarget(target, isCurrentTarget, nowMs));
      const startupEnded = this.wasStartupView && !startupNow;
      this.wasStartupView = startupNow;
      const phaseChanged = this.startupPhaseNow(target, nowMs) !== this.phase;
      const footerTick = Math.floor(nowMs / 30_000);
      const footerTicked = this.chatMode && footerTick !== this.lastFooterTick;
      if (footerTicked) this.lastFooterTick = footerTick;
      // Another view's check of the shared image store, or a change of the sent record of this
      // view's terminal (a send in another pane leaves this thread as it is).
      const imagesChanged = this.imageInput && this.imageViewVersion(target?.address) !== this.seenImageVersion;
      if (imagesChanged || changed || working || queueChanged || questionChanged || startupEnded || phaseChanged || footerTicked) {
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
        if (this.imageInput) this.startImageChecks(cx);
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
          || (this.chatMode && (this.pendingQueue.size > 0 || this.questionSendInFlight !== null || this.questionAwaiting.size > 0 || this.hasWaitingSentLock(afterTarget, afterNow)))
          || this.isPreLiveStarting(afterTarget, afterNow)
          || (afterTarget.kind === "ready" && !this.transcriptPath && this.hasPiFirstSendLock(afterTarget))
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
    releasePiFirstSendLocksOf(this);
    this.stopTranscriptWatch();
    this.wakePoll();
    try { this.composer?.release(); } catch { /* ignore */ }
    try { this.scroll?.release(); } catch { /* ignore */ }
    if (this.draft && this.draft.state === "draft" && !this.draft.claim && !this.imageSending && this.composerImages.length > 0) {
      const paths = this.composerImages.map((img) => img.path);
      this.composerImages = [];
      return removeKeptImages(paths);
    }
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
    this.piHeaderId = cached.piHeaderId;
    this.transcriptOffset = cached.offset;
    this.transcriptGuessed = Boolean(cached.guessed);
    this.lastNewestTurnId = cached.lastNewestTurnId ?? null;
    // Keep verifiedInstanceKey null until the fresh incremental pollOnce confirms the file & offset.
    this.verifiedInstanceKey = null;
    this.everVerified = false;
    this.transcriptAtEof = false;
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
      piHeaderId: this.piHeaderId,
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

  sentLockScope(target = null, { address, sessionId, transcriptPath } = {}) {
    const t = target ?? (this.closed ? this.displayedTarget : this.resolveCurrentTarget());
    const verified = t?.instanceKey && t.instanceKey === this.verifiedInstanceKey && this.transcriptFileId
      && !this.transcriptGuessed && !this.readError;
    const id = t?.sessionId || (t?.agent === "pi" ? this.piHeaderId : null);
    return {
      address: address ?? ((this.binding?.mode === "terminal" && this.binding.address) || t?.address || this.displayedTarget?.address || null),
      sessionId: sessionId !== undefined ? sessionId : (verified && id ? id : null),
      transcriptPath: transcriptPath !== undefined ? transcriptPath : (this.transcriptPath ?? t?.claudePath ?? t?.piPath ?? null),
    };
  }

  sentPickedLockFor(item, opts = {}) {
    const itemKey = item?.itemKey ?? null;
    if (!itemKey || sentPickedQuestionCards.size === 0) return null;
    const scope = this.sentLockScope(opts.target ?? null, opts);
    const callId = item?.id ?? null;
    const key = sentQuestionLockKey({ ...scope, itemKey, callId });
    if (key && sentPickedQuestionCards.has(key)) return sentPickedQuestionCards.get(key);
    for (const entry of sentPickedQuestionCards.values()) {
      if (entry.address !== scope.address || entry.itemKey !== itemKey || (entry.callId ?? null) !== callId) continue;
      if (mayBeSameSession(entry, scope)) return entry;
    }
    return null;
  }

  sentPickedMapForSession(target = null, nowMs = Date.now()) {
    const map = new Map();
    if (sentPickedQuestionCards.size === 0) return map;
    const scope = this.sentLockScope(target);
    if (!scope.address) return map;
    for (const entry of sentPickedQuestionCards.values()) {
      if (entry.address !== scope.address || !mayBeSameSession(entry, scope)) continue;
      map.set(entry.itemKey, { locked: true, callId: entry.callId ?? null, waiting: !entry.timedOut && nowMs - entry.at < QUESTION_AWAIT_TIMEOUT_MS, error: entry.error ?? null });
    }
    return map;
  }

  hasWaitingSentLock(target = null, nowMs = Date.now()) {
    for (const entry of this.sentPickedMapForSession(target, nowMs).values()) {
      if (entry.waiting) return true;
    }
    return false;
  }

  // Hide an expired field without discarding its draft or letting labels take its place.
  textCardFor(target) {
    const card = this.textCard;
    if (!card?.request || card.item.question.harness !== "claude") return card;
    return card.request.lease > performance.now() && cardTarget(target, card.item)
      && this.sentLockScope(target).sessionId && this.transcriptAtEof ? card : { ...card, request: null };
  }

  // One editor per question of the running call. Keep it across polls and lease renewals.
  refreshTextCard(target, cx, nowMs) {
    const item = newestUnansweredToolCall(this.parser.turns);
    if (this.textCard && (this.textCard.item !== item || item.question?.state !== "pending")) {
      this.textCard = null;
      this.textCardNext = 0;
    }
    if (this.textCard?.request && !this.textCardFor(target).request) {
      this.textCard.request = null;
      this.textCardNext = 0;
      cx.notify();
    }
    if (this.isCheck || !item?.question || item.question.state !== "pending"
        || (target.agent === "claude" && (!this.sentLockScope(target).sessionId || !this.transcriptAtEof))
        || !["pi", "claude"].includes(target.agent)
        || target.report?.kind !== "question" || !this.isPickedChatTheme() || !this.isQuestionKeysSupported(target)
        || this.sentPickedLockFor(item) || this.textCardReading || nowMs < (this.textCardNext ?? 0)) return;
    this.textCardReading = true;
    cx.spawn(async (ctx) => {
      try {
        const request = await cardRequest(target, item);
        if (this.closed || target.instanceKey !== this.activeInstanceKey || item !== newestUnansweredToolCall(this.parser.turns)) return;
        this.textCardNext = Date.now() + (request ? 5000 : 2000);
        if (this.textCard?.item === item) {
          const changed = this.textCard.request?.id !== request?.id;
          if (request && request.id !== this.textCard.originalId && this.textCard.fields.some((f) => f.value())) {
            this.textCard.request = null; // Never carry a typed draft over to a replacement request.
          } else {
            this.textCard.request = request;
            if (request) this.textCard.originalId = request.id;
          }
          if (changed) ctx.notify();
        } else if (request) {
          const card = { item, request, originalId: request.id, focused: null, fields: [] };
          this.textCard = card;
          card.fields = item.question.questions.map((q, i) => {
            const field = TextareaState.new({ rows: 1, value: "", placeholder: questionFieldLabel(q) });
            field.set_auto_grow(1, 5);
            field.set_soft_wrap(true);
            field.on("focus", () => { card.focused = field; });
            field.on("blur", () => { if (card.focused === field) card.focused = null; });
            field.on("change", (_event, changeCx) => {
              if (this.textCard !== card || this.closed) return;
              const prev = this.questionDrafts.get(item.itemKey) ?? null;
              const next = picksAfterTyping(item.question, prev, i, field.value());
              if (next !== prev) this.questionDrafts.set(item.itemKey, next);
              this.questionDraftRev += 1;
              this.questionErrors.delete(item.itemKey);
              changeCx.notify();
            });
            return field;
          });
          ctx.notify();
        }
      } finally { this.textCardReading = false; }
    });
  }

  currentQuestionBindingState(target = this.resolveCurrentTarget(), itemKey = null) {
    const activeItem = newestUnansweredToolCall(this.parser.turns);
    const card = this.textCardFor(target);
    return {
      instanceKey: this.activeInstanceKey,
      targetInstanceKey: target?.kind === "ready" ? (target.instanceKey ?? null) : null,
      transcriptPath: this.transcriptPath,
      transcriptFileId: this.transcriptFileId,
      activeItem: activeItem?.question?.state === "pending" ? activeItem : null,
      draftRevision: this.questionDraftRev ?? 0,
      draftPicks: itemKey ? (this.questionDrafts.get(itemKey) ?? null) : null,
      ...(card && card.item === activeItem && card.request ? {
        draftTexts: card.fields.map((field) => field.value()),
        requestId: card.request.id,
      } : {}),
    };
  }

  buildQuestionCtx({
    target,
    boundAddress,
    turns,
    sessionVerified,
    keysSupported,
    nowMs = Date.now(),
  }) {
    const stoppedByKey = new Map();
    if (this.activeInstanceKey && stoppedQuestionCards.size > 0) {
      const prefix = `${this.activeInstanceKey}|`;
      for (const [fullKey, entry] of stoppedQuestionCards.entries()) {
        if (fullKey.startsWith(prefix)) {
          stoppedByKey.set(fullKey.slice(prefix.length), entry.error);
        }
      }
    }
    const sentByKey = this.sentPickedMapForSession(target, nowMs);
    return {
      target,
      boundAddress,
      expectedInstanceKey: this.activeInstanceKey,
      transcriptPath: this.transcriptPath,
      transcriptFileId: this.transcriptFileId,
      draftRevision: this.questionDraftRev ?? 0,
      turns,
      sessionVerified,
      keysSupported,
      inFlightKey: this.questionSendInFlight?.itemKey ?? null,
      awaitingKeys: this.questionAwaiting,
      errorByKey: this.questionErrors,
      draftByKey: this.questionDrafts,
      textCard: this.textCardFor(target),
      stoppedByKey,
      sentByKey,
      surfaceCache: this.questionSurfaceCache,
      onAnswerQuestion: (qItem, optIdx, cx) => this.handleAnswerQuestion(qItem, optIdx, cx),
      onSelectOption: (qItem, qi, optIdx, cx, binding = null) => this.handleSelectQuestionOption(qItem, qi, optIdx, cx, binding),
      onToggleOption: (qItem, qi, optIdx, checked, cx, binding = null) => this.handleToggleQuestionOption(qItem, qi, optIdx, checked, cx, binding),
      onSubmitQuestion: (qItem, cx, binding = null) => this.handleSubmitQuestion(qItem, cx, binding),
      onFocusCard: (binding = null) => this.handleFocusQuestionCard(binding),
      onTerminal: target?.address ? () => this.openTerminal(target.address) : null,
    };
  }

  resetPickedThreadState() {
    this.windowSize = DEFAULT_VISIBLE_ROWS;
    this.windowAnchor = null;
    this.lastVisibleRows = [];
    this.lastVisibleTopRow = null;
    this.lastVisibleBottomRow = null;
    this.lastPickedLatestTurnId = null;
    this.preservedTurns = new Set();
    this.lastWindowRange = { start: 0, end: 0, hiddenBefore: 0, hiddenAfter: 0 };
    this.lastPickedChildCount = 0;
    this.lastPickedRowCount = 0;
    this.lastPickedFoldVersion = -1;
    this.pendingScrollRowKey = null;
    this.pendingQuestionTarget = null;
    this.pendingScrollBottom = false;
    this.pickedRowsCache = null;
    this.pickedViewportBounds = null;
    this.pickedContentBounds = null;
    this.lastObservedContentY = null;
    this.lastObservedContentH = null;
    this.programmaticScrollUntilMs = 0;
  }

  isPickedChatTheme() {
    try {
      return hasChatTokens(theme());
    } catch {
      return false;
    }
  }

  getFoldedMeta(turns) {
    if (!Array.isArray(turns) || turns.length === 0) {
      return { entries: [], turnEntries: [], turnCount: 0, latestTurnId: null };
    }
    if (turns === this.parser.turns) {
      const lines = this.parser.linesSeen;
      const gen = this.parser.generation;
      if (
        this.foldedEntriesCache
        && this.foldedEntriesCache.turns === turns
        && this.foldedEntriesCache.linesSeen === lines
        && this.foldedEntriesCache.generation === gen
      ) {
        return this.foldedEntriesCache;
      }
      const entries = foldedEntries(turns);
      const turnEntries = [];
      for (const e of entries) {
        if (e.kind === "turn") turnEntries.push(e);
      }
      const latestTurnId = turnEntries.length > 0 ? turnEntries[turnEntries.length - 1].turn.id : null;
      this.foldedEntriesCache = {
        turns,
        linesSeen: lines,
        generation: gen,
        entries,
        turnEntries,
        turnCount: turnEntries.length,
        latestTurnId,
      };
      return this.foldedEntriesCache;
    }
    const entries = foldedEntries(turns);
    const turnEntries = entries.filter((e) => e.kind === "turn");
    return {
      entries,
      turnEntries,
      turnCount: turnEntries.length,
      latestTurnId: turnEntries.length > 0 ? turnEntries[turnEntries.length - 1].turn.id : null,
    };
  }

  getFoldedEntries(turns) {
    return this.getFoldedMeta(turns).entries;
  }

  getPickedThreadProjection(turns, foldedMeta, pendingItems, { isWorking, isBlocked, showPendingWorking, address = null }) {
    const pendingSig = pendingItems.length === 0
      ? ""
      : pendingItems.map((p) => `${p.id}:${p.status}:${p.showQueuedMark ? 1 : 0}:${p.text}`).join("\u001f");
    const isParserTurns = turns === this.parser.turns;
    const linesSeen = isParserTurns ? this.parser.linesSeen : -1;
    const generation = isParserTurns ? this.parser.generation : -1;
    const sent = this.sentIdentity(address);
    const sentKey = `${sent.terminal ?? ""}:${sent.version}`;
    const cache = this.pickedRowsCache;
    if (
      isParserTurns
      && cache
      && cache.sentKey === sentKey
      && cache.turns === turns
      && cache.linesSeen === linesSeen
      && cache.generation === generation
      && cache.foldVersion === this.foldVersion
      && cache.latestTurnId === foldedMeta.latestTurnId
      && cache.isWorking === isWorking
      && cache.isBlocked === isBlocked
      && cache.showPendingWorking === showPendingWorking
      && cache.pendingSig === pendingSig
    ) {
      return cache;
    }

    let openOlderCount = 0;
    for (const e of foldedMeta.turnEntries) {
      if (e.turn.id !== foldedMeta.latestTurnId && this.openTurns.has(e.turn.id)) {
        openOlderCount += 1;
      }
    }
    const rows = buildChatThreadRows(foldedMeta.entries, pendingItems, {
      latestTurnId: foldedMeta.latestTurnId,
      openTurns: this.openTurns,
      preservedTurns: this.preservedTurns,
      collapsedLatest: this.collapsedLatest,
      isWorking,
      isBlocked,
      showPendingWorking,
      sent,
    });
    const next = {
      sentKey,
      turns,
      linesSeen,
      generation,
      foldVersion: this.foldVersion,
      latestTurnId: foldedMeta.latestTurnId,
      isWorking,
      isBlocked,
      showPendingWorking,
      pendingSig,
      openOlderCount,
      rows,
    };
    if (isParserTurns) this.pickedRowsCache = next;
    return next;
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
    const store = asRecord(shared(CHAT_MODE_STATE));
    const exited = exitedAddresses(terminals());
    pruneExitedQuestionSlots(exited);
    // Count saved slots even for machines not yet listed. Never overwrite a live sender's nonce.
    let changed = false;
    for (const [address, state] of Object.entries(store)) {
      if (!Array.isArray(state?.sentQuestions)) continue;
      if (exited.has(address)) {
        delete state.sentQuestions;
        changed = true;
        continue;
      }
      for (const raw of state.sentQuestions) {
        if (!raw || typeof raw !== "object") continue;
        const lock = makePickedSentLock({ ...raw, address: raw.address || address });
        if (lock && lock.entry.address === address && !sentPickedQuestionCards.has(lock.key)) {
          sentPickedQuestionCards.set(lock.key, lock.entry);
        }
      }
    }
    if (changed) setShared(CHAT_MODE_STATE, store);
    const saved = store[key];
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
    if (Array.isArray(saved.openQuestions)) {
      for (const id of saved.openQuestions) {
        if (typeof id === "string") this.openQuestions.add(id);
      }
    }
    if (Array.isArray(saved.expandedTools)) {
      for (const id of saved.expandedTools) {
        if (typeof id === "string") this.expandedTools.add(id);
      }
    }
    this.collapsedLatest = Boolean(saved.collapsedLatest);
    this.foldVersion += 1;
  }

  saveChatModeState(address = null) {
    if (!this.chatMode || this.isCheck) return;
    if (typeof terminals !== "function" || typeof shared !== "function" || typeof setShared !== "function") return;
    const key = this.chatModeStateKey(address);
    if (!key) return;
    let draft = "";
    try { draft = this.composer?.value() ?? ""; } catch { draft = ""; }
    const termList = terminals();
    const exited = exitedAddresses(termList);
    pruneExitedQuestionSlots(exited);
    const saved = asRecord(shared(CHAT_MODE_STATE));
    const store = pruneByLiveTerminals(saved, termList);
    // Keep the usual draft and fold pruning, but absence does not end another address's calls.
    for (const [address, state] of Object.entries(saved)) {
      if (!store[address] && !exited.has(address) && state?.sentQuestions?.length) {
        store[address] = { sentQuestions: state.sentQuestions };
      }
    }
    const sentQuestions = [...sentPickedQuestionCards.values()]
      .filter((e) => e.address === key)
      .map(({ nonce: _nonce, ...rest }) => rest);
    const hasState = Boolean(draft)
      || this.openTurns.size > 0
      || this.openGroups.size > 0
      || this.openCalls.size > 0
      || this.openThinking.size > 0
      || this.openQuestions.size > 0
      || this.expandedTools.size > 0
      || sentQuestions.length > 0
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
        openQuestions: [...this.openQuestions],
        expandedTools: [...this.expandedTools],
        ...(sentQuestions.length > 0 ? { sentQuestions } : {}),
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

  createComposer(placeholder = COMPOSER_PLACEHOLDER) {
    const state = TextareaState.new({ placeholder, value: "", rows: 2 });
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
      if (this.imageRefusal) {
        this.imageRefusal = null;
        dirty = true;
      }
      if (dirty) cx.notify();
    });
    // A paste that found no text on the clipboard (gpui-kit `paste_other`): an image, maybe.
    state.on("paste_other", (_event, cx) => this.handlePasteImage(cx));
    state.on("focus", (_event, cx) => {
      if (!this.composerFocused) {
        this.composerFocused = true;
        cx.notify();
      }
    });
    state.on("blur", (_event, cx) => {
      if (this.composerFocused) {
        this.composerFocused = false;
        cx.notify();
      }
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
    this.piHeaderId = null;
    this.verifiedInstanceKey = null;
    this.everVerified = false;
    this.transcriptPath = null;
    this.transcriptOffset = 0;
    this.transcriptFileId = null;
    this.transcriptAtEof = false;
    this.transcriptMissing = false;
    this.transcriptMissingReason = null;
    this.piMissingPath = null;
    this.piMissingInstanceKey = null;
    this.transcriptGuessed = false;
    this.readError = null;
    this.visibleBlocks = THREAD_BLOCK_PAGE;
    this.visibleTurns = DEFAULT_VISIBLE_TURNS;
    this.foldVersion += 1;
    this.resetPickedThreadState();
    this.expandedTools.clear();
    this.openGroups?.clear();
    this.openCalls?.clear();
    this.closedRunningTools?.clear();
    this.openThinking?.clear();
    this.openQuestions?.clear();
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
    this.textCard = null;
    this.questionDraftRev = (this.questionDraftRev ?? 0) + 1;
    this.questionSurfaceCache?.clear();
    this.foldedEntriesCache = null;
    this.activeStop = null;
    this.stopNotice = null;
    this.stopTranscriptWatch();
    this.parser.reset();
  }

  reconcileQuestionState(target, nowMs = Date.now(), locksAtRead = null) {
    if (!this.chatMode) return false;
    let changed = false;
    const activeDisplay = pendingQuestionsInActiveTurn(this.parser.turns);
    const activeKeys = new Set(activeDisplay.map((q) => q.itemKey));

    // A timeout ends the local wait, not the shared lock. reconcilePickedSentLocks
    // below keeps the question read-only in every view until the transcript changes.
    for (const [itemKey, entry] of this.questionAwaiting) {
      if (!activeKeys.has(itemKey) || nowMs - entry.at >= QUESTION_AWAIT_TIMEOUT_MS) {
        this.questionAwaiting.delete(itemKey);
        changed = true;
      }
    }
    for (const itemKey of [...this.questionErrors.keys()]) {
      if (!activeKeys.has(itemKey)) {
        this.questionErrors.delete(itemKey);
        changed = true;
      }
    }
    for (const itemKey of [...this.questionDrafts.keys()]) {
      if (!activeKeys.has(itemKey)) {
        this.questionDrafts.delete(itemKey);
        this.questionDraftRev = (this.questionDraftRev ?? 0) + 1;
        changed = true;
      }
    }
    if (this.activeInstanceKey) {
      const prefix = `${this.activeInstanceKey}|`;
      for (const fullKey of [...stoppedQuestionCards.keys()]) {
        if (fullKey.startsWith(prefix)) {
          const itemKey = fullKey.slice(prefix.length);
          if (!activeKeys.has(itemKey)) {
            stoppedQuestionCards.delete(fullKey);
            changed = true;
          }
        }
      }
    }
    // A timer can expire the local wait, but only a verified poll can change a shared slot.
    if (locksAtRead?.size) {
      const lockScope = this.sentLockScope(target);
      const covers = (entry, sessionChanged) => {
        if (!locksAtRead.has(entry)) return false;
        if (sessionChanged) return true;
        const matches = (item) => item?.question && item.itemKey === entry.itemKey && item.id === entry.callId;
        if (entry.callId) return matches(this.parser.toolItemsById.get(entry.callId));
        return this.parser.turns.some((turn) => turn.items.some(matches));
      };
      // Supply only verified IDs. Paths are storage hints, never proof of a session change.
      if (reconcilePickedSentLocks(sentPickedQuestionCards, {
        address: lockScope.address, sessionId: lockScope.sessionId, activeKeys: openQuestionKeys(this.parser.turns),
        covers, nowMs, timeoutMs: QUESTION_AWAIT_TIMEOUT_MS,
      })) {
        changed = true;
        try { this.saveChatModeState(lockScope.address); } catch { /* ignore */ }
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

  observeStopTurn(target, opts) {
    return observeStopTarget(this, target, opts);
  }

  syncTargetState(target, nowMs = Date.now()) {
    this.displayedTarget = target;
    if (piFirstSendLocks.size > 0 && typeof terminals === "function") {
      pruneEndedPiFirstSendLocks(terminals());
    }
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
    if (!this.draft && this.composerImages?.length) {
      const session = this.imageSession(target);
      if (session.status !== "unknown" && this.dropOtherSessionImages(session.key)) {
        this.imageRefusal = session.refusal ?? SESSION_CHANGED_IMAGE_LINE;
        changed = true;
      }
    }
    if (nextKey !== this.activeInstanceKey) {
      this.observeStopTurn(target);
      this.activeInstanceKey = nextKey;
      this.clearTranscriptState();
      this.sendError = null;
      this.sendErrorDetail = null;
      this.workingSince = target?.kind === "ready" && target.status === "working" ? nowMs : null;
      return true;
    }

    if (this.observeStopTurn(target)) {
      changed = true;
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
    // Capture entry identities before the first await. Even a re-claim of the same key is a new slot.
    const locksAtRead = this.chatMode && target.kind === "ready"
      ? new Set([...sentPickedQuestionCards.values()].filter((entry) => entry.address === target.address)) : null;
    try {
      let anyUpdate = false;
      let verifiedEof = false;
      for (let chunk = 0; chunk < 20; chunk += 1) {
        const res = await readTranscript({ ...target, address: target.bare,
          path: this.transcriptPath, fileId: this.transcriptFileId, offset: this.transcriptOffset });
        const live = this.resolveCurrentTarget();
        if (!this.closed && live.instanceKey !== bindKey) this.observeStopTurn(live);
        if (this.closed || bindKey !== this.activeInstanceKey || live.instanceKey !== bindKey) return;
        if (!res.ok) {
          this.readError = res.error || "Could not read transcript.";
          cx.notify();
          return;
        }
        this.readError = null;
        if (!res.path) {
          const reason = res.reason ?? null;
          const nextPiMissingPath = this.everVerified ? null : acceptedPiMissingPath(live, res);
          const nextPiMissingKey = nextPiMissingPath ? bindKey : null;
          const hadState = this.transcriptPath !== null
            || this.verifiedInstanceKey !== null
            || this.parser.turns.length > 0
            || !this.transcriptMissing
            || this.transcriptMissingReason !== reason
            || this.piMissingPath !== nextPiMissingPath
            || this.piMissingInstanceKey !== nextPiMissingKey;
          if (hadState) {
            const keptEverVerified = this.everVerified;
            this.clearTranscriptState();
            this.everVerified = keptEverVerified;
            this.transcriptMissing = true;
            this.transcriptMissingReason = reason;
            this.piMissingPath = nextPiMissingPath;
            this.piMissingInstanceKey = nextPiMissingKey;
            anyUpdate = true;
          }
          break;
        }

        if (this.transcriptMissing || this.piMissingPath !== null || this.piMissingInstanceKey !== null) {
          this.transcriptMissing = false;
          this.transcriptMissingReason = null;
          this.piMissingPath = null;
          this.piMissingInstanceKey = null;
          anyUpdate = true;
        }
        const switched = Boolean(res.reset)
          || (this.transcriptPath !== null && res.path !== this.transcriptPath)
          || (this.transcriptFileId !== null && typeof res.file_id === "string" && res.file_id !== this.transcriptFileId);
        if (switched) {
          this.piHeaderId = null;
          this.parser.reset();
          this.pendingQueue?.reset();
          this.expandedTools.clear();
          this.openGroups?.clear();
          this.openCalls?.clear();
          this.closedRunningTools?.clear();
          this.openThinking?.clear();
          this.openQuestions?.clear();
          this.openNotes?.clear();
          this.openTurns?.clear();
          this.agySessionMeta = null;
          this.agyMetaPath = null;
          this.collapsedLatest = false;
          this.lastNewestTurnId = null;
          this.visibleBlocks = THREAD_BLOCK_PAGE;
          this.visibleTurns = DEFAULT_VISIBLE_TURNS;
          this.foldVersion += 1;
          this.resetPickedThreadState();
          this.pinnedToBottom = true;
          this.scrollUpDistance = 0;
          this.hoveredMessageId = null;
          this.questionSendInFlight = null;
          this.questionAwaiting?.clear();
          this.questionErrors?.clear();
          this.questionDrafts?.clear();
          this.textCard = null;
          this.questionDraftRev = (this.questionDraftRev ?? 0) + 1;
          this.transcriptAtEof = false;
          this.questionSurfaceCache?.clear();
          this.foldedEntriesCache = null;
          this.activeStop = null;
          this.stopNotice = null;
          anyUpdate = true;
        }
        if (this.verifiedInstanceKey !== bindKey || this.transcriptPath !== res.path) {
          anyUpdate = true;
        }
        this.transcriptPath = res.path;
        this.verifiedInstanceKey = bindKey;
        this.everVerified = true;
        if (res.guessed === false && typeof res.file_id === "string" && res.file_id) {
          clearPiFirstSendLock(bindKey);
          verifiedEof = res.eof === true;
        }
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
          // The saved-record reader can verify a Pi file without a live desktop record.
          if (live.agent === "pi" && !this.parser.linesSeen) this.piHeaderId = piHeaderId(res.lines[0]);
          this.parser.pushLines(res.lines);
          anyUpdate = true;
        }
        this.transcriptAtEof = res.eof === true;
        if (res.eof || !gotLines) break;
      }
      if (this.chatMode && this.transcriptPath) {
        const liveNow = this.resolveCurrentTarget();
        if (liveNow.instanceKey === bindKey) {
          if (this.reconcilePending(liveNow, Date.now(), { pollCompleted: true })) {
            anyUpdate = true;
          }
          if (this.reconcileQuestionState(liveNow, Date.now(), verifiedEof ? locksAtRead : null)) {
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
            if (this.isPickedChatTheme()) {
              this.preserveTurnIfInViewport(this.lastNewestTurnId);
            }
            this.collapsedLatest = false;
          }
          if (latestId !== null) {
            this.lastNewestTurnId = latestId;
            if (this.isPickedChatTheme()) this.lastPickedLatestTurnId = latestId;
          }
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
    const turnEntries = entries === this.foldedEntriesCache?.entries
      ? this.foldedEntriesCache.turnEntries
      : entries.filter((e) => e.kind === "turn");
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
      if (this.isPickedChatTheme()) {
        this.scrollUpDistance = 0;
        this.windowAnchor = null;
        this.windowSize = DEFAULT_VISIBLE_ROWS;
        if (this.preservedTurns?.size > 0) {
          this.preservedTurns.clear();
          this.foldVersion += 1;
        }
        this.pendingScrollRowKey = null;
        this.pendingQuestionTarget = null;
        this.pendingScrollBottom = true;
        this.programmaticScrollUntilMs = Date.now() + 250;
        if (this.lastPickedChildCount > 0) {
          try {
            this.scroll?.scroll_to_item(Math.max(0, this.lastPickedChildCount - 1));
          } catch { /* ignore */ }
        }
        return;
      }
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
      const all = buildBoxEntries(turns, { isWorking, pendingWorking, nowMs: Date.now(), sent: this.sentIdentity(target?.address) });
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

  // The image tray shows on Linux and macOS across all themes for running Claude/Pi chats (chat mode and
  // Desktop Chat) and local Claude/Pi drafts; remote drafts, agy, and startup cards stay without it.
  imageTrayShown(live) {
    if (!this.imageInput) return false;
    if (this.draft) {
      return Boolean(this.draft.id)
        && !this.draft.claimedElsewhere
        && !this.draftMachine
        && (this.draftKind === "claude" || this.draftKind === "pi")
        && (this.draft.state === "draft" || this.draft.state === "launching");
    }
    if (this.phase) return false;
    const target = live === undefined ? this.resolveCurrentTarget() : live;
    return target?.kind === "ready" && (target.agent === "claude" || target.agent === "pi");
  }

  // A draft of a space on another machine: no terminal exists before Send, so a paste of an image
  // shows one refusal line and builds no copy.
  isRemoteImageDraft() {
    return Boolean(
      this.imageInput
      && this.draft
      && this.draft.id
      && !this.draft.claimedElsewhere
      && !this.draft.busy
      && this.draftMachine
      && (this.draftKind === "claude" || this.draftKind === "pi"),
    );
  }

  // A kept copy may be drawn once the store's full check passed and its file has not changed
  // since (image-files.js requestDraw); until then the card shows the placeholder, and the
  // poll starts the store's check.
  imageDrawable(name) {
    const store = imageStore();
    const waiting = store.pending.size;
    if (requestImageDraw(name)) return true;
    if (store.pending.size !== waiting) this.wakePoll();
    return false;
  }

  // What the thread shows of the image store and of the sent record of its terminal; a change
  // redraws the view.
  imageViewVersion(address = this.displayedTarget?.address ?? null) {
    const store = imageStore();
    return `${store.version}:${address ?? ""}:${sentRecordVersion(store.sent, address)}`;
  }

  // From the poll, without waiting: the store's recheck (at most once per few seconds per
  // store) and its draw check of a few waiting copies. One run per store; each view that
  // joins it redraws when it changed what the thread may show.
  startImageChecks(cx) {
    if (this.imageCheckRunning) return;
    const run = runImageChecks();
    if (!run) return;
    this.imageCheckRunning = true;
    const before = imageStore().version;
    cx.spawn(async (checkCx) => {
      try { await run; } catch { /* the cards keep their placeholder */ }
      this.imageCheckRunning = false;
      if (this.closed || imageStore().version === before) return;
      if (!this.draft && this.pinnedToBottom) this.scrollToBottom(this.displayedTarget, this.viewMode(), { toEnd: true });
      checkCx.notify();
    });
  }

  // The sent record of the thread's terminal (image-attachments.js sentRecordView): which user
  // entries are messages that this view delivered there (only their `[image: ...]` lines are
  // images), and which Claude Code paste envelopes hold one.
  sentIdentity(address = this.displayedTarget?.address ?? null) {
    return sentRecordView(imageStore().sent, address);
  }

  // The images of a message of the thread (image-attachments.js splitSentImages): the recorded
  // message of the whole text (`messageOf`), and the card of each of its paths (`image`).
  threadImageResolver(address = this.displayedTarget?.address ?? null) {
    if (!this.imageInput) return null;
    const store = imageStore();
    const sent = this.sentIdentity(address);
    const opts = {
      dir: store.dir,
      kept: store.kept,
      remote: store.remote,
      sizes: store.sizes,
      drawable: (name) => this.imageDrawable(name),
    };
    return { messageOf: sent.messageOf, image: (path) => resolveThreadImage(path, opts) };
  }

  // The tray's cards: a copy that is gone, changed or not checked yet shows the placeholder.
  composerImagesShown() {
    const store = imageStore();
    return this.composerImages.map((img) => {
      const name = keptNameOf(img.path, store.dir);
      const shown = Boolean(name) && store.kept.has(name) && this.imageDrawable(name);
      return shown ? img : { ...img, assetPath: null };
    });
  }

  // The rows of the image tray (cards and the refusal line), for the pinned bottom.
  imageTrayKey() {
    return `${this.composerImages.length}|${this.imageRefusal ? 1 : 0}`;
  }

  // Only a local draft has a null key. Absence from a terminal list does not prove exit.
  imageSession(live) {
    if (live?.kind === "ready" && live.instanceKey && live.recordTitle && live.recordTitle === live.sessionId
        && (live.agent === "pi" || live.agent === "claude")) return { status: "match", key: live.instanceKey };
    if (live?.kind === "ready" || live?.kind === "unsupported" || live?.ended) {
      return { status: "mismatch", refusal: live.agent === "pi" ? PI_IMAGE_RECORD_LINE : SESSION_CHANGED_IMAGE_LINE };
    }
    return { status: "unknown", refusal: IMAGE_SESSION_UNVERIFIED_LINE };
  }

  currentImageSession(expectedKey) {
    try {
      if (!this.closed) {
        const live = this.draft ? null : this.resolveCurrentTarget();
        const session = this.draft ? { status: "match", key: null } : this.imageSession(live);
        if (session.status !== "match") return session;
        if (expectedKey !== undefined && expectedKey !== session.key) {
          return { status: "mismatch", refusal: SESSION_CHANGED_IMAGE_LINE };
        }
        if (this.draft || (session.key === this.activeInstanceKey && !this.readError)) return { ...session, live };
      }
    } catch { /* An unavailable host cannot prove a session switch. */ }
    return { status: "unknown", refusal: IMAGE_SESSION_UNVERIFIED_LINE };
  }

  async verifyImageSession(key) {
    const current = this.currentImageSession(key);
    if (current.status !== "match" || !current.live) return current;
    const raw = await readTerminal(runHc, current.live.address);
    if (!raw || ((!raw.state || raw.state === "live") && !raw.status && !raw.foreground)) {
      return { status: "unknown", refusal: IMAGE_SESSION_UNVERIFIED_LINE };
    }
    const fresh = this.imageSession(chatTarget(appTerminal(raw)));
    if (fresh.status !== "match") return fresh;
    if (fresh.key !== key) return { status: "mismatch", refusal: SESSION_CHANGED_IMAGE_LINE };
    return this.currentImageSession(key);
  }

  addKeptImages(result, cx, sessionKey, check) {
    if (this.closed) {
      if (result?.images || result?.image) removeKeptImages((result.images ?? [result.image]).map((img) => img.path));
      return;
    }
    const added = result?.images ?? (result?.image ? [result.image] : []);
    if (check.status === "mismatch") {
      this.removeSessionImages((img) => img.sessionKey === sessionKey, cx);
      if (added.length) this.discardTrayImages(added, cx);
      this.imageRefusal = check.refusal;
    } else if (added.length > 0) {
      // Input started with proof. Keep its original key even if the second check timed out.
      this.composerImages = [...this.composerImages, ...added.map((img) => ({ ...img, sessionKey }))];
      this.imageRefusal = check.refusal ?? null;
    } else if (check.status === "unknown") {
      this.imageRefusal = check.refusal;
    } else if (result?.refusal) {
      this.imageRefusal = result.refusal;
    }
    if (this.pinnedToBottom && (added.length > 0 || result?.refusal)) {
      this.pendingScrollBottom = true;
      this.programmaticScrollUntilMs = Date.now() + 250;
    }
    cx.notify();
  }

  handlePasteImage(cx) {
    if (this.isRemoteImageDraft()) {
      // Its own flag: this read of the clipboard types must never hold Send back.
      if (this.remotePasteProbe) return;
      this.remotePasteProbe = true;
      cx.spawn(async (pasteCx) => {
        let hasImg = false;
        try {
          hasImg = await hasClipboardImage();
        } catch {
          hasImg = false;
        } finally {
          this.remotePasteProbe = false;
        }
        if (this.closed || !hasImg || !this.isRemoteImageDraft()) return;
        this.imageRefusal = REMOTE_DRAFT_IMAGE_LINE;
        pasteCx.notify();
      });
      return;
    }
    this.startImageInput(cx, keepClipboardImage);
  }

  handlePickImages(cx) {
    this.startImageInput(cx, pickAndKeepImages);
  }

  startImageInput(cx, keep) {
    if (!this.imageInput || this.imageBusy || this.sending || this.imageSending || this.draft?.busy) return;
    const session = this.currentImageSession();
    if (session.status !== "match") {
      this.imageRefusal = session.refusal;
      cx.notify();
      return;
    }
    if (!this.imageTrayShown(session.live)) return;
    this.imageBusy = true;
    cx.notify();
    const count = this.composerImages.length;
    cx.spawn(async (imageCx) => {
      let result = null;
      let check;
      try {
        await readyImageStore(this.appHomeDir);
        check = await this.verifyImageSession(session.key);
        if (check.status === "match") {
          result = await keep(count);
          check = await this.verifyImageSession(session.key);
          const now = this.currentImageSession(session.key);
          if (check.status === "match" || now.status === "mismatch") check = now;
        }
      } catch {
        check = { status: "unknown", refusal: IMAGE_SESSION_UNVERIFIED_LINE };
      } finally {
        this.imageBusy = false;
      }
      this.addKeptImages(result, imageCx, session.key, check);
    });
  }

  // Deletes the kept copies of `images` that no sent record or in-flight delivery names
  // (removeKeptImages keeps those).
  discardTrayImages(images, cx = null) {
    const paths = images.map((img) => img.path);
    if (cx) cx.spawn(async () => { await removeKeptImages(paths); });
    else removeKeptImages(paths)?.catch?.(() => {});
  }

  removeSessionImages(matches, cx) {
    const gone = this.composerImages.filter(matches);
    if (gone.length === 0) return false;
    this.composerImages = this.composerImages.filter((img) => !gone.includes(img));
    this.discardTrayImages(gone, cx);
    return true;
  }

  // A running chat keeps only its own session's entries, even before the next poll.
  dropOtherSessionImages(sessionKey, cx) {
    if (!this.removeSessionImages((img) => sessionKey === undefined || img.sessionKey !== sessionKey, cx)) return false;
    this.imageRefusal = SESSION_CHANGED_IMAGE_LINE;
    return true;
  }

  // A removed image is deleted at once unless a sent record or in-flight delivery still names it.
  handleRemoveImage(idx, cx) {
    if (this.sending || this.imageSending || this.draft?.busy || idx < 0 || idx >= this.composerImages.length) return;
    const [gone] = this.composerImages.slice(idx, idx + 1);
    this.composerImages = this.composerImages.filter((_img, i) => i !== idx);
    this.imageRefusal = null;
    if (this.pinnedToBottom) {
      this.pendingScrollBottom = true;
      this.programmaticScrollUntilMs = Date.now() + 250;
    }
    cx.notify();
    const store = imageStore();
    const toDelete = removableImagePaths([gone.path], { sent: store.sent, remote: store.remote });
    if (toDelete.length > 0) {
      cx.spawn(async () => { await removeKeptImages(toDelete); });
    }
  }

  isPiRecordNoFileYet(target = this.resolveCurrentTarget()) {
    return isPiRecordNoFileYet(this, target);
  }

  piFirstSendLockPhase(target = this.resolveCurrentTarget()) {
    const key = target?.instanceKey ?? null;
    if (!key) return null;
    const entry = piFirstSendLocks.get(key);
    if (!entry) return null;
    return entry.phase === "sent" || entry.phase === "unconfirmed" ? entry.phase : "sending";
  }

  hasPiFirstSendLock(target = this.resolveCurrentTarget()) {
    return this.piFirstSendLockPhase(target) !== null;
  }

  // The readiness rule of Send: a verified session file that the reader did not guess (or, for the
  // first message only, a Pi terminal whose desktop-chat record names a missing path under the Pi
  // session roots), and a state that the agent itself reports and that a message may go in
  // (deliver.js deliveryPlan).
  canSend(target = this.resolveCurrentTarget()) {
    if (this.isCheck || this.sending) return false;
    if (this.draft) return !this.draft.busy;
    // Send stays off while the startup card shows (the owner's rule: no message waits for a start).
    if (this.phase) return false;
    if (!target || target.kind !== "ready") return false;
    if (target.agent !== "claude" && target.agent !== "pi") return false;
    const key = target.instanceKey ?? null;
    if (!key || key !== this.activeInstanceKey) return false;
    if (this.readError || this.transcriptGuessed) return false;
    const verifiedFile = this.verifiedInstanceKey === key && Boolean(this.transcriptPath) && Boolean(this.transcriptFileId);
    const firstPi = !verifiedFile && this.isPiRecordNoFileYet(target) && !this.hasPiFirstSendLock(target);
    if (!verifiedFile && !firstPi) return false;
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
      if (isCurrentTarget && this.isPiRecordNoFileYet(target)) {
        const lockPhase = this.piFirstSendLockPhase(target);
        if (lockPhase === "sending") {
          return "Sending the first message…";
        }
        if (lockPhase === "sent") {
          return "Waiting for Pi to open its session file.";
        }
        if (lockPhase === "unconfirmed") {
          return "First message delivery was not confirmed. Check Terminal before sending again.";
        }
      } else {
        const starting = this.isStartingTarget(target, isCurrentTarget, nowMs);
        return missingSessionMessage({
          agent: target.agent,
          missingReason: this.transcriptMissingReason,
          starting,
          agentName: target.agentName,
          hasRecord: Boolean(target.recordTitle || target.sessionId),
        });
      }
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
    if (!this.draft || this.draft.busy || this.imageBusy || this.imageSending) return;
    let text = "";
    try {
      text = this.composer?.value() ?? "";
    } catch {
      return;
    }
    const images = this.imageTrayShown() ? this.composerImages.slice() : [];
    if (!trimDraftTask(text) && images.length === 0) return;
    this.draftOpenPicker = null;
    this.draftSentText = text;
    this.imageRefusal = null;
    this.sendError = null;
    this.sendErrorDetail = null;
    const options = {
      model: this.draftModel,
      ...(this.draftKind === "pi"
        ? { thinking: this.draftSecondary, offeredModels: this.draftPiProfile.models }
        : { effort: this.draftSecondary }),
    };
    if (images.length > 0) this.imageSending = true;
    const launching = this.draft.send(text, options, images.length > 0
      ? {
        images,
        canSend: () => !this.closed,
        verify: verifyKeptImages,
        beginSent: this.imageInput ? beginSentRecord : null,
        endSent: this.imageInput ? endSentRecord : null,
      }
      : {});
    cx.notify();
    cx.spawn(async (launchCx) => {
      let result = null;
      try {
        result = await launching;
      } finally {
        this.imageSending = false;
      }
      if (this.closed) {
        if (images.length > 0 && result && !result.ok && !result.opened) {
          await removeKeptImages(images.map((img) => img.path));
        }
        return;
      }
      if (result?.ok) {
        if (images.length > 0) {
          this.composerImages = this.composerImages.filter((img) => !images.includes(img));
        }
      } else if (result?.refusal) {
        this.imageRefusal = result.refusal;
      }
      // A failure before tab.new (renderDraft shows it as a card, or a refusal in the composer): the owner may send again.
      launchCx.notify();
    });
  }

  handleSend(cx) {
    // One gate for the button and the keys (ticket 486): nothing goes while an image is checked
    // or a message with images is on its way, and a draft with images that this view does not
    // show (another theme, agent or a draft chat) is refused with one line.
    const session = !this.draft && !this.imageBusy && !this.imageSending && this.composerImages.length
      ? this.currentImageSession() : null;
    if (session && session.status !== "match") {
      if (session.status === "mismatch") this.dropOtherSessionImages(undefined, cx);
      this.imageRefusal = session.refusal;
      cx.notify();
      return;
    }
    const gate = imageSendGate({
      imageBusy: this.imageBusy,
      imageSending: this.imageSending,
      images: this.composerImages,
      trayShown: this.imageTrayShown(session?.live),
    });
    if (!gate.ok) {
      if (gate.refusal) {
        this.sendError = gate.refusal;
        this.sendErrorDetail = null;
        cx.notify();
      }
      return;
    }
    if (this.draft) {
      this.handleDraftSend(cx);
      return;
    }
    if (session && this.dropOtherSessionImages(session.key, cx)) {
      cx.notify();
      return;
    }
    const target = session?.live ?? this.resolveCurrentTarget();
    if (!this.canSend(target)) return;
    const bindKey = target.instanceKey;
    const sessionPath = this.transcriptPath;
    const fileId = this.transcriptFileId;
    const piMissingPath = !sessionPath && !fileId && this.isPiRecordNoFileYet(target)
      ? this.piMissingPath
      : null;

    let composerText = "";
    try {
      composerText = this.composer?.value() ?? "";
    } catch {
      return;
    }
    const images = this.composerImages.slice();
    const sendArgs = { target, bindKey, sessionPath, fileId, piMissingPath, composerText, sentImages: images };
    if (images.length === 0) {
      if (!composerText.trim()) return;
      this.dispatchSend(cx, { ...sendArgs, sentText: composerText });
      return;
    }

    // A message with images (ticket 486): the text, an empty line, one `[image: <path>]` line per
    // image. A refusal shows one line and sends nothing. The send rules of the chat apply as for
    // text (canSend); each kept copy is checked again; for a terminal on another machine (not
    // Windows), `hc put` copies each image first.
    this.imageRefusal = null;
    let check = session;
    const stillSendable = () => {
      check = this.currentImageSession(session.key);
      return check.status === "match" && this.canSend(check.live)
        && this.transcriptPath === sessionPath && this.transcriptFileId === fileId
        && (!piMissingPath || (this.piMissingPath === piMissingPath && this.piMissingInstanceKey === bindKey));
    };
    let sentPaths = [];
    const start = (sendCx) => sendImageMessage({
      text: composerText,
      images,
      target,
      canSend: stillSendable,
      // The live terminal, asked again right before each copy to its machine.
      destination: () => (this.closed ? null : this.resolveCurrentTarget()),
      // Check the bytes, then fetch the live record before each remote copy.
      verify: async (list) => {
        if (!await verifyKeptImages(list)) return false;
        check = await this.verifyImageSession(session.key);
        return check.status === "match";
      },
      put: putImage,
      onRemote: (entries) => { recordRemoteImages(entries); },
      onSending: ({ paths }) => { sentPaths = paths; },
      // A local terminal reads each kept copy by its path after the send: its hash once more
      // right before the delivery, after the asynchronous session check (dispatchSend).
      send: (message) => this.dispatchSend(sendCx, {
        ...sendArgs,
        sentText: message,
        sentPaths,
        beforeDeliver: target.machine ? null : () => verifyKeptImages(images),
      }),
    });
    this.imageSending = true;
    cx.notify();
    cx.spawn(async (remoteCx) => {
      let done = null;
      try {
        done = await start(remoteCx);
      } catch {
        done = { sent: false, refusal: null };
      } finally {
        this.imageSending = false;
      }
      if (this.closed) return;
      if (check.status === "mismatch") {
        this.removeSessionImages((img) => images.includes(img), remoteCx);
      }
      if (!done.sent) this.imageRefusal = check.refusal ?? done.refusal ?? IMAGE_SESSION_UNVERIFIED_LINE;
      remoteCx.notify();
    });
  }

  // The send of one message, from the checks of handleSend on: `sentText` goes to the agent,
  // `composerText` is what the box held (it is cleared only while it still holds that), and
  // `sentImages` leave the tray once the core confirmed the send. `beforeDeliver()` (a local
  // message with images): false refuses the delivery after the session check.
  dispatchSend(cx, {
    target,
    bindKey,
    sessionPath,
    fileId,
    piMissingPath = null,
    sentText,
    composerText,
    sentImages = [],
    sentPaths = [],
    beforeDeliver = null,
  }) {
    const isFirstPiSend = Boolean(piMissingPath && !sessionPath && !fileId);
    // The lock names its pane (`owner`) and whether `hc send` started (`dispatched`): close()
    // frees a lock whose message never went out (releasePiFirstSendLocksOf).
    let lockEntry = null;
    if (isFirstPiSend) {
      if (piFirstSendLocks.has(bindKey)) return;
      lockEntry = {
        address: target?.address ?? null,
        terminalKey: terminalKeyFromInstanceKey(bindKey),
        piMissingPath,
        phase: "sending",
        owner: this,
        dispatched: false,
      };
      setPiFirstSendLock(bindKey, lockEntry, typeof terminals === "function" ? terminals() : null);
    }
    const sendId = ++this.sendSeq;
    let sendStarted = false;
    // The sent record (text-only messages too): the message matches at once, so the queued row
    // shows its images; it stays in the record only when the core confirmed that it typed the
    // message (also a receipt of an agent that did not start working: send.js `typed`).
    const recordToken = beginSentRecord({ terminal: target?.address, text: sentText, paths: sentPaths });
    let recordEnded = false;
    const endRecord = (outcome) => {
      if (recordEnded) return;
      recordEnded = true;
      const result = outcome?.sent ? outcome.result : null;
      endSentRecord(recordToken, Boolean(result?.ok || result?.typed === true));
    };
    let lockSettled = false;
    const settleFirstSendLock = (outcome) => {
      if (!isFirstPiSend || lockSettled) return;
      lockSettled = true;
      lockEntry.owner = null;
      // A lock that close() freed may since belong to another pane's send.
      if (piFirstSendLocks.get(bindKey) !== lockEntry) return;
      if (!sendStarted || piFirstSendKnownFailed(outcome)) {
        clearPiFirstSendLock(bindKey);
        return;
      }
      lockEntry.phase = outcome?.sent && outcome.result?.ok === true ? "sent" : "unconfirmed";
    };
    this.sending = true;
    this.sendError = null;
    this.sendErrorDetail = null;
    this.stopNotice = null;

    const matchesSessionState = () => {
      if (!isFirstPiSend) {
        return this.transcriptPath === sessionPath && this.transcriptFileId === fileId;
      }
      const stillMissing = this.transcriptPath === null && this.transcriptFileId === null
        && this.piMissingPath === piMissingPath && this.piMissingInstanceKey === bindKey;
      const boundNewFile = this.transcriptPath === piMissingPath && Boolean(this.transcriptFileId)
        && this.verifiedInstanceKey === bindKey;
      return stillMissing || boundNewFile;
    };
    const current = () => {
      const atSend = this.resolveCurrentTarget();
      const same = !this.closed && atSend.instanceKey === bindKey && this.activeInstanceKey === bindKey
        && !this.readError && !this.transcriptGuessed
        && matchesSessionState();
      return same ? atSend : null;
    };
    const trackedSend = (address, text, condition) => {
      sendStarted = true;
      if (lockEntry) lockEntry.dispatched = true;
      return sendToTerminal(address, text, condition);
    };
    // A local message with images:
    // - Both first Pi send and verified-file send run the final image hash check (`beforeDeliver`)
    //   after the async session/terminal checks, followed directly by the synchronous live check
    //   before `hc send`. First Pi send also brackets `verifyFile` with fresh `hc get` calls.
    const deliver = isFirstPiSend
      ? () => deliverFirstPiMessage({
        target,
        text: sentText,
        piMissingPath,
        hcFn: runHc,
        verifyFile: (t) => readTranscript({ ...t, address: t.bare, verifyOnly: true }),
        isLive: current,
        boundFileId: () => (
          this.verifiedInstanceKey === bindKey && this.transcriptPath === piMissingPath && this.transcriptFileId
            ? this.transcriptFileId
            : null
        ),
        beforeDeliver,
        beforeDeliverError: CHANGED_LINE,
        send: trackedSend,
      })
      : () => deliverChecked({
        target,
        text: sentText,
        expect: { path: sessionPath, fileId },
        verify: () => readTranscript({ ...target, address: target.bare, verifyOnly: true }),
        current,
        send: sendAfterCheck(trackedSend, beforeDeliver, current),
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
            && matchesSessionState();
        },
      });
      cx.spawn(async (spawnCx) => {
        let outcome;
        try {
          outcome = await sendPromise;
          endRecord(outcome);
          settleFirstSendLock(outcome);
        } catch (err) {
          endRecord(null);
          settleFirstSendLock(null);
          if (this.closed) return;
          this.sending = false;
          if (sendId === this.sendSeq) {
            this.sendError = sendStarted
              ? DELIVERY_UNCONFIRMED_LINE
              : "Could not verify the session. Message not sent.";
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
          if (isFirstPiSend) {
            this.piMissingPath = null;
            this.piMissingInstanceKey = null;
            this.wakePoll();
          }
          this.sendError = "Session not verified. Message not sent.";
          spawnCx.notify();
          return;
        }
        this.sending = false;
        const live = this.resolveCurrentTarget();
        const sameSession = live.kind === "ready"
          && live.instanceKey === bindKey
          && bindKey === this.activeInstanceKey
          && matchesSessionState();
        if (!sameSession) {
          spawnCx.notify();
          return;
        }
        if (result?.ok) {
          this.sendError = null;
          this.sendErrorDetail = null;
          try {
            if ((this.composer?.value() ?? "") === composerText) {
              this.composer?.set_value("");
              this.composerHasText = false;
            }
          } catch { /* ignore */ }
          if (sentImages.length > 0) {
            this.composerImages = this.composerImages.filter((img) => !sentImages.includes(img));
          }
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
      let outcome = null;
      try {
        outcome = await deliver();
        endRecord(outcome);
        settleFirstSendLock(outcome);
      } catch (err) {
        endRecord(null);
        settleFirstSendLock(null);
        if (this.closed) return;
        this.sending = false;
        if (sendId === this.sendSeq) {
          this.sendError = sendStarted
            ? DELIVERY_UNCONFIRMED_LINE
            : "Could not verify the session. Message not sent.";
          this.sendErrorDetail = String(err?.message ?? err ?? "").split(/\r?\n/)[0] || null;
        }
        cx.notify();
        return;
      }
      const { sent, result } = outcome;
      if (this.closed) return;
      if (!sent) {
        this.sending = false;
        this.syncTargetState(this.resolveCurrentTarget());
        this.verifiedInstanceKey = null;
        if (isFirstPiSend) {
          this.piMissingPath = null;
          this.piMissingInstanceKey = null;
          this.wakePoll();
        }
        this.sendError = "Session not verified. Message not sent.";
        cx.notify();
        return;
      }
      this.sending = false;
      const live = this.resolveCurrentTarget();
      const sameSession = live.kind === "ready"
        && live.instanceKey === bindKey
        && bindKey === this.activeInstanceKey
        && matchesSessionState();
      if (!sameSession) {
        cx.notify();
        return;
      }
      if (result.ok) {
        this.sendError = null;
        this.sendErrorDetail = null;
        try {
          if ((this.composer?.value() ?? "") === composerText) {
            this.composer?.set_value("");
            this.composerHasText = false;
          }
        } catch { /* ignore */ }
        if (sentImages.length > 0) {
          this.composerImages = this.composerImages.filter((img) => !sentImages.includes(img));
        }
        this.pinnedToBottom = true;
        this.scrollToBottom(live, this.viewMode(), { toEnd: true });
        if (isFirstPiSend) {
          cx.spawn(async (pollCx) => {
            await pollCx.sleep(150);
            if (this.closed) return;
            const nowTarget = this.resolveCurrentTarget();
            if (nowTarget.kind === "ready" && nowTarget.instanceKey === bindKey) {
              await this.pollOnce(nowTarget, pollCx);
            }
          });
        }
      } else if (!result.skipped && sendId === this.sendSeq) {
        this.sendError = result.error || DELIVERY_UNCONFIRMED_LINE;
        this.sendErrorDetail = result.detail || null;
      }
      cx.notify();
    });
  }

  stopViewState({ target = this.closed ? null : this.resolveCurrentTarget(), pickedTheme = this.isPickedChatTheme() } = {}) {
    if (!this.closed) {
      this.observeStopTurn(target, { pickedTheme });
    }
    return {
      closed: this.closed,
      isCheck: this.isCheck,
      draft: Boolean(this.draft),
      chatMode: this.chatMode,
      pickedTheme,
      phase: this.phase,
      target,
      activeInstanceKey: this.activeInstanceKey,
      verifiedInstanceKey: this.verifiedInstanceKey,
      transcriptPath: this.transcriptPath,
      transcriptFileId: this.transcriptFileId,
      transcriptGuessed: this.transcriptGuessed,
      readError: this.readError,
      turnSeq: this.stopTurnSeq ?? 0,
    };
  }

  handleStop(cx, scope = null) {
    const started = prepareStopClick({
      lock: this,
      scope,
      readViewState: () => this.stopViewState(),
      hcFn: runHc,
      verifyFile: (t) => readTranscript({ ...t, address: t.bare, verifyOnly: true }),
      readOffset: () => this.transcriptOffset ?? 0,
    });
    if (!started) return;
    cx.notify();

    cx.spawn(async (spawnCx) => {
      const { released, published } = await started.run();
      if (this.closed) return;
      if (published) this.wakePoll();
      if (released) spawnCx.notify();
    });
  }

  focusPane() {
    try { this.paneFocus?.focus(); } catch { /* ignore */ }
  }

  handleFocusQuestionCard(binding = null) {
    if (this.isCheck || this.closed || !this.chatMode || !this.isPickedChatTheme()) return;
    if (binding) {
      const target = this.resolveCurrentTarget();
      const boundAddress = this.binding?.mode === "terminal"
        ? this.binding.address
        : (target?.kind === "ready" ? target.address : null);
      const liveList = liveDisplayPendingQuestions({
        turns: this.parser.turns,
        target,
        boundAddress,
        expectedInstanceKey: this.activeInstanceKey,
      });
      const sameSession = binding.instanceKey === this.activeInstanceKey
        && target?.kind === "ready"
        && target.instanceKey === binding.instanceKey
        && (binding.transcriptPath ?? null) === (this.transcriptPath ?? null)
        && (binding.transcriptFileId ?? null) === (this.transcriptFileId ?? null);
      if (!sameSession || !liveList.some((q) => q.item === binding.item)) return;
    }
    this.focusPane();
  }

  handleSelectQuestionOption(item, questionIndex, optionIndex, cx, binding = null) {
    if (this.isCheck || this.closed || !this.chatMode) return;
    const cardItemKey = item?.itemKey ?? null;
    if (!cardItemKey || !item?.question) return;
    const picked = this.isPickedChatTheme();
    if (picked || binding !== null) {
      const check = matchQuestionBinding(binding, this.currentQuestionBindingState(this.resolveCurrentTarget(), cardItemKey));
      if (!check.ok) return;
    }
    if (
      this.questionSendInFlight !== null
      || this.questionAwaiting.has(cardItemKey)
      || this.stoppedErrorFor(cardItemKey)
      || this.sentPickedLockFor(item)
    ) {
      return;
    }
    const prev = this.questionDrafts.get(cardItemKey) ?? null;
    const next = setDraftSinglePick(item.question, prev, questionIndex, optionIndex);
    const field = this.textCard?.item === item ? this.textCard.fields[questionIndex] : null;
    if (field?.value() && next[questionIndex] === optionIndex) field.set_value("");
    const draftChanged = !draftPicksEqual(prev, next);
    this.questionDrafts.set(cardItemKey, next);
    if (draftChanged) this.questionDraftRev = (this.questionDraftRev ?? 0) + 1;
    this.questionErrors.delete(cardItemKey);
    if (picked) this.focusPane();
    cx.notify();
  }

  handleToggleQuestionOption(item, questionIndex, optionIndex, checked, cx, binding = null) {
    if (this.isCheck || this.closed || !this.chatMode) return;
    const cardItemKey = item?.itemKey ?? null;
    if (!cardItemKey || !item?.question) return;
    const picked = this.isPickedChatTheme();
    if (picked || binding !== null) {
      const check = matchQuestionBinding(binding, this.currentQuestionBindingState(this.resolveCurrentTarget(), cardItemKey));
      if (!check.ok) return;
    }
    if (
      this.questionSendInFlight !== null
      || this.questionAwaiting.has(cardItemKey)
      || this.stoppedErrorFor(cardItemKey)
      || this.sentPickedLockFor(item)
    ) {
      return;
    }
    const prev = this.questionDrafts.get(cardItemKey) ?? null;
    const next = toggleDraftMultiPick(item.question, prev, questionIndex, optionIndex, checked);
    const draftChanged = !draftPicksEqual(prev, next);
    this.questionDrafts.set(cardItemKey, next);
    if (draftChanged) this.questionDraftRev = (this.questionDraftRev ?? 0) + 1;
    this.questionErrors.delete(cardItemKey);
    if (picked) this.focusPane();
    cx.notify();
  }

  handleAnswerQuestion(item, optionIndex, cx) {
    this.submitQuestion(item, { optionIndex, picked: false, binding: null }, cx);
  }

  handleSubmitQuestion(item, cx, binding = null) {
    if (this.isCheck || this.closed || !this.chatMode) return;
    const cardItemKey = item?.itemKey ?? null;
    if (!cardItemKey || !item?.question) return;
    const picked = this.isPickedChatTheme();
    if (picked || binding !== null) {
      this.submitQuestion(item, { picked: true, binding }, cx);
      return;
    }
    const picks = this.questionDrafts.get(cardItemKey) ?? null;
    const action = submitQuestionAction({ item, draftPicks: picks });
    if (!action) return;
    if (action.kind === "single") {
      this.submitQuestion(item, { optionIndex: action.optionIndex, picked: false, binding: null }, cx);
    } else {
      this.submitQuestion(item, { picks: action.picks, picked: false, binding: null }, cx);
    }
  }

  handleQuestionKeyDown(event, cx, binding = null) {
    if (this.isCheck || this.closed || !this.chatMode || this.composerFocused || !this.isPickedChatTheme()) {
      return;
    }
    const target = this.resolveCurrentTarget();
    const check = matchQuestionBinding(binding, this.currentQuestionBindingState(target));
    if (!check.ok) return;
    const activeItem = binding.item;
    const sentLock = this.sentPickedLockFor(activeItem);
    if (sentLock) return;
    const turns = this.parser.turns;
    const boundAddress = this.binding?.mode === "terminal"
      ? this.binding.address
      : target.address;
    const sessionVerified = Boolean(
      this.verifiedInstanceKey === target.instanceKey
      && this.transcriptPath
      && this.transcriptFileId
      && !this.transcriptGuessed
      && !this.readError,
    );
    const waiting = Boolean(this.questionAwaiting.has(activeItem.itemKey));
    const mode = classifyPickedQuestionCard({
      item: activeItem,
      target,
      boundAddress,
      expectedInstanceKey: this.activeInstanceKey,
      turns,
      sessionVerified,
      keysSupported: this.isQuestionKeysSupported(target),
      stopped: Boolean(this.stoppedErrorFor(activeItem.itemKey)),
      sentLocked: Boolean(sentLock),
      waiting,
    });
    const sending = Boolean(this.questionSendInFlight && this.questionSendInFlight.itemKey === activeItem.itemKey);
    const action = classifyQuestionKey(event, {
      composerFocused: this.composerFocused,
      fieldFocused: Boolean(this.textCard?.focused),
      item: activeItem,
      mode,
      sending,
      waiting,
    });
    if (!action) return;
    cx?.stop_propagation?.();
    if (action.kind === "toggle") {
      const prev = this.questionDrafts.get(activeItem.itemKey) ?? null;
      const curList = Array.isArray(prev?.[action.questionIndex]) ? prev[action.questionIndex] : [];
      const checked = !curList.includes(action.optionIndex);
      this.handleToggleQuestionOption(activeItem, action.questionIndex, action.optionIndex, checked, cx, binding);
    } else if (action.kind === "select") {
      this.handleSelectQuestionOption(activeItem, action.questionIndex, action.optionIndex, cx, binding);
    }
  }

  submitQuestion(item, { optionIndex = null, picks = null, picked = false, binding = null }, cx) {
    if (this.isCheck || this.closed || !this.chatMode) return;
    const cardItemKey = item?.itemKey ?? null;
    if (!cardItemKey) return;
    // Losing the request (or switching to a legacy theme) must not silently send only the labels.
    const initialTarget = this.resolveCurrentTarget();
    const card = this.textCardFor(initialTarget);
    if (card?.item === item && card.fields.some((f) => f.value())
        && (!picked || !this.isPickedChatTheme() || !card.request)) {
      if (item.question.harness === "claude") {
        this.questionErrors.set(cardItemKey, "Refused: the text request is no longer available. Answer in the terminal.");
        cx.notify();
      }
      return;
    }
    if (this.sentPickedLockFor(item, { target: initialTarget })) {
      this.questionErrors.set(cardItemKey, QUESTION_ALREADY_SENT);
      cx.notify();
      return;
    }
    let textAnswers = null;
    let expectedInstanceKey = this.activeInstanceKey;
    let expectedSession = { path: this.transcriptPath, fileId: this.transcriptFileId };
    if (picked) {
      const prepared = preparePickedQuestionSend({
        binding,
        current: this.currentQuestionBindingState(initialTarget, cardItemKey),
        inFlight: this.questionSendInFlight !== null,
        awaiting: this.questionAwaiting.has(cardItemKey),
        stopped: Boolean(this.stoppedErrorFor(cardItemKey)),
        keysSupported: this.isQuestionKeysSupported(initialTarget),
      });
      if (!prepared.ok) return;
      if (prepared.action.kind === "text") textAnswers = prepared.action.answers;
      else if (prepared.action.kind === "single") optionIndex = prepared.action.optionIndex;
      else picks = prepared.action.picks;
      expectedInstanceKey = prepared.expectedInstanceKey;
      expectedSession = prepared.expectedSession;
    } else {
      // Ignore duplicate clicks while sending, waiting for transcript, or after a mid-sequence stop.
      if (
        this.questionSendInFlight !== null
        || this.questionAwaiting.has(cardItemKey)
        || this.stoppedErrorFor(cardItemKey)
      ) {
        return;
      }
      if (!this.isQuestionKeysSupported(initialTarget)) return;
    }

    const boundAddress = this.binding?.mode === "terminal"
      ? this.binding.address
      : (initialTarget.kind === "ready" ? initialTarget.address : null);
    const cardCallId = item?.id ?? null;
    const multiStep = picks !== null || !isSingleClickQuestion(item?.question);
    const lockScope = this.sentLockScope(initialTarget, { address: boundAddress, transcriptPath: expectedSession.path });
    const preLock = makePickedSentLock({ ...lockScope, itemKey: cardItemKey, callId: cardCallId, multiStep, nonce: String(++sentLockSeq) });
    let lockWritten = false;
    const keepLock = (timedOut, at = null, error = PICKED_SENT_TIMEOUT_LINE) => {
      if (!lockWritten) return false;
      const entry = sentPickedQuestionCards.get(preLock.key);
      if (entry?.nonce !== preLock.entry.nonce) return false;
      if (at !== null) entry.at = at;
      if (timedOut) { entry.timedOut = true; entry.error = error; }
      try { this.saveChatModeState(boundAddress); } catch { /* ignore */ }
      return true;
    };

    // A different view can send during the transcript or screen read. Check and take the
    // slot synchronously at the first key or helper call, never at a read-only hc call.
    const claimDispatch = () => {
      if (!preLock) return "Cannot identify this question. Answer in the terminal.";
      if (this.sentPickedLockFor(item, lockScope)) return QUESTION_ALREADY_SENT;
      const exited = exitedAddresses(terminals());
      if (exited.has(boundAddress)) return "The terminal exited.";
      pruneExitedQuestionSlots(exited);
      if (sentPickedQuestionCards.size >= QUESTION_SLOT_MAX) return "Too many unconfirmed questions" + (textAnswers ? "" : ". Answer in the terminal.");
      preLock.entry.at = Date.now();
      sentPickedQuestionCards.set(preLock.key, preLock.entry);
      lockWritten = true;
      try { this.saveChatModeState(boundAddress); } catch { /* ignore */ }
      return null;
    };

    const flight = { itemKey: cardItemKey, optionIndex, picks, startedAt: Date.now() };
    this.questionSendInFlight = flight;
    this.questionErrors.delete(cardItemKey);
    cx.notify();

    cx.spawn(async (spawnCx) => {
      try {
        const sendText = async () => {
          let finish;
          let reply = await answerCard({
            target: initialTarget, item, requestId: binding.requestId, answers: textAnswers,
            file: expectedSession, readOffset: () => this.transcriptOffset,
            verifyFile: (t) => readTranscript({ ...t, address: t.bare, verifyOnly: true }),
            checkLive: () => {
              if (this.closed || !this.chatMode || !this.isPickedChatTheme()
                  || this.readError || !this.transcriptAtEof) return "the chat changed";
              const current = this.currentQuestionBindingState(this.resolveCurrentTarget(), cardItemKey);
              return matchQuestionBinding(binding, current, { requireDraft: true }).ok ? null : "the question or draft changed";
            },
            onDispatch: () => {
              const reason = claimDispatch();
              if (!reason && initialTarget.agent === "claude") {
                finish = beginClaudeAnswer(item.question, { session: initialTarget.recordTitle, answers: textAnswers });
              }
              return reason;
            },
          });
          if (finish) {
            const stillBound = () => !this.closed && this.chatMode && this.questionSendInFlight === flight
              && this.resolveCurrentTarget().instanceKey === expectedInstanceKey
              && this.verifiedInstanceKey === expectedInstanceKey && !this.readError && !this.transcriptGuessed
              && this.transcriptPath === expectedSession.path && this.transcriptFileId === expectedSession.fileId
              && this.parser.toolItemsById.get(cardCallId) === item;
            // A layout reload can interrupt the usual poll loop. Check promptly after a receipt.
            if (reply.result === "received" && stillBound() && item.question.state === "pending") {
              await this.pollOnce(this.resolveCurrentTarget(), spawnCx);
            }
            this.wakePoll();
            reply = await finish(reply, stillBound, (ms) => spawnCx.sleep(ms));
          }
          return reply.result === "accepted" ? { sent: true }
            : { sent: false, error: `${reply.result === "refused" ? "Refused" : "Unconfirmed"}: ${reply.reason}. Answer in the terminal.` };
        };
        const outcome = textAnswers ? await sendText() : await deliverQuestionAnswers({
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
                  this.transcriptAtEof = res.eof === true;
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
          hcFn: (args) => {
            if (!lockWritten && args[0] === "keys") {
              const refusal = claimDispatch();
              if (refusal) throw new Error(refusal);
            }
            return runHc(args);
          },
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
        const sentAt = outcome.sent ? Date.now() : 0;
        const refusedBeforeDispatch = Boolean(
          !outcome.sent && !outcome.stoppedMidSequence && (outcome.sentCount ?? 0) === 0
          && (PRE_DISPATCH_REFUSAL_REASONS.has(outcome.reason)
            || outcome.screenCheckFailed === true
            || outcome.scrollRecoveryFailed === true),
        );
        let keptUnknownLock = false;
        if (lockWritten) {
          if (outcome.sent) {
            keepLock(false, sentAt);
          } else if (refusedBeforeDispatch) {
            if (sentPickedQuestionCards.get(preLock.key)?.nonce === preLock.entry.nonce) {
              sentPickedQuestionCards.delete(preLock.key);
              try { this.saveChatModeState(boundAddress); } catch { /* ignore */ }
            }
          } else {
            keptUnknownLock = keepLock(true, null, textAnswers ? outcome.error : undefined);
          }
        }
        if (this.closed || this.questionSendInFlight !== flight) return;
        this.questionSendInFlight = null;
        if (outcome.sent) {
          this.questionErrors.delete(cardItemKey);
          if (textAnswers && initialTarget.agent === "claude") {
            // The result is already in this transcript. Do not start a second wait.
            spawnCx.notify();
            return;
          }
          this.questionAwaiting.set(cardItemKey, { at: sentAt });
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
        if (outcome.stoppedMidSequence || keptUnknownLock) this.questionErrors.delete(cardItemKey);
        this.reconcileQuestionState(nowTarget, Date.now());
        if (!outcome.skipped && !outcome.stoppedMidSequence && !keptUnknownLock && !outcome.unsupportedCore && outcome.error) {
          const latest = newestUnansweredToolCall(this.parser.turns);
          if (latest && latest.itemKey === cardItemKey && latest.question?.state === "pending") {
            this.questionErrors.set(cardItemKey, outcome.error);
          }
        }
        spawnCx.notify();
      } catch (err) {
        const locked = keepLock(true);
        if (this.closed || this.questionSendInFlight !== flight) return;
        this.questionSendInFlight = null;
        if (locked) {
          this.questionErrors.delete(cardItemKey);
        } else {
          const msg = String(err?.message ?? err ?? "").split(/\r?\n/)[0].trim() || "Could not send answer.";
          this.questionErrors.set(cardItemKey, msg);
        }
        spawnCx.notify();
      }
    });
  }

  refreshFooterQuota(target, cx) {
    if (!this.chatMode || this.isCheck || this.closed || this.quotaBusy) return;
    const machine = target?.machine ?? null;
    const moved = machine !== this.quotaMachine;
    this.quotaBusy = true;
    this.quotaMachine = machine;
    cx.spawn(async (spawnCx) => {
      try {
        const [footer, files] = await Promise.all([
          readFooterSettings({ machine }),
          readQuotaFiles({ machine }),
        ]);
        if (this.closed || this.quotaMachine !== machine) return;
        if (footer) {
          this.footerSettings = footer.settings;
          this.claudePollSeconds = footer.claudePollSeconds;
        } else if (moved) {
          // The last settings are of another machine.
          this.footerSettings = { ...DEFAULT_OPS_FOOTER_SETTINGS };
          this.claudePollSeconds = null;
        }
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
    const key = gitTargetKey(target);
    if (!cwd) {
      if (this.gitKey !== key || this.gitInfoKey !== key || this.gitInfo?.isRepo) {
        this.gitKey = key;
        this.gitInfoKey = key;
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
        const keyChanged = this.gitInfoKey !== key;
        this.gitInfoKey = key;
        if (prev !== next || keyChanged) {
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

  toggleQuestion(itemKey, cx) {
    if (this.openQuestions.has(itemKey)) this.openQuestions.delete(itemKey);
    else this.openQuestions.add(itemKey);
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

  toggleCall(itemKey, cx, { runningHasOutput = false } = {}) {
    if (runningHasOutput) {
      if (this.closedRunningTools.has(itemKey)) this.closedRunningTools.delete(itemKey);
      else this.closedRunningTools.add(itemKey);
    } else if (this.openCalls.has(itemKey)) {
      this.openCalls.delete(itemKey);
    } else {
      this.openCalls.add(itemKey);
    }
    if (this.chatMode) this.saveChatModeState();
    cx.notify();
  }

  jumpToPendingQuestion(cx, capturedTarget = null) {
    if (this.isCheck || this.closed || !this.chatMode || !capturedTarget) return;
    const liveTarget = this.resolveCurrentTarget();
    const boundAddress = this.binding?.mode === "terminal"
      ? this.binding.address
      : (liveTarget?.kind === "ready" ? liveTarget.address : null);
    const liveQuestions = liveDisplayPendingQuestions({
      turns: this.parser.turns,
      target: liveTarget,
      boundAddress,
      expectedInstanceKey: this.activeInstanceKey,
    });
    const ok = matchPillJumpTarget(capturedTarget, {
      instanceKey: this.activeInstanceKey,
      targetInstanceKey: liveTarget?.kind === "ready" ? (liveTarget.instanceKey ?? null) : null,
      transcriptPath: this.transcriptPath,
      transcriptFileId: this.transcriptFileId,
      liveQuestions,
    });
    if (!ok) {
      this.pendingQuestionTarget = null;
      return;
    }
    const meta = this.getFoldedMeta(this.parser.turns);
    const isLatest = capturedTarget.turnId === meta.latestTurnId;
    let foldChanged = false;
    if (isLatest) {
      if (this.collapsedLatest) {
        this.collapsedLatest = false;
        foldChanged = true;
      }
    } else if (!this.openTurns.has(capturedTarget.turnId)) {
      this.preservedTurns?.delete(capturedTarget.turnId);
      this.openTurns.add(capturedTarget.turnId);
      foldChanged = true;
    }
    if (foldChanged) {
      this.foldVersion += 1;
      if (this.chatMode) {
        this.saveChatModeState();
        this.syncChatModeMeta(this.displayedTarget);
      }
    }
    this.pinnedToBottom = false;
    this.pendingScrollBottom = false;
    this.pendingScrollRowKey = null;
    this.pendingQuestionTarget = capturedTarget;
    this.programmaticScrollUntilMs = Date.now() + 250;
    if (this.isPickedChatTheme()) this.focusPane();
    cx.notify();
  }

  toggleNote(turnId, cx) {
    if (this.openNotes.has(turnId)) this.openNotes.delete(turnId);
    else this.openNotes.add(turnId);
    cx.notify();
  }

  toggleTurn(turnId, isLatest, cx) {
    let opening = false;
    if (isLatest) {
      this.collapsedLatest = !this.collapsedLatest;
      opening = !this.collapsedLatest;
    } else if (this.openTurns.has(turnId)) {
      this.openTurns.delete(turnId);
      this.preservedTurns?.delete(turnId);
      opening = false;
    } else {
      this.preservedTurns?.delete(turnId);
      this.openTurns.add(turnId);
      opening = true;
    }
    this.foldVersion += 1;
    if (this.chatMode && !this.pinnedToBottom && this.isPickedChatTheme()) {
      if (!this.windowAnchor && this.lastVisibleTopRow) {
        this.windowAnchor = { ...this.lastVisibleTopRow };
      }
      if (!isLatest && this.windowAnchor && this.windowAnchor.turnId === turnId) {
        const nextId = opening ? `older-head:${turnId}` : `folded:${turnId}`;
        this.windowAnchor = { id: nextId, turnId, index: this.windowAnchor.index };
        this.pendingScrollRowKey = nextId;
        this.programmaticScrollUntilMs = Date.now() + 250;
      } else if (isLatest && this.windowAnchor && this.windowAnchor.turnId === turnId) {
        this.windowAnchor = { id: opening ? null : `folded:${turnId}`, turnId, index: this.windowAnchor.index };
      }
    }
    if (this.chatMode) {
      this.saveChatModeState();
      this.syncChatModeMeta(this.displayedTarget);
    }
    cx.notify();
  }

  foldAllOlder(cx) {
    this.openTurns.clear();
    this.preservedTurns?.clear();
    this.foldVersion += 1;
    if (this.chatMode && !this.pinnedToBottom && this.isPickedChatTheme() && this.windowAnchor) {
      const tid = this.windowAnchor.turnId;
      if (tid !== null && tid !== undefined) {
        this.windowAnchor = { id: `folded:${tid}`, turnId: tid, index: this.windowAnchor.index };
      }
    }
    if (this.chatMode) {
      this.saveChatModeState();
      this.syncChatModeMeta(this.displayedTarget);
    }
    cx.notify();
  }

  rowAnchorOf(row, index, offset = 0) {
    if (!row) return null;
    const turnId = row.turn?.id ?? row.entry?.turn?.id ?? null;
    return { id: row.id ?? null, turnId, index, offset };
  }

  preserveTurnIfInViewport(turnId) {
    if (
      !this.pinnedToBottom
      && !this.collapsedLatest
      && turnId !== null
      && turnId !== undefined
      && isTurnInViewport(turnId, {
        anchor: this.windowAnchor,
        visibleRows: this.lastVisibleRows,
        contentBounds: this.pickedContentBounds,
        viewportBounds: this.pickedViewportBounds,
      })
      && !this.openTurns.has(turnId)
      && !this.preservedTurns?.has(turnId)
    ) {
      this.preservedTurns.add(turnId);
      this.foldVersion += 1;
      return true;
    }
    return false;
  }

  setPickedPinned(pinned, cx) {
    const next = Boolean(pinned);
    if (next === this.pinnedToBottom) return;
    this.pinnedToBottom = next;
    if (next) {
      this.scrollUpDistance = 0;
      this.windowAnchor = null;
      this.windowSize = DEFAULT_VISIBLE_ROWS;
      if (this.preservedTurns?.size > 0) {
        this.preservedTurns.clear();
        this.foldVersion += 1;
      }
    } else {
      if (!this.windowAnchor) {
        this.windowAnchor = pickViewportAnchor(
          this.lastVisibleRows,
          this.lastWindowRange.start,
          this.pickedContentBounds,
          this.pickedViewportBounds,
          { fallbackBottom: true },
        ) ?? (this.lastVisibleTopRow ? { ...this.lastVisibleTopRow } : null);
      }
      this.pendingScrollBottom = false;
    }
    cx?.notify();
  }

  recordPickedContentBounds(bounds) {
    if (bounds && typeof bounds.y === "number" && typeof bounds.height === "number") {
      this.pickedContentBounds = bounds;
    }
  }

  recordPickedViewportBounds(bounds) {
    if (bounds && typeof bounds.y === "number" && typeof bounds.height === "number") {
      this.pickedViewportBounds = bounds;
    }
  }

  computePickedDistFromBottom(contentBounds, viewportBounds) {
    if (!contentBounds || !viewportBounds) return null;
    const maxScroll = Math.max(0, contentBounds.height - viewportBounds.height);
    if (maxScroll <= 1) return { distFromBottom: 0, maxScroll: 0 };
    const contentBottom = contentBounds.y + contentBounds.height;
    const viewportBottom = viewportBounds.y + viewportBounds.height;
    const distFromBottom = Math.max(0, Math.min(maxScroll, contentBottom - viewportBottom));
    return { distFromBottom, maxScroll };
  }

  handlePickedWheel(event, cx) {
    const dy = event?.delta?.y ?? 0;
    if (dy === 0) return;
    const canRepin = this.lastWindowRange.hiddenAfter === 0;
    const geom = this.computePickedDistFromBottom(this.pickedContentBounds, this.pickedViewportBounds);
    if (geom) {
      if (geom.maxScroll <= 1) {
        if (canRepin) this.setPickedPinned(true, cx);
        return;
      }
      const projected = Math.max(0, Math.min(geom.maxScroll, geom.distFromBottom + dy));
      if (projected > 16) {
        const projectedScrollTop = Math.max(0, geom.maxScroll - projected);
        const vpAnchor = pickViewportAnchor(
          this.lastVisibleRows,
          this.lastWindowRange.start,
          this.pickedContentBounds,
          this.pickedViewportBounds,
          { scrollTop: projectedScrollTop },
        );
        if (vpAnchor) this.windowAnchor = vpAnchor;
        this.setPickedPinned(false, cx);
      } else if (canRepin) {
        this.setPickedPinned(true, cx);
      }
      return;
    }
    if (dy > 0) {
      this.setPickedPinned(false, cx);
    } else if (dy < 0 && canRepin) {
      this.setPickedPinned(true, cx);
    }
  }

  syncPickedFollowFromBounds(cx, { force = false } = {}) {
    const cb = this.pickedContentBounds;
    const vb = this.pickedViewportBounds;
    if (!cb || !vb) return;
    if (!force && Date.now() < this.programmaticScrollUntilMs) {
      this.lastObservedContentY = cb.y;
      this.lastObservedContentH = cb.height;
      return;
    }
    const moved = this.lastObservedContentY === null
      || Math.abs(cb.y - this.lastObservedContentY) >= 1
      || (this.lastObservedContentH !== null && Math.abs(cb.height - this.lastObservedContentH) >= 1);
    this.lastObservedContentY = cb.y;
    this.lastObservedContentH = cb.height;
    if (!moved && !force) return;
    const geom = this.computePickedDistFromBottom(cb, vb);
    if (!geom) return;
    const canRepin = this.lastWindowRange.hiddenAfter === 0;
    if (geom.maxScroll <= 1) {
      if (canRepin) this.setPickedPinned(true, cx);
    } else if (geom.distFromBottom > 16) {
      const vpAnchor = pickViewportAnchor(
        this.lastVisibleRows,
        this.lastWindowRange.start,
        cb,
        vb,
      );
      if (vpAnchor) this.windowAnchor = vpAnchor;
      this.setPickedPinned(false, cx);
    } else if (canRepin) {
      this.setPickedPinned(true, cx);
    }
  }

  handlePickedViewportMouseUp(event, cx) {
    this.recordPickedViewportBounds(event?.bounds);
    this.syncPickedFollowFromBounds(cx, { force: true });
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

  // The width of the thread, and (image input only) the pinned bottom when the image tray's rows
  // changed the thread's height.
  handleThreadViewportSize(size, target, cx) {
    const nextW = size?.width ?? 0;
    const nextH = size?.height ?? 0;
    const widthChanged = nextW > 0 && Math.abs(nextW - this.paneWidth) >= 2;
    const heightChanged = nextH > 0 && this.threadViewportHeight > 0 && Math.abs(nextH - this.threadViewportHeight) >= 2;
    if (nextH > 0) this.threadViewportHeight = nextH;
    if (widthChanged) this.paneWidth = nextW;
    const trayKey = this.imageTrayShown() ? this.imageTrayKey() : null;
    const trayChanged = trayKey !== null && trayKey !== this.viewportTrayKey;
    this.viewportTrayKey = trayKey;
    if (heightChanged && trayChanged && this.pinnedToBottom) {
      this.scrollToBottom(target, this.viewMode(), { toEnd: true });
      cx.notify();
      return;
    }
    if (widthChanged) cx.notify();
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
    const c = chatTokens(t);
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
          .when(i > 0, (el) => el.border_l(1).border_color(c.hasChat ? c.bandLine : t.border))
          .when(active, (el) => el.bg(c.hasChat ? c.bandOn : (t.raised ?? t.surface)).font_medium().text_color(c.hasChat ? c.strong : t.foreground))
          .when(!active, (el) => el.text_color(c.hasChat ? c.bandMuted : t.muted).cursor_pointer()
            .hover((s) => s.bg(c.hasChat ? c.bandSoft : (t.hover ?? t.raised)).text_color(c.hasChat ? c.bandForeground : t.foreground)));
      }
      return chip.px(8).rounded_full().text_size(11).font_semibold()
        .when(active, (el) => el.bg(c.hasChat ? c.bandOn : (t.raised ?? t.surface)).text_color(c.hasChat ? c.strong : t.foreground))
        .when(!active, (el) => el.text_color(c.hasChat ? c.bandMuted : t.muted).cursor_pointer()
          .hover((s) => s.bg(c.hasChat ? c.bandSoft : (t.hover ?? t.raised)).text_color(c.hasChat ? c.bandForeground : t.foreground)));
    });
    if (m.hairline) {
      return h_flex().id("chat-view-switch").h(m.controlHeight).flex_none().items_center().overflow_hidden()
        .rounded(m.controlRadius).border_1().border_color(c.hasChat ? c.bandLine : t.border).bg(c.hasChat ? c.bandSoft : (t.canvas ?? t.background))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .children(items);
    }
    return h_flex().id("chat-view-switch").h(24).flex_none().items_center().gap(1).p(2)
      .rounded_full().border_1().border_color(c.hasChat ? c.bandLine : t.border).bg(c.hasChat ? c.bandSoft : (t.canvas ?? t.background))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .children(items);
  }

  renderTerminalButton(t, id, address, { emphasis = false, inBand = false } = {}) {
    const c = chatTokens(t);
    const borderColor = c.hasChat
      ? (emphasis ? c.liveLine : (inBand ? c.bandLine : c.borderStrong))
      : (emphasis ? t.blocked : t.border);
    const bgColor = c.hasChat
      ? (emphasis ? c.live : (inBand ? c.bandSoft : c.surface))
      : (emphasis ? t.background : (t.surface ?? t.raised));
    const fgColor = c.hasChat
      ? (emphasis ? c.liveInk : (inBand ? c.bandForeground : c.accentForeground))
      : t.foreground;
    const hoverBg = emphasis ? c.liveHover : (inBand ? c.bandOn : c.accent);
    const hoverFg = emphasis ? c.liveInk : (inBand ? c.strong : c.accentForeground);
    return h_flex().id(id).flex_none().h(24).px(11).items_center().justify_center()
      .rounded_full().border_1()
      .border_color(borderColor)
      .bg(bgColor)
      .text_size(11.5).font_semibold().text_color(fgColor)
      .cursor_pointer().hover(c.hasChat
        ? (s) => s.bg(hoverBg).text_color(hoverFg)
        : (s) => s.bg(t.hover ?? t.raised))
      .tooltip("Show the bound terminal")
      .on_click(() => this.openTerminal(address))
      .child("Terminal");
  }

  renderHeader(t, target, turns, nowMs, { statusOverride = null, m = chatLook(), viewMode = this.viewMode() } = {}) {
    const c = chatTokens(t);
    const status = statusOverride ?? STATUS_LABEL[target.status] ?? target.status ?? "idle";
    const chipColor = statusColor(t, status);
    const bandChip = c.hasChat ? bandStatusChip(c, status) : null;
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
      .border_b(1).border_color(c.hasChat ? c.bandLine : t.border)
      .bg(c.hasChat ? c.band : (t.chrome ?? t.surface ?? t.background))
      .child(
        h_flex().flex_1().min_w(0).gap(8).items_center()
          .child(renderAgentIcon(t, target.program, 16, c.hasChat ? bandChip.dot : chipColor, c.hasChat ? c.bandForeground : null))
          .child(div().flex_none().text_size(13.5).font_semibold().text_color(c.hasChat ? c.bandForeground : t.foreground).child(title))
          .when(Boolean(subtitle), (el) => el.child(
            div().min_w(0).max_w(260).px(9).py(2).rounded_full()
              .border_1().border_color(c.hasChat ? c.bandLine : t.border)
              .bg(c.hasChat ? c.bandSoft : (t.surface ?? t.raised))
              .truncate().text_size(11.5).text_color(c.hasChat ? c.bandMuted : t.muted).child(subtitle),
          )),
      )
      .child(
        h_flex().flex_none().gap(8).items_center()
          .child(this.renderViewSwitch(t, m, viewMode))
          .child(
            h_flex().flex_none().h(24).px(10).gap(6).items_center().rounded_full()
              .bg(c.hasChat ? bandChip.bg : (t.raised ?? t.surface))
              .border_1().border_color(c.hasChat ? bandChip.border : t.border)
              .when(status === "working" || status === "starting", (el) => el.child(
                svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(c.hasChat ? bandChip.fg : chipColor).spin(900),
              ))
              .when(status === "blocked" || status === "done", (el) => el.child(
                div().w(6).h(6).flex_none().rounded_full().bg(c.hasChat ? bandChip.dot : chipColor),
              ))
              .child(div().text_size(11.5).font_semibold().text_color(c.hasChat ? bandChip.fg : chipColor).child(status)),
          )
          .when(Boolean(elapsedText), (el) => el.child(
            div().flex_none().text_size(12).text_color(c.hasChat ? c.bandMuted : t.muted).child(elapsedText),
          ))
          .when(Boolean(target.address), (el) => el.child(
            this.renderTerminalButton(t, "chat-header-terminal", target.address, { inBand: true }),
          )),
      );
  }

  emptyThreadState(target, isCurrentTarget, nowMs) {
    const agentLabel = target.agentName ?? target.name;
    const err = isCurrentTarget ? this.readError : null;
    if (err) {
      return { title: "Could not read transcript", detail: err, isError: true, starting: false };
    }
    if (isCurrentTarget && this.isPiRecordNoFileYet(target)) {
      const lockPhase = this.piFirstSendLockPhase(target);
      if (lockPhase === "sending") {
        return {
          title: `Sending to ${agentLabel}…`,
          detail: "Checking the session and sending your first message.",
          isError: false,
          starting: true,
        };
      }
      if (lockPhase === "sent") {
        return {
          title: `Starting ${agentLabel}…`,
          detail: "First message sent. Waiting for the session file.",
          isError: false,
          starting: true,
        };
      }
      if (lockPhase === "unconfirmed") {
        return {
          title: "First message not confirmed",
          detail: "Delivery was not confirmed. Check Terminal before sending again.",
          isError: true,
          starting: false,
        };
      }
      if (this.canSend(target)) {
        return {
          title: `${agentLabel} is ready`,
          detail: `Your first message starts the ${agentLabel} session.`,
          isError: false,
          starting: false,
        };
      }
      if (!this.isStartingTarget(target, isCurrentTarget, nowMs)) {
        return {
          title: "No session file yet",
          detail: `Your first message starts the ${agentLabel} session once ${agentLabel} is ready.`,
          isError: false,
          starting: false,
        };
      }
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
    const c = chatTokens(t);
    const errColor = c.hasChat ? c.destructive : t.blocked;
    return v_flex().id("chat-thread-empty").flex_1().min_h(0).w_full().overflow_y_scrollbar()
      .items_center().justify_center().px(24).py(12)
      .child(
        v_flex().flex_none().w_full().max_w(380).items_center().gap(10).p(20)
          .rounded(16).border_1().border_color(c.hasChat ? c.borderStrong : t.border)
          .bg(c.hasChat ? c.surface : (t.surface ?? t.raised))
          .child(
            h_flex().w(36).h(36).items_center().justify_center().rounded_full()
              .border_1().border_color(c.hasChat ? c.border : t.border)
              .bg(c.hasChat ? c.secondary : (t.raised ?? t.background))
              .child(
                starting
                  ? svg("mods/workspace-chrome/spinner.svg").size(16).flex_none().text_color(c.hasChat ? c.liveLine : (t.working ?? t.accent)).spin(900)
                  : renderAgentIcon(t, target.program, 18, isError ? errColor : (c.hasChat ? c.select : (t.accent ?? t.foreground)), c.hasChat ? c.strong : null),
              ),
          )
          .child(
            div().text_size(14).font_semibold().text_center()
              .text_color(isError ? errColor : (c.hasChat ? c.strong : t.foreground))
              .child(title),
          )
          .child(
            div().w_full().min_w(0).whitespace_normal().text_center()
              .text_size(12.5).line_height("18px")
              .text_color(isError ? errColor : (c.hasChat ? c.mutedForeground : t.muted))
              .child(detail),
          )
          .when(Boolean(actions), (el) => el.child(actions)),
      );
  }

  // A draft from the menu: no terminal yet. The first Send starts the agent with the message.
  renderDraft(t, nowMs) {
    const c = chatTokens(t);
    this.seenImageVersion = this.imageViewVersion(null);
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
    const showPickers = Boolean(this.draft.id) && !claim && (state === "draft" || state === "launching");
    const draftControls = showPickers
      ? renderDraftPickers(t, {
        kind: this.draftKind,
        run: this.draftRun,
        piProfile: this.draftPiProfile,
        selected: { model: this.draftModel, secondary: this.draftSecondary },
        openPicker: this.draftOpenPicker,
        disabled: this.draft.busy || this.imageSending,
        onOpenChange: (pickerId, open, cx) => {
          if (open) {
            this.draftOpenPicker = pickerId;
          } else if (this.draftOpenPicker === pickerId) {
            this.draftOpenPicker = null;
          }
          cx.notify();
        },
        onSelect: (pickerId, value, cx) => {
          if (pickerId === "model") this.draftModel = value;
          else this.draftSecondary = value;
          this.draftOpenPicker = null;
          cx.notify();
        },
      })
      : null;
    return v_flex().id("chat-pane").size_full().min_h(0).overflow_hidden()
      .bg(c.hasChat ? c.background : t.background).text_color(c.hasChat ? c.foreground : t.foreground).text_size(13.5)
      .on_size_change((size, cx) => {
        if (Math.abs((size?.width ?? 0) - this.paneWidth) >= 2) {
          this.paneWidth = size.width;
          cx.notify();
        }
      })
      .child(this.renderHeader(t, shown, [], nowMs, { statusOverride: status }))
      .child(this.renderEmptyCard(t, shown, card))
      .child(this.renderComposer(t, shown, null, false, nowMs, { draftControls }));
  }

  // A menu chat before the reader verified its session (startup.js decides the phase).
  renderStartup(t, target, phase, nowMs) {
    const c = chatTokens(t);
    const agentName = target.agentName ?? this.propAgentName ?? "The agent";
    const shown = { ...target, agentName };
    const text = startupText(phase, { agentName, folder: target.fgCwd ?? target.cwd ?? null });
    const actions = renderStartupActions(t, phase, { onTerminal: () => this.openTerminal(target.address) });
    // A start that could not be verified shows the live status of the terminal.
    const status = phase === "starting" ? "starting" : phase === "failed" ? "stopped" : phase === "unverified" ? null : "blocked";
    return v_flex().id("chat-pane").size_full().min_h(0).overflow_hidden()
      .bg(c.hasChat ? c.background : t.background).text_color(c.hasChat ? c.foreground : t.foreground).text_size(13.5)
      .child(this.renderHeader(t, shown, [], nowMs, { statusOverride: status }))
      .child(this.renderEmptyCard(t, shown, { ...text, starting: phase === "starting", isError: phase === "failed", actions }))
      .when(target.kind === "ready", (el) => el.child(this.renderComposer(t, shown, null, false, nowMs)));
  }

  renderThread(t, mono, m, target, turns, isCurrentTarget, nowMs) {
    const c = chatTokens(t);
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
              .rounded(m.controlRadius).border_1().border_color(c.hasChat ? c.borderStrong : t.border)
              .bg(c.hasChat ? c.surface : (t.surface ?? t.raised))
              .text_size(m.metaSize).text_color(c.hasChat ? c.accentForeground : t.muted).cursor_pointer()
              .hover((s) => s.bg(c.hasChat ? c.accent : (t.hover ?? t.raised)).text_color(c.hasChat ? c.strong : t.foreground))
              .on_click((_e, cx) => {
                this.visibleBlocks += THREAD_BLOCK_PAGE;
                cx.notify();
              })
              .child(selection.hiddenBlocks > 0 ? `Show earlier (${selection.hiddenBlocks} more)` : "Show earlier"),
          ),
      );
    }

    const onToggleTool = (itemKey, cx) => this.toggleTool(itemKey, cx);
    const colW = this.readingColWidth();
    const sent = this.sentIdentity(target?.address);
    const resolveImage = this.threadImageResolver(target?.address);
    const renderImages = (images, rowId) => renderThreadImages(t, m, images, rowId, colW, { align: "start" });
    for (let i = 0; i < selection.blocks.length; i += 1) {
      const el = renderThreadDescriptor(t, mono, m, selection.blocks[i], {
        nowMs,
        workingSince: this.workingSince,
        expandedTools: this.expandedTools,
        onToggleTool,
        generation: this.parser.generation,
        sent,
        resolveImage,
        renderImages,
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
    const c = chatTokens(t);
    const isWorking = target.kind === "ready" && target.status === "working";
    const allowEmptyPending = turns.length === 0 && this.hasPendingWorkingBlock(target, turns);
    if (turns.length === 0 && !allowEmptyPending) {
      return this.renderEmptyCard(t, target, this.emptyThreadState(target, isCurrentTarget, nowMs));
    }

    const allEntries = buildBoxEntries(turns, {
      sent: this.sentIdentity(target?.address),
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
              .rounded(m.controlRadius).border_1().border_color(c.hasChat ? c.borderStrong : t.border)
              .bg(c.hasChat ? c.surface : (t.surface ?? t.raised))
              .text_size(m.metaSize).text_color(c.hasChat ? c.accentForeground : t.muted).cursor_pointer()
              .hover((s) => s.bg(c.hasChat ? c.accent : (t.hover ?? t.raised)).text_color(c.hasChat ? c.strong : t.foreground))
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
      resolveImage: this.threadImageResolver(target?.address),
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

  renderComposer(t, target, model, isCurrentTarget, nowMs, { draftControls = null } = {}) {
    const c = chatTokens(t);
    if (this.claudeRecordMissing(target)) {
      const card = noClaudeRecord(this.binding?.mode === "pane");
      return h_flex().id("chat-composer-wrap").flex_none().w_full().justify_center().px(18).pb(14).pt(8)
        .child(
          v_flex().id("chat-no-record").w_full().max_w(COLUMN_MAX_W).min_w(0).px(14).py(12).gap(4)
            .rounded(16).border_1().border_color(c.hasChat ? c.borderStrong : t.border)
            .bg(c.hasChat ? c.surface : (t.surface ?? t.raised))
            .child(div().text_size(12.5).font_semibold().text_color(c.hasChat ? c.strong : t.foreground).child(card.title))
            .child(
              div().w_full().min_w(0).whitespace_normal().text_size(12).line_height("17px")
                .text_color(c.hasChat ? c.mutedForeground : t.muted)
                .child(card.detail),
            ),
        );
    }
    const canSend = this.canSend(target);
    const disabledReason = canSend ? null : this.sendDisabledReason(target, isCurrentTarget, nowMs);
    const m = chatLook();
    const imageInput = this.imageTrayShown();
    const composerImages = imageInput ? this.composerImagesShown() : [];
    const hasImages = imageInput && composerImages.length > 0;
    const sending = this.sending || this.imageSending || this.draft?.state === "launching";
    const sendReady = canSend && !this.imageBusy && !this.imageSending;
    const paneWidth = this.logicalPaneWidth();
    const wrapPadX = imageInput && paneWidth > 0 && paneWidth < 460 ? 10 : 18;
    const imagesTray = hasImages
      ? renderComposerImages(t, m, composerImages, {
        busy: sending || this.imageBusy,
        onRemoveImage: (idx, cx) => this.handleRemoveImage(idx, cx),
        paneWidth,
        wrapPadX,
      })
      : null;
    const refusalRow = (imageInput || Boolean(this.draft)) ? renderImageRefusal(t, m, this.imageRefusal) : null;
    const metaParts = [];
    if (model) metaParts.push(model);
    if (target.address) metaParts.push(target.address);
    const meta = metaParts.join(" · ");
    const mac = !this.isCheck && herdrWindow()?.platform === "macos";
    const sendHint = composerSendHint();
    const sendTip = composerSendTooltip(mac);

    return h_flex().id("chat-composer-wrap").flex_none().w_full().justify_center().px(wrapPadX).pb(14).pt(8)
      .child(
        v_flex().w_full().max_w(COLUMN_MAX_W).min_w(0).gap(7)
          .when(target.status === "blocked", (el) => el.child(
            h_flex().id("chat-blocked-notice").w_full().min_w(0).px(12).py(8).gap(10).items_center()
              .rounded(12).border_1().border_color(c.hasChat ? c.liveLine : t.blocked)
              .bg(c.hasChat ? c.warnSoft : (t.raised ?? t.surface))
              .child(div().w(7).h(7).flex_none().rounded_full().bg(c.hasChat ? c.live : t.blocked))
              .child(
                div().flex_1().min_w(0).whitespace_normal().text_size(12.5).text_color(c.hasChat ? c.warnInk : t.blocked)
                  .child("The agent asks a question in its terminal."),
              )
              .when(Boolean(target.address), (el2) => el2.child(
                this.renderTerminalButton(t, "chat-blocked-terminal", target.address, { emphasis: true }),
              )),
          ))
          .when(Boolean(disabledReason), (el) => el.child(
            div().id("chat-send-disabled").px(4).text_size(12).text_color(c.hasChat ? c.mutedForeground : t.muted).truncate().child(disabledReason),
          ))
          .when(Boolean(this.sendError), (el) => el.child(
            v_flex().id("chat-send-error").px(4).gap(2)
              .child(div().text_size(12).text_color(c.hasChat ? c.destructive : t.blocked).truncate().child(this.sendError))
              .when(Boolean(this.sendErrorDetail) && this.sendErrorDetail !== this.sendError, (el2) => el2.child(
                div().id("chat-send-error-detail").text_size(11.5).text_color(c.hasChat ? c.faint : t.dim).truncate().child(this.sendErrorDetail),
              )),
          ))
          .when(Boolean(draftControls), (el) => el.child(draftControls))
          .child(
            v_flex().id("chat-composer-box").w_full().min_w(0).overflow_hidden()
              .rounded(16).border_1().border_color(c.hasChat ? c.input : (t.input ?? t.border))
              .bg(c.hasChat ? c.surface : (t.surface ?? t.background))
              .when(Boolean(imagesTray), (el) => el.child(imagesTray))
              .child(
                h_flex().w_full().min_w(0).px(14).py(10).gap(10).items_end()
                  .when(imageInput, (el) => el.child(
                    renderImagePickButton(t, m, {
                      size: 32,
                      iconSize: 16,
                      imageBusy: this.imageBusy,
                      onPickImage: sending ? null : (cx) => this.handlePickImages(cx),
                      mac,
                    }),
                  ))
                  .child(
                    // While a draft starts its agent the text shows, but cannot change (startup.js).
                    this.draft?.state === "launching"
                      ? div().id("chat-draft-sent").flex_1().min_w(0).whitespace_normal().text_size(13.5).text_color(c.hasChat ? c.mutedForeground : t.muted)
                        .child(this.draftSentText ?? "")
                      : div().flex_1().min_w(0)
                        .key_context(COMPOSER_KEY_CONTEXT)
                        .on_action(COMPOSER_SUBMIT_ACTION, (_event, cx) => {
                          cx?.stop_propagation?.();
                          handleComposerSubmit({
                            canSend: () => this.canSend(),
                            text: safeComposerText(this.composer),
                            hasImages,
                            onSend: (sendCx) => this.handleSend(sendCx),
                            cx,
                          });
                        })
                        .on_key_down((event, cx) => {
                          handleComposerKeyDown(event, cx, {
                            canSend: () => this.canSend(),
                            getText: () => safeComposerText(this.composer),
                            hasImages,
                            onSend: (sendCx) => this.handleSend(sendCx),
                          });
                        })
                        .child(Textarea.new(this.composer).w_full().text_size(13.5).text_color(c.hasChat ? c.foreground : t.foreground)),
                  )
                  .child(
                    h_flex().id("chat-send-btn").flex_none().h(32).px(16).items_center().justify_center()
                      .rounded_full()
                      .bg(c.hasChat ? (sendReady ? c.primary : c.secondary) : (t.solid ?? t.accent))
                      .text_color(c.hasChat ? (sendReady ? c.primaryForeground : c.mutedForeground) : (t.solid_foreground ?? t.accent_foreground))
                      .text_size(12.5).font_semibold()
                      .when(!sendReady, (el) => el.when(!c.hasChat, (x) => x.opacity(0.45)).tooltip(disabledReason || (sending ? "Sending…" : "Send is off")))
                      .when(sendReady, (el) => el.cursor_pointer()
                        .hover((s) => (c.hasChat ? s.bg(c.primaryHover) : s.opacity(0.85)))
                        .tooltip(sendTip)
                        .on_click((_e, cx) => this.handleSend(cx)))
                      .child(sending ? "Sending…" : "Send"),
                  ),
              )
              .when(Boolean(refusalRow), (el) => el.child(refusalRow)),
          )
          .child(
            h_flex().w_full().min_w(0).px(6).gap(10).justify_between().items_center()
              .child(div().min_w(0).truncate().text_size(11.5).text_color(c.hasChat ? c.faint : t.dim).child(meta))
              .child(div().flex_none().text_size(11).text_color(c.hasChat ? c.faint : t.dim).child(sendHint)),
          ),
      );
  }

  renderFoldedHistoryThread(t, mono, fm, target, turns, entries, pendingItems, isCurrentTarget, nowMs, colors = null, questionCtx = null) {
    const c = chatTokens(t);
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
              .rounded(fm.controlRadius).border_1().border_color(c.hasChat ? c.borderStrong : t.border)
              .bg(c.hasChat ? c.surface : (t.surface ?? t.raised))
              .text_size(fm.metaSize).text_color(c.hasChat ? c.accentForeground : t.muted).cursor_pointer()
              .hover((s) => s.bg(c.hasChat ? c.accent : (t.hover ?? t.raised)).text_color(c.hasChat ? c.strong : t.foreground))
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
          .child(div().text_size(fm.labelSize).text_color(c.hasChat ? c.faint : t.dim).child("Earlier turns"))
          .child(
            h_flex().id("fh-fold-older").h(22).px(8).items_center().justify_center()
              .rounded(fm.chipRadius).border_1().border_color(c.hasChat ? c.borderStrong : t.border)
              .bg(c.hasChat ? c.surface : (t.surface ?? t.chrome))
              .text_size(fm.labelSize).text_color(c.hasChat ? c.accentForeground : t.muted).cursor_pointer()
              .hover((s) => s.bg(c.hasChat ? c.accent : t.hover).text_color(c.hasChat ? c.strong : t.foreground))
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
          resolveImage: this.threadImageResolver(target?.address),
          sent: this.sentIdentity(target?.address),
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
          sent: this.sentIdentity(target?.address),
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

    const pendingResolveImage = this.threadImageResolver(target?.address);
    for (const qItem of pendingItems) {
      children.push(wrapBlock(
        div().w_full().min_w(0).pt(fm.hairline ? 8 : 10)
          .child(renderQueuedMessageRow(t, mono, fm, qItem, {
            colWidth: colW,
            colors,
            hoveredId: this.hoveredMessageId,
            copiedId: this.copiedCodeId,
            resolveImage: pendingResolveImage,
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

  renderPickedChatThread(t, mono, fm, target, turns, foldedMeta, pendingItems, isCurrentTarget, nowMs, questionCtx = null) {
    const c = chatTokens(t);
    const isWorking = target.kind === "ready" && target.status === "working";
    const isBlocked = target.kind === "ready" && (target.status === "blocked" || target.reportedState === "blocked");
    const reduceMotion = !this.isCheck && Boolean(settings?.()?.reduce_motion);
    const entries = foldedMeta.entries;
    const latestTurnId = foldedMeta.latestTurnId;
    if (
      this.lastPickedLatestTurnId !== null
      && latestTurnId !== null
      && latestTurnId !== this.lastPickedLatestTurnId
    ) {
      this.preserveTurnIfInViewport(this.lastPickedLatestTurnId);
    }
    if (latestTurnId !== null) this.lastPickedLatestTurnId = latestTurnId;
    const latestExpanded = latestTurnId !== null && isTurnExpanded(latestTurnId, {
      isLatest: true,
      openTurns: this.openTurns,
      collapsedLatest: this.collapsedLatest,
    });
    const showPendingWorking = isWorking && (foldedMeta.turnCount === 0 ? Boolean(this.transcriptPath) : !latestExpanded);
    if (entries.length === 0 && !showPendingWorking && pendingItems.length === 0) {
      this.lastPickedChildCount = 0;
      this.lastPickedRowCount = 0;
      this.lastVisibleRows = [];
      this.lastVisibleTopRow = null;
      this.lastVisibleBottomRow = null;
      this.lastWindowRange = { start: 0, end: 0, hiddenBefore: 0, hiddenAfter: 0 };
      return this.renderEmptyCard(t, target, this.emptyThreadState(target, isCurrentTarget, nowMs));
    }

    const projection = this.getPickedThreadProjection(turns, foldedMeta, pendingItems, {
      isWorking,
      isBlocked,
      showPendingWorking,
      address: target?.address ?? null,
    });
    const allRows = projection.rows;
    const openOlderCount = projection.openOlderCount;

    let targetRowId = null;
    let revealIndex = -1;
    if (this.pendingQuestionTarget) {
      const sameSession = !this.pendingQuestionTarget.instanceKey
        || (
          this.pendingQuestionTarget.instanceKey === this.activeInstanceKey
          && (this.pendingQuestionTarget.transcriptPath ?? null) === (this.transcriptPath ?? null)
          && (this.pendingQuestionTarget.transcriptFileId ?? null) === (this.transcriptFileId ?? null)
        );
      const qIdx = sameSession ? matchPendingQuestionRowIndex(allRows, this.pendingQuestionTarget) : -1;
      if (qIdx >= 0) {
        revealIndex = qIdx;
        targetRowId = allRows[qIdx].id;
      } else {
        this.pendingQuestionTarget = null;
      }
    } else if (this.pendingScrollRowKey) {
      const rIdx = allRows.findIndex((r) => r.id === this.pendingScrollRowKey);
      if (rIdx >= 0) {
        revealIndex = rIdx;
        targetRowId = this.pendingScrollRowKey;
      } else {
        this.pendingScrollRowKey = null;
      }
    }

    const win = computeThreadWindow(allRows, {
      pinnedToBottom: this.pinnedToBottom,
      anchor: this.windowAnchor,
      windowSize: this.windowSize,
      maxWindow: MAX_WINDOW_ROWS,
      revealIndex,
    });
    const visible = win.visible;
    if (!this.pinnedToBottom && visible.length > 0) {
      const targetIdx = targetRowId
        ? visible.findIndex((r) => r && r.id === targetRowId)
        : -1;
      const keptIdx = targetIdx >= 0
        ? targetIdx
        : (this.windowAnchor?.id ? visible.findIndex((r) => r && r.id === this.windowAnchor.id) : -1);
      if (keptIdx >= 0) {
        this.windowAnchor = this.rowAnchorOf(visible[keptIdx], win.start + keptIdx, keptIdx);
      } else {
        this.windowAnchor = pickViewportAnchor(
          visible,
          win.start,
          this.pickedContentBounds,
          this.pickedViewportBounds,
        ) ?? this.rowAnchorOf(visible[0], win.start, 0);
      }
    }

    const colW = this.readingColWidth();
    const agentName = target.agentName ?? this.propAgentName ?? target.name ?? "Agent";
    const wrapBlock = (el) => div().w_full().max_w(READ_MAX_W).min_w(0).child(el);

    const children = [];
    if (win.hiddenBefore > 0) {
      const curStart = win.start;
      const curTopId = visible[0]?.id ?? null;
      children.push(wrapBlock(
        h_flex().id("fh-show-earlier-row").w_full().min_w(0).justify_center().pb(12)
          .child(
            h_flex().id("fh-show-earlier").h(28).px(14).items_center().justify_center()
              .rounded_full().border_1().border_color(c.borderStrong)
              .bg(c.surface)
              .text_size(12).font_medium().text_color(c.accentForeground).cursor_pointer()
              .hover((s) => s.bg(c.accent).text_color(c.strong))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                const nextStart = Math.max(0, curStart - WINDOW_PAGE_STEP);
                this.pinnedToBottom = false;
                this.windowSize = MAX_WINDOW_ROWS;
                this.windowAnchor = this.rowAnchorOf(allRows[nextStart], nextStart);
                this.pendingScrollRowKey = curTopId;
                this.pendingQuestionTarget = null;
                this.pendingScrollBottom = false;
                this.programmaticScrollUntilMs = Date.now() + 250;
                cx.notify();
              })
              .child(`Show earlier (${win.hiddenBefore} more)`),
          ),
      ));
    }

    if (openOlderCount > 0) {
      children.push(wrapBlock(
        h_flex().id("fh-history-bar").w_full().min_w(0).pb(8).items_center().justify_between()
          .child(div().text_size(12).text_color(c.faint).child("Earlier turns"))
          .child(
            h_flex().id("fh-fold-older").h(24).px(10).items_center().justify_center()
              .rounded_full().border_1().border_color(c.borderStrong)
              .bg(c.surface)
              .text_size(12).text_color(c.accentForeground).cursor_pointer()
              .hover((s) => s.bg(c.accent).text_color(c.strong))
              .tooltip("Collapse opened older turns back to one line each")
              .on_click((_e, cx) => this.foldAllOlder(cx))
              .child(openOlderCount === 1 ? "Fold older turn" : `Fold ${openOlderCount} older turns`),
          ),
      ));
    }

    let resolvedScrollChildIdx = null;
    const resolveImage = this.threadImageResolver(target?.address);
    for (const row of visible) {
      const el = renderPickedThreadRow(t, mono, fm, row, {
        agentName,
        colWidth: colW,
        generation: this.parser.generation,
        nowMs,
        working: isWorking,
        workingSince: this.workingSince,
        openCalls: this.openCalls,
        closedRunningTools: this.closedRunningTools,
        openThinking: this.openThinking,
        openQuestions: this.openQuestions,
        expandedTools: this.expandedTools,
        hoveredId: this.hoveredMessageId,
        copiedId: this.copiedCodeId,
        pulseOn: this.workingPulse,
        reduceMotion,
        questionCtx,
        resolveImage,
        sent: this.sentIdentity(target?.address),
        onToggleTurn: (id, latest, cx) => this.toggleTurn(id, latest, cx),
        onToggleCall: (key, cx, opts) => this.toggleCall(key, cx, opts),
        onToggleThinking: (key, cx) => this.toggleThinking(key, cx),
        onToggleQuestion: (key, cx) => this.toggleQuestion(key, cx),
        onToggleToolOutput: (key, cx) => this.toggleTool(key, cx),
        onHoverMessage: (id, hovered, cx) => this.setHoveredMessage(id, hovered, cx),
        onCopy: (id, text, cx) => this.copyCode(id, text, cx),
        onOpenMenu: (items) => this.openCopyMenu(items, fm),
      });
      if (!el) continue;
      if (targetRowId && row.id === targetRowId) {
        resolvedScrollChildIdx = children.length;
      }
      children.push(wrapBlock(el));
    }

    if (win.hiddenAfter > 0) {
      const curEnd = win.end;
      const curBotId = visible[visible.length - 1]?.id ?? null;
      children.push(wrapBlock(
        h_flex().id("fh-show-newer-row").w_full().min_w(0).justify_center().pt(10)
          .child(
            h_flex().id("fh-show-newer").h(28).px(14).items_center().justify_center()
              .rounded_full().border_1().border_color(c.borderStrong)
              .bg(c.surface)
              .text_size(12).font_medium().text_color(c.accentForeground).cursor_pointer()
              .hover((s) => s.bg(c.accent).text_color(c.strong))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                const nextEnd = Math.min(allRows.length, curEnd + WINDOW_PAGE_STEP);
                const nextStart = Math.max(0, nextEnd - MAX_WINDOW_ROWS);
                this.pinnedToBottom = false;
                this.windowSize = MAX_WINDOW_ROWS;
                this.windowAnchor = this.rowAnchorOf(allRows[nextStart], nextStart);
                this.pendingScrollRowKey = curBotId;
                this.pendingQuestionTarget = null;
                this.pendingScrollBottom = false;
                this.programmaticScrollUntilMs = Date.now() + 250;
                cx.notify();
              })
              .child(`Show newer (${win.hiddenAfter} more)`),
          ),
      ));
    }

    children.push(div().id("fh-bottom-sentinel").flex_none().w_full().h(14));
    this.lastPickedChildCount = children.length;
    this.lastWindowRange = {
      start: win.start,
      end: win.end,
      hiddenBefore: win.hiddenBefore,
      hiddenAfter: win.hiddenAfter,
    };
    this.lastVisibleRows = visible;
    this.lastVisibleTopRow = visible.length > 0 ? this.rowAnchorOf(visible[0], win.start, 0) : null;
    this.lastVisibleBottomRow = visible.length > 0
      ? this.rowAnchorOf(visible[visible.length - 1], win.end - 1, visible.length - 1)
      : null;

    if (resolvedScrollChildIdx !== null) {
      this.pendingQuestionTarget = null;
      this.pendingScrollRowKey = null;
      this.pendingScrollBottom = false;
      this.programmaticScrollUntilMs = Date.now() + 250;
      try {
        this.scroll?.scroll_to_item(resolvedScrollChildIdx);
      } catch { /* ignore */ }
    } else if (
      this.pinnedToBottom
      && (this.pendingScrollBottom
        || (allRows.length !== this.lastPickedRowCount && this.lastPickedFoldVersion === this.foldVersion))
    ) {
      this.pendingScrollBottom = false;
      this.programmaticScrollUntilMs = Date.now() + 250;
      try {
        this.scroll?.scroll_to_item(Math.max(0, children.length - 1));
      } catch { /* ignore */ }
    } else if (!this.pinnedToBottom) {
      this.pendingScrollBottom = false;
    }
    this.lastPickedRowCount = allRows.length;
    this.lastPickedFoldVersion = this.foldVersion;

    const thread = v_flex().id("chat-thread").flex_1().min_h(0).w_full().min_w(0)
      .px(24).pt(24).pb(14).gap(0)
      .items_center()
      .overflow_y_scrollbar().track_scroll(this.scroll)
      .on_scroll_wheel((event) => {
        this.recordPickedContentBounds(event?.bounds);
      })
      .on_mouse_move((event) => {
        this.recordPickedContentBounds(event?.bounds);
      })
      .on_mouse_down("left", (event) => {
        this.recordPickedContentBounds(event?.bounds);
      })
      .on_mouse_up("left", (event) => {
        this.recordPickedContentBounds(event?.bounds);
      })
      .children(children);

    return v_flex().id("fh-picked-viewport").flex_1().min_h(0).w_full().min_w(0)
      .on_scroll_wheel((event, cx) => {
        this.recordPickedViewportBounds(event?.bounds);
        this.handlePickedWheel(event, cx);
      })
      .on_mouse_move((event, cx) => {
        this.recordPickedViewportBounds(event?.bounds);
        this.syncPickedFollowFromBounds(cx);
      })
      .on_mouse_up("left", (event, cx) => {
        this.handlePickedViewportMouseUp(event, cx);
      })
      .child(thread);
  }

  renderChatModeFallbackHeader(t, fm, target, turnCount) {
    const c = chatTokens(t);
    const bandChip = c.hasChat ? bandStatusChip(c, target.status) : null;
    const title = target.agentName ?? this.propAgentName ?? "Chat";
    const subtitle = target.terminalLabel ?? target.address ?? target.fileName ?? null;
    return h_flex().id("fh-fallback-header").h(34).flex_none().px(14).gap(8).items_center()
      .border_b(1).border_color(c.hasChat ? c.bandLine : t.border)
      .bg(c.hasChat ? c.band : (fm.hairline ? t.chrome : (t.chrome ?? t.surface)))
      .child(renderAgentIcon(t, target.program, 14, c.hasChat ? bandChip.dot : statusColor(t, target.status), c.hasChat ? c.bandForeground : null))
      .child(div().flex_none().text_size(12.5).font_semibold().text_color(c.hasChat ? c.bandForeground : t.foreground).child(title))
      .when(Boolean(subtitle) && subtitle !== title, (el) => el.child(
        div().flex_1().min_w(0).truncate().text_size(11.5).text_color(c.hasChat ? c.bandMuted : t.dim).child(subtitle),
      ))
      .when(!subtitle || subtitle === title, (el) => el.child(div().flex_1().min_w(0)))
      .when(turnCount > 0, (el) => el.child(
        div().flex_none().px(6).h(18).flex().items_center().rounded(fm.badgeRadius)
          .border_1().border_color(c.hasChat ? c.bandLine : t.border)
          .when(c.hasChat, (x) => x.bg(c.bandSoft))
          .text_size(10.5).text_color(c.hasChat ? c.bandMuted : t.muted)
          .child(`${turnCount} ${turnCount === 1 ? "turn" : "turns"}`),
      ))
      .when(Boolean(target.address), (el) => el.child(
        h_flex().id("fh-header-terminal").flex_none().h(fm.controlHeight).px(9).gap(5).items_center()
          .rounded(fm.controlRadius).border_1().border_color(c.hasChat ? c.bandLine : t.border)
          .bg(c.hasChat ? c.bandSoft : (t.surface ?? t.raised))
          .text_size(fm.metaSize).font_medium().text_color(c.hasChat ? c.bandForeground : t.foreground)
          .cursor_pointer().hover((s) => (c.hasChat ? s.bg(c.bandOn).text_color(c.strong) : s.bg(t.hover)))
          .on_click(() => this.openTerminal(target.address))
          .child(svg("mods/workspace-chrome/terminal.svg").size(11.5).flex_none().text_color(c.hasChat ? c.bandMuted : t.muted))
          .child("Terminal"),
      ));
  }

  renderChatModeFallbackState(t, target) {
    const c = chatTokens(t);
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
      .bg(c.hasChat ? c.background : t.background).text_color(c.hasChat ? c.mutedForeground : t.muted).text_size(fm.bodySize)
      .when(!hasPaneHeader, (el) => el.child(this.renderChatModeFallbackHeader(t, fm, target, 0)))
      .child(
        v_flex().flex_1().min_h(0).w_full().items_center().justify_center().px(20).gap(10)
          .child(div().text_center().text_color(c.hasChat ? c.strong : t.foreground).child(target.message))
          .when(Boolean(detail), (el) => el.child(
            div().text_center().text_size(fm.metaSize).text_color(c.hasChat ? c.faint : t.dim).child(detail),
          ))
          .when(Boolean(actionLabel), (el) => el.child(
            h_flex().id(`chat-${target.kind}-action`).flex_none().h(fm.controlHeight).px(11).gap(6).items_center()
              .rounded(fm.controlRadius).border_1().border_color(c.hasChat ? c.borderStrong : t.border)
              .bg(c.hasChat ? c.surface : (t.surface ?? t.raised))
              .text_size(fm.metaSize).font_semibold().text_color(c.hasChat ? c.accentForeground : t.foreground)
              .cursor_pointer().hover((s) => s.bg(c.hasChat ? c.accent : (t.hover ?? t.raised)))
              .on_click(() => this.openTerminal(target.address ?? null))
              .when(showsTerminal, (b) => b.child(svg("mods/workspace-chrome/terminal.svg").size(11.5).flex_none().text_color(c.hasChat ? c.accentForeground : t.muted)))
              .child(actionLabel),
          )),
      );
  }

  renderChatMode(t, mono, target, turns, isCurrentTarget, nowMs) {
    const c = chatTokens(t);
    const fm = foldedLook();
    this.seenImageVersion = this.imageViewVersion(target?.address);
    if (this.lastPickedTheme !== null && this.lastPickedTheme !== c.hasChat) {
      if (this.lastPickedTheme && !c.hasChat && this.preservedTurns?.size > 0) {
        for (const id of this.preservedTurns) this.openTurns.add(id);
        this.foldVersion += 1;
      }
      this.resetPickedThreadState();
    }
    this.lastPickedTheme = c.hasChat;
    if (this.lastHairline !== null && this.lastHairline !== fm.hairline && this.pinnedToBottom) {
      this.scrollToBottom(target);
    }
    this.lastHairline = fm.hairline;

    const colors = c.hasChat ? null : harnessColors(target?.agent, t);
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
    const foldedMeta = this.getFoldedMeta(turns);
    const entries = foldedMeta.entries;
    const isWorking = target.kind === "ready" && target.status === "working";
    const workingTail = isCurrentTarget && this.chatModeShowsPendingWorking(target, entries);
    if (workingTail && !this.lastWorkingTail && this.pinnedToBottom) {
      this.scrollToBottom(target, this.viewMode(), { toEnd: true });
    }
    this.lastWorkingTail = workingTail;
    const pendingItems = isCurrentTarget && this.pendingQueue
      ? this.pendingQueue.visibleItems({ working: isWorking })
      : [];
    const turnCount = foldedMeta.turnCount;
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
    const questionCtx = this.buildQuestionCtx({
      target,
      boundAddress,
      turns,
      sessionVerified,
      keysSupported,
      nowMs,
    });
    const liveQuestions = c.hasChat && isCurrentTarget
      ? liveDisplayPendingQuestions({
        turns,
        target,
        boundAddress,
        expectedInstanceKey: this.activeInstanceKey,
      })
      : [];
    const pendingQuestions = liveQuestions.length;
    const pillQuestionTarget = pendingQuestions > 0
      ? {
        ...liveQuestions[liveQuestions.length - 1],
        instanceKey: this.activeInstanceKey,
        transcriptPath: this.transcriptPath,
        transcriptFileId: this.transcriptFileId,
      }
      : null;
    const newestPending = isCurrentTarget ? newestUnansweredToolCall(turns) : null;
    const newestSent = newestPending ? questionCtx.sentByKey.get(newestPending.itemKey) : null;
    const newestSentMatches = Boolean(newestSent && (newestSent.callId ?? null) === (newestPending?.id ?? null));
    const newestWaiting = Boolean(
      newestPending && (this.questionAwaiting.has(newestPending.itemKey) || (newestSentMatches && newestSent.waiting)),
    );
    const newestPendingMode = newestPending?.question
      ? (c.hasChat
        ? classifyPickedQuestionCard({
          item: newestPending,
          target,
          boundAddress,
          expectedInstanceKey: this.activeInstanceKey,
          turns,
          sessionVerified,
          keysSupported,
          stopped: questionCtx.stoppedByKey.has(newestPending.itemKey),
          sentLocked: newestSentMatches && newestSent.locked,
          waiting: newestWaiting,
        })
        : classifyQuestionCard({
          item: newestPending,
          target,
          boundAddress,
          expectedInstanceKey: this.activeInstanceKey,
          turns,
          sessionVerified,
          keysSupported,
          stopped: questionCtx.stoppedByKey.has(newestPending.itemKey),
        }))
      : null;
    const hasLiveInteractiveQuestion = newestPendingMode === "live_interactive" && (!newestSentMatches || newestWaiting);
    const hasStoppedQuestion = newestPendingMode === "live_stopped"
      || (c.hasChat && liveQuestions.some((q) => questionCtx.stoppedByKey.has(q.itemKey)));
    const disabledReason = canSend
      ? null
      : this.sendDisabledReason(target, isCurrentTarget, nowMs, { hasLiveInteractiveQuestion, hasStoppedQuestion });

    const renderedKeyBinding = (
      c.hasChat
      && hasLiveInteractiveQuestion
      && sessionVerified
      && newestPending
      && !newestWaiting
      && !(newestSentMatches && newestSent.locked)
      && this.questionSendInFlight === null
    )
      ? makeQuestionBinding({
        instanceKey: this.activeInstanceKey,
        transcriptPath: this.transcriptPath,
        transcriptFileId: this.transcriptFileId,
        item: newestPending,
      })
      : null;
    const trayGit = this.gitInfoKey === gitTargetKey(target) ? this.gitInfo : null;
    const tray = c.hasChat
      ? buildComposerTrayData({
        target,
        model,
        modelProvider,
        modelId,
        thinkingLevel,
        git: trayGit,
        homeDir: target?.machine ? null : this.localHomeDir,
      })
      : null;
    const stopView = this.stopViewState({ target, pickedTheme: c.hasChat });
    const stopping = Boolean(
      this.activeStop && stopScopeRefusal(this.activeStop.scope, stopView, { requireWorking: false }) === null,
    );
    const stopScope = stopping ? null : buildStopScope(stopView);
    const showStop = stopping || Boolean(stopScope);
    const stopNotice = c.hasChat
      && this.stopNotice
      && stopScopeRefusal(this.stopNotice.scope, stopView, { requireWorking: false, noticeKind: this.stopNotice.kind }) === null
      ? this.stopNotice
      : null;

    return v_flex().id("chat-pane").size_full().min_h(0).overflow_hidden()
      .when(c.hasChat && Boolean(this.paneFocus), (el) => el
        .track_focus(this.paneFocus)
        .on_key_down((event, keyCx) => this.handleQuestionKeyDown(event, keyCx, renderedKeyBinding)))
      .bg(c.hasChat ? c.background : t.background).text_color(c.hasChat ? c.foreground : t.foreground).text_size(fm.bodySize)
      .when(c.hasChat, (el) => el.child(renderThreadHeader(t, mono, {
        target,
        model,
        modelProvider,
        modelId,
        thinkingLevel,
        git: this.gitInfo,
        homeDir: target?.machine ? null : this.localHomeDir,
        turns,
        nowMs,
        workingSince: this.workingSince,
        sessionStartedAt: isCurrentTarget ? this.parser.sessionStartedAt : null,
        pendingQuestions,
        pendingQuestionTarget: pillQuestionTarget,
        paneWidth: this.logicalPaneWidth(),
        onJumpQuestion: pillQuestionTarget
          ? (cx, captured = pillQuestionTarget) => this.jumpToPendingQuestion(cx, captured)
          : null,
        onTerminal: target.address ? () => this.openTerminal(target.address) : null,
      })))
      .when(!c.hasChat && !hasPaneHeader, (el) => el.child(this.renderChatModeFallbackHeader(t, fm, target, turnCount)))
      .when(target.kind === "ready" && target.agent === "pi" && !target.sessionId && isCurrentTarget && Boolean(this.transcriptPath), (el) => el.child(
        div().id("chat-pi-notice").flex_none().w_full().px(16).py(5)
          .border_b(1).border_color(c.hasChat ? c.border : t.border).bg(c.hasChat ? c.muted : (t.surface ?? t.background))
          .text_size(11.5).text_color(c.hasChat ? c.mutedForeground : t.dim)
          .child(PI_BEST_MATCH_LINE),
      ))
      .when(target.kind === "ready" && target.agent === "claude" && isCurrentTarget && Boolean(this.transcriptPath) && this.transcriptGuessed, (el) => el.child(
        h_flex().id("chat-claude-readonly-notice").flex_none().w_full().min_w(0).px(16).py(5).gap(10).items_center().justify_between()
          .border_b(1).border_color(c.hasChat ? c.border : t.border).bg(c.hasChat ? c.muted : (t.surface ?? t.background))
          .child(
            div().flex_1().min_w(0).truncate().text_size(11.5).text_color(c.hasChat ? c.mutedForeground : t.muted)
              .child(CLAUDE_READONLY_LINE),
          )
          .when(Boolean(target.address), (el2) => el2.child(
            h_flex().id("chat-claude-readonly-terminal").flex_none().h(fm.controlHeight).px(9).gap(5).items_center()
              .rounded(fm.controlRadius).border_1().border_color(c.hasChat ? c.borderStrong : t.border)
              .bg(c.hasChat ? c.surface : t.background)
              .text_size(fm.labelSize).font_semibold().text_color(c.hasChat ? c.accentForeground : t.foreground)
              .cursor_pointer().hover((s) => s.bg(c.hasChat ? c.accent : (t.hover ?? t.raised)))
              .tooltip("Open the terminal to send or run /compact")
              .on_click(() => this.openTerminal(target.address))
              .child(svg("mods/workspace-chrome/terminal.svg").size(11).flex_none().text_color(c.hasChat ? c.accentForeground : t.muted))
              .child("Terminal"),
          )),
      ))
      .child(
        v_flex().id("fh-thread-shell").relative().flex_1().min_h(0).w_full().min_w(0)
          .on_size_change((size, cx) => this.handleThreadViewportSize(size, target, cx))
          .child(
            c.hasChat
              ? this.renderPickedChatThread(t, mono, fm, target, turns, foldedMeta, pendingItems, isCurrentTarget, nowMs, questionCtx)
              : this.renderFoldedHistoryThread(t, mono, fm, target, turns, entries, pendingItems, isCurrentTarget, nowMs, colors, questionCtx),
          )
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
          .text_size(12).text_color(c.hasChat ? c.destructive : t.blocked).truncate().child(`The thread may be old: ${this.readError}`),
      ))
      .child(renderChatModeComposer(t, mono, fm, {
        composer: this.composer,
        target,
        canSend,
        canSendLive: () => this.canSend(),
        sending: this.sending || this.imageSending,
        disabledReason,
        sendError: this.sendError,
        sendErrorDetail: this.sendErrorDetail,
        hasLiveInteractiveQuestion,
        hasStoppedQuestion,
        mac,
        tray,
        paneWidth: this.logicalPaneWidth(),
        composerFocused: this.composerFocused,
        showStop,
        stopping,
        stopNotice,
        imageInput: this.imageTrayShown(),
        composerImages: this.composerImagesShown(),
        imageRefusal: this.imageRefusal,
        imageBusy: this.imageBusy,
        onPickImage: (cx) => this.handlePickImages(cx),
        onRemoveImage: (idx, cx) => this.handleRemoveImage(idx, cx),
        onSend: (cx) => this.handleSend(cx),
        onStop: stopScope ? (cx) => this.handleStop(cx, stopScope) : null,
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
    this.observeStopTurn(target);
    if (this.phase) return this.renderStartup(t, target, this.phase, nowMs);

    const c = chatTokens(t);
    if (target.kind === "unsupported") {
      if (this.chatMode) return this.renderChatModeFallbackState(t, target);
      return v_flex().id("chat-pane-unsupported").size_full().items_center().justify_center()
        .bg(c.hasChat ? c.background : t.background).text_color(c.hasChat ? c.mutedForeground : t.muted).text_size(13).px(20).gap(12)
        .child(div().text_center().child(target.message))
        .when(Boolean(target.address), (el) => el.child(
          this.renderTerminalButton(t, "chat-unsupported-terminal", target.address),
        ));
    }

    if (target.kind === "none") {
      if (this.chatMode) return this.renderChatModeFallbackState(t, target);
      return v_flex().id("chat-pane-none").size_full().items_center().justify_center()
        .bg(c.hasChat ? c.background : t.background).text_color(c.hasChat ? c.faint : t.dim).text_size(13).px(20)
        .child(div().text_center().child(target.message));
    }

    const mono = settings()?.font_family ?? "JetBrains Mono";
    const isCurrentTarget = Boolean(target.instanceKey) && target.instanceKey === this.activeInstanceKey;
    const turns = isCurrentTarget ? this.parser.turns : [];

    if (this.chatMode) {
      return this.renderChatMode(t, mono, target, turns, isCurrentTarget, nowMs);
    }

    this.seenImageVersion = this.imageViewVersion(target?.address);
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
      .bg(c.hasChat ? c.background : t.background).text_color(c.hasChat ? c.foreground : t.foreground).text_size(13.5)
      .child(this.renderHeader(t, target, turns, nowMs, { m, viewMode }))
      .when(target.kind === "ready" && target.agent === "pi" && !target.sessionId && isCurrentTarget && Boolean(this.transcriptPath), (el) => el.child(
        div().id("chat-pi-notice").flex_none().w_full().px(16).py(5)
          .border_b(1).border_color(c.hasChat ? c.border : t.border).bg(c.hasChat ? c.muted : (t.surface ?? t.background))
          .text_size(11.5).text_color(c.hasChat ? c.mutedForeground : t.dim)
          .child(PI_BEST_MATCH_LINE),
      ))
      .when(target.kind === "ready" && target.agent === "claude" && isCurrentTarget && Boolean(this.transcriptPath) && this.transcriptGuessed, (el) => el.child(
        h_flex().id("chat-claude-readonly-notice").flex_none().w_full().min_w(0).px(16).py(5).gap(10).items_center().justify_between()
          .border_b(1).border_color(c.hasChat ? c.border : t.border).bg(c.hasChat ? c.muted : (t.surface ?? t.background))
          .child(
            div().flex_1().min_w(0).truncate().text_size(11.5).text_color(c.hasChat ? c.mutedForeground : t.muted)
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
          .text_size(12).text_color(c.hasChat ? c.destructive : t.blocked).truncate().child(`The thread may be old: ${this.readError}`),
      ))
      .when(target.kind === "ready", (el) => el.child(this.renderComposer(t, target, model, isCurrentTarget, nowMs)))
      .when(Boolean(footer), (el) => el.child(footer));
  }
}
