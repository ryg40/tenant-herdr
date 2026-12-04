// Draft pickers (model and thinking/effort) and the Terminal button of the startup card.
// Uses only theme() tokens via chatTokens(t) so the draft fits Torch Light, Statue Light,
// Statue Dark, Soft Day, and legacy themes.
import { div, svg } from "gpui-kit";
import { Popover, h_flex, v_flex } from "gpui-base";
import { chatTokens } from "./chat-theme.js";
import { draftOptionLists } from "./draft-options.js";
import { hasOwnOption, ownOptionValue } from "./startup.js";

/** The Terminal button for a phase that needs the terminal (trust, question, failed, unverified), else null. */
export function renderStartupActions(t, phase, { onTerminal }) {
  if (!["trust", "question", "failed", "unverified"].includes(phase)) return null;
  const c = chatTokens(t);
  const bg = c.hasChat ? c.primary : (t.solid ?? t.accent);
  const fg = c.hasChat ? c.primaryForeground : (t.solid_foreground ?? t.accent_foreground);
  return h_flex().id("chat-startup-actions").justify_center().pt(4)
    .child(
      h_flex().id("chat-startup-terminal").flex_none().h(28).px(14).items_center().justify_center()
        .rounded_full().border_1().border_color(bg).bg(bg)
        .text_color(fg).text_size(12).font_semibold()
        .cursor_pointer().hover((s) => (c.hasChat ? s.bg(c.primaryHover).border_color(c.primaryHover) : s.opacity(0.85)))
        .tooltip("Show the agent's terminal")
        .on_click(onTerminal)
        .child("Terminal"),
    );
}

function renderFixedChip(t, c, picker, fixedValue) {
  const maxW = picker.id === "model" ? 360 : 210;
  const shown = fixedValue || "fixed";
  return h_flex().id(`chat-draft-fixed-${picker.id}`).h(28).px(10).gap(6).items_center().max_w(maxW)
    .rounded(10).border_1()
    .border_color(c.hasChat ? c.border : t.border)
    .bg(c.hasChat ? c.muted : (t.raised ?? t.surface))
    .tooltip(`${picker.label} is fixed by programs.json`)
    .child(div().flex_none().text_size(11.5).text_color(c.hasChat ? c.mutedForeground : t.muted).child(picker.label))
    .child(div().min_w(0).truncate().text_size(12).font_medium().text_color(c.hasChat ? c.strong : t.foreground).child(shown))
    .when(Boolean(fixedValue), (el) => el.child(
      div().flex_none().text_size(11).text_color(c.hasChat ? c.faint : t.dim).child("fixed"),
    ));
}

function renderPickerTrigger(t, c, picker, selectedValue, { isOpen, disabled }) {
  const maxW = picker.id === "model" ? 360 : 210;
  const hasSelection = selectedValue !== null;
  const valueText = hasSelection ? selectedValue : "Default";
  const showHint = !hasSelection && Boolean(picker.defaultHint);
  const borderColor = isOpen
    ? (c.hasChat ? c.ring : (t.ring ?? t.accent ?? t.border))
    : hasSelection
      ? (c.hasChat ? c.select : (t.accent ?? t.border))
      : (c.hasChat ? c.borderStrong : t.border);
  const bgColor = isOpen || hasSelection
    ? (c.hasChat ? c.accent : (t.hover ?? t.raised ?? t.surface))
    : (c.hasChat ? c.surface : (t.surface ?? t.raised));
  const valueColor = hasSelection
    ? (c.hasChat ? c.accentForeground : (t.accent ?? t.foreground))
    : (c.hasChat ? c.strong : t.foreground);
  const tip = showHint
    ? `${picker.label}: Default (${picker.defaultHint})`
    : `${picker.label}: ${valueText}`;

  return h_flex().id(`chat-draft-picker-${picker.id}`).h(28).px(10).gap(6).items_center().max_w(maxW)
    .rounded(10).border_1().border_color(borderColor).bg(bgColor)
    .when(disabled, (el) => el.opacity(0.6))
    .when(!disabled, (el) => el.cursor_pointer()
      .hover((s) => s.bg(c.hasChat ? c.accent : (t.hover ?? t.raised)).border_color(c.hasChat ? c.select : (t.accent ?? t.border)))
      .when(!isOpen, (x) => x.tooltip(tip)))
    .child(div().flex_none().text_size(11.5).text_color(c.hasChat ? c.mutedForeground : t.muted).child(picker.label))
    .child(div().min_w(0).truncate().text_size(12).font_medium().text_color(valueColor).child(valueText))
    .when(showHint, (el) => el.child(
      div().min_w(0).truncate().text_size(11.5).text_color(c.hasChat ? c.faint : t.dim).child(picker.defaultHint),
    ))
    .when(!disabled, (el) => el.child(
      svg("mods/workspace-chrome/chevron-down.svg").size(12).flex_none().text_color(c.hasChat ? c.mutedForeground : t.muted),
    ));
}

function renderPickerMenu(t, c, picker, selectedValue, onSelect) {
  const minW = picker.id === "model" ? 260 : 172;
  const rows = picker.items.map((item, i) => {
    const isSelected = item.value === selectedValue;
    const rowBg = isSelected ? (c.hasChat ? c.accent : (t.selected ?? t.hover ?? t.raised)) : null;
    const hoverBg = c.hasChat ? (isSelected ? c.accent : c.muted) : (t.hover ?? t.raised);
    const labelColor = c.hasChat
      ? (isSelected ? c.accentForeground : c.strong)
      : t.foreground;
    const hintColor = c.hasChat ? c.mutedForeground : t.muted;
    const checkColor = c.hasChat ? c.select : (t.accent ?? t.foreground);

    return h_flex().id(`chat-draft-${picker.id}-opt-${i}`).w_full().min_w(0).px(8).py(6).gap(10)
      .items_center().justify_between().rounded(8).cursor_pointer()
      .when(Boolean(rowBg), (el) => el.bg(rowBg))
      .hover((s) => s.bg(hoverBg))
      .on_click((_e, cx) => onSelect(picker.id, item.value, cx))
      .child(
        h_flex().flex_1().min_w(0).gap(8).items_center()
          .child(
            div()
              .when(Boolean(item.hint), (el) => el.flex_none())
              .when(!item.hint, (el) => el.min_w(0).truncate())
              .text_size(12.5)
              .when(isSelected, (el) => el.font_semibold())
              .text_color(labelColor)
              .child(item.label),
          )
          .when(Boolean(item.hint), (el) => el.child(
            div().min_w(0).truncate().text_size(11.5).text_color(hintColor).child(item.hint),
          )),
      )
      .when(isSelected, (el) => el.child(
        svg("mods/workspace-chrome/check.svg").size(13).flex_none().text_color(checkColor),
      ));
  });

  return v_flex().id(`chat-draft-${picker.id}-menu`).mb(6).min_w(minW).max_w(420).p(4)
    .rounded(12).border_1().border_color(c.hasChat ? c.borderStrong : t.border)
    .bg(c.hasChat ? c.surface : (t.popover ?? t.surface ?? t.raised))
    .shadow_md()
    .child(
      v_flex().id(`chat-draft-${picker.id}-list`).w_full().min_w(0).max_h(260).overflow_y_scrollbar().gap(2)
        .children(rows),
    );
}

function renderOnePicker(t, c, { picker, run, selectedValue, openPicker, disabled, onOpenChange, onSelect }) {
  if (hasOwnOption(run, picker.flag)) {
    return renderFixedChip(t, c, picker, ownOptionValue(run, picker.flag));
  }
  if (disabled) {
    return renderPickerTrigger(t, c, picker, selectedValue, { isOpen: false, disabled: true });
  }
  const isOpen = openPicker === picker.id;
  return Popover.new(`chat-draft-popover-${picker.id}`)
    .open(isOpen)
    .anchor("bottom_left")
    .on_open_change((open, cx) => onOpenChange(picker.id, open, cx))
    .trigger(renderPickerTrigger(t, c, picker, selectedValue, { isOpen, disabled: false }))
    .content(renderPickerMenu(t, c, picker, selectedValue, onSelect));
}

/**
 * Model and thinking/effort pickers for a Desktop Chat draft before the first Send.
 * Returns null for unsupported agent kinds.
 */
export function renderDraftPickers(t, {
  kind, run, piProfile, selected, openPicker, disabled = false, onOpenChange, onSelect,
}) {
  const lists = draftOptionLists(kind, piProfile);
  if (!lists) return null;
  const c = chatTokens(t);
  return h_flex().id("chat-draft-pickers").w_full().min_w(0).px(2).gap(8).items_center().flex_wrap()
    .child(renderOnePicker(t, c, {
      picker: lists.model,
      run,
      selectedValue: selected?.model ?? null,
      openPicker,
      disabled,
      onOpenChange,
      onSelect,
    }))
    .child(renderOnePicker(t, c, {
      picker: lists.secondary,
      run,
      selectedValue: selected?.secondary ?? null,
      openPicker,
      disabled,
      onOpenChange,
      onSelect,
    }));
}
