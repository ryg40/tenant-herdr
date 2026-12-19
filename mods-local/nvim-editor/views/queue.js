// views/queue.js: Queue section of the right-rail Editor block, folded by default.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { HAIRLINE_SHAPES as S } from "../../_lib/look.js";

const QUEUE_PREVIEW_MAX = 140;

function queuePreview(item) {
  const source = typeof item?.preview === "string" && item.preview
    ? item.preview
    : (typeof item?.text === "string" ? item.text : "");
  const collapsed = source.replace(/\s+/g, " ").trim();
  if (!collapsed) return "(empty message)";
  if (collapsed.length <= QUEUE_PREVIEW_MAX) return collapsed;
  return `${collapsed.slice(0, QUEUE_PREVIEW_MAX - 1)}…`;
}

function stateStyle(state, t, alpha) {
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

function renderQueueRow(item, index, { copy, t, mono, hairline, ui }) {
  const st = stateStyle(item.state, t, ui.alpha);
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
        ui.removeIconButton(`editor-queue-del-${item.id || index}`, "Remove queued item", t, hairline, (cx) => {
          ui.runQueue(copy, cx, { remove: item.id });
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
        .child(ui.actionButton({
          id: `editor-queue-retry-${item.id || index}`,
          label: "Retry",
          t,
          hairline,
          primary: true,
          tip: "Request delivery again",
          onClick: (cx) => ui.runQueue(copy, cx, { retry: item.id }),
        }))
        .child(ui.actionButton({
          id: `editor-queue-remove-${item.id || index}`,
          label: "Remove",
          t,
          hairline,
          tip: "Remove this item",
          onClick: (cx) => ui.runQueue(copy, cx, { remove: item.id }),
        })),
    ));
}

export function renderQueue(copy, { t, mono, hairline, editor, ui }) {
  const features = editor.features ?? {};
  const queue = editor.queue ?? { items: [], paused: false, reason: null };
  const items = Array.isArray(queue.items) ? queue.items : [];
  const queueFeatureOn = features.queue !== false;
  const open = copy.own.queueOpen === true;
  const chevron = open ? "▾" : "▸";
  const stop = (_e, cx) => cx.stop_propagation();

  return v_flex().id("editor-queue-section").w_full().min_w(0).gap(6)
    .child(h_flex().id("editor-queue-header").w_full().min_w(0).gap(6).items_center()
      .cursor_pointer()
      .tooltip(open ? "Fold Queue" : "Expand Queue")
      .on_click((_e, clickCx) => {
        copy.own.queueOpen = !open;
        clickCx.notify();
      })
      .child(div().w(10).flex_none().text_size(hairline ? S.fontSize.label : 10).text_color(t.dim).child(chevron))
      .child(div().flex_none().text_size(hairline ? S.fontSize.label : 11).font_semibold().text_color(t.dim)
        .child(hairline ? "QUEUE" : "Queue"))
      .child(div().flex_none().font_family(mono).text_size(hairline ? S.fontSize.label : 10.5).text_color(t.muted)
        .child(String(items.length)))
      .when(queue.paused, (el) => el.child(
        div().flex_none().px(5).h(16).flex().items_center().rounded(S.radius.badge)
          .border_1().border_color(ui.alpha(t.blocked ?? t.accent, "66"))
          .bg(ui.alpha(t.blocked ?? t.accent, "16"))
          .font_family(mono).text_size(S.fontSize.label).text_color(t.blocked ?? t.accent)
          .child("paused"),
      ))
      .child(div().flex_1().min_w(0))
      .when(!open, (el) => el.child(
        div().flex_none().text_size(hairline ? S.fontSize.label : 10.5).text_color(t.dim)
          .child("folded"),
      ))
      .when(open, (el) => el
        .child(ui.subtleButton({
          id: "editor-queue-pause-toggle",
          label: queue.paused ? "Resume" : "Pause",
          t,
          hairline,
          active: queue.paused,
          disabled: !queueFeatureOn && items.length === 0,
          tip: queue.paused ? "Resume sending queued items" : "Pause sending queued items",
          onClick: (clickCx) => { clickCx.stop_propagation(); ui.runQueue(copy, clickCx, queue.paused ? { resume: true } : { pause: true }); },
        }).on_mouse_down("left", stop))
        .child(ui.subtleButton({
          id: "editor-queue-clear",
          label: "Clear",
          t,
          hairline,
          disabled: items.length === 0,
          tip: "Clear the send queue of this space",
          onClick: (clickCx) => { clickCx.stop_propagation(); ui.runQueue(copy, clickCx, { clear: true }); },
        }).on_mouse_down("left", stop))))
    .when(open, (el) => el
      .child(div().w_full().min_w(0).whitespace_normal()
        .text_size(hairline ? S.fontSize.small : 11).text_color(t.dim)
        .child("Sends when the coordinator stops"))
      .when(queue.paused, (b) => b.child(
        h_flex().id("editor-queue-paused-banner").w_full().min_w(0).px(8).py(5).gap(6).items_center()
          .rounded(hairline ? S.radius.card : 8)
          .bg(ui.alpha(t.blocked ?? t.accent, hairline ? "14" : "1f"))
          .border_1().border_color(ui.alpha(t.blocked ?? t.accent, "66"))
          .child(div().flex_1().min_w(0).whitespace_normal()
            .text_size(hairline ? S.fontSize.small : 11).text_color(t.blocked ?? t.accent)
            .child(queue.reason ? `Paused: ${queue.reason}` : "Queue is paused.")),
      ))
      .when(!queue.paused && Boolean(queue.reason), (b) => b.child(
        ui.renderBanner("editor-queue-error", queue.reason, t.blocked ?? t.accent, t, hairline, null),
      ))
      .when(items.length === 0, (b) => b.child(
        div().py(4).whitespace_normal().text_size(hairline ? S.fontSize.small : 11.5).text_color(t.dim)
          .child(queueFeatureOn ? "No queued items." : "Send queue is off in Settings."),
      ))
      .children(items.map((item, index) => renderQueueRow(item, index, { copy, t, mono, hairline, ui }))));
}
