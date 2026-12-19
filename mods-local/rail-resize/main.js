// Right rail resize: a bottom control button that cycles the right rail between 1/2, 1/3, 1/4
// and a narrow collapsed icon strip, plus the collapsed strip view (`props.view === "strip"`).
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { layout, run, theme, shared, setShared, settings, props, checking } from "herdr";
import { isHairline, HAIRLINE_SHAPES as S } from "../_lib/look.js";
import { FOLD_KEY } from "../_lib/fold.js";
import { RAIL, RAIL_MARKS, railMark, railPath } from "../_lib/rail-panels.js";
import {
  RAIL_RESIZE_KEY,
  STATE_META,
  cycleRail,
  dragSyncPlan,
  findRightContext,
  inferStateFromLayout,
  openPanelFromStrip,
  resolveRailState,
} from "../_lib/rail-resize.js";
import { RAIL_DRAG_KEY } from "../_lib/rail-signal.js";
import { claimPeek } from "../_lib/rail-signal-host.js";

// Sample layout used during `herdr-app check` so both the button bar and the collapsed strip render.
const SAMPLE = {
  id: "root",
  type: "row",
  children: [
    { id: "work-main", type: "column", size: { weight: 2 }, children: [{ id: "main", type: "block", content: { tab: "active" } }] },
    {
      id: "right",
      type: "stack",
      active: "right-panels",
      size: { weight: 1 },
      children: [
        {
          id: "right-panels",
          type: "column",
          children: [
            { id: "tree", type: "block", content: { mod: "rail-files" } },
            { id: "artifacts", type: "block", content: { mod: "artifacts" } },
            { id: "walkr", type: "block", content: { mod: "walkr" }, hidden: true },
          ],
        },
        {
          id: "right-strip",
          type: "column",
          children: [{ id: "rail-strip", type: "block", content: { mod: "rail-resize", props: { view: "strip" } } }],
        },
      ],
    },
  ],
};

const stop = (_e, cx) => cx.stop_propagation();

// Window to wait for a trailing `on_size_change` measurement after a weighted divider drag lands.
const WEIGHTED_MEASURE_WINDOW_MS = 500;
// Ignore `on_size_change` right after a programmatic layout change so peeks are not mistaken for drags.
const LAYOUT_SETTLE_MS = 400;
// Throttle live divider drag timestamps written to shared state.
const DRAG_WRITE_THROTTLE_MS = 200;

function readViewportWidth() {
  try {
    const w = window.viewport_size().width;
    return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : null;
  } catch {
    return null;
  }
}

function logicalWidth(px) {
  if (typeof px !== "number" || !Number.isFinite(px) || px <= 0) return null;
  let zoom = 1;
  try {
    const z = settings()?.zoom;
    if (typeof z === "number" && Number.isFinite(z) && z > 0) zoom = z;
  } catch { /* settings unavailable */ }
  return px / zoom;
}

function rightLayoutKey(root) {
  const ctx = findRightContext(root);
  if (!ctx) return null;
  return JSON.stringify([
    ctx.right.hidden ? 1 : 0,
    ctx.right.active ?? ctx.right.children?.[0]?.id ?? null,
    ctx.right.size ?? null,
    ctx.main?.size ?? null,
  ]);
}

function nextActionText(next) {
  return next === "collapsed" ? "to collapse" : `for ${STATE_META[next].label}`;
}

function buttonTooltip(resolved) {
  const nextText = nextActionText(resolved.next);
  if (resolved.collapsed) return `Right rail: collapsed — click ${nextText}`;
  if (resolved.custom || !resolved.state) return `Right rail: custom width — click ${nextText}`;
  return `Right rail: ${STATE_META[resolved.state].label} — click ${nextText}`;
}

export default class RailResize extends View {
  init(_props, cx) {
    this.isCheck = checking();
    this.isStrip = props()?.view === "strip";
    this.startedAt = Date.now();
    this.hasMark = false;
    this.barWidthPx = null;
    this.lastSyncedKey = null;
    this.lastObservedKey = null;
    this.layoutChangedAt = 0;
    this.lastViewportW = null;
    this.lastDragWriteAt = 0;
    this.pendingWeighted = null;
    if (!this.isCheck && this.isStrip) {
      cx.timer.every(60_000, (timerCx) => {
        if (this.hasMark) timerCx.notify();
      });
    }
  }

  onCycle() {
    if (this.isCheck) return;
    const layoutName = shared("layout");
    claimPeek();
    const step = cycleRail(layout(), shared(RAIL_RESIZE_KEY), layoutName);
    if (step.commands.length === 0) return;
    setShared(RAIL_RESIZE_KEY, step.saved);
    for (const [name, args] of step.commands) run(name, args);
  }

  onOpenPanel(entry) {
    if (this.isCheck) return;
    const layoutName = shared("layout");
    claimPeek();
    const step = openPanelFromStrip(layout(), entry, shared(RAIL_RESIZE_KEY), layoutName, shared(FOLD_KEY));
    if (step.commands.length === 0) return;
    if (step.saved) setShared(RAIL_RESIZE_KEY, step.saved);
    if (step.folds) setShared(FOLD_KEY, step.folds);
    for (const [name, args] of step.commands) run(name, args);
  }

  onBarSize(size, cx) {
    if (this.isCheck) return;
    const w = logicalWidth(size?.width);
    if (w === null) return;
    const now = Date.now();
    const vw = readViewportWidth();
    const viewportChanged = vw !== null && this.lastViewportW !== null && Math.abs(vw - this.lastViewportW) >= 1;
    if (vw !== null) this.lastViewportW = vw;
    const prev = this.barWidthPx;
    const changed = prev === null || Math.abs(w - prev) >= 0.5;
    // Live divider drag mutates the rendered width before `finish_drag` publishes `layout()`, while
    // viewport width stays unchanged. Report recent drag activity so temporary rail peeks never
    // move the rail under the owner's pointer.
    if (
      prev !== null
      && Math.abs(w - prev) >= 1
      && !viewportChanged
      && this.lastObservedKey !== null
      && rightLayoutKey(layout()) === this.lastObservedKey
      && now - this.layoutChangedAt > LAYOUT_SETTLE_MS
      && now - this.lastDragWriteAt >= DRAG_WRITE_THROTTLE_MS
    ) {
      this.lastDragWriteAt = now;
      setShared(RAIL_DRAG_KEY, { at: now });
    }
    this.barWidthPx = w;
    if (changed && this.pendingWeighted !== null && now <= this.pendingWeighted.until) {
      this.pendingWeighted.measured = true;
      cx.notify();
    }
  }

  // Reconciles hand drags of the right rail divider in both directions (from the always-mounted
  // bottom header): a narrow open rail (< DRAG_COLLAPSE_PX) snaps to the collapsed strip and keeps
  // `lastOpen`; a widened collapsed strip (>= DRAG_EXPAND_PX) switches back to `right-panels`.
  syncDraggedRail(root) {
    if (this.isCheck) return;
    const key = rightLayoutKey(root);
    if (key !== this.lastObservedKey) {
      this.lastObservedKey = key;
      this.layoutChangedAt = Date.now();
    }
    if (!key) {
      this.lastSyncedKey = null;
      this.pendingWeighted = null;
      return;
    }
    const now = Date.now();
    const layoutChanged = key !== this.lastSyncedKey;
    const pendingMatch = this.pendingWeighted !== null
      && this.pendingWeighted.key === key
      && this.pendingWeighted.measured
      && now <= this.pendingWeighted.until;
    if (!layoutChanged && !pendingMatch) return;

    const rawStored = shared(RAIL_RESIZE_KEY);
    const layoutName = shared("layout");
    const plan = dragSyncPlan(root, rawStored, layoutName, this.barWidthPx);

    this.lastSyncedKey = key;
    if (plan) {
      this.pendingWeighted = null;
      if (plan.saved && JSON.stringify(plan.saved) !== JSON.stringify(rawStored)) {
        setShared(RAIL_RESIZE_KEY, plan.saved);
      }
      for (const [name, args] of plan.commands) run(name, args);
      return;
    }

    if (layoutChanged) {
      const ctx = findRightContext(root);
      const active = ctx?.right?.active ?? ctx?.right?.children?.[0]?.id;
      const isCustomWeightedOpen = Boolean(
        ctx && !ctx.right.hidden && ctx.right.type === "stack" && ctx.stripChild && ctx.panelsChild
        && active === ctx.panelsChild.id
        && typeof ctx.right.size?.px !== "number"
        && inferStateFromLayout(root) === null,
      );
      this.pendingWeighted = isCustomWeightedOpen
        ? { key, until: now + WEIGHTED_MEASURE_WINDOW_MS, measured: false }
        : null;
    } else if (pendingMatch) {
      this.pendingWeighted = null;
    }
  }

  renderBar(root, t, hairline) {
    const resolved = resolveRailState(root, this.isCheck ? null : shared(RAIL_RESIZE_KEY), this.isCheck ? null : shared("layout"));
    const meta = STATE_META[resolved.state] ?? STATE_META.third;
    const showShort = !resolved.collapsed && !resolved.custom && Boolean(meta.short);
    const tip = buttonTooltip(resolved);

    const btnId = `rail-resize-btn-${resolved.collapsed ? "collapsed" : (resolved.custom || !resolved.state ? "custom" : resolved.state)}`;

    if (hairline) {
      const btn = h_flex()
        .id(btnId)
        .h(S.controlHeight)
        .when(resolved.collapsed, (el) => el.w(24).justify_center())
        .when(!resolved.collapsed, (el) => el.px(5).gap(4).justify_center())
        .flex_none()
        .items_center()
        .rounded(S.radius.control)
        .text_color(t.muted)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .tooltip(tip)
        .on_click(() => this.onCycle())
        .when(showShort, (el) => el.child(div().text_size(S.fontSize.label).font_medium().child(meta.short)))
        .child(svg(meta.icon).size(14).flex_none());
      return h_flex()
        .id("rail-resize-bar")
        .size_full()
        .min_w(0)
        .overflow_hidden()
        .items_center()
        .bg(t.chrome)
        .border_t(S.border)
        .border_color(t.border)
        .when(resolved.collapsed, (el) => el.justify_center())
        .when(!resolved.collapsed, (el) => el.justify_end().pr(10))
        .when(!this.isCheck, (el) => el.on_size_change((size, cx) => this.onBarSize(size, cx)))
        .child(btn);
    }

    const btn = h_flex()
      .id(btnId)
      .when(resolved.collapsed, (el) => el.size(26).justify_center())
      .when(!resolved.collapsed, (el) => el.h(26).px(8).gap(5).justify_center())
      .flex_none()
      .items_center()
      .rounded_full()
      .border_1()
      .bg(t.surface)
      .border_color(t.border)
      .text_color(t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop)
      .tooltip(tip)
      .on_click(() => this.onCycle())
      .when(showShort, (el) => el.child(div().text_size(10.5).font_medium().child(meta.short)))
      .child(svg(meta.icon).size(13).flex_none());
    return h_flex()
      .id("rail-resize-bar")
      .size_full()
      .min_w(0)
      .overflow_hidden()
      .pt(8)
      .items_center()
      .when(resolved.collapsed, (el) => el.justify_center())
      .when(!resolved.collapsed, (el) => el.justify_end().pr(9))
      .when(!this.isCheck, (el) => el.on_size_change((size, cx) => this.onBarSize(size, cx)))
      .child(btn);
  }

  renderStrip(root, t, hairline) {
    const now = Date.now();
    let hasMark = false;
    const buttons = [];
    for (const entry of RAIL) {
      const path = railPath(root, entry);
      if (!path) continue;
      const block = path.at(-1);
      const enabled = !block?.hidden;
      const spec = RAIL_MARKS[entry.mod];
      const mark = !this.isCheck && spec ? railMark(shared(spec.key), now, false, this.startedAt) : null;
      if (mark !== null) hasMark = true;
      const tip = `Open ${entry.label}${mark !== null && spec?.label ? ` (${mark} ${spec.label})` : mark !== null ? ` (${mark})` : ""}`;
      if (hairline) {
        buttons.push(
          div()
            .id(`strip-${entry.id}`)
            .relative()
            .size(28)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(S.radius.chip)
            .border_1()
            .cursor_pointer()
            .when(enabled, (el) => el.bg(t.hover).border_color(t.hover).text_color(t.foreground))
            .when(!enabled, (el) => el.border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
            .on_mouse_down("left", stop)
            .tooltip(tip)
            .on_click(() => this.onOpenPanel(entry))
            .child(svg(entry.icon).size(14).flex_none())
            .when(mark !== null, (el) => el.child(
              div()
                .absolute()
                .top(-3)
                .right(-3)
                .min_w(13)
                .h(13)
                .px(3)
                .rounded(S.radius.badge)
                .border_1()
                .border_color(t.border)
                .bg(t.chrome)
                .flex()
                .items_center()
                .justify_center()
                .text_size(9)
                .text_color(t.foreground)
                .font_semibold()
                .child(mark),
            )),
        );
      } else {
        buttons.push(
          div()
            .id(`strip-${entry.id}`)
            .relative()
            .size(28)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded_full()
            .border_1()
            .cursor_pointer()
            .when(enabled, (el) => el.bg(t.selected).border_color(t.accent).text_color(t.foreground))
            .when(!enabled, (el) => el.bg(t.surface).border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
            .on_mouse_down("left", stop)
            .tooltip(tip)
            .on_click(() => this.onOpenPanel(entry))
            .child(svg(entry.icon).size(13).flex_none())
            .when(mark !== null, (el) => el.child(
              div()
                .absolute()
                .top(-2)
                .right(-2)
                .min_w(12)
                .h(12)
                .px(3)
                .rounded_full()
                .flex()
                .items_center()
                .justify_center()
                .bg(t.solid)
                .text_color(t.solid_foreground)
                .text_size(9)
                .font_semibold()
                .child(mark),
            )),
        );
      }
    }
    this.hasMark = hasMark;
    if (hairline) {
      return v_flex()
        .id("rail-strip")
        .size_full()
        .min_w(0)
        .min_h(0)
        .overflow_hidden()
        .bg(t.chrome)
        .py(8)
        .gap(6)
        .items_center()
        .children(buttons);
    }
    return v_flex()
      .id("rail-strip")
      .size_full()
      .min_w(0)
      .min_h(0)
      .overflow_hidden()
      .rounded(12)
      .bg(t.chrome)
      .border_1()
      .border_color(t.border)
      .py(8)
      .gap(6)
      .items_center()
      .children(buttons);
  }

  render() {
    const t = theme();
    const hairline = isHairline();
    const root = this.isCheck ? SAMPLE : layout();
    if (this.isCheck) {
      return v_flex()
        .size_full()
        .child(div().w(44).h(220).child(this.renderStrip(root, t, hairline)))
        .child(div().w(240).h(34).child(this.renderBar(root, t, hairline)));
    }
    if (this.isStrip) {
      return this.renderStrip(root, t, hairline);
    }
    this.syncDraggedRail(root);
    return this.renderBar(root, t, hairline);
  }
}
