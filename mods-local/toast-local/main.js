// Local toast mod (cloned from shipped `toast` at 0.1.21).
// Renders ordinary notifications on fixed cards (including the machine login Copy button),
// and renders high-visibility signal notifications (`props().signal`, used by `walkr` and `artifacts`)
// with a left accent stripe, tinted icon tile, uppercase eyebrow, bold title, explicit Open button,
// and dismiss button without stealing keyboard focus.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { checking, closeOverlay, layout, props, run, theme } from "herdr";
import { decodeSignalOpen } from "../_lib/rail-signal.js";
import { checkSignal } from "../_lib/rail-signal-host.js";

function signalTarget(sig) {
  if (!sig || typeof sig !== "object" || Array.isArray(sig)) return null;
  const target = decodeSignalOpen(sig.open);
  if (!target || target.mod !== sig.kind) return null;
  if (!["eyebrow", "title", "sub", "actionLabel"].every(k => typeof sig[k] === "string" && sig[k].trim())) return null;
  if (sig.icon !== `mods/flat-tabs/rail-${sig.kind}.svg` || sig.accent !== (sig.kind === "walkr" ? "blocked" : "accent")) return null;
  return target;
}

const DOT = { error: "blocked", warning: "working", success: "done", info: "accent" };

function hex6(color) {
  if (typeof color !== "string") return null;
  const text = color.startsWith("#") ? color : `#${color}`;
  if (/^#[0-9a-f]{6}$/i.test(text)) return text;
  if (/^#[0-9a-f]{8}$/i.test(text)) return text.slice(0, 7);
  return null;
}

function alpha(color, aa) {
  const base = hex6(color);
  return base ? `${base}${aa}` : color;
}

// High-contrast button text color (#111111 or #ffffff) over a solid accent fill.
function contrastInk(color, fallback) {
  const base = hex6(color);
  if (!base) return fallback;
  const r = parseInt(base.slice(1, 3), 16) / 255;
  const g = parseInt(base.slice(3, 5), 16) / 255;
  const b = parseInt(base.slice(5, 7), 16) / 255;
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return lum > 0.34 ? "#111111" : "#ffffff";
}

function hasMod(node, modName) {
  if (!node || typeof node !== "object") return false;
  if (node.type === "block" && node.content?.mod === modName) return true;
  return Array.isArray(node.children) && node.children.some((child) => hasMod(child, modName));
}

const CHECK_SAMPLE = {
  title: "Walkr waiting: Sample review",
  body: "tenant-herdr · Click to open",
  level: "warning",
  overlay: "check",
  signal: {
    kind: "walkr",
    eyebrow: "WALKR · WAITING",
    title: "Sample review",
    sub: "tenant-herdr",
    actionLabel: "Open",
    accent: "blocked",
    icon: "mods/flat-tabs/rail-walkr.svg",
    open: "signal-open/walkr/compare/_/20261218T150000Z-aaaaaaaaaaaa",
  },
};

export default class ToastLocal extends View {
  init() {
    this.isCheck = checking();
    this.copied = false;
  }

  activate(p) {
    if (this.isCheck) return;
    const openSpec = signalTarget(p.signal);
    if (openSpec) {
      const root = layout();
      if (p.action?.name === `flat-tabs.${p.signal.open}` && hasMod(root, "flat-tabs")) {
        run(p.action.name, p.action.args ?? {});
      } else {
        checkSignal(openSpec);
      }
      if (p.overlay) closeOverlay(p.overlay);
      return;
    }
    if (p.action?.name) run(p.action.name, p.action.args ?? {});
    if (p.overlay) closeOverlay(p.overlay);
  }

  renderSignal(p, t) {
    const sig = p.signal;
    const accentKey = typeof sig.accent === "string" && t[sig.accent] ? sig.accent : (DOT[p.level] ?? "accent");
    const accent = t[accentKey] ?? t.accent ?? t.solid;
    const ink = accentKey === "accent" && t.accent_foreground ? t.accent_foreground : contrastInk(accent, t.solid_foreground ?? t.background);
    const eyebrow = typeof sig.eyebrow === "string" ? sig.eyebrow : "";
    const title = typeof sig.title === "string" && sig.title ? sig.title : (p.title ?? "");
    const sub = typeof sig.sub === "string" && sig.sub ? sig.sub : (p.body ?? "");
    const actionLabel = typeof sig.actionLabel === "string" && sig.actionLabel ? sig.actionLabel : "Open";

    const badge = div()
      .size(30)
      .flex_none()
      .rounded(6)
      .bg(alpha(accent, "24"))
      .border_1()
      .border_color(alpha(accent, "73"))
      .flex()
      .items_center()
      .justify_center()
      .child(
        typeof sig.icon === "string" && sig.icon
          ? svg(sig.icon).size(15).flex_none().text_color(accent)
          : p.icon
            ? image(p.icon).w(16).h(16).flex_none()
            : div().size(8).rounded(4).flex_none().bg(accent),
      );

    return h_flex()
      .id("toast")
      .size_full()
      .bg(t.popover)
      .border_1()
      .border_color(alpha(accent, "99"))
      .rounded(8)
      .overflow_hidden()
      .cursor_pointer()
      .on_click(() => this.activate(p))
      .child(div().w(4).h_full().flex_none().bg(accent))
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .h_full()
          .px(10)
          .gap(10)
          .items_center()
          .bg(alpha(accent, "16"))
          .hover((s) => s.bg(alpha(accent, "24")))
          .child(badge)
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .overflow_hidden()
              .gap(1)
              .when(Boolean(eyebrow), (el) => el.child(
                div().truncate().text_size(9.5).font_bold().text_color(accent).child(eyebrow),
              ))
              .child(
                div().truncate().text_size(12.5).font_semibold().text_color(t.foreground).tooltip(title).child(title),
              )
              .when(Boolean(sub), (el) => el.child(
                div().truncate().text_size(11).text_color(t.muted).tooltip(sub).child(sub),
              )),
          )
          .child(
            h_flex()
              .flex_none()
              .items_center()
              .gap(4)
              .child(
                div()
                  .id("toast-open")
                  .h(24)
                  .px(9)
                  .rounded(5)
                  .bg(accent)
                  .flex()
                  .items_center()
                  .justify_center()
                  .text_size(11)
                  .font_semibold()
                  .text_color(ink)
                  .child(actionLabel),
              )
              .child(
                div()
                  .id("toast-close")
                  .size(20)
                  .rounded(4)
                  .flex()
                  .items_center()
                  .justify_center()
                  .text_size(13)
                  .text_color(t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    if (!this.isCheck && p.overlay) closeOverlay(p.overlay);
                  })
                  .child("×"),
              ),
          ),
      );
  }

  render() {
    const t = theme();
    const p = this.isCheck ? CHECK_SAMPLE : (props() ?? {});
    if (signalTarget(p.signal)) {
      return this.renderSignal(p, t);
    }
    const login = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login \1$/.exec(p.body ?? "");
    const command = login ? `hc machine login ${login[1]}` : null;
    const text = (value) => {
      const line = typeof value === "string" ? value.split("\n", 1)[0] : value;
      return div().truncate().when(typeof value === "string" && value.length > 0, (el) => el.tooltip(value)).child(line);
    };
    return h_flex()
      .id("toast")
      .size_full()
      .px(18)
      .gap(12)
      .items_center()
      .bg(t.popover)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.activate(p))
      .child(p.icon ? image(p.icon).w(18).h(18).flex_none() : div().size(8).rounded(4).flex_none().bg(t[DOT[p.level] ?? "accent"]))
      .child(
        v_flex()
          .flex_1()
          .overflow_hidden()
          .child(text(login ? `${login[1]} needs a login: run` : p.title ?? "").font_semibold().text_size(13).text_color(t.foreground))
          .when(!login && Boolean(p.body), (el) => el.child(text(p.body).text_size(12).text_color(t.muted)))
          .when(Boolean(login), (el) => el.child(h_flex().gap(8).items_center()
            .child(div().flex_1().min_w(0).truncate().tooltip(command).text_size(12).text_color(t.muted).child(command))
            .child(div().id("toast-login-copy").flex_none().px(6).py(3).rounded(4).bg(t.raised)
              .text_size(12).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(command); this.copied = true; cx.notify(); })
              .child(this.copied ? "Copied" : "Copy")))),
      );
  }
}
