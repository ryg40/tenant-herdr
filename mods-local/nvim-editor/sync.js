// sync.js: the controller of the editor (the role `sync`, a floating block that draws nothing).
//
// It starts the Neovim of a space on request (./surface.js), keeps the terminal blocks of the layout
// equal to the live editors, shows the one of the shown space (_lib/editor/layout-edit.js), reads its
// state file, and publishes a snapshot for the views (./store.js). Only this role acts on the
// `nvim-editor.*` commands, on open requests and on the send queue (./queue.js).
//
// It ends no editor: one that is hidden, or whose feature is off, can hold unsaved text.
import { div } from "gpui-kit";
import {
  appHome, exec, focused, hc, home, layout, machines, nextCommand, notify, readTextFile, run, runResult, setShared, shared,
  spaces, terminals, watchFolder,
} from "herdr";
import { coordinatorOf } from "../_lib/coordinator.js";
import { featureOn, readFeatures, writeFeatures } from "../_lib/editor/features.js";
import { editorNodes, placedTerminals, selectCommands, visibleCommands, withTerminals } from "../_lib/editor/layout-edit.js";
import { OPEN_KEY, freshRequest } from "../_lib/editor/open-request.js";
import { editorPaths, editorRoots, readXdg, spaceKey } from "../_lib/editor/paths.js";
import { PREVIEW_KEY, previewFor, toggled } from "../_lib/editor/preview.js";
import { BUSY, createRpc } from "../_lib/editor/rpc.js";
import { stateOf } from "../_lib/editor/state-read.js";
import { createQueue } from "./queue.js";
import { BUSY_NOTICE, EMPTY, controller, publish, setController } from "./store.js";
import { liveEditors, prepare, startEditor } from "./surface.js";

const TITLE = "Editor";
const masterCommand = (name) => name === "enable" || name === "disable";
/** The slow look at the state file, the outbox and the live data, for a change that no watch reports. */
const SLOW_MS = 5_000;
/** A new terminal block waits this long for the socket; then it shows what Neovim prints. */
const START_MS = 3_000;
/** A file opens in a new editor when Neovim answers within this time (a first start of LazyVim is slow). */
const READY_MS = 20_000;
const POLL_MS = 60;
/** With no terminal at all for this long after the start, the list counts as read. */
const LISTED_MS = 5_000;
/** A block that the app took out (its program ended) comes back only when the terminal still lives after this. */
const ENDED_MS = 3_000;
const HIDDEN_KEY = "hidden", SIDE_KEY = "side";

const stored = (name) => {
  try { return JSON.parse(localStorage.getItem(name)) ?? {}; } catch { return {}; }
};
const same = (a, b) => Object.keys(EMPTY).every((name) =>
  a[name] === b[name] || (name !== "state" && JSON.stringify(a[name]) === JSON.stringify(b[name])));

class Controller {
  constructor() {
    this.startedAt = Date.now();
    this.closed = false;
    this.roots = null;          // the folders (paths.js), after the environment was read
    this.nvim = null;           // the Neovim program, after the folders were made
    this.starting = new Set();  // the space keys whose editor starts now
    this.hidden = stored(HIDDEN_KEY);  // space key -> true: the person hid the column there
    this.side = stored(SIDE_KEY);      // layout name -> true: the side block was shown there one time
    this.states = new Map();    // space key -> { text, value } of the state file
    this.placed = new Map();    // layout name and address -> when the block was last seen there
    this.placing = Promise.resolve();
    this.refused = new Set();   // the layouts that refused a block (a shipped one)
    this.sent = new Map();      // address -> the switches that its Neovim has
    this.noticed = new Set();   // the notices that show one time
    this.trusted = new Map();   // space key -> the address whose Neovim named this key at its socket
    this.taken = new Set();     // the ids of the open requests that were served
    this.jobs = [];
    this.opening = Promise.resolve();  // the files on their way to an editor, in their order
    this.wakers = new Set();
    this.watches = new Set();
    this.mark = null;           // the last switches, space and layout that the column was set for
    this.pane = null;           // the pane that had the keyboard last
    this.notice = null;
    this.snapshot = EMPTY;
    this.rpc = createRpc({ execFn: exec, socketOf: (key) => this.socketOf(key), nvim: () => this.nvim ?? "nvim" });
    this.queue = createQueue({
      // Each key restarts the core's 60 s draft wait. Give hc the full 10 minutes that exec allows.
      hc: (args) => exec("hc", args, { timeout: 600_000 }),
      exec, readTextFile, storage: localStorage, onChange: () => this.wake(),
      terminals: () => this.prepared() ? terminals() : [],
      queueEnabled: () => featureOn(readFeatures(shared), "queue"),
    });
    // Resolving a waiter from a side-panel click runs its continuation under that
    // view's storage policy. Redraw sync first so only its own store journals sends.
    const post = (job) => {
      const key = this.snapshot.key;
      this.jobs.push((cx) => {
        if (key === this.read().key) return job(cx, key);
      });
      this.syncCx?.notify();
    };
    this.actions = {
      call: (request) => this.ask(this.snapshot.key, request),
      command: (name) => post((cx) => this.command(name, cx)),
      queue: (action) => post((_cx, key) => this.queueAction(key, action)),
    };
  }

  // ---- what the app shows now ------------------------------------------------

  read() {
    const space = spaces().find((s) => s.active)?.id ?? null;
    const list = terminals();
    const root = layout();
    const local = machines().find((m) => m.name === null);
    const features = readFeatures(shared);
    const key = spaceKey(appHome(), space);
    const editors = liveEditors(list, appHome());
    const state = editors.has(key) && !this.starting.has(key) ? this.states.get(key)?.value : null;
    return {
      features, space, key, root, nodes: editorNodes(root), name: shared("layout"),
      editors, list, state, modes: shared(PREVIEW_KEY),
      // Before the first list of the core, a saved terminal block looks like one whose terminal ended.
      ready: local?.layout === "ready" && (list.length > 0 || Date.now() - this.startedAt > LISTED_MS),
    };
  }

  socketOf(key) {
    return this.roots && key ? `${this.roots.runtime}/${key}.sock` : null;
  }

  // A live terminal in a pane of a space or a tab. Not from panes(): they change with each scroll, and
  // one read there would redraw this copy each time.
  paneTerminal(label, id) {
    return terminals().find((t) => t.state === "live" && t.labels?.[label] === id);
  }

  // The folder of a space: where its new terminals start, else where one of its terminals is.
  folderOf(id) {
    return spaces().find((s) => s.id === id)?.folder || this.paneTerminal("herdr.space", id)?.cwd || home();
  }

  // ---- the layout ------------------------------------------------------------

  /** Runs at each redraw, so a space switch takes the editor of the earlier space off the screen at once. */
  look(cx) {
    const now = this.read();
    const pane = focused();
    if (pane?.pane) this.pane = { tab: pane.tab, pane: pane.pane };
    this.align(now);
    this.show(now);
    // A different mod can drain promise reactions after this render. Wake the loops
    // from a sync-owned task so a handoff or Resume never writes that mod's store.
    if (this.wakePending) return;
    this.wakePending = true;
    cx.timer.after(0, () => {
      this.wakePending = false;
      this.wake();
    });
  }

  align(now) {
    const { features, nodes, key, name, space } = now;
    if (!nodes || !now.ready) return;
    const on = featureOn(features, "column");
    const visible = on && key !== null && !this.hidden[key];
    const commands = on || nodes.terms.active === "editor-preview"
      ? selectCommands(nodes, new Map([...now.editors].map(([k, editor]) => [k, editor.address])), key, now) : [];
    // A click on another switch of the layout counts until the next change of these values.
    const mark = JSON.stringify([name, space, on, visible]);
    if (mark !== this.mark || !on) commands.push(...visibleCommands(nodes.column, visible));
    this.mark = mark;
    if (on) {
      for (const node of nodes.column.children) {
        if (node.id === "editor-tabs" || node.id === "editor-status") commands.push(...visibleCommands(node, features.chrome));
      }
    }
    const side = featureOn(features, "side");
    if (!side) commands.push(...visibleCommands(nodes.side, false));
    if (side && !this.side[name]) commands.push(...visibleCommands(nodes.side, true));
    if (side !== Boolean(this.side[name])) this.store(SIDE_KEY, this.side, name, side);
    for (const [command, args] of commands) run(command, args);
  }

  // The terminal blocks of the stack: one for each live editor of a space of this app. One change at a
  // time: the next one must start from the layout that the last one made.
  place() {
    this.placing = this.placing.catch(() => {}).then(() => this.placeNow());
    return this.placing;
  }

  async placeNow() {
    const now = this.read();
    if (!now.features.enabled || !now.nodes || !now.ready || this.refused.has(now.name)) return;
    const ids = new Set(spaces().map((s) => s.id));
    const placed = placedTerminals(now.nodes.terms);
    const wanted = new Map();
    for (const [key, { address, space }] of now.editors) {
      if (!ids.has(space)) continue; // the space was closed; its editor still runs
      const slot = `${now.name}\n${address}`;
      if (placed.get(key) === address) {
        this.placed.set(slot, Date.now());
      } else if (this.starting.has(key) || Date.now() - (this.placed.get(slot) ?? 0) < ENDED_MS) {
        continue;
      }
      wanted.set(key, address);
    }
    const tree = withTerminals(now.root, wanted, featureOn(now.features, "column") ? now.key : null, now);
    if (!tree) return;
    const reply = await runResult("layout.set", { layout: tree });
    if (!reply.error) return;
    this.refused.add(now.name);
    this.fail(`The layout ${now.name} takes no editor: ${reply.error}`);
  }

  // ---- the loops -------------------------------------------------------------

  start(cx) {
    setController(this.actions);
    const loop = (body) => cx.spawn(async (cx) => {
      while (!this.closed) {
        try {
          await body(cx);
        } catch (error) {
          if (this.closed) return;
          this.say(String(error), `The editor had a failure: ${error?.message ?? error}`);
          await cx.sleep(1_000);
        }
      }
    });
    loop(async () => {
      this.dirty = false;
      await this.step();
      if (!this.dirty) await this.woken();
    });
    loop(async (cx) => {
      this.syncCx = cx; // The spawned task owns this view; init receives an ambient context.
      const job = this.jobs.shift();
      if (job) await job(cx);
      else await this.woken();
    });
    loop(async () => {
      const name = await nextCommand();
      const key = this.read().key;
      this.job((cx) => {
        if (masterCommand(name) || key === this.read().key) return this.command(name, cx);
      });
    });
    loop((cx) => this.follow(cx, (roots) => roots.states, () => this.readState()));
    loop((cx) => this.follow(cx, (roots) => roots.outbox, () => this.tick()));
    cx.timer.every(SLOW_MS, () => {
      if (!this.prepared()) return;
      this.wake();
      this.tick();
    });
  }

  stop() {
    this.closed = true;
    for (const watch of this.watches) watch.cancel();
    // Another copy of this role can run already (a layout switch starts it before this one closes).
    if (controller() !== this.actions) return;
    setController(null);
    publish(EMPTY);
  }

  wake() {
    this.dirty = true;
    const woken = [...this.wakers];
    this.wakers.clear();
    for (const done of woken) done();
  }

  woken() {
    return new Promise((done) => this.wakers.add(done));
  }

  job(task) {
    this.jobs.push(task);
    this.wake();
  }

  prepared() {
    return !this.closed && controller() === this.actions && this.roots !== null && this.nvim !== null && readFeatures(shared).enabled;
  }

  /** Runs `body` after each change below a folder, while the editor is on. */
  async follow(cx, folderOf, body) {
    if (!this.prepared()) return this.woken();
    let watch = watchFolder(folderOf(this.roots));
    this.watches.add(watch);
    try {
      await body();
      while (this.prepared() && !this.closed) {
        await watch;
        // The next watch starts before the read, so no change falls between them.
        this.watches.delete(watch);
        watch = watchFolder(folderOf(this.roots));
        this.watches.add(watch);
        await body();
      }
    } catch {
      await cx.sleep(SLOW_MS); // a watch that the app refused: the slow timer looks
    } finally {
      this.watches.delete(watch);
      watch.cancel();
    }
  }

  // ---- one step: the layout, the switches of the editors, the state ----------

  async loadRoots() {
    this.loading ??= readXdg(exec).then((xdg) => editorRoots({ appHome: appHome(), home: home(), xdg }));
    this.roots = await this.loading;
  }

  async step() {
    const { features, nodes, name } = this.read();
    if (!features.enabled) {
      for (const watch of this.watches) watch.cancel();
      if (this.roots) await this.share();
      return this.refresh();
    }
    if (!this.roots) await this.loadRoots();
    if (!nodes) {
      this.unavailable(`nodes ${name}`, `The layout ${name} has no place for the editor. Run: scripts/mods-local layout-plan ${name} --apply`);
      return this.refresh();
    }
    if (!this.nvim) {
      try {
        this.nvim = await prepare(exec, this.roots);
      } catch (error) {
        this.unavailable("prepare", error.message);
        return this.refresh();
      }
      this.wake();
    }
    await this.place();
    await this.share();
    await this.readState();
    this.serve();
    this.tick();
  }

  refresh() {
    const now = this.read();
    this.align(now);
    this.show(now);
  }

  // Gives changed switches to each Neovim that runs.
  async share() {
    const features = readFeatures(shared);
    const text = JSON.stringify(features);
    for (const [key, { address }] of liveEditors(terminals(), appHome())) {
      if (this.starting.has(key) || this.sent.get(address) === text) continue;
      this.sent.delete(address); // A lost reply leaves the editor's switches unknown.
      const reply = await this.ask(key, { op: "features", ...features });
      if (reply.ok) this.sent.set(address, text);
    }
  }

  async readState() {
    const { key, editors } = this.read();
    const path = this.roots && key && editors.has(key) ? `${this.roots.states}/${key}.json` : null;
    if (path) {
      const text = await readTextFile(path).catch(() => null);
      if (text !== this.states.get(key)?.text) {
        this.states.set(key, { text, value: stateOf(text) });
        if (this.notice?.key === key && this.notice.text.includes(BUSY_NOTICE)) this.notice = null;
      }
    }
    this.refresh();
  }

  tick() {
    if (!this.prepared()) return;
    const list = spaces().map(({ id }) => ({ space: id, key: spaceKey(appHome(), id), outbox: this.roots.outbox })).filter(({ key }) => key);
    this.queue.tick(list)
      .catch((error) => this.say("queue", `The send queue failed: ${error?.message ?? error}`));
  }

  // ---- the snapshot of the views ---------------------------------------------

  show(now) {
    const { features, space, key, editors, nodes } = now;
    const editor = editors.get(key);
    const status = !features.enabled || !nodes ? "off" : this.starting.has(key) ? "starting" : editor ? "live" : "none";
    const agent = space ? coordinatorOf(space, now.list) : null;
    const queue = key ? this.queue.items(key) : [];
    const next = {
      features, space, key, status,
      terminal: editor?.address ?? null,
      state: status === "live" ? now.state ?? null : null,
      preview: previewFor(nodes, key, now),
      queue: { items: queue, paused: queue.paused === true, reason: queue.reason ?? null },
      coordinator: agent && { address: agent.address, name: agent.name ?? null, status: agent.status ?? null },
      notice: this.notice && this.notice.key === key ? this.notice.text : null,
    };
    if (same(this.snapshot, next) || controller() !== this.actions) return;
    this.snapshot = next;
    publish(next);
  }

  /** Shows a failure in the views of the shown space, and as a notification: one time for each `id`. */
  say(id, text) {
    if (this.noticed.has(id)) return;
    this.noticed.add(id);
    this.fail(text);
  }

  fail(text) {
    this.notice = { key: spaceKey(appHome(), spaces().find((s) => s.active)?.id), text };
    notify({ title: TITLE, body: text, level: "warning" });
    this.wake();
  }

  store(name, values, key, on) {
    if (on) values[key] = true; else delete values[key];
    localStorage.setItem(name, JSON.stringify(values));
  }

  // ---- the editor of one space -----------------------------------------------

  /** The live editor of a space, started when it does not run: `{ key, address }`, or null after a notice. */
  async ensure(cx, space) {
    if (!this.roots) await this.loadRoots();
    const paths = editorPaths(this.roots, space);
    if (!paths) {
      this.fail("The editor runs only in a space of this computer.");
      return null;
    }
    const { key } = paths;
    const live = () => liveEditors(terminals(), appHome()).get(key);
    if (!live()) {
      this.starting.add(key);
      this.refresh();
      try {
        const nvim = this.nvim = await prepare(exec, this.roots);
        const features = readFeatures(shared);
        if (!features.enabled) return null;
        const host = { execFn: exec, hcFn: hc, rpc: this.rpc, enabled: () => this.prepared() };
        if (!await startEditor(host, { paths, space, folder: this.folderOf(space), nvim, features })) return null;
        this.states.delete(key);
        await this.until(cx, START_MS, async () => live() && (await this.ready(key)));
        if (!live()) throw new Error("Neovim ended at its start");
        this.notice = null;
      } catch (error) {
        this.fail(`The editor did not start: ${error?.message ?? error}`);
        return null;
      } finally {
        this.starting.delete(key);
        this.wake();
      }
      if (!this.prepared()) return null;
      await this.place();
      this.refresh();
    }
    return { key, address: live()?.address ?? null };
  }

  /** The reply of the Neovim of a space; before the first request it must name the key of the space. */
  async ask(key, request) {
    const address = liveEditors(terminals(), appHome()).get(key)?.address;
    if (!address) return { error: "No editor runs in this space" };
    if (this.trusted.get(key) !== address) {
      const reply = await this.rpc.call(key, { op: "ping" });
      if (reply.error) return reply;
      if (reply.key !== key) return { error: "Another Neovim answers at the socket of this space" };
      this.trusted.set(key, address);
    }
    return this.rpc.call(key, request);
  }

  async ready(key) {
    return (await this.ask(key, { op: "ping" })).ok === true;
  }

  async until(cx, ms, test) {
    const end = Date.now() + ms;
    for (;;) {
      if (await test()) return true;
      if (this.closed || Date.now() >= end) return false;
      await cx.sleep(POLL_MS);
    }
  }

  /** Shows the column for a space and gives its editor the keyboard, when the space is still shown. */
  async focus(space, address) {
    const key = spaceKey(appHome(), space);
    if (this.hidden[key]) this.store(HIDDEN_KEY, this.hidden, key, false);
    this.mark = null;
    this.refresh();
    if (this.read().space === space && !this.snapshot.preview?.active) await runResult("pane.focus", { terminal: address });
  }

  // ---- commands, open requests, the queue ------------------------------------

  async command(name, cx) {
    if (masterCommand(name)) {
      writeFeatures({ shared, setShared }, { enabled: name === "enable" });
      return;
    }
    const now = this.read();
    const { features, space, key, nodes, editors } = now;
    if (name === "preview") {
      if (!previewFor(nodes, key, now)) return;
      setShared(PREVIEW_KEY, toggled(now.modes, key));
      return this.refresh();
    }
    this.notice = null;
    if (!features.enabled) return this.fail("The editor is off. Turn it on in the settings or with nvim-editor.enable.");
    if (!nodes || !space) return;
    const editor = editors.get(key);
    if (name === "toggle") {
      if (editor && !nodes.column.hidden) {
        this.store(HIDDEN_KEY, this.hidden, key, true);
        return this.refresh();
      }
      return this.open(cx, space);
    }
    if (name === "focus") {
      if (editor && focused()?.terminal === editor.address) return this.back();
      return this.open(cx, space);
    }
    const request = {
      "send-now": { op: "send", mode: "now" },
      queue: { op: "send", mode: "queue" },
      pickr: { op: "pickr", on: !this.snapshot.state?.pickr.on },
    }[name];
    if (!request) return;
    if (name !== "send-now" && !featureOn(features, name)) return this.fail(`The switch "${name}" of the editor is off in the settings.`);
    if (!editor) return this.fail("No editor runs in this space.");
    const reply = await this.ask(key, request);
    if (reply.error) this.fail(reply.error === BUSY ? BUSY_NOTICE : `Neovim: ${reply.error}`);
  }

  async open(cx, space) {
    if (!featureOn(readFeatures(shared), "column")) return this.fail("The editor column is off in the settings.");
    const editor = await this.ensure(cx, space);
    if (editor?.address) await this.focus(space, editor.address);
    return editor;
  }

  // The keyboard goes back to the pane that had it, or to another one of the shown tab.
  async back() {
    const tab = focused()?.tab;
    if (this.pane?.tab === tab && !(await runResult("pane.focus", { pane: this.pane.pane })).error) return;
    const terminal = this.paneTerminal("herdr.tab", tab)?.address;
    if (terminal) await runResult("pane.focus", { terminal });
  }

  // The open request of another mod (_lib/editor/open-request.js).
  takeRequest() {
    const request = freshRequest(shared(OPEN_KEY), Date.now(), this.startedAt);
    if (!request || this.taken.has(request.id)) return;
    this.taken.add(request.id);
    return request;
  }

  unavailable(id, text) {
    if (!this.takeRequest()) return this.say(id, text);
    this.noticed.add(id);
    this.fail(text);
  }

  serve() {
    const request = this.takeRequest();
    if (!request) return;
    this.job(async (cx) => {
      const editor = await this.open(cx, request.space);
      // A new Neovim can need seconds for its plugins: the next command does not wait for it.
      if (editor?.address) this.opening = this.opening.then(() => this.deliver(cx, editor.key, request)).catch(() => {});
    });
  }

  async deliver(cx, key, { path, line, col }) {
    const ready = await this.until(cx, READY_MS, () => this.ready(key));
    const reply = ready ? await this.ask(key, { op: "open", path, line, col }) : { error: "Neovim does not answer" };
    if (reply.error) this.fail(`${path} did not open: ${reply.error === BUSY ? BUSY_NOTICE : reply.error}`);
  }

  queueAction(key, action) {
    if (!key) return;
    if (action.remove) this.queue.remove(key, action.remove);
    else if (action.retry) this.queue.retry(key, action.retry);
    else if (action.clear) this.queue.clear(key);
    else if (action.pause) this.queue.pause(key);
    else if (action.resume) this.queue.resume(key);
    this.refresh();
    this.tick();
  }
}

export function init(copy, cx) {
  if (copy.checking) return;
  copy.own.controller = new Controller();
  copy.own.controller.start(cx);
}

export function render(copy, cx) {
  copy.own.controller?.look(cx);
  return div();
}

export function close(copy) {
  copy.own.controller?.stop();
}
