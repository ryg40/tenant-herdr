// node --test mods-local/spaces-status/test/role-set-popover.test.js
// The role popover lists the rows of the model table by family (DESIGN.md 3.3, slice S5).
import test from "node:test";
import assert from "node:assert/strict";
import * as runner from "../../_lib/role-set-runner.js";
import { NO_TABLE, machineModelsWith, modelsAnswer, tableField, tableRow } from "./table-fixtures.js";
import { findAll, texts, tips, withPanel } from "./panel-stub.js";

const { ROLES, roleModelList, choiceListModel, choiceMarks, parseModelsOutput, setRoleModel, readSpaceRoles, writeSpaceRoles } = runner;

const claudeRow = (name, extra = {}) => tableRow({ label: `table/claude/${name}`, name, harness: "claude", family: "claude", levels: ["low", "medium", "high", "xhigh", "max"], accounts: ["1", "2", "3"], model: `claude-${name}`, ...extra });
const agyRow = (name, extra = {}) => tableRow({ label: `table/agy/${name}`, name, harness: "agy", family: "antigravity", levels: ["low", "medium", "high"], needs_level: true, account: "antigravity", accounts: ["antigravity"], model: `${name}-<level>`, ...extra });

// The rows of the list, as `<type>:<name or family>`.
const shape = (list) => list.items.map((item) => `${item.type}:${item.type === "heading" ? item.family : item.name}`);

test("the rows group by family in the order of the first row of each family, and keep table order inside a group", () => {
  // Families interleave in table order: a group collects its rows, and no row is lost or repeated.
  const mm = machineModelsWith(tableField({
    rows: [claudeRow("opus5.5"), tableRow(), claudeRow("sonnet5.5"), agyRow("neon"), tableRow({ label: "table/pi/gw", name: "gw", family: "codex-gateway", account: "gateway", accounts: ["gateway"], model: "gw/astra" }), tableRow({ label: "table/pi/sol", name: "sol", model: "openai-codex-2/gpt-6.2-sol" })],
    labels: {},
  }));
  for (const role of ROLES) {
    assert.deepEqual(shape(roleModelList(role, [], mm)), [
      "model:Any",
      "heading:claude", "model:opus5.5", "model:sonnet5.5",
      "heading:codex", "model:astra", "model:sol",
      "heading:antigravity", "model:neon",
      "heading:codex-gateway", "model:gw",
      "heading:copilot", "model:gpt-6.2-sol",
    ], role.id);
  }
  // A family word picks its color; an unknown word is muted, a `<word>-<more>` family takes the color of `<word>`.
  const providers = Object.fromEntries(roleModelList("worker", [], mm).items.filter((i) => i.type === "heading").map((i) => [i.family, i.provider]));
  assert.deepEqual(providers, { claude: "claude", codex: "codex", antigravity: "agy", "codex-gateway": "codex", copilot: "copilot" });
});

test("without a usable table the list is the fixed list of the role, and the first answer shows no list", () => {
  const today = { ...parseModelsOutput({ code: 0, stdout: `${JSON.stringify(modelsAnswer(NO_TABLE))}\n`, stderr: "" }), loading: false };
  for (const mm of [today, machineModelsWith({ version: 1, status: "none", error: null }), machineModelsWith({ version: 1, status: "invalid", error: "rows[2]: bad" })]) {
    const list = roleModelList("worker", [], mm);
    assert.deepEqual(list.items.filter((i) => i.type === "model" && !i.copilot).map((i) => i.model), ROLES.find((r) => r.id === "worker").models);
    assert.equal(list.loading, false);
    assert.ok(list.notice, mm.table.status);
  }
  const loading = roleModelList("worker", [{ model: "codex/astra" }], { status: "idle", known: false, loading: true, models: [], thinking: [], error: null, table: { status: "idle", error: null, active: {}, rows: [], leftOut: [], labels: {} } });
  assert.equal(loading.loading, true);
  assert.deepEqual(loading.items, []);
  // A machine with no call running (unreachable) keeps the fixed list.
  assert.deepEqual(roleModelList("worker", [], null).items.map((i) => i.model), ROLES.find((r) => r.id === "worker").models);
});

test("a saved choice that the list does not hold stays listed and selected; an old label that follows a row selects the row", () => {
  const mm = machineModelsWith();
  const choices = [{ model: "codex/astra", thinking: "medium" }, { model: "codex/terra", thinking: "medium" }, { model: "table/pi/gone", thinking: "high" }];
  const list = roleModelList("reviewer", choices, mm);
  const saved = list.items.filter((i) => i.type === "saved");
  // The old label keeps its fixed model; the table label with no row is not available.
  assert.deepEqual(saved.map((i) => [i.model, i.error]), [["codex/terra", false], ["table/pi/gone", true]]);
  assert.equal(choiceListModel(choices[0], mm), "table/pi/astra");
  assert.equal(choiceListModel(choices[1], mm), "codex/terra");
  assert.ok(list.items.some((i) => i.model === "table/pi/astra"));
  assert.equal(typeof list.accounts, "string");
  // A row that needs a level and lists none of the offered levels cannot be picked.
  const edge = machineModelsWith(tableField({ rows: [agyRow("edge", { levels: ["max"] }), agyRow("neon")], labels: {} }));
  assert.deepEqual(roleModelList("worker", [], edge).items.filter((i) => i.type === "model" && i.model.startsWith("table/")).map((i) => [i.name, i.pickable]), [["edge", false], ["neon", true]]);
});

test("the tile marks: the account of a row with more than one, fixed only for an old label that keeps its fixed model", () => {
  const ok = machineModelsWith();
  assert.deepEqual(choiceMarks({ model: "codex/astra", thinking: "medium" }, ok), { account: "2", problem: null, fixed: false });
  assert.deepEqual(choiceMarks({ model: "table/pi/pi-neon" }, ok), { account: null, problem: null, fixed: false });
  assert.equal(choiceMarks({ model: "codex/terra", thinking: "medium" }, ok).fixed, true);
  assert.equal(choiceMarks({ model: "codex/terra" }, machineModelsWith({ version: 1, status: "invalid", error: "bad" })).fixed, true);
  for (const mm of [null, machineModelsWith({ version: 1, status: "none", error: null }), machineModelsWith(NO_TABLE)]) {
    assert.deepEqual(choiceMarks({ model: "codex/terra" }, mm), { account: null, problem: null, fixed: false });
  }
});

// A store as the app keeps it: each value is JSON text, so a byte compare shows each write.
function jsonStore(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  const writes = [];
  return {
    data,
    writes,
    shared: (k) => (data.has(k) ? JSON.parse(data.get(k)) : null),
    setShared: (k, v) => { writes.push(k); data.set(k, JSON.stringify(v)); },
  };
}

const notifyCx = { notify() {}, stop_propagation() {} };

test("no saved value changes without a click: a render writes nothing, and a click on the row of a saved old label keeps it", async () => {
  const mm = machineModelsWith();
  const saved = {
    version: 1,
    roles: {
      coordinator: { model: "claude/opus", thinking: "max" },
      worker: { model: "codex/astra", thinking: "medium" },
      reviewer: { model: "codex/terra", thinking: "minimal" },
      reviewer2: { model: "table/pi/gone", thinking: "high" },
    },
  };
  const s = jsonStore({ "role-set.space.sp": saved });
  const roleSet = { modelsForMachine: () => mm };
  await withPanel("popover", async (panel, setTheme) => {
    for (const theme of ["obsidian-hairline", "tokyo-night"]) {
      setTheme(theme);
      const roles = readSpaceRoles(s.shared, "sp", mm);
      const open = (roleId) => panel.renderRoleSetPopoverBody({
        spaceId: "sp", spaceMachine: null, role: ROLES.find((r) => r.id === roleId), roles, machineModels: mm,
        sample: false, roleSet, shared: s.shared, setShared: s.setShared, api: { ...runner },
      });
      const worker = open("worker");
      open("coordinator");
      open("reviewer");
      panel.renderRoleSetPanel({ t: null, space: { id: "sp", name: "sp", machine: null }, roles, openRole: null, favorites: [], machineModels: mm, sample: false, shared: s.shared, api: { ...runner } });
      assert.deepEqual(s.writes, [], theme);

      // The selected line of the worker is the row astra; a click on it keeps codex/astra.
      const rows = findAll(worker, "role-model-worker-");
      const astra = rows.find((r) => texts(r).includes("astra"));
      astra.handlers.get("on_click")(null, notifyCx);
      assert.deepEqual(s.writes, [], theme);
    }
  });
  // A click on another row is a pick: it writes the table label.
  assert.deepEqual(setRoleModel(saved.roles, "worker", "table/pi/pi-neon", mm).worker, { model: "table/pi/pi-neon", thinking: "medium" });
});

test("a bad row text of the helper does not reach the window", async () => {
  const mm = machineModelsWith(tableField({
    rows: [
      tableRow({ problem: "\u001b[31maccount 2: no quota\u001b[0m‮\nrm -rf ~" }),
      tableRow({ label: "table/pi/evil", name: "evil", model: "openai-codex-2/x\u0007y" }),
      tableRow({ label: "table/pi/bad name", name: "bad name" }),
      tableRow({ label: "table/pi/other", name: "other", harness: "pi", family: "codex‮", model: "m" }),
    ],
    labels: {},
  }));
  assert.deepEqual(mm.table.rows.map((r) => r.name), ["astra"]);
  assert.equal(mm.table.rows[0].problem, "account 2: no quota");
  await withPanel("popover", async (panel) => {
    const out = panel.renderRoleSetPopoverBody({
      spaceId: "sp", spaceMachine: null, role: ROLES.find((r) => r.id === "worker"), roles: { worker: { model: "codex/astra", thinking: "high" } },
      machineModels: mm, sample: true, roleSet: null, shared: () => null, setShared: () => {}, api: { ...runner },
    });
    const shown = [...texts(out), ...tips(out)];
    assert.ok(shown.some((text) => text.includes("account 2: no quota")));
    for (const text of shown) {
      assert.doesNotMatch(text, /[\p{Cc}\p{Cf}]/u, JSON.stringify(text));
      assert.ok(!text.includes("evil") && !text.includes("rm -rf") && !text.includes("bad name"), text);
    }
  });
});

test("two saved Reviewer choices that show as one row each keep a line, and a click removes that choice only", async () => {
  const mm = machineModelsWith();
  // An old label that follows the row astra, and the table label of that row: two legal saved slots.
  const roles = { reviewer: { model: "codex/astra", thinking: "medium" }, reviewer2: { model: "table/pi/astra", thinking: "high" } };
  await withPanel("popover", async (panel, setTheme) => {
    for (const theme of ["obsidian-hairline", "tokyo-night"]) {
      setTheme(theme);
      for (const [line, kept] of [["astra", roles.reviewer], ["codex/astra", roles.reviewer2]]) {
        const s = jsonStore({ "role-set.space.sp": { version: 1, roles } });
        const out = panel.renderRoleSetPopoverBody({
          spaceId: "sp", spaceMachine: null, role: ROLES.find((r) => r.id === "reviewer"), roles, machineModels: mm,
          sample: false, roleSet: { modelsForMachine: () => mm }, shared: s.shared, setShared: s.setShared, api: { ...runner },
        });
        const row = findAll(out, "role-model-reviewer-").find((r) => texts(r).includes(line));
        assert.ok(row?.handlers.has("on_click"), `${theme}: a line for ${line}`);
        row.handlers.get("on_click")(null, notifyCx);
        assert.deepEqual(JSON.parse(s.data.get("role-set.space.sp")).roles, { reviewer: kept }, `${theme}: click on ${line}`);
      }
    }
  });
});

test("a click on a row of an older list writes nothing when the newer answer does not offer that row", async () => {
  const shown = machineModelsWith();
  const newer = machineModelsWith(NO_TABLE);
  const saved = { version: 1, roles: { worker: { model: "codex/astra", thinking: "medium" } } };
  const s = jsonStore({ "role-set.space.sp": saved });
  await withPanel("popover", async (panel) => {
    const out = panel.renderRoleSetPopoverBody({
      spaceId: "sp", spaceMachine: null, role: ROLES.find((r) => r.id === "worker"), roles: saved.roles, machineModels: shown,
      sample: false, roleSet: { modelsForMachine: () => newer }, shared: s.shared, setShared: s.setShared, api: { ...runner },
    });
    // The selected row of the saved old label, and another row: neither is in the list of the newer answer.
    for (const name of ["astra", "pi-neon"]) findAll(out, "role-model-worker-").find((r) => texts(r).includes(name)).handlers.get("on_click")(null, notifyCx);
  });
  assert.deepEqual(s.writes, []);
});

test("a click acts on what its row showed: a row whose owner changed after render writes nothing", async () => {
  // At render codex/astra follows the row astra; the newer answer maps codex/terra to that row and codex/astra to none.
  const shown = machineModelsWith();
  const field = tableField();
  field.labels["codex/terra"] = field.labels["codex/astra"];
  delete field.labels["codex/astra"];
  const newer = machineModelsWith(field);
  const cases = [
    ["reviewer", { reviewer: { model: "codex/astra", thinking: "medium" }, reviewer2: { model: "codex/terra", thinking: "high" } }],
    ["worker", { worker: { model: "codex/astra", thinking: "medium" } }],
  ];
  await withPanel("popover", async (panel, setTheme) => {
    for (const theme of ["obsidian-hairline", "tokyo-night"]) {
      setTheme(theme);
      for (const [roleId, roles] of cases) {
        const s = jsonStore({ "role-set.space.sp": { version: 1, roles } });
        const out = panel.renderRoleSetPopoverBody({
          spaceId: "sp", spaceMachine: null, role: ROLES.find((r) => r.id === roleId), roles, machineModels: shown,
          sample: false, roleSet: { modelsForMachine: () => newer }, shared: s.shared, setShared: s.setShared, api: { ...runner },
        });
        findAll(out, `role-model-${roleId}-`).find((r) => texts(r).includes("astra")).handlers.get("on_click")(null, notifyCx);
        assert.deepEqual(s.writes, [], `${theme}: ${roleId}`);
      }
    }
  });
});

test("a level click that the newest list no longer offers writes nothing; an Any that it offers clears the level", async () => {
  const shown = machineModelsWith();
  const field = tableField();
  // The newer answer: the rows astra (with Any) and neon (needs a level) list only medium and high.
  for (const i of [1, 3]) field.rows[i].levels = ["medium", "high"];
  const newer = machineModelsWith(field);
  const cases = [["table/agy/neon", "low", null], ["table/pi/astra", "low", null], ["table/pi/astra", "Any", { model: "table/pi/astra" }]];
  await withPanel("popover", async (panel, setTheme) => {
    for (const theme of ["obsidian-hairline", "tokyo-night"]) {
      setTheme(theme);
      for (const roleId of ["worker", "reviewer"]) {
        for (const [model, level, after] of cases) {
          const roles = { [roleId]: { model, thinking: "medium" } };
          const s = jsonStore({ "role-set.space.sp": { version: 1, roles } });
          const out = panel.renderRoleSetPopoverBody({
            spaceId: "sp", spaceMachine: null, role: ROLES.find((r) => r.id === roleId), roles, machineModels: shown,
            sample: false, roleSet: { modelsForMachine: () => newer }, shared: s.shared, setShared: s.setShared, api: { ...runner },
          });
          findAll(out, `role-thinking-${roleId}-`).find((r) => texts(r).includes(level)).handlers.get("on_click")(null, notifyCx);
          assert.deepEqual(JSON.parse(s.data.get("role-set.space.sp")).roles, after ? { [roleId]: after } : roles, `${theme}: ${roleId} ${model} ${level}`);
        }
      }
    }
  });
});

test("a level click or an Any click acts only while the saved choice is the one that the popover drew", async () => {
  const mm = machineModelsWith();
  const neon = { model: "table/agy/neon", thinking: "medium" };
  const astra = { model: "codex/astra", thinking: "high" };
  // [role, roles at the draw, roles saved by another window before the click, line kind, line text]
  const cases = [
    ["worker", { worker: neon }, { worker: astra }, "thinking", "low"],
    ["worker", { worker: neon }, { worker: astra }, "model", "Any"],
    ["reviewer", { reviewer: neon }, { reviewer: neon, reviewer2: astra }, "model", "Any"],
  ];
  await withPanel("popover", async (panel, setTheme) => {
    for (const theme of ["obsidian-hairline", "tokyo-night"]) {
      setTheme(theme);
      for (const [roleId, drawn, changed, kind, line] of cases) {
        // With a changed saved choice the click writes nothing; with the drawn one it writes.
        for (const saved of [changed, drawn]) {
          const s = jsonStore({ "role-set.space.sp": { version: 1, roles: saved } });
          const out = panel.renderRoleSetPopoverBody({
            spaceId: "sp", spaceMachine: null, role: ROLES.find((r) => r.id === roleId), roles: drawn, machineModels: mm,
            sample: false, roleSet: { modelsForMachine: () => mm }, shared: s.shared, setShared: s.setShared, api: { ...runner },
          });
          findAll(out, `role-${kind}-${roleId}-`).find((r) => texts(r).includes(line)).handlers.get("on_click")(null, notifyCx);
          assert.equal(s.writes.length, saved === changed ? 0 : 1, `${theme}: ${roleId} ${line}, ${saved === changed ? "changed" : "as drawn"}`);
        }
      }
    }
  });
});
