// spaces-status: Herdr's shipped `spaces` mod (app 0.1.21) plus a status mark on each
// space row: working, blocked (waits for the person) or done.
// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Agent state lives in the agents list, not here. Click to
// switch, right-click for its menu, drag to reorder. The selected row has Set and Start for the
// space's role set: role-set-panel.js draws the Role models panel below the list, and
// ../_lib/role-set-runner.js runs the helper (it was the separate role-set mod).
// A space with a set coordinator (../_lib/coordinator.js) shows a framed C on its tile.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, machines, panes, terminals, run, openOverlay, closeOverlay, exec, hc, readTextFile, theme, shared, setShared, watchFolder, window, layout, notify, props, checking, settings } from "herdr";
import {
  ROLES,
  PALETTE,
  PANEL_OPEN_KEY,
  COORDINATOR_TOKENS_INTERVAL_MS,
  roleById,
  providerOf,
  thinkingLevelsFor,
  readSpaceRoles,
  writeSpaceRoles,
  setRoleModel,
  setRoleThinking,
  formatRoleValue,
  displayModelName,
  hasAnyRoleSet,
  copilotModelsOf,
  isModelUnavailable,
  REVIEWER_SLOTS,
  MAX_REVIEWERS,
  toggleReviewer,
  formatReviewerValue,
  choiceName,
  choiceTooltip,
  choiceMarks,
  choiceProvider,
  choiceListModel,
  reviewerRowOwners,
  roleModelList,
  tableFamilies,
  tableStatusLine,
  tableLookupLine,
  thinkingChoicesFor,
  levelText,
  levelNote,
  sharedRoleSetRunner,
  helperCommandFromLayout,
  isSpaceReachable,
  deletedSpacePredicate,
  isMachineReadyForTokens,
  coordinatorTokenBar,
} from "../_lib/role-set-runner.js";
import {
  createRoleSetPopoverController,
  renderRoleSetPanel,
  renderRoleSetPopoverBody,
  renderFavoritesPopoverBody,
  renderAccountPopoverBody,
} from "./role-set-panel.js";
import {
  MAX_FAVORITES,
  readFavorites,
  toggleFavorite,
} from "./role-set-favorites.js";
import {
  PANEL_HEIGHT_KEY,
  PANEL_BORDER_PX,
  DRAG_HANDLE_HEIGHT,
  rolePanelMetrics,
  hasMeasuredRolePanel,
  computeRolePanelLayout,
  clampDraggedRolePanelHeight,
  startRolePanelDrag,
  rolePanelDragMoveStep,
  shouldCancelRolePanelDrag,
  finishRolePanelDrag,
} from "./role-panel-layout.js";
import { isHairline, HAIRLINE_SHAPES } from "../_lib/look.js";
import { coordinatorsBySpace, coordinatorTabId, coordinatorTooltip, hexLuminance, tokenInk } from "../_lib/coordinator.js";
import { coordinatorBadge, coordinatorTile } from "../_lib/coordinator-chip.js";

const ROLE_SET_PANEL_API = {
  ROLES,
  PALETTE,
  providerOf,
  thinkingLevelsFor,
  readSpaceRoles,
  writeSpaceRoles,
  setRoleModel,
  setRoleThinking,
  formatRoleValue,
  displayModelName,
  hasAnyRoleSet,
  copilotModelsOf,
  isModelUnavailable,
  REVIEWER_SLOTS,
  MAX_REVIEWERS,
  toggleReviewer,
  formatReviewerValue,
  choiceName,
  choiceTooltip,
  choiceMarks,
  choiceProvider,
  choiceListModel,
  reviewerRowOwners,
  roleModelList,
  tableFamilies,
  tableStatusLine,
  tableLookupLine,
  thinkingChoicesFor,
  levelText,
  levelNote,
};

// Derived from an asset path prefix, which `mod.clone` rewrites: a clone reads props.helper of its own block.
const MOD_NAME = "mods/spaces-status/".slice(5, -1);

const roleSetPopover = createRoleSetPopoverController({
  mod: MOD_NAME,
  openOverlay,
  closeOverlay,
  buildProps: (space, role) => ({ roleSetPopover: true, spaceId: space.id, role: role.id }),
  buildFavoritesProps: (space) => ({ roleFavoritesPopover: true, spaceId: space.id }),
});

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

function modBlockIds(node, modName, out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.type === "block" && node.content?.mod === modName) {
    out.push(node.id ?? "");
  }
  for (const child of node.children ?? []) modBlockIds(child, modName, out);
  for (const child of node.floating ?? []) modBlockIds(child, modName, out);
  return out;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const sidebarWidth = () => find(layout(), "sidebar")?.size?.px ?? Infinity;
const narrow = () => sidebarWidth() < 160;
const SELECTED_GIT_MIN_WIDTH = 230;

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const rowHeight = ({ tree }) => (tree ? 30 : 32);
const TOKEN_BAR_ROW_HEIGHT = 16;
const HAIRLINE_ROW_GAP = 2;
const HAIRLINE_SELECTED_ROW_HEIGHT = 30;
const RAIL_CELL = 32;
// on_size_change reports window pixels, and the app multiplies every length this mod writes by the
// person's zoom. A measured size goes through this before it meets a written length.
const written = (px) => {
  let zoom = 1;
  try {
    const z = settings()?.zoom;
    if (typeof z === "number" && Number.isFinite(z) && z > 0) zoom = z;
  } catch { /* settings unavailable */ }
  return px / zoom;
};
const monoFont = () => {
  try {
    const f = settings()?.font_family;
    if (typeof f === "string" && f) return f;
  } catch { /* settings unavailable */ }
  return "JetBrains Mono";
};
const ROW_GAP = 3;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// A repo's name from its git folder: the folder holding .git, a bare repo's own
// name, or the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Live window-focus poll while a Role models drag is active (bypasses herdr's 400 ms window() snapshot).
const DRAG_ACTIVE_POLL_MS = 30;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

// Match the shipped picker, including joined emoji, flags and skin tones.
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;
function spaceAvatar(name) {
  return EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");
}

// Dark letter on a light fill, light letter on a dark fill (>= 4.58:1 for every hex color).
function avatarInk(hex) {
  const lum = hexLuminance(hex);
  if (lum === null) return "#ffffff";
  return lum > 0.1791 ? "#000000" : "#ffffff";
}

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

// What Start says, with a note while the last press left text on the clipboard.
function withCopied(rs, text) {
  if (rs?.handoffCopied) return `${text} · handoff command copied`;
  if (rs?.roleModelsCopied) return `${text} · role models copied`;
  return text;
}

export default class Spaces extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.isRoleSetPopover = Boolean(p.roleSetPopover);
    this.isDropdown = Boolean(p.roleFavoritesPopover || p.accountFamily);
    this.roleSet = sharedRoleSetRunner({
      exec,
      readTextFile,
      onToast: (n) => notify(n),
      shared,
      setShared,
      sleep: (ms) => cx.sleep(ms),
      detach: (fn) => cx.timer.after(0, () => fn(), { owner: null }),
    });
    this.roleSetOwner = Symbol(
      this.isRoleSetPopover
        ? "spaces-role-set-popover"
        : this.isDropdown
          ? "spaces-role-dropdown"
          : "spaces-view",
    );
    this.unsubscribeRoleSet = null;
    if (!checking()) {
      let viewCx = null;
      cx.spawn((taskCx) => { viewCx = taskCx; });
      let active = true;
      let deferredNotify = false;
      const notifyView = () => {
        if (!active || !viewCx) return;
        const phase = viewCx.phase();
        if (phase === "event" || phase === "task") {
          try { viewCx.notify(); } catch {}
          return;
        }
        if (phase === "render" || phase === "layout") {
          if (deferredNotify) return;
          deferredNotify = true;
          Promise.resolve().then(() => {
            deferredNotify = false;
            if (!active || !viewCx) return;
            try { viewCx.notify(); } catch {}
          });
        }
      };
      this.copyLater = (text) => {
        if (!active || !viewCx) throw new Error("the view is closed");
        viewCx.write_to_clipboard(text);
      };
      const unsubscribe = this.roleSet.subscribe(notifyView);
      this.unsubscribeRoleSet = () => {
        active = false;
        viewCx = null;
        unsubscribe();
      };
    }
    if (this.isRoleSetPopover || this.isDropdown) {
      this.popoverFocus = cx.focus_handle();
      this.popoverFocus.focus();
      roleSetPopover.registerOverlay(p);
      return;
    }
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.scroll = ScrollHandle.new(); // the list's position: the active space is brought into view through it
    this.panelScroll = ScrollHandle.new(); // preserves Role models scroll offset across tile/popover re-renders
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.machines = [];
    this.listWidth = null;
    this.bodyHeight = null;
    this.panelHeight = null;
    this.panelTitleHeight = null;
    this.panelLook = null;
    this.resizing = null;
    this.resizeWatch = null;
    this.handleHovered = false;
    this.lastHandleLayoutKey = null;
    this.lastListMinH = 0;
    this.lastPanelChrome = 14;
    this.activeRowKey = null;
    this.activeRowHeight = null;
    this.activeRowEstimatedHeight = null;
    this.revealedCombined = false;
    this.guidanceHeights = {};
    this.listContentHeight = 0;
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    // `herdr-app check` runs init() for real: there the list runs no `hc` and no `git`.
    if (checking()) return;
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
  }

  close() {
    this.stopResizeWatch();
    this.resizing = null;
    this.handleHovered = false;
    this.unsubscribeRoleSet?.();
    this.unsubscribeRoleSet = null;
    this.roleSet?.releaseOwner(this.roleSetOwner);
    if (this.isRoleSetPopover || this.isDropdown) {
      roleSetPopover.closeOverlayState(props()?.overlay);
    } else {
      roleSetPopover.closeActive();
    }
  }

  checkNew(cx) {
    if (this.resizing && !this.syncDragWindowActive(this.resizing)) {
      this.cancelResize(cx);
    }
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    const clearedStale = !checking() && (this.roleSet?.pruneStale() ?? false);
    this.syncCoordinatorTokens(sp);
    if (clearedStale || sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  isMachineReadyForTokens(machine) {
    return isMachineReadyForTokens(machine, machines(), this.machines);
  }

  syncCoordinatorTokens(sp = spaces()) {
    if (checking()) return;
    if (narrow()) {
      this.roleSet?.syncCoordinatorTokens({ enabled: false, machines: [], owner: this.roleSetOwner });
      return;
    }
    const targets = [];
    const seen = new Set();
    for (const s of sp) {
      const m = s?.machine ?? null;
      if (seen.has(m)) continue;
      seen.add(m);
      if (this.isMachineReadyForTokens(m)) targets.push(m);
    }
    const helper = helperCommandFromLayout(layout(), MOD_NAME);
    this.roleSet?.syncCoordinatorTokens({
      enabled: true,
      machines: targets,
      helper,
      owner: this.roleSetOwner,
      intervalMs: COORDINATOR_TOKENS_INTERVAL_MS,
      isReady: (m) => !narrow() && this.isMachineReadyForTokens(m),
    });
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window()?.active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const name = repoName(repo);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git` };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null }));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter(r => this.shown.has(r.w.id));
  }

  isSpaceReachable(space) {
    return isSpaceReachable(space, machines(), this.machines);
  }

  isRolePanelOpen() {
    return Boolean(shared(PANEL_OPEN_KEY));
  }

  toggleRoleSet() {
    const nextOpen = !this.isRolePanelOpen();
    setShared(PANEL_OPEN_KEY, nextOpen);
    if (!nextOpen) {
      this.cancelResize();
      this.handleHovered = false;
      roleSetPopover.closeActive();
    }
  }

  hasCurrentPanelMeasurements() {
    return hasMeasuredRolePanel({
      naturalPanelHeight: this.panelHeight,
      titleHeight: this.panelTitleHeight,
    });
  }

  dragContextKey(tree, activeSpace, hairline) {
    const layoutName = typeof shared("layout") === "string" ? shared("layout") : "";
    const blocks = modBlockIds(tree, MOD_NAME).join(",");
    const p = props() ?? null;
    let propsKey = "";
    try { propsKey = JSON.stringify(p); } catch { propsKey = String(p); }
    return `${layoutName}|${tree?.id ?? ""}|${blocks}|${propsKey}|${activeSpace?.id ?? ""}|${hairline ? "h" : "p"}`;
  }

  readWindowActiveState() {
    let snapActive = null;
    try {
      const snap = window();
      if (typeof snap?.active === "boolean") snapActive = snap.active;
    } catch { /* snapshot unavailable */ }
    let liveActive = null;
    const liveFn = globalThis.window?.is_window_active;
    if (typeof liveFn === "function") {
      try {
        const value = liveFn();
        if (typeof value === "boolean") liveActive = value;
      } catch { /* live reading unavailable: fall back to herdr snapshot */ }
    }
    return { liveActive, snapActive };
  }

  // Live window focus is authoritative when readable; the polled window() snapshot
  // applies only when no live reading is available (using the base true -> false rule).
  syncDragWindowActive(drag) {
    if (!drag) return true;
    const { liveActive, snapActive } = this.readWindowActiveState();
    if (snapActive === true) drag.sawWindowActive = true;
    if (liveActive !== null) return liveActive;
    if (snapActive === false && drag.sawWindowActive) return false;
    return true;
  }

  stopResizeWatch() {
    if (!this.resizeWatch) return;
    try { this.resizeWatch.cancel?.(); } catch {}
    this.resizeWatch = null;
  }

  startResizeWatch(cx) {
    this.stopResizeWatch();
    if (checking() || typeof cx?.timer?.every !== "function") return;
    try {
      this.resizeWatch = cx.timer.every(DRAG_ACTIVE_POLL_MS, (timerCx) => {
        if (!this.resizing) {
          this.stopResizeWatch();
          return;
        }
        if (!this.syncDragWindowActive(this.resizing)) {
          this.cancelResize(timerCx);
        }
      });
    } catch {
      this.resizeWatch = null;
    }
  }

  cancelResize(cx) {
    this.stopResizeWatch();
    if (!this.resizing) return;
    finishRolePanelDrag(this.resizing, { cancel: true });
    this.resizing = null;
    this.handleHovered = false;
    cx?.notify?.();
  }

  // What a drag preview uses, as one key: the drag context, each sizing input of the preview and of the value
  // that a finish saves (measurements, list room, chrome), and the saved value.
  previewInputs(contextKey) {
    return JSON.stringify([
      contextKey, this.bodyHeight, this.lastListMinH, this.panelHeight, this.panelTitleHeight,
      this.lastPanelChrome, shared(PANEL_HEIGHT_KEY) ?? null,
    ]);
  }

  handleResizeMove(e, cx) {
    if (!this.resizing || e?.position?.y == null) return;
    // The move's held button (rolePanelDragMoveStep): `null` finishes as a release would, with the height of
    // the last held move (a key press during the drag keeps the release away); another button cancels.
    const step = rolePanelDragMoveStep(e);
    if (step === "cancel") {
      this.cancelResize(cx);
      return;
    }
    if (step === "finish") {
      // An inferred finish saves only the last held preview: with no preview, or when the drag context or an
      // input of that preview changed since, it cancels, because the finish would save a height not previewed.
      const now = this.previewInputs(this.dragContextKey(layout(), spaces().find(p => p.active) ?? null, isHairline()));
      if (this.resizing.previewInputs !== now) this.cancelResize(cx);
      else this.finishResize(cx);
      return;
    }
    if (!this.syncDragWindowActive(this.resizing) || !this.hasCurrentPanelMeasurements()) {
      this.cancelResize(cx);
      return;
    }
    const currentY = written(e.position.y);
    const deltaY = currentY - this.resizing.startY;
    const metrics = rolePanelMetrics(isHairline(), this.panelTitleHeight);
    const nextHeight = clampDraggedRolePanelHeight({
      startHeight: this.resizing.startHeight,
      deltaY,
      bodyHeight: this.bodyHeight,
      listMinHeight: this.lastListMinH,
      naturalPanelHeight: this.panelHeight,
      minPanelHeight: metrics.minPanelHeight,
      panelChrome: this.lastPanelChrome,
    });
    this.resizing.previewInputs = this.previewInputs(this.resizing.contextKey);
    if (nextHeight !== this.resizing.currentHeight || Math.abs(deltaY) >= 1) {
      this.resizing.moved = true;
      this.resizing.currentHeight = nextHeight;
      cx.notify();
    }
  }

  finishResize(cx) {
    if (!this.resizing) return;
    if (!this.syncDragWindowActive(this.resizing)) {
      this.cancelResize(cx);
      return;
    }
    this.stopResizeWatch();
    const drag = this.resizing;
    this.resizing = null;
    this.handleHovered = false;
    const metrics = rolePanelMetrics(isHairline(), this.panelTitleHeight);
    const outcome = finishRolePanelDrag(drag, {
      cancel: false,
      naturalPanelHeight: this.panelHeight,
      titleHeight: this.panelTitleHeight,
      minPanelHeight: metrics.minPanelHeight,
      prevSaved: shared(PANEL_HEIGHT_KEY),
    });
    if (outcome.write) setShared(PANEL_HEIGHT_KEY, outcome.valueToSave);
    cx?.notify?.();
  }

  renderResizeHandle(t, metrics, panelLayout, panelMeasured, dragContext) {
    const active = Boolean(this.resizing);
    const hot = panelMeasured && (active || this.handleHovered);
    const markHeight = 2;
    const markTop = Math.floor((metrics.topGap - markHeight) / 2);
    return v_flex()
      .id("role-panel-resize-handle")
      .absolute()
      .left(0)
      .right(0)
      .top(0)
      .h(DRAG_HANDLE_HEIGHT)
      .when(panelMeasured, (el) => el.cursor_row_resize())
      .on_hover((hovered, hoverCx) => {
        const next = this.hasCurrentPanelMeasurements() && hovered;
        if (this.handleHovered !== next) {
          this.handleHovered = next;
          hoverCx.notify();
        }
      })
      .on_mouse_down("left", (e, downCx) => {
        if (!this.hasCurrentPanelMeasurements()) return;
        const { liveActive, snapActive } = this.readWindowActiveState();
        if (liveActive === false) return;
        const drag = startRolePanelDrag({
          startY: e?.position?.y != null ? written(e.position.y) : null,
          panelHeight: panelLayout.panelHeight,
          naturalPanelHeight: this.panelHeight,
          titleHeight: this.panelTitleHeight,
          contextKey: dragContext,
          windowActive: snapActive === true,
        });
        if (!drag) return;
        downCx.stop_propagation();
        roleSetPopover.closeActive();
        this.resizing = drag;
        this.startResizeWatch(downCx);
        downCx.notify();
      })
      .when(hot, (el) =>
        el.child(
          div()
            .w_full()
            .mt(markTop)
            .h(markHeight)
            .flex_none()
            .bg(t.muted),
        ),
      );
  }

  clipboardWriter(cx) {
    // The click's cx is good only inside the click; a command of the Start answer comes after it.
    let click = cx;
    const copy = (text) => (click ? click.write_to_clipboard(text) : this.copyLater(text));
    return { copy, finish: () => { click = null; } };
  }

  startRoleSet(space, cx) {
    if (!space) return;
    const roles = readSpaceRoles(shared, space.id);
    const helper = helperCommandFromLayout(layout(), MOD_NAME);
    const reachable = this.isSpaceReachable(space);
    const writer = this.clipboardWriter(cx);
    this.roleSet.start({ space, roles, helper, reachable, owner: this.roleSetOwner, copy: writer.copy });
    writer.finish();
  }

  copyRoleSet(space, cx, kind) {
    if (!space) return;
    const live = (spaces() ?? []).find((p) => p.active) ?? null;
    if (!live || live.id !== space.id || (live.machine ?? null) !== (space.machine ?? null)) return;
    const roles = readSpaceRoles(shared, live.id);
    const reachable = this.isSpaceReachable(live);
    const writer = this.clipboardWriter(cx);
    if (kind === "subagents") {
      this.roleSet.copySubagents({ space: live, roles, reachable, copy: writer.copy });
    } else {
      this.roleSet.copyAll({ space: live, roles, reachable, copy: writer.copy });
    }
    writer.finish();
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed, rolePanelOpen, hairline = false) {
    const rows = this.ordered();
    const rowGap = hairline ? HAIRLINE_ROW_GAP : ROW_GAP;
    let contentHeight = 0;
    this.activeRowEstimatedHeight = null;
    const draw = (r) => {
      if (collapsed) {
        contentHeight += 26;
        return this.compact(r, t, hairline);
      }
      const { el, height } = this.row(r, t, rolePanelOpen, hairline);
      contentHeight += height;
      return el;
    };
    // Where the active space's row lands among the children this returns: the list scrolls by its direct
    // children, and machine headers, login notes and loading rows count too.
    this.activeAt = -1;
    let before = 0;
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingH = hairline ? HAIRLINE_SHAPES.rowHeight : 28;
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(loadingH).flex_none().px(collapsed ? 0 : (hairline ? 16 : 8)).items_center().when(collapsed, el => el.justify_center()).text_size(hairline ? HAIRLINE_SHAPES.fontSize.body : 12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length && (!hairline || collapsed)) {
      if (loading(null) && !rows.length) {
        this.listContentHeight = loadingH;
        return [loadingRow(null)];
      }
      this.activeAt = rows.findIndex(r => r.w.active);
      const items = rows.map(draw);
      this.listContentHeight = contentHeight + Math.max(0, items.length - 1) * rowGap;
      return items;
    }
    const openSsh = (_e, cx) => {
      cx.stop_propagation();
      openOverlay({ mod: "machine-add", kind: "dialog", width: 620, modal: true, props: { tab: "ssh" } });
    };
    const machineNames = [null, ...remote];
    const allItems = machineNames.flatMap((m, idx) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(hairline ? 12 : 13).flex_none();
      const headMarginTop = hairline && !collapsed && idx > 0 ? 6 : 0;
      const badge = div().absolute().right(-3).bottom(-2).size(hairline ? HAIRLINE_SHAPES.dot : 6).rounded_full().border_1().border_color(t.chrome).bg(connected ? (hairline ? t.done : t.ansi2) : (hairline ? t.idle : t.dim));
      const head = hairline
        ? h_flex().id(`machine-${m ?? "local"}`).h(HAIRLINE_SHAPES.rowHeight).flex_none().px(collapsed ? 0 : 16).gap(HAIRLINE_SHAPES.gap).items_center().text_size(HAIRLINE_SHAPES.fontSize.small).text_color(t.muted)
          .when(headMarginTop > 0, el => el.mt(headMarginTop))
          .when(collapsed, el => el.mt(4).w(RAIL_CELL).justify_center().rounded(HAIRLINE_SHAPES.radius.control).tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
          .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
            folded ? this.folded.delete(m) : this.folded.add(m);
            localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
            cx.notify();
          })
          .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
            .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
            .on_click(openSsh).child("⚠")))
          .when(collapsed, el => el.child(div().relative().flex_none().child(icon).when(Boolean(m), el => el.child(badge))))
          .when(!collapsed, el => el
            .child(icon.text_color(t.dim))
            .child(div().flex_1().min_w(0).truncate().child(m ?? "This computer"))
            .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().text_size(HAIRLINE_SHAPES.fontSize.label).text_color(t.dim).child((machine?.state ?? "asleep").replace(/_/g, " "))))
            .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
              .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
              .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
                .hover(s => s.text_color(t.foreground))
                .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
                .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
                .child(repair?.busy ? "Connecting…" : "Connect"))))
            .when(connected && remote.length > 0, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(HAIRLINE_SHAPES.radius.control).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
            .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(10).flex_none().text_color(t.dim))
            .child(div().size(HAIRLINE_SHAPES.dot).rounded(HAIRLINE_SHAPES.radius.dot).flex_none().bg(connected ? t.done : t.idle)))
        : h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 0 : 4).gap(6).items_center().text_size(11).text_color(t.muted)
          .when(collapsed, el => el.mt(4).w(RAIL_CELL).justify_center().rounded_full().tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
          .cursor_pointer().when(collapsed, el => el.hover(s => s.bg(t.hover)))
          .on_click((_e, cx) => {
            if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
            folded ? this.folded.delete(m) : this.folded.add(m);
            localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
            cx.notify();
          })
          .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
            .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
            .on_click(openSsh).child("⚠")))
          .when(collapsed, el => el.child(div().relative().flex_none().child(icon).when(Boolean(m), el => el.child(badge))))
          .when(!collapsed, el => el
            .child(h_flex().min_w(0).px(9).py(2).gap(6).items_center().rounded_full().bg(t.surface)
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .child(div().size(6).rounded_full().flex_none().bg(connected ? t.ansi2 : t.dim))
              .child(div().min_w(0).truncate().text_size(10.5).child(m ?? "This computer")))
            .child(div().flex_1())
            .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child((machine?.state ?? "asleep").replace(/_/g, " "))))
            .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
              .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
              .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
                .hover(s => s.text_color(t.foreground))
                .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
                .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
                .child(repair?.busy ? "Connecting…" : "Connect"))))
            .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(5).rounded_full().hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
            .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim)));
      const emptyH = hairline ? HAIRLINE_SHAPES.rowHeight : 28;
      const empty = hairline
        ? h_flex().id(`machine-new-${m ?? "local"}`).h(emptyH).flex_none().px(collapsed ? 0 : 16).gap(HAIRLINE_SHAPES.gap).items_center().rounded(HAIRLINE_SHAPES.radius.panel)
          .text_size(HAIRLINE_SHAPES.fontSize.body).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("space.new", { machine: m ?? "" }))
          .when(collapsed, el => el.w(RAIL_CELL).rounded(HAIRLINE_SHAPES.radius.control).justify_center().tooltip(`New space on ${m ?? "this computer"}`)
            .child(h_flex().size(18).rounded(HAIRLINE_SHAPES.radius.control).border_1().border_color(t.dim).items_center().justify_center()
              .child(svg("mods/workspace-chrome/plus.svg").size(10))))
          .when(!collapsed, el => el.child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there"))
        : h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 10).gap(7).items_center().rounded_full()
          .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("space.new", { machine: m ?? "" }))
          .when(collapsed, el => el.w(RAIL_CELL).rounded_full().justify_center().tooltip(`New space on ${m ?? "this computer"}`)
            .child(h_flex().size(18).rounded_full().border_1().border_color(t.dim).items_center().justify_center()
              .child(svg("mods/workspace-chrome/plus.svg").size(10))))
          .when(!collapsed, el => el.child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there"));
      contentHeight += collapsed ? (hairline ? 28 : 30) : ((hairline ? HAIRLINE_SHAPES.rowHeight : 26) + headMarginTop);
      if (!collapsed && rebuilt) { before += 1; return [head]; }
      const cell = collapsed ? railCell : (el) => el;
      const guidance = !collapsed && login ? [v_flex().px(hairline ? 16 : 8).pb(6).gap(3).flex_none()
        .on_size_change((size, cx) => {
          const h = Math.ceil(written(size?.height ?? 0));
          if (h > 0 && h !== this.guidanceHeights[m]) {
            this.guidanceHeights[m] = h;
            cx.notify();
          }
        })
        .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(7).py(2)
            .when(hairline, el => el.rounded(HAIRLINE_SHAPES.radius.control))
            .when(!hairline, el => el.rounded_full())
            .text_size(10.5).text_color(t.foreground).bg(t.raised).border_1().border_color(t.input).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
      if (guidance.length) contentHeight += this.guidanceHeights[m] ?? 48;
      let bodyItems = [];
      if (!folded) {
        if (mine.length) {
          bodyItems = mine.map(draw);
        } else {
          contentHeight += emptyH;
          bodyItems = [loading(m) ? loadingRow(m) : cell(empty)];
        }
      }
      const items = [cell(head), ...guidance, ...bodyItems];
      const first = folded ? -1 : mine.findIndex(r => r.w.active);
      if (first >= 0) this.activeAt = before + 1 + guidance.length + first;
      before += items.length;
      return items;
    });
    this.listContentHeight = contentHeight + Math.max(0, allItems.length - 1) * rowGap;
    return allItems;
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one. When the row is full, it
  // and the name both start from their text's width and give way in proportion.
  gitTail(g, tree, name, t, compact = false, hairline = false) {
    const raw = g.branch ?? "detached";
    const fullName = name.toLowerCase();
    const emoji = EMOJI.exec(name)?.[0];
    const label = emoji ? name.slice(emoji.length).trim().toLowerCase() : fullName;
    const same = (a) => {
      const text = a.toLowerCase();
      return text === fullName || text === label;
    };
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const where = [repo, branch].filter(Boolean).join(" \u00b7 ");
    return h_flex()
      .when(compact, (el) => el.flex_1().min_w(0).overflow_hidden())
      .when(!compact, (el) => el.flex_auto().min_w(where ? SIDE_MIN : 0))
      .gap(hairline ? 4 : 5)
      .justify_end()
      .items_center()
      .text_size(hairline ? HAIRLINE_SHAPES.fontSize.small : 11.5)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)));
  }

  hasRoomForSelectedGitTail() {
    const width = this.listWidth ?? sidebarWidth();
    return width >= SELECTED_GIT_MIN_WIDTH;
  }

  tokenBarLine(w, tree, on, tokenBar, t, hairline = false) {
    const mono = monoFont();
    // The true fraction: the bar is full only from 300,000 tokens.
    const fillPct = Math.max(0, Math.min(100, Math.round(tokenBar.fill * 10000) / 100));
    const barIndent = hairline
      ? (tree ? 36 : 22)
      : ((tree ? 35 : 20) + (on ? 7 : 8));
    const fillColor = tokenBar.level === "red"
      ? t.ansi1
      : tokenBar.level === "amber"
        ? t.ansi3
        : t.ansi2;
    const labelColor = tokenBar.level === "red"
      ? t.ansi1
      : tokenBar.level === "amber"
        ? t.ansi3
        : t.muted;
    return h_flex()
      .id(`space-tokens-${w.id}`)
      .w_full()
      .h(TOKEN_BAR_ROW_HEIGHT)
      .pl(barIndent)
      .pb(3)
      .gap(6)
      .items_center()
      .child(
        div()
          .flex_1()
          .min_w(0)
          .h(4)
          .rounded_full()
          .bg(t.border)
          .overflow_hidden()
          .when(fillPct > 0, (el) => el.child(div().h_full().rounded_full().bg(fillColor).w(`${fillPct}%`))),
      )
      .child(
        div()
          .flex_none()
          .min_w(30)
          .text_right()
          .font_family(mono)
          .text_size(10.5)
          .text_color(labelColor)
          .child(tokenBar.label),
      );
  }

  row({ w, i, g, tree }, t, rolePanelOpen, hairline = false) {
    const on = w.active;
    const coordinator = this.coordinators?.get(w.id) ?? null;
    const mono = monoFont();
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    const fill = color.startsWith("#")
      ? color
      : hairline
        ? (t[color] ?? t.accent ?? t.solid)
        : (MARK[color] ?? t[color] ?? t.accent);
    const tabCount = Array.isArray(w.tabs) ? w.tabs.length : 0;
    const stop = (_e, cx) => cx.stop_propagation();
    let rs = null;
    let running = false;
    let startEnabled = false;
    let startReady = false;
    let footerText = "";
    let footerIsError = false;
    if (on) {
      const roles = readSpaceRoles(shared, w.id);
      const reachable = this.isSpaceReachable(w);
      rs = this.roleSet.stateFor(w, roles, { reachable });
      running = this.roleSet.isRunning();
      startEnabled = this.roleSet.canStart(w, roles, { reachable });
      startReady = startEnabled && Boolean(rs.ready);
      if (rs.error) {
        footerText = rs.error;
        footerIsError = true;
      } else if (rs.startRefusal) {
        footerText = rs.startRefusal;
        footerIsError = true;
      } else if (rs.busy && rs.preview) {
        footerText = rs.preview;
      } else if (rolePanelOpen && rs.preview) {
        footerText = rs.preview;
      }
      if (footerText) {
        footerText = withCopied(rs, footerText);
      } else if (rolePanelOpen && rs.copiedFromButton && rs.handoffCopied) {
        footerText = "Handoff command copied";
      } else if (rolePanelOpen && rs.copiedFromButton && rs.roleModelsCopied) {
        footerText = "Role models copied";
      }
    }
    const tokenBar = coordinatorTokenBar(this.roleSet.coordinatorTokensFor(w.id));
    const baseHeight = hairline
      ? (on ? HAIRLINE_SELECTED_ROW_HEIGHT : HAIRLINE_SHAPES.rowHeight)
      : rowHeight({ tree });
    const tokenBarHeight = TOKEN_BAR_ROW_HEIGHT;
    const rowBaseHeight = baseHeight + (tokenBar ? tokenBarHeight : 0);
    const showGitTail = Boolean(g) && (!on || this.hasRoomForSelectedGitTail());
    let estimatedHeight = rowBaseHeight;
    if (on) {
      const rowKey = `${hairline ? "h" : "p"}:${w.id}:${Boolean(tokenBar)}:${footerText}`;
      if (this.activeRowKey !== rowKey) {
        this.activeRowKey = rowKey;
        this.activeRowHeight = footerText ? null : rowBaseHeight;
      }
      estimatedHeight = footerText ? (this.activeRowHeight ?? (rowBaseHeight + 28)) : rowBaseHeight;
      this.activeRowEstimatedHeight = estimatedHeight;
    }
    if (hairline) {
      const statusDotColor = t[w.status] ?? t.idle ?? t.dim;
      const el = v_flex()
        .relative()
        .id(`space-${w.id}`)
        .when(on, (el) => el.mx(HAIRLINE_SHAPES.padX).px(5).rounded(HAIRLINE_SHAPES.radius.card).border_1().bg(t.surface).border_color(t.border))
        .when(!on, (el) => el.px(16).rounded(HAIRLINE_SHAPES.radius.panel).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .when(!footerText, (el) => el.h(rowBaseHeight).justify_center())
        .when(Boolean(footerText), (el) => el.min_h(rowBaseHeight))
        .when(on && Boolean(footerText), (el) => el.on_size_change((size, cx) => {
          const h = Math.ceil(written(size?.height ?? 0));
          if (h > 0 && h !== this.activeRowHeight) {
            this.activeRowHeight = h;
            if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
            cx.notify();
          }
        }))
        .flex_none()
        .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
        .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
          div().absolute().left(0).right(0).h(2).bg(t.accent)
            .when(fromIndex < i, line => line.bottom(0))
            .when(fromIndex > i, line => line.top(0)),
        ))
        .on_mouse_down("left", () => {
          this.pressed = w.id;
          this.over = w.id;
        })
        .on_mouse_move((_e, cx) => {
          const source = spaces().find(s => s.id === this.pressed);
          const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
          if (this.pressed !== null && this.over !== over) {
            this.over = over;
            cx.notify();
          }
        })
        .on_mouse_up("left", (_e, cx) => {
          const from = this.pressed;
          const over = this.over;
          this.pressed = null;
          this.over = null;
          if (from !== null && over === w.id && from !== w.id) {
            const index = spaces().findIndex(s => s.id === w.id);
            if (index !== -1) run("space.move", { id: from, index: index + 1 });
          } else if (from === w.id) run("space.select", { id: w.id });
          cx.notify();
        })
        .on_mouse_down("right", () => this.menu(w))
        .child(
          h_flex()
            .h(on ? baseHeight - 2 : baseHeight)
            .gap(HAIRLINE_SHAPES.gap)
            .items_center()
            .when(Boolean(tree), el => el.pl(18).child(coordinator
              ? coordinatorBadge(`space-coordinator-${w.id}`, 12, on ? t.foreground : t.muted, coordinator.tip)
              : svg("mods/workspace-chrome/branch.svg").size(12).flex_none().text_color(t.dim)))
            .when(!tree, el => el.child(coordinator
              ? coordinatorTile(`space-coordinator-${w.id}`, 16, fill, t, coordinator.tip)
              : h_flex().size(16).flex_none().rounded(HAIRLINE_SHAPES.radius.chip).bg(fill).items_center().justify_center().text_size(10).font_bold().text_color(tokenInk(fill, t)).child(spaceAvatar(w.name))))
            .child(
              div()
                .flex_initial()
                .min_w(on && !showGitTail ? 0 : SIDE_MIN)
                .truncate()
                .text_size(HAIRLINE_SHAPES.fontSize.body)
                .when(on, (el) => el.font_semibold().text_color(t.foreground))
                .when(!on, (el) => el.font_normal().text_color(t.muted))
                .child(w.name),
            )
            .child(showGitTail ? this.gitTail(g, tree, w.name, t, on, true) : div().flex_1().min_w(0))
            .child(div().size(HAIRLINE_SHAPES.dot).flex_none().rounded(HAIRLINE_SHAPES.radius.dot).bg(statusDotColor))
            .child(
              div()
                .flex_none()
                .when(!on, (el) => el.min_w(12).text_right())
                .font_family(mono)
                .text_size(HAIRLINE_SHAPES.fontSize.small)
                .text_color(t.dim)
                .child(String(tabCount)),
            )
            .when(on, (el) =>
              el.child(
                h_flex()
                  .flex_none()
                  .items_center()
                  .gap(4)
                  .child(
                    div()
                      .id("role-set-toggle")
                      .h(HAIRLINE_SHAPES.controlHeight)
                      .px(7)
                      .rounded(HAIRLINE_SHAPES.radius.control)
                      .border_1()
                      .flex()
                      .items_center()
                      .justify_center()
                      .text_size(HAIRLINE_SHAPES.fontSize.small)
                      .font_medium()
                      .cursor_pointer()
                      .when(rolePanelOpen, (b) => b.bg(t.selected).border_color(t.input).text_color(t.foreground).hover((s) => s.bg(t.hover)))
                      .when(!rolePanelOpen, (b) => b.bg(t.raised).border_color(t.input).text_color(t.foreground).hover((s) => s.bg(t.hover)))
                      .tooltip(rolePanelOpen ? "Hide role models" : "Set role models for this space")
                      .on_mouse_down("left", stop)
                      .on_mouse_up("left", stop)
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        this.toggleRoleSet();
                      })
                      .child("Set"),
                  )
                  .child(
                    div()
                      .id("role-set-start")
                      .h(HAIRLINE_SHAPES.controlHeight)
                      .px(8)
                      .rounded(HAIRLINE_SHAPES.radius.control)
                      .flex()
                      .items_center()
                      .justify_center()
                      .text_size(HAIRLINE_SHAPES.fontSize.small)
                      .font_semibold()
                      .when(startReady, (b) =>
                        b.bg(t.solid).text_color(t.solid_foreground).cursor_pointer().hover((s) => s.opacity(0.9)),
                      )
                      .when(startEnabled && !startReady, (b) =>
                        b.bg(t.raised).border_1().border_color(t.input).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover)),
                      )
                      .when(!startEnabled, (b) =>
                        b.bg(t.raised).border_1().border_color(t.border).text_color(t.dim).opacity(0.45).cursor_not_allowed(),
                      )
                      .tooltip(withCopied(rs, rs?.busy && rs?.preview ? rs.preview : running ? "Starting roles…" : rs?.error ? rs.error : rs?.startRefusal ? rs.startRefusal : rs?.preview ? rs.preview : "Start set roles in this space"))
                      .on_mouse_down("left", stop)
                      .on_mouse_up("left", stop)
                      .when(startEnabled, (b) =>
                        b.on_click((_e, cx) => {
                          cx.stop_propagation();
                          this.startRoleSet(w, cx);
                        }),
                      )
                      .child(running ? "Starting…" : "Start"),
                  ),
              ),
            ),
        )
        .when(Boolean(tokenBar), (el) => el.child(this.tokenBarLine(w, tree, on, tokenBar, t, true)))
        .when(Boolean(footerText), (el) =>
          el.child(
            div()
              .id("role-set-preview")
              .w_full()
              .pt(4)
              .pb(4)
              .border_t_1()
              .border_color(t.border)
              .text_size(HAIRLINE_SHAPES.fontSize.small)
              .text_color(footerIsError ? t.ansi1 : t.muted)
              .tooltip(footerText)
              .on_mouse_down("left", stop)
              .on_mouse_up("left", stop)
              .child(footerText),
          ),
        );
      return { el, height: estimatedHeight };
    }
    const el = v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(9)
      .when(!footerText, (el) => el.h(rowBaseHeight).justify_center())
      .when(Boolean(footerText), (el) => el.min_h(rowBaseHeight))
      .when(on && Boolean(footerText), (el) => el.on_size_change((size, cx) => {
        const h = Math.ceil(written(size?.height ?? 0));
        if (h > 0 && h !== this.activeRowHeight) {
          this.activeRowHeight = h;
          if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
          cx.notify();
        }
      }))
      .flex_none()
      .rounded(10)
      .border_1()
      .when(on, (el) => el.bg(t.selected).border_color(t.accent))
      .when(!on, (el) => el.border_color(t.chrome).hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .child(
        h_flex()
          .h(baseHeight - 2)
          .gap(on ? 7 : 8)
          .items_center()
          .when(Boolean(tree), el => el.pl(22).child(coordinator
            ? coordinatorBadge(`space-coordinator-${w.id}`, 13, t.foreground, coordinator.tip, { round: true })
            : svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim)))
          .when(!tree, el => el.child(coordinator
            ? coordinatorTile(`space-coordinator-${w.id}`, 20, fill, t, coordinator.tip, { round: true })
            : h_flex().size(20).flex_none().rounded_full().bg(fill).items_center().justify_center().text_size(10).font_bold().text_color(avatarInk(fill)).child(spaceAvatar(w.name))))
          .child(
            div()
              .flex_initial()
              .min_w(on && !showGitTail ? 0 : SIDE_MIN)
              .truncate()
              .text_size(12.5)
              .when(on, (el) => el.font_semibold())
              .when(!on, (el) => el.font_medium())
              .text_color(t.foreground)
              .child(w.name),
          )
          .when(on && w.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
          .when(on && (w.status === "blocked" || w.status === "done"), el => el.child(div().size(7).flex_none().rounded_full().bg(t[w.status])))
          .child(showGitTail ? this.gitTail(g, tree, w.name, t, on) : div().flex_1().min_w(0))
          .child(
            div()
              .flex_none()
              .px(6)
              .py(1)
              .rounded_full()
              .bg(t.raised)
              .font_family(mono)
              .text_size(10)
              .text_color(t.foreground)
              .child(String(tabCount)),
          )
          .when(!on && w.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
          .when(!on && (w.status === "blocked" || w.status === "done"), el => el.child(div().size(7).flex_none().rounded_full().bg(t[w.status])))
          .when(!on && w.status !== "working" && w.status !== "blocked" && w.status !== "done", el => el.child(div().size(7).flex_none().rounded_full().bg(t.idle ?? t.dim)))
          .when(on, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .items_center()
                .gap(2)
                .p(2)
                .rounded_full()
                .bg(t.canvas)
                .border_1()
                .border_color(t.border)
                .child(
                  div()
                    .id("role-set-toggle")
                    .h(18)
                    .px(7)
                    .rounded_full()
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(10)
                    .font_semibold()
                    .cursor_pointer()
                    .when(rolePanelOpen, (b) => b.bg(t.raised).text_color(t.foreground))
                    .when(!rolePanelOpen, (b) => b.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                    .tooltip(rolePanelOpen ? "Hide role models" : "Set role models for this space")
                    .on_mouse_down("left", stop)
                    .on_mouse_up("left", stop)
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.toggleRoleSet();
                    })
                    .child("Set"),
                )
                .child(
                  div()
                    .id("role-set-start")
                    .h(18)
                    .px(7)
                    .rounded_full()
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(10)
                    .font_semibold()
                    .when(startReady, (b) =>
                      b.bg(t.solid).text_color(t.solid_foreground).cursor_pointer().hover((s) => s.opacity(0.9)),
                    )
                    .when(startEnabled && !startReady, (b) =>
                      b.bg(t.raised).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover)),
                    )
                    .when(!startEnabled, (b) =>
                      b.text_color(t.dim).opacity(0.45).cursor_not_allowed(),
                    )
                    .tooltip(withCopied(rs, rs?.busy && rs?.preview ? rs.preview : running ? "Starting roles…" : rs?.error ? rs.error : rs?.startRefusal ? rs.startRefusal : rs?.preview ? rs.preview : "Start set roles in this space"))
                    .on_mouse_down("left", stop)
                    .on_mouse_up("left", stop)
                    .when(startEnabled, (b) =>
                      b.on_click((_e, cx) => {
                        cx.stop_propagation();
                        this.startRoleSet(w, cx);
                      }),
                    )
                    .child(running ? "Starting…" : "Start"),
                ),
            ),
          ),
      )
      .when(Boolean(tokenBar), (el) => el.child(this.tokenBarLine(w, tree, on, tokenBar, t)))
      .when(Boolean(footerText), (el) =>
        el.child(
          div()
            .id("role-set-preview")
            .w_full()
            .pt(4)
            .pb(5)
            .border_t_1()
            .border_color(t.border)
            .text_size(11)
            .text_color(footerIsError ? t.ansi1 : t.muted)
            .tooltip(footerText)
            .on_mouse_down("left", stop)
            .on_mouse_up("left", stop)
            .child(footerText),
        ),
      );
    return { el, height: estimatedHeight };
  }

  // The set coordinator of each space (../_lib/coordinator.js), with its tooltip. Reads terminals()
  // once, so a label change or the end of the terminal draws again at the next change of the terminal
  // list; panes() only when one is set.
  setCoordinators(sp) {
    const found = coordinatorsBySpace(terminals());
    const out = new Map();
    if (!found.size) return out;
    const ps = panes();
    for (const space of sp) {
      const terminal = found.get(space.id);
      if (!terminal) continue;
      const tabId = coordinatorTabId(space, terminal, ps);
      const tab = space.tabs?.find((x) => x.id === tabId);
      out.set(space.id, { terminal, tip: coordinatorTooltip(terminal, tab?.name ?? null) });
    }
    return out;
  }

  compact({ w, i }, t, hairline = false) {
    // A set coordinator: a C badge in the corner of the cell, the number stays (it names the space here).
    const coordinator = this.coordinators?.get(w.id) ?? null;
    const badge = (cell) => cell
      .tooltip(coordinator.tip)
      .child(div().absolute().top(0).left(0).child(coordinatorBadge(`space-coordinator-${w.id}`, 12, w.active ? t.foreground : t.muted, null, { round: !hairline })));
    if (hairline) {
      return railCell(h_flex()
        .id(`space-${w.id}`)
        .relative()
        .w(RAIL_CELL)
        .h(26)
        .rounded(HAIRLINE_SHAPES.radius.control)
        .border_1()
        .justify_center()
        .items_center()
        .when(w.active, (el) => el.bg(t.surface).border_color(t.border))
        .when(!w.active, (el) => el.border_color(t.chrome).hover((s) => s.bg(t.hover)))
        .on_click(() => run("space.select", { id: w.id }))
        .child(div().text_color(w.active ? t.foreground : t.muted).child(String(i + 1)))
        .child(div().absolute().right(5).text_color(tone(t, w.status)).child(glyph(w.status)))
        .when(Boolean(coordinator), badge));
    }
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(RAIL_CELL)
      .h(26)
      .rounded_full()
      .border_1()
      .justify_center()
      .items_center()
      .when(w.active, (el) => el.bg(t.selected).border_color(t.accent))
      .when(!w.active, (el) => el.border_color(t.chrome).hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: w.id }))
      .child(div().text_color(w.active ? t.foreground : t.muted).child(String(i + 1)))
      .child(div().absolute().right(5).text_color(tone(t, w.status)).child(glyph(w.status)))
      .when(Boolean(coordinator), badge));
  }

  toggleFavoriteForSpace(space, cx) {
    if (!space) return;
    const machineModels = this.roleSet.modelsForMachine(space.machine ?? null);
    const roles = readSpaceRoles(shared, space.id, machineModels);
    const outcome = toggleFavorite(shared, setShared, roles);
    if (outcome.action === "full") {
      notify({
        title: "Role models",
        body: `Favorites limit reached (${MAX_FAVORITES}). Remove a favorite first.`,
        level: "warning",
      });
    }
    cx?.notify?.();
  }

  renderRoleSetPopover() {
    const t = theme();
    const p = props() ?? {};
    const role = roleById(p.role);
    const spaceId = typeof p.spaceId === "string" ? p.spaceId : null;
    if (!role || !spaceId) return div().id("role-popover-empty");
    const space = spaces().find((s) => s.id === spaceId) ?? null;
    const spaceMachine = space?.machine ?? null;
    const machineModels = this.roleSet.modelsForMachine(spaceMachine);
    const roles = readSpaceRoles(shared, spaceId, machineModels);
    return renderRoleSetPopoverBody({
      t,
      mono: monoFont(),
      spaceId,
      spaceMachine,
      role,
      roles,
      machineModels,
      sample: false,
      roleSet: this.roleSet,
      shared,
      setShared,
      api: ROLE_SET_PANEL_API,
    })
      .track_focus(this.popoverFocus)
      .on_key_down((e) => {
        if (e.key === "escape") {
          roleSetPopover.closeOverlayState(p.overlay);
          closeOverlay(p.overlay);
        }
      });
  }

  renderDropdown() {
    const p = props() ?? {};
    const space = spaces().find((s) => s.id === p.spaceId);
    if (!space) return div().id("role-dropdown-empty");
    const spaceMachine = space.machine ?? null;
    const machineModels = this.roleSet.modelsForMachine(spaceMachine);
    const common = { t: theme(), spaceMachine, machineModels, api: ROLE_SET_PANEL_API };
    const closeSelf = () => {
      roleSetPopover.closeOverlayState(p.overlay);
      closeOverlay(p.overlay);
    };
    const body = p.accountFamily
      ? renderAccountPopoverBody({
          ...common, family: p.accountFamily, onPick: (account) => roleSetPopover.pickAccount(p.overlay, account),
        })
      : renderFavoritesPopoverBody({
          ...common, mono: monoFont(), spaceId: space.id, roles: readSpaceRoles(shared, space.id, machineModels),
          sample: false, roleSet: this.roleSet, shared, setShared, onSelectClose: closeSelf,
        });
    return body.track_focus(this.popoverFocus).on_key_down((e) => {
      if (e.key === "escape") closeSelf();
    });
  }

  openAccount(space, choice, e, cx) {
    // The sidebar owns the waiting pick, not the popup which closes on selection.
    roleSetPopover.openAccountPopover(space, choice, e, cx, (account) => {
      const helper = helperCommandFromLayout(layout(), MOD_NAME);
      this.roleSet.requestAccount({
        space, family: choice.family, account, owner: this.roleSetOwner, helper,
        isCurrent: () => {
          const live = spaces().find((s) => s.active);
          return live?.id === space.id && (live.machine ?? null) === (space.machine ?? null)
            && this.isRolePanelOpen() && !narrow() && this.isSpaceReachable(live)
            && helperCommandFromLayout(layout(), MOD_NAME) === helper;
        },
      });
    });
  }

  render(cx) {
    if (this.isRoleSetPopover) return this.renderRoleSetPopover();
    if (this.isDropdown) return this.renderDropdown();
    const t = theme();
    const tree = layout();
    const collapsed = narrow();
    const rolePanelOpen = this.isRolePanelOpen();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const activeSpace = sp.find(p => p.active) ?? null;
    const showInlinePanel = rolePanelOpen && !collapsed && Boolean(activeSpace);
    const openOverlaySpaceId = roleSetPopover.activeSpaceId();
    if ((!showInlinePanel || (openOverlaySpaceId && openOverlaySpaceId !== activeSpace?.id)) && !checking()) {
      roleSetPopover.closeActive();
    }
    const activeRoles = activeSpace ? readSpaceRoles(shared, activeSpace.id) : {};
    const activeReachable = activeSpace ? this.isSpaceReachable(activeSpace) : true;
    if (!checking()) {
      const helper = helperCommandFromLayout(tree, MOD_NAME);
      this.roleSet.syncModels({
        open: showInlinePanel,
        space: showInlinePanel ? activeSpace : null,
        helper,
        reachable: activeReachable,
        owner: this.roleSetOwner,
      });
      this.roleSet.syncPanel({
        open: showInlinePanel,
        space: activeSpace,
        roles: activeRoles,
        helper,
        reachable: activeReachable,
        owner: this.roleSetOwner,
      });
    }
    const activeMachineModels = showInlinePanel && activeSpace ? this.roleSet.modelsForMachine(activeSpace.machine) : null;
    const activePanelRoles = showInlinePanel && activeSpace ? readSpaceRoles(shared, activeSpace.id, activeMachineModels) : {};
    const liveMachines = machines();
    const gone = deletedSpacePredicate(sp, liveMachines);
    const colors = shared("space.colors") ?? {};
    const kept = Object.fromEntries(Object.entries(colors).filter(([id]) => !gone?.(id)));
    let changed = Object.keys(kept).length !== Object.keys(colors).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    if (!checking()) this.roleSet.pruneCoordinatorTokens(sp, liveMachines);
    // Subscribe this render to window() snapshot updates as well as reading live focus during drags.
    window();
    const hairline = isHairline();
    if (this.panelLook !== null && this.panelLook !== hairline) {
      this.panelHeight = null;
      this.panelTitleHeight = null;
      this.stopResizeWatch();
      this.resizing = null;
      this.handleHovered = false;
    }
    this.panelLook = hairline;
    if (!showInlinePanel) {
      this.panelHeight = null;
      this.panelTitleHeight = null;
    }
    this.coordinators = this.setCoordinators(sp);
    const list = this.grouped(t, collapsed, rolePanelOpen, hairline);
    const rowGap = hairline ? HAIRLINE_ROW_GAP : ROW_GAP;
    const listOpenPad = hairline ? 4 : 6;
    const listMaxH = Math.max(0, this.listContentHeight + listOpenPad);
    const oneSelectedRowH = (this.activeRowEstimatedHeight ?? 30) + listOpenPad;
    const listMinH = Math.min(listMaxH, oneSelectedRowH);
    const metrics = rolePanelMetrics(hairline, this.panelTitleHeight);
    this.lastListMinH = listMinH;
    this.lastPanelChrome = metrics.chrome;
    const dragContext = this.dragContextKey(tree, activeSpace, hairline);
    const panelMeasured = this.hasCurrentPanelMeasurements();
    if (!panelMeasured) {
      this.handleHovered = false;
    }
    if (this.resizing) {
      const dragActiveOk = this.syncDragWindowActive(this.resizing);
      if (!dragActiveOk || shouldCancelRolePanelDrag(this.resizing, {
        windowActive: dragActiveOk,
        panelOpen: showInlinePanel,
        combinedScroll: false,
        naturalPanelHeight: this.panelHeight,
        titleHeight: this.panelTitleHeight,
        contextKey: dragContext,
      })) {
        this.stopResizeWatch();
        this.resizing = null;
        this.handleHovered = false;
      }
    }
    if (!showInlinePanel && this.handleHovered) {
      this.handleHovered = false;
    }
    const layoutFor = (savedHeight) => computeRolePanelLayout({
      bodyHeight: this.bodyHeight,
      listMinHeight: listMinH,
      naturalPanelHeight: this.panelHeight,
      savedHeight,
      minPanelHeight: metrics.minPanelHeight,
      panelChrome: metrics.chrome,
    });
    let panelLayout = layoutFor(this.resizing ? this.resizing.currentHeight : shared(PANEL_HEIGHT_KEY));
    if (this.resizing && showInlinePanel && panelLayout.combinedScroll) {
      // A preview that needs the combined scroll ends the drag, and this frame draws the saved height.
      panelLayout = layoutFor(shared(PANEL_HEIGHT_KEY));
      this.stopResizeWatch();
      this.resizing = null;
      this.handleHovered = false;
    }
    const combinedScroll = showInlinePanel && panelLayout.combinedScroll;
    const handleLayoutKey = `${hairline}:${this.bodyHeight}:${panelLayout.panelHeight}:${combinedScroll}:${panelMeasured}`;
    if (!this.resizing && this.lastHandleLayoutKey !== handleLayoutKey) {
      this.lastHandleLayoutKey = handleLayoutKey;
      this.handleHovered = false;
    }
    if (combinedScroll && (this.resizing || this.handleHovered)) {
      this.stopResizeWatch();
      this.resizing = null;
      this.handleHovered = false;
    }
    // Bring the active space into view when it, its place in the list, or the scroll mode changes; a row already in view stays put.
    const active = activeSpace?.id;
    if (active !== this.revealed || this.activeAt !== this.revealedAt || combinedScroll !== this.revealedCombined) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      this.revealedCombined = combinedScroll;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }

    const openRole = activeSpace ? roleSetPopover.openRoleFor(activeSpace.id) : null;
    const favoritesOpen = activeSpace ? roleSetPopover.isFavoritesOpenFor(activeSpace.id) : false;
    const activeFavorites = showInlinePanel ? readFavorites(shared) : [];
    const activeRoleState = showInlinePanel && activeSpace
      ? this.roleSet.stateFor(activeSpace, activeRoles, { reachable: activeReachable })
      : null;
    const lookAtRender = hairline;
    const rolePanelEl = showInlinePanel
      ? renderRoleSetPanel({
        t,
        mono: monoFont(),
        space: activeSpace,
        roles: activePanelRoles,
        openRole,
        favorites: activeFavorites,
        favoritesOpen,
        openAccount: roleSetPopover.openAccountFor(activeSpace.id),
        accountState: this.roleSet.accountState(activeSpace.machine),
        onAccountMouseDown: (spTarget, choice, e, evCx) => this.openAccount(spTarget, choice, e, evCx),
        machineModels: activeMachineModels,
        tableRoles: activeRoleState?.tableRoles ?? null,
        sample: false,
        shared,
        onTileMouseDown: (spTarget, role, e, evCx) => roleSetPopover.openPopover(spTarget, role, e, evCx),
        onStarClick: (spTarget, evCx) => this.toggleFavoriteForSpace(spTarget, evCx),
        onFavoritesMouseDown: (spTarget, e, evCx) => roleSetPopover.openFavoritesPopover(spTarget, e, evCx, { hasItems: readFavorites(shared).length > 0 }),
        canCopyAll: this.roleSet.canCopyAll(activeSpace, activeRoles, { reachable: activeReachable }),
        canCopySubagents: this.roleSet.canCopySubagents(activeSpace, activeRoles, { reachable: activeReachable }),
        handoffCopied: Boolean(activeRoleState?.handoffCopied),
        roleModelsCopied: Boolean(activeRoleState?.roleModelsCopied),
        onCopyAllClick: (spTarget, evCx) => this.copyRoleSet(spTarget, evCx, "all"),
        onCopySubagentsClick: (spTarget, evCx) => this.copyRoleSet(spTarget, evCx, "subagents"),
        height: panelLayout.panelScrolls ? panelLayout.panelHeight : null,
        scroll: panelLayout.panelScrolls,
        scrollHandle: this.panelScroll,
        onNaturalHeightChange: (size, sizeCx) => {
          if (this.panelLook !== lookAtRender) return;
          const contentH = Math.ceil(written(size?.height ?? 0));
          const h = contentH > 0 ? contentH + PANEL_BORDER_PX : 0;
          if (h > 0 && h !== this.panelHeight) {
            this.panelHeight = h;
            sizeCx.notify();
          }
        },
        onTitleHeightChange: (size, sizeCx) => {
          if (this.panelLook !== lookAtRender) return;
          const h = Math.ceil(written(size?.height ?? 0));
          if (h > 0 && h !== this.panelTitleHeight) {
            this.panelTitleHeight = h;
            sizeCx.notify();
          }
        },
        api: ROLE_SET_PANEL_API,
      })
      : null;

    const inlinePanel = showInlinePanel
      ? (combinedScroll
        ? v_flex()
          .id("role-set-wrap")
          .flex_none()
          .w_full()
          .when(hairline, (h) => h.px(HAIRLINE_SHAPES.padX))
          .pt(listOpenPad + metrics.topGap)
          .child(rolePanelEl)
        : v_flex()
          .id("role-set-wrap")
          .relative()
          .flex_none()
          .w_full()
          .pb(metrics.bottomPad)
          .child(div().flex_none().w_full().h(metrics.topGap))
          .child(
            v_flex()
              .w_full()
              .px(hairline ? HAIRLINE_SHAPES.padX : 8)
              .child(rolePanelEl),
          )
          .child(this.renderResizeHandle(t, metrics, panelLayout, panelMeasured, dragContext)))
      : null;

    const bodyEl = v_flex()
      .id("spaces-body")
      .flex_1()
      .min_h(0)
      .on_size_change((size, sizeCx) => {
        const width = size?.width != null ? written(size.width) : null;
        const height = size?.height != null ? Math.floor(written(size.height)) : null;
        const widthChanged = width !== null && width !== this.listWidth;
        const heightChanged = height !== null && height !== this.bodyHeight;
        if (widthChanged) this.listWidth = width;
        if (heightChanged) this.bodyHeight = height;
        if ((widthChanged || heightChanged) && this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
        if (widthChanged || heightChanged) sizeCx.notify();
      });

    if (combinedScroll) {
      bodyEl.child(
        v_flex()
          .id("spaces-combined-scroll")
          .flex_1()
          .min_h(0)
          .px(hairline ? 0 : 10)
          .pb(metrics.bottomPad)
          .gap(rowGap)
          .overflow_y_scrollbar()
          .mode("always")
          .track_scroll(this.scroll)
          .on_mouse_up("left", (_e, upCx) => { this.pressed = null; upCx.notify(); })
          .children(list)
          .child(inlinePanel),
      );
    } else {
      const listEl = v_flex()
        .id("spaces-list-scroll")
        .flex_1()
        .min_h(0)
        .gap(rowGap)
        .when(showInlinePanel, (el) => el.px(hairline ? 0 : 10).pb(listOpenPad))
        .when(!showInlinePanel, (el) => el.px(collapsed || hairline ? 0 : 10).pb(14))
        .overflow_y_scrollbar()
        .mode("always")
        .track_scroll(this.scroll)
        // A block above (another mod's) growing, or the window resizing, shrinks this list and can push the active space out.
        .on_size_change((_size, sizeCx) => {
          if (this.activeAt >= 0) {
            this.scroll.scroll_to_item(this.activeAt);
            sizeCx.notify();
          }
        })
        .on_mouse_up("left", (_e, upCx) => { this.pressed = null; upCx.notify(); })
        .children(list);
      bodyEl.child(listEl).when(Boolean(inlinePanel), (el) => el.child(inlinePanel));
    }

    const root = hairline
      ? v_flex().size_full().min_h(0).bg(t.chrome).text_size(HAIRLINE_SHAPES.fontSize.body)
        .child(h_flex().h(26).flex_none().pl(16).pr(10).items_center().justify_between().text_size(HAIRLINE_SHAPES.fontSize.label).font_semibold().text_color(t.dim)
          .when(collapsed, el => el.pl(0).pr(0).justify_center())
          .when(!collapsed, el => el.child("SPACES"))
          .child(div().id("space-new").size(HAIRLINE_SHAPES.controlHeight).flex_none().flex().items_center().justify_center().rounded(HAIRLINE_SHAPES.radius.control).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => run("space.new")).child(svg("mods/workspace-chrome/plus.svg").size(12))))
        .child(bodyEl)
      : v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
        .child(h_flex().h(30).flex_none().pl(16).pr(10).items_center().justify_between().text_size(11).font_semibold().text_color(t.muted)
          .when(collapsed, el => el.pl(0).pr(0).justify_center())
          .when(!collapsed, el => el.child("Spaces"))
          .child(div().id("space-new").size(24).flex_none().flex().items_center().justify_center().rounded_full().hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => run("space.new")).child(svg("mods/workspace-chrome/plus.svg").size(13))))
        .child(bodyEl);

    const cancelPress = (_e, downCx) => {
      downCx.stop_propagation();
      this.cancelResize(downCx);
    };
    return root
      .id("spaces-root")
      .relative()
      .on_mouse_move((e, moveCx) => {
        if (this.resizing) this.handleResizeMove(e, moveCx);
      })
      .on_mouse_up("left", (_e, upCx) => {
        if (this.resizing) this.finishResize(upCx);
      })
      .on_mouse_down_out((_e, outCx) => {
        if (this.resizing) this.cancelResize(outCx);
      })
      .on_hover((hovered, hoverCx) => {
        if (!hovered && this.resizing) this.finishResize(hoverCx);
      })
      .when(Boolean(this.resizing), (el) =>
        el.child(
          div()
            .id("role-panel-drag-shield")
            .absolute()
            .inset(0)
            .cursor_row_resize()
            .on_mouse_down("left", cancelPress)
            .on_mouse_down("right", cancelPress)
            .on_mouse_down("middle", cancelPress)
            .on_mouse_move((e, moveCx) => {
              moveCx.stop_propagation();
              this.handleResizeMove(e, moveCx);
            })
            .on_mouse_up("left", (_e, upCx) => {
              upCx.stop_propagation();
              this.finishResize(upCx);
            }),
        ),
      );
  }
}
