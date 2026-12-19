// Editor: one Neovim per space in a column of the window. This file picks the view of a copy by
// `props.role`: `sync` (the controller, draws nothing), `tabs`, `status`, `side`, `preview` or `empty`.
//
// Interface of a view module (./sync.js, ./views/tabs.js, ./views/status.js, ./views/side.js,
// ./views/preview.js, ./views/empty.js):
//
//   export function init(copy, cx)     optional; one time when the copy starts
//   export function render(copy, cx)   gives one element; runs for each redraw
//   export function close(copy, cx)    optional, may be async; the final cleanup (at most 250 ms)
//
// `copy` belongs to this one copy of the mod:
//   copy.role          "sync" | "tabs" | "status" | "side" | "preview" | "empty"
//   copy.checking      true during `herdr-app check`: `copy.editor` is then SAMPLE of ./store.js, and
//                      init() must start no program, write no file and set no shared value
//   copy.own           an empty object for the state of the view module (focus handles, inputs, ...)
//   copy.editor        the editor of the shown space, as the controller published it last (./store.js
//                      names its fields: status, features, state of the state file, queue, ...)
//   copy.call(request) sends `request` to Neovim in the shown space; resolves
//                      with the reply or `{ error }`, never rejects
//                      (`busy`: Neovim waits for a key)
//   copy.command(name) runs the mod command `name` without the `nvim-editor.` prefix ("send-now", ...)
//   copy.panel(action) refreshes the panel or requests a non-forcing quit of its outdated editor
//   copy.queue(action) changes the send queue of the shown space: `{ remove: id }`, `{ retry: id }`,
//                      `{ clear: true }`, `{ pause: true }` or `{ resume: true }`
//   copy.navigate(action) navigates tree root or file history for the shown local space:
//                         `{ kind: "root", path }`, `{ kind: "up" }`, `{ kind: "back" }`, `{ kind: "forward" }`
//   copy.snippets(action) updates or sends snippets of the shown local space (`add-from-marks`,
//                         `insert-below`, `update-text`, `toggle-checked`, `resize`, `delete`, `to-editor`)
//   copy.enhance(action)  runs Enhance Small/Medium actions for the shown local space (`start`, `stop`,
//                         `show`, `toggleOriginal`, `dismissStatus`)
//   copy.chat(action)     runs Mini chat actions for the shown local space (`send`, `stop`, `clear`,
//                         `apply`, `drop`, `undo`)
//   copy.model(action)    refreshes local machine models or persists the shown space's model choice
//                         (`{ type: "refresh", force? }`, `{ type: "select", spaceKey, harness, model, thinking }`)
//
// The app gives each `nvim-editor.<command>` to every shown copy: only the controller reads them.
// The copy redraws when the controller publishes, and when the app's live data changes (theme,
// spaces, terminals, shared values). A view module calls cx.notify() only for its own changes.
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { checking, props } from "herdr";
import * as sync from "./sync.js";
import * as tabs from "./views/tabs.js";
import * as status from "./views/status.js";
import * as side from "./views/side.js";
import * as snippetsView from "./views/snippets.js";
import * as modelView from "./views/model.js";
import * as preview from "./views/preview.js";
import * as empty from "./views/empty.js";
import * as shell from "./views/shell.js";
import { SAMPLE, changed, controller, current } from "./store.js";

const VIEWS = {
  sync, tabs, status, side, preview, empty, shell,
  "shell-empty": { render: shell.renderEmpty },
  "crumb-menu": { init: tabs.initMenu, render: tabs.renderMenu, close: tabs.closeMenu },
  "snippet-delete": {
    init: snippetsView.initDeletePopup,
    render: snippetsView.renderDeletePopup,
    close: snippetsView.closeDeletePopup,
  },
  enhance: {
    init: snippetsView.initEnhancePopup,
    render: snippetsView.renderEnhancePopup,
    close: snippetsView.closeEnhancePopup,
  },
  model: {
    init: modelView.init,
    render: modelView.render,
    close: modelView.close,
  },
};

const copyOf = (role, isCheck) => ({
  role,
  checking: isCheck,
  own: {},
  get editor() { return isCheck ? SAMPLE : current(); },
  call: (request) => controller().call(request),
  command: (name) => controller().command(name),
  panel: (action) => controller().panel(action),
  queue: (action) => controller().queue(action),
  navigate: (action) => controller().navigate(action),
  snippets: (action) => controller().snippets(action),
  enhance: (action) => controller().enhance(action),
  chat: (action) => controller().chat(action),
  model: (action) => controller().model(action),
});

export default class NvimEditor extends View {
  init(_props, cx) {
    const isCheck = checking();
    // The check loads the mod without a layout: it draws each role one time.
    const roles = isCheck ? Object.keys(VIEWS) : [props()?.role].filter((role) => Object.hasOwn(VIEWS, role));
    this.copies = roles.map((role) => copyOf(role, isCheck));
    for (const copy of this.copies) VIEWS[copy.role].init?.(copy, cx);
    if (isCheck || !roles.length) return;
    cx.spawn(async (cx) => {
      for (;;) {
        await changed();
        for (const copy of this.copies) VIEWS[copy.role].sync?.(copy, cx);
        cx.notify();
      }
    });
  }

  async close(cx) {
    await Promise.all(this.copies.map((copy) => VIEWS[copy.role].close?.(copy, cx)));
  }

  render(cx) {
    const drawn = this.copies.map((copy) => VIEWS[copy.role].render(copy, cx));
    if (drawn.length === 1) return drawn[0];
    return drawn.length ? v_flex().size_full().children(drawn) : div();
  }
}
