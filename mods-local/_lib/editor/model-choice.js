// model-choice.js: pure model selection, table mapping, launch resolution, and token caps
// for the editor's Model button (spec section 5) and runner (spec section 6).
// Reuses ../role-set-table.js and ../role-set-runner.js; never reads any model table file directly.
// No "herdr" or "gpui-kit" imports so Node tests load this module directly.

import {
  TABLE_LEVELS,
  emptyTable,
  familyProvider,
  rowMeta,
  rowTooltip,
  tableGroups,
  tableStatusLine,
  usableTable,
} from "../role-set-table.js";
import {
  DEFAULT_HELPER,
  FALLBACK_HELPER,
  MODELS_TIMEOUT_MS,
  execHelper,
  isMissingHelperError,
  offeredLevelsFor,
  parseModelsOutput,
  sanitizeErrorLine,
} from "../role-set-runner.js";

export {
  DEFAULT_HELPER,
  FALLBACK_HELPER,
  MODELS_TIMEOUT_MS,
  emptyTable,
  execHelper,
  familyProvider,
  offeredLevelsFor,
  parseModelsOutput,
  rowMeta,
  rowTooltip,
  tableGroups,
  tableStatusLine,
  usableTable,
};

/** Shared key holding `{ <space key>: { harness, model, thinking } }`. */
export const MODEL_KEY = "editor.model";

/** Shared key holding `{ small, medium, large, chat }` token caps. */
export const CAPS_KEY = "editor.caps";

/** Harnesses that the editor runner supports. */
export const SUPPORTED_HARNESSES = Object.freeze(["claude", "pi", "agy"]);
const SUPPORTED_HARNESS_SET = new Set(SUPPORTED_HARNESSES);

/** Default per-space model choice when unset or invalid. */
export const DEFAULT_MODEL_CHOICE = Object.freeze({
  harness: "claude",
  model: "sonnet5.6",
  thinking: "medium",
});

/** Default token caps per mode (`large` is per pane). */
export const DEFAULT_CAPS = Object.freeze({
  small: 50000,
  medium: 150000,
  large: 200000,
  chat: 75000,
});

/** Upper bound for clamped token caps. */
export const MAX_CAP = 10_000_000;

/** Warning note shown on `agy` rows in the model picker (spec section 6). */
export const AGY_WARNING_NOTE = "agy can run commands";

/** Approximate startup token overhead per harness (spec section 6 measured baseline). */
export const STARTUP_OVERHEAD_TOKENS = Object.freeze({
  claude: 11000,
  pi: 28000,
  agy: 40000,
});

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MODEL_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ACCOUNT_TOKEN_RE = /^[A-Za-z0-9_-]{1,16}$/;
const RESOLVED_MODEL_RE = /^[A-Za-z0-9._:/-]{1,160}$/;
const LEVEL_SET = new Set(TABLE_LEVELS);
const CAP_FIELDS = Object.freeze(["small", "medium", "large", "chat"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** True for a safe local space key usable as an object property in shared storage. */
export function isValidSpaceKey(key) {
  return typeof key === "string"
    && key.length > 0
    && key.length <= 128
    && !UNSAFE_KEYS.has(key)
    && !key.includes("/")
    && !/[\0\r\n\p{Cc}]/u.test(key);
}

/** Validates and returns `{ harness, model, thinking }`, or null when invalid. */
export function normalizeModelChoice(raw) {
  if (!isPlainObject(raw)) return null;
  const { harness, model, thinking } = raw;
  if (typeof harness !== "string" || !SUPPORTED_HARNESS_SET.has(harness)) return null;
  if (typeof model !== "string" || !MODEL_NAME_RE.test(model)) return null;
  if (typeof thinking !== "string" || !LEVEL_SET.has(thinking)) return null;
  return { harness, model, thinking };
}

/** Sanitizes the raw shared `editor.model` map into `{ [spaceKey]: { harness, model, thinking } }`. */
export function readModelMap(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidSpaceKey(k)) continue;
    const choice = normalizeModelChoice(v);
    if (choice) out[k] = choice;
  }
  return out;
}

/** Effective model choice for `spaceKey`, falling back to `DEFAULT_MODEL_CHOICE`. */
export function modelChoiceFor(rawMap, spaceKey) {
  if (isValidSpaceKey(spaceKey) && isPlainObject(rawMap) && Object.hasOwn(rawMap, spaceKey)) {
    const choice = normalizeModelChoice(rawMap[spaceKey]);
    if (choice) return choice;
  }
  return { ...DEFAULT_MODEL_CHOICE };
}

/**
 * Produces the next `editor.model` shared map with `spaceKey` updated to `choice`,
 * preserving all other spaces' valid choices. Returns null if `spaceKey` or `choice` is invalid.
 */
export function setModelChoice(rawMap, spaceKey, choice) {
  if (!isValidSpaceKey(spaceKey)) return null;
  const clean = normalizeModelChoice(choice);
  if (!clean) return null;
  const next = readModelMap(rawMap);
  next[spaceKey] = clean;
  return next;
}

/**
 * Parses and normalizes `editor.caps`, clamping positive finite integers into `[1, MAX_CAP]`
 * and falling back per field to `DEFAULT_CAPS`.
 */
export function normalizeCaps(raw) {
  const out = { ...DEFAULT_CAPS };
  if (!isPlainObject(raw)) return out;
  for (const field of CAP_FIELDS) {
    if (!Object.hasOwn(raw, field)) continue;
    const value = raw[field];
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
      out[field] = Math.min(MAX_CAP, Math.trunc(value));
    }
  }
  return out;
}

/** Reads `editor.caps` from a `shared(key)` getter safely. */
export function readCaps(sharedFn) {
  try {
    return normalizeCaps(typeof sharedFn === "function" ? sharedFn(CAPS_KEY) : null);
  } catch {
    return { ...DEFAULT_CAPS };
  }
}

/**
 * Returns a short warning note when a harness's typical startup overhead exceeds half of `cap`,
 * or null otherwise (spec section 6).
 */
export function startupCapWarning(harness, cap) {
  if (typeof harness !== "string" || !Object.hasOwn(STARTUP_OVERHEAD_TOKENS, harness)) return null;
  if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) return null;
  const start = STARTUP_OVERHEAD_TOKENS[harness];
  if (start > cap / 2) {
    return `${harness} starts near ${Math.round(start / 1000)}k tokens (over half of the ${Math.round(cap / 1000)}k cap)`;
  }
  return null;
}

/** Compact display text `<model> · <thinking>` (without dropdown arrow). */
export function formatModelShort(choice) {
  const c = normalizeModelChoice(choice) ?? DEFAULT_MODEL_CHOICE;
  return `${c.model} · ${c.thinking}`;
}

/** Model button label `<model> · <thinking> ▾`. */
export function formatModelButtonLabel(choice) {
  return `${formatModelShort(choice)} ▾`;
}

/** Initial unloaded state for the local machine's model table. */
export function idleMachineModels() {
  return {
    ok: false,
    status: "idle",
    known: false,
    loading: false,
    models: [],
    thinking: [],
    error: null,
    table: emptyTable("idle"),
  };
}

/** Marks a machineModels record as loading, keeping any already usable table visible while refreshing. */
export function loadingMachineModels(prev = null) {
  if (usableTable(prev)) {
    return { ...prev, loading: true };
  }
  return {
    ...idleMachineModels(),
    loading: true,
  };
}

/**
 * Queries `herdr-role-set --models` (with fallback to `.local/bin/herdr-role-set`) via `execHelper`
 * and parses the untrusted answer with `parseModelsOutput`. Never rejects.
 */
export async function loadLocalModels({ execFn, helper = DEFAULT_HELPER, timeout = MODELS_TIMEOUT_MS } = {}) {
  if (typeof execFn !== "function") {
    return {
      ok: false,
      status: "error",
      known: false,
      loading: false,
      models: [],
      thinking: [],
      error: "Helper runner is unavailable",
      table: emptyTable("error", "Helper runner is unavailable"),
    };
  }
  try {
    const result = await execHelper(execFn, helper, ["--models"], { timeout });
    const parsed = parseModelsOutput(result);
    return { ...parsed, loading: false };
  } catch (err) {
    const missing = isMissingHelperError(err, helper)
      || (helper === DEFAULT_HELPER && isMissingHelperError(err, FALLBACK_HELPER));
    const msg = missing
      ? `Helper ${helper} not found on PATH`
      : (sanitizeErrorLine(err?.message ?? String(err)) || `Could not run ${helper}`);
    return {
      ok: false,
      status: missing ? "missing" : "error",
      known: false,
      loading: false,
      models: [],
      thinking: [],
      error: msg,
      table: emptyTable("error", msg),
    };
  }
}

/**
 * Status/error banner for the local machine's model table, or null when a usable table is loaded.
 * Reuses `tableStatusLine` and preserves specific missing/exec failure reasons.
 */
export function modelTableStatus(machineModels) {
  if (usableTable(machineModels)) return null;
  if (machineModels?.loading) {
    return { text: "Loading the model table…", error: false, loading: true };
  }
  if (machineModels?.status === "missing") {
    return {
      text: machineModels.error || "Helper herdr-role-set not found on PATH",
      error: true,
      loading: false,
    };
  }
  const base = tableStatusLine(machineModels, null);
  if (machineModels?.table?.status === "error") {
    const specific = sanitizeErrorLine(machineModels.error || machineModels.table.error || "");
    return {
      text: specific || base?.text || "Could not read the model table of this computer",
      error: true,
      loading: false,
    };
  }
  if (base) return base;
  return { text: "Model table not loaded yet", error: false, loading: false };
}

function defaultLevelForRow(offered, preferred) {
  if (typeof preferred === "string" && offered.includes(preferred)) return preferred;
  if (offered.includes("medium")) return "medium";
  return offered[0] ?? null;
}

/**
 * Builds the view model for the Model button popup from the current choice and live `machineModels`:
 * - `groups`: same family groups and row order as Role models (`tableGroups`)
 * - `leftOut`: rows omitted by the helper on this machine, dimmed with their `cause`
 * - `savedMissing`: present when the saved choice is not in the live table
 * - `status`: helper/table status banner when no usable table is available
 */
export function buildModelPicker(choice, machineModels) {
  const selected = normalizeModelChoice(choice) ?? { ...DEFAULT_MODEL_CHOICE };
  const status = modelTableStatus(machineModels);
  const table = usableTable(machineModels);
  if (!table) {
    return {
      choice: selected,
      status,
      loading: Boolean(status?.loading),
      accounts: null,
      savedMissing: null,
      groups: [],
      leftOut: [],
    };
  }

  let matchedSelected = false;
  const groups = tableGroups(machineModels).map((group) => {
    const provider = familyProvider(group.family);
    const rows = group.rows.map((row) => {
      const offered = offeredLevelsFor(row.label, machineModels).filter((lvl) => lvl !== "Any");
      const supportedHarness = SUPPORTED_HARNESS_SET.has(row.harness);
      let reason = null;
      if (!supportedHarness) {
        reason = `Harness ${row.harness} is not supported`;
      } else if (row.problem) {
        reason = row.problem;
      } else if (offered.length === 0) {
        reason = "No supported thinking level";
      }
      const allowed = reason === null;
      const isSelected = selected.harness === row.harness && selected.model === row.name;
      if (isSelected) matchedSelected = true;

      const levels = offered.map((level) => ({
        level,
        selected: isSelected && selected.thinking === level,
        allowed: allowed && row.levels.includes(level),
        outside: false,
      }));
      if (isSelected && !offered.includes(selected.thinking)) {
        levels.push({
          level: selected.thinking,
          selected: true,
          allowed: false,
          outside: true,
        });
      }

      const baseTip = rowTooltip(row, table);
      const tip = reason && !row.problem ? `${reason}. ${baseTip}` : baseTip;
      return {
        label: row.label,
        name: row.name,
        harness: row.harness,
        family: row.family,
        provider,
        model: row.model,
        account: row.accounts.length > 1 ? row.account : null,
        accounts: row.accounts,
        meta: rowMeta(row),
        problem: row.problem,
        allowed,
        reason,
        note: row.harness === "agy" ? AGY_WARNING_NOTE : null,
        selected: isSelected,
        defaultLevel: allowed ? defaultLevelForRow(offered, selected.thinking) : null,
        levels,
        tip,
      };
    });
    return { family: group.family, provider, rows };
  });

  const leftOut = table.leftOut.map((item) => ({
    name: item.name,
    harness: item.harness,
    allowed: false,
    leftOut: true,
    reason: item.cause || "Not available on this machine",
    note: item.harness === "agy" ? AGY_WARNING_NOTE : null,
    selected: selected.harness === item.harness && selected.model === item.name,
  }));

  let savedMissing = null;
  if (!matchedSelected) {
    const lo = table.leftOut.find((item) => item.harness === selected.harness && item.name === selected.model);
    savedMissing = {
      harness: selected.harness,
      name: selected.model,
      thinking: selected.thinking,
      reason: lo?.cause || "Not in the model table of this machine",
      note: selected.harness === "agy" ? AGY_WARNING_NOTE : null,
    };
  }

  const activeEntries = Object.entries(table.active);
  const accounts = activeEntries.length
    ? `Accounts: ${activeEntries.map(([fam, acc]) => `${fam} ${acc}`).join(" · ")}`
    : null;

  const refreshing = Boolean(machineModels?.loading);
  return {
    choice: selected,
    status: refreshing ? { text: "Refreshing the model table…", error: false, loading: true } : null,
    loading: refreshing,
    accounts,
    savedMissing,
    groups,
    leftOut,
  };
}

/**
 * Validates a new picker selection against the latest settled model table.
 * Refuses while refreshing/loading, when the table is unavailable, or when the
 * row or thinking level is no longer allowed/offered.
 */
export function validateModelSelection(choice, machineModels) {
  if (machineModels?.loading) {
    return { ok: false, error: "Model table is refreshing; wait for refresh to finish" };
  }
  const resolved = resolveModelLaunch(choice, machineModels);
  if (!resolved.ok) {
    return { ok: false, error: resolved.reason || "Model choice is not available on this machine" };
  }
  const table = usableTable(machineModels);
  const row = table?.rows.find((r) => r.harness === resolved.harness && r.name === resolved.name);
  const offered = row ? offeredLevelsFor(row.label, machineModels).filter((lvl) => lvl !== "Any") : [];
  if (!offered.includes(resolved.thinking)) {
    return { ok: false, error: `Thinking level ${resolved.thinking} is not offered for ${resolved.name}` };
  }
  return {
    ok: true,
    choice: { harness: resolved.harness, model: resolved.name, thinking: resolved.thinking },
    resolved,
  };
}

/**
 * Resolves a space's `{ harness, model, thinking }` choice against the live model table into
 * launch metadata `{ ok, harness, name, model, thinking, account, launcher, problem, reason }`.
 */
export function resolveModelLaunch(choice, machineModels) {
  const c = normalizeModelChoice(choice);
  if (!c) {
    return {
      ok: false,
      harness: null,
      name: null,
      model: null,
      thinking: null,
      account: null,
      launcher: null,
      problem: null,
      reason: "Invalid model choice",
    };
  }

  const table = usableTable(machineModels);
  if (!table) {
    const st = modelTableStatus(machineModels);
    return {
      ok: false,
      harness: c.harness,
      name: c.model,
      model: null,
      thinking: c.thinking,
      account: null,
      launcher: null,
      problem: null,
      reason: st?.text || "Model table is not loaded",
    };
  }

  const row = table.rows.find((r) => r.harness === c.harness && r.name === c.model);
  if (!row) {
    const lo = table.leftOut.find((r) => r.harness === c.harness && r.name === c.model);
    return {
      ok: false,
      harness: c.harness,
      name: c.model,
      model: null,
      thinking: c.thinking,
      account: null,
      launcher: null,
      problem: null,
      reason: lo?.cause || `Model ${c.model} (${c.harness}) is not in the model table of this machine`,
    };
  }

  const multiAccount = row.accounts.length > 1;
  const account = multiAccount ? row.account : null;

  if (row.problem) {
    return {
      ok: false,
      harness: row.harness,
      name: row.name,
      model: row.model,
      thinking: c.thinking,
      account,
      launcher: null,
      problem: row.problem,
      reason: row.problem,
    };
  }

  const offered = offeredLevelsFor(row.label, machineModels).filter((lvl) => lvl !== "Any");
  if (offered.length === 0) {
    return {
      ok: false,
      harness: row.harness,
      name: row.name,
      model: row.model,
      thinking: c.thinking,
      account,
      launcher: null,
      problem: null,
      reason: `Model ${row.name} has no supported thinking level`,
    };
  }

  if (!row.levels.includes(c.thinking)) {
    return {
      ok: false,
      harness: row.harness,
      name: row.name,
      model: row.model,
      thinking: c.thinking,
      account,
      launcher: null,
      problem: null,
      reason: `Thinking level ${c.thinking} is not allowed for ${row.name}`,
    };
  }

  let launcher;
  let resolvedModel = row.model;

  if (row.harness === "claude") {
    launcher = multiAccount && ACCOUNT_TOKEN_RE.test(row.account) ? `claude${row.account}` : "claude";
  } else if (row.harness === "pi") {
    launcher = "pi";
  } else if (row.harness === "agy") {
    launcher = "agy";
    if (resolvedModel.includes("<level>")) {
      resolvedModel = resolvedModel.replaceAll("<level>", c.thinking);
    }
  } else {
    return {
      ok: false,
      harness: row.harness,
      name: row.name,
      model: null,
      thinking: c.thinking,
      account,
      launcher: null,
      problem: null,
      reason: `Harness ${row.harness} is not supported`,
    };
  }

  if (!RESOLVED_MODEL_RE.test(resolvedModel) || resolvedModel.includes("<") || resolvedModel.includes(">")) {
    return {
      ok: false,
      harness: row.harness,
      name: row.name,
      model: null,
      thinking: c.thinking,
      account,
      launcher: null,
      problem: null,
      reason: `Resolved model name for ${row.name} is invalid`,
    };
  }

  return {
    ok: true,
    harness: row.harness,
    name: row.name,
    model: resolvedModel,
    thinking: c.thinking,
    account,
    launcher,
    problem: null,
    reason: null,
  };
}
