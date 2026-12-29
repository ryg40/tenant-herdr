// Pure logic of the role sets, shared from mods-local/_lib by spaces-status and flat-tabs: fixed
// role/model/thinking catalog, dynamic per-machine Copilot model parsing, per-space storage
// serialization, helper path fallback, output parsing, and a single-flight models / dry-run /
// Start / coordinator runner. No herdr or gpui-kit imports so Node tests can run it directly.
// Each mod gets its own instance of this module: the mods share the run lock through shared storage.

import {
  CLAUDE_OFFERED_LEVELS,
  OFFERED_LEVELS,
  accountFamilies,
  accountsLine,
  emptyTable,
  familyProvider,
  followedRowOf,
  isTableLabel,
  parseTableField,
  rowMeta,
  rowTooltip,
  tableAnswered,
  tableChoiceMarks,
  tableChoiceName,
  tableChoiceRow,
  tableChoiceTooltip,
  tableGroups,
  tableLabelParts,
  tableRowOf,
  tableStatusLine,
  usableTable,
  startRefusalOf,
  tableRolesOf,
  tableLookupLine,
} from "./role-set-table.js";

export { isTableLabel, followedRowOf, tableRowOf, usableTable, tableStatusLine, startRefusalOf, tableRolesOf, tableLookupLine, OFFERED_LEVELS, CLAUDE_OFFERED_LEVELS } from "./role-set-table.js";

export const DEFAULT_HELPER = "herdr-role-set";
export const FALLBACK_HELPER = ".local/bin/herdr-role-set";
export const MODELS_TIMEOUT_MS = 10000;
const ACCOUNT_TIMEOUT_MS = 20000; // The helper can wait 10 seconds for its table lock.
export const DRY_RUN_TIMEOUT_MS = 10000;
export const COORDINATOR_TIMEOUT_MS = 30000;
export const COORDINATOR_TOKENS_TIMEOUT_MS = 20000;
export const COORDINATOR_TOKENS_INTERVAL_MS = 60000;
export const START_TIMEOUT_MS = 600000;
export const HANDOFF_POLL_INTERVAL_MS = 3000;
export const HANDOFF_POLL_LIMIT_MS = 120000;
export const HANDOFF_READ_TIMEOUT_MS = 5000;
export const LOCAL_LOCK_GRACE_MS = 10000;
export const REMOTE_LOCK_GRACE_MS = 20000;
export const MAX_RECORD_AGE_MS = START_TIMEOUT_MS + REMOTE_LOCK_GRACE_MS;
export const STORAGE_PREFIX = "role-set.space.";
export const PANEL_OPEN_KEY = "role-set.panel-open";
export const ACTIVE_RUN_KEY = "role-set.active-run";
// Times of the last real Start, for a look at a slow run (milliseconds; `at` is wall time).
export const LAST_START_KEY = "role-set.last-start";
export const PREVIEW_EPOCH_KEY = "role-set.preview-epoch";
export const COORDINATOR_TOKENS_KEY = "role-set.coordinator-tokens";
export const COORDINATOR_TOKEN_MAX = 300000;
export const COORDINATOR_TOKEN_WARN = 240000;
export const COORDINATOR_TOKEN_CRIT = 300000;
export const RUN_IN_PROGRESS_MESSAGE = "a run is still in progress";
export const OTHER_SPACE_MESSAGE = "The dry run answered for another space";
export const NO_KNOWN_REFUSAL_MESSAGE = "Start is off: the dry run gave no known start check";
export const COORDINATOR_BUSY_MESSAGE = "A role-set run is already in progress";
export const MAX_ERROR_LINE_LEN = 140;
export const MAX_CLEARED_TERMINALS = 64;
export const COPILOT_PREFIX = "copilot/";
export const MAX_COPILOT_ID_LENGTH = 64;
export const MAX_COPILOT_MODELS = 64;
export const KNOWN_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const KNOWN_THINKING_SET = new Set(KNOWN_THINKING_LEVELS);
const COPILOT_MODEL_RE = /^copilot\/[A-Za-z0-9._-]{1,64}$/;
const TERMINAL_ADDRESS_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,31}\/)?t[a-z0-9]{1,15}$/;
const INVALID_BARE_ID_RE = /[\s\p{Cc}\p{Cs}]/u;
const RESERVED_COORDINATOR_IDS = new Set(["--dry-run", "--coordinator"]);

/**
 * Monotonic clock in milliseconds (`performance.now()`, backed by `CLOCK_MONOTONIC`
 * in the mod runtime), falling back to `Date.now()` only when `performance.now` is absent.
 */
export function monotonicNow() {
  const perf = /** @type {{ now?: () => number } | null | undefined} */ (
    /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (globalThis)).performance
  );
  if (perf && typeof perf.now === "function") {
    const t = perf.now();
    if (typeof t === "number" && Number.isFinite(t) && t >= 0) return t;
  }
  return Date.now();
}

/**
 * Grace margin added to the exec timeout before a stranded lock record expires:
 * 10 s for local runs (host kills and waits at `limit`) and 20 s for remote runs
 * (host gives `hc exec --timeout` a wrapper limit of `limit + 5 s`).
 */
export function lockGraceFor(machine) {
  return typeof machine === "string" && machine.length > 0
    ? REMOTE_LOCK_GRACE_MS
    : LOCAL_LOCK_GRACE_MS;
}

export const ROLES = [
  {
    id: "coordinator",
    label: "Coordinator",
    models: ["Any", "claude/opus", "claude/fable", "codex/sol", "codex/astra", "google/neon", "google/helium", "agy/neon", "agy/helium", "agy/opus"],
  },
  {
    id: "researcher",
    label: "Researcher / Scout",
    models: ["Any", "claude/sonnet", "claude/haiku", "codex/luna", "codex/terra", "agy/helium", "agy/sonnet"],
  },
  {
    id: "worker",
    label: "Worker",
    models: ["Any", "claude/opus", "claude/fable", "codex/sol", "codex/astra", "google/neon", "google/helium", "agy/neon", "agy/helium", "agy/opus"],
  },
  {
    id: "reviewer",
    label: "Reviewer",
    models: ["Any", "claude/sonnet", "claude/opus", "codex/sol", "codex/astra", "codex/terra", "codex/luna", "google/neon", "google/helium", "agy/neon", "agy/helium", "agy/opus", "agy/sonnet"],
  },
];

export const THINKING = {
  claude: ["Any", "low", "medium", "high", "xhigh", "max"],
  codex: ["Any", "minimal", "low", "medium", "high", "xhigh", "max"],
  agy: ["Any", "low", "medium", "high", "xhigh", "max"],
  // Pi offers only these levels for google-ai-ultra/gemini-4-neon (the same list as the helper herdr-role-set).
  google: ["Any", "low", "medium", "high", "xhigh"],
  copilot: ["Any", ...KNOWN_THINKING_LEVELS],
};

// Per-model overrides where the levels differ from the provider default.
// codex/astra is gpt-6.3-astra since Pi 1.10.0: it rejects reasoning effort none and minimal,
// so it starts at low (the same list as the helper herdr-role-set).
export const MODEL_THINKING = {
  "codex/astra": ["Any", "low", "medium", "high", "xhigh", "max"],
  // Unlike Neon, google-ai-ultra/gemini-helium also accepts a saved minimal level.
  "google/helium": ["Any", "minimal", "low", "medium", "high", "xhigh"],
  "agy/helium": ["Any", "low", "medium", "high", "xhigh"],
  "agy/opus": ["Any", "low", "medium", "high"],
  "agy/sonnet": ["Any", "low", "medium", "high"],
};

export const PALETTE = {
  panelBg: "#252523",
  panelBorder: "#3f3f3c",
  panelTitle: "#c8c8c2",
  panelScope: "#8e8e88",
  popoverBg: "#30302d",
  popoverBorder: "#54544f",
  popoverDivider: "#41413d",
  popoverHover: "#364963",
  popoverSelected: "#2f4057",
  popoverSelectedText: "#dce9fb",
  popoverCheck: "#9ec0f2",
  legendDivider: "#353532",
  legendText: "#9c9c96",
  btnBg: "#3a3a38",
  btnBorder: "#5c5c58",
  btnText: "#deded9",
  btnHoverBg: "#474744",
  btnPressedBg: "#272725",
  btnPressedBorder: "#8a8a82",
  btnPressedText: "#f3f3ee",
  btnReadyBg: "#34473a",
  btnReadyBorder: "#5c8a69",
  btnReadyText: "#e2f1e6",
  btnReadyHoverBg: "#3d5444",
  previewText: "#c2c2bc",
  previewBorder: "#ffffff14",
  errorText: "#e29d99",
  providers: {
    any: {
      bg: "#32322f",
      border: "#454541",
      activeBorder: "#7a7a72",
      name: "#ddddda",
      val: "#93938d",
      dot: "#7f7f79",
      swatchBg: "#3a3a37",
      swatchBorder: "#6a6a64",
    },
    claude: {
      bg: "#462f2e",
      border: "#9c5451",
      activeBorder: "#b5605c",
      name: "#f1e4e3",
      val: "#e29d99",
      dot: "#d26d68",
      swatchBg: "#5a3432",
      swatchBorder: "#b5605c",
    },
    codex: {
      bg: "#2c4032",
      border: "#4f8c63",
      activeBorder: "#5ca674",
      name: "#e4f0e7",
      val: "#9ad1ab",
      dot: "#62b07a",
      swatchBg: "#2f4a37",
      swatchBorder: "#5ca674",
    },
    agy: {
      bg: "#2c394c",
      border: "#557cb3",
      activeBorder: "#6b93cc",
      name: "#e4ecf6",
      val: "#9ec0f2",
      dot: "#6a9be0",
      swatchBg: "#2f425c",
      swatchBorder: "#6591cf",
    },
    google: {
      bg: "#263f3d",
      border: "#4a9690",
      activeBorder: "#5bb0a9",
      name: "#e2f3f1",
      val: "#8fd6d0",
      dot: "#5fc0b8",
      swatchBg: "#2a4a47",
      swatchBorder: "#5bb0a9",
    },
    copilot: {
      bg: "#3b304a",
      border: "#7d5ba6",
      activeBorder: "#9670c4",
      name: "#ece6f5",
      val: "#c5a8eb",
      dot: "#a27bd6",
      swatchBg: "#443359",
      swatchBorder: "#9670c4",
    },
  },
  unavailable: {
    bg: "#3d2c33",
    border: "#b8635e",
    activeBorder: "#d27772",
    name: "#f2e4e4",
    val: "#e29d99",
  },
};

const ROLE_BY_ID = new Map(ROLES.map((r) => [r.id, r]));

/** Every fixed model label of the window (the old labels), each one time: the keys of `table.labels`. */
export const FIXED_LABELS = [...new Set(ROLES.flatMap((r) => r.models).filter((m) => m !== "Any"))];
const FIXED_LABEL_SET = new Set(FIXED_LABELS);
// The harness that the helper starts for the provider of a fixed label (`map_label` of tenant-pi).
const PROVIDER_HARNESS = { claude: "claude", codex: "pi", google: "pi", agy: "agy" };
/**
 * The harness of each fixed label. A `table.labels` entry must name this harness, and its row too: an entry
 * that does not fit its label is ignored (the label then keeps its exact model).
 */
export const FIXED_LABEL_HARNESS = Object.fromEntries(FIXED_LABELS.map((label) => [label, PROVIDER_HARNESS[providerOf(label)] ?? null]));

/**
 * The harnesses that the kit of a machine starts, read from its `--models` answer: `table.harnesses`, also with no
 * table file or a table that is not valid. A helper from before that field: the harness of each row of its usable
 * model table and of each `table.labels` entry. A kit edition lists rows and labels only of the harnesses that it
 * starts (`edition_row` of the helper: the core kit lists pi alone). Null when the answer names no harness (no answer
 * yet, or such a helper with no usable table): every fixed label then stays as before.
 */
export function kitHarnesses(machineModels = null) {
  const named = machineModels?.table?.harnesses;
  if (named) return new Set(named);
  const table = usableTable(machineModels);
  if (!table) return null;
  const harnesses = new Set(table.rows.map((row) => row.harness));
  for (const entry of Object.values(table.labels ?? {})) {
    if (typeof entry?.harness === "string") harnesses.add(entry.harness);
  }
  return harnesses.size ? harnesses : null;
}

/** The fixed models of a role, less the labels of a harness that the kit of the machine does not start. */
function startableModels(role, machineModels) {
  return role.models.filter((model) => !missingHarnessOf(model, machineModels));
}

/** The harness of a fixed label when the kit of the machine does not start it (`kitHarnesses`), else null. */
export function missingHarnessOf(model, machineModels = null) {
  if (!FIXED_LABEL_SET.has(model)) return null;
  const harness = FIXED_LABEL_HARNESS[model];
  const harnesses = kitHarnesses(machineModels);
  return harness && harnesses && !harnesses.has(harness) ? harness : null;
}

export function roleById(id) {
  return ROLE_BY_ID.get(id) ?? null;
}

// The reviewer slots, as the helper reads them (role_models_text.REVIEWER_SLOTS of tenant-pi): slot 1 is
// `reviewer`, the main reviewer for every review; `reviewer2` to `reviewer4` are the optional slots 2 to 4.
// With two or more filled slots, the filled slots are the members of a council. The Reviewer row is a
// multiselect: the order of selection is the slot order, the slots stay dense, and a model fills one slot
// at most.
export const REVIEWER_SLOTS = ["reviewer", "reviewer2", "reviewer3", "reviewer4"];
export const MAX_REVIEWERS = REVIEWER_SLOTS.length;
/** Every storage and payload key of a role set, in a fixed order. */
export const ROLE_KEYS = [...ROLES.map((r) => r.id), ...REVIEWER_SLOTS.slice(1)];
const REVIEWER_SLOT_SET = new Set(REVIEWER_SLOTS);

export function isReviewerSlot(key) {
  return REVIEWER_SLOT_SET.has(key);
}

/** The role of a storage key: the reviewer role for each reviewer slot key. */
export function roleForKey(key) {
  return roleById(key) ?? (isReviewerSlot(key) ? roleById("reviewer") : null);
}

export function machineKey(machine) {
  return typeof machine === "string" && machine.length > 0 ? machine : "";
}

export function isValidCopilotModel(model) {
  return typeof model === "string" && COPILOT_MODEL_RE.test(model);
}

export function providerOf(model) {
  if (typeof model !== "string" || !model || model === "Any") return "any";
  const slash = model.indexOf("/");
  if (slash <= 0) return "any";
  const prefix = model.slice(0, slash);
  return prefix === "claude" || prefix === "codex" || prefix === "agy" || prefix === "google" || prefix === "copilot" ? prefix : "any";
}

export function displayModelName(model) {
  if (typeof model !== "string" || !model) return "Any";
  if (model.startsWith(COPILOT_PREFIX)) return model.slice(COPILOT_PREFIX.length);
  const table = tableLabelParts(model);
  if (table) return table.name;
  return model;
}

/**
 * The name that the window shows for a saved choice: the row name of a table label, or of an old fixed label
 * that follows a row of this machine's table (`table.labels` of the helper); else `displayModelName`.
 */
export function choiceName(entry, machineModels = null) {
  if (!entry?.model) return "Any";
  return tableChoiceName(entry, machineModels) ?? displayModelName(entry.model);
}

/**
 * The tooltip of a saved choice with a table meaning (`role-set-table.js`), or null for the present text. A fixed
 * label of a harness that the kit of the machine does not start names that harness.
 */
export function choiceTooltip(entry, machineModels = null, { rowProblem = true } = {}) {
  const missing = missingHarnessOf(entry?.model, machineModels);
  if (missing) {
    const level = typeof entry.thinking === "string" && entry.thinking !== "Any" ? ` · ${entry.thinking}` : "";
    return `${entry.model}${level}: not available: it needs the harness ${missing}, which the kit of this machine does not start`;
  }
  return tableChoiceTooltip(entry, machineModels, { fixed: FIXED_LABEL_SET.has(entry?.model), rowProblem });
}

/** The marks of a saved choice on its tile: `{ account, problem, fixed }` (`tableChoiceMarks`). */
export function choiceMarks(entry, machineModels = null) {
  const fixed = FIXED_LABEL_SET.has(entry?.model) && !missingHarnessOf(entry?.model, machineModels);
  return tableChoiceMarks(entry, machineModels, { fixed });
}

/** The provider key of the color of a saved choice: the family of its row, else the provider of its label. */
export function choiceProvider(entry, machineModels = null) {
  const row = tableChoiceRow(entry, machineModels, { fixed: FIXED_LABEL_SET.has(entry?.model) });
  return row ? familyProvider(row.family) : providerOf(entry?.model);
}

/** The families of the rows of a usable table, in the order of the popover, each with its color key; else `[]`. */
export function tableFamilies(machineModels = null) {
  return tableGroups(machineModels).map((group) => ({ family: group.family, provider: familyProvider(group.family) }));
}

/** The row label that a saved choice shows as in a popover: its own model, or the row that an old label follows. */
export function choiceListModel(entry, machineModels = null) {
  if (!entry?.model) return "Any";
  if (!FIXED_LABEL_SET.has(entry.model)) return entry.model;
  return followedRowOf(entry.model, entry.thinking, machineModels)?.label ?? entry.model;
}

/**
 * The saved choice that each listed model stands for, as `Map<list model, slot index>` over `choices` in slot
 * order: each choice at its own model, then a saved old label at the row that it follows, unless another choice
 * holds that row already (the row saved as a table label, or an earlier old label that follows it). Such an old
 * label keeps a line of its own, so each saved choice has one line and a click removes that choice and no other
 * (`toggleReviewer` finds the same one).
 */
export function reviewerRowOwners(choices, machineModels = null) {
  const list = Array.isArray(choices) ? choices : [];
  const owners = new Map();
  list.forEach((c, i) => {
    if (typeof c?.model === "string") owners.set(c.model, i);
  });
  list.forEach((c, i) => {
    const listed = choiceListModel(c, machineModels);
    if (!owners.has(listed)) owners.set(listed, i);
  });
  return owners;
}

/**
 * The model list of a role popover, as data for both looks. `choices`: the saved entries of the role (each
 * reviewer slot for the reviewer). `machine`: the machine name of the space, null for this computer.
 * Returns `{ notice, loading, accounts, items }`:
 * - `notice`: the status line of the table (`tableStatusLine`), or null.
 * - `loading`: the first `--models` answer still runs; the popover shows the notice and no list.
 * - `accounts`: the read-only accounts line of a usable table, or null.
 * - `items`, in order: `Any`; each saved choice that the list does not hold (a table label with no row on this
 *   machine, marked `not available` once the helper answered; an old label that follows no row of a usable table,
 *   marked `fixed`; an old label whose row stands for another saved choice, `reviewerRowOwners`); with a usable
 *   table a heading per family and its rows in table order, else the fixed models of
 *   the role that the kit starts (`missingHarnessOf`); then the Copilot heading, a saved Copilot key that the machine
 *   no longer offers, and the live models.
 * An item is `{ type: "model" | "saved" | "heading", model, name, meta, family, provider, tip, problem, pickable,
 * mark, error, copilot }`; `saved` items are selected choices, `heading` items have only `family` and `provider`.
 */
export function roleModelList(roleOrId, choices = [], machineModels = null, { machine = null } = {}) {
  const role = typeof roleOrId === "string" ? roleById(roleOrId) : roleOrId;
  const notice = tableStatusLine(machineModels, machine);
  if (!role || notice?.loading) return { notice, loading: Boolean(notice?.loading), accounts: null, items: [] };
  const table = usableTable(machineModels);
  const saved = (Array.isArray(choices) ? choices : []).filter((c) => typeof c?.model === "string" && c.model !== "Any");
  const items = [{ type: "model", model: "Any", name: "Any", provider: "any", pickable: true }];
  const owners = reviewerRowOwners(saved, machineModels);
  saved.forEach((c, i) => {
    if (isTableLabel(c.model) && !tableRowOf(c.model, machineModels)) {
      const lost = isModelUnavailable(c.model, machineModels);
      items.push({ type: "saved", model: c.model, name: displayModelName(c.model), provider: "any", mark: lost ? "not available" : null, error: lost, tip: choiceTooltip(c, machineModels) ?? c.model });
    } else if (missingHarnessOf(c.model, machineModels)) {
      // A fixed label of a harness that the kit does not start: kept as saved, marked, never offered.
      items.push({ type: "saved", model: c.model, name: c.model, provider: providerOf(c.model), mark: "not available", error: true, tip: choiceTooltip(c, machineModels) });
    } else if (table && FIXED_LABEL_SET.has(c.model)) {
      const row = followedRowOf(c.model, c.thinking, machineModels);
      if (!row) {
        items.push({ type: "saved", model: c.model, name: c.model, provider: providerOf(c.model), mark: "fixed", error: false, tip: choiceTooltip(c, machineModels) });
      } else if (owners.get(row.label) !== i) {
        // The row stands for another saved choice: this old label keeps its own line, with the look of its row.
        items.push({ type: "saved", model: c.model, name: c.model, meta: rowMeta(row), family: row.family, provider: familyProvider(row.family), problem: row.problem, error: false, tip: choiceTooltip(c, machineModels) });
      }
    }
  });
  if (table) {
    for (const group of tableGroups(machineModels)) {
      const provider = familyProvider(group.family);
      items.push({ type: "heading", family: group.family, provider });
      for (const row of group.rows) {
        // A row that needs a level and lists none that the window offers cannot be picked.
        const pickable = offeredLevelsFor(row.label, machineModels).length > 0;
        items.push({
          type: "model",
          model: row.label,
          name: row.name,
          meta: rowMeta(row),
          family: row.family,
          provider,
          problem: row.problem,
          pickable,
          tip: pickable ? rowTooltip(row, table) : `No level of the window list. ${rowTooltip(row, table)}`,
        });
      }
    }
  } else {
    for (const model of startableModels(role, machineModels)) {
      if (model !== "Any") items.push({ type: "model", model, name: model, provider: providerOf(model), pickable: true });
    }
  }
  const copilot = copilotModelsOf(machineModels);
  const lostCopilot = saved.filter((c) => isValidCopilotModel(c.model) && isModelUnavailable(c.model, machineModels));
  if (copilot.length || lostCopilot.length) {
    items.push({ type: "heading", family: "copilot", provider: "copilot" });
    for (const c of lostCopilot) {
      items.push({ type: "saved", model: c.model, name: displayModelName(c.model), provider: "copilot", mark: "not available", error: true, tip: `${c.model} — not available on this machine`, copilot: true });
    }
    for (const model of copilot) {
      items.push({ type: "model", model, name: displayModelName(model), provider: "copilot", pickable: true, tip: model, copilot: true });
    }
  }
  return { notice, loading: false, accounts: accountsLine(machineModels), items };
}

export function copilotModelsOf(machineModels) {
  if (!machineModels || !Array.isArray(machineModels.models)) return [];
  return machineModels.models;
}

/**
 * The models that a role offers for a new pick: with a usable model table on the machine, `Any`, every row
 * of the table (for every role, in table order) and the Copilot models; else the fixed list, less the labels of a
 * harness that the kit of the machine does not start (`missingHarnessOf`), and the Copilot models.
 */
export function modelsForRole(roleOrId, machineModels = null) {
  const role = typeof roleOrId === "string" ? roleById(roleOrId) : roleOrId;
  if (!role) return [];
  const copilot = copilotModelsOf(machineModels);
  const table = usableTable(machineModels);
  const base = table ? ["Any", ...table.rows.map((row) => row.label)] : startableModels(role, machineModels);
  return copilot.length ? [...base, ...copilot] : [...base];
}

/**
 * True when a pick of `model` for `role` is allowed: a fixed label of the role whose harness the kit of the
 * machine starts (`missingHarnessOf`; a saved one keeps working, and the helper accepts it), a row of the
 * machine's usable table, or a Copilot model of the machine.
 */
export function isAllowedModel(roleOrId, model, machineModels = null) {
  const role = typeof roleOrId === "string" ? roleById(roleOrId) : roleOrId;
  if (!role || typeof model !== "string") return false;
  if (role.models.includes(model)) return !missingHarnessOf(model, machineModels);
  if (isTableLabel(model)) return Boolean(tableRowOf(model, machineModels));
  return copilotModelsOf(machineModels).includes(model);
}

/**
 * A saved Copilot key that the machine no longer offers, a saved table label that the machine's answer
 * does not list (no row, no table file, a table that is not valid, or a helper with no table), or a fixed
 * label of a harness that the kit of the machine does not start (`missingHarnessOf`). Before the machine's
 * `--models` answer, nothing is unavailable.
 */
export function isModelUnavailable(model, machineModels = null) {
  if (missingHarnessOf(model, machineModels)) return true;
  if (isTableLabel(model)) return tableAnswered(machineModels) && !tableRowOf(model, machineModels);
  if (!isValidCopilotModel(model)) return false;
  if (!machineModels || !machineModels.known) return false;
  return !copilotModelsOf(machineModels).includes(model);
}

/**
 * The thinking list of a model. A table label: the levels of its row that the window knows (`Any` first,
 * unless the row needs a level); with no row, every known level, so a saved level stays.
 */
export function thinkingLevelsFor(model, machineModels = null) {
  if (typeof model === "string" && Object.prototype.hasOwnProperty.call(MODEL_THINKING, model)) {
    return MODEL_THINKING[model];
  }
  if (isTableLabel(model)) {
    const row = tableRowOf(model, machineModels);
    if (!row) return THINKING.copilot;
    const levels = row.levels.filter((level) => KNOWN_THINKING_SET.has(level));
    return row.needsLevel ? levels : ["Any", ...levels];
  }
  const provider = providerOf(model);
  if (provider === "copilot") {
    if (machineModels && machineModels.known && Array.isArray(machineModels.thinking)) {
      return ["Any", ...machineModels.thinking];
    }
    return THINKING.copilot;
  }
  return THINKING[provider] ?? ["Any"];
}

const OFFERED_SET = new Set(OFFERED_LEVELS);
const CLAUDE_OFFERED_SET = new Set(CLAUDE_OFFERED_LEVELS);

function offeredSetFor(model, machineModels) {
  if (typeof model !== "string") return OFFERED_SET;
  if (model.startsWith("claude/")) return CLAUDE_OFFERED_SET;
  return isTableLabel(model) && tableRowOf(model, machineModels)?.family === "claude" ? CLAUDE_OFFERED_SET : OFFERED_SET;
}

/** The levels of a model that the window offers: `thinkingLevelsFor` cut to `OFFERED_LEVELS` (Claude: and `max`). */
export function offeredLevelsFor(model, machineModels = null) {
  const offered = offeredSetFor(model, machineModels);
  return thinkingLevelsFor(model, machineModels).filter((level) => level === "Any" || offered.has(level));
}

/**
 * True when the window offers `level` for this choice: one of `offeredLevelsFor` (the levels that this model,
 * row or Copilot list takes, cut to the offered words). `Any` is never marked.
 */
export function isOfferedLevel(model, level, machineModels = null) {
  return level === "Any" || offeredLevelsFor(model, machineModels).includes(level);
}

/**
 * The thinking list of a saved choice in a popover: the offered levels, then a saved level outside them,
 * which stays selected and shows marked (`levelText`) so a person sees it; it is never dropped.
 */
export function thinkingChoicesFor(entry, machineModels = null) {
  const levels = offeredLevelsFor(entry?.model, machineModels);
  const saved = entry?.thinking;
  return typeof saved === "string" && saved !== "Any" && !levels.includes(saved) ? [...levels, saved] : levels;
}

/** The text of a level: a saved level that the window does not offer for this model ends with `*`. */
export function levelText(model, level, machineModels = null) {
  return isOfferedLevel(model, level, machineModels) ? level : `${level}*`;
}

/** The note of a saved level outside the offered list of this choice, or null. It names the offered levels. */
export function levelNote(entry, machineModels = null) {
  const level = entry?.thinking;
  if (typeof level !== "string" || isOfferedLevel(entry.model, level, machineModels)) return null;
  const row = isTableLabel(entry.model) ? tableRowOf(entry.model, machineModels) : null;
  if (row && !row.levels.includes(level)) {
    return `Saved level ${level}: not in the row ${row.name}. The helper refuses it; pick a level of the row.`;
  }
  const offered = offeredLevelsFor(entry.model, machineModels).filter((l) => l !== "Any");
  const list = offered.length ? offered.join(", ") : "no level";
  return `Saved level ${level}: the window offers ${list} for this choice. The saved level stays and still starts when the model takes it.`;
}

/** Shared-state key for one space, preserving the app's space id (with remote machine prefix). */
export function spaceKey(spaceId) {
  return `${STORAGE_PREFIX}${spaceId}`;
}

/** Space or tab id on its own machine: removes the leading `<machine>/` prefix for remote ids. */
export function localId(id, machine) {
  if (typeof id !== "string") return "";
  if (typeof machine === "string" && machine.length > 0 && id.startsWith(`${machine}/`)) {
    return id.slice(machine.length + 1);
  }
  return id;
}

/** Space id on its own machine: removes the leading `<machine>/` prefix for remote spaces. */
export function localSpaceId(spaceId, machine) {
  return localId(spaceId, machine);
}

/** Tab id on its own machine: removes the leading `<machine>/` prefix for remote tabs. */
export function localTabId(tabId, machine) {
  return localId(tabId, machine);
}

/**
 * Matches the helper's `valid_space_id` check: opaque non-empty UTF-8 string
 * with no whitespace and no control characters (and no lone surrogates).
 */
export function isValidBareId(id) {
  return typeof id === "string" && id.length > 0 && !INVALID_BARE_ID_RE.test(id);
}

/** Valid bare space or tab ID for `--coordinator <space> <tab>` (also refuses reserved flag tokens). */
export function isValidCoordinatorId(id) {
  return isValidBareId(id) && !RESERVED_COORDINATOR_IDS.has(id);
}

/**
 * A missing space is gone only if its machine's layout is ready. Return null if no layout is ready.
 * Remote ids start with "<machine>/"; ids without "/" belong to this computer (name null).
 * See src/mirror.rs `preserve_unloaded`.
 */
export function deletedSpacePredicate(liveSpaces, liveMachines) {
  if (!Array.isArray(liveSpaces) || !Array.isArray(liveMachines)) return null;
  const ready = new Set(liveMachines.filter((m) => m?.layout === "ready").map((m) => m.name ?? null));
  if (!ready.size) return null;
  const live = new Set(liveSpaces.map((s) => s?.id).filter((id) => typeof id === "string"));
  const machineOf = (id) => (id.includes("/") ? id.slice(0, id.indexOf("/")) : null);
  return (id) => !live.has(id) && ready.has(machineOf(id));
}

/**
 * Shared reachability check matching `mods-local/spaces-status`:
 * local spaces are reachable; remote spaces are unreachable when their live layout
 * state is `"unavailable"` or when `hc machine ls` reports a non-connected state.
 */
export function isSpaceReachable(space, liveMachines, knownMachines = []) {
  if (!space?.machine) return true;
  const layoutState = Array.isArray(liveMachines)
    ? liveMachines.find((m) => m?.name === space.machine)?.layout
    : undefined;
  if (layoutState === "unavailable") return false;
  const machine = Array.isArray(knownMachines)
    ? knownMachines.find((m) => m?.name === space.machine)
    : undefined;
  if (machine && machine.state !== "connected") return false;
  return true;
}

/**
 * True only when `machine` (null for this computer, or a remote machine name) is listed in
 * `liveMachines` with `layout === "ready"`, and (for remote machines) is not reported
 * non-connected by `knownMachines` (`hc machine ls`). Used to gate `--coordinator-tokens`
 * polling before dispatch and before applying a reply so loading or unavailable machines never
 * overwrite saved token counts.
 */
export function isMachineReadyForTokens(machine, liveMachines, knownMachines = []) {
  const target = typeof machine === "string" && machine.length > 0 ? machine : null;
  if (!Array.isArray(liveMachines)) return false;
  const live = liveMachines.find((m) => (m?.name ?? null) === target);
  if (!live || live.layout !== "ready") return false;
  if (target !== null) {
    const known = Array.isArray(knownMachines)
      ? knownMachines.find((m) => m?.name === target)
      : undefined;
    if (known && known.state !== "connected") return false;
  }
  return true;
}

/**
 * Returns a clean roles object containing only valid non-Any models and non-Any
 * thinking levels. Saved `copilot/<id>` keys with valid syntax are kept even when
 * the machine no longer offers them so the UI can mark them unavailable and the
 * helper's dry run can report the refusal instead of dropping them silently.
 * The reviewer slots are read in slot order, a model that an earlier slot holds is
 * dropped, and the rest move up so the slots stay dense (`reviewer` first).
 */
export function sanitizeRoles(raw, machineModels = null) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw.roles && typeof raw.roles === "object" && !Array.isArray(raw.roles) ? raw.roles : raw)
    : {};
  const clean = {};
  const reviewers = [];
  for (const key of ROLE_KEYS) {
    const role = roleForKey(key);
    const item = cleanRoleEntry(role, source[key], machineModels);
    if (!item) continue;
    if (role.id !== "reviewer") {
      clean[key] = item;
    } else if (!reviewers.some((r) => r.model === item.model)) {
      reviewers.push(item);
    }
  }
  reviewers.forEach((item, i) => {
    clean[REVIEWER_SLOTS[i]] = item;
  });
  // Keep the ROLE_KEYS order whatever order the slots were found in.
  const ordered = {};
  for (const key of ROLE_KEYS) if (clean[key]) ordered[key] = clean[key];
  return ordered;
}

function cleanRoleEntry(role, entry, machineModels) {
  if (!role || !entry || typeof entry !== "object") return null;
  const model = entry.model;
  if (typeof model !== "string" || model === "Any") return null;
  const isFixed = role.models.includes(model);
  const isCopilot = !isFixed && isValidCopilotModel(model);
  const isTable = !isFixed && !isCopilot && isTableLabel(model);
  if (!isFixed && !isCopilot && !isTable) return null;
  const item = { model };
  // A table label and a Copilot key keep each known level word, whatever the machine lists now: the live
  // lists (the row, the Copilot levels of `--models`) decide only what is offered for a new pick.
  const levels = isCopilot || isTable ? THINKING.copilot : thinkingLevelsFor(model, machineModels);
  if (typeof entry.thinking === "string" && entry.thinking !== "Any" && levels.includes(entry.thinking)) {
    item.thinking = entry.thinking;
  }
  return item;
}

/** The reviewer choices of a role set in slot order (slot 1 first), each `{ model, thinking? }`. */
export function reviewerChoices(roles, machineModels = null) {
  const clean = sanitizeRoles(roles, machineModels);
  return REVIEWER_SLOTS.map((key) => clean[key]).filter(Boolean);
}

function withReviewerChoices(clean, choices, machineModels = null) {
  const next = {};
  for (const key of ROLE_KEYS) if (clean[key] && !isReviewerSlot(key)) next[key] = clean[key];
  choices.slice(0, MAX_REVIEWERS).forEach((item, i) => {
    next[REVIEWER_SLOTS[i]] = item;
  });
  return sanitizeRoles(next, machineModels);
}

/**
 * Multiselect of the Reviewer row: "Any" clears every reviewer slot; a chosen model is removed
 * (the later slots move up); a new model takes the next free slot, with no thinking level.
 * With four slots filled, a new model changes nothing.
 * `owner` binds the click to what its line showed at render: the saved model that held the line (a removal of that
 * choice only, while it still holds the line), or `null` (an add only). Without it, the click toggles as it finds.
 */
export function toggleReviewer(roles, model, machineModels = null, { owner } = {}) {
  const clean = sanitizeRoles(roles, machineModels);
  const choices = REVIEWER_SLOTS.map((key) => clean[key]).filter(Boolean);
  if (typeof model !== "string" || model === "Any") return withReviewerChoices(clean, [], machineModels);
  // A click removes the choice of its line (`reviewerRowOwners`): the choice saved as `model`, else the first saved
  // old label that follows the row `model` and shows as it, unless another choice holds that row.
  const at = reviewerRowOwners(choices, machineModels).get(model) ?? -1;
  if (owner !== undefined) {
    // The line changed its owner since render (a newer models answer maps the labels in another way): nothing.
    if (owner !== null ? (at === -1 || choices[at].model !== owner) : at !== -1) return clean;
  }
  if (at !== -1) return withReviewerChoices(clean, choices.filter((_c, i) => i !== at), machineModels);
  if (choices.length >= MAX_REVIEWERS) return clean;
  if (!isAllowedModel("reviewer", model, machineModels)) return clean;
  return withReviewerChoices(clean, [...choices, { model }], machineModels);
}

export function readSpaceRoles(sharedFn, spaceId, machineModels = null) {
  if (!spaceId) return {};
  return sanitizeRoles(sharedFn(spaceKey(spaceId)), machineModels);
}

export function storageValue(roles, machineModels = null) {
  return { version: 1, roles: sanitizeRoles(roles, machineModels) };
}

export function writeSpaceRoles(setSharedFn, spaceId, roles, machineModels = null) {
  if (!spaceId) return;
  setSharedFn(spaceKey(spaceId), storageValue(roles, machineModels));
}

/**
 * Sets the model of one role. For `reviewer` it sets slot 1; "Any" empties slot 1 and the later
 * slots move up. Slots 2 to 4 change only through `toggleReviewer`. A pick that the list of
 * `machineModels` does not offer (a click on a list drawn from an older answer) changes nothing.
 */
export function setRoleModel(roles, roleId, model, machineModels = null) {
  const next = sanitizeRoles(roles, machineModels);
  const role = roleById(roleId);
  if (!role) return next;
  if (typeof model !== "string" || model === "Any") {
    delete next[roleId];
    return sanitizeRoles(next, machineModels);
  }
  if (!isAllowedModel(role, model, machineModels)) return next;
  // A click on the model that is set now changes nothing: its saved level stays, also one outside the lists. A
  // saved old label shows as the row that it follows, so a click on that row keeps the old label too.
  if (next[roleId]?.model === model) return next;
  if (next[roleId] && choiceListModel(next[roleId], machineModels) === model) return next;
  const prevThinking = next[roleId]?.thinking;
  const levels = thinkingLevelsFor(model, machineModels);
  const entry = { model };
  if (typeof prevThinking === "string" && prevThinking !== "Any" && levels.includes(prevThinking)) {
    entry.thinking = prevThinking;
  }
  next[roleId] = entry;
  return sanitizeRoles(next, machineModels);
}

export function setRoleThinking(roles, roleId, thinking, machineModels = null) {
  const next = sanitizeRoles(roles, machineModels);
  const current = next[roleId];
  if (!current?.model) return next;
  // A click on the level that is set now changes nothing: a saved level outside the list stays saved, and a
  // row that needs a level keeps it.
  if (thinking === current.thinking) return next;
  if (isModelUnavailable(current.model, machineModels)) return next;
  const levels = thinkingLevelsFor(current.model, machineModels);
  // Only a level that the newest list offers is set. A level that it no longer offers (a click on a list drawn from
  // an older answer) changes nothing; only an `Any` that it offers clears the level. A row that needs a level (agy)
  // offers no Any, so Any keeps the level that is set.
  if (typeof thinking !== "string" || !levels.includes(thinking)) return next;
  next[roleId] = thinking === "Any" ? { model: current.model } : { model: current.model, thinking };
  return next;
}

export function formatRoleValue(entry, machineModels = null) {
  if (!entry?.model) return "Any";
  const name = choiceName(entry, machineModels);
  return entry.thinking ? `${name} · ${levelText(entry.model, entry.thinking, machineModels)}` : name;
}

/** One line for the Reviewer row: slot 1, and "+N" for the other filled slots. */
export function formatReviewerValue(roles, machineModels = null) {
  const choices = reviewerChoices(roles, machineModels);
  if (!choices.length) return "Any";
  const first = formatRoleValue(choices[0], machineModels);
  return choices.length > 1 ? `${first} +${choices.length - 1}` : first;
}

/** Validates a coordinator token count (non-negative whole number) or returns null. */
export function normalizeCoordinatorTokens(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/**
 * Computes the coordinator token bar model from a whole token count:
 * fill fraction clamped to 0..1 against 300,000, rounded thousands label (`0k`, `128k`, `450k`),
 * and color level (`"normal"` below 240,000, `"amber"` from 240,000, `"red"` from 300,000).
 */
export function coordinatorTokenBar(tokens) {
  const count = normalizeCoordinatorTokens(tokens);
  if (count === null) return null;
  const fill = Math.min(1, count / COORDINATOR_TOKEN_MAX);
  const label = `${Math.round(count / 1000)}k`;
  const level = count >= COORDINATOR_TOKEN_CRIT
    ? "red"
    : count >= COORDINATOR_TOKEN_WARN
      ? "amber"
      : "normal";
  return { tokens: count, fill, label, level };
}

export function hasAnyRoleSet(roles, machineModels = null) {
  return Object.keys(sanitizeRoles(roles, machineModels)).length > 0;
}

/** Payload passed to `--set '<json>'` on the space's machine. */
export function buildSetPayload(space, roles, machineModels = null) {
  return {
    version: 1,
    space: localSpaceId(space?.id ?? "", space?.machine ?? null),
    roles: sanitizeRoles(roles, machineModels),
  };
}

export function buildSetJson(space, roles, machineModels = null) {
  return JSON.stringify(buildSetPayload(space, roles, machineModels));
}

// The first block (depth-first) whose `content.mod === mod`, shown or not. Blocks of other mods
// are never matched, even when their id is the mod's name.
function findModBlock(node, mod) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "block" && node.content?.mod === mod) return node;
  for (const child of node.children ?? []) {
    const found = findModBlock(child, mod);
    if (found) return found;
  }
  return null;
}

function blockHelper(block) {
  const helper = block?.content?.props?.helper;
  return typeof helper === "string" ? helper.trim() : "";
}

/**
 * Resolves the helper command: `props.helper` on the first layout block of `mod` (the mod that
 * draws the role sets, `spaces-status` or a clone of it), else `props.helper` on the first block
 * of the retired `role-set` mod (a personal layout from before the fold can still hold one),
 * else `DEFAULT_HELPER`.
 */
export function helperCommandFromLayout(tree, mod = "spaces-status") {
  return blockHelper(findModBlock(tree, mod)) || blockHelper(findModBlock(tree, "role-set")) || DEFAULT_HELPER;
}

/** Reads and parses the last non-empty JSON line from stdout. */
export function parseLastJsonLine(stdout) {
  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return { ok: false, raw: "" };
  const raw = lines[lines.length - 1];
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return { ok: true, value, raw };
    }
    return { ok: false, raw };
  } catch {
    return { ok: false, raw };
  }
}

// The helper (`herdr-role-set` of the tenant-pi kit) writes the result of a background send to
// `<state>/herdr-skill/role-set/notice-send-<run>.json` (the role models message) or
// `handoff-send-<run>.json` (the handoff command of older helpers) on the space's machine, `<state>`
// being `$XDG_STATE_HOME` or `~/.local/state` there. It writes no result anywhere else, and to no temp
// folder. Only a path of that shape is read: absolute, with no empty, "." or ".." part and no
// control character. It is a check of the printed path only: it does not prove the folder and does
// not stop a link (the helper is a trusted program of the same user). A helper whose
// `HERDR_SKILL_STATE_DIR` gives the folder another shape gets no watch: `Start` warns once instead.
const HANDOFF_RESULT_PATH_RE = /^(?:\/[^/\p{Cc}]+)*\/herdr-skill\/role-set\/(?:handoff|notice)-send-[A-Za-z0-9._-]+\.json$/u;

// What the owner reads for the send of each pending action line.
const SEND_SUBJECTS = { handoff: "Handoff send", role_models: "Role models message" };

// The toast shows its title and its body on one cut line each, so what to do stands in this short title.
const LOOK_TITLES = {
  [SEND_SUBJECTS.handoff]: "Handoff: look at the coordinator",
  [SEND_SUBJECTS.role_models]: "Role models: look at the coordinator",
};

/** True for a send result path (handoff or role models message) that the runner may read (see above). */
export function isHandoffResultPath(path) {
  return typeof path === "string"
    && path.length <= 4096
    && HANDOFF_RESULT_PATH_RE.test(path)
    && !path.split("/").some((part) => part === "." || part === "..");
}

/** The JSON objects among the lines of stdout, in order; every other line is ignored. */
function jsonLines(stdout) {
  const values = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) values.push(value);
    } catch { /* no JSON line */ }
  }
  return values;
}

/**
 * The last line of stdout with `pending: true`, an action of `SEND_SUBJECTS` and a non-empty string
 * `result`, as `{ subject, resultPath, terminal }`, the path allowed by `isHandoffResultPath` or not; null when
 * the helper reported no pending send.
 */
function pendingSend(stdout) {
  const line = jsonLines(stdout).findLast((value) => Object.hasOwn(SEND_SUBJECTS, value.action)
    && value.pending === true
    && typeof value.result === "string"
    && value.result.trim().length > 0);
  return line ? { subject: SEND_SUBJECTS[line.action], resultPath: line.result, terminal: line.terminal } : null;
}

/** The pending send result path of stdout when `isHandoffResultPath` allows it, else null. */
export function parsePendingHandoffResult(stdout) {
  const resultPath = pendingSend(stdout)?.resultPath;
  return isHandoffResultPath(resultPath) ? resultPath : null;
}

// The line of `log_skip` in the helper for a role models message that a run with `ok: true` did not
// send, or whose arrival it does not know. It stands only on stderr.
const NOTICE_SKIP_RE = /^skip [^:]*: role models notice (not sent|unknown): (.*)$/;

// The kit release portable/20261224-ae2185e has no word of its own for a send that timed out: it gives the
// outcome "error", or a "not sent" line, and only this text tells that the message can have arrived.
const UNKNOWN_DELIVERY_RE = /\bdelivery outcome is unknown\b/;

/** True when nobody can know whether the message of this result object arrived. */
function isUnknownDelivery({ outcome, error }) {
  return outcome === "unknown" || (outcome === "error" && UNKNOWN_DELIVERY_RE.test(String(error ?? "")));
}

/**
 * What a run says about the role models message. `settled`: the message went out, can
 * have arrived, or a handoff carries the choices. `newer`: proof of a send after one that failed before, so
 * the error of that one can go. `warning`: `{ title, body }` for the owner, or null.
 * `planned`: the preview announced the message. `watched`: the terminal of an earlier message whose watch
 * gives the owner its result, or null.
 */
function roleModelsReport({ stdout, stderr }, planned, watched) {
  const skip = String(stderr ?? "").split(/\r?\n/).map((line) => NOTICE_SKIP_RE.exec(line)).findLast(Boolean);
  if (skip) {
    const unknown = skip[1] === "unknown" || UNKNOWN_DELIVERY_RE.test(skip[2]);
    const reason = sanitizeErrorLine(skip[2], MAX_SEND_ERROR_LEN);
    return {
      settled: unknown,
      newer: unknown,
      warning: unknown
        ? unknownSendWarning(SEND_SUBJECTS.role_models, reason)
        : { title: SEND_SUBJECTS.role_models, body: `Not sent to the coordinator: ${reason}` },
    };
  }
  const lines = jsonLines(stdout);
  // A line with `skipped` sent nothing: the coordinator got an equal message before, and `outcome` is what the
  // helper knows about that one ("unknown" also while its send runs, "error" when it did not arrive).
  const settled = lines.some((value) => value.ok === true && !value.skipped
    && ["role_models", "handoff", "handoff_staged"].includes(value.action));
  const earlier = settled ? null : lines.findLast((value) => value.action === "role_models" && value.skipped);
  if (earlier) {
    const quiet = earlier.outcome === "ok" || (watched !== null && earlier.terminal === watched);
    const body = earlier.outcome === "error"
      ? "An earlier message did not arrive and is not sent again"
      : "An earlier message may be lost and is not sent again";
    return {
      settled,
      // "unknown" is no proof: the helper reads its record early in the run, so it can be the send that just failed.
      newer: earlier.outcome === "ok",
      warning: quiet ? null : { title: LOOK_TITLES[SEND_SUBJECTS.role_models], body },
    };
  }
  return {
    settled,
    newer: settled,
    warning: planned && !settled
      ? { title: LOOK_TITLES[SEND_SUBJECTS.role_models], body: "The preview announced the message, but the run reported none" }
      : null,
  };
}

/**
 * Parses the JSON object written by a background send.
 * Returns the parsed object only when it is a JSON object with a boolean `ok`, else null.
 */
export function parseHandoffSendResult(stdout) {
  const raw = String(stdout ?? "").trim();
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (typeof value.ok !== "boolean") return null;
    return value;
  } catch {
    return null;
  }
}

// The texts of the helper for a send are longer than an error line, and end with what to do.
const MAX_SEND_ERROR_LEN = 300;

function unknownSendWarning(subject, reason) {
  return { title: LOOK_TITLES[subject], body: reason || "The message can have arrived" };
}

function formatHandoffFailure(result, subject) {
  const err = sanitizeErrorLine(result?.error, MAX_SEND_ERROR_LEN);
  if (err) return subject === SEND_SUBJECTS.handoff ? err : `${subject}: ${err}`;
  const outcome = sanitizeErrorLine(result?.outcome);
  if (outcome) return `${subject} failed (${outcome})`;
  return `${subject} failed`;
}

export const MAX_HANDOFF_COMMAND_LEN = 1000;

// The whole form that `handoff_command()` of the helper builds. A coordinator follows any text after
// the arguments as a note of the owner, so nothing else may stand there. An agy target holds its level
// in the model. The names of the harnesses and of the roles are the helper's: a new one must not stop
// the copy, so only their shape is checked. The level is a known word, so no one-word note passes as it.
const HANDOFF_COMMAND = (() => {
  const name = "[a-z][a-z0-9-]*";
  const model = "[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*";
  const level = `(?:${KNOWN_THINKING_LEVELS.join("|")})`;
  const role = `${name}:${name}:${model}(?::${level})?`;
  return new RegExp(`^/(?:tenantext:)?handoff_coordinator ${name} ${model}(?: ${level})?(?: roles=${role}(?:,${role})*)?$`);
})();

/**
 * The `handoff_command` of a preview or Start answer when it has the form above, else null.
 * The helper output is untrusted input.
 */
export function handoffCommandOf(answer) {
  const command = answer?.handoff_command;
  if (typeof command !== "string" || command.length > MAX_HANDOFF_COMMAND_LEN) return null;
  return HANDOFF_COMMAND.test(command) ? command : null;
}

export const MAX_ROLE_MODELS_TEXT_LEN = 2000;
const ROLE_MODELS_TEXT_PREFIX = "[Herdr app Role models] ";
const ROLE_MODELS_TEXT_FORBIDDEN = /[\r\n\u0085\u2028\u2029\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u;
const ROLE_MODELS_TEXT_TRAILING_WS = /[\s\p{Z}]$/u;
const ROLE_MODELS_TEXT_VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

/**
 * The `role_models_text` of a dry-run answer when it is one safe line starting with
 * `[Herdr app Role models] `, has visible characters after the prefix, no trailing whitespace,
 * and is at most 2000 characters, else null.
 * The helper output is untrusted input.
 */
export function roleModelsTextOf(answer) {
  const text = answer?.role_models_text;
  if (typeof text !== "string" || text.length > MAX_ROLE_MODELS_TEXT_LEN) return null;
  if (!text.startsWith(ROLE_MODELS_TEXT_PREFIX)) return null;
  if (ROLE_MODELS_TEXT_FORBIDDEN.test(text)) return null;
  if (ROLE_MODELS_TEXT_TRAILING_WS.test(text)) return null;
  if (!ROLE_MODELS_TEXT_VISIBLE.test(text.slice(ROLE_MODELS_TEXT_PREFIX.length))) return null;
  return text;
}

export function errorText(err) {
  if (!err) return "Helper failed";
  const text = typeof err === "string" ? err : String(err.message ?? err);
  return text.trim() || "Helper failed";
}

export function isUnreachableError(err) {
  return /unreachable|offline|needs login|not connected|lost the core|connection refused/i.test(errorText(err));
}

export function isTimeoutError(err) {
  return /\b(?:timed?\s*out|took longer than)\b/i.test(errorText(err));
}

export function isValidTerminalAddress(value) {
  return typeof value === "string" && TERMINAL_ADDRESS_RE.test(value);
}

function collectClearedAddresses(list) {
  if (!Array.isArray(list)) return { cleared: [], truncated: false };
  const cleared = [];
  const seen = new Set();
  let truncated = false;
  for (const item of list) {
    if (!isValidTerminalAddress(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    if (cleared.length >= MAX_CLEARED_TERMINALS) {
      truncated = true;
      break;
    }
    cleared.push(item);
  }
  return { cleared, truncated };
}

export function sanitizeTerminalAddresses(list) {
  return collectClearedAddresses(list).cleared;
}

/**
 * Reduces untrusted error text to one bounded line, stripping ANSI/CSI sequences,
 * C0 and C1 controls (`\p{Cc}`), and Unicode format characters (`\p{Cf}`, including
 * bidirectional controls).
 */
export function sanitizeErrorLine(text, maxLen = MAX_ERROR_LINE_LEN) {
  if (typeof text !== "string") return "";
  const stripped = text.replace(/(?:\x1b\[|\u009b)[0-9;?]*[ -/]*[@-~]/g, "");
  const lines = stripped.split(/\r?\n|\r|[\u0085\u2028\u2029]/);
  let line = "";
  for (const raw of lines) {
    const cleaned = raw
      .replace(/\p{Cf}/gu, "")
      .replace(/\p{Cc}/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (cleaned) {
      line = cleaned;
      break;
    }
  }
  if (!line) return "";
  if (line.length > maxLen) {
    return `${line.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  return line;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const MISSING_PROGRAM_REASON = /^(?:program not found|no such file or directory(?:\s*\(os error 2\))?|the system cannot find the file specified\.?(?:\s*\(os error 2\))?)$/i;

/**
 * True only for a known pre-dispatch "program missing" diagnostic naming `command`:
 * local `cannot run <cmd>: <NotFound>` (`src/mods.rs:896`) or remote
 * `cannot start <cmd>: <NotFound>` from `hc exec` (`src/mods.rs:943`), with an optional
 * gpui-shell `` `herdr.exec`: `` prefix. Wrapper diagnostics (`hc exec: ...`), other
 * spawn errors (such as `Exec format error` or `Permission denied`), errors naming
 * another executable, and arbitrary messages return false.
 */
export function isMissingHelperError(err, command = DEFAULT_HELPER) {
  const cmd = typeof command === "string" ? command.trim() : "";
  if (!cmd) return false;
  const msg = errorText(err).replace(/^`herdr\.exec`:\s*/, "");
  const match = msg.match(new RegExp(`^cannot (?:run|start) ${escapeRegExp(cmd)}:\\s*(.+)$`));
  if (!match) return false;
  return MISSING_PROGRAM_REASON.test(match[1].trim());
}

function isMissingConfiguredHelper(err, helper) {
  const cmd = typeof helper === "string" && helper.trim() ? helper.trim() : DEFAULT_HELPER;
  return isMissingHelperError(err, cmd) || (cmd === DEFAULT_HELPER && isMissingHelperError(err, FALLBACK_HELPER));
}

function isPreDispatchSpawnError(err, helper, { remote = false } = {}) {
  const cmd = typeof helper === "string" && helper.trim() ? helper.trim() : DEFAULT_HELPER;
  const msg = errorText(err).replace(/^`herdr\.exec`:\s*/, "");
  const matchesCmd = (target) => new RegExp(`^cannot (?:run|start) ${escapeRegExp(target)}:\\s*.+$`).test(msg);
  if (matchesCmd(cmd) || (cmd === DEFAULT_HELPER && matchesCmd(FALLBACK_HELPER))) return true;
  if (remote && /^cannot run hc:\s*.+$/.test(msg)) return true;
  return false;
}

/**
 * Calls the helper through `exec`. When using the default `herdr-role-set` command and
 * spawning fails before dispatch with a known missing-program diagnostic naming
 * `herdr-role-set` (remote `hc exec` runs without a login shell, so PATH can miss
 * ~/.local/bin), retries once with `.local/bin/herdr-role-set` (exec starts in that
 * machine's home directory) if `beforeRetry` allows it (e.g. shared lock ownership
 * still holds and the lock record is renewed for the retry). Every other error is
 * surfaced without retrying.
 */
export async function execHelper(execFn, helper, args, options, { beforeRetry = null } = {}) {
  const cmd = typeof helper === "string" && helper.trim() ? helper.trim() : DEFAULT_HELPER;
  try {
    return await execFn(cmd, args, options);
  } catch (err) {
    if (cmd === DEFAULT_HELPER && isMissingHelperError(err, cmd)) {
      if (typeof beforeRetry === "function" && !beforeRetry()) {
        throw err;
      }
      return await execFn(FALLBACK_HELPER, args, options);
    }
    throw err;
  }
}

export function unreachableMessage(machine) {
  return machine ? `${machine} is unreachable` : "Machine is unreachable";
}

function summarizeRunFailure(result, parsed) {
  if (parsed.ok && typeof parsed.value.error === "string" && parsed.value.error.trim()) {
    const done = typeof parsed.value.done === "number" && parsed.value.done > 0 ? `${parsed.value.done} done; ` : "";
    return `${done}${parsed.value.error.trim()}`;
  }
  const stderr = String(result?.stderr ?? "").trim();
  if (stderr) return stderr.split(/\r?\n/)[0];
  if (parsed.raw) return parsed.raw;
  return `Helper exited with code ${result?.code ?? 1}`;
}

const UNKNOWN_OPTION_RE = /\b(?:unrecognized arguments?|unknown option|unrecognized option|invalid option|unexpected argument|unknown flag|no such option)\b/i;
const COORDINATOR_UNKNOWN_OPTION_RE = /\b(?:unrecognized arguments?|unknown arguments?|unknown option|unrecognized option|invalid option|unexpected argument|unknown flag|no such option)[ \t]*(?::[ \t]*|[ \t]+)['"`]?(--coordinator(?=['"`]?(?:[ \t\r\n,;.)]|$))|\S+)/i;
const COORDINATOR_TOKENS_UNKNOWN_OPTION_RE = /\b(?:unrecognized arguments?|unknown arguments?|unknown option|unrecognized option|invalid option|unexpected argument|unknown flag|no such option)[ \t]*(?::[ \t]*|[ \t]+)['"`]?(--coordinator-tokens(?=['"`]?(?:[ \t\r\n,;.)]|$))|\S+)/i;
const EXIT2_ERROR_KEYS = new Set(["version", "ok", "error"]);

function parseSingleJsonLine(stdout) {
  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length !== 1) return { ok: false, raw: lines[lines.length - 1] ?? "" };
  const raw = lines[0];
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return { ok: true, value, raw };
    }
    return { ok: false, raw };
  } catch {
    return { ok: false, raw };
  }
}

function isExit2ErrorShape(value) {
  return Boolean(
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && value.version === 1
    && value.ok === false
    && typeof value.error === "string"
    && Object.keys(value).every((k) => EXIT2_ERROR_KEYS.has(k)),
  );
}

export function isUnknownOptionResult(result, parsed = null) {
  if (!result || result.code === 0) return false;
  if (parsed && parsed.ok && parsed.value?.version === 1) {
    const err = typeof parsed.value.error === "string" ? parsed.value.error : "";
    return UNKNOWN_OPTION_RE.test(err) && /--models\b/.test(err);
  }
  const combined = `${String(result.stderr ?? "")}\n${String(result.stdout ?? "")}`;
  return UNKNOWN_OPTION_RE.test(combined);
}

function matchesCoordinatorUnknownOption(text) {
  const match = String(text ?? "").match(COORDINATOR_UNKNOWN_OPTION_RE);
  return Boolean(match && match[1] === "--coordinator");
}

export function isUnsupportedCoordinatorResult(result, parsed = null) {
  if (!result || result.code === 0) return false;
  if (parsed && parsed.ok) {
    if (result.code !== 2 || !isExit2ErrorShape(parsed.value)) return false;
    return matchesCoordinatorUnknownOption(parsed.value.error);
  }
  if (parsed && parsed.raw) return false;
  return matchesCoordinatorUnknownOption(result.stderr);
}

function matchesExpectedCoordinatorIds(value, expectedSpace, expectedTab) {
  if (!isValidCoordinatorId(value?.space) || !isValidCoordinatorId(value?.tab)) return false;
  if (expectedSpace !== null && value.space !== expectedSpace) return false;
  if (expectedTab !== null && value.tab !== expectedTab) return false;
  return true;
}

function coordinatorOutcome(status, extra = {}) {
  return {
    ok: status === "set" || status === "already" || status === "none",
    status,
    coordinator: null,
    cleared: [],
    clearedTruncated: false,
    changed: false,
    flagged: false,
    error: null,
    ...extra,
  };
}

/**
 * Parses the untrusted stdout and exit result of `herdr-role-set --coordinator <space> <tab>`.
 * Requires whole, consistent version-1 replies matching the dispatched bare IDs before claiming
 * `"set"`, `"already"`, `"none"`, or `"partial"`. Inconsistent, broken, wrong-version, or
 * `done: 0` replies after launch return `"unconfirmed"`. Nothing from the reply becomes a
 * command or argument.
 */
export function parseCoordinatorOutput(result, { space = null, tab = null } = {}) {
  const parsed = parseSingleJsonLine(result?.stdout);
  if (!result || result.code !== 0) {
    if (isUnsupportedCoordinatorResult(result, parsed)) {
      return coordinatorOutcome("unsupported");
    }
    if (!parsed.ok) {
      const stderrLine = sanitizeErrorLine(result?.stderr);
      const err = stderrLine || (parsed.raw ? "Invalid coordinator response" : `Helper exited with code ${result?.code ?? 1}`);
      return coordinatorOutcome("unconfirmed", { error: err });
    }
    const value = parsed.value;
    if (value.version !== 1) {
      return coordinatorOutcome("unconfirmed", { error: "Unsupported helper version" });
    }
    const err = sanitizeErrorLine(value.error)
      || sanitizeErrorLine(result?.stderr)
      || `Helper exited with code ${result?.code ?? 1}`;
    if (result?.code === 2 && isExit2ErrorShape(value)) {
      return coordinatorOutcome("error", { error: err });
    }
    if (result?.code === 1 && value.ok === false && !Object.prototype.hasOwnProperty.call(value, "done")) {
      const idsOk = matchesExpectedCoordinatorIds(value, space, tab);
      const hasFullShape = idsOk
        && value.dry_run === false
        && isValidTerminalAddress(value.coordinator)
        && Array.isArray(value.cleared)
        && typeof value.changed === "boolean"
        && typeof value.error === "string"
        && sanitizeErrorLine(value.error).length > 0;
      if (
        value.flagged === true
        && hasFullShape
        && !(!value.changed && value.cleared.length > 0)
        && !value.cleared.includes(value.coordinator)
      ) {
        const { cleared, truncated } = collectClearedAddresses(value.cleared);
        return coordinatorOutcome("partial", {
          coordinator: value.coordinator,
          cleared,
          clearedTruncated: truncated,
          changed: value.changed,
          flagged: true,
          error: err,
        });
      }
    }
    return coordinatorOutcome("unconfirmed", { error: err });
  }
  if (!parsed.ok) {
    return coordinatorOutcome("unconfirmed", { error: "Invalid coordinator response" });
  }
  const value = parsed.value;
  if (value.version !== 1) {
    return coordinatorOutcome("unconfirmed", { error: "Unsupported helper version" });
  }
  if (value.ok !== true) {
    return coordinatorOutcome("unconfirmed", { error: sanitizeErrorLine(value.error) || "Invalid coordinator response" });
  }
  if (
    value.dry_run !== false
    || !Array.isArray(value.cleared)
    || typeof value.changed !== "boolean"
    || !matchesExpectedCoordinatorIds(value, space, tab)
  ) {
    return coordinatorOutcome("unconfirmed", { error: "Invalid coordinator response" });
  }
  if (value.coordinator === null) {
    if (value.changed !== false || value.cleared.length > 0) {
      return coordinatorOutcome("unconfirmed", { error: "Invalid coordinator response" });
    }
    return coordinatorOutcome("none");
  }
  if (!isValidTerminalAddress(value.coordinator) || (!value.changed && value.cleared.length > 0)) {
    return coordinatorOutcome("unconfirmed", { error: "Invalid coordinator response" });
  }
  const { cleared, truncated } = collectClearedAddresses(value.cleared);
  return coordinatorOutcome(value.changed ? "set" : "already", {
    coordinator: value.coordinator,
    cleared,
    clearedTruncated: truncated,
    changed: value.changed,
    flagged: true,
  });
}

/** Formats a parsed coordinator outcome into one short notification toast (never with an action). */
export function formatCoordinatorNotification(outcome, { machine = null } = {}) {
  const status = outcome?.status;
  if (status === "set") {
    const cleared = Array.isArray(outcome.cleared) ? outcome.cleared : [];
    const clearedNote = outcome.clearedTruncated
      ? ` (cleared ${cleared.length}+)`
      : cleared.length > 0
        ? (cleared.length <= 3 ? ` (cleared ${cleared.join(", ")})` : ` (cleared ${cleared.length})`)
        : "";
    return {
      title: "Coordinator set",
      body: `${outcome.coordinator} is now the coordinator${clearedNote}`,
      level: "success",
    };
  }
  if (status === "already") {
    return {
      title: "Coordinator unchanged",
      body: `${outcome.coordinator} is already the coordinator`,
      level: "info",
    };
  }
  if (status === "none") {
    return {
      title: "No coordinator set",
      body: "No agent in this tab",
      level: "warning",
    };
  }
  if (status === "partial") {
    const prefix = `${outcome.coordinator} is set, but a step failed`;
    const cause = sanitizeErrorLine(outcome.error, 100);
    return {
      title: "Coordinator set with error",
      body: cause ? `${prefix}: ${cause}` : prefix,
      level: "warning",
    };
  }
  if (status === "unconfirmed") {
    const cause = sanitizeErrorLine(outcome.error, 90);
    return {
      title: "Coordinator change not confirmed",
      body: cause
        ? `Result not confirmed (coordinator may have changed): ${cause}`
        : "Result not confirmed; the coordinator may have changed",
      level: "warning",
    };
  }
  if (status === "unsupported") {
    const where = typeof machine === "string" && machine.length > 0 ? `on ${machine}` : "on this machine";
    return {
      title: "Helper update needed",
      body: `herdr-role-set ${where} does not support --coordinator yet`,
      level: "warning",
    };
  }
  if (status === "busy") {
    return {
      title: "Set coordinator",
      body: COORDINATOR_BUSY_MESSAGE,
      level: "warning",
    };
  }
  return {
    title: "Set coordinator failed",
    body: sanitizeErrorLine(outcome?.error) || "Could not set coordinator",
    level: "error",
  };
}

/**
 * Parses the untrusted stdout and exit result of `herdr-role-set --models`.
 * Returns `{ ok, status, known, models, thinking, error, table }`.
 * Unknown providers in `providers` are ignored; model ids are validated against
 * `copilot/[A-Za-z0-9._-]{1,64}`, deduplicated and capped at 64; thinking levels
 * are filtered to known panel level names (excluding `off`).
 * `table` is the model table of the machine (`role-set-table.js`, `parseTableField`): it is read from
 * the one JSON line also when the Copilot listing failed (exit 1), and it is `unsupported` for a helper
 * whose answer has no `table` field.
 */
export function parseModelsOutput(result) {
  const parsed = parseSingleJsonLine(result?.stdout);
  return { ...parseCopilotModels(result, parsed), table: modelsTableOf(result, parsed) };
}

// The table is read only from an answer that the contract names: exit 0 with `ok: true`, or exit 1 with
// `ok: false` (a failed Copilot listing). Exit 2 (bad input) and an envelope that contradicts itself are not read.
function modelsTableOf(result, parsed) {
  if (parsed.ok && parsed.value.version === 1) {
    const listed = result?.code === 0 && parsed.value.ok === true;
    const copilotFailed = result?.code === 1 && parsed.value.ok === false;
    if (listed || copilotFailed) return parseTableField(parsed.value.table, FIXED_LABEL_HARNESS);
  }
  if (isUnknownOptionResult(result, parsed)) return emptyTable("unsupported");
  return emptyTable("error", "Could not read the model table");
}

function parseCopilotModels(result, parsed) {
  if (!result || result.code !== 0) {
    if (isUnknownOptionResult(result, parsed)) {
      return { ok: false, status: "unsupported", known: true, models: [], thinking: [], error: null };
    }
    const err = parsed.ok && typeof parsed.value.error === "string" && parsed.value.error.trim()
      ? parsed.value.error.trim()
      : (String(result?.stderr ?? "").trim().split(/\r?\n/)[0] || `Helper exited with code ${result?.code ?? 1}`);
    return { ok: false, status: "error", known: false, models: [], thinking: [], error: err };
  }
  if (!parsed.ok) {
    return { ok: false, status: "error", known: false, models: [], thinking: [], error: "Invalid models response" };
  }
  const value = parsed.value;
  if (value.version !== 1) {
    return { ok: false, status: "error", known: false, models: [], thinking: [], error: "Unsupported models version" };
  }
  if (value.ok !== true) {
    const err = typeof value.error === "string" && value.error.trim() ? value.error.trim() : "Helper refused model listing";
    return { ok: false, status: "error", known: false, models: [], thinking: [], error: err };
  }
  const providers = value.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    return { ok: false, status: "error", known: false, models: [], thinking: [], error: "Missing providers map" };
  }
  if (!Object.prototype.hasOwnProperty.call(providers, "copilot")) {
    return { ok: true, status: "ok", known: true, models: [], thinking: [], error: null };
  }
  const copilot = providers.copilot;
  if (!copilot || typeof copilot !== "object" || Array.isArray(copilot)) {
    return { ok: false, status: "error", known: false, models: [], thinking: [], error: "Invalid copilot provider entry" };
  }
  if (!Array.isArray(copilot.models)) {
    return { ok: false, status: "error", known: false, models: [], thinking: [], error: "Invalid copilot models list" };
  }
  if (copilot.thinking !== undefined && !Array.isArray(copilot.thinking)) {
    return { ok: false, status: "error", known: false, models: [], thinking: [], error: "Invalid copilot thinking list" };
  }

  const models = [];
  const seenModels = new Set();
  for (const rawModel of copilot.models) {
    if (!isValidCopilotModel(rawModel)) continue;
    if (seenModels.has(rawModel)) continue;
    seenModels.add(rawModel);
    models.push(rawModel);
    if (models.length >= MAX_COPILOT_MODELS) break;
  }

  const thinking = [];
  const seenThinking = new Set();
  for (const rawLevel of copilot.thinking ?? []) {
    if (typeof rawLevel !== "string" || !KNOWN_THINKING_SET.has(rawLevel)) continue;
    if (seenThinking.has(rawLevel)) continue;
    seenThinking.add(rawLevel);
    thinking.push(rawLevel);
  }

  return { ok: true, status: "ok", known: true, models, thinking, error: null };
}

function matchesCoordinatorTokensUnknownOption(text) {
  const match = String(text ?? "").match(COORDINATOR_TOKENS_UNKNOWN_OPTION_RE);
  return Boolean(match && match[1] === "--coordinator-tokens");
}

export function isUnsupportedCoordinatorTokensResult(result, parsed = null) {
  if (!result || result.code === 0) return false;
  if (parsed && parsed.ok) {
    if (result.code !== 2 || !isExit2ErrorShape(parsed.value)) return false;
    return matchesCoordinatorTokensUnknownOption(parsed.value.error);
  }
  if (parsed && parsed.raw) return false;
  return matchesCoordinatorTokensUnknownOption(result.stderr);
}

/**
 * Parses the untrusted stdout and exit result of `herdr-role-set --coordinator-tokens`.
 * Returns `{ ok, status, spaces, error }`.
 * Only valid bare space IDs without `/` are accepted so one machine's helper cannot write or
 * clear another machine's entries; non-null invalid token values are ignored so existing counts
 * for those spaces stay untouched.
 */
export function parseCoordinatorTokensOutput(result) {
  const parsed = parseSingleJsonLine(result?.stdout);
  if (!result || result.code !== 0) {
    if (isUnsupportedCoordinatorTokensResult(result, parsed)) {
      return { ok: false, status: "unsupported", spaces: null, error: null };
    }
    const err = parsed.ok && typeof parsed.value.error === "string" && parsed.value.error.trim()
      ? parsed.value.error.trim()
      : (String(result?.stderr ?? "").trim().split(/\r?\n/)[0] || `Helper exited with code ${result?.code ?? 1}`);
    return { ok: false, status: "error", spaces: null, error: err };
  }
  if (!parsed.ok) {
    return { ok: false, status: "error", spaces: null, error: "Invalid coordinator-tokens response" };
  }
  const value = parsed.value;
  if (value.version !== 1) {
    return { ok: false, status: "error", spaces: null, error: "Unsupported coordinator-tokens version" };
  }
  if (value.ok !== true) {
    const err = typeof value.error === "string" && value.error.trim() ? value.error.trim() : "Helper refused coordinator token query";
    return { ok: false, status: "error", spaces: null, error: err };
  }
  const rawSpaces = value.spaces;
  if (!rawSpaces || typeof rawSpaces !== "object" || Array.isArray(rawSpaces)) {
    return { ok: false, status: "error", spaces: null, error: "Missing spaces map" };
  }
  const spaces = new Map();
  for (const [rawId, rawTokens] of Object.entries(rawSpaces)) {
    if (!isValidBareId(rawId) || rawId.includes("/")) continue;
    if (rawTokens === null) {
      spaces.set(rawId, null);
      continue;
    }
    const normalized = normalizeCoordinatorTokens(rawTokens);
    if (normalized !== null) {
      spaces.set(rawId, normalized);
    }
  }
  return { ok: true, status: "ok", spaces, error: null };
}

let sharedRunner = null;
let nextRunnerId = 0;

// A dry-run answer without its raw `table_roles` and `start_refusal`: the runner keeps only their checked values.
function withoutTableFields(value) {
  const out = { ...value };
  delete out.table_roles;
  delete out.start_refusal;
  return out;
}

function emptySync() {
  return { open: false, needsRefresh: false, spaceId: null, key: null, helper: null, reachable: true, owner: null, previewEpoch: 0 };
}

function emptyModelsSync() {
  return { open: false, spaceId: null, helper: null, reachable: true, owner: null };
}

function parseActiveRunRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.token !== "string" || !raw.token) return null;
  if (
    raw.kind !== "dry-run"
    && raw.kind !== "start"
    && raw.kind !== "models"
    && raw.kind !== "coordinator"
    && raw.kind !== "coordinator-tokens"
  ) return null;
  if (typeof raw.startedAt !== "number" || !Number.isFinite(raw.startedAt)) return null;
  const kind = raw.kind === "dry-run" && raw.action === "coordinator"
    ? "coordinator"
    : raw.kind === "models" && raw.action === "coordinator-tokens"
      ? "coordinator-tokens"
      : raw.kind;
  const hasTimeout = typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout > 0;
  const hasGrace = typeof raw.grace === "number" && Number.isFinite(raw.grace) && raw.grace >= 0;
  if (hasTimeout && hasGrace) {
    return {
      token: raw.token,
      kind,
      spaceId: typeof raw.spaceId === "string" ? raw.spaceId : null,
      startedAt: raw.startedAt,
      timeout: raw.timeout,
      grace: raw.grace,
      legacy: false,
    };
  }
  // Legacy record (e.g. from an early version without `grace`, written with `Date.now()`):
  // quarantine for the largest possible run lifetime from `startedAt` rather than
  // discarding it as junk. Records without `grace` use the wall clock; records
  // carrying `grace` stay on the monotonic clock.
  return {
    token: raw.token,
    kind,
    spaceId: typeof raw.spaceId === "string" ? raw.spaceId : null,
    startedAt: raw.startedAt,
    timeout: MAX_RECORD_AGE_MS,
    grace: 0,
    legacy: !hasGrace,
  };
}

function readActiveRunRecord(sharedFn) {
  if (typeof sharedFn !== "function") return null;
  return parseActiveRunRecord(sharedFn(ACTIVE_RUN_KEY));
}

function readPreviewEpochs(sharedFn) {
  const epochs = new Map();
  if (typeof sharedFn !== "function") return epochs;
  const raw = sharedFn(PREVIEW_EPOCH_KEY);
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [id, epoch] = entry;
      if (typeof id === "string" && id.length > 0 && typeof epoch === "number" && Number.isFinite(epoch) && epoch > 0) {
        epochs.set(id, epoch);
      }
    }
    return epochs;
  }
  if (raw && typeof raw === "object") {
    for (const [id, epoch] of Object.entries(raw)) {
      if (id.length > 0 && typeof epoch === "number" && Number.isFinite(epoch) && epoch > 0) {
        epochs.set(id, epoch);
      }
    }
  }
  return epochs;
}

function writePreviewEpochs(setSharedFn, epochs) {
  if (typeof setSharedFn !== "function") return;
  const pairs = [];
  for (const [id, epoch] of epochs) {
    if (typeof id === "string" && id.length > 0 && typeof epoch === "number" && Number.isFinite(epoch) && epoch > 0) {
      pairs.push([id, epoch]);
    }
  }
  setSharedFn(PREVIEW_EPOCH_KEY, pairs);
}

function readCoordinatorTokensMap(sharedFn) {
  const entries = new Map();
  if (typeof sharedFn !== "function") return entries;
  const raw = sharedFn(COORDINATOR_TOKENS_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return entries;
  for (const [id, entry] of Object.entries(raw)) {
    if (!id || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const tokens = normalizeCoordinatorTokens(entry.tokens);
    if (tokens === null) continue;
    const at = typeof entry.at === "number" && Number.isFinite(entry.at) ? entry.at : null;
    entries.set(id, { tokens, at });
  }
  return entries;
}

function writeCoordinatorTokensMap(setSharedFn, entries) {
  if (typeof setSharedFn !== "function") return;
  const out = {};
  for (const [id, entry] of entries) {
    if (typeof id !== "string" || !id || !entry) continue;
    const tokens = normalizeCoordinatorTokens(entry.tokens);
    if (tokens === null) continue;
    const at = typeof entry.at === "number" && Number.isFinite(entry.at) ? entry.at : null;
    Object.defineProperty(out, id, {
      value: { tokens, at },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  setSharedFn(COORDINATOR_TOKENS_KEY, out);
}

/**
 * Returns the single module-scoped RoleSetRunner shared across every live view of the mod,
 * so helper dry runs and Start runs never overlap across multiple sidebar views.
 */
export function sharedRoleSetRunner(options) {
  if (!sharedRunner) {
    sharedRunner = new RoleSetRunner(options);
  }
  return sharedRunner;
}

/**
 * Single-flight controller for helper dry-run previews and Start executions.
 * Each operation holds the local and shared locks until it settles or its monotonic
 * timeout + grace expires. A reload can keep this runner without closing the old view
 * or settling its exec promise. Closing a view cancels its queued work, not its lock.
 */
function defaultSleep(ms) {
  if (typeof globalThis.setTimeout === "function") {
    return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
  }
  return Promise.resolve();
}

function defaultDetach(fn) {
  return fn();
}

export class RoleSetRunner {
  constructor({ exec, readTextFile = null, onToast = () => {}, shared = null, setShared = null, now = monotonicNow, wallNow = () => Date.now(), sleep = defaultSleep, detach = defaultDetach }) {
    this.exec = exec;
    // herdr's readTextFile: the handoff send result is read with it, never with a program.
    this.readTextFile = typeof readTextFile === "function" ? readTextFile : null;
    this.onToast = onToast;
    this.shared = shared;
    this.setShared = setShared;
    this.now = now;
    this.wallNow = wallNow;
    this.sleep = typeof sleep === "function" ? sleep : defaultSleep;
    this.detach = typeof detach === "function" ? detach : defaultDetach;
    this.inFlight = null;
    this.pendingDryRun = null;
    this.pendingModels = null;
    this.pendingAccounts = new Map();
    this.accountErrors = new Map();
    this.unconfirmedAccounts = new Set();
    this.pendingAccountRead = null;
    this.pendingCoordinatorTokens = [];
    this._lastCoordinatorTokensAt = new Map();
    this._recovering = new Set();
    this.states = new Map();
    this.coordinatorTokens = new Map();
    this._localPreviewEpochs = new Map();
    this._handoffWatches = new Map();
    this._handoffFailures = new Map();
    this._handoffCopied = null; // { spaceId, key, kind } of the last press that copied text
    this._spaceStartTokens = new Map();
    this.modelsByMachine = new Map();
    // Per machine key: `{ sig, turn, status, error }` of the last answered model table; `turn` grows when an answer
    // differs. A failed read does not change it: the Start gate keeps the last table that the helper answered.
    this._tableTurns = new Map();
    // Each `<machine key>\n<helper>` whose helper gave a table field (`--models`) or a refusal field (dry run).
    this._tableFieldHelpers = new Set();
    this.lastSync = emptySync();
    this.lastModelsSync = emptyModelsSync();
    this.version = 0;
    this._listeners = new Set();
    nextRunnerId += 1;
    this._instanceId = `r${nextRunnerId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this._seq = 0;
  }

  _nextToken() {
    this._seq += 1;
    return `${this._instanceId}:${this._seq}`;
  }

  /**
   * Registers a change listener and returns an idempotent unsubscribe callback.
   * Views subscribe on init and unsubscribe on close so closed views are never retained.
   */
  subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    this._listeners.add(fn);
    return () => {
      this._listeners.delete(fn);
    };
  }

  _emitChange({ defer = false } = {}) {
    this.version += 1;
    const version = this.version;
    const dispatch = () => {
      for (const listener of [...this._listeners]) {
        if (!this._listeners.has(listener)) continue;
        try {
          listener(version);
        } catch {}
      }
    };
    if (defer) {
      Promise.resolve().then(dispatch);
    } else {
      dispatch();
    }
  }

  _previewEpoch(spaceId) {
    if (!spaceId) return 0;
    const local = this._localPreviewEpochs.get(spaceId) ?? 0;
    const sharedEpoch = readPreviewEpochs(this.shared).get(spaceId) ?? 0;
    return Math.max(local, sharedEpoch);
  }

  _markPreviewStale(spaceId) {
    if (!spaceId) return null;
    const prevLocal = this._localPreviewEpochs.get(spaceId) ?? 0;
    const sharedEpochs = readPreviewEpochs(this.shared);
    const prevShared = sharedEpochs.get(spaceId) ?? 0;
    const next = Math.max(prevLocal, prevShared) + 1;
    this._localPreviewEpochs.set(spaceId, next);
    if (typeof this.setShared === "function") {
      sharedEpochs.set(spaceId, next);
      writePreviewEpochs(this.setShared, sharedEpochs);
    }
    return { spaceId, prevLocal, prevShared, next };
  }

  _restorePreviewMark(mark, token) {
    if (!mark) return;
    if (this.inFlight?.token !== token || !this._ownsSharedRun(token)) return;
    const { spaceId, prevLocal, prevShared, next } = mark;
    if (this._localPreviewEpochs.get(spaceId) === next) {
      if (prevLocal > 0) this._localPreviewEpochs.set(spaceId, prevLocal);
      else this._localPreviewEpochs.delete(spaceId);
    }
    if (typeof this.setShared === "function") {
      const sharedEpochs = readPreviewEpochs(this.shared);
      if (sharedEpochs.get(spaceId) === next) {
        if (prevShared > 0) sharedEpochs.set(spaceId, prevShared);
        else sharedEpochs.delete(spaceId);
        writePreviewEpochs(this.setShared, sharedEpochs);
      }
    }
  }

  _writeSharedRun(entry) {
    if (typeof this.setShared !== "function" || !entry) return;
    // Write coordinator runs with `kind: "dry-run"` and `action: "coordinator"`, and
    // token reads and account changes with `kind: "models"` and their own action,
    // so older runner copies (which only accept "dry-run", "start", and "models")
    // honor the live lock for its full `timeout + grace` lease instead of pruning it.
    const wireKind = entry.kind === "coordinator"
      ? "dry-run"
      : entry.kind === "coordinator-tokens" || entry.kind === "active"
        ? "models"
        : entry.kind;
    const record = {
      token: entry.token,
      kind: wireKind,
      spaceId: entry.spaceId ?? null,
      startedAt: entry.startedAt,
      timeout: entry.timeout,
      grace: entry.grace,
    };
    if (wireKind !== entry.kind) {
      record.action = entry.kind;
    }
    this.setShared(ACTIVE_RUN_KEY, record);
  }

  _clearSharedRun(token) {
    if (typeof this.setShared !== "function") return;
    if (typeof this.shared === "function") {
      const current = readActiveRunRecord(this.shared);
      if (!current || (token && current.token !== token)) return;
    }
    this.setShared(ACTIVE_RUN_KEY, null);
  }

  _isLiveRecord(record) {
    if (!record) return false;
    const now = record.legacy ? this.wallNow() : this.now();
    if (typeof now !== "number" || !Number.isFinite(now)) return false;
    if (typeof record.startedAt !== "number" || !Number.isFinite(record.startedAt) || record.startedAt < 0) return false;
    if (typeof record.timeout !== "number" || !Number.isFinite(record.timeout) || record.timeout <= 0) return false;
    if (typeof record.grace !== "number" || !Number.isFinite(record.grace) || record.grace < 0) return false;
    const elapsed = now - record.startedAt;
    if (elapsed < 0) return false;
    const expiry = Math.min(record.timeout + record.grace, MAX_RECORD_AGE_MS);
    return elapsed < expiry;
  }

  _ownsSharedRun(token) {
    if (typeof this.shared !== "function" || typeof this.setShared !== "function") {
      return true;
    }
    const current = readActiveRunRecord(this.shared);
    return current !== null && current.token === token && this._isLiveRecord(current);
  }

  _ownsRun(token) {
    return this._liveInFlight()?.token === token && this._ownsSharedRun(token);
  }

  _renewRunForFallback(token) {
    const live = this._liveInFlight();
    if (!live || live.token !== token) return false;
    if (!this._ownsSharedRun(token)) return false;
    const startedAt = this.now();
    if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt < 0) return false;
    live.startedAt = startedAt;
    this._writeSharedRun(live);
    return true;
  }

  _liveInFlight() {
    return this._isLiveRecord(this.inFlight) ? this.inFlight : null;
  }

  _liveExternalRun() {
    const record = readActiveRunRecord(this.shared);
    if (!record) return null;
    const local = this._liveInFlight();
    if (local && record.token === local.token) return null;
    return this._isLiveRecord(record) ? record : null;
  }

  _pruneStaleLocal() {
    if (!this.inFlight) {
      // Another runner held the lock when we lost a write. Read first when it releases.
      if (!this.pendingAccountRead || this._liveExternalRun()) return false;
      this._drainQueue(this._takeNextPending(), { deferFirstEmit: true });
      return true;
    }
    const { token, kind, spaceId, machine, requestKey, panelSync } = this.inFlight;
    if (this._liveInFlight() && (kind !== "active" || this._ownsSharedRun(token))) return false;
    if (kind === "active") this._lostAccountRun();
    this.inFlight = null;
    this._clearSharedRun(token);
    if (kind === "dry-run" && this.states.get(spaceId)?.status === "checking") {
      this.states.delete(spaceId);
    } else if (kind === "models") {
      const key = machineKey(machine);
      const entry = this.modelsByMachine.get(key);
      if (entry?.loading) this.modelsByMachine.set(key, { ...entry, loading: false });
    }
    // Allow one recovery per kind, machine and helper until a call settles. After that,
    // keep the normal poll interval and the same panel change triggers as a failed reply.
    if (requestKey && !this._recovering.has(requestKey)) {
      this._recovering.add(requestKey);
      if (kind === "coordinator-tokens") this._lastCoordinatorTokensAt.delete(requestKey);
      if (panelSync) panelSync.expired = true; // a replacement view can refresh the lost request
    }

    // The old promise may never drain the queue. Resume current requests under a new
    // token, but never take the lock from another runner or replay a closed panel.
    if (this._liveExternalRun()) {
      this._discardPending();
      return true;
    }
    const next = this._takeNextPending();
    if (next) this._drainQueue(next, { deferFirstEmit: true });
    return true;
  }

  /** Clears expired local runs even without close(), and stale or malformed shared records. */
  pruneStale() {
    let cleared = this._pruneStaleLocal();
    if (typeof this.shared === "function") {
      const raw = this.shared(ACTIVE_RUN_KEY);
      if (raw !== null && raw !== undefined) {
        const record = parseActiveRunRecord(raw);
        if (!record) {
          if (typeof this.setShared === "function") {
            this.setShared(ACTIVE_RUN_KEY, null);
            cleared = true;
          }
        } else if (record.token !== this.inFlight?.token && !this._isLiveRecord(record)) {
          this._clearSharedRun(record.token);
          cleared = true;
        }
      }
    }
    // Popup teardown can cancel host promises started in its event, even in a zero-delay
    // timer. The sidebar tick starts picks here, also after another mod releases the lock.
    if (this.pendingAccounts.size && !this.isBusy()) {
      this._drainQueue(this._takeNextPending());
      return true;
    }
    return cleared;
  }

  /**
   * Detaches a closing view from queued preview / models interest without releasing an
   * in-flight helper lock: the helper OS process outlives the view and only releases
   * the lock when the operation ends (or expires past `timeout + grace` if stranded).
   */
  releaseOwner(owner) {
    if (!owner) return;
    let changed = false;
    if (this.inFlight && this.inFlight.owner === owner) {
      this.inFlight.owner = null;
    }
    if (this.pendingDryRun && this.pendingDryRun.owner === owner) {
      this.pendingDryRun = null;
      changed = true;
    }
    if (this.pendingModels && this.pendingModels.owner === owner) {
      this.pendingModels = null;
      changed = true;
    }
    for (const pick of this.pendingAccounts.values()) {
      if (pick.owner === owner) {
        this._cancelAccount(pick);
        changed = true;
      }
    }
    if (this.pendingCoordinatorTokens.length) {
      const next = this.pendingCoordinatorTokens.filter((entry) => entry.owner !== owner);
      if (next.length !== this.pendingCoordinatorTokens.length) {
        this.pendingCoordinatorTokens = next;
        changed = true;
      }
    }
    if (this.lastSync.owner === owner) {
      this.lastSync = emptySync();
      changed = true;
    }
    if (this.lastModelsSync.owner === owner) {
      this.accountErrors.clear();
      this.lastModelsSync = emptyModelsSync();
      changed = true;
    }
    if (changed) this._emitChange();
  }

  /** How often the model table of a machine changed in this runner: a preview of an older turn is run again. */
  _tableTurn(machine) {
    return this._tableTurns.get(machineKey(machine))?.turn ?? 0;
  }

  // Notes the table of a `--models` answer. A failed read says nothing about the table, so only an answered table
  // counts; the first answer of a machine starts at turn 0.
  _noteTable(mKey, table) {
    if (!table || table.status === "error" || table.status === "idle") return;
    const sig = JSON.stringify(table);
    const prev = this._tableTurns.get(mKey);
    const fact = { sig, status: table.status, error: table.error ?? null };
    if (!prev) this._tableTurns.set(mKey, { ...fact, turn: 0 });
    else if (prev.sig !== sig) this._tableTurns.set(mKey, { ...fact, turn: prev.turn + 1 });
  }

  // A helper that gave a table field or a refusal field once is held to the Start gate of the table: its dry run
  // must give a known `start_refusal` of this space. A helper that never gave one keeps the Start of before.
  _noteTableFields(machine, helper) {
    this._tableFieldHelpers.add(`${machineKey(machine)}\n${helper}`);
  }

  _gaveTableFields(machine, helper) {
    return this._tableFieldHelpers.has(`${machineKey(machine)}\n${helper}`);
  }

  modelsForMachine(machine) {
    const entry = this.modelsByMachine.get(machineKey(machine));
    if (!entry) {
      return { status: "idle", known: false, loading: false, models: [], thinking: [], error: null, table: emptyTable("idle") };
    }
    return entry;
  }

  isRunning() {
    const local = this._liveInFlight();
    if (local) return local.kind === "start";
    return this._liveExternalRun()?.kind === "start";
  }

  isBusy() {
    return this._liveInFlight() !== null || this._liveExternalRun() !== null;
  }

  _recordCoordinatorTokens(spaceId, tokens, token) {
    if (!spaceId) return;
    const normalized = tokens === null ? null : normalizeCoordinatorTokens(tokens);
    if (tokens !== null && normalized === null) return;
    const at = this.wallNow();
    if (normalized === null) {
      this.coordinatorTokens.delete(spaceId);
    } else {
      this.coordinatorTokens.set(spaceId, { tokens: normalized, at });
    }
    if (typeof this.setShared === "function" && (!token || this._ownsSharedRun(token))) {
      const stored = typeof this.shared === "function"
        ? readCoordinatorTokensMap(this.shared)
        : new Map(this.coordinatorTokens);
      if (normalized === null) {
        if (!stored.has(spaceId)) return;
        stored.delete(spaceId);
      } else {
        // An equal count is not written again: each shared write refreshes every mod.
        if (stored.get(spaceId)?.tokens === normalized) return;
        stored.set(spaceId, { tokens: normalized, at });
      }
      writeCoordinatorTokensMap(this.setShared, stored);
    }
  }

  _recordCoordinatorTokensBatch(machine, parsedSpaces, token) {
    const targetMachine = typeof machine === "string" && machine.length > 0 ? machine : null;
    const fullId = (bareId) => (targetMachine ? `${targetMachine}/${bareId}` : bareId);
    const at = this.wallNow();
    const fullParsed = new Map();
    for (const [bareId, value] of parsedSpaces) {
      fullParsed.set(fullId(bareId), value);
    }

    const applyTo = (map) => {
      let changed = false;
      for (const [id, value] of fullParsed) {
        if (value === null) {
          if (map.delete(id)) changed = true;
        } else if (map.get(id)?.tokens !== value) {
          map.set(id, { tokens: value, at });
          changed = true;
        }
      }
      return changed;
    };

    const localChanged = applyTo(this.coordinatorTokens);
    if (typeof this.setShared === "function" && (!token || this._ownsSharedRun(token))) {
      if (typeof this.shared === "function") {
        const stored = readCoordinatorTokensMap(this.shared);
        if (applyTo(stored)) {
          writeCoordinatorTokensMap(this.setShared, stored);
        }
      } else if (localChanged) {
        writeCoordinatorTokensMap(this.setShared, this.coordinatorTokens);
      }
    }
  }

  /**
   * Drops the token counts of deleted spaces from memory and from shared storage, writing only on
   * a change. A count goes only when its space's machine is listed, its layout is ready, and it
   * lacks the space: a machine that is loading, away or not listed yet keeps its counts.
   */
  pruneCoordinatorTokens(liveSpaces, liveMachines) {
    const gone = deletedSpacePredicate(liveSpaces, liveMachines);
    if (!gone) return false;
    for (const id of [...this.coordinatorTokens.keys()]) if (gone(id)) this.coordinatorTokens.delete(id);
    if (typeof this.shared !== "function" || typeof this.setShared !== "function") return false;
    try {
      const stored = readCoordinatorTokensMap(this.shared);
      const kept = new Map([...stored].filter(([id]) => !gone(id)));
      if (kept.size === stored.size) return false;
      writeCoordinatorTokensMap(this.setShared, kept);
      return true;
    } catch {
      return false;
    }
  }

  /** The last known coordinator token count of a space, or null. Never throws: the bar must not block the preview or Start. */
  coordinatorTokensFor(spaceId) {
    if (typeof spaceId !== "string" || !spaceId) return null;
    try {
      if (typeof this.shared === "function" && typeof this.setShared === "function") {
        return readCoordinatorTokensMap(this.shared).get(spaceId)?.tokens ?? null;
      }
      const local = this.coordinatorTokens.get(spaceId);
      if (local) return local.tokens;
      if (typeof this.shared === "function") {
        return readCoordinatorTokensMap(this.shared).get(spaceId)?.tokens ?? null;
      }
    } catch {
      return this.coordinatorTokens.get(spaceId)?.tokens ?? null;
    }
    return null;
  }

  _handoffFailureFor(spaceId, key, previewEpoch) {
    if (!spaceId) return null;
    const entry = this._handoffFailures.get(spaceId);
    if (!entry || entry.key !== key || (entry.previewEpoch ?? 0) !== previewEpoch) return null;
    return entry;
  }

  _previewStateFor(space, roles, { reachable = true } = {}) {
    if (!space) return { status: "idle", preview: "", ready: false, error: null, busy: false, stale: false, coordinatorTokens: null };
    const coordinatorTokens = this.coordinatorTokensFor(space.id);
    if (!reachable) {
      return {
        status: "error",
        preview: "",
        ready: false,
        error: unreachableMessage(space.machine),
        unreachable: true,
        missingHelper: false,
        busy: false,
        stale: false,
        coordinatorTokens,
      };
    }
    const external = this._liveExternalRun();
    const key = buildSetJson(space, roles);
    const st = this.states.get(space.id);
    const previewEpoch = this._previewEpoch(space.id);
    if (external) {
      if (external.kind === "models" || external.kind === "coordinator-tokens") {
        if (st && st.key === key && (st.previewEpoch ?? 0) === previewEpoch && st.status !== "checking") {
          return { ...st, busy: true, stale: false, coordinatorTokens };
        }
        return {
          status: external.kind === "coordinator-tokens" ? "idle" : "checking",
          preview: "",
          ready: false,
          error: null,
          unreachable: false,
          missingHelper: false,
          busy: true,
          stale: previewEpoch > 0 && (!st || (st.previewEpoch ?? 0) !== previewEpoch),
          coordinatorTokens,
        };
      }
      return {
        status: "busy",
        preview: RUN_IN_PROGRESS_MESSAGE,
        ready: false,
        error: null,
        unreachable: false,
        missingHelper: false,
        busy: true,
        stale: false,
        coordinatorTokens,
      };
    }
    const local = this._liveInFlight();
    const checkingThisSpace = local?.kind === "dry-run" && local.spaceId === space.id;
    if (!st) {
      if (previewEpoch > 0) {
        return {
          status: checkingThisSpace ? "checking" : "idle",
          preview: "",
          ready: false,
          error: null,
          busy: false,
          stale: true,
          coordinatorTokens,
        };
      }
      return { status: "idle", preview: "", ready: false, error: null, busy: false, stale: false, coordinatorTokens };
    }
    if (st.key !== key || (st.previewEpoch ?? 0) !== previewEpoch) {
      return {
        status: checkingThisSpace ? "checking" : "idle",
        preview: "",
        ready: false,
        error: null,
        busy: false,
        stale: true,
        coordinatorTokens,
      };
    }
    if (st.status === "checking" && !checkingThisSpace) {
      return { status: "idle", preview: "", ready: false, error: null, busy: false, stale: previewEpoch > 0, coordinatorTokens };
    }
    return { ...st, busy: false, stale: false, coordinatorTokens };
  }

  stateFor(space, roles, { reachable = true } = {}) {
    let base = this._previewStateFor(space, roles, { reachable });
    if (!space || !reachable) return base;
    const current = base.status === "ok" && !base.stale;
    base = { ...base, startRefusal: this._startRefusal(space, base), tableRoles: current ? (base.tableRoles ?? null) : null };
    const copied = this._handoffCopied;
    if (copied?.spaceId === space.id && !base.stale && copied.key === buildSetJson(space, roles)) {
      if (copied.kind === "role-models") {
        base = { ...base, roleModelsCopied: true, copiedFromButton: copied.source === "copy" };
      } else {
        base = { ...base, handoffCopied: true, copiedFromButton: copied.source === "copy" };
      }
    }
    if (base.status === "error" || base.status === "busy" || base.stale) return base;
    const key = buildSetJson(space, roles);
    const previewEpoch = this._previewEpoch(space.id);
    const lateFailure = this._handoffFailureFor(space.id, key, previewEpoch);
    if (!lateFailure) return base;
    return {
      ...base,
      status: "error",
      preview: "",
      ready: false,
      error: lateFailure.error,
      unreachable: false,
      missingHelper: false,
    };
  }

  canStart(space, roles, { reachable = true } = {}) {
    if (!space || !reachable) return false;
    if (this.isBusy() || this.pendingAccounts.size) return false;
    const st = this._previewStateFor(space, roles, { reachable });
    if (st.status === "error" || st.status === "checking" || st.status === "busy" || st.stale || st.missingHelper || st.unreachable) return false;
    if (this._startRefusal(space, st)) return false;
    return true;
  }

  /**
   * Why Start is off for this set, or null. The gate fails closed on what is known:
   * - While the last answered model table of the machine is not valid, the helper refuses each Start, also of old
   *   labels: Start is off whatever a preview says. A failed `--models` read is no answer and keeps that table; so
   *   does an answer with no table field of a helper that gave table fields before.
   * - Else the `start_refusal` of the current preview of this space and set. A helper that gave a table or refusal
   *   field must give a known one: with no known `null`, Start is off.
   * Null is no promise: a real Start can still fail. Copy does not read this.
   */
  _startRefusal(space, st) {
    const table = this._tableTurns.get(machineKey(space?.machine ?? null));
    if (table?.status === "invalid") return `Start is off: the model table is not valid: ${table.error || "the helper gives no cause"}`;
    if (st?.status !== "ok" || st.stale) return null;
    if (st.refusalKnown) return st.refusal ?? null;
    return st.refusalRequired ? NO_KNOWN_REFUSAL_MESSAGE : null;
  }

  _addAccountError(key, line) {
    if (!this.accountErrors.has(key)) this.accountErrors.set(key, new Set());
    this.accountErrors.get(key).add(line);
  }

  _cancelAccount(pick) {
    if (this.pendingAccounts.get(pick.family) === pick) this.pendingAccounts.delete(pick.family);
    this._addAccountError(machineKey(pick.space.machine), `Canceled: ${pick.family} ${pick.account}. Pick the account again.`);
  }

  _discardPending() {
    for (const pick of this.pendingAccounts.values()) this._cancelAccount(pick);
    this._discardModels();
    this._discardPreview();
    this.pendingCoordinatorTokens = [];
  }

  // A discarded request must not prevent the next sync. Keep records of completed requests.
  _discardModels() {
    if (this._takeCurrentPendingModels()?.fromPanel) this.lastModelsSync = emptyModelsSync();
  }

  _discardPreview() {
    if (this._takeCurrentPendingDryRun()?.fromPanel) this.lastSync = emptySync();
  }

  _isPendingCurrent(queued) {
    if (!queued) return false;
    if (!queued.fromPanel) return true;
    return (this.lastSync.open || this.lastSync.needsRefresh)
      && this.lastSync.reachable
      && this.lastSync.spaceId === queued.space.id
      && this.lastSync.key === queued.key
      && this.lastSync.helper === queued.helper
      && (queued.owner === null || this.lastSync.owner === queued.owner);
  }

  _takeCurrentPendingDryRun() {
    const queued = this.pendingDryRun;
    this.pendingDryRun = null;
    return this._isPendingCurrent(queued) ? queued : null;
  }

  _isPendingModelsCurrent(queued) {
    if (!queued) return false;
    if (!queued.fromPanel) return true;
    return this.lastModelsSync.open
      && this.lastModelsSync.reachable
      && this.lastModelsSync.spaceId === queued.space.id
      && this.lastModelsSync.helper === queued.helper
      && (queued.owner === null || this.lastModelsSync.owner === queued.owner);
  }

  _takeCurrentPendingModels() {
    const queued = this.pendingModels;
    this.pendingModels = null;
    return this._isPendingModelsCurrent(queued) ? queued : null;
  }

  _requestKey(kind, machine, helper) {
    return `${kind}\0${machineKey(machine)}\0${helper}`;
  }

  _takeNextPending(previous = null) {
    if (this.pendingAccountRead) {
      const read = this.pendingAccountRead;
      this.pendingAccountRead = null;
      return read;
    }
    // A repeat panel read must not pass a poll that waited for the first one.
    const panel = this._isPendingModelsCurrent(this.pendingModels) ? this.pendingModels : this.pendingDryRun;
    if (panel?.fromPanel && this._recovering.has(this._requestKey(panel.kind, panel.space.machine, panel.helper))) {
      const poll = this._takeCurrentPendingCoordinatorTokens();
      if (poll) return poll;
    }
    const models = this._takeCurrentPendingModels();
    if (models && (previous?.kind !== "models" || models.space.id !== previous.space.id
      || models.helper !== previous.helper || !models.fromPanel)) return models;
    for (const pick of this.pendingAccounts.values()) {
      if (pick.isCurrent && !pick.isCurrent()) {
        this._cancelAccount(pick);
        continue;
      }
      this.pendingAccounts.delete(pick.family);
      return pick;
    }
    const preview = this._takeCurrentPendingDryRun();
    if (preview && (previous?.kind !== "dry-run" || preview.space.id !== previous.space.id
      || preview.key !== previous.key || preview.helper !== previous.helper)) return preview;
    return this._takeCurrentPendingCoordinatorTokens();
  }

  _isCoordinatorTokensDue(machine, helper, intervalMs) {
    const key = this._requestKey("coordinator-tokens", machine, helper);
    const last = this._lastCoordinatorTokensAt.get(key);
    if (last === undefined) return true;
    const now = this.now();
    if (typeof now !== "number" || !Number.isFinite(now)) return false;
    if (now < last) return true;
    return now - last >= intervalMs;
  }

  _isCoordinatorTokensTargetReady(machine, isReady) {
    if (typeof isReady !== "function") return true;
    try {
      return Boolean(isReady(machine ?? null));
    } catch {
      return false;
    }
  }

  _enqueueCoordinatorTokens(tasks) {
    for (const task of tasks) {
      const m = task.machine ?? null;
      const existing = this.pendingCoordinatorTokens.find(
        (q) => (q.machine ?? null) === m && q.helper === task.helper,
      );
      if (existing) {
        existing.owner = task.owner;
        existing.isReady = task.isReady;
      } else {
        this.pendingCoordinatorTokens.push(task);
      }
    }
  }

  _takeCurrentPendingCoordinatorTokens() {
    while (this.pendingCoordinatorTokens.length) {
      const task = this.pendingCoordinatorTokens.shift();
      if (!this._isCoordinatorTokensTargetReady(task.machine, task.isReady)) continue;
      return task;
    }
    return null;
  }

  /**
   * Periodic all-spaces coordinator token refresh (called on a timer while the sidebar shows
   * full rows, never in the compact rail under 160 px). Runs one `--coordinator-tokens` call per
   * ready machine through the single-flight runner, normally once per `intervalMs` per
   * `(machine, helper)`, and never concurrently with Start, dry-run, `--models`, or `--coordinator`.
   * When `isReady(machine)` is given, eligibility is checked before queueing/dispatch, again
   * before dispatching queued work, and again before applying a reply.
   */
  syncCoordinatorTokens({
    enabled,
    machines = [],
    helper = DEFAULT_HELPER,
    owner = null,
    intervalMs = COORDINATOR_TOKENS_INTERVAL_MS,
    isReady = null,
  }) {
    if (!enabled) {
      if (this.pendingCoordinatorTokens.length) {
        this.pendingCoordinatorTokens = owner === null
          ? []
          : this.pendingCoordinatorTokens.filter((entry) => entry.owner !== owner);
      }
      this._pruneStaleLocal();
      return null;
    }
    const resolvedHelper = helper || DEFAULT_HELPER;
    if (typeof isReady === "function" && this.pendingCoordinatorTokens.length) {
      this.pendingCoordinatorTokens = this.pendingCoordinatorTokens.filter(
        (entry) => (owner !== null && entry.owner !== owner)
          || this._isCoordinatorTokensTargetReady(entry.machine, isReady),
      );
    }
    this._pruneStaleLocal();
    if (this._liveExternalRun()) return null;
    const due = [];
    const seen = new Set();
    for (const rawMachine of Array.isArray(machines) ? machines : []) {
      const machine = typeof rawMachine === "string" && rawMachine.length > 0 ? rawMachine : null;
      if (seen.has(machine)) continue;
      seen.add(machine);
      if (!this._isCoordinatorTokensTargetReady(machine, isReady)) continue;
      if (
        this.inFlight?.kind === "coordinator-tokens"
        && (this.inFlight.machine ?? null) === machine
        && this.inFlight.helper === resolvedHelper
      ) {
        continue;
      }
      if (this.pendingCoordinatorTokens.some((q) => (q.machine ?? null) === machine && q.helper === resolvedHelper)) {
        continue;
      }
      if (this._isCoordinatorTokensDue(machine, resolvedHelper, intervalMs)) {
        due.push(machine);
      }
    }
    if (!due.length) return null;
    return this.requestCoordinatorTokens({ machines: due, helper: resolvedHelper, owner, isReady });
  }

  requestCoordinatorTokens({ machines = [null], helper = DEFAULT_HELPER, owner = null, isReady = null }) {
    if (this._liveExternalRun()) return null;
    this._pruneStaleLocal();
    const resolvedHelper = helper || DEFAULT_HELPER;
    const tasks = [];
    const seen = new Set();
    for (const rawMachine of Array.isArray(machines) ? machines : []) {
      const machine = typeof rawMachine === "string" && rawMachine.length > 0 ? rawMachine : null;
      if (seen.has(machine)) continue;
      seen.add(machine);
      if (!this._isCoordinatorTokensTargetReady(machine, isReady)) continue;
      tasks.push({ kind: "coordinator-tokens", machine, helper: resolvedHelper, owner, isReady });
    }
    if (!tasks.length) return null;
    if (this.inFlight !== null) {
      this._enqueueCoordinatorTokens(tasks);
      return null;
    }
    const [first, ...rest] = tasks;
    if (rest.length) this._enqueueCoordinatorTokens(rest);
    return this._drainQueue(first);
  }

  _pruneForPanel(open, space, reachable, helper, target) {
    for (const pick of this.pendingAccounts.values()) {
      const sameSpace = open && space && space.id === pick.space.id && machineKey(space.machine) === machineKey(pick.space.machine);
      if (!sameSpace || !reachable || helper !== pick.helper) this._cancelAccount(pick);
    }
    if (!open) this.accountErrors.clear();
    // Either sync can be the first call at expiry. Drop obsolete panel work before draining.
    if (!this.inFlight || this._liveInFlight()) return this._pruneStaleLocal();
    const stale = (task) => !reachable || task.helper !== helper || (space && task.space.id !== space.id);
    if (this.pendingModels?.fromPanel && (!open || !space || stale(this.pendingModels))) this._discardModels();
    const preview = this.pendingDryRun;
    if (preview?.fromPanel) {
      // With the panel closed syncModels has no space or roles. Check the queued set itself.
      const wanted = target ?? this._previewTarget(preview.space, preview.roles, open, reachable);
      if (stale(preview) || preview.key !== wanted.key || (!open && !wanted.needsRefresh)) this._discardPreview();
    }
    this._pruneStaleLocal();
  }

  /**
   * Called from render when panel visibility or active space may have changed.
   * Triggers `--models` ONLY when the panel opens for a space or when the space /
   * helper / reachability changes while open — never on unchanged re-renders or
   * role edits, and never concurrently with another helper call.
   */
  syncModels({ open, space, helper, reachable = true, owner = null }) {
    const resolvedHelper = helper || DEFAULT_HELPER;
    this._pruneForPanel(open, space, reachable, resolvedHelper);
    const external = this._liveExternalRun();
    if (!open || !space) {
      this.lastModelsSync = { open: false, spaceId: space?.id ?? null, helper: resolvedHelper, reachable, owner };
      this.pendingModels = null;
      return null;
    }
    if (external) {
      return null;
    }
    const changed = !this.lastModelsSync.open
      || (this.lastModelsSync.expired && this.lastModelsSync.owner !== owner)
      || this.lastModelsSync.spaceId !== space.id
      || this.lastModelsSync.helper !== resolvedHelper
      || this.lastModelsSync.reachable !== reachable;
    if (!changed) return null;
    this.lastModelsSync = { open: true, spaceId: space.id, helper: resolvedHelper, reachable, owner };
    if (!reachable) {
      this.pendingModels = null;
      return null;
    }
    return this.requestModels({ space, helper: resolvedHelper, owner }, { fromPanel: true });
  }

  requestModels({ space, helper = DEFAULT_HELPER, owner = null }, { fromPanel = false } = {}) {
    if (!space) return null;
    if (this._liveExternalRun()) return null;
    this._pruneStaleLocal();
    const resolvedHelper = helper || DEFAULT_HELPER;
    const task = { kind: "models", space, helper: resolvedHelper, fromPanel, owner };
    if (this.inFlight !== null) {
      this.pendingModels = task;
      return null;
    }
    return this._drainQueue(task, { deferFirstEmit: fromPanel });
  }

  accountState(machine) {
    const key = machineKey(machine);
    const wanted = new Map();
    const run = this._liveInFlight();
    if (run?.kind === "active" && machineKey(run.machine) === key) wanted.set(run.family, run.account);
    for (const pick of this.pendingAccounts.values()) {
      if (machineKey(pick.space.machine) === key) wanted.set(pick.family, pick.account);
    }
    const lines = new Set();
    if (this.unconfirmedAccounts.has(key)) lines.add("Account change not confirmed. Reopen the panel to check.");
    for (const line of this.accountErrors.get(key) ?? []) lines.add(line);
    return { wanted, error: lines.size ? [...lines].join(" · ") : null };
  }

  // The next sidebar tick or queue drain takes the latest pick for each family.
  requestAccount({ space, family, account, helper = DEFAULT_HELPER, owner = null, isCurrent = null }) {
    this.accountErrors.delete(machineKey(space.machine));
    this.pendingAccounts.set(family, { kind: "active", space, family, account, helper, owner, isCurrent });
    this._emitChange();
  }

  _previewTarget(space, roles, open, reachable) {
    if (!space) return { key: null, previewEpoch: 0, needsRefresh: false, refreshTable: false };
    const previewEpoch = this._previewEpoch(space.id);
    const st = this.states.get(space.id);
    // A preview made before the model table of its machine changed (a break or a repair seen through another
    // space) runs again, also with the panel closed: its refusal and lookup are those of the older table.
    const tableMoved = st?.status === "ok" && typeof st.tableTurn === "number" && st.tableTurn !== this._tableTurn(space.machine);
    const key = previewEpoch > 0 || open || tableMoved ? buildSetJson(space, roles) : null;
    const refreshTable = tableMoved && st.key === key;
    const needsRefresh = refreshTable || (previewEpoch > 0 && (
      !st
      || (st.previewEpoch ?? 0) !== previewEpoch
      || st.key !== key
      || st.status === "checking"
      || Boolean(st.refreshFailed)
      || (reachable && st.unreachable)
    ));
    return { key, previewEpoch, refreshTable, needsRefresh };
  }

  /** Refresh on panel changes and when the coordinator or model table invalidates a closed preview. */
  syncPanel({ open, space, roles, helper, reachable = true, owner = null }) {
    const resolvedHelper = helper || DEFAULT_HELPER;
    const target = this._previewTarget(space, roles, open, reachable);
    this._pruneForPanel(open, space, reachable, resolvedHelper, target);
    const { key, previewEpoch, refreshTable, needsRefresh } = target;
    if (key !== null) {
      this._cancelHandoffWatchIfKeyChanged(space.id, key);
      this._clearHandoffFailureIfKeyChanged(space.id, key);
    }
    if (!space || (!open && !needsRefresh)) {
      this.lastSync = { open: false, needsRefresh: false, spaceId: space?.id ?? null, key: null, helper: resolvedHelper, reachable, owner, previewEpoch };
      this.pendingDryRun = null;
      return null;
    }
    if (this._liveExternalRun()) return null;
    const sameTarget = this.lastSync.spaceId === space.id
      && !(this.lastSync.expired && this.lastSync.owner !== owner)
      && this.lastSync.key === key
      && this.lastSync.helper === resolvedHelper
      && this.lastSync.reachable === reachable
      && this.lastSync.previewEpoch === previewEpoch;
    if (!open && this.lastSync.open && sameTarget && !refreshTable) {
      this.lastSync = { open: false, needsRefresh: true, spaceId: space.id, key, helper: resolvedHelper, reachable, owner, previewEpoch };
      return null;
    }
    // A moved preview runs once: the run sets it `checking`, and its answer carries the turn of now.
    const changed = (open ? !this.lastSync.open : !this.lastSync.needsRefresh) || !sameTarget || refreshTable;
    if (!changed) return null;
    this.lastSync = { open: Boolean(open), needsRefresh: Boolean(!open && needsRefresh), spaceId: space.id, key, helper: resolvedHelper, reachable, owner, previewEpoch };
    if (!reachable) {
      this.pendingDryRun = null;
      this.states.set(space.id, {
        key,
        previewEpoch,
        status: "error",
        preview: "",
        ready: false,
        error: unreachableMessage(space.machine),
        unreachable: true,
        missingHelper: false,
        refreshFailed: previewEpoch > 0,
      });
      return null;
    }
    return this.requestDryRun({ space, roles, helper: resolvedHelper, owner }, { force: true, fromPanel: true });
  }

  requestDryRun({ space, roles, helper = DEFAULT_HELPER, owner = null }, { force = false, fromPanel = false } = {}) {
    if (!space) return null;
    if (this._liveExternalRun()) return null;
    this._pruneStaleLocal();
    const cleanRoles = sanitizeRoles(roles);
    const resolvedHelper = helper || DEFAULT_HELPER;
    const key = buildSetJson(space, cleanRoles);
    this._cancelHandoffWatchIfKeyChanged(space.id, key);
    this._clearHandoffFailureIfKeyChanged(space.id, key);
    const previewEpoch = this._previewEpoch(space.id);
    const existing = this.states.get(space.id);
    if (
      !force
      && existing
      && existing.key === key
      && (existing.previewEpoch ?? 0) === previewEpoch
      && (existing.status === "ok" || existing.status === "checking")
    ) {
      return null;
    }
    const task = { kind: "dry-run", space, roles: cleanRoles, helper: resolvedHelper, key, fromPanel, owner };
    if (this.inFlight !== null) {
      this.pendingDryRun = task;
      return null;
    }
    return this._drainQueue(task, { deferFirstEmit: fromPanel });
  }

  async _drainQueue(first, { deferFirstEmit = false, onSettled = null } = {}) {
    let current = first;
    let activeToken = null;
    let deferEmit = deferFirstEmit;
    try {
      while (current) {
        const isModels = current.kind === "models";
        const isAccount = current.kind === "active";
        const isCoordinatorTokens = current.kind === "coordinator-tokens";
        const targetMachine = isCoordinatorTokens ? (current.machine ?? null) : (current.space?.machine ?? null);
        if (isCoordinatorTokens && !this._isCoordinatorTokensTargetReady(targetMachine, current.isReady)) {
          current = this._takeNextPending();
          continue;
        }
        const token = this._nextToken();
        activeToken = token;
        const startedAt = this.now();
        const requestKey = this._requestKey(current.kind, targetMachine, current.helper);
        this.inFlight = {
          token,
          kind: current.kind,
          requestKey,
          spaceId: isCoordinatorTokens ? null : current.space.id,
          machine: targetMachine,
          helper: current.helper,
          key: current.key ?? null,
          ...(isAccount ? { family: current.family, account: current.account } : {}),
          owner: current.owner ?? null,
          panelSync: current.fromPanel ? (isModels ? this.lastModelsSync : this.lastSync) : null,
          startedAt,
          timeout: isAccount ? ACCOUNT_TIMEOUT_MS
            : isCoordinatorTokens ? COORDINATOR_TOKENS_TIMEOUT_MS
              : isModels ? MODELS_TIMEOUT_MS : DRY_RUN_TIMEOUT_MS,
          grace: lockGraceFor(targetMachine),
        };
        if (isCoordinatorTokens) {
          this._lastCoordinatorTokensAt.set(requestKey, startedAt);
        }
        this._writeSharedRun(this.inFlight);
        if (isModels) {
          const mKey = machineKey(targetMachine);
          const prev = this.modelsByMachine.get(mKey);
          if (prev) {
            this.modelsByMachine.set(mKey, { ...prev, loading: true });
          } else {
            this.modelsByMachine.set(mKey, { status: "idle", known: false, loading: true, models: [], thinking: [], error: null, table: emptyTable("idle") });
          }
        } else if (current.kind === "dry-run") {
          const previewEpoch = this._previewEpoch(current.space.id);
          current = { ...current, previewEpoch, tableTurn: this._tableTurn(current.space.machine) };
          if (this._handoffCopied?.spaceId === current.space.id) this._handoffCopied = null;
          this.states.set(current.space.id, {
            key: current.key,
            previewEpoch,
            status: "checking",
            preview: "",
            ready: false,
            error: null,
            unreachable: false,
            missingHelper: false,
          });
        }
        this._emitChange({ defer: deferEmit });
        deferEmit = false;
        if (isAccount) {
          await this._executeAccount(current, token);
        } else if (isModels) {
          await this._executeModels(current, token);
        } else if (isCoordinatorTokens) {
          await this._executeCoordinatorTokens(current, token);
        } else {
          await this._executeDryRun(current, token);
        }
        if (!this._ownsRun(token)) return;
        this._recovering.delete(requestKey);
        this._emitChange();
        if (!this._ownsRun(token)) return;
        current = this._takeNextPending(current);
      }
    } finally {
      if (activeToken !== null) this._finishRun(activeToken, onSettled);
    }
  }

  _lostAccountRun() {
    const { machine, spaceId, helper } = this.inFlight;
    const key = machineKey(machine);
    this.unconfirmedAccounts.add(key);
    const models = this.modelsForMachine(machine);
    const { set_active, ...table } = models.table;
    table.active = {};
    this.modelsByMachine.set(key, { ...models, table });
    this.lastModelsSync = emptyModelsSync();
    // Read this machine even if the panel closes or another space queues its own --models.
    this.pendingAccountRead = { kind: "models", space: { id: spaceId, machine }, helper };
  }

  async _executeAccount(pick, token) {
    const { space, family, account, helper } = pick;
    const on = space.machine ?? null;
    const key = machineKey(on);
    if (this.unconfirmedAccounts.has(key)) return this._cancelAccount(pick);
    const models = this.modelsForMachine(on);
    const choice = accountFamilies(models).find((c) => c.family === family);
    if (models.helper !== helper || !choice?.accounts.includes(account)) {
      this._addAccountError(key, `${family} ${account} is no longer available.`);
      return;
    }
    if (choice.active === account) return;

    let result;
    try {
      // Use the exact command that answered --models, even if it was the fallback.
      result = await this.exec(models.command, ["--active", family, account], { on, timeout: ACCOUNT_TIMEOUT_MS });
    } catch {
      // A lost reply does not mean that the write failed. Read back instead of retrying.
    }
    if (!this._ownsRun(token)) return;
    const { value } = parseSingleJsonLine(result?.stdout);
    if (result?.code === 2 && isExit2ErrorShape(value)) {
      this._addAccountError(key, sanitizeErrorLine(value.error) || "Account change refused.");
      return;
    }
    if (result?.code === 0 && value?.version === 1 && value.ok === true) {
      const table = parseTableField(value.table, FIXED_LABEL_HARNESS);
      if (usableTable({ table })) {
        this._noteTable(key, table);
        this.modelsByMachine.set(key, { ...models, table });
        return;
      }
    }
    this._lostAccountRun();
  }

  // A failed read names no harness: the last known ones of the machine stay, so no refused label comes back.
  // An answer with no table field of a helper that gave table fields before counts as a failed read.
  _keepHarnesses(machine, helper, table) {
    const failed = table.status === "error" || (table.status === "unsupported" && this._gaveTableFields(machine, helper));
    const known = failed && !table.harnesses ? kitHarnesses(this.modelsByMachine.get(machineKey(machine))) : null;
    return known ? { ...table, harnesses: [...known] } : table;
  }

  async _executeModels({ space, helper }, token) {
    const mKey = machineKey(space?.machine ?? null);
    try {
      let command;
      const result = await execHelper(
        (cmd, ...args) => { command = cmd; return this.exec(cmd, ...args); },
        helper,
        ["--models"],
        { on: space?.machine ?? null, timeout: MODELS_TIMEOUT_MS },
        { beforeRetry: () => this._renewRunForFallback(token) },
      );
      if (this.inFlight?.token !== token) return;
      const parsed = parseModelsOutput(result);
      const answeredTable = ["ok", "none", "invalid"].includes(parsed.table?.status);
      // An answer with no table field (`unsupported`) of a helper that gave table fields before proves no repair:
      // like a failed read, it keeps the last answered table. Only an answered table replaces it.
      if (answeredTable || !this._gaveTableFields(space?.machine ?? null, helper)) this._noteTable(mKey, parsed.table);
      if (answeredTable) this._noteTableFields(space?.machine ?? null, helper);
      if (usableTable(parsed)) this.unconfirmedAccounts.delete(mKey);
      this.modelsByMachine.set(mKey, {
        helper, command,
        status: parsed.status,
        known: parsed.known,
        loading: false,
        models: parsed.models,
        thinking: parsed.thinking,
        error: parsed.error,
        table: this._keepHarnesses(space?.machine ?? null, helper, parsed.table),
      });
    } catch (err) {
      if (this.inFlight?.token !== token) return;
      const missing = isMissingConfiguredHelper(err, helper);
      this.modelsByMachine.set(mKey, {
        status: "error",
        known: false,
        loading: false,
        models: [],
        thinking: [],
        error: missing ? `${helper} not found` : errorText(err),
        table: this._keepHarnesses(space?.machine ?? null, helper, emptyTable("error", "Could not read the model table")),
      });
    }
  }

  async _executeCoordinatorTokens({ machine, helper, isReady = null }, token) {
    try {
      const result = await execHelper(
        this.exec,
        helper,
        ["--coordinator-tokens"],
        { on: machine ?? null, timeout: COORDINATOR_TOKENS_TIMEOUT_MS },
        { beforeRetry: () => this._isCoordinatorTokensTargetReady(machine, isReady) && this._renewRunForFallback(token) },
      );
      if (this.inFlight?.token !== token) return;
      if (!this._isCoordinatorTokensTargetReady(machine, isReady)) return;
      const parsed = parseCoordinatorTokensOutput(result);
      if (!parsed.ok) return;
      try {
        this._recordCoordinatorTokensBatch(machine ?? null, parsed.spaces, token);
      } catch { /* keep last known counts */ }
    } catch {
      // Missing helper, older helper, unreachable machine, or timeout:
      // leave existing counts untouched and show no error.
    }
  }

  async _executeDryRun({ space, helper, key, previewEpoch = 0, tableTurn = 0 }, token) {
    try {
      const result = await execHelper(
        this.exec,
        helper,
        ["--set", key, "--dry-run"],
        { on: space.machine ?? null, timeout: DRY_RUN_TIMEOUT_MS },
        { beforeRetry: () => this._renewRunForFallback(token) },
      );
      if (this.inFlight?.token !== token) return;
      const parsed = parseLastJsonLine(result.stdout);
      if (result.code === 0 && parsed.ok && parsed.value.ok === true) {
        const hasField = (name) => Object.prototype.hasOwnProperty.call(parsed.value, name);
        if (hasField("start_refusal") || hasField("table_roles")) this._noteTableFields(space.machine ?? null, helper);
        const tableAware = this._gaveTableFields(space.machine ?? null, helper);
        // An answer is a preview of this set only when its `space` is the sent space. A helper of the table must give
        // it: no `space`, another space or a `space` that is no string is no match. A helper from before the table
        // keeps the rule of before: only a `space` that it gives can name another space.
        const sentSpace = JSON.parse(key).space;
        const otherSpace = tableAware ? parsed.value.space !== sentSpace : hasField("space") && parsed.value.space !== sentSpace;
        if (otherSpace && tableAware) {
          // With a helper of the table, such an answer (also one with no `space`) gives this space nothing: no text,
          // no readiness, no token count, and no refusal or `null`. Start stays off until a matching preview.
          this.states.set(space.id, {
            key,
            previewEpoch,
            status: "error",
            preview: "",
            ready: false,
            error: OTHER_SPACE_MESSAGE,
            unreachable: false,
            missingHelper: false,
            refreshFailed: previewEpoch > 0,
          });
          return;
        }
        const preview = typeof parsed.value.preview === "string" ? parsed.value.preview.trim() : "";
        const launchCount = Array.isArray(parsed.value.launch) ? parsed.value.launch.length : 0;
        // A set whose only effect is the role models notice to the live coordinator is a real action too.
        // So is a handoff command: the press copies it.
        // A helper from before the table keeps its answer as before; one for another space still gives no command,
        // no role models text, no refusal and no lookup.
        const handoffCommand = otherSpace ? null : handoffCommandOf(parsed.value);
        const roleModelsText = otherSpace ? null : roleModelsTextOf(parsed.value);
        // The table fields of a helper that has them.
        const refusal = otherSpace ? { known: false, text: null } : startRefusalOf(parsed.value);
        const tableRoles = otherSpace ? null : tableRolesOf(parsed.value, JSON.parse(key).roles, FIXED_LABEL_HARNESS);
        const ready = Boolean(parsed.value.handoff || launchCount > 0 || parsed.value.role_models === true || handoffCommand);
        if (Object.prototype.hasOwnProperty.call(parsed.value, "coordinator_tokens")) {
          const rawTokens = parsed.value.coordinator_tokens;
          const normalizedTokens = normalizeCoordinatorTokens(rawTokens);
          // Best effort: a failed read or write of the token store must not turn a good preview into an error.
          try {
            if (normalizedTokens !== null) {
              this._recordCoordinatorTokens(space.id, normalizedTokens, token);
            } else if (rawTokens === null) {
              this._recordCoordinatorTokens(space.id, null, token);
            }
          } catch { /* the bar keeps its last known count */ }
        }
        this.states.set(space.id, {
          key,
          previewEpoch,
          status: "ok",
          preview,
          ready,
          error: null,
          unreachable: false,
          missingHelper: false,
          // The answer as before the table; its table fields are read above and not kept raw.
          dryRun: withoutTableFields(parsed.value),
          handoffCommand,
          previewHandoffCommand: handoffCommand,
          noticePlanned: !otherSpace && parsed.value.role_models === true,
          roleModelsText,
          refusalKnown: refusal.known,
          refusal: refusal.text,
          // A helper of the table must give a known `start_refusal`: with none (or a bad shape), Start is off.
          refusalRequired: tableAware,
          tableRoles,
          tableTurn,
        });
      } else {
        this.states.set(space.id, {
          key,
          previewEpoch,
          status: "error",
          preview: "",
          ready: false,
          error: summarizeRunFailure(result, parsed),
          unreachable: false,
          missingHelper: false,
          refreshFailed: previewEpoch > 0,
        });
      }
    } catch (err) {
      if (this.inFlight?.token !== token) return;
      const missing = isMissingConfiguredHelper(err, helper);
      const unreachable = isUnreachableError(err);
      this.states.set(space.id, {
        key,
        previewEpoch,
        status: "error",
        preview: "",
        ready: false,
        error: missing ? `${helper} not found` : errorText(err),
        unreachable,
        missingHelper: missing,
        refreshFailed: previewEpoch > 0,
      });
    }
  }

  _beginExclusiveRun({ kind, space, key = null, owner = null, timeout }) {
    const token = this._nextToken();
    const machine = space?.machine ?? null;
    this.inFlight = {
      token,
      kind,
      spaceId: space.id,
      machine,
      key,
      owner,
      startedAt: this.now(),
      timeout,
      grace: lockGraceFor(machine),
    };
    return token;
  }

  // Publish Start only from the final live owner, synchronously after releasing its lock.
  _finishRun(token, onSettled) {
    if (this.inFlight?.token !== token) return;
    const owned = this._ownsRun(token);
    if (!owned && this.inFlight.kind === "active") {
      this._pruneStaleLocal();
      this._emitChange();
      return;
    }
    this.inFlight = null;
    if (!owned) {
      const hadPicks = this.pendingAccounts.size;
      this._discardPending();
      if (hadPicks) this._emitChange();
      return;
    }
    this._clearSharedRun(token);
    this._emitChange();
    if (onSettled && !this.isBusy()) onSettled();
  }

  _settleExclusiveRun(token, onSettled = null) {
    if (this._ownsRun(token)) {
      const next = this._takeNextPending();
      if (next) return this._drainQueue(next, { onSettled });
    }
    this._finishRun(token, onSettled);
  }

  _rejectCoordinator(status, machine, extra) {
    const outcome = coordinatorOutcome(status, extra);
    this.onToast(formatCoordinatorNotification(outcome, { machine }));
    return Promise.resolve(outcome);
  }

  // Gives one text to the view's clipboard writer and records the copied note. True when it was written.
  _copyText(space, key, text, kind, copy, source = "start") {
    if (!text || typeof copy !== "function") return false;
    try {
      copy(text);
    } catch {
      return false; // the view is closed, or the engine refused: no note
    }
    this._handoffCopied = { spaceId: space.id, key, kind, source };
    return true;
  }

  // Gives one command to the view's clipboard writer, with one space at its end. True when it was written.
  _copyHandoffCommand(space, key, command, copy, source = "start") {
    if (!command) return false;
    return this._copyText(space, key, `${command} `, "handoff", copy, source);
  }

  _copyState(space, roles, { reachable = true } = {}) {
    if (!space || !reachable || this.isRunning()) return null;
    const cleanRoles = sanitizeRoles(roles);
    const st = this._previewStateFor(space, cleanRoles, { reachable });
    return { cleanRoles, st };
  }

  canCopyAll(space, roles, { reachable = true } = {}) {
    return Boolean(this._copyState(space, roles, { reachable })?.st.previewHandoffCommand);
  }

  canCopySubagents(space, roles, { reachable = true } = {}) {
    return Boolean(this._copyState(space, roles, { reachable })?.st.roleModelsText);
  }

  /**
   * Copies the current dry-run preview's handoff command plus one trailing space to the clipboard.
   * Starts no helper run, no handoff, and no notice. Returns true when written.
   */
  copyAll({ space, roles, reachable = true, copy = null }) {
    const state = this._copyState(space, roles, { reachable });
    if (!state?.st.previewHandoffCommand) return false;
    const key = buildSetJson(space, state.cleanRoles);
    const wrote = this._copyHandoffCommand(space, key, state.st.previewHandoffCommand, copy, "copy");
    if (wrote) this._emitChange();
    return wrote;
  }

  /**
   * Copies the current preview's role models line (`role_models_text`) to the clipboard with no trailing space.
   * Starts no helper run, no handoff, and no notice. Returns true when written.
   */
  copySubagents({ space, roles, reachable = true, copy = null }) {
    const state = this._copyState(space, roles, { reachable });
    if (!state?.st.roleModelsText) return false;
    const key = buildSetJson(space, state.cleanRoles);
    const wrote = this._copyText(space, key, state.st.roleModelsText, "role-models", copy, "copy");
    if (wrote) this._emitChange();
    return wrote;
  }

  /**
   * Executes a real Start run (without `--dry-run`). Refuses if any helper call is active.
   * `copy(text)` writes the clipboard: the command of the preview goes there at the press (the
   * run can take minutes, and Wayland takes a write only while the window has focus), and the
   * command of the Start answer after it only when it differs and this runner still owns the run.
   */
  start({ space, roles, helper = DEFAULT_HELPER, reachable = true, owner = null, copy = null }) {
    this._pruneStaleLocal();
    if (!this.canStart(space, roles, { reachable })) return null;
    const cleanRoles = sanitizeRoles(roles);
    const resolvedHelper = helper || DEFAULT_HELPER;
    const key = buildSetJson(space, cleanRoles);
    const clickedAt = this.now();
    const { handoffCommand: previewCommand = null, noticePlanned = false } = this._previewStateFor(space, roles, { reachable });
    const token = this._beginExclusiveRun({ kind: "start", space, key, owner, timeout: START_TIMEOUT_MS });
    // While the first role models message is on its way, the helper sends equal choices no second time. So the
    // watch goes on under the new Start, also when that Start fails, until a run reports a newer send.
    const current = this._handoffWatches.get(space.id);
    const earlier = current?.subject === SEND_SUBJECTS.role_models && current.key === key ? current : null;
    if (earlier) {
      earlier.startToken = token;
      earlier.previewEpoch = this._previewEpoch(space.id); // This Start depends on the message: its loss shows in the row.
    } else this._cancelHandoffWatch(space.id);
    // An error in the background send of the helper of portable/20261224-ae2185e can leave its record of the
    // message: the next Start can then skip the message, with no line about it. So the error stays in the row
    // under a new Start with equal choices, until a run proves a newer send.
    const failure = this._handoffFailures.get(space.id);
    if (failure?.subject !== SEND_SUBJECTS.role_models || failure.key !== key) this._clearHandoffFailure(space.id);
    this._spaceStartTokens.set(space.id, token);
    this._handoffCopied = null;
    return this._runStart({ space, helper: resolvedHelper, key, token, clickedAt, copy, previewCommand, noticePlanned, earlier });
  }

  _cancelHandoffWatch(spaceId) {
    if (!spaceId) return;
    this._handoffWatches.delete(spaceId);
  }

  _clearHandoffFailure(spaceId) {
    if (!spaceId) return;
    this._handoffFailures.delete(spaceId);
  }

  _clearHandoffFailureIfKeyChanged(spaceId, key) {
    if (!spaceId || key === null || key === undefined) return;
    const current = this._handoffFailures.get(spaceId);
    if (current && current.key !== key) {
      this._handoffFailures.delete(spaceId);
    }
  }

  _cancelHandoffWatchIfKeyChanged(spaceId, key) {
    if (!spaceId || key === null || key === undefined) return;
    const current = this._handoffWatches.get(spaceId);
    if (current && current.key !== key) {
      this._handoffWatches.delete(spaceId);
    }
  }

  _clearHandoffWatch(watch) {
    if (!watch) return;
    if (this._handoffWatches.get(watch.spaceId)?.token === watch.token) {
      this._handoffWatches.delete(watch.spaceId);
    }
  }

  _isWatchCurrent(watch) {
    if (!watch) return false;
    const { spaceId, token, startToken, key, previewEpoch, subject } = watch;
    if (this._spaceStartTokens.get(spaceId) !== startToken) return false;
    if (this._handoffWatches.get(spaceId)?.token !== token) return false;
    const st = this.states.get(spaceId);
    if (st && st.key !== key) return false;
    if (this.lastSync.spaceId === spaceId && this.lastSync.key !== null && this.lastSync.key !== key) return false;
    if (this.pendingDryRun && this.pendingDryRun.space?.id === spaceId && this.pendingDryRun.key !== key) return false;
    // Only other choices end the watch of a role models message. A coordinator run, a dropped preview or a
    // Start of another runner copy does not send it again, so its loss must still reach the owner.
    if (subject === SEND_SUBJECTS.role_models) return true;
    if (!st || (st.previewEpoch ?? 0) !== previewEpoch || this._previewEpoch(spaceId) !== previewEpoch) return false;
    const external = this._liveExternalRun();
    if (external && external.kind === "start" && external.spaceId === spaceId) return false;
    return true;
  }

  _startHandoffWatch({ spaceId, machine, key, previewEpoch, subject, resultPath, terminal, startToken }) {
    if (!spaceId || !isHandoffResultPath(resultPath)) return;
    if (this._spaceStartTokens.get(spaceId) !== startToken) return;
    const watch = {
      token: this._nextToken(),
      startToken,
      spaceId,
      machine,
      key,
      previewEpoch,
      subject,
      resultPath,
      terminal,
      finished: false, // true when it ended with its result, not by a newer send or other choices
    };
    this._handoffWatches.set(spaceId, watch);
    if (!this._isWatchCurrent(watch)) {
      this._clearHandoffWatch(watch);
      return;
    }
    try {
      if (!this.readTextFile) throw new Error("no readTextFile");
      this.detach(() => {
        Promise.resolve(this._watchHandoffResult(watch)).catch(() => {});
      });
    } catch {
      this._clearHandoffWatch(watch);
      // Start itself succeeded; only the watch of the send result is missing.
      this.onToast({
        title: subject,
        body: `${subject} result is not watched`,
        level: "warning",
      });
    }
  }

  // The send result file on the space's machine: its text, or null while it is missing or cannot
  // be read. On another machine the read runs through `hc exec` under the app's fixed 30 s limit,
  // so one poll waits at most HANDOFF_READ_TIMEOUT_MS for it; the read goes on, and the app joins
  // the next read of the same path to it instead of starting another.
  async _readHandoffResult(path, machine) {
    let read;
    try {
      read = Promise.resolve(this.readTextFile(path, { on: machine }));
    } catch {
      return null;
    }
    const text = read.then((value) => (typeof value === "string" ? value : null), () => null);
    if (!machine) return text;
    const timedOut = Promise.resolve()
      .then(() => this.sleep(HANDOFF_READ_TIMEOUT_MS))
      .then(() => null, () => null);
    return Promise.race([text, timedOut]);
  }

  async _watchHandoffResult(watch) {
    const { spaceId, machine, key, subject, resultPath } = watch;
    const startedAt = this.now();
    let waitedMs = 0;
    try {
      for (;;) {
        if (!this._isWatchCurrent(watch)) return;
        const text = await this._readHandoffResult(resultPath, machine);
        if (!this._isWatchCurrent(watch)) return;
        if (text !== null) {
          const parsed = parseHandoffSendResult(text);
          if (parsed) {
            if (parsed.ok === false && isUnknownDelivery(parsed)) {
              // It can have arrived, so it is no failure: the row keeps its state.
              const reason = sanitizeErrorLine(parsed.error, MAX_SEND_ERROR_LEN);
              this.onToast({ ...unknownSendWarning(subject, reason), level: "warning" });
            } else if (parsed.ok === false) {
              const error = formatHandoffFailure(parsed, subject);
              // The helper sends a message that was not delivered again, so the next Start must report it.
              const st = this.states.get(spaceId);
              if (st && subject === SEND_SUBJECTS.role_models && parsed.outcome === "not_delivered") {
                this.states.set(spaceId, { ...st, noticePlanned: true });
              }
              this._handoffFailures.set(spaceId, { key, previewEpoch: watch.previewEpoch, subject, error });
              this.onToast({ title: "Role set failed", body: error, level: "error" });
              this._emitChange();
            }
            return;
          }
        }
        const elapsed = this.now() - startedAt;
        const limitReached = (Number.isFinite(elapsed) && elapsed >= HANDOFF_POLL_LIMIT_MS)
          || waitedMs >= HANDOFF_POLL_LIMIT_MS;
        if (limitReached) {
          if (!this._isWatchCurrent(watch)) return;
          this.onToast({
            title: subject,
            body: `${subject} gave no result`,
            level: "warning",
          });
          return;
        }
        const remainingElapsed = Number.isFinite(elapsed) && elapsed >= 0
          ? HANDOFF_POLL_LIMIT_MS - elapsed
          : HANDOFF_POLL_LIMIT_MS;
        const remaining = Math.min(HANDOFF_POLL_LIMIT_MS - waitedMs, remainingElapsed);
        const delay = Math.min(HANDOFF_POLL_INTERVAL_MS, Math.max(0, remaining));
        if (delay <= 0) {
          if (!this._isWatchCurrent(watch)) return;
          this.onToast({
            title: subject,
            body: `${subject} gave no result`,
            level: "warning",
          });
          return;
        }
        try {
          await this.sleep(delay);
        } catch {
          this.onToast({ title: subject, body: `${subject} result is not watched`, level: "warning" });
          return;
        }
        waitedMs += delay;
      }
    } finally {
      watch.finished = this._isWatchCurrent(watch);
      this._clearHandoffWatch(watch);
    }
  }

  async _runStart({ space, helper, key, token, clickedAt = null, copy = null, previewCommand = null, noticePlanned = false, earlier = null }) {
    const choices = () => (typeof this.shared === "function" ? buildSetJson(space, readSpaceRoles(this.shared, space.id)) : null);
    const choicesAtPress = choices();
    const epochAtPress = this._previewEpoch(space.id);
    let lateCommand = null;
    let outcome = null;
    const times = { at: this.wallNow(), spaceId: space.id, machine: space.machine ?? null, retried: false, helperMs: null, settleMs: null, ok: null };
    let execStartedAt = null;
    let execEndedAt = null;
    // The step times that the helper reports in its last line (ms for each step), when it gives them.
    let helperTimes = null;
    try {
      this._writeSharedRun(this.inFlight);
      const copied = this._copyHandoffCommand(space, key, previewCommand, copy) ? previewCommand : null;
      this._emitChange();
      execStartedAt = this.now();
      times.beforeHelperMs = clickedAt === null ? null : Math.round(execStartedAt - clickedAt);
      const result = await execHelper(
        this.exec,
        helper,
        ["--set", key],
        { on: space.machine ?? null, timeout: START_TIMEOUT_MS },
        {
          beforeRetry: () => {
            times.retried = true;
            return this._renewRunForFallback(token);
          },
        },
      );
      execEndedAt = this.now();
      if (!this._ownsRun(token)) return null;
      const parsed = parseLastJsonLine(result.stdout);
      const reported = parsed.ok ? parsed.value.times : null;
      if (reported && typeof reported === "object" && !Array.isArray(reported)) helperTimes = reported;
      const previewEpoch = this._previewEpoch(space.id);
      const started = result.code === 0 && parsed.ok && parsed.value.ok === true;
      // A run can fail after it started a send, so what it says about a send counts with each answer.
      const earlierRuns = this._isWatchCurrent(earlier);
      const watched = earlierRuns || earlier?.finished ? earlier.terminal : null;
      const notice = roleModelsReport(result, started && noticePlanned, watched);
      const { subject, resultPath = null, terminal } = pendingSend(result.stdout) ?? {};
      const reportSend = (epoch) => {
        if (resultPath !== null || notice.settled) {
          this._cancelHandoffWatch(space.id);
        }
        if (resultPath !== null || notice.newer) this._clearHandoffFailure(space.id);
        if (isHandoffResultPath(resultPath)) {
          this._startHandoffWatch({
            spaceId: space.id, machine: space.machine ?? null, key, previewEpoch: epoch, subject, resultPath, terminal, startToken: token,
          });
        } else if (resultPath !== null) {
          // The send runs, but its result is never read: say so instead of a plain success.
          this.onToast({
            title: subject,
            body: `${subject} cannot be confirmed because its result file is outside the helper's state folder`,
            level: "warning",
          });
        }
        if (notice.warning) this.onToast({ ...notice.warning, level: "warning" });
      };
      if (started) {
        const done = typeof parsed.value.done === "number" ? parsed.value.done : 0;
        const sending = subject === SEND_SUBJECTS.role_models || (earlierRuns && !notice.settled);
        const count = done === 1 ? "1 action done" : `${done} actions done`;
        const body = done === 0 && sending ? "The role models message is being sent" : count;
        const prev = this.states.get(space.id);
        const statePreviewEpoch = prev && prev.key === key ? (prev.previewEpoch ?? previewEpoch) : previewEpoch;
        const answerCommand = handoffCommandOf(parsed.value);
        this.states.set(space.id, {
          ...(prev && prev.key === key ? prev : { key, preview: "", ready: false }),
          key,
          previewEpoch: statePreviewEpoch,
          status: "ok",
          error: null,
          unreachable: false,
          missingHelper: false,
          done,
          // The preview stays after Start: a second press with nothing left to send is no lost message.
          // An earlier message that was not delivered during this run counts as announced again.
          noticePlanned: (noticePlanned || (prev?.key === key && prev.noticePlanned === true)) && !notice.settled,
          // Absent in the answer (an older helper): the command of the preview stays.
          ...("handoff_command" in parsed.value ? { handoffCommand: answerCommand } : {}),
        });
        // Role choices or a coordinator that changed during the run have another command.
        if (answerCommand !== copied && previewEpoch === epochAtPress && choices() === choicesAtPress) {
          lateCommand = answerCommand;
        }
        this.onToast({ title: "Role set started", body, level: "success" });
        reportSend(statePreviewEpoch);
        outcome = { ok: true, done };
      } else {
        const error = summarizeRunFailure(result, parsed);
        this.states.set(space.id, {
          key,
          previewEpoch,
          status: "error",
          preview: "",
          ready: false,
          error,
          unreachable: false,
          missingHelper: false,
        });
        this.onToast({ title: "Role set failed", body: error, level: "error" });
        reportSend(previewEpoch);
        outcome = { ok: false, error };
      }
    } catch (err) {
      if (this.inFlight?.token !== token) return null;
      const missing = isMissingConfiguredHelper(err, helper);
      const unreachable = isUnreachableError(err);
      const error = missing ? `${helper} not found` : errorText(err);
      if (!this._ownsRun(token)) return { ok: false, error };
      this.states.set(space.id, {
        key,
        previewEpoch: this._previewEpoch(space.id),
        status: "error",
        preview: "",
        ready: false,
        error,
        unreachable,
        missingHelper: missing,
      });
      this.onToast({ title: "Role set failed", body: error, level: "error" });
      outcome = { ok: false, error };
    } finally {
      const helperEndedAt = execEndedAt ?? this.now();
      if (outcome?.ok && this._ownsRun(token)) this._copyHandoffCommand(space, key, lateCommand, copy);
      await this._settleExclusiveRun(token, () => {
        if (execStartedAt !== null && typeof this.setShared === "function") {
          times.helperMs = Math.round(helperEndedAt - execStartedAt);
          times.settleMs = Math.round(this.now() - helperEndedAt);
          times.ok = outcome ? outcome.ok === true : null;
          if (helperTimes) times.times = helperTimes;
          this.setShared(LAST_START_KEY, times);
        }
      });
    }
    return outcome;
  }

  /**
   * Executes `herdr-role-set --coordinator <space> <tab>` (real run, no `--dry-run`).
   * Refuses immediately (never queues) and notifies if any helper call is already active.
   */
  setCoordinator({ space, tabId, helper = DEFAULT_HELPER, reachable = true, owner = null }) {
    this.pruneStale();
    const machine = space?.machine ?? null;
    if (!space || typeof tabId !== "string" || !tabId) {
      return this._rejectCoordinator("error", machine, { error: "Invalid space or tab ID" });
    }
    if (Array.isArray(space.tabs) && !space.tabs.some((tab) => tab?.id === tabId)) {
      return this._rejectCoordinator("error", machine, { error: "Tab is no longer in this space" });
    }
    const bareSpace = localSpaceId(space.id, machine);
    const bareTab = localTabId(tabId, machine);
    if (!isValidCoordinatorId(bareSpace) || !isValidCoordinatorId(bareTab)) {
      return this._rejectCoordinator("error", machine, { error: "Invalid space or tab ID" });
    }
    if (!reachable) {
      return this._rejectCoordinator("error", machine, { unreachable: true, error: unreachableMessage(machine) });
    }
    if (this.isBusy()) {
      return this._rejectCoordinator("busy", machine, { busy: true, error: COORDINATOR_BUSY_MESSAGE });
    }
    const resolvedHelper = helper || DEFAULT_HELPER;
    const token = this._beginExclusiveRun({ kind: "coordinator", space, owner, timeout: COORDINATOR_TIMEOUT_MS });
    return this._runSetCoordinator({ space, bareSpace, bareTab, helper: resolvedHelper, token });
  }

  async _runSetCoordinator({ space, bareSpace, bareTab, helper, token }) {
    const machine = space.machine ?? null;
    let outcome = null;
    let previewMark = null;
    try {
      this._writeSharedRun(this.inFlight);
      previewMark = this._markPreviewStale(space.id);
      this._emitChange();
      const result = await execHelper(
        this.exec,
        helper,
        ["--coordinator", bareSpace, bareTab],
        { on: machine, timeout: COORDINATOR_TIMEOUT_MS },
        { beforeRetry: () => this._renewRunForFallback(token) },
      );
      if (this.inFlight?.token !== token) return null;
      outcome = parseCoordinatorOutput(result, { space: bareSpace, tab: bareTab });
      if (outcome.status === "set" || outcome.status === "partial" || outcome.status === "unconfirmed" || outcome.changed === true) {
        this.states.delete(space.id);
        this._clearHandoffFailure(space.id);
      } else {
        this._restorePreviewMark(previewMark, token);
      }
      this.onToast(formatCoordinatorNotification(outcome, { machine }));
    } catch (err) {
      if (this.inFlight?.token !== token) return null;
      const timedOut = isTimeoutError(err);
      const missing = !timedOut && isMissingConfiguredHelper(err, helper);
      const preDispatch = missing || (!timedOut && isPreDispatchSpawnError(err, helper, { remote: Boolean(machine) }));
      const status = preDispatch ? "error" : "unconfirmed";
      const error = missing
        ? `${helper} not found`
        : timedOut
          ? `Timed out waiting for ${helper}`
          : (sanitizeErrorLine(errorText(err)) || (preDispatch ? "Helper failed" : "Helper did not confirm the result"));
      outcome = coordinatorOutcome(status, { missingHelper: missing, unreachable: false, error });
      if (status === "unconfirmed") {
        this.states.delete(space.id);
        this._clearHandoffFailure(space.id);
      } else {
        this._restorePreviewMark(previewMark, token);
      }
      this.onToast(formatCoordinatorNotification(outcome, { machine }));
    } finally {
      await this._settleExclusiveRun(token);
    }
    return outcome;
  }
}
