// Pure helper for count marks on right-rail buttons of the tab bar.

/** Right-rail mods that show a count mark: shared key `{ count, at }` and folded header height in px. */
export const RAIL_MARKS = {
  walkr: { key: "walkr.waiting", head: 42 },
  artifacts: { key: "artifacts.new", head: 42 },
  "todo-panel": { key: "todo-panel.overdue", head: 42, label: "overdue" },
};

/** A published count older than 3 minutes is treated as stale. */
export const RAIL_MARK_MAX_AGE_MS = 3 * 60_000;

/** True when `block` is folded to the height of its header. */
export function isFolded(block, head) {
  return Boolean(block) && block.size?.px === head;
}

/**
 * Returns the short text for a rail button mark (`"1"`..`"9"`, `"9+"`), or `null` when
 * the block is open, the shared value is malformed, older than `startedAt`, or stale,
 * or the count is 0.
 */
export function railMark(value, now, open, startedAt = -Infinity) {
  if (open || !Number.isFinite(now)) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { count, at } = value;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1) return null;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  if (Number.isNaN(startedAt) || at < startedAt) return null;
  if (now - at > RAIL_MARK_MAX_AGE_MS || at - now > 60_000) return null;
  return count > 9 ? "9+" : String(count);
}
