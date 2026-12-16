import test from "node:test";
import assert from "node:assert/strict";
import * as api from "../../_lib/role-set-runner.js";
import { machineModelsWith, modelsAnswer, tableField, tableRow } from "./table-fixtures.js";
import { findAll, texts, withPanel } from "./panel-stub.js";

const space = { id: "box/sp", machine: "box", name: "fixture" };
const pick = { space, family: "codex", account: "1" };
const table = tableField({ set_active: true });
const answer = (value, code = 0) => ({ code, stdout: JSON.stringify(value) });

async function pickOnSidebarTick(runner) {
  runner.requestAccount(pick);
  runner.pruneStale();
  await new Promise(setImmediate);
}

function draw(panel, machineModels, accountState) {
  return panel.renderRoleSetPanel({ space, roles: {}, sample: true, api, machineModels, accountState });
}

test("an account pick goes to the space's machine and replaces only its table", async () => {
  const updated = tableField({ set_active: true, active: { codex: "1" }, rows: [tableRow({ account: "1", model: "new" })] });
  const calls = [];
  const runner = new api.RoleSetRunner({ exec: async (_cmd, args, { on }) => {
    if (args[0] === "--models") return answer(modelsAnswer(table));
    calls.push({ args, on });
    return answer({ version: 1, ok: true, table: updated });
  } });
  await runner.requestModels({ space });
  const before = runner.modelsForMachine(space.machine).models;
  await pickOnSidebarTick(runner);
  assert.deepEqual(calls, [{ args: ["--active", "codex", "1"], on: space.machine }]);
  const after = runner.modelsForMachine(space.machine);
  assert.deepEqual(after.table, machineModelsWith(updated).table);
  assert.deepEqual(after.models, before);
});

test("a refusal keeps the old table and displays the helper's reason", async () => {
  const refusal = { version: 1, ok: false, error: "fixture refusal" };
  const runner = new api.RoleSetRunner({ exec: async (_cmd, args) =>
    args[0] === "--models" ? answer(modelsAnswer(table)) : answer(refusal, 2) });
  await runner.requestModels({ space });
  const before = runner.modelsForMachine(space.machine).table;
  await pickOnSidebarTick(runner);
  const models = runner.modelsForMachine(space.machine);
  assert.deepEqual(models.table, before);
  await withPanel("accounts", (panel) => {
    assert.ok(texts(draw(panel, models, runner.accountState(space.machine))).includes(refusal.error));
  });
});

test("a waiting pick sends nothing if the helper changed or the newest table lost the account", async () => {
  const gate = Promise.withResolvers();
  const sent = [];
  let listing = answer(modelsAnswer(table));
  const runner = new api.RoleSetRunner({ exec: async (_cmd, args) => {
    if (args[0] === "--models") return listing;
    sent.push(args);
  } });
  await runner.requestModels({ space });
  runner.requestAccount({ ...pick, helper: "replacement" });
  runner.pruneStale();
  await new Promise(setImmediate);
  assert.deepEqual(sent, []);
  assert.ok(runner.accountState(space.machine).error);

  listing = gate.promise;
  const refresh = runner.requestModels({ space });
  runner.requestAccount(pick);
  gate.resolve(answer(modelsAnswer(tableField({ set_active: true, rows: [tableRow({ accounts: ["2", "3"] })] }))));
  await refresh;
  assert.deepEqual(sent, []);
  assert.ok(runner.accountState(space.machine).error);
});

test("only helpers that advertise set_active get account controls", async () => {
  await withPanel("accounts", (panel, setTheme) => {
    for (const theme of ["obsidian-hairline", "tokyo"]) {
      setTheme(theme);
      const trigger = (raw) => findAll(draw(panel, machineModelsWith(raw)), "role-account-trigger-codex")[0];
      assert.ok(trigger(table));
      assert.ok(!trigger(tableField()));
      assert.ok(!trigger(tableField({ set_active: "true" })));
    }
  });
});
