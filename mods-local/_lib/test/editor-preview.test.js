import { test } from "node:test";
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { linkTarget } from "../editor/preview.js";

test("preview links open only external URLs or existing regular files relative to the document", async () => {
  const source = fileURLToPath(import.meta.url);
  const target = (href) => linkTarget(href, source, async (path) => (await stat(path)).isFile());
  assert.equal(await target("javascript:alert(1)"), null);
  assert.equal(await target(new URL(".", import.meta.url).href), null);
  assert.equal(await target("missing-file.md"), null);
  assert.deepEqual(await target("https://example.org/"), { url: "https://example.org/" });
  assert.deepEqual(await target(basename(source)), { op: "open", path: source });
});
