// The GPUI half of the adapter: each node of a surface tree (tree.js) to native gpui-kit elements.
// It holds no state: the retained text controls come from the view (`env.control(key)`) and each
// press goes to the view's handlers, with the component ID and the generation of the surface.
// Element IDs carry `env.scope`, the surface lifetime: a new lifetime gets new elements.
import { div } from "gpui-kit";
import { v_flex, h_flex, Input, Textarea, Slider, SliderTrack, SliderIndicator, SliderThumb, Tabs, Tab } from "gpui-base";
import { HAIRLINE_SHAPES as DEFAULT_SHAPES } from "../shapes.js";

const HEADINGS = { h1: 22, h2: 19, h3: 17, h4: 15, h5: 14 };
const JUSTIFY = {
  start: (el) => el.justify_start(), center: (el) => el.justify_center(), end: (el) => el.justify_end(),
  spaceBetween: (el) => el.justify_between(), spaceAround: (el) => el.justify_around(), spaceEvenly: (el) => el.justify_evenly(),
};
const ALIGN = {
  start: (el) => el.items_start(), center: (el) => el.items_center(), end: (el) => el.items_end(), stretch: (el) => el.items_stretch(),
};

/**
 * The elements of one node. `env`: `{ t, scope, generation, control(key), onButton(id, generation, cx),
 * onCheck(id, checked, generation, cx), onPick(id, value, generation, cx), onRate(id, point, generation, cx),
 * onTab(id, key, index, generation, cx), note(id), hairline?, shapes?, isFocused?(key),
 * inputArea? }`. A tab click names its occurrence (`key`): two occurrences of one Tabs can show other
 * tabs. `inputArea` (owner-rail/rail.js, inputArea; the a2ui mod passes none): each live editor
 * names itself there in drawing order, and each control marks its left press there and stops nothing.
 */
export function drawNode(item, env, inRow = false) {
  const { t } = env;
  const hairline = Boolean(env.hairline);
  const S = env.shapes ?? DEFAULT_SHAPES;
  const area = env.inputArea ?? null;
  const id = (part = "") => `a2ui-${env.scope}-${item.key}${part}`;
  const check = (message) => message === null || message === undefined ? null : div().text_size(11).text_color(t.blocked).child(message);
  const caption = (text) => div().text_size(hairline ? S.fontSize.small : 12).text_color(t.muted).child(text);
  let el;
  switch (item.kind) {
    case "text": {
      const size = HEADINGS[item.variant];
      el = div().min_w(0).child(item.text);
      if (size) el = el.text_size(size).font_semibold();
      else if (item.variant === "caption") el = el.text_size(hairline ? S.fontSize.small : 11).text_color(t.dim);
      else el = el.text_size(hairline ? S.fontSize.body : 13);
      break;
    }
    case "row": case "column": case "list": {
      el = (item.row ? h_flex() : v_flex()).min_w(0).gap(item.kind === "list" ? 4 : hairline ? S.gap : 8);
      if (item.justify && JUSTIFY[item.justify]) el = JUSTIFY[item.justify](el);
      if (item.align && ALIGN[item.align]) el = ALIGN[item.align](el);
      el = el.children(item.children.map((child) => drawNode(child, env, item.row)));
      break;
    }
    case "card":
      el = hairline
        ? v_flex().p(8).rounded(S.radius.card).border_1().border_color(t.border).bg(t.surface).child(drawNode(item.child, env))
        : v_flex().p(10).rounded(8).border_1().border_color(t.border).bg(t.raised).child(drawNode(item.child, env));
      break;
    case "divider":
      el = item.axis === "vertical" ? div().w(1).self_stretch().bg(t.border) : div().h(1).w_full().bg(t.border);
      break;
    case "button": {
      const primary = item.variant === "primary", borderless = item.variant === "borderless";
      const note = env.note(item.id);
      let button = hairline
        ? h_flex().id(id()).flex_none().h(S.controlHeight).px(primary ? 10 : borderless ? 8 : 9)
          .items_center().justify_center().rounded(S.radius.control).text_size(S.fontSize.small)
          .when(primary, (e) => e.bg(t.solid).text_color(t.solid_foreground).font_semibold())
          .when(!primary && !borderless, (e) => e.border_1().border_color(t.input).bg(t.raised).text_color(t.foreground).font_medium())
          .when(borderless, (e) => e.text_color(t.muted).font_medium())
          .child(drawNode(item.child, env))
        : h_flex().id(id()).flex_none().h(30).px(12).items_center().justify_center().rounded(7)
          .when(primary, (e) => e.bg(t.solid).text_color(t.solid_foreground))
          .when(!primary && !borderless, (e) => e.border_1().border_color(t.input).bg(t.background))
          .when(borderless, (e) => e.px(8).bg(t.background).text_color(t.accent))
          .child(drawNode(item.child, env));
      if (area) button = button.on_mouse_down("left", area.take);
      if (item.disabled) button = button.opacity(0.45);
      else {
        const generation = env.generation;
        button = hairline
          ? button.cursor_pointer()
            .when(primary, (e) => e.hover((s) => s.opacity(0.9)))
            .when(!primary && !borderless, (e) => e.hover((s) => s.bg(t.hover)))
            .when(borderless, (e) => e.hover((s) => s.bg(t.hover).text_color(t.foreground)))
            .on_click((_e, cx) => env.onButton(item.id, generation, cx))
          : button.cursor_pointer().hover((s) => s.opacity(0.85))
            .on_click((_e, cx) => env.onButton(item.id, generation, cx));
      }
      el = v_flex().gap(3).items_start().child(button).when(Boolean(check(item.message)), (e) => e.child(check(item.message)))
        .when(Boolean(note), (e) => e.child(div().text_size(11).text_color(t.dim).child(note)));
      break;
    }
    case "textField": {
      const state = item.readOnly ? null : env.control(item.control);
      const focused = hairline && Boolean(state) && Boolean(env.isFocused?.(item.control));
      const liveShort = Boolean(state) && !item.long;
      const box = hairline
        ? div().min_w(0).w_full().rounded(S.radius.input).border_1()
          .border_color(item.message ? t.blocked : focused ? (t.ring ?? t.input) : t.input)
          .bg(t.canvas)
          .when(liveShort, (e) => e.h(S.inputHeight).px(8).flex().items_center())
          .when(!liveShort, (e) => e.px(8).py(5))
        : div().min_w(0).w_full().px(8).py(6).rounded(7).border_1().border_color(item.message ? t.blocked : t.input).bg(t.background);
      let field;
      if (state) {
        area?.mounted(item.control);
        const editor = hairline && liveShort
          ? Input.new(state).h_full().w_full()
          : (item.long ? Textarea.new(state) : Input.new(state)).w_full();
        field = box.child(editor.text_size(hairline ? S.fontSize.body : 13).text_color(t.foreground));
      } else {
        // Read-only (walkr_readOnly, or a one-line field whose text has line breaks), or a second occurrence of the
        // field: its text, no control.
        field = box.text_size(hairline ? S.fontSize.body : 13).text_color(item.text ? t.muted : t.dim).when(item.long, (e) => e.min_h(54)).child(item.text || item.placeholder || " ");
      }
      // A line of the panel under a one-line field that shows line breaks read-only (tree.js).
      el = v_flex().min_w(0).gap(4)
        .when(Boolean(area), (e) => e.on_mouse_down("left", area.take))
        .child(div().text_size(hairline ? S.fontSize.small : 12).text_color(t.muted).child(item.label))
        .child(field)
        .when(Boolean(item.message), (e) => e.child(check(item.message)))
        .when(Boolean(item.hint), (e) => e.child(div().text_size(11).text_color(t.dim).child(item.hint)));
      break;
    }
    case "checkBox": {
      const generation = env.generation;
      el = v_flex().gap(3)
        .child(h_flex().id(id()).gap(8).items_center().cursor_pointer()
          .when(Boolean(area), (e) => e.on_mouse_down("left", area.take))
          .on_click((_e, cx) => env.onCheck(item.id, !item.checked, generation, cx))
          .child(hairline
            ? div().w(16).h(16).flex_none().rounded(S.radius.chip).border_1()
              .border_color(item.checked ? t.solid : t.input)
              .bg(item.checked ? t.solid : t.canvas).text_color(t.solid_foreground).text_size(10).font_bold()
              .flex().items_center().justify_center().child(item.checked ? "✓" : "")
            : div().w(16).h(16).flex_none().rounded(4).border_1().border_color(item.checked ? t.accent : t.input)
              .bg(item.checked ? t.accent : t.background).text_color(t.accent_foreground).text_size(11)
              .flex().items_center().justify_center().child(item.checked ? "✓" : ""))
          .child(div().text_size(hairline ? S.fontSize.body : 13).child(item.label)))
        .when(Boolean(item.message), (e) => e.child(check(item.message)));
      break;
    }
    case "choicePicker": {
      const generation = env.generation;
      const cards = item.options.map((option, index) => {
        const on = option.selected;
        // A list of two or more picks: each selected card shows its place in the list (tree.js, picker), so two orders
        // never look the same. Else the selection dot.
        const mark = option.order !== null
          ? div().min_w(14).h(14).px(3).flex_none().rounded_full()
            .bg(hairline ? t.solid : t.accent).text_color(hairline ? t.solid_foreground : t.accent_foreground)
            .text_size(9).font_semibold().flex().items_center().justify_center().child(String(option.order))
          : div().w(14).h(14).flex_none().rounded_full().border_1()
            .border_color(on ? (hairline ? t.solid : t.accent) : t.input)
            .flex().items_center().justify_center()
            .child(on ? div().w(hairline ? S.dot : 6).h(hairline ? S.dot : 6).rounded_full().bg(hairline ? t.solid : t.accent) : div());
        let card = hairline
          ? v_flex().id(id(`-option-${index}`)).gap(3).p(8).rounded(S.radius.card).border_1()
            .border_color(on ? (t.ring ?? t.input) : t.border).bg(on ? t.selected : t.surface)
            .child(h_flex().gap(8).items_center()
              .child(mark)
              .child(div().flex_1().min_w(0).text_size(S.fontSize.body).font_semibold().child(option.label))
              .when(option.recommended, (e) => e.child(div().flex_none().px(6).h(18).flex().items_center()
                .rounded(S.radius.badge).border_1().border_color(t.done)
                .text_color(t.done).text_size(S.fontSize.label).font_medium().child("Recommended"))))
            .when(option.description !== null, (e) => e.child(div().pl(22).text_size(S.fontSize.small).text_color(t.dim).child(option.description)))
            .when(option.preview !== null, (e) => e.child(div().pl(22).text_size(S.fontSize.small).italic().text_color(t.dim).child(option.preview)))
          : v_flex().id(id(`-option-${index}`)).gap(3).p(9).rounded(8).border_1()
            .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background)
            .child(h_flex().gap(8).items_center()
              .child(mark)
              .child(div().flex_1().min_w(0).text_size(13).font_semibold().child(option.label))
              .when(option.recommended, (e) => e.child(div().flex_none().px(6).h(18).flex().items_center().rounded(9)
                .bg(t.accent).text_color(t.accent_foreground).text_size(10).font_semibold().child("Recommended"))))
            .when(option.description !== null, (e) => e.child(div().pl(22).text_size(12).text_color(t.dim).child(option.description)))
            .when(option.preview !== null, (e) => e.child(div().pl(22).text_size(11).italic().text_color(t.dim).child(option.preview)));
        if (area) card = card.on_mouse_down("left", area.take);
        if (item.readOnly) card = card.opacity(0.6);
        else card = card.cursor_pointer().hover((s) => s.border_color(hairline ? (t.ring ?? t.input) : t.accent))
          .on_click((_e, cx) => env.onPick(item.id, option.value, generation, cx));
        return card;
      });
      el = v_flex().gap(6)
        .when(item.label !== null, (e) => e.child(div().text_size(hairline ? S.fontSize.small : 12).text_color(t.muted).child(item.label)))
        .children(cards)
        .when(Boolean(item.message), (e) => e.child(check(item.message)));
      break;
    }
    case "slider": {
      // The native slider (gpui-kit: Slider, SliderTrack, SliderIndicator, SliderThumb on one retained SliderState). Its
      // value is a text beside the label. Without its state (no binding, a range that the native slider does not take,
      // or a second occurrence) it shows the value only.
      const state = item.control === null ? null : env.control(item.control);
      el = v_flex().min_w(0).gap(4)
        .child(h_flex().gap(8).items_center().justify_between()
          .child(caption(item.label ?? ""))
          .child(div().flex_none().text_size(hairline ? S.fontSize.small : 12).font_semibold().child(item.text || " ")));
      if (state) {
        // The bar spans the whole row; the indicator is inset by half the thumb so the thumb stays inside the card at
        // both ends while its fill still reaches the left end of the bar.
        const slider = Slider.new(state).w_full().child(hairline
          ? SliderTrack.new(state).relative().flex().items_center().h(20).w_full().px(6).cursor_pointer()
            .child(div().absolute().left_0().right_0().top(8.5).h(S.progress).rounded(0).bg(t.border))
            .child(SliderIndicator.new(state).relative().w_full().h(S.progress)
              .range_style((fill) => fill.ml(-6).rounded(0).bg(t.foreground))
              .child(SliderThumb.new(state).size(12).rounded(S.radius.dot).bg(t.solid).top(-4.5).ml(-6)))
          : SliderTrack.new(state).relative().flex().items_center().h(20).w_full().px(7).cursor_pointer()
            .child(div().absolute().left_0().right_0().top(8).h(4).rounded(2).bg(t.input))
            .child(SliderIndicator.new(state).relative().w_full().h(4)
              .range_style((fill) => fill.ml(-7).rounded(2).bg(t.accent))
              .child(SliderThumb.new(state).size(14).rounded(7).bg(t.accent).top(-5).ml(-7))));
        // The native slider takes no mouse handler of a mod: a wrapper marks a press on its track (the thumb stops its own).
        el = el.child(area ? div().w_full().on_mouse_down("left", area.take).child(slider) : slider);
      }
      el = el.when(Boolean(item.message), (e) => e.child(check(item.message)));
      break;
    }
    case "stars": {
      // Ten half stars, as in the owner's renderer: each one is a choice that sets its rating. Read-only: the text only.
      const generation = env.generation;
      const half = ({ point, label }) => {
        const on = item.rating !== null && point <= item.rating, left = point % 2 === 1;
        let cell = div().id(id(`-star-${point}`)).w(10).h(20).bg(on ? (hairline ? t.solid : t.accent) : t.input)
          .role("radio_button").accessibility_label(label).aria_selected(point === item.rating).set_position(point, item.points.length);
        cell = left ? cell.rounded_l(hairline ? S.radius.chip : 10).ml(point === 1 ? 0 : 4) : cell.rounded_r(hairline ? S.radius.chip : 10);
        return cell.cursor_pointer().hover((s) => s.opacity(0.8))
          .when(Boolean(area), (e) => e.on_mouse_down("left", area.take))
          .on_click((_e, cx) => env.onRate(item.id, point, generation, cx));
      };
      el = v_flex().min_w(0).gap(4)
        .child(caption(item.label))
        .when(item.readOnly, (e) => e.child(div().text_size(hairline ? S.fontSize.body : 13).child(item.text)))
        .when(!item.readOnly, (e) => e.child(h_flex().gap(8).items_center()
          .child(h_flex().role("radio_group").accessibility_label(item.label).children(item.points.map(half)))
          .child(div().text_size(hairline ? S.fontSize.small : 12).text_color(t.dim).child(item.text))))
        .when(Boolean(item.message), (e) => e.child(check(item.message)));
      break;
    }
    case "tabs": {
      // The native tab list (gpui-kit: Tabs and Tab). A Tab holds no selection: the tree says which one is selected.
      const generation = env.generation, count = item.titles.length;
      const tabs = item.titles.map((title, index) => hairline
        ? Tab.new(id(`-tab-${index}`)).selected(index === item.selected).set_position(index + 1, count)
          .h(24).px(8).rounded(0).text_size(S.fontSize.body)
          .when(index === item.selected, (e) => e.border_b(S.tabUnderline).border_color(t.foreground).text_color(t.foreground).font_semibold())
          .when(index !== item.selected, (e) => e.text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground)))
          .on_click((_e, cx) => env.onTab(item.id, item.key, index, generation, cx))
          .child(title)
        : Tab.new(id(`-tab-${index}`)).selected(index === item.selected).set_position(index + 1, count)
          .h(26).px(10).rounded(6).text_size(12)
          .when(index === item.selected, (e) => e.bg(t.selected).text_color(t.foreground).font_semibold())
          .when(index !== item.selected, (e) => e.text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.raised)))
          .on_click((_e, cx) => env.onTab(item.id, item.key, index, generation, cx))
          .child(title));
      el = v_flex().min_w(0).gap(hairline ? S.gap : 8)
        .child(Tabs.new(id("-tabs")).flex().flex_wrap().gap(hairline ? 8 : 4).pb(hairline ? 0 : 4).border_b(1).border_color(t.border).children(tabs))
        .when(item.child !== null, (e) => e.child(drawNode(item.child, env)));
      break;
    }
    case "frame":
      // No web view: the label and one line. Nothing loads, nothing opens, no link.
      el = hairline
        ? v_flex().min_w(0).gap(4).p(8).rounded(S.radius.card).border_1().border_color(t.border).bg(t.surface)
          .child(div().text_size(S.fontSize.body).font_semibold().child(item.label))
          .child(div().text_size(S.fontSize.small).italic().text_color(t.dim).child(item.text))
        : v_flex().min_w(0).gap(4).p(10).rounded(8).border_1().border_color(t.border).bg(t.raised)
          .child(div().text_size(13).font_semibold().child(item.label))
          .child(div().text_size(12).italic().text_color(t.dim).child(item.text));
      break;
    case "unsupported": case "missing":
      el = div().text_size(hairline ? S.fontSize.small : 12).italic().text_color(t.dim).child(item.text);
      break;
    default:
      el = div();
  }
  // A Walkr extension that the check takes and this proof does not draw (tree.js, UNDRAWN): one line above the node.
  if (item.unsupported) el = v_flex().min_w(0).gap(4).child(div().text_size(12).italic().text_color(t.dim).child(item.unsupported)).child(el);
  if (typeof item.weight === "number") {
    el = el.flex_grow(item.weight).min_w(0);
    if (inRow) el = el.flex_basis(0);
  }
  return el;
}
