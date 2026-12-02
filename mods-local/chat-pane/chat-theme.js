// Pure chat theme token resolver for chat-pane.
// Reads `chat_*` tokens from `theme()` when a theme defines them (avoiding the app `muted` text
// vs chat `muted` ground collision and `gpui-base` role remapping), and preserves legacy fallback
// tokens when a theme has no `chat_*` keys (`tokyo-pill`, `slate-glass`, `obsidian-hairline`).
// Uses only theme() tokens (no hex color literals).
import { opsFooterPalette } from "../_lib/ops-footer.js";
import { withAlpha } from "../_lib/transcript.js";

function str(v) {
  return typeof v === "string" && v ? v : null;
}

export function hasChatTokens(t) {
  return Boolean(str(t?.chat_background) && str(t?.chat_foreground));
}

export function chatTokens(t) {
  const hasChat = hasChatTokens(t);
  const bg = str(t?.chat_background) ?? t?.background;
  const fg = str(t?.chat_foreground) ?? t?.foreground;
  const strong = str(t?.chat_strong) ?? fg;
  const surface = str(t?.chat_surface) ?? t?.surface ?? t?.raised ?? bg;
  // App `t.muted` is a text color, whereas chat token `muted` is a ground.
  const muted = str(t?.chat_muted) ?? t?.raised ?? t?.surface ?? bg;
  const mutedForeground = str(t?.chat_muted_foreground) ?? t?.muted;
  const faint = str(t?.chat_faint) ?? t?.dim ?? mutedForeground;
  const primary = str(t?.chat_primary) ?? t?.solid ?? t?.accent;
  const primaryHover = str(t?.chat_primary_hover) ?? primary;
  const primaryForeground = str(t?.chat_primary_foreground) ?? t?.solid_foreground ?? t?.accent_foreground;
  const secondary = str(t?.chat_secondary) ?? t?.raised ?? surface;
  const accent = str(t?.chat_accent) ?? t?.hover ?? t?.raised ?? surface;
  const accentForeground = str(t?.chat_accent_foreground) ?? t?.accent ?? fg;
  const select = str(t?.chat_select) ?? t?.accent ?? primary;
  const border = str(t?.chat_border) ?? t?.border;
  const borderStrong = str(t?.chat_border_strong) ?? border;
  const dash = str(t?.chat_dash) ?? border;
  const input = str(t?.chat_input) ?? t?.input ?? border;
  const ring = str(t?.chat_ring) ?? t?.ring ?? input;
  const selection = str(t?.chat_selection) ?? t?.selection;
  const destructive = str(t?.chat_destructive) ?? t?.blocked ?? t?.ansi1;
  const destructiveSoft = str(t?.chat_destructive_soft) ?? withAlpha(destructive, 0.12);
  const live = str(t?.chat_live) ?? t?.working ?? t?.accent;
  const liveInk = str(t?.chat_live_ink) ?? strong;
  const liveHover = str(t?.chat_live_hover) ?? live;
  const liveLine = str(t?.chat_live_line) ?? t?.working ?? primary;
  const run = str(t?.chat_run) ?? strong;
  const warnInk = str(t?.chat_warn_ink) ?? t?.working ?? t?.ansi3 ?? accentForeground;
  const warnSoft = str(t?.chat_warn_soft) ?? withAlpha(warnInk, 0.12);
  const band = str(t?.chat_band) ?? t?.chrome ?? t?.surface ?? bg;
  const bandForeground = str(t?.chat_band_foreground) ?? fg;
  const bandMuted = str(t?.chat_band_muted) ?? mutedForeground;
  const bandSoft = str(t?.chat_band_soft) ?? t?.raised ?? surface;
  const bandOn = str(t?.chat_band_on) ?? surface;
  const bandOk = str(t?.chat_band_ok) ?? t?.done ?? t?.ansi2 ?? accentForeground;
  const bandWarn = str(t?.chat_band_warn) ?? warnInk;
  const bandLine = str(t?.chat_band_line) ?? border;
  const bandRing = str(t?.chat_band_ring) ?? ring;
  const ask = str(t?.chat_ask) ?? band;
  const askForeground = str(t?.chat_ask_foreground) ?? bandForeground;
  const askLabel = str(t?.chat_ask_label) ?? live;
  const askMuted = str(t?.chat_ask_muted) ?? bandMuted;
  const code = str(t?.chat_code) ?? t?.canvas ?? surface;
  const codeBand = str(t?.chat_code_band) ?? muted;
  const codeEdge = str(t?.chat_code_edge) ?? borderStrong;
  const lineNo = str(t?.chat_line_no) ?? faint;
  const add = str(t?.chat_add) ?? withAlpha(t?.done ?? t?.ansi2, 0.14);
  const addInk = str(t?.chat_add_ink) ?? t?.done ?? t?.ansi2 ?? accentForeground;
  const del = str(t?.chat_del) ?? destructiveSoft;
  const delInk = str(t?.chat_del_ink) ?? destructive;
  const synKey = str(t?.chat_syn_key) ?? strong;
  const synNum = str(t?.chat_syn_num) ?? accentForeground;
  const segSys = str(t?.chat_seg_sys) ?? strong;
  const segPrompt = str(t?.chat_seg_prompt) ?? primary;
  const segAssistant = str(t?.chat_seg_assistant) ?? select;
  const segThink = str(t?.chat_seg_think) ?? accentForeground;
  const segTools = str(t?.chat_seg_tools) ?? faint;
  const segFree = str(t?.chat_seg_free) ?? surface;
  const segInk = str(t?.chat_seg_ink) ?? primaryForeground;
  const segInkThink = str(t?.chat_seg_ink_think) ?? strong;
  const stage = str(t?.chat_stage) ?? muted;
  const meter = str(t?.chat_meter) ?? secondary;
  const meterLow = str(t?.chat_meter_low) ?? destructiveSoft;

  return {
    hasChat,
    background: bg,
    foreground: fg,
    strong,
    surface,
    muted,
    mutedForeground,
    faint,
    primary,
    primaryHover,
    primaryForeground,
    secondary,
    accent,
    accentForeground,
    select,
    border,
    borderStrong,
    dash,
    input,
    ring,
    selection,
    destructive,
    destructiveSoft,
    live,
    liveInk,
    liveHover,
    liveLine,
    run,
    warnInk,
    warnSoft,
    band,
    bandForeground,
    bandMuted,
    bandSoft,
    bandOn,
    bandOk,
    bandWarn,
    bandLine,
    bandRing,
    ask,
    askForeground,
    askLabel,
    askMuted,
    code,
    codeBand,
    codeEdge,
    lineNo,
    add,
    addInk,
    del,
    delInk,
    synKey,
    synNum,
    segSys,
    segPrompt,
    segAssistant,
    segThink,
    segTools,
    segFree,
    segInk,
    segInkThink,
    stage,
    meter,
    meterLow,
  };
}

export function chatOpsFooterPalette(t) {
  if (!hasChatTokens(t)) return opsFooterPalette(t);
  const c = chatTokens(t);
  return {
    text: c.strong,
    muted: c.mutedForeground,
    dim: c.faint,
    accent: c.accentForeground,
    success: c.addInk,
    warning: c.warnInk,
    error: c.destructive,
    bar: {
      sys: c.segSys,
      prompt: c.segPrompt,
      assistant: c.segAssistant,
      think: c.segThink,
      tools: c.segTools,
      free: c.segFree,
      freePlan: c.segFree,
      freeWarn: c.segFree,
      freeCrit: c.segFree,
      freeUnknown: c.segFree,
      bandPlan: c.segFree,
      bandWarn: c.warnSoft,
      bandCrit: c.destructiveSoft,
      darkInk: c.segInk,
      thinkInk: c.segInkThink,
      lightInk: c.mutedForeground,
      marker: c.borderStrong,
      markerPlan: c.strong,
      markerWarn: c.warnInk,
      markerCrit: c.destructive,
      sysWarn: c.segInk,
    },
    chip: {
      normal: { fill: c.meter, onFill: c.strong, onRest: c.strong },
      low: { fill: c.meterLow, onFill: c.destructive, onRest: c.destructive },
      exhausted: { fill: c.meterLow, onFill: c.destructive, onRest: c.destructive },
      unavailable: { fill: c.stage, onFill: c.faint, onRest: c.faint },
      rest: c.surface,
    },
  };
}

export function chatA2uiTheme(t) {
  if (!hasChatTokens(t)) return t;
  const c = chatTokens(t);
  return {
    ...t,
    background: c.surface,
    foreground: c.foreground,
    surface: c.surface,
    canvas: c.background,
    chrome: c.muted,
    popover: c.surface,
    raised: c.surface,
    hover: c.muted,
    selected: c.accent,
    border: c.borderStrong,
    input: c.input,
    muted: c.mutedForeground,
    dim: c.faint,
    accent: c.select,
    accent_foreground: c.segInk,
    solid: c.primary,
    solid_foreground: c.primaryForeground,
    ring: c.ring,
    selection: c.selection,
    working: c.liveLine,
    blocked: c.destructive,
    done: c.addInk,
  };
}
