// Fixtures of the model table of the helper (`--models` field `table`), shared by the table tests.
// Neutral rows only: no host name, no account name of a person, no home path.
import { parseModelsOutput } from "../../_lib/role-set-runner.js";

export function tableRow(overrides = {}) {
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

// A table of the shape that the helper gives (DESIGN.md section 4), with neutral rows only.
export function tableField(overrides = {}) {
  return {
    version: 1,
    status: "ok",
    error: null,
    active: { claude: "2", codex: "2" },
    rows: [
      tableRow({ label: "table/claude/opus5.5", name: "opus5.5", harness: "claude", family: "claude", levels: ["low", "medium", "high", "xhigh", "max"], accounts: ["1", "2", "3"], model: "claude-opus-5-5" }),
      tableRow(),
      tableRow({ label: "table/pi/pi-neon", name: "pi-neon", family: "google", account: "google", accounts: ["google"], model: "google-ai-ultra/gemini-4-neon" }),
      tableRow({ label: "table/agy/neon", name: "neon", harness: "agy", family: "antigravity", levels: ["low", "medium", "high", "xhigh"], needs_level: true, account: "antigravity", accounts: ["antigravity"], model: "gemini-4-neon-<level>" }),
      tableRow({ label: "table/agy/agy-opus5.5", name: "agy-opus5.5", harness: "agy", family: "antigravity", levels: ["low", "medium", "high"], needs_level: true, account: "antigravity", accounts: ["antigravity"], model: "claude-opus-5-5-<level>" }),
    ],
    left_out: [],
    labels: {
      "claude/opus": { harness: "claude", exact: "claude-opus-5-5", row: "table/claude/opus5.5", levels: ["low", "medium", "high", "xhigh", "max"], default_level: null, cause: null },
      "codex/astra": { harness: "pi", exact: "openai-codex/gpt-6.3-astra", row: "table/pi/astra", levels: ["low", "medium", "high", "xhigh", "max"], default_level: null, cause: null },
      "google/neon": { harness: "pi", exact: "google-ai-ultra/gemini-4-neon", row: "table/pi/pi-neon", levels: ["low", "medium", "high", "xhigh"], default_level: null, cause: null },
      "agy/neon": { harness: "agy", exact: "gemini-4-neon-<level>", row: "table/agy/neon", levels: ["low", "medium", "high", "xhigh"], default_level: "high", cause: null },
      "codex/terra": { harness: "pi", exact: "openai-codex/gpt-6.1-terra", row: null, levels: [], default_level: null, cause: "no row has the model openai-codex/gpt-6.1-terra" },
    },
    ...overrides,
  };
}

/** Pass as `table` for an answer of a helper from before the table (no `table` field). */
export const NO_TABLE = Symbol("no table");

export function modelsAnswer(table = tableField(), extra = {}) {
  const value = {
    version: 1,
    ok: true,
    providers: { copilot: { models: ["copilot/gpt-6.2-sol"], thinking: ["minimal", "low", "medium", "high", "xhigh", "max"] } },
    ...extra,
  };
  if (table !== NO_TABLE) value.table = table;
  return value;
}

/** A parsed `--models` answer (the per-machine models entry of the runner) with the table. */
export function machineModelsWith(table = tableField()) {
  const out = parseModelsOutput({ code: 0, stdout: `${JSON.stringify(modelsAnswer(table))}\n`, stderr: "" });
  return { ...out, loading: false };
}
