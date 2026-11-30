// rail-files: Herdr's shipped `files` mod (app 0.1.17) with one change: a click on its header
// folds the block in the right rail (fold.js). A shipped mod is replaced at each start of the
// app, so the change lives in this copy.
// A lazy file browser for the focused pane's folder, with bounded read-only previews.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, layout, run, shared, setShared } from "herdr";
import { FOLD_KEY, foldCommands, isFolded, railBlock } from "../_lib/fold.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../_lib/look.js";

/** The name of this mod in a layout block, and the height of its header: the height of the folded block. */
const FOLD_MOD = "rail-files", FOLD_HEAD = 42;
const alpha = (hex, aa) => (typeof hex === "string" && hex.length === 7 ? hex + aa : hex);
const monoFont = () => {
  try {
    const f = settings()?.font_family;
    if (typeof f === "string" && f) return f;
  } catch { /* settings unavailable */ }
  return "JetBrains Mono";
};

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows") return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.selected = null;
    this.refresh(cx);
    cx.timer.every(10000, cx => this.refresh(cx));
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try { while (this.context === context) { await watchFolder(root); if (this.current(context)) this.refresh(cx); } }
      catch { if (this.context === context) this.watched = null; }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key) {
      if (this.context) this.saved.set(this.context.key, { folders: this.folders, file: this.file, selected: this.selected });
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.selected = saved?.selected ?? null; this.watched = null; this.error = null; this.limited = false;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    if (!cwd || this.loading) return;
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {};
        if (top?.code === 0) {
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, on }).catch(() => null);
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[`${top.stdout.trim()}/${entry.slice(3)}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        }
        if (!this.current(context)) return;
        this.marks = marks; this.error = null; this.watch(cwd, cx);
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally { if (this.context === context) this.loading = false; cx.notify(); }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null;
    if (path) this.selected = path;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(`${root}/${path}`, { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  rows(prefix, depth, out, t, mono, hairline) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[`${this.root}/${path}`];
      const selected = !entry.dir && path === this.selected;
      if (hairline) {
        const markColor = mark === "A" ? t.done : mark === "D" || mark === "U" ? t.ansi1 : t.blocked;
        out.push(h_flex().id(`file-${path}`).h(S.rowHeight).flex_none().pl(S.padX + depth * 14).pr(S.padX).gap(S.gap).items_center()
          .rounded(S.radius.panel).cursor_pointer().text_size(S.fontSize.body)
          .when(selected, (el) => el.bg(t.selected).text_color(t.foreground).font_medium())
          .when(!selected, (el) => el.text_color(t.foreground).hover((s) => s.bg(t.hover)))
          .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.show(path, cx))
          .child(entry.dir ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim) : div().w(11).flex_none())
          .child(svg(`mods/files/${entry.dir ? "folder" : "file"}.svg`).size(13).flex_none().text_color(selected ? t.foreground : t.muted))
          .child(div().flex_1().min_w(0).truncate().child(entry.name))
          .when(Boolean(mark), (el) => el.child(
            div().flex_none().font_family(mono).text_size(S.fontSize.small).font_bold().text_color(markColor).child(mark),
          )));
      } else {
        const markColor = mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : (t.ansi3 ?? t.blocked);
        out.push(h_flex().id(`file-${path}`).h(25).flex_none().pl(10 + depth * 14).pr(8).gap(6).items_center()
          .rounded_full().border_1().cursor_pointer().text_size(12)
          .when(selected, (el) => el.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_semibold())
          .when(!selected, (el) => el.border_color(t.chrome).text_color(t.foreground).hover((s) => s.bg(t.hover)))
          .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.show(path, cx))
          .child(entry.dir ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim) : div().w(11).flex_none())
          .child(svg(`mods/files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(selected ? t.accent : t.muted))
          .child(div().flex_1().min_w(0).truncate().child(entry.name))
          .when(Boolean(mark), (el) => el.child(
            div().flex_none().px(6).py(1).rounded_full().bg(alpha(markColor, "29"))
              .font_family(mono).text_size(9.5).font_bold().text_color(markColor).child(mark),
          )));
      }
      if (entry.dir && open) this.rows(path, depth + 1, out, t, mono, hairline);
    }
    return out;
  }

  // A click on the header folds this panel in the right rail to its header, or opens it again (fold.js).
  foldClick() {
    const next = foldCommands(layout(), FOLD_MOD, FOLD_HEAD, shared(FOLD_KEY));
    if (!next) return;
    setShared(FOLD_KEY, next.saved);
    for (const [name, args] of next.commands) run(name, args);
  }

  // "▸" folded, "▾" open; nothing when this copy is not a block of the right rail.
  foldMark() {
    const block = railBlock(layout(), FOLD_MOD);
    return block ? (isFolded(block, FOLD_HEAD) ? "▸" : "▾") : null;
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    const t = theme();
    const mono = monoFont();
    const hairline = isHairline();
    const font = this.code ? settings() : null;
    if (hairline) {
      return v_flex().id("files").size_full().min_h(0).rounded(S.radius.panel).overflow_hidden().bg(t.chrome).border_1().border_color(t.border).text_color(t.foreground).text_size(S.fontSize.body)
        .child(h_flex().id("files-head").h(FOLD_HEAD).flex_none().px(S.padX).gap(S.gap).items_center().border_b(S.border).border_color(t.border)
          .cursor_pointer().on_click(() => this.foldClick())
          .when(Boolean(this.file), (el) => el.child(
            div().id("files-back").h(S.controlHeight).px(7).flex().flex_none().items_center().justify_center()
              .rounded(S.radius.control).bg(t.raised).border_1().border_color(t.input)
              .text_size(S.fontSize.small).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => { cx.stop_propagation(); this.show(null); cx.notify(); }).child("←"),
          ))
          .when(this.foldMark() !== null, (el) => el.child(div().w(10).flex_none().text_size(S.fontSize.label).text_color(t.dim).child(this.foldMark())))
          .child(div().text_size(S.fontSize.body).font_semibold().text_color(t.foreground).child("Files"))
          .child(div().flex_1().min_w(0).truncate().text_right().font_family(mono).text_size(S.fontSize.small).text_color(t.muted).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? "")))
        .when(!this.file, (el) => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().py(4).gap(0).children(this.rows("", 0, [], t, mono, true))
          .when(Boolean(this.error) || !this.entries.get("")?.length, (el) => el.child(div().p(8).text_size(S.fontSize.body).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
          .when(this.limited, (el) => el.child(div().p(8).text_size(S.fontSize.small).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
        .when(Boolean(this.file), (el) => el.child(this.code
          ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
          : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
    }
    return v_flex().id("files").size_full().min_h(0).rounded(12).overflow_hidden().bg(t.chrome).border_1().border_color(t.border).text_color(t.foreground).text_size(12)
      .child(h_flex().id("files-head").h(FOLD_HEAD).flex_none().px(12).gap(7).items_center().border_b(1).border_color(t.border)
        .cursor_pointer().on_click(() => this.foldClick())
        .when(Boolean(this.file), (el) => el.child(
          div().id("files-back").h(22).px(7).flex().flex_none().items_center().justify_center()
            .rounded_full().bg(t.surface).border_1().border_color(t.input)
            .text_size(11).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); this.show(null); cx.notify(); }).child("←"),
        ))
        .when(this.foldMark() !== null, (el) => el.child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(this.foldMark())))
        .child(div().text_size(12.5).font_bold().text_color(t.foreground).child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().font_family(mono).text_size(11).font_medium().text_color(t.accent).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? "")))
      .when(!this.file, (el) => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().px(8).py(6).gap(2).children(this.rows("", 0, [], t, mono, false))
        .when(Boolean(this.error) || !this.entries.get("")?.length, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, (el) => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file), (el) => el.child(this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
