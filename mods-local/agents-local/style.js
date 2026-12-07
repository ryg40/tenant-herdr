// Pure helpers for agents-local: hairline shapes vs shipped defaults.

import { HAIRLINE_SHAPES as DEFAULT_SHAPES } from "../_lib/shapes.js";

export const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };

// A child started with --no-notify (notify: false) is driven by its parent and does not lift it.
export const kidNotifies = (k) => k?.notify !== false;

// Depth-first pre-order (from tree()): skip any notify: false sub-agent and its descendants.
function notifyingSubs(subs) {
  const skipped = new Set();
  return (subs ?? []).filter((s) => {
    const k = s?.t;
    if (!k || !kidNotifies(k) || (k.parent && skipped.has(k.parent))) {
      if (k?.address) skipped.add(k.address);
      return false;
    }
    return true;
  });
}

export function parentUrgency(ownRank, subs, statusOf) {
  return Math.max(
    ownRank,
    ...notifyingSubs(subs).map((s) => { const st = statusOf(s.t); return RANK[st === "done" ? "idle" : st] ?? 0; }),
  );
}

export function foldStatus(subs, statusOf) {
  return notifyingSubs(subs).map((s) => statusOf(s.t))
    .reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
}

export function monoFont(settingsObj) {
  const f = settingsObj?.font_family;
  return typeof f === "string" && f.trim() ? f : "JetBrains Mono";
}

export function statusDotColor(themeColors, status) {
  const t = themeColors && typeof themeColors === "object" ? themeColors : {};
  if (typeof status === "string" && t[status]) return t[status];
  return t.idle ?? t.dim ?? t.muted ?? "";
}

export function agentsHeaderLabel(hairline) {
  return hairline ? "AGENTS" : "Agents";
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function explicitAgentRole(agent, terminal) {
  return (
    nonEmpty(agent?.pane_name) ??
    nonEmpty(terminal?.name) ??
    nonEmpty(terminal?.labels?.["skill.role"]) ??
    nonEmpty(terminal?.template) ??
    null
  );
}

export function groupHeaderLayout(group, { hairline, byPriority, open }) {
  const showCount = Boolean(byPriority || !open);
  if (hairline) {
    return {
      label: group?.label ?? "",
      colorKey: "dim",
      showCount,
      countAlign: "right",
    };
  }
  return {
    label: group?.label ?? "",
    colorKey: group?.status ?? "dim",
    showCount,
    countAlign: "inline",
  };
}

export function agentsMetrics(hairline, shapes = DEFAULT_SHAPES) {
  const s = shapes && typeof shapes === "object" ? shapes : DEFAULT_SHAPES;
  const radius = s.radius && typeof s.radius === "object" ? s.radius : DEFAULT_SHAPES.radius;
  const fontSize = s.fontSize && typeof s.fontSize === "object" ? s.fontSize : DEFAULT_SHAPES.fontSize;

  if (!hairline) {
    return {
      borderWidth: 1,
      rootTextSize: 13,
      headerPadX: 16,
      headerHeight: 41,
      headerPadTop: 14,
      headerPadBottom: 5,
      headerFontSize: 11.5,
      sortIconSize: 14,
      listPadX: 8,
      groupPadX: 8,
      groupPadTop: 8,
      groupHeight: 30,
      groupFontSize: 11,
      rowPadX: 8,
      rowHeight: 30,
      rowRadius: 8,
      rowGap: 9,
      rowFontSize: 13,
      subRowHeight: 26,
      subRowRadius: 8,
      subRowFontSize: 12.5,
      dotSize: 7,
      dotRadius: 4,
      timeFontSize: 11,
      emptyPadX: 12,
      emptyFontSize: 12,
      menuPad: 5,
      menuRadius: 7,
      menuRowHeight: 31,
      menuTextSize: 12.8,
      menuHeaderSize: 11,
    };
  }

  return {
    borderWidth: s.border ?? DEFAULT_SHAPES.border,
    rootTextSize: fontSize.body ?? DEFAULT_SHAPES.fontSize.body,
    headerPadX: s.padX ?? DEFAULT_SHAPES.padX,
    headerHeight: 28,
    headerPadTop: 6,
    headerPadBottom: 2,
    headerFontSize: fontSize.label ?? DEFAULT_SHAPES.fontSize.label,
    sortIconSize: 12,
    listPadX: 0,
    groupPadX: s.padX ?? DEFAULT_SHAPES.padX,
    groupPadTop: s.gap ?? DEFAULT_SHAPES.gap,
    groupHeight: s.rowHeight ?? DEFAULT_SHAPES.rowHeight,
    groupFontSize: fontSize.label ?? DEFAULT_SHAPES.fontSize.label,
    rowPadX: s.padX ?? DEFAULT_SHAPES.padX,
    rowHeight: s.rowHeight ?? DEFAULT_SHAPES.rowHeight,
    rowRadius: radius.panel ?? DEFAULT_SHAPES.radius.panel,
    rowGap: s.gap ?? DEFAULT_SHAPES.gap,
    rowFontSize: fontSize.body ?? DEFAULT_SHAPES.fontSize.body,
    subRowHeight: s.rowHeight ?? DEFAULT_SHAPES.rowHeight,
    subRowRadius: radius.panel ?? DEFAULT_SHAPES.radius.panel,
    subRowFontSize: fontSize.small ?? DEFAULT_SHAPES.fontSize.small,
    dotSize: s.dot ?? DEFAULT_SHAPES.dot,
    dotRadius: radius.dot ?? DEFAULT_SHAPES.radius.dot,
    timeFontSize: fontSize.small ?? DEFAULT_SHAPES.fontSize.small,
    emptyPadX: s.padX ?? DEFAULT_SHAPES.padX,
    emptyFontSize: fontSize.small ?? DEFAULT_SHAPES.fontSize.small,
    menuPad: 4,
    menuRadius: radius.chip ?? DEFAULT_SHAPES.radius.chip,
    menuRowHeight: s.rowHeight ?? DEFAULT_SHAPES.rowHeight,
    menuTextSize: fontSize.body ?? DEFAULT_SHAPES.fontSize.body,
    menuHeaderSize: fontSize.label ?? DEFAULT_SHAPES.fontSize.label,
    menuCardRadius: radius.card ?? DEFAULT_SHAPES.radius.card,
    controlRadius: radius.control ?? DEFAULT_SHAPES.radius.control,
  };
}
