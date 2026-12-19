// node --test mods-local/artifacts/*.test.js
// A click on the Artifacts rail button with a count mark: which new page opens, when, and that it
// is chosen before the open panel moves the seen list.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { parseList, parseStatus } from "./logic.js";
import { NEW_KEY, SEEN_KEY, countNewPages, oldestNewPage, openPlan } from "./new-mark.js";
import { mountRequests } from "../_lib/rail-open.js";

const STATUS = parseStatus(JSON.stringify({ state: "running", url: "http://127.0.0.1:6790/artifactr", schema: 2, pid: 1, port: 6790, host: "127.0.0.1", pages: { artifactr: "http://127.0.0.1:6790/artifactr" } }));
const slug = (c) => c.repeat(32);
const page = (c, created) => ({ slug: slug(c), title: `page ${c}`, expires: "never", created });
// The JSON form, newest first as the CLI lists it, and the text form of an older CLI (no time).
const json = (pages) => parseList(JSON.stringify(pages), STATUS);
const text = (letters) => parseList(letters.map((c) => `${slug(c)}\tpage ${c}\tnever`).join("\n"), STATUS);
const seen = (letters) => ({ slugs: letters.map(slug) });
const url = (c) => `http://127.0.0.1:6790/v/${slug(c)}`;

test("the oldest new page has the oldest creation time, also when the list is in another order", () => {
  const list = json([page("d", "2026-11-27T10:00:00Z"), page("c", "2026-11-27T08:00:00Z"), page("b", "2026-11-27T09:00:00Z"), page("a", "2026-11-26T00:00:00Z")]);
  assert.equal(oldestNewPage(list.entries, seen(["a"])).url, url("c"));
  // Of two with the same time, the later one in the list.
  const same = json([page("c", "2026-11-27T08:00:00Z"), page("b", "2026-11-27T08:00:00Z"), page("a", "2026-11-26T00:00:00Z")]);
  assert.equal(oldestNewPage(same.entries, seen(["a"])).url, url("b"));
});

test("with the text form, or a new page with no time, the last new row of the list is the oldest", () => {
  const list = text(["d", "c", "b", "a"]);
  assert.equal(list.entries[0].created, null);
  assert.equal(oldestNewPage(list.entries, seen(["a"])).url, url("b"));
  const mixed = json([page("c", "2026-11-27T08:00:00Z"), page("b", null), page("a", "2026-11-20T00:00:00Z")]);
  assert.equal(oldestNewPage(mixed.entries, seen([])).url, url("a"));
  assert.equal(oldestNewPage(mixed.entries, seen(["a"])).url, url("b"));
});

test("only a page that counts for the mark is chosen: none with a seen list that is missing or damaged, or a cut list", () => {
  const list = json([page("c", "2026-11-27T08:00:00Z"), page("b", "2026-11-27T07:00:00Z"), page("a", "2026-11-26T00:00:00Z")]);
  for (const bad of [null, "bad", {}, { slugs: [1] }]) assert.equal(oldestNewPage(list.entries, bad), null);
  assert.equal(oldestNewPage(list.entries, seen(["c", "b", "a"])), null);
  assert.equal(oldestNewPage(list.entries, seen(["a"]), { more: true, dropped: 0 }), null);
  assert.equal(oldestNewPage(list.entries, seen(["a"]), { more: false, dropped: 1 }), null);
  // The same pages count for the mark: a page is chosen exactly when the count is above 0.
  for (const saved of [seen([]), seen(["a"]), seen(["c", "b", "a"]), null]) {
    assert.equal(oldestNewPage(list.entries, saved) !== null, countNewPages(list.entries, saved, false).count > 0, JSON.stringify(saved));
  }
});

test("the page is chosen from the seen list before the open panel moves it", () => {
  const list = json([page("b", "2026-11-27T08:00:00Z"), page("a", "2026-11-26T00:00:00Z")]);
  const before = seen(["a"]);
  assert.equal(oldestNewPage(list.entries, before).url, url("b"));
  const after = countNewPages(list.entries, before, true).seen;
  assert.equal(oldestNewPage(list.entries, after), null, "after the open panel moved it, no page is new");
});

test("a request waits for the status, a button command and the first good list; a server that does not run opens nothing", () => {
  const list = json([page("b", "2026-11-27T08:00:00Z"), page("a", "2026-11-26T00:00:00Z")]);
  const base = { status: STATUS, listed: list, busy: null, entries: list.entries, seen: seen(["a"]), more: false, dropped: 0 };
  assert.deepEqual(openPlan(base), { target: url("b") });
  assert.deepEqual(openPlan({ ...base, status: null }), { wait: true });
  assert.deepEqual(openPlan({ ...base, status: { kind: "unknown", reason: "x" } }), { wait: true });
  assert.deepEqual(openPlan({ ...base, busy: "restart" }), { wait: true });
  assert.deepEqual(openPlan({ ...base, listed: null, entries: [] }), { wait: true });
  assert.deepEqual(openPlan({ ...base, status: { ...STATUS, kind: "stopped" } }), { target: null });
  assert.deepEqual(openPlan({ ...base, status: { kind: "missing" } }), { target: null });
  assert.deepEqual(openPlan({ ...base, seen: seen(["b", "a"]) }), { target: null });
});

test("a failed list read after a good one gives no target: the rows of the good read stay but open nothing", () => {
  const list = json([page("b", "2026-11-27T08:00:00Z"), page("a", "2026-11-26T00:00:00Z")]);
  const base = { status: STATUS, listed: list, busy: null, entries: list.entries, seen: seen(["a"]), more: false, dropped: 0 };
  assert.deepEqual(openPlan(base), { target: url("b") });
  const failed = { ...base, listError: "The page list was not read (exit 1); run artifactr doctor in a terminal to find the cause, and the panel tries again in 30 s." };
  assert.deepEqual(openPlan(failed), { target: null });
  assert.deepEqual(openPlan({ ...failed, listed: null, entries: [] }), { target: null }, "also a first read that failed");
});

// Stand-ins of the modules of the app, so that the view loads under Node: shared values in
// `globalThis.__artifactsShared`, the layout in `globalThis.__artifactsLayout`.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (["gpui-kit", "gpui-base", "herdr"].includes(specifier)) return { url: `stub:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(address, context, nextLoad) {
    const sources = {
      "stub:gpui-kit": "export class View {}\nexport const div = () => null;\n",
      "stub:gpui-base": "export const v_flex = () => null, h_flex = () => null, v_virtual_list = () => null;\nexport const InputState = {}, Input = {}, Scrollbar = {};\n",
      "stub:herdr": `
        export const checking = () => true;
        export const layout = () => globalThis.__artifactsLayout ?? null, props = () => null, settings = () => ({}), theme = () => ({});
        export const shared = (key) => globalThis.__artifactsShared?.[key] ?? null;
        export const setShared = (key, value) => { (globalThis.__artifactsShared ??= {})[key] = value; };
        export const run = (name, args) => { globalThis.__artifactsRuns?.push([name, args]); };
        export const notify = (note) => { globalThis.__artifactsToasts?.push(note); return "t1"; };
        export const home = () => "/nonexistent-home";
        export async function exec(program, args) {
          if (globalThis.__artifactsExec) return globalThis.__artifactsExec(program, args);
          throw new Error("no program runs in this test");
        }
      `,
    };
    if (sources[address]) return { format: "module", shortCircuit: true, source: sources[address] };
    return nextLoad(address, context);
  },
});

// A view of the right rail with a good list of the running server; its block is open (not folded).
async function railView(list) {
  const { default: Artifacts } = await import("./main.js");
  globalThis.__artifactsLayout = { id: "root", type: "row", children: [{ id: "right", type: "column", children: [{ id: "artifacts", type: "block", content: { mod: "artifacts" } }] }] };
  const view = new Artifacts();
  const startedAt = Date.now() - 1000;
  Object.assign(view, { isCheck: false, status: STATUS, listed: list, listError: null, busy: null, published: null, openError: null, startedAt, requests: mountRequests(null, startedAt) });
  view.take(list);
  return view;
}

test("the open panel opens the oldest new page one time, and only then moves the seen list", async () => {
  const opened = [];
  const cx = { notify() {}, open_url(address) { opened.push(address); } };
  const list = json([page("c", "2026-11-27T10:00:00Z"), page("b", "2026-11-27T08:00:00Z"), page("a", "2026-11-26T00:00:00Z")]);
  const view = await railView(list);
  try {
    const now = Date.now();
    globalThis.__artifactsShared = { [SEEN_KEY]: seen(["a"]), "artifacts.open-request": { id: "abc-1", at: now, block: "artifacts" } };
    assert.equal(view.isWriter(), true);
    view.syncNew(cx, now + 100);
    assert.deepEqual(opened, [url("b")], "one page: the oldest new one");
    assert.equal(globalThis.__artifactsShared["artifacts.open-request"], null);
    assert.deepEqual(new Set(globalThis.__artifactsShared[SEEN_KEY].slugs), new Set(["c", "b", "a"].map(slug)), "the open panel moved the seen list after the choice");
    assert.equal(globalThis.__artifactsShared[NEW_KEY].count, 0);
    view.syncNew(cx, now + 1100);
    assert.equal(opened.length, 1);
    assert.equal(view.openError, null);
  } finally {
    view.close();
    globalThis.__artifactsShared = undefined;
    globalThis.__artifactsLayout = undefined;
  }
});

test("while a request waits, the open panel keeps the seen list; a stale request opens nothing", async () => {
  const opened = [];
  const cx = { notify() {}, open_url(address) { opened.push(address); } };
  const list = json([page("b", "2026-11-27T08:00:00Z"), page("a", "2026-11-26T00:00:00Z")]);
  const view = await railView(list);
  try {
    const now = Date.now();
    globalThis.__artifactsShared = { [SEEN_KEY]: seen(["a"]), "artifacts.open-request": { id: "abc-2", at: now, block: "artifacts" } };
    view.busy = "restart";
    view.syncNew(cx, now + 100);
    assert.deepEqual(globalThis.__artifactsShared[SEEN_KEY], seen(["a"]), "the seen list waits with the request");
    assert.notEqual(globalThis.__artifactsShared["artifacts.open-request"], null);
    view.busy = null;
    // Past 10 s the request is dropped; then the open panel moves the seen list, and nothing opens.
    view.syncNew(cx, now + 10_001);
    assert.equal(globalThis.__artifactsShared["artifacts.open-request"], null);
    assert.deepEqual(opened, []);
    assert.equal(globalThis.__artifactsShared[SEEN_KEY].slugs.length, 2);
  } finally {
    view.close();
    globalThis.__artifactsShared = undefined;
    globalThis.__artifactsLayout = undefined;
  }
});

test("the panel runs servr and artifactr, never artifacts", async () => {
  const ran = [];
  const statusJson = JSON.stringify({
    state: "running", url: "http://127.0.0.1:6790/artifactr", schema: 2, pid: 1, port: 6790, host: "127.0.0.1",
    pages: { root: "http://127.0.0.1:6790/", artifactr: "http://127.0.0.1:6790/artifactr" },
  });
  globalThis.__artifactsExec = async (program, args) => {
    ran.push([program, ...args]);
    if (program === "servr") throw new Error("cannot run servr: No such file or directory (os error 2)");
    if (args[1] === "status") return { code: 0, stdout: statusJson, stderr: "" };
    if (args[2] === "list") return { code: 0, stdout: "[]", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const spawned = [];
  const cx = { notify() {}, spawn(work) { spawned.push(work); }, open_url() {} };
  const view = await railView(json([]));
  Object.assign(view, { programs: {}, reading: null, armed: null, serial: 0, fence: 0, stored: 0, statusEndedAt: -Infinity, listEndedAt: -Infinity, listFailedAt: null });
  try {
    const answer = await view.statusAnswer();
    assert.equal(answer.kind, "running");
    assert.equal(answer.index, "http://127.0.0.1:6790/artifactr");
    view.status = answer;
    view.statusEndedAt = Date.now();
    view.readList(cx);
    for (const work of spawned.splice(0)) await work(cx);
    view.act("restart", cx, "http://127.0.0.1:6790 pid 1");
    for (const work of spawned.splice(0)) await work(cx);
    // Each run is `servr` or `artifactr`, on PATH or in ~/.local/bin; the list comes from `artifactr`.
    assert.ok(ran.length >= 3 && ran.every(([program]) => /(^|\/)(servr|artifactr)$/.test(program)));
    assert.ok(ran.some(([program, ...args]) => program === "artifactr" && args.includes("list")));
  } finally {
    view.close();
    globalThis.__artifactsExec = undefined;
    globalThis.__artifactsShared = undefined;
    globalThis.__artifactsLayout = undefined;
  }
});

test("new artifact fires toast and rail peek once when collapsed, skips startup and repeat polls, and restores rail", async () => {
  const { default: Artifacts } = await import("./main.js");
  const { createArrivalTracker, PEEK_KEY } = await import("../_lib/rail-signal.js");
  const apply = (tree, commands) => {
    const find = (n, id) => (n?.id === id ? n : (n?.children ?? []).map((c) => find(c, id)).find(Boolean) ?? null);
    for (const [name, args] of commands) {
      if (name === "layout.show" || name === "layout.hide") find(tree, args.id).hidden = name === "layout.hide";
      else if (name === "layout.select") find(tree, args.stack).active = args.child;
      else if (name === "layout.resize") find(tree, args.id).size = args.weight ? { weight: args.weight } : { px: args.px };
    }
  };
  const tree = {
    id: "root",
    type: "row",
    children: [
      { id: "work-main", type: "column", children: [{ id: "main", type: "block", content: { tab: "active" } }] },
      {
        id: "right",
        type: "stack",
        active: "right-strip",
        size: { px: 44 },
        children: [
          { id: "right-panels", type: "column", children: [{ id: "artifacts", type: "block", content: { mod: "artifacts" }, size: { px: 244 } }] },
          { id: "right-strip", type: "column", children: [{ id: "rail-strip", type: "block", content: { mod: "rail-resize", props: { view: "strip" } } }] },
        ],
      },
    ],
  };
  const before = JSON.parse(JSON.stringify(tree));
  const toasts = (globalThis.__artifactsToasts = []);
  const runs = (globalThis.__artifactsRuns = []);
  const opened = [];
  const cx = { notify() {}, open_url(address) { opened.push(address); } };
  globalThis.__artifactsLayout = tree;
  globalThis.__artifactsShared = { layout: "tenant-hairline", [SEEN_KEY]: seen(["a"]) };
  const view = new Artifacts();
  const startedAt = Date.now() - 1000;
  Object.assign(view, {
    isCheck: false, status: STATUS, listed: null, listError: null, listFailedAt: null, busy: null, published: null,
    openError: null, startedAt, requests: mountRequests(null, startedAt),
    signalTracker: createArrivalTracker(), freshUntil: new Map(), pendingPeek: null,
  });
  try {
    const t0 = Date.now();
    // 1. Startup list with existing page A fires nothing.
    const text1 = JSON.stringify([page("a", "2026-12-18T10:00:00Z")]);
    view.takeList(STATUS, text1, null, cx);
    assert.equal(toasts.length, 0, "startup list must fire no toast");
    assert.equal(runs.length, 0, "startup list must not move rail");

    // 2. Second poll with the same list fires nothing.
    view.takeList(STATUS, text1, null, cx);
    assert.equal(toasts.length, 0);
    assert.equal(runs.length, 0);

    // 3. New artifact B arrives -> fires 1 toast + starts rail peek.
    const text2 = JSON.stringify([page("b", "2026-12-18T11:00:00Z"), page("a", "2026-12-18T10:00:00Z")]);
    view.takeList(STATUS, text2, null, cx);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].action.name, `flat-tabs.signal-open/artifacts/${slug("b")}`);
    assert.ok(globalThis.__artifactsShared[PEEK_KEY], "rail peek record saved");
    assert.ok(runs.length > 0, "rail peek commands emitted");
    apply(tree, runs.splice(0));
    assert.equal(tree.children[1].active, "right-panels");
    // While peeked, artifacts.seen must NOT acknowledge B so the badge survives if the rail collapses back.
    view.syncNew(cx, t0 + 100);
    assert.equal(globalThis.__artifactsShared[NEW_KEY].count, 1);

    // 4. Repeat poll with [B, A] fires nothing.
    view.takeList(STATUS, text2, null, cx);
    assert.equal(toasts.length, 1);

    // 5. Peek confirms and restores exact prior collapsed rail state after timeout.
    view.stepPeek(cx, t0 + 100);
    assert.equal(globalThis.__artifactsShared[PEEK_KEY].confirmed, true);
    view.stepPeek(cx, t0 + 10_000);
    assert.equal(globalThis.__artifactsShared[PEEK_KEY], null);
    apply(tree, runs.splice(0));
    assert.deepEqual(tree, before, "rail restored to exact prior state");

    // 6. Clicking toast open-request opens the exact requested artifact B.
    globalThis.__artifactsShared["artifacts.open-request"] = { id: "sig-1", at: t0 + 10_500, block: "artifacts", item: { slug: slug("b") } };
    view.serveOpen(cx, t0 + 10_600);
    assert.deepEqual(opened, [url("b")]);
  } finally {
    view.close();
    globalThis.__artifactsToasts = undefined;
    globalThis.__artifactsRuns = undefined;
    globalThis.__artifactsShared = undefined;
    globalThis.__artifactsLayout = undefined;
  }
});
