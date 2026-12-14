import test from "node:test";
import assert from "node:assert/strict";
import {
  ACTIVE_RUN_KEY,
  COORDINATOR_TOKENS_INTERVAL_MS,
  COORDINATOR_TOKENS_TIMEOUT_MS,
  DRY_RUN_TIMEOUT_MS,
  LAST_START_KEY,
  LOCAL_LOCK_GRACE_MS,
  MODELS_TIMEOUT_MS,
  PREVIEW_EPOCH_KEY,
  RoleSetRunner,
  START_TIMEOUT_MS,
} from "../role-set-runner.js";

function fixture(exec) {
  const store = new Map();
  let now = 1000;
  const options = {
    exec,
    shared: (key) => store.get(key),
    setShared: (key, value) => store.set(key, value),
    now: () => now,
  };
  return {
    runner: new RoleSetRunner(options),
    options,
    advance(ms) { now += ms; },
  };
}

function reply(fields) {
  return { code: 0, stdout: JSON.stringify({ version: 1, ok: true, ...fields }), stderr: "" };
}

test("a reload without close lets the next token sync retry the expired poll and drain another machine", async () => {
  let stranded = true;
  const resumed = new Set();
  const { runner, advance, options } = fixture((_command, _args, { on }) => {
    if (stranded) return new Promise(() => {});
    resumed.add(on);
    return Promise.resolve(reply({ spaces: { sp: 42 } }));
  });
  runner.syncCoordinatorTokens({ enabled: true, machines: [null], owner: Symbol("old") });
  assert.ok(runner.isBusy());
  stranded = false;
  const owner = Symbol("new");
  runner.syncCoordinatorTokens({ enabled: true, machines: ["box"], owner });
  assert.ok(!resumed.has("box"));
  advance(COORDINATOR_TOKENS_TIMEOUT_MS + LOCAL_LOCK_GRACE_MS);
  // Only the queue knows about box. The new sync asks for the local machine alone.
  runner.syncCoordinatorTokens({ enabled: true, machines: [null], owner });
  await new Promise(setImmediate);
  assert.ok(resumed.has(null));
  assert.ok(resumed.has("box"));
  assert.notEqual(runner.coordinatorTokensFor("sp"), null);
  assert.notEqual(runner.coordinatorTokensFor("box/sp"), null);
  assert.equal(options.shared(ACTIVE_RUN_KEY), null);
});

test("a reload without close blocks Start until expiry and ignores the old reply during the new Start", async () => {
  const old = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  let gate = old;
  const { runner, options, advance } = fixture(() => gate.promise);
  const space = { id: "sp", machine: null };
  const roles = { worker: { model: "claude/opus" } };
  const first = runner.start({ space, roles, owner: Symbol("old") });
  const previous = options.shared(ACTIVE_RUN_KEY);
  const request = { space, roles, owner: Symbol("new") };
  advance(START_TIMEOUT_MS + LOCAL_LOCK_GRACE_MS - 1);
  assert.equal(runner.start(request), null);
  assert.equal(new RoleSetRunner(options).start(request), null);
  advance(1);
  assert.equal(runner.canStart(space, roles), true);
  gate = fresh;
  const second = runner.start(request);
  const current = options.shared(ACTIVE_RUN_KEY);
  assert.notEqual(current.token, previous.token);
  const state = runner.stateFor(space, roles);
  old.resolve(reply({ done: 1 }));
  await first;
  assert.deepEqual(runner.stateFor(space, roles), state);
  assert.equal(options.shared(LAST_START_KEY), undefined);
  assert.equal(options.shared(ACTIVE_RUN_KEY)?.token, current.token);
  assert.equal(runner.start(request), null);
  fresh.resolve(reply({ done: 1 }));
  assert.ok((await second).ok);
  assert.equal(options.shared(ACTIVE_RUN_KEY), null);
});

test("a Start waiting on an expired poll cannot replace the newer Start result", async () => {
  const poll = Promise.withResolvers();
  let failed = false;
  const { runner, options, advance } = fixture(async (_command, args) => {
    if (args.includes("--coordinator-tokens")) return poll.promise;
    if (failed) throw new Error("timeout");
    return reply({ done: 1 });
  });
  const request = { space: { id: "sp", machine: null }, roles: {} };
  const first = runner.start(request);
  runner.requestCoordinatorTokens({ machines: [null] });
  await new Promise(setImmediate);
  assert.equal(runner.inFlight?.kind, "coordinator-tokens");
  advance(COORDINATOR_TOKENS_TIMEOUT_MS + LOCAL_LOCK_GRACE_MS);
  runner.pruneStale();
  failed = true;
  await runner.start(request);
  const latest = options.shared(LAST_START_KEY);
  assert.equal(latest.ok, false);
  poll.resolve(reply({ spaces: {} }));
  await first;
  assert.deepEqual(options.shared(LAST_START_KEY), latest);
});

test("unanswered syncs leave time for Start and give the poll a turn with the panel open", () => {
  const duration = 300_000;
  const tick = 250;
  const observedLease = (timeout) => Math.ceil((timeout + LOCAL_LOCK_GRACE_MS) / tick) * tick;
  const pollLease = observedLease(COORDINATOR_TOKENS_TIMEOUT_MS);
  const panelLeases = observedLease(MODELS_TIMEOUT_MS) + observedLease(DRY_RUN_TIMEOUT_MS);
  for (const open of [false, true]) {
    const polls = [];
    let firstFree = null;
    const { runner, options, advance } = fixture((_command, args) => {
      if (args.includes("--coordinator-tokens")) polls.push(options.now());
      return new Promise(() => {});
    });
    const req = { space: { id: "sp", machine: null }, roles: {}, open, enabled: true, machines: [null] };
    for (let t = 0; t <= duration; t += tick) {
      // The replacement view can request a recovery. Its retries must not pass the waiting poll.
      if (t === tick) req.owner = Symbol("replacement");
      runner.pruneStale();
      runner.syncCoordinatorTokens(req);
      if (open) {
        runner.syncModels(req);
        runner.syncPanel(req);
      }
      if (runner.canStart(req.space, req.roles)) firstFree ??= options.now();
      advance(tick);
    }
    // Allow one immediate recovery, then require the usual dispatch interval.
    assert.ok(polls.length <= 2 + Math.floor((duration - pollLease) / COORDINATOR_TOKENS_INTERVAL_MS));
    assert.ok(polls[1] - polls[0] <= pollLease + (open ? panelLeases : 0));
    for (let i = 2; i < polls.length; i++) {
      assert.ok(polls[i] - polls[i - 1] >= COORDINATOR_TOKENS_INTERVAL_MS);
    }
    assert.ok(firstFree !== null && firstFree < polls.at(-1));
  }
});

test("closing the panel at poll expiry still refreshes the coordinator preview and frees Start", async () => {
  for (const modelsFirst of [true, false]) {
    const space = { id: "sp", machine: null };
    const roles = { worker: { model: "claude/opus" } };
    const { runner, options, advance } = fixture(async (_command, args) => {
      if (!args.includes("--dry-run")) return new Promise(() => {});
      return reply({ space: space.id });
    });
    options.setShared(PREVIEW_EPOCH_KEY, [[space.id, 1]]);
    runner.syncCoordinatorTokens({ enabled: true, machines: [null] });
    runner.syncModels({ open: true, space });
    runner.syncPanel({ open: true, space, roles });
    advance(COORDINATOR_TOKENS_TIMEOUT_MS + LOCAL_LOCK_GRACE_MS);
    const closeModels = () => runner.syncModels({ open: false, space: null });
    if (modelsFirst) closeModels();
    runner.syncPanel({ open: false, space, roles });
    if (!modelsFirst) closeModels();
    await new Promise(setImmediate);
    assert.equal(runner.stateFor(space, roles).status, "ok");
    assert.equal(runner.canStart(space, roles), true);
  }
});
