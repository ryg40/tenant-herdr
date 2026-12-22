// node --test mods-local/spaces-status/test/role-set-start-refusal.test.js
// The table fields of the dry run (DESIGN.md 3.4, slice S6): `start_refusal` turns Start off with its text and
// Copy stays on; `table_roles` shows in the tile tooltip as a lookup. Both are untrusted helper output.
import test from "node:test";
import assert from "node:assert/strict";
import * as runner from "../../_lib/role-set-runner.js";
import { NO_TABLE, machineModelsWith, modelsAnswer, tableField } from "./table-fixtures.js";
import { findAll, tips, withPanel } from "./panel-stub.js";

const { RoleSetRunner, DEFAULT_HELPER } = runner;

const space = { id: "sp", machine: null };
const ROLE_MODELS_TEXT = "[Herdr app Role models] reviewer: pi openai-codex/gpt-6.3-astra medium";
const INVALID = { version: 1, status: "invalid", error: "/home/o/.config/herdr-skill/model-table.json: row astra: active codex 9 is no account" };

// One dry-run answer of the helper; `extra` adds or replaces fields.
function dryRun(extra = {}) {
  return {
    version: 1,
    ok: true,
    space: "sp",
    preview: "Start: launch reviewer",
    launch: [{ role: "reviewer" }],
    handoff_command: null,
    role_models_text: ROLE_MODELS_TEXT,
    ...extra,
  };
}

// A runner whose helper gives `models` to --models (with no table by default) and `answer` to --dry-run, and records
// each other call.
function runnerWith({ models = modelsAnswer(NO_TABLE), answer }) {
  const starts = [];
  const exec = async (_cmd, args) => {
    if (args.includes("--models")) return { code: 0, stdout: `${JSON.stringify(models)}\n`, stderr: "" };
    if (args.includes("--dry-run")) return { code: 0, stdout: `${JSON.stringify(typeof answer === "function" ? answer() : answer)}\n`, stderr: "" };
    starts.push(args);
    return { code: 0, stdout: `${JSON.stringify({ version: 1, ok: true, done: 1 })}\n`, stderr: "" };
  };
  return { rs: new RoleSetRunner({ exec }), starts };
}

async function preview(rs, roles) {
  await rs.syncModels({ open: true, space, helper: DEFAULT_HELPER, reachable: true });
  await rs.syncPanel({ open: true, space, roles, helper: DEFAULT_HELPER, reachable: true });
  return rs.stateFor(space, roles, { reachable: true });
}

test("a start_refusal of the dry run turns Start off with its text, and Copy stays on", async () => {
  const roles = { reviewer: { model: "table/pi/astra", thinking: "medium" } };
  const text = "the model table is not valid: /x/model-table.json: row astra: bad. Start launches nothing until the owner fixes the table.";
  const { rs, starts } = runnerWith({ models: modelsAnswer(), answer: dryRun({ start_refusal: text, handoff_command: "/tenantext:handoff_coordinator claude claude-opus-5-6" }) });
  const st = await preview(rs, roles);
  assert.equal(st.startRefusal, text);
  assert.equal(rs.canStart(space, roles, { reachable: true }), false);
  assert.equal(rs.start({ space, roles, helper: DEFAULT_HELPER, reachable: true }), null);
  assert.deepEqual(starts, []);
  assert.equal(rs.canCopyAll(space, roles, { reachable: true }), true);
  assert.equal(rs.canCopySubagents(space, roles, { reachable: true }), true);

  // `null` is no refusal; a dry run with no Copy text keeps Start on.
  const open = runnerWith({ models: modelsAnswer(), answer: dryRun({ start_refusal: null, role_models_text: null }) });
  const openState = await preview(open.rs, roles);
  assert.equal(openState.startRefusal, null);
  assert.equal(open.rs.canCopyAll(space, roles, { reachable: true }), false);
  assert.equal(open.rs.canCopySubagents(space, roles, { reachable: true }), false);
  assert.equal(open.rs.canStart(space, roles, { reachable: true }), true);
});

test("while the model table is not valid, Start is off also for an old label, with the table fault, and Copy stays on", async () => {
  // A dry run with no start_refusal field (a helper of another version): the models answer refuses.
  for (const roles of [{ reviewer: { model: "codex/astra", thinking: "medium" } }, { worker: { model: "table/pi/astra" } }]) {
    const { rs, starts } = runnerWith({ models: modelsAnswer(INVALID), answer: dryRun() });
    const st = await preview(rs, roles);
    assert.ok(st.startRefusal.includes(INVALID.error), st.startRefusal);
    assert.equal(rs.canStart(space, roles, { reachable: true }), false);
    assert.equal(rs.start({ space, roles, helper: DEFAULT_HELPER, reachable: true }), null);
    assert.deepEqual(starts, []);
    assert.equal(rs.canCopySubagents(space, roles, { reachable: true }), true);
  }
  // With no dry run yet, the table fault refuses too.
  const idle = runnerWith({ models: modelsAnswer(INVALID), answer: dryRun() });
  await idle.rs.syncModels({ open: true, space, helper: DEFAULT_HELPER, reachable: true });
  assert.equal(idle.rs.canStart(space, { coordinator: { model: "claude/opus" } }, { reachable: true }), false);
});

test("an older null preview does not keep Start on after the table turns not valid, and runs again after a repair", async () => {
  const roles = { reviewer: { model: "codex/astra", thinking: "medium" } };
  const other = { id: "other", machine: null };
  let table = tableField();
  const starts = [];
  const reply = (value) => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: "" });
  const exec = async (_cmd, args) => {
    if (args.includes("--models")) return reply(modelsAnswer(table));
    if (args.includes("--dry-run")) {
      const refusal = table.status === "invalid" ? `the model table is not valid: ${table.error}` : null;
      return reply(dryRun({ space: JSON.parse(args[args.indexOf("--set") + 1]).space, start_refusal: refusal }));
    }
    starts.push(args);
    return reply({ version: 1, ok: true, done: 1 });
  };
  const rs = new RoleSetRunner({ exec });
  const sync = async (target, open) => {
    await rs.syncModels({ open, space: target, helper: DEFAULT_HELPER, reachable: true });
    await rs.syncPanel({ open, space: target, roles, helper: DEFAULT_HELPER, reachable: true });
  };
  await sync(space, true);
  await sync(space, false);
  assert.equal(rs.canStart(space, roles), true);
  // The table breaks, and the models answer of the machine comes through another space: the null stays older.
  table = INVALID;
  await sync(other, true);
  assert.equal(rs.canStart(space, roles), false);
  assert.equal(rs.start({ space, roles, helper: DEFAULT_HELPER, reachable: true }), null);
  assert.deepEqual(starts, []);
  assert.equal(rs.canCopySubagents(space, roles), true);
  await sync(other, false);
  await sync(space, true);
  await sync(space, false);
  // The repair also comes through the other space: the refusal of the broken table goes at the next sync.
  table = tableField();
  await sync(other, true);
  await sync(other, false);
  await sync(space, false);
  assert.equal(rs.stateFor(space, roles).startRefusal, null);
  assert.equal(rs.canStart(space, roles), true);
});

test("a dry-run answer of another space, or with a space that is no string, gives no refusal and no preview to this space", async () => {
  const roles = { reviewer: { model: "codex/astra", thinking: "medium" } };
  for (const other of ["unrelated", 7]) {
    const { rs } = runnerWith({ models: modelsAnswer(), answer: dryRun({ space: other, start_refusal: "other refusal" }) });
    const st = await preview(rs, roles);
    assert.equal(st.startRefusal, null, String(other));
    assert.equal(st.preview, "", String(other));
    // No matching preview gave a known `null`: Start stays off.
    assert.equal(rs.canStart(space, roles, { reachable: true }), false, String(other));
  }
});

test("a matching refusal stays when the next answer is of another space, until a matching preview gives null", async () => {
  const roles = { reviewer: { model: "codex/astra", thinking: "medium" } };
  let answer = dryRun({ start_refusal: "this space refused" });
  const { rs, starts } = runnerWith({ models: modelsAnswer(), answer: () => answer });
  const reopen = async () => {
    await rs.syncPanel({ open: false, space, roles, helper: DEFAULT_HELPER, reachable: true });
    return preview(rs, roles);
  };
  await preview(rs, roles);
  for (const other of ["unrelated", 7, null]) {
    answer = dryRun({ space: other, start_refusal: null, preview: "OTHER PREVIEW", coordinator_tokens: 99000 });
    const st = await reopen();
    assert.equal(rs.canStart(space, roles), false, String(other));
    assert.equal(rs.start({ space, roles, helper: DEFAULT_HELPER, reachable: true }), null);
    assert.equal(st.preview, "", String(other));
    assert.equal(st.coordinatorTokens, null, String(other));
  }
  assert.deepEqual(starts, []);
  answer = dryRun({ start_refusal: null });
  await reopen();
  assert.equal(rs.canStart(space, roles), true);
});

test("an answer with no space is no match for a helper of the table, and stays the preview of a helper from before", async () => {
  const roles = { reviewer: { model: "codex/astra", thinking: "medium" } };
  let answer = dryRun({ start_refusal: "this space refused" });
  const { rs, starts } = runnerWith({ models: modelsAnswer(), answer: () => answer });
  await preview(rs, roles);
  await rs.syncPanel({ open: false, space, roles, helper: DEFAULT_HELPER, reachable: true });
  // `space: undefined` leaves the key out of the JSON line.
  answer = dryRun({ space: undefined, start_refusal: null, preview: "NOT MATCHED", coordinator_tokens: 99000 });
  const st = await preview(rs, roles);
  assert.equal(st.preview, "");
  assert.equal(st.coordinatorTokens, null);
  assert.equal(rs.canStart(space, roles), false);
  assert.equal(rs.start({ space, roles, helper: DEFAULT_HELPER, reachable: true }), null);
  assert.deepEqual(starts, []);
  const old = runnerWith({ answer: dryRun({ space: undefined }) });
  assert.equal((await preview(old.rs, roles)).preview, dryRun().preview);
  assert.equal(old.rs.canStart(space, roles), true);
});

test("a failed models read keeps the last answered table that is not valid, so Start stays off", async () => {
  const roles = { reviewer: { model: "codex/astra", thinking: "medium" } };
  const other = { id: "other", machine: null };
  const reply = (value, code = 0) => ({ code, stdout: `${JSON.stringify(value)}\n`, stderr: "" });
  let listing = reply(modelsAnswer(INVALID));
  const starts = [];
  const exec = async (_cmd, args) => {
    if (args.includes("--models")) return listing;
    // A preview with a known null: only the table refuses.
    if (args.includes("--dry-run")) return reply(dryRun({ space: JSON.parse(args[args.indexOf("--set") + 1]).space, start_refusal: null }));
    starts.push(args);
    return reply({ version: 1, ok: true, done: 1 });
  };
  const rs = new RoleSetRunner({ exec });
  const sync = async (target, open) => {
    await rs.syncModels({ open, space: target, helper: DEFAULT_HELPER, reachable: true });
    await rs.syncPanel({ open, space: target, roles, helper: DEFAULT_HELPER, reachable: true });
  };
  await sync(space, true);
  await sync(space, false);
  assert.equal(rs.canStart(space, roles), false);
  // The next read of the machine fails, through another space: it says nothing about the table.
  listing = reply({ version: 1, ok: false, error: "the helper broke" }, 2);
  await sync(other, true);
  await sync(other, false);
  await sync(space, false);
  assert.ok(rs.stateFor(space, roles).startRefusal?.includes(INVALID.error));
  assert.equal(rs.canStart(space, roles), false);
  assert.equal(rs.start({ space, roles, helper: DEFAULT_HELPER, reachable: true }), null);
  assert.deepEqual(starts, []);
});

test("a lookup is dropped for an old label of another harness and for a Copilot label, not for another row", async () => {
  const roles = {
    coordinator: { model: "claude/opus", thinking: "max" },
    reviewer: { model: "codex/astra", thinking: "xhigh" },
    reviewer2: { model: "copilot/gpt-6.2-sol" },
  };
  const pi = { label: "table/pi/astra", name: "astra", harness: "pi", account: "2", model: "openai-codex-2/gpt-6.3-astra", thinking: "medium", problem: null };
  const tableRoles = {
    coordinator: { ...pi, saved: "claude/opus", thinking: "max" }, // the helper starts claude for claude/opus, never pi
    reviewer2: { ...pi, saved: "copilot/gpt-6.2-sol" }, // a Copilot key follows no row
    // Another level of an old label can follow another row than the one of `table.labels`.
    reviewer: { ...pi, saved: "codex/astra", label: "table/pi/sol", name: "sol", thinking: "xhigh" },
  };
  const { rs } = runnerWith({ models: modelsAnswer(), answer: dryRun({ table_roles: tableRoles }) });
  const st = await preview(rs, roles);
  assert.deepEqual(Object.keys(st.tableRoles), ["reviewer"]);
});

test("a lookup of another level than the payload names is dropped; a role with no level takes the level of the helper", () => {
  const roles = { reviewer: { model: "codex/astra", thinking: "medium" }, worker: { model: "table/pi/astra" } };
  const entry = { label: "table/pi/astra", name: "astra", harness: "pi", account: "2", model: "openai-codex-2/gpt-6.3-astra", thinking: "high", problem: "wrong-level problem" };
  const lookups = (tableRoles) => Object.keys(runner.tableRolesOf({ table_roles: tableRoles }, roles, runner.FIXED_LABEL_HARNESS));
  assert.deepEqual(lookups({ reviewer: { ...entry, saved: "codex/astra" }, worker: { ...entry, saved: "table/pi/astra" } }), ["worker"]);
  assert.deepEqual(lookups({ reviewer: { ...entry, saved: "codex/astra", thinking: "medium" } }), ["reviewer"]);
});

test("a helper with no table fields starts as today", async () => {
  const roles = { reviewer: { model: "codex/astra", thinking: "medium" } };
  const { rs } = runnerWith({ answer: dryRun() });
  const st = await preview(rs, roles);
  assert.equal(st.startRefusal, null);
  assert.equal(st.tableRoles, null);
  assert.equal(rs.canStart(space, roles, { reachable: true }), true);
});

test("a bad start_refusal or table_roles of the helper does not reach the window", async () => {
  const roles = {
    coordinator: { model: "claude/opus", thinking: "max" },
    worker: { model: "table/pi/astra", thinking: "high" },
    reviewer: { model: "codex/astra", thinking: "medium" },
    reviewer2: { model: "table/pi/sol" },
  };
  const good = { label: "table/pi/astra", saved: "codex/astra", name: "astra", harness: "pi", account: "9", model: "openai-codex-2/gpt-6.3-astra", thinking: "medium", problem: "\u001b[31maccount 2:\u001b[0m no quota‮\nrm -rf ~" };
  const tableRoles = {
    reviewer: good,
    coordinator: { ...good, saved: "claude/sonnet", thinking: "max" }, // not the saved label of the role
    worker: { ...good, saved: "table/pi/astra", label: "table/pi/sol", name: "sol", thinking: "high" }, // a lookup of another row than the saved table label
    reviewer2: { ...good, saved: "table/pi/sol", label: "table/pi/sol", name: "sol", model: "x\u0007y" }, // control character
    researcher: { ...good, saved: "codex/astra" }, // a role that the payload does not hold
    reviewer3: "table/pi/astra",
    "__proto__x": good,
  };
  for (const refusal of [42, { text: "no" }, ["no"], "", "\u001b[0m ​\n"]) {
    const { rs } = runnerWith({ models: modelsAnswer(), answer: dryRun({ start_refusal: refusal, table_roles: tableRoles }) });
    const st = await preview(rs, roles);
    // The bad value is no known `null`: Start is off with the window's own text, not the value.
    assert.equal(st.startRefusal, runner.NO_KNOWN_REFUSAL_MESSAGE, JSON.stringify(refusal));
    assert.equal(rs.canStart(space, roles, { reachable: true }), false, JSON.stringify(refusal));
    assert.deepEqual(Object.keys(st.tableRoles), ["reviewer"]);
    assert.equal(st.tableRoles.reviewer.problem, "account 2: no quota");
  }
  for (const bad of [[good], "x", 7]) {
    const { rs } = runnerWith({ answer: dryRun({ table_roles: bad }) });
    assert.equal((await preview(rs, roles)).tableRoles, null);
  }
  const { rs } = runnerWith({ answer: dryRun({ start_refusal: "\u001b[31mtable\u001b[0m‮ not valid\r\nrm -rf ~", table_roles: tableRoles }) });
  const st = await preview(rs, roles);
  assert.equal(st.startRefusal, "table not valid");

  await withPanel("refusal", async (panel) => {
    const out = panel.renderRoleSetPanel({ t: null, space: { id: "sp", name: "sp", machine: null }, roles, openRole: null, favorites: [], machineModels: machineModelsWith(), tableRoles: st.tableRoles, sample: true, shared: () => null, api: { ...runner } });
    const tile = findAll(out, "role-tile-reviewer")[0];
    // The account of the lookup is not the account of the row, so the tooltip shows it only through the lookup.
    for (const value of [good.model, good.account, good.thinking]) assert.ok(tile.tip.includes(value), value);
    for (const text of tips(out)) {
      assert.doesNotMatch(text, /[\p{Cc}\p{Cf}]/u, JSON.stringify(text));
      assert.ok(!text.includes("rm -rf") && !text.includes("x\u0007y"), text);
    }
  });
});
