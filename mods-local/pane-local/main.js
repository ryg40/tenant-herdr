// Local pane header with an in-place Chat / Terminal mode toggle for live agent panes.
// Copy of Herdr's shipped `pane` header; leaves non-chat-mode panes (including Desktop Chat) on
// the standard pane header, uses only theme() tokens, and adapts shapes via ../_lib/look.js.
import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import {
  checking,
  home,
  keys,
  layout,
  notify,
  panes,
  props,
  run,
  runResult,
  setShared,
  shared,
  terminals,
  theme,
} from "herdr";
import {
  CHAT_MODE_META,
  CHAT_MODE_PAIRS,
  asRecord,
  canEnterChatMode,
  enterChatModePlan,
  exitChatModeCommands,
  modeEntryForChatPane,
  pruneModePairs,
} from "../_lib/chat-mode.js";
import { isLiveTerminal } from "../_lib/chat-target.js";
import { isSetCoordinator } from "../_lib/coordinator.js";
import { coordinatorBadge } from "../_lib/coordinator-chip.js";
import { HAIRLINE_SHAPES as S, isHairline } from "../_lib/look.js";
import { withAlpha } from "../_lib/transcript.js";

function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter((child) => !child.hidden);
    children = [visible.find((child) => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function programIcon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint
    ? svg(p.icon).size(size).flex_none().text_color(color)
    : image(p.icon).w(size).h(size).flex_none();
}

function formatFolder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(`${h}/`) ? `~${cwd.slice(h.length)}` : cwd;
}

function statusDotColor(t, status) {
  if (status === "working") return t.working ?? t.accent;
  if (status === "blocked") return t.blocked ?? t.accent;
  if (status === "done") return t.done ?? t.accent;
  return t.idle ?? t.dim;
}

function toggleChatKeyHint() {
  try {
    const list = keys();
    if (!Array.isArray(list)) return null;
    const hit = list.find((b) => b && b.action === "flat-tabs.toggle-chat" && typeof b.keys === "string" && b.keys);
    return hit ? hit.keys : null;
  } catch {
    return null;
  }
}

export default class PaneLocal extends View {
  init() {
    this.isCheck = checking();
    this.hovered = false;
    this.flipping = false;
    this.closed = false;
  }

  close() {
    this.closed = true;
  }

  me(paneList) {
    if (this.isCheck) {
      return {
        pane: "p-check",
        terminal: "t-check",
        mod: null,
        tab: "tab-check",
        title: "Claude Code",
        name: "coordinator",
        cwd: "/tmp/check",
        status: "idle",
        program: { key: "claude", name: "Claude Code", icon: null, tint: false, agent: true, shell: false },
        focused: true,
        zoomed: false,
      };
    }
    const id = props()?.pane;
    return paneList.find((p) => p && p.pane === id) ?? null;
  }

  enterChat(p, cx) {
    if (this.isCheck || this.flipping || !p?.pane || !p?.terminal) return;
    const paneList = panes();
    const rawPairs = shared(CHAT_MODE_PAIRS);
    const plan = enterChatModePlan({ termPane: p, panes: paneList, pairs: rawPairs });
    if (plan.kind === "none") return;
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
    this.flipping = true;
    cx.notify();
    cx.spawn(async (spawnCx) => {
      try {
        const res = await runResult("pane.split", {
          direction: "right",
          pane: plan.pane,
          mod: "chat-pane",
          props: plan.props,
        });
        const chatPaneId = typeof res?.pane === "string" && res.pane ? res.pane : null;
        if (!chatPaneId) {
          if (!this.closed) {
            notify({
              title: "Could not open chat mode",
              body: res?.error || "pane.split returned no pane id.",
              level: "error",
            });
          }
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
      } catch (err) {
        if (!this.closed) {
          notify({
            title: "Could not open chat mode",
            body: String(err?.message ?? err ?? "Unknown error"),
            level: "error",
          });
        }
      } finally {
        this.flipping = false;
        if (!this.closed) spawnCx.notify();
      }
    });
  }

  exitChat(p, entry) {
    if (this.isCheck || !p?.pane) return;
    const paneList = panes();
    const termList = terminals();
    const cmds = exitChatModeCommands({
      chatPaneId: p.pane,
      termPaneId: entry?.orphaned ? null : (entry?.termPane ?? null),
      terminal: entry?.terminal ?? null,
      wasZoomed: Boolean(entry?.wasZoomed),
      panes: paneList,
      terminals: termList,
    });
    const rawPairs = asRecord(shared(CHAT_MODE_PAIRS));
    const pruned = pruneModePairs(rawPairs, paneList, { keepOrphaned: true });
    const closesSelf = cmds.some(([name, args]) => name === "pane.close" && args?.pane === p.pane);
    if (closesSelf) delete pruned[p.pane];
    if (JSON.stringify(pruned) !== JSON.stringify(rawPairs)) {
      setShared(CHAT_MODE_PAIRS, pruned);
    }
    for (const [name, args] of cmds) {
      run(name, args);
    }
  }

  closeChatPane(p) {
    if (this.isCheck || !p?.pane) return;
    const paneList = panes();
    const rawPairs = asRecord(shared(CHAT_MODE_PAIRS));
    const pruned = pruneModePairs(rawPairs, paneList, { keepOrphaned: true });
    delete pruned[p.pane];
    if (JSON.stringify(pruned) !== JSON.stringify(rawPairs)) {
      setShared(CHAT_MODE_PAIRS, pruned);
    }
    run("pane.close", { pane: p.pane });
  }

  iconButton(t, hairline, id, iconName, command, args, tip = "", onClick = null) {
    return div()
      .id(id)
      .p(3)
      .rounded(hairline ? S.radius.control : 4)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (onClick) onClick(cx);
        else run(command, args);
      })
      .child(svg(`mods/pane/${iconName}.svg`).size(13));
  }

  modeButton(t, hairline, { id, iconPath, label, tip, active = false, disabled = false, onClick }) {
    const h = hairline ? S.controlHeight : 22;
    const radius = hairline ? S.radius.control : 999;
    const bg = active
      ? withAlpha(t.accent, hairline ? 0.14 : 0.18)
      : (hairline ? t.surface : (t.surface ?? t.raised));
    const border = active
      ? withAlpha(t.accent, hairline ? 0.45 : 0.5)
      : t.border;
    return h_flex()
      .id(id)
      .flex_none()
      .h(h)
      .px(hairline ? 8 : 10)
      .gap(5)
      .items_center()
      .rounded(radius)
      .border_1()
      .border_color(border)
      .bg(bg)
      .text_size(hairline ? S.fontSize.small : 11)
      .font_medium()
      .text_color(t.foreground)
      .when(disabled, (el) => el.opacity(0.5))
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).border_color(t.input ?? t.border)))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (!disabled && onClick) onClick(cx);
      })
      .when(Boolean(iconPath), (el) => el.child(
        svg(iconPath).size(11.5).flex_none().text_color(active ? (t.accent ?? t.foreground) : t.muted),
      ))
      .child(label);
  }

  renderStatusBadge(t, hairline, st) {
    if (st === "working") {
      return svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working ?? t.accent).spin(900);
    }
    if (st === "blocked") {
      return div()
        .flex_none()
        .px(6)
        .h(18)
        .flex()
        .items_center()
        .rounded(hairline ? S.radius.chip : 999)
        .bg(withAlpha(t.blocked, 0.15))
        .border_1()
        .border_color(withAlpha(t.blocked, 0.4))
        .text_size(10.5)
        .font_semibold()
        .text_color(t.blocked)
        .child("Needs you");
    }
    if (st === "done") {
      return div().size(7).flex_none().rounded_full().bg(t.done ?? t.accent);
    }
    return null;
  }

  renderChatPaneHeader(t, hairline, p, entry, paneList, termList, bottom) {
    const addr = entry.terminal;
    const term = addr ? termList.find((x) => x && x.address === addr) ?? null : null;
    const termLive = Boolean(term && isLiveTerminal(term));
    const meta = addr && !this.isCheck ? asRecord(shared(CHAT_MODE_META))[addr] ?? null : null;
    const tabPaneCount = paneList.filter((x) => x && x.tab === p.tab).length;

    const agentName = meta?.agentName || term?.program?.name || "Chat";
    const subLabel = meta?.label || (term?.name && term.name !== agentName ? term.name : null) || addr || "";
    const turnCount = !entry.orphaned && typeof meta?.turnCount === "number" && meta.turnCount > 0 ? meta.turnCount : 0;
    const st = entry.orphaned && !termLive ? "exited" : (meta?.status || term?.status || null);
    const statusWord = typeof st === "string" ? st : (st && typeof st === "object" ? st.state : null);
    const pic = programIcon(term?.program, 13, t.muted)
      ?? div().size(6.5).flex_none().rounded_full().bg(statusDotColor(t, statusWord));
    const isCoord = term ? isSetCoordinator(term) : false;
    const statusBadge = statusWord === "exited"
      ? div().flex_none().px(6).h(18).flex().items_center().rounded(hairline ? S.radius.badge : 999)
          .border_1().border_color(t.border).text_size(10.5).text_color(t.dim).child("exited")
      : this.renderStatusBadge(t, hairline, statusWord);
    const canReturnTerminal = !entry.orphaned || termLive;
    const canCloseOrphan = entry.orphaned && !termLive && tabPaneCount >= 2;
    const keyHint = toggleChatKeyHint();
    const flipTip = keyHint
      ? `Return to the live terminal in this pane (${keyHint})`
      : "Return to the live terminal in this pane";

    return h_flex()
      .id(`pane-head-${p.pane}`)
      .size_full()
      .px(hairline ? S.padX : 10)
      .gap(8)
      .items_center()
      .bg(hairline ? t.chrome : t.background)
      .when(bottom, (el) => el.border_t(1))
      .when(!bottom, (el) => el.border_b(1))
      .border_color(t.border)
      .text_size(12)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane: p.pane }))
      .child(pic)
      .child(div().flex_none().truncate().max_w(180).font_medium().text_color(t.foreground).child(agentName))
      .when(isCoord, (el) => el.child(
        coordinatorBadge(`pane-coord-${p.pane}`, hairline ? 14 : 15, hairline ? t.foreground : t.accent, "Space coordinator", { round: !hairline }),
      ))
      .when(Boolean(subLabel) && subLabel !== agentName, (el) => el.child(
        div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(subLabel),
      ))
      .when(!subLabel || subLabel === agentName, (el) => el.child(div().flex_1().min_w(0)))
      .when(turnCount > 0, (el) => el.child(
        div()
          .flex_none()
          .px(hairline ? 6 : 8)
          .h(hairline ? 18 : 20)
          .flex()
          .items_center()
          .rounded(hairline ? S.radius.badge : 999)
          .border_1()
          .border_color(t.border)
          .when(!hairline, (x) => x.bg(t.surface))
          .text_size(10.5)
          .text_color(t.muted)
          .child(`${turnCount} ${turnCount === 1 ? "turn" : "turns"}`),
      ))
      .when(Boolean(statusBadge), (el) => el.child(statusBadge))
      .when(this.hovered, (el) => el
        .when(p.zoomed && tabPaneCount >= 2, (x) => x.child(
          this.iconButton(t, hairline, `ph-z-${p.pane}`, "unzoom", "pane.zoom", { pane: p.pane }, "Show terminal and chat side by side"),
        ))
        .child(this.iconButton(t, hairline, `ph-x-${p.pane}`, "close", "pane.close", { pane: p.pane }, "Close chat pane", () => this.closeChatPane(p))))
      .when(canReturnTerminal, (el) => el.child(
        this.modeButton(t, hairline, {
          id: `ph-term-${p.pane}`,
          iconPath: "mods/workspace-chrome/terminal.svg",
          label: "Terminal",
          tip: flipTip,
          active: false,
          onClick: () => this.exitChat(p, entry),
        }),
      ))
      .when(canCloseOrphan, (el) => el.child(
        this.modeButton(t, hairline, {
          id: `ph-close-chat-${p.pane}`,
          iconPath: "mods/pane/close.svg",
          label: "Close chat",
          tip: "Close this chat pane and return to the remaining panes in this tab",
          active: false,
          onClick: () => this.exitChat(p, entry),
        }),
      ));
  }

  render() {
    const t = theme();
    const hairline = isHairline();
    const paneList = this.isCheck ? [] : panes();
    const termList = this.isCheck ? [] : terminals();
    const p = this.me(paneList);
    if (!p) return div();

    const bottom = !this.isCheck && paneFrame(layout())?.header?.position === "bottom";
    if (!this.isCheck && p.terminal === null && p.mod === "chat-pane") {
      const entry = modeEntryForChatPane(shared(CHAT_MODE_PAIRS), p.pane, paneList);
      if (entry) {
        return this.renderChatPaneHeader(t, hairline, p, entry, paneList, termList, bottom);
      }
    }

    const name = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell";
    const pic = programIcon(p.program, 14, t.dim);
    const st = p.status;
    const pane = p.pane;
    const checkAgent = this.isCheck
      ? { ok: true, kind: "claude", terminalObj: null }
      : canEnterChatMode(p, termList);
    const isCoord = Boolean(checkAgent.terminalObj && isSetCoordinator(checkAgent.terminalObj));
    const statusBadge = this.renderStatusBadge(t, hairline, st);
    const keyHint = this.isCheck ? null : toggleChatKeyHint();
    const chatTip = keyHint
      ? `Switch this pane to chat mode (${keyHint})`
      : "Switch this pane to chat mode";

    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(hairline ? S.padX : 10)
      .gap(8)
      .items_center()
      .bg(hairline ? t.chrome : t.background)
      .when(bottom, (el) => el.border_t(1))
      .when(!bottom, (el) => el.border_b(1))
      .border_color(t.border)
      .text_size(12)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(pic))
      .child(div().flex_none().truncate().max_w(240).font_medium().text_color(t.foreground).child(name))
      .when(isCoord, (el) => el.child(
        coordinatorBadge(`pane-coord-${pane}`, hairline ? 14 : 15, hairline ? t.foreground : t.accent, "Space coordinator", { round: !hairline }),
      ))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(formatFolder(p.cwd)))
      .when(Boolean(statusBadge), (el) => el.child(statusBadge))
      .when(this.hovered, (el) => el
        .child(this.iconButton(t, hairline, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }, "Split right"))
        .child(this.iconButton(t, hairline, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }, "Split down"))
        .child(this.iconButton(t, hairline, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }, p.zoomed ? "Unzoom pane" : "Zoom pane"))
        .child(this.iconButton(t, hairline, `ph-x-${pane}`, "close", "pane.close", { pane }, "Close pane")))
      .when(checkAgent.ok, (el) => el.child(
        this.modeButton(t, hairline, {
          id: `ph-chat-${pane}`,
          iconPath: "mods/pane-local/chat.svg",
          label: this.flipping ? "Chat…" : "Chat",
          tip: chatTip,
          active: true,
          disabled: this.flipping,
          onClick: (cx) => this.enterChat(p, cx),
        }),
      ));
  }
}
