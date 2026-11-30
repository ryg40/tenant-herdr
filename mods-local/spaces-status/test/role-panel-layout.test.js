// node --test mods-local/spaces-status/
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import {
  computeRolePanelLayout,
  clampDraggedRolePanelHeight,
  savedRolePanelHeightAfterDrag,
  startRolePanelDrag,
  shouldCancelRolePanelDrag,
  finishRolePanelDrag,
} from "../role-panel-layout.js";

test("without a saved height, exact fit stays split with the panel whole and one pixel less switches to combined scroll", () => {
  const exactFit = computeRolePanelLayout({
    bodyHeight: 214,
    listMinHeight: 60,
    naturalPanelHeight: 140,
    savedHeight: null,
    minPanelHeight: 34,
    panelChrome: 14,
  });
  assert.equal(exactFit.scrollMode, "split");
  assert.equal(exactFit.panelHeight, 140);
  assert.equal(exactFit.panelScrolls, false);

  const onePxLess = computeRolePanelLayout({
    bodyHeight: 213,
    listMinHeight: 60,
    naturalPanelHeight: 140,
    savedHeight: null,
    minPanelHeight: 34,
    panelChrome: 14,
  });
  assert.equal(onePxLess.scrollMode, "combined");
  assert.equal(onePxLess.panelHeight, 140);
  assert.equal(onePxLess.panelScrolls, false);
  assert.equal(onePxLess.listHeight, null);
});

test("invalid saved heights produce the same layout as no saved height", () => {
  const base = {
    bodyHeight: 260,
    listMinHeight: 50,
    naturalPanelHeight: 136,
    minPanelHeight: 34,
    panelChrome: 14,
  };
  const unsaved = computeRolePanelLayout({ ...base, savedHeight: null });
  for (const bad of ["80", NaN, Infinity, -1, 136, 180]) {
    assert.deepEqual(
      computeRolePanelLayout({ ...base, savedHeight: bad }),
      unsaved,
      `expected ${String(bad)} to match the unsaved layout`,
    );
  }
});

test("a saved zero height clamps up to the smallest height", () => {
  const clamped = computeRolePanelLayout({
    bodyHeight: 240,
    listMinHeight: 40,
    naturalPanelHeight: 140,
    savedHeight: 0,
    minPanelHeight: 34,
    panelChrome: 14,
  });
  assert.equal(clamped.scrollMode, "split");
  assert.equal(clamped.panelHeight, 34);
  assert.equal(clamped.panelScrolls, true);
});

test("a saved lower height scrolls in split mode when only it fits, and falls back to combined scroll in a lower block", () => {
  const fitsWithSaved = computeRolePanelLayout({
    bodyHeight: 170,
    listMinHeight: 60,
    naturalPanelHeight: 140,
    savedHeight: 80,
    minPanelHeight: 34,
    panelChrome: 14,
  });
  assert.equal(fitsWithSaved.scrollMode, "split");
  assert.equal(fitsWithSaved.panelHeight, 80);
  assert.equal(fitsWithSaved.panelScrolls, true);

  const tooLow = computeRolePanelLayout({
    bodyHeight: 140,
    listMinHeight: 60,
    naturalPanelHeight: 140,
    savedHeight: 80,
    minPanelHeight: 34,
    panelChrome: 14,
  });
  assert.equal(tooLow.scrollMode, "combined");
  assert.equal(tooLow.panelHeight, 140);
  assert.equal(tooLow.panelScrolls, false);
  assert.equal(tooLow.listHeight, null);
});

test("drag clamping respects minPanelHeight, naturalPanelHeight, and selected-row room, and natural clears saved height", () => {
  const common = {
    listMinHeight: 60,
    naturalPanelHeight: 140,
    minPanelHeight: 34,
    panelChrome: 14,
  };

  assert.equal(clampDraggedRolePanelHeight({ ...common, startHeight: 140, deltaY: 200, bodyHeight: 260 }), 34);
  assert.equal(clampDraggedRolePanelHeight({ ...common, startHeight: 70, deltaY: -150, bodyHeight: 260 }), 140);
  assert.equal(clampDraggedRolePanelHeight({ ...common, startHeight: 60, deltaY: -120, bodyHeight: 170 }), 96);
  assert.equal(savedRolePanelHeightAfterDrag(140, { naturalPanelHeight: 140, minPanelHeight: 34 }), null);
});

test("drag refuses unmeasured panel heights, and cancelling a moved drag restores the pre-drag height with no write", () => {
  assert.equal(
    startRolePanelDrag({ startY: 200, panelHeight: 140, naturalPanelHeight: null, titleHeight: 19, contextKey: "k" }),
    null,
  );
  assert.equal(
    startRolePanelDrag({ startY: 200, panelHeight: 154, naturalPanelHeight: 154, titleHeight: null, contextKey: "k" }),
    null,
  );

  const drag = startRolePanelDrag({
    startY: 200,
    panelHeight: 154,
    naturalPanelHeight: 154,
    titleHeight: 19,
    contextKey: "k",
  });
  assert.ok(drag);
  drag.moved = true;
  drag.currentHeight = 124;

  const cancelled = finishRolePanelDrag(drag, {
    cancel: true,
    naturalPanelHeight: 154,
    titleHeight: 19,
    minPanelHeight: 34,
    prevSaved: null,
  });
  assert.equal(cancelled.height, 154);
  assert.equal(cancelled.write, false);
  assert.equal(
    shouldCancelRolePanelDrag(drag, { windowActive: false, panelOpen: true, naturalPanelHeight: 154, titleHeight: 19, contextKey: "k" }),
    true,
  );
  assert.equal(
    shouldCancelRolePanelDrag(drag, { windowActive: true, panelOpen: true, naturalPanelHeight: 154, titleHeight: 19, contextKey: "other" }),
    true,
  );
});

function findById(node, targetId) {
  if (!node || typeof node !== "object") return null;
  if (node.elementId === targetId) return node;
  for (const child of node.kids ?? []) {
    const found = findById(child, targetId);
    if (found) return found;
  }
  return null;
}

test("role panel drag trusts live window focus, refuses inactive presses, and cancels on focus loss", async () => {
  const sharedState = {
    "role-set.panel-open": true,
    "role-set.panel-height": null,
    layout: "fixture-hairline",
  };
  const heightWrites = [];
  const herdrState = {
    snapActive: true,
    liveActive: true,
    liveThrows: false,
  };
  globalThis.__spacesDragStub = {
    shared: (key) => sharedState[key],
    setShared: (key, value) => {
      sharedState[key] = value;
      if (key === "role-set.panel-height") heightWrites.push(value);
    },
    window: () => ({ active: herdrState.snapActive }),
    makeElement(kind) {
      const node = { kind, elementId: null, height: null, kids: [], handlers: new Map() };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop === "id") return (value) => { target.elementId = value; return proxy; };
          if (prop === "h") return (value) => { target.height = value; return proxy; };
          if (prop === "child") return (child) => { target.kids.push(child); return proxy; };
          if (prop === "children") return (list) => { for (const c of list) target.kids.push(c); return proxy; };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "on_mouse_down" || prop === "on_mouse_up") {
            return (button, fn) => { target.handlers.set(`${prop}:${button}`, fn); return proxy; };
          }
          if (prop === "on_mouse_move" || prop === "on_hover" || prop === "on_mouse_down_out" || prop === "on_click" || prop === "on_size_change") {
            return (fn) => { target.handlers.set(prop, fn); return proxy; };
          }
          if (prop in target) return target[prop];
          return () => proxy;
        },
      });
      return proxy;
    },
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (["gpui-kit", "gpui-base", "herdr"].includes(specifier)) {
        return { url: `stub-spaces-drag:${specifier}`, shortCircuit: true };
      }
      if (specifier === "../_lib/role-set-runner.js") {
        const resolved = nextResolve(specifier, context);
        return { ...resolved, url: `${resolved.url}?drag-test` };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const sources = {
        "stub-spaces-drag:gpui-kit": `
          export class View {}
          export const div = () => globalThis.__spacesDragStub.makeElement("div");
          export const svg = () => globalThis.__spacesDragStub.makeElement("svg");
        `,
        "stub-spaces-drag:gpui-base": `
          export const v_flex = () => globalThis.__spacesDragStub.makeElement("v_flex");
          export const h_flex = () => globalThis.__spacesDragStub.makeElement("h_flex");
          export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) };
        `,
        "stub-spaces-drag:herdr": `
          export const spaces = () => [{ id: "s1", name: "fixture", active: true, folder: "/tmp", machine: null, tabs: [] }];
          export const machines = () => [{ name: null, layout: "ready" }];
          export const panes = () => [];
          export const terminals = () => [];
          export const run = () => null;
          export const openOverlay = () => "o1";
          export const closeOverlay = () => null;
          export const exec = async () => ({ code: 1, stdout: "", stderr: "" });
          export const hc = async () => ({ code: 1, stdout: "", stderr: "" });
          export const readTextFile = async () => null;
          export const theme = () => ({ chrome: "#111111", surface: "#222222", border: "#333333", foreground: "#ffffff", muted: "#888888", dim: "#666666", raised: "#222222", input: "#444444", hover: "#333333", selected: "#333333", solid: "#ffffff", solid_foreground: "#000000", accent: "#5b8def", ansi1: "#ff0000", ansi2: "#00ff00", ansi3: "#ffff00", ansi4: "#0000ff", ansi5: "#ff00ff", ansi6: "#00ffff", idle: "#888888", done: "#00ff00", blocked: "#ff0000", working: "#ffff00" });
          export const shared = (k) => globalThis.__spacesDragStub?.shared?.(k) ?? null;
          export const setShared = (k, v) => globalThis.__spacesDragStub?.setShared?.(k, v) ?? null;
          export const watchFolder = () => { const p = new Promise(() => {}); p.cancel = () => {}; return p; };
          export const window = () => globalThis.__spacesDragStub?.window?.() ?? { active: false };
          export const layout = () => ({ id: "root", children: [{ id: "sidebar", size: { px: 280 }, children: [{ id: "spaces", type: "block", content: { mod: "spaces-status", props: { helper: "/nonexistent-helper" } } }] }] });
          export const notify = () => "n1";
          export const props = () => ({});
          export const checking = () => false;
          export const settings = () => ({ theme: "obsidian-hairline", zoom: 1 });
        `,
      };
      if (sources[url]) return { format: "module", shortCircuit: true, source: sources[url] };
      return nextLoad(url, context);
    },
  });

  const prevWindow = globalThis.window;
  globalThis.window = {
    is_window_active: () => {
      if (herdrState.liveThrows) throw new Error("live focus unavailable");
      return herdrState.liveActive;
    },
  };

  const timers = [];
  const makeCx = () => ({
    notify() {},
    stop_propagation() {},
    phase: () => "event",
    spawn() {},
    sleep: async () => {},
    timer: {
      after: () => ({ cancel() {} }),
      every: (_ms, fn) => {
        const entry = { fn, cancel() {} };
        timers.push(entry);
        return entry;
      },
    },
  });

  let view = null;
  try {
    const { default: Spaces } = await import("../main.js");
    view = new Spaces();
    const cx = makeCx();
    view.init({}, cx);
    view.bodyHeight = 360;
    view.panelHeight = 154;
    view.panelTitleHeight = 19;

    const startMovedDrag = ({ snapActive = true } = {}) => {
      herdrState.snapActive = snapActive;
      herdrState.liveActive = true;
      herdrState.liveThrows = false;
      const root = view.render(cx);
      const timersBeforePress = timers.length;
      findById(root, "role-panel-resize-handle").handlers.get("on_mouse_down:left")({ position: { x: 100, y: 200 } }, makeCx());
      const pressTimers = timers.slice(timersBeforePress);
      const draggedRoot = view.render(cx);
      const shield = findById(draggedRoot, "role-panel-drag-shield");
      shield.handlers.get("on_mouse_move")({ position: { x: 100, y: 230 } }, makeCx());
      assert.notEqual(findById(view.render(cx), "role-panel").height, null, "moved drag should preview a resized height");
      return { draggedRoot, shield, pressTimers };
    };

    // 1. Live window focus drops while window().active is still true: a move cancels and writes nothing even if focus returns.
    {
      const { draggedRoot, shield } = startMovedDrag();
      herdrState.liveActive = false;
      shield.handlers.get("on_mouse_move")({ position: { x: 100, y: 260 } }, makeCx());
      herdrState.liveActive = true;
      assert.equal(findById(view.render(cx), "role-panel").height, null, "move after live focus loss must restore natural height");
      draggedRoot.handlers.get("on_hover")(false, makeCx());
      assert.deepEqual(heightWrites, [], "cancelled drag must not save a height");
    }

    // 2. Live window focus drops while window().active is still true: leaving the block cancels instead of saving.
    {
      const { draggedRoot } = startMovedDrag();
      herdrState.liveActive = false;
      draggedRoot.handlers.get("on_hover")(false, makeCx());
      herdrState.liveActive = true;
      assert.equal(findById(view.render(cx), "role-panel").height, null, "hover exit after live focus loss must restore natural height");
      assert.deepEqual(heightWrites, [], "hover exit after focus loss must not save a height");
    }

    // 3. Focus drops with no pointer event: the drag watch cancels, and a later hover exit after focus returns writes nothing.
    {
      const { draggedRoot, pressTimers } = startMovedDrag();
      herdrState.liveActive = false;
      for (const watch of pressTimers) watch.fn(makeCx());
      herdrState.liveActive = true;
      assert.equal(findById(view.render(cx), "role-panel").height, null, "drag watch tick during focus loss must restore natural height");
      draggedRoot.handlers.get("on_hover")(false, makeCx());
      assert.deepEqual(heightWrites, [], "hover exit after watch cancel must write no height");
    }

    // 4. Press while live window focus is false: starts no drag and writes no height even after focus returns.
    {
      herdrState.snapActive = true;
      herdrState.liveActive = false;
      herdrState.liveThrows = false;
      const root = view.render(cx);
      findById(root, "role-panel-resize-handle").handlers.get("on_mouse_down:left")({ position: { x: 100, y: 200 } }, makeCx());
      herdrState.liveActive = true;
      const afterPress = view.render(cx);
      const moveTarget = findById(afterPress, "role-panel-drag-shield") ?? afterPress;
      moveTarget.handlers.get("on_mouse_move")({ position: { x: 100, y: 230 } }, makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, null, "press while live focus is false must start no drag");
      afterPress.handlers.get("on_hover")(false, makeCx());
      assert.deepEqual(heightWrites, [], "press while live focus is false must write no height");
    }

    // 5. Release while live focus is true and window().active snapshot is false: live focus is authoritative and saves.
    {
      const { shield } = startMovedDrag({ snapActive: true });
      herdrState.snapActive = false;
      shield.handlers.get("on_mouse_up:left")({ position: { x: 100, y: 230 } }, makeCx());
      assert.deepEqual(heightWrites, [124], "release while live focus is true must save despite a false snapshot");
    }

    // 6. Click-to-focus drag where live read throws on release before snapshot catches up: unknown is not a focus loss.
    {
      sharedState["role-set.panel-height"] = null;
      heightWrites.length = 0;
      const { shield } = startMovedDrag({ snapActive: false });
      herdrState.liveThrows = true;
      shield.handlers.get("on_mouse_up:left")({ position: { x: 100, y: 230 } }, makeCx());
      assert.deepEqual(heightWrites, [124], "throwing live read before snapshot catches up must not discard the drag");
    }

    // 7, 8, 9 and 11 to 15: a move of an app that reports the held button carries `pressed_button`, as GPUI
    // reports it; a move of an older app has no such key. Both carry the block's box.
    const BLOCK = { x: 0, y: 0, width: 280, height: 360 };
    const LINE = { x: 0, y: 195, width: 280, height: 10 };
    const move = (y, held) => ({ position: { x: 100, y }, bounds: BLOCK, pressed_button: held });
    const oldMove = (y) => ({ position: { x: 100, y }, bounds: BLOCK });
    const reset = ({ live, snap }) => {
      sharedState["role-set.panel-height"] = null;
      heightWrites.length = 0;
      herdrState.snapActive = snap;
      herdrState.liveActive = live;
      herdrState.liveThrows = false;
    };
    const pressLine = (root) => findById(root, "role-panel-resize-handle").handlers.get("on_mouse_down:left")(
      { position: { x: 100, y: 200 }, bounds: LINE },
      makeCx(),
    );
    // The shield while a drag runs, else the root.
    const pointerTarget = () => {
      const root = view.render(cx);
      return findById(root, "role-panel-drag-shield") ?? root;
    };

    // 7. An older app: a press without focus starts no drag, also when the focus comes at once, and writes
    // nothing; a focused drag saves as before.
    {
      reset({ live: false, snap: false });
      const root = view.render(cx);
      root.handlers.get("on_mouse_move")(oldMove(200), makeCx());
      pressLine(root);
      herdrState.liveActive = true;
      herdrState.snapActive = true;
      pointerTarget().handlers.get("on_mouse_move")(oldMove(201), makeCx());
      pointerTarget().handlers.get("on_mouse_move")(oldMove(230), makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, null, "an older app's press without focus must start no drag");
      pointerTarget().handlers.get("on_mouse_up:left")({ position: { x: 100, y: 230 } }, makeCx());
      assert.deepEqual(heightWrites, [], "an older app's press without focus must write no height");
      const { shield } = startMovedDrag();
      shield.handlers.get("on_mouse_up:left")({ position: { x: 100, y: 230 } }, makeCx());
      assert.deepEqual(heightWrites, [124], "an older app's focused drag must save as before");
    }

    // 8. A focused drag, then a key press keeps the release from the mod: the next move reports no button
    // held. It ends the drag with the height of the last held move; later moves and a hover exit write nothing.
    {
      reset({ live: true, snap: true });
      pressLine(view.render(cx));
      const shield = findById(view.render(cx), "role-panel-drag-shield");
      shield.handlers.get("on_mouse_move")(move(230, "left"), makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, 124, "a held move must preview the height");
      shield.handlers.get("on_mouse_move")(move(240, null), makeCx());
      assert.deepEqual(heightWrites, [124], "a move with no button held must save the height of the last held move");
      const after = view.render(cx);
      after.handlers.get("on_mouse_move")(move(260, null), makeCx());
      after.handlers.get("on_hover")(false, makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, 124, "moves after the drag ended must not change the height");
      assert.deepEqual(heightWrites, [124], "moves and a hover exit after the drag ended must write nothing more");
    }

    // 9. An app that reports the held button: a press while live focus is false starts no drag, also when the
    // focus comes at once and the next moves hold the left button on the line, and the release writes nothing.
    {
      reset({ live: false, snap: false });
      const root = view.render(cx);
      root.handlers.get("on_mouse_move")(move(200, null), makeCx());
      pressLine(root);
      herdrState.liveActive = true;
      herdrState.snapActive = true;
      pointerTarget().handlers.get("on_mouse_move")(move(201, "left"), makeCx());
      pointerTarget().handlers.get("on_mouse_move")(move(230, "left"), makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, null, "a press while live focus is false must start no drag");
      pointerTarget().handlers.get("on_mouse_up:left")({ position: { x: 100, y: 230 } }, makeCx());
      assert.deepEqual(heightWrites, [], "a press while live focus is false must write no height");
    }

    // 10. The block shrinks during a drag until the preview needs the combined scroll: the drag ends, and
    // that render draws the saved height, not the preview.
    {
      sharedState["role-set.panel-height"] = 60;
      heightWrites.length = 0;
      herdrState.snapActive = true;
      herdrState.liveActive = true;
      const root = view.render(cx);
      findById(root, "role-panel-resize-handle").handlers.get("on_mouse_down:left")({ position: { x: 100, y: 200 } }, makeCx());
      root.handlers.get("on_mouse_move")({ position: { x: 100, y: 140 } }, makeCx());
      findById(view.render(cx), "spaces-body").handlers.get("on_size_change")({ height: 150 }, makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, 60, "the render that ends the drag must draw the saved height");
      root.handlers.get("on_mouse_up:left")({ position: { x: 100, y: 140 } }, makeCx());
      assert.deepEqual(heightWrites, [], "a drag ended by the combined scroll must write no height");
    }

    // 11. Wayland: another button pressed during a focused drag. Its press does not reach the mod (a mod binds
    // only left, right and middle), and GPUI reports it on the next move in place of the held left button. That
    // move cancels and draws the saved height; the move with no button held after its release writes nothing.
    {
      findById(view.render(cx), "spaces-body").handlers.get("on_size_change")({ height: 360 }, makeCx());
      reset({ live: true, snap: true });
      pressLine(view.render(cx));
      const shield = findById(view.render(cx), "role-panel-drag-shield");
      shield.handlers.get("on_mouse_move")(move(230, "left"), makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, 124, "a held move must preview the height");
      shield.handlers.get("on_mouse_move")(move(232, "back"), makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, null, "a move with another button must draw the saved height");
      pointerTarget().handlers.get("on_mouse_move")(move(234, null), makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, null, "the move after the other button's release must draw the saved height");
      assert.deepEqual(heightWrites, [], "another button during a drag must write no height");
    }

    // 12. A higher title row between the last held move and a move with `null`: a finish would save the new
    // smallest height, not the previewed one. The `null` move cancels: no write, the saved height is drawn.
    {
      reset({ live: true, snap: true });
      pressLine(view.render(cx));
      const shield = findById(view.render(cx), "role-panel-drag-shield");
      shield.handlers.get("on_mouse_move")(move(400, "left"), makeCx());
      const previewed = view.render(cx);
      assert.equal(findById(previewed, "role-panel").height, 34, "a held move far down must preview the smallest height");
      const title = findById(previewed, "role-panel-title-hairline");
      title.handlers.get("on_size_change")({ height: 23 }, makeCx());
      shield.handlers.get("on_mouse_move")(move(400, null), makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, null, "a null move after a new measurement must draw the saved height");
      assert.deepEqual(heightWrites, [], "a null move after a new measurement must write no height");
      title.handlers.get("on_size_change")({ height: 19 }, makeCx());
    }

    // 13. A saved height, and a lower natural height between the last held move and a move with `null`: a
    // finish would clear the saved height. The `null` move cancels, and the saved value stays.
    {
      reset({ live: true, snap: true });
      sharedState["role-set.panel-height"] = 100;
      pressLine(view.render(cx));
      const shield = findById(view.render(cx), "role-panel-drag-shield");
      shield.handlers.get("on_mouse_move")(move(170, "left"), makeCx());
      const previewed = view.render(cx);
      assert.equal(findById(previewed, "role-panel").height, 130, "a held move up must preview a taller height");
      const content = findById(previewed, "role-panel-content-hairline");
      content.handlers.get("on_size_change")({ height: 118 }, makeCx());
      shield.handlers.get("on_mouse_move")(move(170, null), makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, 100, "a null move after a lower natural height must draw the saved height");
      assert.deepEqual(heightWrites, [], "a null move after a lower natural height must keep the saved value");
      content.handlers.get("on_size_change")({ height: 152 }, makeCx());
    }

    // 14. A move with `null` before the first held move: no preview to save. The drag ends with no write, and
    // a later held move and a left release write nothing.
    {
      reset({ live: true, snap: true });
      pressLine(view.render(cx));
      const shield = findById(view.render(cx), "role-panel-drag-shield");
      shield.handlers.get("on_mouse_move")(move(210, null), makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, null, "a null move before a preview must draw the saved height");
      shield.handlers.get("on_mouse_move")(move(230, "left"), makeCx());
      shield.handlers.get("on_mouse_up:left")({ position: { x: 100, y: 230 } }, makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, null, "moves after a null before a preview must not change the height");
      assert.deepEqual(heightWrites, [], "a null move before a preview must write no height");
    }

    // 15. A move with another button cancels; a later held move and a left release, also on the shield of the
    // old frame, write nothing.
    {
      reset({ live: true, snap: true });
      pressLine(view.render(cx));
      const shield = findById(view.render(cx), "role-panel-drag-shield");
      shield.handlers.get("on_mouse_move")(move(230, "left"), makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, 124, "a held move must preview the height");
      shield.handlers.get("on_mouse_move")(move(232, "back"), makeCx());
      shield.handlers.get("on_mouse_move")(move(250, "left"), makeCx());
      shield.handlers.get("on_mouse_up:left")({ position: { x: 100, y: 250 } }, makeCx());
      assert.equal(findById(view.render(cx), "role-panel").height, null, "a held move after a cancel must not change the height");
      assert.deepEqual(heightWrites, [], "a held move and a release after a cancel must write no height");
    }
  } finally {
    view?.close?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    delete globalThis.__spacesDragStub;
    hooks.deregister();
  }
});

test("short list gives the list region the full remaining height and anchors the panel at the bottom across natural, dragged, and saved heights", async () => {
  // Pure layout values: shrinking the panel gives every freed pixel to listHeight, keeping panel at bottom.
  const naturalLayout = computeRolePanelLayout({
    bodyHeight: 420,
    listMinHeight: 34,
    naturalPanelHeight: 140,
    savedHeight: null,
    minPanelHeight: 34,
    panelChrome: 14,
  });
  assert.equal(naturalLayout.scrollMode, "split");
  assert.equal(naturalLayout.panelHeight, 140);
  assert.equal(naturalLayout.panelOuterHeight, 154);
  assert.equal(naturalLayout.listHeight, 266);
  assert.equal(naturalLayout.listHeight + naturalLayout.panelOuterHeight, 420);

  const shrunkLayout = computeRolePanelLayout({
    bodyHeight: 420,
    listMinHeight: 34,
    naturalPanelHeight: 140,
    savedHeight: 80,
    minPanelHeight: 34,
    panelChrome: 14,
  });
  assert.equal(shrunkLayout.scrollMode, "split");
  assert.equal(shrunkLayout.panelHeight, 80);
  assert.equal(shrunkLayout.panelOuterHeight, 94);
  assert.equal(shrunkLayout.listHeight, 326);
  assert.equal(shrunkLayout.listHeight + shrunkLayout.panelOuterHeight, 420);

  // Rendered Spaces view: verify actual rendered tree sizing (flex_1 without max_h cap) for both looks.
  const sharedState = {
    "role-set.panel-open": true,
    "role-set.panel-height": null,
    layout: "fixture-hairline",
  };
  let currentTheme = "obsidian-hairline";
  const heightWrites = [];

  globalThis.__spacesAnchorStub = {
    shared: (key) => sharedState[key],
    setShared: (key, value) => {
      sharedState[key] = value;
      if (key === "role-set.panel-height") heightWrites.push(value);
    },
    settings: () => ({ theme: currentTheme, zoom: 1 }),
    makeElement(kind) {
      const node = {
        kind,
        elementId: null,
        height: null,
        maxHeight: null,
        flex1: false,
        flexNone: false,
        kids: [],
        handlers: new Map(),
      };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop === "id") return (value) => { target.elementId = value; return proxy; };
          if (prop === "h") return (value) => { target.height = value; return proxy; };
          if (prop === "max_h") return (value) => { target.maxHeight = value; return proxy; };
          if (prop === "flex_1") return () => { target.flex1 = true; return proxy; };
          if (prop === "flex_none") return () => { target.flexNone = true; return proxy; };
          if (prop === "child") return (child) => { target.kids.push(child); return proxy; };
          if (prop === "children") return (list) => { for (const c of list) target.kids.push(c); return proxy; };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "on_mouse_down" || prop === "on_mouse_up") {
            return (button, fn) => { target.handlers.set(`${prop}:${button}`, fn); return proxy; };
          }
          if (prop === "on_mouse_move" || prop === "on_hover" || prop === "on_mouse_down_out" || prop === "on_click" || prop === "on_size_change") {
            return (fn) => { target.handlers.set(prop, fn); return proxy; };
          }
          if (prop in target) return target[prop];
          return () => proxy;
        },
      });
      return proxy;
    },
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (["gpui-kit", "gpui-base", "herdr"].includes(specifier)) {
        return { url: `stub-spaces-anchor:${specifier}`, shortCircuit: true };
      }
      if (specifier === "../_lib/role-set-runner.js" || specifier === "../_lib/look.js" || specifier === "./role-set-panel.js") {
        const resolved = nextResolve(specifier, context);
        return { ...resolved, url: `${resolved.url}?anchor-test` };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const sources = {
        "stub-spaces-anchor:gpui-kit": `
          export class View {}
          export const div = () => globalThis.__spacesAnchorStub.makeElement("div");
          export const svg = () => globalThis.__spacesAnchorStub.makeElement("svg");
        `,
        "stub-spaces-anchor:gpui-base": `
          export const v_flex = () => globalThis.__spacesAnchorStub.makeElement("v_flex");
          export const h_flex = () => globalThis.__spacesAnchorStub.makeElement("h_flex");
          export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) };
        `,
        "stub-spaces-anchor:herdr": `
          export const spaces = () => [{ id: "s1", name: "fixture", active: true, folder: "/tmp", machine: null, tabs: [] }];
          export const machines = () => [{ name: null, layout: "ready" }];
          export const panes = () => [];
          export const terminals = () => [];
          export const run = () => null;
          export const openOverlay = () => "o1";
          export const closeOverlay = () => null;
          export const exec = async () => ({ code: 1, stdout: "", stderr: "" });
          export const hc = async () => ({ code: 1, stdout: "", stderr: "" });
          export const readTextFile = async () => null;
          export const theme = () => ({ chrome: "#111111", surface: "#222222", border: "#333333", foreground: "#ffffff", muted: "#888888", dim: "#666666", raised: "#222222", input: "#444444", hover: "#333333", selected: "#333333", solid: "#ffffff", solid_foreground: "#000000", accent: "#5b8def", ansi1: "#ff0000", ansi2: "#00ff00", ansi3: "#ffff00", ansi4: "#0000ff", ansi5: "#ff00ff", ansi6: "#00ffff", idle: "#888888", done: "#00ff00", blocked: "#ff0000", working: "#ffff00" });
          export const shared = (k) => globalThis.__spacesAnchorStub?.shared?.(k) ?? null;
          export const setShared = (k, v) => globalThis.__spacesAnchorStub?.setShared?.(k, v) ?? null;
          export const watchFolder = () => { const p = new Promise(() => {}); p.cancel = () => {}; return p; };
          export const window = () => ({ active: true });
          export const layout = () => ({ id: "root", children: [{ id: "sidebar", size: { px: 280 }, children: [{ id: "spaces", type: "block", content: { mod: "spaces-status", props: { helper: "/nonexistent-helper" } } }] }] });
          export const notify = () => "n1";
          export const props = () => ({});
          export const checking = () => false;
          export const settings = () => globalThis.__spacesAnchorStub?.settings?.() ?? { theme: "obsidian-hairline", zoom: 1 };
        `,
      };
      if (sources[url]) return { format: "module", shortCircuit: true, source: sources[url] };
      return nextLoad(url, context);
    },
  });

  const prevWindow = globalThis.window;
  globalThis.window = { is_window_active: () => true };

  const makeCx = () => ({
    notify() {},
    stop_propagation() {},
    phase: () => "event",
    spawn() {},
    sleep: async () => {},
    timer: {
      after: () => ({ cancel() {} }),
      every: () => ({ cancel() {} }),
    },
  });

  // Evaluates vertical flex layout of #spaces-body in split mode from rendered element properties.
  const measureSplitBody = (root, { bodyHeight, naturalPanelHeight, panelChrome = 14 }) => {
    const body = findById(root, "spaces-body");
    assert.ok(body, "spaces-body must render");
    assert.equal(body.kids.length, 2, "split spaces-body must have list region and panel wrapper");
    const [listEl, wrapEl] = body.kids;
    assert.equal(listEl.elementId, "spaces-list-scroll");
    assert.equal(wrapEl.elementId, "role-set-wrap");
    assert.equal(listEl.flex1, true, "list region must flex to fill remaining height");
    assert.equal(wrapEl.flexNone, true, "panel wrapper must keep its own height");
    const panelEl = findById(wrapEl, "role-panel");
    assert.ok(panelEl, "role-panel must render");
    const renderedPanelHeight = panelEl.height ?? naturalPanelHeight;
    const panelOuterHeight = renderedPanelHeight + panelChrome;
    const remaining = Math.max(0, bodyHeight - panelOuterHeight);
    const renderedListHeight = listEl.maxHeight !== null ? Math.min(remaining, listEl.maxHeight) : remaining;
    const panelTop = renderedListHeight;
    const panelBottom = panelTop + panelOuterHeight;
    return {
      listMaxHeight: listEl.maxHeight,
      listHeight: renderedListHeight,
      panelHeight: renderedPanelHeight,
      panelOuterHeight,
      panelTop,
      panelBottom,
      gapBelowPanel: bodyHeight - panelBottom,
    };
  };

  let view = null;
  try {
    const { default: Spaces } = await import("../main.js?anchor-test");
    view = new Spaces();
    const cx = makeCx();
    view.init({}, cx);

    const measureView = ({ bodyHeight, contentHeight, titleHeight, look }) => {
      const root = view.render(cx);
      findById(root, "spaces-body").handlers.get("on_size_change")({ height: bodyHeight }, makeCx());
      findById(root, `role-panel-content-${look}`).handlers.get("on_size_change")({ height: contentHeight }, makeCx());
      findById(root, `role-panel-title-${look}`).handlers.get("on_size_change")({ height: titleHeight }, makeCx());
    };

    // Hairline look, short list (1 space) in a 360 px Spaces body.
    measureView({ bodyHeight: 360, contentHeight: 152, titleHeight: 19, look: "hairline" });

    // Natural height: list takes all 192 px above the bottom-anchored 154+14 px panel (zero gap below).
    const atNatural = measureSplitBody(view.render(cx), { bodyHeight: 360, naturalPanelHeight: 154 });
    assert.equal(atNatural.listMaxHeight, null, "list region must not cap height with max_h");
    assert.equal(atNatural.panelHeight, 154);
    assert.equal(atNatural.listHeight, 192);
    assert.equal(atNatural.panelTop, 192);
    assert.equal(atNatural.gapBelowPanel, 0);

    // Drag top edge down by 60 px: top edge moves down 60 px, list gains 60 px, zero gap below panel.
    const startRoot = view.render(cx);
    findById(startRoot, "role-panel-resize-handle").handlers.get("on_mouse_down:left")(
      { position: { x: 100, y: 194 } },
      makeCx(),
    );
    const afterDown = measureSplitBody(view.render(cx), { bodyHeight: 360, naturalPanelHeight: 154 });
    assert.equal(afterDown.panelTop, 192, "starting a drag must not jump the drag line");

    const shield = findById(view.render(cx), "role-panel-drag-shield");
    shield.handlers.get("on_mouse_move")({ position: { x: 100, y: 254 }, pressed_button: "left" }, makeCx());
    const duringDrag = measureSplitBody(view.render(cx), { bodyHeight: 360, naturalPanelHeight: 154 });
    assert.equal(duringDrag.panelHeight, 94);
    assert.equal(duringDrag.listHeight, 252);
    assert.equal(duringDrag.panelTop, 252);
    assert.equal(duringDrag.gapBelowPanel, 0);

    // Release saves 94 and keeps the panel anchored at the bottom with list region taking 252 px.
    shield.handlers.get("on_mouse_up:left")({ position: { x: 100, y: 254 } }, makeCx());
    assert.deepEqual(heightWrites, [94]);
    const afterSave = measureSplitBody(view.render(cx), { bodyHeight: 360, naturalPanelHeight: 154 });
    assert.equal(afterSave.panelHeight, 94);
    assert.equal(afterSave.listHeight, 252);
    assert.equal(afterSave.panelTop, 252);
    assert.equal(afterSave.gapBelowPanel, 0);

    // Drag limits still hold on a short list: far down stops at minPanelHeight (34), far up stops at natural (154).
    findById(view.render(cx), "role-panel-resize-handle").handlers.get("on_mouse_down:left")(
      { position: { x: 100, y: 254 } },
      makeCx(),
    );
    const shield2 = findById(view.render(cx), "role-panel-drag-shield");
    shield2.handlers.get("on_mouse_move")({ position: { x: 100, y: 500 }, pressed_button: "left" }, makeCx());
    const atMin = measureSplitBody(view.render(cx), { bodyHeight: 360, naturalPanelHeight: 154 });
    assert.equal(atMin.panelHeight, 34);
    assert.equal(atMin.listHeight, 312);
    assert.equal(atMin.gapBelowPanel, 0);

    // Drag back up past natural height and release: clamps to natural (154) and clears saved height to null.
    shield2.handlers.get("on_mouse_move")({ position: { x: 100, y: 100 }, pressed_button: "left" }, makeCx());
    const backAtNatural = measureSplitBody(view.render(cx), { bodyHeight: 360, naturalPanelHeight: 154 });
    assert.equal(backAtNatural.panelHeight, 154);
    assert.equal(backAtNatural.listHeight, 192);
    assert.equal(backAtNatural.gapBelowPanel, 0);
    shield2.handlers.get("on_mouse_up:left")({ position: { x: 100, y: 100 } }, makeCx());
    assert.deepEqual(heightWrites, [94, null]);

    // Low block still keeps selected-row room while dragging up, and falls back to combined scroll when too low.
    sharedState["role-set.panel-height"] = 80;
    findById(view.render(cx), "spaces-body").handlers.get("on_size_change")({ height: 170 }, makeCx());
    findById(view.render(cx), "role-panel-resize-handle").handlers.get("on_mouse_down:left")(
      { position: { x: 100, y: 80 } },
      makeCx(),
    );
    const lowShield = findById(view.render(cx), "role-panel-drag-shield");
    lowShield.handlers.get("on_mouse_move")({ position: { x: 100, y: 10 }, pressed_button: "left" }, makeCx());
    const atSelectedRowCap = measureSplitBody(view.render(cx), { bodyHeight: 170, naturalPanelHeight: 154 });
    assert.equal(atSelectedRowCap.panelHeight, 122);
    assert.equal(atSelectedRowCap.listHeight, 34);
    assert.equal(atSelectedRowCap.gapBelowPanel, 0);
    lowShield.handlers.get("on_mouse_down:right")({}, makeCx());

    findById(view.render(cx), "spaces-body").handlers.get("on_size_change")({ height: 120 }, makeCx());
    const combinedRoot = view.render(cx);
    assert.ok(findById(combinedRoot, "spaces-combined-scroll"), "low block must still switch to combined scroll");
    assert.equal(findById(combinedRoot, "spaces-list-scroll"), null);
    assert.equal(findById(combinedRoot, "role-panel").height, null);

    // Pill look: short list at natural height and with a saved lower height stays anchored at bottom.
    currentTheme = "tokyo-pill";
    sharedState.layout = "fixture-pill";
    sharedState["role-set.panel-height"] = null;
    measureView({ bodyHeight: 360, contentHeight: 146, titleHeight: 17, look: "pill" });
    const pillNatural = measureSplitBody(view.render(cx), { bodyHeight: 360, naturalPanelHeight: 148 });
    assert.equal(pillNatural.listMaxHeight, null);
    assert.equal(pillNatural.panelHeight, 148);
    assert.equal(pillNatural.listHeight, 198);
    assert.equal(pillNatural.gapBelowPanel, 0);

    sharedState["role-set.panel-height"] = 88;
    const pillSaved = measureSplitBody(view.render(cx), { bodyHeight: 360, naturalPanelHeight: 148 });
    assert.equal(pillSaved.panelHeight, 88);
    assert.equal(pillSaved.listHeight, 258);
    assert.equal(pillSaved.panelTop, 258);
    assert.equal(pillSaved.gapBelowPanel, 0);
  } finally {
    view?.close?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    delete globalThis.__spacesAnchorStub;
    hooks.deregister();
  }
});
