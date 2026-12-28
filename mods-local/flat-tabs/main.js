// flat-tabs: Herdr's shipped `tabs` mod (app 0.1.16) with flat tabs and a 2px underline on the
// active tab, as the earlier app's underline tab layout. The look follows Orca Tabs
// (github.com/mhenke/herdr-orca-mods, Apache-2.0); its own file needs the Orca layout
// (the `main` stack, the `orca-menu` mod), so this copy keeps the shipped behavior instead.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import * as herdrHost from "herdr";
import {
  spaces,
  machines,
  panes,
  terminals,
  run,
  openOverlay,
  closeOverlay,
  exec,
  hc,
  notify,
  theme,
  window,
  shared,
  setShared,
  layout,
  settings,
  props,
  keys,
  nextCommand,
  checking,
} from "herdr";
import { tabMenuItems, renderTabMenu } from "./tab-menu.js";
import { createCoordinatorClickBridge, dispatchCoordinatorRequest } from "./coordinator-click.js";
import { RAIL_MARKS, isFolded, railMark } from "./rail-mark.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../_lib/look.js";
import {
  sharedRoleSetRunner,
  helperCommandFromLayout,
  formatCoordinatorNotification,
  isSpaceReachable,
  COORDINATOR_BUSY_MESSAGE,
} from "../_lib/role-set-runner.js";
import { RAIL, pathShown, railPath, railClick, editorButtonState, EDITOR_COMMAND } from "./rail-buttons.js";
import { FEATURES_KEY } from "../_lib/editor/features.js";
import { OPEN_KEYS } from "../_lib/rail-open.js";
import { FOLD_KEY } from "../_lib/fold.js";
import { RAIL_RESIZE_KEY, planRailRestore } from "../_lib/rail-resize.js";
import {
  SIGNAL_SETTINGS_KEY,
  decodeSignalOpen,
  toggleSignalSetting,
} from "../_lib/rail-signal.js";
import { cancelDeferredPeeks, claimPeek, checkSignal } from "../_lib/rail-signal-host.js";
import { coordinatorOf, coordinatorTabId, coordinatorTooltip } from "../_lib/coordinator.js";
import { COORDINATOR_TAB_NAME, coordinatorTabRenames } from "../_lib/coordinator-tab-name.js";
import { coordinatorBadge } from "../_lib/coordinator-chip.js";
import {
  CHAT_MODE_PAIRS,
  asRecord,
  enterChatModePlan,
  exitChatModeCommands,
  isChatModeZoomedTab,
  pruneModePairs,
  toggleChatTarget,
} from "../_lib/chat-mode.js";

// Derived from an asset path prefix so `mod.clone` rewrites the self-popup and command name too.
const MOD_NAME = "mods/flat-tabs/".slice(5, -1);

// Per-click handoff from the short-lived tab menu popup copy to the persistent tab bar copy.
// Closing the popup cancels any `exec` started inside the popup's own generation, so the popup
// decides busy immediately on click, records a unique request id for accepted clicks, closes,
// and wakes the persistent bar via `nextCommand()` with that request id.
const coordinatorClicks = createCoordinatorClickBridge();

// The tabs that a bar sent the name "coordinator" to. At module level, so that a new bar copy
// (another layout) does not send one again. A new start of the app or the mod clears it.
const sentTabNames = new Set();

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.isCheck = checking();
    const p = props() ?? {};
    this.isMenu = Boolean(p.tabMenu);
    this.sleep = (ms) => cx.sleep(ms);
    this.detach = (fn) => cx.timer.after(0, () => fn(), { owner: null });
    if (this.isMenu) {
      this.at = 0;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    this.machines = [];
    this.startedAt = Date.now();
    this.hasMark = false;
    this.roleSet = sharedRoleSetRunner({ exec, onToast: (n) => notify(n), shared, setShared, sleep: this.sleep, detach: this.detach });
    this.roleSetOwner = Symbol("flat-tabs-bar");
    if (!this.isCheck) {
      this.refreshMachines(cx);
      cx.timer.every(15000, (timerCx) => this.refreshMachines(timerCx));
      cx.timer.every(60_000, (timerCx) => { if (this.hasMark) timerCx.notify(); });
      cx.spawn(async () => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "toggle-chat") {
            Promise.resolve(this.toggleChatMode()).catch(() => {});
            continue;
          }
          if (cmd === "toggle-signal-toast") {
            this.toggleSignal("toast");
            continue;
          }
          if (cmd === "toggle-signal-peek") {
            this.toggleSignal("peek");
            continue;
          }
          const signalTarget = decodeSignalOpen(cmd);
          if (signalTarget) {
            this.openSignal(signalTarget);
            continue;
          }
          const req = coordinatorClicks.take(cmd);
          // Fire without awaiting so each delivered click claims its own target
          // and never sits queued behind an earlier helper run.
          if (req) Promise.resolve(this.setCoordinator(req.spaceId, req.tabId, req.machine)).catch(() => {});
        }
      });
    }
  }

  close() {
    if (!this.isMenu) {
      this.roleSet?.releaseOwner(this.roleSetOwner);
    }
  }

  refreshMachines(cx) {
    if (this.isCheck) return;
    cx.spawn(async () => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) {
          this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary);
        }
      } catch {}
    });
  }

  isSpaceReachable(space) {
    return isSpaceReachable(space, machines(), this.machines);
  }

  setCoordinator(spaceId, tabId, machine) {
    return dispatchCoordinatorRequest({
      spaceList: spaces(),
      spaceId,
      tabId,
      machine,
      helper: helperCommandFromLayout(layout()),
      isReachable: (space) => this.isSpaceReachable(space),
      runner: this.roleSet,
      onToast: (n) => notify(n),
      owner: this.roleSetOwner,
    });
  }

  async toggleChatMode() {
    if (this.isCheck || this.togglingChat) return;
    this.togglingChat = true;
    try {
      const paneList = panes();
      const termList = terminals();
      const rawPairs = asRecord(shared(CHAT_MODE_PAIRS));
      const decision = toggleChatTarget({
        spaces: spaces(),
        panes: paneList,
        terminals: termList,
        focused: herdrHost.focused?.() ?? null,
        pairs: rawPairs,
      });
      if (decision.action === "none") {
        notify({ title: "Chat mode", body: decision.reason, level: "info" });
        return;
      }
      if (decision.action === "exit") {
        const cmds = exitChatModeCommands({
          chatPaneId: decision.chatPaneId,
          termPaneId: decision.termPaneId,
          terminal: decision.terminal,
          wasZoomed: Boolean(decision.wasZoomed),
          panes: paneList,
          terminals: termList,
        });
        const pruned = pruneModePairs(rawPairs, paneList, { keepOrphaned: true });
        const closesChat = decision.chatPaneId
          && cmds.some(([name, args]) => name === "pane.close" && args?.pane === decision.chatPaneId);
        if (closesChat) delete pruned[decision.chatPaneId];
        if (JSON.stringify(pruned) !== JSON.stringify(rawPairs)) {
          setShared(CHAT_MODE_PAIRS, pruned);
        }
        for (const [name, args] of cmds) run(name, args);
        return;
      }
      if (decision.needsTabSelect && decision.termPane?.tab) {
        run("tab.select", { id: decision.termPane.tab });
      }
      const plan = enterChatModePlan({ termPane: decision.termPane, panes: paneList, pairs: rawPairs });
      if (plan.kind === "focus") {
        run("pane.focus", { pane: plan.chatPane });
        return;
      }
      if (plan.kind === "zoom") {
        const livePairs = pruneModePairs(rawPairs, paneList, { keepOrphaned: true });
        if (livePairs[plan.chatPane]) {
          livePairs[plan.chatPane] = { ...livePairs[plan.chatPane], wasZoomed: Boolean(plan.wasZoomed) };
          setShared(CHAT_MODE_PAIRS, livePairs);
        }
        run("pane.zoom", { pane: plan.chatPane });
        return;
      }
      if (plan.kind !== "split" || typeof herdrHost.runResult !== "function") return;
      const res = await herdrHost.runResult("pane.split", {
        direction: "right",
        pane: plan.pane,
        mod: "chat-pane",
        props: plan.props,
      });
      const chatPaneId = typeof res?.pane === "string" && res.pane ? res.pane : null;
      if (!chatPaneId) {
        notify({ title: "Could not open chat mode", body: res?.error || "pane.split failed.", level: "error" });
        return;
      }
      const nowPanes = panes();
      if (!nowPanes.some((x) => x && x.pane === chatPaneId)) return;
      const livePairs = pruneModePairs(shared(CHAT_MODE_PAIRS), nowPanes, { keepOrphaned: true });
      livePairs[chatPaneId] = {
        chatPane: chatPaneId,
        termPane: plan.pane,
        terminal: plan.terminal,
        tab: plan.tab,
        wasZoomed: Boolean(plan.wasZoomed),
      };
      setShared(CHAT_MODE_PAIRS, livePairs);
      run("pane.zoom", { pane: chatPaneId });
    } finally {
      this.togglingChat = false;
    }
  }

  // A click on a right-rail button (railClick of rail-buttons.js). With a count mark, the open request
  // goes to the shared state before the layout commands run, so the panel mod chooses its page before
  // the open panel changes its marks (the seen list of Artifacts).
  clickRail(entry) {
    const root = layout();
    const layoutName = shared("layout");
    claimPeek();
    const spec = RAIL_MARKS[entry.mod];
    const click = railClick(root, entry, spec ? shared(spec.key) : null, Date.now(), this.startedAt, shared(FOLD_KEY));
    const plan = planRailRestore(root, click, shared(RAIL_RESIZE_KEY), layoutName);
    if (click.request) setShared(click.request.key, click.request.value);
    if (click.folds) setShared(FOLD_KEY, click.folds);
    if (plan.saved) setShared(RAIL_RESIZE_KEY, plan.saved);
    for (const [name, args] of plan.commands) run(name, args);
  }

  openSignal(target) {
    checkSignal(target);
  }

  toggleSignal(field) {
    const toggled = toggleSignalSetting(shared(SIGNAL_SETTINGS_KEY), field);
    if (!toggled) return;
    if (field === "peek") cancelDeferredPeeks();
    setShared(SIGNAL_SETTINGS_KEY, toggled.next);
    const label = field === "toast" ? "Walkr & Artifactr toasts" : "Walkr & Artifactr rail peek";
    notify({ title: `${label}: ${toggled.value ? "on" : "off"}`, level: "info" });
  }

  chooseMenuItem(i) {
    const p = props() ?? {};
    const it = tabMenuItems(p.target)[i];
    if (!it) return;
    closeOverlay(p.overlay);
    if (it[1] === "set-coordinator") {
      const runner = sharedRoleSetRunner({ exec, onToast: (n) => notify(n), shared, setShared, sleep: this.sleep, detach: this.detach });
      const machine = it[2].machine ?? null;
      const submitted = coordinatorClicks.submit({
        spaceId: it[2].space,
        tabId: it[2].id,
        machine,
        isBusy: () => {
          runner.pruneStale();
          return runner.isBusy();
        },
        onBusy: () => notify(
          formatCoordinatorNotification(
            { status: "busy", error: COORDINATOR_BUSY_MESSAGE },
            { machine },
          ),
        ),
      });
      if (submitted.accepted) {
        run(`${MOD_NAME}.${submitted.command}`);
      }
    } else {
      run(it[1], it[2]);
    }
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // A coordinator's tab that has only its number gets the name "coordinator", in every space and on
  // every machine. Only the bar does it (never the tab menu copy), one time for each tab.
  nameCoordinatorTabs(spaceList, terminalList, paneList) {
    if (this.isCheck) return;
    const send = coordinatorTabRenames(
      { spaces: spaceList, terminals: terminalList, panes: paneList, machines: machines() }, sentTabNames);
    for (const id of send) {
      sentTabNames.add(id);
      run("tab.rename", { id, name: COORDINATOR_TAB_NAME });
    }
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render(cx) {
    const t = theme();
    const hairline = isHairline();
    if (this.isMenu) {
      const p = props() ?? {};
      return renderTabMenu({
        target: p.target,
        overlay: p.overlay,
        at: this.at,
        handle: this.handle,
        t,
        bindings: keys(),
        hairline,
        shapes: S,
        onMove: (next, cx) => {
          this.at = next;
          cx.notify();
        },
        onChoose: (i) => this.chooseMenuItem(i),
        onClose: (id) => closeOverlay(id),
      });
    }
    const spaceList = spaces();
    const space = spaceList.find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    // The tab of the set coordinator of this space (../_lib/coordinator.js) shows a C mark after its
    // name. terminals() is read in this render, so a label change or the end of the terminal draws again.
    const paneList = panes();
    const terminalList = terminals();
    this.nameCoordinatorTabs(spaceList, terminalList, paneList);
    const modePairs = shared(CHAT_MODE_PAIRS);
    const coordinator = space ? coordinatorOf(space.id, terminalList) : null;
    const markTab = coordinator ? coordinatorTabId(space, coordinator, paneList) : null;
    const markTip = markTab ? coordinatorTooltip(coordinator, shown.find((x) => x.id === markTab)?.name ?? null) : null;
    const markSize = hairline ? 14 : 15;
    const coordinatorMark = (c) => coordinatorBadge(`tab-coordinator-${c.id}`, markSize, c.active ? (hairline ? t.foreground : t.accent) : t.muted, markTip, { round: !hairline });
    // The mark and its gap come out of the name's 170 px, so a marked tab with a long name is as wide
    // as without the mark; a short name leaves room, and that tab grows by the mark.
    const nameMax = (c) => (c.id === markTab ? 170 - markSize - (hairline ? S.gap : 6) : 170);
    const button = (id, label, action) => hairline
      ? div().id(id).size(S.controlHeight).flex_none().flex().items_center().justify_center().rounded(S.radius.control).text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop).on_click(action).child(label)
      : div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded_full().text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const lead = paneList.find(p => p.tab === c.id && p.program?.agent) ?? paneList.find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      const chatZoomed = c.zoomed && isChatModeZoomedTab(c.id, modePairs, paneList);
      const tabText = c.zoomed && !chatZoomed ? `${name} Z` : name;
      if (hairline) {
        const dotColor = c.status ? (t[c.status] ?? t.idle ?? t.dim) : (t.idle ?? t.dim);
        return h_flex().id(`tab-${c.id}`).h_full().px(S.padX).gap(S.gap).relative().items_center().flex_none().cursor_pointer().text_size(S.fontSize.body)
          // A rename or status dot on this or an earlier tab can push the active one out.
          .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
          .when(c.active, el => el.text_color(t.foreground).font_medium())
          .when(!c.active, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
          .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
          .on_mouse_up("left", () => {
            const from = this.pressed; this.pressed = null;
            if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
            else run("tab.select", { id: c.id });
          })
          .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: MOD_NAME, kind: "popup", width: 200, props: { tabMenu: true, target: { id: c.id, space: space.id, machine: space.machine ?? null } } }); })
          .child(div().size(S.dot).flex_none().rounded(S.radius.dot).bg(dotColor))
          .child(div().max_w(nameMax(c)).truncate().child(tabText))
          .when(c.id === markTab, el => el.child(coordinatorMark(c)))
          .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.muted).hover(s => s.text_color(t.foreground)).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(10))))
          .when(c.active, el => el.child(div().absolute().bottom(0).left(0).right(0).h(S.tabUnderline).bg(t.foreground)));
      }
      const pill = h_flex().h(26).px(12).gap(6).items_center().flex_none().rounded_full().border_1().text_size(12)
        .when(c.active, el => el.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_semibold())
        .when(!c.active, el => el.border_color(t.canvas).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(13).text_color(c.active ? t.accent : t.muted) : image(program.icon).size(13)))
        .child(div().max_w(nameMax(c)).truncate().child(tabText))
        .when(c.id === markTab, el => el.child(coordinatorMark(c)))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded_full().bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.accent).hover(s => s.opacity(0.8)).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(11))));
      return h_flex().id(`tab-${c.id}`).h_full().relative().items_center().flex_none().cursor_pointer()
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: MOD_NAME, kind: "popup", width: 200, props: { tabMenu: true, target: { id: c.id, space: space.id, machine: space.machine ?? null } } }); })
        .child(pill);
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(hairline ? S.padX : 12, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : (hairline ? S.padX : 12);
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      if (hairline) {
        return h_flex().id(`panel-${id}`).h(S.controlHeight).px(8).gap(4).flex_none().items_center().rounded(S.radius.chip).border_1().cursor_pointer()
          .text_size(S.fontSize.small)
          .when(on, el => el.bg(t.hover).border_color(t.hover).text_color(t.foreground).font_medium())
          .when(!on, el => el.border_color(t.border).text_color(t.foreground).hover(s => s.bg(t.hover)))
          .on_mouse_down("left", stop)
          .on_click(() => {
            if (on) run("layout.hide", { id: "panel" });
            else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
          }).child(label);
      }
      return h_flex().id(`panel-${id}`).h(26).px(11).gap(5).flex_none().items_center().rounded_full().border_1().cursor_pointer()
        .text_size(11.5)
        .when(on, el => el.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_semibold())
        .when(!on, el => el.bg(t.surface).border_color(t.input).text_color(t.foreground).hover(s => s.bg(t.hover)))
        .on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(13)).child(label);
    };
    const now = Date.now();
    let hasMark = false;
    // One icon button for each block of the right rail; a layout without the block gets no button.
    const railButton = (entry) => {
      const path = railPath(root, entry);
      if (!path) return null;
      const on = pathShown(path);
      const spec = RAIL_MARKS[entry.mod];
      const open = spec ? on && !isFolded(path.at(-1), spec.head) : on;
      const mark = spec ? railMark(shared(spec.key), now, open, this.startedAt) : null;
      if (mark !== null) hasMark = true;
      // A click with a mark on Walkr or Artifacts shows the panel and opens its oldest page (clickRail).
      const tip = mark !== null && OPEN_KEYS[entry.mod]
        ? `Show ${entry.label} and open its oldest page in the browser`
        : `${on ? "Hide" : "Show"} ${entry.label} in the right rail${mark !== null && spec?.label ? ` (${mark} ${spec.label})` : ""}`;
      if (hairline) {
        return h_flex().id(`rail-${entry.id}`).h(S.controlHeight).px(7).gap(4).flex_none().items_center().rounded(S.radius.chip).border_1().cursor_pointer()
          .text_size(S.fontSize.small)
          .when(on, el => el.bg(t.hover).border_color(t.hover).text_color(t.foreground).font_medium())
          .when(!on, el => el.border_color(t.border).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
          .on_mouse_down("left", stop)
          .tooltip(tip)
          .on_click(() => this.clickRail(entry))
          .child(svg(entry.icon).size(12).flex_none())
          .child(entry.label)
          .when(mark !== null, el => el.child(
            div().min_w(14).h(14).px(4).rounded(S.radius.badge).border_1().border_color(t.border)
              .flex().items_center().justify_center()
              .text_size(S.fontSize.label).text_color(t.muted).font_semibold()
              .child(mark),
          ));
      }
      return div().id(`rail-${entry.id}`).relative().size(26).flex_none().flex().items_center().justify_center().rounded_full().border_1().cursor_pointer()
        .when(on, el => el.bg(t.selected).border_color(t.accent).text_color(t.foreground))
        .when(!on, el => el.bg(t.surface).border_color(t.border).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
        .on_mouse_down("left", stop)
        .tooltip(tip)
        .on_click(() => this.clickRail(entry))
        .child(svg(entry.icon).size(13))
        .when(mark !== null, el => el.child(
          div().absolute().top(1).right(1).min_w(12).h(12).px(3).rounded_full()
            .flex().items_center().justify_center()
            .bg(t.solid).text_color(t.solid_foreground).text_size(9).font_semibold()
            .child(mark),
        ));
    };
    const railButtons = RAIL.map(railButton).filter(Boolean);
    const editorState = this.isCheck
      ? { command: EDITOR_COMMAND, on: false }
      : editorButtonState(root, shared(FEATURES_KEY));
    const editorButton = editorState
      ? (hairline
        ? h_flex().id("rail-editor").h(S.controlHeight).px(7).gap(4).flex_none().items_center().rounded(S.radius.chip).border_1().cursor_pointer()
          .text_size(S.fontSize.small)
          .when(editorState.on, el => el.bg(t.hover).border_color(t.hover).text_color(t.foreground).font_medium())
          .when(!editorState.on, el => el.border_color(t.border).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
          .on_mouse_down("left", stop)
          .tooltip(editorState.on ? "Hide Editor" : "Show Editor")
          .on_click(() => run(editorState.command))
          .child(svg("mods/flat-tabs/rail-editor.svg").size(12).flex_none())
          .child("Editor")
        : div().id("rail-editor").relative().size(26).flex_none().flex().items_center().justify_center().rounded_full().border_1().cursor_pointer()
          .when(editorState.on, el => el.bg(t.selected).border_color(t.accent).text_color(t.foreground))
          .when(!editorState.on, el => el.bg(t.surface).border_color(t.border).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
          .on_mouse_down("left", stop)
          .tooltip(editorState.on ? "Hide Editor" : "Show Editor")
          .on_click(() => run(editorState.command))
          .child(svg("mods/flat-tabs/rail-editor.svg").size(13)))
      : null;
    const hasRailGroup = railButtons.length > 0 || Boolean(editorButton);
    this.hasMark = hasMark;
    const plusButton = button("tab-new", "+", () => openOverlay({ mod: "plus-menu", kind: "popup", width: 250, height: 512 }));
    const bar = hairline
      ? h_flex().size_full().min_w(0).px(S.padX).pl(lightsPadding).gap(S.gap).items_center().bg(t.chrome).border_b(S.border).border_color(t.border)
        .on_mouse_up("left", () => { this.pressed = null; })
        .on_scroll_wheel(e => this.wheel(e))
        .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(2).overflow_x_scrollbar().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
          .children(shown.map(item))
          .child(plusButton.ml(2)))
        .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .when(hasRailGroup, el => el.child(div().w(1).h(14).mx(2).flex_none().bg(t.border)).when(Boolean(editorButton), e => e.child(editorButton)).children(railButtons))
        .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
          .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
          .child(button("close-window", w.platform === "windows" ? svg("mods/tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))))
      : h_flex().size_full().min_w(0).px(12).pl(lightsPadding).gap(6).items_center().bg(t.canvas).border_b(1).border_color(t.border)
        .on_mouse_up("left", () => { this.pressed = null; })
        .on_scroll_wheel(e => this.wheel(e))
        .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(6).overflow_x_scrollbar().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
          .children(shown.map(item)))
        .child(plusButton)
        .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .when(hasRailGroup, el => el.child(div().w(1).h(16).mx(2).flex_none().bg(t.border)).when(Boolean(editorButton), e => e.child(editorButton)).children(railButtons))
        .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
          .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
          .child(button("close-window", w.platform === "windows" ? svg("mods/tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
    if (this.isCheck) {
      return v_flex().size_full().child(bar).child(
        div().w(200).child(
          renderTabMenu({
            target: { id: "c1", space: "s1", machine: null },
            overlay: "check",
            at: 0,
            handle: null,
            t,
            bindings: keys(),
            hairline,
            shapes: S,
            onMove: () => {},
            onChoose: () => {},
            onClose: () => {},
          }),
        ),
      );
    }
    return bar;
  }
}
