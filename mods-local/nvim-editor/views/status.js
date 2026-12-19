// views/status.js: role `status`, native editor status bar (mode pill, branch,
// diagnostics, LSP names, position/line count, filetype, and busy/notice display).
// Reads only `copy.editor` and theme/settings; performs no file read, watch, or exec.
import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { keys, settings, theme, window } from "herdr";
import { formatSavedAgo } from "../../_lib/editor/scratch.js";
import { terminalShortcut } from "../../_lib/editor/shell.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../../_lib/look.js";
import { BUSY_NOTICE } from "../store.js";

// Shared across copies of this mod so an RPC `{ error: "busy" }` from another view (e.g. tabs.js)
// displays immediately in `editor-status` for the same space without polling or a timer.
let busyNotice = null;
const busyWaiters = new Set();

function wakeBusyWaiters() {
  const list = [...busyWaiters];
  busyWaiters.clear();
  for (const wake of list) wake(true);
}

function sameScope(record, editor) {
  if (!record || !editor) return false;
  if (record.key && editor.key) return record.key === editor.key;
  return Boolean(record.space && editor.space && record.space === editor.space);
}

function waitBusyChange(own) {
  return new Promise((resolve) => {
    const wake = (active) => {
      busyWaiters.delete(wake);
      if (own.wakeBusy === wake) own.wakeBusy = null;
      resolve(active);
    };
    own.wakeBusy = wake;
    busyWaiters.add(wake);
  });
}

/** Records an RPC call outcome from another view in this mod (`{ error: "busy" }` or `{ ok: true }`). */
export function reportEditorCall(editor, reply) {
  if (reply?.error === "busy") {
    busyNotice = {
      key: editor?.key ?? null,
      space: editor?.space ?? null,
      seq: editor?.state?.seq ?? null,
    };
    wakeBusyWaiters();
    return;
  }
  if (reply?.ok === true && sameScope(busyNotice, editor)) {
    busyNotice = null;
    wakeBusyWaiters();
  }
}

function monoFont(settingsObj) {
  const family = settingsObj?.font_family;
  return typeof family === "string" && family.trim() ? family : "JetBrains Mono";
}

function withAlpha(color, alpha) {
  if (typeof color !== "string") return color;
  const s = color.trim();
  const clamped = Math.max(0, Math.min(1, alpha));
  const byte = (n) => Math.max(0, Math.min(255, Math.round(n * 255))).toString(16).padStart(2, "0");
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) return `#${[...m[1]].map((c) => c + c).join("")}${byte(clamped)}`;
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s);
  if (!m) return color;
  const base = m[2] ? parseInt(m[2], 16) / 255 : 1;
  return `#${m[1]}${byte(base * clamped)}`;
}

function modeInfo(raw) {
  const m = typeof raw === "string" ? raw : "";
  const lower = m.toLowerCase();
  if (lower === "insert" || m.startsWith("i")) return { kind: "insert", label: "INSERT" };
  if (lower === "replace" || m.startsWith("R")) return { kind: "replace", label: "REPLACE" };
  if (lower === "visual" || m === "v" || m === "vs") return { kind: "visual", label: "VISUAL" };
  if (m === "V" || m === "Vs") return { kind: "visual", label: "V-LINE" };
  if (m === "\x16" || m === "\x16s" || m === "^V") return { kind: "visual", label: "V-BLOCK" };
  if (m === "s" || m === "S" || m === "\x13") return { kind: "visual", label: "SELECT" };
  if (lower === "command" || m.startsWith("c") || m === "!" || m.startsWith("r")) {
    return { kind: "command", label: "COMMAND" };
  }
  if (lower === "terminal" || m === "t") return { kind: "terminal", label: "TERMINAL" };
  return { kind: "normal", label: "NORMAL" };
}

function modeColor(t, kind) {
  switch (kind) {
    case "insert": return t.done ?? t.ansi2 ?? t.accent;
    case "visual": return t.ansi5 ?? t.accent;
    case "command": return t.blocked ?? t.ansi3 ?? t.accent;
    case "terminal": return t.working ?? t.ansi6 ?? t.accent;
    case "replace": return t.ansi1 ?? t.blocked ?? t.accent;
    default: return t.ansi4 ?? t.accent ?? t.foreground;
  }
}

function isBusyText(text) {
  if (typeof text !== "string") return false;
  const clean = text.trim();
  return clean.toLowerCase() === "busy" || clean === BUSY_NOTICE;
}

function scratchStatus(state, currentBuf, now) {
  const scratch = state?.scratch;
  if (!scratch || !currentBuf || currentBuf.id !== scratch.id) return null;
  if (scratch.conflict) {
    return {
      kind: "conflict",
      text: "conflict (:e! / :w!)",
      tip: "Scratch file changed on disk; autosave paused. Use :e! to reload or :w! to overwrite.",
    };
  }
  if (currentBuf.modified) {
    return {
      kind: "unsaved",
      text: "unsaved",
      tip: "Scratch page saves automatically 1 s after your last edit.",
    };
  }
  const text = formatSavedAgo(scratch.saved_at, now);
  return text ? { kind: "saved", text, tip: "Scratch page autosave status" } : null;
}

export function init(copy, cx) {
  copy.own.closed = false;
  copy.own.wakeBusy = null;
  copy.own.lastScratchText = null;
  if (copy.checking) return;
  cx.spawn(async (cx) => {
    while (!copy.own.closed) {
      const active = await waitBusyChange(copy.own);
      if (!active || copy.own.closed) break;
      cx.notify();
    }
  });
  cx.timer.every(1000, (cx) => {
    if (copy.own.closed || window()?.visible === false) return;
    const state = copy.editor?.state;
    const buffers = Array.isArray(state?.buffers) ? state.buffers : [];
    const currentBuf = buffers.find((b) => b.current) ?? buffers[0] ?? null;
    const nextText = scratchStatus(state, currentBuf, Date.now())?.text ?? null;
    if (nextText !== copy.own.lastScratchText) cx.notify();
  });
}

export function close(copy) {
  copy.own.closed = true;
  if (copy.own.wakeBusy) copy.own.wakeBusy(false);
}

function busyPill(t, hairline) {
  return h_flex()
    .id("editor-status-busy")
    .min_w(0)
    .h(hairline ? 17 : 18)
    .px(hairline ? 6 : 8)
    .gap(5)
    .items_center()
    .rounded(hairline ? S.radius.chip : 999)
    .border_1()
    .border_color(withAlpha(t.blocked, 0.45))
    .bg(withAlpha(t.blocked, 0.12))
    .text_size(hairline ? S.fontSize.label : 10.5)
    .font_medium()
    .text_color(t.blocked)
    .tooltip(BUSY_NOTICE)
    .child(div().size(5).flex_none().rounded_full().bg(t.blocked))
    .child(div().min_w(0).truncate().child(BUSY_NOTICE));
}

function terminalButton(copy, t, hairline, editor) {
  const shell = editor?.shell;
  if (!shell?.available) return null;
  const remoteOnly = Boolean(editor.space && !editor.key);
  const disabled = remoteOnly || shell.status === "off";
  const active = !disabled && Boolean(shell.visible);
  const stop = (_e, cx) => cx.stop_propagation();

  let shortcut = "alt-shift-t";
  if (!copy.checking) {
    let keyList = [];
    let platform = null;
    try { keyList = keys(); } catch { keyList = []; }
    try { platform = window()?.platform ?? null; } catch { platform = null; }
    shortcut = terminalShortcut(keyList, platform);
  }

  const tip = remoteOnly
    ? "The editor terminal runs only in a local space."
    : disabled
      ? "The editor terminal is off."
      : active
        ? `Hide terminal (${shortcut})`
        : `Show terminal (${shortcut})`;

  const btn = h_flex()
    .id("editor-status-terminal")
    .flex_none()
    .h(hairline ? 17 : 18)
    .px(hairline ? 6 : 8)
    .items_center()
    .justify_center()
    .rounded(hairline ? S.radius.chip : 999)
    .border_1()
    .text_size(hairline ? S.fontSize.label : 10.5)
    .font_medium()
    .tooltip(tip)
    .child("Terminal");

  if (disabled) {
    return btn
      .bg(hairline ? t.chrome : t.surface)
      .border_color(t.border)
      .text_color(t.dim);
  }

  return btn
    .cursor_pointer()
    .when(active, (el) => el
      .bg(withAlpha(t.accent, hairline ? 0.14 : 0.18))
      .border_color(hairline ? withAlpha(t.accent, 0.55) : t.accent)
      .text_color(t.foreground)
      .hover((s) => s.bg(withAlpha(t.accent, hairline ? 0.22 : 0.26))))
    .when(!active, (el) => el
      .bg(hairline ? t.raised : t.surface)
      .border_color(t.input)
      .text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)))
    .on_mouse_down("left", stop)
    .on_click(() => { if (!copy.checking) copy.command("terminal"); });
}

export function render(copy) {
  const t = theme();
  const hairline = isHairline();
  const mono = monoFont(settings());
  const editor = copy.editor ?? {};
  const state = editor.state ?? null;
  const status = editor.status ?? "off";
  const rawNotice = typeof editor.notice === "string" && editor.notice.trim() ? editor.notice.trim() : null;

  // Clear local busy state once Neovim emits a newer state snapshot or is no longer live.
  if (busyNotice && sameScope(busyNotice, editor)) {
    const stateChanged = Boolean(state) && state.seq !== busyNotice.seq;
    if (status !== "live" || stateChanged) busyNotice = null;
  }

  const busy = Boolean((busyNotice && sameScope(busyNotice, editor)) || isBusyText(rawNotice));
  const notice = busy ? null : rawNotice;

  const base = h_flex()
    .id("editor-status-root")
    .size_full()
    .min_w(0)
    .px(hairline ? S.padX : 10)
    .gap(hairline ? S.gap + 2 : 8)
    .items_center()
    .bg(t.chrome)
    .border_t(hairline ? S.border : 1)
    .border_color(t.border)
    .when(hairline, (el) => el.font_family(mono).text_size(S.fontSize.small))
    .when(!hairline, (el) => el.text_size(11.5))
    .text_color(t.muted);

  const termBtn = terminalButton(copy, t, hairline, editor);

  if (!state) {
    const remoteOnly = Boolean(editor.space && !editor.key);
    const label = status === "starting"
      ? h_flex().flex_none().gap(6).items_center()
          .child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900))
          .child(div().text_color(t.muted).child("Starting Neovim…"))
      : status === "live"
        ? h_flex().flex_none().gap(6).items_center()
            .child(div().size(S.dot).flex_none().rounded_full().bg(t.working))
            .child(div().text_color(t.muted).child("Neovim"))
            .child(div().text_color(t.dim).child("Waiting for state…"))
        : div().flex_none().text_color(t.dim).child(remoteOnly ? "Local spaces only" : "Editor closed");

    return base
      .child(label)
      .child(div().flex_1().min_w(0))
      .when(busy, (el) => el.child(busyPill(t, hairline)))
      .when(!busy && Boolean(notice), (el) => el.child(
        div()
          .id("editor-status-notice")
          .min_w(0)
          .max_w(260)
          .truncate()
          .text_color(t.blocked)
          .tooltip(notice)
          .child(notice),
      ))
      .when(Boolean(termBtn), (el) => el.child(termBtn));
  }

  const mode = modeInfo(state.mode);
  const mc = modeColor(t, mode.kind);
  const modePill = h_flex()
    .id("editor-status-mode")
    .flex_none()
    .h(hairline ? 17 : 18)
    .px(hairline ? 6 : 8)
    .items_center()
    .justify_center()
    .rounded(hairline ? S.radius.badge : 999)
    .border_1()
    .bg(withAlpha(mc, hairline ? 0.14 : 0.18))
    .border_color(withAlpha(mc, hairline ? 0.45 : 0.5))
    .font_family(mono)
    .text_size(hairline ? S.fontSize.label : 10)
    .font_semibold()
    .text_color(mc)
    .tooltip(`Mode: ${mode.label}`)
    .child(mode.label);

  const branch = typeof state.branch === "string" && state.branch ? state.branch : null;
  const branchEl = branch
    ? (hairline
      ? div()
          .id("editor-status-branch")
          .min_w(0)
          .max_w(104)
          .truncate()
          .text_color(t.muted)
          .tooltip(`Branch: ${branch}`)
          .child(branch)
      : h_flex()
          .id("editor-status-branch")
          .min_w(0)
          .max_w(100)
          .gap(4)
          .items_center()
          .text_color(t.muted)
          .tooltip(`Branch: ${branch}`)
          .child(svg("mods/workspace-chrome/branch.svg").size(11).flex_none())
          .child(div().min_w(0).truncate().child(branch)))
    : null;

  // Middle slot: busy > cmdline > message > controller notice > diagnostics + LSP names.
  let middle;
  if (busy) {
    middle = h_flex().flex_1().min_w(0).items_center().child(busyPill(t, hairline));
  } else if (state.cmdline) {
    middle = div()
      .id("editor-status-cmdline")
      .flex_1()
      .min_w(0)
      .truncate()
      .font_family(mono)
      .text_color(t.foreground)
      .tooltip(state.cmdline)
      .child(state.cmdline);
  } else if (state.message) {
    middle = div()
      .id("editor-status-message")
      .flex_1()
      .min_w(0)
      .truncate()
      .text_color(t.foreground)
      .tooltip(state.message)
      .child(state.message);
  } else if (notice) {
    middle = div()
      .id("editor-status-notice")
      .flex_1()
      .min_w(0)
      .truncate()
      .text_color(t.blocked)
      .tooltip(notice)
      .child(notice);
  } else {
    const diag = state.diagnostics ?? {};
    const diagItems = [
      { key: "e", short: "E", one: "error", many: "errors", n: diag.error ?? 0, color: t.ansi1 ?? t.blocked },
      { key: "w", short: "W", one: "warning", many: "warnings", n: diag.warn ?? 0, color: t.blocked ?? t.ansi3 },
      { key: "i", short: "I", one: "info", many: "info", n: diag.info ?? 0, color: t.ansi4 ?? t.working },
      { key: "h", short: "H", one: "hint", many: "hints", n: diag.hint ?? 0, color: t.ansi6 ?? t.muted },
    ].filter((item) => item.n > 0);
    const diagTip = diagItems.map((d) => `${d.n} ${d.n === 1 ? d.one : d.many}`).join(", ");

    const diagEl = diagItems.length > 0
      ? h_flex()
          .id("editor-status-diag")
          .flex_none()
          .gap(hairline ? 6 : 4)
          .items_center()
          .tooltip(diagTip)
          .children(diagItems.map((d) => (hairline
            ? h_flex()
                .flex_none()
                .gap(2)
                .items_center()
                .text_color(d.color)
                .font_medium()
                .child(div().text_size(S.fontSize.label).child(d.short))
                .child(String(d.n))
            : h_flex()
                .flex_none()
                .h(17)
                .px(5)
                .gap(2)
                .items_center()
                .rounded_full()
                .bg(withAlpha(d.color, 0.14))
                .text_size(10.5)
                .font_medium()
                .text_color(d.color)
                .child(`${d.short} ${d.n}`))))
      : null;

    const lspList = Array.isArray(state.lsp) ? state.lsp.filter(Boolean) : [];
    const lspText = lspList.join(", ");
    const lspEl = lspText
      ? h_flex()
          .id("editor-status-lsp")
          .flex_1()
          .min_w(0)
          .gap(4)
          .items_center()
          .tooltip(`LSP: ${lspText}`)
          .child(div().size(5).flex_none().rounded_full().bg(t.done))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(lspText))
      : null;

    middle = h_flex()
      .flex_1()
      .min_w(0)
      .gap(hairline ? 8 : 7)
      .items_center()
      .when(Boolean(diagEl), (el) => el.child(diagEl))
      .when(Boolean(lspEl), (el) => el.child(lspEl));
  }

  const buffers = Array.isArray(state.buffers) ? state.buffers : [];
  const currentBuf = buffers.find((b) => b.current) ?? buffers[0] ?? null;
  const filetype = typeof currentBuf?.filetype === "string" && currentBuf.filetype ? currentBuf.filetype : null;
  const scratchInfo = scratchStatus(state, currentBuf, Date.now());
  copy.own.lastScratchText = scratchInfo?.text ?? null;

  const scratchEl = scratchInfo
    ? div()
        .id("editor-status-scratch")
        .flex_none()
        .text_color(
          scratchInfo.kind === "conflict"
            ? t.blocked
            : scratchInfo.kind === "saved"
              ? (t.done ?? t.ansi2 ?? t.muted)
              : t.dim,
        )
        .tooltip(scratchInfo.tip)
        .child(scratchInfo.text)
    : null;

  const cursor = state.cursor ?? {};
  const line = Number.isFinite(cursor.line) ? cursor.line : 0;
  const col = Number.isFinite(cursor.col) ? cursor.col : 0;
  const lines = Number.isFinite(cursor.lines) ? cursor.lines : 0;
  const hasPos = line > 0 || lines > 0;
  const posTip = lines > 0 ? `Line ${line}, column ${col} of ${lines} lines` : `Line ${line}, column ${col}`;

  const ftEl = filetype
    ? (hairline
      ? div().id("editor-status-ft").flex_none().text_color(t.muted).tooltip(`File type: ${filetype}`).child(filetype)
      : div()
          .id("editor-status-ft")
          .flex_none()
          .h(17)
          .px(7)
          .flex()
          .items_center()
          .rounded_full()
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .text_size(10.5)
          .text_color(t.muted)
          .tooltip(`File type: ${filetype}`)
          .child(filetype))
    : null;

  const posEl = hasPos
    ? h_flex()
        .id("editor-status-pos")
        .flex_none()
        .items_center()
        .font_family(mono)
        .tooltip(posTip)
        .child(div().text_color(t.foreground).child(`${line}:${col}`))
        .when(lines > 0, (el) => el.child(div().text_color(t.dim).child(` / ${lines}`)))
    : null;

  const middleAlert = Boolean(busy || state.cmdline || state.message || notice);
  return base
    .child(modePill)
    .when(!middleAlert && Boolean(branchEl), (el) => el.child(branchEl))
    .child(middle)
    .when(Boolean(scratchEl), (el) => el.child(scratchEl))
    .when(Boolean(ftEl), (el) => el.child(ftEl))
    .when(Boolean(posEl), (el) => el.child(posEl))
    .when(Boolean(termBtn), (el) => el.child(termBtn));
}
