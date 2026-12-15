// views/tabs.js: role `tabs`, native buffer tabs and current-file path breadcrumb.
// Reads only `copy.editor` and calls `copy.call` / `copy.command`; performs no file read, watch, or exec.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { home, notify, settings, theme } from "herdr";
import { isHairline, HAIRLINE_SHAPES as S } from "../../_lib/look.js";
import { reportEditorCall } from "./status.js";

const COMPACT_HEIGHT_THRESHOLD = 46;

function monoFont(settingsObj) {
  const family = settingsObj?.font_family;
  return typeof family === "string" && family.trim() ? family : "JetBrains Mono";
}

function stripTrailingSlash(path) {
  if (typeof path !== "string" || !path) return "";
  if (path === "/") return "/";
  return path.replace(/\/+$/, "");
}

function relativeFilePath(filePath, cwd, homeDir) {
  if (typeof filePath !== "string" || !filePath) return "";
  const normCwd = stripTrailingSlash(cwd);
  if (normCwd) {
    if (normCwd === "/") {
      if (filePath.startsWith("/")) return filePath.slice(1) || "/";
    } else if (filePath === normCwd) {
      return ".";
    } else if (filePath.startsWith(`${normCwd}/`)) {
      return filePath.slice(normCwd.length + 1);
    }
  }
  const normHome = stripTrailingSlash(homeDir);
  if (normHome && normHome !== "/") {
    if (filePath === normHome) return "~";
    if (filePath.startsWith(`${normHome}/`)) return `~${filePath.slice(normHome.length)}`;
  }
  return filePath;
}

function disambiguateBuffers(buffers, cwd, homeDir) {
  const counts = new Map();
  for (const buf of buffers) {
    counts.set(buf.name, (counts.get(buf.name) ?? 0) + 1);
  }
  return buffers.map((buf) => {
    const rel = relativeFilePath(buf.path, cwd, homeDir);
    if ((counts.get(buf.name) ?? 0) <= 1 || !rel) {
      return { name: buf.name, hint: "", full: rel || buf.name };
    }
    const parts = rel.split("/").filter(Boolean);
    const parent = parts.length >= 2 ? parts[parts.length - 2] : "";
    return { name: buf.name, hint: parent, full: rel };
  });
}

function splitPathForCrumb(displayPath, fallbackName) {
  if (!displayPath) return { dir: "", file: fallbackName || "[No Name]" };
  const parts = displayPath.split("/");
  if (parts.length <= 1) return { dir: "", file: parts[0] || fallbackName || "[No Name]" };
  const file = parts[parts.length - 1] || fallbackName || "[No Name]";
  const dir = parts.slice(0, -1).join(" / ");
  return { dir, file };
}

function selectBuffer(copy, buf, cx) {
  if (copy.checking || !Number.isInteger(buf?.id)) return;
  const editor = copy.editor;
  const id = buf.id;
  cx.spawn(async () => {
    const reply = await copy.call({ op: "buffer", id });
    if (copy.own.closed) return;
    reportEditorCall(editor, reply);
  });
}

function closeBuffer(copy, buf, cx) {
  if (copy.checking || !Number.isInteger(buf?.id)) return;
  const id = buf.id;
  if (copy.own.closing.has(id)) return;
  const editor = copy.editor;
  const name = buf.name || "Buffer";
  copy.own.closing.add(id);
  cx.spawn(async () => {
    try {
      const reply = await copy.call({ op: "close", id });
      if (copy.own.closed) return;
      reportEditorCall(editor, reply);
      if (reply?.error === "modified") {
        notify({
          title: "Unsaved changes",
          body: `${name} has unsaved changes. Save or discard it in Neovim before closing.`,
          level: "warning",
        });
      } else if (reply?.error === "marks") {
        notify({
          title: "Unsent marks",
          body: `Send or remove the marks in ${name} before closing it.`,
          level: "warning",
        });
      } else if (reply?.error && reply.error !== "busy") {
        notify({
          title: "Could not close buffer",
          body: String(reply.error),
          level: "error",
        });
      }
    } finally {
      copy.own.closing.delete(id);
    }
  });
}

export function init(copy) {
  copy.own.scroll = ScrollHandle.new();
  copy.own.activeId = null;
  copy.own.activeIdx = -1;
  copy.own.compact = false;
  copy.own.closing = new Set();
  copy.own.closed = false;
}

export function close(copy) {
  copy.own.closed = true;
}

export function render(copy) {
  if (!copy.own.scroll) init(copy);
  const t = theme();
  const hairline = isHairline();
  const mono = monoFont(settings());
  const editor = copy.editor ?? {};
  const state = editor.state ?? null;
  const status = editor.status ?? "off";
  const stop = (_e, cx) => cx.stop_propagation();

  const onRootSize = (size, cx) => {
    const nextCompact = size.height > 0 && size.height < COMPACT_HEIGHT_THRESHOLD;
    if (nextCompact !== copy.own.compact) {
      copy.own.compact = nextCompact;
      cx.notify();
    }
  };

  if (!state) {
    const remoteOnly = Boolean(editor.space && !editor.key);
    const starting = status === "starting";
    const waiting = status === "live";

    const openButton = hairline
      ? h_flex()
          .id("editor-tabs-open")
          .h(S.controlHeight)
          .px(9)
          .flex_none()
          .items_center()
          .rounded(S.radius.control)
          .bg(t.raised)
          .border_1()
          .border_color(t.input)
          .text_size(S.fontSize.small)
          .font_medium()
          .text_color(t.foreground)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", stop)
          .on_click(() => { if (!copy.checking) copy.command("toggle"); })
          .child("Open editor")
      : h_flex()
          .id("editor-tabs-open")
          .h(24)
          .px(11)
          .flex_none()
          .items_center()
          .rounded_full()
          .bg(t.surface)
          .border_1()
          .border_color(t.input)
          .text_size(11.5)
          .font_medium()
          .text_color(t.foreground)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", stop)
          .on_click(() => { if (!copy.checking) copy.command("toggle"); })
          .child("Open editor");

    return h_flex()
      .id("editor-tabs-root")
      .size_full()
      .min_w(0)
      .px(hairline ? S.padX : 12)
      .gap(8)
      .items_center()
      .bg(hairline ? t.chrome : t.canvas)
      .border_b(hairline ? S.border : 1)
      .border_color(t.border)
      .on_size_change(onRootSize)
      .when(starting, (el) => el
        .child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
        .child(div().text_size(hairline ? S.fontSize.body : 12).text_color(t.muted).child("Starting editor…")))
      .when(waiting, (el) => el
        .child(div().size(S.dot).flex_none().rounded_full().bg(t.working))
        .child(div().text_size(hairline ? S.fontSize.body : 12).text_color(t.muted).child("Waiting for editor state…")))
      .when(!starting && !waiting && remoteOnly, (el) => el
        .child(div().text_size(hairline ? S.fontSize.body : 12).text_color(t.dim).child("Editor is available on local spaces only")))
      .when(!starting && !waiting && !remoteOnly, (el) => el
        .child(div().text_size(hairline ? S.fontSize.body : 12).text_color(t.dim).child("No editor open"))
        .child(div().flex_1().min_w(0))
        .child(openButton));
  }

  const buffers = Array.isArray(state.buffers) ? state.buffers : [];
  const activeIdx = buffers.findIndex((b) => b.current);
  const currentBuf = activeIdx >= 0 ? buffers[activeIdx] : (buffers[0] ?? null);
  const activeId = currentBuf?.id ?? null;

  if (activeId !== copy.own.activeId || activeIdx !== copy.own.activeIdx) {
    copy.own.activeId = activeId;
    copy.own.activeIdx = activeIdx;
    if (activeIdx >= 0) copy.own.scroll.scroll_to_item(activeIdx);
  }

  let homeDir = "";
  try { homeDir = home() ?? ""; } catch { homeDir = ""; }
  const labels = disambiguateBuffers(buffers, state.cwd, homeDir);

  const renderTab = (buf, i) => {
    const label = labels[i];
    const closeEl = div()
      .id(`editor-tab-close-${buf.id}`)
      .size(16)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(hairline ? S.radius.chip : 999)
      .text_color(buf.current ? (hairline ? t.muted : t.accent) : t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(`Close ${buf.name}`)
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        closeBuffer(copy, buf, cx);
      })
      .child(svg("mods/pane/close.svg").size(hairline ? 9.5 : 10));

    if (hairline) {
      return h_flex()
        .id(`editor-tab-${buf.id}`)
        .h_full()
        .px(S.padX)
        .gap(S.gap)
        .relative()
        .items_center()
        .flex_none()
        .cursor_pointer()
        .text_size(S.fontSize.body)
        .tooltip(label.full)
        .when(i <= activeIdx, (el) => el.on_size_change((_size, cx) => {
          if (activeIdx >= 0) {
            copy.own.scroll.scroll_to_item(activeIdx);
            cx.notify();
          }
        }))
        .when(buf.current, (el) => el.text_color(t.foreground).font_medium())
        .when(!buf.current, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); closeBuffer(copy, buf, cx); })
        .on_click((_e, cx) => selectBuffer(copy, buf, cx))
        .when(buf.modified, (el) => el.child(div().size(S.dot).flex_none().rounded(S.radius.dot).bg(t.blocked)))
        .child(div().max_w(160).truncate().child(label.name))
        .when(Boolean(label.hint), (el) => el.child(
          div().max_w(80).truncate().text_size(S.fontSize.small).text_color(t.dim).child(label.hint),
        ))
        .child(closeEl)
        .when(buf.current, (el) => el.child(
          div().absolute().bottom(0).left(0).right(0).h(S.tabUnderline).bg(t.foreground),
        ));
    }

    const pill = h_flex()
      .h(23)
      .mb(2)
      .px(10)
      .gap(6)
      .items_center()
      .flex_none()
      .rounded_full()
      .border_1()
      .text_size(12)
      .when(buf.current, (el) => el.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_semibold())
      .when(!buf.current, (el) => el.border_color(t.canvas).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(buf.modified, (el) => el.child(div().size(6).flex_none().rounded_full().bg(t.blocked)))
      .child(div().max_w(160).truncate().child(label.name))
      .when(Boolean(label.hint), (el) => el.child(
        div().max_w(80).truncate().text_size(11).text_color(t.dim).child(label.hint),
      ))
      .child(closeEl);

    return h_flex()
      .id(`editor-tab-${buf.id}`)
      .h_full()
      .relative()
      .items_center()
      .flex_none()
      .cursor_pointer()
      .tooltip(label.full)
      .when(i <= activeIdx, (el) => el.on_size_change((_size, cx) => {
        if (activeIdx >= 0) {
          copy.own.scroll.scroll_to_item(activeIdx);
          cx.notify();
        }
      }))
      .on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); closeBuffer(copy, buf, cx); })
      .on_click((_e, cx) => selectBuffer(copy, buf, cx))
      .child(pill);
  };

  const tabStrip = h_flex()
    .id("editor-tab-scroll")
    .flex_1()
    .min_w(0)
    .h_full()
    .items_center()
    .gap(hairline ? 2 : 6)
    .overflow_x_scrollbar()
    .track_scroll(copy.own.scroll)
    .on_size_change((_size, cx) => {
      if (activeIdx >= 0) {
        copy.own.scroll.scroll_to_item(activeIdx);
        cx.notify();
      }
    })
    .when(buffers.length === 0, (el) => el.child(
      div().px(4).text_size(hairline ? S.fontSize.small : 12).text_color(t.dim).child("No open buffers"),
    ))
    .when(buffers.length > 0, (el) => el.children(buffers.map(renderTab)));

  // Show the file path relative to the working folder when possible, without clickable breadcrumbs.
  const displayPath = currentBuf ? relativeFilePath(currentBuf.path, state.cwd, homeDir) : "";
  const crumb = currentBuf ? splitPathForCrumb(displayPath, currentBuf.name) : null;
  const fullTip = displayPath || currentBuf?.name || "";

  const previewButton = (el) => el.child(
    h_flex()
      .id("editor-tabs-preview")
      .h(hairline ? S.controlHeight : 24).px(9).flex_none().items_center()
      .rounded(hairline ? S.radius.control : 999).bg(hairline ? t.raised : t.surface)
      .border_1().border_color(t.input).text_size(S.fontSize.small).text_color(t.foreground)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_mouse_down("left", stop)
      .on_click(() => { if (!copy.checking) copy.command("preview"); })
      .child(editor.preview.active ? "Source" : "Preview"),
  );

  if (copy.own.compact) {
    return h_flex()
      .id("editor-tabs-root")
      .size_full()
      .min_w(0)
      .px(hairline ? S.padX : 10)
      .gap(8)
      .items_center()
      .bg(hairline ? t.chrome : t.canvas)
      .border_b(hairline ? S.border : 1)
      .border_color(t.border)
      .on_size_change(onRootSize)
      .child(tabStrip)
      .when(Boolean(editor.preview), previewButton)
      .when(Boolean(crumb), (el) => el
        .child(div().w(1).h(14).flex_none().bg(t.border))
        .child(
          h_flex()
            .id("editor-tabs-crumb")
            .flex_none()
            .max_w(190)
            .min_w(0)
            .items_center()
            .gap(4)
            .when(hairline, (x) => x.font_family(mono).text_size(S.fontSize.small))
            .when(!hairline, (x) => x.text_size(11))
            .text_color(t.muted)
            .tooltip(fullTip)
            .child(div().min_w(0).truncate().child(displayPath || crumb.file)),
        ));
  }

  const tabsRow = h_flex()
    .w_full()
    .min_w(0)
    .flex_1()
    .min_h(0)
    .px(hairline ? S.padX : 10)
    .items_center()
    .bg(hairline ? t.chrome : t.canvas)
    .border_b(hairline ? S.border : 1)
    .border_color(t.border)
    .child(tabStrip)
    .when(Boolean(editor.preview), previewButton);

  const crumbRow = h_flex()
    .id("editor-tabs-crumb")
    .w_full()
    .min_w(0)
    .h(hairline ? 22 : 24)
    .flex_none()
    .px(hairline ? S.padX : 10)
    .gap(5)
    .items_center()
    .bg(t.chrome)
    .border_b(hairline ? S.border : 1)
    .border_color(t.border)
    .when(hairline, (el) => el.font_family(mono).text_size(S.fontSize.small))
    .when(!hairline, (el) => el.text_size(11.5))
    .when(Boolean(fullTip), (el) => el.tooltip(fullTip))
    .when(!hairline && Boolean(crumb), (el) => el.child(
      svg("mods/files/file.svg").size(11).flex_none().text_color(t.dim),
    ))
    .when(Boolean(crumb?.dir), (el) => el
      .child(div().min_w(0).truncate().text_color(t.muted).child(crumb.dir))
      .child(div().flex_none().text_color(t.dim).child("/")))
    .when(Boolean(crumb), (el) => el.child(
      div().flex_none().max_w(240).truncate().text_color(t.foreground).font_medium().child(crumb.file),
    ))
    .when(!crumb, (el) => el.child(
      div().text_color(t.dim).child(state.cwd || ""),
    ));

  return v_flex()
    .id("editor-tabs-root")
    .size_full()
    .min_w(0)
    .on_size_change(onRootSize)
    .child(tabsRow)
    .child(crumbRow);
}
