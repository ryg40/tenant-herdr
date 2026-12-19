// Walkr: the saved Walkr Compare sessions of this computer and its waiting
// Feedback sessions. The count of those that wait for the owner, a list
// (waiting first, then history), a click on a waiting one opens its page in
// the system browser, and a click on a saved one shows it here as a
// document. See README.md.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, TextView } from "gpui-base";
import { checking, layout, notify, props, run, settings, setShared, shared, theme } from "herdr";
import * as host from "./host.js";
import { Lookup, forwardOf } from "./page.js";
import { age, sessionDocument } from "./document.js";
import { openPlan, rowKey, visibleSessions, waitingCountToPublish, waitingSignalKey } from "./sessions.js";
import { lanOf } from "./site.js";
import { FOLD_KEY, foldCommands, isFolded, railBlock } from "../_lib/fold.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../_lib/look.js";
import { OPEN_KEYS, blockOwners, mountRequests, ownBlock, takeRequest } from "../_lib/rail-open.js";
import { RAIL_RESIZE_KEY } from "../_lib/rail-resize.js";
import {
  MAX_TOASTS_PER_POLL,
  OWNER_RAIL_SIBLINGS_KEY,
  RAIL_DRAG_KEY,
  SIGNAL_SETTINGS_KEY,
  buildSignalNotifications,
  createArrivalTracker,
  isPanelLookingAt,
  planStartPeek,
  signalSettings,
  stepRailPeek,
} from "../_lib/rail-signal.js";
import {
  checkKey, claimPeek, currentPeek, deferPeek, finishAutomaticPeek, retryPeek, revealCheckedSignal,
  savePeek, signalOpenFailed, takeSignalCheck, watchPeekDrag,
} from "../_lib/rail-signal-host.js";

/** The name of this mod in a layout block, and the height of its header: the height of the folded block. */
const FOLD_MOD = "walkr", FOLD_HEAD = 42;
// A theme color as "#rrggbb" or "#rrggbbaa", else undefined. The app also takes a theme color with
// no "#"; the style of the Markdown view throws on one, and an undefined field keeps the theme value.
const hex = (color) => {
  if (typeof color !== "string") return undefined;
  const text = color.startsWith("#") ? color : `#${color}`;
  return /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(text) ? text : undefined;
};
// The color with the alpha byte `aa` in place of its own; a color that is no hex text stays.
const alpha = (color, aa) => {
  const text = hex(color);
  return text ? text.slice(0, 7) + aa : color;
};
const monoFont = () => {
  try {
    const f = settings()?.font_family;
    if (typeof f === "string" && f) return f;
  } catch { /* settings unavailable */ }
  return "JetBrains Mono";
};
/** Shared key that publishes `{ count, at }` for other mods (such as the tab bar's Walkr button). */
const WAITING_KEY = "walkr.waiting";

/** The single right-rail copy allowed to write `walkr.waiting`. */
let writer = null;

/** Shared key of the open request of the rail button (`flat-tabs`, ../_lib/rail-open.js). */
const OPEN_KEY = OPEN_KEYS.walkr;
/** The request ids that a copy of this mod took: module state, which all copies share, so an id
 *  that one copy took opens nothing in another copy or in one that replaces it (rail-open.js). */
const taken = new Set();
/** The live copies of this mod: each joins when it starts and leaves at `close`. A copy cannot
 *  learn its block, so a request that two of them could serve opens no page (blockOwners). */
const live = new Set();
/** How often a copy looks for an open request: a read of one shared value. */
const OPEN_POLL = 500;

/** The earlier app reads the list every 60 seconds; a click reads sooner. */
const REFRESH = 60_000;
/** After a click that opens a Walkr page, and after a waiting session came or went, the list is read
 *  this often for this long: a pick, and the next round of a Feedback session, show soon. */
const SOON = 10_000, SOON_FOR = 10 * 60_000;
/** A read that did not end in this time counts as lost (a reload of the mod can strand it), and the next one starts. */
const READ_LOST = 45_000;
/** A read asked for during a read waits this long after it, so that clicks in a burst come to one read. */
const SPACING = 1_000;
/** No page lookup goes on longer than this. */
const PAGE_DEADLINE = 60_000;
const ROW = 46, HEAD = 28, LINE = 30, SITE = 58;
const HAIRLINE_ROW = 34, HAIRLINE_HEAD = 26, HAIRLINE_LINE = 24, HAIRLINE_SITE = 54;
/** The panel lists this many saved sessions, the newest; the Walkr page has each one. */
const HISTORY_SHOWN = 5;

/**
 * One queue of reads: the session list, or the status of the servr program. An ask during a
 * read comes to one more read after it, and only the newest run shows its result (and changes the
 * rows that the list keeps for the next read): a run that was
 * given up for lost (READ_LOST) can still end later. The list and the status have one queue each,
 * so a slow status never holds the next list read.
 */
class Queue {
  constructor(read) {
    this.read = read;
    this.reading = false;
    this.since = 0;
    this.again = false;
    this.run = 0;
  }

  ask(cx) {
    this.again = true;
    if (this.reading && Date.now() - this.since < READ_LOST) return;
    this.reading = true;
    this.since = Date.now();
    const run = ++this.run;
    const current = () => run === this.run;
    cx.spawn(async (cx) => {
      try {
        while (this.again && current()) {
          this.again = false;
          this.since = Date.now();
          await this.read(cx, current);
          if (this.again && current()) await cx.sleep(SPACING);
        }
      } finally {
        if (current()) this.reading = false;
      }
    });
  }
}

/** A promise that settles after `ms`, with `cancel()`: the deadline of one list read of a machine. */
function deadlineOf(cx) {
  return (ms) => {
    let task = null;
    const late = new Promise((done) => { task = cx.timer.after(ms, () => done()); });
    late.cancel = () => task?.cancel();
    return late;
  };
}

const READER_LINES = {
  "no-python": "Python 3 is not installed, so the Walkr sessions are not read.",
  "no-reader": "The reader walkr_read.py is not in mods/walkr, so the Walkr sessions are not read.",
  unsupported: "This system cannot read the Walkr folder without following links, so it is not read.",
};
const DETAIL_ERRORS = {
  ...READER_LINES,
  id: "The session ID is not valid, so it is not read.",
  missing: "The session folder has no record.",
  refused: "The record or a folder above it is a link or not a regular file, so it is not read.",
  "too-large": "The session is larger than 16 MiB, so it is not shown.",
  "too-long": "The session has more text than this panel shows.",
  invalid: "The record is not valid JSON, or a field has the wrong type.",
  schema: "The record is not a Walkr Compare session.",
  mismatch: "The record names another session than its folder.",
};
const PAGE_ERRORS = {
  ...READER_LINES,
  "not-running": "The Walkr server is not running. The command servr start starts it.",
  "record-refused": "The Walkr server record is a link, not a file, too large or not readable, so it is refused.",
  "record-invalid": "The Walkr server record is not valid.",
  failed: "The Walkr server record could not be read.",
  "other-server": "The Walkr server of this home does not serve this session's folder, or gave no page.",
  id: "The session ID is not valid.",
  lost: "The page could not be found.",
  "timed-out": "The page was not found in time.",
};

const REMOTE_PAGE_ERRORS = {
  "no-route": (m) => `Waits on ${m}: no public page is configured and no forward is set.`,
  "forward-invalid": (m) => `The forward for ${m} is not a loopback http:// origin with a port.`,
  "forward-stopped": (m) => `The forward for ${m} does not answer.`,
  "forward-other": (m) => `The forward for ${m} reaches another server.`,
  "public-invalid": (m) => `The public origin in ${m}'s servr config is not valid.`,
  "public-refused": (m) => `The servr config on ${m} is a link, not a file, too large or not readable, so it is refused.`,
  "not-running": (m) => `The Walkr server is not running on ${m}.`,
  "other-server": (m) => `The Walkr server on ${m} does not serve this session's folder, or gave no page.`,
};

function pageErrorText(code, machine) {
  if (machine !== null && Object.hasOwn(REMOTE_PAGE_ERRORS, code)) return REMOTE_PAGE_ERRORS[code](machine);
  return PAGE_ERRORS[code] ?? PAGE_ERRORS.lost;
}

export default class Walkr extends View {
  init(_props, cx) {
    // "loading", "ok", "failed" (never read), "absent" (no sessions folder),
    // "refused" (a link or a file in its path), or a fault of the reader.
    this.state = "loading";
    this.failed = false;
    this.count = 0;
    this.published = null;
    this.waiting = [];
    this.history = [];
    this.limited = false;
    this.faults = [];
    // The last good read of each machine, and the reads that have not ended (sessions.js, readMachines).
    this.prior = new Map();
    this.inFlight = new Map();
    this.lists = new Queue((cx, current) => this.readList(cx, current));
    this.status = new Queue((cx, current) => this.readSite(cx, current));
    // The waiting session whose page is being found, { id, machine, lookup }, and a line under one row.
    this.opening = null;
    this.note = null;
    // The saved session shown: { id, title, markdown } or { id, error }.
    this.shown = null;
    // The session to read next, and whether a detail read runs.
    this.wanted = null;
    this.detailing = false;
    // The Walkr page of the local servr server: null (not read yet), or what host.site() gave.
    this.site = null;
    this.starting = false;
    this.siteNote = null;
    this.lanNote = null;
    this.signalTracker = createArrivalTracker();
    this.freshUntil = new Map();
    this.pendingPeek = null;
    this.isCheck = checking();
    // A request of the rail button for this copy's block that is in the store now, or from before
    // this copy started, is never served (rail-open.js): a reload or a new start of the app opens no
    // page. A request of another block stays in the store for its copy.
    this.startedAt = Date.now();
    this.ownProps = props();
    live.add(this);
    this.requests = mountRequests(shared(OPEN_KEY), this.startedAt, taken, (block) => ownBlock(layout(), block, FOLD_MOD, this.ownProps));
    if (this.requests.clear) setShared(OPEN_KEY, null);
    const key = checkKey(FOLD_MOD);
    this.checks = mountRequests(shared(key), this.startedAt, taken, block => ownBlock(layout(), block, FOLD_MOD, this.ownProps));
    if (this.checks.clear) setShared(key, null);
    if (this.isCheck) return;
    this.refresh(cx);
    cx.timer.every(OPEN_POLL, (cx) => {
      this.serveOpen(cx);
      this.stepPeek(cx);
      if (shared(checkKey(FOLD_MOD)) && this.isWriter()) {
        const check = takeSignalCheck(FOLD_MOD, this.checks, this.otherCopies());
        if (check) {
          this.pendingCheck = check;
          this.lists.ask(cx);
        }
      }
    });
    cx.timer.every(REFRESH, (cx) => this.refresh(cx));
    // The time until which the list is read every SOON ms (0: never asked).
    this.soonUntil = 0;
    cx.timer.every(SOON, (cx) => { if (Date.now() < this.soonUntil) this.refresh(cx); });
  }

  close() {
    if (writer === this) writer = null;
    live.delete(this);
    // A page lookup of a closed panel sends no token and opens no page.
    this.opening?.lookup?.cancel();
    this.opening = null;
  }

  isWriter() {
    if (this.isCheck || props()?.overlay || !railBlock(layout(), FOLD_MOD)) return false;
    if (writer === null) writer = this;
    return writer === this;
  }

  /** Reads the list and the status now, or after the read that runs. A burst comes to one
   *  more read, and each finished read is shown. The panel reads when it starts, every
   *  60 seconds, and after a click on a session or on Back. */
  refresh(cx) {
    this.lists.ask(cx);
    this.status.ask(cx);
  }

  /** One list read: the rows of this computer show as soon as its read ends (host.sessions). */
  async readList(cx, current) {
    const pendingArrivals = [];
    const budget = { left: MAX_TOASTS_PER_POLL };
    const check = this.pendingCheck;
    this.pendingCheck = null;
    // An in-flight read joined after a timeout predates the click. It cannot validate it.
    const canCheck = check && !this.inFlight.has(check.item.machine);
    let checked = false, answered = false;
    const onMachineRead = (machine, read) => {
      if (!current() || !this.isWriter()) return;
      const tracker = (this.signalTracker ??= createArrivalTracker());
      const rows = read.state === "ok" ? read.waiting : [];
      const keys = rows.map(waitingSignalKey);
      if (canCheck && machine === check.item.machine && read.state === "ok") checked = true;
      const arrivedKeys = tracker.observeMachine(machine, keys, {
        ok: read.state === "ok" || read.state === "absent",
        limited: read.state === "ok" && (read.limited || read.count > rows.length),
      });
      if (arrivedKeys.length === 0) return;
      const wanted = new Set(arrivedKeys);
      for (const row of rows) {
        const key = waitingSignalKey(row);
        if (wanted.delete(key)) pendingArrivals.push({ ...row, machine });
      }
    };
    const shown = (read) => {
      if (!current()) return;
      this.apply(read);
      const waitingCount = waitingCountToPublish(read);
      if (waitingCount !== null) this.publishWaiting(waitingCount);
      // A request that waited for the first good read is served now.
      this.serveOpen(cx);
      if (checked && live.has(this) && this.isWriter()) {
        checked = false;
        answered = true;
        const matched = openPlan({ ...read, opening: this.opening, requestedItem: check.item }).target;
        if (revealCheckedSignal(FOLD_MOD, check, this.startedAt, this.otherCopies(), matched)) this.serveOpen(cx);
      }
      if (pendingArrivals.length > 0) this.signalNewRows(pendingArrivals.splice(0), cx, Date.now(), budget);
      cx.notify();
    };
    try {
      // The rows kept for the next read change only by the newest run, as the rows shown.
      // A waiting session of a machine came or went: the next round of a Feedback session shows soon.
      const changed = () => { this.soonUntil = Date.now() + SOON_FOR; };
      await host.sessions({ prior: this.prior, inFlight: this.inFlight, current, deadline: deadlineOf(cx), onUpdate: shown, onChange: changed, onMachineRead });
    } catch {
      shown({ state: "failed" });
    }
    if (check && !answered && current() && live.has(this)) signalOpenFailed(FOLD_MOD);
  }

  otherCopies() {
    return [...live].filter(copy => copy !== this).map(copy => copy.ownProps);
  }

  claimPeekForOwner() {
    if (this.isCheck) return;
    this.pendingPeek = null;
    claimPeek();
  }

  signalNewRows(rows, _cx, now = Date.now(), budget = { left: MAX_TOASTS_PER_POLL }) {
    if (this.isCheck || !this.isWriter() || !Array.isArray(rows) || rows.length === 0) return;
    const cfg = signalSettings(shared(SIGNAL_SETTINGS_KEY), FOLD_MOD);
    if (!cfg.enabled) return;
    const root = layout();
    const layoutName = shared("layout");
    if (isPanelLookingAt(root, FOLD_MOD, FOLD_HEAD, currentPeek(), layoutName, now)) return;
    const markUntil = now + Math.max(cfg.peekMs, cfg.toastMs) + 4_000;
    const fresh = (this.freshUntil ??= new Map());
    for (const row of rows) {
      fresh.set(rowKey(row.machine ?? null, row.id), markUntil);
    }
    if (cfg.toast) {
      for (const payload of buildSignalNotifications(FOLD_MOD, rows, { toastMs: cfg.toastMs })) {
        if (!budget.left) break;
        budget.left--;
        notify(payload);
      }
    }
    if (cfg.peek) {
      this.triggerRailPeek(cfg.peekMs, now);
    }
  }

  triggerRailPeek(peekMs, now = Date.now()) {
    const plan = planStartPeek({
      root: layout(),
      mod: FOLD_MOD,
      head: FOLD_HEAD,
      layoutName: shared("layout"),
      existingPeek: currentPeek(),
      rawRailResize: shared(RAIL_RESIZE_KEY),
      rawFolds: shared(FOLD_KEY),
      dragActivity: shared(RAIL_DRAG_KEY),
      ownerSiblingSizes: shared(OWNER_RAIL_SIBLINGS_KEY),
      now,
      peekMs,
    });
    if (plan.action === "defer-drag") {
      this.pendingPeek = deferPeek(now);
      return;
    }
    this.pendingPeek = null;
    if (plan.action === "clear") {
      finishAutomaticPeek();
      return;
    }
    if (plan.action === "clear-skip") {
      claimPeek();
      return;
    }
    if (plan.action === "start" || plan.action === "extend") {
      savePeek(plan.peek);
      if (plan.folds) setShared(FOLD_KEY, plan.folds);
      for (const [name, args] of plan.commands) run(name, args);
    }
  }

  stepPeek(cx, now = Date.now()) {
    if (this.isCheck || !this.isWriter()) return;
    retryPeek(this, FOLD_MOD, now);
    const activePeek = currentPeek();
    if (activePeek !== null && activePeek !== undefined) {
      const step = stepRailPeek({
        peek: activePeek,
        root: layout(),
        layoutName: shared("layout"),
        rawFolds: shared(FOLD_KEY),
        dragActivity: shared(RAIL_DRAG_KEY),
        now,
      });
      if (step.action === "confirm") {
        savePeek(step.peek);
      } else if (step.action === "owner-kept") {
        claimPeek();
      } else if (step.action === "clear" || step.action === "restore") {
        finishAutomaticPeek();
        if (step.folds) setShared(FOLD_KEY, step.folds);
        for (const [name, args] of step.commands) run(name, args);
      }
    }
    if (this.freshUntil?.size > 0) {
      let pruned = false;
      for (const [key, until] of this.freshUntil.entries()) {
        if (until <= now) {
          this.freshUntil.delete(key);
          pruned = true;
        }
      }
      if (pruned) cx?.notify?.();
    }
  }

  /** One status read of the servr program. A new state or address ends the line under the row. */
  async readSite(cx, current) {
    let site;
    try {
      site = await host.site();
    } catch {
      site = { state: "failed", why: "The servr program could not give its status." };
    }
    if (!current()) return;
    if (this.site?.state !== site.state || this.site?.url !== site.url) this.siteNote = null;
    this.site = site;
    cx.notify();
  }

  apply(read) {
    if (read.state === "failed") {
      // A failed read keeps the last count and list.
      this.failed = true;
      if (this.state === "loading") this.state = "failed";
      return;
    }
    const ok = read.state === "ok";
    this.state = read.state;
    this.failed = false;
    this.count = ok ? read.count : 0;
    this.waiting = ok ? read.waiting : [];
    this.history = ok ? read.history : [];
    this.limited = ok && read.limited;
    // The oldest waiting session of all (undefined from a reader before that field): the rail button opens it.
    this.oldest = ok ? read.oldest : undefined;
    // The machines whose read gave no list: one line each.
    this.faults = ok ? read.faults ?? [] : [];
  }

  publishWaiting(count = this.count, now = Date.now()) {
    if (!this.isWriter()) return;
    const prev = this.published;
    if (prev && prev.count === count && (count === 0 || (now >= prev.at && now - prev.at < REFRESH))) return;
    const value = { count, at: now };
    this.published = value;
    setShared(WAITING_KEY, value);
  }

  /** The open request of the rail button: only the copy of the block that the button showed takes
   *  it (ownBlock), one time, and clears it before the page opens. The oldest waiting session of
   *  this computer opens as a click on its row does (pick, openPage); with none, the panel only shows.
   *  When another live copy passes ownBlock too, the request is cleared and no page opens. */
  serveOpen(cx, now = Date.now()) {
    const value = shared(OPEN_KEY);
    if (value === null || value === undefined || this.isCheck) return;
    // This copy, and the props that each other live copy read when it started.
    const others = this.otherCopies();
    const owners = (block) => blockOwners(layout(), block, FOLD_MOD, props(), others);
    const step = takeRequest(value, now, this.requests, owners, (requestedItem) => openPlan({
      state: this.state, waiting: this.waiting, oldest: this.oldest, opening: this.opening, failed: this.failed, faults: this.faults, requestedItem,
    }));
    if (step.clear) setShared(OPEN_KEY, null);
    if (step.target) {
      this.pick(step.target, true, cx);
      if (value.item && this.opening) this.opening.signal = true;
    }
  }

  pick(row, waiting, cx, fromUser = true) {
    if (fromUser) this.claimPeekForOwner();
    this.refresh(cx);
    const machine = row.machine ?? null;
    if (waiting) return this.openPage(row.id, cx, row.feedback === true, machine);
    this.note = null;
    this.shown = { id: row.id, machine, title: row.title };
    this.wanted = { id: row.id, machine };
    cx.notify();
    // One detail read at a time: the one that runs takes the newest pick next.
    if (this.detailing) return;
    this.detailing = true;
    cx.spawn(async (cx) => {
      try {
        while (this.wanted !== null) {
          const { id, machine } = this.wanted;
          this.wanted = null;
          let raw;
          try {
            raw = await host.detailRaw(id, machine);
          } catch {
            raw = { fault: "failed" };
          }
          // Another pick or Back came during the read: dropped unparsed.
          if (this.wanted !== null || this.shown?.id !== id || (this.shown?.machine ?? null) !== machine) continue;
          const read = host.detailParse(raw, id);
          let markdown = null;
          try {
            if (read.detail) markdown = sessionDocument(read.detail);
          } catch {
            // A detail of another shape.
          }
          const { title } = this.shown;
          this.shown = markdown !== null
            ? { id, machine, title, markdown }
            : { id, machine, title, error: read.error === "version"
              ? `The record has version ${read.version}. This panel reads version 1.`
              : DETAIL_ERRORS[read.error] ?? "The session could not be read." };
          cx.notify();
        }
      } finally {
        this.detailing = false;
      }
    });
  }

  /** The page holds a secret: it goes to the system browser and nowhere else.
   *  One lookup has one deadline; at it, the lookup is cancelled. `feedback`:
   *  a Feedback session, whose lookup proves the Feedback folder. `machine`:
   *  null for this computer, else another machine (public origin or proven forward). */
  openPage(id, cx, feedback = false, machine = null) {
    if (this.opening) return;
    const lookup = new Lookup(PAGE_DEADLINE);
    this.opening = { id, machine, lookup };
    this.note = null;
    cx.notify();
    const expire = cx.timer.after(PAGE_DEADLINE, (cx) => this.endPage(lookup, { error: "timed-out" }, cx));
    const forward = machine === null ? null : forwardOf(props(), machine);
    cx.spawn(async (cx) => {
      let found;
      try {
        found = machine === null
          ? await host.page(id, lookup, feedback)
          : await host.remotePage(id, lookup, { machine, feedback, forward });
      } catch {
        found = { error: "lost" };
      }
      expire.cancel();
      this.endPage(lookup, found, cx);
    });
  }

  /** Reports the end of `lookup` once. After it no request of that lookup
   *  sends the token: the lookup is cancelled first. */
  endPage(lookup, found, cx) {
    if (this.opening?.lookup !== lookup) return;
    const { id, machine, signal } = this.opening;
    const url = found.url && lookup.live() ? found.url : null;
    lookup.cancel();
    this.opening = null;
    if (url) {
      try {
        cx.open_url(url);
        this.soonUntil = Date.now() + SOON_FOR;
        this.note = { id, machine, text: "Opened in the browser." };
      } catch {
        this.note = { id, machine, text: "The browser could not be opened." };
        if (signal) signalOpenFailed(FOLD_MOD);
      }
    } else {
      this.note = { id, machine, text: pageErrorText(found.url ? "timed-out" : found.error, machine) };
      if (signal) signalOpenFailed(FOLD_MOD);
    }
    cx.notify();
  }

  /** A click on the site row: the link opens the Walkr page in the system browser; the Start
   *  button starts the local server, then the status is read again. */
  site_click(cx) {
    this.claimPeekForOwner();
    const site = this.site;
    if (!site || this.starting) return;
    if (site.state === "running") {
      try {
        cx.open_url(site.url);
        this.soonUntil = Date.now() + SOON_FOR;
        this.siteNote = "Opened in the browser.";
      } catch {
        this.siteNote = "The browser could not be opened.";
      }
      cx.notify();
      return;
    }
    if (site.state !== "stopped") return;
    this.starting = true;
    this.siteNote = null;
    cx.notify();
    cx.spawn(async (cx) => {
      let failure;
      try {
        failure = await host.startServer();
      } catch {
        failure = "The server did not start.";
      }
      this.starting = false;
      this.siteNote = failure;
      cx.notify();
      this.refresh(cx);
    });
  }

  /** A click on the row of the network address, or on its copy line. */
  lan_click(copy, cx) {
    this.claimPeekForOwner();
    const lan = lanOf(props());
    if (!lan) return;
    try {
      if (copy) {
        cx.write_to_clipboard(lan.url);
        this.lanNote = "Copied.";
      } else {
        cx.open_url(lan.url);
        this.soonUntil = Date.now() + SOON_FOR;
        this.lanNote = "Opened in the browser.";
      }
    } catch {
      this.lanNote = copy ? "The address could not be copied." : "The browser could not be opened.";
    }
    cx.notify();
  }

  /** The first row: the link to the Walkr page, or the Start button, or one line. */
  siteItem(hairline = false) {
    const site = this.site;
    if (!site) return null;
    const siteH = hairline ? HAIRLINE_SITE : SITE;
    const lineH = hairline ? HAIRLINE_LINE : LINE;
    if (site.state === "running") {
      return { key: "site", size: siteH, site: { title: "Open Walkr in the browser", sub: this.siteNote ?? `${site.label} · ${site.live ? "the live server runs" : "the live server starts with the page"}`, link: true } };
    }
    if (site.state === "stopped") {
      return { key: "site", size: siteH, site: { title: this.starting ? "Starting the Walkr server…" : "Start Walkr server", sub: this.siteNote ?? site.why, button: true } };
    }
    return { key: "site-line", size: lineH, line: site.state === "absent" ? "The servr program is not installed, so Walkr has no page here." : site.why };
  }

  isFull() {
    return props()?.full === true;
  }

  items(hairline = false) {
    const full = this.isFull();
    const rowH = hairline ? HAIRLINE_ROW : ROW;
    const headH = hairline ? HAIRLINE_HEAD : HEAD;
    const lineH = hairline ? HAIRLINE_LINE : LINE;
    const siteH = hairline ? HAIRLINE_SITE : SITE;
    const items = [];
    const line = (key, text) => items.push({ key, size: lineH, line: text });
    const siteItem = this.siteItem(hairline);
    if (siteItem) items.push(siteItem);
    // The address for the other devices of the network (the prop `lan` of the block): open it, or copy it.
    const lan = lanOf(props());
    if (lan) {
      items.push({ key: "lan", size: siteH, site: { title: `Open ${lan.label}`, sub: this.lanNote ?? "For the devices of your network. It asks for the login.", link: true } });
      items.push({ key: "lan-copy", size: lineH, line: this.lanNote === "Copied." ? "Copied." : "Copy this address", action: true });
    }
    if (this.state === "loading") line("loading", "Reading the Walkr sessions…");
    else if (this.state === "absent" && full) line("absent", "No Walkr sessions on this computer.");
    else if (this.state === "refused") line("refused", "The Walkr sessions folder is a link or not a folder, so it is not read.");
    else if (this.state === "failed") line("failed", "Could not read the Walkr sessions folder.");
    else if (READER_LINES[this.state]) line("reader", READER_LINES[this.state]);
    const shown = visibleSessions(this, { full, historyLimit: HISTORY_SHOWN });
    if (shown.waiting.length) {
      items.push({ key: "head-waiting", size: headH, head: `Waiting for you · ${this.count}` });
      for (const row of shown.waiting) items.push({ key: rowKey(row.machine, row.id), size: rowH, row, waiting: true });
      if (this.count > shown.waiting.length) line("more", `${this.count - shown.waiting.length} older waiting sessions are not listed.`);
    }
    if (shown.history.length) {
      items.push({ key: "head-history", size: headH, head: "History" });
      for (const row of shown.history) items.push({ key: rowKey(row.machine, row.id), size: rowH, row, waiting: false });
      if (shown.historyMore) line("history-more", "Older sessions are on the Walkr page.");
    }
    if (full && this.state === "ok" && !shown.waiting.length && !shown.history.length && !this.faults.length) line("empty", "No saved Walkr sessions.");
    for (const fault of this.faults) line(`fault-${fault.machine ?? "here"}`, `${fault.machine ?? "This computer"}: the Walkr sessions could not be read.`);
    if (this.limited) line("limited", "Only the first 5,000 entries of a Compare sessions folder are read. That computer lists no Feedback session.");
    if (this.failed && this.state === "ok") line("stale", "The last read failed. This list is from the read before.");
    return items;
  }

  item(item, t, now, mono, hairline = false) {
    if (item.line !== undefined) {
      if (hairline) {
        return div().id(`walkr-${item.key}`).h(HAIRLINE_LINE).flex_none().w_full().px(S.padX).flex().items_center()
          .text_size(item.action ? S.fontSize.small : S.fontSize.body)
          .text_color(item.action ? t.muted : t.dim).truncate()
          .when(Boolean(item.action), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .child(item.line);
      }
      return div().id(`walkr-${item.key}`).h(LINE).flex_none().px(item.action ? 16 : 10).flex().items_center().text_size(12).text_color(item.action ? t.accent : t.dim).truncate()
        .when(Boolean(item.action), (el) => el.cursor_pointer()).child(item.line);
    }
    if (item.site !== undefined) {
      const { title, sub, link, button } = item.site;
      const failed = sub && (this.siteNote === sub || this.lanNote === sub) && !sub.startsWith("Opened") && sub !== "Copied.";
      if (hairline) {
        const dotColor = button
          ? (this.starting ? t.working : (t.idle ?? t.dim))
          : (item.key === "site" ? (this.site?.live ? t.done : t.working) : null);
        return div().id(`walkr-${item.key}`).h(HAIRLINE_SITE).flex_none().w_full().px(S.padX).py(3)
          .child(v_flex().size_full().px(S.padX).justify_center().gap(2)
            .rounded(S.radius.card).bg(t.surface).border_1().border_color(button ? t.input : t.border)
            .cursor_pointer().hover((s) => s.bg(t.hover))
            .child(h_flex().items_center().gap(S.gap).min_w(0)
              .when(dotColor !== null, (e) => e.child(div().flex_none().size(S.dot).rounded(S.radius.dot).bg(dotColor)))
              .child(div().flex_1().min_w(0).truncate().text_size(S.fontSize.body).font_semibold().text_color(t.foreground).child(title))
              .when(Boolean(link), (e) => e.child(div().flex_none().text_size(S.fontSize.small).text_color(t.muted).child("↗"))))
            .child(div().when(item.key === "site" && Boolean(link), (e) => e.font_family(mono))
              .text_size(S.fontSize.small).text_color(failed ? t.blocked : t.muted).truncate().child(sub ?? "")));
      }
      return v_flex().id(`walkr-${item.key}`).h(SITE).flex_none().mx(6).px(10).justify_center().gap(3).rounded(7).cursor_pointer()
        .border_1().border_color(button ? t.accent : t.border).hover((s) => s.bg(t.hover))
        .child(div().truncate().font_semibold().text_color(link ? t.accent : t.foreground).child(link ? `${title} ↗` : title))
        .child(div().text_size(11).text_color(failed ? t.blocked : t.dim).truncate().child(sub ?? ""));
    }
    if (item.head !== undefined) {
      if (hairline) {
        return div().id(`walkr-${item.key}`).h(HAIRLINE_HEAD).flex_none().w_full().px(S.padX).flex().items_end().pb(4)
          .text_size(S.fontSize.label).font_semibold().text_color(t.dim).child(item.head.toUpperCase());
      }
      return div().id(`walkr-${item.key}`).h(HEAD).flex_none().px(10).flex().items_end().pb(4).text_size(11).font_semibold().text_color(t.muted).child(item.head);
    }
    const { row, waiting } = item;
    const key = rowKey(row.machine, row.id);
    const fresh = waiting && (this.freshUntil?.get(key) ?? 0) > now;
    const note = this.note?.id === row.id && (this.note.machine ?? null) === (row.machine ?? null) ? this.note.text : null;
    const where = row.machine ? `${row.repo ?? "No repository"} · ${row.machine}` : row.repo ?? "No repository";
    const finding = waiting && (row.machine ?? null) === (this.opening?.machine ?? null) && this.opening?.id === row.id;
    const sub = finding ? "Finding the page…" : note ?? `${where} · ${age(waiting ? row.created : row.updated ?? row.created, now)}`;
    if (hairline) {
      return v_flex().id(`walkr-row-${key}`).h(HAIRLINE_ROW).flex_none().w_full().px(S.padX).justify_center().gap(1)
        .rounded(S.radius.panel).cursor_pointer().hover((s) => s.bg(t.hover))
        .when(fresh, (e) => e.bg(alpha(t.blocked, "18")).border_l(2).border_color(t.blocked))
        .child(h_flex().gap(S.gap).items_center().min_w(0)
          .when(waiting, (e) => e.child(div().flex_none().size(S.dot).rounded(S.radius.dot).bg(t.blocked)))
          .child(div().flex_1().min_w(0).text_size(S.fontSize.body).text_color(t.foreground).truncate().child(row.title?.trim() || "Untitled session")))
        .child(div().font_family(mono).text_size(S.fontSize.small).text_color(note && !note.startsWith("Opened") ? t.blocked : t.muted).truncate().child(sub));
    }
    return v_flex().id(`walkr-row-${key}`).h(ROW).flex_none().mx(6).px(8).justify_center().gap(2).rounded(7).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .when(fresh, (e) => e.bg(alpha(t.blocked, "20")).border_1().border_color(alpha(t.blocked, "80")))
      .child(h_flex().gap(6).items_center().min_w(0)
        .when(waiting, (e) => e.child(div().flex_none().w(6).h(6).rounded_full().bg(t.blocked)))
        .child(div().flex_1().min_w(0).truncate().child(row.title?.trim() || "Untitled session")))
      .child(div().text_size(11).text_color(note && !note.startsWith("Opened") ? t.blocked : t.dim).truncate().child(sub));
  }

  // A click on the header folds this panel in the right rail to its header, or opens it again (fold.js).
  foldClick() {
    this.claimPeekForOwner();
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

  header(t, mono, hairline = false) {
    const badge = this.count > 99 ? "99+" : String(this.count);
    if (hairline) {
      return h_flex().id("walkr-head").h(FOLD_HEAD).flex_none().px(S.padX).gap(S.gap).items_center().border_b(S.border).border_color(t.border)
        .cursor_pointer().on_click(() => this.foldClick())
        .when(Boolean(this.shown), (el) => el.child(
          div().id("walkr-back").h(S.controlHeight).px(7).flex().flex_none().items_center().justify_center()
            .rounded(S.radius.control).bg(t.raised).border_1().border_color(t.input)
            .text_size(S.fontSize.small).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { this.claimPeekForOwner(); cx.stop_propagation(); this.shown = null; this.wanted = null; cx.notify(); this.refresh(cx); }).child("←"),
        ))
        .when(this.foldMark() !== null, (el) => el.child(div().w(10).flex_none().text_size(S.fontSize.label).text_color(t.dim).child(this.foldMark())))
        .child(div().flex_none().text_size(S.fontSize.body).font_semibold().text_color(t.foreground).child("Walkr"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(S.fontSize.small).text_color(t.muted)
          .child(this.shown ? this.shown.title?.trim() || "Untitled session" : ""))
        .when(this.count > 0, (el) => el.child(
          div().flex_none().px(6).h(18).flex().items_center().rounded(S.radius.badge)
            .border_1().border_color(t.blocked).font_family(mono)
            .text_size(S.fontSize.label).font_medium().text_color(t.blocked).child(badge),
        ));
    }
    return h_flex().id("walkr-head").h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .cursor_pointer().on_click(() => this.foldClick())
      .when(Boolean(this.shown), (el) => el.child(div().id("walkr-back").w(20).cursor_pointer().text_color(t.muted)
        .on_click((_e, cx) => { this.claimPeekForOwner(); cx.stop_propagation(); this.shown = null; this.wanted = null; cx.notify(); this.refresh(cx); }).child("←")))
      .when(this.foldMark() !== null, (el) => el.child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(this.foldMark())))
      .child(div().font_semibold().child("Walkr"))
      .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim)
        .child(this.shown ? this.shown.title?.trim() || "Untitled session" : ""))
      .when(this.count > 0, (el) => el.child(div().flex_none().px(7).h(20).flex().items_center().rounded(10)
        .bg(t.accent).text_color(t.accent_foreground).text_size(11).font_semibold().child(badge)));
  }

  shownView(t, hairline = false) {
    const shown = this.shown;
    if (hairline) {
      if (!shown.markdown) {
        if (shown.error) {
          return div().mx(S.padX).mt(8).px(S.padX).py(8).rounded(S.radius.card)
            .bg(alpha(t.blocked, "14")).border_1().border_color(alpha(t.blocked, "66"))
            .text_size(S.fontSize.small).text_color(t.blocked).child(shown.error);
        }
        return div().px(S.padX).py(10).text_size(S.fontSize.body).text_color(t.dim).child("Reading the session…");
      }
      const docStyle = {
        foreground: hex(t.foreground),
        muted_foreground: hex(t.muted),
        border: hex(t.border),
        code_background: hex(t.canvas),
        inline_code_background: hex(t.surface),
        heading_color: hex(t.foreground),
        heading_sizes: [15, 13, 12],
        heading_weight: 600,
        paragraph_gap: 8,
        code_block_radius: S.radius.card,
        code_block_border: S.border,
        code_block_padding_x: S.padX,
        code_text_size: S.fontSize.small,
      };
      // Links in the record go nowhere: the record is untrusted text.
      return div().flex_1().min_h(0).px(S.padX).py(8)
        .child(TextView.markdown(`walkr-doc-${rowKey(shown.machine, shown.id)}`, shown.markdown, docStyle).selectable(true).scrollable(true).size_full()
          .on_link_click(() => this.claimPeekForOwner()));
    }
    if (!shown.markdown) {
      return div().p(14).text_size(12).text_color(shown.error ? t.blocked : t.dim).child(shown.error ?? "Reading the session…");
    }
    // Links in the record go nowhere: the record is untrusted text.
    return div().flex_1().min_h(0).px(14).py(10)
      .child(TextView.markdown(`walkr-doc-${rowKey(shown.machine, shown.id)}`, shown.markdown).selectable(true).scrollable(true).size_full()
        .on_link_click(() => this.claimPeekForOwner()));
  }

  render(cx) {
    const t = theme();
    const hairline = isHairline();
    const mono = monoFont();
    const framed = !props()?.overlay;
    const root = v_flex().id("walkr").size_full().min_h(0).overflow_hidden().text_color(t.foreground)
      .when(!this.isCheck, el => watchPeekDrag(el, this))
      .on_mouse_down("left", () => this.claimPeekForOwner())
      .text_size(hairline ? S.fontSize.body : 13)
      .when(framed && hairline, (el) => el.rounded(S.radius.panel).bg(t.chrome).border_1().border_color(t.border))
      .when(framed && !hairline, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(this.header(t, mono, hairline));
    if (this.shown) return root.child(this.shownView(t, hairline));
    const items = this.items(hairline);
    const now = Date.now();
    return root.child(div().flex_1().min_h(0).relative().py(4)
      .child(v_virtual_list("walkr-list", items.length, items.map((item) => item.size), (index) => items[index].key,
        (range) => items.slice(range.start, range.end).map((item) => this.item(item, t, now, mono, hairline))).size_full()
        // A handler inside the renderer of a virtual list throws, and then the list draws nothing:
        // the list takes the click and names the row by its key, the session ID.
        .on_item_click((key, cx) => {
          this.claimPeekForOwner();
          if (key === "site") return this.site_click(cx);
          if (key === "lan" || key === "lan-copy") return this.lan_click(key === "lan-copy", cx);
          const item = items.find((entry) => entry.key === key && entry.row);
          if (item) this.pick(item.row, item.waiting, cx);
        }))
      .child(Scrollbar.vertical("walkr-list").absolute().inset_0()));
  }
}
