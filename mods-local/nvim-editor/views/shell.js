// views/shell.js: role `shell` (the 24 px bar above the editor terminal: title, shortcut, Hide)
// and `renderEmpty` for role `shell-empty` (permanent first child of `editor-shells`).
// Reads only `copy.editor`, theme/settings/keys/window and calls `copy.command("terminal")`.
import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { keys, settings, theme, window } from "herdr";
import { terminalShortcut } from "../../_lib/editor/shell.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../../_lib/look.js";

function monoFont(settingsObj) {
  const family = settingsObj?.font_family;
  return typeof family === "string" && family.trim() ? family : "JetBrains Mono";
}

function activeShortcut(checking) {
  if (checking) return "alt-shift-t";
  let keyList = [];
  let platform = null;
  try { keyList = keys(); } catch { keyList = []; }
  try { platform = window()?.platform ?? null; } catch { platform = null; }
  return terminalShortcut(keyList, platform);
}

export function render(copy) {
  const t = theme();
  const hairline = isHairline();
  const mono = monoFont(settings());
  const editor = copy.editor ?? {};
  const shell = editor.shell ?? {};
  const starting = shell.status === "starting";
  const subtitle = shell.spaceName || "";
  const shortcut = activeShortcut(copy.checking);
  const stop = (_e, cx) => cx.stop_propagation();

  const hideButton = h_flex()
    .id("editor-shell-hide")
    .flex_none()
    .h(hairline ? 17 : 18)
    .px(hairline ? 6 : 8)
    .items_center()
    .justify_center()
    .rounded(hairline ? S.radius.chip : 999)
    .bg(hairline ? t.raised : t.surface)
    .border_1()
    .border_color(t.input)
    .text_size(hairline ? S.fontSize.label : 10.5)
    .font_medium()
    .text_color(t.foreground)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .tooltip(`Hide terminal (${shortcut})`)
    .on_mouse_down("left", stop)
    .on_click(() => { if (!copy.checking) copy.command("terminal"); })
    .child("Hide ▾");

  return h_flex()
    .id("editor-shell-bar-root")
    .size_full()
    .min_w(0)
    .px(hairline ? S.padX : 10)
    .gap(hairline ? S.gap + 2 : 8)
    .items_center()
    .bg(t.chrome)
    .border_t(hairline ? S.border : 1)
    .border_b(hairline ? S.border : 1)
    .border_color(t.border)
    .when(hairline, (el) => el.font_family(mono).text_size(S.fontSize.small))
    .when(!hairline, (el) => el.text_size(11.5))
    .child(div().flex_none().font_semibold().text_color(t.foreground).child("Terminal"))
    .when(Boolean(subtitle), (el) => el.child(
      div().min_w(0).max_w(160).truncate().text_color(t.muted).child(subtitle),
    ))
    .when(starting, (el) => el.child(
      h_flex().flex_none().gap(4).items_center()
        .child(svg("mods/workspace-chrome/spinner.svg").size(10).flex_none().text_color(t.working).spin(900))
        .child(div().text_color(t.dim).child("Starting…")),
    ))
    .child(div().flex_1().min_w(0))
    .child(div().id("editor-shell-key").flex_none().font_family(mono).text_size(hairline ? S.fontSize.label : 10.5).text_color(t.dim).child(shortcut))
    .child(hideButton);
}

export function renderEmpty(copy) {
  const t = theme();
  const hairline = isHairline();
  const editor = copy.editor ?? {};
  const shell = editor.shell ?? {};
  const starting = shell.status === "starting";
  const remoteOnly = Boolean(editor.space && !editor.key);

  return h_flex()
    .id("editor-shells-empty-root")
    .size_full()
    .items_center()
    .justify_center()
    .gap(6)
    .bg(t.background)
    .text_size(hairline ? S.fontSize.small : 12)
    .text_color(t.dim)
    .when(starting, (el) => el
      .child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
      .child("Starting terminal…"))
    .when(!starting && remoteOnly, (el) => el.child("Terminal is available on local spaces only"));
}
