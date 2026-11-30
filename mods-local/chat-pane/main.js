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
  window as herdrWindow,
} from "herdr";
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
import { appCommand, prepareSession, readTranscript, sendToTerminal } from "./host.js";
import { DELIVERY_UNCONFIRMED_LINE } from "../_lib/send.js";
import { deliverChecked, deliveryPlan } from "../_lib/deliver.js";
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

const POLL_WORKING_MS = 1000;
const POLL_IDLE_MS = 3000;
const PRE_LIVE_GRACE_MS = 10_000;
const COLUMN_MAX_W = 780;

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
    this.scroll = ScrollHandle.new();
    this.pinnedToBottom = true;
    this.visibleBlocks = THREAD_BLOCK_PAGE;
    this.expandedTools = new Set();
    this.openGroups = new Set();
    this.openCalls = new Set();
    this.openNotes = new Set();
    this.paneWidth = 0;
    this.lastHairline = null;
    this.lastViewMode = null;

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
    this.wasStartupView = this.isPreLiveStarting(initialTarget, Date.now())
      || this.isStartingTarget(initialTarget, true, Date.now());

    if (this.isCheck) return;

    cx.timer.every(1000, (cx) => {
      if (this.closed) return;
      const nowMs = Date.now();
      const target = this.resolveCurrentTarget();
      const changed = this.syncTargetState(target, nowMs);
      const isCurrentTarget = Boolean(target.instanceKey) && target.instanceKey === this.activeInstanceKey;
      const working = target.kind === "ready" && target.status === "working";
      const startupNow = this.isPreLiveStarting(target, nowMs)
        || (target.kind === "ready" && !this.transcriptPath && this.isStartingTarget(target, isCurrentTarget, nowMs));
      const startupEnded = this.wasStartupView && !startupNow;
      this.wasStartupView = startupNow;
      const phaseChanged = this.startupPhaseNow(target, nowMs) !== this.phase;
      if (changed || working || startupEnded || phaseChanged) {
        cx.notify();
      }
    });

    cx.spawn(async (cx) => {
      while (!this.closed) {
        const nowMs = Date.now();
        const target = this.resolveCurrentTarget();
        if (this.syncTargetState(target, nowMs)) {
          cx.notify();
        }
        if (target.kind === "ready" || target.kind === "file") {
          await this.pollOnce(target, cx);
        }
        if (this.closed) break;
        const afterNow = Date.now();
        const isCurrentTarget = Boolean(target.instanceKey) && target.instanceKey === this.activeInstanceKey;
        const fastPoll = target.kind === "file"
          || (target.kind === "ready" && target.status === "working")
          || this.isPreLiveStarting(target, afterNow)
          || (target.kind === "ready" && !this.transcriptPath && this.isStartingTarget(target, isCurrentTarget, afterNow));
        await cx.sleep(fastPoll ? POLL_WORKING_MS : POLL_IDLE_MS);
      }
    });
  }

  close() {
    this.closed = true;
    try { this.composer?.release(); } catch { /* ignore */ }
    try { this.scroll?.release(); } catch { /* ignore */ }
  }

  createInitialBinding() {
    if (this.isCheck) {
      return { mode: "terminal", address: "t1" };
    }
    const p = props();
    if (p?.pendingLaunch) return { mode: "none", message: "This chat has no agent yet." };
    // Old menu tabs saved a viewer-relative address. Another viewer cannot recover it safely.
    if (p?.starting && !p.binding) return { mode: "none", message: "Reopen Desktop Chat to bind its terminal pane." };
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
      if (this.sendError || this.sendErrorDetail) {
        this.sendError = null;
        this.sendErrorDetail = null;
        cx.notify();
      }
    });
    state.on("submit", (event, cx) => {
      if (event?.secondary && this.canSend()) this.handleSend(cx);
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
    this.expandedTools.clear();
    this.openGroups?.clear();
    this.openCalls?.clear();
    this.openNotes?.clear();
    this.pinnedToBottom = true;
    this.parser.reset();
  }

  syncTargetState(target, nowMs = Date.now()) {
    this.displayedTarget = target;
    let changed = false;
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
          this.expandedTools.clear();
          this.openGroups?.clear();
          this.openCalls?.clear();
          this.openNotes?.clear();
          this.visibleBlocks = THREAD_BLOCK_PAGE;
          this.pinnedToBottom = true;
          anyUpdate = true;
        }
        if (this.verifiedInstanceKey !== bindKey || this.transcriptPath !== res.path) {
          anyUpdate = true;
        }
        this.transcriptPath = res.path;
        this.verifiedInstanceKey = bindKey;
        this.everVerified = true;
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
      if (anyUpdate && this.pinnedToBottom) {
        this.scrollToBottom(target);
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

  scrollToBottom(target = this.displayedTarget, mode = this.viewMode()) {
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

  openTerminal(address) {
    if (this.isCheck || !address) return;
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
    const key = target.instanceKey ?? null;
    if (!key || key !== this.activeInstanceKey) return false;
    if (this.verifiedInstanceKey !== key || !this.transcriptPath || !this.transcriptFileId) return false;
    if (this.readError || this.transcriptGuessed) return false;
    return deliveryPlan(target) !== null;
  }

  sendDisabledReason(target, isCurrentTarget, nowMs) {
    if (this.sending) return null;
    if (this.draft) {
      if (!this.draft.id) return "Send is off: this draft has no ID.";
      if (this.draft.claimedElsewhere) return "Send is off: this draft may have started an agent.";
      return this.draft.state === "launching" ? `Starting ${this.propAgentName ?? "the agent"}…` : this.draft.busy ? "Send is off." : null;
    }
    if (this.phase) return STARTUP_SEND_LINE[this.phase] ?? null;
    if (!isCurrentTarget || !target || target.kind !== "ready") return TERMINAL_CHANGED_LINE;
    if (this.readError) return this.readError;
    if (!this.transcriptPath || this.verifiedInstanceKey !== target.instanceKey) {
      const starting = this.isStartingTarget(target, isCurrentTarget, nowMs);
      return missingSessionMessage({
        agent: target.agent,
        missingReason: this.transcriptMissingReason,
        starting,
        agentName: target.agentName,
      });
    }
    if (this.transcriptGuessed) return PI_GUESSED_LINE;
    if (deliveryPlan(target) === null) {
      return target.reportedState === "blocked" ? BLOCKED_LINE : NO_REPORTED_STATE_LINE;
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
    cx.notify();

    cx.spawn(async (cx) => {
      // Rediscover the session without advancing the poll's cursor. Then check the live target
      // again: the terminal or agent may have changed during the read. The core types only while
      // the agent still reports the checked state, app and session record (deliver.js).
      const { sent, result } = await deliverChecked({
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
        this.scrollToBottom(live);
      } else if (!result.skipped && sendId === this.sendSeq) {
        this.sendError = result.error || DELIVERY_UNCONFIRMED_LINE;
        this.sendErrorDetail = result.detail || null;
      }
      cx.notify();
    });
  }

  toggleTool(itemKey, cx) {
    if (this.expandedTools.has(itemKey)) this.expandedTools.delete(itemKey);
    else this.expandedTools.add(itemKey);
    cx.notify();
  }

  toggleGroup(groupKey, cx) {
    if (this.openGroups.has(groupKey)) this.openGroups.delete(groupKey);
    else this.openGroups.add(groupKey);
    cx.notify();
  }

  toggleCall(itemKey, cx) {
    if (this.openCalls.has(itemKey)) this.openCalls.delete(itemKey);
    else this.openCalls.add(itemKey);
    cx.notify();
  }

  toggleNote(turnId, cx) {
    if (this.openNotes.has(turnId)) this.openNotes.delete(turnId);
    else this.openNotes.add(turnId);
    cx.notify();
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
    const sendHint = mac ? "Cmd+Enter to send · Enter for new line" : "Ctrl+Enter to send · Enter for new line";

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
                  .on_key_down((event, cx) => {
                    if (
                      event.key === "enter"
                      && (event.modifiers?.control || event.modifiers?.platform)
                      && !event.modifiers?.alt
                      && !event.modifiers?.shift
                    ) {
                      cx.stop_propagation();
                      if (this.canSend()) this.handleSend(cx);
                    }
                  })
                  .child(Textarea.new(this.composer).w_full().text_size(13.5).text_color(t.foreground)),
              )
              .child(
                h_flex().id("chat-send-btn").flex_none().h(32).px(16).items_center().justify_center()
                  .rounded_full().bg(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.accent_foreground)
                  .text_size(12.5).font_semibold()
                  .when(!canSend, (el) => el.opacity(0.45))
                  .when(canSend, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85))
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

    this.phase = this.startupPhaseNow(target, nowMs);
    if (this.phase) return this.renderStartup(t, target, this.phase, nowMs);

    if (target.kind === "unsupported") {
      return v_flex().id("chat-pane-unsupported").size_full().items_center().justify_center()
        .bg(t.background).text_color(t.muted).text_size(13).px(20).gap(12)
        .child(div().text_center().child(target.message))
        .when(Boolean(target.address), (el) => el.child(
          this.renderTerminalButton(t, "chat-unsupported-terminal", target.address),
        ));
    }

    if (target.kind === "none") {
      return v_flex().id("chat-pane-none").size_full().items_center().justify_center()
        .bg(t.background).text_color(t.dim).text_size(13).px(20)
        .child(div().text_center().child(target.message));
    }

    const mono = settings()?.font_family ?? "JetBrains Mono";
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
    const isCurrentTarget = Boolean(target.instanceKey) && target.instanceKey === this.activeInstanceKey;
    const turns = isCurrentTarget ? this.parser.turns : [];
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
