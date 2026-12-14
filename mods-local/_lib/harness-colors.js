// Terminal text color tables per agent harness (pi, claude, agy) for chat mode.
// Chat mode uses these for conversation content (owner block, reply Markdown, tool chips/output,
// thinking blocks, headings, inline code, links, accent) while keeping app theme() tokens for
// frame chrome (borders, backgrounds, buttons) so hairline and pill looks stay intact.
// Pure module (no import from "herdr" or "gpui-*").

export const HARNESS_COLORS = Object.freeze({
  // Pi built-in dark.json, converted via @earendil-works/pi-tui okhslToRgb (all 10 values measured).
  pi: Object.freeze({
    userText: "#dee0e1",
    userBg: "#213b49",
    assistantText: "#dee0e1",
    toolTitle: "#dee0e1",
    toolOutput: "#9da5a9",
    thinkingText: "#96a0a4",
    mdHeading: "#cd9a22",
    mdCode: "#a798d7",
    mdLink: "#69add0",
    accent: "#a798d7",
  }),
  // Claude Code built-in dark theme RGB values (userText/userBg/assistantText/toolOutput/
  // thinkingText/mdCode/accent from Claude Code dark palette; toolTitle/mdHeading/mdLink role estimates).
  claude: Object.freeze({
    userText: "#ffffff",
    userBg: "#2b2b2b",
    assistantText: "#ffffff",
    toolTitle: "#ffffff",
    toolOutput: "#999999",
    thinkingText: "#999999",
    mdHeading: "#ffffff",
    mdCode: "#b1b9f9",
    mdLink: "#b1b9f9",
    accent: "#d77757",
  }),
  // agy (Antigravity CLI) bundled Material Dark palette (jetski/cli/render/render.palettes in agy binary).
  agy: Object.freeze({
    userText: "#e8eaed",
    userBg: "#282a2d",
    assistantText: "#e8eaed",
    toolTitle: "#e8eaed",
    toolOutput: "#bdc1c6",
    thinkingText: "#9aa0a6",
    mdHeading: "#fdd663",
    mdCode: "#d7aefb",
    mdLink: "#8ab4f8",
    accent: "#8ab4f8",
  }),
});

export function normalizeHarness(agent) {
  if (typeof agent !== "string") return null;
  const key = agent.trim().toLowerCase();
  if (key === "pi") return "pi";
  if (key === "claude" || key === "claude-code") return "claude";
  if (key === "agy" || key === "antigravity") return "agy";
  return null;
}

function parseHexRgb(color) {
  if (typeof color !== "string") return null;
  const s = color.trim();
  if (!s.startsWith("#")) return null;
  const raw = s.slice(1);
  if (raw.length === 3 && /^[0-9a-fA-F]{3}$/.test(raw)) {
    return [
      parseInt(raw[0] + raw[0], 16),
      parseInt(raw[1] + raw[1], 16),
      parseInt(raw[2] + raw[2], 16),
    ];
  }
  if ((raw.length === 6 || raw.length === 8) && /^[0-9a-fA-F]+$/.test(raw)) {
    return [
      parseInt(raw.slice(0, 2), 16),
      parseInt(raw.slice(2, 4), 16),
      parseInt(raw.slice(4, 6), 16),
    ];
  }
  return null;
}

function channelLum(c) {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance (0..1) of a hex color, or null if not hex. */
export function hexLuminance(color) {
  const rgb = parseHexRgb(color);
  if (!rgb) return null;
  return 0.2126 * channelLum(rgb[0]) + 0.7152 * channelLum(rgb[1]) + 0.0722 * channelLum(rgb[2]);
}

/** True when the app theme background is light (luminance > 0.45). */
export function isLightTheme(t) {
  const lum = hexLuminance(t?.background ?? t?.canvas);
  return lum !== null && lum > 0.45;
}

/**
 * Returns the 10-color terminal text table for `agent` when running on a dark theme,
 * or null on unknown agents or light themes (so callers fall back to app theme tokens).
 */
export function harnessColors(agent, t = null) {
  const key = normalizeHarness(agent);
  if (!key) return null;
  if (t && isLightTheme(t)) return null;
  return HARNESS_COLORS[key];
}
