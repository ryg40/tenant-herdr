// Pure helpers for workspace-status-local: hairline shapes vs shipped defaults.

import { HAIRLINE_SHAPES as DEFAULT_SHAPES } from "../_lib/shapes.js";

export function monoFont(settingsObj) {
  const f = settingsObj?.font_family;
  return typeof f === "string" && f.trim() ? f : "JetBrains Mono";
}

export function formatHint(keyList, platform, hairline = false) {
  const mac = platform === "macos";
  const mod = {
    cmd: mac ? "⌘" : "Ctrl+",
    ctrl: mac ? "⌃" : "Ctrl+",
    shift: mac ? "⇧" : "Shift+",
    alt: mac ? "⌥" : "Alt+",
    option: mac ? "⌥" : "Alt+",
  };
  const list = Array.isArray(keyList) ? keyList : [];
  const b = list.find((k) => k?.section === "global" && k?.action === "app.palette");
  const raw = typeof b?.keys === "string" && b.keys ? b.keys : null;
  const parts = raw && raw.endsWith("--") ? [...raw.slice(0, -2).split("-"), "-"] : raw?.split("-");
  const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
  if (!key) return "commands";
  return hairline ? `${key} commands` : `${key}  commands`;
}

export function formatAgentsCount(count) {
  const n = Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
  return `${n} ${n === 1 ? "agent" : "agents"}`;
}

export function formatNeedsCount(needs) {
  const n = Number.isFinite(needs) && needs > 0 ? Math.floor(needs) : 0;
  if (n <= 0) return null;
  return `· ${n} ${n === 1 ? "needs" : "need"} you`;
}

export function statusMetrics(hairline, shapes = DEFAULT_SHAPES) {
  const s = shapes && typeof shapes === "object" ? shapes : DEFAULT_SHAPES;
  const fontSize = s.fontSize && typeof s.fontSize === "object" ? s.fontSize : DEFAULT_SHAPES.fontSize;

  if (!hairline) {
    return {
      borderWidth: 1,
      padX: 14,
      gap: 16,
      itemGap: 6,
      textSize: 11.8,
      useMono: false,
      showIcons: true,
      hintColor: "dim",
    };
  }

  return {
    borderWidth: s.border ?? DEFAULT_SHAPES.border,
    padX: s.padX ?? DEFAULT_SHAPES.padX,
    gap: s.sectionGap ?? DEFAULT_SHAPES.sectionGap,
    itemGap: s.gap ?? DEFAULT_SHAPES.gap,
    textSize: fontSize.small ?? DEFAULT_SHAPES.fontSize.small,
    useMono: true,
    showIcons: false,
    hintColor: "muted",
  };
}
