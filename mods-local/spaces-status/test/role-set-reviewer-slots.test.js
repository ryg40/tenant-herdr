// node --test mods-local/spaces-status/
import test from "node:test";
import assert from "node:assert/strict";
import {
  ROLES,
  buildSetPayload,
  readSpaceRoles,
  setRoleThinking,
  spaceKey,
  thinkingLevelsFor,
  toggleReviewer,
} from "../../_lib/role-set-runner.js";
import { FAVORITES_KEY, findMatchingFavorite, readFavorites } from "../role-set-favorites.js";

const REVIEWER_KEYS = ["reviewer", "reviewer2", "reviewer3", "reviewer4"];
const reviewerKeysOf = (payload) => Object.keys(payload.roles).filter((k) => REVIEWER_KEYS.includes(k));

// A wrong mapping sends the wrong models to every review and to the council.
test("the order of reviewer selection is the slot order of the payload, and the slots stay dense", () => {
  const space = { id: "s1", machine: null };
  let roles = { worker: { model: "claude/opus" } };
  // Three distinct catalog reviewer models, picked in reverse catalog order: a runner that sorts the picks
  // into catalog order fails here. The test checks the slot order, not the models.
  const catalog = ROLES.find((r) => r.id === "reviewer").models.filter((m) => m !== "Any");
  const [first, second, third] = [catalog[2], catalog[1], catalog[0]];
  assert.ok(first && second && third, "the reviewer catalog has at least three models");
  assert.ok(thinkingLevelsFor(second).includes("high"), `${second} supports the thinking level high`);
  for (const model of [first, second, third]) roles = toggleReviewer(roles, model);
  roles = setRoleThinking(roles, "reviewer2", "high");

  const three = buildSetPayload(space, roles);
  assert.deepEqual(reviewerKeysOf(three), ["reviewer", "reviewer2", "reviewer3"]);
  assert.deepEqual(three.roles.reviewer, { model: first });
  assert.deepEqual(three.roles.reviewer2, { model: second, thinking: "high" });
  assert.deepEqual(three.roles.reviewer3, { model: third });
  assert.deepEqual(three.roles.worker, { model: "claude/opus" });

  const single = buildSetPayload(space, toggleReviewer({}, "codex/terra"));
  assert.deepEqual(single.roles, { reviewer: { model: "codex/terra" } });

  // Removing slot 1 moves slot 2 to slot 1 and slot 3 to slot 2, each with its thinking level.
  const moved = buildSetPayload(space, toggleReviewer(roles, first));
  assert.deepEqual(reviewerKeysOf(moved), ["reviewer", "reviewer2"]);
  assert.deepEqual(moved.roles.reviewer, { model: second, thinking: "high" });
  assert.deepEqual(moved.roles.reviewer2, { model: third });
});

// Installed user data from before the slots must keep working.
test("an old space value and an old favorite with only reviewer load as slot 1 and no other slot", () => {
  const store = new Map([
    [spaceKey("s1"), { version: 1, roles: { coordinator: { model: "claude/fable" }, reviewer: { model: "agy/neon", thinking: "low" } } }],
    [FAVORITES_KEY, { version: 1, favorites: [{ roles: { worker: { model: "codex/sol" }, reviewer: { model: "codex/luna", thinking: "medium" } } }] }],
  ]);
  const shared = (key) => store.get(key);

  assert.deepEqual(readSpaceRoles(shared, "s1"), {
    coordinator: { model: "claude/fable" },
    reviewer: { model: "agy/neon", thinking: "low" },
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
