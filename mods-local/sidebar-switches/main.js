// Sidebar switches: a row of buttons at the top of the left rail's lists that shows or hides the
// Quota, Hosts and Agents components (switches.js). A component's state is the hidden flag of its
// block, which the app saves with the layout's clicks; the layout file gives the start state.
import { View, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, run, theme, checking } from "herdr";
import { isHairline, HAIRLINE_SHAPES as S } from "../_lib/look.js";
import { SWITCHES, railOf, switchState, switchCommands } from "./switches.js";

/** Below this width (px) the left rail is folded, as the other sidebar mods decide it: no button shows. */
const RAIL_PX = 160;

// The check has no layout of its own: a left rail with the three components, Agents off.
const SAMPLE = {
  id: "root", type: "row", children: [
    { id: "sidebar", type: "column", size: { px: 260 }, children: [
      { id: "quota", type: "block", content: { mod: "quota-meters" } },
      { id: "hosts", type: "block", content: { mod: "overview", props: { view: "hosts" } } },
      { id: "agents", type: "block", hidden: true, content: { mod: "agents-local" } },
    ] },
  ],
};

export default class SidebarSwitches extends View {
  init() {
    this.isCheck = checking();
  }

  render() {
    const t = theme();
    const hairline = isHairline();
    const root = this.isCheck ? SAMPLE : layout();
    const px = railOf(root)?.size?.px;
    const row = h_flex().id("sidebar-switches").size_full().min_w(0).overflow_hidden().items_center().bg(t.chrome);
    // The folded rail has no room for the row: it draws no button, and each component keeps its state.
    if (typeof px === "number" && px < RAIL_PX) return row;
    const buttons = SWITCHES.map((entry) => this.button(t, hairline, root, entry)).filter(Boolean);
    return hairline ? row.px(S.padX).gap(S.gap).children(buttons) : row.px(12).gap(6).children(buttons);
  }

  // One button; none for a component that the left rail does not have. Its look is the look of the
  // tab bar's right-rail buttons (flat-tabs): filled when on, an outline in the muted color when off.
  button(t, hairline, root, entry) {
    const on = switchState(root, entry);
    if (on === null) return null;
    const tip = `${on ? "Hide" : "Show"} ${entry.label} in the left rail`;
    const click = () => { for (const [name, args] of switchCommands(layout(), entry)) run(name, args); };
    if (hairline) {
      return h_flex().id(`switch-${entry.id}`).h(S.controlHeight).px(7).gap(4).flex_none().items_center().rounded(S.radius.chip).border_1().cursor_pointer()
        .text_size(S.fontSize.small)
        .when(on, (el) => el.bg(t.hover).border_color(t.hover).text_color(t.foreground).font_medium())
        .when(!on, (el) => el.border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .tooltip(tip)
        .on_click(click)
        .child(svg(entry.icon).size(12).flex_none())
        .child(entry.label);
    }
    return h_flex().id(`switch-${entry.id}`).h(26).px(10).gap(5).flex_none().items_center().rounded_full().border_1().cursor_pointer()
      .text_size(11.5)
      .when(on, (el) => el.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_semibold())
      .when(!on, (el) => el.bg(t.surface).border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .tooltip(tip)
      .on_click(click)
      .child(svg(entry.icon).size(13).flex_none())
      .child(entry.label);
  }
}
