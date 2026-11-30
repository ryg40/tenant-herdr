import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, theme, run, window, keys, settings } from "herdr";
import { isHairline, HAIRLINE_SHAPES } from "../_lib/look.js";
import { monoFont, formatHint, formatAgentsCount, formatNeedsCount, statusMetrics } from "./style.js";

export default class WorkspaceStatus extends View {
  // The palette key as actually bound, not a hardcoded one; without a
  // binding the hint stays useful ("commands") instead of lying.
  hint(hairline = false) {
    return formatHint(keys(), window()?.platform, hairline);
  }

  render() {
    const t = theme();
    const hairline = isHairline();
    const m = statusMetrics(hairline, HAIRLINE_SHAPES);
    const space = spaces().find(s => s.active);
    const list = agents();
    const needs = list.filter(a => a.status === "blocked").length;
    const needsText = formatNeedsCount(needs);
    if (hairline) {
      const mono = monoFont(settings());
      return h_flex()
        .size_full()
        .px(m.padX)
        .gap(m.gap)
        .items_center()
        .bg(t.chrome)
        .border_t(m.borderWidth)
        .border_color(t.border)
        .font_family(mono)
        .text_size(m.textSize)
        .text_color(t.muted)
        .child(div().flex_none().child(space?.machine ?? "This computer"))
        .when(Boolean(space?.branch), el => el.child(div().min_w(48).truncate().child(space.branch)))
        .child(h_flex().flex_none().gap(m.itemGap).items_center().child(formatAgentsCount(list.length))
          .when(Boolean(needsText), el => el.child(div().text_color(t.blocked).child(needsText))))
        .child(div().flex_1())
        .child(div().id("palette").min_w(0).truncate().cursor_pointer().text_color(t[m.hintColor] ?? t.muted).hover(s => s.text_color(t.foreground)).on_click(() => run("app.palette")).child(this.hint(true)));
    }
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    return h_flex().size_full().px(14).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), el => el.child(label("branch", space.branch)))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(formatAgentsCount(list.length))
        .when(Boolean(needsText), el => el.child(div().text_color(t.blocked).child(needsText))))
      .child(div().flex_1())
      .child(div().id("palette").text_color(t.dim).on_click(() => run("app.palette")).child(this.hint(false)));
  }
}
