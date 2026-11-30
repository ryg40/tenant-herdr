// coordinator-chip.js: the mark of a set coordinator (./coordinator.js), drawn the same in
// spaces-status (the C tile of a space, the badge of the collapsed rail) and flat-tabs (the C mark
// of the coordinator tab): a C in a frame line. The tile has the size of the letter tile that it
// replaces. The mark has a fixed size; a tab takes it out of the width of its name, so only a tab with
// a short name gets wider by the mark.
import { h_flex } from "gpui-base";
import { HAIRLINE_SHAPES } from "./shapes.js";
import { tokenInk } from "./coordinator.js";

const shape = (el, round) => (round ? el.rounded_full() : el.rounded(HAIRLINE_SHAPES.radius.chip));

/**
 * The C tile of a space: its color `fill`, and inside it, 2 px from the edge, a frame line and a C in
 * the theme color with the most contrast on that fill (tokenInk). The fill is on both sides of the
 * line, so the frame reads on every tile color and on every background. `tip`: the tooltip
 * (coordinatorTooltip), or null. `round`: a circle (the pill look), else the hairline chip square.
 */
export function coordinatorTile(id, size, fill, t, tip, { round = false } = {}) {
  const ink = tokenInk(fill, t);
  return shape(h_flex().id(id).size(size).flex_none().bg(fill).p(2), round)
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .child(shape(h_flex().size_full().border_1().border_color(ink), round)
      .items_center().justify_center().text_size(size >= 20 ? 10 : 9).font_bold().text_color(ink)
      .child("C"));
}

/**
 * The small C mark (a tab, a collapsed rail cell, a worktree row): no fill, a frame line and a C in
 * `color`, the text color of where it stands, so it reads where that text reads.
 */
export function coordinatorBadge(id, size, color, tip, { round = false } = {}) {
  return shape(h_flex().id(id).size(size).flex_none().border_1().border_color(color), round)
    .items_center().justify_center().text_size(size >= 14 ? 9 : 8).font_bold().text_color(color)
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .child("C");
}
