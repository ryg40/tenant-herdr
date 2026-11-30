// UI and popover controller for the 2x2 role model / thinking selector panel that spaces-status
// draws below its spaces list.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { isHairline, HAIRLINE_SHAPES } from "../_lib/look.js";
import { providerColor } from "../_lib/provider-color.js";
import { rolePanelMetrics } from "./role-panel-layout.js";

export const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
export const POPOVER_WIDTH = 236;
export const POPOVER_MAX_HEIGHT = 480;
export const MODEL_LIST_MAX_HEIGHT = 232;

const alpha = (hex, aa) => (typeof hex === "string" && hex.length === 7 ? hex + aa : hex);

const providerAccent = (t, PALETTE, provider) => providerColor(t, provider, PALETTE?.providers);

/**
 * Module-scoped controller tracking the single active role-model popover overlay
 * within one mod so the clicked tile shows its open highlight and re-clicking closes it.
 */
export function createRoleSetPopoverController({ mod, openOverlay, closeOverlay, buildProps }) {
  let activePopover = null;

  function openRoleFor(spaceId) {
    return activePopover && activePopover.spaceId === spaceId ? activePopover.role : null;
  }

  function registerOverlay(p) {
    if (!p?.overlay) return;
    activePopover = {
      ...(activePopover && activePopover.overlay === p.overlay ? activePopover : {}),
      overlay: p.overlay,
      spaceId: p.spaceId ?? null,
      role: p.role ?? null,
    };
  }

  function closeOverlayState(overlayId) {
    if (activePopover && (!overlayId || activePopover.overlay === overlayId)) {
      const done = activePopover.resolveClosed;
      activePopover = null;
      done?.();
    }
  }

  function closeActive() {
    if (!activePopover?.overlay) return;
    const old = activePopover;
    activePopover = null;
    old.resolveClosed?.();
    closeOverlay(old.overlay);
  }

  function openPopover(space, role, event, cx) {
    if (!space || !role) return;
    if (activePopover?.overlay) {
      const same = activePopover.spaceId === space.id && activePopover.role === role.id;
      closeActive();
      if (same) {
        cx.notify();
        return;
      }
    }
    const b = event?.bounds;
    const at = b
      ? { x: Math.max(8, Math.round(b.x)), y: Math.max(8, Math.round(b.y + b.height + 4)) }
      : event?.position
        ? { x: Math.max(8, Math.round(event.position.x)), y: Math.max(8, Math.round(event.position.y + 8)) }
        : "pointer";
    let resolveClosed = null;
    const closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    const overlay = openOverlay({
      mod,
      kind: "popup",
      frame: "none",
      width: POPOVER_WIDTH,
      height: POPOVER_MAX_HEIGHT,
      at,
      props: buildProps(space, role),
    });
    activePopover = { overlay, spaceId: space.id, role: role.id, resolveClosed };
    cx.spawn(async (taskCx) => {
      await closed;
      taskCx.notify();
    });
    cx.notify();
  }

  return {
    openRoleFor,
    registerOverlay,
    closeOverlayState,
    closeActive,
    openPopover,
  };
}

export function renderRoleSetEmpty(PALETTE, t = null) {
  if (isHairline()) {
    return div()
      .p(8)
      .rounded(HAIRLINE_SHAPES.radius.card)
      .bg(t?.surface ?? PALETTE.panelBg)
      .border_1()
      .border_color(t?.border ?? PALETTE.panelBorder)
      .text_size(HAIRLINE_SHAPES.fontSize.small)
      .text_color(t?.muted ?? PALETTE.panelScope)
      .child("No active space");
  }
  return div()
    .p(8)
    .rounded(10)
    .bg(t?.surface ?? PALETTE.panelBg)
    .border_1()
    .border_color(t?.input ?? PALETTE.panelBorder)
    .text_size(11.5)
    .text_color(t?.muted ?? PALETTE.panelScope)
    .child("No active space");
}

export function renderRoleSetPanel({
  t,
  mono = "JetBrains Mono",
  space,
  roles,
  openRole,
  machineModels,
  sample,
  shared,
  onTileMouseDown,
  height = null,
  scroll = false,
  scrollHandle = null,
  onNaturalHeightChange = null,
  onTitleHeightChange = null,
  api,
}) {
  const {
    ROLES,
    PALETTE,
    providerOf,
    displayModelName,
    hasAnyRoleSet,
    copilotModelsOf,
    isModelUnavailable,
  } = api;
  const scopeText = space.machine ? `${space.machine} / ${space.name}` : space.name;
  const showLegend = hasAnyRoleSet(roles, machineModels);
  const showCopilotLegend = copilotModelsOf(machineModels).length > 0
    || Object.values(roles).some((entry) => providerOf(entry?.model) === "copilot");

  if (isHairline()) {
    const panelBg = t?.surface ?? PALETTE.panelBg;
    const panelBorder = t?.border ?? PALETTE.panelBorder;
    const tileBg = t?.raised ?? t?.surface ?? PALETTE.providers.any.bg;
    const tileBorder = t?.border ?? PALETTE.providers.any.border;
    const tileHoverBg = t?.hover ?? tileBg;
    const tileHoverBorder = t?.input ?? tileBorder;
    const openBg = t?.selected ?? tileBg;
    const openBorder = t?.ring ?? t?.input ?? tileBorder;
    const errorColor = t?.ansi1 ?? PALETTE.errorText;
    const titleColor = t?.foreground ?? PALETTE.panelTitle;
    const mutedColor = t?.muted ?? PALETTE.legendText;
    const dimColor = t?.dim ?? PALETTE.panelScope;
    const dividerColor = t?.border ?? PALETTE.legendDivider;

    const tile = (role) => {
      const entry = roles[role.id] ?? null;
      const unavailable = isModelUnavailable(entry?.model, machineModels);
      const isOpen = openRole === role.id;
      const valColor = isOpen ? titleColor : unavailable ? errorColor : entry?.model ? mutedColor : dimColor;
      const bg = isOpen ? openBg : unavailable ? (alpha(errorColor, "14") ?? tileBg) : tileBg;
      const border = isOpen ? openBorder : unavailable ? (alpha(errorColor, "66") ?? errorColor) : tileBorder;
      const tip = entry?.model
        ? (unavailable
          ? `${entry.model} — not available on this machine`
          : (entry.thinking ? `${entry.model} · ${entry.thinking}` : entry.model))
        : null;
      return v_flex()
        .id(`role-tile-${role.id}`)
        .flex_1()
        .min_w(0)
        .overflow_hidden()
        .rounded(HAIRLINE_SHAPES.radius.control)
        .px(6)
        .py(5)
        .gap(3)
        .bg(bg)
        .border_1()
        .border_color(border)
        .cursor_pointer()
        .when(!isOpen, (el) => el.hover((s) => s.bg(tileHoverBg).border_color(tileHoverBorder)))
        .when(Boolean(tip), (el) => el.tooltip(tip))
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          if (!sample && onTileMouseDown) onTileMouseDown(space, role, e, cx);
        })
        .child(
          div()
            .min_w(0)
            .text_size(HAIRLINE_SHAPES.fontSize.small)
            .line_height(1.25)
            .font_semibold()
            .text_color(titleColor)
            .child(role.label),
        )
        .child(
          entry?.model
            ? h_flex()
              .min_w(0)
              .overflow_hidden()
              .items_center()
              .font_family(mono)
              .text_size(HAIRLINE_SHAPES.fontSize.small)
              .text_color(valColor)
              .child(div().flex_initial().min_w(0).truncate().child(displayModelName(entry.model)))
              .when(Boolean(entry.thinking), (el) => el.child(div().flex_none().child(` · ${entry.thinking}`)))
            : div().min_w(0).truncate().font_family(mono).text_size(HAIRLINE_SHAPES.fontSize.small).text_color(valColor).child("Any"),
        )
        .when(unavailable, (el) =>
          el.child(div().min_w(0).truncate().text_size(HAIRLINE_SHAPES.fontSize.label).line_height("12px").font_medium().text_color(isOpen ? titleColor : errorColor).child("Not available")),
        );
    };

    const legendItem = (label) =>
      h_flex()
        .items_center()
        .gap(4)
        .flex_none()
        .child(div().size(4).flex_none().rounded(1).bg(dimColor))
        .child(div().text_size(HAIRLINE_SHAPES.fontSize.label).text_color(dimColor).child(label));

    const { pad, gap } = rolePanelMetrics(true);
    const titleRow = h_flex()
      .id("role-panel-title-hairline")
      .items_center()
      .justify_between()
      .gap(gap)
      .pl(1)
      .pr(scroll ? 9 : 1)
      .when(Boolean(onTitleHeightChange), (el) => el.on_size_change((size, cx) => onTitleHeightChange(size, cx)))
      .child(div().flex_none().text_size(HAIRLINE_SHAPES.fontSize.body).font_semibold().text_color(titleColor).child("Role models"))
      .child(div().min_w(0).truncate().font_family(mono).text_size(HAIRLINE_SHAPES.fontSize.small).text_color(dimColor).child(scopeText));

    const innerContent = v_flex()
      .id("role-panel-content-hairline")
      .w_full()
      .flex_none()
      .p(pad)
      .gap(gap)
      .when(Boolean(onNaturalHeightChange), (el) => el.on_size_change((size, cx) => onNaturalHeightChange(size, cx)))
      .child(titleRow)
      .child(
        v_flex()
          .gap(5)
          .child(h_flex().gap(5).items_stretch().child(tile(ROLES[0])).child(tile(ROLES[1])))
          .child(h_flex().gap(5).items_stretch().child(tile(ROLES[2])).child(tile(ROLES[3]))),
      )
      .when(showLegend, (el) =>
        el.child(
          h_flex()
            .items_center()
            .justify_between()
            .gap(4)
            .pt(6)
            .px(2)
            .border_t_1()
            .border_color(dividerColor)
            .child(legendItem("Claude"))
            .child(legendItem("Codex"))
            .child(legendItem("agy"))
            .when(showCopilotLegend, (row) => row.child(legendItem("Copilot")))
            .child(legendItem("Any")),
        ),
      );

    const card = v_flex()
      .id("role-panel")
      .w_full()
      .rounded(HAIRLINE_SHAPES.radius.card)
      .bg(panelBg)
      .border_1()
      .border_color(panelBorder);

    if (scroll && typeof height === "number" && height > 0) {
      return card
        .h(height)
        .overflow_hidden()
        .child(
          v_flex()
            .id("role-panel-scroll")
            .flex_1()
            .min_h(0)
            .w_full()
            .overflow_y_scrollbar()
            .mode("always")
            .when(Boolean(scrollHandle), (el) => el.track_scroll(scrollHandle))
            .child(innerContent),
        );
    }

    return card.child(innerContent);
  }

  const colors = sample ? {} : (shared("space.colors") ?? {});
  const rawColor = colors[space.id] ?? "ansi2";
  const scopeDot = rawColor.startsWith("#") ? rawColor : (MARK[rawColor] ?? t?.[rawColor] ?? t?.ansi2 ?? PALETTE.providers.codex.dot);

  const panelBg = t?.surface ?? PALETTE.panelBg;
  const panelBorder = t?.input ?? PALETTE.panelBorder;
  const tileBg = t?.chrome ?? t?.background ?? PALETTE.providers.any.bg;
  const tileBorder = t?.input ?? PALETTE.providers.any.border;
  const focusBorder = t?.accent ?? PALETTE.providers.agy.activeBorder;
  const errorColor = t?.ansi1 ?? PALETTE.errorText;
  const titleColor = t?.foreground ?? PALETTE.panelTitle;
  const scopeColor = t?.accent ?? PALETTE.panelScope;
  const mutedColor = t?.muted ?? PALETTE.legendText;
  const dividerColor = t?.border ?? PALETTE.legendDivider;

  const tile = (role) => {
    const entry = roles[role.id] ?? null;
    const unavailable = isModelUnavailable(entry?.model, machineModels);
    const provider = providerOf(entry?.model);
    const isOpen = openRole === role.id;
    const valColor = isOpen ? titleColor : unavailable ? errorColor : providerAccent(t, PALETTE, provider);
    const bg = isOpen ? (t?.selected ?? tileBg) : unavailable ? (alpha(errorColor, "1a") ?? tileBg) : tileBg;
    const border = isOpen ? focusBorder : unavailable ? errorColor : tileBorder;
    const tip = entry?.model
      ? (unavailable
        ? `${entry.model} — not available on this machine`
        : (entry.thinking ? `${entry.model} · ${entry.thinking}` : entry.model))
      : null;
    return v_flex()
      .id(`role-tile-${role.id}`)
      .flex_1()
      .min_w(0)
      .overflow_hidden()
      .rounded(8)
      .px(8)
      .py(5)
      .gap(1)
      .bg(bg)
      .border_1()
      .border_color(border)
      .cursor_pointer()
      .hover((s) => s.border_color(focusBorder))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (!sample && onTileMouseDown) onTileMouseDown(space, role, e, cx);
      })
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(2)
          .child(div().min_w(0).truncate().text_size(10.5).font_semibold().text_color(titleColor).child(role.label))
          .child(
            svg(isOpen ? "mods/spaces-status/chevron-up.svg" : "mods/workspace-chrome/chevron-down.svg")
              .size(10)
              .flex_none()
              .text_color(isOpen ? focusBorder : mutedColor),
          ),
      )
      .child(
        entry?.model
          ? h_flex()
            .min_w(0)
            .overflow_hidden()
            .items_center()
            .font_family(mono)
            .text_size(10)
            .text_color(valColor)
            .child(div().flex_initial().min_w(0).truncate().child(displayModelName(entry.model)))
            .when(Boolean(entry.thinking), (el) => el.child(div().flex_none().child(` · ${entry.thinking}`)))
          : div().min_w(0).truncate().font_family(mono).text_size(10).text_color(valColor).child("Any"),
      )
      .when(unavailable, (el) =>
        el.child(div().min_w(0).truncate().text_size(9.5).line_height("11px").font_medium().text_color(isOpen ? titleColor : errorColor).child("Not available")),
      );
  };

  const legendItem = (label, key) => {
    const dot = providerAccent(t, PALETTE, key);
    return h_flex()
      .items_center()
      .gap(4)
      .flex_none()
      .child(div().size(6).flex_none().rounded_full().bg(dot))
      .child(div().text_size(10).text_color(mutedColor).child(label));
  };

  const { pad, gap } = rolePanelMetrics(false);
  const titleRow = h_flex()
    .id("role-panel-title-pill")
    .items_center()
    .justify_between()
    .gap(gap)
    .pl(2)
    .pr(scroll ? 10 : 2)
    .when(Boolean(onTitleHeightChange), (el) => el.on_size_change((size, cx) => onTitleHeightChange(size, cx)))
    .child(div().flex_none().text_size(11).font_semibold().text_color(titleColor).child("Role models"))
    .child(
      h_flex()
        .min_w(0)
        .items_center()
        .gap(5)
        .child(div().size(6).flex_none().rounded_full().bg(scopeDot))
        .child(div().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(scopeColor).child(scopeText)),
    );

  const innerContent = v_flex()
    .id("role-panel-content-pill")
    .w_full()
    .flex_none()
    .p(pad)
    .gap(gap)
    .when(Boolean(onNaturalHeightChange), (el) => el.on_size_change((size, cx) => onNaturalHeightChange(size, cx)))
    .child(titleRow)
    .child(
      v_flex()
        .gap(5)
        .child(h_flex().gap(5).child(tile(ROLES[0])).child(tile(ROLES[1])))
        .child(h_flex().gap(5).child(tile(ROLES[2])).child(tile(ROLES[3]))),
    )
    .when(showLegend, (el) =>
      el.child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(4)
          .pt(4)
          .px(2)
          .border_t_1()
          .border_color(dividerColor)
          .child(legendItem("Claude", "claude"))
          .child(legendItem("Codex", "codex"))
          .child(legendItem("agy", "agy"))
          .when(showCopilotLegend, (row) => row.child(legendItem("Copilot", "copilot")))
          .child(legendItem("Any", "any")),
      ),
    );

  const card = v_flex()
    .id("role-panel")
    .w_full()
    .rounded(10)
    .bg(panelBg)
    .border_1()
    .border_color(panelBorder);

  if (scroll && typeof height === "number" && height > 0) {
    return card
      .h(height)
      .overflow_hidden()
      .child(
        v_flex()
          .id("role-panel-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .mode("always")
          .when(Boolean(scrollHandle), (el) => el.track_scroll(scrollHandle))
          .child(innerContent),
      );
  }

  return card.child(innerContent);
}

export function renderRoleSetPopoverBody({ t = null, mono = "JetBrains Mono", spaceId, spaceMachine, role, roles, machineModels, sample, roleSet, shared, setShared, api }) {
  const {
    PALETTE,
    providerOf,
    thinkingLevelsFor,
    readSpaceRoles,
    writeSpaceRoles,
    setRoleModel,
    setRoleThinking,
    formatRoleValue,
    displayModelName,
    copilotModelsOf,
    isModelUnavailable,
  } = api;
  const entry = roles[role.id] ?? null;
  const selectedModel = entry?.model ?? "Any";
  const selectedUnavailable = isModelUnavailable(selectedModel, machineModels);
  const provider = providerOf(selectedModel);
  const errorColor = t?.ansi1 ?? PALETTE.errorText;
  const selectedValColor = selectedUnavailable ? errorColor : providerAccent(t, PALETTE, provider);
  const selectedThinking = entry?.thinking ?? "Any";
  const thinkingLevels = provider === "any"
    ? ["Any"]
    : selectedUnavailable
      ? [selectedThinking]
      : thinkingLevelsFor(selectedModel, machineModels);
  const copilotModels = copilotModelsOf(machineModels);
  const hasCopilotSection = copilotModels.length > 0 || selectedUnavailable;
  const showModelsError = machineModels?.status === "error";

  const popBg = t?.popover ?? PALETTE.popoverBg;
  const popBorder = t?.input ?? PALETTE.popoverBorder;
  const popDivider = t?.border ?? PALETTE.popoverDivider;
  const popSelected = t?.selected ?? PALETTE.popoverSelected;
  const popHover = t?.hover ?? PALETTE.popoverHover;
  const popAccent = t?.accent ?? PALETTE.popoverCheck;
  const fgColor = t?.foreground ?? PALETTE.popoverSelectedText;
  const mutedColor = t?.muted ?? PALETTE.legendText;
  const dimColor = t?.dim ?? PALETTE.panelScope;

  if (isHairline()) {
    const modelRow = (model, i, isCopilot) => {
      const selected = model === selectedModel;
      const dot = providerAccent(t, PALETTE, providerOf(model));
      const label = isCopilot ? displayModelName(model) : model;
      return h_flex()
        .id(`role-model-${role.id}-${i}`)
        .h(HAIRLINE_SHAPES.rowHeight)
        .flex_none()
        .px(8)
        .gap(HAIRLINE_SHAPES.gap)
        .items_center()
        .rounded(HAIRLINE_SHAPES.radius.panel)
        .text_size(HAIRLINE_SHAPES.fontSize.body)
        .cursor_pointer()
        .when(isCopilot, (el) => el.tooltip(model))
        .when(selected, (el) => el.bg(popSelected).text_color(fgColor).font_semibold())
        .when(!selected, (el) => el.text_color(fgColor).hover((s) => s.bg(popHover)))
        .on_click((_e, cx) => {
          if (sample) return;
          const latestModels = roleSet.modelsForMachine(spaceMachine);
          const next = setRoleModel(readSpaceRoles(shared, spaceId, latestModels), role.id, model, latestModels);
          writeSpaceRoles(setShared, spaceId, next, latestModels);
          cx.notify();
        })
        .child(div().size(HAIRLINE_SHAPES.dot).flex_none().rounded(HAIRLINE_SHAPES.radius.dot).bg(dot))
        .child(div().flex_1().min_w(0).truncate().child(label))
        .when(selected, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(11).flex_none().text_color(fgColor)));
    };

    const unavailableRow = () =>
      h_flex()
        .id(`role-model-${role.id}-unavailable`)
        .h(HAIRLINE_SHAPES.rowHeight)
        .flex_none()
        .px(8)
        .gap(HAIRLINE_SHAPES.gap)
        .items_center()
        .rounded(HAIRLINE_SHAPES.radius.card)
        .text_size(HAIRLINE_SHAPES.fontSize.body)
        .bg(alpha(errorColor, "14") ?? PALETTE.unavailable.bg)
        .border_1()
        .border_color(alpha(errorColor, "66") ?? errorColor)
        .text_color(errorColor)
        .font_medium()
        .tooltip(`${selectedModel} — not available on this machine`)
        .child(div().size(HAIRLINE_SHAPES.dot).flex_none().rounded(HAIRLINE_SHAPES.radius.dot).bg(errorColor))
        .child(div().flex_1().min_w(0).truncate().child(displayModelName(selectedModel)))
        .child(div().flex_none().text_size(HAIRLINE_SHAPES.fontSize.label).text_color(errorColor).child("not available"));

    const modelItems = [...role.models.map((m, i) => modelRow(m, i, false))];
    if (hasCopilotSection) {
      modelItems.push(
        h_flex()
          .id(`role-copilot-heading-${role.id}`)
          .flex_none()
          .mt(3)
          .pt(3)
          .px(8)
          .pb(1)
          .border_t_1()
          .border_color(popDivider)
          .items_center()
          .justify_between()
          .child(div().text_size(HAIRLINE_SHAPES.fontSize.label).font_semibold().text_color(dimColor).child("COPILOT")),
      );
      if (selectedUnavailable) {
        modelItems.push(unavailableRow());
      }
      copilotModels.forEach((m, i) => {
        modelItems.push(modelRow(m, role.models.length + i, true));
      });
    }

    const rowCount = role.models.length + (selectedUnavailable ? 1 : 0) + copilotModels.length;
    const naturalHeight = rowCount * (HAIRLINE_SHAPES.rowHeight + 1) + (hasCopilotSection ? 24 : 0);
    const needsScroll = naturalHeight > MODEL_LIST_MAX_HEIGHT;

    const thinkingRow = (level, i) => {
      const selected = level === selectedThinking;
      const disabled = provider === "any" || selectedUnavailable;
      return h_flex()
        .id(`role-thinking-${role.id}-${i}`)
        .h(HAIRLINE_SHAPES.rowHeight)
        .flex_none()
        .px(8)
        .gap(HAIRLINE_SHAPES.gap)
        .items_center()
        .rounded(HAIRLINE_SHAPES.radius.panel)
        .text_size(HAIRLINE_SHAPES.fontSize.body)
        .when(!disabled, (el) => el.cursor_pointer())
        .when(disabled, (el) => el.opacity(0.65))
        .when(selected, (el) => el.bg(popSelected).text_color(fgColor).font_semibold())
        .when(!selected && !disabled, (el) => el.text_color(fgColor).hover((s) => s.bg(popHover)))
        .when(!selected && disabled, (el) => el.text_color(mutedColor))
        .when(!disabled, (el) =>
          el.on_click((_e, cx) => {
            if (sample) return;
            const latestModels = roleSet.modelsForMachine(spaceMachine);
            const next = setRoleThinking(readSpaceRoles(shared, spaceId, latestModels), role.id, level, latestModels);
            writeSpaceRoles(setShared, spaceId, next, latestModels);
            cx.notify();
          }),
        )
        .child(div().flex_1().min_w(0).truncate().child(level))
        .when(selected, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(11).flex_none().text_color(fgColor)));
    };

    return v_flex()
      .id(`role-popover-${role.id}`)
      .w_full()
      .p(5)
      .rounded(HAIRLINE_SHAPES.radius.card)
      .bg(popBg)
      .border_1()
      .border_color(popDivider)
      .shadow_lg()
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .gap(HAIRLINE_SHAPES.gap)
          .px(8)
          .pb(5)
          .border_b_1()
          .border_color(popDivider)
          .child(div().flex_none().text_size(HAIRLINE_SHAPES.fontSize.body).font_semibold().text_color(fgColor).child(role.label))
          .child(div().min_w(0).truncate().font_family(mono).text_size(HAIRLINE_SHAPES.fontSize.small).text_color(selectedUnavailable ? errorColor : mutedColor).child(formatRoleValue(entry))),
      )
      .child(
        v_flex()
          .pt(4)
          .child(div().px(8).pb(2).text_size(HAIRLINE_SHAPES.fontSize.label).font_semibold().text_color(dimColor).child("MODEL"))
          .child(
            needsScroll
              ? v_flex()
                .w_full()
                .h(MODEL_LIST_MAX_HEIGHT)
                .min_h(0)
                .child(
                  v_flex()
                    .id(`role-models-scroll-${role.id}`)
                    .flex_1()
                    .min_h(0)
                    .pr(8)
                    .overflow_y_scrollbar()
                    .mode("always")
                    .gap(1)
                    .children(modelItems),
                )
              : v_flex().gap(1).children(modelItems),
          )
          .when(showModelsError, (el) =>
            el.child(
              div()
                .id(`role-copilot-error-${role.id}`)
                .px(8)
                .pt(4)
                .text_size(HAIRLINE_SHAPES.fontSize.small)
                .text_color(dimColor)
                .child("Could not load Copilot models"),
            ),
          ),
      )
      .child(
        v_flex()
          .flex_none()
          .mt(4)
          .pt(4)
          .border_t_1()
          .border_color(popDivider)
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .px(8)
              .pb(2)
              .text_size(HAIRLINE_SHAPES.fontSize.label)
              .font_semibold()
              .text_color(dimColor)
              .child("THINKING")
              .when(provider !== "any", (el) => el.child(div().font_family(mono).text_color(mutedColor).child(provider))),
          )
          .child(v_flex().gap(1).children(thinkingLevels.map(thinkingRow))),
      );
  }

  const modelRow = (model, i, isCopilot) => {
    const selected = model === selectedModel;
    const dot = providerAccent(t, PALETTE, providerOf(model));
    const label = isCopilot ? displayModelName(model) : model;
    return h_flex()
      .id(`role-model-${role.id}-${i}`)
      .h(22)
      .flex_none()
      .px(8)
      .gap(7)
      .items_center()
      .rounded_full()
      .border_1()
      .text_size(11.5)
      .cursor_pointer()
      .when(isCopilot, (el) => el.tooltip(model))
      .when(selected, (el) => el.bg(popSelected).border_color(popAccent).text_color(fgColor).font_semibold())
      .when(!selected, (el) => el.border_color(popBg).text_color(fgColor).hover((s) => s.bg(popHover)))
      .on_click((_e, cx) => {
        if (sample) return;
        const latestModels = roleSet.modelsForMachine(spaceMachine);
        const next = setRoleModel(readSpaceRoles(shared, spaceId, latestModels), role.id, model, latestModels);
        writeSpaceRoles(setShared, spaceId, next, latestModels);
        cx.notify();
      })
      .child(div().size(6).flex_none().rounded_full().bg(dot))
      .child(div().flex_1().min_w(0).truncate().child(label))
      .when(selected, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(11).flex_none().text_color(popAccent)));
  };

  const unavailableRow = () =>
    h_flex()
      .id(`role-model-${role.id}-unavailable`)
      .h(22)
      .flex_none()
      .px(8)
      .gap(7)
      .items_center()
      .rounded_full()
      .text_size(11.5)
      .bg(alpha(errorColor, "1f") ?? PALETTE.unavailable.bg)
      .border_1()
      .border_color(errorColor)
      .text_color(errorColor)
      .font_medium()
      .tooltip(`${selectedModel} — not available on this machine`)
      .child(div().size(6).flex_none().rounded_full().bg(errorColor))
      .child(div().flex_1().min_w(0).truncate().child(displayModelName(selectedModel)))
      .child(div().flex_none().text_size(10).text_color(errorColor).child("not available"));

  const modelItems = [...role.models.map((m, i) => modelRow(m, i, false))];
  if (hasCopilotSection) {
    modelItems.push(
      h_flex()
        .id(`role-copilot-heading-${role.id}`)
        .flex_none()
        .mt(3)
        .pt(3)
        .px(6)
        .pb(1)
        .border_t_1()
        .border_color(popDivider)
        .items_center()
        .justify_between()
        .child(div().text_size(10.5).font_semibold().text_color(mutedColor).child("Copilot")),
    );
    if (selectedUnavailable) {
      modelItems.push(unavailableRow());
    }
    copilotModels.forEach((m, i) => {
      modelItems.push(modelRow(m, role.models.length + i, true));
    });
  }

  const rowCount = role.models.length + (selectedUnavailable ? 1 : 0) + copilotModels.length;
  const naturalHeight = rowCount * 23 + (hasCopilotSection ? 24 : 0);
  const needsScroll = naturalHeight > MODEL_LIST_MAX_HEIGHT;

  const thinkingRow = (level, i) => {
    const selected = level === selectedThinking;
    const disabled = provider === "any" || selectedUnavailable;
    return h_flex()
      .id(`role-thinking-${role.id}-${i}`)
      .h(22)
      .flex_none()
      .px(8)
      .gap(7)
      .items_center()
      .rounded_full()
      .border_1()
      .text_size(11.5)
      .when(!disabled, (el) => el.cursor_pointer())
      .when(disabled, (el) => el.opacity(0.65))
      .when(selected, (el) => el.bg(popSelected).border_color(popAccent).text_color(fgColor).font_semibold())
      .when(!selected && !disabled, (el) => el.border_color(popBg).text_color(fgColor).hover((s) => s.bg(popHover)))
      .when(!selected && disabled, (el) => el.border_color(popBg).text_color(mutedColor))
      .when(!disabled, (el) =>
        el.on_click((_e, cx) => {
          if (sample) return;
          const latestModels = roleSet.modelsForMachine(spaceMachine);
          const next = setRoleThinking(readSpaceRoles(shared, spaceId, latestModels), role.id, level, latestModels);
          writeSpaceRoles(setShared, spaceId, next, latestModels);
          cx.notify();
        }),
      )
      .child(div().flex_1().min_w(0).truncate().child(level))
      .when(selected, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(11).flex_none().text_color(popAccent)));
  };

  return v_flex()
    .id(`role-popover-${role.id}`)
    .w_full()
    .p(6)
    .rounded(10)
    .bg(popBg)
    .border_1()
    .border_color(popBorder)
    .shadow_lg()
    .child(
      h_flex()
        .flex_none()
        .items_center()
        .justify_between()
        .gap(6)
        .px(6)
        .pb(4)
        .border_b_1()
        .border_color(popDivider)
        .child(div().flex_none().text_size(11.5).font_semibold().text_color(fgColor).child(role.label))
        .child(div().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(selectedValColor).child(formatRoleValue(entry))),
    )
    .child(
      v_flex()
        .pt(3)
        .child(div().px(6).pb(2).text_size(10.5).font_semibold().text_color(mutedColor).child("Model"))
        .child(
          needsScroll
            ? v_flex()
              .w_full()
              .h(MODEL_LIST_MAX_HEIGHT)
              .min_h(0)
              .child(
                v_flex()
                  .id(`role-models-scroll-${role.id}`)
                  .flex_1()
                  .min_h(0)
                  .pr(8)
                  .overflow_y_scrollbar()
                  .mode("always")
                  .gap(2)
                  .children(modelItems),
              )
            : v_flex().gap(2).children(modelItems),
        )
        .when(showModelsError, (el) =>
          el.child(
            div()
              .id(`role-copilot-error-${role.id}`)
              .px(6)
              .pt(4)
              .text_size(10.5)
              .text_color(dimColor)
              .child("Could not load Copilot models"),
          ),
        ),
    )
    .child(
      v_flex()
        .flex_none()
        .mt(4)
        .pt(4)
        .border_t_1()
        .border_color(popDivider)
        .child(
          h_flex()
            .items_center()
            .justify_between()
            .px(6)
            .pb(2)
            .text_size(10.5)
            .font_semibold()
            .text_color(mutedColor)
            .child("Thinking")
            .when(provider !== "any", (el) => el.child(provider)),
        )
        .child(v_flex().gap(2).children(thinkingLevels.map(thinkingRow))),
    );
}
