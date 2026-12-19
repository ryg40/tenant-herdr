// node --test mods-local/nvim-editor/test/crumb-menu.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

function makeElement() {
  const node = {
    id: null,
    keyDown: null,
    click: null,
    scrollHandle: null,
    maxH: null,
    flexNone: false,
    kids: [],
  };
  const el = new Proxy(node, {
    get(target, prop) {
      if (prop === "__node") return target;
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "id") return (id) => { target.id = id; return el; };
      if (prop === "on_key_down") return (fn) => { target.keyDown = fn; return el; };
      if (prop === "on_click") return (fn) => { target.click = fn; return el; };
      if (prop === "track_scroll") return (handle) => { target.scrollHandle = handle; return el; };
      if (prop === "max_h") return (h) => { target.maxH = h; return el; };
      if (prop === "flex_none") return () => { target.flexNone = true; return el; };
      if (prop === "child") return (kid) => { target.kids.push(kid); return el; };
      if (prop === "children") return (kids) => { target.kids.push(...kids); return el; };
      if (prop === "when") return (on, fn) => (on ? fn(el) : el);
      return () => el;
    },
  });
  return el;
}

test("crumb-menu tracks a ScrollHandle and scrolls to the selected row on init and Up/Down/Home/End keys", async () => {
  const handles = [];
  const state = {
    props: {},
    themeName: "obsidian-hairline",
    closedOverlays: [],
    makeElement,
    newScrollHandle() {
      const h = {
        scrolledTo: [],
        released: false,
        scroll_to_item(index) { this.scrolledTo.push(index); },
        release() { this.released = true; },
      };
      handles.push(h);
      return h;
    },
  };
  globalThis.__crumbMenuTest = state;

  const stubs = {
    "gpui-kit": `
      export const div = () => globalThis.__crumbMenuTest.makeElement();
      export const svg = () => globalThis.__crumbMenuTest.makeElement();
    `,
    "gpui-base": `
      export const h_flex = () => globalThis.__crumbMenuTest.makeElement();
      export const v_flex = () => globalThis.__crumbMenuTest.makeElement();
      export const ScrollHandle = { new: () => globalThis.__crumbMenuTest.newScrollHandle() };
    `,
    herdr: `
      const s = () => globalThis.__crumbMenuTest;
      export const closeOverlay = (id) => { s().closedOverlays.push(id); return null; };
      export const home = () => "/home/u";
      export const keys = () => [];
      export const notify = () => "n1";
      export const openOverlay = () => "ov1";
      export const props = () => s().props;
      export const settings = () => ({ theme: s().themeName, font_family: "JetBrains Mono", zoom: 1 });
      export const theme = () => new Proxy({}, { get: () => "#808080" });
      export const window = () => ({ active: true, platform: "linux" });
    `,
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(stubs, specifier)) return { url: `stub-cm:${specifier}`, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.startsWith("stub-cm:")) {
        return { format: "module", source: stubs[url.slice("stub-cm:".length)], shortCircuit: true };
      }
      return next(url, context);
    },
  });

  try {
    const tabs = await import(`${new URL("../views/tabs.js", import.meta.url).href}?cm-test=${Date.now()}`);
    const items = Array.from({ length: 20 }, (_, i) => ({
      label: `dir-${i}`,
      path: `/home/u/deep/${Array.from({ length: i + 1 }, (__, j) => `d${j}`).join("/")}`,
    }));
    const navigated = [];
    const makeCopy = () => ({
      role: "crumb-menu",
      checking: false,
      own: {},
      navigate: (action) => navigated.push(action),
    });
    const makeCx = () => ({
      notified: 0,
      stopped: 0,
      focused: 0,
      focus_handle() { return { focus: () => { this.focused += 1; } }; },
      notify() { this.notified += 1; },
      stop_propagation() { this.stopped += 1; },
    });

    // 1. Opening with activeRoot inside the list starts at that index and scrolls to it.
    state.props = {
      overlay: "ov-active",
      items,
      activeRoot: items[16].path,
      spaceKey: "sp-a",
      homeDir: "/home/u",
    };
    const copyActive = makeCopy();
    const cxActive = makeCx();
    tabs.initMenu(copyActive, cxActive);
    assert.equal(copyActive.own.at, 16);
    assert.deepEqual(copyActive.own.menuScroll.scrolledTo, [16]);
    const treeHairline = tabs.renderMenu(copyActive).__node;
    assert.equal(treeHairline.id, "editor-crumb-menu");
    assert.equal(treeHairline.scrollHandle, copyActive.own.menuScroll);
    assert.equal(treeHairline.maxH, 300);
    assert.equal(treeHairline.kids.length, 20);
    assert.equal(treeHairline.kids[0].__node.flexNone, true);
    tabs.closeMenu(copyActive);
    assert.equal(handles.at(-1).released, true);

    // 2. Starting at 0: Up wraps to 19 and scrolls to 19; Down wraps to 0; End -> 19; Home -> 0; Enter picks item.
    state.props = {
      overlay: "ov-wrap",
      items,
      activeRoot: "/home/u/unrelated",
      spaceKey: "sp-a",
      homeDir: "/home/u",
    };
    const copy = makeCopy();
    const cx = makeCx();
    tabs.initMenu(copy, cx);
    assert.equal(copy.own.at, 0);
    assert.deepEqual(copy.own.menuScroll.scrolledTo, []);

    const press = (key) => {
      const root = tabs.renderMenu(copy).__node;
      root.keyDown({ key }, cx);
    };

    press("up");
    assert.equal(copy.own.at, 19);
    assert.deepEqual(copy.own.menuScroll.scrolledTo, [19]);

    press("down");
    assert.equal(copy.own.at, 0);
    assert.deepEqual(copy.own.menuScroll.scrolledTo, [19, 0]);

    press("end");
    assert.equal(copy.own.at, 19);
    assert.deepEqual(copy.own.menuScroll.scrolledTo, [19, 0, 19]);

    press("home");
    assert.equal(copy.own.at, 0);
    assert.deepEqual(copy.own.menuScroll.scrolledTo, [19, 0, 19, 0]);

    press("up");
    press("enter");
    assert.deepEqual(navigated, [{ kind: "root", path: items[19].path, spaceKey: "sp-a" }]);
    assert.deepEqual(state.closedOverlays, ["ov-wrap"]);

    // 3. Non-hairline (pill) theme also attaches track_scroll, max_h, and flex_none rows.
    state.themeName = "claude-dark";
    const treePill = tabs.renderMenu(copy).__node;
    assert.equal(treePill.scrollHandle, copy.own.menuScroll);
    assert.equal(treePill.maxH, 300);
    assert.equal(treePill.kids[0].__node.flexNone, true);

    tabs.closeMenu(copy);
    assert.equal(handles.at(-1).released, true);
  } finally {
    hooks.deregister();
    delete globalThis.__crumbMenuTest;
  }
});
