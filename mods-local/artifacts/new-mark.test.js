import test from "node:test";
import assert from "node:assert/strict";
import { countNewPages } from "./new-mark.js";

const entries = (slugs) => slugs.map((slug) => ({ slug }));

test("counts pages not in the saved seen mark while closed", () => {
  const first = countNewPages(entries(["c", "b", "a"]), { slugs: ["b", "a"] }, false);
  assert.equal(first.count, 1);
  const second = countNewPages(entries(["c", "b", "a"]), first.seen, false);
  assert.equal(second.count, 1);
});

test("gives 0 and moves the seen mark while open", () => {
  const opened = countNewPages(entries(["c", "b", "a"]), { slugs: ["b", "a"] }, true);
  assert.equal(opened.count, 0);
  assert.equal(countNewPages(entries(["c", "b", "a"]), opened.seen, false).count, 0);
  assert.equal(countNewPages(entries(["d", "c", "b", "a"]), opened.seen, false).count, 1);
});

test("gives 0 and records current pages when there is no saved mark", () => {
  const first = countNewPages(entries(["b", "a"]), null, false);
  assert.equal(first.count, 0);
  assert.equal(countNewPages(entries(["c", "b", "a"]), first.seen, false).count, 1);
});

test("gives 0 and resets the mark when the saved mark is damaged", () => {
  for (const bad of ["bad", {}, { slugs: [1] }, { slugs: ["x".repeat(201)] }]) {
    const first = countNewPages(entries(["b", "a"]), bad, false);
    assert.equal(first.count, 0);
    assert.equal(countNewPages(entries(["c", "b", "a"]), first.seen, false).count, 1);
  }
});

test("gives 0 and keeps the seen list for a cut list", () => {
  const saved = { slugs: ["b", "a"] };
  const more = countNewPages(entries(["c", "b", "a"]), saved, true, { more: true, dropped: 0 });
  assert.equal(more.count, 0);
  assert.equal(countNewPages(entries(["c", "b", "a"]), more.seen, false).count, 1);
  const dropped = countNewPages(entries(["c", "b", "a"]), saved, true, { more: false, dropped: 1 });
  assert.equal(dropped.count, 0);
  assert.equal(countNewPages(entries(["c", "b", "a"]), dropped.seen, false).count, 1);
});
