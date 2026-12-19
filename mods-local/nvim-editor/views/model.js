// views/model.js: overlay role `model` — anchored model and thinking level picker for the
// shown local space. Reads only `copy.editor.model` and acts through `copy.model(action)`.
// Supports both hairline and Tokyo Pill looks cleanly with shallow QuickJS element depth.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { closeOverlay, openOverlay, props, settings, theme } from "herdr";
import { isHairline, HAIRLINE_SHAPES as S } from "../../_lib/look.js";
import { providerColor } from "../../_lib/provider-color.js";
import {
  DEFAULT_MODEL_CHOICE,
  buildModelPicker,
  formatModelShort,
} from "../../_lib/editor/model-choice.js";

const POPUP_WIDTH = 320;
const POPUP_HEIGHT = 420;

let activeOverlay = null;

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

function anchorFromEvent(event) {
  const b = event?.bounds;
  if (b) {
    return { x: Math.max(8, Math.round(b.x)), y: Math.max(8, Math.round(b.y + b.height + 6)) };
  }
  if (event?.position) {
    return { x: Math.max(8, Math.round(event.position.x)), y: Math.max(8, Math.round(event.position.y + 18)) };
  }
  return "pointer";
}

/** Opens the anchored model picker popup for the current local space, or closes it if already open. */
export function toggleModelOverlay(copy, editor, event) {
  if (copy?.checking || !editor?.key) return null;
  const spaceKey = editor.key;
  if (activeOverlay?.id) {
    const prev = activeOverlay;
    activeOverlay = null;
    try { closeOverlay(prev.id); } catch { /* already closed */ }
    if (prev.spaceKey === spaceKey) return null;
  }
  const id = openOverlay({
    mod: "nvim-editor",
    kind: "popup",
    frame: "none",
    width: POPUP_WIDTH,
    height: POPUP_HEIGHT,
    at: anchorFromEvent(event),
    props: { role: "model", spaceKey },
  });
  activeOverlay = { id, spaceKey };
  return id;
}

export function init(copy, cx) {
  if (copy.checking) return;
  const p = props() ?? {};
  copy.own.overlayId = typeof p.overlay === "string" ? p.overlay : null;
  copy.own.closed = false;
  copy.own.selecting = false;
  copy.own.selectError = null;
  copy.own.cx = cx;
  if (copy.own.overlayId) {
    activeOverlay = { id: copy.own.overlayId, spaceKey: p.spaceKey ?? copy.editor?.key ?? null };
  }
  copy.own.handle = cx.focus_handle();
  copy.own.handle.focus();
  // Lazily load the local machine's model table on open (single-flight in sync.js).
  copy.model({ type: "refresh" });
}

export function close(copy) {
  if (copy?.own) copy.own.closed = true;
  if (activeOverlay && (!copy?.own?.overlayId || activeOverlay.id === copy.own.overlayId)) {
    activeOverlay = null;
  }
}

function renderHeading(id, label, first, t, hairline) {
  return h_flex()
    .id(id)
    .w_full()
    .flex_none()
    .px(6)
    .pt(first ? 2 : 6)
    .pb(2)
    .when(!first, (el) => el.mt(2).border_t_1().border_color(t.border))
    .items_center()
    .child(
      div()
        .text_size(hairline ? S.fontSize.label : 10.5)
        .font_semibold()
        .text_color(t.dim)
        .child(hairline ? label.toUpperCase() : label),
    );
}

function renderLevelPill(row, lvl, { t, mono, hairline, disabled, onPick }) {
  const pillId = `editor-model-level-${row.harness}-${row.name}-${lvl.level}`;
  const label = lvl.outside ? `${lvl.level}*` : lvl.level;
  const interactive = !disabled && lvl.allowed && !lvl.outside;
  const tip = lvl.outside
    ? `Saved level ${lvl.level} is outside the offered levels for ${row.name}`
    : disabled
      ? "Wait for model refresh to finish"
      : `Use ${row.name} · ${lvl.level}`;

  let el = div()
    .id(pillId)
    .h(hairline ? 18 : 20)
    .px(hairline ? 6 : 7)
    .flex()
    .flex_none()
    .items_center()
    .justify_center()
    .rounded(hairline ? S.radius.chip : 999)
    .border_1()
    .font_family(mono)
    .text_size(hairline ? S.fontSize.label : 10)
    .tooltip(tip)
    .child(label);

  if (lvl.selected && !lvl.outside) {
    el = el
      .bg(alpha(t.accent, hairline ? "28" : "36"))
      .border_color(t.accent)
      .text_color(t.foreground)
      .font_semibold()
      .when(disabled, (b) => b.opacity(0.65).cursor_default());
  } else if (!interactive) {
    el = el
      .border_color(t.border)
      .text_color(t.dim)
      .opacity(0.65)
      .cursor_default();
  } else {
    el = el
      .bg(hairline ? t.chrome : t.surface)
      .border_color(t.border)
      .text_color(t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).border_color(t.accent).text_color(t.foreground));
  }

  if (interactive) {
    el = el
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        return onPick(row.harness, row.name, lvl.level, cx);
      });
  }
  return el;
}

function renderModelRow(row, { t, mono, hairline, disabled, onPick }) {
  const errorColor = t.ansi1 ?? t.blocked ?? t.foreground;
  const warnColor = t.blocked ?? t.ansi3 ?? t.accent;
  const dotColor = row.problem ? errorColor : providerColor(t, row.provider);
  const rightMeta = row.problem ? `! ${row.meta}` : row.meta;
  const rowId = `editor-model-row-${row.harness}-${row.name}`;

  const topLine = h_flex()
    .w_full()
    .min_w(0)
    .gap(6)
    .items_center()
    .child(div().size(hairline ? S.dot : 6).flex_none().rounded_full().bg(dotColor))
    .child(
      div()
        .flex_1()
        .min_w(0)
        .truncate()
        .text_size(hairline ? S.fontSize.body : 12)
        .when(row.selected, (el) => el.font_semibold())
        .when(!row.selected, (el) => el.font_medium())
        .text_color(row.allowed ? t.foreground : t.muted)
        .child(row.name),
    )
    .child(
      div()
        .flex_none()
        .max_w(110)
        .truncate()
        .font_family(mono)
        .text_size(hairline ? S.fontSize.label : 10)
        .text_color(row.problem ? errorColor : t.dim)
        .child(rightMeta),
    )
    .when(row.selected && row.allowed, (el) => el.child(
      svg("mods/workspace-chrome/check.svg").size(11).flex_none().text_color(t.accent),
    ));

  let card = v_flex()
    .id(rowId)
    .w_full()
    .min_w(0)
    .flex_none()
    .px(8)
    .py(5)
    .gap(4)
    .rounded(hairline ? S.radius.card : 8)
    .border_1()
    .when(Boolean(row.tip), (el) => el.tooltip(row.tip))
    .child(topLine);

  if (!row.allowed) {
    card = card
      .bg(hairline ? t.canvas : t.surface)
      .border_color(row.problem ? alpha(errorColor, "55") : t.border)
      .opacity(0.58)
      .cursor_not_allowed()
      .child(
        div()
          .w_full()
          .min_w(0)
          .whitespace_normal()
          .text_size(hairline ? S.fontSize.label : 10.5)
          .text_color(row.problem ? errorColor : t.dim)
          .child(row.reason || "Not available on this machine"),
      );
  } else {
    card = card
      .bg(row.selected ? alpha(t.accent, hairline ? "18" : "22") : t.surface)
      .border_color(row.selected ? t.accent : t.border)
      .when(disabled, (el) => el.opacity(0.65).cursor_default())
      .when(!disabled, (el) => el
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, clickCx) => {
          if (row.defaultLevel) return onPick(row.harness, row.name, row.defaultLevel, clickCx);
        }))
      .child(
        h_flex()
          .w_full()
          .min_w(0)
          .flex_wrap()
          .gap(4)
          .items_center()
          .children(row.levels.map((lvl) => renderLevelPill(row, lvl, { t, mono, hairline, disabled, onPick }))),
      );
  }

  if (row.note) {
    card = card.child(
      div()
        .id(`editor-model-note-${row.harness}-${row.name}`)
        .w_full()
        .min_w(0)
        .text_size(hairline ? S.fontSize.label : 10)
        .font_medium()
        .text_color(warnColor)
        .child(row.note),
    );
  }

  return card;
}

function renderLeftOutRow(item, { t, mono, hairline }) {
  const warnColor = t.blocked ?? t.ansi3 ?? t.accent;
  return v_flex()
    .id(`editor-model-leftout-${item.harness}-${item.name}`)
    .w_full()
    .min_w(0)
    .flex_none()
    .px(8)
    .py(5)
    .gap(2)
    .rounded(hairline ? S.radius.card : 8)
    .border_1()
    .border_color(t.border)
    .bg(hairline ? t.canvas : t.surface)
    .opacity(0.55)
    .cursor_not_allowed()
    .tooltip(`${item.name} (${item.harness}): ${item.reason}`)
    .child(
      h_flex()
        .w_full()
        .min_w(0)
        .gap(6)
        .items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(hairline ? S.fontSize.body : 12).text_color(t.muted).child(item.name))
        .child(div().flex_none().font_family(mono).text_size(hairline ? S.fontSize.label : 10).text_color(t.dim).child(item.harness)),
    )
    .child(
      div()
        .w_full()
        .min_w(0)
        .whitespace_normal()
        .text_size(hairline ? S.fontSize.label : 10.5)
        .text_color(t.dim)
        .child(item.reason),
    )
    .when(Boolean(item.note), (el) => el.child(
      div().w_full().min_w(0).text_size(hairline ? S.fontSize.label : 10).text_color(warnColor).child(item.note),
    ));
}

function renderSavedMissing(savedMissing, { t, mono, hairline }) {
  const errorColor = t.ansi1 ?? t.blocked ?? t.foreground;
  return v_flex()
    .id("editor-model-saved-missing")
    .w_full()
    .min_w(0)
    .flex_none()
    .px(8)
    .py(5)
    .gap(2)
    .rounded(hairline ? S.radius.card : 8)
    .border_1()
    .border_color(alpha(errorColor, "66"))
    .bg(alpha(errorColor, hairline ? "14" : "1f"))
    .opacity(0.75)
    .tooltip(`${savedMissing.name} (${savedMissing.harness}): ${savedMissing.reason}`)
    .child(
      h_flex()
        .w_full()
        .min_w(0)
        .gap(6)
        .items_center()
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(hairline ? S.fontSize.body : 12)
            .font_semibold()
            .text_color(errorColor)
            .child(`${savedMissing.name} · ${savedMissing.thinking}`),
        )
        .child(
          div()
            .flex_none()
            .font_family(mono)
            .text_size(hairline ? S.fontSize.label : 10)
            .text_color(errorColor)
            .child(savedMissing.harness),
        ),
    )
    .child(
      div()
        .w_full()
        .min_w(0)
        .whitespace_normal()
        .text_size(hairline ? S.fontSize.label : 10.5)
        .text_color(hairline ? errorColor : t.foreground)
        .child(savedMissing.reason),
    );
}

export function render(copy) {
  const t = theme();
  const hairline = isHairline();
  const mono = monoFont();
  const p = copy.checking
    ? { overlay: "sample-model-overlay", spaceKey: "sample" }
    : (props() ?? {});
  const editor = copy?.editor ?? {};
  const spaceKey = p.spaceKey ?? editor.key ?? null;
  const modelState = editor.model ?? {};
  const choice = modelState.choice ?? DEFAULT_MODEL_CHOICE;
  const machineModels = modelState.machineModels ?? null;
  const picker = buildModelPicker(choice, machineModels);
  const errorColor = t.ansi1 ?? t.blocked ?? t.foreground;

  const disabled = Boolean(picker.loading || copy.own.selecting);
  const selectError = typeof copy.own.selectError === "string" && copy.own.selectError ? copy.own.selectError : null;

  const dismiss = () => {
    if (!copy.checking && p.overlay) closeOverlay(p.overlay);
  };
  const onPick = async (harness, model, thinking, clickCx) => {
    if (copy.checking || picker.loading || copy.own.selecting) return;
    copy.own.selecting = true;
    copy.own.selectError = null;
    const notifyCx = clickCx ?? copy.own.cx;
    try { notifyCx?.notify?.(); } catch { /* view closed */ }
    let res;
    try {
      res = await copy.model({ type: "select", spaceKey, harness, model, thinking });
    } catch (err) {
      res = { ok: false, error: String(err?.message ?? err) };
    }
    copy.own.selecting = false;
    if (copy.own.closed) return;
    if (res?.ok === true) {
      copy.own.selectError = null;
      dismiss();
    } else {
      copy.own.selectError = (typeof res?.error === "string" && res.error)
        ? res.error
        : "Could not select model";
      try { notifyCx?.notify?.(); } catch { /* view closed */ }
    }
  };
  const onRefresh = (_e, clickCx) => {
    if (copy.checking || picker.loading || copy.own.selecting) return;
    copy.own.selectError = null;
    try { (clickCx ?? copy.own.cx)?.notify?.(); } catch { /* view closed */ }
    copy.model({ type: "refresh", force: true });
  };

  const items = [];
  if (picker.savedMissing) {
    items.push(renderSavedMissing(picker.savedMissing, { t, mono, hairline }));
  }
  picker.groups.forEach((group, idx) => {
    items.push(renderHeading(
      `editor-model-family-${group.family}`,
      group.family,
      idx === 0 && !picker.savedMissing,
      t,
      hairline,
    ));
    for (const row of group.rows) {
      items.push(renderModelRow(row, { t, mono, hairline, disabled, onPick }));
    }
  });
  if (picker.leftOut.length > 0) {
    items.push(renderHeading(
      "editor-model-family-leftout",
      "Unavailable",
      items.length === 0,
      t,
      hairline,
    ));
    for (const item of picker.leftOut) {
      items.push(renderLeftOutRow(item, { t, mono, hairline }));
    }
  }

  return v_flex()
    .id("editor-model-overlay")
    .when(Boolean(copy.own.handle), (el) => el.track_focus(copy.own.handle))
    .size_full()
    .min_h(0)
    .overflow_hidden()
    .p(hairline ? 8 : 10)
    .gap(6)
    .rounded(hairline ? S.radius.card : 10)
    .bg(t.popover)
    .border_1()
    .border_color(hairline ? t.border : t.input)
    .shadow_lg()
    .text_color(t.foreground)
    .on_key_down((e, keyCx) => {
      if (e?.key === "escape") {
        keyCx.stop_propagation();
        dismiss();
      }
    })
    .child(
      h_flex()
        .id("editor-model-header")
        .w_full()
        .min_w(0)
        .flex_none()
        .pb(6)
        .gap(6)
        .items_center()
        .border_b_1()
        .border_color(t.border)
        .child(
          div()
            .flex_none()
            .text_size(hairline ? S.fontSize.body : 12.5)
            .font_semibold()
            .text_color(t.foreground)
            .child("Model"),
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .font_family(mono)
            .text_size(hairline ? S.fontSize.small : 11)
            .text_color(t.muted)
            .child(formatModelShort(picker.choice)),
        )
        .child(
          div()
            .id("editor-model-refresh")
            .h(hairline ? 20 : 22)
            .px(7)
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(hairline ? S.radius.chip : 999)
            .border_1()
            .border_color(t.border)
            .text_size(hairline ? S.fontSize.label : 10.5)
            .text_color(disabled ? t.dim : t.muted)
            .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onRefresh))
            .when(disabled, (el) => el.opacity(0.6).cursor_default())
            .tooltip("Reload models from herdr-role-set")
            .child(picker.loading ? (items.length > 0 ? "Refreshing…" : "Loading…") : "Refresh"),
        ),
    )
    .when(Boolean(picker.accounts), (el) => el.child(
      div()
        .id("editor-model-accounts")
        .w_full()
        .min_w(0)
        .flex_none()
        .px(2)
        .font_family(mono)
        .text_size(hairline ? S.fontSize.label : 10.5)
        .text_color(t.muted)
        .child(picker.accounts),
    ))
    .when(Boolean(selectError), (el) => el.child(
      h_flex()
        .id("editor-model-select-error")
        .w_full()
        .min_w(0)
        .flex_none()
        .px(8)
        .py(5)
        .gap(6)
        .items_start()
        .rounded(hairline ? S.radius.card : 8)
        .border_1()
        .border_color(alpha(errorColor, "66"))
        .bg(alpha(errorColor, hairline ? "14" : "1f"))
        .child(
          div()
            .flex_1()
            .min_w(0)
            .whitespace_normal()
            .text_size(hairline ? S.fontSize.small : 11)
            .text_color(hairline ? errorColor : t.foreground)
            .child(selectError),
        )
        .child(
          div()
            .id("editor-model-select-error-dismiss")
            .flex_none()
            .text_size(12)
            .text_color(t.muted)
            .cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .on_click((_e, dismissCx) => {
              copy.own.selectError = null;
              try { (dismissCx ?? copy.own.cx)?.notify?.(); } catch { /* view closed */ }
            })
            .child("×"),
        ),
    ))
    .when(Boolean(picker.status), (el) => el.child(
      v_flex()
        .id("editor-model-status")
        .w_full()
        .min_w(0)
        .flex_none()
        .px(8)
        .py(6)
        .gap(3)
        .rounded(hairline ? S.radius.card : 8)
        .border_1()
        .border_color(picker.status.error ? alpha(errorColor, "66") : t.border)
        .bg(picker.status.error ? alpha(errorColor, hairline ? "14" : "1f") : t.surface)
        .child(
          div()
            .w_full()
            .min_w(0)
            .whitespace_normal()
            .text_size(hairline ? S.fontSize.small : 11.5)
            .text_color(picker.status.error ? (hairline ? errorColor : t.foreground) : t.muted)
            .child(picker.status.text),
        )
        .when(!picker.loading, (b) => b.child(
          div()
            .w_full()
            .min_w(0)
            .font_family(mono)
            .text_size(hairline ? S.fontSize.label : 10)
            .text_color(t.dim)
            .child(`Current choice: ${picker.choice.harness} · ${formatModelShort(picker.choice)}`),
        )),
    ))
    .when(items.length > 0, (el) => el.child(
      v_flex()
        .id("editor-model-scroll")
        .flex_1()
        .min_h(0)
        .w_full()
        .pr(6)
        .overflow_y_scrollbar()
        .gap(4)
        .children(items),
    ));
}
