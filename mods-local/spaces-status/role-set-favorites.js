// Pure favorites storage, validation, matching, and text formatting for the Role models panel.
// No "herdr" or "gpui-kit" imports so Node unit tests can import it directly.

import {
  ROLES,
  ROLE_KEYS,
  REVIEWER_SLOTS,
  COPILOT_PREFIX,
  MAX_COPILOT_ID_LENGTH,
  isValidCopilotModel,
  isModelUnavailable,
  roleForKey,
  sanitizeRoles,
  thinkingLevelsFor,
  writeSpaceRoles,
} from "../_lib/role-set-runner.js";
import { MAX_TABLE_LABEL_LEN, isTableLabel, tableLabelParts } from "../_lib/role-set-table.js";

/** Shared-state key holding the cross-space list of saved role-set favorites (old labels and Copilot only). */
export const FAVORITES_KEY = "role-set.favorites";

/**
 * Shared-state key of the favorites that hold a table label (`table/<harness>/<name>`). A window of an
 * earlier version reads only `FAVORITES_KEY`, skips an entry it cannot read, and writes the key back on a
 * star click: a table favorite in that key would be lost. So a table favorite lives here, and a window of
 * this version reads both keys and writes only the key that holds the entry.
 */
export const FAVORITES_TABLE_KEY = "role-set.favorites.table";

/** Maximum number of saved favorites kept in shared storage and shown in the dropdown (both keys together). */
export const MAX_FAVORITES = 20;

// Upper bound on raw stored items scanned per read so an oversized damaged array cannot stall renders.
const MAX_RAW_ITEMS_SCAN = 256;
const MAX_MODEL_LEN = Math.max(COPILOT_PREFIX.length + MAX_COPILOT_ID_LENGTH, MAX_TABLE_LABEL_LEN);

const ROLE_SHORT_LABELS = {
  coordinator: "C",
  researcher: "R",
  worker: "W",
  reviewer: "Rv",
};

function boundedOwnKeys(obj, limit) {
  const keys = [];
  for (const key in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    keys.push(key);
    if (keys.length > limit) return null;
  }
  return keys;
}

/**
 * Canonical string key for a sanitized role set across the four roles and the reviewer slots in
 * fixed order. Returns "" when every role is on Any. A set with only `reviewer` keeps the key that
 * it had before the slots.
 */
export function roleSetKey(roles) {
  const clean = sanitizeRoles(roles);
  const parts = [];
  for (const key of ROLE_KEYS) {
    const entry = clean[key];
    if (!entry) continue;
    parts.push(`${key}=${entry.model}${entry.thinking ? `:${entry.thinking}` : ""}`);
  }
  return parts.join(";");
}

/**
 * Validates one untrusted favorite entry (`{ roles: { ... } }`) strictly against the same
 * per-role model and thinking rules as a space's saved set. Any damaged field, unknown role,
 * unknown key, invalid model/thinking pair, or all-Any set returns null so damaged entries
 * are ignored whole rather than partially salvaged. Reviewer slots with a gap or a repeated
 * model are damaged too.
 *
 * When `options.legacyAstraMinimal` is true (used only by `sanitizeFavorites` on storage reads),
 * a valid `codex/astra` role saved with `minimal` is treated as Any after checking the role
 * name, entry keys, and model.
 *
 * A table label (`table/<harness>/<name>`) is valid for each role, with a known level word, unless
 * `options.table` is false: the rule of the old key, the same as in a window of an earlier version.
 */
export function validateFavoriteEntry(raw, options = null) {
  const legacyAstraMinimal = Boolean(options?.legacyAstraMinimal);
  const allowTable = options?.table !== false;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const topKeys = boundedOwnKeys(raw, 1);
  if (!topKeys || topKeys.length !== 1 || topKeys[0] !== "roles") return null;

  const source = raw.roles;
  if (!source || typeof source !== "object" || Array.isArray(source)) return null;
  const roleKeys = boundedOwnKeys(source, ROLE_KEYS.length);
  if (!roleKeys) return null;

  const clean = {};
  for (const roleId of roleKeys) {
    const role = roleForKey(roleId);
    if (!role) return null;

    const entry = source[roleId];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const entryKeys = boundedOwnKeys(entry, 2);
    if (!entryKeys || entryKeys.length === 0) return null;
    for (const k of entryKeys) {
      if (k !== "model" && k !== "thinking") return null;
    }

    const model = entry.model;
    if (typeof model !== "string" || model.length === 0 || model.length > MAX_MODEL_LEN) return null;
    if (model === "Any") {
      const thinking = entry.thinking;
      if (thinking !== undefined && thinking !== "Any") return null;
      continue;
    }

    const isFixed = role.models.includes(model);
    const isCopilot = !isFixed && isValidCopilotModel(model);
    const isTable = !isFixed && !isCopilot && allowTable && isTableLabel(model);
    if (!isFixed && !isCopilot && !isTable) return null;

    const item = { model };
    const thinking = entry.thinking;
    if (thinking !== undefined) {
      if (typeof thinking !== "string") return null;
      if (thinking !== "Any") {
        const levels = thinkingLevelsFor(model);
        if (!levels.includes(thinking)) {
          if (!(legacyAstraMinimal && model === "codex/astra" && thinking === "minimal")) return null;
        } else {
          item.thinking = thinking;
        }
      }
    }
    clean[roleId] = item;
  }

  const key = roleSetKey(clean);
  if (!key) return null;

  const ordered = {};
  for (const roleKey of ROLE_KEYS) {
    if (clean[roleKey]) ordered[roleKey] = clean[roleKey];
  }
  // sanitizeRoles packs the slots and drops a repeated model: any change means a damaged entry.
  if (JSON.stringify(sanitizeRoles(ordered)) !== JSON.stringify(ordered)) return null;
  return { roles: ordered, key };
}

/** True when a role set holds a table label: its favorite belongs in `FAVORITES_TABLE_KEY`. */
export function hasTableLabel(roles) {
  if (!roles || typeof roles !== "object") return false;
  return ROLE_KEYS.some((key) => isTableLabel(roles[key]?.model));
}

/**
 * Validates and deduplicates the untrusted `role-set.favorites` shared value.
 * Legacy `codex/astra` + `minimal` entries are treated as Any inside strict validation.
 * Damaged entries are skipped whole, duplicates keep their first occurrence, and the list
 * is capped at `MAX_FAVORITES`. With `{ table: true }` it reads `role-set.favorites.table`:
 * the same shape, and table labels are valid.
 */
export function sanitizeFavorites(raw, options = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  if (raw.version !== 1 || !Array.isArray(raw.favorites)) return [];
  const table = options?.table === true;

  const list = raw.favorites;
  const out = [];
  const seen = new Set();
  const limit = Math.min(list.length, MAX_RAW_ITEMS_SCAN);
  for (let i = 0; i < limit && out.length < MAX_FAVORITES; i += 1) {
    const entry = validateFavoriteEntry(list[i], table ? { table: true } : { legacyAstraMinimal: true, table: false });
    if (!entry || seen.has(entry.key)) continue;
    seen.add(entry.key);
    out.push(entry);
  }
  return out;
}

function readKeyLists(sharedFn) {
  if (typeof sharedFn !== "function") return { table: [], old: [] };
  return {
    table: sanitizeFavorites(sharedFn(FAVORITES_TABLE_KEY), { table: true }),
    old: sanitizeFavorites(sharedFn(FAVORITES_KEY)),
  };
}

/**
 * The favorites of both keys: the table key first, then the old key; a repeated set once; at most
 * `MAX_FAVORITES`. Each key keeps its own order, so a newer favorite of the old key comes after the older
 * table favorites. A read never writes.
 */
export function readFavorites(sharedFn) {
  const { table, old } = readKeyLists(sharedFn);
  return mergeLists(table, old);
}

function mergeLists(table, old) {
  const out = [];
  const seen = new Set();
  for (const entry of [...table, ...old]) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    out.push(entry);
    if (out.length >= MAX_FAVORITES) break;
  }
  return out;
}

function extractFavoriteCandidate(rawEntry) {
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return null;
  const keys = boundedOwnKeys(rawEntry, 2);
  if (!keys || keys.length === 0) return null;
  if (!Object.prototype.hasOwnProperty.call(rawEntry, "roles")) return null;
  for (const k of keys) {
    if (k !== "roles" && k !== "key") return null;
  }
  const valid = validateFavoriteEntry({ roles: rawEntry.roles });
  if (!valid) return null;
  if (Object.prototype.hasOwnProperty.call(rawEntry, "key") && rawEntry.key !== valid.key) return null;
  return valid;
}

export function favoritesStorageValue(entries) {
  const clean = [];
  const seen = new Set();
  for (const item of Array.isArray(entries) ? entries : []) {
    const valid = extractFavoriteCandidate(item);
    if (!valid || seen.has(valid.key)) continue;
    seen.add(valid.key);
    clean.push({ roles: valid.roles });
    if (clean.length >= MAX_FAVORITES) break;
  }
  return { version: 1, favorites: clean };
}

export function writeFavorites(setSharedFn, entries, key = FAVORITES_KEY) {
  if (typeof setSharedFn !== "function") return;
  setSharedFn(key, favoritesStorageValue(entries));
}

// Removes `targetKey` from each key that holds it and writes only those keys. Returns the merged list
// after the remove, or null when no key held it.
function removeFromKeys(sharedFn, setSharedFn, targetKey) {
  const lists = readKeyLists(sharedFn);
  let removed = false;
  for (const [name, storageKey] of [["table", FAVORITES_TABLE_KEY], ["old", FAVORITES_KEY]]) {
    const next = lists[name].filter((fav) => fav.key !== targetKey);
    if (next.length === lists[name].length) continue;
    writeFavorites(setSharedFn, next, storageKey);
    lists[name] = next;
    removed = true;
  }
  return removed ? mergeLists(lists.table, lists.old) : null;
}

export function findMatchingFavorite(favorites, roles) {
  const key = roleSetKey(roles);
  if (!key || !Array.isArray(favorites)) return null;
  return favorites.find((fav) => fav && fav.key === key) ?? null;
}

/**
 * Saves `roles` as a favorite (first in the list of its key) if not yet saved, or removes it if already saved.
 * An all-Any set is a quiet no-op; exceeding `MAX_FAVORITES` (both keys together) refuses without
 * evicting existing entries. A set with a table label goes to `FAVORITES_TABLE_KEY`, any other set
 * to `FAVORITES_KEY`; a remove writes each key that held it. The other key is not written.
 */
export function toggleFavorite(sharedFn, setSharedFn, roles) {
  const current = readFavorites(sharedFn);
  const candidate = validateFavoriteEntry({ roles: sanitizeRoles(roles) });
  if (!candidate) {
    return { action: "noop", reason: "empty", entry: null, favorites: current };
  }
  const existingIndex = current.findIndex((fav) => fav.key === candidate.key);
  if (existingIndex !== -1) {
    const next = removeFromKeys(sharedFn, setSharedFn, candidate.key) ?? current;
    return { action: "removed", reason: null, entry: candidate, favorites: next };
  }
  if (current.length >= MAX_FAVORITES) {
    return { action: "full", reason: "limit", entry: candidate, favorites: current };
  }
  const lists = readKeyLists(sharedFn);
  if (hasTableLabel(candidate.roles)) {
    lists.table = [candidate, ...lists.table];
    writeFavorites(setSharedFn, lists.table, FAVORITES_TABLE_KEY);
  } else {
    lists.old = [candidate, ...lists.old];
    writeFavorites(setSharedFn, lists.old, FAVORITES_KEY);
  }
  return { action: "added", reason: null, entry: candidate, favorites: mergeLists(lists.table, lists.old) };
}

export function removeFavoriteByKey(sharedFn, setSharedFn, targetKey) {
  const current = readFavorites(sharedFn);
  if (typeof targetKey !== "string" || !targetKey) {
    return { removed: false, favorites: current };
  }
  const next = removeFromKeys(sharedFn, setSharedFn, targetKey);
  return next ? { removed: true, favorites: next } : { removed: false, favorites: current };
}

/**
 * Applies a favorite entry to one space through the same `writeSpaceRoles` path used by role popovers.
 * Re-validates the entry first so no damaged entry can ever be written as a space's set.
 * Returns true if written, false otherwise.
 */
export function applyFavoriteToSpace(setSharedFn, spaceId, rawEntry, machineModels = null) {
  if (typeof setSharedFn !== "function" || typeof spaceId !== "string" || !spaceId) return false;
  const valid = extractFavoriteCandidate(rawEntry);
  if (!valid) return false;
  writeSpaceRoles(setSharedFn, spaceId, valid.roles, machineModels);
  return true;
}

/** Short model token for a compact single-line favorite label. */
export function shortModelLabel(model) {
  if (typeof model !== "string" || !model || model === "Any") return "Any";
  if (model.startsWith(COPILOT_PREFIX)) return model;
  // A table label shows its row name, as on the tile; the tooltip keeps the full label.
  const table = tableLabelParts(model);
  if (table) return table.name;
  // agy/* and google/neon share short names with other providers (claude/*, agy/neon) and start different harnesses: keep the provider.
  if (model.startsWith("agy/") || model === "google/neon") return model;
  const slash = model.indexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
}

function shortEntry(entry) {
  const model = shortModelLabel(entry.model);
  return entry.thinking ? `${model} ${entry.thinking}` : model;
}

/**
 * One-line short summary of all four roles (for example `C fable medium | R sonnet medium | W agy/neon xhigh | Rv google/neon low`).
 * The reviewer slots follow slot 1 with " + " (for example `Rv agy/neon low + sonnet + opus high`).
 */
export function formatFavoriteSummary(roles) {
  const clean = sanitizeRoles(roles);
  return ROLES.map((role) => {
    const tag = ROLE_SHORT_LABELS[role.id] ?? role.id;
    const keys = role.id === "reviewer" ? REVIEWER_SLOTS : [role.id];
    const entries = keys.map((key) => clean[key]).filter(Boolean);
    if (!entries.length) return `${tag} Any`;
    return `${tag} ${entries.map(shortEntry).join(" + ")}`;
  }).join(" | ");
}

/** Lists the saved `copilot/<id>` models and table labels in `roles` that `machineModels` reports as unavailable. */
export function favoriteUnavailableModels(roles, machineModels = null) {
  const clean = sanitizeRoles(roles);
  const out = [];
  for (const key of ROLE_KEYS) {
    const model = clean[key]?.model;
    if (model && isModelUnavailable(model, machineModels)) out.push(model);
  }
  return out;
}

/**
 * Full readable single-line tooltip naming each role's full model, thinking level, and availability.
 * Reviewer slots 2 to 4 follow as `Rv2`, `Rv3`, `Rv4`.
 */
export function formatFavoriteTooltip(roles, machineModels = null) {
  const clean = sanitizeRoles(roles);
  const parts = [];
  for (const role of ROLES) {
    const tag = ROLE_SHORT_LABELS[role.id] ?? role.id;
    const keys = role.id === "reviewer" ? REVIEWER_SLOTS : [role.id];
    keys.forEach((key, i) => {
      const entry = clean[key];
      const slotTag = i === 0 ? tag : `${tag}${i + 1}`;
      if (!entry?.model) {
        if (i === 0) parts.push(`${slotTag}: Any`);
        return;
      }
      const unavailable = isModelUnavailable(entry.model, machineModels);
      const val = entry.thinking ? `${entry.model} · ${entry.thinking}` : entry.model;
      parts.push(unavailable ? `${slotTag}: ${val} (not available)` : `${slotTag}: ${val}`);
    });
  }
  return parts.join(" | ");
}
