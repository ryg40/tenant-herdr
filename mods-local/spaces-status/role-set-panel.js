// UI and popover controller for the 2x2 role model / thinking selector panel that spaces-status
// draws below its spaces list.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { isHairline, HAIRLINE_SHAPES } from "../_lib/look.js";
import { providerColor } from "../_lib/provider-color.js";
import { accountFamilies } from "../_lib/role-set-table.js";
import { rolePanelMetrics } from "./role-panel-layout.js";
import {
  MAX_FAVORITES,
  roleSetKey,
  readFavorites,
  findMatchingFavorite,
  removeFavoriteByKey,
  applyFavoriteToSpace,
  formatFavoriteSummary,
  formatFavoriteTooltip,
  favoriteUnavailableModels,
} from "./role-set-favorites.js";

export const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
export const POPOVER_WIDTH = 236;
export const POPOVER_MAX_HEIGHT = 480;
export const MODEL_LIST_MAX_HEIGHT = 232;
export const REVIEWER_THINKING_MAX_HEIGHT = 120;
export const FAVORITES_POPOVER_WIDTH = 420;
export const FAVORITES_POPOVER_MAX_HEIGHT = 340;
export const FAVORITES_LIST_MAX_HEIGHT = 260;

const accountName = (family) => family[0].toUpperCase() + family.slice(1);
const accountScope = (machine) => `All spaces on ${machine || "this computer"} use it for new panes.`;
const accountRowHeight = () => isHairline() ? HAIRLINE_SHAPES.rowHeight : 26;

const alpha = (hex, aa) => (typeof hex === "string" && hex.length === 7 ? hex + aa : hex);

const providerAccent = (t, PALETTE, provider) => providerColor(t, provider, PALETTE?.providers);

/**
 * Module-scoped controller tracking the single active role, favorites or account popup overlay
 * within one mod so the clicked control shows its open highlight, re-clicking closes it,
 * and opening one closes the other.
 */
export function createRoleSetPopoverController({ mod, openOverlay, closeOverlay, buildProps, buildFavoritesProps = null }) {
  let activePopover = null;

  function openRoleFor(spaceId) {
    return activePopover && activePopover.kind === "role" && activePopover.spaceId === spaceId ? activePopover.role : null;
  }

  function isFavoritesOpenFor(spaceId) {
    return Boolean(activePopover && activePopover.kind === "favorites" && activePopover.spaceId === spaceId);
  }

  function activeSpaceId() {
    return activePopover?.spaceId ?? null;
  }

  function registerOverlay(p) {
    if (!p?.overlay) return;
    const kind = p.accountFamily ? "account" : p.roleFavoritesPopover ? "favorites" : "role";
    activePopover = {
      ...(activePopover && activePopover.overlay === p.overlay ? activePopover : {}),
      kind,
      overlay: p.overlay,
      spaceId: p.spaceId ?? null,
      role: p.role ?? null,
      family: p.accountFamily ?? null,
    };
  }

  function closeOverlayState(overlayId) {
    if (activePopover && (!overlayId || activePopover.overlay === overlayId)) {
      const done = activePopover.resolveClosed;
      activePopover = null;
      done?.();
    }
  }

  function closeActive(account) {
    if (!activePopover?.overlay) return;
    const old = activePopover;
    activePopover = null;
    old.resolveClosed?.(account);
    closeOverlay(old.overlay);
  }

  function anchorFromEvent(event) {
    const b = event?.bounds;
    if (b) {
      return { x: Math.max(8, Math.round(b.x)), y: Math.max(8, Math.round(b.y + b.height + 4)) };
    }
    if (event?.position) {
      return { x: Math.max(8, Math.round(event.position.x)), y: Math.max(8, Math.round(event.position.y + 8)) };
    }
    return "pointer";
  }

  function toggle(space, event, cx, { kind, role = null, family = null, width, height, props, onPick }) {
    if (activePopover?.overlay) {
      const same = activePopover.kind === kind && activePopover.spaceId === space.id
        && activePopover.role === role && activePopover.family === family;
      closeActive();
      if (same) {
        cx.notify();
        return;
      }
    }
    let resolveClosed;
    const closed = new Promise((resolve) => { resolveClosed = resolve; });
    const overlay = openOverlay({ mod, kind: "popup", frame: "none", width, height, at: anchorFromEvent(event), props });
    activePopover = { kind, overlay, spaceId: space.id, role, family, resolveClosed };
    cx.spawn(async (taskCx) => {
      // Give the choice to the sidebar that opened this popup.
      const account = await closed;
      if (account !== undefined) onPick?.(account);
      taskCx.notify();
    });
    cx.notify();
  }

  function openPopover(space, role, event, cx) {
    if (!space || !role) return;
    toggle(space, event, cx, {
      kind: "role", role: role.id, width: POPOVER_WIDTH, height: POPOVER_MAX_HEIGHT, props: buildProps(space, role),
    });
  }

  function openFavoritesPopover(space, event, cx, { hasItems = true } = {}) {
    if (!space || !buildFavoritesProps) return;
    const triggerWidth = Number.isFinite(event?.bounds?.width) ? Math.round(event.bounds.width) : 0;
    const width = Math.min(480, Math.max(hasItems ? FAVORITES_POPOVER_WIDTH : POPOVER_WIDTH, triggerWidth));
    toggle(space, event, cx, { kind: "favorites", width, height: FAVORITES_POPOVER_MAX_HEIGHT, props: buildFavoritesProps(space) });
  }

  function openAccountPopover(space, choice, event, cx, onPick) {
    toggle(space, event, cx, {
      kind: "account", family: choice.family, width: 304, height: choice.accounts.length * accountRowHeight() + 36,
      props: { accountFamily: choice.family, spaceId: space.id }, onPick,
    });
  }

  function pickAccount(overlay, account) {
    if (activePopover?.overlay !== overlay || activePopover.kind !== "account") return;
    closeActive(account);
  }

  return {
    openRoleFor,
    isFavoritesOpenFor,
    openAccountPopover,
    pickAccount,
    openAccountFor: (spaceId) => activePopover?.spaceId === spaceId ? activePopover.family : null,
    activeSpaceId,
    registerOverlay,
    closeOverlayState,
    closeActive,
    openPopover,
    openFavoritesPopover,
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
  favorites = null,
  favoritesOpen = false,
  openAccount = null,
  accountState = null,
  onAccountMouseDown = null,
  machineModels,
  sample,
  shared,
  onTileMouseDown,
  onStarClick = null,
  onFavoritesMouseDown = null,
  canCopyAll = false,
  canCopySubagents = false,
  handoffCopied = false,
  roleModelsCopied = false,
  onCopyAllClick = null,
  onCopySubagentsClick = null,
  height = null,
  scroll = false,
  scrollHandle = null,
  onNaturalHeightChange = null,
  onTitleHeightChange = null,
  tableRoles = null,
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
    REVIEWER_SLOTS,
    choiceName,
    choiceTooltip,
    choiceMarks,
    choiceProvider,
    tableFamilies,
    tableStatusLine,
    tableLookupLine,
    levelText,
    levelNote,
  } = api;
  // A table label, or an old label that follows a row of the machine's table, shows as its row.
  const nameOf = (e) => (typeof choiceName === "function" ? choiceName(e, machineModels) : displayModelName(e.model));
  // A saved level that the window does not offer shows marked (`max*`), and the tooltip says why.
  const levelOf = (e) => (typeof levelText === "function" ? levelText(e.model, e.thinking, machineModels) : e.thinking);
  const noteOf = (e) => (typeof levelNote === "function" ? levelNote(e, machineModels) : null);
  // The account of the row (`2`), `fixed` for an old label that keeps its fixed model, and the account problem.
  const marksOf = (e) => (e && typeof choiceMarks === "function" ? choiceMarks(e, machineModels) : { account: null, problem: null, fixed: false });
  const providerOfChoice = (e) => (typeof choiceProvider === "function" ? choiceProvider(e, machineModels) : providerOf(e?.model));
  // The table lookup of the current dry run for one payload key (`table_roles`), or null.
  const lookupOf = (key) => (tableRoles && typeof tableRoles === "object" ? (tableRoles[key] ?? null) : null);
  const reviewerInfo = (role) => {
    const choices = role.id === "reviewer" ? REVIEWER_SLOTS.map((key) => roles[key]).filter(Boolean) : null;
    const entry = choices ? (choices[0] ?? null) : (roles[role.id] ?? null);
    const all = choices ?? (entry ? [entry] : []);
    // The reviewer slots stay dense, so choice i is the payload key REVIEWER_SLOTS[i].
    const keys = choices ? REVIEWER_SLOTS.slice(0, choices.length) : [role.id];
    const unavailable = all.some((e) => isModelUnavailable(e?.model, machineModels));
    // With a lookup of the dry run, its problem (or its `null`) replaces the older row problem in the tooltip too.
    const tipOf = (e, key) => [
      (typeof choiceTooltip === "function" ? choiceTooltip(e, machineModels, { rowProblem: !lookupOf(key) }) : null)
        ?? (isModelUnavailable(e.model, machineModels)
          ? `${e.model} — not available on this machine`
          : (e.thinking ? `${e.model} · ${e.thinking}` : e.model)),
      noteOf(e),
      typeof tableLookupLine === "function" ? tableLookupLine(lookupOf(key)) : null,
    ].filter(Boolean).join(" ");
    const tip = !all.length
      ? null
      : choices && choices.length > 1
        ? choices.map((e, i) => `${i + 1}${i === 0 ? " (main)" : ""}: ${tipOf(e, keys[i])}`).join(" | ") + " — council: all"
        : tipOf(all[0], keys[0]);
    const marks = marksOf(entry);
    // The first account problem of a choice of the tile (each reviewer slot counts). The lookup of the dry run is
    // newer: its `null` is no problem, and the row of the models answer counts only with no lookup.
    const problem = all.map((e, i) => {
      const lookup = lookupOf(keys[i]);
      return lookup ? lookup.problem : marksOf(e).problem;
    }).find(Boolean) ?? null;
    return { entry, extra: choices ? Math.max(0, choices.length - 1) : 0, unavailable, tip, marks, problem };
  };
  const scopeText = space.machine ? `${space.machine} / ${space.name}` : space.name;
  const showLegend = hasAnyRoleSet(roles, machineModels);
  const showCopilotLegend = copilotModelsOf(machineModels).length > 0
    || Object.values(roles).some((entry) => providerOf(entry?.model) === "copilot");
  // With a usable model table, the legend names the families of its rows.
  const families = typeof tableFamilies === "function" ? tableFamilies(machineModels) : [];
  // A table that is not valid shows its fault below the tiles too.
  const tableNotice = typeof tableStatusLine === "function" ? tableStatusLine(machineModels, space.machine ?? null) : null;
  const tableFault = tableNotice?.error ? tableNotice.text : null;
  const favList = Array.isArray(favorites)
    ? favorites
    : (!sample && typeof shared === "function" ? readFavorites(shared) : []);
  const canStar = Boolean(roleSetKey(roles));
  const matchedFavorite = findMatchingFavorite(favList, roles);
  const isStarred = Boolean(matchedFavorite);
  const atFavoriteLimit = !isStarred && favList.length >= MAX_FAVORITES;
  const starTip = !canStar
    ? "Set at least one role to save a favorite"
    : isStarred
      ? "Remove current role set from favorites"
      : atFavoriteLimit
        ? `Favorites limit reached (${MAX_FAVORITES}) — remove one to save another`
        : "Save current role set as a favorite";
  const matchedSummary = matchedFavorite ? formatFavoriteSummary(matchedFavorite.roles) : null;
  const favoritesTip = matchedFavorite
    ? `Favorite: ${formatFavoriteTooltip(matchedFavorite.roles, machineModels)}`
    : favList.length > 0
      ? `Choose a favorite role set (${favList.length} saved)`
      : "No favorites saved";
  const copyAllTip = canCopyAll
    ? (handoffCopied ? "Handoff command copied" : "Copy handoff command to clipboard")
    : "No handoff command available to copy";
  const copySubagentsTip = canCopySubagents
    ? (roleModelsCopied ? "Role models copied" : "Copy subagent role models to clipboard")
    : "No subagent role models available to copy";
  const stop = (_e, cx) => cx.stop_propagation();

  // The same control for favorites and accounts. Only the label gives up width.
  const hair = isHairline();
  const dropdowns = ({ tileBg, tileBorder, focus, title, muted, dim }) => {
    const row = () => h_flex().w_full().min_w(0).gap(5);
    const trigger = ({ id, label, color, number, numberColor, open, tip, press, disabled = false }) =>
      h_flex().id(id).flex_1().min_w(0).items_center()
        .h(hair ? HAIRLINE_SHAPES.controlHeight : 24).px(hair ? 6 : 8).gap(4)
        .when(hair, (el) => el.rounded(HAIRLINE_SHAPES.radius.control))
        .when(!hair, (el) => el.rounded_full())
        .bg(open ? (t?.selected ?? tileBg) : tileBg).border_1().border_color(open ? focus : tileBorder)
        .when(!open, (el) => el.tooltip(tip))
        .when(!disabled, (el) => el.cursor_pointer()
          .when(!open, (b) => b.hover((s) => hair ? s.bg(t?.hover ?? tileBg).border_color(t?.input ?? tileBorder) : s.border_color(focus)))
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            // A press outside the popup already dismisses it before this handler.
            if (!sample && !open) press?.(space, e, cx);
          }))
        .child(div().flex_1().min_w(0).truncate().text_size(hair ? HAIRLINE_SHAPES.fontSize.small : 10.5).text_color(color).child(label))
        .when(Boolean(number), (el) => el.child(div().flex_none().font_family(mono).text_size(11).text_color(numberColor).child(number)))
        .child(svg(open ? "mods/spaces-status/chevron-up.svg" : "mods/workspace-chrome/chevron-down.svg")
          .size(10).flex_none().text_color(open ? title : muted));

    const rows = [row().child(trigger({
      id: "role-favorites-trigger", label: matchedSummary ?? "Favorites", open: favoritesOpen,
      color: favoritesOpen || matchedSummary ? title : favList.length ? muted : dim,
      number: favList.length ? String(favList.length) : null, numberColor: dim,
      tip: favoritesTip, press: onFavoritesMouseDown,
    }))];
    const choices = accountFamilies(machineModels);
    if (choices.length) rows.push(row().children(choices.map((choice) => {
      const { family, accounts, active } = choice;
      const wanted = accountState?.wanted.get(family);
      const label = accountName(family);
      const others = accounts.filter((a) => a !== active).join(", ");
      return trigger({
        id: `role-account-trigger-${family}`, label, color: muted, open: openAccount === family,
        number: wanted ?? active, numberColor: wanted ? muted : title, disabled: Boolean(wanted),
        tip: `${label}: account ${active} active. Other accounts: ${others}. ${accountScope(space.machine)}`,
        press: (sp, e, cx) => onAccountMouseDown?.(sp, choice, e, cx),
      });
    })));
    if (accountState?.error) rows.push(div().id("role-account-error").min_w(0).truncate().text_size(11)
      .text_color(t?.ansi1 ?? PALETTE.errorText).tooltip(accountState.error).child(accountState.error));
    return rows;
  };

  if (hair) {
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
      const { entry, extra, unavailable, tip, marks, problem } = reviewerInfo(role);
      const isOpen = openRole === role.id;
      const valColor = isOpen ? titleColor : unavailable ? errorColor : entry?.model ? mutedColor : dimColor;
      const bg = isOpen ? openBg : unavailable ? (alpha(errorColor, "14") ?? tileBg) : tileBg;
      const border = isOpen ? openBorder : unavailable ? (alpha(errorColor, "66") ?? errorColor) : tileBorder;
      const markText = marks.account ?? (marks.fixed ? "fixed" : null);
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
          h_flex()
            .min_w(0)
            .items_start()
            .justify_between()
            .child(
              div()
                .min_w(0)
                .text_size(HAIRLINE_SHAPES.fontSize.small)
                .line_height(1.25)
                .font_semibold()
                .text_color(titleColor)
                .child(role.label),
            )
            // The account of the row, or `fixed`: on the title line, so the value line keeps its room for the name.
            .when(Boolean(markText) && Boolean(entry?.model), (el) => el.child(div().id(`role-tile-mark-${role.id}`).flex_none().ml(4).px(3).rounded(HAIRLINE_SHAPES.radius.chip).border_1().border_color(tileBorder).font_family(mono).text_size(HAIRLINE_SHAPES.fontSize.label).text_color(dimColor).child(markText))),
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
              .child(div().flex_initial().min_w(0).truncate().child(nameOf(entry)))
              .when(Boolean(entry.thinking), (el) => el.child(div().flex_none().child(` · ${levelOf(entry)}`)))
              .when(extra > 0, (el) => el.child(div().flex_none().pl(4).font_semibold().text_color(isOpen ? titleColor : mutedColor).child(`+${extra}`)))
            : div().min_w(0).truncate().font_family(mono).text_size(HAIRLINE_SHAPES.fontSize.small).text_color(valColor).child("Any"),
        )
        .when(unavailable, (el) =>
          el.child(div().min_w(0).truncate().text_size(HAIRLINE_SHAPES.fontSize.label).line_height("12px").font_medium().text_color(isOpen ? titleColor : errorColor).child("Not available")),
        )
        .when(!unavailable && Boolean(problem), (el) =>
          el.child(div().id(`role-tile-problem-${role.id}`).min_w(0).truncate().text_size(HAIRLINE_SHAPES.fontSize.label).line_height("12px").font_medium().text_color(isOpen ? titleColor : errorColor).child(problem)),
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
    const starColor = t?.ansi3 ?? t?.accent ?? titleColor;
    const starBtn = div()
      .id("role-favorites-star")
      .size(18)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(HAIRLINE_SHAPES.radius.control)
      .tooltip(starTip)
      .when(canStar, (el) =>
        el
          .when(isStarred, (b) => b.text_color(starColor).cursor_pointer().hover((s) => s.bg(tileHoverBg)))
          .when(!isStarred && !atFavoriteLimit, (b) => b.text_color(mutedColor).cursor_pointer().hover((s) => s.bg(tileHoverBg).text_color(titleColor)))
          .when(atFavoriteLimit, (b) => b.text_color(dimColor).opacity(0.55).cursor_not_allowed())
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            if (!sample && onStarClick) onStarClick(space, cx);
          }),
      )
      .when(!canStar, (el) => el.text_color(dimColor).opacity(0.75))
      .child(
        svg(isStarred ? "mods/spaces-status/star-filled.svg" : "mods/spaces-status/star.svg")
          .size(12)
          .flex_none(),
      );

    const titleRow = h_flex()
      .id("role-panel-title-hairline")
      .items_center()
      .justify_between()
      .gap(gap)
      .px(1)
      .when(Boolean(onTitleHeightChange), (el) => el.on_size_change((size, cx) => onTitleHeightChange(size, cx)))
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .gap(4)
          .child(div().flex_none().text_size(HAIRLINE_SHAPES.fontSize.body).font_semibold().text_color(titleColor).child("Role models"))
          .child(starBtn),
      )
      .child(div().min_w(0).truncate().font_family(mono).text_size(HAIRLINE_SHAPES.fontSize.small).text_color(dimColor).child(scopeText));

    const copyButton = (id, label, enabled, tip, onClick) =>
      div()
        .id(id)
        .flex_grow(1)
        .flex_shrink(0)
        .h(HAIRLINE_SHAPES.controlHeight)
        .px(7)
        .rounded(HAIRLINE_SHAPES.radius.control)
        .border_1()
        .flex()
        .items_center()
        .justify_center()
        .text_size(HAIRLINE_SHAPES.fontSize.small)
        .font_medium()
        .whitespace_nowrap()
        .tooltip(tip)
        .on_mouse_down("left", stop)
        .on_mouse_up("left", stop)
        .when(enabled, (b) =>
          b
            .bg(tileBg)
            .border_color(t?.input ?? tileBorder)
            .text_color(titleColor)
            .cursor_pointer()
            .hover((s) => s.bg(tileHoverBg))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              if (!sample && onClick) onClick(space, cx);
            }),
        )
        .when(!enabled, (b) =>
          b
            .bg(tileBg)
            .border_color(tileBorder)
            .text_color(dimColor)
            .opacity(0.45)
            .cursor_not_allowed(),
        )
        .child(label);

    const copyRow = h_flex()
      .id("role-set-copy-row")
      .w_full()
      .min_w(0)
      .flex_wrap()
      .gap(5)
      .child(copyButton("role-set-copy-all", "Copy All", canCopyAll, copyAllTip, onCopyAllClick))
      .child(copyButton("role-set-copy-subagents", "Copy Subagents", canCopySubagents, copySubagentsTip, onCopySubagentsClick));

    const innerContent = v_flex()
      .id("role-panel-content-hairline")
      .w_full()
      .flex_none()
      .p(pad)
      .when(scroll, (el) => el.pr(pad + 8))
      .gap(gap)
      .when(Boolean(onNaturalHeightChange), (el) => el.on_size_change((size, cx) => onNaturalHeightChange(size, cx)))
      .child(titleRow)
      .child(copyRow)
      .children(dropdowns({ tileBg, tileBorder, focus: openBorder, title: titleColor, muted: mutedColor, dim: dimColor }))
      .child(
        v_flex()
          .gap(5)
          .child(h_flex().gap(5).items_stretch().child(tile(ROLES[0])).child(tile(ROLES[1])))
          .child(h_flex().gap(5).items_stretch().child(tile(ROLES[2])).child(tile(ROLES[3]))),
      )
      .when(Boolean(tableFault), (el) =>
        el.child(div().id("role-table-fault").min_w(0).px(2).text_size(HAIRLINE_SHAPES.fontSize.small).text_color(errorColor).tooltip(tableFault).child(tableFault)),
      )
      .when(showLegend && families.length > 0, (el) =>
        el.child(
          h_flex()
            .id("role-legend-families")
            .items_center()
            .flex_wrap()
            .gap(8)
            .pt(6)
            .px(2)
            .border_t_1()
            .border_color(dividerColor)
            .children(families.map((f) => legendItem(f.family)))
            .when(showCopilotLegend, (row) => row.child(legendItem("Copilot")))
            .child(legendItem("Any")),
        ),
      )
      .when(showLegend && families.length === 0, (el) =>
        el.child(
          h_flex()
            .items_center()
            .justify_between()
            .when(scroll, (row) => row.flex_wrap())
            .gap(4)
            .pt(6)
            .px(2)
            .border_t_1()
            .border_color(dividerColor)
            .child(legendItem("Claude"))
            .child(legendItem("Codex"))
            .child(legendItem("Google"))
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
    const { entry, extra, unavailable, tip, marks, problem } = reviewerInfo(role);
    const provider = providerOfChoice(entry);
    const markText = marks.account ?? (marks.fixed ? "fixed" : null);
    const isOpen = openRole === role.id;
    const valColor = isOpen ? titleColor : unavailable ? errorColor : providerAccent(t, PALETTE, provider);
    const bg = isOpen ? (t?.selected ?? tileBg) : unavailable ? (alpha(errorColor, "1a") ?? tileBg) : tileBg;
    const border = isOpen ? focusBorder : unavailable ? errorColor : tileBorder;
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
            h_flex()
              .flex_none()
              .items_center()
              .gap(3)
              // The account of the row, or `fixed`: on the title line, so the value line keeps its room for the name.
              .when(Boolean(markText) && Boolean(entry?.model), (el) => el.child(div().id(`role-tile-mark-${role.id}`).flex_none().px(4).rounded_full().border_1().border_color(tileBorder).font_family(mono).text_size(9).text_color(mutedColor).child(markText)))
              .child(
                svg(isOpen ? "mods/spaces-status/chevron-up.svg" : "mods/workspace-chrome/chevron-down.svg")
                  .size(10)
                  .flex_none()
                  .text_color(isOpen ? focusBorder : mutedColor),
              ),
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
            .child(div().flex_initial().min_w(0).truncate().child(nameOf(entry)))
            .when(Boolean(entry.thinking), (el) => el.child(div().flex_none().child(` · ${levelOf(entry)}`)))
            .when(extra > 0, (el) => el.child(div().flex_none().pl(4).font_semibold().text_color(isOpen ? titleColor : mutedColor).child(`+${extra}`)))
          : div().min_w(0).truncate().font_family(mono).text_size(10).text_color(valColor).child("Any"),
      )
      .when(unavailable, (el) =>
        el.child(div().min_w(0).truncate().text_size(9.5).line_height("11px").font_medium().text_color(isOpen ? titleColor : errorColor).child("Not available")),
      )
      .when(!unavailable && Boolean(problem), (el) =>
        el.child(div().id(`role-tile-problem-${role.id}`).min_w(0).truncate().text_size(9.5).line_height("11px").font_medium().text_color(isOpen ? titleColor : errorColor).child(problem)),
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
  const dimColor = t?.dim ?? mutedColor;
  const starColor = t?.ansi3 ?? t?.accent ?? titleColor;
  const starHoverBg = t?.hover ?? tileBg;
  const starBtn = div()
    .id("role-favorites-star")
    .size(18)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded_full()
    .tooltip(starTip)
    .when(canStar, (el) =>
      el
        .when(isStarred, (b) => b.text_color(starColor).cursor_pointer().hover((s) => s.bg(starHoverBg)))
        .when(!isStarred && !atFavoriteLimit, (b) => b.text_color(mutedColor).cursor_pointer().hover((s) => s.bg(starHoverBg).text_color(titleColor)))
        .when(atFavoriteLimit, (b) => b.text_color(dimColor).opacity(0.55).cursor_not_allowed())
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          if (!sample && onStarClick) onStarClick(space, cx);
        }),
    )
    .when(!canStar, (el) => el.text_color(dimColor).opacity(0.75))
    .child(
      svg(isStarred ? "mods/spaces-status/star-filled.svg" : "mods/spaces-status/star.svg")
        .size(12)
        .flex_none(),
    );

  const titleRow = h_flex()
    .id("role-panel-title-pill")
    .items_center()
    .justify_between()
    .gap(gap)
    .px(2)
    .when(Boolean(onTitleHeightChange), (el) => el.on_size_change((size, cx) => onTitleHeightChange(size, cx)))
    .child(
      h_flex()
        .flex_none()
        .items_center()
        .gap(4)
        .child(div().flex_none().text_size(11).font_semibold().text_color(titleColor).child("Role models"))
        .child(starBtn),
    )
    .child(
      h_flex()
        .min_w(0)
        .items_center()
        .gap(5)
        .child(div().size(6).flex_none().rounded_full().bg(scopeDot))
        .child(div().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(scopeColor).child(scopeText)),
    );

  const copyButton = (id, label, enabled, tip, onClick) =>
    div()
      .id(id)
      .flex_grow(1)
      .flex_shrink(0)
      .h(22)
      .px(8)
      .rounded_full()
      .border_1()
      .flex()
      .items_center()
      .justify_center()
      .text_size(10.5)
      .font_semibold()
      .whitespace_nowrap()
      .tooltip(tip)
      .on_mouse_down("left", stop)
      .on_mouse_up("left", stop)
      .when(enabled, (b) =>
        b
          .bg(t?.raised ?? tileBg)
          .border_color(tileBorder)
          .text_color(titleColor)
          .cursor_pointer()
          .hover((s) => s.bg(t?.hover ?? tileBg).border_color(focusBorder))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            if (!sample && onClick) onClick(space, cx);
          }),
      )
      .when(!enabled, (b) =>
        b
          .bg(tileBg)
          .border_color(dividerColor)
          .text_color(dimColor)
          .opacity(0.45)
          .cursor_not_allowed(),
      )
      .child(label);

  const copyRow = h_flex()
    .id("role-set-copy-row")
    .w_full()
    .min_w(0)
    .flex_wrap()
    .gap(5)
    .child(copyButton("role-set-copy-all", "Copy All", canCopyAll, copyAllTip, onCopyAllClick))
    .child(copyButton("role-set-copy-subagents", "Copy Subagents", canCopySubagents, copySubagentsTip, onCopySubagentsClick));

  const innerContent = v_flex()
    .id("role-panel-content-pill")
    .w_full()
    .flex_none()
    .p(pad)
    .when(scroll, (el) => el.pr(pad + 8))
    .gap(gap)
    .when(Boolean(onNaturalHeightChange), (el) => el.on_size_change((size, cx) => onNaturalHeightChange(size, cx)))
    .child(titleRow)
    .child(copyRow)
    .children(dropdowns({ tileBg, tileBorder, focus: focusBorder, title: titleColor, muted: mutedColor, dim: dimColor }))
    .child(
      v_flex()
        .gap(5)
        .child(h_flex().gap(5).child(tile(ROLES[0])).child(tile(ROLES[1])))
        .child(h_flex().gap(5).child(tile(ROLES[2])).child(tile(ROLES[3]))),
    )
    .when(Boolean(tableFault), (el) =>
      el.child(div().id("role-table-fault").min_w(0).px(2).text_size(10.5).text_color(errorColor).tooltip(tableFault).child(tableFault)),
    )
    .when(showLegend && families.length > 0, (el) =>
      el.child(
        h_flex()
          .id("role-legend-families")
          .items_center()
          .flex_wrap()
          .gap(8)
          .pt(4)
          .px(2)
          .border_t_1()
          .border_color(dividerColor)
          .children(families.map((f) => legendItem(f.family, f.provider)))
          .when(showCopilotLegend, (row) => row.child(legendItem("Copilot", "copilot")))
          .child(legendItem("Any", "any")),
      ),
    )
    .when(showLegend && families.length === 0, (el) =>
      el.child(
        h_flex()
          .items_center()
          .justify_between()
          .when(scroll, (row) => row.flex_wrap())
          .gap(4)
          .pt(4)
          .px(2)
          .border_t_1()
          .border_color(dividerColor)
          .child(legendItem("Claude", "claude"))
          .child(legendItem("Codex", "codex"))
          .child(legendItem("Google", "google"))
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

export function renderRoleSetPopoverBody(args) {
  if (args.role?.id === "reviewer" && typeof args.api?.toggleReviewer === "function") return renderReviewerPopoverBody(args);
  return renderSingleRolePopoverBody(args);
}

function renderSingleRolePopoverBody({ t = null, mono = "JetBrains Mono", spaceId, spaceMachine, role, roles, machineModels, sample, roleSet, shared, setShared, api }) {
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
    thinkingChoicesFor,
    levelText,
    levelNote,
    roleModelList,
    choiceListModel,
    choiceProvider,
  } = api;
  const entry = roles[role.id] ?? null;
  const selectedModel = entry?.model ?? "Any";
  const selectedUnavailable = isModelUnavailable(selectedModel, machineModels);
  const provider = providerOf(selectedModel);
  const errorColor = t?.ansi1 ?? PALETTE.errorText;
  const selectedValColor = selectedUnavailable
    ? errorColor
    : providerAccent(t, PALETTE, typeof choiceProvider === "function" ? choiceProvider(entry, machineModels) : provider);
  // The list: the rows of the model table by family (or the fixed models), the saved choice that it does not hold,
  // then Copilot. A saved old label is selected as the row that it follows.
  const list = roleModelList(role, entry ? [entry] : [], machineModels, { machine: spaceMachine ?? null });
  const listModel = typeof choiceListModel === "function" ? choiceListModel(entry, machineModels) : selectedModel;
  // A click acts on what its row showed at render: a click on the selected row changes nothing, also when a newer
  // models answer maps the saved old label to another row.
  // A level click and the `Any` pick edit the saved choice that the popover drew: when the saved choice changed
  // since the draw (another window), the click does nothing.
  const isDrawnChoice = (current) => (current?.model ?? null) === (entry?.model ?? null) && (current?.thinking ?? null) === (entry?.thinking ?? null);
  const pick = (model, shownSelected = false) => (_e, cx) => {
    if (sample) return;
    if (shownSelected) {
      cx.notify();
      return;
    }
    const latestModels = roleSet.modelsForMachine(spaceMachine);
    const current = readSpaceRoles(shared, spaceId, latestModels);
    const next = model === "Any" && !isDrawnChoice(current[role.id]) ? current : setRoleModel(current, role.id, model, latestModels);
    // A click that changes nothing (the selected row, a row that the newer answer does not offer) writes nothing.
    if (JSON.stringify(next) !== JSON.stringify(current)) writeSpaceRoles(setShared, spaceId, next, latestModels);
    cx.notify();
  };
  const pickLevel = (level) => (_e, cx) => {
    if (sample) return;
    const latestModels = roleSet.modelsForMachine(spaceMachine);
    const current = readSpaceRoles(shared, spaceId, latestModels);
    const next = isDrawnChoice(current[role.id]) ? setRoleThinking(current, role.id, level, latestModels) : current;
    // A level that the newest list does not offer, or a choice that changed since the draw, writes nothing.
    if (JSON.stringify(next) !== JSON.stringify(current)) writeSpaceRoles(setShared, spaceId, next, latestModels);
    cx.notify();
  };
  const selectedThinking = entry?.thinking ?? "Any";
  // No model: only Any. The levels offered (`thinkingChoicesFor`: low to xhigh, Claude also max), then a saved
  // level outside them, marked. A table label has no provider color, so the check is on the model itself.
  const noModel = selectedModel === "Any";
  const thinkingLevels = noModel
    ? ["Any"]
    : selectedUnavailable
      ? [selectedThinking]
      : (typeof thinkingChoicesFor === "function" ? thinkingChoicesFor(entry, machineModels) : thinkingLevelsFor(selectedModel, machineModels));
  const levelLabel = (level) => (typeof levelText === "function" ? levelText(selectedModel, level, machineModels) : level);
  const levelTip = (level) => (typeof levelNote === "function" ? levelNote({ model: selectedModel, thinking: level }, machineModels) : null);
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
    const itemRow = (item, i) => {
      if (item.type === "heading") {
        return h_flex()
          .id(`role-heading-${role.id}-${item.family}`)
          .flex_none()
          .mt(3)
          .pt(3)
          .px(8)
          .pb(1)
          .border_t_1()
          .border_color(popDivider)
          .items_center()
          .justify_between()
          .child(div().text_size(HAIRLINE_SHAPES.fontSize.label).font_semibold().text_color(dimColor).child(item.family.toUpperCase()));
      }
      const saved = item.type === "saved";
      const selected = saved || item.model === listModel;
      const disabled = !saved && item.pickable === false;
      const dot = item.error ? errorColor : providerAccent(t, PALETTE, item.provider);
      const right = item.mark ?? (item.problem ? `! ${item.meta ?? ""}`.trim() : item.meta ?? null);
      const rightColor = item.error || item.problem ? errorColor : dimColor;
      return h_flex()
        .id(`role-model-${role.id}-${i}`)
        .h(HAIRLINE_SHAPES.rowHeight)
        .flex_none()
        .px(8)
        .gap(HAIRLINE_SHAPES.gap)
        .items_center()
        .rounded(item.error ? HAIRLINE_SHAPES.radius.card : HAIRLINE_SHAPES.radius.panel)
        .text_size(HAIRLINE_SHAPES.fontSize.body)
        .when(Boolean(item.tip), (el) => el.tooltip(item.tip))
        .when(item.error, (el) => el.bg(alpha(errorColor, "14") ?? PALETTE.unavailable.bg).border_1().border_color(alpha(errorColor, "66") ?? errorColor).text_color(errorColor).font_medium())
        .when(!item.error && selected, (el) => el.bg(popSelected).text_color(fgColor).font_semibold())
        .when(disabled, (el) => el.opacity(0.5).text_color(mutedColor).cursor_not_allowed())
        .when(!item.error && !selected && !disabled, (el) => el.cursor_pointer().text_color(fgColor).hover((s) => s.bg(popHover)))
        .when(!saved && !disabled, (el) => el.on_click(pick(item.model, selected)))
        .child(div().size(HAIRLINE_SHAPES.dot).flex_none().rounded(HAIRLINE_SHAPES.radius.dot).bg(dot))
        .child(div().flex_1().min_w(0).truncate().child(item.name))
        .when(Boolean(right), (el) => el.child(div().flex_none().max_w(96).truncate().font_family(mono).text_size(HAIRLINE_SHAPES.fontSize.label).font_normal().text_color(rightColor).child(right)))
        .when(selected && !item.error, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(11).flex_none().text_color(fgColor)));
    };

    const modelItems = list.items.map(itemRow);
    const headingCount = list.items.filter((item) => item.type === "heading").length;
    const naturalHeight = (list.items.length - headingCount) * (HAIRLINE_SHAPES.rowHeight + 1) + headingCount * 24;
    const needsScroll = naturalHeight > MODEL_LIST_MAX_HEIGHT;
    const noticeLine = (notice) =>
      div()
        .id(`role-table-notice-${role.id}`)
        .px(8)
        .pb(3)
        .text_size(HAIRLINE_SHAPES.fontSize.small)
        .text_color(notice.error ? errorColor : dimColor)
        .tooltip(notice.text)
        .child(notice.text);

    const thinkingRow = (level, i) => {
      const selected = level === selectedThinking;
      const disabled = noModel || selectedUnavailable;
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
        .when(!disabled, (el) => el.on_click(pickLevel(level)))
        .when(Boolean(levelTip(level)), (el) => el.tooltip(levelTip(level)))
        .child(div().flex_1().min_w(0).truncate().child(levelLabel(level)))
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
          .child(div().min_w(0).truncate().font_family(mono).text_size(HAIRLINE_SHAPES.fontSize.small).text_color(selectedUnavailable ? errorColor : mutedColor).child(formatRoleValue(entry, machineModels))),
      )
      .child(
        v_flex()
          .pt(4)
          .child(div().px(8).pb(2).text_size(HAIRLINE_SHAPES.fontSize.label).font_semibold().text_color(dimColor).child("MODEL"))
          .when(Boolean(list.accounts), (el) => el.child(div().id(`role-table-accounts-${role.id}`).px(8).pb(3).font_family(mono).text_size(HAIRLINE_SHAPES.fontSize.small).text_color(mutedColor).child(list.accounts)))
          .when(Boolean(list.notice), (el) => el.child(noticeLine(list.notice)))
          .when(!list.loading, (el) => el.child(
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
          ))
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

  const itemRow = (item, i) => {
    if (item.type === "heading") {
      return h_flex()
        .id(`role-heading-${role.id}-${item.family}`)
        .flex_none()
        .mt(3)
        .pt(3)
        .px(6)
        .pb(1)
        .border_t_1()
        .border_color(popDivider)
        .items_center()
        .justify_between()
        .child(div().text_size(10.5).font_semibold().text_color(mutedColor).child(item.family === "copilot" ? "Copilot" : item.family));
    }
    const saved = item.type === "saved";
    const selected = saved || item.model === listModel;
    const disabled = !saved && item.pickable === false;
    const dot = item.error ? errorColor : providerAccent(t, PALETTE, item.provider);
    const right = item.mark ?? (item.problem ? `! ${item.meta ?? ""}`.trim() : item.meta ?? null);
    const rightColor = item.error || item.problem ? errorColor : mutedColor;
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
      .when(Boolean(item.tip), (el) => el.tooltip(item.tip))
      .when(item.error, (el) => el.bg(alpha(errorColor, "1f") ?? PALETTE.unavailable.bg).border_color(errorColor).text_color(errorColor).font_medium())
      .when(!item.error && selected, (el) => el.bg(popSelected).border_color(popAccent).text_color(fgColor).font_semibold())
      .when(disabled, (el) => el.opacity(0.5).border_color(popBg).text_color(mutedColor).cursor_not_allowed())
      .when(!item.error && !selected && !disabled, (el) => el.cursor_pointer().border_color(popBg).text_color(fgColor).hover((s) => s.bg(popHover)))
      .when(!saved && !disabled, (el) => el.on_click(pick(item.model, selected)))
      .child(div().size(6).flex_none().rounded_full().bg(dot))
      .child(div().flex_1().min_w(0).truncate().child(item.name))
      .when(Boolean(right), (el) => el.child(div().flex_none().max_w(96).truncate().font_family(mono).text_size(10).font_normal().text_color(rightColor).child(right)))
      .when(selected && !item.error, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(11).flex_none().text_color(popAccent)));
  };

  const modelItems = list.items.map(itemRow);
  const headingCount = list.items.filter((item) => item.type === "heading").length;
  const naturalHeight = (list.items.length - headingCount) * 23 + headingCount * 24;
  const needsScroll = naturalHeight > MODEL_LIST_MAX_HEIGHT;

  const thinkingRow = (level, i) => {
    const selected = level === selectedThinking;
    const disabled = noModel || selectedUnavailable;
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
      .when(!disabled, (el) => el.on_click(pickLevel(level)))
      .when(Boolean(levelTip(level)), (el) => el.tooltip(levelTip(level)))
      .child(div().flex_1().min_w(0).truncate().child(levelLabel(level)))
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
        .child(div().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(selectedValColor).child(formatRoleValue(entry, machineModels))),
    )
    .child(
      v_flex()
        .pt(3)
        .child(div().px(6).pb(2).text_size(10.5).font_semibold().text_color(mutedColor).child("Model"))
        .when(Boolean(list.accounts), (el) => el.child(div().id(`role-table-accounts-${role.id}`).px(6).pb(3).font_family(mono).text_size(10.5).text_color(mutedColor).child(list.accounts)))
        .when(Boolean(list.notice), (el) =>
          el.child(div().id(`role-table-notice-${role.id}`).px(6).pb(3).text_size(10.5).text_color(list.notice.error ? errorColor : dimColor).tooltip(list.notice.text).child(list.notice.text)),
        )
        .when(!list.loading, (el) => el.child(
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
        ))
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

/**
 * The Reviewer popover: a multiselect of up to `MAX_REVIEWERS` models. The order of selection is the slot
 * order: slot 1 is the main reviewer for every review, and with two or more choices all of them are the
 * council members. Each choice has its own thinking level. "Any" clears every choice that the popover drew.
 */
function renderReviewerPopoverBody({ t = null, mono = "JetBrains Mono", spaceId, spaceMachine, role, roles, machineModels, sample, roleSet, shared, setShared, api }) {
  const {
    PALETTE,
    providerOf,
    thinkingLevelsFor,
    readSpaceRoles,
    writeSpaceRoles,
    setRoleThinking,
    toggleReviewer,
    formatReviewerValue,
    displayModelName,
    copilotModelsOf,
    isModelUnavailable,
    REVIEWER_SLOTS,
    MAX_REVIEWERS,
    choiceName,
    thinkingChoicesFor,
    levelText,
    levelNote,
    roleModelList,
    choiceProvider,
    reviewerRowOwners,
  } = api;
  const nameOf = (e) => (typeof choiceName === "function" ? choiceName(e, machineModels) : displayModelName(e.model));
  const hair = isHairline();
  const S = hair
    ? {
      rowH: HAIRLINE_SHAPES.rowHeight, body: HAIRLINE_SHAPES.fontSize.body, small: HAIRLINE_SHAPES.fontSize.small,
      label: HAIRLINE_SHAPES.fontSize.label, dot: HAIRLINE_SHAPES.dot, px: 8, gap: 1, pad: 5,
      radius: HAIRLINE_SHAPES.radius.card, model: "MODEL", thinking: "THINKING", copilot: "COPILOT",
    }
    : { rowH: 22, body: 11.5, small: 10.5, label: 10, dot: 6, px: 6, gap: 2, pad: 6, radius: 10, model: "Model", thinking: "Thinking", copilot: "Copilot" };

  const choices = REVIEWER_SLOTS.map((key) => roles[key]).filter(Boolean);
  // The slot of each listed model: each choice at its own line, and a saved old label at the row that it follows
  // when no other choice holds that row (then it has a line of its own). A click removes that choice.
  const slotOf = typeof reviewerRowOwners === "function" ? reviewerRowOwners(choices, machineModels) : new Map(choices.map((c, i) => [c.model, i]));
  const full = choices.length >= MAX_REVIEWERS;
  const errorColor = t?.ansi1 ?? PALETTE.errorText;
  const anyUnavailable = choices.some((c) => isModelUnavailable(c.model, machineModels));
  const firstProvider = typeof choiceProvider === "function" ? choiceProvider(choices[0], machineModels) : providerOf(choices[0]?.model);
  const headerValColor = anyUnavailable ? errorColor : providerAccent(t, PALETTE, firstProvider);
  const list = roleModelList(role, choices, machineModels, { machine: spaceMachine ?? null });
  const showModelsError = machineModels?.status === "error";

  const popBg = t?.popover ?? PALETTE.popoverBg;
  const popBorder = hair ? (t?.border ?? PALETTE.popoverDivider) : (t?.input ?? PALETTE.popoverBorder);
  const popDivider = t?.border ?? PALETTE.popoverDivider;
  const popSelected = t?.selected ?? PALETTE.popoverSelected;
  const popHover = t?.hover ?? PALETTE.popoverHover;
  const popAccent = t?.accent ?? PALETTE.popoverCheck;
  const fgColor = t?.foreground ?? PALETTE.popoverSelectedText;
  const mutedColor = t?.muted ?? PALETTE.legendText;
  const dimColor = t?.dim ?? PALETTE.panelScope;
  const sectionColor = hair ? dimColor : mutedColor;

  // `Any` clears the Reviewer list that the popover drew: when another window changed that list since the draw (a
  // choice added, removed, moved or given another level), the click does nothing.
  const listKey = (list) => JSON.stringify(list.map((c) => [c.model, c.thinking ?? null]));
  const drawnList = listKey(choices);
  const isDrawnList = (cur) => listKey(REVIEWER_SLOTS.map((key) => cur[key]).filter(Boolean)) === drawnList;

  const write = (change, cx) => {
    if (sample) return;
    const latestModels = roleSet.modelsForMachine(spaceMachine);
    const current = readSpaceRoles(shared, spaceId, latestModels);
    const next = change(current, latestModels);
    // A click that changes nothing (four chosen, a row that the newer answer does not offer) writes nothing.
    if (JSON.stringify(next) !== JSON.stringify(current)) writeSpaceRoles(setShared, spaceId, next, latestModels);
    cx.notify();
  };

  const slotBadge = (i) =>
    div()
      .flex_none()
      .font_family(mono)
      .text_size(S.label)
      .font_semibold()
      .text_color(popAccent)
      .child(i === 0 ? "1 main" : String(i + 1));

  const itemRow = (item, i) => {
    if (item.type === "heading") {
      const text = hair ? item.family.toUpperCase() : (item.family === "copilot" ? S.copilot : item.family);
      return h_flex()
        .id(`role-heading-${role.id}-${item.family}`)
        .flex_none()
        .mt(3)
        .pt(3)
        .px(S.px)
        .pb(1)
        .border_t_1()
        .border_color(popDivider)
        .child(div().text_size(hair ? S.label : S.small).font_semibold().text_color(sectionColor).child(text));
    }
    const isAny = item.model === "Any";
    const saved = item.type === "saved";
    const slot = isAny ? -1 : (slotOf.get(item.model) ?? -1);
    const selected = isAny ? choices.length === 0 : slot !== -1;
    // The click acts on what this line shows at render: the removal of the saved model that holds it, or an add.
    const bound = isAny ? {} : { owner: slot !== -1 ? choices[slot].model : null };
    // A full list or a row that cannot be picked blocks an add; a selected row stays a removal target.
    const disabled = !saved && !selected && ((!isAny && full) || item.pickable === false);
    const dot = item.error ? errorColor : providerAccent(t, PALETTE, item.provider);
    const right = item.mark ?? (item.problem ? `! ${item.meta ?? ""}`.trim() : item.meta ?? null);
    const rightColor = item.error || item.problem ? errorColor : (hair ? dimColor : mutedColor);
    const tip = disabled && item.pickable !== false ? `Up to ${MAX_REVIEWERS} reviewers` : (saved && item.error ? `${item.tip} (click to remove)` : item.tip);
    return h_flex()
      .id(`role-model-${role.id}-${i}`)
      .h(S.rowH)
      .flex_none()
      .px(8)
      .gap(hair ? HAIRLINE_SHAPES.gap : 7)
      .items_center()
      .text_size(S.body)
      .when(hair, (el) => el.rounded(item.error ? HAIRLINE_SHAPES.radius.card : HAIRLINE_SHAPES.radius.panel))
      .when(!hair, (el) => el.rounded_full().border_1())
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .when(item.error, (el) => el.bg(alpha(errorColor, hair ? "14" : "1f") ?? PALETTE.unavailable.bg).when(hair, (b) => b.border_1()).border_color(hair ? (alpha(errorColor, "66") ?? errorColor) : errorColor).text_color(errorColor).font_medium().cursor_pointer())
      .when(disabled, (el) => el.opacity(0.5).text_color(mutedColor).when(!hair, (b) => b.border_color(popBg)))
      .when(!item.error && selected, (el) => el.bg(popSelected).text_color(fgColor).font_semibold().when(!hair, (b) => b.border_color(popAccent)))
      .when(!item.error && selected && !disabled, (el) => el.cursor_pointer())
      .when(!item.error && !selected && !disabled, (el) => el.cursor_pointer().text_color(fgColor).when(!hair, (b) => b.border_color(popBg)).hover((st) => st.bg(popHover)))
      .when(!disabled, (el) => el.on_click((_e, cx) => write((cur, mm) => (isAny && !isDrawnList(cur) ? cur : toggleReviewer(cur, item.model, mm, bound)), cx)))
      .child(div().size(S.dot).flex_none().when(hair, (d) => d.rounded(HAIRLINE_SHAPES.radius.dot)).when(!hair, (d) => d.rounded_full()).bg(dot))
      .child(div().flex_1().min_w(0).truncate().child(item.name))
      .when(Boolean(right), (el) => el.child(div().flex_none().max_w(96).truncate().font_family(mono).text_size(S.label).font_normal().text_color(rightColor).child(right)))
      .when(selected && !isAny, (el) => el.child(slotBadge(slot)))
      .when(selected && isAny, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(11).flex_none().text_color(hair ? fgColor : popAccent)));
  };

  const modelItems = list.items.map(itemRow);
  const headingCount = list.items.filter((item) => item.type === "heading").length;
  const needsScroll = (list.items.length - headingCount) * (S.rowH + 1) + headingCount * 24 > MODEL_LIST_MAX_HEIGHT;

  // One group per choice: its slot, its model, and the thinking levels as chips.
  const thinkingGroup = (choice, i) => {
    const provider = providerOf(choice.model);
    const unavailable = isModelUnavailable(choice.model, machineModels);
    const selectedThinking = choice.thinking ?? "Any";
    const levels = unavailable
      ? [selectedThinking]
      : (typeof thinkingChoicesFor === "function" ? thinkingChoicesFor(choice, machineModels) : thinkingLevelsFor(choice.model, machineModels));
    const chipTip = (level) => (typeof levelNote === "function" ? levelNote({ model: choice.model, thinking: level }, machineModels) : null);
    const chip = (level, j) => {
      const selected = level === selectedThinking;
      return div()
        .id(`role-thinking-${role.id}-${i}-${j}`)
        .flex_none()
        .px(6)
        .py(1)
        .text_size(S.small)
        .when(hair, (el) => el.rounded(HAIRLINE_SHAPES.radius.control))
        .when(!hair, (el) => el.rounded_full().border_1())
        .when(unavailable, (el) => el.opacity(0.65))
        .when(selected, (el) => el.bg(popSelected).text_color(fgColor).font_semibold().when(!hair, (b) => b.border_color(popAccent)))
        .when(!selected, (el) => el.text_color(unavailable ? mutedColor : fgColor).when(!hair, (b) => b.border_color(popDivider)))
        .when(!selected && !unavailable, (el) => el.cursor_pointer().hover((st) => st.bg(popHover)))
        .when(!unavailable, (el) =>
          el.on_click((_e, cx) =>
            write((cur, mm) => {
              // Find the slot by its model: another window can have moved it since this render.
              const at = REVIEWER_SLOTS.findIndex((key) => cur[key]?.model === choice.model);
              return at === -1 ? cur : setRoleThinking(cur, REVIEWER_SLOTS[at], level, mm);
            }, cx),
          ),
        )
        .when(Boolean(chipTip(level)), (el) => el.tooltip(chipTip(level)))
        .child(typeof levelText === "function" ? levelText(choice.model, level, machineModels) : level);
    };
    return v_flex()
      .id(`role-thinking-group-${role.id}-${i}`)
      .flex_none()
      .gap(2)
      .px(S.px)
      .pb(3)
      .child(
        h_flex()
          .min_w(0)
          .gap(6)
          .items_center()
          .child(slotBadge(i))
          .child(div().min_w(0).truncate().font_family(mono).text_size(S.small).text_color(unavailable ? errorColor : mutedColor).child(nameOf(choice)))
          .when(provider !== "any", (el) => el.child(div().flex_none().font_family(mono).text_size(S.label).text_color(dimColor).child(provider))),
      )
      .child(h_flex().flex_wrap().gap(3).children(levels.map(chip)));
  };
  const thinkingItems = choices.length
    ? choices.map(thinkingGroup)
    : [div().px(S.px).text_size(S.small).text_color(dimColor).child("Choose a model first")];
  const thinkingNeedsScroll = choices.length > 2;

  const hint = choices.length > 2
    ? `Slot 1 reviews; all ${choices.length} are the council members`
    : choices.length === 2
      ? "Slot 1 reviews; both are council members; a council needs 3"
      : `Pick up to ${MAX_REVIEWERS}, in slot order; slot 1 reviews`;

  return v_flex()
    .id(`role-popover-${role.id}`)
    .w_full()
    .p(S.pad)
    .rounded(S.radius)
    .bg(popBg)
    .border_1()
    .border_color(popBorder)
    .shadow_lg()
    .child(
      v_flex()
        .flex_none()
        .gap(2)
        .px(S.px)
        .pb(hair ? 5 : 4)
        .border_b_1()
        .border_color(popDivider)
        .child(
          h_flex()
            .items_center()
            .justify_between()
            .gap(hair ? HAIRLINE_SHAPES.gap : 6)
            .child(div().flex_none().text_size(S.body).font_semibold().text_color(fgColor).child(role.label))
            .child(div().min_w(0).truncate().font_family(mono).text_size(S.small).text_color(hair && !anyUnavailable ? mutedColor : headerValColor).child(formatReviewerValue(roles, machineModels))),
        )
        .child(div().min_w(0).truncate().text_size(S.label).text_color(dimColor).child(hint)),
    )
    .child(
      v_flex()
        .pt(hair ? 4 : 3)
        .child(div().px(S.px).pb(2).text_size(hair ? S.label : S.small).font_semibold().text_color(sectionColor).child(S.model))
        .when(Boolean(list.accounts), (el) => el.child(div().id(`role-table-accounts-${role.id}`).px(S.px).pb(3).font_family(mono).text_size(S.small).text_color(mutedColor).child(list.accounts)))
        .when(Boolean(list.notice), (el) =>
          el.child(div().id(`role-table-notice-${role.id}`).px(S.px).pb(3).text_size(S.small).text_color(list.notice.error ? errorColor : dimColor).tooltip(list.notice.text).child(list.notice.text)),
        )
        .when(!list.loading, (el) => el.child(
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
                  .gap(S.gap)
                  .children(modelItems),
              )
            : v_flex().gap(S.gap).children(modelItems),
        ))
        .when(showModelsError, (el) =>
          el.child(
            div()
              .id(`role-copilot-error-${role.id}`)
              .px(S.px)
              .pt(4)
              .text_size(S.small)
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
        .child(div().px(S.px).pb(2).text_size(hair ? S.label : S.small).font_semibold().text_color(sectionColor).child(S.thinking))
        .child(
          thinkingNeedsScroll
            ? v_flex()
              .w_full()
              .h(REVIEWER_THINKING_MAX_HEIGHT)
              .min_h(0)
              .child(
                v_flex()
                  .id(`role-thinking-scroll-${role.id}`)
                  .flex_1()
                  .min_h(0)
                  .pr(8)
                  .overflow_y_scrollbar()
                  .mode("always")
                  .gap(2)
                  .children(thinkingItems),
              )
            : v_flex().gap(2).children(thinkingItems),
        ),
    );
}

export function renderAccountPopoverBody({ t, spaceMachine, machineModels, family, onPick, api }) {
  const choice = accountFamilies(machineModels).find((c) => c.family === family);
  if (!choice) return div().id("role-account-empty");
  const { PALETTE } = api;
  const fg = t?.foreground ?? PALETTE.popoverSelectedText;
  const border = t?.border ?? PALETTE.popoverDivider;
  const scope = accountScope(spaceMachine);
  return v_flex().id("role-account-popover").w_full().p(5)
    .rounded(isHairline() ? HAIRLINE_SHAPES.radius.card : 10)
    .bg(t?.popover ?? PALETTE.popoverBg).border_1().border_color(border).shadow_lg()
    .children(choice.accounts.map((account) => {
      const selected = account === choice.active;
      return h_flex().id(`role-account-${account}`).h(accountRowHeight()).flex_none().px(8).items_center()
        .rounded(isHairline() ? HAIRLINE_SHAPES.radius.panel : 6).text_size(12).text_color(fg)
        .when(selected, (el) => el.bg(t?.selected ?? PALETTE.popoverSelected).font_semibold())
        .when(!selected, (el) => el.hover((s) => s.bg(t?.hover ?? PALETTE.popoverHover)))
        .cursor_pointer().on_click(() => onPick(account))
        .child(div().flex_1().min_w(0).truncate().child(`${accountName(family)} ${account}`))
        .when(selected, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(11).flex_none().text_color(fg)));
    }))
    .child(h_flex().h(24).flex_none().items_center().px(8).border_t_1().border_color(border)
      .child(div().min_w(0).truncate().text_color(t?.muted ?? PALETTE.legendText).text_size(11).tooltip(scope).child(scope)));
}

export function renderFavoritesPopoverBody({
  t = null,
  mono = "JetBrains Mono",
  spaceId,
  spaceMachine,
  roles,
  machineModels,
  sample,
  roleSet,
  shared,
  setShared,
  onSelectClose = null,
  api,
}) {
  const { PALETTE } = api;
  const favorites = sample ? [] : readFavorites(shared);
  const currentKey = roleSetKey(roles);

  const popBg = t?.popover ?? PALETTE.popoverBg;
  const popBorder = t?.input ?? PALETTE.popoverBorder;
  const popDivider = t?.border ?? PALETTE.popoverDivider;
  const popSelected = t?.selected ?? PALETTE.popoverSelected;
  const popHover = t?.hover ?? PALETTE.popoverHover;
  const popAccent = t?.accent ?? PALETTE.popoverCheck;
  const fgColor = t?.foreground ?? PALETTE.popoverSelectedText;
  const mutedColor = t?.muted ?? PALETTE.legendText;
  const dimColor = t?.dim ?? PALETTE.panelScope;
  const errorColor = t?.ansi1 ?? PALETTE.errorText;
  const removeHoverBg = t?.raised ?? popHover;

  const stop = (_e, cx) => cx.stop_propagation();

  if (isHairline()) {
    const rowEl = (fav, i) => {
      const selected = fav.key === currentKey;
      const summary = formatFavoriteSummary(fav.roles);
      const tip = formatFavoriteTooltip(fav.roles, machineModels);
      const unavailable = favoriteUnavailableModels(fav.roles, machineModels).length > 0;
      return h_flex()
        .id(`role-favorite-row-${i}`)
        .h(HAIRLINE_SHAPES.rowHeight)
        .flex_none()
        .pl(8)
        .pr(4)
        .gap(4)
        .items_center()
        .rounded(HAIRLINE_SHAPES.radius.panel)
        .text_size(HAIRLINE_SHAPES.fontSize.small)
        .when(selected, (el) => el.bg(popSelected).text_color(fgColor).font_semibold())
        .when(!selected, (el) => el.text_color(fgColor).hover((s) => s.bg(popHover)))
        .child(
          h_flex()
            .id(`role-favorite-item-${i}`)
            .flex_1()
            .min_w(0)
            .h_full()
            .items_center()
            .gap(6)
            .cursor_pointer()
            .tooltip(tip)
            .on_click((_e, cx) => {
              if (sample) return;
              const latestModels = roleSet?.modelsForMachine?.(spaceMachine) ?? null;
              if (applyFavoriteToSpace(setShared, spaceId, fav, latestModels)) {
                onSelectClose?.();
                cx.notify();
              }
            })
            .child(div().flex_1().min_w(0).truncate().child(summary))
            .when(unavailable, (el) =>
              el.child(div().flex_none().text_size(HAIRLINE_SHAPES.fontSize.label).text_color(errorColor).child("not available")),
            )
            .when(selected, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(11).flex_none().text_color(fgColor))),
        )
        .child(
          div()
            .id(`role-favorite-remove-${i}`)
            .size(18)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(HAIRLINE_SHAPES.radius.control)
            .text_color(dimColor)
            .cursor_pointer()
            .hover((s) => s.bg(removeHoverBg).text_color(errorColor))
            .tooltip("Remove favorite")
            .on_mouse_down("left", stop)
            .on_mouse_up("left", stop)
            .on_click((_e, cx) => {
              cx.stop_propagation();
              if (sample) return;
              removeFavoriteByKey(shared, setShared, fav.key);
              cx.notify();
            })
            .child(svg("mods/workspace-chrome/x.svg").size(10).flex_none()),
        );
    };

    const naturalHeight = favorites.length * (HAIRLINE_SHAPES.rowHeight + 1);
    const needsScroll = naturalHeight > FAVORITES_LIST_MAX_HEIGHT;
    const rows = favorites.map(rowEl);

    return v_flex()
      .id("role-favorites-popover")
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
          .child(div().flex_none().text_size(HAIRLINE_SHAPES.fontSize.body).font_semibold().text_color(fgColor).child("Favorites"))
          .when(favorites.length > 0, (el) =>
            el.child(div().flex_none().font_family(mono).text_size(HAIRLINE_SHAPES.fontSize.small).text_color(dimColor).child(`${favorites.length}/${MAX_FAVORITES}`)),
          ),
      )
      .child(
        v_flex()
          .pt(4)
          .when(favorites.length === 0, (el) =>
            el.child(
              div()
                .id("role-favorites-empty")
                .px(8)
                .py(6)
                .text_size(HAIRLINE_SHAPES.fontSize.small)
                .text_color(dimColor)
                .child("No favorites saved"),
            ),
          )
          .when(favorites.length > 0, (el) =>
            el.child(
              needsScroll
                ? v_flex()
                  .w_full()
                  .h(FAVORITES_LIST_MAX_HEIGHT)
                  .min_h(0)
                  .child(
                    v_flex()
                      .id("role-favorites-scroll")
                      .flex_1()
                      .min_h(0)
                      .pr(8)
                      .overflow_y_scrollbar()
                      .mode("always")
                      .gap(1)
                      .children(rows),
                  )
                : v_flex().gap(1).children(rows),
            ),
          ),
      );
  }

  const rowEl = (fav, i) => {
    const selected = fav.key === currentKey;
    const summary = formatFavoriteSummary(fav.roles);
    const tip = formatFavoriteTooltip(fav.roles, machineModels);
    const unavailable = favoriteUnavailableModels(fav.roles, machineModels).length > 0;
    return h_flex()
      .id(`role-favorite-row-${i}`)
      .h(24)
      .flex_none()
      .pl(9)
      .pr(4)
      .gap(4)
      .items_center()
      .rounded_full()
      .border_1()
      .text_size(11)
      .when(selected, (el) => el.bg(popSelected).border_color(popAccent).text_color(fgColor).font_semibold())
      .when(!selected, (el) => el.border_color(popBg).text_color(fgColor).hover((s) => s.bg(popHover)))
      .child(
        h_flex()
          .id(`role-favorite-item-${i}`)
          .flex_1()
          .min_w(0)
          .h_full()
          .items_center()
          .gap(6)
          .cursor_pointer()
          .tooltip(tip)
          .on_click((_e, cx) => {
            if (sample) return;
            const latestModels = roleSet?.modelsForMachine?.(spaceMachine) ?? null;
            if (applyFavoriteToSpace(setShared, spaceId, fav, latestModels)) {
              onSelectClose?.();
              cx.notify();
            }
          })
          .child(div().flex_1().min_w(0).truncate().child(summary))
          .when(unavailable, (el) =>
            el.child(div().flex_none().text_size(9.5).text_color(errorColor).child("not available")),
          )
          .when(selected, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(11).flex_none().text_color(popAccent))),
      )
      .child(
        div()
          .id(`role-favorite-remove-${i}`)
          .size(18)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded_full()
          .text_color(dimColor)
          .cursor_pointer()
          .hover((s) => s.bg(removeHoverBg).text_color(errorColor))
          .tooltip("Remove favorite")
          .on_mouse_down("left", stop)
          .on_mouse_up("left", stop)
          .on_click((_e, cx) => {
            cx.stop_propagation();
            if (sample) return;
            removeFavoriteByKey(shared, setShared, fav.key);
            cx.notify();
          })
          .child(svg("mods/workspace-chrome/x.svg").size(10).flex_none()),
      );
  };

  const naturalHeight = favorites.length * 26;
  const needsScroll = naturalHeight > FAVORITES_LIST_MAX_HEIGHT;
  const rows = favorites.map(rowEl);

  return v_flex()
    .id("role-favorites-popover")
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
        .child(div().flex_none().text_size(11.5).font_semibold().text_color(fgColor).child("Favorites"))
        .when(favorites.length > 0, (el) =>
          el.child(div().flex_none().font_family(mono).text_size(10).text_color(mutedColor).child(`${favorites.length}/${MAX_FAVORITES}`)),
        ),
    )
    .child(
      v_flex()
        .pt(4)
        .when(favorites.length === 0, (el) =>
          el.child(
            div()
              .id("role-favorites-empty")
              .px(6)
              .py(6)
              .text_size(11)
              .text_color(dimColor)
              .child("No favorites saved"),
          ),
        )
        .when(favorites.length > 0, (el) =>
          el.child(
            needsScroll
              ? v_flex()
                .w_full()
                .h(FAVORITES_LIST_MAX_HEIGHT)
                .min_h(0)
                .child(
                  v_flex()
                    .id("role-favorites-scroll")
                    .flex_1()
                    .min_h(0)
                    .pr(8)
                    .overflow_y_scrollbar()
                    .mode("always")
                    .gap(2)
                    .children(rows),
                )
              : v_flex().gap(2).children(rows),
          ),
        ),
    );
}
