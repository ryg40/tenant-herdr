// node --test mods-local/spaces-status/test/role-set-favorites-table.test.js
// Favorites with a table label live in their own key, `role-set.favorites.table`. The old key
// `role-set.favorites` keeps its v1 rules, so a window of an earlier version reads it as before.
import test from "node:test";
import assert from "node:assert/strict";
import { sanitizeRoles } from "../../_lib/role-set-runner.js";
import {
  FAVORITES_KEY,
  FAVORITES_TABLE_KEY,
  MAX_FAVORITES,
  sanitizeFavorites,
  readFavorites,
  toggleFavorite,
  removeFavoriteByKey,
  applyFavoriteToSpace,
  validateFavoriteEntry,
  hasTableLabel,
  shortModelLabel,
  favoriteUnavailableModels,
} from "../role-set-favorites.js";
import { machineModelsWith } from "./table-fixtures.js";

// A store as the app keeps it: each value is JSON text, so a byte compare shows each write.
function store(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  const writes = [];
  return {
    data,
    writes,
    shared: (k) => (data.has(k) ? JSON.parse(data.get(k)) : undefined),
    setShared: (k, v) => {
      writes.push(k);
      data.set(k, JSON.stringify(v));
    },
  };
}

const OLD_A = { roles: { coordinator: { model: "claude/opus", thinking: "high" } } };
const OLD_B = { roles: { worker: { model: "codex/astra" }, reviewer: { model: "agy/neon", thinking: "low" } } };
const TABLE_A = { coordinator: { model: "table/claude/opus5.5", thinking: "xhigh" }, worker: { model: "codex/sol" } };
const TABLE_B = { reviewer: { model: "table/pi/astra" }, reviewer2: { model: "table/agy/neon", thinking: "high" } };

// The v1 reader of an earlier window: the old key only, table labels are not valid.
function olderWindowRead(shared) {
  return sanitizeFavorites(shared(FAVORITES_KEY));
}

test("a read of both keys writes nothing, and the old key stays byte-equal", () => {
  const s = store({
    [FAVORITES_KEY]: { version: 1, favorites: [OLD_A, OLD_B] },
    [FAVORITES_TABLE_KEY]: { version: 1, favorites: [{ roles: TABLE_A }] },
  });
  const oldBefore = s.data.get(FAVORITES_KEY);
  const tableBefore = s.data.get(FAVORITES_TABLE_KEY);
  const list = readFavorites(s.shared);
  assert.deepEqual(list.map((f) => f.roles), [TABLE_A, OLD_A.roles, OLD_B.roles]);
  assert.deepEqual(s.writes, []);
  assert.equal(s.data.get(FAVORITES_KEY), oldBefore);
  assert.equal(s.data.get(FAVORITES_TABLE_KEY), tableBefore);
});

test("a table favorite goes to its own key; the old key stays byte-equal and an older window sees no change", () => {
  const s = store({ [FAVORITES_KEY]: { version: 1, favorites: [OLD_A, OLD_B] } });
  const oldBefore = s.data.get(FAVORITES_KEY);
  const olderBefore = olderWindowRead(s.shared);
  const out = toggleFavorite(s.shared, s.setShared, TABLE_A);
  assert.equal(out.action, "added");
  assert.deepEqual(s.writes, [FAVORITES_TABLE_KEY]);
  assert.equal(s.data.get(FAVORITES_KEY), oldBefore);
  assert.deepEqual(JSON.parse(s.data.get(FAVORITES_TABLE_KEY)), { version: 1, favorites: [{ roles: TABLE_A }] });
  assert.deepEqual(out.favorites.map((f) => f.roles), [TABLE_A, OLD_A.roles, OLD_B.roles]);
  assert.deepEqual(olderWindowRead(s.shared), olderBefore);
  // A second click removes it from the table key only.
  const again = toggleFavorite(s.shared, s.setShared, TABLE_A);
  assert.equal(again.action, "removed");
  assert.deepEqual(s.writes, [FAVORITES_TABLE_KEY, FAVORITES_TABLE_KEY]);
  assert.equal(s.data.get(FAVORITES_KEY), oldBefore);
  assert.deepEqual(again.favorites.map((f) => f.roles), [OLD_A.roles, OLD_B.roles]);
});

test("a favorite with no table label still goes to the old key; the table key is not written", () => {
  const s = store({ [FAVORITES_TABLE_KEY]: { version: 1, favorites: [{ roles: TABLE_B }] } });
  const tableBefore = s.data.get(FAVORITES_TABLE_KEY);
  const out = toggleFavorite(s.shared, s.setShared, OLD_B.roles);
  assert.equal(out.action, "added");
  assert.deepEqual(s.writes, [FAVORITES_KEY]);
  assert.equal(s.data.get(FAVORITES_TABLE_KEY), tableBefore);
  assert.deepEqual(JSON.parse(s.data.get(FAVORITES_KEY)), { version: 1, favorites: [OLD_B] });
  assert.deepEqual(olderWindowRead(s.shared).map((f) => f.roles), [OLD_B.roles]);
});

test("the limit counts both keys; a full list adds nothing and writes nothing", () => {
  const old = Array.from({ length: 12 }, (_v, i) => ({ roles: { worker: { model: `copilot/m-${i}` } } }));
  const table = Array.from({ length: 8 }, (_v, i) => ({ roles: { worker: { model: `table/pi/row-${i}` } } }));
  const s = store({ [FAVORITES_KEY]: { version: 1, favorites: old }, [FAVORITES_TABLE_KEY]: { version: 1, favorites: table } });
  assert.equal(readFavorites(s.shared).length, MAX_FAVORITES);
  for (const roles of [TABLE_A, OLD_A.roles]) {
    const out = toggleFavorite(s.shared, s.setShared, roles);
    assert.equal(out.action, "full");
  }
  assert.deepEqual(s.writes, []);
  // A remove of a table favorite frees one place, and the old key stays byte-equal.
  const oldBefore = s.data.get(FAVORITES_KEY);
  const removed = removeFavoriteByKey(s.shared, s.setShared, readFavorites(s.shared)[0].key);
  assert.equal(removed.removed, true);
  assert.equal(removed.favorites.length, MAX_FAVORITES - 1);
  assert.deepEqual(s.writes, [FAVORITES_TABLE_KEY]);
  assert.equal(s.data.get(FAVORITES_KEY), oldBefore);
  // More than the limit over both keys (an older window adds to the old key): the read shows the first 20.
  const over = store({
    [FAVORITES_KEY]: { version: 1, favorites: [...old, ...Array.from({ length: 5 }, (_v, i) => ({ roles: { worker: { model: `copilot/x-${i}` } } }))] },
    [FAVORITES_TABLE_KEY]: { version: 1, favorites: table },
  });
  assert.equal(readFavorites(over.shared).length, MAX_FAVORITES);
});

test("damaged entries and damaged keys are skipped, a repeated set shows once, and nothing is rewritten on a read", () => {
  const s = store({
    [FAVORITES_KEY]: { version: 1, favorites: [OLD_A, { roles: TABLE_A }, { roles: TABLE_B }] },
    [FAVORITES_TABLE_KEY]: {
      version: 1,
      favorites: [
        { roles: TABLE_B },
        { roles: { worker: { model: "table/pi/bad label" } } },
        { roles: { worker: { model: "table/pi/astra", thinking: "off" } } },
        { roles: { worker: { model: `table/pi/${"x".repeat(65)}` } } },
        { roles: { worker: { model: "table/pi/astra" } }, extra: 1 },
        { roles: TABLE_B },
        OLD_A,
        "text",
      ],
    },
  });
  // The old key keeps its v1 rule: a table label there is damaged, as in an older window.
  assert.deepEqual(olderWindowRead(s.shared).map((f) => f.roles), [OLD_A.roles]);
  // The table key also reads a set with no table label; OLD_A shows once.
  assert.deepEqual(readFavorites(s.shared).map((f) => f.roles), [TABLE_B, OLD_A.roles]);
  assert.deepEqual(s.writes, []);
  for (const raw of [null, "x", [], { version: 2, favorites: [] }, { version: 1, favorites: "x" }]) {
    const d = store({ [FAVORITES_KEY]: { version: 1, favorites: [OLD_A] } });
    d.data.set(FAVORITES_TABLE_KEY, JSON.stringify(raw));
    assert.deepEqual(readFavorites(d.shared).map((f) => f.roles), [OLD_A.roles], JSON.stringify(raw));
  }
});

test("a click on a favorite that both keys hold removes it from both", () => {
  const s = store({
    [FAVORITES_KEY]: { version: 1, favorites: [OLD_A, OLD_B] },
    [FAVORITES_TABLE_KEY]: { version: 1, favorites: [OLD_A, { roles: TABLE_A }] },
  });
  const out = toggleFavorite(s.shared, s.setShared, OLD_A.roles);
  assert.equal(out.action, "removed");
  assert.deepEqual(s.writes, [FAVORITES_TABLE_KEY, FAVORITES_KEY]);
  assert.deepEqual(readFavorites(s.shared).map((f) => f.roles), [TABLE_A, OLD_B.roles]);
});

test("a table favorite applies to a space unchanged, and its texts show the row name", () => {
  const mm = machineModelsWith();
  const s = store();
  assert.equal(validateFavoriteEntry({ roles: TABLE_A }, { table: false }), null);
  const fav = validateFavoriteEntry({ roles: TABLE_B });
  assert.ok(fav);
  assert.equal(hasTableLabel(TABLE_B), true);
  assert.equal(hasTableLabel(OLD_B.roles), false);
  assert.equal(applyFavoriteToSpace(s.setShared, "sp", fav, mm), true);
  assert.deepEqual(JSON.parse(s.data.get("role-set.space.sp")), { version: 1, roles: sanitizeRoles(TABLE_B) });
  assert.equal(shortModelLabel("table/pi/astra"), "astra");
  assert.deepEqual(favoriteUnavailableModels({ worker: { model: "table/pi/gone" }, reviewer: { model: "table/pi/astra" } }, mm), ["table/pi/gone"]);
});
