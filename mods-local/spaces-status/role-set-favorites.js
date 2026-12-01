// Pure favorites storage, validation, matching, and text formatting for the Role models panel.
// No "herdr" or "gpui-kit" imports so Node unit tests can import it directly.

import {
  ROLES,
  THINKING,
  COPILOT_PREFIX,
  MAX_COPILOT_ID_LENGTH,
  isValidCopilotModel,
  isModelUnavailable,
  providerOf,
  sanitizeRoles,
  writeSpaceRoles,
} from "../_lib/role-set-runner.js";

/** Shared-state key holding the cross-space list of saved role-set favorites. */
export const FAVORITES_KEY = "role-set.favorites";

/** Maximum number of saved favorites kept in shared storage and shown in the dropdown. */
export const MAX_FAVORITES = 20;

// Upper bound on raw stored items scanned per read so an oversized damaged array cannot stall renders.
const MAX_RAW_ITEMS_SCAN = 256;
const MAX_MODEL_LEN = COPILOT_PREFIX.length + MAX_COPILOT_ID_LENGTH;
const ROLE_MAP = new Map(ROLES.map((r) => [r.id, r]));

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
 * Canonical string key for a sanitized role set across the four roles in fixed order.
 * Returns "" when every role is on Any.
 */
export function roleSetKey(roles) {
  const clean = sanitizeRoles(roles);
  const parts = [];
  for (const role of ROLES) {
    const entry = clean[role.id];
    if (!entry) continue;
    parts.push(`${role.id}=${entry.model}${entry.thinking ? `:${entry.thinking}` : ""}`);
  }
  return parts.join(";");
}

/**
 * Validates one untrusted favorite entry (`{ roles: { ... } }`) strictly against the same
 * per-role model and thinking rules as a space's saved set. Any damaged field, unknown role,
 * unknown key, invalid model/thinking pair, or all-Any set returns null so damaged entries
 * are ignored whole rather than partially salvaged.
 */
export function validateFavoriteEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const topKeys = boundedOwnKeys(raw, 1);
  if (!topKeys || topKeys.length !== 1 || topKeys[0] !== "roles") return null;

  const source = raw.roles;
  if (!source || typeof source !== "object" || Array.isArray(source)) return null;
  const roleKeys = boundedOwnKeys(source, ROLES.length);
  if (!roleKeys) return null;

  const clean = {};
  for (const roleId of roleKeys) {
    const role = ROLE_MAP.get(roleId);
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
      if (entry.thinking !== undefined && entry.thinking !== "Any") return null;
      continue;
    }

    const isFixed = role.models.includes(model);
    const isCopilot = !isFixed && isValidCopilotModel(model);
    if (!isFixed && !isCopilot) return null;

    const item = { model };
    if (entry.thinking !== undefined) {
      if (typeof entry.thinking !== "string") return null;
      if (entry.thinking !== "Any") {
        const provider = providerOf(model);
        const levels = THINKING[provider] ?? ["Any"];
        if (!levels.includes(entry.thinking)) return null;
        item.thinking = entry.thinking;
      }
    }
    clean[roleId] = item;
  }

  const key = roleSetKey(clean);
  if (!key) return null;

  const ordered = {};
  for (const role of ROLES) {
    if (clean[role.id]) ordered[role.id] = clean[role.id];
  }
  return { roles: ordered, key };
}

/**
 * Validates and deduplicates the untrusted `role-set.favorites` shared value.
 * Damaged entries are skipped whole, duplicates keep their first occurrence, and the list
 * is capped at `MAX_FAVORITES`.
 */
export function sanitizeFavorites(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  if (raw.version !== 1 || !Array.isArray(raw.favorites)) return [];

  const list = raw.favorites;
  const out = [];
  const seen = new Set();
  const limit = Math.min(list.length, MAX_RAW_ITEMS_SCAN);
  for (let i = 0; i < limit && out.length < MAX_FAVORITES; i += 1) {
    const entry = validateFavoriteEntry(list[i]);
    if (!entry || seen.has(entry.key)) continue;
    seen.add(entry.key);
    out.push(entry);
  }
  return out;
}

export function readFavorites(sharedFn) {
  if (typeof sharedFn !== "function") return [];
  return sanitizeFavorites(sharedFn(FAVORITES_KEY));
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

export function writeFavorites(setSharedFn, entries) {
  if (typeof setSharedFn !== "function") return;
  setSharedFn(FAVORITES_KEY, favoritesStorageValue(entries));
}

export function findMatchingFavorite(favorites, roles) {
  const key = roleSetKey(roles);
  if (!key || !Array.isArray(favorites)) return null;
  return favorites.find((fav) => fav && fav.key === key) ?? null;
}

/**
 * Saves `roles` as a favorite (newest first) if not yet saved, or removes it if already saved.
 * An all-Any set is a quiet no-op; exceeding `MAX_FAVORITES` refuses without evicting existing entries.
 */
export function toggleFavorite(sharedFn, setSharedFn, roles) {
  const current = readFavorites(sharedFn);
  const candidate = validateFavoriteEntry({ roles: sanitizeRoles(roles) });
  if (!candidate) {
    return { action: "noop", reason: "empty", entry: null, favorites: current };
  }
  const existingIndex = current.findIndex((fav) => fav.key === candidate.key);
  if (existingIndex !== -1) {
    const next = current.filter((fav) => fav.key !== candidate.key);
    writeFavorites(setSharedFn, next);
    return { action: "removed", reason: null, entry: candidate, favorites: next };
  }
  if (current.length >= MAX_FAVORITES) {
    return { action: "full", reason: "limit", entry: candidate, favorites: current };
  }
  const next = [candidate, ...current];
  writeFavorites(setSharedFn, next);
  return { action: "added", reason: null, entry: candidate, favorites: next };
}

export function removeFavoriteByKey(sharedFn, setSharedFn, targetKey) {
  const current = readFavorites(sharedFn);
  if (typeof targetKey !== "string" || !targetKey) {
    return { removed: false, favorites: current };
  }
  const next = current.filter((fav) => fav.key !== targetKey);
  if (next.length === current.length) {
    return { removed: false, favorites: current };
  }
  writeFavorites(setSharedFn, next);
  return { removed: true, favorites: next };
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
  const slash = model.indexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
}

/** One-line short summary of all four roles (for example `C fable medium | R sonnet medium | W neon xhigh | Rv neon low`). */
export function formatFavoriteSummary(roles) {
  const clean = sanitizeRoles(roles);
  return ROLES.map((role) => {
    const tag = ROLE_SHORT_LABELS[role.id] ?? role.id;
    const entry = clean[role.id];
    if (!entry?.model) return `${tag} Any`;
    const model = shortModelLabel(entry.model);
    return entry.thinking ? `${tag} ${model} ${entry.thinking}` : `${tag} ${model}`;
  }).join(" | ");
}

/** Lists any saved `copilot/<id>` models in `roles` that `machineModels` reports as unavailable. */
export function favoriteUnavailableModels(roles, machineModels = null) {
  const clean = sanitizeRoles(roles);
  const out = [];
  for (const role of ROLES) {
    const model = clean[role.id]?.model;
    if (model && isModelUnavailable(model, machineModels)) out.push(model);
  }
  return out;
}

/** Full readable single-line tooltip naming each role's full model, thinking level, and availability. */
export function formatFavoriteTooltip(roles, machineModels = null) {
  const clean = sanitizeRoles(roles);
  return ROLES.map((role) => {
    const tag = ROLE_SHORT_LABELS[role.id] ?? role.id;
    const entry = clean[role.id];
    if (!entry?.model) return `${tag}: Any`;
    const unavailable = isModelUnavailable(entry.model, machineModels);
    const val = entry.thinking ? `${entry.model} · ${entry.thinking}` : entry.model;
    return unavailable ? `${tag}: ${val} (not available)` : `${tag}: ${val}`;
  }).join(" | ");
}
