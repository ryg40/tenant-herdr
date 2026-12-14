// node --test mods-local/spaces-status/
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import {
  ROLES,
  readSpaceRoles,
  writeSpaceRoles,
  setRoleModel,
  setRoleThinking,
  isModelUnavailable,
  thinkingLevelsFor,
  spaceKey,
} from "../../_lib/role-set-runner.js";
import {
  FAVORITES_KEY,
  MAX_FAVORITES,
  readFavorites,
  toggleFavorite,
  applyFavoriteToSpace,
  roleSetKey,
} from "../role-set-favorites.js";

function findById(node, targetId) {
  if (!node || typeof node !== "object") return null;
  if (node.elementId === targetId) return node;
  for (const child of node.kids ?? []) {
    const found = findById(child, targetId);
    if (found) return found;
  }
  return null;
}

function collectByPrefix(node, prefix, out = []) {
  if (!node || typeof node !== "object") return out;
  if (typeof node.elementId === "string" && node.elementId.startsWith(prefix)) {
    out.push(node);
  }
  for (const child of node.kids ?? []) {
    collectByPrefix(child, prefix, out);
  }
  return out;
}

function makeStubElement(kind) {
  const node = { kind, elementId: null, kids: [], handlers: new Map() };
  const proxy = new Proxy(node, {
    get(target, prop) {
      if (prop === "id") return (value) => { target.elementId = value; return proxy; };
      if (prop === "child") return (child) => { target.kids.push(child); return proxy; };
      if (prop === "children") return (list) => { for (const c of list) target.kids.push(c); return proxy; };
      if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
      if (prop === "on_mouse_down" || prop === "on_mouse_up") {
        return (button, fn) => { target.handlers.set(`${prop}:${button}`, fn); return proxy; };
      }
      if (prop === "on_click" || prop === "on_key_down" || prop === "on_size_change" || prop === "on_hover" || prop === "on_mouse_move" || prop === "on_mouse_down_out") {
        return (fn) => { target.handlers.set(prop, fn); return proxy; };
      }
      if (prop in target) return target[prop];
      return () => proxy;
    },
  });
  return proxy;
}

function makeCx() {
  return {
    notify() {},
    stop_propagation() {},
    phase: () => "event",
    spawn() {},
    sleep: async () => {},
    focus_handle: () => ({ focus() {} }),
    timer: {
      after: () => ({ cancel() {} }),
      every: () => ({ cancel() {} }),
    },
  };
}

async function withSpacesView(tag, initial, runTest) {
  const sharedState = {
    "role-set.panel-open": true,
    "role-set.panel-height": null,
    layout: "fixture-hairline",
    ...(initial.shared ?? {}),
  };
  let currentProps = {};
  let currentTheme = initial.theme ?? "obsidian-hairline";
  const overlays = [];
  const closedOverlays = [];
  const execCalls = [];
  const spaceWrites = [];

  const stub = {
    spaces: initial.spaces ?? [
      { id: "sp-active", name: "active-app", active: true, folder: "/tmp/a", machine: null, tabs: [] },
      { id: "sp-other", name: "other-app", active: false, folder: "/tmp/b", machine: null, tabs: [] },
    ],
    shared: (k) => sharedState[k],
    setShared: (k, v) => {
      sharedState[k] = v;
      if (k.startsWith("role-set.space.")) spaceWrites.push({ key: k, value: v });
    },
    props: () => currentProps,
    settings: () => ({ theme: currentTheme, zoom: 1 }),
    openOverlay: (spec) => {
      const id = `ov-${overlays.length + 1}`;
      overlays.push({ id, spec });
      return id;
    },
    closeOverlay: (id) => {
      closedOverlays.push(id);
    },
    exec: async (command, args, options) => {
      execCalls.push({ command, args: [...args], options: { ...options } });
      if (args[0] === "--models") {
        return {
          code: 0,
          stdout: `${JSON.stringify({
            version: 1,
            ok: true,
            providers: {
              copilot: {
                models: initial.copilotModels ?? [],
                thinking: ["low", "medium", "high"],
              },
            },
          })}\n`,
          stderr: "",
        };
      }
      if (args[0] === "--coordinator-tokens") {
        return { code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, spaces: {} })}\n`, stderr: "" };
      }
      if (args.includes("--dry-run")) {
        const payload = JSON.parse(args[1]);
        return {
          code: 0,
          stdout: `${JSON.stringify({
            version: 1,
            ok: true,
            space: payload.space,
            preview: "Start: preview ok",
            handoff: false,
            launch: [],
            skip: [],
          })}\n`,
          stderr: "",
        };
      }
      return { code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, done: 1 })}\n`, stderr: "" };
    },
    makeElement: makeStubElement,
  };

  const globalKey = `__spacesFavoritesStub_${tag}`;
  globalThis[globalKey] = stub;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (["gpui-kit", "gpui-base", "herdr"].includes(specifier)) {
        return { url: `stub-spaces-fav-${tag}:${specifier}`, shortCircuit: true };
      }
      if (
        specifier === "../_lib/role-set-runner.js"
        || specifier === "../_lib/look.js"
        || specifier === "./role-set-panel.js"
        || specifier === "./role-set-favorites.js"
      ) {
        const resolved = nextResolve(specifier, context);
        return { ...resolved, url: `${resolved.url}?fav-${tag}` };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const prefix = `stub-spaces-fav-${tag}:`;
      const sources = {
        [`${prefix}gpui-kit`]: `
          export class View {}
          export const div = () => globalThis.${globalKey}.makeElement("div");
          export const svg = () => globalThis.${globalKey}.makeElement("svg");
        `,
        [`${prefix}gpui-base`]: `
          export const v_flex = () => globalThis.${globalKey}.makeElement("v_flex");
          export const h_flex = () => globalThis.${globalKey}.makeElement("h_flex");
          export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) };
        `,
        [`${prefix}herdr`]: `
          export const spaces = () => globalThis.${globalKey}.spaces;
          export const machines = () => [{ name: null, layout: "ready" }];
          export const panes = () => [];
          export const terminals = () => [];
          export const run = () => null;
          export const openOverlay = (spec) => globalThis.${globalKey}.openOverlay(spec);
          export const closeOverlay = (id) => globalThis.${globalKey}.closeOverlay(id);
          export const exec = (cmd, args, opts) => globalThis.${globalKey}.exec(cmd, args, opts);
          export const hc = async () => ({ code: 1, stdout: "", stderr: "" });
          export const readTextFile = async () => null;
          export const theme = () => ({ chrome: "#111111", surface: "#222222", popover: "#1b1b1b", border: "#333333", foreground: "#ffffff", muted: "#888888", dim: "#666666", raised: "#222222", input: "#444444", hover: "#333333", selected: "#333333", ring: "#888888", solid: "#ffffff", solid_foreground: "#000000", accent: "#5b8def", ansi1: "#ff0000", ansi2: "#00ff00", ansi3: "#fbbe29", ansi4: "#0000ff", ansi5: "#ff00ff", ansi6: "#00ffff", idle: "#888888", done: "#00ff00", blocked: "#ff0000", working: "#ffff00" });
          export const shared = (k) => globalThis.${globalKey}.shared(k);
          export const setShared = (k, v) => globalThis.${globalKey}.setShared(k, v);
          export const watchFolder = () => { const p = new Promise(() => {}); p.cancel = () => {}; return p; };
          export const window = () => ({ active: true });
          export const layout = () => ({ id: "root", children: [{ id: "sidebar", size: { px: 260 }, children: [{ id: "spaces", type: "block", content: { mod: "spaces-status", props: { helper: "/stub/herdr-role-set" } } }] }] });
          export const notify = () => "n1";
          export const props = () => globalThis.${globalKey}.props();
          export const checking = () => false;
          export const settings = () => globalThis.${globalKey}.settings();
        `,
      };
      if (sources[url]) return { format: "module", shortCircuit: true, source: sources[url] };
      return nextLoad(url, context);
    },
  });

  const prevWindow = globalThis.window;
  globalThis.window = { is_window_active: () => true };

  const views = [];
  try {
    const { default: Spaces } = await import(`../main.js?fav-${tag}`);
    const mount = (p = {}) => {
      currentProps = p;
      const view = new Spaces();
      view.init(p, makeCx());
      views.push(view);
      return view;
    };
    const renderView = (view, p = {}) => {
      currentProps = p;
      return view.render(makeCx());
    };
    await runTest({
      mount,
      renderView,
      sharedState,
      shared: stub.shared,
      setShared: stub.setShared,
      setTheme: (name) => { currentTheme = name; },
      overlays,
      closedOverlays,
      execCalls,
      spaceWrites,
    });
  } finally {
    for (const v of views) v?.close?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    delete globalThis[globalKey];
    hooks.deregister();
  }
}

test("selecting a favorite changes only the active space's role set and starts no real helper run", async () => {
  let favoriteCombo = {};
  favoriteCombo = setRoleThinking(setRoleModel(favoriteCombo, "coordinator", "claude/fable"), "coordinator", "medium");
  favoriteCombo = setRoleThinking(setRoleModel(favoriteCombo, "researcher", "claude/sonnet"), "researcher", "medium");
  favoriteCombo = setRoleThinking(setRoleModel(favoriteCombo, "worker", "agy/neon"), "worker", "xhigh");
  favoriteCombo = setRoleThinking(setRoleModel(favoriteCombo, "reviewer", "agy/neon"), "reviewer", "low");

  let activeBeforeSelect = {};
  activeBeforeSelect = setRoleThinking(setRoleModel(activeBeforeSelect, "worker", "codex/astra"), "worker", "high");

  let otherSpaceRoles = {};
  otherSpaceRoles = setRoleThinking(setRoleModel(otherSpaceRoles, "coordinator", "claude/opus"), "coordinator", "max");
  otherSpaceRoles = setRoleModel(otherSpaceRoles, "reviewer", "codex/luna");

  await withSpacesView("select", {}, async ({ mount, renderView, shared, setShared, overlays, closedOverlays, execCalls }) => {
    const panelView = mount({});
    writeSpaceRoles(setShared, "sp-other", otherSpaceRoles);

    // An all-Any active space cannot be starred: clicking the star writes no favorite.
    writeSpaceRoles(setShared, "sp-active", {});
    const anyRoot = renderView(panelView, {});
    const quietStar = findById(anyRoot, "role-favorites-star");
    assert.ok(quietStar);
    quietStar.handlers.get("on_click")?.({}, makeCx());
    assert.deepEqual(readFavorites(shared), []);

    // Set favoriteCombo on active space and save it via the star button.
    writeSpaceRoles(setShared, "sp-active", favoriteCombo);
    const saveRoot = renderView(panelView, {});
    const saveStar = findById(saveRoot, "role-favorites-star");
    saveStar.handlers.get("on_click")({}, makeCx());
    assert.equal(readFavorites(shared).length, 1);

    // Switch active space to a different combo, then open the favorites dropdown overlay.
    writeSpaceRoles(setShared, "sp-active", activeBeforeSelect);
    const panelRoot = renderView(panelView, {});
    const trigger = findById(panelRoot, "role-favorites-trigger");
    assert.ok(trigger);
    trigger.handlers.get("on_mouse_down:left")(
      { bounds: { x: 18, y: 240, width: 224, height: 22 } },
      makeCx(),
    );
    const opened = overlays[0];
    const popProps = { ...opened.spec.props, overlay: opened.id };
    const popView = mount(popProps);
    const popRoot = renderView(popView, popProps);

    // Selecting the favorite applies it to sp-active only and closes the dropdown.
    const item = findById(popRoot, "role-favorite-item-0");
    assert.ok(item);
    item.handlers.get("on_click")({}, makeCx());
    assert.deepEqual(readSpaceRoles(shared, "sp-active"), favoriteCombo);
    assert.deepEqual(readSpaceRoles(shared, "sp-other"), otherSpaceRoles);

    // Re-rendering the panel triggers dry-run preview only — never a real Start run.
    renderView(panelView, {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    const realRuns = execCalls.filter(
      (c) => c.args.includes("--set") && !c.args.includes("--dry-run"),
    );
    assert.deepEqual(realRuns, []);
    assert.ok(execCalls.some((c) => c.args.includes("--set") && c.args.includes("--dry-run")));

    // Removing a favorite from the dropdown leaves both spaces' sets untouched and starts no real run.
    const popRoot2 = renderView(popView, popProps);
    const removeBtn = findById(popRoot2, "role-favorite-remove-0");
    assert.ok(removeBtn);
    removeBtn.handlers.get("on_click")({}, makeCx());
    assert.deepEqual(readFavorites(shared), []);
    assert.deepEqual(readSpaceRoles(shared, "sp-active"), favoriteCombo);
    assert.deepEqual(readSpaceRoles(shared, "sp-other"), otherSpaceRoles);
    assert.deepEqual(
      execCalls.filter((c) => c.args.includes("--set") && !c.args.includes("--dry-run")),
      [],
    );
  });
});

test("a damaged or oversized favorites value does not break the panel and never writes a damaged entry as a space's set", async () => {
  const validA = { roles: { coordinator: { model: "claude/fable", thinking: "medium" }, worker: { model: "agy/neon", thinking: "xhigh" } } };
  const validCopilotUnavailable = { roles: { worker: { model: "copilot/removed-model", thinking: "high" } } };
  const protoPoison = JSON.parse('{"roles":{"__proto__":{"model":"agy/neon"},"worker":{"model":"agy/neon"}}}');

  const damagedEntries = [
    null,
    "not-an-object",
    42,
    [],
    {},
    { roles: null },
    { roles: [] },
    { roles: {} },
    { roles: { coordinator: { model: "Any" } } },
    { roles: { coordinator: { model: "Any", thinking: "high" } } },
    { roles: { unknownRole: { model: "claude/opus" }, worker: { model: "agy/neon" } } },
    { roles: { researcher: { model: "agy/neon" } } }, // agy/neon is not valid for researcher
    { roles: { coordinator: { model: "claude/opus", thinking: "minimal" } } }, // minimal is not valid for claude
    { roles: { worker: { model: "evil/cmd;rm" } } },
    { roles: { worker: { model: "agy/neon", thinking: "turbo" } } },
    { roles: { worker: { model: "agy/opus", thinking: "xhigh" } } },
    { roles: { researcher: { model: "agy/sonnet", thinking: "max" } } },
    { roles: { worker: { model: "agy/neon", extra: "bad" } } },
    { roles: { worker: { model: "agy/neon" } }, extraTop: 1 },
    { roles: { worker: { model: "copilot/bad model!" } } },
    { roles: { worker: { model: `copilot/${"a".repeat(80)}` } } },
    protoPoison,
  ];

  // Build an oversized list with >MAX_FAVORITES valid distinct entries interleaved with damaged ones.
  // The valid entries come from the role catalog, so a change of the catalog keeps the list valid.
  const allValidDistinct = [];
  for (const coord of ROLES.find((r) => r.id === "coordinator").models.filter((m) => m !== "Any")) {
    for (const lvl of thinkingLevelsFor(coord).filter((l) => l !== "Any")) {
      allValidDistinct.push({ roles: { coordinator: { model: coord, thinking: lvl } } });
    }
  }
  // The cap check below means something only when the valid favorites exceed the cap.
  assert.ok(allValidDistinct.length > MAX_FAVORITES, `${allValidDistinct.length} valid favorites do not exceed the cap ${MAX_FAVORITES}`);
  const oversizedFavorites = [
    ...damagedEntries,
    ...allValidDistinct,
    ...Array.from({ length: 400 }, () => ({ roles: { worker: { model: "bad/entry" } } })),
  ];

  const badSharedValues = [
    null,
    "corrupt-string",
    999,
    [],
    { version: 2, favorites: [validA] },
    { version: 1, favorites: "not-an-array" },
    { version: 1, favorites: [...damagedEntries, validA, validCopilotUnavailable] },
    { version: 1, favorites: oversizedFavorites },
  ];

  await withSpacesView("damaged", { copilotModels: ["copilot/live-model"] }, async ({ mount, renderView, sharedState, shared, setShared, setTheme, spaceWrites }) => {
    const panelView = mount({});
    const popProps = { roleFavoritesPopover: true, spaceId: "sp-active", overlay: "ov-test" };
    const popView = mount(popProps);

    // Let --models finish so machineModels knows only copilot/live-model is offered.
    renderView(panelView, {});
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Direct application of any damaged entry must refuse and write nothing.
    const writesBeforeDirect = spaceWrites.length;
    for (const bad of damagedEntries) {
      assert.equal(applyFavoriteToSpace(setShared, "sp-active", bad), false);
    }
    assert.equal(spaceWrites.length, writesBeforeDirect);

    // Every damaged/oversized value renders cleanly in both looks and never writes a damaged set.
    for (const badValue of badSharedValues) {
      sharedState[FAVORITES_KEY] = badValue;
      for (const themeName of ["obsidian-hairline", "tokyo-pill"]) {
        setTheme(themeName);
        assert.doesNotThrow(() => renderView(panelView, {}));
        const popRoot = renderView(popView, popProps);
        assert.ok(popRoot);

        const loaded = readFavorites(shared);
        assert.ok(loaded.length <= MAX_FAVORITES);

        const items = collectByPrefix(popRoot, "role-favorite-item-");
        for (const item of items) {
          item.handlers.get("on_click")({}, makeCx());
          const written = readSpaceRoles(shared, "sp-active");
          assert.ok(roleSetKey(written).length > 0);
          for (const [roleId, entry] of Object.entries(written)) {
            const role = ROLES.find((r) => r.id === roleId);
            assert.ok(role);
            assert.ok(role.models.includes(entry.model) || entry.model.startsWith("copilot/"));
          }
        }
      }
    }

    // A saved unavailable copilot/<id> favorite stays visible, selectable, and marked unavailable under existing rules.
    sharedState[FAVORITES_KEY] = { version: 1, favorites: [validCopilotUnavailable] };
    const popRoot = renderView(popView, popProps);
    const copilotItem = findById(popRoot, "role-favorite-item-0");
    assert.ok(copilotItem);
    copilotItem.handlers.get("on_click")({}, makeCx());
    const machineModels = panelView.roleSet.modelsForMachine(null);
    const applied = readSpaceRoles(shared, "sp-active", machineModels);
    assert.deepEqual(applied, { worker: { model: "copilot/removed-model", thinking: "high" } });
    assert.equal(isModelUnavailable(applied.worker.model, machineModels), true);
  });
});

// Saved user data holds both Neon labels: google/neon (Pi) and agy/neon (the agy harness).
// A read must keep each label, its thinking level and every reviewer slot.
test("saved space sets and favorites with google/neon and agy/neon keep each label, thinking level and reviewer slot on read", () => {
  const bothNeon = {
    coordinator: { model: "google/neon", thinking: "xhigh" },
    worker: { model: "agy/neon", thinking: "max" },
    reviewer: { model: "google/neon", thinking: "high" },
    reviewer2: { model: "agy/neon", thinking: "max" },
  };
  const googleOnly = { worker: { model: "google/neon", thinking: "low" } };
  const store = new Map([
    [spaceKey("s-neon"), { version: 1, roles: structuredClone(bothNeon) }],
    [FAVORITES_KEY, { version: 1, favorites: [{ roles: structuredClone(bothNeon) }, { roles: structuredClone(googleOnly) }] }],
  ]);
  const shared = (key) => store.get(key);

  assert.deepEqual(readSpaceRoles(shared, "s-neon"), bothNeon);

  const favorites = readFavorites(shared);
  assert.equal(favorites.length, 2);
  assert.deepEqual(favorites[0].roles, bothNeon);
  assert.deepEqual(favorites[1].roles, googleOnly);

  // The role lists offer google/neon directly before agy/neon wherever they offer both.
  for (const role of ROLES) {
    const g = role.models.indexOf("google/neon");
    const a = role.models.indexOf("agy/neon");
    if (g === -1 && a === -1) continue;
    assert.ok(g !== -1 && a === g + 1, `${role.id}: google/neon must come directly before agy/neon`);
  }
});

test("a saved favorite with codex/astra minimal migrates the worker to Any and survives starring another set", () => {
  const legacyAstra = {
    coordinator: { model: "codex/astra", thinking: "high" },
    worker: { model: "codex/astra", thinking: "minimal" },
  };
  const migratedAstra = {
    coordinator: { model: "codex/astra", thinking: "high" },
    worker: { model: "codex/astra" },
  };
  const otherSet = {
    worker: { model: "codex/astra", thinking: "low" },
  };
  const store = new Map([
    [FAVORITES_KEY, { version: 1, favorites: [{ roles: structuredClone(legacyAstra) }] }],
  ]);
  const shared = (key) => store.get(key);
  const setShared = (key, value) => store.set(key, value);

  const firstRead = readFavorites(shared);
  assert.deepEqual(firstRead.map((f) => f.roles), [migratedAstra]);

  toggleFavorite(shared, setShared, otherSet);

  const secondRead = readFavorites(shared);
  assert.deepEqual(secondRead.map((f) => f.roles), [otherSet, migratedAstra]);
});

test("a JSON-parsed favorite with codex/astra minimal and an unknown __proto__ role is rejected whole", () => {
  const damaged = JSON.parse(
    '{"roles":{"worker":{"model":"codex/astra","thinking":"minimal"},"__proto__":null}}',
  );
  const store = new Map([[FAVORITES_KEY, { version: 1, favorites: [damaged] }]]);
  assert.deepEqual(readFavorites((key) => store.get(key)), []);
});
