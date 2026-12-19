// Artifacts: the local servr server and artifactr store of tenant-pi (`servr` and `artifactr`) in a
// panel. It shows the server's state with its button, opens the index, and lists the stored pages,
// newest first. A mod shows no web page: each page opens in the system browser.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list } from "gpui-base";
import { exec, home, notify, theme, checking, layout, props, run, settings, setShared, shared } from "herdr";
import { FOLD_KEY, foldCommands, isFolded, railBlock } from "../_lib/fold.js";
import { isHairline, HAIRLINE_SHAPES as S } from "../_lib/look.js";
import { RAIL_RESIZE_KEY } from "../_lib/rail-resize.js";
import {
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
  savePeek, signalOpenFailed, takeSignalCheck, watchPeekDrag, waitingForRestore,
} from "../_lib/rail-signal-host.js";

/** The name of this mod in a layout block, and the height of its header: the height of the folded block. */
const FOLD_MOD = "artifacts", FOLD_HEAD = 42;
const alpha = (hex, aa) => (typeof hex === "string" && hex.length === 7 ? hex + aa : hex);
const monoFont = () => {
  try {
    const f = settings()?.font_family;
    if (typeof f === "string" && f) return f;
  } catch { /* settings unavailable */ }
  return "JetBrains Mono";
};
import { parseStatus, parseList, afterRead, shownRows, recentRows, listCases, rowCount, rowDetail, ROWS_KEY, ROW_CHOICES, RECENT_MS, commandFailure, rejection, missingProgram, openTarget, confirmClick, CONFIRM_MS, serverId, changedServer, nextRead, LIST_RETRY, runSteps, clean, MAX_ENTRIES, REASON_CHARS } from "./logic.js";
import { NEW_KEY, SEEN_KEY, countNewPages, openPlan, sameSeen } from "./new-mark.js";
import { OPEN_KEYS, blockOwners, mountRequests, ownBlock, takeRequest } from "../_lib/rail-open.js";

/** Minimum interval in ms between repeated publishes of an unchanged `artifacts.new` count. */
const PUBLISH_EVERY = 60_000;

/** The words of each case of listCases (logic.js): the line in place of the rows, and the note at the cap. */
const EMPTY_LINE = {
  reading: "Reading the list…", unread: "The list is not read yet.", unmatched: "No artifact matches the filter.",
  recent: "No artifact from the last 12 hours.",
  archived: "No unarchived artifact is in the list.", none: "No artifact is stored yet.",
};
const CAP_LINE = {
  first: `Showing the first ${MAX_ENTRIES} artifacts.`,
  archived: `The list holds the first ${MAX_ENTRIES} valid artifacts, archived ones included.`,
};

/** The single right-rail copy allowed to write `artifacts.new` and `artifacts.seen`. */
let writer = null;

/** Shared key of the open request of the rail button (`flat-tabs`, ../_lib/rail-open.js). */
const OPEN_KEY = OPEN_KEYS.artifacts;
/** The request ids that a copy of this mod took: module state, which all copies share, so an id
 *  that one copy took opens nothing in another copy or in one that replaces it (rail-open.js). */
const taken = new Set();
/** The live copies of this mod: each joins when it starts and leaves at `close`. A copy cannot
 *  learn its block, so a request that two of them could serve opens no page (blockOwners). */
const live = new Set();

// One tick, in ms. A tick starts the automatic read that is due (nextRead of logic.js), and none
// while another runs. The panel reads the server only through `servr` and `artifactr`: the status
// with `servr --json status`, the pages and their changes with `artifactr --json --here list`. It sends
// the server no request of its own, so the login of the server does not stop it.
const TICK = 1000;
// How long each run may take, in ms: the bounds the earlier app gives the same program.
const BOUNDS = { status: 15000, list: 15000, start: 90000, off: 30000 };
const ROW = 48;
const HAIRLINE_ROW = 34;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// A check runs init() for real: there the panel shows a running server from this fixed text and
// runs no program. One entry is recent so the default slim panel exercises its virtual list.
const CHECK_STATUS = JSON.stringify({ state: "running", url: "http://127.0.0.1:6790/artifactr", schema: 2, pid: 1, port: 6790, host: "127.0.0.1", pages: { artifactr: "http://127.0.0.1:6790/artifactr" } });
const checkList = () => JSON.stringify([
  { slug: "a".repeat(32), title: "A stored page", expires: "never", repo: "example-repo", created: new Date(Date.now() - 60_000).toISOString() },
  { slug: "b".repeat(32), title: "An older page", expires: "2026-12-01T00:00:00Z", repo: null, created: 1764201600000 },
]);

const notInstalled = (name) => Object.assign(new Error(`The ${name} command is not installed.`), { missing: true });
const same = (a, b) => a?.kind === b?.kind && a?.origin === b?.origin && a?.index === b?.index && a?.pid === b?.pid && a?.reason === b?.reason;
// The same running server: the same origin and pid (serverId). A server that replaced it on the same
// port is another one. The fields are compared, not serverId, which is null for each server with no pid.
const sameServer = (a, b) => a?.kind === "running" && b?.kind === "running" && a.origin === b.origin && a.pid === b.pid;

export default class Artifacts extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Filter by title or repo" });
    this.input.on("change", (_e, cx) => { this.claimPeekForOwner(); this.query = this.input.value(); cx.notify(); });
    this.input.on("submit", (_e, cx) => { this.claimPeekForOwner(); const first = shownRows(this.entries, this.query, shared(ROWS_KEY)).rows[0]; if (first) this.open(first.url, cx); });
    this.input.on("focus", (_e, cx) => { this.claimPeekForOwner(); this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.programs = {};    // the last path that ran, by command name (`servr`, `artifactr`): on PATH, else ~/.local/bin/<name>
    this.status = null;    // null until the first answer, then {kind: running|stopped|unknown|missing, ...}
    this.entries = []; this.archived = []; this.query = ""; this.dropped = 0; this.more = false;
    this.listed = null;    // the list of the last good `artifactr --json --here list`, its output as `text` (afterRead), null before the first
    this.count = null; this.listError = null; this.listFailedAt = null;
    this.reading = null;   // the promise of the automatic read that runs, else null: one CLI process at a time
    this.busy = null;      // "start" | "stop" | "restart" while it runs
    this.error = null;     // the last failed start, stop or restart, until dismissed or the next one
    this.openError = null; // the last failed open in the browser, until dismissed or the next open
    this.armed = null;     // {kind, server, at}: Stop or Restart after its first click (confirmClick)
    this.serial = 0; this.fence = 0; this.stored = 0;
    this.statusEndedAt = -Infinity; this.listEndedAt = -Infinity; // when the last status and list reads ended
    this.nextExpiryAt = Infinity; // earliest epoch ms when a currently shown recent row leaves the 12-hour window
    this.published = null;
    this.signalTracker = createArrivalTracker();
    this.freshUntil = new Map();
    this.pendingPeek = null;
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
    this.isCheck = checking();
    if (this.isCheck) {
      this.status = parseStatus(CHECK_STATUS);
      this.take(parseList(checkList(), this.status));
      return;
    }
    this.startRead(cx);
    cx.timer.every(TICK, (cx) => this.tick(cx));
  }

  close() {
    if (writer === this) writer = null;
    live.delete(this);
  }

  isWriter() {
    if (this.isCheck || props()?.overlay || !railBlock(layout(), FOLD_MOD)) return false;
    if (writer === null) writer = this;
    return writer === this;
  }

  take(list) {
    this.entries = list.entries; this.archived = list.archived; this.dropped = list.dropped; this.more = list.more;
  }

  isOpen(now = Date.now()) {
    return !waitingForRestore() && isPanelLookingAt(layout(), FOLD_MOD, FOLD_HEAD, currentPeek(), shared("layout"), now);
  }

  otherCopies() {
    return [...live].filter(copy => copy !== this).map(copy => copy.ownProps);
  }

  claimPeekForOwner() {
    if (this.isCheck) return;
    this.pendingPeek = null;
    claimPeek();
  }

  observeArrivals(cx, now = Date.now()) {
    if (this.isCheck || !this.isWriter() || this.status?.kind !== "running" || this.listed === null || this.listError) return;
    const tracker = (this.signalTracker ??= createArrivalTracker());
    const complete = !this.more && this.dropped === 0;
    const arrivedSlugs = tracker.observeList(
      this.entries.map((entry) => entry.slug),
      { complete, extraSeenKeys: this.archived },
    );
    if (arrivedSlugs.length === 0) return;
    const wanted = new Set(arrivedSlugs);
    const items = this.entries.filter((entry) => wanted.delete(entry.slug));
    this.signalNewEntries(items, cx, now);
  }

  signalNewEntries(entries, _cx, now = Date.now()) {
    if (this.isCheck || !this.isWriter() || !Array.isArray(entries) || entries.length === 0) return;
    const cfg = signalSettings(shared(SIGNAL_SETTINGS_KEY), FOLD_MOD);
    if (!cfg.enabled) return;
    if (this.isOpen(now)) return;
    const markUntil = now + Math.max(cfg.peekMs, cfg.toastMs) + 4_000;
    const fresh = (this.freshUntil ??= new Map());
    for (const entry of entries) {
      fresh.set(entry.slug, markUntil);
    }
    if (cfg.toast) {
      for (const payload of buildSignalNotifications(FOLD_MOD, entries, { toastMs: cfg.toastMs })) {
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
      for (const [slug, until] of this.freshUntil.entries()) {
        if (until <= now) {
          this.freshUntil.delete(slug);
          pruned = true;
        }
      }
      if (pruned) cx?.notify?.();
    }
  }

  publishNew(count, now = Date.now()) {
    if (!this.isWriter()) return;
    const prev = this.published;
    if (prev && prev.count === count && (count === 0 || (now >= prev.at && now - prev.at < PUBLISH_EVERY))) return;
    const value = { count, at: now };
    this.published = value;
    setShared(NEW_KEY, value);
  }

  // The open request goes first: the page to open is chosen from the seen list before an open panel
  // moves it (countNewPages), and while a fresh request waits, here or for another copy, the seen
  // list does not move.
  syncNew(cx, now = Date.now()) {
    const served = this.serveOpen(cx, now);
    if (served === "wait" || served === "other") return;
    if (!this.isWriter() || this.status?.kind !== "running" || this.listed === null || this.listError) return;
    const prevSeen = shared(SEEN_KEY);
    const next = countNewPages(this.entries, prevSeen, this.isOpen(now), { more: this.more, dropped: this.dropped }, this.archived);
    if (next.seen !== prevSeen && !sameSeen(prevSeen, next.seen)) setShared(SEEN_KEY, next.seen);
    this.publishNew(next.count, now);
  }

  // The open request of the rail button: only the copy of the block that the button showed takes it
  // (ownBlock), one time, and clears it before the page opens. The oldest new page (openPlan of
  // new-mark.js) opens as a click on its row does (open: the address guard); with none, a server
  // that does not run, or a failed last list read, the panel only shows. When another live copy
  // passes ownBlock too, the request is cleared and no page opens.
  // Returns the state of takeRequest (rail-open.js).
  serveOpen(cx, now = Date.now()) {
    const value = shared(OPEN_KEY);
    if (value === null || value === undefined || this.isCheck) return "none";
    // This copy, and the props that each other live copy read when it started.
    const others = this.otherCopies();
    const owners = (block) => blockOwners(layout(), block, FOLD_MOD, props(), others);
    const step = takeRequest(value, now, this.requests, owners, (requestedItem) => openPlan({
      status: this.status, listed: this.listed, listError: this.listError, busy: this.busy, entries: this.entries,
      seen: shared(SEEN_KEY), more: this.more, dropped: this.dropped, requestedItem,
    }));
    if (step.clear) setShared(OPEN_KEY, null);
    if (step.target) {
      this.open(step.target, cx);
      if (value.item && this.openError) signalOpenFailed(FOLD_MOD);
    }
    return step.state;
  }

  isFull() {
    return props()?.full === true;
  }

  // A tick runs no program when no read is due. The marks follow the rows of the last good list on
  // each tick, so opening the panel acknowledges its rows within a tick. In the default slim form,
  // re-render once a currently shown page crosses the 12-hour cutoff.
  tick(cx) {
    if (this.busy) return;
    this.stepPeek(cx);
    this.syncNew(cx);
    if (!this.reading && shared(checkKey(FOLD_MOD)) && this.isWriter()) {
      const check = takeSignalCheck(FOLD_MOD, this.checks, this.otherCopies());
      if (check && this.status?.kind === "running") return this.readList(cx, check);
      if (check) signalOpenFailed(FOLD_MOD);
    }
    this.startRead(cx);
    if (!this.isFull() && this.status?.kind === "running" && Date.now() > this.nextExpiryAt) cx.notify();
  }

  // Starts the automatic read that is due, if any: one CLI process at a time (nextRead).
  startRead(cx) {
    const read = nextRead({
      reading: this.reading !== null, busy: this.busy, kind: this.status?.kind ?? "unknown",
      statusEndedAt: this.statusEndedAt, listEndedAt: this.listEndedAt, listFailedAt: this.listFailedAt,
    }, Date.now());
    if (read === "status") this.readStatus(cx);
    else if (read === "list") this.readList(cx);
  }

  // Runs `name` (`servr` or `artifactr`): on PATH first, then ~/.local/bin, where the kit links it
  // and a desktop start's PATH often does not reach. The place that ran last goes first; when it is
  // gone, the other place runs in the same call. Only a missing program tries the next place:
  // a refusal, a timeout or a permission error is the answer. Rejects with `missing` when
  // neither is there.
  async run(name, args, timeout) {
    const programs = (this.programs ??= {});
    const places = [name, `${home()}/.local/bin/${name}`];
    const cached = programs[name];
    const commands = cached ? [cached, ...places.filter((c) => c !== cached)] : places;
    for (const command of commands) {
      try {
        const result = await exec(command, args, { timeout });
        programs[name] = command;
        return result;
      } catch (e) {
        if (!missingProgram(e)) throw e;
      }
    }
    delete programs[name];
    throw notInstalled(name);
  }

  async statusAnswer() {
    try {
      const result = await this.run("servr", ["--json", "status"], BOUNDS.status);
      const failed = commandFailure("servr --json status", result);
      return failed ? { kind: "unknown", reason: failed } : parseStatus(result.stdout.trim());
    } catch (e) {
      return e?.missing ? { kind: "missing" } : { kind: "unknown", reason: rejection("servr --json status", e) };
    }
  }

  // Marks an automatic read as running and returns the function that ends it. A button waits for
  // the promise in `reading` before its first command.
  beginRead() {
    let end;
    this.reading = new Promise((resolve) => { end = resolve; });
    return () => { this.reading = null; end(); };
  }

  // An automatic status read. When it ends, the read that is due next starts at once.
  readStatus(cx) {
    const ended = this.beginRead();
    const serial = ++this.serial;
    cx.spawn(async (cx) => {
      const answer = await this.statusAnswer();
      this.statusEndedAt = Date.now();
      ended();
      this.store(serial, answer, cx);
      this.startRead(cx);
    });
  }

  // Keeps an answer, unless a later read answered or a start or stop began after this read did:
  // a read from before a stop must not show the server as running.
  store(serial, answer, cx) {
    if (serial <= this.fence || serial <= this.stored) return;
    this.stored = serial;
    const before = this.status;
    this.status = answer;
    const moved = !sameServer(before, answer);
    // An arm is for one server: another one, or none, ends it, so no "Confirm stop" shows for it.
    const disarm = this.armed !== null && this.armed.server !== serverId(answer);
    if (disarm) this.armed = null;
    if (moved) {
      this.listed = null; this.count = null; this.listError = null; this.listFailedAt = null; this.listEndedAt = -Infinity;
      this.published = null;
      this.take({ entries: [], archived: [], dropped: 0, more: false });
      // The rows of a server that ran go, so their marks go too. The seen slugs stay: the store is the same.
      if (before?.kind === "running") this.publishNew(0);
      if (answer.kind === "running") this.startRead(cx);
    }
    if (disarm || !same(before, answer)) cx.notify();
  }

  // Whether a list read that started for `status` is still for the server of the last status read.
  current(status) {
    return sameServer(this.status, status);
  }

  // An automatic list read: `artifactr --json --here list`, the store of this computer, the one the
  // local server shows, also when the key `remote` sends the other commands to another computer. The
  // CLI reads the store itself. A CLI with the JSON form of the list prints it; an older one takes the
  // same flags and prints the text form (parseList reads both). One read serves the change check and
  // the list: the same output as the last good read changes nothing. A failed read shows why until a
  // read succeeds, and the rows stay.
  readList(cx, check = null) {
    const status = this.status;
    const ended = this.beginRead();
    cx.spawn(async (cx) => {
      let text = null, error = null;
      try {
        const result = await this.run("artifactr", ["--json", "--here", "list"], BOUNDS.list);
        error = commandFailure("artifactr --json --here list", result);
        if (!error) text = result.stdout;
      } catch (e) {
        error = e?.missing ? e.message : rejection("artifactr --json --here list", e);
      }
      ended();
      if (this.current(status)) {
        this.listEndedAt = Date.now();
        this.takeList(status, text, error, cx);
      }
      if (check && live.has(this)) {
        const matched = this.current(status) && this.isWriter() && openPlan({
          status, listed: this.listed, listError: this.listError, busy: this.busy, entries: this.entries, requestedItem: check.item,
        }).target;
        if (revealCheckedSignal(FOLD_MOD, check, this.startedAt, this.otherCopies(), matched)) this.serveOpen(cx);
      }
      this.startRead(cx);
    });
  }

  // A run that failed, or an answer that is no list (afterRead: JSON but not one whole array, or a
  // nonblank answer with no page of this server), is a failed read: the rows of the last good read stay.
  takeList(status, text, error, cx) {
    const read = error === null ? afterRead(this.listed, text, status) : { list: this.listed, error };
    if (read.error !== null) {
      this.listFailedAt = Date.now();
      const shown = `The page list was not read (${read.error.replace(/\.$/, "")}); run artifactr doctor in a terminal to find the cause, and the panel tries again in ${LIST_RETRY / 1000} s.`;
      if (shown !== this.listError) { this.listError = shown; cx.notify(); }
      return;
    }
    const failed = this.listError !== null;
    this.listError = null; this.listFailedAt = null;
    const changed = read.list !== this.listed;
    if (changed) { this.take(read.list); this.listed = read.list; this.count = read.list.total; }
    this.syncNew(cx);
    this.observeArrivals(cx);
    if (changed || failed) cx.notify();
  }

  // A click on Start, Stop or Restart. Stop and Restart run on the second click of the same button
  // for the same server within CONFIRM_MS; the first click arms it, and the arm ends after that.
  press(kind, cx) {
    const click = confirmClick(this.armed, kind, serverId(this.status), Date.now());
    const server = this.armed?.server ?? null;
    this.armed = click.armed;
    if (click.run) { this.act(kind, cx, server); return; }
    const armed = this.armed;
    cx.timer.after(CONFIRM_MS, (cx) => { if (this.armed === armed) { this.armed = null; cx.notify(); } });
    cx.notify();
  }

  // The label of a server button: "Confirm stop" while its first click waits for the second.
  label(kind, text) {
    return this.armed?.kind === kind ? `Confirm ${kind}` : text;
  }

  // A click acts only on the button that was shown: the same state, and no other button running.
  // `busy` starts no new automatic read, and the first command waits for the one that runs: one
  // CLI process at a time. Stop and Restart read the status again first and run only when
  // it names `server`, the server of the confirmed click: another program may have replaced it
  // since the last read.
  act(kind, cx, server = null) {
    if (this.busy || this.status?.kind !== (kind === "start" ? "stopped" : "running")) return;
    this.busy = kind; this.error = null;
    this.fence = ++this.serial;
    const steps = { start: ["start"], stop: ["off"], restart: ["off", "start"] }[kind];
    cx.spawn(async (cx) => {
      await this.reading;
      if (kind !== "start") {
        const serial = ++this.serial;
        const answer = await this.statusAnswer();
        this.statusEndedAt = Date.now();
        this.store(serial, answer, cx);
        const why = changedServer(server, answer);
        if (why) {
          this.busy = null;
          this.error = `Nothing ran: ${clean(why, REASON_CHARS)}.`;
          cx.notify();
          return;
        }
      }
      // A step that fails, or an `off` that warns, ends the action: Restart then runs no `start`.
      this.error = await runSteps(steps, (step) => this.run("servr", [step], BOUNDS[step]));
      // Reads that began before now are older than this action; this read counts.
      this.fence = ++this.serial;
      const serial = ++this.serial;
      const answer = await this.statusAnswer();
      this.statusEndedAt = Date.now();
      this.busy = null;
      this.store(serial, answer, cx);
      cx.notify();
    });
    cx.notify();
  }

  // Opens a page of the server that answered the last status read, and no other address, in the
  // system browser: `cx.open_url`, which takes only an absolute http or https URL with a host. What
  // the browser does after that, the panel does not see.
  open(url, cx) {
    this.claimPeekForOwner();
    const target = openTarget(this.status, url);
    if (!target) {
      this.openError = "Not opened: the address is not a page of the running servr server.";
      cx.notify();
      return;
    }
    try {
      cx.open_url(target);
      this.openError = null;
    } catch (e) {
      this.openError = `Not opened: ${clean(e?.message ?? e, REASON_CHARS)}`;
    }
    cx.notify();
  }

  render(_cx) {
    const t = theme();
    const mono = monoFont();
    const hairline = isHairline();
    const full = this.isFull();
    return v_flex().id("artifacts").size_full().min_h(0)
      .when(!this.isCheck, el => watchPeekDrag(el, this))
      .on_mouse_down("left", () => this.claimPeekForOwner())
      .when(hairline, (el) => el.rounded(S.radius.panel).overflow_hidden().bg(t.chrome).border_1().border_color(t.border).text_color(t.foreground).text_size(S.fontSize.body))
      .when(!hairline, (el) => el.rounded(12).overflow_hidden().bg(t.chrome).border_1().border_color(t.border).text_color(t.foreground).text_size(12))
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      })
      .child(this.header(t, mono, hairline, full))
      .when(full, (el) => el.child(this.server(t, mono, hairline)))
      .when(Boolean(this.error), (el) => el.child(this.failure(t, "error", this.error, () => { this.error = null; }, hairline)))
      .when(Boolean(this.openError), (el) => el.child(this.failure(t, "open-error", this.openError, () => { this.openError = null; }, hairline)))
      .child(this.status?.kind === "running" ? this.pages(t, hairline, full) : this.idle(t, hairline, full));
  }

  button(t, id, label, enabled, action, primary = false, hairline = false) {
    if (hairline) {
      return div().id(id).h(S.controlHeight).px(primary ? 9 : 8).flex().flex_none().items_center().rounded(S.radius.control)
        .text_size(S.fontSize.small)
        .when(enabled && primary, (el) => el.bg(t.solid).text_color(t.solid_foreground).font_semibold().cursor_pointer().hover((s) => s.opacity(0.9)))
        .when(!primary, (el) => el.bg(t.raised).border_1().border_color(t.input).font_medium().text_color(enabled ? t.foreground : t.dim)
          .when(enabled, (b) => b.cursor_pointer().hover((s) => s.bg(t.hover))))
        .when(!enabled && primary, (el) => el.bg(t.raised).border_1().border_color(t.input).font_semibold().text_color(t.dim))
        .on_click((_e, cx) => { this.claimPeekForOwner(); cx.stop_propagation(); if (enabled) action(cx); })
        .child(label);
    }
    return div().id(id).h(primary ? 24 : 22).px(10).flex().flex_none().items_center().rounded_full().text_size(primary ? 11 : 10.5).font_semibold()
      .border_1().border_color(enabled && primary ? t.solid : t.input)
      .when(enabled && primary, (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(!primary, (el) => el.text_color(enabled ? t.muted : t.dim))
      .when(!enabled && primary, (el) => el.bg(t.raised).text_color(t.dim))
      .when(enabled, (el) => el.cursor_pointer().hover((s) => (primary ? s.opacity(0.9) : s.bg(t.hover).text_color(t.foreground))))
      .on_click((_e, cx) => { this.claimPeekForOwner(); cx.stop_propagation(); if (enabled) action(cx); })
      .child(label);
  }

  segButton(t, id, label, action) {
    return div().id(id).h(20).px(8).flex().flex_none().items_center().rounded_full()
      .text_size(10.5).font_semibold().text_color(t.foreground)
      .cursor_pointer().hover((s) => s.bg(t.raised))
      .on_click((_e, cx) => { this.claimPeekForOwner(); cx.stop_propagation(); action(cx); })
      .child(label);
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

  header(t, mono, hairline = false, full = false) {
    const kind = this.status?.kind ?? "checking";
    const running = kind === "running";
    const doing = { start: "Starting", stop: "Stopping", restart: "Restarting" }[this.busy];
    const slimBusy = !full && Boolean(this.busy);
    const slimStart = !full && !this.busy && kind === "stopped";
    const showIndex = full || running;
    if (hairline) {
      return h_flex().id("artifacts-head").h(FOLD_HEAD).flex_none().px(S.padX).gap(S.gap).items_center().border_b(S.border).border_color(t.border)
        .cursor_pointer().on_click(() => this.foldClick())
        .when(this.foldMark() !== null, (el) => el.child(div().w(10).flex_none().text_size(S.fontSize.label).text_color(t.dim).child(this.foldMark())))
        .child(div().text_size(S.fontSize.body).font_semibold().text_color(t.foreground).child("Artifactr"))
        .when(running && this.count !== null, (el) => el.child(
          div().px(6).h(18).flex().items_center().rounded(S.radius.badge).border_1().border_color(t.border).font_family(mono).text_size(S.fontSize.label).text_color(t.muted).child(String(this.count)),
        ))
        .child(div().flex_1())
        .when(slimBusy, (el) => el
          .child(div().flex_none().text_color(t.muted).frames(SPINNER, 90).child(SPINNER[0]))
          .child(div().flex_none().text_size(S.fontSize.small).text_color(t.muted).child(`${doing}…`)))
        .when(slimStart, (el) => el.child(this.button(t, "start", "Start", true, (cx) => this.press("start", cx), true, true)))
        .when(showIndex, (el) => el.child(this.button(t, "open-index", "Open index", running, (cx) => this.open(this.status.index, cx), false, true)));
    }
    return h_flex().id("artifacts-head").h(FOLD_HEAD).flex_none().px(12).gap(7).items_center().border_b(1).border_color(t.border)
      .cursor_pointer().on_click(() => this.foldClick())
      .when(this.foldMark() !== null, (el) => el.child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(this.foldMark())))
      .child(div().text_size(12.5).font_bold().text_color(t.foreground).child("Artifactr"))
      .when(running && this.count !== null, (el) => el.child(
        div().px(7).py(1).rounded_full().bg(t.raised).font_family(mono).text_size(10).text_color(t.foreground).child(String(this.count)),
      ))
      .child(div().flex_1())
      .when(slimBusy, (el) => el
        .child(div().flex_none().text_color(t.muted).frames(SPINNER, 90).child(SPINNER[0]))
        .child(div().flex_none().text_size(11.5).text_color(t.muted).child(`${doing}…`)))
      .when(slimStart, (el) => el.child(this.button(t, "start", "Start", true, (cx) => this.press("start", cx), true)))
      .when(showIndex, (el) => el.child(this.button(t, "open-index", "Open index", running, (cx) => this.open(this.status.index, cx))));
  }

  server(t, mono, hairline = false) {
    const s = this.status, kind = s?.kind ?? "checking";
    const [color, word] = {
      checking: [hairline ? (t.idle ?? t.dim) : t.dim, "checking…"],
      running: [hairline ? t.done : t.ansi2, "running"],
      stopped: [hairline ? (t.idle ?? t.dim) : t.dim, "stopped"],
      missing: [t.blocked, "not installed"],
      unknown: [t.blocked, "status unknown"],
    }[kind];
    const where = s?.origin ? s.origin.replace(/^http:\/\//, "") : "";
    const doing = { start: "Starting", stop: "Stopping", restart: "Restarting" }[this.busy];
    if (hairline) {
      return v_flex().flex_none().px(S.padX).py(8).gap(S.gap)
        .when(kind !== "running", (el) => el.border_b(S.border).border_color(t.border))
        .child(h_flex().h(S.rowHeight).gap(S.gap).items_center()
          .child(div().size(S.dot).rounded(S.radius.dot).flex_none().bg(color))
          .child(div().flex_none().text_size(S.fontSize.body).text_color(t.foreground).child(word))
          .child(div().flex_1().min_w(0).font_family(mono).text_size(S.fontSize.small).text_color(t.muted).truncate().child(where))
          .when(Boolean(this.busy), (el) => el
            .child(div().flex_none().text_color(t.muted).frames(SPINNER, 90).child(SPINNER[0]))
            .child(div().flex_none().text_size(S.fontSize.small).text_color(t.muted).child(`${doing}…`)))
          .when(!this.busy && kind === "stopped", (el) => el.child(this.button(t, "start", "Start", true, (cx) => this.press("start", cx), true, true)))
          .when(!this.busy && kind === "running", (el) => el.child(
            h_flex().flex_none().items_center().gap(4)
              .child(this.button(t, "stop", this.label("stop", "Stop"), true, (cx) => this.press("stop", cx), false, true))
              .child(this.button(t, "restart", this.label("restart", "Restart"), true, (cx) => this.press("restart", cx), false, true)),
          )))
        .when(kind === "missing", (el) => el.child(div().text_size(S.fontSize.small).text_color(t.muted).child("No servr command on PATH or in ~/.local/bin. The tenant-pi kit installs it.")))
        .when(kind === "unknown", (el) => el.child(div().text_size(S.fontSize.small).text_color(t.blocked).child(s.reason)));
    }
    return v_flex().flex_none().px(12).py(8).gap(6).border_b(1).border_color(t.border)
      .child(h_flex().h(26).gap(7).items_center()
        .child(div().size(6).rounded_full().flex_none().bg(color))
        .child(div().flex_none().text_size(11.5).text_color(t.foreground).child(word))
        .child(div().flex_1().min_w(0).font_family(mono).text_size(10.5).text_color(t.muted).truncate().child(where))
        .when(Boolean(this.busy), (el) => el
          .child(div().flex_none().text_color(t.muted).frames(SPINNER, 90).child(SPINNER[0]))
          .child(div().flex_none().text_size(11.5).text_color(t.muted).child(`${doing}…`)))
        .when(!this.busy && kind === "stopped", (el) => el.child(this.button(t, "start", "Start", true, (cx) => this.press("start", cx), true)))
        .when(!this.busy && kind === "running", (el) => el.child(
          h_flex().flex_none().items_center().gap(2).p(2).rounded_full().bg(t.canvas).border_1().border_color(t.input)
            .child(this.segButton(t, "stop", this.label("stop", "Stop"), (cx) => this.press("stop", cx)))
            .child(this.segButton(t, "restart", this.label("restart", "Restart"), (cx) => this.press("restart", cx))),
        )))
      .when(kind === "missing", (el) => el.child(div().text_size(11.5).text_color(t.muted).child("No servr command on PATH or in ~/.local/bin. The tenant-pi kit installs it.")))
      .when(kind === "unknown", (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(s.reason)));
  }

  failure(t, id, text, dismiss, hairline = false) {
    if (hairline) {
      return h_flex().flex_none().mx(S.padX).mt(6).px(8).py(6).gap(8).items_start().rounded(S.radius.card).bg(alpha(t.ansi1, "14")).border_1().border_color(alpha(t.ansi1, "66"))
        .child(div().flex_1().min_w(0).text_size(S.fontSize.small).child(text))
        .child(div().id(`${id}-dismiss`).flex_none().text_size(S.fontSize.body).text_color(t.muted).cursor_pointer().on_click((_e, cx) => { this.claimPeekForOwner(); dismiss(); cx.notify(); }).child("×"));
    }
    return h_flex().flex_none().mx(10).mt(8).px(10).py(6).gap(8).items_start().rounded(10).bg(alpha(t.ansi1, "24")).border_1().border_color(alpha(t.ansi1, "66"))
      .child(div().flex_1().min_w(0).text_size(11.5).child(text))
      .child(div().id(`${id}-dismiss`).flex_none().text_size(12).text_color(t.muted).cursor_pointer().on_click((_e, cx) => { this.claimPeekForOwner(); dismiss(); cx.notify(); }).child("×"));
  }

  idle(t, hairline = false, full = false) {
    const kind = this.status?.kind;
    if (full) {
      const text = {
        stopped: "Start the server to list and open its pages.",
        missing: "This panel looks for the command again every minute.",
        unknown: "This panel reads the status again every 10 seconds.",
      }[kind] ?? "Reading the server status…";
      return div().flex_1().p(14).text_size(12).text_color(t.dim).child(text);
    }
    const [color, text] = kind === "missing"
      ? [t.muted, "No servr command on PATH or in ~/.local/bin. The tenant-pi kit installs it."]
      : kind === "unknown"
        ? [t.blocked, this.status.reason]
        : kind === "stopped"
          ? [t.dim, "Start the server to list and open its pages."]
          : [t.dim, "Reading the server status…"];
    if (hairline) return div().flex_1().px(S.padX).py(8).text_size(S.fontSize.small).text_color(color).child(text);
    return div().flex_1().px(12).py(8).text_size(11.5).text_color(color).child(text);
  }

  // The row count choice beside the filter: 10, 25, 50 or All, saved in shared state (ROWS_KEY), so
  // it stays after a restart and is the same in both looks and each copy of the panel.
  countChoice(t, count, hairline) {
    const chips = ROW_CHOICES.map((c, i) => {
      const on = c === count;
      const chip = div().id(`rows-${c}`).h_full().flex().flex_none().items_center()
        .tooltip(c === "all" ? "Show all rows" : `Show ${c} rows`)
        .on_click((_e, cx) => { this.claimPeekForOwner(); cx.stop_propagation(); if (!on) setShared(ROWS_KEY, c); cx.notify(); })
        .child(c === "all" ? "All" : String(c));
      if (hairline) {
        return chip.px(6).text_size(S.fontSize.small).when(i > 0, (el) => el.border_l(S.border).border_color(t.input))
          .when(on, (el) => el.bg(t.raised).font_medium().text_color(t.foreground))
          .when(!on, (el) => el.text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)));
      }
      return chip.px(6).rounded_full().text_size(10.5).font_semibold()
        .when(on, (el) => el.bg(t.raised).text_color(t.foreground))
        .when(!on, (el) => el.text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)));
    });
    if (hairline) {
      return h_flex().id("row-count").h(S.inputHeight).flex_none().items_center().overflow_hidden()
        .rounded(S.radius.control).border_1().border_color(t.input).bg(t.canvas)
        .on_mouse_down("left", (_e, cx) => { this.claimPeekForOwner(); cx.stop_propagation(); })
        .children(chips);
    }
    return h_flex().id("row-count").h(28).flex_none().items_center().gap(1).p(3).rounded_full().bg(t.canvas).border_1().border_color(t.input)
      .on_mouse_down("left", (_e, cx) => { this.claimPeekForOwner(); cx.stop_propagation(); })
      .children(chips);
  }

  pages(t, hairline = false, full = false) {
    const now = Date.now();
    const saved = full ? shared(ROWS_KEY) : null;
    const { rows, hidden } = full ? shownRows(this.entries, this.query, saved) : recentRows(this.entries, now);
    this.nextExpiryAt = !full && rows.length ? Math.min(...rows.map((e) => e.created)) + RECENT_MS : Infinity;
    const count = full ? rowCount(saved) : null;
    const rest = hidden
      ? (rows.length > 0
        ? `${hidden} more ${hidden === 1 ? "artifact" : "artifacts"} not shown`
        : `${hidden} ${hidden === 1 ? "artifact" : "artifacts"} not shown`)
      : null;
    const failed = Boolean(this.listError);
    const cases = listCases(this.listed !== null, failed, this, { slim: !full });
    const note = this.listError
      ?? (this.dropped ? `${this.dropped} ${this.dropped === 1 ? "entry" : "entries"} skipped: not a page of this server.` : null)
      ?? (cases.cap ? CAP_LINE[cases.cap] : null);
    const empty = EMPTY_LINE[cases.empty];
    if (hairline) {
      return v_flex().flex_1().min_h(0)
        .when(full, (el) => el.child(h_flex().flex_none().px(S.padX).pb(8).gap(S.gap).items_center().border_b(S.border).border_color(t.border)
          .child(div().id("filter").flex_1().min_w(0).h(S.inputHeight).px(8).flex().items_center().rounded(S.radius.input).border_1().border_color(this.typing ? t.ring : t.input).bg(t.canvas).cursor_text()
            .on_mouse_down("left", (_e, cx) => { this.claimPeekForOwner(); cx.stop_propagation(); })
            .child(Input.new(this.input).h_full().w_full().text_size(S.fontSize.small).text_color(t.foreground)))
          .child(this.countChoice(t, count, true))))
        .when(Boolean(note), (el) => el.child(div().flex_none().px(S.padX).py(6).text_size(S.fontSize.small).text_color(failed ? t.ansi1 : t.dim).child(note)))
        .child(rows.length === 0
          ? div().flex_1().px(S.padX).py(8).text_size(S.fontSize.body).text_color(t.dim).child(empty)
          : div().flex_1().min_h(0).relative()
            .child(div().absolute().inset_0()
              .child(v_virtual_list("artifact-rows", rows.length, HAIRLINE_ROW, (i) => rows[i].slug, (range) => rows.slice(range.start, range.end).map((e) => this.row(t, e, true, now)))
                .size_full()
                .on_item_click((slug, cx) => { this.claimPeekForOwner(); const e = this.entries.find((x) => x.slug === slug); if (e) this.open(e.url, cx); })))
            .child(Scrollbar.vertical("artifact-rows").absolute().inset_0()))
        .when(Boolean(rest), (el) => el.child(div().id("rows-hidden").flex_none().px(S.padX).py(6).border_t(S.border).border_color(t.border).text_size(S.fontSize.small).text_color(t.dim).truncate().child(rest)));
    }
    return v_flex().flex_1().min_h(0)
      .when(full, (el) => el.child(h_flex().flex_none().px(10).pt(8).pb(4).gap(6).items_center()
        .child(div().id("filter").flex_1().min_w(0).h(28).px(12).flex().items_center().rounded_full().border_1().border_color(this.typing ? t.accent : t.input).bg(t.chrome).cursor_text()
          .on_mouse_down("left", (_e, cx) => { this.claimPeekForOwner(); cx.stop_propagation(); })
          .child(Input.new(this.input).h_full().w_full().text_size(11.5).text_color(t.foreground)))
        .child(this.countChoice(t, count, false))))
      .when(Boolean(note), (el) => el.child(div().flex_none().px(12).when(!full, (n) => n.pt(6)).pb(6).text_size(11).text_color(failed ? t.ansi1 : t.dim).child(note)))
      .child(rows.length === 0
        ? div().flex_1().px(12).py(8).text_size(12).text_color(t.dim).child(empty)
        // A virtual list needs a definite height: it fills an absolute box over the flex_1 area.
        : div().flex_1().min_h(0).relative()
          .child(div().absolute().inset_0().px(8).pt(full ? 4 : 6).pb(8)
            .child(v_virtual_list("artifact-rows", rows.length, ROW, (i) => rows[i].slug, (range) => rows.slice(range.start, range.end).map((e) => this.row(t, e, false, now)))
              .size_full()
              .on_item_click((slug, cx) => { this.claimPeekForOwner(); const e = this.entries.find((x) => x.slug === slug); if (e) this.open(e.url, cx); })))
          .child(Scrollbar.vertical("artifact-rows").absolute().inset_0()))
      .when(Boolean(rest), (el) => el.child(div().id("rows-hidden").flex_none().px(12).pb(8).text_size(11).text_color(t.dim).truncate().child(rest)));
  }

  // A row: built inside the list's layout, so it has styles only and no handler of its own. The
  // second line (rowDetail) holds the repo, the creation time and an expiry, each only when known;
  // with none known (an older CLI, no expiry), the title stands alone in the same row height.
  row(t, e, hairline = false, now = Date.now()) {
    const detail = rowDetail(e, now);
    const fresh = (this.freshUntil?.get(e.slug) ?? 0) > now;
    if (hairline) {
      return v_flex().h(HAIRLINE_ROW).flex_none().w_full().px(S.padX).justify_center().gap(1)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .when(fresh, (el) => el.bg(alpha(t.accent, "18")).border_l(2).border_color(t.accent))
        .child(div().text_size(S.fontSize.body).text_color(t.foreground).truncate().child(e.title))
        .when(Boolean(detail), (el) => el.child(div().text_size(S.fontSize.small).text_color(t.muted).truncate().child(detail)));
    }
    return div().h(ROW).flex_none().w_full().pb(4)
      .child(
        v_flex().size_full().px(10).justify_center().gap(2).rounded(8).bg(fresh ? alpha(t.accent, "22") : alpha(t.raised, "59"))
          .when(fresh, (el) => el.border_1().border_color(alpha(t.accent, "88")))
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .child(div().text_size(12).text_color(t.foreground).truncate().child(e.title))
          .when(Boolean(detail), (el) => el.child(div().text_size(10.5).text_color(t.muted).truncate().child(detail))),
      );
  }
}
