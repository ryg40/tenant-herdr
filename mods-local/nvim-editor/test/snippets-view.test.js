// node --test mods-local/nvim-editor/test/snippets-view.test.js
// Tests the split side view section order, folded queue default, TextareaState debounce/blur/release,
// delete confirmation popup (Keep vs Delete even for empty snippets), resize drag clamping, and COPY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

function makeElement(kind = "div", idArg = null) {
  const node = {
    kind,
    id: idArg,
    checked: null,
    disabled: false,
    height: null,
    handlers: new Map(),
    kids: [],
  };
  const el = new Proxy(node, {
    get(target, prop) {
      if (prop === "__node") return target;
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "id") return (id) => { target.id = id; return el; };
      if (prop === "checked") return (v) => { target.checked = v; return el; };
      if (prop === "disabled") return (v) => { target.disabled = Boolean(v); return el; };
      if (prop === "h") return (v) => { target.height = v; return el; };
      if (prop === "on_click") return (fn) => { target.handlers.set("on_click", fn); return el; };
      if (prop === "on_change") return (fn) => { target.handlers.set("on_change", fn); return el; };
      if (prop === "on_key_down") return (fn) => { target.handlers.set("on_key_down", fn); return el; };
      if (prop === "on_mouse_down") return (btn, fn) => { target.handlers.set(`on_mouse_down:${btn}`, fn); return el; };
      if (prop === "on_window_mouse_move") return (fn) => { target.handlers.set("on_window_mouse_move", fn); return el; };
      if (prop === "on_window_mouse_up") return (btn, fn) => { target.handlers.set(`on_window_mouse_up:${btn}`, fn); return el; };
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

function collectIds(el, out = []) {
  if (!el || typeof el !== "object") return out;
  const n = el.__node ?? el;
  if (n.id) out.push(n.id);
  for (const kid of n.kids ?? []) collectIds(kid, out);
  return out;
}

function findByKind(el, kind) {
  if (!el || typeof el !== "object") return null;
  const n = el.__node ?? el;
  if (n.kind === kind) return n;
  for (const kid of n.kids ?? []) {
    const found = findByKind(kid, kind);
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

test("side view composes Marks, Chat, Snippets, Queue (folded), manages TextareaState lifecycle, delete popup, resize drag, and COPY", async () => {
  const allTextareaStates = [];
  const state = {
    props: {},
    zoom: 1,
    openedOverlays: [],
    closedOverlays: [],
    makeElement,
    newTextareaState(opts) {
      let text = opts?.value ?? "";
      const listeners = new Map();
      const s = {
        placeholder: opts?.placeholder ?? "",
        released: false,
        softWrap: null,
        value: () => text,
        set_value: (v) => { text = v; },
        set_soft_wrap: (w) => { s.softWrap = w; },
        on: (ev, fn) => { listeners.set(ev, fn); return true; },
        release: () => { s.released = true; return true; },
        emit: (ev, event, cx) => listeners.get(ev)?.(event, cx),
      };
      allTextareaStates.push(s);
      return s;
    },
  };
  globalThis.__snippetsViewTest = state;

  const stubs = {
    "gpui-kit": `
      export const div = () => globalThis.__snippetsViewTest.makeElement("div");
      export const svg = () => globalThis.__snippetsViewTest.makeElement("svg");
    `,
    "gpui-base": `
      export const h_flex = () => globalThis.__snippetsViewTest.makeElement("h_flex");
      export const v_flex = () => globalThis.__snippetsViewTest.makeElement("v_flex");
      export const Checkbox = { new: (id) => globalThis.__snippetsViewTest.makeElement("Checkbox", id) };
      export const Textarea = { new: (st) => { const e = globalThis.__snippetsViewTest.makeElement("Textarea"); e.__node.state = st; return e; } };
      export const TextView = { markdown: (id, text) => { const e = globalThis.__snippetsViewTest.makeElement("TextView", id); e.child(text); return e; } };
      export const TextareaState = { new: (opts) => globalThis.__snippetsViewTest.newTextareaState(opts) };
    `,
    herdr: `
      const s = () => globalThis.__snippetsViewTest;
      export const closeOverlay = (id) => { s().closedOverlays.push(id); return null; };
      export const layout = () => ({});
      export const openOverlay = (spec) => { s().openedOverlays.push(spec); return "ov-del-1"; };
      export const props = () => s().props;
      export const run = () => null;
      export const setShared = () => null;
      export const settings = () => ({ theme: "obsidian-hairline", font_family: "JetBrains Mono", zoom: s().zoom });
      export const shared = () => null;
      export const theme = () => new Proxy({}, { get: () => "#808080" });
    `,
  };

  const tag = `sv-test=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-sv:${specifier}?${tag}`, shortCircuit: true };
      const res = next(specifier, context);
      if (res?.url?.startsWith("file:") && res.url.includes("/mods-local/") && !res.url.includes(tag)) {
        const sep = res.url.includes("?") ? "&" : "?";
        return { ...res, url: `${res.url}${sep}${tag}` };
      }
      return res;
    },
    load(url, context, next) {
      if (url.startsWith("stub-sv:")) {
        const key = url.slice("stub-sv:".length).split("?")[0];
        return { format: "module", source: stubs[key], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  try {
    const side = await import(`${new URL("../views/side.js", import.meta.url).href}?${tag}`);
    const snippetsView = await import(`${new URL("../views/snippets.js", import.meta.url).href}?${tag}`);

    const timers = [];
    const clipboard = [];
    const snippetActions = [];
    const makeCx = () => ({
      notified: 0,
      notify() { this.notified += 1; },
      stop_propagation() {},
      focus_handle() { return { focus() {} }; },
      write_to_clipboard(text) { clipboard.push(text); },
      timer: {
        after(ms, fn) {
          const t = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } };
          timers.push(t);
          return t;
        },
      },
    });

    const editorSnap = {
      features: { enabled: true, pickr: true, queue: true },
      space: "sp1",
      key: "sp1-11111111",
      status: "live",
      shell: { spaceName: "demo" },
      state: { cwd: "/repo", pickr: { on: true, marks: [] } },
      queue: {
        items: [{ id: "q1", text: "queued item", mode: "queue", state: "pending" }],
        paused: true,
        reason: null,
      },
      snippets: {
        loaded: true,
        error: null,
        items: [
          { id: "s1", text: "first snippet", checked: true, height: 100, original: null, run: null },
          { id: "s2", text: "", checked: false, height: 80, original: "old text", run: null },
        ],
      },
      coordinator: null,
      notice: null,
    };

    const copy = {
      role: "side",
      checking: false,
      own: {},
      get editor() { return editorSnap; },
      call: async () => ({ ok: true }),
      command: () => {},
      queue: () => {},
      snippets: (action) => { snippetActions.push(action); return Promise.resolve({ ok: true }); },
    };

    const cx = makeCx();
    side.init(copy, cx);
    const createdStates = ["s1", "s2"].map((id) => copy.own.snippets.states.get(id)?.state).filter(Boolean);
    const chatStates = copy.own.chat?.composer ? [copy.own.chat.composer] : [];
    assert.equal(createdStates.length, 2);
    assert.equal(chatStates.length, 1);
    assert.equal(allTextareaStates.length, 3);
    assert.equal(createdStates[0].softWrap, true);

    const tree = side.render(copy);
    const ids = collectIds(tree);

    // 1. Exact vertical order: Marks -> Chat -> Snippets -> Queue.
    const marksIdx = ids.indexOf("editor-marks-section");
    const chatIdx = ids.indexOf("editor-chat-section");
    const snippetsIdx = ids.indexOf("editor-snippets-section");
    const queueIdx = ids.indexOf("editor-queue-section");
    assert.ok(marksIdx >= 0 && chatIdx > marksIdx && snippetsIdx > chatIdx && queueIdx > snippetsIdx);

    // Send now and Add to queue buttons are removed; Add to Snippets and model chip are present.
    assert.equal(findById(tree, "editor-send-now"), null);
    assert.equal(findById(tree, "editor-add-queue"), null);
    assert.ok(findById(tree, "editor-add-snippets"));
    assert.ok(findById(tree, "editor-model-chip"));

    // Queue is folded by default; clicking header expands it.
    assert.equal(findById(tree, "editor-queue-q1"), null);
    findById(tree, "editor-queue-header").handlers.get("on_click")({}, cx);
    const expandedTree = side.render(copy);
    assert.ok(findById(expandedTree, "editor-queue-q1"));

    // Conditional Original button appears only for s2 (original != null).
    assert.equal(findById(tree, "editor-snippet-original-s1"), null);
    assert.ok(findById(tree, "editor-snippet-original-s2"));

    // 2. Typing debounces by 500ms, preserves dirty local text during external sync, and flushes on timer / blur.
    createdStates[0].set_value("first edited locally");
    createdStates[0].emit("change", {}, cx);
    assert.equal(snippetActions.length, 0);
    assert.equal(timers.at(-1).ms, 500);

    // COPY reads live unsaved TextareaState text.
    findById(tree, "editor-snippet-copy-s1").handlers.get("on_click")({}, cx);
    assert.deepEqual(clipboard, ["first edited locally"]);

    // External update to s2 syncs into s2 while dirty s1 stays untouched.
    editorSnap.snippets.items[1].text = "external edit on s2";
    side.sync(copy, cx);
    assert.equal(createdStates[0].value(), "first edited locally");
    assert.equal(createdStates[1].value(), "external edit on s2");

    // Firing the 500ms debounce timer persists s1.
    const debounceTimer = timers.find((t) => t.ms === 500 && !t.cancelled);
    debounceTimer.fn(cx);
    assert.deepEqual(snippetActions.at(-1), {
      type: "update-text",
      id: "s1",
      text: "first edited locally",
      baseText: "first snippet",
      spaceKey: "sp1-11111111",
      checked: true,
      height: 100,
    });

    // Blur flushes immediately without waiting for 500ms.
    await new Promise((r) => setImmediate(r));
    editorSnap.snippets.items[0].text = "first edited locally";
    createdStates[0].set_value("edited before blur");
    createdStates[0].emit("change", {}, cx);
    createdStates[0].emit("blur", {}, cx);
    assert.deepEqual(snippetActions.at(-1), {
      type: "update-text",
      id: "s1",
      text: "edited before blur",
      baseText: "first edited locally",
      spaceKey: "sp1-11111111",
      checked: true,
      height: 100,
    });
    await new Promise((r) => setImmediate(r));
    editorSnap.snippets.items[0].text = "edited before blur";

    // 3. `-` opens confirmation popup even for an empty snippet (s2); Keep does not delete, Delete deletes.
    editorSnap.snippets.items[1].text = "";
    findById(tree, "editor-snippet-del-s2").handlers.get("on_click")({}, cx);
    assert.equal(state.openedOverlays.length, 1);
    assert.equal(state.openedOverlays[0].props.role, "snippet-delete");
    assert.equal(state.openedOverlays[0].props.snippetId, "s2");

    state.props = { overlay: "ov-del-1", snippetId: "s2", spaceKey: "sp1-11111111" };
    const popupCopy = { ...copy, role: "snippet-delete", own: {} };
    snippetsView.initDeletePopup(popupCopy, cx);
    const popupTree = snippetsView.renderDeletePopup(popupCopy);
    const actionsBeforeKeep = snippetActions.length;
    findById(popupTree, "editor-snippet-delete-keep").handlers.get("on_click")({}, cx);
    assert.equal(snippetActions.length, actionsBeforeKeep);
    assert.deepEqual(state.closedOverlays, ["ov-del-1"]);

    findById(popupTree, "editor-snippet-delete-confirm").handlers.get("on_click")({}, cx);
    assert.deepEqual(snippetActions.at(-1), { type: "delete", id: "s2", spaceKey: "sp1-11111111" });

    // 4. Resize drag respects zoom and clamps to 44..600.
    state.zoom = 2;
    const rootNode = side.render(copy).__node;
    findById(rootNode, "editor-snippet-resize-s1").handlers.get("on_mouse_down:left")({ position: { y: 200 } }, cx);
    // +1000 window px / zoom 2 = +500 logical px -> 100 + 500 = 600 (clamped at 600).
    rootNode.handlers.get("on_window_mouse_move")({ position: { y: 1400 }, pressed_button: "left" }, cx);
    rootNode.handlers.get("on_window_mouse_up:left")({ position: { y: 1400 } }, cx);
    assert.deepEqual(snippetActions.at(-1), { type: "resize", id: "s1", height: 600, spaceKey: "sp1-11111111" });

    // Drag way up -> clamps at 44.
    findById(rootNode, "editor-snippet-resize-s1").handlers.get("on_mouse_down:left")({ position: { y: 200 } }, cx);
    rootNode.handlers.get("on_window_mouse_move")({ position: { y: 0 }, pressed_button: "left" }, cx);
    rootNode.handlers.get("on_window_mouse_up:left")({ position: { y: 0 } }, cx);
    assert.deepEqual(snippetActions.at(-1), { type: "resize", id: "s1", height: 44, spaceKey: "sp1-11111111" });

    // 5. Removing s2 releases its TextareaState; switching to remote space flushes dirty s1 and releases it.
    editorSnap.snippets.items = [editorSnap.snippets.items[0]];
    side.sync(copy, cx);
    assert.equal(createdStates[1].released, true);
    assert.equal(createdStates[0].released, false);

    createdStates[0].set_value("unsaved before space switch");
    createdStates[0].emit("change", {}, cx);
    editorSnap.key = null;
    editorSnap.space = "remote/sp2";
    side.sync(copy, cx);
    assert.equal(createdStates[0].released, true);
    assert.equal(chatStates[0].released, true);
    assert.deepEqual(snippetActions.at(-1), {
      type: "update-text",
      id: "s1",
      text: "unsaved before space switch",
      baseText: "edited before blur",
      spaceKey: "sp1-11111111",
      checked: true,
      height: 100,
    });

    side.close(copy);
  } finally {
    hooks.deregister();
    delete globalThis.__snippetsViewTest;
  }
});

test("in-flight and failed snippet drafts survive stale refreshes, chain mid-flight edits, show Retry UI, and gate Snippets to Editor", async () => {
  const allTextareaStates = [];
  const state = {
    props: {},
    zoom: 1,
    openedOverlays: [],
    closedOverlays: [],
    makeElement,
    newTextareaState(opts) {
      let text = opts?.value ?? "";
      const listeners = new Map();
      const s = {
        placeholder: opts?.placeholder ?? "",
        released: false,
        softWrap: null,
        value: () => text,
        set_value: (v) => { text = v; },
        set_soft_wrap: (w) => { s.softWrap = w; },
        on: (ev, fn) => { listeners.set(ev, fn); return true; },
        release: () => { s.released = true; return true; },
        emit: (ev, event, cx) => listeners.get(ev)?.(event, cx),
      };
      allTextareaStates.push(s);
      return s;
    },
  };
  globalThis.__snippetsViewTest = state;

  const stubs = {
    "gpui-kit": `
      export const div = () => globalThis.__snippetsViewTest.makeElement("div");
      export const svg = () => globalThis.__snippetsViewTest.makeElement("svg");
    `,
    "gpui-base": `
      export const h_flex = () => globalThis.__snippetsViewTest.makeElement("h_flex");
      export const v_flex = () => globalThis.__snippetsViewTest.makeElement("v_flex");
      export const Checkbox = { new: (id) => globalThis.__snippetsViewTest.makeElement("Checkbox", id) };
      export const Textarea = { new: (st) => { const e = globalThis.__snippetsViewTest.makeElement("Textarea"); e.__node.state = st; return e; } };
      export const TextView = { markdown: (id, text) => { const e = globalThis.__snippetsViewTest.makeElement("TextView", id); e.child(text); return e; } };
      export const TextareaState = { new: (opts) => globalThis.__snippetsViewTest.newTextareaState(opts) };
    `,
    herdr: `
      const s = () => globalThis.__snippetsViewTest;
      export const closeOverlay = (id) => { s().closedOverlays.push(id); return null; };
      export const layout = () => ({});
      export const openOverlay = (spec) => { s().openedOverlays.push(spec); return "ov-del-1"; };
      export const props = () => s().props;
      export const run = () => null;
      export const setShared = () => null;
      export const settings = () => ({ theme: "obsidian-hairline", font_family: "JetBrains Mono", zoom: s().zoom });
      export const shared = () => null;
      export const theme = () => new Proxy({}, { get: () => "#808080" });
    `,
  };

  const tag = `sv-draft-test=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-sv:${specifier}?${tag}`, shortCircuit: true };
      const res = next(specifier, context);
      if (res?.url?.startsWith("file:") && res.url.includes("/mods-local/") && !res.url.includes(tag)) {
        const sep = res.url.includes("?") ? "&" : "?";
        return { ...res, url: `${res.url}${sep}${tag}` };
      }
      return res;
    },
    load(url, context, next) {
      if (url.startsWith("stub-sv:")) {
        const key = url.slice("stub-sv:".length).split("?")[0];
        return { format: "module", source: stubs[key], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  try {
    const side = await import(`${new URL("../views/side.js", import.meta.url).href}?${tag}`);

    const timers = [];
    const actions = [];
    let pendingResolvers = [];
    let nextResult = null;
    const cx = {
      notified: 0,
      notify() { this.notified += 1; },
      stop_propagation() {},
      focus_handle() { return { focus() {} }; },
      write_to_clipboard() {},
      timer: {
        after(ms, fn) {
          const t = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } };
          timers.push(t);
          return t;
        },
      },
    };

    const editorSnap = {
      features: { enabled: true, pickr: true, queue: true },
      space: "sp1",
      key: "sp1-11111111",
      scratchDir: "/tmp/scratch-a",
      status: "live",
      shell: { spaceName: "demo" },
      state: { cwd: "/repo", pickr: { on: true, marks: [] } },
      queue: { items: [], paused: false, reason: null },
      snippets: {
        loaded: true,
        error: null,
        items: [{ id: "s1", text: "disk v0", checked: true, height: 100, original: null, run: null }],
      },
      coordinator: null,
      notice: null,
    };

    const copy = {
      role: "side",
      checking: false,
      own: {},
      get editor() { return editorSnap; },
      call: async () => ({ ok: true }),
      command: () => {},
      queue: () => {},
      snippets: (action) => {
        actions.push(action);
        if (nextResult !== null) {
          const r = nextResult;
          nextResult = null;
          return Promise.resolve(r);
        }
        return new Promise((resolve) => { pendingResolvers.push(resolve); });
      },
    };

    side.init(copy, cx);
    const createdStates = [copy.own.snippets.states.get("s1")?.state].filter(Boolean);
    assert.equal(createdStates.length, 1);
    assert.ok(allTextareaStates.includes(createdStates[0]));

    // 1. Type v1, fire debounce (in flight). Stale refresh arrives before ack -> draft stays!
    createdStates[0].set_value("draft v1");
    createdStates[0].emit("change", {}, cx);
    timers.at(-1).fn(cx);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].dir, "/tmp/scratch-a");
    assert.equal(actions[0].baseText, "disk v0");

    side.sync(copy, cx);
    assert.equal(createdStates[0].value(), "draft v1");

    // 2. While v1 save is STILL in flight, user types v2!
    createdStates[0].set_value("draft v2");
    createdStates[0].emit("change", {}, cx);

    // Resolve v1 save OK -> draft MUST remain dirty because rev(v2) > submittedRev(v1)!
    editorSnap.snippets.items[0].text = "draft v1";
    pendingResolvers.shift()({ ok: true, savedText: "draft v1" });
    await new Promise((r) => setImmediate(r));

    // A refresh carrying v1 must NOT overwrite v2 in the TextareaState!
    side.sync(copy, cx);
    assert.equal(createdStates[0].value(), "draft v2");

    // Firing the active debounce timer sends v2 with updated baseText = "draft v1" (no self-conflict!).
    const secondTimer = [...timers].reverse().find((t) => !t.cancelled);
    assert.ok(secondTimer);
    secondTimer.fn(cx);
    assert.equal(actions.length, 2);
    assert.equal(actions[1].text, "draft v2");
    assert.equal(actions[1].baseText, "draft v1");

    // 3. Simulate failed save (read-only / 1 MiB limit): draft stays intact across refreshes and shows Retry UI!
    pendingResolvers.shift()({ ok: false, code: "size", error: "snippets.json would exceed the 1 MiB file limit" });
    await new Promise((r) => setImmediate(r));

    side.sync(copy, cx);
    assert.equal(createdStates[0].value(), "draft v2");

    const failedTree = side.render(copy);
    assert.ok(findById(failedTree, "editor-snippet-unsaved-s1"));
    assert.ok(findById(failedTree, "editor-snippet-retry-s1"));
    assert.ok(findById(failedTree, "editor-snippets-unsaved-banner"));
    assert.ok(findById(failedTree, "editor-snippets-retry-all"));

    // 4. Clicking "Snippets to Editor" attempts to flush first; when flush fails, it STOPS and never sends to-editor!
    nextResult = { ok: false, error: "Read-only folder" };
    findById(failedTree, "editor-snippets-to-editor").handlers.get("on_click")({}, cx);
    await new Promise((r) => setImmediate(r));
    assert.equal(actions.some((a) => a.type === "to-editor"), false);
    assert.match(copy.own.error, /Read-only folder/);
    assert.equal(createdStates[0].value(), "draft v2");

    // 5. Clicking Retry succeeds, clears unsaved affordance, and then "Snippets to Editor" dispatches to-editor!
    nextResult = { ok: true, savedText: "draft v2" };
    findById(failedTree, "editor-snippet-retry-s1").handlers.get("on_click")({}, cx);
    await new Promise((r) => setImmediate(r));
    editorSnap.snippets.items[0].text = "draft v2";
    side.sync(copy, cx);
    const recoveredTree = side.render(copy);
    assert.equal(findById(recoveredTree, "editor-snippet-unsaved-s1"), null);
    assert.equal(findById(recoveredTree, "editor-snippets-unsaved-banner"), null);

    nextResult = { ok: true, line: 1 };
    findById(recoveredTree, "editor-snippets-to-editor").handlers.get("on_click")({}, cx);
    await new Promise((r) => setImmediate(r));
    assert.equal(actions.at(-1).type, "to-editor");
    assert.equal(actions.at(-1).dir, "/tmp/scratch-a");

    await side.close(copy);
  } finally {
    hooks.deregister();
    delete globalThis.__snippetsViewTest;
  }
});

test("pending delete blurs focused textarea outside render, renders read-only dimmed row with disabled controls, reflects late edits, and restores editing on abort", async () => {
  const allTextareaStates = [];
  const state = {
    props: {},
    zoom: 1,
    openedOverlays: [],
    closedOverlays: [],
    makeElement,
    newTextareaState(opts) {
      let text = opts?.value ?? "";
      const listeners = new Map();
      const s = {
        released: false,
        blurs: 0,
        softWrap: null,
        value: () => text,
        set_value: (v) => { text = v; },
        set_soft_wrap: (w) => { s.softWrap = w; },
        blur: () => { s.blurs += 1; },
        on: (ev, fn) => { listeners.set(ev, fn); return true; },
        release: () => { s.released = true; return true; },
        emit: (ev, event, cx) => listeners.get(ev)?.(event, cx),
      };
      allTextareaStates.push(s);
      return s;
    },
  };
  globalThis.__snippetsViewTest = state;

  const stubs = {
    "gpui-kit": `
      export const div = () => globalThis.__snippetsViewTest.makeElement("div");
      export const svg = () => globalThis.__snippetsViewTest.makeElement("svg");
    `,
    "gpui-base": `
      export const h_flex = () => globalThis.__snippetsViewTest.makeElement("h_flex");
      export const v_flex = () => globalThis.__snippetsViewTest.makeElement("v_flex");
      export const Checkbox = { new: (id) => globalThis.__snippetsViewTest.makeElement("Checkbox", id) };
      export const Textarea = { new: (st) => { const e = globalThis.__snippetsViewTest.makeElement("Textarea"); e.__node.state = st; return e; } };
      export const TextView = { markdown: (id, text) => { const e = globalThis.__snippetsViewTest.makeElement("TextView", id); e.child(text); return e; } };
      export const TextareaState = { new: (opts) => globalThis.__snippetsViewTest.newTextareaState(opts) };
    `,
    herdr: `
      const s = () => globalThis.__snippetsViewTest;
      export const closeOverlay = (id) => { s().closedOverlays.push(id); return null; };
      export const layout = () => ({});
      export const openOverlay = (spec) => { s().openedOverlays.push(spec); return "ov-del-1"; };
      export const props = () => s().props;
      export const run = () => null;
      export const setShared = () => null;
      export const settings = () => ({ theme: "obsidian-hairline", font_family: "JetBrains Mono", zoom: s().zoom });
      export const shared = () => null;
      export const theme = () => new Proxy({}, { get: () => "#808080" });
    `,
  };

  const tag = `sv-del-lock=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-sv:${specifier}?${tag}`, shortCircuit: true };
      const res = next(specifier, context);
      if (res?.url?.startsWith("file:") && res.url.includes("/mods-local/") && !res.url.includes(tag)) {
        const sep = res.url.includes("?") ? "&" : "?";
        return { ...res, url: `${res.url}${sep}${tag}` };
      }
      return res;
    },
    load(url, context, next) {
      if (url.startsWith("stub-sv:")) {
        const key = url.slice("stub-sv:".length).split("?")[0];
        return { format: "module", source: stubs[key], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  try {
    const side = await import(`${new URL("../views/side.js", import.meta.url).href}?${tag}`);
    const { snippetDrafts } = await import(`${new URL("../snippet-drafts.js", import.meta.url).href}?${tag}`);

    const timers = [];
    const actions = [];
    const clipboard = [];
    const cx = {
      notified: 0,
      notify() { this.notified += 1; },
      stop_propagation() {},
      focus_handle() { return { focus() {} }; },
      write_to_clipboard(text) { clipboard.push(text); },
      timer: {
        after(ms, fn) {
          const t = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } };
          timers.push(t);
          return t;
        },
      },
    };

    const editorSnap = {
      features: { enabled: true, pickr: true, queue: true },
      space: "sp1",
      key: "sp1-11111111",
      scratchDir: "/tmp/scratch-del",
      status: "live",
      shell: { spaceName: "demo" },
      state: { cwd: "/repo", pickr: { on: true, marks: [] } },
      queue: { items: [], paused: false, reason: null },
      snippets: {
        loaded: true,
        error: null,
        items: [
          { id: "s1", text: "seed", checked: true, height: 100, original: "orig", run: null },
          { id: "s2", text: "other row", checked: false, height: 80, original: null, run: null },
        ],
      },
      coordinator: null,
      notice: null,
    };

    const copy = {
      role: "side",
      checking: false,
      own: {},
      get editor() { return editorSnap; },
      call: async () => ({ ok: true }),
      command: () => {},
      queue: () => {},
      snippets: (action) => { actions.push(action); return Promise.resolve({ ok: true }); },
    };

    side.init(copy, cx);
    const createdStates = ["s1", "s2"].map((id) => copy.own.snippets.states.get(id)?.state).filter(Boolean);
    assert.equal(createdStates.length, 2);
    assert.ok(allTextareaStates.includes(createdStates[0]));
    createdStates[0].set_value("mine");
    createdStates[0].emit("change", {}, cx);
    createdStates[0].emit("focus", {}, cx);

    // Before delete: Textarea is mounted and controls are active.
    const editableTree = side.render(copy);
    assert.ok(findByKind(findById(editableTree, "editor-snippet-s1"), "Textarea"));
    assert.equal(findById(editableTree, "editor-snippet-readonly-s1"), null);
    assert.equal(findById(editableTree, "editor-snippet-check-s1").disabled, false);
    assert.equal(findById(editableTree, "editor-snippet-copy-s1").handlers.has("on_click"), true);

    // Start a resize drag to verify pending delete cancels it as well.
    findById(editableTree, "editor-snippet-resize-s1").handlers.get("on_mouse_down:left")({ position: { y: 120 } }, cx);
    assert.equal(copy.own.snippets.drag?.id, "s1");

    // Confirm delete: blurs outside render, cancels debounce timer and drag.
    const token = snippetDrafts.beginDelete("/tmp/scratch-del", "sp1-11111111", "s1");
    assert.equal(createdStates[0].blurs, 1);
    assert.equal(copy.own.snippets.drag, null);
    assert.equal(timers.every((t) => t.cancelled), true);

    const deletingTree = side.render(copy);
    assert.equal(createdStates[0].blurs, 1); // Never blurs inside render().

    const deletingRow = findById(deletingTree, "editor-snippet-s1");
    assert.equal(findByKind(deletingRow, "Textarea"), null);
    const readOnlyNode = findById(deletingRow, "editor-snippet-readonly-s1");
    assert.ok(readOnlyNode);
    assert.deepEqual(collectStrings(readOnlyNode), ["mine"]);
    assert.equal(findById(deletingRow, "editor-snippet-check-s1").disabled, true);
    assert.equal(findById(deletingRow, "editor-snippet-add-s1").handlers.has("on_click"), false);
    assert.equal(findById(deletingRow, "editor-snippet-del-s1").handlers.has("on_click"), false);
    assert.equal(findById(deletingRow, "editor-snippet-resize-s1").handlers.has("on_mouse_down:left"), false);
    assert.equal(findById(deletingRow, "editor-snippet-copy-s1").handlers.has("on_click"), false);
    assert.equal(findById(deletingRow, "editor-snippet-enhance-s1").handlers.has("on_click"), false);
    assert.equal(findById(deletingRow, "editor-snippet-original-s1").handlers.has("on_click"), false);

    // Guarded Checkbox on_change does not mutate while deleting.
    findById(deletingRow, "editor-snippet-check-s1").handlers.get("on_change")(false, cx);
    assert.equal(actions.length, 0);

    // Sibling row s2 stays editable and interactive.
    assert.ok(findByKind(findById(deletingTree, "editor-snippet-s2"), "Textarea"));
    assert.equal(findById(deletingTree, "editor-snippet-check-s2").disabled, false);

    // Re-focus while deleting blurs immediately outside render.
    createdStates[0].emit("focus", {}, cx);
    assert.equal(createdStates[0].blurs, 2);

    // Late genuine change event while deleting updates held draft and read-only text without scheduling a debounce timer.
    const timersBefore = timers.length;
    createdStates[0].set_value("mine2");
    createdStates[0].emit("change", {}, cx);
    assert.equal(timers.length, timersBefore);
    assert.deepEqual(snippetDrafts.listAll(), []);
    assert.equal(snippetDrafts.heldDeleteDraft("/tmp/scratch-del", "sp1-11111111", "s1")?.draftText, "mine2");
    const updatedDeletingTree = side.render(copy);
    assert.equal(findByKind(findById(updatedDeletingTree, "editor-snippet-s1"), "Textarea"), null);
    assert.deepEqual(collectStrings(findById(updatedDeletingTree, "editor-snippet-readonly-s1")), ["mine2"]);

    // Aborting delete restores editable Textarea and controls with the retained draft.
    snippetDrafts.abortDelete(token);
    const restoredTree = side.render(copy);
    const restoredRow = findById(restoredTree, "editor-snippet-s1");
    assert.ok(findByKind(restoredRow, "Textarea"));
    assert.equal(findById(restoredRow, "editor-snippet-readonly-s1"), null);
    assert.equal(findById(restoredRow, "editor-snippet-check-s1").disabled, false);
    assert.equal(findById(restoredRow, "editor-snippet-add-s1").handlers.has("on_click"), true);
    assert.equal(findById(restoredRow, "editor-snippet-del-s1").handlers.has("on_click"), true);
    assert.equal(findById(restoredRow, "editor-snippet-resize-s1").handlers.has("on_mouse_down:left"), true);
    assert.equal(findById(restoredRow, "editor-snippet-copy-s1").handlers.has("on_click"), true);
    assert.equal(snippetDrafts.get("/tmp/scratch-del", "sp1-11111111", "s1")?.draftText, "mine2");

    await side.close(copy);
    snippetDrafts.clear();
    assert.equal(clipboard.length, 0);
  } finally {
    hooks.deregister();
    delete globalThis.__snippetsViewTest;
  }
});
