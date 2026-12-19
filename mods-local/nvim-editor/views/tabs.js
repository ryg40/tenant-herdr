// views/tabs.js: role `tabs` (native buffer tabs + clickable folder path bar with Back/Forward/Up)
// and role `crumb-menu` (popup menu for middle folders collapsed into `…`).
// Reads only `copy.editor` and calls `copy.call` / `copy.command` / `copy.navigate`; performs no
// file read, watch, shared write, or exec.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { closeOverlay, home, notify, openOverlay, props, settings, theme } from "herdr";
import { featureOn } from "../../_lib/editor/features.js";
import {
  breadcrumbParts,
  collapseBreadcrumbs,
  folderParts,
  formatRootDisplay,
  parentFolder,
} from "../../_lib/editor/tree-root.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../../_lib/look.js";
import { reportEditorCall } from "./status.js";

const COMPACT_HEIGHT_THRESHOLD = 46;
const CRUMB_MENU_MAX_H = 300;
const SAMPLE_MENU_ITEMS = [
  { label: "projects", path: "/home/user/projects" },
  { label: "app", path: "/home/user/projects/app" },
];

function monoFont(settingsObj) {
  const family = settingsObj?.font_family;
  return typeof family === "string" && family.trim() ? family : "JetBrains Mono";
}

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

function logicalWidth(px, settingsObj) {
  if (typeof px !== "number" || !Number.isFinite(px) || px <= 0) return null;
  const z = settingsObj?.zoom;
  const zoom = typeof z === "number" && Number.isFinite(z) && z > 0 ? z : 1;
  return px / zoom;
}

function anchorFromEvent(event) {
  const b = event?.bounds;
  if (b) {
    return { x: Math.max(8, Math.round(b.x)), y: Math.max(8, Math.round(b.y + b.height + 4)) };
  }
  if (event?.position) {
    return { x: Math.max(8, Math.round(event.position.x)), y: Math.max(8, Math.round(event.position.y + 12)) };
  }
  return "pointer";
}

function basenameOf(path) {
  if (typeof path !== "string" || !path) return "";
  const clean = path.replace(/\/+$/, "");
  if (!clean) return "/";
  const cut = clean.lastIndexOf("/");
  return cut >= 0 ? clean.slice(cut + 1) : clean;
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
  const editor = copy.editor;
  if (id === editor?.state?.scratch?.id) return;
  if (copy.own.closing.has(id)) return;
  const name = buf.name || "Buffer";
  copy.own.closing.add(id);
  cx.spawn(async () => {
    try {
      const reply = await copy.call({ op: "close", id });
      if (copy.own.closed) return;
      reportEditorCall(editor, reply);
      if (reply?.error === "scratch") {
        return;
      } else if (reply?.error === "modified") {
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
  copy.own.crumbWidth = null;
  copy.own.closing = new Set();
  copy.own.closed = false;
}

export function close(copy) {
  copy.own.closed = true;
}

export function initMenu(copy, cx) {
  copy.own.menuScroll = ScrollHandle.new();
  const p = copy.checking ? {} : (props() ?? {});
  const items = copy.checking
    ? SAMPLE_MENU_ITEMS
    : (Array.isArray(p.items) ? p.items.filter((it) => it && typeof it.path === "string" && typeof it.label === "string") : []);
  const activeRoot = typeof p.activeRoot === "string" ? p.activeRoot : null;
  const activeIdx = activeRoot ? items.findIndex((it) => it.path === activeRoot) : -1;
  copy.own.at = activeIdx >= 0 ? activeIdx : 0;
  if (activeIdx >= 0) copy.own.menuScroll.scroll_to_item(activeIdx);
  copy.own.handle = cx.focus_handle();
  if (!copy.checking) copy.own.handle.focus();
}

export function closeMenu(copy) {
  copy.own.menuScroll?.release?.();
  copy.own.menuScroll = null;
}

export function renderMenu(copy) {
  if (!copy.own.menuScroll) copy.own.menuScroll = ScrollHandle.new();
  const t = theme();
  const hairline = isHairline();
  const p = copy.checking ? {} : (props() ?? {});
  const items = copy.checking
    ? SAMPLE_MENU_ITEMS
    : (Array.isArray(p.items) ? p.items.filter((it) => it && typeof it.path === "string" && typeof it.label === "string") : []);
  const activeRoot = typeof p.activeRoot === "string" ? p.activeRoot : null;
  const homeDir = typeof p.homeDir === "string" ? p.homeDir : "";
  const overlay = p.overlay;
  const spaceKey = typeof p.spaceKey === "string" ? p.spaceKey : null;
  const at = items.length ? Math.max(0, Math.min(copy.own.at ?? 0, items.length - 1)) : 0;

  const choose = (index) => {
    const item = items[index];
    if (!item || copy.checking) return;
    copy.navigate({ kind: "root", path: item.path, spaceKey });
    if (overlay) closeOverlay(overlay);
  };

  const moveTo = (index, cx) => {
    copy.own.at = index;
    copy.own.menuScroll?.scroll_to_item(index);
    cx.stop_propagation();
    cx.notify();
  };

  const onKey = (e, cx) => {
    if (!items.length) {
      if (e.key === "escape" && overlay) {
        cx.stop_propagation();
        closeOverlay(overlay);
      }
      return;
    }
    if (e.key === "down") {
      moveTo((at + 1) % items.length, cx);
    } else if (e.key === "up") {
      moveTo((at + items.length - 1) % items.length, cx);
    } else if (e.key === "home") {
      moveTo(0, cx);
    } else if (e.key === "end") {
      moveTo(items.length - 1, cx);
    } else if (e.key === "enter") {
      cx.stop_propagation();
      choose(at);
    } else if (e.key === "escape" && overlay) {
      cx.stop_propagation();
      closeOverlay(overlay);
    }
  };

  if (hairline) {
    return v_flex()
      .id("editor-crumb-menu")
      .when(Boolean(copy.own.handle), (el) => el.track_focus(copy.own.handle))
      .w_full()
      .min_h(0)
      .max_h(CRUMB_MENU_MAX_H)
      .overflow_y_scrollbar()
      .track_scroll(copy.own.menuScroll)
      .py(4)
      .gap(0)
      .rounded(S.radius.card)
      .border_1()
      .border_color(t.border)
      .bg(t.popover)
      .text_size(S.fontSize.body)
      .on_key_down(onKey)
      .children(items.map((item, i) => {
        const isRoot = activeRoot === item.path;
        const displayPath = formatRootDisplay(item.path, homeDir) || item.path;
        return h_flex()
          .id(`editor-crumb-menu-${i}`)
          .h(S.rowHeight)
          .flex_none()
          .px(S.padX)
          .gap(7)
          .items_center()
          .cursor_pointer()
          .text_color(isRoot ? t.accent : t.foreground)
          .when(isRoot, (el) => el.font_medium())
          .when(i === at, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .tooltip(`Show ${displayPath} in Files`)
          .on_click(() => choose(i))
          .child(svg("mods/files/folder.svg").size(12).flex_none().text_color(isRoot ? t.accent : t.muted))
          .child(div().flex_1().min_w(0).truncate().child(item.label));
      }));
  }

  return v_flex()
    .id("editor-crumb-menu")
    .when(Boolean(copy.own.handle), (el) => el.track_focus(copy.own.handle))
    .w_full()
    .min_h(0)
    .max_h(CRUMB_MENU_MAX_H)
    .overflow_y_scrollbar()
    .track_scroll(copy.own.menuScroll)
    .p(6)
    .gap(2)
    .rounded(10)
    .border_1()
    .border_color(t.input)
    .bg(t.popover)
    .text_size(12)
    .on_key_down(onKey)
    .children(items.map((item, i) => {
      const isRoot = activeRoot === item.path;
      const displayPath = formatRootDisplay(item.path, homeDir) || item.path;
      return h_flex()
        .id(`editor-crumb-menu-${i}`)
        .h(26)
        .flex_none()
        .px(10)
        .gap(7)
        .rounded_full()
        .border_1()
        .items_center()
        .cursor_pointer()
        .text_color(isRoot ? t.accent : t.foreground)
        .when(isRoot, (el) => el.font_semibold())
        .when(i === at, (el) => el.bg(t.selected).border_color(t.accent))
        .when(i !== at, (el) => el.border_color(t.popover))
        .hover((s) => s.bg(t.hover))
        .tooltip(`Show ${displayPath} in Files`)
        .on_click(() => choose(i))
        .child(svg("mods/files/folder.svg").size(13).flex_none().text_color(isRoot ? t.accent : t.muted))
        .child(div().flex_1().min_w(0).truncate().child(item.label));
    }));
}

export function render(copy) {
  if (!copy.own.scroll) init(copy);
  const t = theme();
  const hairline = isHairline();
  const settingsObj = settings();
  const mono = monoFont(settingsObj);
  const editor = copy.editor ?? {};
  const state = editor.state ?? null;
  const status = editor.status ?? "off";
  const remoteOnly = Boolean(editor.space && !editor.key);
  const treeOn = featureOn(editor.features ?? {}, "tree");
  const history = editor.history ?? { canBack: false, canForward: false, backPath: null, forwardPath: null };
  const activeTreeRoot = typeof editor.treeRoot === "string" ? editor.treeRoot : null;
  const stop = (_e, cx) => cx.stop_propagation();

  const onRootSize = (size, cx) => {
    const nextCompact = size.height > 0 && size.height < COMPACT_HEIGHT_THRESHOLD;
    if (nextCompact !== copy.own.compact) {
      copy.own.compact = nextCompact;
      cx.notify();
    }
  };

  if (!state) {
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

  const rawBuffers = Array.isArray(state.buffers) ? state.buffers : [];
  const scratchId = Number.isInteger(state.scratch?.id) ? state.scratch.id : null;
  const scratchIdx = scratchId !== null ? rawBuffers.findIndex((b) => b.id === scratchId) : -1;
  const buffers = scratchIdx > 0
    ? [rawBuffers[scratchIdx], ...rawBuffers.slice(0, scratchIdx), ...rawBuffers.slice(scratchIdx + 1)]
    : rawBuffers;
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
    const isScratch = scratchId !== null && buf.id === scratchId;
    const pinEl = isScratch
      ? svg("mods/workspace-chrome/pin.svg")
          .size(hairline ? 10.5 : 11)
          .flex_none()
          .text_color(buf.current ? (hairline ? t.foreground : t.accent) : t.dim)
      : null;
    const closeEl = isScratch
      ? null
      : div()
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
        .tooltip(isScratch ? `${label.full} (pinned scratch page)` : label.full)
        .when(i <= activeIdx, (el) => el.on_size_change((_size, cx) => {
          if (activeIdx >= 0) {
            copy.own.scroll.scroll_to_item(activeIdx);
            cx.notify();
          }
        }))
        .when(buf.current, (el) => el.text_color(t.foreground).font_medium())
        .when(!buf.current, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .when(!isScratch, (el) => el.on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); closeBuffer(copy, buf, cx); }))
        .on_click((_e, cx) => selectBuffer(copy, buf, cx))
        .when(Boolean(pinEl), (el) => el.child(pinEl))
        .when(buf.modified, (el) => el.child(div().size(S.dot).flex_none().rounded(S.radius.dot).bg(t.blocked)))
        .child(div().max_w(160).truncate().child(label.name))
        .when(Boolean(label.hint), (el) => el.child(
          div().max_w(80).truncate().text_size(S.fontSize.small).text_color(t.dim).child(label.hint),
        ))
        .when(Boolean(closeEl), (el) => el.child(closeEl))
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
      .when(Boolean(pinEl), (el) => el.child(pinEl))
      .when(buf.modified, (el) => el.child(div().size(6).flex_none().rounded_full().bg(t.blocked)))
      .child(div().max_w(160).truncate().child(label.name))
      .when(Boolean(label.hint), (el) => el.child(
        div().max_w(80).truncate().text_size(11).text_color(t.dim).child(label.hint),
      ))
      .when(Boolean(closeEl), (el) => el.child(closeEl));

    return h_flex()
      .id(`editor-tab-${buf.id}`)
      .h_full()
      .relative()
      .items_center()
      .flex_none()
      .cursor_pointer()
      .tooltip(isScratch ? `${label.full} (pinned scratch page)` : label.full)
      .when(i <= activeIdx, (el) => el.on_size_change((_size, cx) => {
        if (activeIdx >= 0) {
          copy.own.scroll.scroll_to_item(activeIdx);
          cx.notify();
        }
      }))
      .when(!isScratch, (el) => el.on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); closeBuffer(copy, buf, cx); }))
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

  const navBtn = (id, glyph, { enabled, tip, onClick }) => {
    const el = div()
      .id(id)
      .h(hairline ? 18 : 20)
      .w(hairline ? 20 : 22)
      .flex()
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(hairline ? S.radius.chip : 6)
      .border_1()
      .text_size(hairline ? S.fontSize.small : 11)
      .tooltip(tip)
      .child(glyph);
    if (!enabled) {
      return el.border_color(t.border).text_color(t.dim);
    }
    return el
      .bg(hairline ? t.raised : t.surface)
      .border_color(t.input)
      .text_color(t.foreground)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", stop)
      .on_click((e, cx) => {
        cx.stop_propagation();
        if (!copy.checking) onClick(e, cx);
      });
  };

  const canBack = !remoteOnly && Boolean(history.canBack);
  const canForward = !remoteOnly && Boolean(history.canForward);
  const canUp = !remoteOnly && treeOn && Boolean(activeTreeRoot);
  const upTarget = activeTreeRoot ? parentFolder(activeTreeRoot) : null;
  const backTip = remoteOnly
    ? "Available on local spaces only"
    : canBack
      ? `Back to ${basenameOf(history.backPath)}`
      : "No previous file";
  const forwardTip = remoteOnly
    ? "Available on local spaces only"
    : canForward
      ? `Forward to ${basenameOf(history.forwardPath)}`
      : "No next file";
  const upTip = remoteOnly
    ? "Available on local spaces only"
    : !treeOn
      ? "Files tree integration is off in settings"
      : !activeTreeRoot
        ? "No folder open"
        : activeTreeRoot === "/"
          ? "Tree root is already at /"
          : `Show parent folder in Files (${formatRootDisplay(upTarget, homeDir) || upTarget})`;

  const backButton = navBtn("editor-nav-back", "←", {
    enabled: canBack,
    tip: backTip,
    onClick: () => copy.navigate({ kind: "back" }),
  });
  const forwardButton = navBtn("editor-nav-forward", "→", {
    enabled: canForward,
    tip: forwardTip,
    onClick: () => copy.navigate({ kind: "forward" }),
  });
  const upButton = navBtn("editor-nav-up", "↑", {
    enabled: canUp,
    tip: upTip,
    onClick: () => copy.navigate({ kind: "up" }),
  });

  const parts = currentBuf?.path
    ? breadcrumbParts(currentBuf.path, homeDir)
    : { folders: folderParts(state.cwd, homeDir), file: currentBuf?.name || "" };
  const fullTip = currentBuf?.path
    ? (formatRootDisplay(currentBuf.path, homeDir) || currentBuf.path)
    : (formatRootDisplay(state.cwd, homeDir) || state.cwd || currentBuf?.name || "");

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
      .gap(6)
      .items_center()
      .bg(hairline ? t.chrome : t.canvas)
      .border_b(hairline ? S.border : 1)
      .border_color(t.border)
      .on_size_change(onRootSize)
      .child(tabStrip)
      .when(Boolean(editor.preview), previewButton)
      .child(div().w(1).h(14).flex_none().bg(t.border))
      .child(backButton)
      .child(forwardButton)
      .child(upButton)
      .when(Boolean(fullTip), (el) => el.child(
        div()
          .id("editor-tabs-crumb")
          .flex_none()
          .max_w(150)
          .min_w(0)
          .truncate()
          .when(hairline, (x) => x.font_family(mono).text_size(S.fontSize.small))
          .when(!hairline, (x) => x.text_size(11))
          .text_color(t.muted)
          .tooltip(fullTip)
          .child(parts.file || fullTip),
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

  const onCrumbSize = (size, cx) => {
    const w = logicalWidth(size?.width, settingsObj);
    if (w !== null && (copy.own.crumbWidth === null || Math.abs(w - copy.own.crumbWidth) >= 2)) {
      copy.own.crumbWidth = w;
      cx.notify();
    }
  };

  const availWidth = copy.own.crumbWidth !== null
    ? Math.max(80, copy.own.crumbWidth - (hairline ? 104 : 114))
    : null;
  const collapsed = collapseBreadcrumbs(parts.folders, parts.file, availWidth, {
    charWidth: hairline ? 6.8 : 7.0,
    buttonPad: hairline ? 12 : 14,
  });
  const foldersEnabled = !remoteOnly && treeOn;

  const sep = () => div().flex_none().text_color(t.dim).child("/");

  const folderBtn = (id, seg) => {
    const isRoot = foldersEnabled && activeTreeRoot === seg.path;
    const displayPath = formatRootDisplay(seg.path, homeDir) || seg.path;
    const tip = remoteOnly
      ? "Available on local spaces only"
      : !treeOn
        ? "Files tree integration is off in settings"
        : `Show ${displayPath} in Files`;
    const el = h_flex()
      .id(id)
      .h(hairline ? 18 : 20)
      .px(hairline ? 5 : 6)
      .flex_none()
      .items_center()
      .rounded(hairline ? S.radius.chip : 6)
      .border_1()
      .tooltip(tip)
      .child(div().max_w(140).truncate().child(seg.label));

    if (!foldersEnabled) {
      return el.border_color(t.chrome).text_color(t.dim);
    }
    return el
      .cursor_pointer()
      .when(isRoot, (x) => x
        .bg(withAlpha(t.accent, hairline ? 0.14 : 0.18))
        .border_color(hairline ? withAlpha(t.accent, 0.55) : t.accent)
        .text_color(t.foreground)
        .font_medium()
        .hover((s) => s.bg(withAlpha(t.accent, hairline ? 0.22 : 0.26))))
      .when(!isRoot, (x) => x
        .bg(hairline ? t.chrome : t.surface)
        .border_color(hairline ? t.border : t.input)
        .text_color(t.accent)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (!copy.checking) copy.navigate({ kind: "root", path: seg.path });
      });
  };

  const hiddenHasRoot = foldersEnabled && collapsed.hidden.some((seg) => seg.path === activeTreeRoot);
  const moreBtn = collapsed.hidden.length > 0
    ? (() => {
        const tip = remoteOnly
          ? "Available on local spaces only"
          : !treeOn
            ? "Files tree integration is off in settings"
            : `Show ${collapsed.hidden.length} hidden parent ${collapsed.hidden.length === 1 ? "folder" : "folders"}`;
        const el = h_flex()
          .id("editor-crumb-more")
          .h(hairline ? 18 : 20)
          .px(6)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(hairline ? S.radius.chip : 6)
          .border_1()
          .tooltip(tip)
          .child("…");
        if (!foldersEnabled) return el.border_color(t.chrome).text_color(t.dim);
        return el
          .cursor_pointer()
          .when(hiddenHasRoot, (x) => x
            .bg(withAlpha(t.accent, hairline ? 0.14 : 0.18))
            .border_color(hairline ? withAlpha(t.accent, 0.55) : t.accent)
            .text_color(t.foreground)
            .font_medium())
          .when(!hiddenHasRoot, (x) => x
            .bg(hairline ? t.raised : t.surface)
            .border_color(t.input)
            .text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_mouse_down("left", stop)
          .on_click((e, cx) => {
            cx.stop_propagation();
            if (copy.checking) return;
            const rowH = hairline ? S.rowHeight : 28;
            openOverlay({
              mod: "nvim-editor",
              kind: "popup",
              frame: "none",
              width: 220,
              height: Math.min(CRUMB_MENU_MAX_H, collapsed.hidden.length * rowH + 14),
              at: anchorFromEvent(e),
              props: {
                role: "crumb-menu",
                items: collapsed.hidden,
                activeRoot: activeTreeRoot,
                spaceKey: editor.key ?? null,
                homeDir,
              },
            });
          });
      })()
    : null;

  const crumbItems = [];
  collapsed.leading.forEach((seg, i) => {
    if (i > 0) crumbItems.push(sep());
    crumbItems.push(folderBtn(`editor-crumb-${i}`, seg));
  });
  if (moreBtn) {
    if (crumbItems.length > 0) crumbItems.push(sep());
    crumbItems.push(moreBtn);
  }
  collapsed.trailing.forEach((seg, i) => {
    if (crumbItems.length > 0) crumbItems.push(sep());
    crumbItems.push(folderBtn(`editor-crumb-tail-${i}`, seg));
  });
  if (parts.file) {
    if (crumbItems.length > 0) crumbItems.push(sep());
    crumbItems.push(
      div()
        .id("editor-crumb-file")
        .min_w(0)
        .flex_1()
        .truncate()
        .text_color(t.foreground)
        .font_medium()
        .tooltip(fullTip)
        .child(parts.file),
    );
  }

  const crumbRow = h_flex()
    .id("editor-tabs-crumb")
    .w_full()
    .min_w(0)
    .h(hairline ? 24 : 26)
    .flex_none()
    .px(hairline ? S.padX : 10)
    .gap(4)
    .items_center()
    .overflow_hidden()
    .bg(t.chrome)
    .border_b(hairline ? S.border : 1)
    .border_color(t.border)
    .when(hairline, (el) => el.font_family(mono).text_size(S.fontSize.small))
    .when(!hairline, (el) => el.text_size(11.5))
    .on_size_change(onCrumbSize)
    .child(backButton)
    .child(forwardButton)
    .child(upButton)
    .child(div().w(1).h(14).mx(2).flex_none().bg(t.border))
    .when(crumbItems.length > 0, (el) => el.children(crumbItems))
    .when(crumbItems.length === 0, (el) => el.child(
      div().min_w(0).flex_1().truncate().text_color(t.dim).child(state.cwd || ""),
    ));

  return v_flex()
    .id("editor-tabs-root")
    .size_full()
    .min_w(0)
    .on_size_change(onRootSize)
    .child(tabsRow)
    .child(crumbRow);
}
