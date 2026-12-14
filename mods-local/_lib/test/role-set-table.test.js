// node --test mods-local/_lib/test/role-set-table.test.js
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_TABLE_ROWS,
  MAX_TABLE_LABELS,
  isTableLabel,
  parseTableField,
  tableLabelParts,
} from "../role-set-table.js";

// Each fixed label with the harness that the helper starts for it.
const FIXED = { "claude/opus": "claude", "codex/astra": "pi", "agy/neon": "agy", "google/neon": "pi", "codex/sol": "pi" };

function row(overrides = {}) {
  return {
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
    ...overrides,
  };
}

function neonRow(overrides = {}) {
  return row({
    label: "table/agy/neon",
    name: "neon",
    harness: "agy",
    family: "antigravity",
    levels: ["low", "medium", "high", "xhigh"],
    needs_level: true,
    account: "antigravity",
    accounts: ["antigravity"],
    model: "gemini-4-neon-<level>",
    ...overrides,
  });
}

function table(overrides = {}) {
  return {
    version: 1,
    status: "ok",
    error: null,
    active: { claude: "2", codex: "2" },
    rows: [row(), neonRow()],
    left_out: [],
    labels: {
      "codex/astra": { harness: "pi", exact: "openai-codex/gpt-6.3-astra", row: "table/pi/astra", levels: ["low", "medium", "high", "xhigh", "max"], default_level: null, cause: null },
      "agy/neon": { harness: "agy", exact: "gemini-4-neon-<level>", row: "table/agy/neon", levels: ["low", "medium", "high", "xhigh"], default_level: "high", cause: null },
    },
    ...overrides,
  };
}

test("table labels have the form table/<harness>/<name> and nothing else", () => {
  assert.equal(isTableLabel("table/pi/astra"), true);
  assert.equal(isTableLabel("table/claude/opus5.5"), true);
  assert.deepEqual(tableLabelParts("table/agy/agy-sonnet5.5"), { harness: "agy", name: "agy-sonnet5.5" });
  for (const bad of ["codex/astra", "table/pi", "table//astra", "table/Pi/astra", "table/pi/as tra", "table/pi/a/b", `table/pi/${"a".repeat(65)}`, "table/1pi/astra", null, 7]) {
    assert.equal(isTableLabel(bad), false, String(bad));
  }
});

test("parseTableField reads a valid table: rows in order, active, labels", () => {
  const out = parseTableField(table(), FIXED);
  assert.equal(out.status, "ok");
  assert.equal(out.error, null);
  assert.deepEqual(out.active, { claude: "2", codex: "2" });
  assert.deepEqual(out.rows.map((r) => r.label), ["table/pi/astra", "table/agy/neon"]);
  assert.deepEqual(out.rows[0], {
    label: "table/pi/astra",
    name: "astra",
    harness: "pi",
    family: "codex",
    levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    needsLevel: false,
    account: "2",
    accounts: ["1", "2"],
    model: "openai-codex-2/gpt-6.3-astra",
    problem: null,
  });
  assert.equal(out.rows[1].needsLevel, true);
  assert.deepEqual(out.labels["codex/astra"], { harness: "pi", exact: "openai-codex/gpt-6.3-astra", row: "table/pi/astra", levels: ["low", "medium", "high", "xhigh", "max"], defaultLevel: null, cause: null });
  assert.equal(out.labels["agy/neon"].defaultLevel, "high");
});

test("parseTableField gives each status: none, invalid, unsupported, error", () => {
  const none = parseTableField({ version: 1, status: "none", error: null, active: {}, rows: [], left_out: [], labels: {} }, FIXED);
  assert.equal(none.status, "none");
  assert.deepEqual(none.rows, []);
  const invalid = parseTableField({ version: 1, status: "invalid", error: `rows[3]: bad\nsecond line ${"x".repeat(400)}`, rows: [row()] }, FIXED);
  assert.equal(invalid.status, "invalid");
  assert.equal(invalid.error, "rows[3]: bad");
  assert.deepEqual(invalid.rows, []);
  assert.ok(parseTableField({ version: 1, status: "invalid" }, FIXED).error);
  // A long text is clipped to at most 300 units, on a character boundary, with no lone surrogate.
  const long = parseTableField({ version: 1, status: "invalid", error: `\uD800${"y".repeat(298)}🚀!${"y".repeat(100)}` }, FIXED);
  assert.ok(long.error.length <= 300);
  assert.ok(long.error.isWellFormed());
  assert.equal(parseTableField(undefined, FIXED).status, "unsupported");
  for (const bad of [null, "table", 3, [], { version: 2, status: "ok", rows: [] }, { version: 1, status: "maybe", rows: [] }, { version: 1, status: "ok" }, { version: 1, status: "ok", rows: {} }]) {
    const out = parseTableField(bad, FIXED);
    assert.equal(out.status, "error", JSON.stringify(bad));
    assert.ok(out.error);
    assert.deepEqual(out.rows, []);
    assert.deepEqual(out.labels, {});
  }
});

test("parseTableField skips each bad row on its own and keeps the good ones", () => {
  const badRows = [
    null,
    "table/pi/astra",
    row({ label: "table/pi/other" }),
    row({ harness: "Pi", label: "table/Pi/astra" }),
    row({ name: "as tra", label: "table/pi/as tra" }),
    row({ family: "co dex" }),
    row({ needs_level: "no" }),
    row({ levels: "low" }),
    row({ accounts: "1" }),
    row({ account: "3" }),
    row({ model: "openai-codex-2/gpt\n-6.3-astra" }),
    row({ model: " spaced " }),
    row({ model: "m".repeat(301) }),
    row({ problem: 5 }),
  ];
  const good = row({ label: "table/pi/sol", name: "sol", model: "openai-codex-2/gpt-6.2-sol", levels: ["low", "ultra", 3, "low", "max"], problem: "account 2: no quota\nsecond" });
  const out = parseTableField(table({ rows: [...badRows, good, row({ label: "table/pi/sol", name: "sol", model: "x" })] }), FIXED);
  assert.equal(out.status, "ok");
  assert.deepEqual(out.rows.map((r) => r.label), ["table/pi/sol"]);
  assert.deepEqual(out.rows[0].levels, ["low", "max"]);
  assert.equal(out.rows[0].problem, "account 2: no quota");
  assert.equal(out.rows[0].model, "openai-codex-2/gpt-6.2-sol");
});

test("parseTableField caps rows and labels, and ignores labels that are unknown or name no row", () => {
  const many = Array.from({ length: MAX_TABLE_ROWS + 40 }, (_, i) => row({ label: `table/pi/r${i}`, name: `r${i}` }));
  const capped = parseTableField(table({ rows: many, labels: {} }), FIXED);
  assert.equal(capped.rows.length, MAX_TABLE_ROWS);
  assert.equal(capped.rows[MAX_TABLE_ROWS - 1].name, `r${MAX_TABLE_ROWS - 1}`);

  // An own `__proto__` key, as JSON.parse gives it from a helper answer.
  const labels = Object.assign(JSON.parse('{"__proto__":{"harness":"pi","exact":"x","row":null,"levels":[],"default_level":null,"cause":null}}'), {
    "codex/astra": { harness: "pi", exact: "openai-codex/gpt-6.3-astra", row: "table/pi/gone", levels: ["low"], default_level: null, cause: null },
    "codex/sol": { harness: "pi", exact: "openai-codex/gpt-6.2-sol", row: null, levels: ["low"], default_level: null, cause: "no row has the model openai-codex/gpt-6.2-sol\nmore" },
    "google/neon": { harness: "agy", exact: "google-ai-ultra/gemini-4-neon", row: "table/pi/astra", levels: [], default_level: null, cause: null },
    "agy/neon": { harness: "agy", exact: "gemini-4-neon-<level>", row: "table/agy/neon", levels: ["low"], default_level: "ultra", cause: null },
    "claude/opus": { harness: "claude", exact: "claude\nopus", row: null, levels: [], default_level: null, cause: null },
    "copilot/x": { harness: "pi", exact: "github-copilot/x", row: null, levels: [], default_level: null, cause: null },
  });
  const out = parseTableField(table({ labels }), FIXED);
  assert.deepEqual(Object.keys(out.labels), ["codex/sol"]);
  assert.deepEqual(out.labels["codex/sol"], { harness: "pi", exact: "openai-codex/gpt-6.2-sol", row: null, levels: [], defaultLevel: null, cause: "no row has the model openai-codex/gpt-6.2-sol" });

  const manyFixed = Array.from({ length: MAX_TABLE_LABELS + 10 }, (_, i) => `codex/l${i}`);
  const manyLabels = Object.fromEntries(manyFixed.map((k) => [k, { harness: "pi", exact: `openai-codex/${k}`, row: null, levels: [], default_level: null, cause: null }]));
  const manyHarness = Object.fromEntries(manyFixed.map((k) => [k, "pi"]));
  assert.equal(Object.keys(parseTableField(table({ labels: manyLabels }), manyHarness).labels).length, MAX_TABLE_LABELS);
});

test("parseTableField keeps only safe active entries and readable left_out entries", () => {
  const out = parseTableField(table({
    active: { claude: "2", codex: 2, "bad key": "1", google: "go ogle" },
    left_out: [{ name: "two words", harness: "pi", cause: "a name with a space cannot go into roles=" }, "x", { name: "", harness: "pi" }],
  }), FIXED);
  assert.deepEqual(out.active, { claude: "2" });
  assert.deepEqual(out.leftOut, [{ name: "two words", harness: "pi", cause: "a name with a space cannot go into roles=" }]);
  assert.deepEqual(parseTableField(table({ active: [], left_out: {} , labels: [] }), FIXED).active, {});
});
