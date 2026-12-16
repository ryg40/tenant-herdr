// Pure helpers for workspace-status-local: hairline shapes vs shipped defaults.

import { HAIRLINE_SHAPES as DEFAULT_SHAPES } from "../_lib/shapes.js";

export function monoFont(settingsObj) {
  const f = settingsObj?.font_family;
  return typeof f === "string" && f.trim() ? f : "JetBrains Mono";
}

function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

export function formatHint(keyList, platform, hairline = false) {
  const list = Array.isArray(keyList) ? keyList : [];
  const b = list.find((k) => k?.section === "global" && k?.action === "app.palette");
  const key = formatShortcut(typeof b?.keys === "string" ? b.keys : "", platform === "macos");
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
