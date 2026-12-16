import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  formatHint,
  statusMetrics,
} from "../style.js";

test("the palette hint uses the platform shortcut for the secondary modifier", () => {
  const keys = [{ section: "global", action: "app.palette", keys: "secondary-shift-p" }];
  assert.equal(formatHint(keys, "macos", true), "⇧⌘P commands");
  assert.equal(formatHint(keys, "linux", true), "Ctrl ⇧ P commands");
});

test("non-hairline metrics preserve shipped workspace-status defaults", () => {
  const m = statusMetrics(false);
  assert.equal(m.borderWidth, 1);
  assert.equal(m.padX, 14);
  assert.equal(m.gap, 16);
  assert.equal(m.textSize, 11.8);
  assert.equal(m.useMono, false);
  assert.equal(m.showIcons, true);
  assert.equal(m.hintColor, "dim");
});

test("mod sources contain no hardcoded hex colors and preserve cloned_from", () => {
  const hex = /#[0-9a-fA-F]{3,8}\b/;
  for (const file of ["../main.js", "../style.js"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.equal(hex.test(src), false, `unexpected hex color in ${file}`);
  }
  const meta = JSON.parse(readFileSync(new URL("../mod.json", import.meta.url), "utf8"));
  assert.equal(meta.cloned_from?.name, "workspace-status");
  assert.ok(meta.cloned_from?.version);
});
