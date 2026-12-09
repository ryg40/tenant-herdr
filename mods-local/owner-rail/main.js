// Owner-task rail: draws the A2UI surfaces belonging to the active space from one local WebSocket
// producer (props.address, default ws://127.0.0.1:18766/a2ui; optional props.machine), or from two
// or more producers, one socket each (props.sources, see sources.js).
// With props.place === "right", an always-loaded host copy in `work-main` owns the connection
// (one socket for each source) and shows the cards in the display block (`owner-rail-right`, `props.role === "display"`)
// at the end of `right-panels` inside `right`, revealing a hidden `right` rail when cards open and
// hiding it again on close (unless the owner changed rail/panel visibility meanwhile), shrinking
// fixed right-rail panels toward their header rows when needed and restoring them on close,
// temporarily widening pixel-sized `right` rails within the 2-line wrap limit, and falling back
// under the terminal whenever the right rail cannot show the cards. Without props.place === "right",
// renders as a bottom strip under the terminal as before. See README.md.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, SliderState, TextareaState } from "gpui-base";
import { WebSocket } from "websocket";
import * as herdrModule from "herdr";
import {
  agents,
  checking,
  closeOverlay,
  focused,
  hc,
  layout,
  machines,
  panes,
  props,
  run,
  setShared,
  settings,
  shared,
  spaces,
  terminals,
  theme,
  window as herdrWindow,
} from "herdr";
import { clipLine } from "../_lib/a2ui/surfaces.js";
import { surfaceTree, OVER_TEXT, waitingText } from "../_lib/a2ui/tree.js";
import { Link } from "../_lib/a2ui/transport.js";
import { drawNode } from "../_lib/a2ui/draw.js";
import { FOLD_KEY } from "../_lib/fold.js";
import { HAIRLINE_SHAPES, isHairline } from "../_lib/look.js";
import { buildOneColumnView, buildTwoColumnView } from "./two-column.js";
import { SourcesLink } from "./sources.js";
import {
  DEFAULT_BLOCK_NODE,
  DEFAULT_DISPLAY_BLOCK_NODE,
  DEFAULT_RIGHT_NODE,
  OwnerRailHub,
  PLACE_DECISION_KEY,
  RIGHT_SHOWN_KEY,
  RightVisibilityManager,
  RightWidthManager,
  SAVED_RIGHT_WIDTH_KEY,
  SAVED_SIBLING_SIZES_KEY,
  SiblingLayoutManager,
  canRevealDisplayPath,
  computeLayoutBounds,
  computePlacement,
  computeSafeRightWidth,
  extractSurfaceRowTexts,
  findLayoutNode,
  findNodePath,
  findParentColumn,
  inspectActivePane,
  isPathVisible,
  oneColumnMetrics,
  resolveRightDisplayBlock,
  rightPixelWidth,
  sameSyncIdentity,
  shouldKeepFailedDisplayFallback,
  shouldScrollWholeOneColumn,
  shouldYieldToHost,
  syncIdentity,
} from "./beside.js";
import {
  CHROME_PX,
  HAIRLINE_CHROME_PX,
  MAX_PIN_PX,
  Rail,
  inputArea,
  isNarrowRail,
  isTwoColumnSurface,
  layoutVerticalOverhead,
  registryKey,
  shouldScrollWholeTwoColumn,
  shownKey,
  startOf,
  twoColumnLeftMaxPx,
} from "./rail.js";

// Polling interval (ms) to catch height-only OS window resizes in bottom-rail mode.
const VIEWPORT_WATCH_MS = 250;
// Polling interval (ms) while cards show in right-rail mode to track terminal output & layout changes.
const RIGHT_WATCH_MS = 350;
// Brief settle wait (ms) after resizing or showing the right rail so layout/terminal state settles.
const RESIZE_SETTLE_MS = 120;
// The mark above the card of a coordinator whose terminal is proven closed (Rail.isClosedSurface).
const CLOSED_TEXT = "The pane of this coordinator is closed.";

function safeSharedGet(key) {
  try {
    return typeof shared === "function" ? shared(key) : null;
  } catch {
    return null;
  }
}

function safeSharedSet(key, value) {
  try {
    if (typeof setShared === "function") setShared(key, value);
  } catch { /* ignore during check or shutdown */ }
}

function currentLayoutName() {
  const name = safeSharedGet("layout");
  return typeof name === "string" && name !== "" ? name : null;
}

function makeSharedStore(sharedKey, cacheProp) {
  return {
    readSaved: () => {
      const fromShared = safeSharedGet(sharedKey);
      if (fromShared && typeof fromShared === "object" && !Array.isArray(fromShared)) {
        globalThis[cacheProp] = { ...fromShared };
        return fromShared;
      }
      return globalThis[cacheProp] ?? null;
    },
    writeSaved: (next) => {
      globalThis[cacheProp] = next && typeof next === "object" ? { ...next } : {};
      safeSharedSet(sharedKey, globalThis[cacheProp]);
    },
  };
}

function getHub() {
  const existing = globalThis.__ownerRailHub;
  if (
    existing
    && typeof existing.registerHost === "function"
    && typeof existing.registerDisplay === "function"
    && typeof existing.waitForDisplay === "function"
    && typeof existing.displayMatchesHost === "function"
  ) {
    return existing;
  }
  const hub = new OwnerRailHub();
  if (existing?.hosts instanceof Map) {
    for (const [k, v] of existing.hosts.entries()) hub.hosts.set(k, v);
  }
  if (existing?.displays instanceof Map) {
    for (const [k, v] of existing.displays.entries()) hub.displays.set(k, v);
  }
  globalThis.__ownerRailHub = hub;
  return hub;
}

export default class OwnerRail extends View {
  init(_given, cx) {
    this.hostCx = cx;

    // Display-copy state (connection-free view in `right-panels` delegating to the host copy).
    this.isDisplay = false;
    this.displayBlockId = null;
    this.displayHostId = null;
    this.displayEntry = null;

    this.url = null;
    this.makeLink = null;
    this.refused = null;
    this.closed = false;
    // True while no surface (and, in bottom mode, no notice) shows (set by render).
    this.idle = false;
    this.wakeWatch = null;
    this.watchTimer = null;
    this.measuredKey = null;
    this.measuredPin = null;
    this.topHeight = null;
    this.bodyHeight = null;
    this.pinMeasureTag = null;
    this.lastPinHeight = null;
    this.railWidthPx = null;
    this.twoColTopKey = null;
    this.twoColTopHeightPx = null;

    // Right-rail real-block state (used only when props.place === "right").
    this.place = "bottom";
    this.railNodeId = DEFAULT_RIGHT_NODE;
    this.hostId = null;
    this.hostKey = null;
    this.explicitDisplayBlockId = null;
    this.activeDisplayBlockId = null;
    this.ownBlockInRight = false;
    this.renderTarget = "right";
    this.rightVisibleForKey = null;
    this.screenText = null;
    this.screenTerminal = null;
    this.activeLayoutName = null;
    this.widthManager = null;
    this.siblingManager = null;
    this.visibilityManager = null;
    this.appliedBlockPx = 0;
    this.cardHeightPx = 380;
    this.topSpacerPx = 0;
    this.lastPlaceMode = null;
    this.lastPlaceReason = null;
    this.widenedCeilingKey = null;
    this.widenedCeilingPx = null;
    this.lastRenderSig = null;
    this.startupRestored = false;
    this.needsCollapse = false;
    this.failedDisplayAttempt = null;
    this.rightTopMeasure = null;

    const isCheck = checking();
    const start = startOf(isCheck, props);

    if (start.kind === "check") {
      this.place = start.place;
      this.railNodeId = start.rail;
      this.rail = new Rail({
        block: start.block,
        machine: start.machine,
        machineProp: start.machineProp,
        place: start.place,
        makeEditor: (spec, entry) => this.editor(spec, entry),
        run: (name, args) => run(name, args),
        readContext: () => this.readContext(),
      });
      return;
    }

    let initTree = null;
    try { initTree = layout(); } catch { initTree = null; }
    const yieldCheck = shouldYieldToHost(start, initTree);
    if (yieldCheck.yield) {
      this.isDisplay = true;
      this.displayBlockId = start.block ?? DEFAULT_DISPLAY_BLOCK_NODE;
      this.displayHostId = yieldCheck.hostId ?? null;
      this.displayEntry = {
        hostId: this.displayHostId,
        closed: false,
        notify: () => {
          try { cx.notify(); } catch { /* ignore */ }
        },
      };
      getHub().registerDisplay(this.displayBlockId, this.displayEntry);
      return;
    }

    this.place = start.place;
    this.railNodeId = start.rail;
    this.explicitDisplayBlockId = start.rightBlock ?? null;
    this.hostId = start.block ?? DEFAULT_BLOCK_NODE;
    this.hostKey = registryKey(start.block, start.url ?? null) ?? "owner-rail";

    const runIfLive = (name, args) => {
      if (!this.closed) run(name, args);
    };

    this.rail = new Rail({
      block: start.block,
      machine: start.machine,
      machineProp: start.machineProp,
      sources: Array.isArray(start.sources) ? start.sources.length : 1,
      place: start.place,
      makeEditor: (spec, entry) => this.editor(spec, entry),
      onEditorEvent: () => this.notifyDisplays(),
      run: runIfLive,
      readContext: () => this.readContext(),
    });

    if (this.place === "right") {
      // Clean up any leftover overlay from an earlier overlay-based version on hot reload.
      const staleOverlays = globalThis.__ownerRailOverlays;
      if (staleOverlays instanceof Map) {
        const staleId = staleOverlays.get(this.hostKey);
        if (staleId) {
          staleOverlays.delete(this.hostKey);
          try { closeOverlay(staleId); } catch { /* already closed */ }
        }
      }
      const staleHosts = globalThis.__ownerRailHosts;
      if (staleHosts instanceof Map) staleHosts.delete(this.hostKey);

      this.widthManager = new RightWidthManager({
        ...makeSharedStore(SAVED_RIGHT_WIDTH_KEY, "__ownerRailWidthCache"),
        run: runIfLive,
        getCurrentLayout: () => currentLayoutName(),
      });
      this.siblingManager = new SiblingLayoutManager({
        ...makeSharedStore(SAVED_SIBLING_SIZES_KEY, "__ownerRailSiblingCache"),
        readFolded: () => safeSharedGet(FOLD_KEY),
        writeFolded: (next) => safeSharedSet(FOLD_KEY, next),
        run: runIfLive,
        getCurrentLayout: () => currentLayoutName(),
        rightId: this.railNodeId,
      });
      this.visibilityManager = new RightVisibilityManager({
        ...makeSharedStore(RIGHT_SHOWN_KEY, "__ownerRailRightShown"),
        run: runIfLive,
        getCurrentLayout: () => currentLayoutName(),
        rightId: this.railNodeId,
        hostBlockId: this.hostId,
        explicitDisplayId: this.explicitDisplayBlockId,
      });

      const initialTarget = resolveRightDisplayBlock(initTree, {
        hostBlockId: this.hostId,
        rightId: this.railNodeId,
        explicitDisplayId: this.explicitDisplayBlockId,
      });
      if (initialTarget) {
        this.ownBlockInRight = initialTarget.ownBlock;
        this.rail.setDisplayBlock(initialTarget.blockId);
      }
      getHub().registerHost(this.hostId, this);
    }

    const links = (globalThis.__ownerRailLinks ??= new Map());
    if (start.kind === "refused") {
      this.refused = start.error;
      this.rail.onState({ kind: "failed", reason: start.error, refused: true });
      cx.spawn(async (cx) => {
        const after = this.makeDeadline(cx);
        await this.rail.stopStale(links, null, after);
        if (this.place === "right" && !this.closed && this.rail.ownsBlock()) {
          await after(1);
          if (!this.closed && this.rail.ownsBlock()) {
            await this.syncRightRail(after);
          }
        }
      });
      return;
    }

    this.url = start.url;
    const connect = (url) => WebSocket.connect(url);
    // Two or more producers (props.sources): one socket each, one link for the rail (sources.js).
    const sources = Array.isArray(start.sources) ? start.sources : null;
    this.makeLink = sources
      ? () => new SourcesLink(sources, { connect })
      : () => new Link(this.url, { connect });
    const link = this.rail.attachLink(this.makeLink(), links);
    cx.spawn(async (cx) => {
      const timer = this.makeDeadline(cx);
      // tick: after a live layout.switch, the dial waits for a timer of this view (see
      // Rail.waitStaleClose), so the host does not cancel it with the closing view.
      await this.rail.runLink(link, {
        makeLink: this.makeLink,
        sleep: (ms) => cx.sleep(ms),
        deadline: timer,
        tick: timer,
        notify: () => this.notifyAll(cx),
      });
    });

    if (this.place === "right") {
      cx.spawn(async (cx) => {
        const after = this.makeDeadline(cx);
        // Wait one event-loop turn after init() so AppWindow::sync() finishes calling
        // mods::publish_layout() for a newly switched layout before startup restore reads layout().
        const initTick = after(1);
        this.watchTimer = initTick;
        await initTick;
        this.watchTimer = null;
        let first = true;
        while (!this.closed && this.rail.ownsBlock()) {
          if (!first) {
            if (this.idle && !this.needsCollapse && this.startupRestored) {
              await new Promise((wake) => { this.wakeWatch = wake; });
            } else {
              const woken = new Promise((wake) => { this.wakeWatch = wake; });
              this.watchTimer = after(RIGHT_WATCH_MS);
              await Promise.race([this.watchTimer, woken]);
              try { this.watchTimer?.cancel?.(); } catch { /* already done */ }
              this.watchTimer = null;
              this.wakeWatch = null;
            }
          }
          first = false;
          if (this.closed || !this.rail.ownsBlock()) break;
          await this.syncRightRail(after);
        }
      });
    } else {
      // A closed rail has no height to bound: the watch waits for render to show something, or for
      // close(), instead of waking every 250 ms. close() cancels the timer of the watch, so a closed
      // view leaves no timer behind.
      cx.spawn(async (cx) => {
        const after = this.makeDeadline(cx);
        while (!this.closed && this.rail.ownsBlock()) {
          if (this.idle) await new Promise((wake) => { this.wakeWatch = wake; });
          else {
            this.watchTimer = after(VIEWPORT_WATCH_MS);
            await this.watchTimer;
            this.watchTimer = null;
          }
          if (this.closed || !this.rail.ownsBlock()) break;
          if (this.syncViewport()) cx.notify();
        }
      });
    }
  }

  onDisplayReady(displayId = null) {
    if (!displayId || this.failedDisplayAttempt?.displayBlockId === displayId) {
      this.failedDisplayAttempt = null;
    }
    this.wakeSync();
    this.notifyDisplays();
  }

  notifyDisplays() {
    if (this.place === "right" && this.hostId) {
      getHub().notifyDisplaysFor(this.hostId);
    }
  }

  notifyAll(cx) {
    try { cx?.notify?.(); } catch { /* ignore */ }
    if (cx !== this.hostCx) {
      try { this.hostCx?.notify?.(); } catch { /* ignore */ }
    }
    this.notifyDisplays();
    this.wakeSync();
  }

  wakeSync() {
    if (!this.wakeWatch) return;
    const wake = this.wakeWatch;
    this.wakeWatch = null;
    wake();
  }

  makeDeadline(cx) {
    return (ms) => {
      let task = null;
      const late = new Promise((done) => { task = cx.timer.after(ms, () => done()); });
      late.cancel = () => task?.cancel();
      return late;
    };
  }

  recordPlaceDecision(mode, reason) {
    if (mode === this.lastPlaceMode && reason === this.lastPlaceReason) return;
    this.lastPlaceMode = mode;
    this.lastPlaceReason = reason;
    safeSharedSet(PLACE_DECISION_KEY, { mode, reason, at: Date.now() });
  }

  readBlockHeightPx(blockId = this.rail?.block, layoutTree = null) {
    try {
      if (!blockId) return 0;
      const tree = layoutTree ?? layout();
      const node = findLayoutNode(tree, blockId);
      if (!node) return 0;
      return typeof node.size?.px === "number" && Number.isFinite(node.size.px) ? Math.round(node.size.px) : 0;
    } catch {
      return 0;
    }
  }

  applyBlockHeight(blockId, blockHeightPx, cardHeightPx, topSpacerPx, layoutTree = null) {
    const nextBlock = Math.max(0, Math.round(blockHeightPx));
    const nextCard = Math.max(0, Math.round(cardHeightPx));
    const nextSpacer = Math.max(0, Math.round(topSpacerPx));
    const curBlockPx = this.readBlockHeightPx(blockId, layoutTree);
    const changedView = this.cardHeightPx !== nextCard || this.topSpacerPx !== nextSpacer || this.appliedBlockPx !== nextBlock;
    this.appliedBlockPx = nextBlock;
    this.cardHeightPx = nextCard;
    this.topSpacerPx = nextSpacer;
    if (blockId && curBlockPx !== nextBlock) {
      run("layout.resize", { id: blockId, px: nextBlock });
    }
    if (changedView) {
      try { this.hostCx?.notify?.(); } catch { /* ignore */ }
      this.notifyDisplays();
    }
  }

  async execLayoutCommands(layoutName, commands, after) {
    if (!Array.isArray(commands) || commands.length === 0) return true;
    const runWithReply = typeof herdrModule.runResult === "function" ? herdrModule.runResult : null;
    for (const [name, args] of commands) {
      if (this.closed || !layoutName || currentLayoutName() !== layoutName) return false;
      if (runWithReply) {
        try {
          const res = await runWithReply(name, args);
          if (!res || typeof res !== "object" || res.error) return false;
        } catch {
          return false;
        }
      } else {
        run(name, args);
      }
    }
    if (!runWithReply && typeof after === "function") {
      await after(RESIZE_SETTLE_MS);
    }
    return !this.closed && currentLayoutName() === layoutName;
  }

  async restoreRightRailStateAsync(layoutName, after, { collapseHostBlock = true } = {}) {
    if (this.closed || !layoutName || currentLayoutName() !== layoutName) return false;
    const readTree = () => { try { return layout(); } catch { return null; } };
    let tree = readTree();
    if (!tree) return false;

    const displayTarget = resolveRightDisplayBlock(tree, {
      hostBlockId: this.hostId,
      rightId: this.railNodeId,
      explicitDisplayId: this.explicitDisplayBlockId,
    });
    const displayBlockId = this.activeDisplayBlockId ?? displayTarget?.blockId ?? null;
    const blockCmds = [];
    if (displayBlockId && (collapseHostBlock || displayBlockId !== this.rail.block) && this.readBlockHeightPx(displayBlockId, tree) !== 0) {
      blockCmds.push(["layout.resize", { id: displayBlockId, px: 0 }]);
    }
    if (collapseHostBlock && this.rail.block && this.rail.block !== displayBlockId && this.readBlockHeightPx(this.rail.block, tree) !== 0) {
      blockCmds.push(["layout.resize", { id: this.rail.block, px: 0 }]);
    }
    if (blockCmds.length > 0 && !(await this.execLayoutCommands(layoutName, blockCmds, after))) {
      return false;
    }

    let sibRestore = { ok: true, restored: false, modHiddenIds: new Set(), hadManualVisibilityChange: false };
    tree = readTree();
    if (!tree || this.closed || currentLayoutName() !== layoutName) return false;
    if (this.siblingManager) {
      const runWithReply = typeof herdrModule.runResult === "function" ? herdrModule.runResult : null;
      sibRestore = await this.siblingManager.restoreAsync(layoutName, tree, {
        getLayoutTree: readTree,
        isClosed: () => this.closed,
        runResultFn: runWithReply
          ? async (name, args) => {
            if (this.closed || currentLayoutName() !== layoutName) {
              return { error: "layout_changed" };
            }
            return runWithReply(name, args);
          }
          : async (name, args) => {
            if (this.closed || currentLayoutName() !== layoutName) {
              return { error: "layout_changed" };
            }
            run(name, args);
            return { ok: true };
          },
      });
      if (!runWithReply && sibRestore.restored && typeof after === "function") {
        await after(RESIZE_SETTLE_MS);
      }
      if (!sibRestore.ok || this.closed || currentLayoutName() !== layoutName) {
        return false;
      }
    }

    tree = readTree();
    if (!tree || this.closed || currentLayoutName() !== layoutName) return false;
    if (this.widthManager) {
      const rightNode = findLayoutNode(tree, this.railNodeId);
      const isPixelNode = Boolean(
        rightNode && typeof rightNode.size?.px === "number" && Number.isFinite(rightNode.size.px) && rightNode.size.px > 0,
      );
      const widthCmds = [];
      this.widthManager.apply({
        layoutName,
        rightId: this.railNodeId,
        layoutTree: tree,
        pixelSized: isPixelNode,
        currentRightPx: isPixelNode ? rightNode.size.px : 0,
        active: false,
        runFn: (name, args) => widthCmds.push([name, args]),
        currentLayout: layoutName,
      });
      if (widthCmds.length > 0 && !(await this.execLayoutCommands(layoutName, widthCmds, after))) {
        return false;
      }
    }

    tree = readTree();
    if (!tree || this.closed || currentLayoutName() !== layoutName) return false;
    if (this.visibilityManager) {
      const visCmds = [];
      this.visibilityManager.restore(layoutName, tree, {
        modHiddenIds: sibRestore.modHiddenIds,
        ownerTouchedPanel: sibRestore.hadManualVisibilityChange,
        runFn: (name, args) => visCmds.push([name, args]),
        currentLayout: layoutName,
      });
      if (visCmds.length > 0 && !(await this.execLayoutCommands(layoutName, visCmds, after))) {
        return false;
      }
    }

    return !this.closed && currentLayoutName() === layoutName;
  }

  async restorePendingOnStartup(layoutName, after) {
    if (this.closed || !layoutName || currentLayoutName() !== layoutName) return false;
    let tree = null;
    try { tree = layout(); } catch { tree = null; }
    if (!tree) return false;

    const hasSib = this.siblingManager?.hasSaved?.(layoutName) ?? false;
    const hasWidth = this.widthManager?.hasSaved?.(layoutName) ?? false;
    const hasVis = this.visibilityManager?.hasSaved?.(layoutName) ?? false;
    const displayTarget = resolveRightDisplayBlock(tree, {
      hostBlockId: this.hostId,
      rightId: this.railNodeId,
      explicitDisplayId: this.explicitDisplayBlockId,
    });
    const displayBlockId = displayTarget?.blockId ?? null;
    const displayH = displayBlockId ? this.readBlockHeightPx(displayBlockId, tree) : 0;
    const hostH = this.rail.block ? this.readBlockHeightPx(this.rail.block, tree) : 0;

    if (!hasSib && !hasWidth && !hasVis && displayH === 0 && hostH === 0) {
      return true;
    }

    const ok = await this.restoreRightRailStateAsync(layoutName, after);
    if (ok) {
      this.appliedBlockPx = 0;
      this.cardHeightPx = 0;
      this.topSpacerPx = 0;
      this.activeDisplayBlockId = null;
      this.notifyDisplays();
    }
    return ok;
  }

  async collapseRightRailAsync(layoutName, after) {
    this.screenText = null;
    this.screenTerminal = null;
    this.widenedCeilingKey = null;
    this.widenedCeilingPx = null;
    this.rightVisibleForKey = null;
    this.rightTopMeasure = null;
    const wasBottom = this.renderTarget === "bottom";
    this.renderTarget = "right";
    this.rail.setEffectivePlace(this.place);
    this.appliedBlockPx = 0;
    this.cardHeightPx = 0;
    this.topSpacerPx = 0;
    const ok = await this.restoreRightRailStateAsync(layoutName, after);
    this.activeDisplayBlockId = null;
    if (ok) this.needsCollapse = false;
    if (wasBottom) {
      try { this.hostCx?.notify?.(); } catch { /* ignore */ }
    }
    this.notifyDisplays();
    return ok;
  }

  async enterBottomFallback(reason, layoutName, after = null) {
    await this.restoreRightRailStateAsync(layoutName, after, { collapseHostBlock: false });
    if (this.closed || !this.rail.ownsBlock() || (layoutName && currentLayoutName() !== layoutName)) return;
    this.activeDisplayBlockId = null;
    this.ownBlockInRight = false;
    const switched = this.renderTarget !== "bottom";
    this.renderTarget = "bottom";
    this.rail.setEffectivePlace("bottom");
    this.syncViewport();
    const shown = this.rail.shownSurfaces(this.readContext());
    this.rail.syncSize(shown);
    this.recordPlaceDecision("fallback", reason);
    if (switched) {
      try { this.hostCx?.notify?.(); } catch { /* ignore */ }
      this.notifyDisplays();
    }
  }

  shouldRenderDisplay(displayBlockId) {
    if (this.closed || this.place !== "right" || this.renderTarget !== "right" || !this.startupRestored) return false;
    if (!this.activeDisplayBlockId || !displayBlockId || this.activeDisplayBlockId !== displayBlockId) return false;
    return this.rail.shownSurfaces(this.readContext()).length > 0;
  }

  renderDisplayBlock(displayBlockId) {
    const context = this.readContext();
    const shown = this.rail.shownSurfaces(context);
    if (shown.length === 0 || this.renderTarget !== "right" || !this.startupRestored) {
      return div().id(displayBlockId || DEFAULT_DISPLAY_BLOCK_NODE).size_full();
    }
    return this.renderRightBlock(context, shown, displayBlockId || DEFAULT_DISPLAY_BLOCK_NODE);
  }

  async close() {
    this.closed = true;
    if (this.isDisplay) {
      if (this.displayEntry) this.displayEntry.closed = true;
      getHub().unregisterDisplay(this.displayBlockId, this.displayEntry);
      return;
    }
    this.setIdle(false);
    this.wakeSync();
    try { this.watchTimer?.cancel?.(); } catch { /* the timer then ends on its own */ }
    this.watchTimer = null;
    if (this.place === "right") {
      // Never run layout.* restore commands or discard saved records inside close():
      // on layout.switch those queued commands would run on the incoming layout while the
      // outgoing layout's state file already saved the temporary values, and on app quit
      // discarding records would prevent restoration on the next launch. The outgoing layout
      // restores from its kept records the next time it loads.
      getHub().unregisterHost(this.hostId, this);
    }
    if (this.rail) await this.rail.close();
  }

  // Render records whether the rail is closed; leaving that state wakes a waiting watch.
  setIdle(idle) {
    this.idle = idle;
    if (!idle) this.wakeSync();
  }

  readContext() {
    return {
      spaces: spaces(),
      panes: panes(),
      agents: agents(),
      focused: focused(),
      terminals: terminals(),
      machines: machines(),
    };
  }

  connectAnyway(handle, cx) {
    if (typeof this.makeLink !== "function") return false;
    return Boolean(this.rail.connectAnyway({
      makeLink: this.makeLink,
      handle,
      spawn: (work) => cx.spawn((cx) => work({
        sleep: (ms) => cx.sleep(ms),
        deadline: this.makeDeadline(cx),
        notify: () => this.notifyAll(cx),
      })),
    }));
  }

  readViewport() {
    let width = null;
    let height = null;
    try {
      const size = globalThis.window?.viewport_size?.();
      if (typeof size?.width === "number" && Number.isFinite(size.width) && size.width > 0) {
        width = size.width;
      }
      if (typeof size?.height === "number" && Number.isFinite(size.height) && size.height > 0) {
        height = size.height;
      }
    } catch { /* viewport_size unavailable outside a live host call */ }

    let zoom;
    try {
      const s = settings();
      if (typeof s?.zoom === "number" && Number.isFinite(s.zoom) && s.zoom > 0) zoom = s.zoom;
    } catch { /* settings unavailable */ }

    let barsPx;
    try {
      barsPx = layoutVerticalOverhead(layout(), this.rail.block);
    } catch { /* layout unavailable */ }

    let titlebarPx;
    try {
      const win = herdrWindow();
      if (win) {
        titlebarPx = 0;
        if (win.titlebar === "system" && !win.fullscreen) {
          if (win.platform === "macos") titlebarPx = 28;
          else if (win.platform === "windows") titlebarPx = 32;
        }
      }
    } catch { /* window metadata unavailable */ }

    return { width, height, zoom, barsPx, titlebarPx };
  }

  readRightWidthPx(layoutTree = null) {
    try {
      const tree = layoutTree ?? layout();
      return rightPixelWidth(tree, this.railNodeId) ?? 0;
    } catch {
      return 0;
    }
  }

  currentZoom() {
    try {
      const z = settings()?.zoom;
      if (typeof z === "number" && Number.isFinite(z) && z > 0) return z;
    } catch { /* settings unavailable */ }
    return 1;
  }

  rightTopMeasureTag(context, shown, hairline, zoom, rightWidthPx) {
    if (!Array.isArray(shown) || shown.length !== 1 || !isTwoColumnSurface(shown[0])) return null;
    const single = shown[0];
    const pending = this.rail.pendingState(single.token);
    const pendingTag = pending ? (pending.stale ? "stale" : "wait") : "none";
    const closedTag = this.rail.isClosedSurface(single.id, context) ? "1" : "0";
    const errTag = `${this.rail.surfaces.error ? "1" : "0"}:${single.error ? "1" : "0"}`;
    const zTag = Math.round((zoom || 1) * 1000);
    const wTag = Math.round(rightWidthPx || 0);
    return `${single.token}:${single.generation}:${hairline ? "h" : "p"}:${zTag}:${wTag}:${closedTag}:${pendingTag}:${errTag}`;
  }

  updateRightTopMeasure(tag, size, cx = null) {
    if (!tag || !size) return;
    const width = typeof size.width === "number" && Number.isFinite(size.width) ? size.width : 0;
    const height = typeof size.height === "number" && Number.isFinite(size.height) && size.height >= 0 ? size.height : -1;
    if (width <= 0 || height < 0) return;
    const prev = this.rightTopMeasure;
    const changed = !prev || prev.tag !== tag || Math.abs(prev.height - height) >= 0.5 || Math.abs(prev.width - width) >= 1;
    this.rightTopMeasure = { tag, width, height };
    if (changed) {
      this.wakeSync();
      try { cx?.notify?.(); } catch { /* ignore */ }
      this.notifyDisplays();
    }
  }

  syncViewport() {
    return this.rail.setViewport(this.readViewport());
  }

  async readScreenText(address) {
    if (!address) return null;
    try {
      const res = await hc(["read", address, "--json"]);
      if (!res || res.code !== 0 || typeof res.stdout !== "string") return null;
      const parsed = JSON.parse(res.stdout);
      return typeof parsed?.text === "string" ? parsed.text : null;
    } catch {
      return null;
    }
  }

  async syncRightRail(after) {
    if (this.closed || !this.rail.ownsBlock() || this.place !== "right") return;

    const layoutName = currentLayoutName();
    if (!layoutName) return;
    this.activeLayoutName = layoutName;

    // Restore any records left by an earlier layout switch or app restart BEFORE new cards read
    // or mutate this layout.
    if (!this.startupRestored) {
      const ok = await this.restorePendingOnStartup(layoutName, after);
      if (!ok || this.closed || !this.rail.ownsBlock() || currentLayoutName() !== layoutName) return;
      this.startupRestored = true;
    }

    const context = this.readContext();
    const shown = this.rail.shownSurfaces(context);
    // A notice with no card opens no block: the rail under the terminal has the same rule.
    const active = shown.length > 0;

    let layoutTree = null;
    try { layoutTree = layout(); } catch { layoutTree = null; }

    if (!active) {
      await this.collapseRightRailAsync(layoutName, after);
      return;
    }
    this.needsCollapse = true;

    const curShownKey = shownKey(shown);
    const target = resolveRightDisplayBlock(layoutTree, {
      hostBlockId: this.hostId,
      rightId: this.railNodeId,
      explicitDisplayId: this.explicitDisplayBlockId,
    });
    if (!target) {
      this.failedDisplayAttempt = null;
      this.rail.setDisplayBlock(null);
      await this.enterBottomFallback("no_right_block", layoutName, after);
      return;
    }

    const displayBlockId = target.blockId;
    this.rail.setDisplayBlock(displayBlockId);
    this.ownBlockInRight = target.ownBlock;

    const hub = getHub();
    if (!target.ownBlock) {
      const displayReady = hub.hasDisplay(displayBlockId, this.hostId);
      if (shouldKeepFailedDisplayFallback(this.failedDisplayAttempt, { layoutName, displayBlockId, displayReady })) {
        await this.enterBottomFallback("right_show_failed", layoutName, after);
        return;
      }
      if (this.failedDisplayAttempt) {
        this.failedDisplayAttempt = null;
      }
    } else {
      this.failedDisplayAttempt = null;
    }

    if (this.siblingManager && layoutName) {
      this.siblingManager.observe(layoutName, layoutTree, { currentLayout: layoutName });
    }
    const modHiddenIds = this.siblingManager && layoutName
      ? this.siblingManager.modHiddenIds(layoutName)
      : new Set();
    const ownerTouchedPanel = this.siblingManager && layoutName
      ? this.siblingManager.hadManualVisibilityChange(layoutName)
      : false;
    if (this.visibilityManager && layoutName) {
      this.visibilityManager.observe(layoutName, layoutTree, { modHiddenIds, ownerTouchedPanel, currentLayout: layoutName });
    }

    const rightNodeBefore = findLayoutNode(layoutTree, this.railNodeId);
    if (rightNodeBefore && !rightNodeBefore.hidden) {
      this.rightVisibleForKey = curShownKey;
    }

    // If the owner manually hid `right` while cards were already showing, do not fight them:
    // fall back to drawing under the terminal so the open question stays visible and answerable.
    const ownerHidVisibleRight = Boolean(
      rightNodeBefore?.hidden
      && this.rightVisibleForKey === curShownKey
      && !this.visibilityManager?.savedFor?.(layoutName)?.rightWasHidden,
    );
    if (ownerHidVisibleRight && !target.ownBlock) {
      await this.enterBottomFallback("right_hidden_by_owner", layoutName, after);
      return;
    }

    // If an intermediate container on the path from `right` to the display (for example `right-panels`)
    // is hidden or inactive, do not reveal `right` or use the unreachable display: fall back under the terminal.
    if (!canRevealDisplayPath(rightNodeBefore, displayBlockId)) {
      if (!target.ownBlock) {
        await this.enterBottomFallback("right_parent_hidden", layoutName, after);
      }
      return;
    }

    const visCmds = [];
    const vis = this.visibilityManager && layoutName
      ? this.visibilityManager.ensureVisible({
        layoutName,
        layoutTree,
        rightId: this.railNodeId,
        displayBlockId,
        modHiddenIds,
        runFn: (name, args) => visCmds.push([name, args]),
        currentLayout: layoutName,
      })
      : { changed: false, blockedByOwner: false };

    if (vis.blockedByOwner && !target.ownBlock) {
      await this.enterBottomFallback("right_hidden_by_owner", layoutName, after);
      return;
    }

    if (visCmds.length > 0) {
      const ok = await this.execLayoutCommands(layoutName, visCmds, after);
      if (!ok || this.closed || !this.rail.ownsBlock() || currentLayoutName() !== layoutName) return;
      if (this.rail.shownSurfaces(this.readContext()).length === 0) {
        await this.collapseRightRailAsync(layoutName, after);
        return;
      }
      try { layoutTree = layout(); } catch { layoutTree = null; }
    }

    if (vis.changed) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const rn0 = findLayoutNode(layoutTree, this.railNodeId);
        if (rn0 && isPathVisible(rn0, displayBlockId) && (target.ownBlock || hub.hasDisplay(displayBlockId, this.hostId))) {
          break;
        }
        const waitTimer = typeof after === "function" ? after(RESIZE_SETTLE_MS) : null;
        if (!target.ownBlock && !hub.hasDisplay(displayBlockId, this.hostId)) {
          await hub.waitForDisplay(displayBlockId, waitTimer, this.hostId);
          try { waitTimer?.cancel?.(); } catch { /* ignore */ }
        } else if (waitTimer) {
          await waitTimer;
        }
        if (this.closed || !this.rail.ownsBlock()) return;
        if (currentLayoutName() !== layoutName) return;
        if (this.rail.shownSurfaces(this.readContext()).length === 0) {
          await this.collapseRightRailAsync(layoutName, after);
          return;
        }
        try { layoutTree = layout(); } catch { layoutTree = null; }
      }
    }

    try { layoutTree = layout(); } catch { layoutTree = null; }
    const rnAfter = findLayoutNode(layoutTree, this.railNodeId);
    if (!target.ownBlock && rnAfter && isPathVisible(rnAfter, displayBlockId) && !hub.hasDisplay(displayBlockId, this.hostId)) {
      const waitTimer = typeof after === "function" ? after(RESIZE_SETTLE_MS) : null;
      await hub.waitForDisplay(displayBlockId, waitTimer, this.hostId);
      try { waitTimer?.cancel?.(); } catch { /* ignore */ }
      if (this.closed || !this.rail.ownsBlock()) return;
      if (currentLayoutName() !== layoutName) return;
      if (this.rail.shownSurfaces(this.readContext()).length === 0) {
        await this.collapseRightRailAsync(layoutName, after);
        return;
      }
      try { layoutTree = layout(); } catch { layoutTree = null; }
    }

    const rnReady = findLayoutNode(layoutTree, this.railNodeId);
    const pathVisible = Boolean(rnReady && isPathVisible(rnReady, displayBlockId));
    const readyVp = this.readViewport();
    const readyBounds = readyVp.width > 0 && readyVp.height > 0
      ? computeLayoutBounds(layoutTree, readyVp.width, readyVp.height, this.currentZoom(), readyVp.titlebarPx ?? 0)
      : null;
    const readyDisplayBounds = readyBounds?.get(displayBlockId) ?? null;
    const hasDisplayBounds = Boolean(readyDisplayBounds && readyDisplayBounds.w > 0);
    const canShowInRight = Boolean(
      pathVisible && hasDisplayBounds && (target.ownBlock || hub.hasDisplay(displayBlockId, this.hostId)),
    );
    if (!canShowInRight) {
      if (!target.ownBlock) {
        if (pathVisible && hasDisplayBounds) {
          this.failedDisplayAttempt = { layoutName, displayBlockId };
        }
        await this.enterBottomFallback(
          !pathVisible ? "right_parent_hidden" : (!hasDisplayBounds ? "no_right_bounds" : "right_show_failed"),
          layoutName,
          after,
        );
      }
      return;
    }

    // Active surfaces: inspect pane, fetch screen text if lone pane, recheck layout/space/surfaces
    // after the async read, apply width rule (pixel `right` only), shrink fixed panels if needed,
    // then size the display block.
    const measureAndPlace = async () => {
      const startLayout = currentLayoutName();
      if (startLayout !== layoutName) return { aborted: true };
      const ctx = this.readContext();
      const curShown = this.rail.shownSurfaces(ctx);
      if (curShown.length === 0) return { empty: true };
      const beforeId = syncIdentity({ layoutName: startLayout, context: ctx, shown: curShown });

      const paneCheck = inspectActivePane({
        spaces: ctx.spaces,
        panes: ctx.panes,
        terminals: ctx.terminals,
        shown: curShown,
        machine: this.rail.machine,
      });
      let text = null;
      if (paneCheck.ok && paneCheck.terminal) {
        text = await this.readScreenText(paneCheck.terminal);
        if (this.closed || !this.rail.ownsBlock()) return { aborted: true };
        const afterLayout = currentLayoutName();
        const afterCtx = this.readContext();
        const afterShown = this.rail.shownSurfaces(afterCtx);
        if (afterShown.length === 0) return { empty: true };
        const afterId = syncIdentity({ layoutName: afterLayout, context: afterCtx, shown: afterShown });
        if (!sameSyncIdentity(beforeId, afterId)) return { stale: true };
        const afterPane = inspectActivePane({
          spaces: afterCtx.spaces,
          panes: afterCtx.panes,
          terminals: afterCtx.terminals,
          shown: afterShown,
          machine: this.rail.machine,
        });
        if (!afterPane.ok || afterPane.terminal !== paneCheck.terminal) return { stale: true };
        this.screenText = text;
        this.screenTerminal = paneCheck.terminal;
      } else {
        this.screenText = null;
        this.screenTerminal = null;
      }

      const freshLayout = currentLayoutName();
      const freshCtx = this.readContext();
      const freshShown = this.rail.shownSurfaces(freshCtx);
      if (freshShown.length === 0) return { empty: true };
      const freshId = syncIdentity({ layoutName: freshLayout, context: freshCtx, shown: freshShown });
      if (!sameSyncIdentity(beforeId, freshId)) return { stale: true };

      let tree = null;
      try { tree = layout(); } catch { tree = null; }
      let curSettings = null;
      try { curSettings = settings(); } catch { curSettings = null; }
      const curVp = this.readViewport();
      const curZoom = typeof curSettings?.zoom === "number" && curSettings.zoom > 0 ? curSettings.zoom : 1;
      const curHairline = isHairline();
      const curRightPx = this.readRightWidthPx(tree);
      const firstSurface = freshShown[0] ?? null;
      const firstPending = firstSurface ? this.rail.pendingState(firstSurface.token) : null;
      const hasClosedLine = firstSurface ? this.rail.isClosedSurface(firstSurface.id, freshCtx) : false;
      const expectedTopTag = this.rightTopMeasureTag(freshCtx, freshShown, curHairline, curZoom, curRightPx);
      const measuredTop = expectedTopTag && this.rightTopMeasure?.tag === expectedTopTag
        ? { width: this.rightTopMeasure.width, height: this.rightTopMeasure.height }
        : null;
      const siblingState = this.siblingManager && freshLayout
        ? this.siblingManager.stateFor(freshLayout, tree)
        : null;

      const placement = computePlacement({
        layoutTree: tree,
        viewport: curVp,
        settings: curSettings,
        titlebarPx: curVp.titlebarPx ?? 0,
        spaces: freshCtx.spaces,
        panes: freshCtx.panes,
        terminals: freshCtx.terminals,
        shown: freshShown,
        machine: this.rail.machine,
        screenText: text,
        blockId: displayBlockId,
        rightId: this.railNodeId,
        siblingState,
        hairline: curHairline,
        measuredTop,
        hasClosedLine,
        hasPendingBanner: Boolean(firstPending),
        pendingStale: Boolean(firstPending?.stale),
        surfacesError: this.rail.surfaces.error ?? null,
      });
      return {
        empty: false,
        aborted: false,
        stale: false,
        identity: freshId,
        ctx: freshCtx,
        curShown: freshShown,
        tree,
        curSettings,
        curVp,
        curZoom,
        placement,
      };
    };

    let state = await measureAndPlace();
    if (state.aborted) return;
    if (state.stale) {
      this.wakeSync();
      return;
    }
    if (state.empty) {
      await this.collapseRightRailAsync(layoutName, after);
      return;
    }

    if (!state.placement.inRightRail || state.placement.cardHeightPx <= 0) {
      if (!target.ownBlock) {
        await this.enterBottomFallback(
          state.placement.reason || "no_right_room",
          layoutName,
          after,
        );
        return;
      }
      this.recordPlaceDecision(state.placement.mode, state.placement.reason);
      const fallbackH = this.rail.twoColumnHeightPx() || 270;
      this.applyBlockHeight(displayBlockId, fallbackH, fallbackH, 0, state.tree);
      return;
    }

    const key = shownKey(state.curShown);
    if (key !== this.widenedCeilingKey) {
      this.widenedCeilingKey = key;
      this.widenedCeilingPx = null;
    }

    // Apply right-rail widening in both exact and fallback modes ONLY when `right` has an explicit
    // pixel size (never widen a weighted `right` node).
    if (this.widthManager && layoutName) {
      for (let pass = 0; pass < 2; pass += 1) {
        const curRightNode = findLayoutNode(state.tree, this.railNodeId);
        const curRightPx = rightPixelWidth(state.tree, this.railNodeId);
        if (!curRightNode || curRightNode.hidden || curRightPx === null) break;
        const baseRightPx = this.widthManager.baselinePx(layoutName, this.railNodeId, curRightPx);

        // Remember a cross-tick backoff ceiling if a widened screen ever wrapped past 2 lines.
        if (
          Math.round(curRightPx) > baseRightPx
          && state.placement.knownCols > 0
          && state.placement.termInner?.gridW > 0
          && state.placement.nextItems.some((item) => item.currentVisualLines > 2)
        ) {
          const cellW = state.placement.termInner.gridW / state.placement.knownCols;
          const stepBack = Math.max(baseRightPx, Math.round(curRightPx) - Math.max(1, Math.ceil(cellW / state.curZoom)));
          this.widenedCeilingPx = this.widenedCeilingPx === null
            ? stepBack
            : Math.min(this.widenedCeilingPx, stepBack);
        }

        const targetRightPx = computeSafeRightWidth({
          baseRightPx,
          currentRightPx: curRightPx,
          rightMaxPx: curRightNode.max ?? 900,
          ceilingCapPx: this.widenedCeilingPx,
          zoom: state.curZoom,
          mainBounds: state.placement.mainBounds,
          termInner: state.placement.termInner,
          cols: state.placement.knownCols,
          tabPaneCount: state.placement.tabPaneCount,
          nextItems: state.placement.nextItems,
          surfaceRowTexts: extractSurfaceRowTexts(state.curShown),
        });
        const applied = this.widthManager.apply({
          layoutName,
          rightId: this.railNodeId,
          layoutTree: state.tree,
          pixelSized: true,
          currentRightPx: curRightPx,
          targetPx: targetRightPx,
          active: true,
          currentLayout: layoutName,
        });
        if (!applied.resized) break;
        if (typeof after === "function") await after(RESIZE_SETTLE_MS);
        if (this.closed || !this.rail.ownsBlock()) return;
        state = await measureAndPlace();
        if (state.aborted) return;
        if (state.stale) {
          this.wakeSync();
          return;
        }
        if (state.empty) {
          await this.collapseRightRailAsync(layoutName, after);
          return;
        }
      }
    }

    // Recheck layout, space, and shown surfaces right before applying geometry.
    const finalLayout = currentLayoutName();
    const finalCtx = this.readContext();
    const finalShown = this.rail.shownSurfaces(finalCtx);
    if (finalShown.length === 0) {
      await this.collapseRightRailAsync(layoutName, after);
      return;
    }
    const finalId = syncIdentity({ layoutName: finalLayout, context: finalCtx, shown: finalShown });
    if (!sameSyncIdentity(state.identity, finalId)) {
      this.wakeSync();
      return;
    }
    const finalTree = (() => { try { return layout(); } catch { return null; } })();
    const finalRight = findLayoutNode(finalTree, this.railNodeId);
    const finalPathVisible = Boolean(finalRight && isPathVisible(finalRight, displayBlockId));
    const finalVp = this.readViewport();
    const finalBounds = finalTree && finalVp.width > 0 && finalVp.height > 0
      ? computeLayoutBounds(finalTree, finalVp.width, finalVp.height, this.currentZoom(), finalVp.titlebarPx ?? 0)
      : null;
    const finalDisplayBounds = finalBounds?.get(displayBlockId) ?? null;
    const finalHasBounds = Boolean(finalDisplayBounds && finalDisplayBounds.w > 0);
    if (!finalPathVisible || !finalHasBounds) {
      if (!target.ownBlock) {
        await this.enterBottomFallback(!finalPathVisible ? "right_parent_hidden" : "no_right_bounds", layoutName, after);
      }
      return;
    }
    if (!target.ownBlock && !hub.hasDisplay(displayBlockId, this.hostId)) {
      await this.enterBottomFallback("right_show_failed", layoutName, after);
      return;
    }

    if (!state.placement.inRightRail || state.placement.cardHeightPx <= 0) {
      if (!target.ownBlock) {
        await this.enterBottomFallback(
          state.placement.reason || "no_right_room",
          layoutName,
          after,
        );
        return;
      }
    }

    const wasBottom = this.renderTarget === "bottom";
    this.renderTarget = "right";
    this.activeDisplayBlockId = displayBlockId;
    this.rail.setEffectivePlace("right");
    if (!target.ownBlock && this.rail.block && this.readBlockHeightPx(this.rail.block, state.tree) !== 0) {
      run("layout.resize", { id: this.rail.block, px: 0 });
    }

    if (this.siblingManager && layoutName) {
      this.siblingManager.apply({
        layoutName,
        layoutTree: state.tree,
        siblingResizes: state.placement.siblingResizes,
        hideSiblings: state.placement.hideSiblings,
        showSiblings: state.placement.showSiblings,
        currentLayout: layoutName,
      });
    }

    this.recordPlaceDecision(state.placement.mode, state.placement.reason);
    this.applyBlockHeight(
      displayBlockId,
      state.placement.blockHeightPx,
      state.placement.cardHeightPx,
      state.placement.topSpacerPx,
      state.tree,
    );
    if (wasBottom) {
      try { this.hostCx?.notify?.(); } catch { /* ignore */ }
    }
    this.notifyDisplays();
  }

  updateRailWidth(width) {
    if (typeof width !== "number" || !Number.isFinite(width) || width <= 0) return false;
    const zoom = this.rail.viewport.zoom;
    const prevNarrow = isNarrowRail(this.railWidthPx, zoom);
    this.railWidthPx = width;
    const nextNarrow = isNarrowRail(this.railWidthPx, zoom);
    return prevNarrow !== nextNarrow;
  }

  surfaceEnv(surface, t, hairline = false) {
    let mono = "JetBrains Mono";
    try {
      const f = settings()?.font_family;
      if (typeof f === "string" && f) mono = f;
    } catch { /* settings unavailable */ }
    const base = this.rail.surfaceHandlers(surface);
    const wrapCx = (cx) => ({ notify: () => this.notifyAll(cx) });
    const at = { surfaceId: surface.id, token: surface.token };
    const handlers = {
      ...base,
      onButton: (componentId, generation, cx) => {
        const spawner = this.hostCx ?? cx;
        spawner.spawn(async (taskCx) => {
          await this.rail.pressButton(at, componentId, generation, wrapCx(taskCx));
        });
      },
      onCheck: (componentId, checked, generation, cx) => base.onCheck(componentId, checked, generation, wrapCx(cx)),
      onPick: (componentId, value, generation, cx) => base.onPick(componentId, value, generation, wrapCx(cx)),
      onTab: (componentId, key, index, generation, cx) => base.onTab(componentId, key, index, wrapCx(cx)),
    };
    return {
      t, mono, hairline, shapes: HAIRLINE_SHAPES, scope: String(surface.token), generation: surface.generation,
      control: (key) => this.rail.controls.state(key),
      isFocused: (key) => this.rail.controls.isFocused(key),
      note: (componentId) => surface.notes.get(componentId) ?? null,
      ...handlers,
    };
  }

  editor(spec, entry) {
    const state = spec.slider
      ? SliderState.new(spec.slider)
      : spec.long
        ? TextareaState.new({ placeholder: spec.placeholder, value: spec.value, rows: 3 })
        : InputState.new({ placeholder: spec.placeholder, value: spec.value });
    this.rail.wireEditor(state, spec, entry);
    return state;
  }

  /** The box of one of the rail's own lines above a surface (the pending line, the closed mark). */
  lineBox(id, t, hairline = false) {
    const S = HAIRLINE_SHAPES;
    return v_flex().id(id).w_full().flex_none().gap(4)
      .when(hairline, (e) => e.px(S.padX).py(6).rounded(S.radius.card).border_1().border_color(t.border).bg(t.surface))
      .when(!hairline, (e) => e.px(10).py(6).rounded(10).border_1().border_color(t.input).bg(t.surface));
  }

  /** A status dot and its text, in the form of the rail's own lines. */
  lineStatus(dot, text, textColor, hairline = false) {
    const S = HAIRLINE_SHAPES;
    return h_flex().items_center().gap(hairline ? S.gap : 8)
      .child(div().w(hairline ? S.dot : 7).h(hairline ? S.dot : 7).flex_none().rounded_full().bg(dot))
      .child(div().min_w(0).text_size(hairline ? S.fontSize.body : 12).text_color(textColor).child(text));
  }

  /** The small button of the rail's own lines (Reconnect, Connect anyway, Dismiss). */
  lineButton(id, label, t, hairline, onClick) {
    const S = HAIRLINE_SHAPES;
    return hairline
      ? h_flex().id(id).flex_none().h(S.controlHeight).px(9)
        .items_center().justify_center().rounded(S.radius.control)
        .border_1().border_color(t.input).bg(t.raised)
        .text_size(S.fontSize.small).font_medium().text_color(t.foreground)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(label)
      : h_flex().id(id).flex_none().h(24).px(11)
        .items_center().justify_center().rounded_full()
        .border_1().border_color(t.input).bg(t.raised)
        .text_size(11).font_semibold().text_color(t.foreground)
        .cursor_pointer().hover((s) => s.bg(t.hover).border_color(t.accent))
        .on_click(onClick)
        .child(label);
  }

  pendingBanner(surface, pending, t, hairline = false) {
    if (!pending) return null;
    const reconnectTarget = pending.stale
      ? { token: surface.token, link: pending.link, pending }
      : null;
    const statusRow = pending.stale
      ? h_flex().w_full().items_center().justify_between().gap(8)
        .child(this.lineStatus(t.blocked, "No answer from the producer yet.", t.foreground, hairline).min_w(0).flex_1())
        .child(this.lineButton(`owner-rail-reconnect-${surface.token}`, "Reconnect", t, hairline, (_e, cx) => {
          if (this.rail.reconnect(reconnectTarget)) this.notifyAll(cx);
        }))
      : this.lineStatus(t.working, "Sending answer…", t.muted, hairline).w_full();

    return this.lineBox(`owner-rail-pending-${surface.token}`, t, hairline)
      .child(statusRow)
      .when(Boolean(pending.blocked), (e) => e.child(div().text_size(11).text_color(t.dim).child(pending.blocked)));
  }

  /** The mark above the card of a coordinator whose terminal is proven closed, with Dismiss; else null. */
  closedLine(surface, context, t, hairline = false) {
    if (!this.rail.isClosedSurface(surface.id, context)) return null;
    return this.lineBox(`owner-rail-closed-${surface.token}`, t, hairline)
      .child(h_flex().w_full().items_center().justify_between().gap(8)
        .child(this.lineStatus(t.dim, CLOSED_TEXT, t.muted, hairline).min_w(0).flex_1())
        .child(this.lineButton(`owner-rail-dismiss-${surface.token}`, "Dismiss", t, hairline, (_e, cx) => {
          if (this.rail.dismiss(surface.id, surface.token)) this.notifyAll(cx);
        })));
  }

  surfaceView(surface, t, allowPin, hairline = false) {
    const tree = surfaceTree(surface);
    const env = this.surfaceEnv(surface, t, hairline);
    // The drawn body (not a pinned header) is the area of the click rule (rail.js, inputArea), on a wrapper of its own.
    const area = inputArea(env);
    const withArea = (el) => (area.hasInput()
      ? v_flex().id(`owner-rail-legacy-body-${env.scope}`).w_full().on_mouse_down("left", area.onMouseDown).child(el)
      : el);
    const header = [];
    const body = [];
    if (surface.missing.length > 0) body.push(div().text_size(12).italic().text_color(t.dim).child(waitingText(surface.missing)));
    if (tree.root !== null) {
      const pinned = allowPin && tree.root.kind === "column" && !tree.root.unsupported && tree.root.children.length > 1 && tree.root.children[0].kind === "row";
      if (pinned) {
        const headerNotes = [];
        const headerEnv = {
          ...env,
          note: (componentId) => {
            const text = env.note(componentId);
            if (text) headerNotes.push(text);
            return null;
          },
        };
        header.push(drawNode(tree.root.children[0], headerEnv).w_full().flex_none());
        body.push(withArea(drawNode({ ...tree.root, children: tree.root.children.slice(1) }, area.env).w_full()));
        for (const text of headerNotes) body.push(div().text_size(11).text_color(t.dim).child(text));
      } else {
        let rootEl = drawNode(tree.root, area.env).w_full();
        if (tree.root.kind === "row" && tree.root.align === null) rootEl = rootEl.items_stretch();
        body.push(withArea(rootEl));
      }
    }
    if (tree.over) body.push(div().text_size(12).text_color(t.blocked).child(OVER_TEXT));
    return { header, body };
  }

  syncMeasuredHeight(key, chromePx) {
    if (this.topHeight === null || this.bodyHeight === null) return;
    this.rail.setContentHeight(chromePx + this.topHeight + this.bodyHeight, key);
  }

  /** Renders the one-column right-rail card block for `props.place === "right"`. */
  renderRightBlock(context, shown, rootId = "owner-rail") {
    const t = theme();
    const hairline = isHairline();
    const S = HAIRLINE_SHAPES;
    const m = oneColumnMetrics(hairline);
    const wrapWithSpacer = (cardEl) => (this.topSpacerPx > 0
      ? v_flex().id(rootId).size_full().min_h(0)
        .child(div().w_full().h(this.topSpacerPx).flex_none())
        .child(cardEl.w_full().flex_1().min_h(0))
      : cardEl.id(rootId).size_full().min_h(0));

    const frameRoot = v_flex()
      .w_full()
      .overflow_hidden()
      .text_color(t.foreground)
      .when(hairline, (e) => e.text_size(S.fontSize.body).rounded(S.radius.panel).bg(t.chrome).border_1().border_t(m.frameBorderTop).border_color(t.accent))
      .when(!hairline, (e) => e.text_size(13).rounded(12).bg(t.chrome).border_1().border_t(m.frameBorderTop).border_color(t.accent));

    const key = shownKey(shown);
    const single = shown.length === 1 ? shown[0] : null;
    const cardHeightDesigned = this.cardHeightPx > 0 ? this.cardHeightPx : 380;

    if (single !== null && isTwoColumnSurface(single)) {
      const zoom = this.currentZoom();
      const topTag = this.rightTopMeasureTag(context, shown, hairline, zoom, this.readRightWidthPx());
      const measuredTopPx = topTag && this.rightTopMeasure?.tag === topTag ? this.rightTopMeasure.height : null;
      const wholeScroll = shouldScrollWholeOneColumn({
        cardHeightPx: cardHeightDesigned,
        measuredTopPx,
        zoom,
        hairline,
      });
      const singlePending = this.rail.pendingState(single.token);
      const topItems = [];
      const closed = this.closedLine(single, context, t, hairline);
      if (closed) topItems.push(closed);
      if (this.rail.surfaces.error) topItems.push(div().text_size(12).text_color(t.blocked).child(this.rail.surfaces.error));
      if (single.error) topItems.push(div().text_size(12).text_color(t.blocked).child(single.error));
      let bodyEl;
      try {
        const built = buildOneColumnView(single, this.surfaceEnv(single, t, hairline), {
          independentScroll: !wholeScroll,
        });
        topItems.push(...built.top);
        bodyEl = built.body;
      } catch (failure) {
        bodyEl = div().w_full().p(8)
          .when(!wholeScroll, (e) => e.flex_1().min_h(0))
          .when(wholeScroll, (e) => e.flex_none())
          .text_size(12).text_color(t.blocked)
          .child(clipLine(`Surface ${single.id} could not be drawn: ${failure?.message ?? failure}`));
      }
      const banner = this.pendingBanner(single, singlePending, t, hairline);
      if (banner) topItems.push(banner);

      const top = v_flex().id(`owner-rail-onecol-top-${key}`).w_full().flex_none()
        .when(topItems.length > 0, (e) => e
          .px(m.topPadX)
          .py(m.topPadY)
          .gap(m.topGap)
          .border_b(m.topBorderBottom)
          .border_color(t.border)
          .children(topItems))
        .on_size_change((size, cx) => {
          this.updateRightTopMeasure(topTag, size, cx);
        });

      if (wholeScroll) {
        return wrapWithSpacer(
          frameRoot.child(
            v_flex().id(`owner-rail-onecol-scroll-${key}`).w_full().flex_1().min_h(0).overflow_y_scrollbar().mode("always")
              .child(top)
              .child(bodyEl),
          ),
        );
      }
      return wrapWithSpacer(frameRoot.child(top).child(bodyEl));
    }

    // Legacy single surface or multiple surfaces in one vertical scroll area.
    const items = [];
    if (this.rail.surfaces.error) items.push(div().text_size(12).text_color(t.blocked).child(this.rail.surfaces.error));
    for (let i = 0; i < shown.length; i += 1) {
      const surface = shown[i];
      if (i > 0) items.push(div().h(1).w_full().bg(t.border));
      const closed = this.closedLine(surface, context, t, hairline);
      if (closed) items.push(closed);
      const group = [];
      if (surface.error) group.push(div().text_size(12).text_color(t.blocked).child(surface.error));
      const banner = this.pendingBanner(surface, this.rail.pendingState(surface.token), t, hairline);
      if (banner) group.push(banner);
      try {
        if (isTwoColumnSurface(surface)) {
          const built = buildOneColumnView(surface, this.surfaceEnv(surface, t, hairline), { independentScroll: false });
          group.push(...built.top, built.body);
        } else {
          const { body } = this.surfaceView(surface, t, false, hairline);
          group.push(...body);
        }
      } catch (failure) {
        group.push(div().text_size(12).text_color(t.blocked).child(clipLine(`Surface ${surface.id} could not be drawn: ${failure?.message ?? failure}`)));
      }
      items.push(v_flex().id(`owner-rail-right-surface-${surface.token}`).w_full().flex_none().gap(6).children(group));
    }

    return wrapWithSpacer(
      frameRoot.child(
        v_flex().id(`owner-rail-right-scroll-${key}`).w_full().flex_1().min_h(0)
          .px(hairline ? S.padX : 10).py(8).gap(8).overflow_y_scrollbar()
          .children(items),
      ),
    );
  }

  siblingsSignature(layoutTree) {
    const target = resolveRightDisplayBlock(layoutTree, {
      hostBlockId: this.hostId ?? DEFAULT_BLOCK_NODE,
      rightId: this.railNodeId,
      explicitDisplayId: this.explicitDisplayBlockId,
    });
    const blockId = target?.blockId ?? this.rail.block ?? DEFAULT_BLOCK_NODE;
    const rightNode = findLayoutNode(layoutTree, this.railNodeId);
    const rightSig = rightNode
      ? `${rightNode.hidden ? "h" : "v"}:${rightNode.active ?? ""}:${rightNode.size?.px ?? "w"}`
      : "none";
    const pathNodes = rightNode ? findNodePath(rightNode, blockId) : null;
    const pathSig = Array.isArray(pathNodes)
      ? pathNodes.map((n) => `${n.id ?? ""}:${n.hidden ? "h" : "v"}:${n.active ?? ""}`).join(">")
      : "none";
    const parentInfo = findParentColumn(layoutTree, blockId);
    if (!parentInfo) return `${rightSig}|${pathSig}`;
    const sibs = (parentInfo.parent.children ?? [])
      .filter((c) => c && c.id !== blockId)
      .map((c) => `${c.id}:${c.hidden ? "h" : "v"}:${c.size?.px ?? "w"}:${c.min ?? ""}`)
      .join(",");
    return `${rightSig}|${pathSig}|${sibs}`;
  }

  render() {
    if (this.isDisplay) {
      const host = getHub().getHost(this.displayHostId);
      if (!host || host.closed || !host.shouldRenderDisplay(this.displayBlockId)) {
        return div().id(this.displayBlockId || DEFAULT_DISPLAY_BLOCK_NODE).size_full();
      }
      return host.renderDisplayBlock(this.displayBlockId);
    }

    this.syncViewport();
    const context = this.readContext();
    const shown = this.rail.syncContext(context);
    const notice = this.rail.notice;

    if (this.place === "right") {
      this.setIdle(shown.length === 0);
      let tree = null;
      try { tree = layout(); } catch { tree = null; }
      const layoutName = currentLayoutName();
      if (layoutName) this.activeLayoutName = layoutName;

      if (!this.startupRestored) {
        this.wakeSync();
        return div().id("owner-rail").size_full();
      }

      if (shown.length === 0) {
        this.lastRenderSig = "";
        if (this.needsCollapse) this.wakeSync();
        return div().id("owner-rail").size_full();
      }
      this.needsCollapse = true;

      const activeSpaceObj = context.spaces?.find?.((sp) => sp?.active);
      const activeSpace = activeSpaceObj?.id ?? "";
      const activeTab = activeSpaceObj?.tabs?.find?.((tb) => tb?.active)?.id ?? "";
      const paneSig = (context.panes ?? [])
        .filter((p) => p?.tab === activeTab)
        .map((p) => `${p.pane}:${p.terminal ?? ""}:${p.scroll ? (p.scroll.from_bottom > 0 ? "up" : "0") : "null"}`)
        .join("|");
      const surfSig = shown.map((s) => `${s.token}:${s.generation}`).join(",");
      const vp = this.readViewport();
      const vpSig = `${Math.round(vp.width ?? 0)}x${Math.round(vp.height ?? 0)}@${Math.round((vp.zoom ?? 1) * 1000)}:${isHairline() ? "h" : "p"}`;
      const sibSig = this.siblingsSignature(tree);
      const sig = `${surfSig}#${activeSpace}#${activeTab}#${paneSig}#${this.readRightWidthPx(tree)}#${sibSig}#${vpSig}#${this.renderTarget}`;
      if (sig !== this.lastRenderSig) {
        this.lastRenderSig = sig;
        this.wakeSync();
        this.notifyDisplays();
      }
      if (this.renderTarget === "right") {
        if (this.ownBlockInRight) {
          return this.renderRightBlock(context, shown, this.rail.block ?? DEFAULT_BLOCK_NODE);
        }
        return div().id("owner-rail").size_full();
      }
      // renderTarget === "bottom": fall through to draw cards under the terminal in work-main.
    } else {
      this.setIdle(shown.length === 0 && !notice);
    }

    if (shown.length === 0) {
      this.measuredKey = null;
      this.measuredPin = null;
      this.topHeight = null;
      this.bodyHeight = null;
      this.pinMeasureTag = null;
      this.lastPinHeight = null;
      this.twoColTopKey = null;
      this.twoColTopHeightPx = null;
      if (!notice) {
        return div().id("owner-rail").size_full()
          .on_size_change((size) => { this.updateRailWidth(size.width); });
      }
      const t = theme();
      const hairline = isHairline();
      const S = HAIRLINE_SHAPES;
      const noticeHandle = this.rail.linkHandle;
      const showConnectAnyway = typeof this.makeLink === "function" && this.rail.canConnectAnyway();
      const noticeBox = v_flex().id("owner-rail-notice").w_full().flex_none()
        .on_size_change((size) => {
          this.syncViewport();
          if (!this.rail.ownsBlock() || this.rail.shownSurfaces().length > 0 || !this.rail.notice) return;
          this.rail.setContentHeight((hairline ? HAIRLINE_CHROME_PX : CHROME_PX) + size.height, "notice");
        })
        .child(h_flex().w_full().items_center().justify_between().gap(8)
          .child(div().min_w(0).flex_1().text_size(hairline ? S.fontSize.body : 12).text_color(t.blocked).child(notice))
          .when(showConnectAnyway, (e) => e.child(this.lineButton("owner-rail-connect-anyway", "Connect anyway", t, hairline, (_e, cx) => {
            if (this.connectAnyway(noticeHandle, cx)) cx.notify();
          }))));
      return v_flex().id("owner-rail").size_full().min_h(0).overflow_hidden()
        .text_color(t.foreground)
        .when(hairline, (e) => e.text_size(S.fontSize.body).rounded(S.radius.panel).bg(t.chrome).border_1().border_color(t.border).py(8).px(S.padX))
        .when(!hairline, (e) => e.text_size(13).rounded(12).bg(t.chrome).border_1().border_color(t.input).pt(7).pb(8).px(12))
        .on_size_change((size) => { this.updateRailWidth(size.width); })
        .child(noticeBox);
    }

    const key = shownKey(shown);
    const single = shown.length === 1 ? shown[0] : null;
    const t = theme();
    const hairline = isHairline();
    const S = HAIRLINE_SHAPES;
    const narrow = isNarrowRail(this.railWidthPx, this.rail.viewport.zoom);

    if (single !== null && isTwoColumnSurface(single)) {
      this.measuredKey = null;
      this.measuredPin = null;
      this.topHeight = null;
      this.bodyHeight = null;
      this.pinMeasureTag = null;
      this.lastPinHeight = null;
      if (this.twoColTopKey !== key) {
        this.twoColTopKey = key;
        this.twoColTopHeightPx = null;
      }

      const zoom = this.rail.viewport.zoom;
      const railHeightPx = this.rail.twoColumnHeightPx();
      const chromePx = hairline ? 2 * S.border : CHROME_PX;
      const wholeScroll = shouldScrollWholeTwoColumn({
        railHeightPx,
        topHeightPx: this.twoColTopHeightPx,
        zoom,
        narrow,
        chromePx,
      });
      const leftMaxPx = narrow && !wholeScroll
        ? twoColumnLeftMaxPx({ railHeightPx, topHeightPx: this.twoColTopHeightPx, zoom, chromePx })
        : null;

      const singlePending = this.rail.pendingState(single.token);
      const topItems = [];
      const closed = this.closedLine(single, context, t, hairline);
      if (closed) topItems.push(closed);
      if (this.rail.surfaces.error) topItems.push(div().text_size(12).text_color(t.blocked).child(this.rail.surfaces.error));
      if (single.error) topItems.push(div().text_size(12).text_color(t.blocked).child(single.error));
      let bodyEl;
      try {
        const built = buildTwoColumnView(single, this.surfaceEnv(single, t, hairline), {
          narrow,
          independentScroll: !wholeScroll,
          leftMaxPx,
        });
        topItems.push(...built.top);
        bodyEl = built.body;
      } catch (failure) {
        bodyEl = div().w_full()
          .when(!wholeScroll, (e) => e.flex_1().min_h(0))
          .when(wholeScroll, (e) => e.flex_none())
          .text_size(12).text_color(t.blocked)
          .child(clipLine(`Surface ${single.id} could not be drawn: ${failure?.message ?? failure}`));
      }
      const banner = this.pendingBanner(single, singlePending, t, hairline);
      if (banner) topItems.push(banner);

      const top = v_flex().id(`owner-rail-twocol-top-${key}`).w_full().flex_none()
        .when(topItems.length > 0, (e) => hairline
          ? e.px(S.padX).py(6).gap(S.gap).border_b(S.border).border_color(t.border).children(topItems)
          : e.pb(6).gap(6).children(topItems))
        .on_size_change((size, cx) => {
          const boundsChanged = this.syncViewport();
          if (!this.rail.ownsBlock() || this.twoColTopKey !== key) return;
          if (this.rail.shownKey() !== key) return;
          const z = this.rail.viewport.zoom;
          const rH = this.rail.twoColumnHeightPx();
          const isNarrow = isNarrowRail(this.railWidthPx, z);
          const prevWhole = shouldScrollWholeTwoColumn({ railHeightPx: rH, topHeightPx: this.twoColTopHeightPx, zoom: z, narrow: isNarrow, chromePx });
          const prevLeftMax = isNarrow && !prevWhole ? twoColumnLeftMaxPx({ railHeightPx: rH, topHeightPx: this.twoColTopHeightPx, zoom: z, chromePx }) : null;
          this.twoColTopHeightPx = size.height;
          const nextWhole = shouldScrollWholeTwoColumn({ railHeightPx: rH, topHeightPx: this.twoColTopHeightPx, zoom: z, narrow: isNarrow, chromePx });
          const nextLeftMax = isNarrow && !nextWhole ? twoColumnLeftMaxPx({ railHeightPx: rH, topHeightPx: this.twoColTopHeightPx, zoom: z, chromePx }) : null;
          if (boundsChanged || prevWhole !== nextWhole || prevLeftMax !== nextLeftMax) cx.notify();
        });

      const root = v_flex().id("owner-rail").size_full().min_h(0).overflow_hidden()
        .text_color(t.foreground)
        .when(hairline, (e) => e.text_size(S.fontSize.body).rounded(S.radius.panel).bg(t.chrome).border_1().border_color(t.border))
        .when(!hairline, (e) => e.text_size(13).rounded(12).bg(t.chrome).border_1().border_color(t.input).pt(7).pb(8).px(12))
        .on_size_change((size, cx) => {
          const boundsChanged = this.syncViewport();
          const widthChanged = this.updateRailWidth(size.width);
          if (boundsChanged || widthChanged) cx.notify();
        });

      if (wholeScroll) {
        return root.child(
          v_flex().id(`owner-rail-twocol-scroll-${key}`).w_full().flex_1().min_h(0).overflow_y_scrollbar()
            .child(top)
            .child(bodyEl),
        );
      }
      return root.child(top).child(bodyEl);
    }

    this.twoColTopKey = null;
    this.twoColTopHeightPx = null;

    const singlePending = single ? this.rail.pendingState(single.token) : null;
    const pendingTag = singlePending ? (singlePending.stale ? "stale" : "wait") : "none";
    const singleClosed = single ? this.closedLine(single, context, t, hairline) : null;
    const nextPinMeasureTag = single ? `${single.token}:${pendingTag}:${singleClosed ? "closed" : "open"}` : null;
    if (this.pinMeasureTag !== nextPinMeasureTag) {
      this.pinMeasureTag = nextPinMeasureTag;
      this.lastPinHeight = null;
    }

    const allowPin = single !== null && this.rail.canPin(single.token, this.lastPinHeight);
    const pinTag = allowPin ? "pin" : "full";
    if (this.measuredKey !== key || this.measuredPin !== pinTag) {
      this.measuredKey = key;
      this.measuredPin = pinTag;
      this.topHeight = null;
      this.bodyHeight = null;
    }

    const topItems = [];
    const bodyItems = [];
    if (single !== null) {
      let header = [], body = [];
      try { ({ header, body } = this.surfaceView(single, t, allowPin, hairline)); } catch (failure) {
        body = [div().text_size(12).text_color(t.blocked).child(clipLine(`Surface ${single.id} could not be drawn: ${failure?.message ?? failure}`))];
      }
      const errors = [];
      if (this.rail.surfaces.error) errors.push(div().text_size(12).text_color(t.blocked).child(this.rail.surfaces.error));
      if (single.error) errors.push(div().text_size(12).text_color(t.blocked).child(single.error));
      const banner = this.pendingBanner(single, singlePending, t, hairline);
      if (allowPin) {
        if (singleClosed) topItems.push(singleClosed);
        topItems.push(...errors, ...header);
        if (banner) topItems.push(banner);
        bodyItems.push(...body);
      } else {
        if (singleClosed) bodyItems.push(singleClosed);
        bodyItems.push(...errors);
        if (banner) bodyItems.push(banner);
        bodyItems.push(...body);
      }
    } else {
      if (this.rail.surfaces.error) bodyItems.push(div().text_size(12).text_color(t.blocked).child(this.rail.surfaces.error));
      for (let i = 0; i < shown.length; i += 1) {
        const surface = shown[i];
        if (i > 0) bodyItems.push(div().h(1).w_full().bg(t.border));
        const closed = this.closedLine(surface, context, t, hairline);
        if (closed) bodyItems.push(closed);
        const items = [];
        if (surface.error) items.push(div().text_size(12).text_color(t.blocked).child(surface.error));
        const banner = this.pendingBanner(surface, this.rail.pendingState(surface.token), t, hairline);
        if (banner) items.push(banner);
        try {
          if (isTwoColumnSurface(surface)) {
            const built = buildTwoColumnView(surface, this.surfaceEnv(surface, t, hairline), { narrow, independentScroll: false });
            items.push(...built.top, built.body);
          } else {
            const { body } = this.surfaceView(surface, t, false, hairline);
            items.push(...body);
          }
        } catch (failure) {
          items.push(div().text_size(12).text_color(t.blocked).child(clipLine(`Surface ${surface.id} could not be drawn: ${failure?.message ?? failure}`)));
        }
        bodyItems.push(v_flex().id(`owner-rail-surface-${surface.token}`).w_full().flex_none().gap(6).children(items));
      }
    }

    const rootChromePx = hairline ? HAIRLINE_CHROME_PX : CHROME_PX;
    const top = v_flex().id(`owner-rail-top-${key}-${pinTag}`).w_full().flex_none()
      .when(topItems.length > 0, (e) => e.pb(6).gap(6).children(topItems))
      .on_size_change((size, cx) => {
        const boundsChanged = this.syncViewport();
        if (!this.rail.ownsBlock() || this.measuredKey !== key || this.measuredPin !== pinTag) return;
        if (this.rail.shownKey() !== key) return;
        if (allowPin && single) {
          this.lastPinHeight = size.height;
          if (!this.rail.canPin(single.token, size.height)) {
            if (size.height > MAX_PIN_PX) this.rail.unpinSurface(single.token);
            this.topHeight = null;
            this.bodyHeight = null;
            cx.notify();
            return;
          }
        }
        this.topHeight = size.height;
        this.syncMeasuredHeight(key, rootChromePx);
        if (boundsChanged) cx.notify();
      });

    const bodyMeasure = v_flex().id(`owner-rail-body-${key}-${pinTag}`).w_full().flex_none().gap(6)
      .on_size_change((size, cx) => {
        const boundsChanged = this.syncViewport();
        if (!this.rail.ownsBlock() || this.measuredKey !== key || this.measuredPin !== pinTag) return;
        if (this.rail.shownKey() !== key) return;
        if (allowPin && single && !this.rail.canPin(single.token, this.lastPinHeight)) return;
        this.bodyHeight = size.height;
        this.syncMeasuredHeight(key, rootChromePx);
        if (boundsChanged) cx.notify();
      })
      .children(bodyItems);

    const scroll = v_flex().id(`owner-rail-scroll-${key}-${pinTag}`).w_full().flex_1().min_h(0).overflow_y_scroll()
      .child(bodyMeasure);

    return v_flex().id("owner-rail").size_full().min_h(0).overflow_hidden()
      .text_color(t.foreground)
      .when(hairline, (e) => e.text_size(S.fontSize.body).rounded(S.radius.panel).bg(t.chrome).border_1().border_color(t.border).py(8).px(S.padX))
      .when(!hairline, (e) => e.text_size(13).rounded(12).bg(t.chrome).border_1().border_color(t.input).pt(7).pb(8).px(12))
      .on_size_change((size, cx) => {
        const boundsChanged = this.syncViewport();
        const widthChanged = this.updateRailWidth(size.width);
        const needsWidthNotify = widthChanged && this.rail.shownSurfaces().some((s) => isTwoColumnSurface(s));
        if (boundsChanged || needsWidthNotify) cx.notify();
      })
      .child(top)
      .child(scroll);
  }
}
