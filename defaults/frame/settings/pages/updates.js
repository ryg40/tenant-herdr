import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, updates } from "herdr";
import { MONO } from "../ui.js";

export const updatesPage = {
  updates(t) {
    const { app, core } = updates();
    const version = (label, value) => h_flex().items_center().gap(6).child(label)
      .when(Boolean(value), el => el.child(div().font_family(MONO).text_size(12).text_color(t.dim).child(value)));
    return v_flex().w_full().gap(20)
      .child(this.group(t, "Herdr", [
        this.row(t, version("Herdr", app.version),
          "This fork never updates itself. It does not check for updates or download releases. Build a newer version from source.",
          this.button(t, "st-whats-new", "What's new", () => run("app.whats_new"))),
      ]))
      .child(this.group(t, "herdr-core", [
        this.row(t, version("herdr-core", core.version),
          (core.managed ? `Managed by ${core.managed}. ` : "") + "This fork does not check for or install core updates."),
      ]));
  },
};
