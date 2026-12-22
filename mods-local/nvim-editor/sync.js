// sync.js: the controller of the editor (the role `sync`, a floating block that draws nothing).
//
// It starts the Neovim of a space on request (./surface.js), keeps the terminal blocks of the layout
// equal to the live editors, shows the one of the shown space (_lib/editor/layout-edit.js), reads its
// state file, and publishes a snapshot for the views (./store.js). Only this role acts on the
// `nvim-editor.*` commands, on open requests and on the send queue (./queue.js).
//
// Only a click on Restart editor can ask an outdated editor to quit. Hiding it never does.
import { div } from "gpui-kit";
import {
  appHome, exec, focused, hc, home, layout, machines, nextCommand, notify, panes, readTextFile, run, runResult, setShared, settings, shared,
  spaces, terminals, watchFolder, writeTextFile,
} from "herdr";
import { coordinatorOf } from "../_lib/coordinator.js";
import { FOLD_KEY } from "../_lib/fold.js";
import { RAIL_RESIZE_KEY } from "../_lib/rail-resize.js";
import { featureOn, readFeatures, writeFeatures } from "../_lib/editor/features.js";
import {
  applyLayoutSet, editorNodes, isLayoutRefused, placedShells, placedTerminals, selectCommands, selectShellCommands,
  visibleCommands, withShells, withTerminals,
} from "../_lib/editor/layout-edit.js";
import {
  CAPS_KEY, DEFAULT_MODEL_CHOICE, MODEL_KEY, idleMachineModels, loadLocalModels, loadingMachineModels,
  modelChoiceFor, normalizeCaps, setModelChoice, usableTable, validateModelSelection,
} from "../_lib/editor/model-choice.js";
import { OPEN_KEY, freshRequest } from "../_lib/editor/open-request.js";
import { editorPaths, editorRoots, readXdg, spaceKey } from "../_lib/editor/paths.js";
import { PREVIEW_KEY, previewFor, toggled } from "../_lib/editor/preview.js";
import { BUSY, RPC_TIMEOUT_MS, callWithText, createRpc } from "../_lib/editor/rpc.js";
import { checkScratchFile, ensureScratchEntry, readScratchDir } from "../_lib/editor/scratch.js";
import { createSnippet } from "../_lib/editor/snippets.js";
import {
  commitShellPlacement, endedShellKeys, isShellVisible, planShellPlacement, planShellToggle, shouldAutoStartShell,
} from "../_lib/editor/shell.js";
import { stateOf } from "../_lib/editor/state-read.js";
import {
  TREE_REVEAL_KEY, TREE_ROOT_KEY, beginHistoryStep, emptyHistory, finishHistoryStep, historyState,
  nextTreeReveal, normalizeFolderPath, parentFolder, recordVisit, revealTreeCommands,
  rollbackHistoryStep, setTreeRoot, treeRootFor,
} from "../_lib/editor/tree-root.js";
import { createQueue } from "./queue.js";
import { createChatController } from "./chat.js";
import { createEnhanceController } from "./enhance.js";
import {
  addMarksToSnippets,
  createSnippetStore,
  isStoreWatchEvent,
  sendSnippetsToEditor,
} from "./snippet-store.js";
import { normalizeDraftDir, snippetDrafts } from "./snippet-drafts.js";
import { BUSY_NOTICE, EMPTY, OUTDATED_NOTICE, controller, publish, setController } from "./store.js";
import { liveEditors, liveShells, prepare, startEditor, startShell } from "./surface.js";

const TITLE = "Editor";
const PROTOCOL = 1; // Minimum supported tenant_editor.rpc protocol.
const RESTART_REFUSED = "The editor is still open. Save or close the changed files, then click Restart editor again.";
// Return codes of the restart expression in panelAction. Any other reply keeps RESTART_REFUSED.
const RESTART_REASONS = new Map([
  ["3", "The editor has unsent marks. Send or remove them in the editor, then click Restart editor again."],
  ["4", "The editor has input that has not run. Finish it or press Esc in the editor, then click Restart editor again."],
  ["5", "The editor could not confirm that it has no unsent marks. Send or remove any marks, then enter :qa in the editor."],
]);
// Runs inside an outdated editor, so it uses only marks.list() (since 3c8c68b2) and the
// optional marks.has() (since c93b4a70). A failed load or read means "cannot verify".
const MARKS_CHECK = "(function()"
  + " local ok, m = pcall(require, \"tenant_editor.marks\")"
  + " if not ok or type(m) ~= \"table\" or type(m.list) ~= \"function\" then return 5 end"
  + " local read, items = pcall(m.list)"
  + " if not read or type(items) ~= \"table\" then return 5 end"
  + " if next(items) ~= nil then return 3 end"
  + " if type(m.has) == \"function\" then"
  + " for _, buf in ipairs(vim.api.nvim_list_bufs()) do"
  + " local fine, has = pcall(m.has, buf)"
  + " if not fine then return 5 end"
  + " if has then return 3 end"
  + " end end"
  + " return 0 end)()";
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
const HIDDEN_KEY = "hidden", SIDE_KEY = "side", SHELL_HIDDEN_KEY = "shell-hidden";
const isAbsolutePath = (path) => typeof path === "string" && /^\/[^\0\r\n]*$/.test(path);
/** Per-space in-memory file navigation history; kept across layout switches, cleared on app restart. */
const historyBySpace = new Map();
/** Per-space in-memory Mini chat runtime state (active run, diffs, undo handles); kept across layout switches. */
const chatStatesBySpace = new Map();
/** Per-space in-memory Enhance runtime state (active runs, Small tail preview); kept across layout switches. */
const enhanceStatesBySpace = new Map();
/** Local machine model table cache; kept across layout switches, cleared on app restart. */
let cachedMachineModels = idleMachineModels();
/** Shared single-flight `--models` promise across controller lifecycles (layout switches). */
let sharedModelsFlight = null;
/** Active controllers subscribed to shared model table updates. */
const modelControllers = new Set();
/** Active controllers subscribed to shared Mini chat & Enhance updates across layout switches. */
const chatControllers = new Set();
/** Last live controller seen (fallback for background run delivery during brief swap gaps). */
let lastChatHost = null;
/** Fallback snippet store if a background chat or Enhance run persists while no controller is mounted. */
let fallbackChatStore = null;
/** Shared Mini chat controller instance surviving layout/controller replacement. */
let sharedChatController = null;
/** Shared Enhance controller instance surviving layout/controller replacement. */
let sharedEnhanceController = null;
/** Pending shared poll timers (chat + Enhance) that re-arm onto the live controller's timer context on swap. */
const sharedChatTimers = new Set();

function activeChatHost() {
  const acting = controller();
  for (const ctrl of chatControllers) {
    if (!ctrl.closed && !ctrl.stopping && ctrl.actions === acting) return ctrl;
  }
  for (const ctrl of chatControllers) {
    if (!ctrl.closed && !ctrl.stopping) return ctrl;
  }
  return null;
}

function armChatTimerRecord(rec) {
  if (rec.cancelled || rec.fired) return;
  try { rec.inner?.cancel?.(); } catch { /* ignore */ }
  rec.inner = null;
  rec.owner = null;
  if (rec.fallbackId !== null) {
    try { globalThis.clearTimeout(rec.fallbackId); } catch { /* ignore */ }
    rec.fallbackId = null;
  }
  const remaining = Math.max(0, rec.dueAt - Date.now());
  const host = activeChatHost();
  const timerApi = host?.syncCx?.timer?.after ? host.syncCx.timer : null;
  if (timerApi) {
    try {
      rec.owner = host;
      rec.inner = timerApi.after(remaining, rec.invoke);
    } catch {
      rec.inner = null;
      rec.owner = null;
    }
  }
  if (!rec.inner && typeof globalThis.setTimeout === "function") {
    rec.fallbackId = globalThis.setTimeout(rec.invoke, remaining);
  }
}

function rearmSharedChatTimers({ closingHost = null } = {}) {
  for (const rec of [...sharedChatTimers]) {
    if (rec.cancelled || rec.fired) {
      sharedChatTimers.delete(rec);
      continue;
    }
    if (!closingHost || rec.owner === closingHost || !rec.inner) {
      armChatTimerRecord(rec);
    }
  }
}

function scheduleSharedChatTimer(ms, fn) {
  const rec = {
    dueAt: Date.now() + Math.max(0, Number(ms) || 0),
    cancelled: false,
    fired: false,
    owner: null,
    inner: null,
    fallbackId: null,
    invoke: null,
  };
  rec.invoke = () => {
    if (rec.cancelled || rec.fired) return;
    rec.fired = true;
    sharedChatTimers.delete(rec);
    try { rec.inner?.cancel?.(); } catch { /* ignore */ }
    rec.inner = null;
    rec.owner = null;
    if (rec.fallbackId !== null) {
      try { globalThis.clearTimeout(rec.fallbackId); } catch { /* ignore */ }
      rec.fallbackId = null;
    }
    fn();
  };
  sharedChatTimers.add(rec);
  armChatTimerRecord(rec);
  return {
    cancel() {
      rec.cancelled = true;
      sharedChatTimers.delete(rec);
      try { rec.inner?.cancel?.(); } catch { /* ignore */ }
      rec.inner = null;
      rec.owner = null;
      if (rec.fallbackId !== null) {
        try { globalThis.clearTimeout(rec.fallbackId); } catch { /* ignore */ }
        rec.fallbackId = null;
      }
    },
  };
}

function publishSharedChat({ reloadDir = null } = {}) {
  for (const ctrl of [...chatControllers]) {
    if (ctrl.closed) {
      chatControllers.delete(ctrl);
      continue;
    }
    if (ctrl.stopping) continue;
    if (controller() === ctrl.actions) {
      ctrl.show(ctrl.read());
    }
    if (reloadDir && ctrl.snippetStore) {
      ctrl.snippetStore.load(reloadDir).then(() => {
        if (!ctrl.closed && !ctrl.stopping && controller() === ctrl.actions) {
          ctrl.show(ctrl.read());
        }
      }, () => {});
    }
  }
}

function ensureFallbackStore() {
  if (!fallbackChatStore) {
    fallbackChatStore = createSnippetStore({
      readTextFile,
      writeTextFile,
      exec,
      onChange: () => publishSharedChat(),
    });
  }
  return fallbackChatStore;
}

function getSharedChatController() {
  if (sharedChatController) return sharedChatController;
  const fallback = ensureFallbackStore();
  sharedChatController = createChatController({
    exec,
    readTextFile,
    writeTextFile,
    store: () => activeChatHost()?.snippetStore ?? fallback,
    stateMap: chatStatesBySpace,
    runnerPath: () => `${String(appHome()).replace(/\/+$/, "")}/mods/nvim-editor/run/editor-run`,
    scheduleTimer: scheduleSharedChatTimer,
    getContext: () => activeChatHost()?.chatContext() ?? {
      enabled: false,
      isRemote: false,
      space: null,
      spaceKey: null,
    },
    flushSnippetDrafts: ({ dir, spaceKey: key }) => {
      const host = activeChatHost();
      if (!host) return Promise.resolve({ ok: false, error: "Editor closing" });
      return host.flushRegisteredDrafts({ dir, spaceKey: key, force: true });
    },
    ensureEditor: (spaceId, key) => {
      const host = activeChatHost();
      if (!host) return Promise.resolve({ ok: false, error: "Editor closing" });
      return host.ensureChatEditor(host.syncCx, spaceId, key);
    },
    refreshModels: () => {
      const host = activeChatHost();
      if (!host) return Promise.resolve({ ok: false, error: "Editor closing" });
      return host.refreshModels();
    },
    ask: (key, req) => {
      const host = activeChatHost();
      if (host?.roots) return host.ask(key, req);
      if (lastChatHost?.roots) return lastChatHost.ask(key, req);
      if (host) return host.ask(key, req);
      if (lastChatHost) return lastChatHost.ask(key, req);
      return Promise.resolve({ error: "No editor runs in this space" });
    },
    onChange: (info) => publishSharedChat(info),
  });
  return sharedChatController;
}

function getSharedEnhanceController() {
  if (sharedEnhanceController) return sharedEnhanceController;
  const fallback = ensureFallbackStore();
  sharedEnhanceController = createEnhanceController({
    exec,
    hc,
    readTextFile,
    writeTextFile,
    store: () => activeChatHost()?.snippetStore ?? fallback,
    stateMap: enhanceStatesBySpace,
    runnerPath: () => `${String(appHome()).replace(/\/+$/, "")}/mods/nvim-editor/run/editor-run`,
    scheduleTimer: scheduleSharedChatTimer,
    getContext: () => activeChatHost()?.chatContext() ?? {
      enabled: false,
      isRemote: false,
      space: null,
      spaceKey: null,
    },
    ensureRuntimeDir: async () => {
      const host = activeChatHost() ?? lastChatHost;
      if (!host) return null;
      return host.ensureEnhanceRuntimeDir();
    },
    flushSnippetDrafts: ({ dir, spaceKey: key }) => {
      const host = activeChatHost();
      if (!host) return Promise.resolve({ ok: false, error: "Editor closing" });
      return host.flushRegisteredDrafts({ dir, spaceKey: key, force: true });
    },
    hasLiveDraft: ({ dir, spaceKey: key, snippetId }) => snippetDrafts.has(dir, key, snippetId),
    readScratchSummary: async (key) => {
      const host = activeChatHost() ?? lastChatHost;
      if (!host || !key) return "";
      const st = host.states.get(key)?.value;
      const bufId = st?.scratch?.id;
      if (typeof bufId !== "number") return "";
      const reply = await host.ask(key, { op: "text", id: bufId }).catch(() => null);
      return typeof reply?.text === "string" ? reply.text : "";
    },
    getTerminals: () => terminals(),
    getPanes: () => panes(),
    resolveSpaceId: (targetKey) => {
      if (!targetKey) return null;
      const app = appHome();
      const match = spaces().find((s) => !s.machine && spaceKey(app, s.id) === targetKey);
      return match?.id ?? null;
    },
    runCommand: (name, args) => runResult(name, args),
    refreshModels: () => {
      const host = activeChatHost();
      if (!host) return Promise.resolve({ ok: false, error: "Editor closing" });
      return host.refreshModels();
    },
    onChange: (info) => publishSharedChat(info),
  });
  return sharedEnhanceController;
}

function publishSharedModels(next) {
  cachedMachineModels = next;
  for (const ctrl of [...modelControllers]) {
    if (ctrl.closed) {
      modelControllers.delete(ctrl);
      continue;
    }
    ctrl.machineModels = next;
    if (!ctrl.stopping && controller() === ctrl.actions) {
      ctrl.show(ctrl.read());
    }
  }
}

const stored = (name) => {
  try {
    const val = JSON.parse(localStorage.getItem(name));
    return val && typeof val === "object" && !Array.isArray(val) ? val : {};
  } catch { return {}; }
};
const same = (a, b) => Object.keys(EMPTY).every((name) =>
  a[name] === b[name] || (name !== "state" && JSON.stringify(a[name]) === JSON.stringify(b[name])));

class Controller {
  constructor() {
    this.startedAt = Date.now();
    this.closed = false;
    this.stopping = null;
    this.roots = null;          // the folders (paths.js), after the environment was read
    this.nvim = null;           // the Neovim program, after the folders were made
    this.starting = new Set();  // the space keys whose editor starts now
    this.shellStarting = new Set(); // the space keys whose editor terminal starts now
    this.shellStartPromises = new Map(); // space key -> in-flight ensureShell promise
    this.shellQueued = new Set();   // the space keys with an auto-start job queued
    this.shellFailed = new Set();   // the space keys whose terminal auto-start failed (cleared on toggle)
    this.hidden = stored(HIDDEN_KEY);  // space key -> true: the person hid the column there
    this.shellHidden = stored(SHELL_HIDDEN_KEY); // space key -> true: the person hid the terminal there
    this.side = stored(SIDE_KEY);      // layout name -> true: the side block was shown there one time
    this.states = new Map();    // space key -> { text, value } of the state file
    this.history = historyBySpace; // space key -> in-memory file navigation history (tree-root.js)
    this.navigating = new Set(); // space keys with an in-flight back/forward RPC
    this.scratchHide = new Map(); // space key -> { address, hide } last seen scratch.hide counter
    this.seenShells = new Map(); // space key -> address of live editor shells seen
    this.placed = new Map();    // layout name and address -> when the block was last seen there
    this.mountedShells = new Set(); // layout name and address currently mounted in editor-shells
    this.endedShells = new Map();   // layout name and address -> when native remove_slot removed it
    this.placing = Promise.resolve();
    this.refused = new Map();   // layout name -> structural signature that refused layout.set
    this.sent = new Map();      // address -> the switches that its Neovim has
    this.noticed = new Set();   // the notices that show one time
    this.peers = new Map();     // space key -> terminal, process and compatibility from its socket
    this.taken = new Set();     // the ids of the open requests that were served
    this.jobs = [];
    this.snippetJobs = new Set();
    this.draftFlushes = new Set();
    this.machineModels = cachedMachineModels;
    this.opening = Promise.resolve();  // the files on their way to an editor, in their order
    this.wakers = new Set();
    this.watches = new Set();
    this.snippetWatch = null;
    this.snippetWatchDir = null;
    this.activeSnippetSpace = null;
    this.mark = null;           // the last switches, space and layout that the column was set for
    this.shellMark = null;      // the last switches, space and layout that the terminal block was set for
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
    this.snippetStore = createSnippetStore({
      readTextFile,
      writeTextFile,
      exec,
      onChange: () => this.wake(),
    });
    this.chatController = getSharedChatController();
    this.enhanceController = getSharedEnhanceController();
    // Resolving a waiter from a side-panel click runs its continuation under that
    // view's storage policy. Redraw sync first so only its own store journals sends.
    const post = (job) => {
      const key = this.snapshot.key;
      this.jobs.push((cx) => {
        if (key === this.read().key) return job(cx, key);
      });
      this.syncCx?.notify();
    };
    const postSnippet = (action) => {
      // Draft text saves bypass `this.jobs` and `this.stopping` completely, serializing
      // directly on `this.snippetStore` so overlapping close and space-switch flushes
      // can never deadlock with `stop()` or queued controller jobs.
      if (action?.type === "update-text") {
        if (this.closed) return Promise.resolve({ ok: false, error: "Editor closing" });
        return this.saveUpdateTextDirect(action).catch((error) => ({
          ok: false,
          error: String(error?.message ?? error),
        }));
      }
      return new Promise((resolve) => {
        if (this.stopping || this.closed) {
          resolve({ ok: false, error: "Editor closing" });
          return;
        }
        let deleteGuard = null;
        if (action?.type === "delete") {
          const now = this.read();
          const curDir = normalizeDraftDir(readScratchDir(shared, appHome()));
          const validTarget = now.features.enabled
            && Boolean(now.key && now.space)
            && (!action.spaceKey || action.spaceKey === now.key)
            && (!action.dir || normalizeDraftDir(action.dir) === curDir)
            && typeof action.id === "string"
            && Boolean(action.id);
          if (validTarget) {
            deleteGuard = snippetDrafts.beginDelete(curDir, now.key, action.id);
          }
        }
        const fallbackKey = this.snapshot.key;
        const entry = {
          ran: false,
          action,
          run: async (cx) => {
            if (entry.ran) return;
            entry.ran = true;
            this.snippetJobs.delete(entry);
            try {
              resolve(await this.snippetsAction(cx, fallbackKey, action, { deleteGuard }));
            } catch (error) {
              if (deleteGuard) snippetDrafts.abortDelete(deleteGuard);
              resolve({ ok: false, error: String(error?.message ?? error) });
            }
          },
          cancel: () => {
            if (entry.ran) return;
            entry.ran = true;
            this.snippetJobs.delete(entry);
            if (deleteGuard) snippetDrafts.abortDelete(deleteGuard);
            resolve({ ok: false, error: "Editor closing" });
          },
        };
        this.snippetJobs.add(entry);
        this.jobs.push((cx) => entry.run(cx));
        this.syncCx?.notify();
      });
    };
    const postModel = (action) => {
      if (this.stopping || this.closed) {
        return Promise.resolve({ ok: false, error: "Editor closing" });
      }
      if (action?.type === "refresh") {
        return this.refreshModels({ force: action.force === true });
      }
      return new Promise((resolve) => {
        const entry = {
          ran: false,
          run: async () => {
            if (entry.ran) return;
            entry.ran = true;
            this.snippetJobs.delete(entry);
            try {
              resolve(this.modelAction(action));
            } catch (error) {
              resolve({ ok: false, error: String(error?.message ?? error) });
            }
          },
          cancel: () => {
            if (entry.ran) return;
            entry.ran = true;
            this.snippetJobs.delete(entry);
            resolve({ ok: false, error: "Editor closing" });
          },
        };
        this.snippetJobs.add(entry);
        this.jobs.push(() => entry.run());
        this.syncCx?.notify();
      });
    };
    const postChat = (action) => {
      if (this.stopping || this.closed) {
        return Promise.resolve({ ok: false, error: "Editor closing" });
      }
      return new Promise((resolve) => {
        const entry = {
          ran: false,
          run: () => {
            if (entry.ran) return;
            entry.ran = true;
            this.snippetJobs.delete(entry);
            try {
              // Do not await long chat runs inside `this.jobs`, so Stop, snippets, and space switches stay immediate.
              Promise.resolve(this.chatAction(action)).then(
                resolve,
                (error) => resolve({ ok: false, error: String(error?.message ?? error) }),
              );
            } catch (error) {
              resolve({ ok: false, error: String(error?.message ?? error) });
            }
          },
          cancel: () => {
            if (entry.ran) return;
            entry.ran = true;
            this.snippetJobs.delete(entry);
            resolve({ ok: false, error: "Editor closing" });
          },
        };
        this.snippetJobs.add(entry);
        this.jobs.push(() => entry.run());
        this.syncCx?.notify();
      });
    };
    const postEnhance = (action) => {
      if (this.stopping || this.closed) {
        return Promise.resolve({ ok: false, error: "Editor closing" });
      }
      return new Promise((resolve) => {
        const entry = {
          ran: false,
          run: () => {
            if (entry.ran) return;
            entry.ran = true;
            this.snippetJobs.delete(entry);
            try {
              // Do not await long Enhance runs inside `this.jobs`, so Stop, Show, snippets, and space switches stay immediate.
              Promise.resolve(this.enhanceAction(action)).then(
                resolve,
                (error) => resolve({ ok: false, error: String(error?.message ?? error) }),
              );
            } catch (error) {
              resolve({ ok: false, error: String(error?.message ?? error) });
            }
          },
          cancel: () => {
            if (entry.ran) return;
            entry.ran = true;
            this.snippetJobs.delete(entry);
            resolve({ ok: false, error: "Editor closing" });
          },
        };
        this.snippetJobs.add(entry);
        this.jobs.push(() => entry.run());
        this.syncCx?.notify();
      });
    };
    this.actions = {
      call: (request) => this.ask(this.snapshot.key, request),
      command: (name) => post((cx) => this.command(name, cx)),
      panel: (action) => post((cx) => this.panelAction(cx, action)),
      queue: (action) => post((_cx, key) => this.queueAction(key, action)),
      navigate: (action) => post((cx, key) => this.navigateAction(cx, key, action)),
      snippets: (action) => postSnippet(action),
      enhance: (action) => postEnhance(action),
      chat: (action) => postChat(action),
      model: (action) => postModel(action),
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
    const shells = liveShells(list, appHome());
    const state = editors.has(key) && !this.starting.has(key) ? this.states.get(key)?.value : null;
    return {
      features, space, key, root, nodes: editorNodes(root), name: shared("layout"),
      editors, shells, list, state, modes: shared(PREVIEW_KEY), treeRoots: shared(TREE_ROOT_KEY),
      modelChoices: shared(MODEL_KEY), capsRaw: shared(CAPS_KEY),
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

  spaceNameOf(id) {
    return spaces().find((s) => s.id === id)?.name || id;
  }

  /** Makes the scratch folder if missing and resolves the space's persistent scratch file path. */
  async resolveScratch(space, key) {
    const dir = readScratchDir(shared, appHome());
    const made = await exec("mkdir", ["-p", "--", dir]).catch((error) => ({ code: 1, stderr: String(error?.message ?? error) }));
    if (made.code !== 0) {
      this.fail(`Could not create scratch folder ${dir}: ${String(made.stderr ?? "").trim() || "mkdir failed"}`);
      return null;
    }
    const res = await ensureScratchEntry({
      readTextFile,
      writeTextFile,
      dir,
      spaceKey: key,
      spaceName: this.spaceNameOf(space),
      checkFile: (d, f) => checkScratchFile(exec, d, f),
    });
    if (!res.ok) {
      this.fail(res.error);
      return null;
    }
    return res.path;
  }

  hideFromScratch(key, address) {
    this.store(HIDDEN_KEY, this.hidden, key, true);
    this.mark = null;
    if (focused()?.terminal === address) {
      this.back().catch(() => {});
    }
  }

  reconcileShells(now) {
    if (!now.ready) return;
    for (const [k, { address }] of now.shells) {
      this.seenShells.set(k, address);
      this.shellFailed.delete(k);
    }
    for (const { key, address } of endedShellKeys(this.seenShells, now.shells, this.shellStarting, now.ready)) {
      this.seenShells.delete(key);
      if (address) {
        const suffix = `\n${address}`;
        for (const slot of [...this.mountedShells]) if (slot.endsWith(suffix)) this.mountedShells.delete(slot);
        for (const slot of [...this.endedShells.keys()]) if (slot.endsWith(suffix)) this.endedShells.delete(slot);
      }
      if (!this.shellHidden[key]) {
        this.store(SHELL_HIDDEN_KEY, this.shellHidden, key, true);
        this.shellMark = null;
      }
      if (key === now.key && focused()?.terminal === address) {
        this.focusAfterShellHide(key, now);
      }
    }
  }

  focusAfterShellHide(key, now) {
    const editor = now.editors.get(key);
    if (editor && !now.nodes?.column?.hidden && !this.snapshot.preview?.active) {
      runResult("pane.focus", { terminal: editor.address }).catch(() => {});
    } else {
      this.back().catch(() => {});
    }
  }

  // ---- the layout ------------------------------------------------------------

  /** Runs at each redraw, so a space switch takes the editor of the earlier space off the screen at once. */
  look(cx) {
    const now = this.read();
    const pane = focused();
    if (pane?.pane) this.pane = { tab: pane.tab, pane: pane.pane };
    this.reconcileSnippetSpace(now);
    this.reconcileShells(now);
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
    if (nodes.shell && nodes.shells) {
      if (on) {
        commands.push(...selectShellCommands(nodes, new Map([...now.shells].map(([k, shell]) => [k, shell.address])), key));
      }
      const shellVisible = isShellVisible({
        features, nodes, key, hidden: this.hidden, shellHidden: this.shellHidden, shells: now.shells,
      });
      const shellMark = JSON.stringify([name, space, on, shellVisible]);
      if (shellMark !== this.shellMark || !on) commands.push(...visibleCommands(nodes.shell, shellVisible));
      this.shellMark = shellMark;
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
    if (!now.features.enabled || !now.nodes || !now.ready || isLayoutRefused(this.refused, now.name, now.root)) return;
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
    const shownKey = featureOn(now.features, "column") ? now.key : null;
    let tree = withTerminals(now.root, wanted, shownKey, now);
    let shellPlan = null;
    if (now.nodes.shells) {
      shellPlan = planShellPlacement({
        layoutName: now.name,
        shellsNode: now.nodes.shells,
        liveShells: now.shells,
        spaceIds: ids,
        shownKey,
        starting: this.shellStarting,
        mountedShells: this.mountedShells,
        endedShells: this.endedShells,
        nowMs: Date.now(),
        endedMs: ENDED_MS,
      });
      const withSh = withShells(tree ?? now.root, shellPlan.wanted, shownKey);
      if (withSh) tree = withSh;
    }
    if (!tree) return;
    const outcome = await applyLayoutSet({
      name: now.name,
      root: now.root,
      tree,
      refused: this.refused,
      runResult,
      isClosed: () => this.closed,
      onRefused: (message, id) => this.say(id, `The layout ${now.name} takes no editor: ${message}`),
    });
    if (outcome.ok && !outcome.skipped && shellPlan) {
      commitShellPlacement({
        mountedShells: this.mountedShells,
        endedShells: this.endedShells,
        mountSlots: shellPlan.mountSlots,
        unmountSlots: shellPlan.unmountSlots,
      });
    }
  }

  // ---- the loops -------------------------------------------------------------

  start(cx) {
    setController(this.actions);
    this.machineModels = cachedMachineModels;
    modelControllers.add(this);
    chatControllers.add(this);
    lastChatHost = this;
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
      const boundNewCx = this.syncCx !== cx;
      this.syncCx = cx; // The spawned task owns this view; init receives an ambient context.
      if (boundNewCx) rearmSharedChatTimers();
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
    loop((cx) => this.followSnippets(cx));
    cx.timer.every(SLOW_MS, () => {
      if (!this.prepared()) return;
      this.reloadSnippets();
      this.wake();
      this.tick();
    });
  }

  async stop() {
    if (this.stopping) return this.stopping;
    modelControllers.delete(this);
    chatControllers.delete(this);
    rearmSharedChatTimers({ closingHost: this });
    this.stopping = (async () => {
      for (const watch of this.watches) watch.cancel();
      this.stopSnippetWatch();
      // Cancel any remaining non-update-text snippet jobs waiting in `this.jobs`.
      for (const entry of [...this.snippetJobs]) {
        this.snippetJobs.delete(entry);
        if (!entry.ran) entry.cancel();
      }
      // Wait for any scheduled draft flushes and in-flight mutations inside snippetStore.
      await Promise.all([...this.draftFlushes]);
      await this.snippetStore.drain();
      // Flush all remaining registered drafts (sharing any in-flight flush started by side.close()).
      await this.flushRegisteredDrafts({ force: true });
      // Drain any final draft flushes and mutations before detaching the controller.
      await Promise.all([...this.draftFlushes]);
      await this.snippetStore.drain();
      this.closed = true;
      this.wake();
      // Another copy of this role can run already (a layout switch starts it before this one closes).
      if (controller() !== this.actions) return;
      setController(null);
      publish(EMPTY);
    })();
    return this.stopping;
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

  stopSnippetWatch() {
    const watch = this.snippetWatch;
    this.snippetWatch = null;
    this.snippetWatchDir = null;
    try { watch?.cancel?.(); } catch { /* ignore */ }
  }

  scheduleDraftFlush(opts) {
    if (this.closed) return Promise.resolve({ ok: true, saved: 0, failed: 0 });
    const pending = Promise.resolve()
      .then(() => (this.closed ? { ok: true, saved: 0, failed: 0 } : this.flushRegisteredDrafts(opts)))
      .catch(() => ({ ok: false, saved: 0, failed: 1 }))
      .finally(() => {
        this.draftFlushes.delete(pending);
      });
    this.draftFlushes.add(pending);
    return pending;
  }

  reconcileSnippetSpace(now) {
    const nextKey = now.features.enabled && now.key ? now.key : null;
    const nextDir = nextKey ? normalizeDraftDir(readScratchDir(shared, appHome())) : null;
    const prev = this.activeSnippetSpace;

    if (prev && (prev.key !== nextKey || prev.dir !== nextDir)) {
      if (prev.key) {
        const pendingPrev = snippetDrafts.listForSpace(prev.dir, prev.key);
        if (pendingPrev.length > 0) {
          this.scheduleDraftFlush({ dir: prev.dir, spaceKey: prev.key });
        }
      }
      if (!nextKey || (this.snippetWatchDir && this.snippetWatchDir !== nextDir)) {
        this.stopSnippetWatch();
      }
    } else if (!nextKey && this.snippetWatch) {
      this.stopSnippetWatch();
    }

    this.activeSnippetSpace = nextKey ? { dir: nextDir, key: nextKey } : null;
  }

  /** Watches `<scratchDir>` for external edits to `snippets.json` only while in a local space. */
  async followSnippets(cx) {
    const now = this.read();
    if (this.closed || this.stopping || controller() !== this.actions || !now.features.enabled || !now.key) {
      this.stopSnippetWatch();
      return this.woken();
    }
    const dir = readScratchDir(shared, appHome());
    const initialLoad = await this.snippetStore.load(dir);
    if (initialLoad?.ok && !initialLoad.stale) this.maybeRecoverEnhance(dir);
    const afterLoad = this.read();
    if (this.closed || this.stopping || controller() !== this.actions || !afterLoad.features.enabled
      || !afterLoad.key || readScratchDir(shared, appHome()) !== dir) {
      this.stopSnippetWatch();
      return;
    }
    let watch;
    try {
      watch = watchFolder(dir);
    } catch {
      await cx.sleep(SLOW_MS);
      return;
    }
    this.snippetWatch = watch;
    this.snippetWatchDir = dir;
    try {
      while (!this.closed && !this.stopping && controller() === this.actions) {
        const cur = this.read();
        if (!cur.features.enabled || !cur.key) break;
        const changed = await watch;
        if (this.snippetWatch === watch) this.snippetWatch = null;
        const afterEvent = this.read();
        if (this.closed || this.stopping || controller() !== this.actions
          || !afterEvent.features.enabled || !afterEvent.key) break;
        const nextDir = readScratchDir(shared, appHome());
        if (nextDir !== dir) break;
        if (!changed?.length) {
          await cx.sleep(SLOW_MS);
          break;
        }
        watch = watchFolder(dir);
        this.snippetWatch = watch;
        this.snippetWatchDir = dir;
        if (isStoreWatchEvent(changed, dir)) {
          await this.snippetStore.load(dir);
        }
      }
    } catch {
      await cx.sleep(SLOW_MS);
    } finally {
      if (this.snippetWatch === watch) {
        this.snippetWatch = null;
        this.snippetWatchDir = null;
      }
      try { watch?.cancel?.(); } catch { /* ignore */ }
    }
  }

  async reloadSnippets() {
    const now = this.read();
    if (this.closed || this.stopping || !now.features.enabled || !now.key) {
      this.stopSnippetWatch();
      return;
    }
    const dir = readScratchDir(shared, appHome());
    if (this.snippetWatchDir && this.snippetWatchDir !== dir) {
      this.stopSnippetWatch();
    }
    const loaded = await this.snippetStore.load(dir);
    if (loaded?.ok && !loaded.stale) this.maybeRecoverEnhance(dir);
  }

  maybeRecoverEnhance(dir) {
    if (this.closed || this.stopping || !dir || !this.enhanceController) return;
    if (this.snippetStore.runningSnippets(dir).length === 0) return;
    this.enhanceController.recoverRuns({ scratchDir: dir }).catch(() => {});
  }

  async ensureEnhanceRuntimeDir() {
    if (!this.roots) await this.loadRoots();
    const dir = this.roots?.runtime;
    if (typeof dir !== "string" || !dir.startsWith("/")) return null;
    const res = await exec("sh", [
      "-c",
      'umask 077; mkdir -p -m 700 "$1" && [ ! -L "$1" ] && [ -O "$1" ] && chmod 700 "$1"',
      "sh",
      dir,
    ]).catch(() => ({ code: 1 }));
    return res?.code === 0 ? dir : null;
  }

  // ---- one step: the layout, the switches of the editors, the state ----------

  async loadRoots() {
    this.loading ??= readXdg(exec).then((xdg) => editorRoots({ appHome: appHome(), home: home(), xdg }));
    this.roots = await this.loading;
  }

  async step() {
    const now = this.read();
    const { features, nodes, name } = now;
    this.reconcileSnippetSpace(now);
    if (!features.enabled) {
      for (const watch of this.watches) watch.cancel();
      this.stopSnippetWatch();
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
    this.reconcileShells(this.read());
    await this.place();
    this.autoStartShell();
    await this.share();
    await this.readState();
    await this.reloadSnippets();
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
    const editor = key ? editors.get(key) : null;
    const path = this.roots && key && editor ? `${this.roots.states}/${key}.json` : null;
    if (path) {
      const text = await readTextFile(path).catch(() => null);
      if (text !== this.states.get(key)?.text) {
        const value = stateOf(text);
        this.states.set(key, { text, value });
        const currentPath = value?.buffers?.find((b) => b.current)?.path;
        if (currentPath) {
          this.history.set(key, recordVisit(this.history.get(key), currentPath));
        }
        if (this.notice?.key === key && this.notice.text.includes(BUSY_NOTICE)) this.notice = null;
        const hide = value?.scratch?.hide;
        if (typeof hide === "number") {
          const seen = this.scratchHide.get(key);
          if (!seen || seen.address !== editor.address) {
            this.scratchHide.set(key, { address: editor.address, hide });
          } else if (hide > seen.hide) {
            this.scratchHide.set(key, { address: editor.address, hide });
            this.hideFromScratch(key, editor.address);
          }
        }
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
    const peer = this.peer(key, editor?.address);
    const status = !features.enabled || !nodes ? "off" : this.starting.has(key) ? "starting" : editor ? "live" : "none";
    const shell = key ? now.shells.get(key) : null;
    const shellAvailable = Boolean(nodes?.shell && nodes?.shells);
    const shellStatus = !features.enabled || !featureOn(features, "column") || !shellAvailable || !key
      ? "off"
      : this.shellStarting.has(key)
        ? "starting"
        : shell
          ? "live"
          : "none";
    const shellVisible = Boolean(
      shellAvailable && features.enabled && featureOn(features, "column")
      && key && !this.hidden[key] && !this.shellHidden[key],
    );
    const shellTerm = shell ? now.list.find((t) => t.address === shell.address) : null;
    const shellCwd = shellTerm?.cwd ?? (space ? spaces().find((s) => s.id === space)?.folder ?? null : null);
    const shellSpaceName = space ? this.spaceNameOf(space) : null;
    const agent = space ? coordinatorOf(space, now.list) : null;
    const queue = key ? this.queue.items(key) : [];
    const scratchDir = features.enabled && key ? readScratchDir(shared, appHome()) : null;
    const snippets = features.enabled && key && scratchDir
      ? this.snippetStore.stateFor(key, scratchDir)
      : { items: [], loaded: false, error: null };
    const enhance = features.enabled && key && scratchDir
      ? this.enhanceController.stateFor(key)
      : { activeCount: 0, runs: {}, error: null };
    const scratchBufId = now.state?.scratch?.id ?? null;
    const scratchBuf = scratchBufId && Array.isArray(now.state?.buffers)
      ? now.state.buffers.find((b) => b?.id === scratchBufId)
      : null;
    const scratchBufName = typeof scratchBuf?.name === "string" && scratchBuf.name ? scratchBuf.name : null;
    const chat = features.enabled && key && scratchDir
      ? this.chatController.stateFor(key, scratchDir, { scratchFile: scratchBufName })
      : {
          messages: [],
          running: null,
          busyAction: null,
          historyOpen: false,
          error: null,
          loaded: false,
          scratchFile: null,
        };
    const spaceFolder = key && space ? normalizeFolderPath(this.folderOf(space)) : null;
    const treeRoot = key ? (treeRootFor(now.treeRoots, key) ?? spaceFolder) : null;
    const hist = key ? historyState(this.history.get(key)) : historyState(emptyHistory());
    const modelChoice = key ? modelChoiceFor(now.modelChoices, key) : { ...DEFAULT_MODEL_CHOICE };
    const caps = normalizeCaps(now.capsRaw);
    const model = {
      choice: modelChoice,
      caps,
      machineModels: key ? cachedMachineModels : idleMachineModels(),
    };
    const next = {
      features, space, key, status,
      terminal: editor?.address ?? null,
      state: status === "live" ? now.state ?? null : null,
      preview: previewFor(nodes, key, now),
      shell: {
        available: shellAvailable,
        visible: shellVisible,
        status: shellStatus,
        terminal: shell?.address ?? null,
        cwd: shellCwd,
        spaceName: shellSpaceName,
      },
      treeRoot,
      history: {
        canBack: hist.canBack,
        canForward: hist.canForward,
        backPath: hist.backPath,
        forwardPath: hist.forwardPath,
      },
      queue: { items: queue, paused: queue.paused === true, reason: queue.reason ?? null },
      snippets,
      enhance,
      chat,
      model,
      scratchDir,
      coordinator: agent && { address: agent.address, name: agent.name ?? null, status: agent.status ?? null },
      outdated: peer?.outdated ? { pid: peer.pid } : null,
      notice: peer?.outdated ? this.restartNotice(peer)
        : this.notice?.key === key ? this.notice.text : null,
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
    // The per-editor banner already reports this, with the restart action.
    if (text?.includes(OUTDATED_NOTICE)) return;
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
        const scratch = await this.resolveScratch(space, key);
        const host = { execFn: exec, hcFn: hc, rpc: this.rpc, enabled: () => this.prepared() };
        const startedAddress = await startEditor(host, { paths, space, folder: this.folderOf(space), nvim, features: { ...features, copy_on_select: settings().copy_on_select !== false }, scratch });
        if (!startedAddress) return null;
        this.scratchHide.set(key, { address: startedAddress, hide: 0 });
        this.states.delete(key);
        await this.until(cx, START_MS, async () => live() && (await this.ready(key)));
        if (!live()) throw new Error("Neovim ended at its start");
        if (scratch !== null) this.notice = null;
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
    } else if (!this.peer(key, live().address)) {
      await this.ready(key);
    }
    return { key, address: live()?.address ?? null };
  }

  /** The live shell terminal below the editor for one space, started when it does not run. */
  async ensureShell(cx, space, { auto = false } = {}) {
    const key = spaceKey(appHome(), space);
    if (!key) {
      if (!auto) this.fail("The editor terminal runs only in a space of this computer.");
      return null;
    }
    const live = () => liveShells(terminals(), appHome()).get(key);
    const existing = live();
    if (existing) {
      this.seenShells.set(key, existing.address);
      return { key, address: existing.address };
    }
    if (this.shellStartPromises.has(key)) return this.shellStartPromises.get(key);
    if (auto) {
      const now = this.read();
      if (!shouldAutoStartShell({
        ready: now.ready, features: now.features, nodes: now.nodes, space, key,
        hidden: this.hidden, shellHidden: this.shellHidden, shells: now.shells,
        starting: this.shellStarting, queued: new Set(), failed: this.shellFailed,
      }) || now.space !== space) return null;
    }
    const runStart = (async () => {
      this.shellStarting.add(key);
      this.refresh();
      try {
        const features = readFeatures(shared);
        if (!features.enabled || !featureOn(features, "column")) return null;
        const folder = this.folderOf(space);
        const startedAddress = await startShell(
          { hcFn: hc, enabled: () => !this.closed && controller() === this.actions && readFeatures(shared).enabled },
          { key, space, folder },
        );
        if (!startedAddress) return null;
        const appeared = await this.until(cx, START_MS, () => Boolean(live()));
        const cur = live();
        if (!appeared || !cur) throw new Error("The terminal shell ended at its start");
        this.seenShells.set(key, cur.address);
        this.shellFailed.delete(key);
        this.notice = null;
      } catch (error) {
        this.shellFailed.add(key);
        this.fail(`The editor terminal did not start: ${error?.message ?? error}`);
        return null;
      } finally {
        this.shellStarting.delete(key);
        this.shellStartPromises.delete(key);
        this.wake();
      }
      if (!readFeatures(shared).enabled || this.closed || controller() !== this.actions) return null;
      await this.place();
      this.refresh();
      return { key, address: live()?.address ?? null };
    })();
    this.shellStartPromises.set(key, runStart);
    return runStart;
  }

  autoStartShell() {
    const now = this.read();
    if (isLayoutRefused(this.refused, now.name, now.root)) return;
    if (!shouldAutoStartShell({
      ready: now.ready, features: now.features, nodes: now.nodes, space: now.space, key: now.key,
      hidden: this.hidden, shellHidden: this.shellHidden, shells: now.shells,
      starting: this.shellStarting, queued: this.shellQueued, failed: this.shellFailed,
    })) return;
    const { space, key } = now;
    this.shellQueued.add(key);
    this.job(async (cx) => {
      try {
        await this.ensureShell(cx, space, { auto: true });
      } finally {
        this.shellQueued.delete(key);
      }
    });
  }

  peer(key, address) {
    const peer = this.peers.get(key);
    return peer?.address === address ? peer : null;
  }

  restartNotice(peer) {
    if (!Number.isSafeInteger(peer.pid) || peer.pid <= 0) {
      return "This editor runs older code. Save changed files and enter :qa in the editor. Then open it again.";
    }
    if (!peer.refused) return OUTDATED_NOTICE;
    return typeof peer.refused === "string" ? peer.refused : RESTART_REFUSED;
  }

  // A terminal survives a mod update. Trust its operations only after checking
  // the code running in that Neovim, not the version of the Neovim executable.
  async ask(key, request) {
    const liveAddress = () => liveEditors(terminals(), appHome()).get(key)?.address;
    const address = liveAddress();
    if (!address) return { error: "No editor runs in this space" };
    let peer = this.peer(key, address);
    if (!peer || request.op === "ping") {
      const reply = await this.rpc.call(key, { op: "ping" });
      if (liveAddress() !== address) return { error: "The editor changed. Try again." };
      if (reply.error === "unknown op") {
        this.peers.set(key, { address, outdated: true, unsupported: true });
        this.show(this.read());
        return { error: OUTDATED_NOTICE };
      }
      const previous = this.peer(key, address);
      if (reply.error || reply.key !== key) {
        // A failed recheck must not leave a socket trusted.
        if (!previous?.outdated) this.peers.delete(key);
        return reply.error ? reply : { error: "Another Neovim answers at the socket of this space" };
      }
      // A matching version does not undo an unknown-op refusal from this process.
      peer = previous && previous.pid === reply.pid ? previous : { address, pid: reply.pid };
      const wasOutdated = previous?.outdated;
      peer.outdated = !Number.isInteger(reply.protocol) || reply.protocol < PROTOCOL || Boolean(peer.unsupported);
      this.peers.set(key, peer);
      if (peer.outdated || wasOutdated) this.show(this.read());
      // Even an old editor is ready: stop polling, but reject the operation below.
      if (request.op === "ping") return reply;
    }
    if (peer.outdated) return { error: OUTDATED_NOTICE };
    const reply = await this.rpc.call(key, request);
    if (reply.error !== "unknown op") return reply;
    const current = this.peer(key, address);
    if (current && current.pid === peer.pid) {
      current.outdated = current.unsupported = true;
      this.show(this.read());
    }
    return { error: OUTDATED_NOTICE };
  }

  async panelAction(cx, { type, key, terminal, pid }) {
    const now = this.read();
    if (!key || key !== now.key || !now.features.enabled) return;
    const restart = type === "restart";
    const target = this.peer(key, terminal);
    if (restart && (!target?.outdated || target.pid !== pid || now.editors.get(key)?.address !== terminal)) return;
    if (!restart && target) target.refused = false;
    if (this.notice?.key === key) this.notice = null;
    const chat = chatStatesBySpace.get(key);
    if (chat) chat.error = null;
    this.show(now);
    if (!now.editors.has(key)) return;

    if (!this.roots) await this.loadRoots();
    const reply = await this.ask(key, { op: "ping" });
    const current = this.read();
    const address = current.editors.get(key)?.address;
    const peer = this.peer(key, address);
    if (current.key !== key || !address || !current.features.enabled || this.closed || this.stopping) return;
    if (restart && (address !== terminal || !peer?.outdated || peer.pid !== pid)) return;
    if (reply.error) {
      if (restart) {
        peer.refused = reply.error === BUSY ? RESTART_REASONS.get("4") : true;
        this.show(current);
        return;
      }
      this.fail(reply.error === BUSY ? BUSY_NOTICE : reply.error);
      return;
    }
    if (!restart || reply.pid !== pid) return;
    // The key from spaceKey contains only letters, digits, "_" and "-".
    // Check the process, the input state, all buffers and the marks in the same
    // request as :qa, so nothing changes in between. This also avoids key
    // mappings and a confirmation prompt when 'confirm' is set. Only a normal
    // mode without a pending register, operator or typeahead counts as idle.
    // A count or a key prefix blocks the request until the next key or timeout.
    // The marks check runs a second time only to return its refusal code.
    // Older scratch guards recognize :qa via CmdlineLeave. Run it synchronously
    // without mappings; a bare execute('qa') makes QuitPre add a guard split
    // that VimLeavePre saves. A refused quit leaves all guards in place.
    let refusal = null;
    if (Number.isSafeInteger(pid) && pid > 0) {
      const marks = `luaeval('${MARKS_CHECK}')`;
      const expr = `getpid() != ${pid} || $TENANT_EDITOR_KEY !=# '${key}' ? 0`
        + " : mode(1) !=# 'n' || state() =~# '[mo]' ? 4"
        + " : !empty(getbufinfo({'bufmodified': 1})) ? 2"
        + ` : ${marks} != 0 ? ${marks} : execute("normal! :qa\\<CR>")`;
      const result = await exec(this.nvim ?? "nvim", ["--server", this.socketOf(key), "--remote-expr", expr],
        { timeout: RPC_TIMEOUT_MS }).catch(() => null);
      const code = result?.stdout?.trim();
      refusal = RESTART_REASONS.get(code) ?? null;
      // A successful quit breaks the RPC connection. Check the terminal instead of the client exit code.
      if (result && code !== "0" && code !== "2" && !refusal) {
        await this.until(cx, START_MS, () => this.read().editors.get(key)?.address !== terminal);
      }
    }
    if (this.peer(key, terminal) === peer && this.read().editors.get(key)?.address === terminal) {
      peer.refused = refusal ?? true;
    }
    this.show(this.read());
  }

  async ready(key) {
    const reply = await this.ask(key, { op: "ping" });
    return reply.ok === true || reply.error === OUTDATED_NOTICE;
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
    if (name === "terminal") {
      const plan = planShellToggle({
        features, nodes, space, key, hidden: this.hidden, shellHidden: this.shellHidden,
      });
      if (plan.action === "off") return this.fail("The editor is off. Turn it on in the settings or with nvim-editor.enable.");
      if (plan.action === "no-layout") return;
      if (plan.action === "column-off") return this.fail("The editor column is off in the settings.");
      if (plan.action === "remote") return this.fail("The editor terminal runs only in a space of this computer.");
      if (plan.action === "hide") {
        const liveShell = now.shells.get(key);
        this.store(SHELL_HIDDEN_KEY, this.shellHidden, key, true);
        this.shellMark = null;
        this.refresh();
        if (liveShell && focused()?.terminal === liveShell.address) this.focusAfterShellHide(key, now);
        return;
      }
      this.shellFailed.delete(key);
      if (plan.openColumn) {
        this.store(HIDDEN_KEY, this.hidden, key, false);
        this.mark = null;
      }
      this.store(SHELL_HIDDEN_KEY, this.shellHidden, key, false);
      this.shellMark = null;
      this.refresh();
      const shell = await this.ensureShell(cx, space);
      if (shell?.address) {
        if (placedShells(this.read().nodes?.shells).get(key) !== shell.address) await this.place();
        this.refresh();
        const latest = this.read();
        if (latest.space === space && !this.shellHidden[key] && !this.hidden[key]) {
          await runResult("pane.focus", { terminal: shell.address });
        }
      }
      return;
    }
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

  revealFilesBlock(root) {
    const plan = revealTreeCommands(root, {
      railResize: shared(RAIL_RESIZE_KEY),
      layoutName: shared("layout"),
      folds: shared(FOLD_KEY),
    });
    if (plan.railResizeSaved) setShared(RAIL_RESIZE_KEY, plan.railResizeSaved);
    if (plan.foldsSaved) setShared(FOLD_KEY, plan.foldsSaved);
    for (const [cmd, args] of plan.commands) run(cmd, args);
  }

  async navigateAction(_cx, key, action) {
    if (!action || typeof action !== "object") return;
    const now = this.read();
    if (!now.features.enabled || !key || key !== now.key || !now.space) return;
    if (action.spaceKey && action.spaceKey !== key) return;

    if (action.kind === "root" || action.kind === "up") {
      if (!featureOn(now.features, "tree")) return;
      const spaceFolder = normalizeFolderPath(this.folderOf(now.space));
      const activeRoot = treeRootFor(now.treeRoots, key) ?? spaceFolder;
      const target = action.kind === "up"
        ? parentFolder(activeRoot)
        : normalizeFolderPath(action.path);
      if (!target) return;
      const nextRoots = setTreeRoot(shared(TREE_ROOT_KEY), key, target, { spaceFolder });
      if (!nextRoots) return;
      setShared(TREE_ROOT_KEY, nextRoots);
      const reveal = nextTreeReveal(shared(TREE_REVEAL_KEY), key);
      if (reveal) setShared(TREE_REVEAL_KEY, reveal);
      this.revealFilesBlock(now.root);
      this.refresh();
      return;
    }

    if (action.kind === "back" || action.kind === "forward") {
      if (this.navigating.has(key)) return;
      if (!now.editors.get(key)) return;
      const delta = action.kind === "back" ? -1 : 1;
      const step = beginHistoryStep(this.history.get(key), delta);
      if (!step) return;
      this.history.set(key, step.next);
      this.navigating.add(key);
      this.refresh();
      try {
        const reply = await this.ask(key, { op: "open", path: step.target });
        if (reply?.error) {
          this.history.set(key, rollbackHistoryStep(this.history.get(key), step));
          this.fail(`${step.target} did not open: ${reply.error === BUSY ? BUSY_NOTICE : reply.error}`);
        } else {
          this.history.set(key, finishHistoryStep(this.history.get(key), step));
        }
      } finally {
        this.navigating.delete(key);
        this.refresh();
      }
    }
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

  chatContext() {
    const now = this.read();
    const isRemote = Boolean(now.space && !now.key);
    if (!now.key || !now.space) {
      return {
        enabled: now.features.enabled,
        isRemote,
        space: now.space,
        spaceKey: null,
        spaceName: null,
        scratchDir: null,
        cwd: null,
        treeRoot: null,
        runtimeDir: this.roots?.runtime ?? null,
        scratchBufId: null,
        scratchFileName: null,
        editorLive: false,
        modelChoice: { ...DEFAULT_MODEL_CHOICE },
        caps: normalizeCaps(now.capsRaw),
        machineModels: idleMachineModels(),
        marks: [],
        queueItems: [],
        snippets: [],
      };
    }
    const scratchDir = readScratchDir(shared, appHome());
    const cwd = normalizeFolderPath(this.folderOf(now.space));
    const treeRoot = treeRootFor(now.treeRoots, now.key) ?? cwd;
    const scratchBufId = now.state?.scratch?.id ?? null;
    const scratchBuf = scratchBufId && Array.isArray(now.state?.buffers)
      ? now.state.buffers.find((b) => b?.id === scratchBufId)
      : null;
    const scratchFileName = typeof scratchBuf?.name === "string" && scratchBuf.name ? scratchBuf.name : null;
    return {
      enabled: now.features.enabled,
      isRemote: false,
      space: now.space,
      spaceKey: now.key,
      spaceName: this.spaceNameOf(now.space),
      scratchDir,
      cwd,
      treeRoot,
      runtimeDir: this.roots?.runtime ?? null,
      scratchBufId,
      scratchFileName,
      editorLive: now.editors.has(now.key),
      modelChoice: modelChoiceFor(now.modelChoices, now.key),
      caps: normalizeCaps(now.capsRaw),
      machineModels: cachedMachineModels,
      marks: Array.isArray(now.state?.pickr?.marks) ? now.state.pickr.marks : [],
      queueItems: this.queue.items(now.key),
      snippets: this.snippetStore.stateFor(now.key, scratchDir).items,
    };
  }

  async ensureChatEditor(cx, spaceId, key) {
    if (!spaceId || !key) return { ok: false, error: "Available on local spaces only." };
    if (!this.roots) await this.loadRoots();
    if (!liveEditors(terminals(), appHome()).get(key)) {
      if (!featureOn(readFeatures(shared), "column")) {
        return { ok: false, error: "The editor column is off in the settings." };
      }
      const started = await this.ensure(cx, spaceId);
      if (!started?.address) {
        return { ok: false, error: "Could not start the editor for this space." };
      }
    }
    const readKeyScratch = async () => {
      const stPath = this.roots ? `${this.roots.states}/${key}.json` : null;
      if (!stPath) return null;
      const text = await readTextFile(stPath).catch(() => null);
      const val = stateOf(text);
      if (val) this.states.set(key, { text, value: val });
      const id = val?.scratch?.id;
      if (typeof id !== "number") return null;
      const buf = Array.isArray(val?.buffers) ? val.buffers.find((b) => b?.id === id) : null;
      return { id, name: typeof buf?.name === "string" && buf.name ? buf.name : null };
    };
    let found = await readKeyScratch();
    if (!found && cx) {
      await this.until(cx, READY_MS, async () => {
        if (!(await this.ready(key))) return false;
        if (this.peer(key, this.read().editors.get(key)?.address)?.outdated) return true;
        found = await readKeyScratch();
        return Boolean(found);
      });
    }
    if (this.peer(key, this.read().editors.get(key)?.address)?.outdated) {
      return { ok: false, error: OUTDATED_NOTICE };
    }
    if (!found) {
      return { ok: false, error: "Scratch page is unavailable in Neovim." };
    }
    return {
      ok: true,
      scratchBufId: found.id,
      scratchFileName: found.name,
      runtimeDir: this.roots?.runtime ?? null,
    };
  }

  async chatAction(action) {
    if (!action || typeof action !== "object" || typeof action.type !== "string") {
      return { ok: false, error: "Invalid chat action" };
    }
    const now = this.read();
    if (!now.features.enabled) {
      return { ok: false, error: "The editor is off." };
    }
    if (!now.key || !now.space) {
      return { ok: false, error: "Available on local spaces only." };
    }
    if (
      action.spaceKey !== undefined
      && action.spaceKey !== null
      && action.spaceKey !== ""
      && action.spaceKey !== now.key
    ) {
      return { ok: false, error: "Space changed" };
    }
    const spaceKey = now.key;
    if (action.type === "send") {
      return this.chatController.send({ text: action.text, spaceKey });
    }
    if (action.type === "stop") {
      return this.chatController.stop({ spaceKey });
    }
    if (action.type === "clear") {
      return this.chatController.clear({ spaceKey });
    }
    if (action.type === "apply") {
      return this.chatController.apply({ spaceKey, messageId: action.messageId });
    }
    if (action.type === "drop") {
      return this.chatController.drop({ spaceKey, messageId: action.messageId });
    }
    if (action.type === "undo") {
      return this.chatController.undo({ spaceKey, messageId: action.messageId });
    }
    if (action.type === "toggleDiff") {
      return this.chatController.toggleDiff({ spaceKey, messageId: action.messageId, open: action.open });
    }
    if (action.type === "toggleHistory") {
      return this.chatController.toggleHistory({ spaceKey, open: action.open });
    }
    return { ok: false, error: `Unknown chat action: ${action.type}` };
  }

  async enhanceAction(action) {
    if (!action || typeof action !== "object" || typeof action.type !== "string") {
      return { ok: false, error: "Invalid Enhance action" };
    }
    const now = this.read();
    if (!now.features.enabled) {
      return { ok: false, error: "The editor is off." };
    }
    if (!now.key || !now.space) {
      return { ok: false, error: "Available on local spaces only." };
    }
    if (
      action.spaceKey !== undefined
      && action.spaceKey !== null
      && action.spaceKey !== ""
      && action.spaceKey !== now.key
    ) {
      return { ok: false, error: "Space changed" };
    }
    const spaceKey = now.key;
    if (action.type === "start") {
      return this.enhanceController.start({
        snippetId: action.snippetId,
        level: action.level,
        spaceKey,
      });
    }
    if (action.type === "stop") {
      return this.enhanceController.stop({
        snippetId: action.snippetId,
        spaceKey,
      });
    }
    if (action.type === "show") {
      return this.enhanceController.show({
        snippetId: action.snippetId,
        spaceKey,
      });
    }
    if (action.type === "toggleOriginal") {
      return this.enhanceController.toggleOriginal({
        snippetId: action.snippetId,
        spaceKey,
      });
    }
    if (action.type === "dismissStatus") {
      return this.enhanceController.dismissStatus({
        snippetId: action.snippetId,
        spaceKey,
      });
    }
    if (action.type === "dismissError") {
      return this.enhanceController.dismissError({ spaceKey });
    }
    return { ok: false, error: `Unknown Enhance action: ${action.type}` };
  }

  /**
   * Loads the local machine's model table via `herdr-role-set --models` (with fallback),
   * deduplicated single-flight across controller lifecycles so rapid clicks or layout switches
   * never orphan loading state or spawn overlapping helper processes.
   * Never runs on remote spaces.
   */
  refreshModels({ force = false } = {}) {
    if (this.closed || this.stopping) {
      return Promise.resolve({ ok: false, error: "Editor closing" });
    }
    const now = this.read();
    if (!now.key) {
      return Promise.resolve({ ok: false, error: "Available on local spaces only" });
    }
    this.machineModels = cachedMachineModels;
    if (sharedModelsFlight) {
      return sharedModelsFlight;
    }
    if (!force && usableTable(cachedMachineModels)) {
      return Promise.resolve({ ok: true, machineModels: cachedMachineModels });
    }
    publishSharedModels(loadingMachineModels(cachedMachineModels));
    let flight;
    flight = loadLocalModels({ execFn: exec })
      .then((res) => {
        if (sharedModelsFlight === flight) sharedModelsFlight = null;
        publishSharedModels(res);
        return { ok: Boolean(usableTable(res)), machineModels: res };
      })
      .finally(() => {
        if (sharedModelsFlight === flight) sharedModelsFlight = null;
      });
    sharedModelsFlight = flight;
    return flight;
  }

  /** Handles model selection persistence (`editor.model`) under sync's storage policy. */
  modelAction(action) {
    if (!action || typeof action !== "object" || typeof action.type !== "string") {
      return { ok: false, error: "Invalid model action" };
    }
    const now = this.read();
    if (!now.key || !now.space) {
      return { ok: false, error: "Available on local spaces only" };
    }
    if (action.type === "select") {
      if (action.spaceKey && action.spaceKey !== now.key) {
        return { ok: false, error: "Space changed" };
      }
      if (sharedModelsFlight || cachedMachineModels?.loading) {
        return { ok: false, error: "Model table is refreshing; wait for refresh to finish" };
      }
      const checked = validateModelSelection(
        {
          harness: action.harness,
          model: action.model,
          thinking: action.thinking,
        },
        cachedMachineModels,
      );
      if (!checked.ok) {
        return { ok: false, error: checked.error };
      }
      const nextMap = setModelChoice(shared(MODEL_KEY), now.key, checked.choice);
      if (!nextMap) {
        return { ok: false, error: "Invalid model choice" };
      }
      setShared(MODEL_KEY, nextMap);
      this.refresh();
      return { ok: true, choice: nextMap[now.key] };
    }
    return { ok: false, error: `Unknown model action: ${action.type}` };
  }

  async saveUpdateTextDirect(action) {
    if (this.closed) {
      return { ok: false, error: "Editor closing" };
    }
    const now = this.read();
    const explicitDir = isAbsolutePath(action.dir) ? normalizeDraftDir(action.dir) : null;
    const dir = explicitDir ?? normalizeDraftDir(readScratchDir(shared, appHome()));
    const explicitKey = typeof action.spaceKey === "string" && action.spaceKey && !action.spaceKey.includes("/")
      ? action.spaceKey
      : null;
    const targetKey = explicitKey ?? now.key;
    if (!targetKey || typeof action.id !== "string" || !action.id) {
      return { ok: false, error: "Snippets work only in a space of this computer." };
    }
    if (snippetDrafts.isDeleting(dir, targetKey, action.id)) {
      return { ok: true, skipped: true };
    }
    const startDeleteEpoch = snippetDrafts.deleteEpoch(dir, targetKey, action.id);
    const spaceName = targetKey === now.key && now.space ? this.spaceNameOf(now.space) : null;
    const op = {
      type: "update-text",
      id: action.id,
      text: typeof action.text === "string" ? action.text : "",
      ...(typeof action.baseText === "string" ? { baseText: action.baseText } : {}),
      ...(typeof action.checked === "boolean" ? { checked: action.checked } : {}),
      ...(typeof action.height === "number" ? { height: action.height } : {}),
    };
    const res = await this.snippetStore.mutate({
      dir,
      spaceKey: targetKey,
      spaceName,
      op,
      shouldAbort: () => snippetDrafts.isDeleting(dir, targetKey, action.id)
        || snippetDrafts.deleteEpoch(dir, targetKey, action.id) !== startDeleteEpoch,
    });
    if (res.skipped) return res;
    if (!res.ok) {
      if (!this.stopping && !this.closed) this.fail(res.error);
    } else if (res.notice) {
      if (!this.stopping && !this.closed) this.fail(res.notice);
    } else if (res.truncated) {
      if (!this.stopping && !this.closed) this.fail("Snippet text reached the 20,000-character limit.");
    } else if (this.notice?.key === targetKey) {
      this.notice = null;
    }
    if (!this.stopping && !this.closed) this.show(this.read());
    return res;
  }

  async flushRegisteredDrafts({ dir, spaceKey, force = false } = {}) {
    const wantDir = dir === undefined ? undefined : normalizeDraftDir(dir);
    return snippetDrafts.flushMatching(
      (d) => (spaceKey === undefined || d.spaceKey === spaceKey)
        && (wantDir === undefined || d.dir === wantDir),
      (payload) => this.saveUpdateTextDirect(payload),
      { force },
    );
  }

  async snippetsAction(cx, _fallbackKey, action, { deleteGuard = null } = {}) {
    let guard = deleteGuard;
    try {
      if (!action || typeof action !== "object" || typeof action.type !== "string") {
        return { ok: false, error: "Invalid snippet action" };
      }
      const now = this.read();
      if (!now.features.enabled) {
        return { ok: false, error: "The editor is off." };
      }
      const dir = normalizeDraftDir(readScratchDir(shared, appHome()));
      const clearSpaceNotice = (spaceKeyVal) => {
        if (this.notice?.key === spaceKeyVal) this.notice = null;
      };

      // update-text may flush a debounced edit after switching spaces or scratch folders,
      // so honor the explicit local (dir, spaceKey) bound when the edit started.
      if (action.type === "update-text") {
        return this.saveUpdateTextDirect(action);
      }

      const { key, space } = now;
      if (!key || !space) {
        const msg = "Snippets work only in a space of this computer.";
        this.fail(msg);
        return { ok: false, error: msg };
      }
      if (action.spaceKey && action.spaceKey !== key) {
        return { ok: false, error: "Space changed" };
      }
      if (action.dir && normalizeDraftDir(action.dir) !== dir) {
        return { ok: false, error: "Scratch folder changed" };
      }
      const spaceName = this.spaceNameOf(space);

      if (action.type === "add-from-marks") {
        if (!now.editors.get(key)) {
          const msg = "Open the editor in this space first.";
          this.fail(msg);
          return { ok: false, error: msg };
        }
        const res = await addMarksToSnippets({
          store: this.snippetStore,
          ask: (req) => this.ask(key, req),
          dir,
          spaceKey: key,
          spaceName,
          fallbackCwd: now.state?.cwd ?? "",
        });
        if (!res.ok) {
          this.fail(res.busy ? BUSY_NOTICE : res.error);
        } else {
          if (res.clearError) this.fail(res.clearError);
          else if (res.clearNotice) this.fail(res.clearNotice);
          else clearSpaceNotice(key);
          if (!this.snippetWatch) this.wake();
        }
        this.refresh();
        return res;
      }

      if (action.type === "insert-below") {
        const item = createSnippet({ text: "", checked: false });
        const res = await this.snippetStore.mutate({
          dir,
          spaceKey: key,
          spaceName,
          op: { type: "insert-below", afterId: action.afterId ?? null, item },
        });
        if (!res.ok) {
          this.fail(res.error);
        } else {
          clearSpaceNotice(key);
          if (!this.snippetWatch) this.wake();
        }
        this.refresh();
        return res.ok ? { ...res, id: item.id } : res;
      }

      if (action.type === "toggle-checked") {
        const op = {
          type: "toggle-checked",
          id: action.id,
          ...(typeof action.checked === "boolean" ? { checked: action.checked } : {}),
        };
        const res = await this.snippetStore.mutate({ dir, spaceKey: key, spaceName, op });
        if (!res.ok) this.fail(res.error);
        else clearSpaceNotice(key);
        this.refresh();
        return res;
      }

      if (action.type === "resize") {
        const res = await this.snippetStore.mutate({
          dir,
          spaceKey: key,
          spaceName,
          op: { type: "resize", id: action.id, height: action.height },
        });
        if (!res.ok) this.fail(res.error);
        else clearSpaceNotice(key);
        this.refresh();
        return res;
      }

      if (action.type === "delete") {
        if (guard && (guard.dir !== dir || guard.spaceKey !== key || guard.id !== action.id)) {
          snippetDrafts.abortDelete(guard);
          guard = null;
        }
        if (!guard) {
          guard = snippetDrafts.beginDelete(dir, key, action.id);
        }
        const res = await this.snippetStore.mutate({
          dir,
          spaceKey: key,
          spaceName,
          op: { type: "delete", id: action.id },
        });
        if (!res.ok) {
          if (guard) {
            snippetDrafts.abortDelete(guard);
            guard = null;
          }
          this.fail(res.error);
        } else {
          if (guard) {
            snippetDrafts.finishDelete(guard);
            guard = null;
          }
          clearSpaceNotice(key);
        }
        this.refresh();
        return res;
      }

      if (action.type === "to-editor") {
        const flushed = await this.flushRegisteredDrafts({ dir, spaceKey: key, force: true });
        if (!flushed.ok) {
          const msg = flushed.error || "Could not save pending snippet edits.";
          this.fail(msg);
          this.refresh();
          return { ok: false, error: msg };
        }
        let editorAddr = now.editors.get(key)?.address ?? null;
        if (!editorAddr) {
          const started = await this.open(cx, space);
          if (!started?.address) return { ok: false, error: "No editor" };
          const ready = await this.until(cx, READY_MS, () => this.ready(key));
          if (!ready) {
            this.fail("Neovim does not answer");
            return { ok: false, error: "Neovim does not answer" };
          }
          editorAddr = started.address;
        } else if (!this.roots) {
          await this.loadRoots();
        }

        const res = await sendSnippetsToEditor({
          store: this.snippetStore,
          dir,
          spaceKey: key,
          spaceName,
          insertText: (text) => callWithText({
            call: (req) => this.ask(key, req),
            execFn: exec,
            writeTextFile,
            runDir: this.roots?.runtime ?? null,
            op: "insert",
            text,
          }),
        });
        if (!res.ok) {
          this.fail(res.busy ? BUSY_NOTICE : res.error);
        } else {
          if (res.uncheckError) this.fail(res.uncheckError);
          else clearSpaceNotice(key);
          const liveAddr = liveEditors(terminals(), appHome()).get(key)?.address ?? editorAddr;
          if (liveAddr && this.read().space === space) {
            await this.focus(space, liveAddr);
          }
        }
        this.refresh();
        return res;
      }

      return { ok: false, error: `Unknown snippet action: ${action.type}` };
    } finally {
      if (guard) snippetDrafts.abortDelete(guard);
    }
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
  return copy.own.controller?.stop();
}
