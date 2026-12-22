// The model table of the role-set helper: the field `table` of `herdr-role-set --models`. The helper
// (tenant-pi, one resolver: model_table.py) resolves every name, account and level; this module only
// checks the shape of its untrusted answer and reads the result. It splits no name, matches no model to
// a row and picks no account. No herdr or gpui-kit imports so Node tests can import it directly.

export const TABLE_PREFIX = "table/";
export const TABLE_VERSION = 1;
export const MAX_TABLE_ROWS = 128;
export const MAX_TABLE_LABELS = 32;
export const MAX_TABLE_ACCOUNTS = 16;
export const MAX_TABLE_ACTIVE = 16;
export const MAX_TABLE_TEXT_LEN = 300;
/** The longest table label: `table/` + a harness of 16 + `/` + a name of 64. */
export const MAX_TABLE_LABEL_LEN = 6 + 16 + 1 + 64;
// Upper bound on raw items scanned per list or map, so an oversized answer cannot stall a render.
const MAX_RAW_SCAN = 256;
/**
 * Each model list offers only the levels the model supports from `low`, `medium`, `high` and `xhigh`.
 * A Claude choice (an old `claude/` label, or a table row of the family `claude`
 * that lists it) also offers `max`. A display rule only: the helper accepts each level of the row, and a saved
 * level outside the list stays saved, shows marked, and still starts when the model takes it.
 */
export const OFFERED_LEVELS = ["low", "medium", "high", "xhigh"];
export const CLAUDE_OFFERED_LEVELS = [...OFFERED_LEVELS, "max"];

/** The level words of a table row (`model_table.LEVELS` of tenant-pi). */
export const TABLE_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const TABLE_LEVEL_SET = new Set(TABLE_LEVELS);
const HARNESS_RE = /^[a-z][a-z0-9-]{0,15}$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TOKEN_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TABLE_LABEL_RE = /^table\/([a-z][a-z0-9-]{0,15})\/([A-Za-z0-9._-]{1,64})$/;
const TABLE_STATUSES = new Set(["ok", "none", "invalid"]);
const UNSAFE_CHAR_RE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** True for a label of a table row: `table/<harness>/<name>`. */
export function isTableLabel(model) {
  return typeof model === "string" && TABLE_LABEL_RE.test(model);
}

/** `{ harness, name }` of a table label, or null. */
export function tableLabelParts(model) {
  if (typeof model !== "string") return null;
  const m = TABLE_LABEL_RE.exec(model);
  return m ? { harness: m[1], name: m[2] } : null;
}

export function tableLabel(harness, name) {
  return `${TABLE_PREFIX}${harness}/${name}`;
}

/**
 * One bounded line of untrusted text with no control or format characters and no lone surrogate, or "".
 * A longer line is cut on a character boundary and ends with "…"; the result has at most `maxLen` units.
 */
function oneLine(value, maxLen = MAX_TABLE_TEXT_LEN) {
  if (typeof value !== "string") return "";
  const stripped = value.replace(/(?:\x1b\[|\u009b)[0-9;?]*[ -/]*[@-~]/g, "");
  for (const raw of stripped.split(/\r?\n|\r|[\u0085\u2028\u2029]/)) {
    // With the `u` flag, \p{Cs} matches only a lone surrogate: a whole pair is one character.
    const line = raw.replace(/[\p{Cf}\p{Cs}]/gu, "").replace(/\p{Cc}/gu, " ").replace(/\s+/gu, " ").trim();
    if (!line) continue;
    if (line.length <= maxLen) return line;
    let end = Math.max(1, maxLen - 1);
    // Do not keep the first half of a surrogate pair at the cut.
    if (/[\uD800-\uDBFF]/.test(line[end - 1])) end -= 1;
    return `${line.slice(0, end).trimEnd()}…`;
  }
  return "";
}

/** An exact text (a model ID): a trimmed string with no unsafe character, at most `maxLen`, else null. */
function exactText(value, maxLen = MAX_TABLE_TEXT_LEN) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > maxLen || text !== value || UNSAFE_CHAR_RE.test(text)) return null;
  return text;
}

function levelList(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i < raw.length && i < MAX_RAW_SCAN; i += 1) {
    const level = raw[i];
    if (typeof level === "string" && TABLE_LEVEL_SET.has(level) && !out.includes(level)) out.push(level);
  }
  return out;
}

function tokenList(raw, cap) {
  const out = [];
  for (let i = 0; i < raw.length && i < MAX_RAW_SCAN && out.length < cap; i += 1) {
    const token = raw[i];
    if (typeof token === "string" && TOKEN_RE.test(token) && !out.includes(token)) out.push(token);
  }
  return out;
}

function boundedKeys(obj) {
  const keys = [];
  for (const key in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    keys.push(key);
    if (keys.length >= MAX_RAW_SCAN) break;
  }
  return keys;
}

// The harnesses that the kit edition starts (`table.harnesses`), as a part of the parsed table: no field for a
// helper from before it, and for a list with no usable name.
function harnessesPart(raw) {
  if (!Array.isArray(raw)) return {};
  const harnesses = [...new Set(raw.slice(0, MAX_RAW_SCAN).filter((h) => typeof h === "string" && HARNESS_RE.test(h)))];
  return harnesses.length ? { harnesses } : {};
}

/** A table with no rows: `status` is `none`, `invalid`, `unsupported` (no field), `error` or `idle`. */
export function emptyTable(status, error = null) {
  return { status, error, active: {}, rows: [], leftOut: [], labels: {} };
}

function parseRow(raw) {
  if (!isPlainObject(raw)) return null;
  const { label, name, harness, family, levels, accounts, account, model, problem } = raw;
  if (typeof harness !== "string" || !HARNESS_RE.test(harness)) return null;
  if (typeof name !== "string" || !NAME_RE.test(name)) return null;
  if (label !== tableLabel(harness, name)) return null;
  if (typeof family !== "string" || !TOKEN_RE.test(family)) return null;
  if (!Array.isArray(levels) || typeof raw.needs_level !== "boolean" || !Array.isArray(accounts)) return null;
  const cleanAccounts = tokenList(accounts, MAX_TABLE_ACCOUNTS);
  if (typeof account !== "string" || !cleanAccounts.includes(account)) return null;
  const cleanModel = exactText(model);
  if (!cleanModel) return null;
  if (problem !== null && problem !== undefined && typeof problem !== "string") return null;
  return {
    label,
    name,
    harness,
    family,
    levels: levelList(levels),
    needsLevel: raw.needs_level,
    account,
    accounts: cleanAccounts,
    model: cleanModel,
    problem: typeof problem === "string" ? (oneLine(problem) || null) : null,
  };
}

function parseRows(raw) {
  const rows = [];
  const seen = new Set();
  for (let i = 0; i < raw.length && i < MAX_RAW_SCAN && rows.length < MAX_TABLE_ROWS; i += 1) {
    const row = parseRow(raw[i]);
    if (!row || seen.has(row.label)) continue;
    seen.add(row.label);
    rows.push(row);
  }
  return rows;
}

function parseActive(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const family of boundedKeys(raw)) {
    const account = raw[family];
    if (!TOKEN_RE.test(family) || typeof account !== "string" || !TOKEN_RE.test(account)) continue;
    out[family] = account;
    if (Object.keys(out).length >= MAX_TABLE_ACTIVE) break;
  }
  return out;
}

function parseLeftOut(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i < raw.length && i < MAX_RAW_SCAN && out.length < MAX_TABLE_ROWS; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) continue;
    const name = oneLine(item.name, 64);
    const harness = oneLine(item.harness, 16);
    if (!name || !harness) continue;
    out.push({ name, harness, cause: oneLine(item.cause) || null });
  }
  return out;
}

// True when each item of the untrusted list `raw` is one of `allowed` (the levels of a parsed row).
function levelsWithin(raw, allowed) {
  return raw.length <= MAX_RAW_SCAN && raw.every((level) => allowed.includes(level));
}

// One entry of `labels` for a fixed label whose harness is `harness`. An entry that contradicts its label or
// its row is ignored whole: the label then keeps its exact model.
function parseLabelEntry(raw, harness, rowsByLabel) {
  if (!isPlainObject(raw)) return null;
  // The entry names the harness of its fixed label (`map_label` of the helper), and its row has the same one.
  if (raw.harness !== harness) return null;
  const exact = exactText(raw.exact);
  if (!exact) return null;
  if (!Array.isArray(raw.levels)) return null;
  let row = null;
  if (raw.row !== null && raw.row !== undefined) {
    const target = typeof raw.row === "string" ? rowsByLabel.get(raw.row) : null;
    // A row that the answer does not list, or of another harness, makes the entry unusable.
    if (!target || target.harness !== harness) return null;
    // The levels with which the label follows the row are levels of that row.
    if (!levelsWithin(raw.levels, target.levels)) return null;
    row = raw.row;
  }
  const defaultLevel = raw.default_level ?? null;
  if (defaultLevel !== null && !(typeof defaultLevel === "string" && TABLE_LEVEL_SET.has(defaultLevel))) return null;
  if (raw.cause !== null && raw.cause !== undefined && typeof raw.cause !== "string") return null;
  return {
    harness: raw.harness,
    exact,
    row,
    levels: row ? levelList(raw.levels) : [],
    defaultLevel,
    cause: typeof raw.cause === "string" ? (oneLine(raw.cause) || null) : null,
  };
}

function parseLabels(raw, rowsByLabel, fixedLabels) {
  const out = {};
  if (!isPlainObject(raw) || !isPlainObject(fixedLabels)) return out;
  let count = 0;
  for (const key of boundedKeys(raw)) {
    if (!Object.prototype.hasOwnProperty.call(fixedLabels, key)) continue;
    const harness = fixedLabels[key];
    if (typeof harness !== "string" || !HARNESS_RE.test(harness)) continue;
    const entry = parseLabelEntry(raw[key], harness, rowsByLabel);
    if (!entry) continue;
    out[key] = entry;
    count += 1;
    if (count >= MAX_TABLE_LABELS) break;
  }
  return out;
}

/**
 * Parses the untrusted `table` field of a `--models` answer. Returns
 * `{ status, error, active, rows, leftOut, labels }`:
 * - `status` `ok`, `none` (no table file), `invalid` (the helper's table check failed; `error` names the fault),
 *   `unsupported` (no field: a helper from before the table) or `error` (a field that cannot be read).
 * - Each row is checked on its own: a bad row is skipped, not the whole table. At most 128 rows.
 * - `labels` keeps only the keys of `fixedLabels` (the old labels of the window, each mapped to the harness
 *   that the helper starts for it), at most 32. An entry is ignored on its own when its harness is not that of
 *   its label, its `row` is no row of this answer or of another harness, or its `levels` is not a list of
 *   levels of that row.
 * - `harnesses` (with `ok`, `none` and `invalid`, also when `rows` is no list): the harnesses that the kit edition
 *   starts. A row of another harness is left out. A helper from before the field has none.
 */
export function parseTableField(raw, fixedLabels = {}) {
  if (raw === undefined) return emptyTable("unsupported");
  if (!isPlainObject(raw)) return emptyTable("error", "Could not read the model table");
  if (raw.version !== TABLE_VERSION) return emptyTable("error", "Unsupported model table version");
  if (!TABLE_STATUSES.has(raw.status)) return emptyTable("error", "Unknown model table status");
  const harnesses = harnessesPart(raw.harnesses);
  if (raw.status === "none") return { ...emptyTable("none"), ...harnesses };
  if (raw.status === "invalid") return { ...emptyTable("invalid", oneLine(raw.error) || "The model table is not valid"), ...harnesses };
  if (!Array.isArray(raw.rows)) return { ...emptyTable("error", "Could not read the rows of the model table"), ...harnesses };
  const starts = (item) => !harnesses.harnesses || harnesses.harnesses.includes(item.harness);
  const rows = parseRows(raw.rows).filter(starts);
  const rowsByLabel = new Map(rows.map((row) => [row.label, row]));
  return {
    status: "ok",
    error: null,
    ...(raw.set_active === true ? { set_active: true } : {}),
    active: parseActive(raw.active),
    rows,
    leftOut: parseLeftOut(raw.left_out).filter(starts),
    labels: parseLabels(raw.labels, rowsByLabel, fixedLabels),
    ...harnesses,
  };
}

// ---------------------------------------------------------------------------
// Lookups on the parsed table of one machine (the `table` of its models entry in the runner).
// Each answer comes from the helper's data: the app holds no resolution rule.
// ---------------------------------------------------------------------------

/** The table of a machine's models entry when its status is `ok`, else null. */
export function usableTable(machineModels) {
  const table = machineModels?.table;
  return table && table.status === "ok" && Array.isArray(table.rows) ? table : null;
}

/** True when the helper has answered for this machine (any table status but `idle`). */
export function tableAnswered(machineModels) {
  const status = machineModels?.table?.status;
  return typeof status === "string" && status !== "idle";
}

/** The row of a table label on this machine, or null. */
export function tableRowOf(label, machineModels) {
  const table = usableTable(machineModels);
  return table ? (table.rows.find((row) => row.label === label) ?? null) : null;
}

/**
 * The row that an old fixed label follows with the saved level (`table.labels` of the helper), or null.
 * With no level, an agy label uses its `default_level` (the launch of today); it must be one of the levels
 * with which the label follows. A label with no entry, no row, or another level keeps its exact model.
 */
export function followedRowOf(model, thinking, machineModels) {
  const table = usableTable(machineModels);
  if (!table || typeof model !== "string" || !Object.prototype.hasOwnProperty.call(table.labels, model)) return null;
  const entry = table.labels[model];
  if (!entry?.row) return null;
  const level = typeof thinking === "string" && thinking !== "Any" ? thinking : entry.defaultLevel;
  if (level !== null && !entry.levels.includes(level)) return null;
  return table.rows.find((row) => row.label === entry.row) ?? null;
}

/** The row name that the window shows for a table label, or for an old label that follows a row; else null. */
export function tableChoiceName(entry, machineModels) {
  if (!entry || typeof entry.model !== "string") return null;
  const parts = tableLabelParts(entry.model);
  if (parts) return parts.name;
  return followedRowOf(entry.model, entry.thinking, machineModels)?.name ?? null;
}

function rowLaunchText(row) {
  return row.accounts.length > 1 ? `account ${row.account} now (${row.model})` : row.model;
}

function unavailableText(machineModels, parts) {
  const table = machineModels?.table;
  switch (table?.status) {
    case "ok": return `no row ${parts.name} (${parts.harness}) in the model table of this machine`;
    case "none": return "no model table on this machine";
    case "invalid": return `the model table is not valid: ${table.error}`;
    case "unsupported": return "the helper of this machine has no model table";
    default: return "could not read the model table of this machine";
  }
}

/**
 * The tooltip of a saved choice with a table meaning, or null (the window keeps its present text).
 * - A table label: its row and the launch now, or why it is not available.
 * - An old fixed label (`fixed: true`) on a machine with a usable table: the row it follows and the launch
 *   now, or its exact model and why it follows no row (the label then keeps its exact model, as before). With a
 *   table that is not valid: it keeps its fixed model, and the fault.
 * `rowProblem: false` leaves out the account problem of the row: a newer dry-run lookup of the choice has its own.
 */
export function tableChoiceTooltip(entry, machineModels, { fixed = false, rowProblem = true } = {}) {
  if (!entry || typeof entry.model !== "string") return null;
  const level = typeof entry.thinking === "string" && entry.thinking !== "Any" ? entry.thinking : null;
  const saved = level ? `${entry.model} · ${level}` : entry.model;
  const parts = tableLabelParts(entry.model);
  if (parts) {
    if (!tableAnswered(machineModels)) return saved;
    const row = tableRowOf(entry.model, machineModels);
    if (!row) return `${saved}: not available: ${unavailableText(machineModels, parts)}`;
    const problem = rowProblem && row.problem ? ` ${row.problem}` : "";
    return `${row.name}${level ? ` · ${level}` : ""}: row of the model table (${row.harness}), ${rowLaunchText(row)}.${problem}`;
  }
  if (fixed && machineModels?.table?.status === "invalid") {
    return `${saved} keeps its fixed model: the model table is not valid: ${machineModels.table.error}.`;
  }
  const table = usableTable(machineModels);
  if (!fixed || !table) return null;
  const row = followedRowOf(entry.model, entry.thinking, machineModels);
  if (row) {
    const problem = rowProblem && row.problem ? ` ${row.problem}` : "";
    return `Saved as ${saved}. It follows the row ${row.name}: ${rowLaunchText(row)}.${problem}`;
  }
  const info = Object.prototype.hasOwnProperty.call(table.labels, entry.model) ? table.labels[entry.model] : null;
  const exact = info?.exact ?? entry.model;
  const cause = info?.cause
    ?? (info?.row && level ? `the row ${tableLabelParts(info.row)?.name ?? info.row} lists no level ${level}` : "the helper names no row for it");
  return `${saved} = ${exact}, a fixed model: ${cause}.`;
}

// ---------------------------------------------------------------------------
// The popover and the tiles: the rows by family, their line texts and tooltips, and the marks of a saved choice.
// Display only: each value comes from the helper's answer.
// ---------------------------------------------------------------------------

// The provider color of a family word; a family `<word>-<more>` takes the color of `<word>` (`codex-gateway`).
const FAMILY_PROVIDER = { claude: "claude", codex: "codex", google: "google", antigravity: "agy", agy: "agy", copilot: "copilot" };

/** The provider key of a family, for its color (`provider-color.js`): a known word, else `any`. */
export function familyProvider(family) {
  if (typeof family !== "string") return "any";
  if (Object.prototype.hasOwnProperty.call(FAMILY_PROVIDER, family)) return FAMILY_PROVIDER[family];
  const head = family.split("-")[0];
  return Object.prototype.hasOwnProperty.call(FAMILY_PROVIDER, head) ? FAMILY_PROVIDER[head] : "any";
}

/**
 * The rows of a usable table, one group per family: the families in the order of their first row, the rows of a
 * group in table order. `[]` with no usable table.
 */
export function tableGroups(machineModels) {
  const table = usableTable(machineModels);
  if (!table) return [];
  const groups = new Map();
  for (const row of table.rows) {
    if (!groups.has(row.family)) groups.set(row.family, { family: row.family, rows: [] });
    groups.get(row.family).rows.push(row);
  }
  return [...groups.values()];
}

/** Only the helper can enable account changes. Keep the first occurrence of each account. */
export function accountFamilies(machineModels) {
  const table = usableTable(machineModels);
  if (table?.set_active !== true) return [];
  const choices = [];
  for (const { family, rows } of tableGroups(machineModels)) {
    const accounts = [...new Set(rows.flatMap((row) => row.accounts))];
    const active = table.active[family];
    if (accounts.length > 1 && accounts.includes(active)) choices.push({ family, accounts, active });
  }
  return choices;
}

/** The muted text at the right of a row line: `harness · account`, or the harness alone for a row with one account. */
export function rowMeta(row) {
  return row.accounts.length > 1 ? `${row.harness} · ${row.account}` : row.harness;
}

/**
 * The tooltip of a row line: the exact model of the active account, the accounts of the row and how the owner
 * changes the account (a row with more than one), then the account problem of the helper.
 */
export function rowTooltip(row, table) {
  const change = table?.set_active === true
    ? "The owner changes the account in the Role models panel."
    : `The owner sets the account: model_table.py active ${row.family} <account>.`;
  const base = row.accounts.length > 1
    ? `${row.model}: account ${row.account} of ${row.accounts.join(", ")}. ${change}`
    : `${row.model}.`;
  return row.problem ? `${base} ${row.problem}` : base;
}

/** The read-only accounts line of a usable table, for example `Accounts: claude 2 · codex 2`, or null. */
export function accountsLine(machineModels) {
  const table = usableTable(machineModels);
  const entries = table ? Object.entries(table.active) : [];
  return entries.length ? `Accounts: ${entries.map(([family, account]) => `${family} ${account}`).join(" · ")}` : null;
}

/**
 * The status line of the model table of a machine (`machine` null: this computer), or null with a usable table.
 * `{ text, error, loading }`: `loading` while the first `--models` answer runs (the popover then shows no list);
 * `error` for a table that is not valid. An idle machine with no call running has no line.
 */
export function tableStatusLine(machineModels, machine = null) {
  const where = typeof machine === "string" && machine ? machine : "this computer";
  const table = machineModels?.table;
  switch (table?.status) {
    case "none": return { text: `No model table on ${where}`, error: false, loading: false };
    case "invalid": return { text: `Model table not valid: ${table.error}`, error: true, loading: false };
    case "unsupported": return { text: `The helper on ${where} has no model table`, error: false, loading: false };
    case "error": return { text: `Could not read the model table of ${where}`, error: false, loading: false };
    case "idle": return machineModels?.loading ? { text: "Loading the model table", error: false, loading: true } : null;
    default: return null;
  }
}

/** The row that a saved choice means on this machine: the row of a table label, or the row an old label follows. */
export function tableChoiceRow(entry, machineModels, { fixed = false } = {}) {
  if (!entry || typeof entry.model !== "string") return null;
  if (isTableLabel(entry.model)) return tableRowOf(entry.model, machineModels);
  return fixed ? followedRowOf(entry.model, entry.thinking, machineModels) : null;
}

/**
 * The marks of a saved choice on its tile: `account` (the active account of its row, for a row with more than one
 * account), `problem` (the account check of the helper on that row), and `fixed` (an old label that keeps its fixed
 * model: no row of a usable table, or a table that is not valid). With no table file or an old helper, no mark.
 */
export function tableChoiceMarks(entry, machineModels, { fixed = false } = {}) {
  const row = tableChoiceRow(entry, machineModels, { fixed });
  if (row) return { account: row.accounts.length > 1 ? row.account : null, problem: row.problem, fixed: false };
  const status = machineModels?.table?.status;
  return { account: null, problem: null, fixed: fixed && (status === "ok" || status === "invalid") };
}

// ---------------------------------------------------------------------------
// The table fields of the dry run (helper of tenant-pi from 2e3eb193): `start_refusal` and `table_roles`.
// ---------------------------------------------------------------------------

/** The role keys of a `--set` payload, as the helper reads them. */
const PAYLOAD_ROLE_KEYS = new Set(["coordinator", "researcher", "worker", "reviewer", "reviewer2", "reviewer3", "reviewer4"]);

/**
 * The `start_refusal` of a dry-run answer: `{ known: true, text }` when the field is `null` (no refusal) or a
 * string with a visible line (the refusal, one bounded line), else `{ known: false, text: null }` (no field, or
 * a field of another shape: the window then ignores it). The helper output is untrusted input.
 */
export function startRefusalOf(answer) {
  if (!isPlainObject(answer) || !Object.prototype.hasOwnProperty.call(answer, "start_refusal")) return { known: false, text: null };
  const raw = answer.start_refusal;
  if (raw === null) return { known: true, text: null };
  const text = oneLine(raw);
  return text ? { known: true, text } : { known: false, text: null };
}

/**
 * The `table_roles` of a dry-run answer: the table lookup of each role of the payload whose saved label is a
 * table label or an old label that follows a row, as `{ <role key>: { label, saved, name, harness, account,
 * model, thinking, problem } }`. This is a lookup, not the whole launch: a `thinking` of `null` takes the level
 * of models.json or of the harness. Null with no field or a field that is no object. Only the role keys of a
 * payload are read. An entry is dropped on its own when its key is no role of `payloadRoles`, its `saved` is not
 * the saved label of that role, its `label` does not name its `harness` and `name`, or a field has another shape.
 * A saved table label must be the `label`; a saved old label must be a key of `fixedLabels` (each old label of
 * the window, mapped to the harness that the helper starts for it) with the harness of the entry. Any other saved
 * label (a Copilot key) follows no row. When the payload names a level for the role, the `thinking` of the entry
 * must be that level; with no level there, the entry keeps the level of the helper (an agy label takes its default).
 * The entry need not name the row of `table.labels`: another level can follow another row. The helper output is
 * untrusted input.
 */
export function tableRolesOf(answer, payloadRoles, fixedLabels = {}) {
  if (!isPlainObject(answer) || !isPlainObject(answer.table_roles)) return null;
  const raw = answer.table_roles;
  const out = {};
  for (const key of PAYLOAD_ROLE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key) || !isPlainObject(payloadRoles?.[key])) continue;
    const entry = raw[key];
    if (!isPlainObject(entry)) continue;
    const { label, saved, name, harness, account, model, thinking, problem } = entry;
    if (typeof harness !== "string" || !HARNESS_RE.test(harness)) continue;
    if (typeof name !== "string" || !NAME_RE.test(name)) continue;
    if (label !== tableLabel(harness, name)) continue;
    if (typeof saved !== "string" || saved !== payloadRoles[key].model) continue;
    if (isTableLabel(saved)) {
      if (saved !== label) continue;
    } else if (!isPlainObject(fixedLabels) || !Object.prototype.hasOwnProperty.call(fixedLabels, saved) || fixedLabels[saved] !== harness) {
      continue;
    }
    if (typeof account !== "string" || !TOKEN_RE.test(account)) continue;
    const exact = exactText(model);
    if (!exact) continue;
    if (thinking !== null && !(typeof thinking === "string" && TABLE_LEVEL_SET.has(thinking))) continue;
    // A role with a level in the payload looks up that level; a role with none takes the level of the helper.
    const wanted = payloadRoles[key].thinking;
    if (typeof wanted === "string" && wanted !== "Any" && thinking !== wanted) continue;
    if (problem !== null && problem !== undefined && typeof problem !== "string") continue;
    out[key] = { label, saved, name, harness, account, model: exact, thinking, problem: oneLine(problem) || null };
  }
  return out;
}

/**
 * The tooltip line of the dry-run lookup of one role, or null. It names what the helper looks up now and does
 * not promise the launch: models.json or the harness can still set a level, and a real Start can still fail.
 * The account problem of the lookup follows; with a lookup, the row problem of the `--models` answer is older.
 */
export function tableLookupLine(lookup) {
  if (!lookup) return null;
  const level = lookup.thinking ? `level ${lookup.thinking}` : "no level here (models.json or the harness can set one)";
  const problem = lookup.problem ? ` ${lookup.problem}` : "";
  return `Dry run lookup now: ${lookup.model}, account ${lookup.account}, ${level}.${problem}`;
}
