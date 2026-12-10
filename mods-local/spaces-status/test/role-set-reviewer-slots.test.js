// node --test mods-local/spaces-status/
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSetPayload,
  readSpaceRoles,
  setRoleThinking,
  spaceKey,
  toggleReviewer,
} from "../../_lib/role-set-runner.js";
import { FAVORITES_KEY, findMatchingFavorite, readFavorites } from "../role-set-favorites.js";

const REVIEWER_KEYS = ["reviewer", "reviewer2", "reviewer3", "reviewer4"];
const reviewerKeysOf = (payload) => Object.keys(payload.roles).filter((k) => REVIEWER_KEYS.includes(k));

// A wrong mapping sends the wrong models to every review and to the council.
test("the order of reviewer selection is the slot order of the payload, and the slots stay dense", () => {
  const space = { id: "s1", machine: null };
  let roles = { worker: { model: "claude/opus" } };
  for (const model of ["codex/sol", "claude/sonnet", "google/neon"]) roles = toggleReviewer(roles, model);
  roles = setRoleThinking(roles, "reviewer2", "high");

  const three = buildSetPayload(space, roles);
  assert.deepEqual(reviewerKeysOf(three), ["reviewer", "reviewer2", "reviewer3"]);
  assert.deepEqual(three.roles.reviewer, { model: "codex/sol" });
  assert.deepEqual(three.roles.reviewer2, { model: "claude/sonnet", thinking: "high" });
  assert.deepEqual(three.roles.reviewer3, { model: "google/neon" });
  assert.deepEqual(three.roles.worker, { model: "claude/opus" });

  const single = buildSetPayload(space, toggleReviewer({}, "codex/terra"));
  assert.deepEqual(single.roles, { reviewer: { model: "codex/terra" } });

  // Removing slot 1 moves slot 2 to slot 1 and slot 3 to slot 2, each with its thinking level.
  const moved = buildSetPayload(space, toggleReviewer(roles, "codex/sol"));
  assert.deepEqual(reviewerKeysOf(moved), ["reviewer", "reviewer2"]);
  assert.deepEqual(moved.roles.reviewer, { model: "claude/sonnet", thinking: "high" });
  assert.deepEqual(moved.roles.reviewer2, { model: "google/neon" });
});

// Installed user data from before the slots must keep working.
test("an old space value and an old favorite with only reviewer load as slot 1 and no other slot", () => {
  const store = new Map([
    [spaceKey("s1"), { version: 1, roles: { coordinator: { model: "claude/fable" }, reviewer: { model: "google/neon", thinking: "low" } } }],
    [FAVORITES_KEY, { version: 1, favorites: [{ roles: { worker: { model: "codex/sol" }, reviewer: { model: "codex/luna", thinking: "medium" } } }] }],
  ]);
  const shared = (key) => store.get(key);

  assert.deepEqual(readSpaceRoles(shared, "s1"), {
    coordinator: { model: "claude/fable" },
    reviewer: { model: "google/neon", thinking: "low" },
  });

  const favorites = readFavorites(shared);
  assert.equal(favorites.length, 1);
  assert.deepEqual(favorites[0].roles, {
    worker: { model: "codex/sol" },
    reviewer: { model: "codex/luna", thinking: "medium" },
  });
  // The old favorite still matches the same role set, so its star stays filled.
  const oldRoles = { worker: { model: "codex/sol" }, reviewer: { model: "codex/luna", thinking: "medium" } };
  assert.equal(findMatchingFavorite(favorites, oldRoles), favorites[0]);
});
