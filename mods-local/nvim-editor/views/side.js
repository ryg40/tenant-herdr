// views/side.js: role `side` — right-rail Editor block frame, header, coordinator strip,
// banners, scroll container, shared button primitives, and composition of Marks, Chat,
// Snippets, and Queue in vertical order.
//
// Reads only `copy.editor` (published by ./sync.js via ./store.js) and acts through `copy.call`,
// `copy.command`, `copy.queue`, and `copy.snippets`. Uses ../_lib/fold.js for the rail fold.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { layout, props, run, settings, setShared, shared, theme } from "herdr";
import { FOLD_KEY, foldCommands, isFolded, railBlock } from "../../_lib/fold.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../../_lib/look.js";
import { coordinatorTooltip } from "../../_lib/coordinator.js";
import { coordinatorBadge } from "../../_lib/coordinator-chip.js";
import { BUSY_NOTICE, OUTDATED_NOTICE } from "../store.js";
import { renderMarks } from "./marks.js";
import {
  clearChatSpaceError,
  closeChat,
  initChat,
  renderChat,
  setChatSpaceError,
  syncChat,
} from "./chat.js";
import {
  closeSnippets,
  handleSnippetResizeMove,
  handleSnippetResizeUp,
  initSnippets,
  renderSnippets,
  syncSnippets,
} from "./snippets.js";
import { renderQueue } from "./queue.js";

const FOLD_MOD = "nvim-editor";
const FOLD_HEAD = 42;

function hexColor(color) {
  if (typeof color !== "string") return null;
  const text = color.startsWith("#") ? color : `#${color}`;
  return /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(text) ? text : null;
}

function alpha(color, aa) {
  const h = hexColor(color);
  return h ? h.slice(0, 7) + aa : color;
}

function monoFont() {
  try {
    const f = settings()?.font_family;
    if (typeof f === "string" && f) return f;
  } catch { /* settings unavailable */ }
  return "JetBrains Mono";
}

function foldClick(copy) {
  if (copy.checking) return;
  const next = foldCommands(layout(), FOLD_MOD, FOLD_HEAD, shared(FOLD_KEY));
  if (!next) return;
  setShared(FOLD_KEY, next.saved);
  for (const [name, args] of next.commands) run(name, args);
}

function foldMark(copy) {
  if (copy.checking) return null;
  try {
    const block = railBlock(layout(), FOLD_MOD);
    return block ? (isFolded(block, FOLD_HEAD) ? "▸" : "▾") : null;
  } catch {
    return null;
  }
}

function runCall(copy, cx, req) {
  if (copy.checking) return;
  copy.own.error = null;
  cx.notify();
  Promise.resolve(copy.call(req)).then((res) => {
    if (res && typeof res.error === "string" && res.error) {
      copy.own.error = res.error === "busy" ? BUSY_NOTICE : res.error;
      cx.notify();
    }
  });
}

function runCommand(copy, cx, name) {
  if (copy.checking) return;
  copy.own.error = null;
  cx.notify();
  copy.command(name);
}

function runQueue(copy, cx, action) {
  if (copy.checking) return;
  copy.own.error = null;
  cx.notify();
  copy.queue(action);
}

function runSnippets(copy, cx, action) {
  if (copy.checking) return;
  copy.own.error = null;
  cx.notify();
  Promise.resolve(copy.snippets(action)).then((res) => {
    if (res && res.ok === false && typeof res.error === "string" && res.error) {
      copy.own.error = res.error === "busy" ? BUSY_NOTICE : res.error;
      cx.notify();
    }
  });
}

function runEnhance(copy, cx, action) {
  if (copy.checking) return Promise.resolve({ ok: true });
  copy.own.error = null;
  cx.notify();
  return Promise.resolve(copy.enhance?.(action))
    .catch((err) => ({ ok: false, error: String(err?.message ?? err) }))
    .then((res) => {
      if (
        res
        && res.ok === false
        && typeof res.error === "string"
        && res.error
        && action?.type !== "start"
        && action?.type !== "stop"
      ) {
        copy.own.error = res.error === "busy" ? BUSY_NOTICE : res.error;
        (copy.own?.snippets?.asyncCx ?? cx)?.notify?.();
      }
      return res;
    });
}

function runChat(copy, cx, action) {
  if (copy.checking) return Promise.resolve({ ok: true });
  const targetKey = action?.spaceKey ?? copy.editor?.key ?? null;
  clearChatSpaceError(copy, targetKey);
  cx.notify();
  return Promise.resolve(copy.chat?.(action))
    .catch((err) => ({ ok: false, error: String(err?.message ?? err) }))
    .then((res) => {
      if (
        res
        && res.ok === false
        && !res.needsReview
        && typeof res.error === "string"
        && res.error
      ) {
        setChatSpaceError(copy, targetKey, res.error === "busy" ? BUSY_NOTICE : res.error);
        (copy.own?.chat?.asyncCx ?? cx)?.notify?.();
      }
      return res;
    });
}

function renderBanner(id, text, toneColor, t, hairline, onDismiss) {
  const padX = hairline ? S.padX : 10;
  return h_flex().id(id).flex_none().mx(padX).mt(6).px(8).py(5).gap(6).items_start()
    .rounded(hairline ? S.radius.card : 8)
    .bg(alpha(toneColor, hairline ? "14" : "1f"))
    .border_1().border_color(alpha(toneColor, "66"))
    .child(div().flex_1().min_w(0).whitespace_normal()
      .text_size(hairline ? S.fontSize.small : 11.5).text_color(hairline ? toneColor : t.foreground)
      .child(text))
    .when(Boolean(onDismiss), (el) => el.child(
      div().id(`${id}-dismiss`).flex_none().text_size(12).text_color(t.muted).cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => onDismiss(cx))
        .child("×"),
    ));
}

function actionButton({ id, label, t, hairline, primary = false, active = false, disabled = false, full = false, tip = null, onClick }) {
  const radius = hairline ? S.radius.control : 999;
  const h = hairline ? S.controlHeight : 24;
  const size = hairline ? S.fontSize.small : 11;

  let el = h_flex().id(id).h(h).px(hairline ? 8 : 10).gap(5).items_center().justify_center()
    .rounded(radius).text_size(size)
    .when(full, (b) => b.flex_1().min_w(0))
    .when(!full, (b) => b.flex_none())
    .when(Boolean(tip), (b) => b.tooltip(tip));

  if (disabled) {
    el = el.border_1().border_color(t.border).bg(hairline ? t.canvas : t.surface)
      .text_color(t.dim).opacity(0.6).cursor_default();
  } else if (primary) {
    el = el.bg(t.solid).text_color(t.solid_foreground).font_semibold().cursor_pointer()
      .hover((s) => s.opacity(0.9))
      .on_click((e, cx) => onClick(cx, e));
  } else if (active) {
    el = el.border_1().border_color(t.accent).bg(alpha(t.accent, hairline ? "18" : "24"))
      .text_color(t.foreground).font_medium().cursor_pointer()
      .hover((s) => s.bg(alpha(t.accent, "2e")))
      .on_click((e, cx) => onClick(cx, e));
  } else {
    el = el.border_1().border_color(hairline ? t.input : t.border).bg(t.raised)
      .text_color(t.foreground).font_medium().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((e, cx) => onClick(cx, e));
  }

  return el.child(div().truncate().child(label));
}

function subtleButton({ id, label, t, hairline, active = false, disabled = false, tip = null, dot = null, onClick }) {
  const radius = hairline ? S.radius.chip : 999;
  const h = hairline ? 20 : 22;

  let el = h_flex().id(id).h(h).px(hairline ? 6 : 8).gap(4).flex_none().items_center().justify_center()
    .rounded(radius).border_1().text_size(hairline ? S.fontSize.label : 10.5)
    .when(Boolean(tip), (b) => b.tooltip(tip));

  if (disabled) {
    el = el.border_color(t.border).text_color(t.dim).opacity(0.55).cursor_default();
  } else if (active) {
    el = el.border_color(t.accent).bg(alpha(t.accent, hairline ? "1a" : "24"))
      .text_color(t.foreground).font_medium().cursor_pointer()
      .hover((s) => s.bg(alpha(t.accent, "2e")))
      .on_click((_e, cx) => onClick(cx));
  } else {
    el = el.border_color(t.border).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => onClick(cx));
  }

  return el
    .when(Boolean(dot), (b) => b.child(div().size(S.dot).flex_none().rounded(S.radius.dot).bg(dot)))
    .child(label);
}

function removeIconButton(id, tip, t, hairline, onClick) {
  return div().id(id).size(20).flex().flex_none().items_center().justify_center()
    .rounded(hairline ? S.radius.control : 5).text_color(t.muted).cursor_pointer()
    .hover((s) => s.bg(t.raised).text_color(t.foreground))
    .tooltip(tip)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
    .child(svg("mods/workspace-chrome/x.svg").size(10));
}

const SHARED_UI = Object.freeze({
  alpha,
  actionButton,
  subtleButton,
  removeIconButton,
  renderBanner,
  runCall,
  runCommand,
  runQueue,
  runSnippets,
  runEnhance,
  runChat,
});

function runPanel(copy, cx, editor, type) {
  if (copy.checking || copy.editor.key !== editor.key) return;
  copy.own.error = null;
  clearChatSpaceError(copy, editor.key);
  cx.notify();
  copy.panel({ type, key: editor.key, terminal: editor.terminal, pid: editor.outdated?.pid });
}

function renderHeader(copy, t, mono, hairline, { markCount, snippetCount, activeQueueCount }) {
  const editor = copy.editor;
  const refresh = div().id("editor-side-refresh").size(22).flex().flex_none().items_center().justify_center()
    .rounded(hairline ? S.radius.control : 5).text_color(t.muted).cursor_pointer()
    .hover((s) => s.bg(t.raised).text_color(t.foreground))
    .tooltip("Clear errors and check this editor again")
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => {
      cx.stop_propagation();
      runPanel(copy, cx, editor, "refresh");
    })
    .child(svg("frame/settings/refresh.svg").size(14));
  const mark = foldMark(copy);
  const marksBadge = `${markCount} ${markCount === 1 ? "mark" : "marks"}`;
  const snippetsBadge = snippetCount > 0 ? `${snippetCount} ${snippetCount === 1 ? "snippet" : "snippets"}` : null;
  const queueBadge = activeQueueCount > 0 ? `${activeQueueCount} queued` : null;

  if (hairline) {
    return h_flex().id("editor-side-head").h(FOLD_HEAD).flex_none().px(S.padX).gap(S.gap).items_center()
      .border_b(S.border).border_color(t.border)
      .cursor_pointer().on_click(() => foldClick(copy))
      .when(mark !== null, (el) => el.child(div().w(10).flex_none().text_size(S.fontSize.label).text_color(t.dim).child(mark)))
      .child(div().flex_none().text_size(S.fontSize.body).font_semibold().text_color(t.foreground).child("Editor"))
      .child(refresh)
      .child(div().px(6).h(18).flex().flex_none().items_center().rounded(S.radius.badge)
        .border_1().border_color(t.border).font_family(mono)
        .text_size(S.fontSize.label).text_color(t.muted).child(marksBadge))
      .when(Boolean(snippetsBadge), (el) => el.child(
        div().px(6).h(18).flex().flex_none().items_center().rounded(S.radius.badge)
          .border_1().border_color(t.border).font_family(mono)
          .text_size(S.fontSize.label).text_color(t.muted).child(snippetsBadge),
      ))
      .when(Boolean(queueBadge), (el) => el.child(
        div().px(6).h(18).flex().flex_none().items_center().rounded(S.radius.badge)
          .border_1().border_color(t.border).font_family(mono)
          .text_size(S.fontSize.label).text_color(t.muted).child(queueBadge),
      ))
      .child(div().flex_1().min_w(0));
  }

  return h_flex().id("editor-side-head").h(FOLD_HEAD).flex_none().px(12).gap(7).items_center()
    .border_b(1).border_color(t.border)
    .cursor_pointer().on_click(() => foldClick(copy))
    .when(mark !== null, (el) => el.child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(mark)))
    .child(div().flex_none().text_size(12.5).font_bold().text_color(t.foreground).child("Editor"))
    .child(refresh)
    .child(div().px(7).py(1).flex_none().rounded_full().bg(t.raised).font_family(mono)
      .text_size(10).text_color(t.foreground).child(marksBadge))
    .when(Boolean(snippetsBadge), (el) => el.child(
      div().px(7).py(1).flex_none().rounded_full().bg(t.surface).border_1().border_color(t.border)
        .font_family(mono).text_size(10).text_color(t.muted).child(snippetsBadge),
    ))
    .when(Boolean(queueBadge), (el) => el.child(
      div().px(7).py(1).flex_none().rounded_full().bg(t.surface).border_1().border_color(t.border)
        .font_family(mono).text_size(10).text_color(t.muted).child(queueBadge),
    ))
    .child(div().flex_1().min_w(0));
}

function renderCoordinatorBar(coordinator, t, mono, hairline) {
  const padX = hairline ? S.padX : 12;
  const bg = hairline ? t.canvas : t.surface;

  if (!coordinator) {
    return h_flex().id("editor-side-coord").h(26).flex_none().px(padX).gap(6).items_center()
      .bg(bg).border_b(1).border_color(t.border)
      .tooltip("Set a coordinator in this space to enable Send now and Add to queue shortcuts.")
      .child(coordinatorBadge("editor-side-coord-c", 15, t.dim, null, { round: !hairline }))
      .child(div().flex_1().min_w(0).truncate()
        .text_size(hairline ? S.fontSize.small : 11.5).text_color(t.dim)
        .child("No coordinator in this space"));
  }

  const statusColor = t[coordinator.status] ?? t.idle ?? t.dim;
  const label = typeof coordinator.name === "string" && coordinator.name ? coordinator.name : coordinator.address;
  const tip = coordinatorTooltip(coordinator);
  const metaParts = [coordinator.status, coordinator.address].filter(Boolean);
  const meta = metaParts.join(" · ");

  return h_flex().id("editor-side-coord").h(26).flex_none().px(padX).gap(6).items_center()
    .bg(bg).border_b(1).border_color(t.border)
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .child(coordinatorBadge("editor-side-coord-c", 15, statusColor, tip, { round: !hairline }))
    .child(div().size(S.dot).flex_none().rounded(S.radius.dot).bg(statusColor))
    .child(div().flex_1().min_w(0).truncate()
      .text_size(hairline ? S.fontSize.small : 11.5).font_medium().text_color(t.foreground)
      .child(label))
    .when(Boolean(meta), (el) => el.child(
      div().flex_none().font_family(mono).text_size(hairline ? S.fontSize.label : 10)
        .text_color(coordinator.status === "blocked" ? t.blocked : t.dim)
        .child(meta),
    ));
}

export function init(copy, cx) {
  initSnippets(copy, cx);
  initChat(copy, cx);
}

export function sync(copy, cx) {
  syncSnippets(copy, cx);
  syncChat(copy, cx);
}

export function close(copy) {
  closeChat(copy);
  return closeSnippets(copy);
}

export function render(copy) {
  const t = theme();
  const hairline = isHairline();
  const mono = monoFont();
  const framed = !props()?.overlay;
  const editor = copy?.editor ?? {};
  const state = editor.state ?? null;
  const marks = Array.isArray(state?.pickr?.marks) ? state.pickr.marks : [];
  const queueItems = Array.isArray(editor.queue?.items) ? editor.queue.items : [];
  const snippetItems = editor.key && Array.isArray(editor.snippets?.items) ? editor.snippets.items : [];
  const coordinator = editor.coordinator && typeof editor.coordinator.address === "string" ? editor.coordinator : null;
  const notice = typeof editor.notice === "string" && editor.notice ? editor.notice : null;
  const localError = typeof copy.own?.error === "string" && copy.own.error ? copy.own.error : null;

  const activeQueueCount = queueItems.filter((i) => i.state === "pending" || i.state === "sending" || i.state === "unconfirmed").length;
  const padX = hairline ? S.padX : 10;
  const sectionGap = hairline ? 10 : 12;
  const sectionCtx = { t, mono, hairline, editor, ui: SHARED_UI };

  return v_flex().id("editor-side").size_full().min_h(0).overflow_hidden()
    .text_color(t.foreground).text_size(hairline ? S.fontSize.body : 12.5)
    .when(framed && hairline, (el) => el.rounded(S.radius.panel).bg(t.chrome).border_1().border_color(t.border))
    .when(framed && !hairline, (el) => el.rounded(12).bg(t.chrome).border_1().border_color(t.border))
    .on_window_mouse_move((e, moveCx) => handleSnippetResizeMove(copy, e, moveCx))
    .on_window_mouse_up("left", (e, upCx) => handleSnippetResizeUp(copy, e, upCx))
    .child(renderHeader(copy, t, mono, hairline, {
      markCount: marks.length,
      snippetCount: snippetItems.length,
      activeQueueCount,
    }))
    .child(renderCoordinatorBar(coordinator, t, mono, hairline))
    .when(Boolean(localError) && localError !== OUTDATED_NOTICE, (el) => el.child(
      renderBanner("editor-side-error", localError, t.ansi1 ?? t.blocked ?? t.foreground, t, hairline, (dismissCx) => {
        copy.own.error = null;
        dismissCx.notify();
      }),
    ))
    .when(Boolean(notice) && (editor.outdated || notice !== localError), (el) => el.child(
      renderBanner("editor-side-notice", notice, t.blocked ?? t.accent, t, hairline, null),
    ))
    .when(Number.isSafeInteger(editor.outdated?.pid) && editor.outdated.pid > 0, (el) => el.child(
      h_flex().flex_none().mx(padX).mt(5).child(actionButton({
        id: "editor-side-restart", label: "Restart editor", t, hairline,
        tip: "Quit only when the editor is idle with all files saved and no unsent marks. The next use starts the updated editor.",
        onClick: (cx) => runPanel(copy, cx, editor, "restart"),
      })),
    ))
    .child(v_flex().id("editor-side-scroll").flex_1().min_h(0).overflow_y_scrollbar()
      .px(padX).py(hairline ? 8 : 10).gap(sectionGap)
      // Order: Marks, Chat, Snippets, Queue (folded by default)
      .child(renderMarks(copy, sectionCtx))
      .child(div().w_full().h(1).flex_none().bg(t.border))
      .child(renderChat(copy, sectionCtx))
      .child(div().w_full().h(1).flex_none().bg(t.border))
      .child(renderSnippets(copy, sectionCtx))
      .child(div().w_full().h(1).flex_none().bg(t.border))
      .child(renderQueue(copy, sectionCtx)));
}
