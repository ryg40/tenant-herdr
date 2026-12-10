// Pure logic of the role sets, shared from mods-local/_lib by spaces-status and flat-tabs: fixed
// role/model/thinking catalog, dynamic per-machine Copilot model parsing, per-space storage
// serialization, helper path fallback, output parsing, and a single-flight models / dry-run /
// Start / coordinator runner. No herdr or gpui-kit imports so Node tests can run it directly.
// Each mod gets its own instance of this module: the mods share the run lock through shared storage.

export const DEFAULT_HELPER = "herdr-role-set";
export const FALLBACK_HELPER = ".local/bin/herdr-role-set";
export const MODELS_TIMEOUT_MS = 10000;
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
    models: ["Any", "claude/opus", "claude/fable", "codex/sol", "codex/astra", "google/neon"],
  },
  {
    id: "researcher",
    label: "Researcher / Scout",
    models: ["Any", "claude/sonnet", "claude/haiku", "codex/luna", "codex/terra"],
  },
  {
    id: "worker",
    label: "Worker",
    models: ["Any", "claude/opus", "claude/fable", "codex/sol", "codex/astra", "google/neon"],
  },
  {
    id: "reviewer",
    label: "Reviewer",
    models: ["Any", "claude/sonnet", "claude/opus", "codex/sol", "codex/astra", "codex/terra", "codex/luna", "google/neon"],
  },
];

export const THINKING = {
  claude: ["Any", "low", "medium", "high", "xhigh", "max"],
  codex: ["Any", "minimal", "low", "medium", "high", "xhigh", "max"],
  // Pi offers only these levels for google-ai-ultra/gemini-4-neon (the same list as the helper herdr-role-set).
  google: ["Any", "low", "medium", "high", "xhigh"],
  copilot: ["Any", ...KNOWN_THINKING_LEVELS],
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
  return prefix === "claude" || prefix === "codex" || prefix === "google" || prefix === "copilot" ? prefix : "any";
}

export function displayModelName(model) {
  if (typeof model !== "string" || !model) return "Any";
  if (model.startsWith(COPILOT_PREFIX)) return model.slice(COPILOT_PREFIX.length);
  return model;
}

export function copilotModelsOf(machineModels) {
  if (!machineModels || !Array.isArray(machineModels.models)) return [];
  return machineModels.models;
}

export function modelsForRole(roleOrId, machineModels = null) {
  const role = typeof roleOrId === "string" ? roleById(roleOrId) : roleOrId;
  if (!role) return [];
  const copilot = copilotModelsOf(machineModels);
  return copilot.length ? [...role.models, ...copilot] : [...role.models];
}

export function isModelUnavailable(model, machineModels = null) {
  if (!isValidCopilotModel(model)) return false;
  if (!machineModels || !machineModels.known) return false;
  return !copilotModelsOf(machineModels).includes(model);
}

export function thinkingLevelsFor(model, machineModels = null) {
  const provider = providerOf(model);
  if (provider === "copilot") {
    if (machineModels && machineModels.known && Array.isArray(machineModels.thinking)) {
      return ["Any", ...machineModels.thinking];
    }
    return THINKING.copilot;
  }
  return THINKING[provider] ?? ["Any"];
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
  let model = entry.model;
  if (typeof model !== "string" || model === "Any") return null;
  let thinking = entry.thinking;
  // Saved agy/neon entries map to google/neon on read; max becomes xhigh (google ends at xhigh).
  if (model === "agy/neon") {
    model = "google/neon";
    if (thinking === "max") thinking = "xhigh";
  }
  const isFixed = role.models.includes(model);
  const isCopilot = !isFixed && isValidCopilotModel(model);
  if (!isFixed && !isCopilot) return null;
  const item = { model };
  const unavailable = isCopilot && isModelUnavailable(model, machineModels);
  const levels = unavailable ? THINKING.copilot : thinkingLevelsFor(model, machineModels);
  if (typeof thinking === "string" && thinking !== "Any" && levels.includes(thinking)) {
    item.thinking = thinking;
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
 */
export function toggleReviewer(roles, model, machineModels = null) {
  const clean = sanitizeRoles(roles, machineModels);
  const choices = REVIEWER_SLOTS.map((key) => clean[key]).filter(Boolean);
  if (typeof model !== "string" || model === "Any") return withReviewerChoices(clean, [], machineModels);
  const at = choices.findIndex((c) => c.model === model);
  if (at !== -1) return withReviewerChoices(clean, choices.filter((_c, i) => i !== at), machineModels);
  if (choices.length >= MAX_REVIEWERS) return clean;
  if (!modelsForRole("reviewer", machineModels).includes(model)) return clean;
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
 * slots move up. Slots 2 to 4 change only through `toggleReviewer`.
 */
export function setRoleModel(roles, roleId, model, machineModels = null) {
  const next = sanitizeRoles(roles, machineModels);
  const role = roleById(roleId);
  if (!role) return next;
  const allowed = modelsForRole(role, machineModels);
  if (typeof model !== "string" || model === "Any" || !allowed.includes(model)) {
    delete next[roleId];
    return sanitizeRoles(next, machineModels);
  }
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
  if (isModelUnavailable(current.model, machineModels)) return next;
  const levels = thinkingLevelsFor(current.model, machineModels);
  if (typeof thinking !== "string" || thinking === "Any" || !levels.includes(thinking)) {
    next[roleId] = { model: current.model };
    return next;
  }
  next[roleId] = { model: current.model, thinking };
  return next;
}

export function formatRoleValue(entry) {
  if (!entry?.model) return "Any";
  const name = displayModelName(entry.model);
  return entry.thinking ? `${name} · ${entry.thinking}` : name;
}

/** One line for the Reviewer row: slot 1, and "+N" for the other filled slots. */
export function formatReviewerValue(roles, machineModels = null) {
  const choices = reviewerChoices(roles, machineModels);
  if (!choices.length) return "Any";
  const first = formatRoleValue(choices[0]);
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

// The helper (`herdr-role-set` of the tenant-pi kit) writes each handoff send result to
// `<state>/herdr-skill/role-set/handoff-send-<run>.json` on the space's machine, `<state>` being
// `$XDG_STATE_HOME` or `~/.local/state` there. It writes no result anywhere else, and to no temp
// folder. Only a path of that shape is read: absolute, with no empty, "." or ".." part and no
// control character. It is a check of the printed path only: it does not prove the folder and does
// not stop a link (the helper is a trusted program of the same user). A helper whose
// `HERDR_SKILL_STATE_DIR` gives the folder another shape gets no watch: `Start` warns once instead.
const HANDOFF_RESULT_PATH_RE = /^(?:\/[^/\p{Cc}]+)*\/herdr-skill\/role-set\/handoff-send-[A-Za-z0-9._-]+\.json$/u;

/** True for a handoff send result path that the runner may read (see above). */
export function isHandoffResultPath(path) {
  return typeof path === "string"
    && path.length <= 4096
    && HANDOFF_RESULT_PATH_RE.test(path)
    && !path.split("/").some((part) => part === "." || part === "..");
}

/**
 * Reads every line of stdout, ignores lines that are not JSON objects, and returns
 * the result path of the last line with `action: "handoff"`, `pending: true`, and
 * a non-empty string `result`, allowed by `isHandoffResultPath` or not; null when the
 * helper reported no pending handoff.
 */
export function pendingHandoffPath(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  let resultPath = null;
  for (const line of lines) {
    const raw = line.trim();
    if (!raw) continue;
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    if (
      value.action === "handoff"
      && value.pending === true
      && typeof value.result === "string"
      && value.result.trim().length > 0
    ) {
      resultPath = value.result;
    }
  }
  return resultPath;
}

/** The pending handoff result path of stdout when `isHandoffResultPath` allows it, else null. */
export function parsePendingHandoffResult(stdout) {
  const resultPath = pendingHandoffPath(stdout);
  return isHandoffResultPath(resultPath) ? resultPath : null;
}

/**
 * Parses the JSON object written by a background handoff send.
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

function formatHandoffFailure(result) {
  const err = sanitizeErrorLine(result?.error);
  if (err) return err;
  const outcome = sanitizeErrorLine(result?.outcome);
  if (outcome) return `Handoff send failed (${outcome})`;
  return "Handoff send failed";
}

export const MAX_HANDOFF_COMMAND_LEN = 1000;

// The whole form that `handoff_command()` of the helper builds. A coordinator follows any text after
// the arguments as a note of the owner, so nothing else may stand there. The names of the harnesses
// and of the roles are the helper's: a new one must not stop the copy, so only their shape is checked.
// The level is a known word, so no one-word note passes as it.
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
 * Returns `{ ok, status, known, models, thinking, error }`.
 * Unknown providers in `providers` are ignored; model ids are validated against
 * `copilot/[A-Za-z0-9._-]{1,64}`, deduplicated and capped at 64; thinking levels
 * are filtered to known panel level names (excluding `off`).
 */
export function parseModelsOutput(result) {
  const parsed = parseSingleJsonLine(result?.stdout);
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
 * Operations belong to the runner (module scope) rather than any single view task:
 * the lock is held until the helper finishes (or expires past `timeout + grace` on a
 * monotonic clock if a view close or hot reload stranded its JS settlement), an
 * active-run record is mirrored into shared storage so reloaded instances honor
 * in-flight runs, queued previews stay bound to their requesting view and never
 * dispatch after shared ownership is lost, and state is strictly isolated per space id.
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
    this.pendingCoordinatorTokens = [];
    this._lastCoordinatorTokensAt = new Map();
    this.states = new Map();
    this.coordinatorTokens = new Map();
    this._localPreviewEpochs = new Map();
    this._handoffWatches = new Map();
    this._handoffFailures = new Map();
    this._handoffCopied = null; // { spaceId, key, kind } of the last press that copied text
    this._spaceStartTokens = new Map();
    this.modelsByMachine = new Map();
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
    // coordinator-tokens runs with `kind: "models"` and `action: "coordinator-tokens"`,
    // so older runner copies (which only accept "dry-run", "start", and "models")
    // honor the live lock for its full `timeout + grace` lease instead of pruning it.
    const wireKind = entry.kind === "coordinator"
      ? "dry-run"
      : entry.kind === "coordinator-tokens"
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
    if (entry.kind === "coordinator" || entry.kind === "coordinator-tokens") {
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
    if (!this.inFlight) return null;
    if (this.inFlight.ownerClosed && !this._isLiveRecord(this.inFlight)) {
      return null;
    }
    return this.inFlight;
  }

  _liveExternalRun() {
    const record = readActiveRunRecord(this.shared);
    if (!record) return null;
    const local = this._liveInFlight();
    if (local && record.token === local.token) return null;
    return this._isLiveRecord(record) ? record : null;
  }

  _pruneStaleLocal() {
    if (this.inFlight && this.inFlight.ownerClosed && !this._isLiveRecord(this.inFlight)) {
      const staleToken = this.inFlight.token;
      const staleSpaceId = this.inFlight.spaceId;
      const staleKind = this.inFlight.kind;
      const staleMachine = this.inFlight.machine;
      this.inFlight = null;
      this.pendingDryRun = null;
      this.pendingModels = null;
      this.pendingCoordinatorTokens = [];
      if (staleKind === "dry-run" && staleSpaceId && this.states.get(staleSpaceId)?.status === "checking") {
        this.states.delete(staleSpaceId);
      }
      if (staleKind === "models") {
        const mKey = machineKey(staleMachine);
        const entry = this.modelsByMachine.get(mKey);
        if (entry?.loading) {
          this.modelsByMachine.set(mKey, { ...entry, loading: false });
        }
      }
      return staleToken;
    }
    return null;
  }

  /**
   * Clears any expired, future-dated, absurdly old, or malformed shared-storage run record
   * (e.g. left behind by a hot reload or earlier process) or an orphaned in-flight lock whose
   * dispatching view closed and whose `timeout + grace` elapsed.
   * Returns true if a stale lock was cleared.
   */
  pruneStale() {
    let cleared = false;
    const staleLocalToken = this._pruneStaleLocal();
    if (staleLocalToken !== null) {
      this.lastSync = emptySync();
      this.lastModelsSync = emptyModelsSync();
      this._clearSharedRun(staleLocalToken);
      cleared = true;
    }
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
      this.inFlight.ownerClosed = true;
    }
    if (this.pendingDryRun && this.pendingDryRun.owner === owner) {
      this.pendingDryRun = null;
      changed = true;
    }
    if (this.pendingModels && this.pendingModels.owner === owner) {
      this.pendingModels = null;
      changed = true;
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
      this.lastModelsSync = emptyModelsSync();
      changed = true;
    }
    if (changed) this._emitChange();
  }

  modelsForMachine(machine) {
    const entry = this.modelsByMachine.get(machineKey(machine));
    if (!entry) {
      return { status: "idle", known: false, loading: false, models: [], thinking: [], error: null };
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
   * The machine of an id is the part before its first "/", and an id with no "/" is this
   * computer's: the app writes a remote space id as `<machine>/<id>`, a machine name has no "/",
   * and the app reads its own saved space state the same way (src/mirror.rs `preserve_unloaded`).
   * `liveSpaces`: herdr's spaces(); `liveMachines`: herdr's machines() (this computer has name null).
   */
  pruneCoordinatorTokens(liveSpaces, liveMachines) {
    if (!Array.isArray(liveSpaces) || !Array.isArray(liveMachines)) return false;
    const ready = new Set(liveMachines.filter((m) => m?.layout === "ready").map((m) => m.name ?? null));
    if (!ready.size) return false;
    const live = new Set(liveSpaces.map((s) => s?.id).filter((id) => typeof id === "string"));
    const machineOf = (id) => (id.includes("/") ? id.slice(0, id.indexOf("/")) : null);
    const gone = (id) => !live.has(id) && ready.has(machineOf(id));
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
    if (this.isBusy()) return false;
    const st = this._previewStateFor(space, roles, { reachable });
    if (st.status === "error" || st.status === "checking" || st.status === "busy" || st.stale || st.missingHelper || st.unreachable) return false;
    return true;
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

  _coordinatorTokensDueKey(machine, helper) {
    return `${machineKey(machine)}\0${helper}`;
  }

  _isCoordinatorTokensDue(machine, helper, intervalMs) {
    const key = this._coordinatorTokensDueKey(machine, helper);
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
   * ready machine through the single-flight runner, at most once per `intervalMs` per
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
    if (this._pruneStaleLocal() !== null) {
      this.lastSync = emptySync();
      this.lastModelsSync = emptyModelsSync();
    }
    if (!enabled) {
      if (this.pendingCoordinatorTokens.length) {
        this.pendingCoordinatorTokens = owner === null
          ? []
          : this.pendingCoordinatorTokens.filter((entry) => entry.owner !== owner);
      }
      return null;
    }
    const resolvedHelper = helper || DEFAULT_HELPER;
    if (typeof isReady === "function" && this.pendingCoordinatorTokens.length) {
      this.pendingCoordinatorTokens = this.pendingCoordinatorTokens.filter(
        (entry) => (owner !== null && entry.owner !== owner)
          || this._isCoordinatorTokensTargetReady(entry.machine, isReady),
      );
    }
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
    if (this._pruneStaleLocal() !== null) {
      this.lastSync = emptySync();
      this.lastModelsSync = emptyModelsSync();
    }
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

  /**
   * Called from render when panel visibility or active space may have changed.
   * Triggers `--models` ONLY when the panel opens for a space or when the space /
   * helper / reachability changes while open — never on unchanged re-renders or
   * role edits, and never concurrently with another helper call.
   */
  syncModels({ open, space, helper, reachable = true, owner = null }) {
    const resolvedHelper = helper || DEFAULT_HELPER;
    if (this._pruneStaleLocal() !== null) {
      this.lastSync = emptySync();
      this.lastModelsSync = emptyModelsSync();
    }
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
    if (this._pruneStaleLocal() !== null && !fromPanel) {
      this.lastSync = emptySync();
      this.lastModelsSync = emptyModelsSync();
    }
    const resolvedHelper = helper || DEFAULT_HELPER;
    const task = { kind: "models", space, helper: resolvedHelper, fromPanel, owner };
    if (this.inFlight !== null) {
      this.pendingModels = task;
      return null;
    }
    return this._drainQueue(task, { deferFirstEmit: fromPanel });
  }

  /**
   * Called from render when panel state or active space/set may have changed.
   * Triggers a dry run ONLY when the panel opens or when the space/set/helper changes
   * while open — never on unchanged re-renders.
   */
  syncPanel({ open, space, roles, helper, reachable = true, owner = null }) {
    const resolvedHelper = helper || DEFAULT_HELPER;
    if (this._pruneStaleLocal() !== null) {
      this.lastSync = emptySync();
      this.lastModelsSync = emptyModelsSync();
    }
    const external = this._liveExternalRun();
    if (!space) {
      this.lastSync = { open: false, needsRefresh: false, spaceId: null, key: null, helper: resolvedHelper, reachable, owner, previewEpoch: 0 };
      this.pendingDryRun = null;
      return null;
    }
    const previewEpoch = this._previewEpoch(space.id);
    const st = this.states.get(space.id);
    const key = previewEpoch > 0 || open ? buildSetJson(space, roles) : null;
    if (key !== null) {
      this._cancelHandoffWatchIfKeyChanged(space.id, key);
      this._clearHandoffFailureIfKeyChanged(space.id, key);
    }
    const needsRefresh = previewEpoch > 0 && (
      !st
      || (st.previewEpoch ?? 0) !== previewEpoch
      || st.key !== key
      || st.status === "checking"
      || Boolean(st.refreshFailed)
      || (reachable && st.unreachable)
    );
    if (!open && !needsRefresh) {
      this.lastSync = { open: false, needsRefresh: false, spaceId: space.id, key: null, helper: resolvedHelper, reachable, owner, previewEpoch };
      this.pendingDryRun = null;
      return null;
    }
    if (external) {
      return null;
    }
    const sameTarget = this.lastSync.spaceId === space.id
      && this.lastSync.key === key
      && this.lastSync.helper === resolvedHelper
      && this.lastSync.reachable === reachable
      && this.lastSync.previewEpoch === previewEpoch;
    if (!open && this.lastSync.open && sameTarget) {
      this.lastSync = { open: false, needsRefresh: true, spaceId: space.id, key, helper: resolvedHelper, reachable, owner, previewEpoch };
      return null;
    }
    const changed = (open ? !this.lastSync.open : !this.lastSync.needsRefresh) || !sameTarget;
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
    if (this._pruneStaleLocal() !== null && !fromPanel) {
      this.lastSync = emptySync();
      this.lastModelsSync = emptyModelsSync();
    }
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

  async _drainQueue(first, { deferFirstEmit = false } = {}) {
    let current = first;
    let activeToken = null;
    let deferEmit = deferFirstEmit;
    try {
      while (current) {
        const isModels = current.kind === "models";
        const isCoordinatorTokens = current.kind === "coordinator-tokens";
        const targetMachine = isCoordinatorTokens ? (current.machine ?? null) : (current.space?.machine ?? null);
        if (isCoordinatorTokens && !this._isCoordinatorTokensTargetReady(targetMachine, current.isReady)) {
          current = this._takeCurrentPendingModels()
            ?? this._takeCurrentPendingDryRun()
            ?? this._takeCurrentPendingCoordinatorTokens();
          continue;
        }
        const token = this._nextToken();
        activeToken = token;
        const startedAt = this.now();
        this.inFlight = {
          token,
          kind: isCoordinatorTokens ? "coordinator-tokens" : (isModels ? "models" : "dry-run"),
          spaceId: isCoordinatorTokens ? null : current.space.id,
          machine: targetMachine,
          helper: current.helper,
          key: isModels || isCoordinatorTokens ? null : current.key,
          owner: current.owner ?? null,
          ownerClosed: false,
          startedAt,
          timeout: isCoordinatorTokens
            ? COORDINATOR_TOKENS_TIMEOUT_MS
            : (isModels ? MODELS_TIMEOUT_MS : DRY_RUN_TIMEOUT_MS),
          grace: lockGraceFor(targetMachine),
        };
        if (isCoordinatorTokens) {
          this._lastCoordinatorTokensAt.set(this._coordinatorTokensDueKey(targetMachine, current.helper), startedAt);
        }
        this._writeSharedRun(this.inFlight);
        if (isModels) {
          const mKey = machineKey(targetMachine);
          const prev = this.modelsByMachine.get(mKey);
          if (prev) {
            this.modelsByMachine.set(mKey, { ...prev, loading: true });
          } else {
            this.modelsByMachine.set(mKey, { status: "idle", known: false, loading: true, models: [], thinking: [], error: null });
          }
        } else if (!isCoordinatorTokens) {
          const previewEpoch = this._previewEpoch(current.space.id);
          current = { ...current, previewEpoch };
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
        if (isModels) {
          await this._executeModels(current, token);
        } else if (isCoordinatorTokens) {
          await this._executeCoordinatorTokens(current, token);
        } else {
          await this._executeDryRun(current, token);
        }
        if (this.inFlight?.token !== token) return;
        this._emitChange();
        if (!this._ownsSharedRun(token)) {
          this.pendingDryRun = null;
          this.pendingModels = null;
          this.pendingCoordinatorTokens = [];
          current = null;
          break;
        }
        const nextModels = this._takeCurrentPendingModels();
        if (nextModels && (!isModels || nextModels.space.id !== current.space.id || nextModels.helper !== current.helper || !nextModels.fromPanel)) {
          current = nextModels;
          continue;
        }
        const nextDryRun = this._takeCurrentPendingDryRun();
        if (nextDryRun && (isModels || isCoordinatorTokens || nextDryRun.space.id !== current.space.id || nextDryRun.key !== current.key || nextDryRun.helper !== current.helper)) {
          current = nextDryRun;
          continue;
        }
        const nextTokens = this._takeCurrentPendingCoordinatorTokens();
        if (nextTokens) {
          current = nextTokens;
          continue;
        }
        current = null;
      }
    } finally {
      if (activeToken !== null && this.inFlight?.token === activeToken) {
        this.inFlight = null;
        this._clearSharedRun(activeToken);
        this._emitChange();
      } else if (activeToken !== null) {
        this._clearSharedRun(activeToken);
      }
    }
  }

  async _executeModels({ space, helper }, token) {
    const mKey = machineKey(space?.machine ?? null);
    try {
      const result = await execHelper(
        this.exec,
        helper,
        ["--models"],
        { on: space?.machine ?? null, timeout: MODELS_TIMEOUT_MS },
        { beforeRetry: () => this._renewRunForFallback(token) },
      );
      if (this.inFlight?.token !== token) return;
      const parsed = parseModelsOutput(result);
      this.modelsByMachine.set(mKey, {
        status: parsed.status,
        known: parsed.known,
        loading: false,
        models: parsed.models,
        thinking: parsed.thinking,
        error: parsed.error,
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

  async _executeDryRun({ space, helper, key, previewEpoch = 0 }, token) {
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
        const preview = typeof parsed.value.preview === "string" ? parsed.value.preview.trim() : "";
        const launchCount = Array.isArray(parsed.value.launch) ? parsed.value.launch.length : 0;
        // A set whose only effect is the role models notice to the live coordinator is a real action too.
        // So is a handoff command: the press copies it.
        // An answer that names another space gives no command.
        const otherSpace = typeof parsed.value.space === "string" && parsed.value.space !== JSON.parse(key).space;
        const handoffCommand = otherSpace ? null : handoffCommandOf(parsed.value);
        const roleModelsText = otherSpace ? null : roleModelsTextOf(parsed.value);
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
          dryRun: parsed.value,
          handoffCommand,
          previewHandoffCommand: handoffCommand,
          roleModelsText,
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
      ownerClosed: false,
      startedAt: this.now(),
      timeout,
      grace: lockGraceFor(machine),
    };
    return token;
  }

  async _settleExclusiveRun(token) {
    if (this.inFlight?.token === token) {
      const next = this._ownsSharedRun(token)
        ? (this._takeCurrentPendingModels() ?? this._takeCurrentPendingDryRun() ?? this._takeCurrentPendingCoordinatorTokens())
        : null;
      if (next) {
        await this._drainQueue(next);
      } else {
        this.pendingDryRun = null;
        this.pendingModels = null;
        this.pendingCoordinatorTokens = [];
        this.inFlight = null;
        this._clearSharedRun(token);
        this._emitChange();
      }
    } else {
      this._clearSharedRun(token);
    }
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
    if (this._pruneStaleLocal() !== null) {
      this.lastSync = emptySync();
      this.lastModelsSync = emptyModelsSync();
    }
    if (!this.canStart(space, roles, { reachable })) return null;
    const cleanRoles = sanitizeRoles(roles);
    const resolvedHelper = helper || DEFAULT_HELPER;
    const key = buildSetJson(space, cleanRoles);
    const clickedAt = this.now();
    const previewCommand = this._previewStateFor(space, roles, { reachable }).handoffCommand ?? null;
    const token = this._beginExclusiveRun({ kind: "start", space, key, owner, timeout: START_TIMEOUT_MS });
    this._cancelHandoffWatch(space.id);
    this._clearHandoffFailure(space.id);
    this._spaceStartTokens.set(space.id, token);
    this._handoffCopied = null;
    const copied = this._copyHandoffCommand(space, key, previewCommand, copy) ? previewCommand : null;
    return this._runStart({ space, helper: resolvedHelper, key, token, clickedAt, copy, copied });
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
    const { spaceId, token, startToken, key, previewEpoch } = watch;
    if (this._spaceStartTokens.get(spaceId) !== startToken) return false;
    if (this._handoffWatches.get(spaceId)?.token !== token) return false;
    if (this._previewEpoch(spaceId) !== previewEpoch) return false;
    const st = this.states.get(spaceId);
    if (!st || st.key !== key || (st.previewEpoch ?? 0) !== previewEpoch) return false;
    if (this.lastSync.spaceId === spaceId && this.lastSync.key !== null && this.lastSync.key !== key) return false;
    if (this.pendingDryRun && this.pendingDryRun.space?.id === spaceId && this.pendingDryRun.key !== key) return false;
    const external = this._liveExternalRun();
    if (external && external.kind === "start" && external.spaceId === spaceId) return false;
    return true;
  }

  _startHandoffWatch({ spaceId, machine, key, previewEpoch, resultPath, startToken }) {
    if (!spaceId || !isHandoffResultPath(resultPath)) return;
    if (this._spaceStartTokens.get(spaceId) !== startToken) return;
    const watch = {
      token: this._nextToken(),
      startToken,
      spaceId,
      machine,
      key,
      previewEpoch,
      resultPath,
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
        title: "Handoff send",
        body: "Handoff send result is not watched",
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
    const { spaceId, machine, key, previewEpoch, resultPath } = watch;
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
            if (parsed.ok === false) {
              const error = formatHandoffFailure(parsed);
              this._handoffFailures.set(spaceId, { key, previewEpoch, error });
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
            title: "Handoff send",
            body: "Handoff send gave no result",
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
            title: "Handoff send",
            body: "Handoff send gave no result",
            level: "warning",
          });
          return;
        }
        try {
          await this.sleep(delay);
        } catch {
          return;
        }
        waitedMs += delay;
      }
    } finally {
      this._clearHandoffWatch(watch);
    }
  }

  async _runStart({ space, helper, key, token, clickedAt = null, copy = null, copied = null }) {
    const choices = () => (typeof this.shared === "function" ? buildSetJson(space, readSpaceRoles(this.shared, space.id)) : null);
    const choicesAtPress = choices();
    const epochAtPress = this._previewEpoch(space.id);
    let lateCommand = null;
    let outcome = null;
    let handoffWatch = null;
    let startOwned = false;
    const times = { at: this.wallNow(), spaceId: space.id, machine: space.machine ?? null, retried: false, helperMs: null, settleMs: null, ok: null };
    let execStartedAt = null;
    let execEndedAt = null;
    // The step times that the helper reports in its last line (ms for each step), when it gives them.
    let helperTimes = null;
    try {
      this._writeSharedRun(this.inFlight);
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
      if (this.inFlight?.token !== token) return null;
      const parsed = parseLastJsonLine(result.stdout);
      const reported = parsed.ok ? parsed.value.times : null;
      if (reported && typeof reported === "object" && !Array.isArray(reported)) helperTimes = reported;
      const previewEpoch = this._previewEpoch(space.id);
      if (result.code === 0 && parsed.ok && parsed.value.ok === true) {
        const done = typeof parsed.value.done === "number" ? parsed.value.done : 0;
        const body = done === 1 ? "1 action done" : `${done} actions done`;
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
          // Absent in the answer (an older helper): the command of the preview stays.
          ...("handoff_command" in parsed.value ? { handoffCommand: answerCommand } : {}),
        });
        // Role choices or a coordinator that changed during the run have another command.
        if (answerCommand !== copied && previewEpoch === epochAtPress && choices() === choicesAtPress) {
          lateCommand = answerCommand;
        }
        const resultPath = pendingHandoffPath(result.stdout);
        const watched = isHandoffResultPath(resultPath);
        if (watched) {
          handoffWatch = {
            spaceId: space.id,
            machine: space.machine ?? null,
            key,
            previewEpoch: statePreviewEpoch,
            resultPath,
            startToken: token,
          };
        }
        this.onToast({ title: "Role set started", body, level: "success" });
        if (resultPath !== null && !watched) {
          // The send runs, but its result is never read: say so instead of a plain success.
          this.onToast({
            title: "Handoff send",
            body: "Handoff send cannot be confirmed because its result file is outside the helper's state folder",
            level: "warning",
          });
        }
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
        outcome = { ok: false, error };
      }
    } catch (err) {
      if (this.inFlight?.token !== token) return null;
      const missing = isMissingConfiguredHelper(err, helper);
      const unreachable = isUnreachableError(err);
      const error = missing ? `${helper} not found` : errorText(err);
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
      // A runner that lost the run to a newer one writes nothing.
      const owned = this.inFlight?.token === token && this._ownsSharedRun(token);
      startOwned = owned;
      if (owned && outcome?.ok) this._copyHandoffCommand(space, key, lateCommand, copy);
      await this._settleExclusiveRun(token);
      if (owned && execStartedAt !== null && typeof this.setShared === "function") {
        times.helperMs = Math.round(helperEndedAt - execStartedAt);
        times.settleMs = Math.round(this.now() - helperEndedAt);
        times.ok = outcome ? outcome.ok === true : null;
        if (helperTimes) times.times = helperTimes;
        this.setShared(LAST_START_KEY, times);
      }
    }
    if (startOwned && handoffWatch) {
      this._startHandoffWatch(handoffWatch);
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
