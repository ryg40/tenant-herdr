// rail-files: Herdr's shipped `files` mod (app 0.1.21) with two local changes: a click on its
// header folds the block in the right rail (fold.js), and when editor.features enables the tree
// (`enabled` and `tree`) for a local space, the tree is per space with persistent open folders
// and selection in localStorage, opens clicked files in the space's Neovim editor (modifier-click
// keeps the read-only preview), and marks the editor's current buffer.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { spaces, terminals, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, layout, run, shared, setShared, appHome, home, checking, notify } from "herdr";
import { FOLD_KEY, foldCommands, isFolded, railBlock, railFilesHead } from "../_lib/fold.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../_lib/look.js";
import { featureOn, readFeatures } from "../_lib/editor/features.js";
import { editorRoots } from "../_lib/editor/paths.js";
import { readState } from "../_lib/editor/state-read.js";
import { TREE_REVEAL_KEY, TREE_ROOT_KEY, clearTreeRoot, formatRootDisplay, matchTreeReveal } from "../_lib/editor/tree-root.js";
import {
  DIRECTORY_LIST_SCRIPT,
  ancestorFolders,
  decideFileClick,
  fallbackFromRootError,
  followEditorFile,
  isStateChange,
  joinPath,
  loadSpaceState,
  resolveContext,
  saveSpaceState,
} from "./editor-tree.js";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

const FOLD_MOD = "rail-files";
const alpha = (hex, aa) => (typeof hex === "string" && hex.length === 7 ? hex + aa : hex);
const monoFont = () => {
  try {
    const f = settings()?.font_family;
    if (typeof f === "string" && f) return f;
  } catch { /* settings unavailable */ }
  return "JetBrains Mono";
};

const storageOf = () => (typeof localStorage !== "undefined" ? localStorage : null);
const safeHome = () => {
  try { return home() || null; } catch { return null; }
};
const safeRoots = () => {
  try {
    return editorRoots({ appHome: appHome() || "/tmp", home: home() || "/tmp" });
  } catch {
    return editorRoots({ appHome: "/tmp", home: "/tmp" });
  }
};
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
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  let r;
  try { r = await exec("sh", ["-c", DIRECTORY_LIST_SCRIPT, "files", path], { on }); }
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
    this.isCheck = checking();
    this.closed = false;
    this.roots = safeRoots();
    this.saved = new Map();
    this.expandedFor = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.selected = null;
    this.editorFile = null;
    this.notice = null;
    this.lastReveal = null;
    this.rootWatch = null; this.rootWatchGen = 0;
    this.stateWatch = null; this.stateWatchDir = null; this.stateWatchGen = 0;
    this.stateRetryContext = null;
    this.editorStateGen = 0;
    if (this.isCheck) {
      this.context = this.resolveNow();
      this.root = this.context.cwd;
      this.on = this.context.on;
      return;
    }
    this.lastReveal = matchTreeReveal(shared(TREE_REVEAL_KEY), null, null).seen;
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    if (this.isCheck || this.closed) return;
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !this.watched)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  close() {
    this.closed = true;
    this.cancelRootWatch();
    this.cancelStateWatch();
    this.code?.release();
    this.code = null;
  }

  resolveNow() {
    const features = readFeatures(shared);
    const activeSpace = spaces().find((s) => s.active) ?? null;
    if (featureOn(features, "tree") && activeSpace && !activeSpace.machine) {
      const fallbackFolder = activeSpace.folder
        || terminals().find((t) => t.state === "live" && t.labels?.["herdr.space"] === activeSpace.id)?.cwd || home();
      const treeRoots = shared(TREE_ROOT_KEY);
      const ctx = resolveContext({ activeSpace, fallbackFolder, features, treeRoots, roots: this.roots });
      if (ctx.mode === "space") return ctx;
    }
    return resolveContext({ activeSpace, focused: focused(), panes: panes(), features, roots: this.roots });
  }

  persistSpaceState() {
    if (this.isCheck || this.context?.mode !== "space" || !this.context.spaceKey) return;
    if (this.context.isCustomRoot) {
      this.saved.set(this.context.key, { folders: new Set(this.folders), selected: this.selected });
      return;
    }
    saveSpaceState(storageOf(), this.context.spaceKey, { folders: this.folders, selected: this.selected });
  }

  pruneFolder(path) {
    let changed = false;
    for (const folder of [...this.folders]) {
      if (folder === path || folder.startsWith(`${path}/`)) {
        this.folders.delete(folder);
        this.entries.delete(folder);
        changed = true;
      }
    }
    if (changed) this.persistSpaceState();
  }

  cancelRootWatch() {
    this.rootWatchGen = (this.rootWatchGen ?? 0) + 1;
    const w = this.rootWatch;
    this.rootWatch = null;
    this.watched = null;
    try { w?.cancel?.(); } catch { /* ignore */ }
  }

  cancelStateWatch() {
    this.stateWatchGen = (this.stateWatchGen ?? 0) + 1;
    const w = this.stateWatch;
    this.stateWatch = null;
    this.stateWatchDir = null;
    this.stateRetryContext = null;
    try { w?.cancel?.(); } catch { /* ignore */ }
  }

  watch(root, cx) {
    if (this.isCheck || this.closed || this.on || this.watched === root) return;
    this.cancelRootWatch();
    const gen = ++this.rootWatchGen;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try {
        while (!this.closed && this.rootWatchGen === gen && this.context === context) {
          const w = watchFolder(root);
          this.rootWatch = w;
          const changed = await w;
          if (this.rootWatch === w) this.rootWatch = null;
          if (this.closed || this.rootWatchGen !== gen) return;
          if (!changed?.length) {
            if (this.rootWatchGen === gen) this.watched = null;
            if (this.current(context) && context.mode === "space" && context.isCustomRoot && !context.watchCheckDone) {
              context.watchCheckDone = true;
              context.dirtyAt = Date.now() + 1;
              this.refreshIfDue(cx);
            }
            return;
          }
          if (this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (this.rootWatchGen === gen) {
          this.rootWatch = null;
          this.watched = null;
        }
        if (this.current(context) && context.mode === "space" && context.isCustomRoot && !context.watchCheckDone) {
          context.watchCheckDone = true;
          context.dirtyAt = Date.now() + 1;
          this.refreshIfDue(cx);
        }
      }
    });
  }

  watchState(stateDir, cx) {
    if (this.isCheck || this.closed || !stateDir || this.stateWatchDir === stateDir) return;
    this.cancelStateWatch();
    const gen = ++this.stateWatchGen;
    this.stateWatchDir = stateDir;
    cx.spawn(async cx => {
      try {
        while (!this.closed && this.stateWatchGen === gen) {
          const w = watchFolder(stateDir);
          this.stateWatch = w;
          const changed = await w;
          if (this.stateWatch === w) this.stateWatch = null;
          if (this.closed || this.stateWatchGen !== gen) return;
          if (!changed?.length) {
            if (this.stateWatchGen === gen) this.stateWatchDir = null;
            return;
          }
          const ctx = this.context;
          if (ctx?.mode !== "space" || ctx.stateDir !== stateDir) return;
          if (isStateChange(changed, stateDir, ctx.statePath)) this.refreshEditorState(cx);
        }
      } catch {
        if (this.stateWatchGen === gen) {
          this.stateWatch = null;
          this.stateWatchDir = null;
        }
      }
    });
  }

  retryWatchState(context, cx) {
    if (this.isCheck || this.closed || context?.mode !== "space" || !context.stateDir) return;
    if (this.stateWatchDir === context.stateDir || this.stateRetryContext === context) return;
    this.stateRetryContext = context;
    cx.spawn(async cx => {
      try {
        for (const delay of [300, 600, 1200, 2000]) {
          await cx.sleep(delay);
          if (this.closed || !this.current(context) || this.stateWatchDir === context.stateDir) return;
          this.watchState(context.stateDir, cx);
          this.refreshEditorState(cx);
        }
      } finally {
        if (this.stateRetryContext === context) this.stateRetryContext = null;
      }
    });
  }

  expandAncestors(relFile, context, cx) {
    const ancestors = ancestorFolders(relFile);
    if (!ancestors.length) return;
    let added = false;
    for (const folder of ancestors) {
      if (!this.folders.has(folder)) {
        this.folders.add(folder);
        added = true;
      }
    }
    if (added) this.persistSpaceState();
    const missing = ancestors.filter((folder) => !this.entries.has(folder) && !this.pending.has(folder));
    if (missing.length) {
      cx.spawn(async cx => {
        let loaded = false;
        for (const folder of missing) {
          if (this.closed || !this.current(context) || !this.folders.has(folder)) return;
          if (this.entries.has(folder) || this.pending.has(folder)) continue;
          this.pending.add(folder);
          try {
            await this.loadFolder(folder, context);
            loaded = true;
          } catch {
            if (this.current(context)) this.pruneFolder(folder);
            break;
          } finally {
            if (this.context === context) this.pending.delete(folder);
          }
        }
        if (loaded && !this.closed && this.current(context)) cx.notify();
      });
    }
  }

  refreshEditorState(cx) {
    const context = this.context;
    if (this.isCheck || this.closed || context?.mode !== "space" || !context.statePath) return;
    const gen = ++this.editorStateGen;
    cx.spawn(async cx => {
      const state = await readState(readTextFile, context.statePath);
      if (this.closed || this.editorStateGen !== gen || !this.current(context)) return;
      const followed = followEditorFile(state, context.cwd);
      const { absFile, relFile } = followed;
      const markChanged = this.editorFile !== relFile;
      this.editorFile = relFile;
      let expanded = false;
      if (relFile && absFile && this.expandedFor.get(context.key) !== absFile) {
        this.expandedFor.set(context.key, absFile);
        this.expandAncestors(relFile, context, cx);
        expanded = true;
      }
      if (markChanged || expanded) cx.notify();
    });
  }

  current(context) {
    return !this.closed && this.context === context && this.resolveNow().key === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const target = path ? (joinPath(root, path) ?? `${root}/${path}`) : root;
    const entries = await directory(target, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    if (this.isCheck || this.closed) return;
    const next = this.resolveNow();
    const visiting = next.key !== this.context?.key;
    if (visiting) {
      if (this.context?.mode === "space") this.persistSpaceState();
      else if (this.context) this.saved.set(this.context.key, { folders: this.folders, file: this.file, selected: this.selected });
      this.cancelRootWatch();
      if (next.mode !== "space" || next.stateDir !== this.stateWatchDir) this.cancelStateWatch();
      this.context = { ...next, dirtyAt: 0 }; this.root = next.cwd; this.on = next.on;
      this.entries = new Map(); this.pending = new Set(); this.marks = {}; this.editorFile = null;
      this.watched = null; this.error = null; this.limited = false; this.loading = false;
      this.editorStateGen += 1;
      if (this.notice && (next.mode !== "space" || next.spaceKey !== this.notice.spaceKey || next.isCustomRoot)) {
        this.notice = null;
      }
      if (next.mode === "space") {
        const saved = next.isCustomRoot
          ? this.saved.get(next.key)
          : loadSpaceState(storageOf(), next.spaceKey);
        this.folders = new Set(saved?.folders);
        this.show(null);
        this.selected = saved?.selected ?? null;
      } else {
        const saved = this.saved.get(next.key);
        this.folders = new Set(saved?.folders);
        this.show(null);
        this.selected = saved?.selected ?? null;
        if (saved?.file) this.show(saved.file, cx);
      }
    }
    if (this.context?.mode === "space") {
      this.watchState(this.context.stateDir, cx);
      this.refreshEditorState(cx);
    }
    const { cwd, on } = this.context;
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        if (!this.current(context)) return;
        this.watch(cwd, cx);
        const dirtyAtListing = context.dirtyAt;
        await this.loadFolder("", context);
        const openFolders = [...this.folders].sort((a, b) => a.length - b.length);
        for (const path of openFolders) {
          if (!this.current(context)) return;
          if (!this.folders.has(path) || this.pending.has(path)) continue;
          this.pending.add(path);
          try { await this.loadFolder(path, context); }
          catch { if (this.current(context)) this.pruneFolder(path); }
          finally { if (this.context === context) this.pending.delete(path); }
        }
        if (!this.current(context)) return;
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.replace(/\r?\n$/, "");
          const scan = await repoStatus(root, on, request, cx, () => !this.closed && this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[joinPath(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) {
        if (!this.current(context)) return;
        const fb = fallbackFromRootError({
          context,
          treeRoots: shared(TREE_ROOT_KEY),
          error: e,
          homeDir: safeHome(),
        });
        if (fb.fallback) {
          this.notice = { spaceKey: context.spaceKey, text: fb.notice };
          this.error = null;
          setShared(fb.key, fb.nextRoots);
          notify({ title: "Files", body: fb.notice, level: "warning" });
        } else {
          this.error = fb.error;
        }
      }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
      this.persistSpaceState();
    } else {
      this.folders.add(path);
      this.persistSpaceState();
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

  onFileClick(path, event, cx) {
    const ctx = this.context;
    const decision = decideFileClick({
      features: readFeatures(shared),
      spaceId: ctx?.spaceId ?? null,
      spaceKey: ctx?.spaceKey,
      machine: ctx?.on ?? null,
      root: this.root,
      relPath: path,
      modifiers: event?.modifiers,
      now: Date.now(),
      roots: this.roots,
    });
    if (decision.action === "open") {
      this.selected = path;
      this.persistSpaceState();
      setShared(decision.key, decision.request);
      this.retryWatchState(ctx, cx);
      cx.notify();
      return;
    }
    this.show(path, cx);
  }

  show(path, cx) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null;
    if (path) {
      this.selected = path;
      this.persistSpaceState();
    }
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    const target = joinPath(root, path) ?? `${root}/${path}`;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(target, { on });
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
    const spaceMode = this.context?.mode === "space";
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path);
      const absPath = joinPath(this.root, path) ?? `${this.root}/${path}`;
      const mark = this.marks[absPath];
      const selected = !entry.dir && path === this.selected;
      const active = spaceMode && !entry.dir && path === this.editorFile;
      if (hairline) {
        const markColor = mark === "A" ? t.done : mark === "D" || mark === "U" ? t.ansi1 : t.blocked;
        out.push(h_flex().id(`file-${path}`).h(S.rowHeight).flex_none().pl(S.padX + depth * 14).pr(S.padX).gap(S.gap).items_center()
          .rounded(S.radius.panel).cursor_pointer().text_size(S.fontSize.body)
          .when(selected, (el) => el.bg(t.selected).text_color(active ? t.accent : t.foreground).font_medium())
          .when(!selected, (el) => el.text_color(active ? t.accent : t.foreground).when(active, (e) => e.font_medium()).hover((s) => s.bg(t.hover)))
          .on_click((e, cx) => entry.dir ? this.toggle(path, cx) : this.onFileClick(path, e, cx))
          .child(entry.dir ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim) : div().w(11).flex_none())
          .child(svg(`mods/files/${entry.dir ? "folder" : "file"}.svg`).size(13).flex_none().text_color(active ? t.accent : selected ? t.foreground : t.muted))
          .child(div().flex_1().min_w(0).truncate().child(entry.name))
          .when(active, (el) => el.child(div().w(5).h(5).rounded_full().flex_none().bg(t.accent)))
          .when(Boolean(mark), (el) => el.child(
            div().flex_none().font_family(mono).text_size(S.fontSize.small).font_bold().text_color(markColor).child(mark),
          )));
      } else {
        const markColor = mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : (t.ansi3 ?? t.blocked);
        out.push(h_flex().id(`file-${path}`).h(25).flex_none().pl(10 + depth * 14).pr(8).gap(6).items_center()
          .rounded_full().border_1().cursor_pointer().text_size(12)
          .when(selected, (el) => el.bg(t.selected).border_color(t.accent).text_color(active ? t.accent : t.foreground).font_semibold())
          .when(!selected, (el) => el.border_color(t.chrome).text_color(active ? t.accent : t.foreground).when(active, (e) => e.font_semibold()).hover((s) => s.bg(t.hover)))
          .on_click((e, cx) => entry.dir ? this.toggle(path, cx) : this.onFileClick(path, e, cx))
          .child(entry.dir ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim) : div().w(11).flex_none())
          .child(svg(`mods/files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(active || selected ? t.accent : t.muted))
          .child(div().flex_1().min_w(0).truncate().child(entry.name))
          .when(active, (el) => el.child(div().w(5).h(5).rounded_full().flex_none().bg(t.accent)))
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
  foldClick(head) {
    const next = foldCommands(layout(), FOLD_MOD, head, shared(FOLD_KEY));
    if (!next) return;
    setShared(FOLD_KEY, next.saved);
    for (const [name, args] of next.commands) run(name, args);
  }

  goHome(cx) {
    if (this.isCheck || this.context?.mode !== "space" || !this.context.spaceKey) return;
    this.notice = null;
    if (this.file) this.show(null);
    setShared(TREE_ROOT_KEY, clearTreeRoot(shared(TREE_ROOT_KEY), this.context.spaceKey));
    cx.notify();
  }

  render(cx) {
    if (!this.isCheck) {
      if (this.resolveNow().key !== this.context?.key) this.refresh(cx);
      else this.refreshIfDue(cx);
      const reveal = matchTreeReveal(shared(TREE_REVEAL_KEY), this.lastReveal, this.context);
      this.lastReveal = reveal.seen;
      if (reveal.closePreview) {
        this.notice = null;
        if (this.file) this.show(null);
      }
    }
    const t = theme();
    const bare = props()?.bare === true;
    const block = railBlock(layout(), FOLD_MOD);
    const head = railFilesHead(bare, block?.min);
    const foldMark = block ? (isFolded(block, head) ? "▸" : "▾") : null;
    const mono = monoFont();
    const hairline = isHairline();
    const font = this.code ? settings() : null;
    const homeDir = safeHome();
    const showHome = this.context?.mode === "space" && Boolean(this.context.isCustomRoot);
    const homeTip = showHome
      ? `Return to space folder (${formatRootDisplay(this.context.spaceFolder, homeDir) || this.context.spaceFolder || ""})`
      : "";
    const rootLabel = this.file
      ?? (showHome
        ? formatRootDisplay(this.root, homeDir)
        : (this.root === "/" ? "/" : (this.root?.split(/[\\/]/).pop() ?? "")));
    const rootTip = this.file ? null : (this.root ?? null);
    const noticeText = !this.file && this.notice && this.notice.spaceKey === this.context?.spaceKey ? this.notice.text : null;
    const stop = (_e, cx) => cx.stop_propagation();

    const noticeBar = noticeText
      ? h_flex().id("files-notice").flex_none().px(hairline ? S.padX : 10).py(4).gap(6).items_center()
          .bg(alpha(t.blocked, "1f")).border_b(1).border_color(alpha(t.blocked, "45"))
          .text_size(hairline ? S.fontSize.small : 11).text_color(t.blocked)
          .child(div().flex_1().min_w(0).truncate().tooltip(noticeText).child(noticeText))
          .child(div().id("files-notice-dismiss").size(16).flex().flex_none().items_center().justify_center()
            .rounded(hairline ? S.radius.chip : 999).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); this.notice = null; cx.notify(); }).child("×"))
      : null;

    if (hairline) {
      return v_flex().id("files").size_full().min_h(0).overflow_hidden()
        .when(!bare, el => el.rounded(S.radius.panel).bg(t.chrome).border_1().border_color(t.border))
        .text_color(t.foreground).text_size(S.fontSize.body)
        .child(h_flex().id("files-head").h(head).flex_none().px(S.padX).gap(S.gap).items_center()
          .when(!bare, el => el.border_b(S.border).border_color(t.border))
          .cursor_pointer().on_click(() => this.foldClick(head))
          .when(Boolean(this.file), (el) => el.child(
            div().id("files-back").h(S.controlHeight).px(7).flex().flex_none().items_center().justify_center()
              .rounded(S.radius.control).bg(t.raised).border_1().border_color(t.input)
              .text_size(S.fontSize.small).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => { cx.stop_propagation(); this.show(null); cx.notify(); }).child("←"),
          ))
          .when(foldMark !== null, (el) => el.child(div().w(10).flex_none().text_size(S.fontSize.label).text_color(t.dim).child(foldMark)))
          .child((bare ? div().font_medium() : div().font_semibold()).flex_none().text_size(S.fontSize.body).text_color(t.foreground).child("Files"))
          .when(showHome, (el) => el.child(
            div().id("files-home").h(S.controlHeight).px(7).flex().flex_none().items_center().justify_center()
              .rounded(S.radius.control).bg(t.raised).border_1().border_color(t.input)
              .text_size(S.fontSize.small).text_color(t.accent).cursor_pointer().hover((s) => s.bg(t.hover))
              .tooltip(homeTip)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => { cx.stop_propagation(); this.goHome(cx); }).child("Home"),
          ))
          .child(div().flex_1().min_w(0).truncate().text_right().font_family(mono).text_size(S.fontSize.small).text_color(showHome ? t.accent : t.muted)
            .when(Boolean(rootTip), (el) => el.tooltip(rootTip)).child(rootLabel)))
        .when(Boolean(noticeBar), (el) => el.child(noticeBar))
        .when(!this.file, (el) => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().py(4).gap(0).children(this.rows("", 0, [], t, mono, true))
          .when(Boolean(this.error) || !this.entries.get("")?.length, (el) => el.child(div().p(8).text_size(S.fontSize.body).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
          .when(this.limited, (el) => el.child(div().p(8).text_size(S.fontSize.small).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
        .when(Boolean(this.file), (el) => el.child(this.code
          ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
          : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
    }
    return v_flex().id("files").size_full().min_h(0).overflow_hidden()
      .when(!bare, el => el.rounded(12).bg(t.chrome).border_1().border_color(t.border))
      .text_color(t.foreground).text_size(12)
      .child(h_flex().id("files-head").h(head).flex_none().px(12).gap(7).items_center()
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .cursor_pointer().on_click(() => this.foldClick(head))
        .when(Boolean(this.file), (el) => el.child(
          div().id("files-back").h(22).px(7).flex().flex_none().items_center().justify_center()
            .rounded_full().bg(t.surface).border_1().border_color(t.input)
            .text_size(11).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); this.show(null); cx.notify(); }).child("←"),
        ))
        .when(foldMark !== null, (el) => el.child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(foldMark)))
        .child((bare ? div().font_medium() : div().font_bold()).flex_none().text_size(12.5).text_color(t.foreground).child("Files"))
        .when(showHome, (el) => el.child(
          div().id("files-home").h(22).px(8).flex().flex_none().items_center().justify_center()
            .rounded_full().bg(t.surface).border_1().border_color(t.input)
            .text_size(11).text_color(t.accent).cursor_pointer().hover((s) => s.bg(t.hover))
            .tooltip(homeTip)
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); this.goHome(cx); }).child("Home"),
        ))
        .child(div().flex_1().min_w(0).truncate().text_right().font_family(mono).text_size(11).font_medium().text_color(t.accent)
          .when(Boolean(rootTip), (el) => el.tooltip(rootTip)).child(rootLabel)))
      .when(Boolean(noticeBar), (el) => el.child(noticeBar))
      .when(!this.file, (el) => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().px(8).py(6).gap(2).children(this.rows("", 0, [], t, mono, false))
        .when(Boolean(this.error) || !this.entries.get("")?.length, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, (el) => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file), (el) => el.child(this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
