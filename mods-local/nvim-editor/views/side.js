// views/side.js: the role `side` — Pickr marks, the send queue, coordinator strip
// and controls for the right-rail block `editor-side`.
//
// Reads only `copy.editor` (published by ./sync.js via ./store.js) and acts through `copy.call`,
// `copy.command` and `copy.queue`. Uses ../_lib/fold.js for the right-rail header fold.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { layout, props, run, settings, setShared, shared, theme } from "herdr";
import { FOLD_KEY, foldCommands, isFolded, railBlock } from "../../_lib/fold.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../../_lib/look.js";
import { coordinatorTooltip } from "../../_lib/coordinator.js";
import { coordinatorBadge } from "../../_lib/coordinator-chip.js";
import { BUSY_NOTICE } from "../store.js";

const FOLD_MOD = "nvim-editor";
const FOLD_HEAD = 42;
const QUEUE_PREVIEW_MAX = 140;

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

function relativePath(filePath, cwd) {
  const path = typeof filePath === "string" ? filePath : "";
  if (!path) return "(no file)";
  const base = typeof cwd === "string" ? cwd.replace(/\/+$/, "") : "";
  if (!base) return path;
  if (path === base) return ".";
  if (path.startsWith(`${base}/`)) return path.slice(base.length + 1);
  return path;
}

function lineRange(from, to) {
  const start = Number.isInteger(from) && from > 0 ? from : 0;
  const end = Number.isInteger(to) && to > 0 ? to : 0;
  if (!start) return "";
  return end > start ? `:${start}-${end}` : `:${start}`;
}

function queuePreview(item) {
  const source = typeof item?.preview === "string" && item.preview
    ? item.preview
    : (typeof item?.text === "string" ? item.text : "");
  const collapsed = source.replace(/\s+/g, " ").trim();
  if (!collapsed) return "(empty message)";
  if (collapsed.length <= QUEUE_PREVIEW_MAX) return collapsed;
  return `${collapsed.slice(0, QUEUE_PREVIEW_MAX - 1)}…`;
}

function stateStyle(state, t) {
  switch (state) {
    case "pending":
      return { label: "pending", color: t.muted, tint: null, border: t.border };
    case "sending":
      return { label: "sending", color: t.working ?? t.accent, tint: alpha(t.working ?? t.accent, "16"), border: alpha(t.working ?? t.accent, "66") };
    case "sent":
      return { label: "sent", color: t.done ?? t.accent, tint: alpha(t.done ?? t.accent, "12"), border: alpha(t.done ?? t.accent, "55") };
    case "unconfirmed":
      return { label: "unconfirmed", color: t.blocked ?? t.accent, tint: alpha(t.blocked ?? t.accent, "16"), border: alpha(t.blocked ?? t.accent, "70") };
    case "refused":
      return { label: "refused", color: t.ansi1 ?? t.blocked ?? t.foreground, tint: alpha(t.ansi1 ?? t.blocked ?? t.foreground, "14"), border: alpha(t.ansi1 ?? t.blocked ?? t.foreground, "66") };
    default:
      return { label: String(state || "pending"), color: t.dim, tint: null, border: t.border };
  }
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

function renderHeader(copy, t, mono, hairline, { markCount, activeQueueCount }) {
  const mark = foldMark(copy);
  const marksBadge = `${markCount} ${markCount === 1 ? "mark" : "marks"}`;
  const queueBadge = activeQueueCount > 0 ? `${activeQueueCount} queued` : null;

  if (hairline) {
    return h_flex().id("editor-side-head").h(FOLD_HEAD).flex_none().px(S.padX).gap(S.gap).items_center()
      .border_b(S.border).border_color(t.border)
      .cursor_pointer().on_click(() => foldClick(copy))
      .when(mark !== null, (el) => el.child(div().w(10).flex_none().text_size(S.fontSize.label).text_color(t.dim).child(mark)))
      .child(div().flex_none().text_size(S.fontSize.body).font_semibold().text_color(t.foreground).child("Editor"))
      .child(div().px(6).h(18).flex().flex_none().items_center().rounded(S.radius.badge)
        .border_1().border_color(t.border).font_family(mono)
        .text_size(S.fontSize.label).text_color(t.muted).child(marksBadge))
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
    .child(div().px(7).py(1).flex_none().rounded_full().bg(t.raised).font_family(mono)
      .text_size(10).text_color(t.foreground).child(marksBadge))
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
      .tooltip("Set a coordinator in this space to enable Send now and Add to queue.")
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
      .on_click((_e, cx) => onClick(cx));
  } else if (active) {
    el = el.border_1().border_color(t.accent).bg(alpha(t.accent, hairline ? "18" : "24"))
      .text_color(t.foreground).font_medium().cursor_pointer()
      .hover((s) => s.bg(alpha(t.accent, "2e")))
      .on_click((_e, cx) => onClick(cx));
  } else {
    el = el.border_1().border_color(hairline ? t.input : t.border).bg(t.raised)
      .text_color(t.foreground).font_medium().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => onClick(cx));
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

function renderMarkRow(mark, index, { cwd, copy, t, mono, hairline }) {
  const rel = relativePath(mark.path, cwd);
  const loc = `${rel}${lineRange(mark.from, mark.to)}`;
  const comment = typeof mark.comment === "string" ? mark.comment.trim() : "";
  const excerpt = typeof mark.text === "string" ? mark.text.replace(/\s+/g, " ").trim() : "";
  const canJump = Boolean(mark.path);
  const rowId = `editor-mark-${mark.id || index}`;

  return v_flex().id(rowId).w_full().min_w(0).px(hairline ? 8 : 10).py(5).gap(2)
    .rounded(hairline ? S.radius.card : 8).bg(t.surface).border_1().border_color(t.border)
    .when(canJump, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => runCall(copy, cx, {
        op: "open",
        path: mark.path,
        line: Number.isInteger(mark.from) && mark.from > 0 ? mark.from : 1,
      })))
    .child(h_flex().w_full().min_w(0).gap(6).items_center()
      .child(div().flex_1().min_w(0).truncate().font_family(mono)
        .text_size(hairline ? S.fontSize.small : 11).font_medium().text_color(t.accent)
        .when(Boolean(mark.path), (el) => el.tooltip(mark.path))
        .child(loc))
      .child(removeIconButton(`editor-mark-del-${mark.id || index}`, "Remove mark", t, hairline, (cx) => {
        runCall(copy, cx, { op: "mark_remove", id: mark.id });
      })))
    .when(Boolean(comment), (el) => el.child(
      div().w_full().min_w(0).whitespace_normal()
        .text_size(hairline ? S.fontSize.body : 12).line_height(1.35).text_color(t.foreground)
        .child(comment),
    ))
    .when(Boolean(excerpt) && excerpt !== comment, (el) => el.child(
      div().w_full().min_w(0).truncate().font_family(mono)
        .text_size(hairline ? S.fontSize.label : 10.5).text_color(comment ? t.dim : t.muted)
        .child(excerpt),
    ));
}

function renderQueueRow(item, index, { copy, t, mono, hairline }) {
  const st = stateStyle(item.state, t);
  const preview = queuePreview(item);
  const fullText = typeof item?.text === "string" ? item.text : preview;
  const reason = typeof item?.reason === "string" && item.reason.trim() ? item.reason.trim() : null;
  const isUnconfirmed = item.state === "unconfirmed";
  const canRemove = item.state === "pending" || item.state === "sent";
  const isSent = item.state === "sent";
  const rowId = `editor-queue-${item.id || index}`;

  const stateBadge = h_flex().flex_none().px(6).h(16).gap(4).items_center()
    .rounded(S.radius.badge).border_1().border_color(st.border)
    .when(Boolean(st.tint), (el) => el.bg(st.tint))
    .font_family(mono).text_size(S.fontSize.label).font_medium().text_color(st.color)
    .child(div().size(5).flex_none().rounded(S.radius.dot).bg(st.color))
    .child(st.label);

  const reasonColor = item.state === "refused"
    ? (t.ansi1 ?? t.blocked ?? t.muted)
    : (isUnconfirmed ? (t.blocked ?? t.muted) : t.dim);

  return v_flex().id(rowId).w_full().min_w(0).px(hairline ? 8 : 10).py(5).gap(3)
    .rounded(hairline ? S.radius.card : 8)
    .bg(isUnconfirmed && st.tint ? st.tint : t.surface)
    .border_1().border_color(isUnconfirmed || item.state === "refused" ? st.border : t.border)
    .child(h_flex().w_full().min_w(0).gap(6).items_center()
      .child(stateBadge)
      .when(item.mode === "now", (el) => el.child(
        div().flex_none().px(5).h(16).flex().items_center().rounded(S.radius.chip)
          .border_1().border_color(t.border).font_family(mono)
          .text_size(S.fontSize.label).text_color(t.dim).child("now"),
      ))
      .child(div().flex_1().min_w(0))
      .when(canRemove, (el) => el.child(
        removeIconButton(`editor-queue-del-${item.id || index}`, "Remove queued item", t, hairline, (cx) => {
          runQueue(copy, cx, { remove: item.id });
        }),
      )))
    .child(div().w_full().min_w(0).whitespace_normal()
      .text_size(hairline ? S.fontSize.body : 12).line_height(1.35)
      .text_color(isSent ? t.muted : t.foreground)
      .when(fullText.length > QUEUE_PREVIEW_MAX, (el) => el.tooltip(fullText))
      .child(preview))
    .when(Boolean(reason), (el) => el.child(
      div().w_full().min_w(0).whitespace_normal()
        .text_size(hairline ? S.fontSize.small : 11).text_color(reasonColor)
        .child(reason),
    ))
    .when(isUnconfirmed || item.state === "refused", (el) => el.child(
      h_flex().w_full().pt(2).gap(6).items_center()
        .child(actionButton({
          id: `editor-queue-retry-${item.id || index}`,
          label: "Retry",
          t,
          hairline,
          primary: true,
          tip: "Request delivery again",
          onClick: (cx) => runQueue(copy, cx, { retry: item.id }),
        }))
        .child(actionButton({
          id: `editor-queue-remove-${item.id || index}`,
          label: "Remove",
          t,
          hairline,
          tip: "Remove this item",
          onClick: (cx) => runQueue(copy, cx, { remove: item.id }),
        })),
    ));
}

export function render(copy, cx) {
  const t = theme();
  const hairline = isHairline();
  const mono = monoFont();
  const framed = !props()?.overlay;
  const editor = copy?.editor ?? {};
  const features = editor.features ?? {};
  const status = editor.status ?? "off";
  const state = editor.state ?? null;
  const cwd = typeof state?.cwd === "string" ? state.cwd : "";
  const pickrOn = state?.pickr?.on === true;
  const marks = Array.isArray(state?.pickr?.marks) ? state.pickr.marks : [];
  const queue = editor.queue;
  const coordinator = editor.coordinator && typeof editor.coordinator.address === "string" ? editor.coordinator : null;
  const notice = typeof editor.notice === "string" && editor.notice ? editor.notice : null;
  const localError = typeof copy.own?.error === "string" && copy.own.error ? copy.own.error : null;

  const editorLive = status === "live";
  const hasCoordinator = Boolean(coordinator);
  const pickrFeatureOn = features.pickr !== false;
  const queueFeatureOn = features.queue !== false;
  const canSendNow = hasCoordinator && editorLive;
  const canQueue = hasCoordinator && editorLive && queueFeatureOn;
  const activeQueueCount = queue.items.filter((i) => i.state === "pending" || i.state === "sending" || i.state === "unconfirmed").length;

  const padX = hairline ? S.padX : 10;
  const sectionGap = hairline ? 10 : 12;
  const marksEmptyText = !editorLive
    ? (status === "starting" ? "Starting editor…" : status === "off" ? "Editor is off." : "No editor open in this space.")
    : (pickrOn ? "Pickr is on. Select a block in Neovim to add a mark." : "No marks yet. Turn Pickr on to mark blocks.");

  const sendTip = !hasCoordinator
    ? "No coordinator in this space"
    : (!editorLive ? "Open the editor in this space first" : "Send marks to the coordinator now");
  const queueTip = !hasCoordinator
    ? "No coordinator in this space"
    : (!queueFeatureOn ? "Send queue is off in Settings" : (!editorLive ? "Open the editor in this space first" : "Add marks to the send queue"));

  return v_flex().id("editor-side").size_full().min_h(0).overflow_hidden()
    .text_color(t.foreground).text_size(hairline ? S.fontSize.body : 12.5)
    .when(framed && hairline, (el) => el.rounded(S.radius.panel).bg(t.chrome).border_1().border_color(t.border))
    .when(framed && !hairline, (el) => el.rounded(12).bg(t.chrome).border_1().border_color(t.border))
    .child(renderHeader(copy, t, mono, hairline, { markCount: marks.length, activeQueueCount }))
    .child(renderCoordinatorBar(coordinator, t, mono, hairline))
    .when(Boolean(localError), (el) => el.child(
      renderBanner("editor-side-error", localError, t.ansi1 ?? t.blocked ?? t.foreground, t, hairline, (dismissCx) => {
        copy.own.error = null;
        dismissCx.notify();
      }),
    ))
    .when(Boolean(notice) && notice !== localError, (el) => el.child(
      renderBanner("editor-side-notice", notice, t.blocked ?? t.accent, t, hairline, null),
    ))
    .child(v_flex().id("editor-side-scroll").flex_1().min_h(0).overflow_y_scrollbar()
      .px(padX).py(hairline ? 8 : 10).gap(sectionGap)
      // Section 1: Marks
      .child(v_flex().id("editor-marks-section").w_full().min_w(0).gap(6)
        .child(h_flex().w_full().min_w(0).gap(6).items_center()
          .child(div().flex_none().text_size(hairline ? S.fontSize.label : 11).font_semibold().text_color(t.dim)
            .child(hairline ? "MARKS" : "Marks"))
          .child(div().flex_none().font_family(mono).text_size(hairline ? S.fontSize.label : 10.5).text_color(t.muted)
            .child(String(marks.length)))
          .child(div().flex_1().min_w(0))
          .child(subtleButton({
            id: "editor-pickr-toggle",
            label: pickrOn ? "Pickr: On" : "Pickr",
            t,
            hairline,
            active: pickrOn && editorLive,
            disabled: !editorLive || !pickrFeatureOn,
            dot: pickrOn && editorLive ? t.accent : t.dim,
            tip: !pickrFeatureOn
              ? "Pickr is off in Settings"
              : (!editorLive ? "Open the editor in this space first" : (pickrOn ? "Turn Pickr selection off" : "Turn Pickr selection on")),
            onClick: (clickCx) => runCall(copy, clickCx, { op: "pickr", on: !pickrOn }),
          }))
          .child(subtleButton({
            id: "editor-marks-clear",
            label: "Clear",
            t,
            hairline,
            disabled: !editorLive || marks.length === 0,
            tip: "Remove all marks",
            onClick: (clickCx) => runCall(copy, clickCx, { op: "marks_clear" }),
          })))
        .child(h_flex().w_full().min_w(0).gap(6).items_center()
          .child(actionButton({
            id: "editor-send-now",
            label: "Send now",
            t,
            hairline,
            primary: true,
            full: true,
            disabled: !canSendNow,
            tip: sendTip,
            onClick: (clickCx) => runCommand(copy, clickCx, "send-now"),
          }))
          .child(actionButton({
            id: "editor-add-queue",
            label: "Add to queue",
            t,
            hairline,
            full: true,
            disabled: !canQueue,
            tip: queueTip,
            onClick: (clickCx) => runCommand(copy, clickCx, "queue"),
          })))
        .when(marks.length === 0, (el) => el.child(
          div().py(4).whitespace_normal().text_size(hairline ? S.fontSize.small : 11.5).text_color(t.dim)
            .child(marksEmptyText),
        ))
        .children(marks.map((mark, index) => renderMarkRow(mark, index, { cwd, copy, t, mono, hairline }))))
      // Divider between Marks and Queue
      .child(div().w_full().h(1).flex_none().bg(t.border))
      // Section 2: Queue
      .child(v_flex().id("editor-queue-section").w_full().min_w(0).gap(6)
        .child(h_flex().w_full().min_w(0).gap(6).items_center()
          .child(div().flex_none().text_size(hairline ? S.fontSize.label : 11).font_semibold().text_color(t.dim)
            .child(hairline ? "QUEUE" : "Queue"))
          .child(div().flex_none().font_family(mono).text_size(hairline ? S.fontSize.label : 10.5).text_color(t.muted)
            .child(String(queue.items.length)))
          .when(queue.paused, (el) => el.child(
            div().flex_none().px(5).h(16).flex().items_center().rounded(S.radius.badge)
              .border_1().border_color(alpha(t.blocked ?? t.accent, "66"))
              .bg(alpha(t.blocked ?? t.accent, "16"))
              .font_family(mono).text_size(S.fontSize.label).text_color(t.blocked ?? t.accent)
              .child("paused"),
          ))
          .child(div().flex_1().min_w(0))
          .child(subtleButton({
            id: "editor-queue-pause-toggle",
            label: queue.paused ? "Resume" : "Pause",
            t,
            hairline,
            active: queue.paused,
            disabled: !queueFeatureOn && queue.items.length === 0,
            tip: queue.paused ? "Resume sending queued items" : "Pause sending queued items",
            onClick: (clickCx) => runQueue(copy, clickCx, queue.paused ? { resume: true } : { pause: true }),
          }))
          .child(subtleButton({
            id: "editor-queue-clear",
            label: "Clear",
            t,
            hairline,
            disabled: queue.items.length === 0,
            tip: "Clear the send queue of this space",
            onClick: (clickCx) => runQueue(copy, clickCx, { clear: true }),
          })))
        .child(div().w_full().min_w(0).whitespace_normal()
          .text_size(hairline ? S.fontSize.small : 11).text_color(t.dim)
          .child("Sends when the coordinator stops"))
        .when(queue.paused, (el) => el.child(
          h_flex().id("editor-queue-paused-banner").w_full().min_w(0).px(8).py(5).gap(6).items_center()
            .rounded(hairline ? S.radius.card : 8)
            .bg(alpha(t.blocked ?? t.accent, hairline ? "14" : "1f"))
            .border_1().border_color(alpha(t.blocked ?? t.accent, "66"))
            .child(div().flex_1().min_w(0).whitespace_normal()
              .text_size(hairline ? S.fontSize.small : 11).text_color(t.blocked ?? t.accent)
              .child(queue.reason ? `Paused: ${queue.reason}` : "Queue is paused.")),
        ))
        .when(!queue.paused && Boolean(queue.reason), (el) => el.child(
          renderBanner("editor-queue-error", queue.reason, t.blocked ?? t.accent, t, hairline, null),
        ))
        .when(queue.items.length === 0, (el) => el.child(
          div().py(4).whitespace_normal().text_size(hairline ? S.fontSize.small : 11.5).text_color(t.dim)
            .child(queueFeatureOn ? "No queued items." : "Send queue is off in Settings."),
        ))
        .children(queue.items.map((item, index) => renderQueueRow(item, index, { copy, t, mono, hairline })))));
}
