// node --test mods-local/spaces-status/
import test from "node:test";
import assert from "node:assert/strict";
import {
  RoleSetRunner,
  sharedRoleSetRunner,
  ROLES,
  DEFAULT_HELPER,
  FALLBACK_HELPER,
  DRY_RUN_TIMEOUT_MS,
  COORDINATOR_TOKENS_TIMEOUT_MS,
  COORDINATOR_TOKENS_INTERVAL_MS,
  START_TIMEOUT_MS,
  LOCAL_LOCK_GRACE_MS,
  REMOTE_LOCK_GRACE_MS,
  MAX_RECORD_AGE_MS,
  MAX_COPILOT_MODELS,
  MAX_ERROR_LINE_LEN,
  ACTIVE_RUN_KEY,
  RUN_IN_PROGRESS_MESSAGE,
  providerOf,
  thinkingLevelsFor,
  modelsForRole,
  isModelUnavailable,
  isMachineReadyForTokens,
  COORDINATOR_TOKENS_KEY,
  coordinatorTokenBar,
  parseModelsOutput,
  parseCoordinatorOutput,
  parseCoordinatorTokensOutput,
  formatCoordinatorNotification,
  buildSetPayload,
  readSpaceRoles,
  spaceKey,
  writeSpaceRoles,
  setRoleModel,
  setRoleThinking,
  helperCommandFromLayout,
  parsePendingHandoffResult,
  roleModelsTextOf,
} from "../../_lib/role-set-runner.js";
import { createCoordinatorClickBridge, dispatchCoordinatorRequest } from "../../flat-tabs/coordinator-click.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function dryRunReply(space, preview = "Start: launch 2 empty terminals") {
  return {
    code: 0,
    stdout: `${JSON.stringify({
      version: 1,
      ok: true,
      space,
      preview,
      coordinator_tokens: 214000,
      handoff: true,
      launch: [{ terminal: "t1", role: "worker", model: "agy/neon", thinking: "xhigh" }],
      skip: [],
    })}\n`,
    stderr: "",
  };
}

function startReply(done = 1) {
  return {
    code: 0,
    stdout: `${JSON.stringify({ version: 1, action: "launch", terminal: "t1", ok: true })}\n${JSON.stringify({ version: 1, ok: true, done })}\n`,
    stderr: "",
  };
}

test("preview always passes --dry-run, only Start omits it, and a second Start during a run starts no second run", async () => {
  const calls = [];
  const startGate = deferred();
  const fakeExec = async (command, args, options) => {
    calls.push({ command, args: [...args], options: { ...options } });
    if (args.includes("--dry-run")) {
      return dryRunReply("s1");
    }
    return await startGate.promise;
  };

  const runner = new RoleSetRunner({ exec: fakeExec });
  const space = { id: "s1", machine: null };
  let roles = {};

  // Opening the panel triggers a dry run with --dry-run (and must not notify subscribers synchronously during render).
  let rendering = true;
  let notifiedDuringRender = false;
  const unsubscribe = runner.subscribe(() => {
    if (rendering) notifiedDuringRender = true;
  });
  const firstDryRun = runner.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
  rendering = false;
  await firstDryRun;
  unsubscribe();
  assert.equal(notifiedDuringRender, false);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes("--dry-run"));
  assert.equal(calls[0].options.on, null);
  assert.ok(typeof calls[0].options.timeout === "number" && calls[0].options.timeout > 0);

  // Unchanged re-render triggers no exec call.
  runner.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 1);

  // Changing a role triggers another dry run, still with --dry-run.
  // Any catalog worker model with the xhigh level serves here; the test does not depend on which one.
  const changedWorker = ROLES.find((r) => r.id === "worker").models.find((m) => m !== "Any" && thinkingLevelsFor(m).includes("xhigh"));
  roles = setRoleThinking(setRoleModel(roles, "worker", changedWorker), "worker", "xhigh");
  assert.deepEqual(roles.worker, { model: changedWorker, thinking: "xhigh" });
  await runner.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args.includes("--dry-run"));

  // Clicking Start runs without --dry-run; a second click during the run starts no second run.
  const firstRun = runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(runner.canStart(space, roles, { reachable: true }), false);
  runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 3);
  assert.ok(!calls[2].args.includes("--dry-run"));
  assert.equal(calls[2].options.on, null);
  assert.ok(typeof calls[2].options.timeout === "number" && calls[2].options.timeout > 0);

  startGate.resolve(startReply(1));
  const outcome = await firstRun;
  assert.equal(outcome.ok, true);
  assert.equal(calls.filter((c) => !c.args.includes("--dry-run")).length, 1);
});

test("Start sends local space id without machine prefix, targets space machine, uses only that space's set, and omits Any roles", async () => {
  const store = new Map();
  const shared = (k) => store.get(k);
  const setShared = (k, v) => store.set(k, v);

  const remoteSpace = { id: "box-a/sp-9", machine: "box-a" };
  const localSpace = { id: "sp-local", machine: null };

  // Set distinct roles on two spaces, including explicit Any selections.
  let remoteRoles = {};
  remoteRoles = setRoleThinking(setRoleModel(remoteRoles, "coordinator", "claude/opus"), "coordinator", "max");
  remoteRoles = setRoleThinking(setRoleModel(remoteRoles, "researcher", "codex/luna"), "researcher", "Any");
  // Any catalog worker model with the xhigh level serves here; the test does not depend on which one.
  const remoteWorker = ROLES.find((r) => r.id === "worker").models.find((m) => m !== "Any" && thinkingLevelsFor(m).includes("xhigh"));
  remoteRoles = setRoleThinking(setRoleModel(remoteRoles, "worker", remoteWorker), "worker", "xhigh");
  remoteRoles = setRoleModel(remoteRoles, "reviewer", "Any");
  writeSpaceRoles(setShared, remoteSpace.id, remoteRoles);

  let localRoles = {};
  localRoles = setRoleThinking(setRoleModel(localRoles, "reviewer", "claude/sonnet"), "reviewer", "low");
  writeSpaceRoles(setShared, localSpace.id, localRoles);

  const calls = [];
  const fakeExec = async (command, args, options) => {
    calls.push({ command, args: [...args], options: { ...options } });
    return startReply(2);
  };

  const runner = new RoleSetRunner({ exec: fakeExec });
  await runner.start({
    space: remoteSpace,
    roles: readSpaceRoles(shared, remoteSpace.id),
    helper: "/opt/fake-helper",
    reachable: true,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/opt/fake-helper");
  assert.equal(calls[0].options.on, "box-a");
  assert.ok(typeof calls[0].options.timeout === "number" && calls[0].options.timeout > 0);
  assert.ok(!calls[0].args.includes("--dry-run"));
  assert.equal(calls[0].args[0], "--set");

  const payload = JSON.parse(calls[0].args[1]);
  assert.deepEqual(payload, {
    version: 1,
    space: "sp-9",
    roles: {
      coordinator: { model: "claude/opus", thinking: "max" },
      researcher: { model: "codex/luna" },
      worker: { model: remoteWorker, thinking: "xhigh" },
    },
  });

  // Starting the other space sends only its own set and local machine option.
  await runner.start({
    space: localSpace,
    roles: readSpaceRoles(shared, localSpace.id),
    helper: "/opt/fake-helper",
    reachable: true,
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.on, null);
  assert.ok(typeof calls[1].options.timeout === "number" && calls[1].options.timeout > 0);
  assert.ok(!calls[1].args.includes("--dry-run"));
  assert.deepEqual(JSON.parse(calls[1].args[1]), {
    version: 1,
    space: "sp-local",
    roles: {
      reviewer: { model: "claude/sonnet", thinking: "low" },
    },
  });
});

test("ambiguous failure after a real Start never retries, while a known missing-program spawn error falls back once", async () => {
  const space = { id: "box-a/sp-1", machine: "box-a" };
  const roles = setRoleModel({}, "worker", "agy/neon");

  const ambiguousErrors = [
    "`herdr.exec`: cannot run herdr-role-set: Exec format error (os error 8)",
    "`herdr.exec`: cannot run herdr-role-set: Permission denied (os error 13)",
    "`herdr.exec`: hc exec: stream not found",
    "`herdr.exec`: cannot run hc: No such file or directory (os error 2)",
    "remote wrapper: space not found",
  ];

  for (const message of ambiguousErrors) {
    const calls = [];
    const runner = new RoleSetRunner({
      exec: async (command, args, options) => {
        calls.push({ command, args: [...args], options: { ...options } });
        throw new Error(message);
      },
    });
    const outcome = await runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
    assert.equal(outcome.ok, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, DEFAULT_HELPER);
    assert.ok(!calls[0].args.includes("--dry-run"));
  }

  // Known pre-dispatch missing-program diagnostic naming herdr-role-set falls back once.
  const fallbackCalls = [];
  const fallbackRunner = new RoleSetRunner({
    exec: async (command, args, options) => {
      fallbackCalls.push({ command, args: [...args], options: { ...options } });
      if (command === DEFAULT_HELPER) {
        throw new Error("`herdr.exec`: cannot start herdr-role-set: No such file or directory (os error 2)");
      }
      return startReply(1);
    },
  });
  const outcome = await fallbackRunner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(outcome.ok, true);
  assert.deepEqual(fallbackCalls.map((c) => c.command), [DEFAULT_HELPER, FALLBACK_HELPER]);
  assert.equal(fallbackCalls[1].options.on, "box-a");
  assert.ok(!fallbackCalls[1].args.includes("--dry-run"));
});

test("two runner users sharing the owner never overlap, even if the dispatching view closes", async () => {
  let active = 0;
  let maxConcurrent = 0;
  const startGate = deferred();
  const calls = [];

  const fakeExec = async (command, args, options) => {
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    calls.push({ command, args: [...args], options: { ...options } });
    try {
      if (args.includes("--dry-run")) {
        const parsed = JSON.parse(args[1]);
        return dryRunReply(parsed.space);
      }
      return await startGate.promise;
    } finally {
      active -= 1;
    }
  };

  const viewOne = sharedRoleSetRunner({ exec: fakeExec });
  const viewTwo = sharedRoleSetRunner({ exec: async () => { throw new Error("must reuse shared owner"); } });

  const spaceA = { id: "sp-a", machine: null };
  const spaceB = { id: "sp-b", machine: null };
  const rolesA = setRoleModel({}, "coordinator", "claude/opus");
  const rolesB = setRoleModel({}, "worker", "agy/neon");
  const ownerOne = Symbol("v1");
  const ownerTwo = Symbol("v2");

  let viewTwoNotifies = 0;
  const unsubViewTwo = viewTwo.subscribe(() => {
    viewTwoNotifies += 1;
  });

  const runFromViewOne = viewOne.start({ space: spaceA, roles: rolesA, helper: DEFAULT_HELPER, reachable: true, owner: ownerOne });
  assert.equal(viewTwo.isRunning(), true);
  assert.equal(viewTwo.canStart(spaceA, rolesA, { reachable: true }), false);
  assert.equal(viewTwo.canStart(spaceB, rolesB, { reachable: true }), false);

  // Closing the dispatching view must NOT unlock the running helper.
  viewOne.releaseOwner(ownerOne);
  assert.equal(viewTwo.isRunning(), true);
  assert.equal(viewTwo.canStart(spaceA, rolesA, { reachable: true }), false);

  // A second view still cannot start a concurrent real run or a concurrent dry run.
  viewTwo.start({ space: spaceB, roles: rolesB, helper: DEFAULT_HELPER, reachable: true, owner: ownerTwo });
  viewTwo.syncPanel({ open: true, space: spaceB, roles: rolesB, helper: DEFAULT_HELPER, reachable: true, owner: ownerTwo });
  assert.equal(calls.length, 1);

  startGate.resolve(startReply(1));
  await runFromViewOne;

  assert.equal(maxConcurrent, 1);
  assert.equal(calls.filter((c) => !c.args.includes("--dry-run")).length, 1);
  assert.equal(calls.filter((c) => c.args.includes("--dry-run")).length, 1);
  assert.equal(viewTwo.isBusy(), false);
  assert.ok(viewTwoNotifies > 0);

  // Unsubscribing stops further notifications to a closed view.
  const countBeforeUnsub = viewTwoNotifies;
  unsubViewTwo();
  viewTwo.releaseOwner(ownerTwo);
  assert.equal(viewTwoNotifies, countBeforeUnsub);
});

test("a dry run requested during Start runs once after Start for the current space and drops when its requesting view closes", async () => {
  const startGate = deferred();
  const calls = [];
  const fakeExec = async (command, args, options) => {
    calls.push({ command, args: [...args], options: { ...options } });
    if (args.includes("--dry-run")) {
      const parsed = JSON.parse(args[1]);
      return dryRunReply(parsed.space);
    }
    return await startGate.promise;
  };

  const runner = new RoleSetRunner({ exec: fakeExec });
  const spaceA = { id: "box-a/sp-a", machine: "box-a" };
  const spaceB = { id: "box-b/sp-b", machine: "box-b" };
  const rolesA = setRoleThinking(setRoleModel({}, "coordinator", "claude/opus"), "coordinator", "max");
  // Any catalog worker model with the xhigh level serves here; the test does not depend on which one.
  const workerB = ROLES.find((r) => r.id === "worker").models.find((m) => m !== "Any" && thinkingLevelsFor(m).includes("xhigh"));
  const rolesB1 = setRoleModel({}, "worker", workerB);
  const rolesB2 = setRoleThinking(rolesB1, "worker", "xhigh");

  await runner.syncPanel({ open: true, space: spaceA, roles: rolesA, helper: "/opt/fake", reachable: true });
  assert.equal(calls.length, 1);

  const startRun = runner.start({ space: spaceA, roles: rolesA, helper: "/opt/fake", reachable: true });
  assert.equal(calls.length, 2);

  // Switch to space B and update B's roles while A's Start is still running.
  runner.syncPanel({ open: true, space: spaceB, roles: rolesB1, helper: "/opt/fake", reachable: true });
  runner.syncPanel({ open: true, space: spaceB, roles: rolesB2, helper: "/opt/fake", reachable: true });
  // Nothing runs concurrently during Start.
  assert.equal(calls.length, 2);

  startGate.resolve(startReply(1));
  await startRun;

  // Exactly one dry run ran after Start, for B's latest selection only.
  assert.equal(calls.length, 3);
  const followUp = calls[2];
  assert.ok(followUp.args.includes("--dry-run"));
  assert.equal(followUp.options.on, "box-b");
  assert.ok(typeof followUp.options.timeout === "number" && followUp.options.timeout > 0);
  assert.deepEqual(JSON.parse(followUp.args[1]), {
    version: 1,
    space: "sp-b",
    roles: {
      worker: { model: workerB, thinking: "xhigh" },
    },
  });
  assert.equal(runner.stateFor(spaceB, rolesB2, { reachable: true }).status, "ok");

  // Closing the panel during Start cancels any queued preview so nothing runs after Start ends.
  const closeGate = deferred();
  const closeCalls = [];
  const runner2 = new RoleSetRunner({
    exec: async (command, args, options) => {
      closeCalls.push({ command, args: [...args], options: { ...options } });
      if (args.includes("--dry-run")) return dryRunReply(JSON.parse(args[1]).space);
      return await closeGate.promise;
    },
  });
  const run2 = runner2.start({ space: spaceA, roles: rolesA, helper: "/opt/fake", reachable: true });
  runner2.syncPanel({ open: true, space: spaceB, roles: rolesB2, helper: "/opt/fake", reachable: true });
  runner2.syncPanel({ open: false, space: spaceB, roles: rolesB2, helper: "/opt/fake", reachable: true });
  closeGate.resolve(startReply(1));
  await run2;
  assert.equal(closeCalls.length, 1);

  // View A starts, view B queues a preview, and B closes before Start ends: no dry run runs after Start.
  const viewCloseGate = deferred();
  const viewCloseCalls = [];
  const runner3 = new RoleSetRunner({
    exec: async (command, args, options) => {
      viewCloseCalls.push({ command, args: [...args], options: { ...options } });
      if (args.includes("--dry-run")) return dryRunReply(JSON.parse(args[1]).space);
      return await viewCloseGate.promise;
    },
  });
  const ownerA = Symbol("view-a");
  const ownerB = Symbol("view-b");
  const run3 = runner3.start({ space: spaceA, roles: rolesA, helper: "/opt/fake", reachable: true, owner: ownerA });
  runner3.syncPanel({ open: true, space: spaceB, roles: rolesB2, helper: "/opt/fake", reachable: true, owner: ownerB });
  runner3.releaseOwner(ownerB);
  viewCloseGate.resolve(startReply(1));
  await run3;
  assert.equal(viewCloseCalls.length, 1);
});

test("a fresh runner refuses takeover while a helper is still inside its timeout and grace window", async () => {
  const store = new Map();
  const shared = (k) => store.get(k) ?? null;
  const setShared = (k, v) => store.set(k, v);
  let now = 10_000;
  const clock = () => now;

  const localGate = deferred();
  const remoteGate = deferred();
  const calls = [];
  const runner1 = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ runner: 1, command, args: [...args], options: { ...options } });
      return options.on ? await remoteGate.promise : await localGate.promise;
    },
    shared,
    setShared,
    now: clock,
  });
  const runner2 = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ runner: 2, command, args: [...args], options: { ...options } });
      if (args.includes("--dry-run")) return dryRunReply(JSON.parse(args[1]).space);
      return startReply(1);
    },
    shared,
    setShared,
    now: clock,
  });

  const localSpace = { id: "sp-1", machine: null };
  const remoteSpace = { id: "box-a/sp-2", machine: "box-a" };
  const roles = setRoleModel({}, "worker", "agy/neon");

  // Local Start records timeout and local grace separately.
  const localRun = runner1.start({ space: localSpace, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 1);
  const localRecord = shared(ACTIVE_RUN_KEY);
  assert.ok(localRecord && typeof localRecord.token === "string");
  assert.equal(localRecord.kind, "start");
  assert.equal(localRecord.startedAt, 10_000);
  assert.equal(localRecord.timeout, START_TIMEOUT_MS);
  assert.equal(localRecord.grace, LOCAL_LOCK_GRACE_MS);

  // Inside the exec timeout, a fresh runner refuses to dispatch and reports the in-progress state.
  now = 10_000 + 5_000;
  assert.equal(runner2.stateFor(localSpace, roles, { reachable: true }).preview, RUN_IN_PROGRESS_MESSAGE);
  runner2.start({ space: localSpace, roles, helper: DEFAULT_HELPER, reachable: true });
  runner2.syncPanel({ open: true, space: localSpace, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 1);

  // At the exact exec timeout (still inside the local grace margin), takeover is still refused.
  now = 10_000 + START_TIMEOUT_MS;
  assert.equal(runner2.canStart(localSpace, roles, { reachable: true }), false);
  runner2.start({ space: localSpace, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 1);

  localGate.resolve(startReply(1));
  await localRun;
  assert.equal(shared(ACTIVE_RUN_KEY), null);

  // Remote Start uses the 20 s remote grace margin so takeover stays refused past the local grace.
  now = 20_000;
  const remoteRun = runner1.start({ space: remoteSpace, roles, helper: DEFAULT_HELPER, reachable: true });
  const remoteRecord = shared(ACTIVE_RUN_KEY);
  assert.equal(remoteRecord.timeout, START_TIMEOUT_MS);
  assert.equal(remoteRecord.grace, REMOTE_LOCK_GRACE_MS);

  now = 20_000 + START_TIMEOUT_MS + LOCAL_LOCK_GRACE_MS;
  assert.equal(runner2.canStart(remoteSpace, roles, { reachable: true }), false);
  runner2.start({ space: remoteSpace, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 2);

  remoteGate.resolve(startReply(1));
  await remoteRun;
  assert.equal(shared(ACTIVE_RUN_KEY), null);
});

test("a fresh runner takes over past expiry when an exited helper's reply was lost, or when a stored record is future-dated or absurdly old", async () => {
  const store = new Map();
  const shared = (k) => store.get(k) ?? null;
  const setShared = (k, v) => store.set(k, v);
  let now = 10_000;
  const clock = () => now;

  let helperExited = false;
  const calls = [];
  const runner1 = new RoleSetRunner({
    exec: (command, args, options) => {
      calls.push({ runner: 1, command, args: [...args], options: { ...options } });
      // Simulates a helper that ran and exited (or was killed at timeout), while its
      // JS promise was cancelled on view close or hot reload and never settles.
      helperExited = true;
      return new Promise(() => {});
    },
    shared,
    setShared,
    now: clock,
  });
  let dropNextDryRun = false;
  const runner2 = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ runner: 2, command, args: [...args], options: { ...options } });
      if (args.includes("--dry-run")) {
        if (dropNextDryRun) return new Promise(() => {});
        return dryRunReply(JSON.parse(args[1]).space);
      }
      return startReply(1);
    },
    shared,
    setShared,
    now: clock,
  });

  const space = { id: "sp-1", machine: null };
  const roles = setRoleModel({}, "worker", "agy/neon");

  runner1.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(helperExited, true);
  assert.equal(calls.length, 1);

  // Before timeout + grace elapses, takeover is still refused.
  now = 10_000 + START_TIMEOUT_MS + LOCAL_LOCK_GRACE_MS - 1;
  runner2.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 1);

  // Once past timeout + grace, dispatch takes over and cleans up the record on completion.
  now = 10_000 + START_TIMEOUT_MS + LOCAL_LOCK_GRACE_MS;
  await runner2.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].runner, 2);
  assert.equal(shared(ACTIVE_RUN_KEY), null);

  // A persisted record with startedAt in the future (e.g. from an earlier longer-lived process) counts as stale.
  setShared(ACTIVE_RUN_KEY, {
    token: "prior-process:1",
    kind: "start",
    spaceId: space.id,
    startedAt: now + 60_000,
    timeout: START_TIMEOUT_MS,
    grace: LOCAL_LOCK_GRACE_MS,
  });
  await runner2.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 3);
  assert.equal(shared(ACTIVE_RUN_KEY), null);

  // A persisted record absurdly old (even with an inflated stored timeout) counts as stale.
  now += MAX_RECORD_AGE_MS + 10_000;
  setShared(ACTIVE_RUN_KEY, {
    token: "prior-process:2",
    kind: "start",
    spaceId: space.id,
    startedAt: 0,
    timeout: MAX_RECORD_AGE_MS * 10,
    grace: LOCAL_LOCK_GRACE_MS,
  });
  await runner2.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 4);
  assert.equal(shared(ACTIVE_RUN_KEY), null);

  // Pruning an expired dry run whose owner closed also resets its cached "checking" state so Start recovers.
  dropNextDryRun = true;
  const closedOwner = Symbol("closed-dry-run");
  runner2.requestDryRun({ space, roles, helper: DEFAULT_HELPER, owner: closedOwner }, { force: true });
  assert.equal(runner2.stateFor(space, roles, { reachable: true }).status, "checking");
  runner2.releaseOwner(closedOwner);
  now += DRY_RUN_TIMEOUT_MS + LOCAL_LOCK_GRACE_MS;
  assert.equal(runner2.pruneStale(), true);
  assert.equal(runner2.canStart(space, roles, { reachable: true }), true);
  dropNextDryRun = false;
  await runner2.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 6);
  assert.equal(shared(ACTIVE_RUN_KEY), null);
});

test("a late settlement from an old runner with a queued preview runs no dry run and preserves the newer runner's record", async () => {
  const store = new Map();
  const shared = (k) => store.get(k) ?? null;
  let sharedWrites = 0;
  const setShared = (k, v) => {
    sharedWrites += 1;
    store.set(k, v);
  };
  let now = 10_000;
  const clock = () => now;

  const firstGate = deferred();
  const secondGate = deferred();
  const calls = [];
  const runner1 = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ runner: 1, command, args: [...args], options: { ...options } });
      if (args.includes("--dry-run")) return dryRunReply(JSON.parse(args[1]).space);
      return await firstGate.promise;
    },
    shared,
    setShared,
    now: clock,
  });
  const runner2 = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ runner: 2, command, args: [...args], options: { ...options } });
      if (args.includes("--dry-run")) return dryRunReply(JSON.parse(args[1]).space);
      return await secondGate.promise;
    },
    shared,
    setShared,
    now: clock,
  });

  const spaceA = { id: "sp-a", machine: null };
  const spaceB = { id: "sp-b", machine: null };
  const rolesA = setRoleModel({}, "coordinator", "claude/opus");
  const rolesB = setRoleModel({}, "worker", "agy/neon");

  // Runner 1 starts and queues a follow-up preview while running.
  const firstRun = runner1.start({ space: spaceA, roles: rolesA, helper: DEFAULT_HELPER, reachable: true });
  const firstRecord = shared(ACTIVE_RUN_KEY);
  assert.ok(firstRecord && typeof firstRecord.token === "string");
  runner1.syncPanel({ open: true, space: spaceB, roles: rolesB, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 1);

  // Runner 1's record goes stale and runner 2 starts a newer Start.
  now = 10_000 + START_TIMEOUT_MS + LOCAL_LOCK_GRACE_MS;
  const secondRun = runner2.start({ space: spaceA, roles: rolesA, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].runner, 2);
  const liveToken = shared(ACTIVE_RUN_KEY)?.token;
  assert.ok(liveToken && liveToken !== firstRecord.token);

  // Runner 1 settles late: it must run no dry run and never write or clear runner 2's record.
  const writesBeforeLateSettle = sharedWrites;
  firstGate.resolve(startReply(1));
  await firstRun;
  assert.equal(calls.length, 2);
  assert.equal(calls.filter((c) => c.args.includes("--dry-run")).length, 0);
  assert.equal(sharedWrites, writesBeforeLateSettle);
  assert.equal(shared(ACTIVE_RUN_KEY)?.token, liveToken);

  // The record continues holding runner 2's token until runner 2 ends.
  secondGate.resolve(startReply(1));
  await secondRun;
  assert.equal(shared(ACTIVE_RUN_KEY), null);
  assert.equal(calls.length, 2);
});

test("a late missing-program reply after takeover dispatches no fallback and preserves the newer runner's record", async () => {
  const store = new Map();
  const shared = (k) => store.get(k) ?? null;
  let sharedWrites = 0;
  const setShared = (k, v) => {
    sharedWrites += 1;
    store.set(k, v);
  };
  let now = 10_000;
  const clock = () => now;

  const firstGate = deferred();
  const secondGate = deferred();
  const calls = [];
  const runner1 = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ runner: 1, command, args: [...args], options: { ...options } });
      return await firstGate.promise;
    },
    shared,
    setShared,
    now: clock,
  });
  const runner2 = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ runner: 2, command, args: [...args], options: { ...options } });
      return await secondGate.promise;
    },
    shared,
    setShared,
    now: clock,
  });

  const space = { id: "box-a/sp-1", machine: "box-a" };
  const roles = setRoleModel({}, "worker", "agy/neon");

  const firstRun = runner1.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  const firstToken = shared(ACTIVE_RUN_KEY)?.token;
  assert.ok(typeof firstToken === "string" && firstToken.length > 0);
  assert.equal(calls.length, 1);

  // Runner 1's record expires and runner 2 takes over with a newer Start.
  now = 10_000 + START_TIMEOUT_MS + REMOTE_LOCK_GRACE_MS;
  const secondRun = runner2.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  const liveToken = shared(ACTIVE_RUN_KEY)?.token;
  assert.ok(typeof liveToken === "string" && liveToken !== firstToken);
  assert.equal(calls.length, 2);

  // Runner 1 receives a late missing-program reply: treat it as an error, dispatch no fallback, keep runner 2's record.
  const writesBeforeLateReply = sharedWrites;
  firstGate.reject(new Error("`herdr.exec`: cannot start herdr-role-set: No such file or directory (os error 2)"));
  const outcome = await firstRun;
  assert.equal(outcome.ok, false);
  assert.equal(calls.length, 2);
  assert.equal(calls.filter((c) => c.command === FALLBACK_HELPER).length, 0);
  assert.equal(sharedWrites, writesBeforeLateReply);
  assert.equal(shared(ACTIVE_RUN_KEY)?.token, liveToken);

  secondGate.resolve(startReply(1));
  await secondRun;
  assert.equal(shared(ACTIVE_RUN_KEY), null);
});

test("a missing-program reply in time dispatches the fallback once with a renewed record", async () => {
  const store = new Map();
  const shared = (k) => store.get(k) ?? null;
  const setShared = (k, v) => store.set(k, v);
  let now = 10_000;
  const clock = () => now;

  const firstAttempt = deferred();
  const fallbackAttempt = deferred();
  const fallbackDispatched = deferred();
  const calls = [];
  const runner1 = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ runner: 1, command, args: [...args], options: { ...options } });
      if (command === DEFAULT_HELPER) {
        return await firstAttempt.promise;
      }
      fallbackDispatched.resolve();
      return await fallbackAttempt.promise;
    },
    shared,
    setShared,
    now: clock,
  });
  const runner2 = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ runner: 2, command, args: [...args], options: { ...options } });
      return startReply(1);
    },
    shared,
    setShared,
    now: clock,
  });

  const space = { id: "box-a/sp-1", machine: "box-a" };
  const roles = setRoleModel({}, "worker", "agy/neon");

  const startRun = runner1.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  const initialRecord = shared(ACTIVE_RUN_KEY);
  assert.equal(initialRecord.startedAt, 10_000);
  assert.equal(initialRecord.timeout, START_TIMEOUT_MS);
  assert.equal(initialRecord.grace, REMOTE_LOCK_GRACE_MS);

  // A delayed missing-program reply arrives 25 s in (still live) and dispatches the fallback once with a renewed startedAt.
  now = 10_000 + 25_000;
  firstAttempt.reject(new Error("`herdr.exec`: cannot start herdr-role-set: No such file or directory (os error 2)"));
  await fallbackDispatched.promise;

  assert.deepEqual(calls.map((c) => c.command), [DEFAULT_HELPER, FALLBACK_HELPER]);
  const renewedRecord = shared(ACTIVE_RUN_KEY);
  assert.equal(renewedRecord.token, initialRecord.token);
  assert.equal(renewedRecord.kind, "start");
  assert.equal(renewedRecord.startedAt, 35_000);
  assert.equal(renewedRecord.timeout, START_TIMEOUT_MS);
  assert.equal(renewedRecord.grace, REMOTE_LOCK_GRACE_MS);

  // Past the original record's expiry, the renewed record still blocks takeover by a fresh runner.
  now = 10_000 + START_TIMEOUT_MS + REMOTE_LOCK_GRACE_MS;
  assert.equal(runner2.canStart(space, roles, { reachable: true }), false);
  runner2.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 2);

  fallbackAttempt.resolve(startReply(1));
  const outcome = await startRun;
  assert.equal(outcome.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(shared(ACTIVE_RUN_KEY), null);
});

test("a legacy record without grace is quarantined for the 620 s cap on the wall clock while records lacking token, kind or startedAt are junk", async () => {
  const store = new Map();
  const shared = (k) => store.get(k) ?? null;
  const setShared = (k, v) => store.set(k, v);
  let monoNow = 10_000;
  let wallNow = 1_760_000_000_000;

  const calls = [];
  const runner = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ command, args: [...args], options: { ...options } });
      return startReply(1);
    },
    shared,
    setShared,
    now: () => monoNow,
    wallNow: () => wallNow,
  });

  const space = { id: "sp-1", machine: null };
  const roles = setRoleModel({}, "worker", "agy/neon");

  // Legacy record (Date.now() startedAt, no grace) stays live for the full 620 s cap
  // on the wall clock even while the monotonic clock is orders of magnitude smaller.
  const legacyStartedAt = wallNow;
  setShared(ACTIVE_RUN_KEY, {
    token: "legacy:1",
    kind: "start",
    spaceId: space.id,
    startedAt: legacyStartedAt,
    timeout: START_TIMEOUT_MS,
  });
  wallNow = legacyStartedAt + 5_000;
  assert.equal(runner.pruneStale(), false);
  assert.equal(runner.canStart(space, roles, { reachable: true }), false);
  runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 0);

  wallNow = legacyStartedAt + MAX_RECORD_AGE_MS - 1;
  assert.equal(runner.pruneStale(), false);
  runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 0);

  // Once the 620 s cap elapses on the wall clock (even with monoNow unchanged), it is cleared and Start recovers.
  wallNow = legacyStartedAt + MAX_RECORD_AGE_MS;
  assert.equal(runner.pruneStale(), true);
  assert.equal(shared(ACTIVE_RUN_KEY), null);
  await runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 1);
  assert.equal(shared(ACTIVE_RUN_KEY), null);

  // A legacy record older than 620 s on the wall clock also allows direct Start takeover.
  setShared(ACTIVE_RUN_KEY, {
    token: "legacy:2",
    kind: "start",
    spaceId: space.id,
    startedAt: wallNow - MAX_RECORD_AGE_MS - 1,
    timeout: START_TIMEOUT_MS,
  });
  await runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 2);
  assert.equal(shared(ACTIVE_RUN_KEY), null);

  // A modern record with grace continues to use the monotonic clock despite the much larger wall clock.
  setShared(ACTIVE_RUN_KEY, {
    token: "modern-with-grace:1",
    kind: "start",
    spaceId: space.id,
    startedAt: monoNow,
    timeout: START_TIMEOUT_MS,
    grace: LOCAL_LOCK_GRACE_MS,
  });
  assert.equal(runner.pruneStale(), false);
  assert.equal(runner.canStart(space, roles, { reachable: true }), false);
  monoNow += START_TIMEOUT_MS + LOCAL_LOCK_GRACE_MS;
  assert.equal(runner.pruneStale(), true);
  assert.equal(shared(ACTIVE_RUN_KEY), null);

  // With the default clocks (performance.now + Date.now), a fresh Date.now() legacy record blocks Start.
  const defaultRunner = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ command, args: [...args], options: { ...options } });
      return startReply(1);
    },
    shared,
    setShared,
  });
  setShared(ACTIVE_RUN_KEY, {
    token: "legacy-default-clock:1",
    kind: "start",
    spaceId: space.id,
    startedAt: Date.now() - 1_000,
    timeout: START_TIMEOUT_MS,
  });
  assert.equal(defaultRunner.pruneStale(), false);
  assert.equal(defaultRunner.canStart(space, roles, { reachable: true }), false);
  defaultRunner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 2);

  // Records lacking token, kind or numeric startedAt are treated as junk and pruned immediately.
  for (const junk of [
    { kind: "start", startedAt: wallNow },
    { token: "junk:1", kind: "other", startedAt: wallNow },
    { token: "junk:2", kind: "start" },
  ]) {
    setShared(ACTIVE_RUN_KEY, junk);
    assert.equal(runner.pruneStale(), true);
    assert.equal(shared(ACTIVE_RUN_KEY), null);
  }
});

test("parseModelsOutput validates copilot models and thinking levels and rejects bad answers", () => {
  // Good answer with unknown provider beside copilot, bad/doubled model IDs, and unknown thinking levels (including off).
  const maxLenId = `copilot/${"a".repeat(64)}`;
  const tooLongId = `copilot/${"a".repeat(65)}`;
  const good = parseModelsOutput({
    code: 0,
    stdout: `${JSON.stringify({
      version: 1,
      ok: true,
      providers: {
        other: { models: ["other/foo"], broken: 123 },
        copilot: {
          models: [
            "copilot/gpt-6.2-sol",
            "copilot/gemini-4-neon",
            "copilot/gpt-6.2-sol",
            maxLenId,
            tooLongId,
            "copilot/",
            "copilot/has space",
            "copilot/nested/slash",
            "github-copilot/gpt-5",
            "claude/opus",
            42,
            null,
          ],
          thinking: ["off", "minimal", "low", "medium", "high", "xhigh", "max", "high", "ultra", 7],
        },
      },
    })}\n`,
    stderr: "",
  });
  assert.equal(good.ok, true);
  assert.equal(good.known, true);
  assert.deepEqual(good.models, ["copilot/gpt-6.2-sol", "copilot/gemini-4-neon", maxLenId]);
  assert.deepEqual(good.thinking, ["minimal", "low", "medium", "high", "xhigh", "max"]);

  // No login: ok true with empty models list.
  const noLogin = parseModelsOutput({
    code: 0,
    stdout: `${JSON.stringify({
      version: 1,
      ok: true,
      providers: { copilot: { models: [], thinking: ["minimal", "low", "medium", "high", "xhigh", "max"] } },
    })}\n`,
    stderr: "",
  });
  assert.equal(noLogin.ok, true);
  assert.equal(noLogin.known, true);
  assert.deepEqual(noLogin.models, []);

  // Too many models: capped at 64.
  const many = Array.from({ length: MAX_COPILOT_MODELS + 12 }, (_, i) => `copilot/model-${i}`);
  const capped = parseModelsOutput({
    code: 0,
    stdout: `${JSON.stringify({ version: 1, ok: true, providers: { copilot: { models: many, thinking: ["low", "high"] } } })}\n`,
    stderr: "",
  });
  assert.equal(capped.ok, true);
  assert.equal(capped.models.length, MAX_COPILOT_MODELS);
  assert.equal(capped.models[0], "copilot/model-0");
  assert.equal(capped.models[MAX_COPILOT_MODELS - 1], `copilot/model-${MAX_COPILOT_MODELS - 1}`);

  // Rejected answers: ok false, wrong version, bad line, non-zero exit, unknown option.
  const failures = [
    { code: 1, stdout: `${JSON.stringify({ version: 1, ok: false, error: "listing failed" })}\n`, stderr: "" },
    { code: 0, stdout: `${JSON.stringify({ version: 1, ok: false, error: "listing failed" })}\n`, stderr: "" },
    { code: 0, stdout: `${JSON.stringify({ version: 2, ok: true, providers: { copilot: { models: ["copilot/gpt-6.2-sol"] } } })}\n`, stderr: "" },
    { code: 0, stdout: "not valid json\n", stderr: "" },
    { code: 1, stdout: "", stderr: "unexpected crash\n" },
    { code: 2, stdout: "", stderr: "usage: herdr-role-set\nherdr-role-set: error: unrecognized arguments: --models\n" },
  ];
  for (const res of failures) {
    const out = parseModelsOutput(res);
    assert.equal(out.ok, false);
    assert.deepEqual(out.models, []);
    assert.deepEqual(out.thinking, []);
  }
  const older = parseModelsOutput({ code: 2, stdout: "", stderr: "error: unknown option --models\n" });
  assert.equal(older.status, "unsupported");
  assert.equal(older.error, null);
});

test("role model lists append machine copilot models and codex supports max thinking", () => {
  const machineModels = {
    status: "ok",
    known: true,
    models: ["copilot/gpt-6.2-sol", "copilot/gemini-4-neon"],
    thinking: ["minimal", "low", "medium", "high", "xhigh", "max"],
  };

  for (const role of ROLES) {
    assert.deepEqual(modelsForRole(role.id, null), role.models);
    assert.deepEqual(modelsForRole(role.id, { status: "ok", known: true, models: [], thinking: [] }), role.models);
    assert.deepEqual(modelsForRole(role.id, machineModels), [...role.models, ...machineModels.models]);
  }

  assert.equal(providerOf("copilot/gpt-6.2-sol"), "copilot");
  assert.deepEqual(thinkingLevelsFor("copilot/gpt-6.2-sol", machineModels), ["Any", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.ok(thinkingLevelsFor("codex/sol").includes("max"));

  const codexMax = setRoleThinking(setRoleModel({}, "worker", "codex/sol"), "worker", "max");
  assert.deepEqual(codexMax, { worker: { model: "codex/sol", thinking: "max" } });
});

test("a saved copilot choice stays visible and marked unavailable when not offered, and is treated as valid before listing", () => {
  const store = new Map();
  const shared = (k) => store.get(k);
  const setShared = (k, v) => store.set(k, v);
  const space = { id: "box-a/sp-1", machine: "box-a" };

  const offered = {
    status: "ok",
    known: true,
    models: ["copilot/gpt-6.2-sol"],
    thinking: ["minimal", "low", "medium", "high", "xhigh", "max"],
  };
  let roles = setRoleModel({}, "worker", "copilot/gpt-6.2-sol", offered);
  roles = setRoleThinking(roles, "worker", "high", offered);
  writeSpaceRoles(setShared, space.id, roles, offered);

  // Before the machine's list is read, treat the saved copilot key as valid and include it in the payload.
  const unread = { status: "idle", known: false, models: [], thinking: [] };
  const beforeRead = readSpaceRoles(shared, space.id, unread);
  assert.deepEqual(beforeRead, { worker: { model: "copilot/gpt-6.2-sol", thinking: "high" } });
  assert.equal(isModelUnavailable(beforeRead.worker.model, unread), false);
  assert.deepEqual(buildSetPayload(space, beforeRead).roles, { worker: { model: "copilot/gpt-6.2-sol", thinking: "high" } });

  // After login ends (empty offered list), keep the saved choice visible, mark it unavailable,
  // keep it even when another role changes, and refuse newly selecting an unoffered copilot key.
  const noLogin = { status: "ok", known: true, models: [], thinking: [] };
  const afterLogout = readSpaceRoles(shared, space.id, noLogin);
  assert.deepEqual(afterLogout, { worker: { model: "copilot/gpt-6.2-sol", thinking: "high" } });
  assert.equal(isModelUnavailable(afterLogout.worker.model, noLogin), true);
  assert.deepEqual(buildSetPayload(space, afterLogout, noLogin).roles, { worker: { model: "copilot/gpt-6.2-sol", thinking: "high" } });

  const editedOther = setRoleModel(afterLogout, "coordinator", "claude/opus", noLogin);
  assert.deepEqual(editedOther.worker, { model: "copilot/gpt-6.2-sol", thinking: "high" });
  assert.deepEqual(editedOther.coordinator, { model: "claude/opus" });

  // Newly picking an unoffered copilot model is rejected, while picking an offered fixed model works.
  const rejectedNew = setRoleModel({}, "reviewer", "copilot/gpt-6.2-sol", noLogin);
  assert.equal(rejectedNew.reviewer, undefined);
  // Any fixed catalog worker model with the high level serves here; the test does not depend on which one.
  const fixedWorker = ROLES.find((r) => r.id === "worker").models.find((m) => m !== "Any" && thinkingLevelsFor(m).includes("high"));
  const replaced = setRoleModel(afterLogout, "worker", fixedWorker, noLogin);
  assert.deepEqual(replaced, { worker: { model: fixedWorker, thinking: "high" } });
});

test("--models never runs concurrently with a dry run or Start", async () => {
  let active = 0;
  let maxConcurrent = 0;
  const modelsGate = deferred();
  const startGate = deferred();
  let gateFirstModels = true;
  const calls = [];

  const modelsReply = {
    code: 0,
    stdout: `${JSON.stringify({
      version: 1,
      ok: true,
      providers: {
        copilot: {
          models: ["copilot/gpt-6.2-sol"],
          thinking: ["minimal", "low", "medium", "high", "xhigh", "max"],
        },
      },
    })}\n`,
    stderr: "",
  };

  const fakeExec = async (command, args, options) => {
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    calls.push({ command, args: [...args], options: { ...options } });
    try {
      if (args.includes("--models")) {
        if (gateFirstModels) {
          gateFirstModels = false;
          return await modelsGate.promise;
        }
        return modelsReply;
      }
      if (args.includes("--dry-run")) {
        return dryRunReply(JSON.parse(args[1]).space);
      }
      return await startGate.promise;
    } finally {
      active -= 1;
    }
  };

  const runner = new RoleSetRunner({ exec: fakeExec });
  const spaceA = { id: "box-a/sp-1", machine: "box-a" };
  const spaceB = { id: "sp-2", machine: null };
  const roles = setRoleModel({}, "worker", "agy/neon");

  // While --models is in flight, dry-run queues and Start is refused.
  const firstModels = runner.syncModels({ open: true, space: spaceA, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ["--models"]);
  assert.equal(calls[0].options.on, "box-a");
  assert.equal(runner.canStart(spaceA, roles, { reachable: true }), false);

  runner.syncPanel({ open: true, space: spaceA, roles, helper: DEFAULT_HELPER, reachable: true });
  runner.start({ space: spaceA, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.length, 1);

  modelsGate.resolve(modelsReply);
  await firstModels;
  assert.equal(maxConcurrent, 1);
  assert.equal(calls.filter((c) => c.args.includes("--models")).length, 1);
  assert.equal(calls.filter((c) => c.args.includes("--dry-run")).length, 1);
  assert.deepEqual(runner.modelsForMachine("box-a").models, ["copilot/gpt-6.2-sol"]);

  // Unchanged render triggers no extra --models call.
  runner.syncModels({ open: true, space: spaceA, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.filter((c) => c.args.includes("--models")).length, 1);

  // While Start is in flight, switching spaces queues --models until Start finishes.
  const startRun = runner.start({ space: spaceA, roles, helper: DEFAULT_HELPER, reachable: true });
  runner.syncModels({ open: true, space: spaceB, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(calls.filter((c) => c.args.includes("--models")).length, 1);

  startGate.resolve(startReply(1));
  await startRun;
  assert.equal(maxConcurrent, 1);
  assert.equal(calls.filter((c) => c.args.includes("--models")).length, 2);
  assert.equal(calls.filter((c) => !c.args.includes("--dry-run") && !c.args.includes("--models")).length, 1);
  assert.equal(calls[calls.length - 1].options.on, null);
});

function coordinatorReply(space, tab, overrides = {}) {
  return {
    code: 0,
    stdout: `${JSON.stringify({
      version: 1,
      ok: true,
      space,
      tab,
      coordinator: "t2",
      cleared: [],
      changed: true,
      dry_run: false,
      ...overrides,
    })}\n`,
    stderr: "",
  };
}

test("setCoordinator sends bare IDs, refuses invalid or moved targets, falls back once, and recovers from timeout", async () => {
  // Local target goes out bare with a bounded >=30 s timeout and one action-free toast.
  const localCalls = [];
  const localToasts = [];
  const localRunner = new RoleSetRunner({
    exec: async (command, args, options) => {
      localCalls.push({ command, args: [...args], options: { ...options } });
      return coordinatorReply(args[1], args[2], { cleared: ["t3"] });
    },
    onToast: (n) => localToasts.push(n),
  });
  const localOut = await localRunner.setCoordinator({
    space: { id: "sp-local", machine: null, tabs: [{ id: "tab-1" }] },
    tabId: "tab-1",
    helper: "/opt/fake-helper",
    reachable: true,
  });
  assert.equal(localOut.status, "set");
  assert.equal(localCalls.length, 1);
  assert.equal(localCalls[0].command, "/opt/fake-helper");
  assert.deepEqual(localCalls[0].args, ["--coordinator", "sp-local", "tab-1"]);
  assert.equal(localCalls[0].options.on, null);
  assert.ok(typeof localCalls[0].options.timeout === "number" && localCalls[0].options.timeout >= 30_000);
  assert.equal(localToasts.length, 1);
  assert.equal(localToasts[0].action, undefined);

  // Remote target strips only the exact `<machine>/` prefix and targets that machine.
  const remoteCalls = [];
  const remoteToasts = [];
  const remoteRunner = new RoleSetRunner({
    exec: async (command, args, options) => {
      remoteCalls.push({ command, args: [...args], options: { ...options } });
      return coordinatorReply(args[1], args[2]);
    },
    onToast: (n) => remoteToasts.push(n),
  });
  const remoteOut = await remoteRunner.setCoordinator({
    space: { id: "box-a/sp-9", machine: "box-a", tabs: [{ id: "box-a/tab-4" }] },
    tabId: "box-a/tab-4",
    helper: "/opt/fake-helper",
    reachable: true,
  });
  assert.equal(remoteOut.status, "set");
  assert.equal(remoteCalls.length, 1);
  assert.deepEqual(remoteCalls[0].args, ["--coordinator", "sp-9", "tab-4"]);
  assert.equal(remoteCalls[0].options.on, "box-a");
  assert.equal(remoteToasts.length, 1);

  // Whitespace in a bare ID and a tab moved out of the captured space are refused before any call.
  const refusedCalls = [];
  const refusedRunner = new RoleSetRunner({
    exec: async (command, args, options) => {
      refusedCalls.push({ command, args: [...args], options: { ...options } });
      return coordinatorReply(args[1], args[2]);
    },
  });
  const paddedSpace = await refusedRunner.setCoordinator({
    space: { id: " sp-1 ", machine: null, tabs: [{ id: "tab-1" }] },
    tabId: "tab-1",
    helper: DEFAULT_HELPER,
    reachable: true,
  });
  const paddedRemoteTab = await refusedRunner.setCoordinator({
    space: { id: "box-a/sp-9", machine: "box-a", tabs: [{ id: "box-a/ tab-4" }] },
    tabId: "box-a/ tab-4",
    helper: DEFAULT_HELPER,
    reachable: true,
  });
  const movedTab = await refusedRunner.setCoordinator({
    space: { id: "sp-1", machine: null, tabs: [{ id: "tab-other" }] },
    tabId: "tab-1",
    helper: DEFAULT_HELPER,
    reachable: true,
  });
  assert.equal(paddedSpace.status, "error");
  assert.equal(paddedRemoteTab.status, "error");
  assert.equal(movedTab.status, "error");
  assert.equal(refusedCalls.length, 0);

  // Missing default helper falls back once to .local/bin/herdr-role-set.
  const fallbackCalls = [];
  const fallbackRunner = new RoleSetRunner({
    exec: async (command, args, options) => {
      fallbackCalls.push({ command, args: [...args], options: { ...options } });
      if (command === DEFAULT_HELPER) {
        throw new Error("`herdr.exec`: cannot start herdr-role-set: No such file or directory (os error 2)");
      }
      return coordinatorReply("sp-9", "tab-4");
    },
  });
  const fbOut = await fallbackRunner.setCoordinator({
    space: { id: "box-a/sp-9", machine: "box-a", tabs: [{ id: "box-a/tab-4" }] },
    tabId: "box-a/tab-4",
    helper: DEFAULT_HELPER,
    reachable: true,
  });
  assert.equal(fbOut.status, "set");
  assert.deepEqual(fallbackCalls.map((c) => c.command), [DEFAULT_HELPER, FALLBACK_HELPER]);
  assert.deepEqual(fallbackCalls[1].args, ["--coordinator", "sp-9", "tab-4"]);
  assert.equal(fallbackCalls[1].options.on, "box-a");

  // Timeout is reported as unconfirmed (not failed, not set), and the next call can run.
  let timeoutOnce = true;
  const timeoutToasts = [];
  const timeoutRunner = new RoleSetRunner({
    exec: async (_command, args) => {
      if (timeoutOnce) {
        timeoutOnce = false;
        throw new Error("`herdr.exec`: herdr-role-set took longer than 30 s and was stopped");
      }
      return coordinatorReply(args[1], args[2]);
    },
    onToast: (n) => timeoutToasts.push(n),
  });
  const timedOut = await timeoutRunner.setCoordinator({
    space: { id: "sp-local", machine: null, tabs: [{ id: "tab-1" }] },
    tabId: "tab-1",
    helper: DEFAULT_HELPER,
    reachable: true,
  });
  assert.equal(timedOut.status, "unconfirmed");
  assert.equal(timeoutToasts.length, 1);

  const afterTimeout = await timeoutRunner.setCoordinator({
    space: { id: "sp-local", machine: null, tabs: [{ id: "tab-1" }] },
    tabId: "tab-1",
    helper: DEFAULT_HELPER,
    reachable: true,
  });
  assert.equal(afterTimeout.status, "set");

  // Timeout on a machine named "offline-box" is unconfirmed, not an unreachable error.
  const offlineBoxRunner = new RoleSetRunner({
    exec: async () => {
      throw new Error("`herdr.exec`: herdr-role-set took longer than 30 s on offline-box and was stopped");
    },
  });
  const offlineBoxTimeout = await offlineBoxRunner.setCoordinator({
    space: { id: "offline-box/sp-1", machine: "offline-box", tabs: [{ id: "offline-box/tab-1" }] },
    tabId: "offline-box/tab-1",
    helper: DEFAULT_HELPER,
    reachable: true,
  });
  assert.equal(offlineBoxTimeout.status, "unconfirmed");
});

test("parseCoordinatorOutput validates whole consistent replies and classifies older-helper and unconfirmed cases", () => {
  const expected = { space: "s1", tab: "c1" };

  // Set (changed: true): keeps valid addresses and drops untrusted entries without requiring order.
  const setOut = parseCoordinatorOutput(
    coordinatorReply("s1", "c1", {
      cleared: ["t3", "t3", "not a term", "t4; rm -rf /", 7, "t9a"],
    }),
    expected,
  );
  assert.equal(setOut.status, "set");
  assert.equal(setOut.coordinator, "t2");
  assert.equal(setOut.cleared.length, 2);
  assert.ok(setOut.cleared.includes("t3") && setOut.cleared.includes("t9a"));

  // Already set and no-agent replies.
  const alreadyOut = parseCoordinatorOutput(coordinatorReply("s1", "c1", { changed: false }), expected);
  assert.equal(alreadyOut.status, "already");
  assert.equal(alreadyOut.coordinator, "t2");

  const noneOut = parseCoordinatorOutput(coordinatorReply("s1", "c1", { coordinator: null, changed: false }), expected);
  assert.equal(noneOut.status, "none");

  // Exit 1 with flagged: true, valid coordinator, dry_run: false, matching IDs -> partial;
  // error text is single-line, bounded, and stripped of C1 controls and bidi format chars.
  const longReason = `\u009b31mrecord\u202e write failed: ${"x".repeat(MAX_ERROR_LINE_LEN + 50)}\nsecond line ignored`;
  const partialOut = parseCoordinatorOutput({
    code: 1,
    stdout: `${JSON.stringify({
      version: 1,
      ok: false,
      space: "s1",
      tab: "c1",
      coordinator: "t2",
      flagged: true,
      cleared: [],
      changed: true,
      dry_run: false,
      error: longReason,
    })}\n`,
    stderr: "",
  }, expected);
  assert.equal(partialOut.status, "partial");
  assert.equal(partialOut.coordinator, "t2");
  assert.ok(partialOut.error.length > 0 && partialOut.error.length <= MAX_ERROR_LINE_LEN);
  assert.ok(!partialOut.error.includes("\n") && !partialOut.error.includes("\u202e") && !partialOut.error.includes("\u009b"));

  // Exit 1 with flagged: false (even with changed: false and empty cleared) is unconfirmed because a label change was attempted.
  const unflaggedFail = parseCoordinatorOutput({
    code: 1,
    stdout: `${JSON.stringify({
      version: 1,
      ok: false,
      space: "s1",
      tab: "c1",
      coordinator: "t2",
      flagged: false,
      cleared: [],
      changed: false,
      dry_run: false,
      error: "hc label failed",
    })}\n`,
    stderr: "",
  }, expected);
  assert.equal(unflaggedFail.status, "unconfirmed");

  const badInput = parseCoordinatorOutput({
    code: 2,
    stdout: `${JSON.stringify({ version: 1, ok: false, error: "missing or invalid tab" })}\n`,
    stderr: "",
  }, expected);
  assert.equal(badInput.status, "error");

  // Helper's done:0 form on exit 1 is unconfirmed because a mutation may already have happened.
  const doneZero = parseCoordinatorOutput({
    code: 1,
    stdout: `${JSON.stringify({ version: 1, ok: false, done: 0, error: "run time limit exceeded\nextra detail" })}\n`,
    stderr: "",
  }, expected);
  assert.equal(doneZero.status, "unconfirmed");

  // Real older-helper fixture and stderr unknown option naming --coordinator -> unsupported.
  const realOlderJson = parseCoordinatorOutput({
    code: 2,
    stdout: '{"version":1,"ok":false,"error":"unknown argument: --coordinator"}\n',
    stderr: "",
  }, expected);
  assert.equal(realOlderJson.status, "unsupported");

  const olderStderr = parseCoordinatorOutput({
    code: 2,
    stdout: "",
    stderr: "usage: herdr-role-set\nherdr-role-set: error: unrecognized arguments: --coordinator s1 c1\n",
  }, expected);
  assert.equal(olderStderr.status, "unsupported");

  // Another unknown option is NOT classified as the older-helper case.
  const otherJsonOpt = parseCoordinatorOutput({
    code: 2,
    stdout: '{"version":1,"ok":false,"error":"unknown argument: --other"}\n',
    stderr: "",
  }, expected);
  assert.notEqual(otherJsonOpt.status, "unsupported");

  const otherWithCoordinator = parseCoordinatorOutput({
    code: 2,
    stdout: '{"version":1,"ok":false,"error":"unknown argument with --coordinator: --other"}\n',
    stderr: "",
  }, expected);
  assert.notEqual(otherWithCoordinator.status, "unsupported");

  const otherStderrOpt = parseCoordinatorOutput({
    code: 2,
    stdout: "",
    stderr: "error: unknown option --other\n",
  }, expected);
  assert.notEqual(otherStderrOpt.status, "unsupported");

  // Inconsistent, malformed, wrong-version, wrong-ID, dry-run, or missing-cleared replies are unconfirmed.
  const inconsistentReplies = [
    coordinatorReply("other-space", "c1"),
    coordinatorReply("s1", "other-tab"),
    coordinatorReply("s1", "c1", { dry_run: true }),
    { code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, space: "s1", tab: "c1", coordinator: "t2", cleared: [], changed: true })}\n`, stderr: "" },
    { code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, space: "s1", tab: "c1", coordinator: "t2", changed: true, dry_run: false })}\n`, stderr: "" },
    { code: 0, stdout: `${JSON.stringify({ version: 1, ok: false, space: "s1", tab: "c1", coordinator: "t2", flagged: true, dry_run: false, error: "boom" })}\n`, stderr: "" },
    { code: 1, stdout: `${JSON.stringify({ version: 1, ok: false, space: "s1", tab: "c1", coordinator: "evil;cmd", flagged: true, cleared: [], changed: true, dry_run: false, error: "record failed" })}\n`, stderr: "" },
    { code: 1, stdout: `${JSON.stringify({ version: 1, ok: false, space: "s1", tab: "c1", coordinator: "t2", flagged: true, cleared: [], changed: true, dry_run: true, error: "record failed" })}\n`, stderr: "" },
    { code: 1, stdout: `${JSON.stringify({ version: 1, ok: false, space: "s1", tab: "c1", coordinator: "t2", flagged: true, changed: true, dry_run: false, error: "record failed" })}\n`, stderr: "" },
    { code: 1, stdout: `${JSON.stringify({ version: 1, ok: false, space: "s1", tab: "c1", coordinator: "t2", flagged: true, cleared: [], dry_run: false, error: "record failed" })}\n`, stderr: "" },
    { code: 1, stdout: `${JSON.stringify({ version: 1, ok: false, space: "s1", tab: "c1", coordinator: "t2", flagged: true, cleared: ["t3"], changed: false, dry_run: false, error: "record failed" })}\n`, stderr: "" },
    { code: 1, stdout: `${JSON.stringify({ version: 1, ok: false, space: "s1", tab: "c1", coordinator: "t2", flagged: true, cleared: [], changed: true, dry_run: false })}\n`, stderr: "" },
    { code: 1, stdout: `${JSON.stringify({ version: 1, ok: false, space: "s1", tab: "c1", coordinator: "t2", flagged: true, cleared: ["t2"], changed: true, dry_run: false, error: "record failed" })}\n`, stderr: "" },
    coordinatorReply("s1", "c1", { changed: false, cleared: ["t3"] }),
    { code: 0, stdout: "not valid json\n", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
    { code: 0, stdout: `${coordinatorReply("s1", "c1").stdout}${coordinatorReply("s1", "c1").stdout}`, stderr: "" },
    coordinatorReply("s1", "c1", { version: 2 }),
    coordinatorReply("s1", "c1", { coordinator: "t2; rm -rf /" }),
    coordinatorReply("s1", "c1", { coordinator: null, changed: true }),
  ];
  for (const reply of inconsistentReplies) {
    const out = parseCoordinatorOutput(reply, expected);
    assert.equal(out.status, "unconfirmed");
  }

  // Notifications stay single-line.
  for (const outcome of [setOut, alreadyOut, noneOut, partialOut, doneZero, badInput, realOlderJson]) {
    const note = formatCoordinatorNotification(outcome, { machine: "box-a" });
    assert.ok(typeof note.title === "string" && note.title.length > 0);
    assert.ok(typeof note.body === "string" && note.body.length > 0 && !note.body.includes("\n"));
  }
});

test("setCoordinator never runs concurrently with dry-run, --models or Start, and clicks during a run are refused and not queued", async () => {
  const store = new Map();
  const shared = (k) => store.get(k) ?? null;
  const setShared = (k, v) => store.set(k, v);
  let now = 10_000;
  const clock = () => now;

  let active = 0;
  let maxConcurrent = 0;
  let startGate = null;
  let dryRunGate = null;
  let modelsGate = null;
  let coordGate = null;
  let phaseDispatches = [];

  const fakeExec = async (command, args, options) => {
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    phaseDispatches.push({ command, args: [...args], options: { ...options } });
    try {
      if (args.includes("--coordinator")) {
        if (coordGate) return await coordGate.promise;
        return coordinatorReply(args[1], args[2]);
      }
      if (args.includes("--models")) {
        if (modelsGate) return await modelsGate.promise;
        return {
          code: 0,
          stdout: `${JSON.stringify({ version: 1, ok: true, providers: { copilot: { models: [], thinking: [] } } })}\n`,
          stderr: "",
        };
      }
      if (args.includes("--dry-run")) {
        if (dryRunGate) return await dryRunGate.promise;
        return dryRunReply(JSON.parse(args[1]).space);
      }
      return await startGate.promise;
    } finally {
      active -= 1;
    }
  };

  const tabToasts = [];
  const sidebarRunner = new RoleSetRunner({ exec: fakeExec, shared, setShared, now: clock });
  const tabRunner = new RoleSetRunner({ exec: fakeExec, onToast: (n) => tabToasts.push(n), shared, setShared, now: clock });

  const space = { id: "sp-1", machine: null, tabs: [{ id: "c1" }, { id: "c2" }] };
  const roles = setRoleModel({}, "worker", "agy/neon");

  // 1. Click during Start: refused with a toast and not queued after Start ends.
  phaseDispatches = [];
  startGate = deferred();
  const startRun = sidebarRunner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  const duringStart = await tabRunner.setCoordinator({ space, tabId: "c1", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(duringStart.status, "busy");
  assert.equal(tabToasts.length, 1);
  startGate.resolve(startReply(1));
  await startRun;
  assert.equal(phaseDispatches.filter((c) => c.args.includes("--coordinator")).length, 0);

  // 2. Click during --dry-run: refused and not queued after dry-run ends.
  phaseDispatches = [];
  dryRunGate = deferred();
  const dryRun = sidebarRunner.requestDryRun({ space, roles, helper: DEFAULT_HELPER }, { force: true });
  const duringDryRun = await tabRunner.setCoordinator({ space, tabId: "c1", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(duringDryRun.status, "busy");
  dryRunGate.resolve(dryRunReply("sp-1"));
  await dryRun;
  dryRunGate = null;
  assert.equal(phaseDispatches.filter((c) => c.args.includes("--coordinator")).length, 0);

  // 3. Click during --models: refused and not queued after --models ends.
  phaseDispatches = [];
  modelsGate = deferred();
  const modelsRun = sidebarRunner.requestModels({ space, helper: DEFAULT_HELPER });
  const duringModels = await tabRunner.setCoordinator({ space, tabId: "c1", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(duringModels.status, "busy");
  modelsGate.resolve({
    code: 0,
    stdout: `${JSON.stringify({ version: 1, ok: true, providers: { copilot: { models: [], thinking: [] } } })}\n`,
    stderr: "",
  });
  await modelsRun;
  modelsGate = null;
  assert.equal(phaseDispatches.filter((c) => c.args.includes("--coordinator")).length, 0);

  // 4. Reverse direction: while --coordinator runs, Start, dry-run, --models and a second click cannot overlap;
  //    once it finishes, the next call can run.
  phaseDispatches = [];
  coordGate = deferred();
  const coordRun = tabRunner.setCoordinator({ space, tabId: "c1", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(sidebarRunner.canStart(space, roles, { reachable: true }), false);
  sidebarRunner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  sidebarRunner.requestDryRun({ space, roles, helper: DEFAULT_HELPER }, { force: true });
  sidebarRunner.requestModels({ space, helper: DEFAULT_HELPER });
  const secondClick = await tabRunner.setCoordinator({ space, tabId: "c2", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(secondClick.status, "busy");

  coordGate.resolve(coordinatorReply("sp-1", "c1"));
  await coordRun;
  coordGate = null;
  assert.equal(maxConcurrent, 1);
  assert.equal(phaseDispatches.length, 1);

  const followUp = await tabRunner.setCoordinator({ space, tabId: "c2", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(followUp.status, "set");
});

test("stale Start preview is invalidated and refreshed across copies after a coordinator change or unconfirmed run", async () => {
  const store = new Map();
  const shared = (k) => store.get(k) ?? null;
  const setShared = (k, v) => store.set(k, v);

  let dryRunCount = 0;
  let coordGate = deferred();
  let coordReply = async () => await coordGate.promise;
  const exec = async (_command, args) => {
    if (args.includes("--dry-run")) {
      dryRunCount += 1;
      return dryRunReply("sp-1", `preview-${dryRunCount}`);
    }
    if (args.includes("--coordinator")) {
      return await coordReply();
    }
    return startReply(1);
  };

  const clock = () => 10_000;
  const sidebarRunner = new RoleSetRunner({ exec, shared, setShared, now: clock });
  const tabRunner = new RoleSetRunner({ exec, shared, setShared, now: clock });
  const observerRunner = new RoleSetRunner({ exec, shared, setShared, now: () => 1_000_000 });
  const space = { id: "sp-1", machine: null, tabs: [{ id: "c1" }] };
  const roles = setRoleModel({}, "worker", "agy/neon");

  // Initial dry run populates the sidebar preview and enables Start.
  await sidebarRunner.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(sidebarRunner.stateFor(space, roles, { reachable: true }).preview, "preview-1");
  assert.equal(sidebarRunner.canStart(space, roles, { reachable: true }), true);
  assert.equal(observerRunner.canStart(space, roles, { reachable: true }), true);

  // Stale mark is published in shared storage before the helper call returns,
  // preventing Start from showing or enabling against the old preview, then syncPanel refreshes it.
  const firstCoord = tabRunner.setCoordinator({ space, tabId: "c1", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(observerRunner.isBusy(), false);
  assert.equal(observerRunner.canStart(space, roles, { reachable: true }), false);
  coordGate.resolve(coordinatorReply("sp-1", "c1"));
  await firstCoord;
  assert.equal(sidebarRunner.stateFor(space, roles, { reachable: true }).preview, "");
  assert.equal(sidebarRunner.canStart(space, roles, { reachable: true }), false);

  await sidebarRunner.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(sidebarRunner.stateFor(space, roles, { reachable: true }).preview, "preview-2");
  assert.equal(sidebarRunner.canStart(space, roles, { reachable: true }), true);

  // An unconfirmed coordinator outcome (e.g. timeout) also invalidates and forces a refresh.
  coordReply = () => {
    throw new Error("`herdr.exec`: herdr-role-set took longer than 30 s and was stopped");
  };
  const unconfirmed = await tabRunner.setCoordinator({ space, tabId: "c1", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(unconfirmed.status, "unconfirmed");
  assert.equal(sidebarRunner.stateFor(space, roles, { reachable: true }).preview, "");
  assert.equal(sidebarRunner.canStart(space, roles, { reachable: true }), false);

  await sidebarRunner.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(sidebarRunner.stateFor(space, roles, { reachable: true }).preview, "preview-3");
  assert.equal(sidebarRunner.canStart(space, roles, { reachable: true }), true);

  // An unchanged ("already") reply rolls the mark back and does not invalidate the preview.
  coordReply = () => coordinatorReply("sp-1", "c1", { changed: false });
  await tabRunner.setCoordinator({ space, tabId: "c1", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(sidebarRunner.stateFor(space, roles, { reachable: true }).preview, "preview-3");
  assert.equal(sidebarRunner.canStart(space, roles, { reachable: true }), true);
  await sidebarRunner.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(dryRunCount, 3);

  // Exit 1 with flagged: false (even with changed: false and empty cleared) is unconfirmed and keeps the stale mark.
  coordReply = () => ({
    code: 1,
    stdout: `${JSON.stringify({
      version: 1,
      ok: false,
      space: "sp-1",
      tab: "c1",
      coordinator: "t2",
      flagged: false,
      cleared: [],
      changed: false,
      dry_run: false,
      error: "hc label failed",
    })}\n`,
    stderr: "",
  });
  const unflagged = await tabRunner.setCoordinator({ space, tabId: "c1", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(unflagged.status, "unconfirmed");
  assert.equal(sidebarRunner.canStart(space, roles, { reachable: true }), false);
});

test("with Set closed, Start stays off after a coordinator change until a fresh dry run (including __proto__ IDs), while untouched spaces stay enabled", async () => {
  const store = new Map();
  const shared = (k) => (store.has(k) ? JSON.parse(store.get(k)) : null);
  const setShared = (k, v) => store.set(k, JSON.stringify(v));

  let dryRunCount = 0;
  const exec = async (_command, args) => {
    if (args.includes("--dry-run")) {
      dryRunCount += 1;
      const parsed = JSON.parse(args[1]);
      return dryRunReply(parsed.space, `preview-${dryRunCount}`);
    }
    if (args.includes("--coordinator")) {
      return coordinatorReply(args[1], args[2]);
    }
    return startReply(1);
  };

  const sidebarRunner = new RoleSetRunner({ exec, shared, setShared });
  const tabRunner = new RoleSetRunner({ exec, shared, setShared });
  const affected = { id: "__proto__", machine: null, tabs: [{ id: "c1" }] };
  const other = { id: "sp-other", machine: null, tabs: [{ id: "c2" }] };
  const roles = setRoleModel({}, "worker", "agy/neon");

  await sidebarRunner.syncPanel({ open: true, space: affected, roles, helper: DEFAULT_HELPER, reachable: true });
  sidebarRunner.syncPanel({ open: false, space: affected, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(sidebarRunner.canStart(affected, roles, { reachable: true }), true);
  assert.equal(sidebarRunner.canStart(other, roles, { reachable: true }), true);

  await tabRunner.setCoordinator({ space: affected, tabId: "c1", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(sidebarRunner.canStart(affected, roles, { reachable: true }), false);
  assert.equal(sidebarRunner.canStart(other, roles, { reachable: true }), true);

  await sidebarRunner.syncPanel({ open: false, space: affected, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(sidebarRunner.canStart(affected, roles, { reachable: true }), true);
  assert.equal(sidebarRunner.canStart(other, roles, { reachable: true }), true);
});

test("after a failed automatic dry run with Set closed, returning to the space retries once and re-enables Start without looping", async () => {
  const store = new Map();
  const shared = (k) => store.get(k) ?? null;
  const setShared = (k, v) => store.set(k, v);

  let dryRunCount = 0;
  let failDryRun = false;
  const exec = async (_command, args) => {
    if (args.includes("--dry-run")) {
      dryRunCount += 1;
      if (failDryRun) {
        return { code: 1, stdout: '{"version":1,"ok":false,"error":"transient"}\n', stderr: "" };
      }
      return dryRunReply(JSON.parse(args[1]).space, `preview-${dryRunCount}`);
    }
    if (args.includes("--coordinator")) {
      return coordinatorReply(args[1], args[2]);
    }
    return startReply(1);
  };

  const sidebarRunner = new RoleSetRunner({ exec, shared, setShared });
  const tabRunner = new RoleSetRunner({ exec, shared, setShared });
  const affected = { id: "sp-1", machine: null, tabs: [{ id: "c1" }] };
  const other = { id: "sp-2", machine: null, tabs: [{ id: "c2" }] };
  const roles = setRoleModel({}, "worker", "agy/neon");

  await tabRunner.setCoordinator({ space: affected, tabId: "c1", helper: DEFAULT_HELPER, reachable: true });

  failDryRun = true;
  await sidebarRunner.syncPanel({ open: false, space: affected, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(dryRunCount, 1);
  assert.equal(sidebarRunner.canStart(affected, roles, { reachable: true }), false);
  assert.ok(sidebarRunner.stateFor(affected, roles, { reachable: true }).error);

  // A second render without a change starts no dry run.
  await sidebarRunner.syncPanel({ open: false, space: affected, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(dryRunCount, 1);
  assert.equal(sidebarRunner.canStart(affected, roles, { reachable: true }), false);

  // Returning to the space after recovery starts one new dry run and brings Start back.
  failDryRun = false;
  await sidebarRunner.syncPanel({ open: false, space: other, roles, helper: DEFAULT_HELPER, reachable: true });
  await sidebarRunner.syncPanel({ open: false, space: affected, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(dryRunCount, 2);
  assert.equal(sidebarRunner.canStart(affected, roles, { reachable: true }), true);
});

test("coordinator dispatch matches both machine and space ID and refuses unknown machines", async () => {
  const calls = [];
  const toasts = [];
  const runner = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ command, args: [...args], options: { ...options } });
      return coordinatorReply(args[1], args[2]);
    },
    onToast: (n) => toasts.push(n),
  });

  const localCollision = { id: "box-a/sp-1", machine: null, tabs: [{ id: "box-a/tab-1" }] };
  const remoteTarget = { id: "box-a/sp-1", machine: "box-a", tabs: [{ id: "box-a/tab-1" }] };
  const spaceList = [localCollision, remoteTarget];

  const bridge = createCoordinatorClickBridge();
  const submitted = bridge.submit({ spaceId: "box-a/sp-1", tabId: "box-a/tab-1", machine: "box-a", isBusy: () => false });
  const req = bridge.take(submitted.command);
  const out = await dispatchCoordinatorRequest({
    spaceList,
    spaceId: req.spaceId,
    tabId: req.tabId,
    machine: req.machine,
    helper: DEFAULT_HELPER,
    isReachable: () => true,
    runner,
    onToast: (n) => toasts.push(n),
  });
  assert.equal(out.status, "set");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.on, "box-a");
  assert.deepEqual(calls[0].args, ["--coordinator", "sp-1", "tab-1"]);

  const toastsBefore = toasts.length;
  dispatchCoordinatorRequest({
    spaceList,
    spaceId: "box-a/sp-1",
    tabId: "box-a/tab-1",
    machine: "box-missing",
    helper: DEFAULT_HELPER,
    isReachable: () => true,
    runner,
    onToast: (n) => toasts.push(n),
  });
  assert.equal(calls.length, 1);
  assert.equal(toasts.length, toastsBefore + 1);

  const toastsBeforeDup = toasts.length;
  dispatchCoordinatorRequest({
    spaceList: [remoteTarget, { ...remoteTarget }],
    spaceId: "box-a/sp-1",
    tabId: "box-a/tab-1",
    machine: "box-a",
    helper: DEFAULT_HELPER,
    isReachable: () => true,
    runner,
    onToast: (n) => toasts.push(n),
  });
  assert.equal(calls.length, 1);
  assert.equal(toasts.length, toastsBeforeDup + 1);
});

test("coordinator click bridge keeps each click's target and refuses clicks made while busy", () => {
  const bridge = createCoordinatorClickBridge();

  // Two quick clicks with two different targets carry distinct commands and never swap targets.
  const first = bridge.submit({ spaceId: "sp-1", tabId: "tab-1", isBusy: () => false });
  const second = bridge.submit({ spaceId: "sp-2", tabId: "tab-2", isBusy: () => false });
  assert.equal(first.accepted, true);
  assert.equal(second.accepted, true);
  assert.notEqual(first.command, second.command);
  assert.deepEqual(bridge.take(first.command), { spaceId: "sp-1", tabId: "tab-1" });
  assert.deepEqual(bridge.take(second.command), { spaceId: "sp-2", tabId: "tab-2" });
  assert.equal(bridge.take(first.command), null);

  // A click made while busy is refused at click time and leaves nothing to run after settlement.
  let busy = true;
  let busyNotified = 0;
  const refused = bridge.submit({
    spaceId: "sp-1",
    tabId: "tab-3",
    isBusy: () => busy,
    onBusy: () => { busyNotified += 1; },
  });
  assert.equal(refused.accepted, false);
  assert.equal(busyNotified, 1);
});

test("a hidden zero-px role-set block of an unmigrated layout still gives props.helper", () => {
  const newLayout = {
    id: "root",
    type: "row",
    children: [
      {
        id: "sidebar-lists",
        type: "column",
        children: [
          { id: "spaces", type: "block", content: { mod: "spaces-status" }, size: { weight: 1 }, min: 90 },
          {
            id: "role-set",
            type: "block",
            content: { mod: "role-set", props: { helper: "/opt/custom-role-set" } },
            size: { px: 0 },
            hidden: true,
          },
          { id: "agents", type: "block", content: { mod: "agents" }, size: { weight: 1 }, min: 90 },
        ],
      },
    ],
  };

  assert.equal(helperCommandFromLayout(newLayout), "/opt/custom-role-set");
});

// Without it, a layout that names a stub helper would run the real herdr-role-set, which sends handoffs.
test("helperCommandFromLayout reads props.helper of the spaces-status block, with or without a role-set block", () => {
  const spacesOnly = {
    id: "root",
    type: "column",
    children: [
      { id: "spaces", type: "block", content: { mod: "spaces-status", props: { helper: "/opt/stub-role-set" } } },
      { id: "agents", type: "block", content: { mod: "agents" } },
    ],
  };
  assert.equal(helperCommandFromLayout(spacesOnly), "/opt/stub-role-set");

  const both = structuredClone(spacesOnly);
  both.children.push({ id: "role-set", type: "block", content: { mod: "role-set", props: { helper: "/opt/old-role-set" } }, hidden: true });
  assert.equal(helperCommandFromLayout(both), "/opt/stub-role-set");
});

test("canStart and Start payload do not depend on --models when the helper rejects --models but dry-run succeeds", async () => {
  const store = new Map();
  const shared = (k) => store.get(k);
  const setShared = (k, v) => store.set(k, v);
  const space = { id: "sp-1", machine: null };
  writeSpaceRoles(setShared, space.id, { worker: { model: "copilot/gemini-4-neon", thinking: "xhigh" } });

  let failDryRun = false;
  const calls = [];
  const runner = new RoleSetRunner({
    exec: async (_command, args) => {
      calls.push([...args]);
      if (args.includes("--models")) {
        return { code: 2, stdout: "", stderr: "herdr-role-set: error: unrecognized arguments: --models\n" };
      }
      if (args.includes("--dry-run")) {
        if (failDryRun) {
          return { code: 2, stdout: '{"version":1,"ok":false,"error":"model not available"}\n', stderr: "" };
        }
        return dryRunReply("sp-1", "Start: worker copilot/gemini-4-neon");
      }
      return startReply(1);
    },
    shared,
    setShared,
  });

  const roles = readSpaceRoles(shared, space.id);
  await runner.syncModels({ open: true, space, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(runner.modelsForMachine(space.machine).status, "unsupported");
  assert.equal(runner.modelsForMachine(space.machine).known, true);

  await runner.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(runner.canStart(space, roles, { reachable: true }), true);

  const outcome = await runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(outcome.ok, true);
  const startCall = calls.find((a) => !a.includes("--models") && !a.includes("--dry-run"));
  assert.ok(startCall);
  assert.deepEqual(JSON.parse(startCall[1]), {
    version: 1,
    space: "sp-1",
    roles: { worker: { model: "copilot/gemini-4-neon", thinking: "xhigh" } },
  });

  // Dry-run refusal still disables Start.
  failDryRun = true;
  await runner.requestDryRun({ space, roles, helper: DEFAULT_HELPER }, { force: true });
  assert.equal(runner.canStart(space, roles, { reachable: true }), false);
});

test("Start is enabled when the only effect of the dry run is the role models notice", async () => {
  const store = new Map();
  const shared = (k) => store.get(k);
  const setShared = (k, v) => store.set(k, v);
  const notice = { id: "sp-notice", machine: null };
  const nothing = { id: "sp-nothing", machine: null };
  const set = { worker: { model: "copilot/gemini-4-neon", thinking: "xhigh" } };
  writeSpaceRoles(setShared, notice.id, set);
  writeSpaceRoles(setShared, nothing.id, set);

  const runner = new RoleSetRunner({
    exec: async (_command, args) => {
      const space = JSON.parse(args[1]).space;
      const reply = { version: 1, ok: true, space, preview: "p", handoff: false, launch: [], skip: [] };
      if (space === notice.id) reply.role_models = true;
      return { code: 0, stdout: `${JSON.stringify(reply)}\n`, stderr: "" };
    },
    shared,
    setShared,
  });

  for (const space of [notice, nothing]) {
    const roles = readSpaceRoles(shared, space.id);
    await runner.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
    // The space row enables Start with `canStart(...) && stateFor(...).ready`.
    assert.equal(runner.stateFor(space, roles, { reachable: true }).ready, space === notice);
  }
});

test("coordinatorTokenBar computes fill, rounded k label and color level across thresholds", () => {
  const zero = coordinatorTokenBar(0);
  assert.equal(zero.fill, 0);
  assert.equal(zero.label, "0k");
  assert.equal(zero.level, "normal");

  const belowWarn = coordinatorTokenBar(128000);
  assert.equal(belowWarn.fill, 128000 / 300000);
  assert.equal(belowWarn.label, "128k");
  assert.equal(belowWarn.level, "normal");

  const atWarn = coordinatorTokenBar(240000);
  assert.equal(atWarn.fill, 240000 / 300000);
  assert.equal(atWarn.label, "240k");
  assert.equal(atWarn.level, "amber");

  const atCrit = coordinatorTokenBar(300000);
  assert.equal(atCrit.fill, 1);
  assert.equal(atCrit.label, "300k");
  assert.equal(atCrit.level, "red");

  const aboveCrit = coordinatorTokenBar(450000);
  assert.equal(aboveCrit.fill, 1);
  assert.equal(aboveCrit.label, "450k");
  assert.equal(aboveCrit.level, "red");
});

test("runner keeps coordinator_tokens from a good dry run per space and drops it on null", async () => {
  const store = new Map();
  const shared = (k) => store.get(k);
  const setShared = (k, v) => store.set(k, v);
  const spaceA = { id: "sp-a", machine: null };
  const spaceB = { id: "box-a/sp-b", machine: "box-a" };
  let wall = 1700000000000;
  let tokensBySpace = { "sp-a": 128000, "sp-b": 265000 };

  const fakeExec = async (_command, args) => {
    const payload = JSON.parse(args[1]);
    return {
      code: 0,
      stdout: `${JSON.stringify({
        version: 1,
        ok: true,
        space: payload.space,
        preview: "ok",
        coordinator_tokens: tokensBySpace[payload.space],
        handoff: false,
        launch: [],
        skip: [],
      })}\n`,
      stderr: "",
    };
  };

  const runner = new RoleSetRunner({ exec: fakeExec, shared, setShared, wallNow: () => wall });
  await runner.requestDryRun({ space: spaceA, roles: {}, helper: DEFAULT_HELPER }, { force: true });
  assert.equal(runner.coordinatorTokensFor(spaceA.id), 128000);
  assert.equal(runner.stateFor(spaceA, {}, { reachable: true }).coordinatorTokens, 128000);

  wall += 5000;
  await runner.requestDryRun({ space: spaceB, roles: {}, helper: DEFAULT_HELPER }, { force: true });
  assert.equal(runner.coordinatorTokensFor(spaceA.id), 128000);
  assert.equal(runner.coordinatorTokensFor(spaceB.id), 265000);

  // Another runner instance sees both last-known counts from shared storage without running dry runs.
  const reader = new RoleSetRunner({ exec: fakeExec, shared, setShared });
  assert.equal(reader.coordinatorTokensFor(spaceA.id), 128000);
  assert.equal(reader.coordinatorTokensFor(spaceB.id), 265000);

  // A good dry run with coordinator_tokens: null drops only that space's entry.
  tokensBySpace["sp-a"] = null;
  await runner.requestDryRun({ space: spaceA, roles: {}, helper: DEFAULT_HELPER }, { force: true });
  assert.equal(runner.coordinatorTokensFor(spaceA.id), null);
  assert.equal(runner.stateFor(spaceA, {}, { reachable: true }).coordinatorTokens, null);
  assert.equal(runner.coordinatorTokensFor(spaceB.id), 265000);
  const afterDrop = new RoleSetRunner({ exec: fakeExec, shared, setShared });
  assert.equal(afterDrop.coordinatorTokensFor(spaceA.id), null);
  assert.equal(afterDrop.coordinatorTokensFor(spaceB.id), 265000);
});

test("a deleted space's coordinator token count is pruned, while counts of a machine whose layout is not ready or that is not listed yet stay", () => {
  const store = new Map([[COORDINATOR_TOKENS_KEY, {
    "sp-live": { tokens: 1000, at: 1 },
    "sp-deleted": { tokens: 2000, at: 1 },
    "box-a/sp-loading": { tokens: 3000, at: 1 },
    "box-b/sp-deleted": { tokens: 4000, at: 1 },
    "box-c/sp-1": { tokens: 5000, at: 1 },
  }]]);
  const runner = new RoleSetRunner({ exec: async () => ({ code: 0, stdout: "", stderr: "" }), shared: (k) => store.get(k) ?? null, setShared: (k, v) => store.set(k, v) });
  const liveSpaces = [{ id: "sp-live", machine: null }];
  const liveMachines = [{ name: null, layout: "ready" }, { name: "box-a", layout: "loading" }, { name: "box-b", layout: "ready" }];

  runner.pruneCoordinatorTokens(liveSpaces, liveMachines);
  assert.deepEqual(Object.keys(store.get(COORDINATOR_TOKENS_KEY)).sort(), ["box-a/sp-loading", "box-c/sp-1", "sp-live"]);
  assert.equal(runner.coordinatorTokensFor("sp-deleted"), null);
  assert.equal(runner.coordinatorTokensFor("box-a/sp-loading"), 3000);
  assert.equal(runner.coordinatorTokensFor("box-c/sp-1"), 5000);

  // Once box-c is listed with a ready layout that lacks the space, its count goes.
  runner.pruneCoordinatorTokens(liveSpaces, [...liveMachines, { name: "box-c", layout: "ready" }]);
  assert.deepEqual(Object.keys(store.get(COORDINATOR_TOKENS_KEY)).sort(), ["box-a/sp-loading", "sp-live"]);
});

test("a late dry run that lost the shared run does not drop a stored token count, and a failing token store does not block Start", async () => {
  const store = new Map();
  let now = 1000;
  let impl;
  const reply = (tokens) => ({
    code: 0,
    stdout: `${JSON.stringify({ version: 1, ok: true, preview: "ready", coordinator_tokens: tokens, handoff: true, launch: [], skip: [] })}\n`,
    stderr: "",
  });
  const make = (extra = {}) => new RoleSetRunner({
    exec: (...args) => impl(...args),
    shared: (k) => store.get(k),
    setShared: (k, v) => store.set(k, v),
    now: () => now,
    ...extra,
  });
  const task = (id) => ({ space: { id, machine: null }, roles: {}, helper: DEFAULT_HELPER });
  const a = make();
  const b = make();

  impl = async () => reply(450000);
  await a.requestDryRun(task("sp-a"), { force: true });
  assert.equal(b.coordinatorTokensFor("sp-a"), 450000);

  // Runner a starts a dry run that hangs; its lease runs out and runner b takes the shared run.
  let settle;
  impl = () => new Promise((resolve) => { settle = resolve; });
  const late = a.requestDryRun(task("sp-a"), { force: true });
  now += 120000;
  impl = async () => reply(240000);
  await b.requestDryRun(task("sp-b"), { force: true });
  settle(reply(null));
  await late;
  assert.equal(b.coordinatorTokensFor("sp-a"), 450000);
  assert.equal(b.coordinatorTokensFor("sp-b"), 240000);

  // A token store that throws must leave the preview good and Start allowed.
  for (const failing of ["read", "write"]) {
    const local = new Map();
    const r = new RoleSetRunner({
      exec: async () => reply(128000),
      shared: (k) => { if (failing === "read" && k === COORDINATOR_TOKENS_KEY) throw new Error("token read failed"); return local.get(k); },
      setShared: (k, v) => { if (failing === "write" && k === COORDINATOR_TOKENS_KEY) throw new Error("token write failed"); local.set(k, v); },
    });
    const t = task("sp-c");
    await r.requestDryRun(t, { force: true });
    assert.equal(r.stateFor(t.space, {}).status, "ok");
    assert.equal(r.canStart(t.space, {}), true);
  }
});

test("pending handoff result with ok false sets the space error and emits an error toast", async () => {
  const space = { id: "box-a/sp-1", machine: "box-a" };
  const roles = setRoleModel({}, "coordinator", "claude/opus");
  const resultPath = "/home/u/.local/state/herdr-skill/role-set/handoff-send-fail.json";
  const fileError = "handoff delivery rejected by terminal";
  const toasts = [];
  let reads = 0;

  const runner = new RoleSetRunner({
    readTextFile: async (path, options) => {
      assert.equal(options?.on, space.machine);
      assert.equal(path, resultPath);
      reads += 1;
      if (reads === 1) return null;
      return `${JSON.stringify({
        version: 1,
        terminal: "t1",
        ok: false,
        outcome: "not_delivered",
        error: fileError,
        send_ms: 4200,
        finished: "2026-11-24T22:00:00Z",
      })}\n`;
    },
    exec: async () => {
      return {
        code: 0,
        stdout: `${JSON.stringify({
          version: 1,
          action: "handoff",
          terminal: "t1",
          ok: true,
          pending: true,
          result: resultPath,
        })}\n${JSON.stringify({ version: 1, ok: true, done: 1 })}\n`,
        stderr: "",
      };
    },
    onToast: (n) => toasts.push(n),
    sleep: async () => {},
  });

  const outcome = await runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(outcome.ok, true);
  await new Promise((resolve) => setImmediate(resolve));

  const state = runner.stateFor(space, roles, { reachable: true });
  assert.equal(state.status, "error");
  assert.equal(state.error, fileError);
  const errorToasts = toasts.filter((t) => t.level === "error");
  assert.equal(errorToasts.length, 1);
});

// A runner whose preview announced the role models message. `lines` and `stderr` are the answer of the
// helper to Start, `end` its last line, `file` is its result file (or a promise of it). `beforeReply` runs
// while the helper runs.
async function startWithNotice({ lines = [], stderr = "", file = null, end = { ok: true, done: 0 }, beforeReply = null }) {
  const space = { id: "sp-notice", machine: null };
  const roles = setRoleModel({}, "worker", "claude/opus");
  const toasts = [];
  const json = (values) => values.map((value) => `${JSON.stringify({ version: 1, ...value })}\n`).join("");
  const runner = new RoleSetRunner({
    readTextFile: async () => JSON.stringify(await file),
    exec: async (_command, args) => {
      if (args.includes("--dry-run")) return { code: 0, stdout: json([{ ok: true, space: space.id, preview: "p", role_models: true }]), stderr: "" };
      await beforeReply?.();
      return { code: 0, stdout: json([...lines, end]), stderr };
    },
    onToast: (n) => toasts.push(n),
    sleep: async () => {},
  });
  const press = async () => {
    toasts.length = 0;
    assert.equal((await runner.start({ space, roles })).ok, end.ok);
    await new Promise((resolve) => setImmediate(resolve));
    return { toasts: toasts.filter((t) => t.level !== "success"), state: runner.stateFor(space, roles) };
  };
  await runner.requestDryRun({ space, roles }, { force: true });
  return { press, runner, space, toasts };
}

const PENDING_NOTICE = {
  action: "role_models", terminal: "t1", ok: true, pending: true,
  result: "/home/u/.local/state/herdr-skill/role-set/notice-send-20261225T120000Z-42.json",
};

// One warning with a word of doubt and the word "coordinator". It catches the flat denials "not sent", "not delivered"
// and "did not arrive" (also "never" and "been"), unless "?" follows. It reads the helper's reason too, and knows no other wording.
function assertUncertain(toasts, what) {
  assert.deepEqual(toasts.map((t) => t.level), ["warning"], what);
  const text = `${toasts[0].title} ${toasts[0].body}`;
  assert.match(text, /unknown|uncertain|not (?:sure|known|confirmed)|no turn was seen|\b(?:can|may|might) /i, what);
  assert.match(text, /coordinator/i, what);
  assert.doesNotMatch(text, /\b(?:(?:not|never) (?:been )?(?:sent|delivered)|did not arrive)\b(?!(?: to the coordinator)?\?)/i, what);
}

const skippedNotice = (outcome) => ({ action: "role_models", terminal: "t1", ok: true, skipped: "already_sent", outcome });

test("a role models message that was not delivered reaches the owner as a failure; an unknown one as a warning only", async () => {
  const lost = await (await startWithNotice({
    lines: [PENDING_NOTICE],
    file: { version: 1, terminal: "t1", ok: false, outcome: "not_delivered", error: "terminal t1 is blocked" },
  })).press();
  assert.deepEqual(lost.toasts.map((t) => t.level), ["error"]);
  assert.match(lost.toasts[0].body, /terminal t1 is blocked/);
  assert.equal(lost.state.status, "error");
  assert.match(lost.state.error, /terminal t1 is blocked/);

  for (const [outcome, error] of [
    ["unknown", "the line was typed, but no turn was seen; look at the terminal"],
    ["error", "hc send t1 timed out; delivery outcome is unknown"], // the kit portable/20261224-ae2185e
  ]) {
    const unknown = await (await startWithNotice({
      lines: [PENDING_NOTICE],
      file: { version: 1, terminal: "t1", ok: false, outcome, error },
    })).press();
    assertUncertain(unknown.toasts, outcome);
    assert.equal(unknown.state.status, "ok", outcome);
  }
});

test("a role models message that is lost after another press or a coordinator run still reaches the owner", async () => {
  // The helper sends equal choices one time: the later runs print no line for the message, or a skipped one.
  const events = {
    "second press": async ({ press }) => assert.deepEqual((await press()).toasts, []),
    "second press with a skipped line": async ({ press }, _end, lines) => {
      lines.push(skippedNotice("unknown"));
      assert.deepEqual((await press()).toasts, []);
    },
    "failed press": async ({ press }, end) => {
      Object.assign(end, { ok: false, error: "hc ls failed" });
      await press();
    },
    "coordinator run that is not confirmed": ({ runner, space }) => runner.setCoordinator({ space, tabId: "tab-1" }),
  };
  for (const [name, event] of Object.entries(events)) {
    const file = deferred();
    const lines = [PENDING_NOTICE];
    const end = { ok: true, done: 0 };
    const started = await startWithNotice({ lines, end, file: file.promise });
    await started.press();
    lines.length = 0;
    await event(started, end, lines);
    started.toasts.length = 0;
    file.resolve({ version: 1, terminal: "t1", ok: false, outcome: "not_delivered", error: "terminal t1 is blocked" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(started.toasts.map((t) => t.level), ["error"], name);
    assert.match(started.toasts[0].body, /terminal t1 is blocked/, name);
  }
});

test("a failure that arrives during a second Start stays in the row, unless that Start proves a newer send", async () => {
  // The helper reads its record before the first send fails, so "unknown" can be that send.
  for (const [outcome, status] of [["unknown", "error"], ["ok", "ok"]]) {
    const file = deferred();
    const lines = [PENDING_NOTICE];
    let during = null;
    const { press } = await startWithNotice({ lines, file: file.promise, beforeReply: () => during?.() });
    await press();
    lines[0] = skippedNotice(outcome);
    during = async () => {
      file.resolve({ version: 1, terminal: "t1", ok: false, outcome: "not_delivered", error: "terminal t1 is blocked" });
      await new Promise((resolve) => setImmediate(resolve));
    };
    const { toasts, state } = await press();
    assert.deepEqual(toasts.map((t) => t.level), ["error"], outcome);
    assert.equal(state.status, status, outcome);
  }
});

test("Start warns when the helper sent no role models message, on stderr or with no line at all", async () => {
  const skipped = await (await startWithNotice({
    stderr: "skip t2: terminal is not empty\nskip t1: role models notice not sent: runs a turn (status working)\n",
  })).press();
  assert.deepEqual(skipped.toasts.map((t) => t.level), ["warning"]);
  assert.match(skipped.toasts[0].body, /runs a turn/);

  // The kit portable/20261224-ae2185e says "not sent" also when it cannot know.
  const unknown = await (await startWithNotice({
    stderr: "skip t1: role models notice not sent: hc send t1 timed out; delivery outcome is unknown\n",
  })).press();
  assertUncertain(unknown.toasts);

  const silent = await (await startWithNotice({})).press();
  assert.deepEqual(silent.toasts.map((t) => t.level), ["warning"]);

  // An equal message went out before and no watch follows it: only an outcome that is not sure warns.
  for (const [outcome, levels] of [["unknown", ["warning"]], ["error", ["warning"]], ["ok", []]]) {
    const earlier = await (await startWithNotice({ lines: [skippedNotice(outcome)] })).press();
    assert.deepEqual(earlier.toasts.map((t) => t.level), levels, outcome);
  }

  // The message went out: no warning. The preview stays, so a second press has nothing to send and is no lost message.
  const reply = { lines: [{ action: "role_models", terminal: "t1", ok: true }] };
  const { press } = await startWithNotice(reply);
  assert.deepEqual((await press()).toasts, []);
  reply.lines.length = 0;
  assert.deepEqual((await press()).toasts, []);
});

test("pending handoff with no readable result file within the limit emits a warning toast and keeps no error state", async () => {
  const space = { id: "sp-timeout", machine: null };
  const roles = setRoleModel({}, "coordinator", "claude/opus");
  const resultPath = "/home/u/.local/state/herdr-skill/role-set/handoff-send-missing.json";
  const toasts = [];

  const runner = new RoleSetRunner({
    readTextFile: async () => null,
    exec: async () => {
      return {
        code: 0,
        stdout: `${JSON.stringify({
          version: 1,
          action: "handoff",
          terminal: "t1",
          ok: true,
          pending: true,
          result: resultPath,
        })}\n${JSON.stringify({ version: 1, ok: true, done: 1 })}\n`,
        stderr: "",
      };
    },
    onToast: (n) => toasts.push(n),
    sleep: async () => {},
  });

  const outcome = await runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(outcome.ok, true);
  await new Promise((resolve) => setImmediate(resolve));

  const state = runner.stateFor(space, roles, { reachable: true });
  assert.equal(state.status, "ok");
  assert.equal(state.error, null);
  assert.equal(toasts.filter((t) => t.level === "warning").length, 1);
  assert.equal(toasts.filter((t) => t.level === "error").length, 0);
});

// The result path comes from the helper's output: only the helper's own result folder is read.
test("a send result path that is relative, has a .. part or lies outside the helper's state folder is never read, and Start warns once", async () => {
  const good = "/home/u/.local/state/herdr-skill/role-set/handoff-send-20261125T120000Z-42.json";
  const goodNotice = "/home/u/.local/state/herdr-skill/role-set/notice-send-20261125T120000Z-42.json";
  const bad = [
    "herdr-skill/role-set/handoff-send-1.json",
    "/home/u/.local/state/herdr-skill/role-set/../../../../etc/passwd",
    "/home/u/../../etc/herdr-skill/role-set/handoff-send-1.json",
    "/etc/passwd",
    "/tmp/notice-send-20261125T120000Z-42.json",
    // The helper with HERDR_SKILL_STATE_DIR=/srv/herdr-state.
    "/srv/herdr-state/role-set/handoff-send-20261125T120000Z-42.json",
  ];
  const pendingLine = (result, action = "handoff") => `${JSON.stringify({ version: 1, action, terminal: "t1", ok: true, pending: true, result })}\n`;
  assert.equal(parsePendingHandoffResult(pendingLine(good)), good);
  assert.equal(parsePendingHandoffResult(pendingLine(goodNotice, "role_models")), goodNotice);
  for (const path of bad) assert.equal(parsePendingHandoffResult(pendingLine(path, "role_models")), null, path);

  const space = { id: "sp-path", machine: null };
  const roles = setRoleModel({}, "coordinator", "claude/opus");
  const reads = [];
  const execs = [];
  for (const path of bad) {
    const toasts = [];
    const runner = new RoleSetRunner({
      readTextFile: async (p) => { reads.push(p); return null; },
      exec: async (command, args) => {
        execs.push([command, ...args]);
        return { code: 0, stdout: `${pendingLine(path, "role_models")}${JSON.stringify({ version: 1, ok: true, done: 1 })}\n`, stderr: "" };
      },
      sleep: async () => {},
      onToast: (t) => toasts.push(t),
    });
    const outcome = await runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
    assert.equal(outcome.ok, true);
    await new Promise((resolve) => setImmediate(resolve));
    // The send is not confirmed: one warning, and the row is not in an error state.
    assert.equal(toasts.filter((t) => t.level === "warning").length, 1, path);
    assert.equal(runner.stateFor(space, roles, { reachable: true }).status, "ok", path);
  }
  assert.deepEqual(reads, []);
  assert.deepEqual(execs.filter(([command]) => command !== DEFAULT_HELPER), []);
});

test("a newer Start of the same space stops the old handoff watch from writing state or toasts", async () => {
  const space = { id: "sp-stale", machine: null };
  const roles = setRoleModel({}, "coordinator", "claude/opus");
  const oldPath = "/home/u/.local/state/herdr-skill/role-set/handoff-send-old.json";
  const toasts = [];
  const oldReadGate = deferred();
  const oldReadStarted = deferred();
  let startCount = 0;

  const runner = new RoleSetRunner({
    readTextFile: async (path) => {
      if (path !== oldPath) return null;
      oldReadStarted.resolve();
      return await oldReadGate.promise;
    },
    exec: async () => {
      startCount += 1;
      if (startCount === 1) {
        return {
          code: 0,
          stdout: `${JSON.stringify({
            version: 1,
            action: "handoff",
            terminal: "t1",
            ok: true,
            pending: true,
            result: oldPath,
          })}\n${JSON.stringify({ version: 1, ok: true, done: 1 })}\n`,
          stderr: "",
        };
      }
      return startReply(1);
    },
    onToast: (n) => toasts.push(n),
    sleep: async () => {},
  });

  const first = await runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(first.ok, true);
  await oldReadStarted.promise;
  assert.equal(runner.canStart(space, roles, { reachable: true }), true);

  const second = await runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(second.ok, true);
  const toastsAfterSecond = toasts.length;

  oldReadGate.resolve(`${JSON.stringify({
    version: 1,
    terminal: "t1",
    ok: false,
    outcome: "error",
    error: "stale failure from first start",
  })}\n`);
  await new Promise((resolve) => setImmediate(resolve));

  const state = runner.stateFor(space, roles, { reachable: true });
  assert.equal(state.status, "ok");
  assert.equal(state.error, null);
  assert.equal(toasts.length, toastsAfterSecond);
});

test("a same-key dry run that completes after a late handoff failure keeps the error for the views", async () => {
  const space = { id: "sp-late-dry", machine: null };
  const roles = setRoleModel({}, "coordinator", "claude/opus");
  const resultPath = "/home/u/.local/state/herdr-skill/role-set/handoff-send-late-dry.json";
  const fileError = "handoff delivery failed";
  const fileGate = deferred();
  const dryRunGate = deferred();
  let startCount = 0;

  const runner = new RoleSetRunner({
    readTextFile: async () => await fileGate.promise,
    exec: async (command, args) => {
      if (args.includes("--dry-run")) {
        return await dryRunGate.promise;
      }
      startCount += 1;
      if (startCount === 1) {
        return {
          code: 0,
          stdout: `${JSON.stringify({
            version: 1,
            action: "handoff",
            terminal: "t1",
            ok: true,
            pending: true,
            result: resultPath,
          })}\n${JSON.stringify({ version: 1, ok: true, done: 1 })}\n`,
          stderr: "",
        };
      }
      return startReply(1);
    },
    sleep: async () => {},
  });

  const first = await runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(first.ok, true);

  const dryRun = runner.requestDryRun({ space, roles, helper: DEFAULT_HELPER }, { force: true });
  fileGate.resolve(`${JSON.stringify({
    version: 1,
    terminal: "t1",
    ok: false,
    outcome: "error",
    error: fileError,
  })}\n`);
  await new Promise((resolve) => setImmediate(resolve));

  dryRunGate.resolve(dryRunReply("fresh preview"));
  await dryRun;

  const afterDryRun = runner.stateFor(space, roles, { reachable: true });
  assert.equal(afterDryRun.status, "error");
  assert.equal(afterDryRun.error, fileError);

  const otherRoles = setRoleModel({}, "coordinator", "codex/sol");
  assert.equal(runner.stateFor(space, otherRoles, { reachable: true }).error, null);

  const retry = await runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(retry.ok, true);
  assert.equal(runner.stateFor(space, roles, { reachable: true }).status, "ok");
  assert.equal(runner.stateFor(space, roles, { reachable: true }).error, null);
});

test("parseCoordinatorTokensOutput validates replies, skips invalid entries, and classifies older helpers", () => {
  const ok = parseCoordinatorTokensOutput({
    code: 0,
    stdout: `${JSON.stringify({
      version: 1,
      ok: true,
      spaces: {
        "sp-a": 0,
        "sp-b": 250000,
        "sp-c": null,
        "sp-bad-val": "not-a-number",
        "sp-neg": -1,
        "box-a/sp-spoof": 999,
        "bad space": 100,
      },
    })}\n`,
    stderr: "",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, "ok");
  assert.equal(ok.spaces.get("sp-a"), 0);
  assert.equal(ok.spaces.get("sp-b"), 250000);
  assert.equal(ok.spaces.get("sp-c"), null);
  assert.equal(ok.spaces.has("box-a/sp-spoof"), false);
  assert.equal(ok.spaces.has("bad space"), false);
  assert.equal(ok.spaces.has("sp-bad-val"), false);
  assert.equal(ok.spaces.has("sp-neg"), false);

  const oldExit2 = parseCoordinatorTokensOutput({
    code: 2,
    stdout: `${JSON.stringify({ version: 1, ok: false, error: "unknown argument: --coordinator-tokens" })}\n`,
    stderr: "",
  });
  assert.equal(oldExit2.ok, false);
  assert.equal(oldExit2.status, "unsupported");

  const oldStderr = parseCoordinatorTokensOutput({
    code: 2,
    stdout: "",
    stderr: "usage: herdr-role-set\nherdr-role-set: error: unrecognized arguments: --coordinator-tokens\n",
  });
  assert.equal(oldStderr.ok, false);
  assert.equal(oldStderr.status, "unsupported");

  for (const bad of [
    { code: 0, stdout: "not json\n", stderr: "" },
    { code: 0, stdout: `${JSON.stringify({ version: 2, ok: true, spaces: {} })}\n`, stderr: "" },
    { code: 0, stdout: `${JSON.stringify({ version: 1, ok: false, error: "boom" })}\n`, stderr: "" },
    { code: 0, stdout: `${JSON.stringify({ version: 1, ok: true })}\n`, stderr: "" },
    { code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, spaces: null })}\n`, stderr: "" },
    { code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, spaces: [] })}\n`, stderr: "" },
    { code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, spaces: ["sp-a"] })}\n`, stderr: "" },
    { code: 1, stdout: `${JSON.stringify({ version: 1, ok: false, error: "hc ls failed" })}\n`, stderr: "" },
  ]) {
    const res = parseCoordinatorTokensOutput(bad);
    assert.equal(res.ok, false);
    assert.equal(res.status, "error");
  }
});

test("syncCoordinatorTokens polls every 60s across reachable machines, writes changes once, skips equal counts, and pauses when narrow", async () => {
  const store = new Map();
  let tokenWrites = 0;
  const shared = (k) => store.get(k);
  const setShared = (k, v) => {
    if (k === COORDINATOR_TOKENS_KEY) tokenWrites += 1;
    store.set(k, v);
  };
  let now = 1000;
  let wall = 1700000000000;
  const calls = [];
  const replies = {
    "": { "sp-a": 120000, "sp-b": 265000, "sp-c": null },
    "box-sync": { "sp-r1": 340000 },
  };
  const owner = Symbol("spaces");
  const runner = new RoleSetRunner({
    exec: async (command, args, options) => {
      calls.push({ command, args: [...args], on: options?.on ?? null, timeout: options?.timeout });
      const mKey = options?.on ?? "";
      return {
        code: 0,
        stdout: `${JSON.stringify({ version: 1, ok: true, spaces: replies[mKey] })}\n`,
        stderr: "",
      };
    },
    shared,
    setShared,
    now: () => now,
    wallNow: () => wall,
  });

  // Compact rail (enabled: false) triggers nothing.
  runner.syncCoordinatorTokens({ enabled: false, machines: [null, "box-sync"], helper: DEFAULT_HELPER, owner });
  assert.equal(calls.length, 0);

  // Full rows (enabled: true) polls local and remote machines sequentially.
  await runner.syncCoordinatorTokens({ enabled: true, machines: [null, "box-sync"], helper: DEFAULT_HELPER, owner });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ["--coordinator-tokens"]);
  assert.equal(calls[0].on, null);
  assert.equal(calls[0].timeout, COORDINATOR_TOKENS_TIMEOUT_MS);
  assert.equal(calls[1].on, "box-sync");
  assert.equal(runner.coordinatorTokensFor("sp-a"), 120000);
  assert.equal(runner.coordinatorTokensFor("sp-b"), 265000);
  assert.equal(runner.coordinatorTokensFor("sp-c"), null);
  assert.equal(runner.coordinatorTokensFor("box-sync/sp-r1"), 340000);
  assert.equal(tokenWrites, 2);

  // Inside the 60s window, syncCoordinatorTokens does not run again.
  now += COORDINATOR_TOKENS_INTERVAL_MS - 1;
  runner.syncCoordinatorTokens({ enabled: true, machines: [null, "box-sync"], helper: DEFAULT_HELPER, owner });
  assert.equal(calls.length, 2);

  // At 60s with identical counts, helper runs again but shared storage is NOT written again.
  now += 1;
  wall += 60000;
  await runner.syncCoordinatorTokens({ enabled: true, machines: [null, "box-sync"], helper: DEFAULT_HELPER, owner });
  assert.equal(calls.length, 4);
  assert.equal(tokenWrites, 2);

  // At 120s: sp-a drops to null (explicit null removes it), sp-b is omitted from the partial local reply
  // (omission MUST keep its saved count), and invalid value on box-sync/sp-r1 leaves its count unchanged.
  now += COORDINATOR_TOKENS_INTERVAL_MS;
  replies[""] = { "sp-a": null };
  replies["box-sync"] = { "sp-r1": "bad" };
  await runner.syncCoordinatorTokens({ enabled: true, machines: [null, "box-sync"], helper: DEFAULT_HELPER, owner });
  assert.equal(runner.coordinatorTokensFor("sp-a"), null);
  assert.equal(runner.coordinatorTokensFor("sp-b"), 265000);
  assert.equal(runner.coordinatorTokensFor("box-sync/sp-r1"), 340000);
  assert.equal(tokenWrites, 3);

  // At 180s: an empty successful spaces map keeps all saved counts and performs no shared write.
  now += COORDINATOR_TOKENS_INTERVAL_MS;
  replies[""] = {};
  replies["box-sync"] = {};
  await runner.syncCoordinatorTokens({ enabled: true, machines: [null, "box-sync"], helper: DEFAULT_HELPER, owner });
  assert.equal(runner.coordinatorTokensFor("sp-a"), null);
  assert.equal(runner.coordinatorTokensFor("sp-b"), 265000);
  assert.equal(runner.coordinatorTokensFor("box-sync/sp-r1"), 340000);
  assert.equal(tokenWrites, 3);

  // Narrowing again stops future 60s polls.
  now += COORDINATOR_TOKENS_INTERVAL_MS;
  runner.syncCoordinatorTokens({ enabled: false, machines: [null, "box-sync"], helper: DEFAULT_HELPER, owner });
  assert.equal(calls.length, 8);
});

test("an older helper without --coordinator-tokens or a failed refresh changes nothing and shows no error", async () => {
  const store = new Map([[COORDINATOR_TOKENS_KEY, { "sp-a": { tokens: 128000, at: 1 } }]]);
  let tokenWrites = 0;
  const toasts = [];
  const space = { id: "sp-a", machine: null };
  let mode = "old-exit2";

  const runner = new RoleSetRunner({
    exec: async (_command, args) => {
      if (args[0] === "--coordinator-tokens") {
        if (mode === "old-exit2") {
          return { code: 2, stdout: `${JSON.stringify({ version: 1, ok: false, error: "unknown argument: --coordinator-tokens" })}\n`, stderr: "" };
        }
        if (mode === "old-stderr") {
          return { code: 2, stdout: "", stderr: "unrecognized arguments: --coordinator-tokens\n" };
        }
        throw new Error("cannot run herdr-role-set: No such file or directory (os error 2)");
      }
      return dryRunReply("sp-a", "Start: ready");
    },
    onToast: (t) => toasts.push(t),
    shared: (k) => store.get(k),
    setShared: (k, v) => {
      if (k === COORDINATOR_TOKENS_KEY) tokenWrites += 1;
      store.set(k, v);
    },
  });

  await runner.requestDryRun({ space, roles: {}, helper: DEFAULT_HELPER }, { force: true });
  assert.equal(runner.coordinatorTokensFor("sp-a"), 214000);
  const writesBefore = tokenWrites;

  for (const nextMode of ["old-exit2", "old-stderr", "spawn-error"]) {
    mode = nextMode;
    await runner.requestCoordinatorTokens({ machines: [null], helper: DEFAULT_HELPER });
    assert.equal(runner.coordinatorTokensFor("sp-a"), 214000);
    assert.equal(tokenWrites, writesBefore);
    assert.equal(runner.stateFor(space, {}, { reachable: true }).status, "ok");
    assert.equal(runner.stateFor(space, {}, { reachable: true }).error, null);
    assert.deepEqual(toasts, []);
  }
});

test("--coordinator-tokens shares the single-flight lock with Start, dry-run, and --coordinator, uses fallback PATH, and respects late takeover", async () => {
  const store = new Map();
  let now = 1000;
  const shared = (k) => store.get(k);
  const setShared = (k, v) => store.set(k, v);
  const space = { id: "sp-a", machine: null };
  const roles = setRoleModel({}, "worker", "claude/opus");

  const startGate = deferred();
  const tokenGate = deferred();
  let active = 0;
  let maxConcurrent = 0;
  const order = [];
  let failMissingOnce = true;

  const runner = new RoleSetRunner({
    exec: async (command, args) => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      try {
        if (args[0] === "--coordinator-tokens") {
          if (failMissingOnce && command === DEFAULT_HELPER) {
            failMissingOnce = false;
            throw new Error(`cannot run ${DEFAULT_HELPER}: No such file or directory (os error 2)`);
          }
          order.push(`tokens:${command}`);
          return await tokenGate.promise;
        }
        if (args.includes("--dry-run")) {
          order.push("dry-run");
          return dryRunReply("sp-a", "Start: launch 1");
        }
        order.push("start");
        return await startGate.promise;
      } finally {
        active -= 1;
      }
    },
    shared,
    setShared,
    now: () => now,
  });

  // Start runs first; a token refresh requested during Start waits until Start finishes.
  const startPromise = runner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true });
  runner.syncCoordinatorTokens({ enabled: true, machines: [null], helper: DEFAULT_HELPER });
  assert.deepEqual(order, ["start"]);
  startGate.resolve(startReply(1));
  // _settleExclusiveRun drains queued tasks before startPromise resolves; let the token refresh enter exec via fallback.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["start", `tokens:${FALLBACK_HELPER}`]);

  // While --coordinator-tokens holds the shared lock: canStart is false and setCoordinator refuses with busy.
  assert.equal(runner.canStart(space, roles, { reachable: true }), false);
  const other = new RoleSetRunner({ exec: async () => { throw new Error("must not run while locked"); }, shared, setShared, now: () => now });
  const busyOutcome = await other.setCoordinator({ space: { id: "sp-a", machine: null, tabs: [{ id: "tb-1" }] }, tabId: "tb-1", helper: DEFAULT_HELPER, reachable: true });
  assert.equal(busyOutcome.status, "busy");
  // External copy does not flash "a run is still in progress" during a token refresh.
  assert.notEqual(other.stateFor(space, roles, { reachable: true }).preview, RUN_IN_PROGRESS_MESSAGE);

  // A dry run requested during --coordinator-tokens queues and runs right after.
  runner.requestDryRun({ space, roles, helper: DEFAULT_HELPER }, { force: true });
  tokenGate.resolve({ code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, spaces: { "sp-a": 150000 } })}\n`, stderr: "" });
  await startPromise;
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(order, ["start", `tokens:${FALLBACK_HELPER}`, "dry-run"]);
  // Dry run (which ran after tokens) wrote 214000, proving both writers cooperate cleanly.
  assert.equal(runner.coordinatorTokensFor("sp-a"), 214000);

  // Late settlement after lease takeover must not overwrite stored counts.
  const hangGate = deferred();
  const a = new RoleSetRunner({ exec: async () => await hangGate.promise, shared, setShared, now: () => now });
  const b = new RoleSetRunner({
    exec: async () => ({ code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, spaces: { "sp-a": 320000 } })}\n`, stderr: "" }),
    shared,
    setShared,
    now: () => now,
  });
  const late = a.requestCoordinatorTokens({ machines: [null], helper: DEFAULT_HELPER });
  now += COORDINATOR_TOKENS_TIMEOUT_MS + LOCAL_LOCK_GRACE_MS + 1000;
  await b.requestCoordinatorTokens({ machines: [null], helper: DEFAULT_HELPER });
  assert.equal(b.coordinatorTokensFor("sp-a"), 320000);
  hangGate.resolve({ code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, spaces: { "sp-a": null } })}\n`, stderr: "" });
  await late;
  assert.equal(b.coordinatorTokensFor("sp-a"), 320000);
});

test("coordinator token polling requires ready layout before dispatch, before queued work, and before applying a late reply", async () => {
  // Pure readiness checks cover both local and connected-but-loading remote machines.
  const knownConnected = [{ name: "box-a", state: "connected" }, { name: "box-b", state: "asleep" }];
  assert.equal(isMachineReadyForTokens(null, [{ name: null, layout: "loading" }], knownConnected), false);
  assert.equal(isMachineReadyForTokens(null, [], knownConnected), false);
  assert.equal(isMachineReadyForTokens(null, [{ name: null, layout: "ready" }], knownConnected), true);
  assert.equal(isMachineReadyForTokens("box-a", [{ name: "box-a", layout: "loading" }], knownConnected), false);
  assert.equal(isMachineReadyForTokens("box-a", [{ name: "box-a", layout: "unavailable" }], knownConnected), false);
  assert.equal(isMachineReadyForTokens("box-a", [{ name: "box-a", layout: "ready" }], knownConnected), true);
  assert.equal(isMachineReadyForTokens("box-b", [{ name: "box-b", layout: "ready" }], knownConnected), false);

  const store = new Map([[COORDINATOR_TOKENS_KEY, {
    "sp-local": { tokens: 120000, at: 1 },
    "box-a/sp-remote": { tokens: 260000, at: 1 },
  }]]);
  let liveMachines = [
    { name: null, layout: "loading" },
    { name: "box-a", layout: "loading" },
  ];
  const isReady = (m) => isMachineReadyForTokens(m, liveMachines, knownConnected);
  const calls = [];
  let inFlightGate = null;
  let tokenWrites = 0;

  const runner = new RoleSetRunner({
    exec: async (_command, _args, options) => {
      calls.push(options?.on ?? null);
      if (inFlightGate) return await inFlightGate.promise;
      return { code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, spaces: { "sp-remote": null } })}\n`, stderr: "" };
    },
    shared: (k) => store.get(k),
    setShared: (k, v) => {
      if (k === COORDINATOR_TOKENS_KEY) tokenWrites += 1;
      store.set(k, v);
    },
  });

  // Loading local and connected-but-loading remote machines are skipped before dispatch.
  runner.syncCoordinatorTokens({ enabled: true, machines: [null, "box-a"], helper: DEFAULT_HELPER, isReady });
  assert.deepEqual(calls, []);
  assert.equal(runner.coordinatorTokensFor("sp-local"), 120000);
  assert.equal(runner.coordinatorTokensFor("box-a/sp-remote"), 260000);

  // Transition both to ready; start a deferred poll for [null, "box-a"] so null is in-flight and box-a is queued.
  liveMachines = [
    { name: null, layout: "ready" },
    { name: "box-a", layout: "ready" },
  ];
  inFlightGate = deferred();
  const poll = runner.syncCoordinatorTokens({ enabled: true, machines: [null, "box-a"], helper: DEFAULT_HELPER, isReady });
  assert.deepEqual(calls, [null]);

  // While null is in-flight, both machines transition back to loading.
  liveMachines = [
    { name: null, layout: "loading" },
    { name: "box-a", layout: "loading" },
  ];
  inFlightGate.resolve({
    code: 0,
    stdout: `${JSON.stringify({ version: 1, ok: true, spaces: { "sp-local": null } })}\n`,
    stderr: "",
  });
  await poll;

  // The late reply for null must NOT clear sp-local, and the queued box-a poll must NOT be dispatched.
  assert.deepEqual(calls, [null]);
  assert.equal(runner.coordinatorTokensFor("sp-local"), 120000);
  assert.equal(runner.coordinatorTokensFor("box-a/sp-remote"), 260000);
  assert.equal(tokenWrites, 0);
});

// One press of Start: what it wrote to the clipboard. `preview` and `answer` are the
// `handoff_command` fields of the two answers; undefined leaves the field out. `during` runs
// while the helper works on the Start.
async function pressStart({ preview, answer, answeredSpace, during }) {
  const store = new Map();
  const space = { id: "sp-copy", machine: null };
  const calls = [];
  const copied = [];
  const runner = new RoleSetRunner({
    exec: async (_command, args) => {
      calls.push(args);
      const dry = args.includes("--dry-run");
      if (!dry) during?.(store);
      const reply = dry
        ? { version: 1, ok: true, space: answeredSpace, preview: "Start: nothing to launch", handoff: false, launch: [], skip: [], handoff_command: preview }
        : { version: 1, ok: true, done: 0, handoff_command: answer };
      return { code: 0, stdout: `${JSON.stringify(reply)}\n`, stderr: "" };
    },
    shared: (k) => store.get(k),
    setShared: (k, v) => store.set(k, v),
  });
  await runner.syncPanel({ open: true, space, roles: {}, helper: DEFAULT_HELPER, reachable: true });
  const ready = runner.stateFor(space, {}).ready;
  const outcome = await runner.start({ space, roles: {}, copy: (text) => copied.push(text) });
  return { copied, ready, starts: calls.filter((args) => !args.includes("--dry-run")).length, outcome };
}

test("a press of Start copies the valid handoff command plus one space, also with nothing to launch", async () => {
  const claude = "/tenantext:handoff_coordinator claude claude-fable-5-2 medium roles=worker:claude:claude-opus-5-6:xhigh";
  const pi = "/handoff_coordinator pi sol medium";
  const cases = [
    { preview: claude, answer: claude, last: claude },
    { preview: pi, last: pi },
    { preview: null, answer: pi, last: pi },
    { preview: claude, answer: pi, last: pi }, // the Start answer wins
  ];
  for (const { preview, answer, last } of cases) {
    const run = await pressStart({ preview, answer });
    assert.equal(run.copied.at(-1), `${last} `);
    for (const text of run.copied) assert.ok([`${preview} `, `${answer} `].includes(text), text);
    assert.equal(run.ready, Boolean(preview));
  }
});

test("a Start that lost the run or whose coordinator changed writes no command of its answer", async () => {
  const pi = "/handoff_coordinator pi sol medium";
  const changes = [
    (store) => store.set(ACTIVE_RUN_KEY, { ...store.get(ACTIVE_RUN_KEY), token: "other" }),
    (store) => store.set("role-set.preview-epoch", [["sp-copy", 1]]),
  ];
  for (const during of changes) {
    assert.deepEqual((await pressStart({ preview: null, answer: pi, during })).copied, []);
  }
});

test("a refused handoff command or an older helper without the field copies nothing and Start runs as before", async () => {
  const good = "/handoff_coordinator pi sol";
  const refused = [
    null, 7, ["/handoff_coordinator pi"], "", "/handoff_coordinator ", "/handoff_coordinator",
    "/handoff_coordinator_x pi", "/spawn_agent pi", ` ${good}`, `${good} `, `${good}\n`, `${good}\nrm`, `${good}\r`,
    `${good}\u2028x`, `${good}\tx`, `${good}\u001b[31m`, `${good}\u0085x`,
    `/handoff_coordinator pi ${"x".repeat(1000)}`, `${good} medium Use agy instead`,
  ];
  for (const value of refused) {
    const run = await pressStart({ preview: value, answer: value });
    assert.deepEqual(run.copied, [], JSON.stringify(value));
    assert.equal(run.ready, false);
  }
  // A dry run that names another space.
  assert.deepEqual((await pressStart({ preview: good, answeredSpace: "other" })).copied, []);
  const older = await pressStart({});
  assert.deepEqual(older.copied, []);
  assert.equal(older.ready, false);
  assert.equal(older.starts, 1);
  assert.deepEqual(older.outcome, { ok: true, done: 0 });
});

const EXAMPLE_ROLE_MODELS_TEXT = "[Herdr app Role models] The owner chose these role models in the window \"Role models\": researcher (also scout): --harness claude --model claude-sonnet-5-6 --thinking high; worker: --harness claude --model claude-opus-5-6 --thinking medium; reviewer: --harness pi --model openai-codex/gpt-6.2-astra --thinking low. Start each pane of these roles with these inputs. They come before the local models file and before your memory of earlier defaults. A later word of the owner for one task or one role comes before them. A role that this line does not name uses the request or the local models file. No reply is needed; continue your work.";

test("roleModelsTextOf accepts valid lines up to 2000 chars and refuses bad prefixes, separators, control or invisible chars, or trailing space", () => {
  assert.equal(roleModelsTextOf({ role_models_text: EXAMPLE_ROLE_MODELS_TEXT }), EXAMPLE_ROLE_MODELS_TEXT);
  const atLimit = `[Herdr app Role models] ${"a".repeat(2000 - "[Herdr app Role models] ".length)}`;
  assert.equal(atLimit.length, 2000);
  assert.equal(roleModelsTextOf({ role_models_text: atLimit }), atLimit);
  const overLimit = `${atLimit}a`;
  assert.equal(overLimit.length, 2001);
  const refused = [
    null,
    [EXAMPLE_ROLE_MODELS_TEXT],
    "[Herdr app Start] researcher: --harness claude",
    "[Herdr app Role models] ",
    `${EXAMPLE_ROLE_MODELS_TEXT} `,
    `${EXAMPLE_ROLE_MODELS_TEXT}\nsecond line`,
    `${EXAMPLE_ROLE_MODELS_TEXT}\rsecond line`,
    `${EXAMPLE_ROLE_MODELS_TEXT}\u2028second line`,
    `${EXAMPLE_ROLE_MODELS_TEXT}\u2029second line`,
    `${EXAMPLE_ROLE_MODELS_TEXT}\u0085second line`,
    `${EXAMPLE_ROLE_MODELS_TEXT}\u001b[31m`,
    "[Herdr app Role models] \u034f",
    overLimit,
  ];
  for (const value of refused) {
    assert.equal(roleModelsTextOf({ role_models_text: value }), null, JSON.stringify(value));
  }
});

test("Copy All and Copy Subagents write dry-run text with no helper run, stay off during Start, and write nothing without a value", async () => {
  const handoffCommand = "/tenantext:handoff_coordinator claude claude-fable-5-2 medium roles=researcher:claude:claude-sonnet-5-6:high,worker:claude:claude-opus-5-6:medium,reviewer:pi:openai-codex/gpt-6.2-astra:low";
  const startAnswerCommand = "/tenantext:handoff_coordinator claude claude-opus-5-6 high";
  const space = { id: "sp-copy-buttons", machine: null };
  const roles = {
    coordinator: { model: "claude/fable", thinking: "medium" },
    researcher: { model: "claude/sonnet", thinking: "high" },
    worker: { model: "claude/opus", thinking: "medium" },
    reviewer: { model: "codex/astra", thinking: "low" },
  };
  const runPreview = async (reply, { sync = true } = {}) => {
    const store = new Map();
    const calls = [];
    const runner = new RoleSetRunner({
      exec: async (_command, args) => {
        calls.push(args);
        return { code: 0, stdout: `${JSON.stringify(reply)}\n`, stderr: "" };
      },
      shared: (k) => store.get(k),
      setShared: (k, v) => store.set(k, v),
    });
    if (sync) {
      await runner.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
    }
    return { runner, calls };
  };

  // Valid preview: both buttons copy their expected text and run no helper call.
  const okRun = await runPreview({
    version: 1,
    ok: true,
    space: space.id,
    preview: "Start: nothing to launch",
    handoff: false,
    handoff_command: handoffCommand,
    role_models: true,
    role_models_text: EXAMPLE_ROLE_MODELS_TEXT,
    launch: [],
    skip: [],
  });
  const callsBefore = okRun.calls.slice();
  const copied = [];
  okRun.runner.copyAll({ space, roles, reachable: true, copy: (text) => copied.push(text) });
  assert.deepEqual(copied, [`${handoffCommand} `]);
  const afterAll = okRun.runner.stateFor(space, roles);
  assert.equal(Boolean(afterAll.handoffCopied) && !afterAll.roleModelsCopied && Boolean(afterAll.copiedFromButton), true);

  okRun.runner.copySubagents({ space, roles, reachable: true, copy: (text) => copied.push(text) });
  assert.deepEqual(copied, [`${handoffCommand} `, EXAMPLE_ROLE_MODELS_TEXT]);
  const afterSub = okRun.runner.stateFor(space, roles);
  assert.equal(Boolean(afterSub.roleModelsCopied) && !afterSub.handoffCopied && Boolean(afterSub.copiedFromButton), true);
  assert.deepEqual(okRun.calls, callsBefore);

  // Unreachable machine: writes nothing even when a preview exists.
  const unreachableCopied = [];
  okRun.runner.copyAll({ space, roles, reachable: false, copy: (text) => unreachableCopied.push(text) });
  okRun.runner.copySubagents({ space, roles, reachable: false, copy: (text) => unreachableCopied.push(text) });
  assert.deepEqual(unreachableCopied, []);

  // During a running Start both buttons stay off and write nothing; after Start with another command, Copy All still writes the dry-run command.
  let resolveStart = null;
  const startStore = new Map();
  const startRunner = new RoleSetRunner({
    exec: (_command, args) => {
      if (args.includes("--dry-run")) {
        return Promise.resolve({
          code: 0,
          stdout: `${JSON.stringify({
            version: 1,
            ok: true,
            space: space.id,
            preview: "Start: handoff",
            handoff: true,
            handoff_command: handoffCommand,
            role_models: true,
            role_models_text: EXAMPLE_ROLE_MODELS_TEXT,
            launch: [],
            skip: [],
          })}\n`,
          stderr: "",
        });
      }
      return new Promise((resolve) => {
        resolveStart = () => resolve({
          code: 0,
          stdout: `${JSON.stringify({ version: 1, ok: true, done: 1, handoff_command: startAnswerCommand })}\n`,
          stderr: "",
        });
      });
    },
    shared: (k) => startStore.get(k),
    setShared: (k, v) => startStore.set(k, v),
  });
  await startRunner.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
  const startWrites = [];
  const startPromise = startRunner.start({ space, roles, helper: DEFAULT_HELPER, reachable: true, copy: (text) => startWrites.push(text) });
  assert.equal(startRunner.canCopyAll(space, roles), false);
  assert.equal(startRunner.canCopySubagents(space, roles), false);
  const duringStartWrites = [];
  startRunner.copyAll({ space, roles, reachable: true, copy: (text) => duringStartWrites.push(text) });
  startRunner.copySubagents({ space, roles, reachable: true, copy: (text) => duringStartWrites.push(text) });
  assert.deepEqual(duringStartWrites, []);
  resolveStart();
  await startPromise;
  assert.deepEqual(startWrites, [`${handoffCommand} `, `${startAnswerCommand} `]);
  assert.equal(Boolean(startRunner.stateFor(space, roles).copiedFromButton), false);
  const afterStartWrites = [];
  startRunner.copyAll({ space, roles, reachable: true, copy: (text) => afterStartWrites.push(text) });
  assert.deepEqual(afterStartWrites, [`${handoffCommand} `]);

  // Missing or refused values: no preview yet, missing and null fields, refused text, other space.
  const emptyCases = [
    { label: "no preview yet", sync: false, reply: {} },
    { label: "missing and null fields", reply: { version: 1, ok: true, space: space.id, preview: "Start: nothing to launch", handoff: false, role_models_text: null, launch: [], skip: [] } },
    { label: "refused values", reply: { version: 1, ok: true, space: space.id, preview: "Start: nothing to launch", handoff: false, handoff_command: `${handoffCommand}\nextra`, role_models_text: `${EXAMPLE_ROLE_MODELS_TEXT}\nextra`, launch: [], skip: [] } },
    { label: "other space", reply: { version: 1, ok: true, space: "sp-other", preview: "Start: nothing to launch", handoff: false, handoff_command: handoffCommand, role_models_text: EXAMPLE_ROLE_MODELS_TEXT, launch: [], skip: [] } },
  ];
  for (const { label, sync = true, reply } of emptyCases) {
    const run = await runPreview(reply, { sync });
    const before = run.calls.slice();
    const writes = [];
    assert.equal(run.runner.canCopyAll(space, roles), false, label);
    assert.equal(run.runner.canCopySubagents(space, roles), false, label);
    run.runner.copyAll({ space, roles, reachable: true, copy: (text) => writes.push(text) });
    run.runner.copySubagents({ space, roles, reachable: true, copy: (text) => writes.push(text) });
    assert.deepEqual(writes, [], label);
    assert.deepEqual(run.calls, before, label);
  }
});

test("agy/opus and agy/sonnet appear in their roles and offer only Any, low, medium, high", () => {
  for (const roleId of ["coordinator", "worker", "reviewer"]) {
    assert.ok(modelsForRole(roleId).includes("agy/opus"), `${roleId} offers agy/opus`);
  }
  assert.equal(modelsForRole("researcher").includes("agy/opus"), false);

  for (const roleId of ["researcher", "reviewer"]) {
    assert.ok(modelsForRole(roleId).includes("agy/sonnet"), `${roleId} offers agy/sonnet`);
  }
  for (const roleId of ["coordinator", "worker"]) {
    assert.equal(modelsForRole(roleId).includes("agy/sonnet"), false);
  }

  for (const model of ["agy/opus", "agy/sonnet"]) {
    const levels = thinkingLevelsFor(model);
    assert.deepEqual(levels, ["Any", "low", "medium", "high"]);
    assert.equal(levels.includes("xhigh"), false);
    assert.equal(levels.includes("max"), false);
  }

  assert.deepEqual(
    setRoleThinking(setRoleModel({}, "worker", "agy/opus"), "worker", "xhigh"),
    { worker: { model: "agy/opus" } },
  );
  assert.deepEqual(
    setRoleThinking(setRoleModel({}, "researcher", "agy/sonnet"), "researcher", "max"),
    { researcher: { model: "agy/sonnet" } },
  );
});

test("codex/astra (gpt-6.3-astra) offers Any and low to max, never minimal; a saved minimal falls back to Any", () => {
  const levels = thinkingLevelsFor("codex/astra");
  assert.deepEqual(levels, ["Any", "low", "medium", "high", "xhigh", "max"]);
  // The other codex models keep minimal.
  assert.ok(thinkingLevelsFor("codex/sol").includes("minimal"));

  // A pick of minimal for astra is refused: the role keeps its model with no level (Any).
  assert.deepEqual(
    setRoleThinking(setRoleModel({}, "worker", "codex/astra"), "worker", "minimal"),
    { worker: { model: "codex/astra" } },
  );
  // A switch from codex/sol at minimal to codex/astra drops the level.
  assert.deepEqual(
    setRoleModel(setRoleThinking(setRoleModel({}, "worker", "codex/sol"), "worker", "minimal"), "worker", "codex/astra"),
    { worker: { model: "codex/astra" } },
  );
  assert.deepEqual(
    setRoleThinking(setRoleModel({}, "reviewer", "codex/astra"), "reviewer", "low"),
    { reviewer: { model: "codex/astra", thinking: "low" } },
  );

  // A space state saved before this change with codex/astra + minimal reads back as astra at Any.
  const store = new Map();
  store.set(spaceKey("sp-old"), { version: 1, roles: {
    coordinator: { model: "codex/astra", thinking: "minimal" },
    worker: { model: "codex/astra", thinking: "high" },
  } });
  assert.deepEqual(readSpaceRoles((k) => store.get(k), "sp-old"), {
    coordinator: { model: "codex/astra" },
    worker: { model: "codex/astra", thinking: "high" },
  });
});
