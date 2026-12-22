// Quota meters: one row for each subscription account, above the Agents section of the left rail.
// The readings are files that other programs write (README.md). quota_read.py opens them, again every
// REFRESH_MS; render() reads no file, runs no program and makes no request.
import { View, div } from "gpui-kit";
import { h_flex, v_flex, HoverCard } from "gpui-base";
import { appHome, checking, exec, settings, theme } from "herdr";
import { HAIRLINE_SHAPES, isHairline } from "../_lib/look.js";
import { providerColor } from "../_lib/provider-color.js";
import { READER, REFRESH_MS, buildRows, details, fillOf, layoutColumns, readerFiles, rowLines, sourceNotes, withAlpha } from "./sources.js";

/** The chip states as theme tokens. The mod writes no color of its own. */
const INK = { normal: "working", low: "blocked", exhausted: "ansi1", unavailable: "dim" };
/** Providers whose row label uses the shared provider color; other providers keep `t.muted`. */
const COLORED_PROVIDERS = new Set(["codex", "claude", "google", "antigravity"]);
/** The space between the text and the edge of a chip. */
const CHIP_PAD = 4;
/** The longest run of the reader. */
const READ_TIMEOUT_MS = 10_000;

/** The look of the theme now: look.js reads the name of the theme from settings(), no file. */
function hairlineNow() {
  try {
    return isHairline();
  } catch {
    return false;
  }
}

const monoFont = () => {
  try {
    const f = settings()?.font_family;
    if (typeof f === "string" && f) return f;
  } catch { /* settings unavailable */ }
  return "JetBrains Mono";
};

/** Sizes in px. The hairline look takes its numbers from HAIRLINE_SHAPES of look.js; the pill look matches Agents. */
function shapes(hair) {
  const base = { rowH: 22, chipH: 16, gap: 4, mono: 10, text: 10, bottom: 8 };
  return hair
    ? { ...base, padX: HAIRLINE_SHAPES.padX, headH: 30, headTop: 10, label: HAIRLINE_SHAPES.fontSize.label, edge: HAIRLINE_SHAPES.border, chipR: HAIRLINE_SHAPES.radius.chip, rowR: 0, cardR: HAIRLINE_SHAPES.radius.card }
    : { ...base, padX: 16, headH: 34, headTop: 14, label: 11.5, edge: 0, chipR: 999, rowR: 6, cardR: 10 };
}

export default class QuotaMeters extends View {
  init(_props, cx) {
    this.rows = [];
    this.files = {};
    this.notes = sourceNotes([]);
    this.width = 266;
    this.read = false;
    // `herdr-app check` runs init() for real: no reads there and no timer.
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => this.refresh(cx));
  }

  // Runs the reader again: the only place that reads. A file that is missing, refused or broken is no reading.
  // A failed run, or an answer that lacks a file, keeps the last files, so their rows turn stale and then go.
  refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const out = await exec("python3", ["-I", `${appHome()}/mods/_lib/${READER}`], { timeout: READ_TIMEOUT_MS });
        const files = out.code === 0 ? readerFiles(out.stdout) : undefined;
        if (files) this.files = files;
      } catch { /* no python3: keep the last files */ }
      try {
        this.rows = buildRows(this.files, Date.now());
        this.notes = sourceNotes(this.rows);
      } catch { /* keep the last rows */ } finally {
        this.read = true;
        this.busy = false;
      }
      cx.notify();
    });
  }

  render() {
    const t = theme();
    // A theme change renders the mod again, so the look is the look of now.
    const hair = hairlineNow();
    const S = shapes(hair);
    const now = Date.now();
    const mono = monoFont();
    // Padded labels: one label column as wide as the longest label in the mono font. Then as many chip
    // columns (3, 2 or 1) as the widest chip text allows, the same for every row.
    const inner = Math.max(150, this.width - 2 * S.padX);
    const chars = Math.max(6, ...this.rows.map((r) => r.label.length + (r.active ? 1 : 0)));
    const labelW = Math.ceil(chars * S.mono * 0.62) + 4;
    const { columns, chipW } = layoutColumns(this.rows, { inner, labelW, gap: S.gap, pad: CHIP_PAD, size: S.text, edge: S.edge });
    const m = { labelW, chipW, columns, mono };
    return v_flex()
      .id("quota-meters")
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .on_size_change((size, cx) => {
        if (size?.width && Math.abs(size.width - this.width) >= 1) {
          this.width = size.width;
          cx.notify();
        }
      })
      .child(this.header(t, S, hair))
      .child(v_flex().id("quota-rows").flex_1().min_h(0).px(S.padX - 4).pb(S.bottom).overflow_y_scrollbar()
        .when(this.read && !this.rows.length, (el) => el.child(div().px(4).text_size(11).text_color(t.dim).child("No quota reading yet")))
        .children(this.rows.map((r) => this.row(t, S, hair, r, now, m))));
  }

  header(t, S, hair) {
    const label = hair
      ? div().text_size(S.label).text_color(t.dim).child("QUOTA")
      : div().text_size(S.label).font_medium().text_color(t.dim).child("Quota");
    return h_flex().id("quota-head").h(S.headH).flex_none().px(S.padX).pt(S.headTop).pb(4).items_center()
      .child(HoverCard.new("quota-sources").open_delay(400).anchor("top_left").content(this.sourcesCard(t, S))
        .trigger(h_flex().id("quota-head-label").h_full().items_center().child(label)));
  }

  row(t, S, hair, r, now, m) {
    const label = `${r.label}${r.active ? "*" : ""}`;
    const labelColor = COLORED_PROVIDERS.has(r.provider) ? providerColor(t, r.provider) : t.muted;
    const body = v_flex().id(`quota-${r.id}`).px(4).rounded(S.rowR).hover((el) => el.bg(t.hover))
      .children(rowLines(r, now, m.columns).map((line, i) => h_flex().h(S.rowH).gap(S.gap).items_center()
        .child(div().w(m.labelW).flex_none().font_family(m.mono).text_size(S.mono).text_color(labelColor).whitespace_nowrap().child(i === 0 ? label : ""))
        .children(line.items.map((item) => this.cell(t, S, hair, item, m.chipW)))));
    return HoverCard.new(`quota-card-${r.id}`).open_delay(300).anchor("left_center").content(this.card(t, S, details(r, now))).trigger(body);
  }

  cell(t, S, hair, item, chipW) {
    if (item.kind === "chip") return this.chip(t, S, hair, item.chip, chipW);
    const width = item.span * chipW + (item.span - 1) * S.gap;
    const color = item.kind === "error" ? t.ansi1 : t.dim;
    return div().w(width).flex_none().overflow_hidden().whitespace_nowrap().text_size(S.text).text_color(color).child(item.text);
  }

  // The fill has the width of `fillOf(w)` (remaining percent, or the money left on its scale for a money chip); an unavailable chip is dim and full.
  chip(t, S, hair, w, width) {
    const ink = t[INK[w.level]] ?? t.dim;
    const inner = width - 2 * S.edge;
    const fill = w.level === "unavailable" ? inner : Math.round(inner * fillOf(w));
    const textColor = w.level === "normal" ? t.foreground : w.level === "unavailable" ? t.dim : ink;
    const shell = div().relative().flex_none().w(width).h(S.chipH).overflow_hidden();
    const framed = hair
      ? shell.rounded(S.chipR).border(S.edge).border_color(withAlpha(ink, 0.55))
      : shell.rounded_full().bg(withAlpha(ink, 0.16));
    const bar = div().absolute().top(0).left(0).h_full().w(fill).bg(withAlpha(ink, hair ? 0.26 : 0.42));
    return framed
      .child(hair ? bar.rounded(Math.max(0, S.chipR - 1)) : bar.rounded_full())
      .child(h_flex().relative().size_full().px(CHIP_PAD).items_center().whitespace_nowrap().text_size(S.text).text_color(textColor).child(w.text));
  }

  // The details of one row: each window with its absolute reset, the period end when the reading has one.
  card(t, S, d) {
    const inkOf = (level) => (level === "normal" ? t.foreground : t[INK[level]] ?? t.dim);
    return v_flex().w(244).bg(t.popover ?? t.surface).border(1).border_color(t.border).rounded(S.cardR).shadow_lg().text_size(11.5)
      .child(h_flex().px(10).py(7).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().text_color(t.foreground).child(d.title))
        .when(Boolean(d.note), (el) => el.child(div().text_size(10.5).text_color(t.muted).child(d.note)))
        .child(div().flex_1())
        .child(div().text_size(10.5).text_color(d.stale ? t.blocked : t.dim).child(d.age)))
      .when(d.lines.length > 0, (el) => el.child(v_flex().px(10).py(7).gap(6).children(d.lines.map((l) => v_flex().gap(1)
        .child(h_flex().gap(8).items_center()
          .child(div().w(46).flex_none().text_color(t.muted).child(l.label))
          .child(div().text_color(inkOf(l.level)).child(l.value))
          .when(Boolean(l.count), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(l.count)))
          .child(div().flex_1())
          .when(Boolean(l.relative), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(l.relative))))
        .child(div().pl(54).text_size(10.5).text_color(t.dim).child(l.reset))))))
      .when(Boolean(d.period) || Boolean(d.plan) || Boolean(d.budget), (el) => el.child(v_flex().px(10).pb(7).gap(2)
        .when(Boolean(d.budget), (el) => el.child(div().text_size(10.5).text_color(t.muted).child(d.budget)))
        .when(Boolean(d.period), (el) => el.child(div().text_size(10.5).text_color(t.muted).child(d.period)))
        .when(Boolean(d.plan), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(d.plan)))))
      .when(d.sources.length > 0, (el) => el.child(div().px(10).py(6).border_t(1).border_color(t.border).text_size(10).text_color(t.dim)
        .child(`from ${d.sources.join(", ")}`)));
  }

  // Which subscription has a shared reading now, and which has none (README.md tells why).
  sourcesCard(t, S) {
    return v_flex().w(236).bg(t.popover ?? t.surface).border(1).border_color(t.border).rounded(S.cardR).shadow_lg().text_size(11)
      .child(div().px(10).py(7).border_b(1).border_color(t.border).font_semibold().text_color(t.foreground).child("Quota readings"))
      .child(v_flex().px(10).py(7).gap(4).children(this.notes.map((n) => h_flex().gap(8)
        .child(div().w(72).flex_none().text_color(t.muted).child(n.name))
        .child(div().flex_1().text_color(n.text === "no shared reading" ? t.dim : t.foreground).child(n.text)))))
      .child(div().px(10).py(6).border_t(1).border_color(t.border).text_size(10).text_color(t.dim).child(`read again every ${REFRESH_MS / 1000} s`));
  }
}
