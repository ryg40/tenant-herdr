// views/empty.js: role `empty`, the permanent first child of `editor-terms`.
// Shows a quiet empty state for the shown space with one "Open editor" button and any notice.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme } from "herdr";
import { isHairline, HAIRLINE_SHAPES as S } from "../../_lib/look.js";

function withAlpha(color, alpha) {
  if (typeof color !== "string") return color;
  const s = color.trim();
  const clamped = Math.max(0, Math.min(1, alpha));
  const byte = (n) => Math.max(0, Math.min(255, Math.round(n * 255))).toString(16).padStart(2, "0");
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) return `#${[...m[1]].map((c) => c + c).join("")}${byte(clamped)}`;
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s);
  if (!m) return color;
  const base = m[2] ? parseInt(m[2], 16) / 255 : 1;
  return `#${m[1]}${byte(base * clamped)}`;
}

export function render(copy) {
  const t = theme();
  const hairline = isHairline();
  const editor = copy.editor ?? {};
  const status = editor.status ?? "off";
  const notice = typeof editor.notice === "string" && editor.notice.trim() ? editor.notice.trim() : null;
  const remoteOnly = Boolean(editor.space && !editor.key);
  const starting = status === "starting";

  const heading = starting
    ? "Starting Neovim…"
    : remoteOnly
      ? "Editor unavailable"
      : "No editor open";

  const subtitle = starting
    ? "Preparing the editor for this space."
    : remoteOnly
      ? "The editor runs on local spaces only."
      : "Open a persistent Neovim editor for this space.";

  const mark = starting
    ? div()
        .size(hairline ? 34 : 38)
        .flex()
        .items_center()
        .justify_center()
        .rounded(hairline ? S.radius.card : 10)
        .bg(t.surface)
        .border_1()
        .border_color(t.border)
        .child(svg("mods/workspace-chrome/spinner.svg").size(16).text_color(t.working).spin(900))
    : div()
        .size(hairline ? 34 : 38)
        .flex()
        .items_center()
        .justify_center()
        .rounded(hairline ? S.radius.card : 10)
        .bg(t.surface)
        .border_1()
        .border_color(t.border)
        .child(svg("mods/workspace-chrome/file-text.svg").size(hairline ? 16 : 18).text_color(hairline ? t.muted : t.accent));

  const openButton = hairline
    ? h_flex()
        .id("editor-empty-open")
        .mt(4)
        .h(26)
        .px(12)
        .items_center()
        .justify_center()
        .rounded(S.radius.control)
        .bg(t.solid)
        .text_size(S.fontSize.body)
        .font_medium()
        .text_color(t.solid_foreground)
        .cursor_pointer()
        .hover((s) => s.opacity(0.9))
        .on_click(() => { if (!copy.checking) copy.command("toggle"); })
        .child("Open editor")
    : h_flex()
        .id("editor-empty-open")
        .mt(4)
        .h(30)
        .px(16)
        .items_center()
        .justify_center()
        .rounded_full()
        .bg(t.solid)
        .text_size(12.5)
        .font_semibold()
        .text_color(t.solid_foreground)
        .cursor_pointer()
        .hover((s) => s.opacity(0.9))
        .on_click(() => { if (!copy.checking) copy.command("toggle"); })
        .child("Open editor");

  return v_flex()
    .id("editor-empty-view")
    .size_full()
    .items_center()
    .justify_center()
    .p(24)
    .bg(t.background)
    .child(
      v_flex()
        .max_w(300)
        .items_center()
        .gap(8)
        .child(mark)
        .child(
          div()
            .mt(2)
            .text_size(hairline ? 13 : 14)
            .font_semibold()
            .text_color(t.foreground)
            .child(heading),
        )
        .child(
          div()
            .text_size(hairline ? S.fontSize.small : 12)
            .text_color(t.muted)
            .child(subtitle),
        )
        .when(Boolean(notice), (el) => el.child(
          div()
            .id("editor-empty-notice")
            .mt(4)
            .px(12)
            .py(6)
            .flex()
            .items_center()
            .justify_center()
            .rounded(hairline ? S.radius.card : 8)
            .border_1()
            .border_color(withAlpha(t.blocked, 0.4))
            .bg(withAlpha(t.blocked, 0.08))
            .text_size(hairline ? S.fontSize.small : 12)
            .text_color(t.blocked)
            .child(notice),
        ))
        .when(!starting && !remoteOnly, (el) => el.child(openButton)),
    );
}
