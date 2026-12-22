// node --test mods-local/spaces-status/test/role-set-table.test.js
// The model table of the helper (`--models` field `table`) in the runner, the role sets and the favorites.
import test from "node:test";
import assert from "node:assert/strict";
import {
  RoleSetRunner,
  DEFAULT_HELPER,
  FIXED_LABELS,
  FIXED_LABEL_HARNESS,
  ROLES,
  parseModelsOutput,
  sanitizeRoles,
  readSpaceRoles,
  writeSpaceRoles,
  spaceKey,
  setRoleModel,
  setRoleThinking,
  toggleReviewer,
  reviewerChoices,
  modelsForRole,
  roleModelList,
  isAllowedModel,
  isModelUnavailable,
  thinkingLevelsFor,
  formatRoleValue,
  formatReviewerValue,
  choiceName,
  choiceTooltip,
  buildSetPayload,
} from "../../_lib/role-set-runner.js";
import { NO_TABLE, machineModelsWith, modelsAnswer, tableField, tableRow } from "./table-fixtures.js";

test("FIXED_LABELS are the old labels of the window, each one time, each with a harness", () => {
  assert.deepEqual(new Set(FIXED_LABELS), new Set(ROLES.flatMap((r) => r.models).filter((m) => m !== "Any")));
  assert.equal(new Set(FIXED_LABELS).size, FIXED_LABELS.length);
  for (const label of FIXED_LABELS) assert.equal(typeof FIXED_LABEL_HARNESS[label], "string", label);
});

test("parseModelsOutput: an answer of today has the same fields as before and the table status unsupported", () => {
  const out = parseModelsOutput({ code: 0, stdout: `${JSON.stringify(modelsAnswer(NO_TABLE))}\n`, stderr: "" });
  const { table, ...rest } = out;
  assert.deepEqual(rest, { ok: true, status: "ok", known: true, models: ["copilot/gpt-6.2-sol"], thinking: ["minimal", "low", "medium", "high", "xhigh", "max"], error: null });
  assert.equal(table.status, "unsupported");
  assert.deepEqual(table.rows, []);
  const older = parseModelsOutput({ code: 2, stdout: "", stderr: "error: unknown option --models\n" });
  assert.equal(older.status, "unsupported");
  assert.equal(older.table.status, "unsupported");
  const crash = parseModelsOutput({ code: 1, stdout: "", stderr: "unexpected crash\n" });
  assert.equal(crash.ok, false);
  assert.equal(crash.table.status, "error");
});

test("parseModelsOutput reads the table beside the Copilot list, and from a failed listing (exit 1)", () => {
  const out = parseModelsOutput({ code: 0, stdout: `${JSON.stringify(modelsAnswer())}\n`, stderr: "" });
  assert.equal(out.ok, true);
  assert.deepEqual(out.models, ["copilot/gpt-6.2-sol"]);
  assert.equal(out.table.status, "ok");
  assert.deepEqual(out.table.rows.map((r) => r.label), ["table/claude/opus5.6", "table/pi/astra", "table/pi/pi-neon", "table/agy/neon", "table/agy/agy-opus5.5"]);
  assert.deepEqual(Object.keys(out.table.labels).sort(), ["agy/neon", "claude/opus", "codex/astra", "codex/terra", "google/neon"]);

  const failed = parseModelsOutput({
    code: 1,
    stdout: `${JSON.stringify({ version: 1, ok: false, error: "copilot listing failed", table: tableField() })}\n`,
    stderr: "",
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, "error");
  assert.equal(failed.error, "copilot listing failed");
  assert.deepEqual(failed.models, []);
  assert.equal(failed.table.status, "ok");
  assert.deepEqual(failed.table.rows.map((r) => r.label), tableField().rows.map((r) => r.label));

  const broken = parseModelsOutput({ code: 0, stdout: `${JSON.stringify(modelsAnswer("table"))}\n`, stderr: "" });
  assert.equal(broken.ok, true);
  assert.deepEqual(broken.models, ["copilot/gpt-6.2-sol"]);
  assert.equal(broken.table.status, "error");
});

test("the runner keeps the table of each machine with its models, and an idle machine has the status idle", async () => {
  const calls = [];
  const exec = async (cmd, args, options) => {
    calls.push({ cmd, args, options });
    return { code: 0, stdout: `${JSON.stringify(modelsAnswer())}\n`, stderr: "" };
  };
  const runner = new RoleSetRunner({ exec });
  assert.equal(runner.modelsForMachine("box-a").table.status, "idle");
  await runner.syncModels({ open: true, space: { id: "box-a/sp-1", machine: "box-a" }, helper: DEFAULT_HELPER, reachable: true });
  assert.ok(calls.some((c) => c.args.includes("--models")));
  const entry = runner.modelsForMachine("box-a");
  assert.equal(entry.status, "ok");
  assert.equal(entry.table.status, "ok");
  assert.deepEqual(entry.table.rows.map((r) => r.label), tableField().rows.map((r) => r.label));
  assert.equal(runner.modelsForMachine(null).table.status, "idle");
});

test("the runner stores an error table when --models cannot run", async () => {
  const runner = new RoleSetRunner({ exec: async () => { throw new Error("hc exec: machine away"); } });
  await runner.syncModels({ open: true, space: { id: "sp-1", machine: null }, helper: "/stub/herdr-role-set", reachable: true });
  const entry = runner.modelsForMachine(null);
  assert.equal(entry.status, "error");
  assert.equal(entry.table.status, "error");
});

// ---------------------------------------------------------------------------
// S2: table labels in role sets; old labels shown through `table.labels`.
// ---------------------------------------------------------------------------

function memoryShared() {
  const store = new Map();
  return {
    store,
    shared: (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
    setShared: (k, v) => store.set(k, JSON.stringify(v)),
  };
}

const TODAY = { status: "ok", known: true, loading: false, models: ["copilot/gpt-6.2-sol"], thinking: ["minimal", "low", "medium", "high", "xhigh", "max"], error: null };
const TODAY_HELPER = { ...TODAY, table: parseModelsOutput({ code: 0, stdout: `${JSON.stringify(modelsAnswer(NO_TABLE))}\n`, stderr: "" }).table };

test("a table label round-trips through a space set, with its level, before --models and with a table", () => {
  const mm = machineModelsWith();
  const { shared, setShared, store } = memoryShared();
  let roles = setRoleModel({}, "reviewer", "table/pi/astra", mm);
  roles = setRoleThinking(roles, "reviewer", "medium", mm);
  roles = setRoleModel(roles, "worker", "table/claude/opus5.6", mm);
  roles = setRoleThinking(roles, "worker", "max", mm);
  assert.deepEqual(roles, { worker: { model: "table/claude/opus5.6", thinking: "max" }, reviewer: { model: "table/pi/astra", thinking: "medium" } });
  writeSpaceRoles(setShared, "sp-1", roles, mm);
  assert.deepEqual(JSON.parse(store.get(spaceKey("sp-1"))), { version: 1, roles });
  assert.deepEqual(readSpaceRoles(shared, "sp-1", null), roles);
  assert.deepEqual(readSpaceRoles(shared, "sp-1", mm), roles);
  assert.deepEqual(buildSetPayload({ id: "sp-1", machine: null }, roles, mm).roles, roles);
});

test("a saved table label is never dropped: no answer yet, a row that is gone, no table, an old helper", () => {
  const saved = { version: 1, roles: { coordinator: { model: "table/pi/gone", thinking: "max" }, worker: { model: "table/agy/neon", thinking: "max" } } };
  const cases = {
    idle: { status: "idle", known: false, loading: false, models: [], thinking: [], error: null, table: { status: "idle", error: null, active: {}, rows: [], leftOut: [], labels: {} } },
    ok: machineModelsWith(),
    none: machineModelsWith({ version: 1, status: "none", error: null }),
    invalid: machineModelsWith({ version: 1, status: "invalid", error: "rows[2]: bad" }),
    old: TODAY_HELPER,
    noMachine: null,
  };
  for (const [name, mm] of Object.entries(cases)) {
    assert.deepEqual(sanitizeRoles(saved, mm), saved.roles, name);
  }
  assert.equal(isModelUnavailable("table/pi/gone", cases.idle), false);
  assert.equal(isModelUnavailable("table/pi/gone", null), false);
  assert.equal(isModelUnavailable("table/pi/gone", cases.ok), true);
  assert.equal(isModelUnavailable("table/pi/astra", cases.ok), false);
  for (const name of ["none", "invalid", "old"]) assert.equal(isModelUnavailable("table/pi/astra", cases[name]), true, name);
  // A level that the row does not list stays saved; the row offers its own levels (no Any: agy needs a level).
  assert.deepEqual(thinkingLevelsFor("table/agy/neon", cases.ok), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(thinkingLevelsFor("table/pi/astra", cases.ok), ["Any", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(thinkingLevelsFor("table/pi/gone", cases.ok), ["Any", "minimal", "low", "medium", "high", "xhigh", "max"]);
  // Bad shapes and bad levels are not table labels or not kept.
  assert.deepEqual(sanitizeRoles({ worker: { model: "table/pi/as tra" }, reviewer: { model: "table/pi/astra", thinking: "off" } }), { reviewer: { model: "table/pi/astra" } });
});

test("with the helper of today (no table), the role lists and texts are those of before", () => {
  for (const role of ROLES) {
    assert.deepEqual(modelsForRole(role.id, TODAY_HELPER), [...role.models, "copilot/gpt-6.2-sol"]);
    assert.deepEqual(modelsForRole(role.id, TODAY), [...role.models, "copilot/gpt-6.2-sol"]);
  }
  const roles = { worker: { model: "codex/astra", thinking: "medium" }, reviewer: { model: "agy/neon" } };
  assert.equal(formatRoleValue(roles.worker, TODAY_HELPER), "codex/astra · medium");
  assert.equal(choiceTooltip(roles.worker, TODAY_HELPER), null);
  assert.equal(choiceName(roles.reviewer, TODAY_HELPER), "agy/neon");
  assert.equal(isAllowedModel("worker", "table/pi/astra", TODAY_HELPER), false);
  // A table label is no pick of this list: the click changes nothing.
  assert.deepEqual(setRoleModel(roles, "worker", "table/pi/astra", TODAY_HELPER), roles);
});

test("with a usable table every role offers every row, and the old labels stay pickable", () => {
  const mm = machineModelsWith();
  const rows = ["table/claude/opus5.6", "table/pi/astra", "table/pi/pi-neon", "table/agy/neon", "table/agy/agy-opus5.5"];
  for (const role of ROLES) {
    assert.deepEqual(modelsForRole(role.id, mm), ["Any", ...rows, "copilot/gpt-6.2-sol"]);
    for (const label of role.models.filter((m) => m !== "Any")) assert.equal(isAllowedModel(role.id, label, mm), true, label);
  }
  assert.equal(isAllowedModel("worker", "table/pi/gone", mm), false);
  const fixed = { coordinator: { model: "claude/opus", thinking: "max" }, worker: { model: "codex/sol", thinking: "minimal" } };
  assert.deepEqual(sanitizeRoles(fixed, mm), fixed);
  assert.deepEqual(setRoleModel(fixed, "worker", "codex/astra", mm), { coordinator: fixed.coordinator, worker: { model: "codex/astra" } });
});

// A label of the harness claude or agy: an old fixed label or a table label.
const CLAUDE_OR_AGY = /^(?:table\/)?(?:claude|agy)\//;
const listedOf = (role, mm) => roleModelList(role.id, [], mm).items.filter((item) => item.type === "model").map((item) => item.model);
const offeredOf = (role, mm) => [...modelsForRole(role.id, mm), ...listedOf(role, mm)];

test("with --models rows of pi alone, no claude or agy label is offered or allowed", () => {
  const full = tableField();
  const piRows = full.rows.filter((row) => row.harness === "pi");
  // The answer of a kit that starts pi alone (rows and label entries of pi only), and the full answer with the
  // rows of claude and agy taken out.
  const answers = [
    tableField({ rows: piRows, labels: Object.fromEntries(Object.entries(full.labels).filter(([, entry]) => entry.harness === "pi")) }),
    tableField({ rows: piRows }),
    // A fresh kit with no table file: only `harnesses` names what it starts.
    tableField({ status: "none", rows: [], labels: {}, harnesses: ["pi"] }),
  ];
  for (const mm of answers.map(machineModelsWith)) {
    for (const role of ROLES) {
      assert.deepEqual(offeredOf(role, mm).filter((model) => CLAUDE_OR_AGY.test(model)), [], role.id);
      for (const label of role.models.filter((m) => m !== "Any")) {
        const allowed = !CLAUDE_OR_AGY.test(label);
        assert.equal(isAllowedModel(role.id, label, mm), allowed, `${role.id} ${label}`);
        if (!allowed) assert.deepEqual(setRoleModel({}, role.id, label, mm), {}, `${role.id} ${label}`);
      }
    }
    for (const label of ["claude/opus", "agy/neon"]) assert.deepEqual(toggleReviewer({}, label, mm), {}, label);
  }
});

test("with --models rows of claude, pi and agy, the same labels as today", () => {
  const mm = machineModelsWith();
  assert.deepEqual(new Set(mm.table.rows.map((row) => row.harness)), new Set(["claude", "pi", "agy"]));
  const today = ["Any", ...mm.table.rows.map((row) => row.label), "copilot/gpt-6.2-sol"];
  for (const role of ROLES) {
    assert.deepEqual(modelsForRole(role.id, mm), today, role.id);
    assert.deepEqual(listedOf(role, mm), today, role.id);
    for (const label of role.models.filter((m) => m !== "Any")) assert.equal(isAllowedModel(role.id, label, mm), true, `${role.id} ${label}`);
  }
  assert.deepEqual(toggleReviewer({}, "agy/neon", mm), { reviewer: { model: "agy/neon" } });
});

function tipHas(tip, ...parts) {
  assert.equal(typeof tip, "string");
  for (const part of parts) assert.ok(tip.includes(part), `${JSON.stringify(tip)} names ${part}`);
}

test("an old label that follows a row shows as that row, with its saved label in the tooltip", () => {
  const mm = machineModelsWith();
  const astra = { model: "codex/astra", thinking: "medium" };
  assert.equal(choiceName(astra, mm), "astra");
  assert.equal(formatRoleValue(astra, mm), "astra · medium");
  tipHas(choiceTooltip(astra, mm), "codex/astra", "astra", "openai-codex-2/gpt-6.3-astra");
  tipHas(choiceTooltip({ model: "google/neon", thinking: "low" }, mm), "google/neon", "pi-neon");
  // agy/neon follows for low to xhigh, and with no level through its default level high.
  assert.equal(choiceName({ model: "agy/neon" }, mm), "neon");
  assert.equal(choiceName({ model: "agy/neon", thinking: "max" }, mm), "agy/neon");
  tipHas(choiceTooltip({ model: "agy/neon", thinking: "max" }, mm), "agy/neon", "max");
  // A label with no row keeps its exact model and says why.
  assert.equal(choiceName({ model: "codex/terra", thinking: "medium" }, mm), "codex/terra");
  tipHas(choiceTooltip({ model: "codex/terra", thinking: "medium" }, mm), "codex/terra", tableField().labels["codex/terra"].cause);
  // A table label: its row and launch, or why it is not available.
  tipHas(choiceTooltip({ model: "table/claude/opus5.6", thinking: "xhigh" }, mm), "opus5.6", "claude-opus-5-6");
  tipHas(choiceTooltip({ model: "table/pi/gone" }, mm), "table/pi/gone");
  // A stored row name of an earlier table keeps its name and is marked in the list.
  const old = { model: "table/claude/opus5.5", thinking: "xhigh" };
  assert.equal(choiceName(old, mm), "opus5.5");
  assert.equal(roleModelList("worker", [old], mm).items.find((i) => i.model === old.model)?.mark, "not available");
  tipHas(choiceTooltip({ model: "table/pi/astra" }, TODAY_HELPER), "table/pi/astra");
  tipHas(choiceTooltip({ model: "table/pi/astra" }, null), "table/pi/astra");
  assert.equal(choiceName({ model: "table/pi/astra" }, null), "astra");
  // A row problem of the helper is shown as it is.
  const bad = machineModelsWith(tableField({ rows: [tableRow({ problem: "account 2: no login on this machine" })] }));
  tipHas(choiceTooltip(astra, bad), "account 2: no login on this machine");
});

test("reviewer slots take rows; a click on a row removes the old label that follows it", () => {
  const mm = machineModelsWith();
  let roles = toggleReviewer({}, "table/pi/astra", mm);
  roles = toggleReviewer(roles, "table/claude/opus5.6", mm);
  roles = setRoleThinking(roles, "reviewer2", "xhigh", mm);
  assert.deepEqual(reviewerChoices(roles, mm), [{ model: "table/pi/astra" }, { model: "table/claude/opus5.6", thinking: "xhigh" }]);
  assert.deepEqual(Object.keys(buildSetPayload({ id: "sp" }, roles, mm).roles), ["reviewer", "reviewer2"]);
  assert.equal(formatReviewerValue(roles, mm), "astra +1");
  // Not a row of this machine: no new slot.
  assert.deepEqual(toggleReviewer(roles, "table/pi/gone", mm), roles);
  // The saved codex/astra shows as the row astra: a click on that row removes it, and slot 2 moves up.
  const saved = { reviewer: { model: "codex/astra", thinking: "medium" }, reviewer2: { model: "claude/sonnet" } };
  assert.deepEqual(toggleReviewer(saved, "table/pi/astra", mm), { reviewer: { model: "claude/sonnet" } });
  // With no table the same click adds nothing and removes nothing.
  assert.deepEqual(toggleReviewer(saved, "table/pi/astra", TODAY_HELPER), saved);
});

test("a row that needs a level keeps its level when Any is picked", () => {
  const mm = machineModelsWith();
  const roles = setRoleThinking(setRoleModel({}, "worker", "table/agy/neon", mm), "worker", "high", mm);
  assert.deepEqual(roles, { worker: { model: "table/agy/neon", thinking: "high" } });
  assert.deepEqual(setRoleThinking(roles, "worker", "Any", mm), roles);
  // A level that the row does not list changes nothing either.
  assert.deepEqual(setRoleThinking(roles, "worker", "max", mm), roles);
});

test("a contradictory helper answer reaches the window with no wrong row, and the good rows stay", () => {
  const good = tableField();
  // (a) a label entry that names the row of another harness; (b) label levels that the row does not list,
  // and a label entry whose levels is no list.
  const bad = tableField({
    rows: good.rows.map((r) => (r.label === "table/pi/astra" ? { ...r, levels: ["low"] } : r)),
    labels: {
      ...good.labels,
      "codex/astra": { ...good.labels["claude/opus"] },
      "codex/sol": { ...good.labels["codex/astra"] },
      "google/neon": { ...good.labels["google/neon"], levels: "low" },
    },
  });
  const mm = machineModelsWith(bad);
  assert.deepEqual(mm.table.rows.map((r) => r.label), good.rows.map((r) => r.label));
  // google/neon has no saved level: an entry whose levels is no list must not let it follow the row.
  for (const entry of [{ model: "codex/astra", thinking: "low" }, { model: "codex/sol", thinking: "high" }, { model: "google/neon" }]) {
    assert.equal(choiceName(entry, mm), entry.model, entry.model);
    const tip = choiceTooltip(entry, mm);
    assert.ok(!tip.includes("opus5.6") && !tip.includes("claude-opus-5-6"), tip);
  }
  // Good entries stay: claude/opus still follows its row.
  assert.equal(choiceName({ model: "claude/opus", thinking: "high" }, mm), "opus5.6");
  // (c) exit 2 is bad input: its table is not read, also when stdout holds one.
  const exit2 = parseModelsOutput({ code: 2, stdout: `${JSON.stringify(modelsAnswer())}\n`, stderr: "" });
  assert.notEqual(exit2.table.status, "ok");
  assert.deepEqual(exit2.table.rows, []);
});
