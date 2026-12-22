// node --test mods-local/spaces-status/test/role-set-levels.test.js
// Each list offers supported levels from low to xhigh. Claude choices also offer max when supported.
// A saved level outside the list stays saved and shows marked.
import test from "node:test";
import assert from "node:assert/strict";
import * as runner from "../../_lib/role-set-runner.js";
import { applyFavoriteToSpace } from "../role-set-favorites.js";
import { machineModelsWith, tableField, tableRow } from "./table-fixtures.js";
import { findAll, texts, withPanel as withPanelOf } from "./panel-stub.js";

const withPanel = (run) => withPanelOf("levels", run);

const {
  ROLES,
  offeredLevelsFor,
  thinkingChoicesFor,
  levelText,
  levelNote,
  isOfferedLevel,
  formatRoleValue,
  sanitizeRoles,
  readSpaceRoles,
  writeSpaceRoles,
  setRoleModel,
  setRoleThinking,
  thinkingLevelsFor,
} = runner;

const COPILOT = { status: "ok", known: true, loading: false, models: ["copilot/gpt-6.2-sol"], thinking: ["minimal", "low", "medium", "high", "xhigh", "max"], error: null };

test("the offered levels are low to xhigh, and Claude choices also max", () => {
  const expected = {
    "claude/opus": ["Any", "low", "medium", "high", "xhigh", "max"],
    "claude/fable": ["Any", "low", "medium", "high", "xhigh", "max"],
    "claude/sonnet": ["Any", "low", "medium", "high", "xhigh", "max"],
    "claude/haiku": ["Any", "low", "medium", "high", "xhigh", "max"],
    "codex/sol": ["Any", "low", "medium", "high", "xhigh"],
    "codex/astra": ["Any", "low", "medium", "high", "xhigh"],
    "codex/luna": ["Any", "low", "medium", "high", "xhigh"],
    "codex/terra": ["Any", "low", "medium", "high", "xhigh"],
    "google/neon": ["Any", "low", "medium", "high", "xhigh"],
    "google/helium": ["Any", "low", "medium", "high", "xhigh"],
    "agy/neon": ["Any", "low", "medium", "high", "xhigh"],
    "agy/helium": ["Any", "low", "medium", "high", "xhigh"],
    "agy/opus": ["Any", "low", "medium", "high"],
    "agy/sonnet": ["Any", "low", "medium", "high"],
  };
  for (const role of ROLES) {
    for (const model of role.models.filter((m) => m !== "Any")) {
      assert.deepEqual(offeredLevelsFor(model), expected[model], model);
    }
  }
  // The Copilot list: low to xhigh of the levels that the machine lists.
  assert.deepEqual(offeredLevelsFor("copilot/gpt-6.2-sol", COPILOT), ["Any", "low", "medium", "high", "xhigh"]);
  // The keep rule did not change: the fixed lists still hold minimal and max.
  assert.ok(thinkingLevelsFor("codex/sol").includes("minimal"));
  assert.ok(thinkingLevelsFor("codex/sol").includes("max"));
});

test("table rows offer low to xhigh of their levels; a row of the family claude also max; agy Claude rows not", () => {
  const mm = machineModelsWith(tableField({
    rows: [
      tableRow(),
      tableRow({ label: "table/claude/opus5.6", name: "opus5.6", harness: "claude", family: "claude", levels: ["low", "medium", "high", "xhigh", "max"], accounts: ["1", "2", "3"], model: "claude-opus-5-6" }),
      tableRow({ label: "table/claude/haiku5.5", name: "haiku5.5", harness: "claude", family: "claude", levels: ["low", "medium", "high"], accounts: ["1", "2", "3"], model: "claude-haiku-5-5" }),
      tableRow({ label: "table/agy/agy-opus5.5", name: "agy-opus5.5", harness: "agy", family: "antigravity", levels: ["low", "medium", "high", "max"], needs_level: true, account: "antigravity", accounts: ["antigravity"], model: "claude-opus-5-5-<level>" }),
      tableRow({ label: "table/agy/neon", name: "neon", harness: "agy", family: "antigravity", levels: ["low", "medium", "high", "xhigh"], needs_level: true, account: "antigravity", accounts: ["antigravity"], model: "gemini-4-neon-<level>" }),
      tableRow({ label: "table/pi/edge", name: "edge", levels: ["off", "minimal", "max"] }),
      tableRow({ label: "table/agy/edge", name: "edge", harness: "agy", family: "antigravity", levels: ["max"], needs_level: true, account: "antigravity", accounts: ["antigravity"], model: "edge-<level>" }),
    ],
    labels: {},
  }));
  assert.deepEqual(offeredLevelsFor("table/pi/astra", mm), ["Any", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(offeredLevelsFor("table/claude/opus5.6", mm), ["Any", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(offeredLevelsFor("table/claude/haiku5.5", mm), ["Any", "low", "medium", "high"]);
  assert.deepEqual(offeredLevelsFor("table/agy/agy-opus5.5", mm), ["low", "medium", "high"]);
  assert.deepEqual(offeredLevelsFor("table/agy/neon", mm), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(offeredLevelsFor("table/pi/edge", mm), ["Any"]);
  assert.deepEqual(offeredLevelsFor("table/agy/edge", mm), []);
  assert.equal(isOfferedLevel("table/claude/opus5.6", "max", mm), true);
  assert.equal(isOfferedLevel("table/agy/agy-opus5.5", "max", mm), false);
});

test("a saved level outside the list stays saved, is listed after the offered levels, and shows marked", () => {
  const roles = {
    coordinator: { model: "claude/opus", thinking: "max" },
    worker: { model: "codex/sol", thinking: "minimal" },
    reviewer: { model: "codex/terra", thinking: "max" },
    reviewer2: { model: "copilot/gpt-6.2-sol", thinking: "max" },
  };
  const store = new Map();
  writeSpaceRoles((k, v) => store.set(k, JSON.stringify(v)), "sp", roles, COPILOT);
  const before = store.get("role-set.space.sp");
  const read = readSpaceRoles((k) => JSON.parse(store.get(k)), "sp", COPILOT);
  assert.deepEqual(read, roles);
  assert.equal(store.get("role-set.space.sp"), before);
  assert.deepEqual(sanitizeRoles(roles, COPILOT), roles);

  assert.deepEqual(thinkingChoicesFor(roles.worker), ["Any", "low", "medium", "high", "xhigh", "minimal"]);
  assert.deepEqual(thinkingChoicesFor(roles.reviewer), ["Any", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(thinkingChoicesFor(roles.coordinator), ["Any", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(thinkingChoicesFor(roles.reviewer2, COPILOT), ["Any", "low", "medium", "high", "xhigh", "max"]);
  assert.equal(levelText("codex/terra", "max"), "max*");
  assert.equal(levelText("claude/opus", "max"), "max");
  assert.equal(formatRoleValue(roles.worker), "codex/sol · minimal*");
  assert.equal(formatRoleValue(roles.coordinator), "claude/opus · max");
  assert.ok(levelNote(roles.reviewer));
  assert.equal(levelNote(roles.coordinator), null);
  assert.ok(levelNote({ model: "claude/opus", thinking: "minimal" }));
  // A pick of an offered level replaces the saved one; the saved one is kept until then.
  assert.deepEqual(setRoleThinking(roles, "worker", "high").worker, { model: "codex/sol", thinking: "high" });
  assert.deepEqual(setRoleThinking(roles, "worker", "minimal").worker, roles.worker);
});

// A store as the app keeps it: each value is JSON text, so a byte compare shows each write.
function jsonStore(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  return { data, shared: (k) => (data.has(k) ? JSON.parse(data.get(k)) : null), setShared: (k, v) => data.set(k, JSON.stringify(v)) };
}

test("a saved Copilot level that the machine no longer lists survives an edit of another role and a favorite", () => {
  const narrow = { ...COPILOT, thinking: ["low"] };
  const saved = { version: 1, roles: { reviewer: { model: "copilot/gpt-6.2-sol", thinking: "max" } } };
  const s = jsonStore({ "role-set.space.s": saved });
  const next = setRoleModel(readSpaceRoles(s.shared, "s", narrow), "worker", "codex/sol", narrow);
  writeSpaceRoles(s.setShared, "s", next, narrow);
  assert.deepEqual(JSON.parse(s.data.get("role-set.space.s")).roles, { worker: { model: "codex/sol" }, reviewer: saved.roles.reviewer });
  assert.equal(applyFavoriteToSpace(s.setShared, "t", { roles: saved.roles }, narrow), true);
  assert.deepEqual(JSON.parse(s.data.get("role-set.space.t")), saved);
  // A click on the model that is set keeps its level; the live list decides only what is offered, so it shows marked.
  assert.deepEqual(setRoleModel(saved.roles, "reviewer", "copilot/gpt-6.2-sol", narrow), saved.roles);
  assert.equal(levelText("copilot/gpt-6.2-sol", "max", narrow), "max*");
});

test("a saved level that the choice does not offer shows marked, and a click on it writes nothing", () => {
  const mm = machineModelsWith(tableField({ rows: [tableRow({ levels: ["low"] }), tableField().rows[3]], labels: {} }));
  const cases = [
    { model: "table/pi/astra", thinking: "high" },
    { model: "table/agy/neon", thinking: "max" },
    { model: "copilot/gpt-6.2-sol", thinking: "max" },
    { model: "codex/sol", thinking: "minimal" },
  ];
  const narrow = { ...mm, models: ["copilot/gpt-6.2-sol"], thinking: ["low"] };
  for (const entry of cases) {
    assert.equal(levelText(entry.model, entry.thinking, narrow), `${entry.thinking}*`, entry.model);
    assert.ok(levelNote(entry, narrow), entry.model);
    assert.ok(formatRoleValue(entry, narrow).endsWith("*"), entry.model);
    const s = jsonStore({ "role-set.space.s": { version: 1, roles: { reviewer: entry } } });
    const before = s.data.get("role-set.space.s");
    writeSpaceRoles(s.setShared, "s", setRoleThinking(readSpaceRoles(s.shared, "s", narrow), "reviewer", entry.thinking, narrow), narrow);
    assert.equal(s.data.get("role-set.space.s"), before, entry.model);
  }
});

// ---------------------------------------------------------------------------
// Render: the thinking lists of the popovers, with stub gpui modules.
// ---------------------------------------------------------------------------

// The panel API of main.js passes these functions of the runner; the module namespace holds each of them.
const API = { ...runner };

function popover(panel, roleId, roles, machineModels = COPILOT) {
  return panel.renderRoleSetPopoverBody({
    spaceId: "sp", spaceMachine: null, role: ROLES.find((r) => r.id === roleId), roles, machineModels,
    sample: true, roleSet: null, shared: () => null, setShared: () => {}, api: API,
  });
}

test("the popovers list low to xhigh (Claude also max) and a saved level outside the list, marked", async () => {
  await withPanel(async (panel, setTheme) => {
    for (const theme of ["obsidian-hairline", "tokyo-night"]) {
      setTheme(theme);
      const worker = popover(panel, "worker", { worker: { model: "codex/sol", thinking: "minimal" } });
      const rows = findAll(worker, "role-thinking-worker-");
      assert.deepEqual(rows.map((r) => texts(r).join("")), ["Any", "low", "medium", "high", "xhigh", "minimal*"], theme);
      assert.ok(rows.at(-1).tip);
      assert.equal(rows[1].tip, null);

      const coord = popover(panel, "coordinator", { coordinator: { model: "claude/opus", thinking: "high" } });
      assert.deepEqual(findAll(coord, "role-thinking-coordinator-").map((r) => texts(r).join("")), ["Any", "low", "medium", "high", "xhigh", "max"], theme);

      const reviewer = popover(panel, "reviewer", { reviewer: { model: "codex/astra", thinking: "max" }, reviewer2: { model: "claude/sonnet" } });
      const chips0 = findAll(reviewer, "role-thinking-reviewer-0-");
      const chips1 = findAll(reviewer, "role-thinking-reviewer-1-");
      assert.deepEqual(chips0.map((c) => texts(c).join("")), ["Any", "low", "medium", "high", "xhigh", "max*"], theme);
      assert.deepEqual(chips1.map((c) => texts(c).join("")), ["Any", "low", "medium", "high", "xhigh", "max"], theme);
    }
  });
});

test("a saved table label of a usable table has a live thinking list in the popover", async () => {
  await withPanel(async (panel, setTheme) => {
    setTheme("obsidian-hairline");
    const mm = machineModelsWith();
    const out = popover(panel, "worker", { worker: { model: "table/agy/neon", thinking: "high" } }, mm);
    const rows = findAll(out, "role-thinking-worker-");
    assert.deepEqual(rows.map((r) => texts(r).join("")), ["low", "medium", "high", "xhigh"]);
    assert.ok(rows.every((r) => r.handlers.has("on_click")));
  });
});
