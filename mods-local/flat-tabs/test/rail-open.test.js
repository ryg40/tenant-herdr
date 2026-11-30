// node --test mods-local/flat-tabs/test/*.test.js
// A click on a marked rail button: the request to the panel mod (../_lib/rail-open.js), the
// decision of the button (railClick of rail-buttons.js), and the order of the tab bar's calls.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { OPEN_KEYS, OPEN_MAX_AGE_MS, blockOwners, mountRequests, newRequest, ownBlock, requestState, takeRequest } from "../../_lib/rail-open.js";
import { RAIL, railClick, railCommands } from "../rail-buttons.js";
import { RAIL_MARK_MAX_AGE_MS } from "../rail-mark.js";

const NOW = 1_700_000_000_000;
const STARTED = NOW - 60_000;
const walkr = RAIL.find((entry) => entry.mod === "walkr");
const artifacts = RAIL.find((entry) => entry.mod === "artifacts");
const files = RAIL.find((entry) => entry.id === "tree");
const random = () => 0.5;

// A rail with a Files, an Artifacts and a Walkr block; `walkrBlock` changes the Walkr block.
const layoutWith = (walkrBlock = {}, right = {}) => ({
  id: "root",
  type: "row",
  children: [
    { id: "main", type: "block", content: { tab: "active" } },
    { id: "right", type: "column", ...right, children: [
      { id: "tree", type: "block", content: { mod: "rail-files" } },
      { id: "artifacts", type: "block", content: { mod: "artifacts" }, hidden: true },
      { id: "walkr", type: "block", content: { mod: "walkr" }, ...walkrBlock },
    ] },
  ],
});
const mark = (count = 2, at = NOW - 1000) => ({ count, at });

// One turn of a panel copy on a store (`{ [key]: value }`): what rail-open.js asks the view to do.
// `requests` of mountRequests; by default the copy is the block of each request, alone.
function serve(store, key, now, requests, plan, owners = () => 1) {
  const step = takeRequest(store[key], now, requests, owners, plan);
  if (step.clear) store[key] = null;
  return step;
}
const started = () => mountRequests(null, STARTED);

test("a new request is fresh for a panel copy that started before it, and has a new id each time", () => {
  const first = newRequest(NOW, "walkr");
  const second = newRequest(NOW, "walkr");
  assert.equal(first.at, NOW);
  assert.equal(first.block, "walkr");
  assert.notEqual(first.id, second.id);
  assert.equal(requestState(first, NOW, STARTED), "fresh");
});

test("a request older than 10 s, from before the copy started, or in the future is stale", () => {
  const request = newRequest(NOW, "walkr", random);
  assert.equal(requestState(request, NOW + OPEN_MAX_AGE_MS, STARTED), "fresh");
  assert.equal(requestState(request, NOW + OPEN_MAX_AGE_MS + 1, STARTED), "stale");
  // A reload of the mod or a new start of the app: the copy starts after the request.
  assert.equal(requestState(request, NOW + 1, NOW + 1), "stale");
  assert.equal(requestState(request, NOW - OPEN_MAX_AGE_MS - 1, STARTED), "stale");
});

test("a value that is no request is none, and only a value that is there gets cleared", () => {
  for (const bad of [{}, [], "x", { id: "a b", at: NOW, block: "walkr" }, { id: "a-1", at: Number.NaN, block: "walkr" }, { id: 7, at: NOW, block: "walkr" }, { id: "a-1", at: NOW }, { id: "a-1", at: NOW, block: "" }]) {
    assert.equal(requestState(bad, NOW, STARTED), "none", JSON.stringify(bad));
    assert.deepEqual(takeRequest(bad, NOW, started(), () => 1, () => assert.fail("no plan for no request")), { state: "none", clear: true, target: null });
  }
  for (const empty of [null, undefined]) {
    assert.deepEqual(takeRequest(empty, NOW, started(), () => 1, () => assert.fail("no plan")), { state: "none", clear: false, target: null });
  }
});

test("a fresh request is taken one time: cleared and opened, then nothing is left", () => {
  const store = { "walkr.open-request": newRequest(NOW, "walkr", random) };
  const requests = started();
  let plans = 0;
  const plan = () => { plans += 1; return { target: "oldest" }; };
  assert.deepEqual(serve(store, "walkr.open-request", NOW + 500, requests, plan), { state: "open", clear: true, target: "oldest" });
  assert.equal(store["walkr.open-request"], null);
  assert.equal(serve(store, "walkr.open-request", NOW + 1000, requests, plan).target, null);
  assert.equal(plans, 1);
});

test("of two copies on one store, only the first that serves opens the page", () => {
  const store = { "artifacts.open-request": newRequest(NOW, "artifacts", random) };
  const opened = [];
  for (const copy of ["rail", "second window"]) {
    const step = serve(store, "artifacts.open-request", NOW + 100, started(), () => ({ target: `${copy} page` }));
    if (step.target) opened.push(step.target);
  }
  assert.deepEqual(opened, ["rail page"]);
});

test("a request made before the first list waits, then opens one page at the first good read", () => {
  const store = { "walkr.open-request": newRequest(NOW, "walkr", random) };
  const requests = started();
  const wait = () => ({ wait: true });
  assert.deepEqual(serve(store, "walkr.open-request", NOW + 500, requests, wait), { state: "wait", clear: false, target: null });
  assert.equal(serve(store, "walkr.open-request", NOW + 5000, requests, wait).state, "wait");
  assert.notEqual(store["walkr.open-request"], null, "a waiting request stays");
  assert.equal(serve(store, "walkr.open-request", NOW + 6000, requests, () => ({ target: "first" })).target, "first");
  assert.equal(store["walkr.open-request"], null);
});

test("a request that waits past 10 s is dropped without a plan, and a read that finds nothing opens nothing", () => {
  const store = { "walkr.open-request": newRequest(NOW, "walkr", random) };
  const requests = started();
  assert.equal(serve(store, "walkr.open-request", NOW + 9000, requests, () => ({ wait: true })).state, "wait");
  assert.deepEqual(serve(store, "walkr.open-request", NOW + OPEN_MAX_AGE_MS + 1, requests, () => assert.fail("no plan")), { state: "stale", clear: true, target: null });
  assert.equal(store["walkr.open-request"], null);
  const stale = { "walkr.open-request": newRequest(NOW, "walkr", random) };
  assert.deepEqual(serve(stale, "walkr.open-request", NOW + 100, started(), () => ({ target: null })), { state: "empty", clear: true, target: null });
  assert.equal(stale["walkr.open-request"], null);
});

test("without a mark, a click shows or hides the block as before and asks for no page", () => {
  const hidden = layoutWith({ hidden: true });
  const shown = layoutWith();
  for (const root of [hidden, shown]) {
    const click = railClick(root, walkr, null, NOW, STARTED, null, random);
    assert.deepEqual(click, { commands: railCommands(root, walkr), request: null, folds: null });
  }
  assert.deepEqual(railClick(hidden, walkr, null, NOW, STARTED, null).commands, [["layout.show", { id: "walkr" }]]);
  assert.deepEqual(railClick(shown, walkr, null, NOW, STARTED, null).commands, [["layout.hide", { id: "walkr" }]]);
  // A stale mark, or one from before the tab bar started, is no mark.
  assert.equal(railClick(hidden, walkr, mark(2, NOW - RAIL_MARK_MAX_AGE_MS - 1), NOW, STARTED, null).request, null);
  assert.equal(railClick(hidden, walkr, mark(2, STARTED - 1), NOW, STARTED, null).request, null);
  assert.equal(railClick(hidden, walkr, mark(0), NOW, STARTED, null).request, null);
  // The Files button has no mark.
  assert.deepEqual(railClick(hidden, files, mark(), NOW, STARTED, null), { commands: railCommands(hidden, files), request: null, folds: null });
});

test("while the panel is open, a click hides it as before, also with a published count", () => {
  const click = railClick(layoutWith(), walkr, mark(), NOW, STARTED, null, random);
  assert.deepEqual(click, { commands: [["layout.hide", { id: "walkr" }]], request: null, folds: null });
});

test("with a mark, a click on a hidden block shows it and writes one open request for its mod", () => {
  const click = railClick(layoutWith({ hidden: true }, { hidden: true }), walkr, mark(), NOW, STARTED, null, random);
  assert.deepEqual(click.commands, [["layout.show", { id: "right" }], ["layout.show", { id: "walkr" }]]);
  assert.equal(click.request.key, OPEN_KEYS.walkr);
  assert.equal(click.request.key, "walkr.open-request");
  assert.equal(requestState(click.request.value, NOW, STARTED), "fresh");
  assert.equal(click.request.value.block, "walkr", "the request names the block that the commands show");
  assert.equal(click.folds, null);
  const other = railClick(layoutWith(), artifacts, mark(1), NOW, STARTED, null, random);
  assert.deepEqual(other.commands, [["layout.show", { id: "artifacts" }]]);
  assert.equal(other.request.key, "artifacts.open-request");
});

test("with a mark, a click on a folded block opens it to its saved size and does not hide it", () => {
  const folds = { walkr: { px: 300 }, artifacts: { weight: 2 } };
  const folded = railClick(layoutWith({ size: { px: 42 } }), walkr, mark(), NOW, STARTED, folds, random);
  assert.deepEqual(folded.commands, [["layout.resize", { id: "walkr", px: 300 }]]);
  assert.deepEqual(folded.folds, { artifacts: { weight: 2 } });
  assert.equal(folded.request.key, "walkr.open-request");
  // Hidden and folded: shown, then opened.
  const both = railClick(layoutWith({ size: { px: 42 }, hidden: true }), walkr, mark(), NOW, STARTED, null, random);
  assert.deepEqual(both.commands, [["layout.show", { id: "walkr" }], ["layout.resize", { id: "walkr", weight: 1 }]]);
  assert.deepEqual(both.folds, {});
});

test("a replayed request opens nothing: the same value again, a value there at the start, a time at the start or in the future", () => {
  const key = "walkr.open-request";
  const plan = () => ({ target: "oldest" });
  // The same value written again after the take: the copy took its id.
  const request = newRequest(NOW, "walkr", random);
  const store = { [key]: request };
  const requests = started();
  assert.equal(serve(store, key, NOW + 100, requests, plan).target, "oldest");
  store[key] = { ...request };
  assert.deepEqual(serve(store, key, NOW + 200, requests, () => assert.fail("no plan")), { state: "taken", clear: true, target: null });
  assert.equal(store[key], null);
  // A value in the store when the copy starts (a reload, a new start of the app) is cleared and
  // never served, whatever its time says.
  const restart = NOW + 1000;
  const kept = newRequest(restart + 500, "walkr", random);
  const mounted = mountRequests(kept, restart);
  assert.equal(mounted.clear, true);
  assert.deepEqual(serve({ [key]: kept }, key, restart + 600, mounted, () => assert.fail("no plan")), { state: "taken", clear: true, target: null });
  assert.equal(mountRequests(null, restart).clear, false);
  // A time equal to the start of the copy (here 500 ms ago), and any time in the future.
  const recent = NOW - 500;
  for (const at of [recent, NOW + 1, NOW + OPEN_MAX_AGE_MS]) {
    const value = newRequest(at, "walkr", random);
    assert.deepEqual(serve({ [key]: value }, key, NOW, mountRequests(null, recent), () => assert.fail("no plan")), { state: "stale", clear: true, target: null }, String(at - NOW));
  }
  assert.equal(serve({ [key]: newRequest(recent + 1, "walkr", random) }, key, NOW, mountRequests(null, recent), plan).target, "oldest", "1 ms after the start is fresh");
});

test("a request for another block is not served, and the button asks no page for a block of another mod", () => {
  const key = "walkr.open-request";
  // The layout of the copy: two Walkr blocks, the rail one and a second one with other props.
  const root = layoutWith();
  root.children.push({ id: "walkr-2", type: "block", content: { mod: "walkr", props: { lan: true } } });
  const rail = (block) => blockOwners(root, block, "walkr", null);
  const store = { [key]: newRequest(NOW, "walkr-2", random) };
  assert.deepEqual(serve(store, key, NOW + 100, started(), () => assert.fail("no plan"), rail), { state: "other", clear: false, target: null });
  assert.notEqual(store[key], null, "the request stays for its block");
  assert.equal(ownBlock(root, "walkr", "walkr", null), true);
  assert.equal(ownBlock(root, "walkr", "walkr", { lan: true }), false, "a copy with other props is another block");
  assert.equal(ownBlock(root, "walkr", "walkr", { overlay: "o1" }), false, "an overlay copy is no block");
  // Two blocks with the same mod and props: a copy cannot tell which one it is, so none serves.
  const twins = layoutWith();
  twins.children.push({ id: "walkr-2", type: "block", content: { mod: "walkr" } });
  assert.equal(ownBlock(twins, "walkr", "walkr", null), false);
  // A folded Files block under the id `artifacts`, the Artifacts block under another id: no request.
  const probe = { id: "root", type: "row", children: [{ id: "right", type: "column", children: [
    { id: "artifacts", type: "block", content: { mod: "files" }, size: { px: 42 } },
    { id: "pages", type: "block", content: { mod: "artifacts" } },
  ] }] };
  const click = railClick(probe, artifacts, mark(), NOW, STARTED, null, random);
  assert.equal(click.request, null);
  assert.deepEqual(click.commands, railCommands(probe, artifacts));
  // The same with the Files block hidden, not folded.
  delete probe.children[0].children[0].size;
  probe.children[0].children[0].hidden = true;
  assert.equal(railClick(probe, artifacts, mark(), NOW, STARTED, null, random).request, null);
});

// Stand-ins of the modules of the app, so that the tab bar loads under Node. Each call of
// `setShared` and `run` goes to `globalThis.__tabsCalls`; the shared values are `globalThis.__tabsShared`.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (["gpui-kit", "gpui-base", "herdr"].includes(specifier)) return { url: `stub:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(address, context, nextLoad) {
    const sources = {
      "stub:gpui-kit": "export class View {}\nexport const div = () => null, svg = () => null, image = () => null;\n",
      "stub:gpui-base": "export const v_flex = () => null, h_flex = () => null;\nexport const ScrollHandle = { new: () => ({}) };\n",
      "stub:herdr": `
        const none = () => null;
        export const spaces = () => [], machines = () => [], panes = () => [], terminals = () => [], keys = () => ({});
        export const openOverlay = none, closeOverlay = none, notify = none, theme = () => ({}), window = none, settings = () => ({});
        export const props = none, checking = () => true, nextCommand = () => new Promise(() => {});
        export const exec = async () => ({ code: 1, stdout: "" }), hc = async () => ({ code: 1, stdout: "" });
        export const layout = () => globalThis.__tabsLayout ?? null;
        export const shared = (key) => globalThis.__tabsShared?.[key] ?? null;
        export const setShared = (key, value) => { globalThis.__tabsCalls.push(["setShared", key]); (globalThis.__tabsShared ??= {})[key] = value; };
        export const run = (name, args) => { globalThis.__tabsCalls.push(["run", name, args]); };
      `,
    };
    if (sources[address]) return { format: "module", shortCircuit: true, source: sources[address] };
    return nextLoad(address, context);
  },
});

test("the tab bar writes the open request before it runs the layout commands, and none without a mark", async () => {
  const { default: Tabs } = await import("../main.js");
  const bar = new Tabs();
  bar.startedAt = Date.now() - 1000;
  try {
    globalThis.__tabsLayout = layoutWith({ hidden: true });
    globalThis.__tabsCalls = [];
    globalThis.__tabsShared = { "walkr.waiting": { count: 1, at: Date.now() } };
    bar.clickRail(walkr);
    assert.deepEqual(globalThis.__tabsCalls, [["setShared", "walkr.open-request"], ["run", "layout.show", { id: "walkr" }]]);
    assert.equal(requestState(globalThis.__tabsShared["walkr.open-request"], Date.now(), bar.startedAt), "fresh");
    globalThis.__tabsCalls = [];
    globalThis.__tabsShared = {};
    bar.clickRail(walkr);
    assert.deepEqual(globalThis.__tabsCalls, [["run", "layout.show", { id: "walkr" }]]);
  } finally {
    globalThis.__tabsLayout = globalThis.__tabsCalls = globalThis.__tabsShared = undefined;
  }
});
