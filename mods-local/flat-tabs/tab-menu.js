// Tab right-click popup menu for flat-tabs: keeps Herdr's shipped tab items
// (Rename, New tab, Close) in the same look and adds "Set coordinator".
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";

export function tabMenuItems(target) {
  const tg = target ?? {};
  return [
    ["Rename", "tab.rename", { id: tg.id }],
    ["New tab", "tab.new", { space: tg.space }],
    ["Set coordinator", "set-coordinator", { id: tg.id, space: tg.space, machine: tg.machine ?? null }],
    ["Close", "tab.close", { id: tg.id }],
  ];
}

function menuIcon(command) {
  if (command === "tab.close") return "mods/workspace-chrome/x.svg";
  if (command === "tab.rename") return "mods/workspace-chrome/square-pen.svg";
  if (command === "tab.new") return "mods/workspace-chrome/plus.svg";
  if (command === "set-coordinator") return "mods/workspace-chrome/circle-check.svg";
  return "mods/workspace-chrome/terminal.svg";
}

// The key bound to a command, for the hint on the right (matching defaults/mods/menu/main.js).
function shortcut(bindings, name, args) {
  if (!Array.isArray(bindings) || name === "set-coordinator") return "";
  const value = args && Object.values(args)[0];
  const k = bindings.find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return k ? k.keys : "";
}

export function renderTabMenu({ target, overlay, at = 0, handle = null, t, bindings = [], hairline = false, shapes = null, onMove, onChoose, onClose }) {
  const list = tabMenuItems(target);
  if (hairline) {
    const s = shapes ?? { radius: { panel: 0, card: 4 }, rowHeight: 24, padX: 10, fontSize: { body: 12, small: 11 } };
    return v_flex()
      .id("menu")
      .when(Boolean(handle), (el) => el.track_focus(handle))
      .w_full()
      .min_h(0)
      .py(4)
      .gap(0)
      .rounded(s.radius.card)
      .border_1()
      .border_color(t.border)
      .bg(t.popover)
      .text_size(s.fontSize.body)
      .on_key_down((e, cx) => {
        if (e.key === "down") onMove((at + 1) % list.length, cx);
        else if (e.key === "up") onMove((at + list.length - 1) % list.length, cx);
        else if (e.key === "enter") onChoose(at, cx);
        else if (e.key === "escape") onClose(overlay);
      })
      .children(
        list.map((it, i) =>
          v_flex()
            .when(i > 0 && it[1].endsWith(".close"), (el) => el.child(div().my(4).h(1).bg(t.border)))
            .child(
              h_flex()
                .id(`mi-${i}`)
                .h(s.rowHeight)
                .px(s.padX)
                .gap(8)
                .rounded(s.radius.panel)
                .items_center()
                .justify_between()
                .cursor_pointer()
                .text_color(t.foreground)
                .when(i === at, (el) => el.bg(t.selected))
                .hover((el) => el.bg(t.hover))
                .on_click((_e, cx) => onChoose(i, cx))
                .child(svg(menuIcon(it[1])).size(12).flex_none().text_color(t.muted))
                .child(div().flex_1().child(it[0]))
                .child(div().text_size(s.fontSize.small).text_color(t.dim).child(shortcut(bindings, it[1], it[2]))),
            ),
        ),
      );
  }
  return v_flex()
    .id("menu")
    .when(Boolean(handle), (el) => el.track_focus(handle))
    .w_full()
    .min_h(0)
    .p(6)
    .gap(2)
    .rounded(10)
    .border_1()
    .border_color(t.input)
    .bg(t.popover)
    .text_size(12.5)
    .on_key_down((e, cx) => {
      if (e.key === "down") onMove((at + 1) % list.length, cx);
      else if (e.key === "up") onMove((at + list.length - 1) % list.length, cx);
      else if (e.key === "enter") onChoose(at, cx);
      else if (e.key === "escape") onClose(overlay);
    })
    .children(
      list.map((it, i) =>
        v_flex()
          .when(i > 0 && it[1].endsWith(".close"), (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
          .child(
            h_flex()
              .id(`mi-${i}`)
              .h(28)
              .px(10)
              .gap(8)
              .rounded_full()
              .border_1()
              .items_center()
              .justify_between()
              .text_color(t.foreground)
              .when(i === at, (el) => el.bg(t.selected).border_color(t.accent))
              .when(i !== at, (el) => el.border_color(t.popover))
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => onChoose(i, cx))
              .child(svg(menuIcon(it[1])).size(13).flex_none().text_color(t.muted))
              .child(div().flex_1().child(it[0]))
              .child(div().text_size(11).text_color(t.dim).child(shortcut(bindings, it[1], it[2]))),
          ),
      ),
    );
}
