// node --test mods-local/owner-rail/
// Tests only behavioral invariants:
// 1. Button actions send once with bound context of a shown surface; ChoicePicker and TextField changes send nothing; hidden-surface Button callbacks send nothing.
// 2. Rail sizes to content up to 600 px (bounded by window height and zoom), suppresses duplicate resizes, collapses to 0 px on zero surfaces or closed socket, and shows a notice when close is unconfirmed.
// 3. Hot-reload link ownership is scoped by block id, waits for confirmed close of the old link before dialing, and never dials on unconfirmed close;
//    after a live layout switch, the new view dials from its own work, and a timer that the host refuses dials nothing.
// 4. Space filtering and multi-surface behavior preserve drafts across space switches.
// 5. Pending sends stay open past 30 s without dropping picks or drafts, block second presses on that surface, clear only on a frame for that surface, and only owner Reconnect drops, confirms close, and dials once.
// 6. Short windows reserve terminal height and unpin the header when the scroll body would be too small.
// 7. A question row gets a risk badge only in the producer, bracket and legacy forms, never from prose.
// 8. A card is marked closed only when its terminal is proven ended; the owner's Dismiss hides only that card, sends nothing,
//    holds across a reconnect, and ends when the terminal is live again or the producer deletes the surface.
// 9. A press on an empty place of the left column (or a legacy body) focuses the first drawn live editor of this draw;
//    a press on a control is left to the control and not stopped.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { A2UI_BASIC_CATALOG } from "../../_lib/a2ui/a2ui-core.js";
import { actionMessage } from "../../_lib/a2ui/surfaces.js";
import { CLOSE_DEADLINE, Link } from "../../_lib/a2ui/transport.js";
import { surfaceTree } from "../../_lib/a2ui/tree.js";
import {
  ACTION_STALE_MS,
  CLOSED_PX,
  DEFAULT_ADDRESS,
  MIN_OPEN_PX,
  MIN_TERMINAL_PX,
  NARROW_WIDTH_PX,
  Rail,
  isNarrowRail,
  layoutVerticalOverhead,
  railHeight,
  shownKey,
  startOf,
  terminalState,
  visibleSurfaces,
  windowHeightBounds,
} from "../rail.js";

// Lightweight gpui-kit / gpui-base element stubs so Node tests can load two-column.js directly
// and invoke real `.on_click` callbacks on the built elements; empty herdr / websocket stubs load main.js.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (["gpui-kit", "gpui-base", "herdr", "websocket"].includes(specifier)) {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:gpui-kit") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function div() {
            const node = { _id: null, _onClick: null, _onMouseDown: null, _children: [], _calls: [] };
            const proxy = new Proxy(node, {
              get(target, prop) {
                if (prop in target) return target[prop];
                if (prop === "id") return (v) => { target._id = v; return proxy; };
                if (prop === "on_click") return (fn) => { target._onClick = fn; return proxy; };
                if (prop === "on_mouse_down") return (button, fn) => {
                  if (button === "left" && target._onMouseDown) throw new Error("two left press handlers on one element");
                  if (button === "left") target._onMouseDown = fn;
                  return proxy;
                };
                if (prop === "child") return (c) => { if (c !== null && c !== undefined) target._children.push(c); return proxy; };
                if (prop === "children") return (arr) => { if (Array.isArray(arr)) target._children.push(...arr.filter((c) => c !== null && c !== undefined)); return proxy; };
                if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
                return (...args) => { target._calls.push([prop, args]); return proxy; };
              },
            });
            return proxy;
          }
          export class View {}
        `,
      };
    }
    if (url === "stub:gpui-base") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import { div } from "gpui-kit";
          export const v_flex = () => div();
          export const h_flex = () => div();
          const widget = { new: () => div() };
          export const Input = widget;
          export const Textarea = widget;
          export const Slider = widget;
          export const SliderTrack = { new: () => Object.assign(div(), { _widget: "SliderTrack" }) };
          export const SliderIndicator = widget;
          export const SliderThumb = widget;
          export const Tabs = widget;
          export const Tab = widget;
          export const InputState = widget, SliderState = widget, TextareaState = widget;
        `,
      };
    }
    // The names that main.js and look.js import; the tests call only settings().
    if (url === "stub:herdr") {
      const source = "export const agents = {}, checking = {}, closeOverlay = () => {}, focused = {}, hc = async () => ({ code: 1, stdout: '', stderr: '' }),"
        + " layout = {}, machines = {}, openOverlay = () => 'ov-1', panes = {}, props = {}, run = {}, setShared = () => {}, shared = () => null,"
        + " spaces = {}, terminals = {}, theme = {}, window = {}, settings = () => ({});";
      return { format: "module", shortCircuit: true, source };
    }
    if (url === "stub:websocket") return { format: "module", shortCircuit: true, source: "export class WebSocket {}" };
    return nextLoad(url, context);
  },
});

const { buildTwoColumnView, splitQuestionText, splitTwoColumnTree } = await import("../two-column.js");
const { drawNode } = await import("../../_lib/a2ui/draw.js");
const { default: OwnerRail } = await import("../main.js");

const msg = (kind, surfaceId, body = {}) => ({ version: "1.0", [kind]: { surfaceId, ...body } });
const frame = (...messages) => JSON.stringify(messages.length === 1 ? messages[0] : messages);

function makeEditors(wire = (state) => state) {
  const made = [];
  const focused = [];
  const make = (spec, entry) => {
    let value = spec.value;
    let range = { start: 0, end: 0 };
    const listeners = new Map();
    const editor = {
      spec,
      entry,
      released: false,
      focusCalls: 0,
      on: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(fn);
      },
      emit: (event, arg, cx) => {
        for (const fn of listeners.get(event) ?? []) fn(arg, cx);
      },
      value: () => value,
      set_value: (next) => { value = next; },
      type: (next) => { value = next; },
      release: () => { editor.released = true; return true; },
      selected_range: () => range,
      set_selected_range: (next) => { range = next; },
      focus: () => { editor.focusCalls += 1; focused.push(entry.componentId); },
    };
    wire(editor, spec, entry);
    made.push(editor);
    return editor;
  };
  return { made, make, focused };
}

function fakeCx() {
  const pending = [];
  let notifies = 0;
  const cx = {
    notify: () => { notifies += 1; },
    spawn: (fn) => {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const done = gate.then(() => fn(cx));
      pending.push({ release, done });
      return done;
    },
    async drain() {
      while (pending.length > 0) {
        const next = pending.shift();
        next.release();
        await next.done;
      }
    },
    get notifies() { return notifies; },
  };
  return cx;
}

function eventGate() {
  const waiters = [];
  const ping = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].pred()) {
        const [{ resolve }] = waiters.splice(i, 1);
        resolve();
      }
    }
  };
  const until = (pred) => (pred() ? Promise.resolve() : new Promise((resolve) => waiters.push({ pred, resolve })));
  return { ping, until };
}

function manualDeadlines(gate) {
  const pending = [];
  const deadline = (ms) => {
    const entry = { ms, cancelled: false, fire: null };
    const p = new Promise((resolve) => { entry.fire = resolve; });
    p.cancel = () => { entry.cancelled = true; };
    pending.push(entry);
    gate.ping();
    return p;
  };
  return {
    deadline,
    active: () => pending.filter((entry) => !entry.cancelled),
    fireNext() {
      while (pending.length > 0) {
        const entry = pending.shift();
        if (!entry.cancelled) {
          entry.fire();
          return entry.ms;
        }
      }
      return null;
    },
  };
}

function taskSurface(surfaceId, taskId, initialNote = "") {
  return msg("createSurface", surfaceId, {
    catalogId: A2UI_BASIC_CATALOG,
    components: [
      { id: "root", component: "Row", children: ["card1"] },
      { id: "card1", component: "Card", weight: 3, child: "col1" },
      { id: "col1", component: "Column", children: ["pick", "note", "submit"] },
      {
        id: "pick",
        component: "ChoicePicker",
        label: "Pick",
        variant: "mutuallyExclusive",
        value: { "@path": "/pick" },
        options: [
          { label: "Approve", value: "approve" },
          { label: "Hold", value: "hold" },
        ],
      },
      { id: "note", component: "TextField", label: "Note", value: { "@path": "/note" } },
      {
        id: "submit",
        component: "Button",
        child: "submitLabel",
        variant: "primary",
        action: {
          event: {
            name: "submit",
            context: {
              taskId,
              pick: { "@path": "/pick" },
              note: { "@path": "/note" },
            },
          },
        },
      },
      { id: "submitLabel", component: "Text", text: "Submit" },
    ],
    dataModel: { pick: ["approve"], note: initialNote, secret: "must-not-send" },
  });
}

function twoColumnTaskSurface(surfaceId = "owner-tasks:t17g", { other = "" } = {}) {
  const baseContext = (extra = {}) => ({
    coordinator: "t17g",
    revision: 4,
    focusedLabel: "A",
    focusedRevision: 4,
    other: { "@path": "/focused/other" },
    ...extra,
  });
  return msg("createSurface", surfaceId, {
    catalogId: A2UI_BASIC_CATALOG,
    components: [
      {
        id: "root",
        component: "Column",
        "@metadata": { extensions: { owner_rail_layout: "two-column" } },
        children: ["header", "status_line", "body"],
      },
      { id: "header", component: "Row", justify: "spaceBetween", align: "center", children: ["header_left", "header_right"] },
      { id: "header_left", component: "Row", align: "center", children: ["hdr_title", "hdr_coord"] },
      { id: "hdr_title", component: "Text", variant: "h5", text: "Owner tasks" },
      { id: "hdr_coord", component: "Text", variant: "caption", text: "coordinator · t17g" },
      { id: "header_right", component: "Row", align: "center", children: ["hdr_progress", "btn_send", "btn_close"] },
      { id: "hdr_progress", component: "Text", variant: "caption", text: "1 of 3 answered" },
      {
        id: "btn_send",
        component: "Button",
        variant: "primary",
        child: "btn_send_label",
        action: { event: { name: "send", context: baseContext() } },
      },
      { id: "btn_send_label", component: "Text", text: "Send 1 answers" },
      {
        id: "btn_close",
        component: "Button",
        child: "btn_close_label",
        action: { event: { name: "close", context: baseContext() } },
      },
      { id: "btn_close_label", component: "Text", text: "Close" },
      { id: "status_line", component: "Text", variant: "caption", text: "" },
      { id: "body", component: "Row", children: ["left", "right"] },
      { id: "left", component: "Column", children: ["focused_text", "answers", "focused_other"] },
      { id: "focused_text", component: "Text", text: "[A] Send the report to the team and file the paper copy, or wait." },
      { id: "answers", component: "Row", children: ["answer_done", "answer_not_now", "answer_ask_another_way"] },
      {
        id: "answer_done",
        component: "Button",
        variant: "primary",
        child: "answer_done_label",
        action: { event: { name: "choose", context: baseContext({ targetLabel: "A", optionId: "done" }) } },
      },
      { id: "answer_done_label", component: "Text", text: "✓ Done" },
      {
        id: "answer_not_now",
        component: "Button",
        child: "answer_not_now_label",
        action: { event: { name: "choose", context: baseContext({ targetLabel: "A", optionId: "not_now" }) } },
      },
      { id: "answer_not_now_label", component: "Text", text: "Not now" },
      {
        id: "answer_ask_another_way",
        component: "Button",
        child: "answer_ask_another_way_label",
        action: { event: { name: "choose", context: baseContext({ targetLabel: "A", optionId: "ask_another_way" }) } },
      },
      { id: "answer_ask_another_way_label", component: "Text", text: "Ask the coordinator for another way" },
      {
        id: "focused_other",
        component: "TextField",
        label: "Other answer",
        placeholder: "Other answer",
        value: { "@path": "/focused/other" },
      },
      { id: "right", component: "Column", children: ["row_A", "row_B", "row_C"] },
      {
        id: "row_A",
        component: "Row",
        "@metadata": { extensions: { owner_rail_focused: true } },
        children: ["toggle_A", "focus_A", "chip_A"],
      },
      {
        id: "toggle_A",
        component: "Button",
        "@metadata": { extensions: { owner_rail_role: "check", owner_rail_checked: true } },
        child: "toggle_A_label",
        action: { event: { name: "toggle", context: baseContext({ targetLabel: "A" }) } },
      },
      { id: "toggle_A_label", component: "Text", text: "[x]" },
      {
        id: "focus_A",
        component: "Button",
        variant: "borderless",
        "@metadata": { extensions: { owner_rail_role: "row-text" } },
        child: "focus_A_label",
        action: { event: { name: "focus", context: baseContext({ targetLabel: "A" }) } },
      },
      { id: "focus_A_label", component: "Text", text: "[A] Send the report to the team and file the paper copy, or wait." },
      { id: "chip_A", component: "Text", variant: "caption", text: "Done" },
      {
        id: "row_B",
        component: "Row",
        children: ["toggle_B", "focus_B", "chip_B"],
      },
      {
        id: "toggle_B",
        component: "Button",
        "@metadata": { extensions: { owner_rail_role: "check", owner_rail_checked: false } },
        child: "toggle_B_label",
        action: { event: { name: "toggle", context: baseContext({ targetLabel: "B" }) } },
      },
      { id: "toggle_B_label", component: "Text", text: "[ ]" },
      {
        id: "focus_B",
        component: "Button",
        variant: "borderless",
        "@metadata": { extensions: { owner_rail_role: "row-text" } },
        child: "focus_B_label",
        action: { event: { name: "focus", context: baseContext({ targetLabel: "B" }) } },
      },
      { id: "focus_B_label", component: "Text", text: "[B] Approve the restart of herdr-core for the draft hold fix, or wait." },
      { id: "chip_B", component: "Text", variant: "caption", text: "" },
      {
        id: "row_C",
        component: "Row",
        children: ["toggle_C", "focus_C", "chip_C"],
      },
      {
        id: "toggle_C",
        component: "Button",
        "@metadata": { extensions: { owner_rail_role: "check", owner_rail_checked: false } },
        child: "toggle_C_label",
        action: { event: { name: "toggle", context: baseContext({ targetLabel: "C" }) } },
      },
      { id: "toggle_C_label", component: "Text", text: "[ ]" },
      {
        id: "focus_C",
        component: "Button",
        variant: "borderless",
        "@metadata": { extensions: { owner_rail_role: "row-text" } },
        child: "focus_C_label",
        action: { event: { name: "focus", context: baseContext({ targetLabel: "C" }) } },
      },
      { id: "focus_C_label", component: "Text", text: "[C] Rate the Compare session in the page." },
      { id: "chip_C", component: "Text", variant: "caption", text: "" },
    ],
    dataModel: { focused: { other } },
  });
}

function makeSpacesContext(activeSpaceId, defs) {
  const spaces = [];
  const panes = [];
  for (const def of defs) {
    const tabId = `${def.id}-tab1`;
    spaces.push({
      id: def.id,
      machine: def.machine ?? null,
      active: def.id === activeSpaceId,
      tabs: [{ id: tabId, active: true }],
    });
    for (const terminal of def.terminals ?? []) {
      panes.push({ pane: `${tabId}-${terminal}`, terminal, tab: tabId });
    }
  }
  return {
    spaces,
    panes,
    agents: [],
    focused: activeSpaceId ? { space: activeSpaceId, tab: `${activeSpaceId}-tab1` } : null,
  };
}

function fakeSocket({ holdClose = false, hangClose = false } = {}) {
  const incoming = [];
  const waiters = [];
  const writes = [];
  let closed = false;
  let closeCalled = false;
  let closeError = null;
  let releaseClose = null;
  const closeWait = holdClose ? new Promise((resolve) => { releaseClose = resolve; }) : Promise.resolve();
  return {
    writes,
    get closeCalled() { return closeCalled; },
    push(data) {
      if (waiters.length > 0) waiters.shift().resolve(data);
      else incoming.push(data);
    },
    drop(reason = "WebSocket closed by peer") {
      closed = true;
      closeError = new Error(reason);
      while (waiters.length > 0) waiters.shift().reject(closeError);
    },
    read() {
      if (incoming.length > 0) return Promise.resolve(incoming.shift());
      if (closed) return Promise.reject(closeError);
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
    async write(text) {
      writes.push(JSON.parse(text));
    },
    close() {
      closeCalled = true;
      if (hangClose) return new Promise(() => {});
      if (holdClose) return closeWait.then(() => { this.drop("WebSocket connection is closed"); });
      this.drop("WebSocket connection is closed");
      return Promise.resolve();
    },
    finishClose() {
      releaseClose?.();
    },
  };
}

test("startOf defaults to loopback port 18766, wires the loopback guard, and reads props.block only", () => {
  let reads = 0;
  const check = startOf(true, () => { reads += 1; return { address: "ws://192.0.2.10/", block: "owner-rail", machine: "server-1" }; });
  assert.equal(check.kind, "check");
  assert.equal(check.block, null);
  assert.equal(check.machine, null);
  assert.equal(reads, 0, "checking reads no prop");

  const defaulted = startOf(false, () => ({ block: "owner-rail" }));
  assert.equal(defaulted.kind, "connect");
  assert.equal(defaulted.url, "ws://127.0.0.1:18766/a2ui");
  assert.equal(defaulted.block, "owner-rail");
  assert.equal(defaulted.machine, null);
  assert.equal(DEFAULT_ADDRESS, "ws://127.0.0.1:18766/a2ui");

  const explicit = startOf(false, () => ({ address: "ws://localhost:19000/a2ui", block: "rail-a", machine: "server-1" }));
  assert.equal(explicit.kind, "connect");
  assert.equal(explicit.url, "ws://localhost:19000/a2ui");
  assert.equal(explicit.block, "rail-a");
  assert.equal(explicit.machine, "server-1");

  assert.equal(startOf(false, () => ({})).block, null, "absent block stays null");
  assert.equal(startOf(false, () => ({ block: "" })).block, null, "empty block stays null");
  assert.equal(startOf(false, () => ({ machine: "bad/machine" })).machine, null, "invalid machine stays null");

  const refusedHost = startOf(false, () => ({ address: "ws://192.0.2.10:18766/a2ui", block: "owner-rail" }));
  assert.equal(refusedHost.kind, "refused");
  assert.equal(refusedHost.block, "owner-rail");

  const refusedNull = startOf(false, () => ({ address: null, block: "owner-rail" }));
  assert.equal(refusedNull.kind, "refused");
});

test("visibleSurfaces filters by active space, shows legacy/unknown/bad-ID surfaces everywhere, and qualifies with machine", () => {
  const localContext = makeSpacesContext("s1", [
    { id: "s1", terminals: ["t1"] },
    { id: "s2", terminals: ["t2"] },
  ]);
  const localSurfaces = [
    { id: "owner-tasks:t1", token: 1 },
    { id: "owner-tasks:t2", token: 2 },
    { id: "owner-tasks", token: 3 },
    { id: "owner-tasks:t-missing", token: 4 },
    { id: "owner-tasks:", token: 5 },
    { id: "owner-tasks:a:b", token: 6 },
    { id: "owner-tasks:server-1/t2", token: 7 },
    { id: "owner-tasks:bad id", token: 8 },
  ];
  assert.deepEqual(
    visibleSurfaces(localSurfaces, localContext, null).map((s) => s.id),
    [
      "owner-tasks:t1",
      "owner-tasks",
      "owner-tasks:t-missing",
      "owner-tasks:",
      "owner-tasks:a:b",
      "owner-tasks:server-1/t2",
      "owner-tasks:bad id",
    ],
  );

  const remoteContext = makeSpacesContext("server-1/s1", [
    { id: "s1", terminals: ["t1", "t2"] },
    { id: "server-1/s1", machine: "server-1", terminals: ["server-1/t1"] },
    { id: "server-1/s2", machine: "server-1", terminals: ["server-1/t2"] },
  ]);
  const remoteSurfaces = [
    { id: "owner-tasks:t1", token: 10 },
    { id: "owner-tasks:t2", token: 11 },
    { id: "owner-tasks", token: 12 },
    { id: "owner-tasks:t99", token: 13 },
    { id: "owner-tasks:bad/id", token: 14 },
  ];
  assert.deepEqual(
    visibleSurfaces(remoteSurfaces, remoteContext, "server-1").map((s) => s.id),
    ["owner-tasks:t1", "owner-tasks", "owner-tasks:t99", "owner-tasks:bad/id"],
  );

  const onLocalSpace = makeSpacesContext("s1", [
    { id: "s1", terminals: ["t1", "t2"] },
    { id: "server-1/s1", machine: "server-1", terminals: ["server-1/t1"] },
    { id: "server-1/s2", machine: "server-1", terminals: ["server-1/t2"] },
  ]);
  assert.deepEqual(
    visibleSurfaces(remoteSurfaces, onLocalSpace, "server-1").map((s) => s.id),
    ["owner-tasks", "owner-tasks:t99", "owner-tasks:bad/id"],
  );

  const noShownSpace = makeSpacesContext(null, [
    { id: "s1", terminals: ["t1"] },
    { id: "s2", terminals: ["t2"] },
  ]);
  assert.deepEqual(
    visibleSurfaces([{ id: "owner-tasks:t1", token: 1 }, { id: "owner-tasks:t2", token: 2 }], noShownSpace, null).map((s) => s.id),
    ["owner-tasks:t1", "owner-tasks:t2"],
  );
});

test("dispatch boundary: ChoicePicker and TextField changes send nothing; hidden surface A button sends nothing after space switch; shown surface button sends once", async () => {
  let rail;
  let activeSpace = "s1";
  const spacesDef = [
    { id: "s1", terminals: ["t1"] },
    { id: "s2", terminals: ["t2"] },
  ];
  const { made, make } = makeEditors((state, spec, entry) => rail.wireEditor(state, spec, entry));
  rail = new Rail({
    block: "owner-rail",
    makeEditor: make,
    readContext: () => makeSpacesContext(activeSpace, spacesDef),
  });
  const sent = [];
  const link = {
    url: DEFAULT_ADDRESS,
    send: async (message) => { sent.push(message); return { ok: true }; },
    stop: async () => ({ closed: true }),
  };
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();

  const cx = fakeCx();
  rail.onFrame(frame(taskSurface("owner-tasks:t1", "task-a", "old")));
  rail.onFrame(frame(taskSurface("owner-tasks:t2", "task-b", "")));
  const surfaceA = rail.shownSurfaces()[0];
  assert.equal(surfaceA.id, "owner-tasks:t1");
  const genA = surfaceA.generation;
  const handlersA = rail.surfaceHandlers(surfaceA);

  handlersA.onButton("submit", genA, cx);
  activeSpace = "s2";
  assert.equal(rail.shownSurfaces()[0].id, "owner-tasks:t2");
  assert.ok(rail.surfaces.current("owner-tasks:t1", surfaceA.token, genA));

  await cx.drain();
  assert.equal(sent.length, 0, "queued Button callback for hidden surface A must send nothing");

  handlersA.onButton("submit", genA, cx);
  await cx.drain();
  assert.equal(sent.length, 0, "captured Button callback for hidden surface A must send nothing");

  const surfaceB = rail.shownSurfaces()[0];
  rail.surfaceHandlers(surfaceB).onPick("pick", "hold", surfaceB.generation, cx);
  assert.equal(sent.length, 0, "ChoicePicker change must not send");

  const noteEditor = made.find((editor) => editor.entry.surfaceId === "owner-tasks:t2" && editor.entry.componentId === "note");
  assert.ok(noteEditor);
  noteEditor.emit("focus");
  noteEditor.type("ship after check");
  noteEditor.emit("change", null, cx);
  assert.equal(sent.length, 0, "TextField change must not send");

  rail.surfaceHandlers(surfaceB).onButton("submit", surfaceB.generation, cx);
  await cx.drain();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].version, "1.0");
  assert.equal(sent[0].action.name, "submit");
  assert.equal(sent[0].action.surfaceId, "owner-tasks:t2");
  assert.equal(sent[0].action.sourceComponentId, "submit");
  assert.deepEqual({ ...sent[0].action.context }, {
    taskId: "task-b",
    pick: ["hold"],
    note: "ship after check",
  });
});

test("two surfaces in one space both show in creation order, accept buttons and resizes, survive space switches, and deleting one leaves the other", async () => {
  let rail;
  let activeSpace = "s1";
  const spacesDef = [
    { id: "s1", terminals: ["t1a", "t1b"] },
    { id: "s3", terminals: ["t3"] },
  ];
  const calls = [];
  const { made, make } = makeEditors((state, spec, entry) => rail.wireEditor(state, spec, entry));
  rail = new Rail({
    block: "owner-rail",
    makeEditor: make,
    run: (name, args) => calls.push([name, args]),
    readContext: () => makeSpacesContext(activeSpace, spacesDef),
  });
  const sent = [];
  const link = {
    url: DEFAULT_ADDRESS,
    send: async (message) => { sent.push(message); return { ok: true }; },
    stop: async () => ({ closed: true }),
  };
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();

  const cx = fakeCx();
  rail.onFrame(frame(taskSurface("owner-tasks:t1a", "task-1a", "")));
  rail.onFrame(frame(taskSurface("owner-tasks:t1b", "task-1b", "")));

  const shown = rail.shownSurfaces();
  assert.deepEqual(shown.map((s) => s.id), ["owner-tasks:t1a", "owner-tasks:t1b"]);
  assert.equal(rail.unpinSurface(shown[0].token), false);

  const pairKey = shownKey(shown);
  rail.setContentHeight(410, pairKey);
  assert.equal(calls.at(-1)[1].px, 410);

  const editor1a = made.find((e) => e.entry.surfaceId === "owner-tasks:t1a" && e.entry.componentId === "note");
  assert.ok(editor1a);
  editor1a.emit("focus");
  editor1a.type("keep across spaces");
  editor1a.emit("change", null, cx);

  activeSpace = "s3";
  assert.deepEqual(rail.syncContext(makeSpacesContext(activeSpace, spacesDef)), []);
  assert.equal(calls.at(-1)[1].px, 0);
  assert.equal(editor1a.released, false, "editor survives while hidden in another space");

  activeSpace = "s1";
  const back = rail.syncContext(makeSpacesContext(activeSpace, spacesDef));
  assert.deepEqual(back.map((s) => s.id), ["owner-tasks:t1a", "owner-tasks:t1b"]);
  assert.equal(editor1a.value(), "keep across spaces");

  rail.surfaceHandlers(back[0]).onButton("submit", back[0].generation, cx);
  await cx.drain();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action.surfaceId, "owner-tasks:t1a");
  assert.equal(sent[0].action.context.note, "keep across spaces");

  rail.onFrame(frame(msg("deleteSurface", "owner-tasks:t1a")));
  const remaining = rail.shownSurfaces();
  assert.deepEqual(remaining.map((s) => s.id), ["owner-tasks:t1b"]);
  assert.equal(rail.unpinSurface(remaining[0].token), true);
});

test("rail sizes to content up to 600, suppresses unchanged resizes, releases editors on close, and shows a notice on unconfirmed close", async () => {
  assert.equal(railHeight(10), MIN_OPEN_PX);
  assert.equal(railHeight(40), 40, "a one-line surface gets a rail that fits it");

  const gate = eventGate();
  const calls = [];
  const takeCalls = () => calls.splice(0, calls.length);
  const { made, make } = makeEditors();
  const rail = new Rail({
    block: "owner-rail",
    makeEditor: make,
    run: (name, args) => { calls.push([name, args]); gate.ping(); },
  });

  // While closed, a frame or height report must never expand the rail.
  rail.onState({ kind: "closed", reason: "offline", wait: 2000 });
  assert.equal(rail.heightPx, 0);
  takeCalls();
  rail.onFrame(frame(taskSurface("owner-tasks:t0", "t0")));
  rail.setContentHeight(300);
  assert.equal(takeCalls().length, 0, "no expand while link is closed");

  const sockets = [];
  let wakeSleep = null;
  const deadlines = manualDeadlines(gate);
  const link = new Link(DEFAULT_ADDRESS, {
    connect: async () => {
      const sock = fakeSocket({ hangClose: sockets.length === 1 });
      sockets.push(sock);
      gate.ping();
      return sock;
    },
  });
  rail.attachLink(link);
  const running = rail.runLink(link, {
    sleep: () => new Promise((resolve) => { wakeSleep = resolve; gate.ping(); }),
    deadline: deadlines.deadline,
    notify: () => gate.ping(),
  });

  await gate.until(() => sockets.length === 1 && rail.open && rail.state.kind === "connected");
  assert.equal(takeCalls().length, 0);

  sockets[0].push(frame(taskSurface("owner-tasks:t1", "t1", "old")));
  await gate.until(() => rail.shownSurfaces()[0]?.id === "owner-tasks:t1");
  assert.equal(takeCalls().length, 0, "waits for post-layout content height");

  rail.setContentHeight(310);
  assert.equal(rail.heightPx, 310);
  takeCalls();

  rail.setContentHeight(310);
  assert.equal(takeCalls().length, 0, "unchanged height sends no second resize");

  rail.setContentHeight(520);
  assert.equal(rail.heightPx, 520);

  rail.setContentHeight(680);
  assert.equal(rail.heightPx, 600);
  takeCalls();
  rail.setContentHeight(760);
  assert.equal(takeCalls().length, 0, "still clamped at 600 sends no second resize");

  rail.setContentHeight(220);
  assert.equal(rail.heightPx, 220);

  sockets[0].push(frame(msg("deleteSurface", "owner-tasks:t1")));
  await gate.until(() => rail.shownSurfaces().length === 0);
  assert.equal(rail.heightPx, 0);

  sockets[0].push(frame(taskSurface("owner-tasks:t1", "t1", "draft")));
  await gate.until(() => rail.shownSurfaces()[0]?.id === "owner-tasks:t1");
  rail.setContentHeight(280);
  assert.equal(rail.heightPx, 280);
  const firstEditors = [...made];

  // Socket close drops surfaces, releases retained editors, and collapses to 0 px.
  sockets[0].drop("server restarted");
  await gate.until(() => rail.state.kind === "closed" && wakeSleep !== null);
  assert.equal(rail.shownSurfaces().length, 0);
  assert.equal(rail.heightPx, 0);
  assert.ok(firstEditors.every((editor) => editor.released), "socket close releases editors");

  // Reconnect starts empty, and reusing the same surface ID accepts fresh data without collision.
  const wake = wakeSleep;
  wakeSleep = null;
  wake();
  await gate.until(() => sockets.length === 2 && rail.open);
  assert.equal(rail.shownSurfaces().length, 0);
  assert.equal(rail.heightPx, 0);

  sockets[1].push(frame(taskSurface("owner-tasks:t1", "t1-fresh", "fresh")));
  await gate.until(() => rail.shownSurfaces()[0]?.data.note === "fresh");
  rail.setContentHeight(350);
  assert.equal(rail.heightPx, 350);

  // Unconfirmed close ends in failed state with a plain notice and does not sit collapsed silently.
  sockets[1].drop("peer hung");
  await gate.until(() => deadlines.active().length > 0);
  deadlines.fireNext();
  await running;
  assert.equal(rail.state.kind, "failed");
  assert.equal(rail.shownSurfaces().length, 0);
  assert.ok(typeof rail.notice === "string" && rail.notice.length > 0, "unconfirmed close shows a plain line");
  assert.ok(rail.heightPx > 0, "rail does not sit collapsed with no word on unconfirmed close");
});

test("hot-reload registry is scoped by block id, waits for confirmed close before dialing, and shows a notice if close is unconfirmed", async () => {
  const registry = new Map();
  const gate = eventGate();
  const calls = [];
  const takeCalls = () => calls.splice(0, calls.length);

  // Two distinct blocks sharing one runtime and URL do not stop each other.
  const sockA = fakeSocket();
  const sockB = fakeSocket();
  const railA = new Rail({ block: "rail-a", run: (n, a) => { calls.push([n, a]); gate.ping(); } });
  const railB = new Rail({ block: "rail-b", run: (n, a) => { calls.push([n, a]); gate.ping(); } });
  const linkA = new Link(DEFAULT_ADDRESS, { connect: async () => sockA });
  const linkB = new Link(DEFAULT_ADDRESS, { connect: async () => sockB });
  railA.attachLink(linkA, registry);
  const runA = railA.runLink(linkA, { sleep: () => new Promise(() => {}), notify: () => gate.ping() });
  await gate.until(() => railA.open && railA.state.kind === "connected");

  railB.attachLink(linkB, registry);
  const runB = railB.runLink(linkB, { sleep: () => new Promise(() => {}), notify: () => gate.ping() });
  await gate.until(() => railB.open && railB.state.kind === "connected");
  assert.equal(sockA.closeCalled, false, "second block with same URL must not close first block's socket");
  await railA.close();
  await railB.close();
  await Promise.all([runA, runB]);
  takeCalls();

  // Hot reload of the same block: replacement must NOT dial until the old link is confirmed closed.
  const oldSocket = fakeSocket({ holdClose: true });
  const newSocket = fakeSocket();
  let newConnects = 0;
  const oldRail = new Rail({ block: "owner-rail", run: (n, a) => { calls.push([n, a]); gate.ping(); } });
  const oldLink = new Link(DEFAULT_ADDRESS, { connect: async () => oldSocket });
  oldRail.attachLink(oldLink, registry);
  const oldRun = oldRail.runLink(oldLink, { sleep: () => new Promise(() => {}), notify: () => gate.ping() });
  await gate.until(() => oldRail.open && oldRail.state.kind === "connected");
  oldSocket.push(frame(taskSurface("owner-tasks:t1", "t1")));
  await gate.until(() => oldRail.shownSurfaces()[0]?.id === "owner-tasks:t1");
  const oldSurface = oldRail.shownSurfaces()[0];

  const newDeadlines = manualDeadlines(gate);
  const newRail = new Rail({ block: "owner-rail", run: (n, a) => { calls.push([n, a]); gate.ping(); } });
  const newLink = new Link(DEFAULT_ADDRESS, {
    connect: async () => {
      newConnects += 1;
      gate.ping();
      return newSocket;
    },
  });
  newRail.attachLink(newLink, registry);
  const newRun = newRail.runLink(newLink, {
    sleep: () => new Promise(() => {}),
    deadline: newDeadlines.deadline,
    notify: () => gate.ping(),
  });

  // Replacement starts stopping oldLink and waits for close confirmation without dialing yet.
  await gate.until(() => oldSocket.closeCalled);
  assert.equal(newConnects, 0, "new link must not dial before old link is confirmed closed");

  // A late height report from the replaced rail sends no layout.resize.
  takeCalls();
  oldRail.setContentHeight(400, oldSurface.token);
  assert.equal(takeCalls().length, 0, "height report from replaced rail must send no layout.resize");

  // Confirming the old close unblocks the replacement to dial once and take over cleanly.
  oldSocket.finishClose();
  await oldRun;
  await gate.until(() => newRail.open && newRail.state.kind === "connected");
  assert.equal(newConnects, 1);
  newSocket.push(frame(taskSurface("owner-tasks:t2", "t2")));
  await gate.until(() => newRail.shownSurfaces()[0]?.id === "owner-tasks:t2");
  newRail.setContentHeight(300);
  assert.equal(newRail.heightPx, 300);

  await newRail.close();
  await newRun;

  // Unconfirmed close across hot reload (including a chained reload): never dials and shows a plain notice.
  const hungSocket = fakeSocket({ hangClose: true });
  const hungRail = new Rail({ block: "owner-rail", run: (n, a) => { calls.push([n, a]); gate.ping(); } });
  const hungLink = new Link(DEFAULT_ADDRESS, { connect: async () => hungSocket });
  hungRail.attachLink(hungLink, registry);
  const hungRun = hungRail.runLink(hungLink, { sleep: () => new Promise(() => {}), notify: () => gate.ping() });
  await gate.until(() => hungRail.open && hungRail.state.kind === "connected");

  const reload2Deadlines = manualDeadlines(gate);
  let reload2Connects = 0;
  const reload2 = new Rail({ block: "owner-rail", run: (n, a) => { calls.push([n, a]); gate.ping(); } });
  const reload2Link = new Link(DEFAULT_ADDRESS, { connect: async () => { reload2Connects += 1; return fakeSocket(); } });
  reload2.attachLink(reload2Link, registry);
  const run2 = reload2.runLink(reload2Link, {
    sleep: () => new Promise(() => {}),
    deadline: reload2Deadlines.deadline,
    notify: () => gate.ping(),
  });
  await gate.until(() => reload2Deadlines.active().length > 0);
  reload2Deadlines.fireNext();
  await run2;
  assert.equal(reload2Connects, 0, "must not dial when old link close is unconfirmed");
  assert.equal(reload2.state.kind, "failed");
  assert.ok(typeof reload2.notice === "string" && reload2.notice.length > 0);
  assert.ok(reload2.heightPx > 0);

  // A third reload inherits the unretired handle from the registry and also refuses to dial while unconfirmed.
  const reload3Deadlines = manualDeadlines(gate);
  let reload3Connects = 0;
  const reload3 = new Rail({ block: "owner-rail", run: (n, a) => { calls.push([n, a]); gate.ping(); } });
  const reload3Link = new Link(DEFAULT_ADDRESS, { connect: async () => { reload3Connects += 1; return fakeSocket(); } });
  reload3.attachLink(reload3Link, registry);
  const run3 = reload3.runLink(reload3Link, {
    sleep: () => new Promise(() => {}),
    deadline: reload3Deadlines.deadline,
    notify: () => gate.ping(),
  });
  await gate.until(() => reload3Deadlines.active().length > 0);
  reload3Deadlines.fireNext();
  await run3;
  assert.equal(reload3Connects, 0, "chained reload must not bypass unretired socket");
  assert.ok(typeof reload3.notice === "string" && reload3.notice.length > 0);

  // Clean up hungRun (hungSocket never finishes close, so don't await hungRun).
  void hungRun;
});

test("rail never guesses a block id when props.block is absent", () => {
  const calls = [];
  const rail = new Rail({ block: null, run: (name, args) => calls.push([name, args]) });
  rail.onState({ kind: "connected" });
  rail.onOpen();
  rail.onFrame(frame(taskSurface("owner-tasks:t1", "t1")));
  rail.onFrame(frame(msg("deleteSurface", "owner-tasks:t1")));
  rail.onState({ kind: "failed", reason: "close timed out" });
  assert.deepEqual(calls, []);
});

test("unpinned state persists per live surface across space switches and clears on delete or socket close", () => {
  let activeSpace = "s1";
  const spacesDef = [
    { id: "s1", terminals: ["t1"] },
    { id: "s2", terminals: ["t2"] },
  ];
  const { make } = makeEditors();
  const rail = new Rail({
    block: "owner-rail",
    makeEditor: make,
    readContext: () => makeSpacesContext(activeSpace, spacesDef),
  });
  const link = { url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) };
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();

  rail.onFrame(frame(taskSurface("owner-tasks:t1", "task-a")));
  const tokenA = rail.shownSurfaces()[0].token;
  assert.equal(rail.isUnpinned(tokenA), false);
  assert.equal(rail.unpinSurface(tokenA), true);
  assert.equal(rail.isUnpinned(tokenA), true);

  activeSpace = "s2";
  rail.onFrame(frame(taskSurface("owner-tasks:t2", "task-b")));
  const tokenB = rail.shownSurfaces()[0].token;
  assert.equal(rail.isUnpinned(tokenB), false);
  rail.unpinSurface(tokenB);

  activeSpace = "s1";
  rail.onFrame(frame(msg("updateDataModel", "owner-tasks:t1", { path: "/note", value: "updated" })));
  assert.equal(rail.shownSurfaces()[0].token, tokenA);
  assert.equal(rail.isUnpinned(tokenA), true);

  rail.onFrame(frame(msg("deleteSurface", "owner-tasks:t1")));
  assert.equal(rail.isUnpinned(tokenA), false);
  assert.equal(rail.isUnpinned(tokenB), true);
  rail.onFrame(frame(taskSurface("owner-tasks:t1", "task-a-2")));
  const tokenA2 = rail.shownSurfaces()[0].token;
  assert.notEqual(tokenA2, tokenA);
  assert.equal(rail.isUnpinned(tokenA2), false);

  rail.onState({ kind: "closed", reason: "gone", wait: 2000 });
  assert.equal(rail.isUnpinned(tokenB), false);
});

test("pending send stays open past 30 s keeping picks and drafts, blocks second presses on that surface, and ends only on a frame for that surface", async () => {
  let nowMs = 1_000_000;
  const gate = eventGate();
  const deadlines = manualDeadlines(gate);
  const { made, make } = makeEditors((state, spec, entry) => rail.wireEditor(state, spec, entry));
  const rail = new Rail({
    block: "owner-rail",
    now: () => nowMs,
    makeEditor: make,
    run: () => gate.ping(),
  });

  const sockets = [];
  const makeLink = () => new Link(DEFAULT_ADDRESS, {
    connect: async () => {
      const sock = fakeSocket();
      sockets.push(sock);
      gate.ping();
      return sock;
    },
  });
  const registry = new Map();
  const initial = rail.attachLink(makeLink(), registry);
  const running = rail.runLink(initial, {
    makeLink,
    sleep: () => new Promise(() => {}),
    deadline: deadlines.deadline,
    notify: () => gate.ping(),
  });
  await gate.until(() => sockets.length === 1 && rail.open);

  const cx = fakeCx();
  sockets[0].push(frame(taskSurface("owner-tasks:t1", "task-1", "")));
  sockets[0].push(frame(taskSurface("owner-tasks:t2", "task-2", "")));
  await gate.until(() => rail.shownSurfaces().length === 2);

  const [s1, s2] = rail.shownSurfaces();
  rail.surfaceHandlers(s1).onPick("pick", "hold", s1.generation, cx);
  const editor1 = made.find((e) => e.entry.surfaceId === "owner-tasks:t1" && e.entry.componentId === "note");
  editor1.emit("focus");
  editor1.type("draft on t1");
  editor1.emit("change", null, cx);

  rail.surfaceHandlers(s2).onPick("pick", "hold", s2.generation, cx);
  const editor2 = made.find((e) => e.entry.surfaceId === "owner-tasks:t2" && e.entry.componentId === "note");
  editor2.emit("focus");
  editor2.type("draft on t2");
  editor2.emit("change", null, cx);

  // Press Submit on t1: enters sending state immediately.
  rail.surfaceHandlers(s1).onButton("submit", s1.generation, cx);
  await cx.drain();
  assert.equal(sockets[0].writes.length, 1);
  assert.ok(rail.pendingState(s1.token));
  assert.equal(rail.pendingState(s1.token).stale, false);
  assert.equal(rail.pendingState(s2.token), null);

  // Second press on t1 while pending sends nothing and records why.
  rail.surfaceHandlers(s1).onButton("submit", s1.generation, cx);
  await cx.drain();
  assert.equal(sockets[0].writes.length, 1, "second press on waiting surface must send nothing");
  assert.ok(rail.pendingState(s1.token).blocked, "second press records feedback");

  // Frame for another surface (t2) does not end t1's pending state.
  sockets[0].push(frame(msg("updateDataModel", "owner-tasks:t2", { path: "/secret", value: "touched" })));
  await gate.until(() => rail.shownSurfaces()[1]?.data.secret === "touched");
  assert.ok(rail.pendingState(s1.token), "frame for another surface must not clear t1 pending state");

  // Silence past 30 s marks t1 stale (offering Reconnect) without dropping any surface, pick, or typed draft.
  await gate.until(() => deadlines.active().length > 0);
  nowMs += ACTION_STALE_MS + 5_000;
  deadlines.fireNext();
  await gate.until(() => rail.pendingState(s1.token)?.stale === true);

  assert.equal(sockets.length, 1, "healthy silent send past 30 s must not close or redial");
  assert.equal(rail.shownSurfaces().length, 2, "no surface dropped on silence");
  assert.deepEqual(rail.shownSurfaces()[0].data.pick, ["hold"]);
  assert.equal(rail.shownSurfaces()[0].data.note, "draft on t1");
  assert.deepEqual(rail.shownSurfaces()[1].data.pick, ["hold"]);
  assert.equal(rail.shownSurfaces()[1].data.note, "draft on t2");
  assert.equal(editor1.released, false);
  assert.equal(editor2.released, false);

  // Second press while stale still sends nothing.
  rail.surfaceHandlers(s1).onButton("submit", s1.generation, cx);
  await cx.drain();
  assert.equal(sockets[0].writes.length, 1, "press while stale must send nothing");
  assert.ok(s1.notes.get("submit"), "blocked press records a note under the Button");

  // An in-place frame for t1 (not a delete) ends pending state and clears the blocked-press note under the Button.
  sockets[0].push(frame(msg("updateDataModel", "owner-tasks:t1", { path: "/secret", value: "ack" })));
  await gate.until(() => rail.shownSurfaces()[0]?.data.secret === "ack");
  assert.equal(rail.pendingState(s1.token), null, "in-place update for same surface must end pending state");
  assert.equal(s1.notes.get("submit"), undefined, "in-place update must clear the blocked-press note under the Button");

  // Deleting t1 removes it while keeping t2 and its draft intact.
  sockets[0].push(frame(msg("deleteSurface", "owner-tasks:t1")));
  await gate.until(() => rail.shownSurfaces().length === 1);
  assert.equal(rail.pendingState(s1.token), null);
  assert.equal(rail.shownSurfaces()[0].id, "owner-tasks:t2");
  assert.equal(rail.shownSurfaces()[0].data.note, "draft on t2");

  await rail.close();
  await running;
});

test("owner Reconnect stops unconditionally even if resize or notify throws, confirms close before dialing once, and shows a notice on unconfirmed close", async () => {
  const gate = eventGate();
  const deadlines = manualDeadlines(gate);
  let throwOnResize = false;
  let throwOnNotify = false;
  const rail = new Rail({
    block: "owner-rail",
    run: () => {
      gate.ping();
      if (throwOnResize) throw new Error("resize failed");
    },
  });

  const sockets = [];
  const makeLink = () => new Link(DEFAULT_ADDRESS, {
    connect: async () => {
      // First socket holds close so we prove no dial happens before confirmation.
      const sock = fakeSocket({ holdClose: sockets.length === 0, hangClose: sockets.length === 1 });
      sockets.push(sock);
      gate.ping();
      return sock;
    },
  });
  const registry = new Map();
  const initial = rail.attachLink(makeLink(), registry);
  const running = rail.runLink(initial, {
    makeLink,
    sleep: () => new Promise(() => {}),
    deadline: deadlines.deadline,
    notify: () => {
      gate.ping();
      if (throwOnNotify) throw new Error("notify failed");
    },
  });
  await gate.until(() => sockets.length === 1 && rail.open);

  sockets[0].push(frame(taskSurface("owner-tasks:t1", "task-1", "draft")));
  await gate.until(() => rail.shownSurfaces().length === 1);
  rail.setContentHeight(340);

  // Even if resize and notify both throw, Reconnect still drops surfaces, stops the old socket, and waits for confirmation.
  throwOnResize = true;
  throwOnNotify = true;
  assert.equal(rail.reconnect(), true);
  throwOnResize = false;
  throwOnNotify = false;

  assert.equal(rail.shownSurfaces().length, 0);
  assert.equal(sockets[0].closeCalled, true, "old socket stop must run unconditionally");
  assert.equal(sockets.length, 1, "must not dial before old close is confirmed");

  // Confirming close lets Reconnect dial exactly one replacement link.
  sockets[0].finishClose();
  await gate.until(() => sockets.length === 2 && rail.open);
  assert.equal(sockets.length, 2);

  sockets[1].push(frame(taskSurface("owner-tasks:t1", "task-2", "")));
  await gate.until(() => rail.shownSurfaces().length === 1);
  rail.setContentHeight(340);

  // Second Reconnect on a socket whose close hangs: deadline fires -> no 3rd dial, plain notice shown without collapsing.
  assert.equal(rail.reconnect(), true);
  await gate.until(() => deadlines.active().length > 0);
  deadlines.fireNext();
  await running;

  assert.equal(sockets.length, 2, "must not dial a new link when close is unconfirmed");
  assert.equal(rail.state.kind, "failed");
  assert.ok(typeof rail.notice === "string" && rail.notice.length > 0);
  assert.ok(rail.heightPx > 0, "rail must not sit collapsed with no word");
});

test("short window bounds rail height to keep terminal usable, accounts for zoom, and unpins header when scroll body would be too small", () => {
  const layout = {
    id: "root",
    type: "row",
    children: [
      {
        id: "work",
        type: "column",
        children: [
          { id: "tabs", type: "block", size: { px: 42 } },
          {
            id: "work-body",
            type: "row",
            children: [
              {
                id: "work-main",
                type: "column",
                children: [
                  { id: "main", type: "block" },
                  { id: "owner-rail", type: "block", size: { px: 0 } },
                ],
              },
            ],
          },
          { id: "status-row", type: "row", size: { px: 28 }, children: [] },
        ],
      },
    ],
  };
  const barsPx = layoutVerticalOverhead(layout, "owner-rail");
  assert.equal(barsPx, 70);

  const rail = new Rail({ block: "owner-rail" });
  const link = { url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) };
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();
  rail.onFrame(frame(taskSurface("owner-tasks:t1", "task-tall")));
  const token = rail.shownSurfaces()[0].token;

  // Tall window (900 px at zoom 1.0): full 600 px ceiling is available, leaving 230 px for main.
  rail.setViewport({ height: 900, zoom: 1, barsPx });
  rail.setContentHeight(920);
  assert.equal(rail.heightPx, 600);
  assert.equal(rail.canPin(token, 48), true);

  // Short window (640 px at zoom 1.0): clamps to 370 px so main keeps at least 200 px and nothing clips.
  rail.setViewport({ height: 640, zoom: 1, barsPx });
  assert.equal(rail.heightPx, 370);
  assert.ok(640 - barsPx - rail.heightPx >= MIN_TERMINAL_PX);

  // Zoomed window (640 px at zoom 1.5): rendered height px * zoom leaves >= 200 * zoom for main.
  rail.setViewport({ height: 640, zoom: 1.5, barsPx });
  const renderedRail = rail.heightPx * 1.5;
  const renderedBars = barsPx * 1.5;
  assert.ok(640 - renderedBars - renderedRail >= MIN_TERMINAL_PX * 1.5 - 1.5);

  // Very short window (440 px at zoom 1.0): header unpins so the scroll body keeps all controls reachable.
  rail.setViewport({ height: 440, zoom: 1, barsPx });
  assert.equal(rail.heightPx, 170);
  assert.equal(rail.canPin(token, 48), false, "header must unpin when smaller height cannot fit header + usable scroll body");

  // Ultra-short window (200 px at zoom 1.0): never exceeds the column height so the rail is never clipped at the bottom.
  const ultra = windowHeightBounds({ viewportHeightPx: 200, zoom: 1, barsPx });
  assert.ok(ultra.maxPx <= 200 - barsPx);
  assert.ok(ultra.minPx <= ultra.maxPx);
});

test("after an unconfirmed close, reloads open no socket; Connect anyway opens one link and ignores a second press while dialing", async () => {
  const registry = new Map();
  const gate = eventGate();

  // Simulate an old generation whose in-flight dial is stranded by the host on hot reload.
  let oldDials = 0;
  const oldRail = new Rail({ block: "owner-rail", run: () => gate.ping() });
  const oldLink = new Link(DEFAULT_ADDRESS, {
    connect: () => {
      oldDials += 1;
      gate.ping();
      return new Promise(() => {});
    },
  });
  oldRail.attachLink(oldLink, registry);
  const oldRun = oldRail.runLink(oldLink, { sleep: () => new Promise(() => {}), notify: () => gate.ping() });
  await gate.until(() => oldDials === 1);

  // First hot reload cannot confirm close of the stranded dial -> opens no socket and shows a notice.
  const d1 = manualDeadlines(gate);
  let reload1Dials = 0;
  const reload1 = new Rail({ block: "owner-rail", run: () => gate.ping() });
  const reload1Link = new Link(DEFAULT_ADDRESS, { connect: async () => { reload1Dials += 1; return fakeSocket(); } });
  reload1.attachLink(reload1Link, registry);
  const run1 = reload1.runLink(reload1Link, {
    sleep: () => new Promise(() => {}),
    deadline: d1.deadline,
    notify: () => gate.ping(),
  });
  await gate.until(() => d1.active().length > 0);
  d1.fireNext();
  await run1;
  assert.equal(reload1Dials, 0, "reload must not dial when old close is unconfirmed");
  assert.ok(typeof reload1.notice === "string" && reload1.notice.length > 0);

  // Second hot reload without pressing Connect anyway still opens no socket.
  const d2 = manualDeadlines(gate);
  let reload2Dials = 0;
  const reload2 = new Rail({ block: "owner-rail", run: () => gate.ping() });
  const reload2Link = new Link(DEFAULT_ADDRESS, { connect: async () => { reload2Dials += 1; return fakeSocket(); } });
  reload2.attachLink(reload2Link, registry);
  const run2 = reload2.runLink(reload2Link, {
    sleep: () => new Promise(() => {}),
    deadline: d2.deadline,
    notify: () => gate.ping(),
  });
  await gate.until(() => d2.active().length > 0);
  d2.fireNext();
  await run2;
  assert.equal(reload2Dials, 0, "chained reload must not bypass unconfirmed close");
  assert.equal(reload2.canConnectAnyway(), true);

  // When the host refuses to start the task, no dial runs and the control stays for a new press.
  const refused = reload2.connectAnyway({
    makeLink: () => new Link(DEFAULT_ADDRESS, { connect: () => new Promise(() => {}) }),
    spawn: () => { throw new Error("task limit"); },
  });
  assert.ok(!refused);
  assert.equal(reload2.canConnectAnyway(), true);
  assert.ok(reload2.notice);

  // Pressing Connect anyway once forgets the stranded handle and opens exactly one dial.
  let freshDials = 0;
  let releaseDial = null;
  const freshSocket = fakeSocket();
  const makeFreshLink = () => new Link(DEFAULT_ADDRESS, {
    connect: () => {
      freshDials += 1;
      gate.ping();
      return new Promise((resolve) => { releaseDial = () => resolve(freshSocket); });
    },
  });
  const d3 = manualDeadlines(gate);
  const freshRun = reload2.connectAnyway({
    makeLink: makeFreshLink,
    sleep: () => new Promise(() => {}),
    deadline: d3.deadline,
    notify: () => gate.ping(),
  });
  assert.ok(freshRun);
  await gate.until(() => freshDials === 1);

  // A second press while the dial is still running does nothing and opens no second socket.
  const second = reload2.connectAnyway({
    makeLink: makeFreshLink,
    sleep: () => new Promise(() => {}),
    deadline: d3.deadline,
    notify: () => gate.ping(),
  });
  assert.equal(second, null, "second press during dial must do nothing");
  assert.equal(freshDials, 1, "must open exactly one socket");

  releaseDial();
  await gate.until(() => reload2.open && reload2.state.kind === "connected");
  assert.equal(reload2.notice, null);
  freshSocket.push(frame(taskSurface("owner-tasks:t1", "task-recovered")));
  await gate.until(() => reload2.shownSurfaces()[0]?.id === "owner-tasks:t1");

  await reload2.close();
  await freshRun;
  void oldRun;
});

test("stale Reconnect click does nothing after a frame ends pending or after the link is replaced", async () => {
  let nowMs = 1_000_000;
  const gate = eventGate();
  const deadlines = manualDeadlines(gate);
  const rail = new Rail({
    block: "owner-rail",
    now: () => nowMs,
    run: () => gate.ping(),
  });

  const sockets = [];
  const makeLink = () => new Link(DEFAULT_ADDRESS, {
    connect: async () => {
      const sock = fakeSocket();
      sockets.push(sock);
      gate.ping();
      return sock;
    },
  });
  const registry = new Map();
  const initial = rail.attachLink(makeLink(), registry);
  const running = rail.runLink(initial, {
    makeLink,
    sleep: () => new Promise(() => {}),
    deadline: deadlines.deadline,
    notify: () => gate.ping(),
  });
  await gate.until(() => sockets.length === 1 && rail.open);

  const cx = fakeCx();
  sockets[0].push(frame(taskSurface("owner-tasks:t1", "task-1")));
  await gate.until(() => rail.shownSurfaces().length === 1);
  const s1 = rail.shownSurfaces()[0];

  // Make t1 pending and stale, capture the rendered Reconnect click identity.
  rail.surfaceHandlers(s1).onButton("submit", s1.generation, cx);
  await cx.drain();
  await gate.until(() => deadlines.active().length > 0);
  nowMs += ACTION_STALE_MS + 1_000;
  deadlines.fireNext();
  await gate.until(() => rail.pendingState(s1.token)?.stale === true);
  const pending1 = rail.pendingState(s1.token);
  const clickAfterFrame = { token: s1.token, link: pending1.link, pending: pending1 };

  // A frame for t1 ends pending -> the captured Reconnect click must do nothing.
  sockets[0].push(frame(msg("updateDataModel", "owner-tasks:t1", { path: "/secret", value: "ack" })));
  await gate.until(() => rail.pendingState(s1.token) === null);
  assert.equal(rail.reconnect(clickAfterFrame), false, "Reconnect after pending ended must do nothing");
  assert.equal(sockets[0].closeCalled, false);
  assert.equal(sockets.length, 1);

  // Trigger a second stale pending state, capture two click targets, use one to replace the link.
  rail.surfaceHandlers(s1).onButton("submit", s1.generation, cx);
  await cx.drain();
  await gate.until(() => deadlines.active().length > 0);
  nowMs += ACTION_STALE_MS + 1_000;
  deadlines.fireNext();
  await gate.until(() => rail.pendingState(s1.token)?.stale === true);
  const pending2 = rail.pendingState(s1.token);
  const validClick = { token: s1.token, link: pending2.link, pending: pending2 };
  const staleLinkClick = { token: s1.token, link: pending2.link, pending: pending2 };

  assert.equal(rail.reconnect(validClick), true);
  await gate.until(() => sockets.length === 2 && rail.open);

  sockets[1].push(frame(taskSurface("owner-tasks:t1", "task-2")));
  await gate.until(() => rail.shownSurfaces().length === 1);

  // The Reconnect click captured for the replaced link must not stop the current link.
  assert.equal(rail.reconnect(staleLinkClick), false, "Reconnect from replaced link must do nothing");
  assert.equal(sockets[1].closeCalled, false);
  assert.equal(sockets.length, 2);

  await rail.close();
  await running;
});

test("bad viewport height reading after a valid one keeps the last valid bound", () => {
  const rail = new Rail({ block: "owner-rail" });
  const link = { url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) };
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();
  rail.onFrame(frame(taskSurface("owner-tasks:t1", "task-tall")));

  // Before any valid viewport reading, the ceiling stays 600 px.
  rail.setContentHeight(920);
  assert.equal(rail.heightPx, 600);

  // Valid short viewport clamps the rail height.
  rail.setViewport({ height: 640, zoom: 1, barsPx: 70 });
  assert.equal(rail.heightPx, 370);

  // Missing, null, zero, negative, and non-finite readings keep the last valid bound.
  for (const bad of [{}, { height: null }, { height: 0 }, { height: -20 }, { height: Number.NaN }, { height: Number.POSITIVE_INFINITY }]) {
    rail.setViewport(bad);
    assert.equal(rail.heightPx, 370);
  }

  // A reading with no valid height does not move the bound by its zoom or bars.
  rail.setViewport({ zoom: 0.5, barsPx: 0 });
  assert.equal(rail.heightPx, 370);
  rail.setViewport({ height: 640, zoom: 1, barsPx: 70 });

  // A later valid reading updates the bound normally.
  rail.setViewport({ height: 500, zoom: 1, barsPx: 70 });
  assert.equal(rail.heightPx, 230);
});

test("a stop of the old view ends its run even when the pending read of its link never settles (reload)", async () => {
  const registry = new Map();
  const gate = eventGate();
  // A reload cancels the pending read of the old copy: the read never settles, the close still confirms.
  const stuckSocket = { read: () => new Promise(() => {}), write: async () => {}, close: async () => {} };
  const oldRail = new Rail({ block: "owner-rail", run: () => gate.ping() });
  const oldLink = new Link(DEFAULT_ADDRESS, { connect: async () => stuckSocket });
  oldRail.attachLink(oldLink, registry);
  let oldEnded = false;
  const oldRun = oldRail.runLink(oldLink, { sleep: () => new Promise(() => {}), notify: () => gate.ping() })
    .then(() => { oldEnded = true; gate.ping(); });
  await gate.until(() => oldRail.state.kind === "connected");
  assert.equal(typeof oldRail.reconnectTrigger, "function");

  const newRail = new Rail({ block: "owner-rail", run: () => gate.ping() });
  const newLink = new Link(DEFAULT_ADDRESS, { connect: async () => fakeSocket() });
  newRail.attachLink(newLink, registry);
  const newRun = newRail.runLink(newLink, { sleep: () => new Promise(() => {}), notify: () => gate.ping() });

  await gate.until(() => oldEnded);
  await oldRun;
  assert.equal(oldRail.reconnectTrigger, null, "the ended run must not keep its reconnect closure");
  assert.equal(oldRail.pendingArm, null, "the ended run must not keep its pending-timer closure");
  await gate.until(() => newRail.state.kind === "connected");
  await newRail.close();
  await newRun;
});

// A stand-in for three rules of the host's scheduler (vendor/gpui-kit/crates/shell/src/engine/quickjs/
// scheduler.rs), and nothing else of it: a timer belongs to the view scope that is current when it is
// set; the host fires timers in the order of their due times, and never one that was cancelled; when
// the host settles some work, the promise jobs that follow run inside that work's scope. On a live
// layout.switch the host then releases the old view's scope, which cancels each host call made there,
// so `scope` at a dial tells whether that dial would survive.
function scopedHost() {
  let current = null;
  let now = 0;
  let order = 0;
  const timers = [];
  const drain = () => new Promise((resolve) => setImmediate(resolve));
  const within = async (scope, settle) => {
    await drain();
    const before = current;
    current = scope;
    try {
      settle();
      await drain();
    } finally {
      current = before;
    }
  };
  // The timer that the host fires next: the earliest due that is not cancelled, the first set on a tie.
  const next = () => {
    let best = null;
    for (const entry of timers) {
      if (entry.cancelled) continue;
      if (!best || entry.due < best.due || (entry.due === best.due && entry.order < best.order)) best = entry;
    }
    return best;
  };
  return {
    get scope() { return current; },
    get now() { return now; },
    enter(scope, start) {
      const before = current;
      current = scope;
      try { return start(); } finally { current = before; }
    },
    within,
    timer(ms) {
      order += 1;
      const entry = { due: now + Math.max(0, Number(ms) || 0), order, scope: current, cancelled: false, fire: null };
      const late = new Promise((resolve) => { entry.fire = resolve; });
      late.cancel = () => { entry.cancelled = true; };
      timers.push(entry);
      return late;
    },
    // Moves the clock to `until`, firing one at a time each timer that is due by then, also the timers
    // that the fired work sets. A timer cancelled by earlier work of the same move never fires.
    async runUntil(until) {
      for (let entry = next(); entry && entry.due <= until; entry = next()) {
        timers.splice(timers.indexOf(entry), 1);
        now = Math.max(now, entry.due);
        await within(entry.scope, entry.fire);
      }
      now = Math.max(now, until);
    },
  };
}

test("after a live layout switch, the new view dials once, from its own work, after the old link's close is confirmed", async () => {
  const registry = new Map();
  const gate = eventGate();
  const host = scopedHost();
  const oldSocket = fakeSocket({ holdClose: true });
  const oldRail = new Rail({ block: "owner-rail", run: () => gate.ping() });
  const oldLink = new Link(DEFAULT_ADDRESS, { connect: async () => oldSocket });
  oldRail.attachLink(oldLink, registry);
  const oldRun = oldRail.runLink(oldLink, { sleep: () => new Promise(() => {}), notify: () => gate.ping() });
  await gate.until(() => oldRail.state.kind === "connected");

  // layout.switch: the old view starts its close, and the new view starts at once.
  let oldClosing;
  host.enter("old", () => { oldClosing = oldRail.close(); });
  const dials = [];
  const newRail = new Rail({ block: "owner-rail", run: () => gate.ping() });
  const newLink = new Link(DEFAULT_ADDRESS, {
    connect: async () => {
      dials.push(host.scope);
      gate.ping();
      return fakeSocket();
    },
  });
  let newRun;
  host.enter("new", () => {
    newRail.attachLink(newLink, registry);
    newRun = newRail.runLink(newLink, {
      sleep: () => new Promise(() => {}),
      deadline: host.timer,
      tick: host.timer,
      notify: () => gate.ping(),
    });
  });

  // Work of the new view runs while the old close is still pending, well before its deadline.
  await host.runUntil(host.now + CLOSE_DEADLINE / 5);
  assert.deepEqual(dials, [], "no dial while the old socket may be open");

  // The old socket confirms its close in the old view's work; the host then runs its timers.
  await host.within("old", () => oldSocket.finishClose());
  await host.runUntil(host.now + 4 * CLOSE_DEADLINE);
  assert.deepEqual(dials, ["new"], "one dial, started in the new view's own scope");
  await gate.until(() => newRail.state.kind === "connected");
  assert.equal((await oldClosing).closed, true);
  await oldRun;

  await newRail.close();
  await newRun;
});

test("after a live layout switch, an unconfirmed close of the old link dials nothing and shows a line", async () => {
  const registry = new Map();
  const gate = eventGate();
  const host = scopedHost();
  const oldSocket = fakeSocket();
  // The host answers the close of the old socket with a refusal that is not the end of a gone socket.
  let refuseClose = null;
  oldSocket.close = () => new Promise((_, reject) => { refuseClose = reject; });
  const oldRail = new Rail({ block: "owner-rail", run: () => gate.ping() });
  const oldLink = new Link(DEFAULT_ADDRESS, { connect: async () => oldSocket });
  oldRail.attachLink(oldLink, registry);
  void oldRail.runLink(oldLink, { sleep: () => new Promise(() => {}), notify: () => gate.ping() });
  await gate.until(() => oldRail.state.kind === "connected");

  host.enter("old", () => { void oldRail.close(); });
  let dials = 0;
  const newRail = new Rail({ block: "owner-rail", run: () => gate.ping() });
  const newLink = new Link(DEFAULT_ADDRESS, { connect: async () => { dials += 1; return fakeSocket(); } });
  host.enter("new", () => {
    newRail.attachLink(newLink, registry);
    void newRail.runLink(newLink, {
      sleep: () => new Promise(() => {}),
      deadline: host.timer,
      tick: host.timer,
      notify: () => gate.ping(),
    });
  });

  // While the new view's work waits, the old link's close ends unconfirmed, in the old view's work.
  assert.equal(typeof refuseClose, "function", "the old view has started the close of its socket");
  await host.within("old", () => refuseClose(new Error("the command queue of the socket is full")));
  assert.equal(dials, 0, "must not dial when the old link's close is unconfirmed");
  assert.ok(typeof newRail.notice === "string" && newRail.notice.length > 0);
  assert.ok(newRail.heightPx > 0);

  // The queued work of the new view runs, and the line stays without a dial.
  await host.runUntil(host.now + 4 * CLOSE_DEADLINE);
  await host.within("new", () => {});
  assert.equal(dials, 0, "must not dial when the old link's close is unconfirmed");
  assert.ok(typeof newRail.notice === "string" && newRail.notice.length > 0);
  assert.ok(newRail.heightPx > 0);
});

test("after a live layout switch, a timer that the host refuses dials nothing and shows a line, also after a confirmed close", async () => {
  const registry = new Map();
  const gate = eventGate();
  const host = scopedHost();
  const oldSocket = fakeSocket();
  const oldRail = new Rail({ block: "owner-rail", run: () => gate.ping() });
  const oldLink = new Link(DEFAULT_ADDRESS, { connect: async () => oldSocket });
  oldRail.attachLink(oldLink, registry);
  void oldRail.runLink(oldLink, { sleep: () => new Promise(() => {}), notify: () => gate.ping() });
  await gate.until(() => oldRail.state.kind === "connected");

  let oldClosing;
  host.enter("old", () => { oldClosing = oldRail.close(); });
  let dials = 0;
  const newRail = new Rail({ block: "owner-rail", run: () => gate.ping() });
  const newLink = new Link(DEFAULT_ADDRESS, { connect: async () => { dials += 1; return fakeSocket(); } });
  // The form of makeDeadline in main.js: cx.timer.after runs inside the executor of a promise, so a
  // refusal of the host (for example at its limit of outstanding tasks) gives a rejected promise.
  const timerAfter = () => { throw new Error("too many outstanding tasks"); };
  const refusedTick = (ms) => {
    let task = null;
    const late = new Promise((done) => { task = timerAfter(ms, () => done()); });
    late.cancel = () => task?.cancel();
    return late;
  };
  host.enter("new", () => {
    newRail.attachLink(newLink, registry);
    void newRail.runLink(newLink, {
      sleep: () => new Promise(() => {}),
      deadline: host.timer,
      tick: refusedTick,
      notify: () => gate.ping(),
    });
  });

  assert.equal((await oldClosing).closed, true, "the old link's close is confirmed");
  await host.runUntil(host.now + 4 * CLOSE_DEADLINE);
  await host.within("new", () => {});
  assert.equal(dials, 0, "must not dial from work that no timer of the new view started");
  assert.ok(typeof newRail.notice === "string" && newRail.notice.length > 0);
  assert.ok(newRail.heightPx > 0);
});

function lastResizePx(calls, blockId) {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const [name, args] = calls[i];
    if (name === "layout.resize" && args?.id === blockId) return args.px;
  }
  return null;
}

function findElement(node, pred) {
  if (!node || typeof node !== "object") return null;
  if (pred(node)) return node;
  if (Array.isArray(node._children)) {
    for (const child of node._children) {
      const hit = findElement(child, pred);
      if (hit) return hit;
    }
  }
  return null;
}

test("two-column surface height is 30% of terminal column at zoom 1 and 0.8, keeps 200 px terminal on short windows, and collapses to 0 px on delete", () => {
  const barsPx = 70;
  const calls = [];
  const rail = new Rail({
    block: "owner-rail",
    run: (name, args) => calls.push([name, args]),
  });
  const link = { url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) };
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();

  // One two-column surface at zoom 1.0 on a 900 px window: column is 830 px, 30% is 249 px.
  rail.setViewport({ height: 900, zoom: 1, barsPx });
  rail.onFrame(frame(twoColumnTaskSurface("owner-tasks:t17g")));
  assert.equal(lastResizePx(calls, "owner-rail"), 249);

  // At zoom 0.8 on a 900 px window: column is 900 / 0.8 - 70 = 1055 designed px, 30% is 317 designed px.
  rail.setViewport({ height: 900, zoom: 0.8, barsPx });
  assert.equal(lastResizePx(calls, "owner-rail"), 317);

  // Short window (300 px at zoom 1.0): column is 230 px, capped to 30 px so terminal keeps 200 px.
  rail.setViewport({ height: 300, zoom: 1, barsPx });
  assert.equal(lastResizePx(calls, "owner-rail"), 30);

  // Short window at zoom 0.8 (250 px): column is 242.5 designed px, capped to 42 px so terminal keeps >= 200 designed px.
  rail.setViewport({ height: 250, zoom: 0.8, barsPx });
  assert.equal(lastResizePx(calls, "owner-rail"), 42);

  // Narrow width breakpoint accounts for zoom.
  assert.equal(isNarrowRail(NARROW_WIDTH_PX * 0.8 - 1, 0.8), true);
  assert.equal(isNarrowRail(NARROW_WIDTH_PX * 0.8, 0.8), false);

  // Deleting the surface collapses back to 0 px.
  rail.onFrame(frame(msg("deleteSurface", "owner-tasks:t17g")));
  assert.equal(lastResizePx(calls, "owner-rail"), 0);
});

test("two-column rendered check and row-text elements invoke their Button actions with bound context", async () => {
  let rail;
  const { made, make } = makeEditors((state, spec, entry) => rail.wireEditor(state, spec, entry));
  rail = new Rail({
    block: "owner-rail",
    makeEditor: make,
  });
  const sent = [];
  const link = {
    url: DEFAULT_ADDRESS,
    send: async (message) => { sent.push(message); return { ok: true }; },
    stop: async () => ({ closed: true }),
  };
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();

  const cx = fakeCx();
  rail.onFrame(frame(twoColumnTaskSurface("owner-tasks:t17g")));
  const surface = rail.shownSurfaces()[0];

  const otherEditor = made.find((e) => e.entry.surfaceId === "owner-tasks:t17g" && e.entry.componentId === "focused_other");
  otherEditor.emit("focus");
  otherEditor.type("wait until Friday");
  otherEditor.emit("change", null, cx);
  otherEditor.emit("blur", null, cx);

  const buildFor = (s) => buildTwoColumnView(s, {
    t: {},
    scope: String(s.token),
    generation: s.generation,
    control: (key) => rail.controls.state(key),
    note: (componentId) => s.notes.get(componentId) ?? null,
    ...rail.surfaceHandlers(s),
  }, { narrow: false, independentScroll: true });

  const built1 = buildFor(surface);
  const checkEl = findElement(built1.body, (el) => el._id === `a2ui-${surface.token}-toggle_A`);
  assert.equal(typeof checkEl?._onClick, "function", "check element must wire on_click");

  checkEl._onClick({}, cx);
  await cx.drain();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action.name, "toggle");
  assert.equal(sent[0].action.surfaceId, "owner-tasks:t17g");
  assert.equal(sent[0].action.sourceComponentId, "toggle_A");
  assert.deepEqual({ ...sent[0].action.context }, {
    coordinator: "t17g",
    revision: 4,
    focusedLabel: "A",
    focusedRevision: 4,
    other: "wait until Friday",
    targetLabel: "A",
  });

  // Producer replies with a frame, ending pending state; redraw with the new generation.
  rail.onFrame(frame(msg("updateDataModel", "owner-tasks:t17g", { path: "/focused/other", value: "" })));
  const built2 = buildFor(rail.shownSurfaces()[0]);
  const rowTextEl = findElement(built2.body, (el) => el._id === `a2ui-${surface.token}-focus_B`);
  assert.equal(typeof rowTextEl?._onClick, "function", "row-text element must wire on_click");

  rowTextEl._onClick({}, cx);
  await cx.drain();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].action.name, "focus");
  assert.equal(sent[1].action.surfaceId, "owner-tasks:t17g");
  assert.equal(sent[1].action.sourceComponentId, "focus_B");
  assert.deepEqual({ ...sent[1].action.context }, {
    coordinator: "t17g",
    revision: 4,
    focusedLabel: "A",
    focusedRevision: 4,
    other: "",
    targetLabel: "B",
  });
});

test("splitTwoColumnTree rejects a two-column surface with an extra Button under body, a child after body, or a non-Column side", () => {
  const validRail = new Rail({ block: "owner-rail" });
  validRail.attachLink({ url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) });
  validRail.onState({ kind: "connected" });
  validRail.onOpen();
  validRail.onFrame(frame(twoColumnTaskSurface("owner-tasks:t17g")));
  const validSplit = splitTwoColumnTree(surfaceTree(validRail.shownSurfaces()[0]));
  assert.ok(validSplit !== null && validSplit.left.id === "left" && validSplit.right.id === "right");

  const makeInvalid = (mutate) => {
    const create = twoColumnTaskSurface("owner-tasks:t17g");
    mutate(create.createSurface.components);
    const r = new Rail({ block: "owner-rail" });
    r.attachLink({ url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) });
    r.onState({ kind: "connected" });
    r.onOpen();
    r.onFrame(frame(create));
    return splitTwoColumnTree(surfaceTree(r.shownSurfaces()[0]));
  };

  // Extra Button under body must not take the split (falls back to whole-tree scroll).
  assert.equal(makeInvalid((components) => {
    components.find((c) => c.id === "body").children.push("extra_btn");
    components.push(
      { id: "extra_btn", component: "Button", child: "extra_lbl", action: { event: { name: "extra" } } },
      { id: "extra_lbl", component: "Text", text: "Extra" },
    );
  }), null);

  // Child of root after body must not take the split.
  assert.equal(makeInvalid((components) => {
    components.find((c) => c.id === "root").children.push("after_body");
    components.push({ id: "after_body", component: "Text", text: "After" });
  }), null);

  // Non-Column side must not take the split.
  assert.equal(makeInvalid((components) => {
    components.find((c) => c.id === "right").component = "Row";
  }), null);
});

test("same-token switch from two-column back to legacy clears old contentHeightPx and ignores fixed-mode measurements", () => {
  const calls = [];
  const rail = new Rail({
    block: "owner-rail",
    run: (name, args) => calls.push([name, args]),
  });
  rail.attachLink({ url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) });
  rail.onState({ kind: "connected" });
  rail.onOpen();
  rail.setViewport({ height: 900, zoom: 1, barsPx: 70 });

  // Start as a legacy surface and record its measured height.
  rail.onFrame(frame(taskSurface("owner-tasks:t17g", "task-1")));
  const token = rail.shownSurfaces()[0].token;
  assert.equal(rail.setContentHeight(120, String(token)), true);
  assert.equal(lastResizePx(calls, "owner-rail"), 120);

  // Changing viewport height while legacy ceiling stays 600 must not report a change from twoColumnHeight alone.
  assert.equal(rail.setViewport({ height: 950, zoom: 1, barsPx: 70 }), false);

  // Opt into two-column on the same surface token via updateComponents -> fixed 30% height.
  const twoCol = twoColumnTaskSurface("owner-tasks:t17g").createSurface.components;
  rail.onFrame(frame(msg("updateComponents", "owner-tasks:t17g", { components: twoCol })));
  assert.equal(rail.shownSurfaces()[0].token, token);
  assert.equal(lastResizePx(calls, "owner-rail"), Math.round((950 - 70) * 0.3));

  // Measurements arriving while in fixed mode are rejected.
  assert.equal(rail.setContentHeight(120, String(token)), false);

  // Change zoom while in two-column mode, then switch back to legacy with the same token.
  rail.setViewport({ height: 900, zoom: 0.8, barsPx: 70 });
  assert.equal(lastResizePx(calls, "owner-rail"), 317);

  const countBeforeLegacy = calls.length;
  const legacyComps = taskSurface("owner-tasks:t17g", "task-1").createSurface.components;
  rail.onFrame(frame(msg("updateComponents", "owner-tasks:t17g", { components: legacyComps })));
  assert.equal(rail.shownSurfaces()[0].token, token);
  assert.equal(calls.length, countBeforeLegacy, "must not resize from stale pre-switch contentHeightPx");

  // A fresh measurement after returning to legacy mode resizes normally.
  assert.equal(rail.setContentHeight(96, String(token)), true);
  assert.equal(lastResizePx(calls, "owner-rail"), 120);
});

test("obsidian hairline two-column rendering applies hairline tokens, shapes, risk warning, focus ring, and preserves pill look and walkr_marks", () => {
  const themeTokens = JSON.parse(readFileSync(new URL("../../../themes-local/obsidian-hairline.json", import.meta.url), "utf8")).colors;
  const { make } = makeEditors();
  const rail = new Rail({ block: "owner-rail", makeEditor: make });
  rail.attachLink({ url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) });
  rail.onState({ kind: "connected" });
  rail.onOpen();

  const hairlineSurface = msg("createSurface", "owner-tasks:t4b", {
    catalogId: A2UI_BASIC_CATALOG,
    components: [
      { id: "root", component: "Column", "@metadata": { extensions: { owner_rail_layout: "two-column" } }, children: ["header", "body"] },
      { id: "header", component: "Row", justify: "spaceBetween", align: "center", children: ["header_left", "header_right"] },
      { id: "header_left", component: "Row", align: "center", children: ["hdr_title", "hdr_coord", "hdr_progress"] },
      { id: "hdr_title", component: "Text", variant: "h5", text: "Owner tasks" },
      { id: "hdr_coord", component: "Text", variant: "caption", text: "northwind-coordinator-3 · t4b" },
      { id: "hdr_progress", component: "Text", variant: "caption", text: "1 of 4 answered" },
      { id: "header_right", component: "Row", align: "center", children: ["btn_send", "btn_close"] },
      { id: "btn_send", component: "Button", variant: "primary", child: "btn_send_lbl", action: { event: { name: "send" } } },
      { id: "btn_send_lbl", component: "Text", text: "Send 1 answer" },
      { id: "btn_close", component: "Button", child: "btn_close_lbl", action: { event: { name: "close" } } },
      { id: "btn_close_lbl", component: "Text", text: "Close" },
      { id: "body", component: "Row", children: ["left", "right"] },
      { id: "left", component: "Column", children: ["q_B", "q_C"] },
      { id: "q_B", component: "Column", children: ["q_B_text", "answers_B", "confirm_row_B", "other_row_B"] },
      {
        id: "q_B_text",
        component: "Text",
        text: "[B] risk — Publish release 0.8.2 to the package registry, or hold for QA?",
        "@metadata": { extensions: { walkr_marks: [[4, 8]] } },
      },
      { id: "answers_B", component: "Row", children: ["ans_B_1", "ans_B_2"] },
      { id: "ans_B_1", component: "Button", variant: "primary", child: "ans_B_1_lbl", action: { event: { name: "choose" } } },
      { id: "ans_B_1_lbl", component: "Text", text: "Publish 0.8.2 now (0.64)" },
      { id: "ans_B_2", component: "Button", child: "ans_B_2_lbl", action: { event: { name: "choose" } } },
      { id: "ans_B_2_lbl", component: "Text", text: "Hold for QA (0.21)" },
      { id: "confirm_row_B", component: "Row", align: "center", justify: "spaceBetween", children: ["confirm_txt_B", "btn_confirm_B"] },
      { id: "confirm_txt_B", component: "Text", text: "▲ risk: confirm \"Publish 0.8.2 now\"" },
      { id: "btn_confirm_B", component: "Button", child: "btn_confirm_B_lbl", action: { event: { name: "confirm" } } },
      { id: "btn_confirm_B_lbl", component: "Text", text: "Confirm" },
      { id: "other_row_B", component: "Row", align: "center", children: ["other_B", "btn_use_B"] },
      { id: "other_B", component: "TextField", label: "", placeholder: "Other answer", weight: 1, value: { "@path": "/otherB" } },
      { id: "btn_use_B", component: "Button", child: "btn_use_B_lbl", action: { event: { name: "use_text" } } },
      { id: "btn_use_B_lbl", component: "Text", text: "Use text" },
      { id: "q_C", component: "Column", children: ["q_C_text", "answers_C"] },
      { id: "q_C_text", component: "Text", text: "[C] Should the retry worker use exponential backoff?" },
      { id: "answers_C", component: "Row", children: ["ans_C_1"] },
      { id: "ans_C_1", component: "Button", variant: "primary", child: "ans_C_1_lbl", action: { event: { name: "choose" } } },
      { id: "ans_C_1_lbl", component: "Text", text: "✓ Exponential backoff" },
      { id: "right", component: "Column", children: ["right_hdr", "row_A"] },
      { id: "right_hdr", component: "Text", variant: "caption", text: "Answered (1)" },
      { id: "row_A", component: "Row", children: ["toggle_A", "focus_A", "chip_A"] },
      { id: "toggle_A", component: "Button", "@metadata": { extensions: { owner_rail_role: "check", owner_rail_checked: true } }, child: "toggle_A_lbl", action: { event: { name: "toggle" } } },
      { id: "toggle_A_lbl", component: "Text", text: "[x]" },
      { id: "focus_A", component: "Button", variant: "borderless", "@metadata": { extensions: { owner_rail_role: "row-text" } }, child: "focus_A_lbl", action: { event: { name: "focus" } } },
      { id: "focus_A_lbl", component: "Text", text: "[A] How the status bar shows build quota: as a percent, or as a bar." },
      { id: "chip_A", component: "Text", variant: "caption", text: "As a percent" },
    ],
    dataModel: { otherB: "" },
  });
  rail.onFrame(frame(hairlineSurface));
  const surface = rail.shownSurfaces()[0];
  const hasCall = (node, name, arg) => node?._calls?.some(([n, a]) => n === name && (arg === undefined || a[0] === arg));
  const collectText = (node, out = []) => {
    if (typeof node === "string") { out.push(node); return out; }
    if (node && Array.isArray(node._children)) {
      for (const c of node._children) collectText(c, out);
    }
    return out;
  };

  const builtHairline = buildTwoColumnView(surface, {
    t: themeTokens,
    mono: "JetBrains Mono",
    hairline: true,
    scope: String(surface.token),
    generation: surface.generation,
    control: (key) => rail.controls.state(key),
    isFocused: (key) => key === `${surface.token}/other_B`,
    note: () => null,
    ...rail.surfaceHandlers(surface),
  }, { narrow: false, independentScroll: true });

  // Selected chip gets a single check mark prefix when missing, and does not double-prefix when present.
  const selectedChipB = findElement(builtHairline.body, (el) => el._id === `a2ui-${surface.token}-ans_B_1`);
  assert.ok(hasCall(selectedChipB, "bg", themeTokens.solid));
  assert.ok(hasCall(selectedChipB, "text_color", themeTokens.solid_foreground));
  assert.ok(hasCall(selectedChipB, "rounded", 3));
  assert.deepEqual(collectText(selectedChipB), ["✓ Publish 0.8.2 now (0.64)"]);

  const selectedChipC = findElement(builtHairline.body, (el) => el._id === `a2ui-${surface.token}-ans_C_1`);
  assert.deepEqual(collectText(selectedChipC), ["✓ Exponential backoff"]);

  // Confirm button in hairline uses solid primary fill; warning row uses blocked alpha tokens.
  const confirmBtn = findElement(builtHairline.body, (el) => el._id === `a2ui-${surface.token}-btn_confirm_B`);
  assert.ok(hasCall(confirmBtn, "bg", themeTokens.solid));
  assert.ok(hasCall(confirmBtn, "rounded", 4));
  const warningRow = findElement(builtHairline.body, (el) => hasCall(el, "bg", `${themeTokens.blocked}14`));
  assert.ok(warningRow, "warning row must use blocked at 8% alpha");
  assert.ok(hasCall(warningRow, "border_color", `${themeTokens.blocked}66`), "warning row must use blocked at 40% alpha");

  // Risk label is colored in blocked and walkr_marks warning line is preserved.
  const riskNode = findElement(builtHairline.body, (el) => hasCall(el, "text_color", themeTokens.blocked) && collectText(el).includes("risk"));
  assert.ok(riskNode, "risk label must use blocked token");
  assert.ok(collectText(builtHairline.body).some((txt) => txt.includes("walkr_marks")), "walkr_marks notice must stay visible");

  // Focused input uses ring border token.
  const focusedInputBox = findElement(builtHairline.body, (el) => hasCall(el, "bg", themeTokens.canvas) && hasCall(el, "border_color", themeTokens.ring));
  assert.ok(focusedInputBox, "focused text input must use canvas bg and ring border");

  // Right column has canvas fill, left border, uppercase ANSWERED (1), and surface card with chip.
  const rightPanel = findElement(builtHairline.body, (el) => el._id === `owner-rail-right-panel-${surface.token}`);
  assert.ok(hasCall(rightPanel, "bg", themeTokens.canvas));
  assert.ok(hasCall(rightPanel, "border_l", 1));
  assert.ok(collectText(rightPanel).includes("ANSWERED (1)"));
  const rowCard = findElement(rightPanel, (el) => el._id === `a2ui-${surface.token}-row_A`);
  assert.ok(hasCall(rowCard, "bg", themeTokens.surface));
  assert.ok(hasCall(rowCard, "rounded", 4));

  // Pill path still draws rounded_full chips and rounded(10) panels when hairline is false.
  const builtPill = buildTwoColumnView(surface, {
    t: themeTokens,
    mono: "JetBrains Mono",
    hairline: false,
    scope: String(surface.token),
    generation: surface.generation,
    control: (key) => rail.controls.state(key),
    note: () => null,
    ...rail.surfaceHandlers(surface),
  }, { narrow: false, independentScroll: true });
  const pillChipB = findElement(builtPill.body, (el) => el._id === `a2ui-${surface.token}-ans_B_1`);
  assert.ok(hasCall(pillChipB, "rounded_full"));
  assert.deepEqual(collectText(pillChipB), ["Publish 0.8.2 now (0.64)"]);
  const pillRightPanel = findElement(builtPill.body, (el) => el._id === `owner-rail-right-panel-${surface.token}`);
  assert.ok(hasCall(pillRightPanel, "rounded", 10));
});

test("obsidian hairline uppercases only the answered heading in the right column and keeps producer text elsewhere", () => {
  const themeTokens = JSON.parse(readFileSync(new URL("../../../themes-local/obsidian-hairline.json", import.meta.url), "utf8")).colors;
  const rail = new Rail({ block: "owner-rail" });
  rail.attachLink({ url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) });
  rail.onState({ kind: "connected" });
  rail.onOpen();

  const surfaceMsg = msg("createSurface", "owner-tasks:t4c", {
    catalogId: A2UI_BASIC_CATALOG,
    components: [
      { id: "root", component: "Column", "@metadata": { extensions: { owner_rail_layout: "two-column" } }, children: ["header", "body"] },
      { id: "header", component: "Row", children: ["hdr_title"] },
      { id: "hdr_title", component: "Text", variant: "h5", text: "Owner tasks" },
      { id: "body", component: "Row", children: ["left", "right"] },
      { id: "left", component: "Column", children: ["left_note"] },
      { id: "left_note", component: "Text", variant: "caption", text: "Branch: release/Qa" },
      { id: "right", component: "Column", children: ["right_hdr", "right_caption", "right_sub", "right_nested", "row_A"] },
      { id: "right_hdr", component: "Text", variant: "caption", text: "Answered (1)" },
      { id: "right_caption", component: "Text", variant: "caption", text: "Branch: release/Qa" },
      { id: "right_sub", component: "Text", variant: "h5", text: "Release/Qa Notes" },
      { id: "right_nested", component: "Column", children: ["nested_hdr", "nested_caption"] },
      { id: "nested_hdr", component: "Text", variant: "h5", text: "Answered (2)" },
      { id: "nested_caption", component: "Text", variant: "caption", text: "Tag: v1.2-Rc1" },
      { id: "row_A", component: "Row", children: ["toggle_A", "focus_A", "chip_A"] },
      { id: "toggle_A", component: "Button", "@metadata": { extensions: { owner_rail_role: "check", owner_rail_checked: true } }, child: "toggle_A_lbl", action: { event: { name: "toggle" } } },
      { id: "toggle_A_lbl", component: "Text", text: "[x]" },
      { id: "focus_A", component: "Button", variant: "borderless", "@metadata": { extensions: { owner_rail_role: "row-text" } }, child: "focus_A_lbl", action: { event: { name: "focus" } } },
      { id: "focus_A_lbl", component: "Text", text: "[A] Confirm release/Qa target" },
      { id: "chip_A", component: "Text", variant: "caption", text: "Use release/Qa" },
    ],
  });
  rail.onFrame(frame(surfaceMsg));
  const surface = rail.shownSurfaces()[0];
  const collectText = (node, out = []) => {
    if (typeof node === "string") { out.push(node); return out; }
    if (node && Array.isArray(node._children)) {
      for (const c of node._children) collectText(c, out);
    }
    return out;
  };

  const built = buildTwoColumnView(surface, {
    t: themeTokens,
    mono: "JetBrains Mono",
    hairline: true,
    scope: String(surface.token),
    generation: surface.generation,
    control: (key) => rail.controls.state(key),
    note: () => null,
    ...rail.surfaceHandlers(surface),
  }, { narrow: false, independentScroll: true });

  const rightPanel = findElement(built.body, (el) => el._id === `owner-rail-right-panel-${surface.token}`);
  const rightTexts = collectText(rightPanel);
  assert.ok(rightTexts.includes("ANSWERED (1)"), "top answered heading must be uppercased");
  assert.ok(rightTexts.includes("Branch: release/Qa"), "direct right-column caption must keep its casing");
  assert.ok(!rightTexts.includes("BRANCH: RELEASE/QA"), "direct right-column caption must not be uppercased");
  assert.ok(rightTexts.includes("Release/Qa Notes"), "non-answered heading must keep its casing");
  assert.ok(rightTexts.includes("Answered (2)"), "nested heading inside right column must keep its casing");
  assert.ok(rightTexts.includes("Tag: v1.2-Rc1"), "nested caption inside right column must keep its casing");
});

test("a question row splits off a risk badge only in the producer, bracket and legacy forms, never from prose", () => {
  // [row text, badge or null, the question that must stay whole after the tag and the badge]
  const cases = [
    ["[G] · risk — Publish release 0.8.2 now?", "risk", "Publish release 0.8.2 now?"],
    ["[H] · risk · confirm — Drop the old tag?", "risk · confirm", "Drop the old tag?"],
    ["[F] [risk] Delete the old release branch?", "[risk]", "Delete the old release branch?"],
    ["[B] risk — Publish release 0.8.2 to the package registry, or hold for QA?", "risk", "Publish release 0.8.2 to the package registry, or hold for QA?"],
    ["[D] risk assessment of the cache layer is done; ship it?", null, "risk assessment of the cache layer is done; ship it?"],
    ["[E] risk-free plan: keep the old cache?", null, "risk-free plan: keep the old cache?"],
    ["[A] Risk: use red or blue?", null, "Risk: use red or blue?"],
    ["[J] risk: use red or blue?", null, "risk: use red or blue?"],
  ];
  for (const [text, badge, question] of cases) {
    const row = splitQuestionText(text);
    assert.equal(row.label, text.slice(0, 3), text);
    assert.equal(row.badge, badge, text);
    if (badge === null) assert.equal(row.rest, question, text);
    else assert.ok(row.rest.endsWith(question), text);
  }
});

// The shapes of `hc ls --json` and `hc machine ls` in the real case: server-1/t1dp ended and is the
// parent of the live server-1/t1dw; machines() names this computer null. The host lists only live
// terminals.
const LIVE_TERMINALS = [
  { address: "server-1/t1dw", state: "live", parent: "server-1/t1dp" },
  { address: "t5", state: "live", parent: null },
];
const READY_MACHINES = [{ name: null, layout: "ready" }, { name: "server-1", layout: "ready" }];

test("a surface's terminal is closed only when a live terminal of its machine with an ID of the same length is newer", () => {
  const at = (terminals, machines = READY_MACHINES) => ({ terminals, machines });
  // Closed: an older ID than a live one of the same length on the same machine.
  assert.equal(terminalState("owner-tasks:t1dp", at(LIVE_TERMINALS), "server-1"), "closed");
  assert.equal(terminalState("owner-tasks:t3", at(LIVE_TERMINALS), null), "closed");
  assert.equal(terminalState("owner-tasks:t1dw", at(LIVE_TERMINALS), "server-1"), "live");
  assert.equal(terminalState("owner-tasks:t5", at(LIVE_TERMINALS), null), "live");

  // Not known: the ID can be newer than each listed one (not published yet, or missed by a stale list).
  assert.equal(terminalState("owner-tasks:t1dz", at(LIVE_TERMINALS), "server-1"), null, "same length, sorts later");
  assert.equal(terminalState("owner-tasks:t1dp0", at(LIVE_TERMINALS), "server-1"), null, "longer, so newer");
  // Not known: a witness of another length proves nothing (text order is not counter order).
  assert.equal(terminalState("owner-tasks:t9", at([{ address: "t10", state: "live" }]), null), null);
  // Not known: the machine is not connected (offline, layout not read yet, or not listed).
  for (const layout of ["unavailable", "loading"]) {
    assert.equal(terminalState("owner-tasks:t1dp", at(LIVE_TERMINALS, [{ name: null, layout: "ready" }, { name: "server-1", layout }]), "server-1"), null);
  }
  assert.equal(terminalState("owner-tasks:t1dp", at(LIVE_TERMINALS, [{ name: null, layout: "ready" }]), "server-1"), null);
  assert.equal(terminalState("owner-tasks:t3", at(LIVE_TERMINALS, [{ name: "server-1", layout: "ready" }]), null), null);
  // Not known: no live terminal of that machine, or no list.
  assert.equal(terminalState("owner-tasks:t1dp", at([]), "server-1"), null);
  assert.equal(terminalState("owner-tasks:t1dp", at([{ address: "t5", state: "live" }]), "server-1"), null);
  assert.equal(terminalState("owner-tasks:t1dp", null, "server-1"), null);
  // Not known: an invalid props.machine is not this computer.
  assert.equal(terminalState("owner-tasks:t3", at(LIVE_TERMINALS), "server-1 "), null);
  // Not known: a legacy ID, another prefix, or an ID that the core cannot make.
  assert.equal(terminalState("owner-tasks", at(LIVE_TERMINALS), "server-1"), null);
  assert.equal(terminalState("notification:t3", at(LIVE_TERMINALS), null), null);
  assert.equal(terminalState("owner-tasks:t0dp", at(LIVE_TERMINALS), "server-1"), null);
});

test("Dismiss hides only the card of a closed coordinator, writes nothing to the socket, holds across a reconnect, and collapses and reopens the block", async () => {
  const gate = eventGate();
  const calls = [];
  let activeSpace = "s1";
  let terminals = LIVE_TERMINALS;
  let machines = READY_MACHINES;
  const spacesDef = [
    { id: "s1", machine: "server-1", terminals: ["server-1/t1dw"] },
    { id: "s2", terminals: ["t5"] },
  ];
  const rail = new Rail({
    block: "owner-rail",
    machine: "server-1",
    run: (name, args) => { calls.push([name, args]); gate.ping(); },
    readContext: () => ({ ...makeSpacesContext(activeSpace, spacesDef), terminals, machines }),
  });
  const sockets = [];
  const makeLink = () => new Link(DEFAULT_ADDRESS, {
    connect: async () => {
      const sock = fakeSocket();
      sockets.push(sock);
      gate.ping();
      return sock;
    },
  });
  const initial = rail.attachLink(makeLink(), new Map());
  const running = rail.runLink(initial, {
    makeLink,
    sleep: async () => {},
    deadline: () => new Promise(() => {}),
    notify: () => gate.ping(),
  });
  const ids = () => rail.shownSurfaces().map((s) => s.id).sort();
  const press = (id) => rail.dismiss(id, rail.shownSurfaces().find((s) => s.id === id).token);
  const blockPx = () => calls.filter(([name, args]) => name === "layout.resize" && args.id === "owner-rail").at(-1)?.[1].px;
  const CLOSED_ID = "owner-tasks:t1dp";
  const LIVE_ID = "owner-tasks:t1dw";

  await gate.until(() => sockets.length === 1 && rail.open);
  sockets[0].push(frame(taskSurface(CLOSED_ID, "task-closed", "")));
  sockets[0].push(frame(taskSurface(LIVE_ID, "task-live", "")));
  await gate.until(() => rail.shownSurfaces().length === 2);
  // While the machine's layout is not read, the rail cannot prove the end: no card can be dismissed.
  machines = [{ name: null, layout: "ready" }, { name: "server-1", layout: "loading" }];
  press(CLOSED_ID);
  press(LIVE_ID);
  assert.deepEqual(ids(), [CLOSED_ID, LIVE_ID], "only the card of a proven closed coordinator can be dismissed");
  machines = READY_MACHINES;

  // In s2 the closed card is the only card: the block is open with it, and Dismiss collapses it.
  activeSpace = "s2";
  rail.syncContext(rail.readContext());
  rail.setContentHeight(300, rail.shownKey());
  assert.ok(blockPx() > CLOSED_PX, "the block shows the card");
  press(CLOSED_ID);
  assert.deepEqual(ids(), []);
  assert.equal(blockPx(), CLOSED_PX, "the block is closed");
  activeSpace = "s1";
  assert.deepEqual(ids(), [LIVE_ID], "Dismiss changes no other card");

  // A reconnect of the socket: the producer sends the same surfaces again, and the card stays hidden.
  sockets[0].drop();
  await gate.until(() => sockets.length === 2 && rail.open);
  sockets[1].push(frame(taskSurface(CLOSED_ID, "task-closed", "")));
  sockets[1].push(frame(taskSurface(LIVE_ID, "task-live", "")));
  await gate.until(() => rail.shownSurfaces().some((s) => s.id === LIVE_ID));
  assert.deepEqual(ids(), [LIVE_ID]);

  // Its terminal live again: the card shows again in s2, and the block opens again.
  activeSpace = "s2";
  terminals = [...LIVE_TERMINALS, { address: "server-1/t1dp", state: "live", parent: null }];
  rail.syncContext(rail.readContext());
  assert.deepEqual(ids(), [CLOSED_ID]);
  rail.setContentHeight(300, rail.shownKey());
  assert.ok(blockPx() > CLOSED_PX, "the block shows the card again");
  assert.ok(sockets.every((sock) => sock.writes.length === 0), "nothing was written to any socket");

  await rail.close();
  await running;
});

test("a dismissed card shows again when its terminal is live again, also while the socket is down, or when the producer deletes or replaces it", () => {
  let terminals = LIVE_TERMINALS;
  const rail = new Rail({
    block: "owner-rail",
    machine: "server-1",
    readContext: () => ({ ...makeSpacesContext("s1", [{ id: "s1", machine: "server-1", terminals: ["server-1/t1dw"] }]), terminals, machines: READY_MACHINES }),
  });
  rail.attachLink({ url: DEFAULT_ADDRESS, send: async () => ({ ok: true }), stop: async () => ({ closed: true }) });
  const ID = "owner-tasks:t1dp";
  const LIVE_AGAIN = [...LIVE_TERMINALS, { address: "server-1/t1dp", state: "live", parent: null }];
  const connect = () => {
    rail.onState({ kind: "connected" });
    rail.onOpen();
    rail.onFrame(frame(taskSurface(ID, "task-closed", "")));
  };
  const ids = () => rail.shownSurfaces().map((s) => s.id);
  const dismissShown = () => {
    rail.dismiss(ID, rail.shownSurfaces().find((s) => s.id === ID).token);
    assert.deepEqual(ids(), [], "the dismissal hid the card");
  };
  connect();

  dismissShown();
  terminals = LIVE_AGAIN;
  assert.deepEqual(ids(), [ID], "a question of a live coordinator is never hidden");
  terminals = LIVE_TERMINALS;
  assert.deepEqual(ids(), [ID], "the live terminal ended the dismissal");

  dismissShown();
  rail.onFrame(frame(msg("deleteSurface", ID)));
  rail.onFrame(frame(taskSurface(ID, "task-closed", "")));
  assert.deepEqual(ids(), [ID], "a delete by the producer forgets the dismissal");

  dismissShown();
  rail.onFrame(frame(msg("deleteSurface", ID), taskSurface(ID, "task-new", "")));
  assert.deepEqual(ids(), [ID], "a delete and a create in one frame forget the dismissal");

  // While the socket is down, the terminal is live for a time and ends again before the reconnect.
  dismissShown();
  rail.onState({ kind: "closed", reason: "offline", wait: 2000 });
  terminals = LIVE_AGAIN;
  rail.syncContext(rail.readContext());
  terminals = LIVE_TERMINALS;
  connect();
  assert.deepEqual(ids(), [ID], "a live terminal seen while the socket was down ended the dismissal");
});

// The path from `el` to the first drawn element that `match` takes, or null.
function pathTo(el, match) {
  if (!el || typeof el !== "object") return null;
  if (match(el)) return [el];
  for (const child of el._children ?? []) {
    const rest = pathTo(child, match);
    if (rest) return [el, ...rest];
  }
  return null;
}

// One left press as GPUI bubbles it: from the drawn element that shows `target` (its text, or the slider track) up to
// `root`, inner handlers first, until one stops it. The focus calls of this press only, and whether it was stopped.
function pressOn(root, target, focused) {
  const path = pathTo(root, (el) => el._widget === target || el._children?.includes(target));
  assert.ok(path, `nothing drawn shows ${target}`);
  focused.length = 0;
  let stopped = false;
  const cx = { stop_propagation: () => { stopped = true; } };
  for (const el of path.reverse()) {
    el._onMouseDown?.({ button: "left", position: { x: 40, y: 30 } }, cx);
    if (stopped) break;
  }
  return { focused: [...focused], stopped };
}

// A shown two-column surface in the space s1. Its left column: a check button whose TextField child is not drawn, the
// question, an answer, a disabled answer, the fields "Other A" and "Other B", a choice and a slider.
function focusRail({ readOnlyA = false, inputs = true, split = true } = {}) {
  let space = "s1";
  let rail;
  const { make, focused } = makeEditors((state, spec, entry) => rail.wireEditor(state, spec, entry));
  rail = new Rail({
    block: "owner-rail",
    makeEditor: make,
    readContext: () => makeSpacesContext(space, [{ id: "s1", terminals: ["t2a"] }, { id: "s2", terminals: ["t9"] }]),
  });
  rail.attachLink({ url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) });
  rail.onState({ kind: "connected" });
  rail.onOpen();
  const button = (id, label, extra = {}) => [
    { id, component: "Button", child: `${id}_lbl`, action: { event: { name: "choose", context: {} } }, ...extra },
    { id: `${id}_lbl`, component: "Text", text: label },
  ];
  const field = (id, label, extra = {}) => ({ id, component: "TextField", label, value: { "@path": `/${id}` }, ...extra });
  const components = [
    { id: "root", component: "Column", "@metadata": { extensions: { owner_rail_layout: "two-column" } }, children: ["header", "body"] },
    { id: "header", component: "Row", children: ["hdr_title"] },
    { id: "hdr_title", component: "Text", variant: "h5", text: "Owner tasks" },
    { id: "body", component: "Row", children: ["left", "right"] },
    { id: "left", component: "Column", children: inputs ? ["q_A", "q_B"] : ["q_text"] },
    { id: "right", component: split ? "Column" : "Row", children: ["right_note"] },
    { id: "right_note", component: "Text", text: "0 of 2 answered" },
    { id: "q_text", component: "Text", text: "First question." },
  ];
  if (inputs) {
    components.push(
      { id: "q_A", component: "Column", children: ["chk_A", "q_text", "ans_A", "off_A", "other_A"] },
      { id: "chk_A", component: "Button", child: "hidden", action: { event: { name: "check", context: {} } }, "@metadata": { extensions: { owner_rail_role: "check" } } },
      field("hidden", "Hidden"),
      ...button("ans_A", "Approve A"),
      ...button("off_A", "Disabled A", { "@checks": [{ condition: { "@call": "required", args: { value: { "@path": "/mustExist" } } }, message: "Unavailable" }] }),
      field("other_A", "Other A", readOnlyA ? { "@metadata": { extensions: { walkr_readOnly: true } } } : {}),
      { id: "q_B", component: "Column", children: ["other_B", "pick", "level"] },
      field("other_B", "Other B"),
      { id: "pick", component: "ChoicePicker", label: "Pick", variant: "mutuallyExclusive", value: { "@path": "/pick" }, options: [{ label: "Yes", value: "yes" }] },
      { id: "level", component: "Slider", label: "Level", value: { "@path": "/level" }, min: 0, max: 10, steps: 5 },
    );
  }
  rail.onFrame(frame(msg("createSurface", "owner-tasks:t2a", {
    catalogId: A2UI_BASIC_CATALOG, components, dataModel: { hidden: "", other_A: "", other_B: "", pick: [], level: 0 },
  })));
  const surface = rail.shownSurfaces()[0];
  const draw = (hairline = true) => buildTwoColumnView(surface, {
    t: {}, hairline, scope: String(surface.token), generation: surface.generation,
    control: (key) => rail.controls.state(key), note: () => null, ...rail.surfaceHandlers(surface),
  }).body;
  return { rail, surface, focused, draw, press: (root, target) => pressOn(root, target, focused), toSpace: (id) => { space = id; } };
}

const FOCUSED_A = { focused: ["other_A"], stopped: true };
const LEFT_ALONE = { focused: [], stopped: false };

test("an empty press in the left column focuses the first drawn editor in both looks; a press on a control is left to it", () => {
  const { focused, draw, press } = focusRail();
  assert.deepEqual(focused, [], "a frame focuses nothing");
  for (const hairline of [true, false]) {
    const body = draw(hairline);
    // Not "hidden": the check button that holds it does not draw it.
    assert.deepEqual(press(body, "First question."), FOCUSED_A, `hairline ${hairline}`);
    // Not stopped: the shell's background press still takes the focus from an editor, as before.
    for (const control of ["Approve A", "Disabled A", "Other A", "Other B", "Yes", "SliderTrack", "0 of 2 answered"]) {
      assert.deepEqual(press(body, control), LEFT_ALONE, `${control}, hairline ${hairline}`);
    }
  }
});

test("the rule skips a read-only field, covers a whole tree without the split, and does nothing without an editor, in another space or on an older draw", () => {
  const readOnly = focusRail({ readOnlyA: true });
  const body = readOnly.draw();
  assert.deepEqual(readOnly.press(body, "First question."), { focused: ["other_B"], stopped: true });
  readOnly.toSpace("s2");
  assert.deepEqual(readOnly.press(body, "First question."), LEFT_ALONE, "another space");

  const whole = focusRail({ split: false });
  assert.deepEqual(whole.press(whole.draw(), "0 of 2 answered"), FOCUSED_A, "without the split the whole tree is the area");

  const locked = focusRail({ inputs: false });
  assert.deepEqual(locked.press(locked.draw(), "First question."), LEFT_ALONE, "no editor");

  const changed = focusRail();
  const old = changed.draw();
  changed.rail.onFrame(frame(msg("updateDataModel", changed.surface.id, { path: "/other_B", value: "typed" })));
  assert.deepEqual(changed.press(old, "First question."), LEFT_ALONE, "a draw of an older generation");
  assert.deepEqual(changed.press(changed.draw(), "First question."), FOCUSED_A);
});

test("a legacy surface body has the same rule; drawn without the rail's area, no element takes a press", () => {
  let rail;
  const { make, focused } = makeEditors((state, spec, entry) => rail.wireEditor(state, spec, entry));
  rail = new Rail({ block: "owner-rail", makeEditor: make });
  rail.attachLink({ url: DEFAULT_ADDRESS, stop: async () => ({ closed: true }) });
  rail.onState({ kind: "connected" });
  rail.onOpen();
  rail.onFrame(frame(taskSurface("owner-tasks:t1", "task-1")));
  const surface = rail.shownSurfaces()[0];
  const view = Object.assign(Object.create(OwnerRail.prototype), { rail });
  const root = { _children: view.surfaceView(surface, {}, false, true).body };
  assert.deepEqual(pressOn(root, "Pick", focused), { focused: ["note"], stopped: true }, "the picker's caption is no control");
  for (const control of ["Approve", "Note", "Submit"]) assert.deepEqual(pressOn(root, control, focused), LEFT_ALONE, control);
  const a2ui = drawNode(surfaceTree(surface).root, view.surfaceEnv(surface, {}, true));
  assert.equal(pathTo(a2ui, (el) => Boolean(el._onMouseDown)), null);
});

test("unsent draft survives a root model write and a same-frame replace, then clears after an action sends it", async () => {
  let rail;
  const { made, make, focused } = makeEditors((state, spec, entry) => rail.wireEditor(state, spec, entry));
  const editorFor = (id) => made.findLast((e) => !e.released && e.entry.componentId === id);
  const link = { url: DEFAULT_ADDRESS, send: async () => ({ ok: true }), stop: async () => ({ closed: true }) };
  rail = new Rail({ block: "owner-rail", makeEditor: make });
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();

  const sid = "owner-tasks:t1";
  const create = (draftKey = "q-A-1") => msg("createSurface", sid, {
    catalogId: A2UI_BASIC_CATALOG,
    components: [
      { id: "root", component: "Column", children: ["other_A", "send"] },
      {
        id: "other_A", component: "TextField", label: "Other", value: { "@path": "/rows/A/other" },
        "@metadata": { extensions: { walkr_draftKey: draftKey } },
      },
      { id: "send_lbl", component: "Text", text: "Send" },
      { id: "send", component: "Button", child: "send_lbl", action: { event: { name: "send", context: { other_A: { "@path": "/rows/A/other" } } } } },
    ],
    dataModel: { rows: { A: { other: "" } } },
  });

  rail.onFrame(frame(create()));
  const editor1 = editorFor("other_A");
  editor1.emit("focus");
  editor1.type("unsent draft");
  editor1.emit("change");
  editor1.set_selected_range({ start: 4, end: 7 });
  const savedRange = editor1.selected_range();

  rail.onFrame(frame(msg("updateDataModel", sid, { path: "/", value: { rows: { A: { other: "" } } } })));
  assert.equal(rail.surfaces.get(sid).data.rows.A.other, "unsent draft");
  assert.equal(editorFor("other_A").value(), "unsent draft");

  rail.onFrame(frame(msg("deleteSurface", sid), create()));
  const second = rail.surfaces.get(sid);
  const editor2 = editorFor("other_A");
  assert.equal(editor1.released, true);
  assert.equal(second.data.rows.A.other, "unsent draft");
  assert.equal(editor2.value(), "unsent draft");
  assert.equal(focused.at(-1), "other_A");
  assert.deepEqual(editor2.selected_range(), savedRange);

  editor2.emit("focus");
  const sent = await rail.pressButton({ surfaceId: sid, token: second.token }, "send", second.generation);
  assert.equal(sent?.action?.context?.other_A, "unsent draft");
  assert.equal(rail.surfaces.get(sid).data.rows.A.other, "");
  assert.equal(editorFor("other_A").value(), "");
  const afterSend = actionMessage(rail.surfaces.get(sid), "send", { editors: rail.controls });
  assert.equal(afterSend.ok, true);
  assert.equal(afterSend.message.action.context.other_A, "");
  rail.onFrame(frame(msg("updateDataModel", sid, { path: "/", value: { rows: { A: { other: "" } } } })));
  assert.equal(rail.surfaces.get(sid).data.rows.A.other, "");
  assert.equal(editorFor("other_A").value(), "");
});

test("unsent draft is not restored into a field with a different walkr_draftKey at the same path", async () => {
  let rail;
  const { made, make } = makeEditors((state, spec, entry) => rail.wireEditor(state, spec, entry));
  const editorFor = (id) => made.findLast((e) => !e.released && e.entry.componentId === id);
  const link = { url: DEFAULT_ADDRESS, send: async () => ({ ok: true }), stop: async () => ({ closed: true }) };
  rail = new Rail({ block: "owner-rail", makeEditor: make });
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();

  const sid = "owner-tasks:t1";
  const components = (draftKey) => [
    { id: "root", component: "Column", children: ["other_A", "send"] },
    {
      id: "other_A", component: "TextField", label: "Other", value: { "@path": "/rows/A/other" },
      "@metadata": { extensions: { walkr_draftKey: draftKey } },
    },
    { id: "send_lbl", component: "Text", text: "Send" },
    { id: "send", component: "Button", child: "send_lbl", action: { event: { name: "send", context: { other_A: { "@path": "/rows/A/other" } } } } },
  ];
  const create = (draftKey) => msg("createSurface", sid, {
    catalogId: A2UI_BASIC_CATALOG,
    components: components(draftKey),
    dataModel: { rows: { A: { other: "" } } },
  });

  rail.onFrame(frame(create("q-A-1")));
  const ed1 = editorFor("other_A");
  ed1.emit("focus");
  ed1.type("old draft");
  ed1.emit("change");

  rail.onFrame(frame(
    msg("updateComponents", sid, { components: components("q-A-2") }),
    msg("updateDataModel", sid, { path: "/", value: { rows: { A: { other: "" } } } }),
  ));
  const inPlace = rail.surfaces.get(sid);
  assert.equal(inPlace.data.rows.A.other, "");
  assert.equal(editorFor("other_A").value(), "");
  const sent1 = await rail.pressButton({ surfaceId: sid, token: inPlace.token }, "send", inPlace.generation);
  assert.equal(sent1?.action?.context?.other_A, "");

  rail.onFrame(frame(msg("updateDataModel", sid, { path: "/", value: { rows: { A: { other: "" } } } })));
  const ed2 = editorFor("other_A");
  ed2.emit("focus");
  ed2.type("second draft");
  ed2.emit("change");

  rail.onFrame(frame(msg("deleteSurface", sid), create("q-A-3")));
  const replaced = rail.surfaces.get(sid);
  assert.equal(replaced.data.rows.A.other, "");
  assert.equal(editorFor("other_A").value(), "");
  const sent2 = await rail.pressButton({ surfaceId: sid, token: replaced.token }, "send", replaced.generation);
  assert.equal(sent2?.action?.context?.other_A, "");
});

test("unsent draft hidden by a view without its input comes back when an input with the same walkr_draftKey returns", () => {
  let rail;
  const { made, make } = makeEditors((state, spec, entry) => rail.wireEditor(state, spec, entry));
  const editorFor = (id) => made.findLast((e) => !e.released && e.entry.componentId === id);
  const link = { url: DEFAULT_ADDRESS, send: async () => ({ ok: true }), stop: async () => ({ closed: true }) };
  rail = new Rail({ block: "owner-rail", makeEditor: make });
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();

  const sid = "owner-tasks:t1";
  const openComponents = [
    { id: "root", component: "Column", children: ["other_A"] },
    {
      id: "other_A", component: "TextField", label: "Other", value: { "@path": "/rows/A/other" },
      "@metadata": { extensions: { walkr_draftKey: "q-A-1" } },
    },
  ];
  const pendingComponents = [
    { id: "root", component: "Column", children: ["pending"] },
    { id: "pending", component: "Text", text: "Sending..." },
  ];

  rail.onFrame(frame(msg("createSurface", sid, {
    catalogId: A2UI_BASIC_CATALOG,
    components: openComponents,
    dataModel: { rows: { A: { other: "" } } },
  })));
  const ed1 = editorFor("other_A");
  ed1.type("kept through pending");
  ed1.emit("change");

  rail.onFrame(frame(
    msg("updateComponents", sid, { components: pendingComponents }),
    msg("updateDataModel", sid, { path: "/", value: { rows: { A: { other: "" } } } }),
  ));
  assert.equal(editorFor("other_A"), undefined);
  assert.equal(rail.surfaces.get(sid).data.rows.A.other, "");

  rail.onFrame(frame(msg("updateComponents", sid, { components: openComponents })));
  assert.equal(rail.surfaces.get(sid).data.rows.A.other, "kept through pending");
  assert.equal(editorFor("other_A").value(), "kept through pending");

  rail.onFrame(frame(msg("updateComponents", sid, { components: pendingComponents })));
  rail.onFrame(frame(msg("updateDataModel", sid, { path: "/rows/A/other", value: "" })));
  rail.onFrame(frame(msg("updateComponents", sid, { components: openComponents })));
  assert.equal(rail.surfaces.get(sid).data.rows.A.other, "");
  assert.equal(editorFor("other_A").value(), "");
});

test("split frame with a root write then a new walkr_draftKey at the same path shows and sends no old text", async () => {
  let rail;
  const { made, make } = makeEditors((state, spec, entry) => rail.wireEditor(state, spec, entry));
  const editorFor = (id) => made.findLast((e) => !e.released && e.entry.componentId === id);
  const link = { url: DEFAULT_ADDRESS, send: async () => ({ ok: true }), stop: async () => ({ closed: true }) };
  rail = new Rail({ block: "owner-rail", makeEditor: make });
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();

  const sid = "owner-tasks:t1";
  const components = (draftKey) => [
    { id: "root", component: "Column", children: ["other_A", "send"] },
    {
      id: "other_A", component: "TextField", label: "Other", value: { "@path": "/rows/A/other" },
      "@metadata": { extensions: { walkr_draftKey: draftKey } },
    },
    { id: "send_lbl", component: "Text", text: "Send" },
    { id: "send", component: "Button", child: "send_lbl", action: { event: { name: "send", context: { other_A: { "@path": "/rows/A/other" } } } } },
  ];

  rail.onFrame(frame(msg("createSurface", sid, {
    catalogId: A2UI_BASIC_CATALOG,
    components: components("q-A-1"),
    dataModel: { rows: { A: { other: "" } } },
  })));
  const ed1 = editorFor("other_A");
  ed1.emit("focus");
  ed1.type("old answer");
  ed1.emit("change");

  rail.onFrame(frame(msg("updateDataModel", sid, { path: "/", value: { rows: { A: { other: "" } } } })));
  assert.equal(rail.surfaces.get(sid).data.rows.A.other, "old answer");

  rail.onFrame(frame(msg("updateComponents", sid, { components: components("q-A-2") })));
  const live = rail.surfaces.get(sid);
  assert.equal(live.data.rows.A.other, "");
  assert.equal(editorFor("other_A").value(), "");
  const sent = await rail.pressButton({ surfaceId: sid, token: live.token }, "send", live.generation);
  assert.equal(sent?.action?.context?.other_A, "");
});

test("a producer write to the path of a focused field shows the producer value in the editor", () => {
  let rail;
  const { made, make } = makeEditors((state, spec, entry) => rail.wireEditor(state, spec, entry));
  const editorFor = (id) => made.findLast((e) => !e.released && e.entry.componentId === id);
  const link = { url: DEFAULT_ADDRESS, send: async () => ({ ok: true }), stop: async () => ({ closed: true }) };
  rail = new Rail({ block: "owner-rail", makeEditor: make });
  rail.attachLink(link);
  rail.onState({ kind: "connected" });
  rail.onOpen();

  const sid = "owner-tasks:t1";
  rail.onFrame(frame(msg("createSurface", sid, {
    catalogId: A2UI_BASIC_CATALOG,
    components: [
      { id: "root", component: "Column", children: ["other_A", "send"] },
      {
        id: "other_A", component: "TextField", label: "Other", value: { "@path": "/rows/A/other" },
        "@metadata": { extensions: { walkr_draftKey: "q-A-1" } },
      },
      { id: "send_lbl", component: "Text", text: "Send" },
      { id: "send", component: "Button", child: "send_lbl", action: { event: { name: "send", context: { other_A: { "@path": "/rows/A/other" } } } } },
    ],
    dataModel: { rows: { A: { other: "" } } },
  })));

  const editor = editorFor("other_A");
  editor.emit("focus");
  editor.type("draft");
  editor.emit("change");
  assert.equal(rail.surfaces.get(sid).data.rows.A.other, "draft");

  rail.onFrame(frame(msg("updateDataModel", sid, { path: "/rows/A/other", value: "server" })));
  const live = rail.surfaces.get(sid);
  assert.equal(live.data.rows.A.other, "server");
  assert.equal(editor.value(), "server");
  const nextAction = actionMessage(live, "send", { editors: rail.controls });
  assert.equal(nextAction.ok, true);
  assert.equal(nextAction.message.action.context.other_A, "server");

  editor.type(`${editor.value()}!`);
  editor.emit("change");
  assert.equal(live.data.rows.A.other, "server!");
});
