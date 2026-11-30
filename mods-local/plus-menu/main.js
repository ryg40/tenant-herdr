// plus-menu: local copy of Herdr's shipped `new-menu` with a "Desktop Chat" section
// below "Start an agent". Keeps "Terminal" as the first/default row and opens a draft chat tab
// for each supported installed agent: its first Send starts the agent (chat-pane).
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  checking,
  closeOverlay,
  keys,
  knownAgents,
  notify,
  openOverlay,
  panes,
  props,
  run,
  setShared,
  shared,
  spaces,
  theme,
  window,
} from "herdr";
import { DRAFT_TABS, desktopChatAgents, launchFolder, openDraftChat } from "./launch.js";
import { appCommand } from "./host.js";

// Share the cached agent list key with shipped `new-menu` so the menu renders immediately while refreshing.
const KNOWN = "new-menu.agents";

function shortcut(name) {
  const k = keys().find((b) => b.section === "global" && b.action === name);
  if (!k?.keys.trim()) return "";
  const mac = window()?.platform === "macos";
  const names = mac
    ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", fn: "fn" }
    : { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Super", fn: "Fn" };
  const alias = { secondary: mac ? "cmd" : "ctrl", super: "cmd", win: "cmd" };
  return k.keys.trim().split(/\s+/).map((stroke) => {
    const parts = stroke.split("-");
    let key = parts.pop();
    if (key === "") { key = "-"; parts.pop(); }
    const held = new Set(parts.map((m) => alias[m.toLowerCase()] ?? m.toLowerCase()));
    if (/^[A-Z]$/.test(key)) held.add("shift");
    const label = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1).toLowerCase();
    return [...Object.keys(names).filter((m) => held.has(m)).map((m) => names[m]), label].join(mac ? "" : "+");
  }).join(" ");
}

function agentIcon(a, t) {
  if (!a?.icon) return div().w(14);
  return a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14);
}

export default class PlusMenu extends View {
  init(_props, cx) {
    this.isCheck = checking();
    this.closed = false;
    this.failed = false;
    this.launching = null;
    const machine = spaces().find((s) => s.active)?.machine;
    const where = machine ?? "";
    this.machine = machine ?? null;
    this.checked = false;
    this.agents = this.isCheck ? [] : (shared(KNOWN)?.[where] ?? []);
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (this.isCheck) return;
    cx.spawn(async (cx) => {
      try {
        this.agents = await knownAgents({ on: machine });
        if (!this.closed) {
          setShared(KNOWN, { ...shared(KNOWN), [where]: this.agents });
        }
      } catch {
        this.failed = true;
      }
      this.checked = true;
      if (!this.closed) cx.notify();
    });
  }

  checkedSpace(space) {
    const live = spaces().find((s) => s.active);
    return live && live.id === space?.id && (live.machine ?? null) === this.machine;
  }

  close() {
    this.closed = true;
  }

  startDesktopChat(agent, space, cx) {
    if (this.isCheck || this.launching || !this.checkedSpace(space)) return;
    const overlayId = props()?.overlay;
    // The folder of the terminal that the menu was opened from, read now: the draft pane takes focus.
    const folder = launchFolder(space, panes());
    this.launching = agent.key;
    cx.notify();
    cx.spawn(async (cx) => {
      const result = await openDraftChat({
        agent, space, folder, command: appCommand,
        remember: (id, where) => {
          const known = shared(DRAFT_TABS);
          setShared(DRAFT_TABS, { ...(known && typeof known === "object" && !Array.isArray(known) ? known : {}), [id]: where });
        },
      });
      this.launching = null;
      if (!this.closed && result.ok && overlayId) closeOverlay(overlayId);
      if (result.ok) return;
      notify({
        title: `Could not open ${agent.name} chat`,
        body: result.error || "Unknown launch error.",
        level: "error",
      });
      cx.notify();
    });
  }

  row(id, icon, name, action, hint = "", enabled = true, { keepOpen = false } = {}) {
    const t = theme();
    return h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.selected)))
      .on_click((_e, cx) => {
        if (!enabled) return;
        if (!keepOpen) closeOverlay(props().overlay);
        action(cx);
      })
      .child(icon)
      .child(div().flex_1().min_w(0).truncate().child(name))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(hint));
  }

  render() {
    const t = theme();
    const space = spaces().find((s) => s.active);
    const stale = (space?.machine ?? null) !== this.machine;
    const installed = this.agents.filter((a) => a.installed);
    const choices = this.failed ? installed : [...installed, ...this.agents.filter((a) => !a.installed).slice(0, 2)];
    const chatAgents = desktopChatAgents(this.agents);
    const busy = this.launching !== null;
    const chatRows = Math.max(1, chatAgents.length);
    const agentRows = Math.max(1, choices.length + (this.failed ? 1 : 0));
    const totalHeight = Math.min(491, 193 + chatRows * 31 + agentRows * 31);

    return v_flex().min_h(0).w_full().h(totalHeight).bg(t.popover).p(5).text_size(12.8)
      .id("plus-menu").track_focus(this.handle)
      .on_key_down((e) => {
        if (busy || e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        const agent = /^[1-9]$/.test(e.key) ? installed[Number(e.key) - 1] : null;
        if (!agent || !this.checkedSpace(space)) return;
        closeOverlay(props().overlay);
        run("tab.new", { name: agent.name, space: space?.id, argv: agent.run });
      })
      .child(
        this.row(
          "terminal",
          svg("icons/shell.svg").size(14),
          "Terminal",
          () => run("tab.new", { space: space?.id }),
          shortcut("tab.new"),
          !busy,
        ),
      )
      .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child("Start an agent"))
      .child(
        v_flex().flex_1().min_h(0).overflow_y_scrollbar()
          .children(
            choices.map((a, i) =>
              this.row(
                a.key,
                agentIcon(a, t),
                a.name,
                () => { if (this.checkedSpace(space)) run("tab.new", { name: a.name, space: space.id, argv: a.run }); },
                a.installed ? (i < 9 ? String(i + 1) : "") : "not installed",
                a.installed && !busy && !stale,
              ),
            ),
          )
          .when(this.failed || this.agents.length === 0, (el) => el.child(
            div().px(9).py(6).text_color(t.dim).child(
              this.failed ? "Could not check installed agents" : "Checking installed agents…",
            ),
          )),
      )
      .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child("Desktop Chat"))
      .child(
        v_flex().flex_none()
          .when(chatAgents.length > 0, (el) => el.children(
            chatAgents.map((a) =>
              this.row(
                `chat-${a.key}`,
                agentIcon(a, t),
                a.name,
                (cx) => this.startDesktopChat(a, space, cx),
                this.launching === a.key ? "opening…" : "chat",
                Boolean(space) && !busy && !stale,
                { keepOpen: true },
              ),
            ),
          ))
          .when(chatAgents.length === 0, (el) => el.child(
            div().h(31).px(9).flex().items_center().text_color(t.dim).child(
              stale ? "Machine changed. Reopen this menu." : this.failed ? "Could not check installed agents"
                : this.checked ? "No supported chat agent installed" : "Checking installed agents…",
            ),
          )),
      )
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .child(this.row("space", div().w(14).child("+"), "New space", () => run("space.new"), shortcut("space.new"), !busy))
      .child(
        this.row(
          "worktree",
          svg("mods/workspace-chrome/branch.svg").size(14),
          "New worktree…",
          () => openOverlay({
            mod: "worktree",
            kind: "dialog",
            width: 460,
            height: 280,
            props: { space: space?.id, folder: panes().find((p) => p.focused)?.cwd, action: "new" },
          }),
          "",
          Boolean(space) && !busy,
        ),
      )
      .child(
        this.row(
          "worktree-open",
          svg("mods/workspace-chrome/branch.svg").size(14),
          "Open worktree\u2026",
          () => openOverlay({
            mod: "worktree",
            kind: "dialog",
            width: 560,
            height: 480,
            props: { space: space?.id, folder: panes().find((p) => p.focused)?.cwd, action: "open" },
          }),
          "",
          Boolean(space) && !busy,
        ),
      );
  }
}
