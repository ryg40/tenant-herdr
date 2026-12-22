// node --test mods-local/_lib/test/editor-model-choice.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AGY_WARNING_NOTE,
  CAPS_KEY,
  DEFAULT_CAPS,
  DEFAULT_HELPER,
  DEFAULT_MODEL_CHOICE,
  FALLBACK_HELPER,
  MAX_CAP,
  MODEL_KEY,
  buildModelPicker,
  formatModelButtonLabel,
  formatModelShort,
  idleMachineModels,
  loadLocalModels,
  loadingMachineModels,
  modelChoiceFor,
  modelTableStatus,
  normalizeCaps,
  normalizeModelChoice,
  parseModelsOutput,
  readCaps,
  readModelMap,
  resolveModelLaunch,
  setModelChoice,
  startupCapWarning,
  tableGroups,
  validateModelSelection,
} from "../editor/model-choice.js";

function sampleModelsJson({
  rows = null,
  left_out = [],
  active = { claude: "2", codex: "2" },
  tableStatus = "ok",
  tableError = null,
} = {}) {
  const defaultRows = [
    {
      label: "table/claude/sonnet5.6",
      name: "sonnet5.6",
      harness: "claude",
      family: "claude",
      levels: ["low", "medium", "high", "xhigh", "max"],
      needs_level: false,
      account: "2",
      accounts: ["1", "2", "3"],
      model: "claude-sonnet-5-6",
      problem: null,
    },
    {
      label: "table/claude/opus5.6",
      name: "opus5.6",
      harness: "claude",
      family: "claude",
      levels: ["low", "medium", "high", "xhigh", "max"],
      needs_level: false,
      account: "2",
      accounts: ["1", "2", "3"],
      model: "claude-opus-5-6",
      problem: "Account 2 token expired",
    },
    {
      label: "table/pi/astra",
      name: "astra",
      harness: "pi",
      family: "codex",
      levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      needs_level: false,
      account: "2",
      accounts: ["1", "2"],
      model: "openai-codex-2/gpt-6.3-astra",
      problem: null,
    },
    {
      label: "table/pi/pi-neon",
      name: "pi-neon",
      harness: "pi",
      family: "google",
      levels: ["low", "medium", "high", "xhigh"],
      needs_level: false,
      account: "google",
      accounts: ["google"],
      model: "google-ai-ultra/gemini-4-neon",
      problem: null,
    },
    {
      label: "table/agy/neon",
      name: "neon",
      harness: "agy",
      family: "antigravity",
      levels: ["low", "medium", "high", "xhigh"],
      needs_level: true,
      account: "antigravity",
      accounts: ["antigravity"],
      model: "gemini-4-neon-<level>",
      problem: null,
    },
  ];
  const table = tableStatus === "ok"
    ? { version: 1, status: "ok", error: null, active, rows: rows ?? defaultRows, left_out, labels: {} }
    : tableStatus === "none"
      ? { version: 1, status: "none" }
      : { version: 1, status: "invalid", error: tableError ?? "Broken JSON" };
  return JSON.stringify({
    version: 1,
    ok: true,
    providers: {},
    table,
  });
}

test("model choice normalization, defaults, and multi-space persistence", () => {
  assert.equal(MODEL_KEY, "editor.model");
  assert.deepEqual(DEFAULT_MODEL_CHOICE, { harness: "claude", model: "sonnet5.6", thinking: "medium" });
  assert.equal(formatModelShort(null), "sonnet5.6 · medium");
  assert.equal(formatModelButtonLabel(null), "sonnet5.6 · medium ▾");

  assert.deepEqual(
    normalizeModelChoice({ harness: "pi", model: "astra", thinking: "high" }),
    { harness: "pi", model: "astra", thinking: "high" },
  );
  assert.equal(normalizeModelChoice({ harness: "shell", model: "x", thinking: "low" }), null);
  assert.equal(normalizeModelChoice({ harness: "claude", model: "../bad", thinking: "low" }), null);
  assert.equal(normalizeModelChoice({ harness: "claude", model: "sonnet5.6", thinking: "turbo" }), null);
  assert.equal(normalizeModelChoice(null), null);

  // Two spaces keep independent choices; unsafe keys and malformed entries are ignored.
  const raw = {
    "sp-a": { harness: "pi", model: "astra", thinking: "high" },
    "bad/remote": { harness: "agy", model: "neon", thinking: "low" },
    "sp-bad": { harness: "unknown", model: "x", thinking: "low" },
  };
  Object.defineProperty(raw, "__proto__", { value: { harness: "claude", model: "opus5.6", thinking: "max" }, enumerable: true });
  const clean = readModelMap(raw);
  assert.deepEqual(clean, { "sp-a": { harness: "pi", model: "astra", thinking: "high" } });

  assert.deepEqual(modelChoiceFor(clean, "sp-a"), { harness: "pi", model: "astra", thinking: "high" });
  assert.deepEqual(modelChoiceFor(clean, "sp-b"), DEFAULT_MODEL_CHOICE);
  assert.deepEqual(modelChoiceFor(clean, "__proto__"), DEFAULT_MODEL_CHOICE);

  const updated = setModelChoice(clean, "sp-b", { harness: "agy", model: "neon", thinking: "xhigh" });
  assert.deepEqual(updated, {
    "sp-a": { harness: "pi", model: "astra", thinking: "high" },
    "sp-b": { harness: "agy", model: "neon", thinking: "xhigh" },
  });
  assert.equal(setModelChoice(updated, "remote/sp", { harness: "claude", model: "sonnet5.6", thinking: "low" }), null);
  assert.equal(setModelChoice(updated, "sp-a", { harness: "bad", model: "x", thinking: "low" }), null);
});

test("editor.caps normalization clamps positive finite integers and falls back per field", () => {
  assert.equal(CAPS_KEY, "editor.caps");
  assert.deepEqual(normalizeCaps(null), DEFAULT_CAPS);
  assert.deepEqual(normalizeCaps({}), DEFAULT_CAPS);
  assert.deepEqual(
    normalizeCaps({
      small: 25000.9,
      medium: -10,
      large: Number.POSITIVE_INFINITY,
      chat: "75000",
    }),
    {
      small: 25000,
      medium: DEFAULT_CAPS.medium,
      large: DEFAULT_CAPS.large,
      chat: DEFAULT_CAPS.chat,
    },
  );
  assert.deepEqual(
    normalizeCaps({ small: 0, medium: 0.5, large: MAX_CAP + 999, chat: 1 }),
    {
      small: DEFAULT_CAPS.small,
      medium: DEFAULT_CAPS.medium,
      large: MAX_CAP,
      chat: 1,
    },
  );

  const caps = readCaps((key) => (key === CAPS_KEY ? { small: 12000 } : null));
  assert.equal(caps.small, 12000);
  assert.equal(caps.chat, DEFAULT_CAPS.chat);

  assert.equal(startupCapWarning("claude", 50000), null);
  assert.match(startupCapWarning("pi", 50000), /28k.*50k/);
  assert.match(startupCapWarning("agy", 50000), /40k.*50k/);
  assert.equal(startupCapWarning("agy", 150000), null);
});

test("loadLocalModels uses execHelper with fallback and classifies missing/invalid/unsupported states", async () => {
  const calls = [];
  const res = await loadLocalModels({
    execFn: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === DEFAULT_HELPER) {
        throw new Error(`cannot run ${DEFAULT_HELPER}: No such file or directory (os error 2)`);
      }
      return { code: 0, stdout: sampleModelsJson(), stderr: "" };
    },
  });
  assert.deepEqual(calls, [
    [DEFAULT_HELPER, ["--models"]],
    [FALLBACK_HELPER, ["--models"]],
  ]);
  assert.equal(res.table.status, "ok");
  assert.equal(res.loading, false);
  assert.equal(modelTableStatus(res), null);

  // Both default and fallback missing.
  const missing = await loadLocalModels({
    execFn: async (cmd) => {
      throw new Error(`cannot run ${cmd}: No such file or directory (os error 2)`);
    },
  });
  assert.equal(missing.status, "missing");
  const missingStatus = modelTableStatus(missing);
  assert.equal(missingStatus.error, true);
  assert.match(missingStatus.text, /herdr-role-set/);

  // Table none / invalid / unsupported.
  const noneRes = await loadLocalModels({
    execFn: async () => ({ code: 0, stdout: sampleModelsJson({ tableStatus: "none" }), stderr: "" }),
  });
  assert.match(modelTableStatus(noneRes).text, /No model table/i);

  const invalidRes = await loadLocalModels({
    execFn: async () => ({ code: 0, stdout: sampleModelsJson({ tableStatus: "invalid", tableError: "Duplicate row" }), stderr: "" }),
  });
  assert.equal(modelTableStatus(invalidRes).error, true);
  assert.match(modelTableStatus(invalidRes).text, /Duplicate row/);

  const unsupRes = await loadLocalModels({
    execFn: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, ok: true, providers: {} }), stderr: "" }),
  });
  assert.match(modelTableStatus(unsupRes).text, /no model table/i);

  // Loading state preserves usable table while refreshing.
  const refreshing = loadingMachineModels(res);
  assert.equal(refreshing.loading, true);
  assert.equal(refreshing.table.status, "ok");
  const firstLoad = loadingMachineModels(idleMachineModels());
  assert.equal(modelTableStatus(firstLoad).loading, true);
});

test("buildModelPicker matches tableGroups, dims disallowed and leftOut rows, notes agy, and flags missing saved choice", () => {
  const parsed = parseModelsOutput({
    code: 0,
    stdout: sampleModelsJson({
      rows: [
        {
          label: "table/claude/sonnet5.6",
          name: "sonnet5.6",
          harness: "claude",
          family: "claude",
          levels: ["low", "medium", "high", "xhigh", "max"],
          needs_level: false,
          account: "2",
          accounts: ["1", "2", "3"],
          model: "claude-sonnet-5-6",
          problem: null,
        },
        {
          label: "table/claude/opus5.6",
          name: "opus5.6",
          harness: "claude",
          family: "claude",
          levels: ["low", "medium", "high", "xhigh", "max"],
          needs_level: false,
          account: "2",
          accounts: ["1", "2", "3"],
          model: "claude-opus-5-6",
          problem: "Account 2 token expired",
        },
        {
          label: "table/pi/no-levels",
          name: "no-levels",
          harness: "pi",
          family: "codex",
          levels: ["off"],
          needs_level: true,
          account: "2",
          accounts: ["1", "2"],
          model: "openai-codex-2/no-levels",
          problem: null,
        },
        {
          label: "table/agy/neon",
          name: "neon",
          harness: "agy",
          family: "antigravity",
          levels: ["low", "medium", "high", "xhigh"],
          needs_level: true,
          account: "antigravity",
          accounts: ["antigravity"],
          model: "gemini-4-neon-<level>",
          problem: null,
        },
      ],
      left_out: [
        { name: "blocked-agy", harness: "agy", cause: "Plan does not allow this model" },
      ],
    }),
    stderr: "",
  });

  const picker = buildModelPicker(DEFAULT_MODEL_CHOICE, parsed);
  assert.equal(picker.status, null);
  assert.equal(picker.savedMissing, null);
  assert.deepEqual(
    picker.groups.map((g) => g.family),
    tableGroups(parsed).map((g) => g.family),
  );

  // Claude row: multi-account meta + max offered.
  const sonnet = picker.groups[0].rows[0];
  assert.equal(sonnet.allowed, true);
  assert.equal(sonnet.selected, true);
  assert.equal(sonnet.meta, "claude · 2");
  assert.equal(sonnet.account, "2");
  assert.deepEqual(sonnet.levels.map((l) => l.level), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(sonnet.note, null);

  // Problem row is dimmed with reason.
  const opus = picker.groups[0].rows[1];
  assert.equal(opus.allowed, false);
  assert.equal(opus.reason, "Account 2 token expired");

  // Row with 0 offered levels is dimmed with reason.
  const noLevels = picker.groups[1].rows[0];
  assert.equal(noLevels.allowed, false);
  assert.match(noLevels.reason, /thinking level/i);

  // agy row includes the required warning note.
  const agyNeon = picker.groups[2].rows[0];
  assert.equal(agyNeon.allowed, true);
  assert.equal(agyNeon.note, AGY_WARNING_NOTE);
  assert.deepEqual(agyNeon.levels.map((l) => l.level), ["low", "medium", "high", "xhigh"]);

  // leftOut row is preserved with cause and agy warning note.
  assert.equal(picker.leftOut.length, 1);
  assert.equal(picker.leftOut[0].allowed, false);
  assert.equal(picker.leftOut[0].reason, "Plan does not allow this model");
  assert.equal(picker.leftOut[0].note, AGY_WARNING_NOTE);

  // Saved choice absent from table is surfaced with reason.
  const missingPicker = buildModelPicker({ harness: "agy", model: "blocked-agy", thinking: "high" }, parsed);
  assert.ok(missingPicker.savedMissing);
  assert.equal(missingPicker.savedMissing.reason, "Plan does not allow this model");

  const unknownPicker = buildModelPicker({ harness: "pi", model: "old-model", thinking: "medium" }, parsed);
  assert.ok(unknownPicker.savedMissing);
  assert.match(unknownPicker.savedMissing.reason, /not in the model table/i);

  // A stored name of an earlier model table (sonnet5.5) stays shown, marked as missing, and does not launch.
  const stored = modelChoiceFor({ sp: { harness: "claude", model: "sonnet5.5", thinking: "medium" } }, "sp");
  const storedPicker = buildModelPicker(stored, parsed);
  assert.equal(storedPicker.savedMissing.name, "sonnet5.5");
  assert.match(storedPicker.savedMissing.reason, /not in the model table/i);
  assert.equal(resolveModelLaunch(stored, parsed).ok, false);
});

test("resolveModelLaunch resolves claude multi/single account, pi provider prefix, agy <level>, and rejects disallowed choices", () => {
  const parsed = parseModelsOutput({
    code: 0,
    stdout: sampleModelsJson({
      rows: [
        {
          label: "table/claude/sonnet5.6",
          name: "sonnet5.6",
          harness: "claude",
          family: "claude",
          levels: ["low", "medium", "high", "xhigh", "max"],
          needs_level: false,
          account: "2",
          accounts: ["1", "2", "3"],
          model: "claude-sonnet-5-6",
          problem: null,
        },
        {
          label: "table/claude/haiku-single",
          name: "haiku-single",
          harness: "claude",
          family: "claude",
          levels: ["low", "medium"],
          needs_level: false,
          account: "default",
          accounts: ["default"],
          model: "claude-haiku-5-5",
          problem: null,
        },
        {
          label: "table/claude/broken",
          name: "broken",
          harness: "claude",
          family: "claude",
          levels: ["low", "medium"],
          needs_level: false,
          account: "2",
          accounts: ["1", "2"],
          model: "claude-opus-5-6",
          problem: "Missing credentials",
        },
        {
          label: "table/pi/astra",
          name: "astra",
          harness: "pi",
          family: "codex",
          levels: ["low", "medium", "high", "xhigh"],
          needs_level: false,
          account: "2",
          accounts: ["1", "2"],
          model: "openai-codex-2/gpt-6.3-astra",
          problem: null,
        },
        {
          label: "table/agy/neon",
          name: "neon",
          harness: "agy",
          family: "antigravity",
          levels: ["low", "medium", "high", "xhigh"],
          needs_level: true,
          account: "antigravity",
          accounts: ["antigravity"],
          model: "gemini-4-neon-<level>",
          problem: null,
        },
      ],
      left_out: [{ name: "gone", harness: "pi", cause: "Removed by host" }],
    }),
    stderr: "",
  });

  // Multi-account claude -> launcher claude2
  const claudeMulti = resolveModelLaunch({ harness: "claude", model: "sonnet5.6", thinking: "medium" }, parsed);
  assert.deepEqual(claudeMulti, {
    ok: true,
    harness: "claude",
    name: "sonnet5.6",
    model: "claude-sonnet-5-6",
    thinking: "medium",
    account: "2",
    launcher: "claude2",
    problem: null,
    reason: null,
  });

  // Single-account claude -> launcher claude
  const claudeSingle = resolveModelLaunch({ harness: "claude", model: "haiku-single", thinking: "low" }, parsed);
  assert.equal(claudeSingle.ok, true);
  assert.equal(claudeSingle.launcher, "claude");
  assert.equal(claudeSingle.account, null);

  // pi -> launcher pi, model carries provider prefix
  const piLaunch = resolveModelLaunch({ harness: "pi", model: "astra", thinking: "high" }, parsed);
  assert.deepEqual(piLaunch, {
    ok: true,
    harness: "pi",
    name: "astra",
    model: "openai-codex-2/gpt-6.3-astra",
    thinking: "high",
    account: "2",
    launcher: "pi",
    problem: null,
    reason: null,
  });

  // agy -> launcher agy, <level> substituted
  const agyLaunch = resolveModelLaunch({ harness: "agy", model: "neon", thinking: "xhigh" }, parsed);
  assert.deepEqual(agyLaunch, {
    ok: true,
    harness: "agy",
    name: "neon",
    model: "gemini-4-neon-xhigh",
    thinking: "xhigh",
    account: null,
    launcher: "agy",
    problem: null,
    reason: null,
  });

  // Problem row rejected
  const broken = resolveModelLaunch({ harness: "claude", model: "broken", thinking: "low" }, parsed);
  assert.equal(broken.ok, false);
  assert.equal(broken.problem, "Missing credentials");
  assert.equal(broken.reason, "Missing credentials");

  // Disallowed thinking level rejected
  const badLevel = resolveModelLaunch({ harness: "agy", model: "neon", thinking: "max" }, parsed);
  assert.equal(badLevel.ok, false);
  assert.match(badLevel.reason, /Thinking level max/);

  // leftOut row rejected with cause
  const leftOut = resolveModelLaunch({ harness: "pi", model: "gone", thinking: "medium" }, parsed);
  assert.equal(leftOut.ok, false);
  assert.equal(leftOut.reason, "Removed by host");

  // Unloaded table rejected cleanly
  const unloaded = resolveModelLaunch(DEFAULT_MODEL_CHOICE, idleMachineModels());
  assert.equal(unloaded.ok, false);
  assert.ok(unloaded.reason);
});

test("buildModelPicker propagates loading during refresh and validateModelSelection enforces settled availability", () => {
  const parsed = parseModelsOutput({
    code: 0,
    stdout: sampleModelsJson({
      left_out: [{ name: "removed-model", harness: "pi", cause: "Removed by host policy" }],
    }),
    stderr: "",
  });

  // Retained table during Refresh must report loading: true and refreshing status banner.
  const refreshing = loadingMachineModels(parsed);
  const refreshPicker = buildModelPicker(DEFAULT_MODEL_CHOICE, refreshing);
  assert.equal(refreshPicker.loading, true);
  assert.equal(refreshPicker.status?.loading, true);
  assert.equal(refreshPicker.status?.error, false);
  assert.match(refreshPicker.status?.text ?? "", /refreshing/i);
  assert.ok(refreshPicker.groups.length > 0);

  // Selection refused while refresh is in flight.
  const duringRefresh = validateModelSelection(
    { harness: "claude", model: "sonnet5.6", thinking: "medium" },
    refreshing,
  );
  assert.equal(duringRefresh.ok, false);
  assert.match(duringRefresh.error, /refreshing/i);

  // Settled valid selection succeeds.
  const settledOk = validateModelSelection(
    { harness: "pi", model: "astra", thinking: "high" },
    parsed,
  );
  assert.equal(settledOk.ok, true);
  assert.deepEqual(settledOk.choice, { harness: "pi", model: "astra", thinking: "high" });

  // Problem row refused.
  const problemSel = validateModelSelection(
    { harness: "claude", model: "opus5.6", thinking: "medium" },
    parsed,
  );
  assert.equal(problemSel.ok, false);
  assert.match(problemSel.error, /token expired/i);

  // Removed / leftOut row refused with cause.
  const leftOutSel = validateModelSelection(
    { harness: "pi", model: "removed-model", thinking: "medium" },
    parsed,
  );
  assert.equal(leftOutSel.ok, false);
  assert.equal(leftOutSel.error, "Removed by host policy");

  // Level not offered by picker ("off" on pi/astra) refused for new selection,
  // even though resolveModelLaunch still accepts an already-saved level in row.levels.
  const unofferedSel = validateModelSelection(
    { harness: "pi", model: "astra", thinking: "off" },
    parsed,
  );
  assert.equal(unofferedSel.ok, false);
  assert.match(unofferedSel.error, /not offered/i);
  assert.equal(resolveModelLaunch({ harness: "pi", model: "astra", thinking: "off" }, parsed).ok, true);

  // Disallowed level refused.
  const badLevelSel = validateModelSelection(
    { harness: "agy", model: "neon", thinking: "max" },
    parsed,
  );
  assert.equal(badLevelSel.ok, false);
  assert.match(badLevelSel.error, /Thinking level max/);
});
