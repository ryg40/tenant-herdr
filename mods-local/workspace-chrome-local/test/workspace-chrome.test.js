import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromeStyle } from "../style.js";

test("non-hairline style preserves shipped workspace-chrome metrics", () => {
  const s = chromeStyle(false);
  assert.equal(s.headerBorderBottom, 0);
  assert.equal(s.headerTextSize, 13.5);
  assert.equal(s.brandSize, 20);
  assert.equal(s.brandRadius, 5);
  assert.equal(s.buttonSize, 26);
  assert.equal(s.buttonRadius, 6);
  assert.equal(s.footerRowHeight, 28);
  assert.equal(s.footerRowRadius, 8);
  assert.equal(s.footerTextSize, 13);
  assert.equal(s.footerAddMachineColor, "dim");
});

test("mod sources contain no hardcoded hex colors and preserve cloned_from", () => {
  const hex = /#[0-9a-fA-F]{3,8}\b/;
  for (const file of ["../main.js", "../style.js"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.equal(hex.test(src), false, `unexpected hex color in ${file}`);
  }
  const meta = JSON.parse(readFileSync(new URL("../mod.json", import.meta.url), "utf8"));
  assert.equal(meta.cloned_from?.name, "workspace-chrome");
  assert.ok(meta.cloned_from?.version);
});
