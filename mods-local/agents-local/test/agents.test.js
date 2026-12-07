import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  monoFont,
  statusDotColor,
  agentsHeaderLabel,
  groupHeaderLayout,
  agentsMetrics,
  RANK,
  parentUrgency,
  foldStatus,
} from "../style.js";

test("non-hairline metrics preserve shipped agents defaults", () => {
  const m = agentsMetrics(false);
  assert.equal(m.headerHeight, 41);
  assert.equal(m.headerFontSize, 11.5);
  assert.equal(m.rowHeight, 30);
  assert.equal(m.rowRadius, 8);
  assert.equal(m.listPadX, 8);

  const gh = groupHeaderLayout({ label: "Working", status: "working" }, { hairline: false, byPriority: true, open: true });
  assert.deepEqual(gh, { label: "Working", colorKey: "working", showCount: true, countAlign: "inline" });
});

test("mod sources contain no hardcoded hex colors, keep self-overlay name and cloned_from", () => {
  const hex = /#[0-9a-fA-F]{3,8}\b/;
  for (const file of ["../main.js", "../style.js"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.equal(hex.test(src), false, `unexpected hex color in ${file}`);
  }
  const mainSrc = readFileSync(new URL("../main.js", import.meta.url), "utf8");
  assert.match(mainSrc, /mod:\s*"agents-local"/);
  const meta = JSON.parse(readFileSync(new URL("../mod.json", import.meta.url), "utf8"));
  assert.equal(meta.cloned_from?.name, "agents");
  assert.ok(meta.cloned_from?.version);
});

test("a blocked live child with notify false does not raise parent rank or fold color", () => {
  const statusOf = (k) => k.status;
  const driven = [{ t: { address: "t2", status: "blocked", notify: false } }];
  assert.equal(parentUrgency(RANK.idle, driven, statusOf), RANK.idle);
  assert.equal(foldStatus(driven, statusOf), null);
  const normal = [{ t: { address: "t3", status: "blocked" } }];
  assert.equal(parentUrgency(RANK.idle, normal, statusOf), RANK.blocked);
  assert.equal(foldStatus(normal, statusOf), "blocked");
  const explicit = [{ t: { address: "t4", status: "blocked", notify: true } }];
  assert.equal(parentUrgency(RANK.idle, explicit, statusOf), RANK.blocked);
  assert.equal(foldStatus(explicit, statusOf), "blocked");
  const subtree = [
    { t: { address: "t5", parent: "t1", status: "working", notify: false } },
    { t: { address: "t6", parent: "t5", status: "blocked" } },
  ];
  assert.equal(parentUrgency(RANK.idle, subtree, statusOf), RANK.idle);
  assert.equal(foldStatus(subtree, statusOf), null);
});
