import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, props, window, shared, setShared, updates, layout } from "herdr";
import { isHairline, HAIRLINE_SHAPES } from "../_lib/look.js";
import { chromeStyle } from "./style.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

export default class WorkspaceChrome extends View {
  button(id, label, action, style) {
    const t = theme();
    return div().id(id).size(style.buttonSize).flex_none().flex().items_center().justify_center().rounded(style.buttonRadius).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(label);
  }
  render() {
    const t = theme();
    const collapsed = narrow();
    const hairline = isHairline();
    const style = chromeStyle(hairline, HAIRLINE_SHAPES);
    if (props()?.footer) {
      const row = (id, icon, label, colorKey, action) => {
        const glyph = svg(`mods/workspace-chrome-local/${icon}.svg`).size(style.footerIconSize);
        return h_flex()
          .id(id)
          .h(style.footerRowHeight)
          .px(style.footerRowPadX)
          .gap(style.footerRowGap)
          .items_center()
          .rounded(style.footerRowRadius)
          .when(collapsed, el => el.relative().w(32).px(0).justify_center().tooltip(label))
          .text_color(t[colorKey] ?? t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .cursor_pointer()
          .on_click(action)
          .child(hairline ? glyph.flex_none() : glyph)
          .when(!collapsed, el => el.child(label));
      };
      const ready = div().size(style.readyDotSize).rounded(style.readyDotRadius).bg(t.accent);
      return v_flex()
        .size_full()
        .bg(t.chrome)
        .border_t(style.borderWidth)
        .border_color(t.border)
        .px(style.footerPadX)
        .pt(style.footerPadTop)
        .pb(style.footerPadBottom)
        .when(style.footerJustifyCenter, el => el.justify_center())
        .text_size(style.footerTextSize)
        .when(collapsed, el => el.px(0).items_center())
        .child(row("settings", "settings", "Settings", "muted", () => run("app.settings"))
          .when(Boolean(updates().app.ready), el => el.child(collapsed ? ready.absolute().top(5).right(6) : ready)))
        .child(row("machine", "plus", "Add machine", style.footerAddMachineColor, () => run("mod.open", { name: "machine-add" })));
    }
    const brandTile = hairline
      ? div().size(style.brandSize).flex_none().rounded(style.brandRadius).bg(t.solid).overflow_hidden()
        .child(image("frame/welcome/herdr.png").size(style.brandSize).rounded(style.brandRadius))
      : image("frame/welcome/herdr.png").size(style.brandSize).rounded(style.brandRadius);
    return h_flex()
      .size_full()
      .bg(t.chrome)
      .when(style.headerBorderBottom > 0, el => el.border_b(style.headerBorderBottom).border_color(t.border))
      .pl(collapsed ? 6 : style.headerPadLeft)
      .pr(style.headerPadRight)
      .gap(style.headerGap)
      .items_center()
      .text_size(style.headerTextSize)
      .when(window()?.platform === "macos" && !window()?.fullscreen && !collapsed, el => el.pl(76))
      .when(!collapsed, el => el.child(h_flex().flex_1().when(hairline, b => b.min_w(0)).gap(style.brandGap).items_center().child(brandTile).child(div().font_semibold().text_color(t.foreground).child("Herdr"))))
      .when(!collapsed, el => el.child(this.button("search", svg("mods/workspace-chrome-local/search.svg").size(style.headerIconSize), () => run("mod.open", { name: "picker" }), style)))
      // On the macOS rail the traffic lights fill the row; the agents list's » unfolds it.
      .when(!(collapsed && window()?.platform === "macos"), el => el.child(this.button("sidebar-toggle", svg("mods/workspace-chrome-local/sidebar.svg").size(style.headerIconSize), toggleSidebar, style)));
  }
}
