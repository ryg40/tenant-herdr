// Overview: every agent by what needs you, and the machines they run on, as the earlier app's Overview page
// shows them. One folder, three views by props.view:
//   "entry"  the sidebar entry: the pulse icon, "Overview" and a red count of the agents that need
//            you (no badge at zero). Click rules (rail.js): open panel -> hide it; closed with an
//            alert -> focus the first pane in the Needs you queue and open the panel; closed with
//            no alert -> open the panel. An open in a folded sidebar (< 160 px) also unfolds it.
//   "panel"  the Overview itself (also without props), in the left rail above `sidebar-lists`, as
//            high as its content up to half of the list area, and not into the height that the
//            lists need except for its floor, its head and about a row (rail.js fitCommand); in
//            older layouts over `sidebar-lists` in a stack, or in the right rail.
//   "hosts"  the Hosts component of the left rail: a card for each machine, with its agents, CPU,
//            memory and ports.
// Agents, spaces and panes come from the herdr module, CPU and memory from /proc through
// readTextFile on Linux (proc.js) or from sysctl, vm_stat and iostat through exec on macOS
// (macos.js), ports from the shared state "live-ports". `hc read` reads the last screen lines of
// a blocked agent (excerpt.js).
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { agents, terminals, panes, spaces, machines, layout, props, run, theme, shared, setShared, settings, readTextFile, checking, notify, exec } from "herdr";
import { rowsOf, sections, track, withSince, age, sectionOf, readChanged } from "./sections.js";
import { toRead, readArgs, excerptOf, excerptLines, current, SCREEN_MS, READ_TIMEOUT } from "./excerpt.js";
import { hostList, hostLabel, hostKey, agentsLine } from "./hosts.js";
import { cpuTimes, cpuPercent, memory } from "./proc.js";
import { MAC_STATS_SCRIPT, MAC_TIMEOUT_MS, parseMacStats, missingShError } from "./macos.js";
import { PANEL_ID, pathTo, panelBlock, hostsBlock, isShown, anyShown, toggle, closeOwn, closeOnFocus, narrowSidebar, panelInSidebar, entryClick, unfoldWidth, ownPanel, fitCommand, listsNeed } from "./rail.js";
import { SAMPLE } from "./sample.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../_lib/look.js";

const MOD = "overview";
const alpha = (hex, aa) => (typeof hex === "string" && hex.length === 7 ? hex + aa : hex);
const monoFont = () => {
  try {
    const f = settings()?.font_family;
    if (typeof f === "string" && f) return f;
  } catch { /* settings unavailable */ }
  return "JetBrains Mono";
};
/** CPU and memory: at most one reading per machine every 5 s, and only while a Hosts block shows. */
const READ_MS = 5000;
/** An earlier CPU reading older than this is no base for a percent (the Hosts block was hidden). */
const STALE_MS = 15000;
/** A new copy (also after a reload) reads nothing in this time (ms) after its init. */
const START_MS = 5000;
/** The owner of the reads ticks each second, hidden or not; one without a tick in this time (ms) is gone. */
const OWNER_MS = 2500;
/**
 * A machine's /proc read mark older than this (ms) counts as ended, so a read whose task a closed
 * copy left behind does not block its machine for good. 75 s is a heuristic bound taken from the
 * app's command deadlines, not a proven maximum: on another machine the read runs
 * `hc exec --timeout 30` under a 35 s kill, once more with `cmd` when `cat` cannot start
 * (src/mods.rs: read_remote, run_remote_with_limit), but the app gives no end-to-end deadline and
 * no cancel for a remote read, and readTextFile has no timeout. On this computer it is a plain read
 * of a /proc file (mod_files::read), with no limit in the source.
 * Known limit: a read thread that stalls past 75 s can overlap the next read of its machine. That
 * repeats both file reads of a round (/proc/stat and /proc/meminfo; on another machine one more
 * `cat` run for each); the token check (read) keeps the old reading out of the cards.
 */
const HOST_READ_MS = 75000;

// What the panel and Hosts copies read and found: the excerpts of blocked agents (address →
// {seq, lines}), the reads that run (address → a token of the read), when each agent's screen was
// last read, the blocked agents that wait for a read (longest first), each machine's load, the time
// of the last /proc round, and a count of the changes. Times are ms of performance.now(), a
// monotonic clock.
const newHub = () => ({ owner: null, beat: -Infinity, excerpts: new Map(), busy: new Map(), screenAt: new Map(), queue: [], load: {}, lastRead: -Infinity, version: 0 });
// No copy knows its own layout block (props() is all it gets), so it cannot test its own block for
// "shown". So the copies of one source version share one hub in module scope (the engine shares
// module scope between copies), one copy (the owner) makes every read (the screens while any panel
// block shows, /proc while any Hosts block shows), and every copy draws from the hub: two copies
// never read one agent or one machine twice.
// Known limit: a save of the mod's files is a new source version with a new hub. A /proc read of
// the old version can still run, so the new version can start a second read of that machine: both
// /proc files are read again (on another machine one more `cat` run for each). The old read writes
// at most into the old hub, which no new copy draws.
const HUB = newHub();
// Counts the open clicks of the entry copies. A panel copy that sees a new count shows only Needs
// you when an agent needs the owner, else every section (see renderPanel).
let OPENS = 0;
/** The panel fits its height this long (ms) after a size report or a new need of the lists: once for a frame. */
const FIT_MS = 50;
/** From this width a row is one line with columns; narrower, branch, machine and age go on its second line. */
const WIDE = 560;
/** Below this width (the ~260-300 px left rail), narrow rows tighten indent and put age on line 1. */
const COMPACT = 320;
// on_size_change reports window pixels; WIDE is a length of the mod, which the app multiplies by
// the person's zoom. The measured width of the panel goes through this before it meets WIDE.
const zoomOf = () => {
  const zoom = settings()?.zoom;
  return typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
};
const designed = (px) => px / zoomOf();
const own = (name) => `mods/${MOD}/${name}.svg`;
const chrome = (name) => `mods/workspace-chrome/${name}.svg`;

// Memory usage percentage (0..100), or null when unknown or invalid.
const memPercent = (mem) => (
  mem && typeof mem.used === "number" && typeof mem.total === "number"
    && Number.isFinite(mem.used) && Number.isFinite(mem.total) && mem.total > 0
    ? Math.max(0, Math.min(100, (100 * mem.used) / mem.total))
    : null
);

// Clears a machine's cached path and readings on disconnect/reconnect so it is probed fresh next
// time, and bumps `epoch` so any earlier in-flight read drops its stale result.
function resetHost(st) {
  const had = st.cpu !== null || st.mem !== null || st.source !== null || st.prev !== null || st.error;
  st.prev = null;
  st.at = 0;
  st.cpu = null;
  st.mem = null;
  st.error = false;
  st.source = null;
  st.epoch += 1;
  return had;
}

// The head line's indicators, in the earlier app's order; each is left out at zero.
const STATS = [
  { id: "needs", words: "need you", color: "blocked", label: "Needs you" },
  { id: "working", words: "working", color: "working", label: "Working" },
  { id: "ready", words: "ready", color: "done", label: "Ready for review" },
];

// The agent's icon from the app's program table, as the shipped agents mod draws it.
function programIcon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// Needs you, working and ready are filled dots; idle (and an unknown status) a ring.
function dot(t, status, hairline = false) {
  const section = sectionOf(status);
  const sz = hairline ? S.dot : 7;
  if (section === "idle") return div().size(sz).flex_none().rounded_full().border(hairline ? 1 : 1.5).border_color(t.idle ?? t.dim);
  return div().size(sz).flex_none().rounded_full().bg({ needs: t.blocked, ready: t.done, working: t.working }[section]);
}

export default class Overview extends View {
  init(_props, cx) {
    const view = props()?.view;
    this.view = checking() ? "check" : view === "entry" || view === "hosts" ? view : "panel";
    this.filter = null;
    this.idleOpen = false;
    this.width = 260;
    if (this.view === "entry") {
      // What this copy's last open click changed (toggle's back state), for its next close click.
      this.back = null;
      // Earlier versions stored that record under "back"; it is no longer read. getItem first:
      // removeItem writes the store even for a missing key.
      try { if (localStorage.getItem("back") !== null) localStorage.removeItem("back"); } catch { /* no storage: nothing to drop */ }
      return;
    }
    this.scroll = ScrollHandle.new();
    if (this.view === "check") {
      this.wideScroll = ScrollHandle.new();
      this.hostsScroll = ScrollHandle.new();
      // The check runs no program: the blocked sample agent's screen is in sample.js.
      this.hub = newHub();
      for (const [address, text] of Object.entries(SAMPLE.screens)) {
        this.hub.excerpts.set(address, { seq: SAMPLE.agents.find((a) => a.address === address)?.seq ?? null, lines: excerptLines(text) });
      }
      return;
    }
    this.hub = HUB;
    this.started = performance.now();
    this.seen = this.hub.version;
    if (this.view === "panel") {
      // The open click that this copy last drew for: none yet, so its first draw counts as an open.
      this.opens = null;
      // The heights (window px) that the fit reads: the block, the part of it that shows the list,
      // and the list at its own height; the timer of the next fit; the lists' need of the last draw.
      this.sizes = { block: null, view: null, list: null };
      this.fitTask = null;
      this.need = null;
      // Each agent's last section and when it changed (ms), kept across restarts. readChanged keeps
      // only good entries; a record that had a bad one is written back without it.
      let stored = null;
      try { stored = localStorage.getItem("changed"); } catch { stored = null; }
      this.changed = readChanged(stored);
      if (stored !== null && JSON.stringify(this.changed) !== stored) localStorage.setItem("changed", JSON.stringify(this.changed));
    }
    cx.timer.every(1000, (cx) => this.tick(cx));
  }

  // The Overview block named in the entry's props, else "overview".
  panelId() {
    const id = props()?.panel;
    return typeof id === "string" && id ? id : PANEL_ID;
  }

  // The owner reads the blocked agents' screens while a panel block shows and the hosts' load while
  // a Hosts block shows, each at most every 5 s; every other copy draws what the owner found.
  tick(cx) {
    // Times by performance.now(): a wall clock set back does not stop the reads or make one come early.
    const now = performance.now();
    // A new copy, also after a reload, reads nothing in its first 5 s: a read just before the
    // reload is not repeated within 5 s.
    if (now - this.started >= START_MS && this.claim(now)) {
      this.readAll(now, cx);
      return;
    }
    // Another copy reads (or none yet): draw what it found since this copy last drew.
    if (this.seen !== this.hub.version) {
      this.seen = this.hub.version;
      cx.notify();
    }
  }

  readAll(now, cx) {
    // Hidden, a view reads nothing: no screen without a shown panel block, no host stats without a
    // shown Hosts block. Any shown block of the view counts, not only the first: no copy can tell
    // which block is its own.
    const tree = layout();
    if (anyShown(tree, panelBlock(MOD))) this.readScreens(now, cx);
    const hostsShown = anyShown(tree, hostsBlock(MOD));
    const hasLoad = Object.keys(this.hub.load).length > 0;
    const due = hostsShown && now - this.hub.lastRead >= READ_MS;
    if (!due) {
      // Even between read ticks or while Hosts is hidden, track link drops/reconnects so a
      // reconnected machine is probed again instead of keeping a stale path.
      if (hasLoad) this.syncMachineLinks(machines(), cx);
      return;
    }
    this.hub.lastRead = now;
    const list = spaces();
    const machineList = machines();
    const hosts = hostList({ spaces: list, rows: rowsOf({ agents: agents(), spaces: list }), machines: machineList });
    this.syncHostList(machineList, hosts, cx);
    for (const h of hosts) {
      if (h.link !== "unavailable") {
        const listed = machineList.some((m) => (m?.name ?? null) === h.machine);
        this.read(h.machine, h.link, listed, now, cx);
      }
    }
  }

  // Watches machines() for disconnects ("unavailable"), reconnects ("ready" -> "loading"), or
  // removal of a previously listed machine, and resets its remembered path.
  syncMachineLinks(machineList, cx) {
    const byKey = new Map();
    for (const m of Array.isArray(machineList) ? machineList : []) {
      byKey.set(hostKey(m?.name ?? null), m?.layout ?? null);
    }
    let changed = false;
    for (const [key, st] of Object.entries(this.hub.load)) {
      if (byKey.has(key)) {
        const next = byKey.get(key);
        if (next === "unavailable" || (st.link === "ready" && next === "loading")) {
          if (resetHost(st)) changed = true;
        }
        st.link = next;
        st.listed = true;
      } else if (st.listed) {
        if (resetHost(st)) changed = true;
        st.link = null;
        st.listed = false;
      }
    }
    if (changed) {
      this.hub.version++;
      cx.notify();
    }
  }

  // Syncs cached host entries against the full current host list: resets disconnected/reconnecting
  // machines and drops machines that left the list.
  syncHostList(machineList, hosts, cx) {
    this.syncMachineLinks(machineList, cx);
    const present = new Set(hosts.map((h) => h.key));
    let changed = false;
    for (const [key, st] of Object.entries(this.hub.load)) {
      if (present.has(key)) continue;
      if (resetHost(st)) changed = true;
      if (!st.busy) delete this.hub.load[key];
      else {
        st.link = null;
        st.listed = false;
      }
    }
    for (const h of hosts) {
      const st = this.hub.load[h.key];
      if (!st) continue;
      if (h.link === "unavailable" || (st.link === "ready" && h.link === "loading")) {
        if (resetHost(st)) changed = true;
      }
      st.link = h.link;
    }
    if (changed) {
      this.hub.version++;
      cx.notify();
    }
  }

  // True when this copy owns the reads: it owned them, or no owner ticked in OWNER_MS (it closed, or
  // it is a copy of an earlier load). A new owner drops the old owner's screen marks: that copy may
  // not clear them, and its screen reads end by their 3 s timeout. It keeps the host marks: a /proc
  // read has no timeout, so its mark ends only with the read or after HOST_READ_MS.
  claim(now) {
    const hub = this.hub;
    if (hub.owner !== this) {
      if (hub.owner && now - hub.beat < OWNER_MS) return false;
      hub.owner = this;
      hub.busy.clear();
    }
    hub.beat = now;
    return true;
  }

  // A closed owner hands the reads to the next copy that ticks.
  async close() {
    if (this.hub?.owner === this) this.hub.owner = null;
  }

  read(machine, link, listed, now, cx) {
    const st = (this.hub.load[hostKey(machine)] ??= {
      prev: null, at: 0, cpu: null, mem: null, error: false,
      busy: null, source: null, link, listed, epoch: 0,
    });
    st.link = link;
    st.listed = listed;
    // A temporary failure can look like an unsupported host. Probe again after a minute.
    if (st.source === "none") {
      if (now - st.at < 60_000) return;
      st.source = null;
    }
    // One host read per machine at a time in this hub: a read starts only when the machine has no
    // mark, or a mark older than HOST_READ_MS, which counts as ended (a heuristic: see there).
    if (st.busy && now - st.busy.at < HOST_READ_MS) return;
    const epoch = st.epoch;
    const source = st.source;
    const token = { at: now, epoch };
    st.busy = token;
    cx.spawn(async (cx) => {
      try {
        // An old or pre-reconnect read never writes over a newer reading.
        const fresh = () => st.busy === token && st.epoch === epoch;
        if (source === "macos") {
          await this.readMac(machine, st, fresh, cx);
          return;
        }
        // Linux path (and first probe): plain /proc reads with no extra process on Linux. Keep
        // missing files (resolved null) distinct from transport errors (rejected), so a read error
        // on Linux never launches a macOS command.
        const file = (path) => readTextFile(path, { on: machine })
          .then((text) => ({ ok: true, text }), () => ({ ok: false, text: null }));
        const [stat, info] = await Promise.all([file("/proc/stat"), file("/proc/meminfo")]);
        if (!fresh()) return;
        if (source === null && stat.ok && info.ok && stat.text === null && info.text === null) {
          // Neither /proc/stat nor /proc/meminfo exists on this machine: probe macOS commands.
          await this.readMac(machine, st, fresh, cx);
          return;
        }
        if (typeof stat.text === "string" || typeof info.text === "string") {
          st.source = "proc";
        }
        const times = cpuTimes(stat.text);
        // performance.now(), as the read interval: a wall clock set back does not make an old
        // reading look recent.
        const at = performance.now();
        st.cpu = cpuPercent(at - st.at <= STALE_MS ? st.prev : null, times);
        st.prev = times;
        st.at = at;
        st.mem = memory(info.text);
        st.error = !times && !st.mem;
        this.hub.version++;
        cx.notify();
      } finally {
        if (st.busy === token) st.busy = null;
      }
    });
  }

  // One bounded macOS stats call through exec (locally or `{ on: machine }` remotely).
  async readMac(machine, st, fresh, cx) {
    const opts = machine ? { timeout: MAC_TIMEOUT_MS, on: machine } : { timeout: MAC_TIMEOUT_MS };
    let parsed;
    try {
      parsed = parseMacStats(await exec("sh", ["-c", MAC_STATS_SCRIPT], opts));
    } catch (err) {
      if (!fresh()) return;
      if (st.source === null && missingShError(err)) st.source = "none";
      st.at = performance.now();
      st.cpu = null;
      st.mem = null;
      st.prev = null;
      st.error = true;
      this.hub.version++;
      cx.notify();
      return;
    }
    if (!fresh()) return;
    if (parsed.darwin === true) st.source = "macos";
    else if (parsed.darwin === false) st.source = st.source === "macos" ? null : "none";
    st.cpu = parsed.cpu;
    st.mem = parsed.mem;
    st.prev = null;
    st.at = performance.now();
    st.error = parsed.cpu === null && parsed.mem === null;
    this.hub.version++;
    cx.notify();
  }

  // Drops the excerpts whose agent left the blocked spell of their read and the read times of 5 s
  // and more, then starts the reads that toRead picks (at most 8 per tick). `now` is
  // performance.now(): a clock set back does not make a read come early.
  readScreens(now, cx) {
    const hub = this.hub;
    // A read time stays until 5 s have passed, whatever the agent list says: an agent that misses
    // a tick and comes back is not read again early.
    for (const [address, at] of hub.screenAt) if (now - at >= SCREEN_MS) hub.screenAt.delete(address);
    const rows = rowsOf({ agents: agents() });
    const byAddress = new Map(rows.map((r) => [r.address, r]));
    for (const [address, ex] of hub.excerpts) if (!current(ex, byAddress.get(address))) hub.excerpts.delete(address);
    // toRead keeps hub.queue: the agents that wait, the longest first (fair reads).
    const picked = toRead({ rows, shown: true, busy: hub.busy, last: hub.screenAt, now, queue: hub.queue });
    for (const address of picked) this.readScreen(byAddress.get(address), now, cx);
  }

  // One `hc read` of a blocked agent's screen. A read that fails, exits non-zero, gives no line or
  // runs out of time leaves no excerpt; one whose agent changed status meanwhile is dropped.
  readScreen(row, now, cx) {
    const hub = this.hub;
    const { address, seq } = row;
    const token = {};
    hub.busy.set(address, token);
    hub.screenAt.set(address, now);
    cx.spawn(async (cx) => {
      let lines = null;
      try {
        // exec("hc"), not hc(): it runs the same core, and its timeout stops a read after 3 s, so
        // a read from before a reload ends before the new copy reads (5 s).
        lines = excerptOf(await exec("hc", readArgs(address), { timeout: READ_TIMEOUT }));
      } catch {
        lines = null;
      } finally {
        // Only this read's mark: a new owner may have dropped it and started its own read.
        if (hub.busy.get(address) === token) hub.busy.delete(address);
      }
      const before = JSON.stringify(hub.excerpts.get(address) ?? null);
      const after = rowsOf({ agents: agents().filter((a) => a.address === address) })[0];
      if (lines && current({ seq, lines }, after)) hub.excerpts.set(address, { seq, lines });
      else hub.excerpts.delete(address);
      // A screen that did not change draws nothing new.
      if (JSON.stringify(hub.excerpts.get(address) ?? null) !== before) {
        hub.version++;
        cx.notify();
      }
    });
  }

  // The close click undoes only what the open click of this entry copy did: the record is the
  // copy's own instance state (this.back), not localStorage or shared state, which another copy or
  // mod can write. It ends with the copy (a layout switch, a save of the mod, an app restart); the
  // next close click then takes toggle's fallback.
  toggleRail() {
    const panel = this.panelId();
    const r = toggle(layout(), this.back, panel);
    if (r.missing) {
      notify({ title: "Overview", body: `This layout has no node "${panel}" to show the Overview in. See mods/overview/README.md.`, level: "warning" });
      return;
    }
    if (r.back && r.commands.length) OPENS++;
    for (const [name, args] of r.commands) run(name, args);
    this.back = r.back;
  }

  // Entry click rules (rail.js entryClick):
  // 1. Panel open -> fold (close) it, always, also with an alert. The sidebar keeps its width.
  // 2. Panel closed with an alert -> focus the first pane in the Needs you queue AND open the
  //    panel (not closed by closeOnFocus, which only runs on row clicks).
  // 3. Panel closed with no alert -> open the panel.
  // An open of a panel inside a folded sidebar (< 160 px) also unfolds the sidebar. A layout
  // without the panel node only gets toggleRail's warning: no focus and no unfold.
  onEntryClick() {
    const tree = layout();
    const panel = this.panelId();
    const path = pathTo(tree, panel);
    if (!path) return this.toggleRail();
    const click = entryClick({
      shown: isShown(path),
      queue: sections(rowsOf({ agents: agents(), terminals: terminals() })).needs,
      foldedSidebar: panelInSidebar(tree, panel) && narrowSidebar(tree),
    });
    if (click.focus) run("pane.focus", { pane: click.focus });
    if (click.unfold) this.unfoldSidebar();
    this.toggleRail();
  }

  // The fold control's way back (workspace-chrome-local, toggleSidebar): the width that it saved,
  // else its default (rail.js unfoldWidth). It writes no width, so the fold control still finds
  // the saved one.
  unfoldSidebar() {
    // Mods edited before the rail went by width still read the flag, as the fold control sets it.
    setShared("sidebar.collapsed", false);
    run("layout.resize", { id: "sidebar", px: unfoldWidth(shared("sidebar.width")) });
  }

  render(cx) {
    const t = theme();
    if (this.view === "entry") return this.renderEntry(t);
    if (this.view === "check") {
      // The check draws every view from the sample: the panel narrow (left rail) and wide, and
      // the Hosts component at the width of the left rail.
      return v_flex().id("overview-check").size_full().gap(8).bg(t.canvas ?? t.chrome)
        .child(div().id("check-entry").h(34).w(260).flex_none().child(this.renderEntry(t)))
        .child(div().id("check-narrow").h(1000).w(260).flex_none().child(this.renderPanel(t, 260, this.scroll)))
        .child(div().id("check-wide").h(1000).w(720).flex_none().child(this.renderPanel(t, 720, this.wideScroll)))
        .child(div().id("check-hosts").h(360).w(260).flex_none().child(this.renderHosts(t, 260, this.hostsScroll)));
    }
    if (this.view === "hosts") return this.renderHosts(t, designed(this.width), this.scroll);
    // A list switched on or off changes the lists' need, maybe with no new size of the panel: fit then.
    const need = listsNeed(ownPanel(layout(), MOD, props()));
    if (need !== this.need) {
      this.need = need;
      this.fitSoon(cx);
    }
    return this.renderPanel(t, designed(this.width), this.scroll);
  }

  // The width of the block, for the folded-rail test and the panel's row form.
  onResize(size, cx) {
    if (Math.abs(size.width - this.width) < 1) return;
    this.width = size.width;
    cx.notify();
  }

  // The size handler of one part of the panel ("block", "view" or "list", see init). The app
  // reports each part after a frame that changed it; one fit runs after the reports of a frame,
  // so it never mixes a new height with an old one.
  measure(part) {
    return (size, cx) => {
      if (part === "block") this.onResize(size, cx);
      this.sizes[part] = size.height;
      this.fitSoon(cx);
    };
  }

  // One fit FIT_MS from now, for the size reports of a frame or a new need of the lists.
  fitSoon(cx) {
    if (this.fitTask) return;
    const own = props();
    this.fitTask = cx.timer.after(FIT_MS, () => {
      this.fitTask = null;
      const { block, view, list } = this.sizes;
      if (![block, view, list].every((h) => typeof h === "number")) return;
      const command = fitCommand(ownPanel(layout(), MOD, own), { block, view, list }, zoomOf());
      if (command) run(...command);
    });
  }

  renderEntry(t) {
    const mono = monoFont();
    const hairline = isHairline();
    const d = this.view === "check" ? SAMPLE : { agents: agents(), terminals: terminals(), layout: layout() };
    const count = sections(rowsOf(d)).badge;
    const on = isShown(pathTo(d.layout, this.panelId()));
    const rail = narrowSidebar(d.layout);
    const tip = on ? "Close the Overview" : count > 0 ? `Focus first alert and open Overview (${count} need you)` : "Show the Overview";
    const text = count > 99 ? "99+" : String(count);
    const icon = svg(own("pulse")).size(14).flex_none();
    if (hairline) {
      const hBadge = div().flex_none().h(16).min_w(16).px(5).rounded(S.radius.badge).border_1().border_color(alpha(t.blocked, "66"))
        .text_color(t.blocked).font_family(mono).text_size(S.fontSize.label).font_semibold().flex().items_center().justify_center().child(text);
      return h_flex().id("overview-entry").size_full().bg(t.chrome).items_center().text_size(S.fontSize.body)
        .when(rail, (el) => el.justify_center())
        .child(h_flex().id("overview-toggle").h(S.rowHeight).gap(S.gap).items_center().rounded(S.radius.panel).cursor_pointer()
          .when(on, (el) => el.bg(t.selected).text_color(t.foreground).font_medium())
          .when(!on, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .tooltip(tip)
          .on_click(() => this.onEntryClick())
          .when(!rail, (el) => el.flex_1().px(S.padX).child(icon).child(div().flex_1().min_w(0).truncate().child("Overview")).when(count > 0, (el) => el.child(hBadge)))
          .when(rail, (el) => el.relative().w(28).justify_center().child(icon)
            .when(count > 0, (el) => el.child(hBadge.absolute().top(-3).right(-3).h(14).min_w(14).px(3).text_size(9.5)))));
    }
    const badge = div().flex_none().h(16).min_w(16).px(5).rounded_full().bg(t.blocked).text_color(t.background)
      .font_family(mono).text_size(10).font_bold().flex().items_center().justify_center().child(text);
    return h_flex().id("overview-entry").size_full().bg(t.chrome).px(rail ? 0 : 10).items_center().text_size(12.5)
      .when(rail, (el) => el.justify_center())
      .child(h_flex().id("overview-toggle").h(30).gap(8).items_center().rounded_full().border_1().cursor_pointer()
        .when(on, (el) => el.bg(t.selected).border_color(t.accent).text_color(t.foreground).font_semibold())
        .when(!on, (el) => el.bg(t.surface).border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover).border_color(t.input)))
        .tooltip(tip)
        .on_click(() => this.onEntryClick())
        .when(!rail, (el) => el.flex_1().px(12).child(icon).child(div().flex_1().min_w(0).truncate().child("Overview")).when(count > 0, (el) => el.child(badge)))
        .when(rail, (el) => el.relative().w(32).justify_center().child(icon)
          .when(count > 0, (el) => el.child(badge.absolute().top(-3).right(-3).h(14).min_w(14).px(3).text_size(9.5)))));
  }

  data() {
    if (this.view === "check") return SAMPLE;
    return { agents: agents(), terminals: terminals(), spaces: spaces(), panes: panes(), machines: machines(), ports: shared("live-ports") };
  }

  // Rows with the time each entered its section: the sample's, or this copy's own record.
  timedRows(d, now) {
    const rows = rowsOf(d);
    if (this.view === "check") return withSince(rows, SAMPLE.changed);
    // Seen for the first time: when its tab last changed, if it is the tab's only agent.
    const tabs = new Map(d.spaces.flatMap((s) => s.tabs ?? []).map((tab) => [tab.id, tab]));
    const perTab = new Map();
    for (const a of d.agents) perTab.set(a.tab, (perTab.get(a.tab) ?? 0) + 1);
    const tabOf = new Map(d.agents.map((a) => [a.address, a.tab]));
    const firstSeen = (r) => (perTab.get(tabOf.get(r.address)) === 1 ? tabs.get(tabOf.get(r.address))?.changed_at ?? null : null);
    if (track(this.changed, rows, now, firstSeen)) localStorage.setItem("changed", JSON.stringify(this.changed));
    return withSince(rows, this.changed);
  }

  renderPanel(t, width, scroll) {
    const d = this.data();
    const now = Date.now();
    const rows = this.timedRows(d, now);
    const s = sections(rows);
    // A row names its machine only when the agents run on more than one.
    const multi = hostList({ spaces: d.spaces, rows }).length > 1;
    // Each open of the panel starts with only Needs you when an agent needs the owner, else with
    // every section. A click on the "need you" indicator then shows all of them, as its filter does.
    if (this.view !== "check" && this.opens !== OPENS) {
      this.opens = OPENS;
      this.filter = s.counts.needs ? "needs" : null;
    }
    // A filter whose section emptied shows everything again.
    if (this.filter && !s.counts[this.filter]) this.filter = null;
    const want = (id) => !this.filter || this.filter === id;
    const hairline = isHairline();
    const tree = this.view === "check" ? SAMPLE.layout : layout();
    const embedded = panelInSidebar(tree, panelBlock(MOD));
    // Above the lists (a column of the left rail, not a stack over them): a line under it too.
    const above = embedded && pathTo(tree, panelBlock(MOD))?.at(-2)?.type === "column";
    const line = hairline ? S.border : 1;
    const fits = this.view === "panel";
    // If the left sidebar was folded (< 160 px) while the panel was already open, draw a single
    // close icon instead of clipping the list or duplicating the entry's pulse+badge.
    if (fits && embedded && (width < 160 || narrowSidebar(tree))) {
      return v_flex().id("root").size_full().min_h(0).overflow_hidden().bg(t.chrome).border_t(line).border_color(t.border)
        .when(above, (el) => el.border_b(line))
        .on_size_change(this.measure("block"))
        .child(v_flex().id("overview-folded-view").flex_1().min_h(0).on_size_change(this.measure("view"))
          .child(v_flex().id("overview-folded-list").flex_none().items_center().py(10).on_size_change(this.measure("list"))
            .child(div().id("overview-folded").size(28).rounded(hairline ? S.radius.panel : 8).flex().items_center().justify_center()
              .text_color(t.muted).cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.foreground))
              .tooltip("Close the Overview")
              .on_click(() => {
                for (const [name, args] of closeOwn(layout(), MOD, props())) run(name, args);
              })
              .child(svg(chrome("layers")).size(14).flex_none()))));
    }
    const ctx = { t, now, wide: width >= WIDE, compact: width < COMPACT, multi, mono: monoFont(), excerpts: this.hub.excerpts, needs: s.counts.needs ?? 0, hairline };
    const row = (r) => this.row(ctx, r);

    const blocks = [];
    if (s.needs.length && want("needs")) blocks.push(this.needsCard(ctx, s.needs));
    if (s.ready.length && want("ready")) blocks.push(this.section(ctx, "ready", "Ready for review", s.ready.length, s.ready.map(row)));
    if (s.working.length && want("working")) {
      const items = s.workingGroups ? s.workingGroups.flatMap((g) => [this.machineLine(ctx, g.machine), ...g.rows.map(row)]) : s.working.map(row);
      blocks.push(this.section(ctx, "working", "Working", s.working.length, items));
    }
    if (s.counts.idle && !this.filter) {
      const more = s.idleRest.length ? [this.moreIdle(ctx, s.idleRest.length), ...(this.idleOpen ? s.idleRest.map(row) : [])] : [];
      blocks.push(this.section(ctx, "idle", "Idle", s.counts.idle, [...s.idle.map(row), ...more]));
    }
    if (!rows.length) blocks.push(this.empty(t));

    const head = hairline
      ? h_flex().id("overview-head").flex_none().flex_wrap().items_center().px(S.padX).py(8).gap(S.gap).border_b(S.border).border_color(t.border)
        .child(div().mr(4).text_size(S.fontSize.body).font_semibold().text_color(t.foreground).child("Overview"))
        .children(STATS.filter((st) => s.counts[st.id] > 0).map((st) => this.stat(ctx, st, s.counts[st.id])))
      : h_flex().id("overview-head").flex_none().flex_wrap().items_center().px(12).py(10).gap(6).border_b(1).border_color(t.border)
        .child(div().mr(4).text_size(13.5).font_bold().text_color(t.foreground).child("Overview"))
        .children(STATS.filter((st) => s.counts[st.id] > 0).map((st) => this.stat(ctx, st, s.counts[st.id])));
    // The list scrolls when the block is lower than the list; the panel copy measures both for its fit.
    const list = v_flex().id("overview-content").flex_none().min_w(0).pb(hairline ? 10 : 12).children(blocks);
    return v_flex().id("root").size_full().min_h(0).overflow_hidden().bg(t.chrome).text_color(t.foreground)
      .when(hairline && embedded, (el) => el.border_t(S.border).border_color(t.border).text_size(S.fontSize.body))
      .when(hairline && !embedded, (el) => el.rounded(S.radius.panel).border_t(S.border).border_b(S.border).border_color(t.border).text_size(S.fontSize.body))
      .when(!hairline && embedded, (el) => el.border_t(1).border_color(t.border).text_size(12.5))
      .when(!hairline && !embedded, (el) => el.rounded(12).border_1().border_color(t.border).text_size(12.5))
      .when(above, (el) => el.border_b(line))
      .when(fits, (el) => el.on_size_change(this.measure("block")))
      .child(head)
      .child(v_flex().id("overview-list").flex_1().min_h(0).min_w(0).px(hairline ? 6 : 8).overflow_y_scrollbar().track_scroll(scroll)
        .when(fits, (el) => el.on_size_change(this.measure("view")))
        .child(fits ? list.on_size_change(this.measure("list")) : list));
  }

  // An indicator of the head line: a click shows only its section, a second click all of them.
  stat(ctx, st, n) {
    const { t, mono, hairline } = ctx;
    const on = this.filter === st.id;
    if (hairline) {
      return h_flex().id(`stat-${st.id}`).h(S.controlHeight).px(7).gap(5).items_center().rounded(S.radius.chip).border_1().cursor_pointer().text_size(S.fontSize.small)
        .when(on, (el) => el.bg(t.hover).border_color(t.hover).text_color(t.foreground))
        .when(!on, (el) => el.border_color(t.border).hover((s) => s.bg(t.hover)))
        .tooltip(on ? "Show every section" : `Show only ${st.label}`)
        .on_click((_e, cx) => {
          this.filter = on ? null : st.id;
          this.scroll?.scroll_to_item(0);
          cx.notify();
        })
        .child(div().size(S.dot).flex_none().rounded(S.radius.dot).bg(t[st.color]))
        .child(div().font_family(mono).font_semibold().text_color(t.foreground).child(String(n)))
        .child(div().text_color(t.muted).child(st.words));
    }
    return h_flex().id(`stat-${st.id}`).h(22).px(8).gap(5).items_center().rounded_full().border_1().cursor_pointer().text_size(11)
      .when(on, (el) => el.bg(t.selected).border_color(t.accent))
      .when(!on, (el) => el.bg(t.surface).border_color(t.border).hover((s) => s.bg(t.hover)))
      .tooltip(on ? "Show every section" : `Show only ${st.label}`)
      .on_click((_e, cx) => {
        this.filter = on ? null : st.id;
        this.scroll?.scroll_to_item(0);
        cx.notify();
      })
      .child(div().size(6).flex_none().rounded_full().bg(t[st.color]))
      .child(div().font_family(mono).font_semibold().text_color(t.foreground).child(String(n)))
      .child(div().text_color(t.muted).child(st.words));
  }

  heading(ctx, label, n) {
    const { t, mono, hairline } = ctx;
    if (hairline) {
      return h_flex().pt(S.sectionGap).pb(4).px(6).gap(S.gap).items_center()
        .child(div().text_size(S.fontSize.label).font_semibold().text_color(t.dim).child(label.toUpperCase()))
        .child(div().px(6).h(16).flex().items_center().rounded(S.radius.badge).border_1().border_color(t.border).font_family(mono).text_size(S.fontSize.label).text_color(t.muted).child(String(n)));
    }
    return h_flex().pt(14).pb(4).px(8).gap(8).items_center().text_size(11).font_semibold().text_color(t.muted)
      .child(label).child(div().px(6).py(1).rounded_full().bg(t.raised).text_size(10).text_color(t.foreground).child(String(n)));
  }

  section(ctx, id, label, n, items) {
    return v_flex().id(`sec-${id}`).flex_none().min_w(0).overflow_hidden().child(this.heading(ctx, label, n)).children(items);
  }

  // Needs you sits in a frame of the blocked color, as in the earlier app.
  needsCard(ctx, rows) {
    const { t, mono, hairline } = ctx;
    if (hairline) {
      return v_flex().id("sec-needs").flex_none().min_w(0).overflow_hidden().mt(8).p(6).gap(2).rounded(S.radius.card).border_1().border_color(alpha(t.blocked, "66")).bg(alpha(t.blocked, "14"))
        .child(h_flex().px(4).pt(2).pb(4).gap(S.gap).items_center()
          .child(div().size(S.dot).flex_none().rounded(S.radius.dot).bg(t.blocked))
          .child(div().text_size(S.fontSize.label).font_semibold().text_color(t.blocked).child("NEEDS YOU"))
          .child(div().px(6).h(16).flex().items_center().rounded(S.radius.badge).border_1().border_color(alpha(t.blocked, "66")).font_family(mono).text_size(S.fontSize.label).text_color(t.blocked).child(String(rows.length))))
        .children(rows.map((r) => this.row(ctx, r)));
    }
    return v_flex().id("sec-needs").flex_none().min_w(0).overflow_hidden().mt(10).p(6).gap(2).rounded(10).border_1().border_color(alpha(t.blocked, "66")).bg(alpha(t.blocked, "18"))
      .child(h_flex().px(6).pt(2).pb(4).gap(8).items_center().text_size(12).font_semibold()
        .child(div().size(7).flex_none().rounded_full().bg(t.blocked))
        .child("Needs you")
        .child(div().px(6).py(1).rounded_full().bg(t.raised).text_size(10).text_color(t.foreground).child(String(rows.length))))
      .children(rows.map((r) => this.row(ctx, r)));
  }

  machineLine(ctx, machine) {
    const { t, hairline } = ctx;
    return h_flex().id(`working-on-${hostKey(machine) || "local"}`).pt(hairline ? 4 : 6).pb(2).px(hairline ? 6 : 8).gap(6).items_center().text_size(S.fontSize.small).text_color(t.muted)
      .child(svg(chrome(machine ? "server" : "monitor")).size(12).flex_none())
      .child(div().min_w(0).truncate().font_semibold().child(hostLabel(machine)));
  }

  moreIdle(ctx, n) {
    const { t, hairline } = ctx;
    const open = this.idleOpen;
    if (hairline) {
      return h_flex().id("idle-more").mt(2).h(S.rowHeight).flex_none().px(8).gap(S.gap).items_center().rounded(S.radius.panel).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .text_size(S.fontSize.small).text_color(t.muted)
        .on_click((_e, cx) => {
          this.idleOpen = !open;
          cx.notify();
        })
        .child(svg(chrome(open ? "chevron-down" : "chevron-right")).size(11).flex_none())
        .child(`+${n} idle`);
    }
    return h_flex().id("idle-more").mt(2).h(26).flex_none().px(10).gap(8).items_center().rounded_full().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .text_size(11.5).font_semibold().text_color(t.muted)
      .on_click((_e, cx) => {
        this.idleOpen = !open;
        cx.notify();
      })
      .child(svg(chrome(open ? "chevron-down" : "chevron-right")).size(11).flex_none())
      .child(`+${n} idle`);
  }

  // A row: status dot, program icon, title, then `space · name`. Wide, the branch, the machine and
  // the age are columns; narrow, they close the second line. A blocked agent's excerpt goes under
  // the two lines. A click goes to the agent's pane.
  row(ctx, r) {
    const { t, wide, compact, multi, now, mono, hairline } = ctx;
    const ex = ctx.excerpts?.get(r.address);
    const lines = current(ex, r) ? ex.lines : null;
    const pic = programIcon(r.program, hairline ? 13 : 15, t.foreground);
    const via = r.status !== r.own && sectionOf(r.status) !== sectionOf(r.own) ? ` · sub-agent ${r.status}` : "";
    const second = `${r.detail ? `${r.spaceName} · ${r.detail}` : r.spaceName}${via}`;
    const when = r.since ? age(now - r.since) : "";
    const lead = h_flex().w(12).flex_none().justify_center().child(dot(t, r.status, hairline));
    const icon = div().w(hairline ? 14 : 15).flex_none().when(Boolean(pic), (el) => el.child(pic));
    const quiet = sectionOf(r.status) === "idle";
    const title = h_flex().min_w(0).gap(6).items_center()
      .child(div().flex_1().min_w(0).truncate().font_medium().text_color(quiet ? t.muted : t.foreground).child(r.title))
      .when(r.pinned, (el) => el.child(svg(chrome("pin")).size(11).flex_none().text_color(t.dim)));
    const sub = div().min_w(0).truncate().text_size(hairline ? S.fontSize.small : 11.5).text_color(t.muted).child(second);
    const branch = div().min_w(0).truncate().font_family(mono).text_size(S.fontSize.small).text_color(hairline ? t.muted : t.dim).child(r.branch ?? "");
    const machine = h_flex().min_w(0).gap(4).items_center().text_size(S.fontSize.small).text_color(hairline ? t.muted : t.dim)
      .when(hairline, (el) => el.font_family(mono))
      .child(svg(chrome(r.machine ? "server" : "monitor")).size(11).flex_none())
      .child(div().min_w(0).truncate().child(hostLabel(r.machine)));
    const ago = div().flex_none().font_family(mono).text_size(S.fontSize.small).text_color(hairline ? t.muted : t.dim).child(when);
    const base = (el) => hairline
      ? el.id(`row-${r.address}`).flex_none().min_w(0).overflow_hidden().px(6).rounded(S.radius.panel).cursor_pointer()
        .when(r.focused, (el) => el.bg(t.selected))
        .when(!r.focused, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(() => this.rowClick(r, ctx.needs))
      : el.id(`row-${r.address}`).flex_none().min_w(0).overflow_hidden().px(8).rounded(10).border_1().cursor_pointer()
        .when(r.focused, (el) => el.bg(t.selected).border_color(t.accent))
        .when(!r.focused, (el) => el.border_color(t.chrome).hover((s) => s.bg(t.hover)))
        .on_click(() => this.rowClick(r, ctx.needs));
    if (wide) {
      return base(v_flex())
        .child(h_flex().h(hairline ? 36 : 44).gap(hairline ? 8 : 10).items_center()
          .child(lead).child(icon)
          .child(v_flex().flex_1().min_w(140).child(title).child(sub))
          .child(div().w(150).flex_none().child(branch))
          .when(multi, (el) => el.child(div().w(110).flex_none().child(machine)))
          .child(div().w(40).flex_none().flex().justify_end().child(ago)))
        .when(Boolean(lines), (el) => el.pb(hairline ? 4 : 6).child(this.excerpt(ctx, r, lines, hairline ? 42 : 47)));
    }
    const indent = compact ? (hairline ? 18 : 20) : (hairline ? 38 : 43);
    const branchMax = compact ? (multi ? 64 : 76) : 110;
    const machineMax = compact ? 64 : 96;
    return base(v_flex()).py(hairline ? 3 : 5).gap(hairline ? 1 : 2)
      .child(h_flex().min_w(0).gap(hairline ? 6 : 8).items_center()
        .child(lead).child(icon).child(title.flex_1())
        .when(compact && Boolean(when), (el) => el.child(ago)))
      .child(h_flex().min_w(0).pl(indent).gap(hairline ? 6 : 8).items_center()
        .child(sub.flex_1())
        .when(Boolean(r.branch), (el) => el.child(div().min_w(0).max_w(branchMax).child(branch)))
        .when(multi, (el) => el.child(div().min_w(0).max_w(machineMax).child(machine)))
        .when(!compact && Boolean(when), (el) => el.child(ago)))
      .when(Boolean(lines), (el) => el.child(this.excerpt(ctx, r, lines, indent)));
  }

  // A row click focuses the agent's pane. This copy's own panel (props.close_on_focus) goes away
  // with it, but stays while more than one agent needs the owner: the next one is one click away.
  // Another copy of the panel stays as it is (rail.js closeOwn).
  rowClick(r, needs) {
    run("pane.focus", { pane: r.pane });
    if (!(needs > 1)) for (const [name, args] of closeOnFocus(layout(), MOD, props())) run(name, args);
  }

  // The last screen lines of a blocked agent, under the title column: plain text only (terminal
  // text is untrusted; excerpt.js removed every control character), in the terminal's mono font
  // on the muted background (the app maps gpui's "muted" to `raised`).
  excerpt(ctx, r, lines, indent) {
    const { t, mono, hairline } = ctx;
    if (hairline) {
      return v_flex().id(`excerpt-${r.address}`).min_w(0).overflow_hidden().ml(indent).mt(2).px(8).py(4).gap(1).rounded(S.radius.card).bg(t.canvas).border_1().border_color(t.border)
        .font_family(mono).text_size(S.fontSize.small).text_color(t.muted)
        .children(lines.map((line) => div().min_w(0).truncate().child(line)));
    }
    return v_flex().id(`excerpt-${r.address}`).min_w(0).overflow_hidden().ml(indent).mt(2).px(8).py(5).gap(1).rounded(6).bg(t.raised ?? t.surface)
      .font_family(mono).text_size(11).text_color(t.muted)
      .children(lines.map((line) => div().min_w(0).truncate().child(line)));
  }

  empty(t) {
    return v_flex().id("overview-empty").flex_none().py(28).px(16).gap(6).items_center()
      .child(svg(own("pulse")).size(20).text_color(t.muted))
      .child(div().font_semibold().child("No agents to look at"))
      .child(div().text_center().text_size(12).text_color(t.muted)
        .child("The Overview gathers the agents of every machine: those waiting on you first, then finished work ready for review, working agents, and idle ones."));
  }

  // The Hosts component of the left rail (props.view "hosts"): the heading with the count, then a
  // card for each machine, in a list that scrolls when the cards are higher than the block. The
  // list is the one the panel's Hosts section had: hostList of the same agents, spaces, machines
  // and ports. In the folded rail (< 160 px) each machine is an icon with its link dot, and its
  // tooltip gives the card's figures.
  renderHosts(t, width, scroll) {
    const d = this.data();
    const hosts = hostList({ spaces: d.spaces, rows: rowsOf(d), machines: d.machines, ports: d.ports });
    const load = this.view === "check" ? SAMPLE.load : this.hub.load;
    const hairline = isHairline();
    const ctx = { t, mono: monoFont(), hairline };
    const tree = this.view === "check" ? SAMPLE.layout : layout();
    const root = v_flex().id("hosts").size_full().min_h(0).min_w(0).overflow_hidden().bg(t.chrome).text_color(t.foreground)
      .border_t(hairline ? S.border : 1).border_color(t.border).text_size(hairline ? S.fontSize.body : 12.5)
      .when(this.view === "hosts", (el) => el.on_size_change((size, cx) => this.onResize(size, cx)));
    if (width < 160 || narrowSidebar(tree)) {
      return root.items_center().pt(8).gap(4).children(hosts.map((h) => this.hostIcon(ctx, h, load[h.key] ?? null)));
    }
    const { mono } = ctx;
    const head = hairline
      ? h_flex().id("hosts-head").h(30).flex_none().px(S.padX).pt(10).pb(4).gap(S.gap).items_center()
        .child(div().text_size(S.fontSize.label).font_semibold().text_color(t.dim).child("HOSTS"))
        .child(div().px(6).h(16).flex().items_center().rounded(S.radius.badge).border_1().border_color(t.border).font_family(mono).text_size(S.fontSize.label).text_color(t.muted).child(String(hosts.length)))
      : h_flex().id("hosts-head").h(34).flex_none().px(16).pt(14).pb(4).gap(8).items_center()
        .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Hosts"))
        .child(div().px(6).py(1).rounded_full().bg(t.raised).text_size(10).text_color(t.foreground).child(String(hosts.length)));
    return root.child(head)
      .child(v_flex().id("hosts-list").flex_1().min_h(0).min_w(0).px(hairline ? 8 : 12).pt(4).pb(hairline ? 10 : 12).gap(hairline ? S.gap : 8)
        .overflow_y_scrollbar().track_scroll(scroll)
        .children(hosts.map((h) => this.hostCard(ctx, h, load[h.key] ?? null))));
  }

  // A machine in the folded rail: its icon with the link dot on the corner; the tooltip says the card.
  hostIcon(ctx, h, st) {
    const { t, hairline } = ctx;
    const link = this.linkColor(t, h, hairline);
    const mem = memPercent(st?.mem);
    const pct = (label, v) => (typeof v === "number" && Number.isFinite(v) ? ` · ${label} ${Math.round(v)}%` : "");
    const tip = `${h.label} · ${this.hostLine(h)}${h.link === "unavailable" ? "" : `${pct("CPU", st?.cpu)}${pct("MEM", mem)}`}`;
    return div().id(`host-icon-${h.key || "local"}`).relative().size(28).flex_none().flex().items_center().justify_center()
      .rounded(hairline ? S.radius.control : 8).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .child(svg(chrome(h.machine ? "server" : "monitor")).size(14).flex_none())
      .child(div().absolute().top(4).right(4).size(hairline ? S.dot : 6).rounded_full().bg(link));
  }

  linkColor(t, h, hairline) {
    return h.link === "ready" ? (hairline ? t.done : t.ansi2) : h.link === "loading" ? t.working : (hairline ? (t.idle ?? t.dim) : t.dim);
  }

  hostLine(h) {
    return h.link === "unavailable" ? "Not connected" : h.link === "loading" ? "Connecting…" : agentsLine(h.total, h.working);
  }

  hostCard(ctx, h, st) {
    const { t, mono, hairline } = ctx;
    const link = this.linkColor(t, h, hairline);
    const line = this.hostLine(h);
    const mem = memPercent(st?.mem);
    if (hairline) {
      const chip = (text) => div().max_w_full().px(6).h(18).flex().items_center().rounded(S.radius.chip).border_1().border_color(t.border).font_family(mono).text_size(10.5).text_color(t.muted).child(div().min_w(0).truncate().child(text));
      return v_flex().id(`host-${h.key || "local"}`).flex_none().min_w(0).overflow_hidden().p(8).gap(5).rounded(S.radius.card).bg(t.surface).border_1().border_color(t.border)
        .child(h_flex().min_w(0).gap(S.gap).items_center()
          .child(svg(chrome(h.machine ? "server" : "monitor")).size(12).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().text_size(S.fontSize.body).font_semibold().child(h.label))
          .child(div().size(S.dot).flex_none().rounded(S.radius.dot).bg(link)))
        .child(div().min_w(0).truncate().font_family(mono).text_size(S.fontSize.small).text_color(t.muted).child(line))
        .when(h.link !== "unavailable", (el) => el.child(this.meter(ctx, "CPU", st?.cpu ?? null)).child(this.meter(ctx, "MEM", mem)))
        .when(h.ports.length > 0, (el) => el.child(h_flex().min_w(0).flex_wrap().gap(4).pt(2)
          .children(h.ports.map(chip))
          .when(h.morePorts > 0, (el) => el.child(div().font_family(mono).text_size(S.fontSize.small).text_color(t.muted).child(`+${h.morePorts}`)))));
    }
    const chip = (text) => div().max_w_full().px(7).py(1).rounded_full().bg(t.raised).border_1().border_color(t.border).font_family(mono).text_size(10).text_color(t.muted).child(div().min_w(0).truncate().child(text));
    return v_flex().id(`host-${h.key || "local"}`).flex_none().min_w(0).overflow_hidden().p(10).gap(6).rounded(10).bg(t.surface).border_1().border_color(t.input)
      .child(h_flex().min_w(0).gap(8).items_center()
        .child(svg(chrome(h.machine ? "server" : "monitor")).size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(h.label))
        .child(div().size(6).flex_none().rounded_full().bg(link)))
      .child(div().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(line))
      .when(h.link !== "unavailable", (el) => el.child(this.meter(ctx, "CPU", st?.cpu ?? null)).child(this.meter(ctx, "MEM", mem)))
      .when(h.ports.length > 0, (el) => el.child(h_flex().min_w(0).flex_wrap().gap(4).pt(2)
        .children(h.ports.map(chip))
        .when(h.morePorts > 0, (el) => el.child(div().font_family(mono).text_size(10.5).text_color(t.dim).child(`+${h.morePorts}`)))));
  }

  // A bar from 0 to 100 %: the accent, the blocked color from 90 % (as sysstat colors its figures).
  // Unknown values keep the fixed label width, full empty track and right-aligned "—" so rows and
  // cards stay aligned in both hairline and pill themes.
  meter(ctx, label, pct) {
    const { t, mono, hairline } = ctx;
    const known = typeof pct === "number" && Number.isFinite(pct);
    const clamped = known ? Math.max(0, Math.min(100, Math.round(pct))) : null;
    const hot = known && pct >= 90;
    if (hairline) {
      return h_flex().min_w(0).gap(S.gap).items_center().text_size(S.fontSize.small).font_family(mono)
        .child(div().w(28).flex_none().whitespace_nowrap().text_color(t.dim).child(label))
        .child(div().flex_1().min_w(0).h(S.progress).rounded(S.radius.panel).bg(t.border).overflow_hidden()
          .when(known, (el) => el.child(div().h_full().rounded(S.radius.panel).bg(hot ? t.blocked : t.foreground).w(`${Math.max(2, clamped)}%`))))
        .child(div().w(34).flex_none().whitespace_nowrap().text_right().text_color(hot ? t.blocked : known ? t.muted : t.dim).child(known ? `${clamped}%` : "—"));
    }
    return h_flex().min_w(0).gap(8).items_center().text_size(10.5).font_family(mono)
      .child(div().w(30).flex_none().whitespace_nowrap().text_color(t.dim).child(label))
      .child(div().flex_1().min_w(0).h(5).rounded_full().bg(t.raised).overflow_hidden()
        .when(known, (el) => el.child(div().h_full().rounded_full().bg(hot ? t.blocked : t.accent).w(`${Math.max(2, clamped)}%`))))
      .child(div().w(34).flex_none().whitespace_nowrap().text_right().text_color(hot ? t.blocked : known ? t.ansi6 : t.dim).child(known ? `${clamped}%` : "—"));
  }
}
