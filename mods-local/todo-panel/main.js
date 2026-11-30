// To-do panel: per-project Markdown to-do lists in the right rail.
// Keeps one Markdown file per main Git checkout in `${appHome()}/data/todo-panel/`.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  agents,
  appHome,
  checking,
  exec,
  focused,
  hc,
  layout,
  panes,
  props,
  readTextFile,
  run,
  settings,
  setShared,
  shared,
  spaces,
  terminals,
  theme,
  watchFolder,
  writeTextFile,
} from "herdr";
import { FOLD_KEY, foldCommands, isFolded, railBlock } from "../_lib/fold.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../_lib/look.js";
import {
  BLOCKED_LINE,
  OVERDUE_KEY,
  countOverdue,
  dayKey,
  formatDoneOn,
  formatDue,
  isListFileName,
  isOverdue,
  listFileMatchesProject,
  listRunningAgents,
  mutateProjectList,
  normalizeFolder,
  parseAddText,
  parseTodoMarkdown,
  projectColorToken,
  projectFileName,
  projectName,
  resolveMainCheckout,
  selectRows,
  sendTodoToAgent,
  targetKey,
  todoTarget,
} from "./logic.js";

const FOLD_MOD = "todo-panel";
const FOLD_HEAD = 42;
const FALLBACK_POLL_MS = 10_000;
const PUBLISH_EVERY = 60_000;
const SENT_MARK_MS = 8_000;

/** The single right-rail copy allowed to write `todo-panel.overdue`. */
let writer = null;

const alpha = (hex, aa) => (typeof hex === "string" && hex.length === 7 ? hex + aa : hex);

function monoFont() {
  try {
    const f = settings()?.font_family;
    if (typeof f === "string" && f) return f;
  } catch { /* settings unavailable */ }
  return "JetBrains Mono";
}

function resolveColor(t, token) {
  if (typeof token === "string" && token.startsWith("#")) return token;
  return t[token] ?? t.accent ?? t.foreground;
}

export default class TodoPanel extends View {
  init(_props, cx) {
    this.isCheck = checking();
    this.closed = false;
    this.storageDir = `${appHome()}/data/todo-panel`;
    this.lists = {};
    this.tab = "here";
    this.doneFolded = true;
    this.hovered = null;
    this.editing = null;
    this.adding = false;
    this.savingEdit = false;
    this.sendFor = null;
    this.sending = false;
    this.sentMarks = new Map();
    this.sentSeq = 0;
    this.error = null;
    this.remoteSpace = null;
    this.gitCache = new Map();
    this.gitPending = new Map();
    this.writeChains = new Map();
    this.published = null;
    this.watch = null;
    this.watchFailed = false;
    this.loading = false;
    this.loadAgain = false;
    this.readyPromise = Promise.resolve();

    this.handle = cx.focus_handle();
    this.addFocused = false;
    this.editFocused = false;

    this.addInput = InputState.new({ placeholder: "Add to-do (@today, @tomorrow, @fri)…" });
    this.addInput.on("focus", (_e, cx) => { this.addFocused = true; cx.notify(); });
    this.addInput.on("blur", (_e, cx) => { this.addFocused = false; cx.notify(); });
    this.addInput.on("submit", (_e, cx) => this.addTodo(cx));

    this.editInput = InputState.new({ placeholder: "Edit to-do…" });
    this.editInput.on("focus", (_e, cx) => { this.editFocused = true; cx.notify(); });
    this.editInput.on("blur", (_e, cx) => { this.editFocused = false; cx.notify(); });
    this.editInput.on("submit", (_e, cx) => this.saveEdit(cx));

    if (this.isCheck) {
      const sampleProject = "/tmp/example-project";
      const fileName = projectFileName(sampleProject);
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      const sampleRaw = [
        "<!-- todo-panel -->",
        `<!-- project: ${sampleProject} -->`,
        `- [ ] Sample overdue to-do <!-- due: ${dayKey(yesterday)} -->`,
        `- [ ] Sample open to-do <!-- due: ${dayKey()} -->`,
        `- [x] Sample finished to-do <!-- done: ${dayKey()} -->`,
        "",
      ].join("\n");
      const sampleParsed = parseTodoMarkdown(sampleRaw);
      this.lists[fileName] = {
        fileName,
        path: `${this.storageDir}/${fileName}`,
        project: sampleProject,
        raw: sampleRaw,
        lines: sampleParsed.lines,
        items: sampleParsed.items,
      };
      return;
    }

    let resolveReady;
    this.readyPromise = new Promise((resolve) => { resolveReady = resolve; });
    cx.spawn(async (cx) => {
      try {
        await exec("mkdir", ["-p", this.storageDir]);
      } catch (err) {
        this.error = `Could not create storage folder: ${err?.message ?? err}`;
        resolveReady();
        cx.notify();
        return;
      }
      await this.loadAll(cx);
      resolveReady();
      this.startWatch(cx);
    });
    cx.timer.every(FALLBACK_POLL_MS, (cx) => {
      if (this.watchFailed && !this.closed) this.loadAll(cx);
    });
    cx.timer.every(PUBLISH_EVERY, () => {
      if (!this.closed) this.publishOverdue();
    });
  }

  close() {
    this.closed = true;
    if (writer === this) writer = null;
    try { this.watch?.cancel?.(); } catch { /* ignore */ }
    this.watch = null;
  }

  isWriter() {
    if (this.isCheck || props()?.overlay || !railBlock(layout(), FOLD_MOD)) return false;
    if (writer === null) writer = this;
    return writer === this;
  }

  publishOverdue(now = Date.now()) {
    if (!this.isWriter()) return;
    const count = countOverdue(this.lists, new Date(now));
    const prev = this.published;
    if (prev && prev.count === count && (count === 0 || (now >= prev.at && now - prev.at < PUBLISH_EVERY))) return;
    const value = { count, at: now };
    this.published = value;
    setShared(OVERDUE_KEY, value);
  }

  startWatch(cx) {
    cx.spawn(async (cx) => {
      while (!this.closed) {
        try {
          const pending = watchFolder(this.storageDir);
          this.watch = pending;
          const changed = await pending;
          if (this.closed) return;
          if (Array.isArray(changed) && changed.length > 0) {
            await this.loadAll(cx);
          }
        } catch {
          this.watchFailed = true;
          return;
        }
      }
    });
  }

  async loadAll(cx) {
    if (this.loading) {
      this.loadAgain = true;
      return;
    }
    this.loading = true;
    try {
      do {
        this.loadAgain = false;
        let names = [];
        try {
          const res = await exec("ls", ["-1", this.storageDir]);
          if (res.code === 0) {
            names = String(res.stdout ?? "")
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(isListFileName);
          }
        } catch {
          names = [];
        }
        const next = {};
        for (const fileName of names) {
          const path = `${this.storageDir}/${fileName}`;
          try {
            const raw = await readTextFile(path);
            if (typeof raw !== "string") continue;
            const parsed = parseTodoMarkdown(raw);
            if (!parsed.project || !listFileMatchesProject(fileName, parsed.project)) continue;
            next[fileName] = {
              fileName,
              path,
              project: parsed.project,
              items: parsed.items,
              lines: parsed.lines,
              raw,
            };
          } catch { /* skip unreadable file */ }
        }
        this.lists = next;
        this.pruneTransientState();
        this.publishOverdue();
        if (!this.closed) cx.notify();
      } while (this.loadAgain && !this.closed);
    } finally {
      this.loading = false;
    }
  }

  resolveGitRoot(cwd, cx) {
    const clean = normalizeFolder(cwd);
    if (!clean || this.isCheck) return Promise.resolve({ project: clean, isWorktree: false });
    if (this.gitCache.has(clean)) return Promise.resolve(this.gitCache.get(clean));
    if (this.gitPending.has(clean)) return this.gitPending.get(clean);
    let finish;
    const promise = new Promise((resolve) => { finish = resolve; });
    this.gitPending.set(clean, promise);
    cx.spawn(async (cx) => {
      let info = { project: clean, isWorktree: false };
      try {
        const [topRes, commonRes] = await Promise.all([
          exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd: clean }).catch(() => null),
          exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: clean }).catch(() => null),
        ]);
        if (topRes?.code === 0 && commonRes?.code === 0) {
          info = resolveMainCheckout(
            clean,
            topRes.stdout.replace(/\r?\n$/, ""),
            commonRes.stdout.replace(/\r?\n$/, ""),
          );
        }
      } finally {
        this.gitCache.set(clean, info);
        this.gitPending.delete(clean);
        finish(info);
        if (!this.closed) cx.notify();
      }
    });
    return promise;
  }

  ensureGitRoot(cwd, cx) {
    const clean = normalizeFolder(cwd);
    if (!clean || this.isCheck || this.gitCache.has(clean) || this.gitPending.has(clean)) return;
    this.resolveGitRoot(clean, cx);
  }

  currentContext(cx) {
    const foc = focused();
    const spaceList = spaces();
    const activeSpace = (foc?.space ? spaceList.find((s) => s.id === foc.space) : null)
      ?? spaceList.find((s) => s.active)
      ?? null;
    if (activeSpace?.machine) {
      this.remoteSpace = activeSpace.machine;
      return { cwd: null, project: null, isWorktree: false, resolved: true };
    }
    this.remoteSpace = null;
    const rawCwd = normalizeFolder(foc?.cwd || activeSpace?.folder || null);
    if (!rawCwd) return { cwd: null, project: null, isWorktree: false, resolved: true };
    if (!this.gitCache.has(rawCwd)) this.ensureGitRoot(rawCwd, cx);
    const cached = this.gitCache.get(rawCwd);
    return {
      cwd: rawCwd,
      project: cached?.project ?? rawCwd,
      isWorktree: Boolean(cached?.isWorktree),
      resolved: Boolean(cached),
    };
  }

  rowKey(row) {
    return targetKey(row?.fileName, row);
  }

  isEditingRow(row) {
    const key = this.rowKey(row);
    return Boolean(this.editing && key && this.editing.key === key);
  }

  isSendForRow(row) {
    const key = this.rowKey(row);
    return Boolean(this.sendFor && key && this.sendFor.key === key);
  }

  allCurrentRowKeys() {
    const keys = new Set();
    for (const list of Object.values(this.lists)) {
      if (!list?.fileName || !Array.isArray(list.items)) continue;
      for (const item of list.items) {
        const k = targetKey(list.fileName, item);
        if (k) keys.add(k);
      }
    }
    return keys;
  }

  pruneTransientState() {
    const current = this.allCurrentRowKeys();
    for (const key of this.sentMarks.keys()) {
      if (!current.has(key)) this.sentMarks.delete(key);
    }
    if (this.sendFor && !current.has(this.sendFor.key)) {
      this.sendFor = null;
    }
    if (this.hovered && !current.has(this.hovered)) {
      this.hovered = null;
    }
  }

  markSent(row, agentRow, cx) {
    const key = this.rowKey(row);
    if (!key || !this.allCurrentRowKeys().has(key)) return;
    const seq = ++this.sentSeq;
    this.sentMarks.set(key, { seq, label: agentRow.label, address: agentRow.address });
    cx.timer.after(SENT_MARK_MS, (timerCx) => {
      if (this.closed) return;
      const cur = this.sentMarks.get(key);
      if (cur && cur.seq === seq) {
        this.sentMarks.delete(key);
        timerCx.notify();
      }
    });
  }

  clearSentMark(rowOrKey) {
    const key = typeof rowOrKey === "string" ? rowOrKey : this.rowKey(rowOrKey);
    if (key) this.sentMarks.delete(key);
  }

  queueMutation(project, action, cx, { onSuccess = null, onFailure = null } = {}) {
    const cleanProject = normalizeFolder(project);
    const fileName = projectFileName(cleanProject);
    if (!cleanProject || !fileName) {
      this.error = "Focus a local terminal before changing a project list.";
      onFailure?.({ ok: false, reason: "no_project", error: this.error });
      cx.notify();
      return;
    }
    const prev = this.writeChains.get(fileName) ?? Promise.resolve();
    let release;
    const done = new Promise((resolve) => { release = resolve; });
    this.writeChains.set(fileName, done);
    cx.spawn(async (spawnCx) => {
      try {
        await this.readyPromise.catch(() => {});
        await prev.catch(() => {});
        if (this.closed) return;
        const res = await mutateProjectList({
          storageDir: this.storageDir,
          project: cleanProject,
          cachedEntry: this.lists[fileName] ?? null,
          action,
          readFile: (p) => readTextFile(p),
          writeFile: (p, text, expected) => writeTextFile(p, text, expected),
        });
        if (this.closed) return;
        if (res.ok) {
          this.lists = { ...this.lists, [res.fileName]: res.entry };
          this.pruneTransientState();
          this.error = null;
          this.publishOverdue();
          onSuccess?.(res);
        } else {
          this.error = res.error;
          if (res.reload) await this.loadAll(spawnCx);
          if (!this.closed) onFailure?.(res);
        }
        if (!this.closed) spawnCx.notify();
      } finally {
        release();
      }
    });
  }

  addTodo(cx) {
    if (this.adding) return;
    const raw = this.addInput.value();
    const { text, due } = parseAddText(raw);
    if (!text) return;
    const { cwd, project, resolved } = this.currentContext(cx);
    if (!project) {
      this.error = this.remoteSpace
        ? "Lists on another computer are not supported."
        : "Focus a local terminal first to choose a project list.";
      cx.notify();
      return;
    }
    this.adding = true;
    this.error = null;
    const submitFor = (targetProject, targetCx) => {
      this.queueMutation(targetProject, { type: "add", text, due }, targetCx, {
        onSuccess: () => {
          this.adding = false;
          if (this.addInput.value() === raw) this.addInput.set_value("");
        },
        onFailure: () => {
          this.adding = false;
        },
      });
    };
    if (resolved || !cwd) {
      submitFor(project, cx);
    } else {
      cx.spawn(async (spawnCx) => {
        let info = null;
        try {
          info = await this.resolveGitRoot(cwd, spawnCx);
        } catch {
          info = null;
        }
        if (this.closed) {
          this.adding = false;
          return;
        }
        submitFor(info?.project ?? project, spawnCx);
      });
    }
    cx.notify();
  }

  toggleDone(row, cx) {
    const target = todoTarget(row);
    const key = this.rowKey(row);
    const today = dayKey();
    this.queueMutation(row.project, { type: "toggle", target, today }, cx, {
      onSuccess: () => {
        if (this.editing?.key === key) {
          this.editing = null;
          this.savingEdit = false;
        }
        if (this.sendFor?.key === key) this.sendFor = null;
        this.clearSentMark(key);
      },
    });
  }

  beginEdit(row, cx) {
    this.sendFor = null;
    this.savingEdit = false;
    const target = todoTarget(row);
    this.editing = {
      fileName: row.fileName,
      project: row.project,
      target,
      key: targetKey(row.fileName, target),
    };
    const initial = row.due ? `${row.text} @${row.due}` : row.text;
    this.editInput.set_value(initial);
    this.editInput.focus();
    cx.notify();
  }

  cancelEdit(cx) {
    if (!this.editing) return;
    this.editing = null;
    this.savingEdit = false;
    this.handle.focus();
    cx.notify();
  }

  saveEdit(cx) {
    const ed = this.editing;
    if (!ed || this.savingEdit) return;
    const { text, due } = parseAddText(this.editInput.value());
    if (!text) {
      this.error = "To-do text cannot be empty. Use × to delete.";
      cx.notify();
      return;
    }
    this.savingEdit = true;
    this.error = null;
    this.queueMutation(ed.project, { type: "edit", target: ed.target, text, due }, cx, {
      onSuccess: () => {
        this.savingEdit = false;
        this.clearSentMark(ed.key);
        if (this.editing === ed) {
          this.editing = null;
          this.handle.focus();
        }
      },
      onFailure: () => {
        this.savingEdit = false;
      },
    });
    cx.notify();
  }

  deleteTodo(row, cx) {
    const target = todoTarget(row);
    const key = this.rowKey(row);
    this.queueMutation(row.project, { type: "delete", target }, cx, {
      onSuccess: () => {
        if (this.editing?.key === key) {
          this.editing = null;
          this.savingEdit = false;
        }
        if (this.sendFor?.key === key) this.sendFor = null;
        this.clearSentMark(key);
      },
    });
  }

  toggleSendPicker(row, cx) {
    this.editing = null;
    this.savingEdit = false;
    const key = this.rowKey(row);
    const same = Boolean(this.sendFor && this.sendFor.key === key);
    this.sendFor = same
      ? null
      : { fileName: row.fileName, project: row.project, target: todoTarget(row), key };
    this.error = null;
    cx.notify();
  }

  sendToRunningAgent(row, agentRow, cx) {
    if (this.sending) return;
    if (!agentRow.sendable || !agentRow.condition) {
      this.error = agentRow.reason || BLOCKED_LINE;
      cx.notify();
      return;
    }
    const liveTerm = terminals().find((t) => t?.address === agentRow.address) ?? null;
    const liveAgent = agents().find((a) => a?.address === agentRow.address) ?? agentRow;
    this.sending = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await sendTodoToAgent({
          address: agentRow.address,
          text: row.text,
          agent: liveAgent,
          terminal: liveTerm,
          condition: agentRow.condition,
          hcFn: (args) => hc(args),
        });
        if (this.closed) return;
        if (res.ok) {
          this.sendFor = null;
          this.markSent(row, agentRow, cx);
        } else if (!res.skipped) {
          this.error = res.unconfirmed && res.detail ? `${res.error} ${res.detail}` : res.error;
        }
      } finally {
        this.sending = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  foldClick() {
    const next = foldCommands(layout(), FOLD_MOD, FOLD_HEAD, shared(FOLD_KEY));
    if (!next) return;
    setShared(FOLD_KEY, next.saved);
    for (const [name, args] of next.commands) run(name, args);
  }

  foldMark() {
    const block = railBlock(layout(), FOLD_MOD);
    return block ? (isFolded(block, FOLD_HEAD) ? "▸" : "▾") : null;
  }

  renderHeader(t, mono, openCount, hairline) {
    const mark = this.foldMark();
    const badgeText = `${openCount} open`;
    if (hairline) {
      return h_flex().id("todo-head").h(FOLD_HEAD).flex_none().px(S.padX).gap(S.gap).items_center()
        .border_b(S.border).border_color(t.border)
        .cursor_pointer().on_click(() => this.foldClick())
        .when(mark !== null, (el) => el.child(div().w(10).flex_none().text_size(S.fontSize.label).text_color(t.dim).child(mark)))
        .child(div().text_size(S.fontSize.body).font_semibold().text_color(t.foreground).child("To-do"))
        .child(div().px(6).h(18).flex().flex_none().items_center().rounded(S.radius.badge)
          .border_1().border_color(t.border).font_family(mono)
          .text_size(S.fontSize.label).text_color(t.muted).child(badgeText))
        .child(div().flex_1());
    }
    return h_flex().id("todo-head").h(FOLD_HEAD).flex_none().px(12).gap(7).items_center()
      .border_b(1).border_color(t.border)
      .cursor_pointer().on_click(() => this.foldClick())
      .when(mark !== null, (el) => el.child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(mark)))
      .child(div().text_size(12.5).font_bold().text_color(t.foreground).child("To-do"))
      .child(div().px(7).py(1).flex_none().rounded_full().bg(t.raised).font_family(mono)
        .text_size(10).text_color(t.foreground).child(badgeText))
      .child(div().flex_1());
  }

  renderTabs(t, mono, { hereProject, isWorktree, hereOpen, totalOpen, hereColor, hairline }) {
    const tabBtn = (id, label, count, dotColor, active, onClick) => {
      if (hairline) {
        return h_flex().id(id).h(S.controlHeight).px(7).gap(5).flex_none().items_center()
          .rounded(S.radius.chip).border_1().cursor_pointer().text_size(S.fontSize.small)
          .when(active, (el) => el.bg(t.hover).border_color(t.hover).text_color(t.foreground).font_medium())
          .when(!active, (el) => el.border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .on_click((_e, cx) => onClick(cx))
          .when(Boolean(dotColor), (el) => el.child(div().size(S.dot).flex_none().rounded(S.radius.dot).bg(dotColor)))
          .child(div().max_w(130).truncate().child(label))
          .child(div().font_family(mono).text_size(S.fontSize.label).text_color(active ? t.muted : t.dim).child(String(count)));
      }
      return h_flex().id(id).h(24).px(9).gap(5).flex_none().items_center()
        .rounded_full().border_1().cursor_pointer().text_size(11)
        .when(active, (el) => el.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_semibold())
        .when(!active, (el) => el.bg(t.surface).border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => onClick(cx))
        .when(Boolean(dotColor), (el) => el.child(div().size(6).flex_none().rounded_full().bg(dotColor)))
        .child(div().max_w(130).truncate().child(label))
        .child(div().font_family(mono).text_size(10).text_color(active ? t.foreground : t.dim).child(String(count)));
    };

    const hereLabel = hereProject ? projectName(hereProject) : "This project";
    return h_flex().flex_none().px(hairline ? S.padX : 10).pt(hairline ? 7 : 8).pb(4).gap(6).items_center()
      .child(tabBtn("todo-tab-here", hereLabel, hereOpen, hereProject ? hereColor : null, this.tab === "here", (cx) => {
        this.tab = "here";
        this.editing = null;
        this.savingEdit = false;
        this.sendFor = null;
        cx.notify();
      }))
      .child(tabBtn("todo-tab-all", "All", totalOpen, null, this.tab === "all", (cx) => {
        this.tab = "all";
        this.editing = null;
        this.savingEdit = false;
        this.sendFor = null;
        cx.notify();
      }))
      .when(isWorktree && this.tab === "here", (el) => el.child(
        div().flex_1().min_w(0).truncate().text_right().font_family(mono)
          .text_size(S.fontSize.label).text_color(t.dim).tooltip("Worktree shares its main checkout list").child("worktree"),
      ));
  }

  renderAddBar(t, hairline) {
    if (hairline) {
      return h_flex().flex_none().px(S.padX).pt(4).pb(7).gap(S.gap).items_center()
        .border_b(S.border).border_color(t.border)
        .child(div().id("todo-add-box").flex_1().min_w(0).h(S.inputHeight).px(8).flex().items_center()
          .rounded(S.radius.input).border_1().border_color(this.addFocused ? t.ring : t.input).bg(t.canvas).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.addInput).h_full().w_full().text_size(S.fontSize.small).text_color(t.foreground)))
        .child(div().id("todo-add-btn").h(S.inputHeight).px(8).flex().flex_none().items_center().justify_center()
          .rounded(S.radius.control).bg(t.raised).border_1().border_color(t.input)
          .text_size(S.fontSize.small).font_medium().text_color(t.foreground).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.addTodo(cx))
          .child("Add"));
    }
    return h_flex().flex_none().px(10).pt(4).pb(8).gap(6).items_center()
      .border_b(1).border_color(t.border)
      .child(div().id("todo-add-box").flex_1().min_w(0).h(28).px(10).flex().items_center()
        .rounded(8).border_1().border_color(this.addFocused ? t.accent : t.input).bg(t.background).cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Input.new(this.addInput).h_full().w_full().text_size(12).text_color(t.foreground)))
      .child(div().id("todo-add-btn").h(28).px(10).flex().flex_none().items_center().justify_center()
        .rounded_full().bg(t.solid).text_color(t.solid_foreground)
        .text_size(11).font_semibold().cursor_pointer()
        .hover((s) => s.opacity(0.9))
        .on_click((_e, cx) => this.addTodo(cx))
        .child("Add"));
  }

  renderErrorBanner(t, text, dismiss, hairline) {
    const tint = t.ansi1;
    if (hairline) {
      return h_flex().flex_none().mx(S.padX).mt(6).px(8).py(5).gap(6).items_start()
        .rounded(S.radius.card).bg(alpha(tint, "14")).border_1().border_color(alpha(tint, "66"))
        .child(div().flex_1().min_w(0).text_size(S.fontSize.small).text_color(tint).child(text))
        .child(div().id("todo-err-dismiss").flex_none().text_size(S.fontSize.body).text_color(t.muted).cursor_pointer()
          .on_click((_e, cx) => { dismiss(); cx.notify(); }).child("×"));
    }
    return h_flex().flex_none().mx(10).mt(6).px(10).py(6).gap(6).items_start()
      .rounded(8).bg(alpha(tint, "22")).border_1().border_color(alpha(tint, "66"))
      .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.foreground).child(text))
      .child(div().id("todo-err-dismiss").flex_none().text_size(12).text_color(t.muted).cursor_pointer()
        .on_click((_e, cx) => { dismiss(); cx.notify(); }).child("×"));
  }

  renderSendPicker(row, t, mono, hairline, cx) {
    const spaceList = spaces();
    const paneList = panes();
    const termList = terminals();
    const agentList = agents();
    // Lazily warm git roots for running local agents so worktrees sort with their project.
    for (const p of paneList) {
      if (p?.cwd) this.ensureGitRoot(p.cwd, cx);
    }
    for (const s of spaceList) {
      if (!s?.machine && s?.folder) this.ensureGitRoot(s.folder, cx);
    }
    const candidates = listRunningAgents({
      agents: agentList,
      terminals: termList,
      spaces: spaceList,
      panes: paneList,
      todoProject: row.project,
      gitRoots: this.gitCache,
    });

    const agentIcon = (a) => {
      if (a.program?.icon) {
        return a.program.tint
          ? svg(a.program.icon).size(12).flex_none().text_color(a.sendable ? t.foreground : t.dim)
          : image(a.program.icon).w(12).h(12).flex_none();
      }
      return svg("mods/workspace-chrome/terminal.svg").size(12).flex_none().text_color(a.sendable ? t.muted : t.dim);
    };

    return v_flex().id(`todo-picker-${row.fileName}-${row.index}`)
      .mx(hairline ? S.padX : 10).mt(2).mb(6).p(6).gap(3)
      .rounded(hairline ? S.radius.card : 8).bg(t.popover).border_1().border_color(t.border)
      .child(h_flex().items_center().gap(6).px(4).pb(2)
        .child(div().flex_1().min_w(0).text_size(hairline ? S.fontSize.label : 10.5).font_semibold().text_color(t.dim)
          .child(hairline ? "SEND TO RUNNING AGENT" : "Send to running agent"))
        .child(div().id("todo-picker-close").size(18).flex().flex_none().items_center().justify_center()
          .rounded(hairline ? S.radius.control : 5).cursor_pointer().hover((s) => s.bg(t.hover))
          .tooltip("Close")
          .on_click((_e, cx) => { this.sendFor = null; cx.notify(); })
          .child(svg("mods/workspace-chrome/x.svg").size(10).text_color(t.muted))))
      .when(candidates.length === 0, (el) => el.child(
        div().px(4).py(4).text_size(hairline ? S.fontSize.small : 11.5).text_color(t.dim)
          .child("No running local agents in this window."),
      ))
      .children(candidates.map((a) => {
        const dotColor = t[a.status] ?? t.idle ?? t.dim;
        const sub = [a.spaceName, a.sameProject ? "this project" : null, a.status].filter(Boolean).join(" · ");
        return h_flex().id(`todo-send-target-${a.address}`).min_h(28).px(6).py(3).gap(7).items_center()
          .rounded(hairline ? S.radius.control : 6)
          .when(a.sendable && !this.sending, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
          .when(!a.sendable, (el) => el.opacity(0.6).cursor_pointer())
          .tooltip(a.sendable ? `Send to ${a.label} (${a.address})` : a.reason)
          .on_click((_e, cx) => this.sendToRunningAgent(row, a, cx))
          .child(div().size(S.dot).flex_none().rounded(S.radius.dot).bg(dotColor))
          .child(agentIcon(a))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(hairline ? S.fontSize.body : 12)
              .text_color(a.sendable ? t.foreground : t.muted).child(a.label))
            .child(div().truncate().font_family(mono).text_size(hairline ? S.fontSize.label : 10)
              .text_color(a.status === "blocked" ? t.blocked : t.dim).child(sub)))
          .child(div().flex_none().font_family(mono).text_size(S.fontSize.label).text_color(t.dim).child(a.address));
      }));
  }

  renderEditControls(t, hairline) {
    return [
      div().id("todo-edit-box").flex_1().min_w(0).h(hairline ? S.inputHeight : 26).px(7)
        .flex().items_center().rounded(hairline ? S.radius.input : 6)
        .border_1().border_color(this.editFocused ? (hairline ? t.ring : t.accent) : t.input).bg(hairline ? t.canvas : t.background)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Input.new(this.editInput).h_full().w_full().text_size(hairline ? S.fontSize.small : 12).text_color(t.foreground)),
      div().id("todo-edit-save").h(hairline ? S.controlHeight : 24).px(7).flex().flex_none().items_center()
        .rounded(hairline ? S.radius.control : 999).bg(t.solid).text_color(t.solid_foreground)
        .text_size(hairline ? S.fontSize.small : 11).font_semibold().cursor_pointer()
        .hover((s) => s.opacity(0.9))
        .on_click((_e, cx) => { cx.stop_propagation(); this.saveEdit(cx); })
        .child("Save"),
      div().id("todo-edit-cancel").h(hairline ? S.controlHeight : 24).px(6).flex().flex_none().items_center()
        .rounded(hairline ? S.radius.control : 999).bg(t.raised).border_1().border_color(t.input)
        .text_size(hairline ? S.fontSize.small : 11).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); this.cancelEdit(cx); })
        .child("Esc"),
    ];
  }

  renderDetachedEdit(t, hairline) {
    return h_flex().id("todo-edit-detached").min_h(hairline ? 28 : 30)
      .px(hairline ? S.padX : 10).py(3).gap(7).items_center()
      .when(!hairline, (el) => el.mx(4).rounded(7))
      .bg(alpha(t.ansi1, hairline ? "0c" : "14"))
      .children(this.renderEditControls(t, hairline));
  }

  renderRow(row, t, mono, { color, showProject, hairline, now }, cx) {
    const domKey = `${row.fileName}:${row.index}`;
    const rowKey = this.rowKey(row);
    const isEditing = this.isEditingRow(row);
    const pickerOpen = this.isSendForRow(row);
    const isHovered = Boolean(rowKey && this.hovered === rowKey);
    const showActions = !isEditing && (isHovered || pickerOpen);
    const sentInfo = !row.done && rowKey ? (this.sentMarks.get(rowKey) ?? null) : null;
    const overdue = !row.done && isOverdue(row.due, now);
    const isToday = !row.done && row.due === dayKey(now);
    const dueLabel = row.done ? (row.doneOn ? formatDoneOn(row.doneOn, now) : "") : (row.due ? formatDue(row.due, now) : "");

    const tickRadius = hairline ? S.radius.chip : 999;
    const tickBox = div().id(`todo-tick-${domKey}`).size(hairline ? 14 : 15).flex_none()
      .rounded(tickRadius).border_1().border_color(color).cursor_pointer()
      .flex().items_center().justify_center()
      .when(row.done, (el) => el.bg(color).child(svg("mods/workspace-chrome/check.svg").size(9).text_color(t.background)))
      .when(!row.done, (el) => el.hover((s) => s.bg(alpha(color, "24"))))
      .tooltip(row.done ? "Mark open" : "Mark done")
      .on_click((_e, cx) => { cx.stop_propagation(); this.toggleDone(row, cx); });

    const iconBtn = (id, iconPath, tip, active, onClick) => div().id(id)
      .size(20).flex().flex_none().items_center().justify_center()
      .rounded(hairline ? S.radius.control : 5).cursor_pointer()
      .when(active, (el) => el.bg(t.selected).text_color(t.accent))
      .when(!active, (el) => el.text_color(t.muted).hover((s) => s.bg(t.raised).text_color(t.foreground)))
      .tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(svg(iconPath).size(11));

    const sentBadge = sentInfo
      ? (hairline
        ? div().id(`todo-sent-${domKey}`).flex_none().px(5).h(16).flex().items_center()
          .rounded(S.radius.badge).border_1().border_color(alpha(t.done, "88")).bg(alpha(t.done, "18"))
          .font_family(mono).text_size(S.fontSize.label).font_medium().text_color(t.done)
          .tooltip(`Sent to ${sentInfo.label} (${sentInfo.address})`).child("sent")
        : div().id(`todo-sent-${domKey}`).flex_none().px(6).h(18).flex().items_center()
          .rounded_full().border_1().border_color(alpha(t.done, "66")).bg(alpha(t.done, "22"))
          .font_family(mono).text_size(10).font_semibold().text_color(t.done)
          .tooltip(`Sent to ${sentInfo.label} (${sentInfo.address})`).child("sent"))
      : null;

    const rowEl = h_flex().id(`todo-row-${domKey}`).min_h(hairline ? 28 : 30)
      .px(hairline ? S.padX : 10).py(3).gap(7).items_center()
      .when(!hairline, (el) => el.mx(4).rounded(7))
      .when(pickerOpen, (el) => el.bg(t.selected))
      .when(!pickerOpen, (el) => el.hover((s) => s.bg(t.hover)))
      .on_hover((on, cx) => {
        const next = on ? rowKey : (this.hovered === rowKey ? null : this.hovered);
        if (next !== this.hovered) {
          this.hovered = next;
          cx.notify();
        }
      })
      .child(tickBox)
      .when(isEditing, (el) => el.children(this.renderEditControls(t, hairline)))
      .when(!isEditing, (el) => el
        .child(div().id(`todo-text-${domKey}`).flex_1().min_w(0)
          .text_size(hairline ? S.fontSize.body : 12.5)
          .text_color(row.done ? t.dim : t.foreground)
          .when(row.done, (tx) => tx.line_through())
          .when(!isHovered && !pickerOpen, (tx) => tx.truncate())
          .when(isHovered || pickerOpen, (tx) => tx.whitespace_normal())
          .on_click((e, cx) => {
            if (e.click_count === 2 && !row.done) {
              cx.stop_propagation();
              this.beginEdit(row, cx);
            }
          })
          .child(row.text))
        .when(Boolean(sentBadge), (el) => el.child(sentBadge))
        .when(Boolean(dueLabel) && !showActions, (el) => el.child(
          div().flex_none().font_family(mono).text_size(hairline ? S.fontSize.label : 10.5)
            .when(overdue, (d) => d.text_color(t.ansi1).font_semibold())
            .when(!overdue && isToday, (d) => d.text_color(t.blocked).font_medium())
            .when(!overdue && !isToday, (d) => d.text_color(t.dim))
            .child(dueLabel),
        ))
        .when(showProject && !showActions, (el) => el.child(
          div().flex_none().max_w(78).truncate().px(5).py(1)
            .rounded(hairline ? S.radius.chip : 999).bg(alpha(color, "1f"))
            .text_size(hairline ? S.fontSize.label : 10).text_color(color)
            .child(row.projectName),
        ))
        .when(showActions && !row.done, (el) => el
          .child(iconBtn(`todo-send-${domKey}`, "mods/todo-panel/send.svg", "Send to running agent", pickerOpen, (cx) => this.toggleSendPicker(row, cx)))
          .child(iconBtn(`todo-edit-${domKey}`, "mods/workspace-chrome/square-pen.svg", "Edit to-do", false, (cx) => this.beginEdit(row, cx))))
        .when(showActions, (el) => el
          .child(iconBtn(`todo-del-${domKey}`, "mods/workspace-chrome/x.svg", "Delete to-do", false, (cx) => this.deleteTodo(row, cx)))));

    if (pickerOpen && !row.done && !isEditing) {
      return [rowEl, this.renderSendPicker(row, t, mono, hairline, cx)];
    }
    return [rowEl];
  }

  render(cx) {
    const t = theme();
    const hairline = isHairline();
    const mono = monoFont();
    const framed = !props()?.overlay;
    const now = new Date();
    const spaceList = spaces();
    const spaceColors = shared("space.colors") ?? {};
    const { project: hereProject, isWorktree } = this.currentContext(cx);
    const { open, done, totalOpen, hereOpen } = selectRows({
      lists: this.lists,
      tab: this.tab,
      hereProject,
    });

    const colorFor = (project) => resolveColor(t, projectColorToken(project, spaceColors, spaceList, this.gitCache));
    const hereColor = hereProject ? colorFor(hereProject) : t.accent;
    const headerOpen = this.tab === "here" ? hereOpen : totalOpen;
    const showProjectTag = this.tab === "all";
    const editInView = Boolean(this.editing && (this.tab === "all" || this.editing.project === hereProject));
    const showDetachedEdit = editInView && !open.some((row) => this.isEditingRow(row));

    const emptyText = this.remoteSpace
      ? "Lists on another computer are not supported. Switch to All to view local lists."
      : this.tab === "here"
        ? (hereProject
          ? `No open to-dos for ${projectName(hereProject)}. Type above and press Enter.`
          : "Focus a local terminal to start a project list.")
        : "No open to-dos across saved projects.";

    return v_flex().id("todo-panel").size_full().min_h(0).overflow_hidden()
      .text_color(t.foreground).text_size(hairline ? S.fontSize.body : 12.5)
      .when(framed && hairline, (el) => el.rounded(S.radius.panel).bg(t.chrome).border_1().border_color(t.border))
      .when(framed && !hairline, (el) => el.rounded(12).bg(t.chrome).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.editing) { this.cancelEdit(cx); cx.stop_propagation(); }
          else if (this.sendFor) { this.sendFor = null; cx.stop_propagation(); cx.notify(); }
        }
      })
      .child(this.renderHeader(t, mono, headerOpen, hairline))
      .child(this.renderTabs(t, mono, { hereProject, isWorktree, hereOpen, totalOpen, hereColor, hairline }))
      .child(this.renderAddBar(t, hairline))
      .when(Boolean(this.error), (el) => el.child(this.renderErrorBanner(t, this.error, () => { this.error = null; }, hairline)))
      .child(v_flex().id("todo-scroll").flex_1().min_h(0).overflow_y_scrollbar().py(4).gap(hairline ? 0 : 2)
        .when(showDetachedEdit, (el) => el.child(this.renderDetachedEdit(t, hairline)))
        .when(open.length === 0, (el) => el.child(
          div().px(hairline ? S.padX : 12).py(10).text_size(hairline ? S.fontSize.small : 12).text_color(t.dim).child(emptyText),
        ))
        .children(open.flatMap((row) => this.renderRow(row, t, mono, {
          color: colorFor(row.project),
          showProject: showProjectTag,
          hairline,
          now,
        }, cx)))
        .when(done.length > 0, (el) => el
          .child(h_flex().id("todo-done-head").h(26).flex_none().mt(6)
            .px(hairline ? S.padX : 10).gap(6).items_center().cursor_pointer()
            .when(!hairline, (h) => h.mx(4).rounded(6))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { this.doneFolded = !this.doneFolded; cx.notify(); })
            .child(svg(`mods/workspace-chrome/chevron-${this.doneFolded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
            .child(div().text_size(hairline ? S.fontSize.label : 11).font_semibold().text_color(t.dim)
              .child(hairline ? "DONE" : "Done"))
            .child(div().font_family(mono).text_size(hairline ? S.fontSize.label : 10.5).text_color(t.muted).child(String(done.length))))
          .children(this.doneFolded ? [] : done.flatMap((row) => this.renderRow(row, t, mono, {
            color: colorFor(row.project),
            showProject: showProjectTag,
            hairline,
            now,
          }, cx)))));
  }
}
