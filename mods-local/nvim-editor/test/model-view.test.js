// node --test mods-local/nvim-editor/test/model-view.test.js
// Tests the Model button, model overlay (hairline + pill, family groups, dimmed problem/leftOut/missing,
// "agy can run commands" note, Escape dismiss, missing helper status), and sync.js controller integration
// (single-flight helper dedup, remote-space guard, multi-space persistence across restart).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spaceKey as computeSpaceKey } from "../../_lib/editor/paths.js";
import {
  AGY_WARNING_NOTE,
  DEFAULT_HELPER,
  FALLBACK_HELPER,
  MODEL_KEY,
  parseModelsOutput,
} from "../../_lib/editor/model-choice.js";

function makeElement(kind = "div", idArg = null) {
  const node = {
    kind,
    id: idArg,
    tip: null,
    opacity: 1,
    cursor: null,
    handlers: new Map(),
    kids: [],
  };
  const el = new Proxy(node, {
    get(target, prop) {
      if (prop === "__node") return target;
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "id") return (id) => { target.id = id; return el; };
      if (prop === "tooltip") return (t) => { target.tip = t; return el; };
      if (prop === "opacity") return (v) => { target.opacity = v; return el; };
      if (prop === "cursor_not_allowed") return () => { target.cursor = "not-allowed"; return el; };
      if (prop === "cursor_pointer") return () => { target.cursor = "pointer"; return el; };
      if (prop === "cursor_default") return () => { target.cursor = "default"; return el; };
      if (prop === "on_click") return (fn) => { target.handlers.set("on_click", fn); return el; };
      if (prop === "on_key_down") return (fn) => { target.handlers.set("on_key_down", fn); return el; };
      if (prop === "on_mouse_down") return (btn, fn) => { target.handlers.set(`on_mouse_down:${btn}`, fn); return el; };
      if (prop === "child") return (kid) => { target.kids.push(kid); return el; };
      if (prop === "children") return (kids) => { target.kids.push(...kids); return el; };
      if (prop === "when") return (on, fn) => (on ? fn(el) : el);
      return () => el;
    },
  });
  return el;
}

function findById(el, id) {
  if (!el || typeof el !== "object") return null;
  const n = el.__node ?? el;
  if (n.id === id) return n;
  for (const kid of n.kids ?? []) {
    const found = findById(kid, id);
    if (found) return found;
  }
  return null;
}

function collectStrings(el, out = []) {
  if (typeof el === "string") {
    out.push(el);
    return out;
  }
  if (!el || typeof el !== "object") return out;
  const n = el.__node ?? el;
  for (const kid of n.kids ?? []) collectStrings(kid, out);
  return out;
}

async function until(predicate, { timeoutMs = 1500, intervalMs = 5, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function sampleTableStdout({ rows = null, leftOut = null } = {}) {
  const defaultRows = [
    {
      label: "table/claude/sonnet5.6",
      name: "sonnet5.6",
      harness: "claude",
      family: "claude",
      levels: ["low", "medium", "high", "xhigh", "max"],
      needs_level: false,
      account: "1",
      accounts: ["1", "2", "3"],
      model: "claude-sonnet-5-6",
      problem: null,
    },
    {
      label: "table/claude/opus5.6",
      name: "opus5.6",
      harness: "claude",
      family: "claude",
      levels: ["low", "medium", "high", "xhigh", "max"],
      needs_level: false,
      account: "1",
      accounts: ["1", "2", "3"],
      model: "claude-opus-5-6",
      problem: "Account 1 rate limited",
    },
    {
      label: "table/pi/astra",
      name: "astra",
      harness: "pi",
      family: "codex",
      levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      needs_level: false,
      account: "2",
      accounts: ["1", "2"],
      model: "openai-codex-2/gpt-6.3-astra",
      problem: null,
    },
    {
      label: "table/agy/neon",
      name: "neon",
      harness: "agy",
      family: "antigravity",
      levels: ["low", "medium", "high", "xhigh"],
      needs_level: true,
      account: "antigravity",
      accounts: ["antigravity"],
      model: "gemini-4-neon-<level>",
      problem: null,
    },
  ];
  return JSON.stringify({
    version: 1,
    ok: true,
    providers: {},
    table: {
      version: 1,
      status: "ok",
      error: null,
      active: { claude: "1", codex: "2" },
      rows: rows ?? defaultRows,
      left_out: leftOut ?? [
        { name: "blocked-pi", harness: "pi", cause: "Disabled by machine policy" },
      ],
      labels: {},
    },
  });
}

test("model button and overlay render groups, agy note, dimmed problem/leftOut, missing helper banner, Escape dismiss, and both themes", async () => {
  const state = {
    props: {},
    themeName: "obsidian-hairline",
    openedOverlays: [],
    closedOverlays: [],
    makeElement,
  };
  globalThis.__modelViewTest = state;

  const stubs = {
    "gpui-kit": `
      export const div = () => globalThis.__modelViewTest.makeElement("div");
      export const svg = () => globalThis.__modelViewTest.makeElement("svg");
    `,
    "gpui-base": `
      export const h_flex = () => globalThis.__modelViewTest.makeElement("h_flex");
      export const v_flex = () => globalThis.__modelViewTest.makeElement("v_flex");
      export const Checkbox = { new: (id) => globalThis.__modelViewTest.makeElement("Checkbox", id) };
      export const Textarea = { new: () => globalThis.__modelViewTest.makeElement("Textarea") };
      export const TextView = { markdown: (id, text) => { const e = globalThis.__modelViewTest.makeElement("TextView", id); e.child(text); return e; } };
      export const TextareaState = { new: () => ({ value: () => "", set_value: () => {}, set_soft_wrap: () => {}, on: () => {}, release: () => {} }) };
    `,
    herdr: `
      const s = () => globalThis.__modelViewTest;
      export const closeOverlay = (id) => { s().closedOverlays.push(id); return null; };
      export const layout = () => ({});
      export const openOverlay = (spec) => { s().openedOverlays.push(spec); return "ov-model-1"; };
      export const props = () => s().props;
      export const run = () => null;
      export const setShared = () => null;
      export const settings = () => ({ theme: s().themeName, font_family: "JetBrains Mono", zoom: 1 });
      export const shared = () => null;
      export const theme = () => new Proxy({}, { get: () => "#808080" });
    `,
  };

  const tag = `mv-test=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-mv:${specifier}?${tag}`, shortCircuit: true };
      const res = next(specifier, context);
      if (res?.url?.startsWith("file:") && res.url.includes("/mods-local/") && !res.url.includes(tag)) {
        const sep = res.url.includes("?") ? "&" : "?";
        return { ...res, url: `${res.url}${sep}${tag}` };
      }
      return res;
    },
    load(url, context, next) {
      if (url.startsWith("stub-mv:")) {
        const key = url.slice("stub-mv:".length).split("?")[0];
        return { format: "module", source: stubs[key], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  try {
    const side = await import(`${new URL("../views/side.js", import.meta.url).href}?${tag}`);
    const modelView = await import(`${new URL("../views/model.js", import.meta.url).href}?${tag}`);

    const modelActions = [];
    const parsedModels = { ...parseModelsOutput({ code: 0, stdout: sampleTableStdout(), stderr: "" }), loading: false };
    const editorSnap = {
      features: { enabled: true, pickr: true, queue: true },
      space: "sp1",
      key: "sp1-11111111",
      status: "live",
      shell: { spaceName: "alpha" },
      state: { cwd: "/repo", pickr: { on: false, marks: [] } },
      queue: { items: [], paused: false, reason: null },
      snippets: { loaded: true, error: null, items: [] },
      model: {
        choice: { harness: "claude", model: "sonnet5.6", thinking: "medium" },
        caps: { small: 50000, medium: 150000, large: 200000, chat: 75000 },
        machineModels: parsedModels,
      },
      coordinator: null,
      notice: null,
    };

    const makeCx = () => ({
      focused: 0,
      stopped: 0,
      notify() {},
      stop_propagation() { this.stopped += 1; },
      focus_handle() { return { focus: () => { this.focused += 1; } }; },
    });

    const sideCopy = {
      role: "side",
      checking: false,
      own: {},
      get editor() { return editorSnap; },
      call: async () => ({ ok: true }),
      command: () => {},
      queue: () => {},
      snippets: async () => ({ ok: true }),
      model: (action) => { modelActions.push(action); return Promise.resolve({ ok: true }); },
    };

    // 1. Model button enabled on local space, opens "model" overlay anchored to click bounds.
    const sideTree = side.render(sideCopy);
    const chip = findById(sideTree, "editor-model-chip");
    assert.ok(chip);
    assert.ok(collectStrings(chip).includes("sonnet5.6 · medium ▾"));
    assert.equal(typeof chip.handlers.get("on_click"), "function");
    chip.handlers.get("on_click")({ bounds: { x: 400, y: 120, width: 140, height: 24 } }, makeCx());
    assert.equal(state.openedOverlays.length, 1);
    assert.equal(state.openedOverlays[0].props.role, "model");
    assert.equal(state.openedOverlays[0].props.spaceKey, "sp1-11111111");
    assert.deepEqual(state.openedOverlays[0].at, { x: 400, y: 150 });

    // Re-clicking closes active overlay instead of opening a second one.
    chip.handlers.get("on_click")({ bounds: { x: 400, y: 120, width: 140, height: 24 } }, makeCx());
    assert.equal(state.openedOverlays.length, 1);
    assert.deepEqual(state.closedOverlays, ["ov-model-1"]);

    // 2. Remote space disables model button with tooltip and no click handler.
    const remoteSnap = { ...editorSnap, space: "remote/sp2", key: null };
    const remoteCopy = { ...sideCopy, get editor() { return remoteSnap; } };
    const remoteChip = findById(side.render(remoteCopy), "editor-model-chip");
    assert.equal(remoteChip.tip, "Available on local spaces only");
    assert.equal(remoteChip.handlers.has("on_click"), false);

    // 3. Overlay init triggers lazy refresh, skipped during copy.checking.
    const checkCopy = { ...sideCopy, role: "model", checking: true, own: {} };
    modelView.init(checkCopy, makeCx());
    assert.equal(modelActions.length, 0);

    state.props = { overlay: "ov-model-1", spaceKey: "sp1-11111111" };
    const overlayCopy = { ...sideCopy, role: "model", checking: false, own: {} };
    const overlayCx = makeCx();
    modelView.init(overlayCopy, overlayCx);
    assert.equal(overlayCx.focused, 1);
    assert.deepEqual(modelActions, [{ type: "refresh" }]);

    // 4. Overlay renders groups, dimmed problem row, leftOut row, and "agy can run commands" note.
    const tree = modelView.render(overlayCopy);
    assert.ok(findById(tree, "editor-model-family-claude"));
    assert.ok(findById(tree, "editor-model-family-codex"));
    assert.ok(findById(tree, "editor-model-family-antigravity"));

    const opusRow = findById(tree, "editor-model-row-claude-opus5.6");
    assert.ok(opusRow);
    assert.equal(opusRow.cursor, "not-allowed");
    assert.equal(opusRow.handlers.has("on_click"), false);
    assert.ok(collectStrings(opusRow).includes("Account 1 rate limited"));

    const agyNote = findById(tree, "editor-model-note-agy-neon");
    assert.ok(agyNote);
    assert.ok(collectStrings(agyNote).includes(AGY_WARNING_NOTE));

    const leftOutRow = findById(tree, "editor-model-leftout-pi-blocked-pi");
    assert.ok(leftOutRow);
    assert.equal(leftOutRow.cursor, "not-allowed");
    assert.ok(collectStrings(leftOutRow).includes("Disabled by machine policy"));

    // Clicking a thinking level pill selects that harness/model/thinking and closes the overlay only on ok.
    const piHighPill = findById(tree, "editor-model-level-pi-astra-high");
    assert.ok(piHighPill);
    await piHighPill.handlers.get("on_click")({}, makeCx());
    assert.deepEqual(modelActions.at(-1), {
      type: "select",
      spaceKey: "sp1-11111111",
      harness: "pi",
      model: "astra",
      thinking: "high",
    });
    assert.equal(state.closedOverlays.at(-1), "ov-model-1");

    // 4b. While refreshing with a retained table, selection controls are disabled and status shows refreshing.
    editorSnap.model.machineModels = { ...parsedModels, loading: true };
    const refreshingTree = modelView.render(overlayCopy);
    const refreshBanner = findById(refreshingTree, "editor-model-status");
    assert.ok(refreshBanner);
    assert.ok(collectStrings(refreshBanner).some((s) => /refreshing/i.test(s)));
    const refreshBtn = findById(refreshingTree, "editor-model-refresh");
    assert.ok(refreshBtn);
    assert.equal(refreshBtn.handlers.has("on_click"), false);
    assert.ok(collectStrings(refreshBtn).includes("Refreshing…"));
    assert.equal(findById(refreshingTree, "editor-model-row-claude-sonnet5.6").handlers.has("on_click"), false);
    assert.equal(findById(refreshingTree, "editor-model-level-pi-astra-high").handlers.has("on_click"), false);

    // 4c. Rejected selection keeps overlay open and displays the rejection error cleanly.
    editorSnap.model.machineModels = parsedModels;
    const rejectCopy = {
      ...overlayCopy,
      own: { ...overlayCopy.own, closed: false, selecting: false, selectError: null },
      model: (action) => {
        modelActions.push(action);
        return Promise.resolve({ ok: false, error: "Model is no longer available" });
      },
    };
    const rejectTree = modelView.render(rejectCopy);
    const closedBeforeReject = state.closedOverlays.length;
    const rejectCx = makeCx();
    await findById(rejectTree, "editor-model-level-pi-astra-high").handlers.get("on_click")({}, rejectCx);
    assert.equal(state.closedOverlays.length, closedBeforeReject);
    const afterRejectTree = modelView.render(rejectCopy);
    const errBanner = findById(afterRejectTree, "editor-model-select-error");
    assert.ok(errBanner);
    assert.ok(collectStrings(errBanner).includes("Model is no longer available"));
    findById(afterRejectTree, "editor-model-select-error-dismiss").handlers.get("on_click")({}, rejectCx);
    assert.equal(findById(modelView.render(rejectCopy), "editor-model-select-error"), null);

    // 4d. Pending selection disables Refresh (and blocks stale onRefresh triggers) until settled.
    let resolvePendingSelect = null;
    const pendingActions = [];
    const pendingCopy = {
      ...overlayCopy,
      own: { ...overlayCopy.own, closed: false, selecting: false, selectError: null },
      model: (action) => {
        pendingActions.push(action);
        if (action.type === "select") {
          return new Promise((resolve) => { resolvePendingSelect = resolve; });
        }
        return Promise.resolve({ ok: true });
      },
    };
    const beforePendingTree = modelView.render(pendingCopy);
    const staleRefreshHandler = findById(beforePendingTree, "editor-model-refresh").handlers.get("on_click");
    assert.equal(typeof staleRefreshHandler, "function");
    const pendingCx = makeCx();
    const pendingPromise = findById(beforePendingTree, "editor-model-level-pi-astra-high").handlers.get("on_click")({}, pendingCx);
    assert.equal(pendingCopy.own.selecting, true);

    const duringSelectTree = modelView.render(pendingCopy);
    const disabledRefreshBtn = findById(duringSelectTree, "editor-model-refresh");
    assert.ok(disabledRefreshBtn);
    assert.equal(disabledRefreshBtn.handlers.has("on_click"), false);
    assert.equal(disabledRefreshBtn.cursor, "default");
    assert.equal(disabledRefreshBtn.opacity, 0.6);
    assert.equal(findById(duringSelectTree, "editor-model-row-claude-sonnet5.6").handlers.has("on_click"), false);
    assert.equal(findById(duringSelectTree, "editor-model-level-pi-astra-high").handlers.has("on_click"), false);

    // Invoking a stale onRefresh handler while selecting is also ignored.
    staleRefreshHandler({}, pendingCx);
    assert.equal(pendingActions.filter((a) => a.type === "refresh").length, 0);

    // After selection settles without closing (error), Refresh re-enables and dispatches again.
    resolvePendingSelect({ ok: false, error: "Temporary conflict" });
    await pendingPromise;
    assert.equal(pendingCopy.own.selecting, false);
    const afterSettleTree = modelView.render(pendingCopy);
    const reenabledRefreshBtn = findById(afterSettleTree, "editor-model-refresh");
    assert.ok(reenabledRefreshBtn);
    assert.equal(typeof reenabledRefreshBtn.handlers.get("on_click"), "function");
    assert.equal(reenabledRefreshBtn.cursor, "pointer");
    assert.equal(reenabledRefreshBtn.opacity, 1);
    reenabledRefreshBtn.handlers.get("on_click")({}, pendingCx);
    assert.deepEqual(pendingActions.at(-1), { type: "refresh", force: true });

    // Escape dismisses overlay.
    const escCx = makeCx();
    const closedBeforeEsc = state.closedOverlays.length;
    tree.__node.handlers.get("on_key_down")({ key: "escape" }, escCx);
    assert.equal(escCx.stopped, 1);
    assert.equal(state.closedOverlays.length, closedBeforeEsc + 1);

    // 5. Missing helper shows reason banner while button keeps default choice.
    editorSnap.model.machineModels = {
      ok: false,
      status: "missing",
      known: false,
      loading: false,
      models: [],
      thinking: [],
      error: "Helper herdr-role-set not found on PATH",
      table: { status: "error", error: "Helper herdr-role-set not found on PATH", active: {}, rows: [], leftOut: [], labels: {} },
    };
    const missingTree = modelView.render(overlayCopy);
    const statusBanner = findById(missingTree, "editor-model-status");
    assert.ok(statusBanner);
    assert.ok(collectStrings(statusBanner).some((s) => s.includes("herdr-role-set not found")));
    assert.ok(collectStrings(findById(side.render(sideCopy), "editor-model-chip")).includes("sonnet5.6 · medium ▾"));

    // 6. Pill look renders cleanly too.
    state.themeName = "claude-dark";
    editorSnap.model.machineModels = parsedModels;
    const pillTree = modelView.render(overlayCopy);
    assert.ok(findById(pillTree, "editor-model-overlay"));
    assert.ok(findById(pillTree, "editor-model-note-agy-neon"));

    modelView.close(overlayCopy);
  } finally {
    hooks.deregister();
    delete globalThis.__modelViewTest;
  }
});

test("sync controller deduplicates --models single-flight, skips remote spaces, and persists per-space choices across restart", async (t) => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "mv-sync-"));
  const appHomeDir = join(base, "app-home");
  const homeDir = join(base, "home");
  mkdirSync(appHomeDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const prevLocalStorage = globalThis.localStorage;
  const storageMap = new Map();
  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
  };

  let activeSpace = "sp1";
  let helperCalls = 0;
  let resolveHelper = null;
  let helperMode = "ok";
  const sharedMap = new Map([
    ["layout", "test-layout"],
    ["editor.features", { enabled: true, column: true, side: true, pickr: true, queue: true, tree: true, chrome: true }],
  ]);

  const envState = {
    makeElement,
    appHome: () => appHomeDir,
    home: () => homeDir,
    spaces: () => [
      { id: "sp1", name: "Alpha", folder: join(base, "a"), active: activeSpace === "sp1" },
      { id: "sp2", name: "Beta", folder: join(base, "b"), active: activeSpace === "sp2" },
      { id: "remote/sp3", name: "Remote", folder: "/srv/r", active: activeSpace === "remote/sp3" },
    ],
    shared: (k) => (sharedMap.has(k) ? sharedMap.get(k) : null),
    setShared: (k, v) => { sharedMap.set(k, v); },
    exec: async (cmd, args) => {
      if (cmd === DEFAULT_HELPER || cmd === FALLBACK_HELPER) {
        helperCalls += 1;
        if (helperMode === "missing") {
          throw new Error(`cannot run ${cmd}: No such file or directory (os error 2)`);
        }
        if (helperMode === "deferred") {
          return await new Promise((resolve) => { resolveHelper = resolve; });
        }
        return { code: 0, stdout: sampleTableStdout(), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  globalThis.__modelSyncTest = envState;

  const stubs = {
    "gpui-kit": `
      export const div = () => globalThis.__modelSyncTest.makeElement("div");
      export const svg = () => globalThis.__modelSyncTest.makeElement("svg");
    `,
    "gpui-base": `
      export const h_flex = () => globalThis.__modelSyncTest.makeElement("h_flex");
      export const v_flex = () => globalThis.__modelSyncTest.makeElement("v_flex");
    `,
    herdr: `
      const s = () => globalThis.__modelSyncTest;
      export const appHome = () => s().appHome();
      export const exec = (cmd, args, opts) => s().exec(cmd, args, opts);
      export const focused = () => null;
      export const hc = async () => ({ code: 0, stdout: "", stderr: "" });
      export const home = () => s().home();
      export const layout = () => ({ id: "root", children: [] });
      export const machines = () => [{ name: null, layout: "ready" }];
      export const nextCommand = () => new Promise(() => {});
      export const notify = () => null;
      export const panes = () => [];
      export const readTextFile = async () => null;
      export const run = () => null;
      export const runResult = async () => ({ ok: true });
      export const setShared = (k, v) => s().setShared(k, v);
      export const settings = () => ({});
      export const shared = (k) => s().shared(k);
      export const spaces = () => s().spaces();
      export const terminals = () => [];
      export const watchFolder = () => { const p = new Promise(() => {}); p.cancel = () => {}; return p; };
      export const writeTextFile = async () => null;
    `,
  };

  const tag = `ms-test=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-ms:${specifier}?${tag}`, shortCircuit: true };
      const res = next(specifier, context);
      if (res?.url?.startsWith("file:") && res.url.includes("/mods-local/") && !res.url.includes(tag)) {
        const sep = res.url.includes("?") ? "&" : "?";
        return { ...res, url: `${res.url}${sep}${tag}` };
      }
      return res;
    },
    load(url, context, next) {
      if (url.startsWith("stub-ms:")) {
        const key = url.slice("stub-ms:".length).split("?")[0];
        return { format: "module", source: stubs[key], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  t.after(() => {
    hooks.deregister();
    delete globalThis.__modelSyncTest;
    globalThis.localStorage = prevLocalStorage;
    rmSync(base, { recursive: true, force: true });
  });

  const sync = await import(`${new URL("../sync.js", import.meta.url).href}?${tag}`);
  const store = await import(`${new URL("../store.js", import.meta.url).href}?${tag}`);

  const startSyncCopy = () => {
    const copy = { role: "sync", checking: false, own: {} };
    const cx = {
      notify() { sync.render(copy, cx); },
      spawn(fn) { Promise.resolve().then(() => fn(cx)).catch(() => {}); },
      sleep: () => new Promise((r) => setTimeout(r, 5)),
      timer: {
        after(_ms, fn) {
          const timer = setTimeout(fn, 0);
          return { cancel: () => clearTimeout(timer) };
        },
        every() { return { cancel() {} }; },
      },
    };
    sync.init(copy, cx);
    sync.render(copy, cx);
    return { copy, cx };
  };

  const run1 = startSyncCopy();
  await until(
    () => Boolean(run1.copy.own.controller?.syncCx) && store.current().space === "sp1",
    { label: "run1 controller ready" },
  );

  // No helper call at startup before opening the picker.
  assert.equal(helperCalls, 0);

  // Selection before table loads is refused without writing editor.model.
  const key1 = computeSpaceKey(appHomeDir, "sp1");
  const key2 = computeSpaceKey(appHomeDir, "sp2");
  const preLoadSel = await store.controller().model({
    type: "select",
    spaceKey: key1,
    harness: "pi",
    model: "astra",
    thinking: "high",
  });
  assert.equal(preLoadSel.ok, false);
  assert.equal(sharedMap.has(MODEL_KEY), false);

  // Single-flight dedup: 3 concurrent refresh calls spawn only 1 helper process.
  helperMode = "deferred";
  const p1 = store.controller().model({ type: "refresh" });
  const p2 = store.controller().model({ type: "refresh" });
  const p3 = store.controller().model({ type: "refresh" });
  assert.equal(helperCalls, 1);
  assert.equal(store.current().model.machineModels.loading, true);
  resolveHelper({ code: 0, stdout: sampleTableStdout(), stderr: "" });
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(store.current().model.machineModels.table.status, "ok");

  // Cached refresh without force does not re-run helper.
  await store.controller().model({ type: "refresh" });
  assert.equal(helperCalls, 1);

  // Two spaces keep two independent choices in editor.model.
  const sel1 = await store.controller().model({
    type: "select",
    spaceKey: key1,
    harness: "pi",
    model: "astra",
    thinking: "high",
  });
  assert.equal(sel1.ok, true);
  assert.deepEqual(store.current().model.choice, { harness: "pi", model: "astra", thinking: "high" });

  // Refresh-in-flight selection is refused and does not overwrite editor.model;
  // after Refresh removes a row, selecting the obsolete row is also refused.
  helperMode = "deferred";
  const refreshFlight = store.controller().model({ type: "refresh", force: true });
  assert.equal(helperCalls, 2);
  assert.equal(store.current().model.machineModels.loading, true);
  const duringRefreshSel = await store.controller().model({
    type: "select",
    spaceKey: key1,
    harness: "claude",
    model: "sonnet5.6",
    thinking: "low",
  });
  assert.equal(duringRefreshSel.ok, false);
  assert.match(duringRefreshSel.error, /refreshing/i);
  assert.deepEqual(sharedMap.get(MODEL_KEY)[key1], { harness: "pi", model: "astra", thinking: "high" });

  // Resolve Refresh removing pi/astra.
  const prunedRows = JSON.parse(sampleTableStdout()).table.rows.filter((r) => r.name !== "astra");
  resolveHelper({
    code: 0,
    stdout: sampleTableStdout({
      rows: prunedRows,
      leftOut: [{ name: "astra", harness: "pi", cause: "Removed on refresh" }],
    }),
    stderr: "",
  });
  const refreshDone = await refreshFlight;
  assert.equal(refreshDone.ok, true);
  assert.equal(store.current().model.machineModels.loading, false);

  const staleSel = await store.controller().model({
    type: "select",
    spaceKey: key1,
    harness: "pi",
    model: "astra",
    thinking: "medium",
  });
  assert.equal(staleSel.ok, false);
  assert.match(staleSel.error, /Removed on refresh/);
  assert.deepEqual(sharedMap.get(MODEL_KEY)[key1], { harness: "pi", model: "astra", thinking: "high" });

  // Restore full table for remaining checks.
  helperMode = "ok";
  const restoreRes = await store.controller().model({ type: "refresh", force: true });
  assert.equal(restoreRes.ok, true);
  assert.equal(helperCalls, 3);

  activeSpace = "sp2";
  sync.render(run1.copy, run1.cx);
  assert.deepEqual(store.current().model.choice, { harness: "claude", model: "sonnet5.6", thinking: "medium" });

  const sel2 = await store.controller().model({
    type: "select",
    spaceKey: key2,
    harness: "agy",
    model: "neon",
    thinking: "xhigh",
  });
  assert.equal(sel2.ok, true);
  assert.deepEqual(store.current().model.choice, { harness: "agy", model: "neon", thinking: "xhigh" });

  // Remote space never invokes helper and rejects selection.
  activeSpace = "remote/sp3";
  sync.render(run1.copy, run1.cx);
  const remoteRefresh = await store.controller().model({ type: "refresh", force: true });
  assert.equal(remoteRefresh.ok, false);
  assert.equal(helperCalls, 3);
  const remoteSelect = await store.controller().model({
    type: "select",
    harness: "claude",
    model: "sonnet5.6",
    thinking: "low",
  });
  assert.equal(remoteSelect.ok, false);

  // Simulated restart: stop run1, start run2 reading the same shared map -> both spaces kept.
  await sync.close(run1.copy);
  assert.deepEqual(sharedMap.get(MODEL_KEY), {
    [key1]: { harness: "pi", model: "astra", thinking: "high" },
    [key2]: { harness: "agy", model: "neon", thinking: "xhigh" },
  });

  activeSpace = "sp1";
  const run2 = startSyncCopy();
  await until(
    () => Boolean(run2.copy.own.controller?.syncCx) && store.current().space === "sp1",
    { label: "run2 controller ready" },
  );
  assert.deepEqual(store.current().model.choice, { harness: "pi", model: "astra", thinking: "high" });

  activeSpace = "sp2";
  sync.render(run2.copy, run2.cx);
  assert.deepEqual(store.current().model.choice, { harness: "agy", model: "neon", thinking: "xhigh" });

  // Missing helper keeps saved choice and surfaces missing status cleanly.
  helperMode = "missing";
  const missRes = await store.controller().model({ type: "refresh", force: true });
  assert.equal(missRes.ok, false);
  assert.equal(store.current().model.machineModels.status, "missing");
  assert.deepEqual(store.current().model.choice, { harness: "agy", model: "neon", thinking: "xhigh" });

  await sync.close(run2.copy);
});

test("sync controller shares in-flight --models across controller close and replacement without duplicate calls", async (t) => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "mv-sync-swap-"));
  const appHomeDir = join(base, "app-home");
  const homeDir = join(base, "home");
  mkdirSync(appHomeDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const prevLocalStorage = globalThis.localStorage;
  const storageMap = new Map();
  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
  };

  let helperCalls = 0;
  let resolveHelper = null;
  const sharedMap = new Map([
    ["layout", "test-layout"],
    ["editor.features", { enabled: true, column: true, side: true, pickr: true, queue: true, tree: true, chrome: true }],
  ]);

  const envState = {
    makeElement,
    appHome: () => appHomeDir,
    home: () => homeDir,
    spaces: () => [
      { id: "sp1", name: "Alpha", folder: join(base, "a"), active: true },
    ],
    shared: (k) => (sharedMap.has(k) ? sharedMap.get(k) : null),
    setShared: (k, v) => { sharedMap.set(k, v); },
    exec: async (cmd) => {
      if (cmd === DEFAULT_HELPER || cmd === FALLBACK_HELPER) {
        helperCalls += 1;
        return await new Promise((resolve) => { resolveHelper = resolve; });
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  globalThis.__modelSyncSwapTest = envState;

  const stubs = {
    "gpui-kit": `
      export const div = () => globalThis.__modelSyncSwapTest.makeElement("div");
      export const svg = () => globalThis.__modelSyncSwapTest.makeElement("svg");
    `,
    "gpui-base": `
      export const h_flex = () => globalThis.__modelSyncSwapTest.makeElement("h_flex");
      export const v_flex = () => globalThis.__modelSyncSwapTest.makeElement("v_flex");
    `,
    herdr: `
      const s = () => globalThis.__modelSyncSwapTest;
      export const appHome = () => s().appHome();
      export const exec = (cmd, args, opts) => s().exec(cmd, args, opts);
      export const focused = () => null;
      export const hc = async () => ({ code: 0, stdout: "", stderr: "" });
      export const home = () => s().home();
      export const layout = () => ({ id: "root", children: [] });
      export const machines = () => [{ name: null, layout: "ready" }];
      export const nextCommand = () => new Promise(() => {});
      export const notify = () => null;
      export const panes = () => [];
      export const readTextFile = async () => null;
      export const run = () => null;
      export const runResult = async () => ({ ok: true });
      export const setShared = (k, v) => s().setShared(k, v);
      export const settings = () => ({});
      export const shared = (k) => s().shared(k);
      export const spaces = () => s().spaces();
      export const terminals = () => [];
      export const watchFolder = () => { const p = new Promise(() => {}); p.cancel = () => {}; return p; };
      export const writeTextFile = async () => null;
    `,
  };

  const tag = `ms-swap=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-mss:${specifier}?${tag}`, shortCircuit: true };
      const res = next(specifier, context);
      if (res?.url?.startsWith("file:") && res.url.includes("/mods-local/") && !res.url.includes(tag)) {
        const sep = res.url.includes("?") ? "&" : "?";
        return { ...res, url: `${res.url}${sep}${tag}` };
      }
      return res;
    },
    load(url, context, next) {
      if (url.startsWith("stub-mss:")) {
        const key = url.slice("stub-mss:".length).split("?")[0];
        return { format: "module", source: stubs[key], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  t.after(() => {
    hooks.deregister();
    delete globalThis.__modelSyncSwapTest;
    globalThis.localStorage = prevLocalStorage;
    rmSync(base, { recursive: true, force: true });
  });

  const sync = await import(`${new URL("../sync.js", import.meta.url).href}?${tag}`);
  const store = await import(`${new URL("../store.js", import.meta.url).href}?${tag}`);

  const startSyncCopy = () => {
    const copy = { role: "sync", checking: false, own: {} };
    const cx = {
      notify() { sync.render(copy, cx); },
      spawn(fn) { Promise.resolve().then(() => fn(cx)).catch(() => {}); },
      sleep: () => new Promise((r) => setTimeout(r, 5)),
      timer: {
        after(_ms, fn) {
          const timer = setTimeout(fn, 0);
          return { cancel: () => clearTimeout(timer) };
        },
        every() { return { cancel() {} }; },
      },
    };
    sync.init(copy, cx);
    sync.render(copy, cx);
    return { copy, cx };
  };

  // Case 1: Controller 1 starts initial --models load, closes mid-flight, Controller 2 replaces it.
  const c1 = startSyncCopy();
  await until(() => Boolean(c1.copy.own.controller?.syncCx), { label: "c1 ready" });

  const flight1 = store.controller().model({ type: "refresh" });
  assert.equal(helperCalls, 1);
  assert.equal(store.current().model.machineModels.loading, true);

  await sync.close(c1.copy);

  const c2 = startSyncCopy();
  await until(() => Boolean(c2.copy.own.controller?.syncCx), { label: "c2 ready" });
  assert.equal(store.current().model.machineModels.loading, true);

  // Replacement controller joins the existing flight without spawning a duplicate helper call.
  const flight2 = store.controller().model({ type: "refresh" });
  assert.equal(helperCalls, 1);

  resolveHelper({ code: 0, stdout: sampleTableStdout(), stderr: "" });
  const [res1, res2] = await Promise.all([flight1, flight2]);
  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);
  assert.equal(store.current().model.machineModels.loading, false);
  assert.equal(store.current().model.machineModels.table.status, "ok");

  // Case 2: Controller 2 starts forced refresh and closes; flight settles before Controller 3 starts.
  const flight3 = store.controller().model({ type: "refresh", force: true });
  assert.equal(helperCalls, 2);
  await sync.close(c2.copy);
  resolveHelper({ code: 0, stdout: sampleTableStdout(), stderr: "" });
  const res3 = await flight3;
  assert.equal(res3.ok, true);

  const c3 = startSyncCopy();
  await until(() => Boolean(c3.copy.own.controller?.syncCx), { label: "c3 ready" });
  assert.equal(store.current().model.machineModels.loading, false);
  assert.equal(store.current().model.machineModels.table.status, "ok");

  // Cached table is already usable, so non-forced refresh spawns no extra call.
  const cachedRes = await store.controller().model({ type: "refresh" });
  assert.equal(cachedRes.ok, true);
  assert.equal(helperCalls, 2);

  await sync.close(c3.copy);
});
