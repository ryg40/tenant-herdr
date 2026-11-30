// Two-column layout and owner-rail role drawing for surfaces whose `root` carries
// `@metadata.extensions.owner_rail_layout === "two-column"`. Delegates standard A2UI components
// to the shared draw.js renderer (`_lib/a2ui/draw.js`, which the a2ui mod draws with too).
import { div } from "gpui-kit";
import { v_flex, h_flex, Input, Textarea } from "gpui-base";
import { drawNode } from "../_lib/a2ui/draw.js";
import { OVER_TEXT, surfaceTree, waitingText } from "../_lib/a2ui/tree.js";
import { componentExtensions, inputArea, splitTwoColumnTree } from "./rail.js";
import { oneColumnMetrics } from "./beside.js";
import { HAIRLINE_SHAPES as DEFAULT_SHAPES } from "../_lib/shapes.js";

export { splitTwoColumnTree };

const JUSTIFY = {
  start: (el) => el.justify_start(),
  center: (el) => el.justify_center(),
  end: (el) => el.justify_end(),
  spaceBetween: (el) => el.justify_between(),
  spaceAround: (el) => el.justify_around(),
  spaceEvenly: (el) => el.justify_evenly(),
};

const ALIGN = {
  start: (el) => el.items_start(),
  center: (el) => el.items_center(),
  end: (el) => el.items_end(),
  stretch: (el) => el.items_stretch(),
};

const QUIET_ANSWERS = new Set(["ask me later", "not now", "skip", "later"]);
// A risk badge right after the row tag, in one of these exact forms only: the two heads of the
// owner-task producer, `[A] · risk — …` and `[A] · risk · confirm — …`; the bracket form
// `[A] [risk] …`; and the legacy spelling `[A] risk — …`. Any other text after the tag is prose,
// also a bare `risk` before a colon or a hyphen (`[A] Risk: …`, `[A] risk-free …`).
const HAIRLINE_QUESTION_RISK_RE = /^(\[[A-Za-z0-9]+\]) (?:· (risk · confirm|risk)(?= — )|(\[risk\])(?=\s|$)|(risk)(?= — ))\s*(.*)$/;
const HAIRLINE_QUESTION_TAG_RE = /^(\[[A-Za-z0-9]+\])\s+(.+)$/;
const ANSWERED_HEADING_RE = /^answered(?:\s*\(\d+\)|\s*[·:]\s*\d+)?$/i;

// The parts of a question row text: the row tag (`label`, or null), the risk badge (`badge`, or
// null) and the text after them (`rest`, the whole text when there is no tag).
export function splitQuestionText(text) {
  const risk = HAIRLINE_QUESTION_RISK_RE.exec(text);
  if (risk) return { label: risk[1], badge: risk[2] ?? risk[3] ?? risk[4], rest: risk[5] };
  const tag = HAIRLINE_QUESTION_TAG_RE.exec(text);
  if (tag) return { label: tag[1], badge: null, rest: tag[2] };
  return { label: null, badge: null, rest: text };
}

function isAnsweredHeading(item) {
  if (item?.kind !== "text") return false;
  if (item.variant !== "caption" && !/^h[1-5]$/.test(item.variant)) return false;
  return ANSWERED_HEADING_RE.test(item.text.trim());
}

const alpha = (hex, aa) => (typeof hex === "string" && hex.length === 7 ? hex + aa : hex);
const monoFont = (env) => env.mono || "JetBrains Mono";
const shapesOf = (env) => env.shapes ?? DEFAULT_SHAPES;
const buttonLabelText = (item) => (item?.child?.kind === "text" ? item.child.text.trim() : "");

function isConfirmButton(item) {
  if (item?.kind !== "button") return false;
  return item.id === "confirm" || item.id.startsWith("confirm_") || item.id.startsWith("btn_confirm");
}

function isConfirmRow(item) {
  if (item?.kind !== "row") return false;
  return item.id === "confirm_row" || item.id.startsWith("confirm_row_") || item.id.startsWith("risk_row");
}

function drawCheckButton(item, ext, env) {
  const { t } = env;
  const hairline = Boolean(env.hairline);
  const S = shapesOf(env);
  const id = (part = "") => `a2ui-${env.scope}-${item.key}${part}`;
  const checked = ext.owner_rail_checked === true;
  const note = env.note(item.id);
  const generation = env.generation;

  let box = hairline
    ? h_flex().id(id()).w(16).h(16).flex_none()
      .items_center().justify_center().rounded(S.radius.chip).border_1()
      .when(checked, (e) => e.bg(t.solid ?? t.accent).border_color(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.accent_foreground))
      .when(!checked, (e) => e.bg(t.canvas ?? t.background).border_color(t.input).text_color(t.muted))
      .text_size(10).font_bold()
      .child(checked ? "✓" : "")
    : h_flex().id(id()).w(20).h(20).flex_none()
      .items_center().justify_center().rounded_full().border_1()
      .when(checked, (e) => e.bg(t.solid ?? t.accent).border_color(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.accent_foreground))
      .when(!checked, (e) => e.bg(t.chrome ?? t.background).border_color(t.input).text_color(t.muted))
      .text_size(11).font_bold()
      .child(checked ? "✓" : "");

  if (env.inputArea) box = box.on_mouse_down("left", env.inputArea.take);
  if (item.disabled) box = box.opacity(0.45);
  else {
    box = box.cursor_pointer().hover((s) => s.opacity(0.85))
      .on_click((_e, cx) => env.onButton(item.id, generation, cx));
  }

  if (!item.message && !note) return box;
  return v_flex().flex_shrink(1).min_w(hairline ? 16 : 20).max_w(140).gap(2).items_start()
    .child(box)
    .when(Boolean(item.message), (e) => e.child(div().text_size(11).text_color(t.blocked).child(item.message)))
    .when(Boolean(note), (e) => e.child(div().text_size(11).text_color(t.dim).child(note)));
}

function drawRowTextButton(item, env) {
  const { t } = env;
  const id = (part = "") => `a2ui-${env.scope}-${item.key}${part}`;
  const note = env.note(item.id);
  const generation = env.generation;
  const content = item.child?.kind === "text" && !item.child.unsupported
    ? item.child.text
    : drawTwoColumnNode(item.child, env, false);
  const hasNotes = Boolean(item.message || note);

  // Two-line clamp via explicit "16px" line height (a bare number is a multiplier) and 32 px max height.
  let btn = div().id(id())
    .when(!hasNotes, (e) => e.flex_1().min_w(60))
    .when(hasNotes, (e) => e.w_full().min_w(0))
    .text_left()
    .text_size(12).line_height("16px").max_h(32).overflow_hidden()
    .text_color(t.foreground)
    .child(content);

  if (env.inputArea) btn = btn.on_mouse_down("left", env.inputArea.take);
  if (item.disabled) btn = btn.opacity(0.45);
  else {
    btn = btn.cursor_pointer().hover((s) => s.opacity(0.85))
      .on_click((_e, cx) => env.onButton(item.id, generation, cx));
  }

  if (!hasNotes) return btn;
  return v_flex().flex_1().min_w(60).gap(2)
    .child(btn)
    .when(Boolean(item.message), (e) => e.child(div().text_size(11).text_color(t.blocked).child(item.message)))
    .when(Boolean(note), (e) => e.child(div().text_size(11).text_color(t.dim).child(note)));
}

function drawHairlineButton(item, env, style, inRow = false) {
  const { t } = env;
  const S = shapesOf(env);
  const id = (part = "") => `a2ui-${env.scope}-${item.key}${part}`;
  const note = env.note(item.id);
  const generation = env.generation;
  const plainText = item.child?.kind === "text" && !item.child.unsupported;
  let content;
  if (style === "selected") {
    if (plainText) {
      const raw = item.child.text;
      content = raw.trimStart().startsWith("✓") ? raw : `✓ ${raw}`;
    } else {
      content = h_flex().items_center().gap(4).child("✓").child(drawTwoColumnNode(item.child, env, true));
    }
  } else {
    content = plainText ? item.child.text : drawTwoColumnNode(item.child, env, true);
  }

  const isChip = style === "selected" || style === "chip" || style === "chip-ghost";
  const isSolid = style === "primary" || style === "selected";
  const wrapChip = Boolean(env.inOneColumn && env.inAnswers);
  const labelEl = wrapChip && typeof content === "string" ? div().min_w(0).child(content) : content;
  let button = h_flex().id(id())
    .when(!wrapChip, (e) => e.flex_none().h(S.controlHeight))
    .when(wrapChip, (e) => e.flex_shrink(1).min_w(0).max_w_full().min_h(S.controlHeight).py(3))
    .px(style === "primary" ? 10 : isChip ? 8 : 9)
    .items_center().justify_center()
    .rounded(isChip ? S.radius.chip : S.radius.control)
    .text_size(S.fontSize.small)
    .when(isSolid, (e) => e.bg(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.accent_foreground).font_semibold())
    .when(style === "chip", (e) => e.border_1().border_color(t.border).text_color(t.foreground).font_medium())
    .when(style === "chip-ghost", (e) => e.border_1().border_color(t.border).text_color(t.muted).font_medium())
    .when(style === "default", (e) => e.bg(t.raised).border_1().border_color(t.input).text_color(t.foreground).font_medium())
    .child(labelEl);

  if (env.inputArea) button = button.on_mouse_down("left", env.inputArea.take);
  if (item.disabled) button = button.opacity(0.45);
  else {
    button = button.cursor_pointer()
      .when(isSolid, (e) => e.hover((s) => s.opacity(0.9)))
      .when(style === "chip-ghost", (e) => e.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(style === "chip" || style === "default", (e) => e.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => env.onButton(item.id, generation, cx));
  }

  let el = (!item.message && !note)
    ? button
    : v_flex().gap(3).items_start()
      .child(button)
      .when(Boolean(item.message), (e) => e.child(div().text_size(11).text_color(t.blocked).child(item.message)))
      .when(Boolean(note), (e) => e.child(div().text_size(11).text_color(t.dim).child(note)));
  if (typeof item.weight === "number") {
    el = el.flex_grow(item.weight).min_w(0);
    if (inRow) el = el.flex_basis(0);
  }
  return el;
}

function drawPillButton(item, env, style, inRow = false) {
  const { t } = env;
  const id = (part = "") => `a2ui-${env.scope}-${item.key}${part}`;
  const note = env.note(item.id);
  const generation = env.generation;
  const content = item.child?.kind === "text" && !item.child.unsupported
    ? item.child.text
    : drawTwoColumnNode(item.child, env, true);

  const wrapChip = Boolean(env.inOneColumn && env.inAnswers);
  const labelEl = wrapChip && typeof content === "string" ? div().min_w(0).child(content) : content;
  let button = h_flex().id(id())
    .when(!wrapChip, (e) => e.flex_none().h(style === "danger" ? 22 : 24))
    .when(wrapChip, (e) => e.flex_shrink(1).min_w(0).max_w_full().min_h(style === "danger" ? 22 : 24).py(3))
    .px(style === "primary" || style === "danger" ? 11 : 10)
    .items_center().justify_center().rounded_full().border_1()
    .text_size(11).font_semibold()
    .when(style === "primary", (e) => e.bg(t.solid ?? t.accent).border_color(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.accent_foreground))
    .when(style === "selected", (e) => e.bg(t.selected).border_color(t.accent).text_color(t.foreground))
    .when(style === "danger", (e) => e.bg(alpha(t.ansi1, "29")).border_color(t.ansi1).text_color(t.foreground))
    .when(style === "ghost", (e) => e.border_color(t.input).text_color(t.muted))
    .when(style === "default", (e) => e.bg(t.raised).border_color(t.input).text_color(t.foreground))
    .child(labelEl);

  if (env.inputArea) button = button.on_mouse_down("left", env.inputArea.take);
  if (item.disabled) button = button.opacity(0.45);
  else {
    button = button.cursor_pointer()
      .when(style === "primary" || style === "selected" || style === "danger", (e) => e.hover((s) => s.opacity(0.88)))
      .when(style === "ghost", (e) => e.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(style === "default", (e) => e.hover((s) => s.bg(t.hover).border_color(t.accent)))
      .on_click((_e, cx) => env.onButton(item.id, generation, cx));
  }

  let el = (!item.message && !note)
    ? button
    : v_flex().gap(3).items_start()
      .child(button)
      .when(Boolean(item.message), (e) => e.child(div().text_size(11).text_color(t.blocked).child(item.message)))
      .when(Boolean(note), (e) => e.child(div().text_size(11).text_color(t.dim).child(note)));
  if (typeof item.weight === "number") {
    el = el.flex_grow(item.weight).min_w(0);
    if (inRow) el = el.flex_basis(0);
  }
  return el;
}

function drawHairlineTextField(item, env, inRow) {
  const { t } = env;
  const S = shapesOf(env);
  const state = item.readOnly ? null : env.control(item.control);
  const focused = Boolean(state) && Boolean(env.isFocused?.(item.control));
  const border = item.message ? t.blocked : focused ? (t.ring ?? t.input) : t.input;
  const liveShort = Boolean(state) && !item.long;
  const box = div().min_w(0).w_full().border_1().border_color(border).bg(t.canvas ?? t.background)
    .rounded(S.radius.input)
    .when(liveShort, (e) => e.h(S.inputHeight).px(8).flex().items_center())
    .when(!liveShort, (e) => e.px(8).py(5));
  let field;
  if (state) {
    env.inputArea?.mounted(item.control);
    const editor = item.long
      ? Textarea.new(state).w_full()
      : Input.new(state).h_full().w_full();
    field = box.child(editor.text_size(S.fontSize.small).text_color(t.foreground));
  } else {
    field = box.text_size(S.fontSize.small).text_color(item.text ? t.muted : t.dim)
      .when(item.long, (e) => e.min_h(54))
      .child(item.text || item.placeholder || " ");
  }

  let el = v_flex().min_w(0).gap(4)
    .when(Boolean(env.inputArea), (e) => e.on_mouse_down("left", env.inputArea.take))
    .when(Boolean(item.label), (e) => e.child(div().text_size(S.fontSize.small).text_color(t.muted).child(item.label)))
    .child(field)
    .when(Boolean(item.message), (e) => e.child(div().text_size(11).text_color(t.blocked).child(item.message)))
    .when(Boolean(item.hint), (e) => e.child(div().text_size(11).text_color(t.dim).child(item.hint)));

  if (typeof item.weight === "number") {
    el = el.flex_grow(item.weight).min_w(0);
    if (inRow) el = el.flex_basis(0);
  }
  return el;
}

function drawPillTextField(item, env, inRow) {
  const { t } = env;
  const state = item.readOnly ? null : env.control(item.control);
  const border = item.message ? t.blocked : t.input;
  const liveShort = Boolean(state) && !item.long;
  const box = div().min_w(0).w_full().border_1().border_color(border).bg(t.chrome ?? t.background)
    .when(liveShort, (e) => e.h(26).px(12).flex().items_center().rounded_full())
    .when(!liveShort, (e) => e.px(10).py(6).rounded(10));
  let field;
  if (state) {
    env.inputArea?.mounted(item.control);
    const editor = item.long
      ? Textarea.new(state).w_full()
      : Input.new(state).h_full().w_full();
    field = box.child(editor.text_size(11.5).text_color(t.foreground));
  } else {
    field = box.text_size(11.5).text_color(item.text ? t.muted : t.dim)
      .when(item.long, (e) => e.min_h(54))
      .child(item.text || item.placeholder || " ");
  }

  let el = v_flex().min_w(0).gap(4)
    .when(Boolean(env.inputArea), (e) => e.on_mouse_down("left", env.inputArea.take))
    .when(Boolean(item.label), (e) => e.child(div().text_size(11).text_color(t.muted).child(item.label)))
    .child(field)
    .when(Boolean(item.message), (e) => e.child(div().text_size(11).text_color(t.blocked).child(item.message)))
    .when(Boolean(item.hint), (e) => e.child(div().text_size(11).text_color(t.dim).child(item.hint)));

  if (typeof item.weight === "number") {
    el = el.flex_grow(item.weight).min_w(0);
    if (inRow) el = el.flex_basis(0);
  }
  return el;
}

function wrapTextNode(el, item, env, inRow, { flexFallback = false } = {}) {
  const { t } = env;
  if (item.unsupported) {
    el = v_flex().min_w(0).gap(4)
      .child(div().text_size(12).italic().text_color(t.dim).child(item.unsupported))
      .child(el);
  }
  if (typeof item.weight === "number") {
    el = el.flex_grow(item.weight).min_w(0);
    if (inRow) el = el.flex_basis(0);
  } else if (flexFallback) {
    el = el.flex_1().min_w(0);
  }
  return el;
}

function drawHairlineQuestionText(item, env, inRow) {
  const { t } = env;
  const S = shapesOf(env);
  const { label: tag, badge: risk, rest } = splitQuestionText(item.text);
  let el;
  if (risk) {
    el = h_flex().w_full().min_w(0).items_start().gap(5)
      .child(div().flex_none().font_family(monoFont(env)).text_size(S.fontSize.small).line_height("17px").text_color(t.muted).child(tag))
      .child(div().flex_none().text_size(S.fontSize.body).line_height("17px").font_semibold().text_color(t.blocked).child(risk))
      .child(div().flex_1().min_w(0).text_size(S.fontSize.body).line_height("17px").text_color(t.foreground).child(rest));
  } else if (tag) {
    el = h_flex().w_full().min_w(0).items_start().gap(5)
      .child(div().flex_none().font_family(monoFont(env)).text_size(S.fontSize.small).line_height("17px").text_color(t.muted).child(tag))
      .child(div().flex_1().min_w(0).text_size(S.fontSize.body).line_height("17px").text_color(t.foreground).child(rest));
  } else {
    el = div().min_w(0).text_size(S.fontSize.body).line_height("17px").text_color(t.foreground).child(item.text);
  }
  return wrapTextNode(el, item, env, inRow);
}

function drawTaskRow(item, focused, env) {
  const { t } = env;
  const hairline = Boolean(env.hairline);
  const S = shapesOf(env);
  const id = (part = "") => `a2ui-${env.scope}-${item.key}${part}`;
  const childEnv = { ...env, inTaskRow: true };
  let checked = false;
  const drawnChildren = [];
  for (const child of item.children) {
    const childExt = componentExtensions(env.surface, child.id);
    if (child.kind === "button" && childExt?.owner_rail_role === "check" && childExt?.owner_rail_checked === true) {
      checked = true;
    }
    if (child.kind === "text" && child.variant === "caption" && !child.unsupported) {
      const label = child.text.trim();
      if (label === "") continue;
      drawnChildren.push(hairline
        ? div().flex_none().max_w(160).h(S.controlHeight).px(8).flex().items_center().rounded(S.radius.chip)
          .bg(t.raised).border_1().border_color(t.border).text_color(t.foreground)
          .text_size(S.fontSize.small).font_medium().truncate()
          .child(label)
        : div().flex_none().max_w(160).px(10).py(3).rounded_full()
          .bg(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.accent_foreground)
          .text_size(11).font_bold().truncate()
          .child(label));
    } else {
      drawnChildren.push(drawTwoColumnNode(child, childEnv, true));
    }
  }
  if (hairline) {
    return h_flex().id(id()).w_full().min_w(0).flex_none()
      .items_center().gap(8).px(S.padX).py(7).rounded(S.radius.card).border_1()
      .bg(t.surface)
      .when(focused, (e) => e.border_color(t.ring ?? t.input))
      .when(!focused, (e) => e.border_color(t.border).hover((s) => s.border_color(t.input)))
      .children(drawnChildren);
  }
  const active = focused || checked;
  return h_flex().id(id()).w_full().min_w(0).flex_none()
    .items_center().gap(10).px(11).py(8).rounded(10).border_1()
    .when(active, (e) => e.bg(t.selected).border_color(focused ? t.accent : (t.ring ?? t.accent)))
    .when(!active, (e) => e.bg(t.chrome ?? t.background).border_color(t.border).hover((s) => s.border_color(t.input)))
    .children(drawnChildren);
}

/**
 * Draws one A2UI tree node inside a two-column owner surface, applying owner-rail role extensions
 * (`owner_rail_role`, `owner_rail_checked`, `owner_rail_focused`) and the active look (Obsidian
 * hairline or Tokyo pill) while delegating all other components to `drawNode`.
 */
export function drawTwoColumnNode(item, env, inRow = false) {
  const { t } = env;
  const hairline = Boolean(env.hairline);
  const S = shapesOf(env);
  const ext = componentExtensions(env.surface, item.id);
  if (item.kind === "button" && ext?.owner_rail_role === "check") {
    return drawCheckButton(item, ext, env);
  }
  if (item.kind === "button" && ext?.owner_rail_role === "row-text") {
    return drawRowTextButton(item, env);
  }
  if (item.kind === "button") {
    const lower = buttonLabelText(item).toLowerCase();
    if (hairline) {
      let style = "default";
      if (env.inConfirm || isConfirmButton(item)) {
        style = "primary";
      } else if (env.inAnswers) {
        if (item.variant === "primary") style = "selected";
        else if (item.variant === "borderless" || QUIET_ANSWERS.has(lower)) style = "chip-ghost";
        else style = "chip";
      } else if (item.variant === "primary") {
        style = "primary";
      }
      return drawHairlineButton(item, env, style, inRow);
    }
    let style = "default";
    if (env.inConfirm || isConfirmButton(item)) {
      style = "danger";
    } else if (env.inAnswers) {
      if (item.variant === "primary") style = "selected";
      else if (item.variant === "borderless" || QUIET_ANSWERS.has(lower)) style = "ghost";
    } else if (item.variant === "primary") {
      style = "primary";
    } else if (item.id === "btn_close" || item.variant === "borderless" || (env.inHeader && lower === "close")) {
      style = "ghost";
    }
    return drawPillButton(item, env, style, inRow);
  }
  if (item.kind === "textField") {
    return hairline ? drawHairlineTextField(item, env, inRow) : drawPillTextField(item, env, inRow);
  }
  if (item.kind === "text") {
    if (item.id === "hdr_title" || (env.inHeader && item.variant === "h5")) {
      const el = hairline
        ? div().min_w(0).text_size(S.fontSize.body).font_bold().text_color(t.foreground).child(item.text)
        : div().min_w(0).text_size(13.5).font_bold().text_color(t.foreground).child(item.text);
      return wrapTextNode(el, item, env, inRow);
    }
    if (item.id === "hdr_coord") {
      const el = item.text.trim()
        ? hairline
          ? div().flex_none().font_family(monoFont(env)).text_size(S.fontSize.small).text_color(t.muted).child(item.text)
          : div().flex_none().px(10).py(2).rounded_full().bg(t.surface)
            .font_family(monoFont(env)).text_size(11).text_color(t.muted).child(item.text)
        : div();
      return wrapTextNode(el, item, env, inRow);
    }
    if (item.id === "hdr_progress") {
      const el = item.text.trim()
        ? hairline
          ? div().flex_none().h(18).px(8).flex().items_center().rounded(S.radius.badge)
            .border_1().border_color(t.border)
            .text_size(S.fontSize.label).text_color(t.muted).child(item.text)
          : div().flex_none().px(11).py(2).rounded_full()
            .bg(alpha(t.ansi2, "24")).border_1().border_color(alpha(t.ansi2, "66"))
            .text_size(11).font_semibold().text_color(t.ansi2).child(item.text)
        : div();
      return wrapTextNode(el, item, env, inRow);
    }
    if (item.id === "status_line") {
      const el = item.text.trim()
        ? div().min_w(0).text_size(hairline ? S.fontSize.small : 11).text_color(t.muted).child(item.text)
        : div();
      return wrapTextNode(el, item, env, inRow);
    }
    if (env.inConfirm) {
      return wrapTextNode(
        div().min_w(0).text_size(hairline ? S.fontSize.small : 11).text_color(hairline ? t.blocked : t.ansi3).child(item.text),
        item,
        env,
        inRow,
        { flexFallback: true },
      );
    }
    if (env.inLeft && item.variant === "body") {
      if (hairline) return drawHairlineQuestionText(item, env, inRow);
      return wrapTextNode(
        div().min_w(0).text_size(12.5).line_height("17px").text_color(t.foreground).child(item.text),
        item,
        env,
        inRow,
      );
    }
  }
  if (item.kind === "row") {
    const focused = ext?.owner_rail_focused === true;
    const isTaskRow = focused || item.children.some((child) => {
      const childExt = componentExtensions(env.surface, child.id);
      return childExt?.owner_rail_role === "check" || childExt?.owner_rail_role === "row-text";
    });
    if (isTaskRow) return drawTaskRow(item, focused, env);
    // The stacked form has one answer Row for each open row: answers_<label>.
    if (item.id === "answers" || item.id.startsWith("answers_")) {
      let el = h_flex().w_full().min_w(0).flex_wrap().items_center().gap(hairline ? S.gap : 6);
      if (item.justify && JUSTIFY[item.justify]) el = JUSTIFY[item.justify](el);
      if (item.align && ALIGN[item.align]) el = ALIGN[item.align](el);
      const ansEnv = { ...env, inAnswers: true };
      el = el.children(item.children.map((child) => drawTwoColumnNode(child, ansEnv, true)));
      if (typeof item.weight === "number") {
        el = el.flex_grow(item.weight).min_w(0);
        if (inRow) el = el.flex_basis(0);
      }
      return el;
    }
  }
  if (item.kind === "row" || item.kind === "column" || item.kind === "list") {
    const confirmAlert = item.kind === "row" && isConfirmRow(item);
    const childEnv = confirmAlert ? { ...env, inConfirm: true } : env;
    let el = (item.row ? h_flex() : v_flex()).min_w(0)
      .gap(confirmAlert ? 8 : item.kind === "list" ? 4 : env.inLeft ? (hairline ? S.gap : 5) : 8);
    if (item.row && env.wrapRows) el = el.flex_wrap();
    if (item.justify && JUSTIFY[item.justify]) el = JUSTIFY[item.justify](el);
    if (item.align && ALIGN[item.align]) el = ALIGN[item.align](el);
    if (confirmAlert) {
      if (hairline) {
        if (!item.align) el = el.items_center();
        el = el.w_full().pl(S.padX).pr(6).py(4).rounded(S.radius.card)
          .bg(alpha(t.blocked, "14")).border_1().border_color(alpha(t.blocked, "66"));
      } else {
        el = el.w_full().pl(12).pr(6).py(4).rounded(10)
          .bg(alpha(t.ansi3, "1a")).border_1().border_color(alpha(t.ansi3, "66"));
      }
    }
    el = el.children(item.children.map((child) => drawTwoColumnNode(child, childEnv, item.row)));
    if (item.unsupported) {
      el = v_flex().min_w(0).gap(4)
        .child(div().text_size(12).italic().text_color(t.dim).child(item.unsupported))
        .child(el);
    }
    if (typeof item.weight === "number") {
      el = el.flex_grow(item.weight).min_w(0);
      if (inRow) el = el.flex_basis(0);
    }
    return el;
  }
  if (item.kind === "card") {
    let el = hairline
      ? v_flex().p(8).rounded(S.radius.card).border_1().border_color(t.border).bg(t.surface)
        .child(drawTwoColumnNode(item.child, env, false))
      : v_flex().p(8).rounded(10).border_1().border_color(t.border).bg(t.chrome ?? t.raised)
        .child(drawTwoColumnNode(item.child, env, false));
    if (typeof item.weight === "number") {
      el = el.flex_grow(item.weight).min_w(0);
      if (inRow) el = el.flex_basis(0);
    }
    return el;
  }
  return drawNode(item, env, inRow);
}

/**
 * Builds the fixed top items and the two-column body element for one two-column surface.
 * When `independentScroll` is true (the single-surface 30% rail with enough room), `left` and
 * `right` fill the remaining height and each scroll independently (in narrow mode, `left` takes
 * its content height up to `leftMaxPx` and `right` takes the rest); when false (low rail or
 * stacked alongside another surface), they take their natural height inside one outer scroll area
 * so every control stays reachable.
 */
export function buildTwoColumnView(surface, env, { narrow = false, independentScroll = true, leftMaxPx = null } = {}) {
  const { t } = env;
  const hairline = Boolean(env.hairline);
  const S = shapesOf(env);
  const fullEnv = { ...env, surface };
  const tree = surfaceTree(surface);
  const top = [];
  const split = splitTwoColumnTree(tree);

  if (!split) {
    const fallback = [];
    if (surface.missing.length > 0) {
      fallback.push(div().text_size(12).italic().text_color(t.dim).child(waitingText(surface.missing)));
    }
    const area = inputArea({ ...fullEnv, wrapRows: true });
    if (tree.root !== null) fallback.push(drawTwoColumnNode(tree.root, area.env).w_full());
    if (tree.over) fallback.push(div().text_size(12).text_color(t.blocked).child(OVER_TEXT));
    const bodyEl = (independentScroll
      ? v_flex().id(`owner-rail-twocol-fallback-${env.scope}`).w_full().flex_1().min_h(0).gap(6).overflow_y_scrollbar().children(fallback)
      : v_flex().w_full().flex_none().gap(6).children(fallback))
      .when(area.hasInput(), (e) => e.on_mouse_down("left", area.onMouseDown));
    return { top, body: bodyEl };
  }

  const headerNotes = [];
  const topEnv = {
    ...fullEnv,
    inHeader: true,
    wrapRows: true,
    note: (componentId) => {
      const text = env.note(componentId);
      if (text) headerNotes.push(text);
      return null;
    },
  };
  for (const node of split.topNodes) {
    if (node.kind === "text" && node.id === "status_line" && !node.text.trim() && !node.unsupported) continue;
    top.push(drawTwoColumnNode(node, topEnv).w_full().flex_none());
  }
  for (const text of headerNotes) {
    top.push(div().text_size(11).text_color(t.dim).child(text));
  }
  if (surface.missing.length > 0) {
    top.push(div().text_size(12).italic().text_color(t.dim).child(waitingText(surface.missing)));
  }

  // The left column is the area of the click rule (rail.js, inputArea); the header and the right column are not.
  const left = inputArea({ ...fullEnv, inLeft: true });
  const leftChildren = split.left.children.map((child, idx) => {
    const el = drawTwoColumnNode(child, left.env, false);
    if (idx > 0 && child.kind === "column") {
      return el.pt(hairline ? 8 : 6).border_t(1).border_color(t.border);
    }
    return el;
  });
  const rightChildren = split.right.children.map((child) => {
    if (hairline && isAnsweredHeading(child)) {
      return wrapTextNode(
        div().min_w(0).text_size(S.fontSize.label).font_semibold().text_color(t.dim).child(child.text.trim().toUpperCase()),
        child,
        fullEnv,
        false,
      );
    }
    return drawTwoColumnNode(child, fullEnv, false);
  });
  if (tree.over) {
    rightChildren.push(div().text_size(12).text_color(t.blocked).child(OVER_TEXT));
  }

  const wellBg = t.canvas ?? t.raised;
  const leftPanel = (hairline
    ? independentScroll
      ? v_flex().id(`owner-rail-left-panel-${env.scope}`)
        .when(!narrow, (e) => e.flex_1().flex_basis(0).min_w(0).h_full().min_h(0))
        .when(narrow, (e) => e.w_full().flex_none())
        .overflow_hidden()
        .child(
          // In the stack the scroll area itself holds the height limit: a limit on the panel around it
          // gave the panel no height in a window.
          v_flex().id(`owner-rail-left-scroll-${env.scope}`)
            .when(!narrow, (e) => e.size_full().min_h(0))
            .when(narrow, (e) => e.w_full()
              .when(typeof leftMaxPx === "number" && leftMaxPx > 0, (el) => el.max_h(leftMaxPx)))
            .py(8).px(S.padX).gap(8).overflow_y_scrollbar()
            .children(leftChildren),
        )
      : v_flex().id(`owner-rail-left-panel-${env.scope}`)
        .when(!narrow, (e) => e.flex_1().flex_basis(0).min_w(0))
        .when(narrow, (e) => e.w_full())
        .py(8).px(S.padX).gap(8)
        .children(leftChildren)
    : independentScroll
      ? v_flex().id(`owner-rail-left-panel-${env.scope}`)
        .when(!narrow, (e) => e.flex_1().flex_basis(0).min_w(0).h_full().min_h(0))
        .when(narrow, (e) => e.w_full().flex_none())
        .rounded(10).border_1().border_color(t.border).bg(wellBg).overflow_hidden()
        .child(
          // In the stack the scroll area itself holds the height limit: a limit on the panel around it
          // gave the panel no height in a window.
          v_flex().id(`owner-rail-left-scroll-${env.scope}`)
            .when(!narrow, (e) => e.size_full().min_h(0))
            .when(narrow, (e) => e.w_full()
              .when(typeof leftMaxPx === "number" && leftMaxPx > 0, (el) => el.max_h(leftMaxPx)))
            .py(8).px(10).gap(6).overflow_y_scrollbar()
            .children(leftChildren),
        )
      : v_flex().id(`owner-rail-left-panel-${env.scope}`)
        .when(!narrow, (e) => e.flex_1().flex_basis(0).min_w(0))
        .when(narrow, (e) => e.w_full())
        .rounded(10).border_1().border_color(t.border).bg(wellBg).py(8).px(10).gap(6)
        .children(leftChildren))
    .when(left.hasInput(), (e) => e.on_mouse_down("left", left.onMouseDown));

  const rightPanel = hairline
    ? independentScroll
      ? v_flex().id(`owner-rail-right-panel-${env.scope}`)
        .when(!narrow, (e) => e.flex_1().flex_basis(0).min_w(0).h_full().min_h(0).border_l(S.border))
        .when(narrow, (e) => e.w_full().flex_1().flex_basis(0).min_h(0).border_t(S.border))
        .rounded(S.radius.panel).border_color(t.border).bg(wellBg).overflow_hidden()
        .child(
          v_flex().id(`owner-rail-right-scroll-${env.scope}`)
            .size_full().min_h(0).py(8).px(S.padX).gap(S.gap).overflow_y_scrollbar()
            .children(rightChildren),
        )
      : v_flex().id(`owner-rail-right-panel-${env.scope}`)
        .when(!narrow, (e) => e.flex_1().flex_basis(0).min_w(0).border_l(S.border))
        .when(narrow, (e) => e.w_full().border_t(S.border))
        .rounded(S.radius.panel).border_color(t.border).bg(wellBg).py(8).px(S.padX).gap(S.gap)
        .children(rightChildren)
    : independentScroll
      ? v_flex().id(`owner-rail-right-panel-${env.scope}`)
        .when(!narrow, (e) => e.flex_1().flex_basis(0).min_w(0).h_full().min_h(0))
        .when(narrow, (e) => e.w_full().flex_1().flex_basis(0).min_h(0))
        .rounded(10).border_1().border_color(t.border).bg(wellBg).overflow_hidden()
        .child(
          v_flex().id(`owner-rail-right-scroll-${env.scope}`)
            .size_full().min_h(0).p(8).gap(6).overflow_y_scrollbar()
            .children(rightChildren),
        )
      : v_flex().id(`owner-rail-right-panel-${env.scope}`)
        .when(!narrow, (e) => e.flex_1().flex_basis(0).min_w(0))
        .when(narrow, (e) => e.w_full())
        .rounded(10).border_1().border_color(t.border).bg(wellBg).p(8).gap(6)
        .children(rightChildren);

  const container = narrow ? v_flex() : h_flex();
  const body = independentScroll
    ? container.id(`owner-rail-twocol-body-${env.scope}`)
      .w_full().flex_1().min_h(0).gap(hairline ? 0 : 10)
      .child(leftPanel)
      .child(rightPanel)
    : container.id(`owner-rail-twocol-body-${env.scope}`)
      .w_full().flex_none().gap(hairline ? 0 : 10).items_start()
      .child(leftPanel)
      .child(rightPanel);

  return { top, body };
}

/**
 * Builds the one-column right-rail pop-up view for a two-column owner surface: fixed top header
 * (space/title, answer count, Send, Close) and one scrollable vertical column of cards (each open
 * row from `left` rendered as a card with its question, wrapping answer buttons, and Other answer
 * field, followed by `right` rows when non-empty so answered rows and row switchers stay reachable).
 * Reuses the exact two-column producer contract without changing the producer.
 */
export function buildOneColumnView(surface, env, { independentScroll = true } = {}) {
  const { t } = env;
  const hairline = Boolean(env.hairline);
  const S = shapesOf(env);
  const m = oneColumnMetrics(hairline);
  const fullEnv = { ...env, surface, inOneColumn: true };
  const tree = surfaceTree(surface);
  const top = [];
  const split = splitTwoColumnTree(tree);

  if (!split) {
    const fallback = [];
    if (surface.missing.length > 0) {
      fallback.push(div().text_size(12).italic().text_color(t.dim).child(waitingText(surface.missing)));
    }
    const area = inputArea({ ...fullEnv, wrapRows: true });
    if (tree.root !== null) fallback.push(drawTwoColumnNode(tree.root, area.env).w_full());
    if (tree.over) fallback.push(div().text_size(12).text_color(t.blocked).child(OVER_TEXT));
    const bodyEl = (independentScroll
      ? v_flex().id(`owner-rail-onecol-fallback-${env.scope}`).w_full().flex_1().min_h(0).p(8).gap(8).overflow_y_scrollbar().children(fallback)
      : v_flex().w_full().flex_none().p(8).gap(8).children(fallback))
      .when(area.hasInput(), (e) => e.on_mouse_down("left", area.onMouseDown));
    return { top, body: bodyEl };
  }

  const headerNotes = [];
  const topEnv = {
    ...fullEnv,
    inHeader: true,
    wrapRows: true,
    note: (componentId) => {
      const text = env.note(componentId);
      if (text) headerNotes.push(text);
      return null;
    },
  };
  for (const node of split.topNodes) {
    if (node.kind === "text" && node.id === "status_line" && !node.text.trim() && !node.unsupported) continue;
    top.push(drawTwoColumnNode(node, topEnv).w_full().flex_none());
  }
  for (const text of headerNotes) {
    top.push(div().text_size(11).text_color(t.dim).child(text));
  }
  if (surface.missing.length > 0) {
    top.push(div().text_size(12).italic().text_color(t.dim).child(waitingText(surface.missing)));
  }

  const cardBox = (highlighted, children) => (hairline
    ? v_flex().w_full().min_w(0).flex_none().p(m.cardPad).gap(6)
      .rounded(S.radius.card).border_1()
      .border_color(highlighted ? (t.ring ?? t.accent) : t.border)
      .bg(t.surface)
      .children(children)
    : v_flex().w_full().min_w(0).flex_none().p(m.cardPad).gap(6)
      .rounded(10).border_1()
      .border_color(highlighted ? t.accent : t.border)
      .bg(t.surface ?? t.raised)
      .children(children));

  const left = inputArea({ ...fullEnv, inLeft: true, wrapRows: true });
  const leftNodes = split.left.children;
  const stackedRows = leftNodes.length > 0 && leftNodes.every((c) => c.kind === "column");
  const leftCards = [];
  if (stackedRows) {
    leftNodes.forEach((child, idx) => {
      leftCards.push(cardBox(idx === 0, [drawTwoColumnNode(child, left.env, false).w_full()]));
    });
  } else if (leftNodes.length > 0) {
    leftCards.push(cardBox(true, leftNodes.map((child) => drawTwoColumnNode(child, left.env, false).w_full())));
  }

  const rightItems = split.right.children.map((child) => {
    if (hairline && isAnsweredHeading(child)) {
      return wrapTextNode(
        div().min_w(0).text_size(S.fontSize.label).font_semibold().text_color(t.dim).child(child.text.trim().toUpperCase()),
        child,
        fullEnv,
        false,
      );
    }
    return drawTwoColumnNode(child, fullEnv, false);
  });
  if (tree.over) {
    rightItems.push(div().text_size(12).text_color(t.blocked).child(OVER_TEXT));
  }

  const sections = [];
  if (leftCards.length > 0) {
    sections.push(
      v_flex().id(`owner-rail-onecol-cards-${env.scope}`).w_full().min_w(0).flex_none().gap(hairline ? 7 : 8)
        .when(left.hasInput(), (e) => e.on_mouse_down("left", left.onMouseDown))
        .children(leftCards),
    );
  }
  if (rightItems.length > 0) {
    sections.push(
      v_flex().id(`owner-rail-onecol-rows-${env.scope}`).w_full().min_w(0).flex_none()
        .gap(hairline ? S.gap : 6)
        .when(leftCards.length > 0, (e) => e.pt(8).border_t(1).border_color(t.border))
        .children(rightItems),
    );
  }

  const body = independentScroll
    ? v_flex().id(`owner-rail-onecol-body-${env.scope}`)
      .w_full().flex_1().min_h(0)
      .px(m.bodyPadX).py(m.bodyPadY).gap(8)
      .overflow_y_scrollbar()
      .children(sections)
    : v_flex().id(`owner-rail-onecol-body-${env.scope}`)
      .w_full().flex_none()
      .px(m.bodyPadX).py(m.bodyPadY).gap(8)
      .children(sections);

  return { top, body };
}
