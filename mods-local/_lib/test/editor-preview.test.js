import { test } from "node:test";
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { headingLine, linkTarget, previewLine } from "../editor/preview.js";

test("preview lines and heading fragments use the original Markdown source", () => {
  const source = "---\n# Note\n---\n# Note!\n~~~\n# Note\n~~~\n## Note\n# __API__\n# API\n# \\_API\\_\n# [Map<K, V>](map.md) dp[i][j]";
  for (const [text, line, expected] of [["# Note", 1, 1], [source, 3, 3], [source, 4, 5]]) {
    assert.equal(previewLine(text, line), expected);
  }
  for (const [name, line] of [["#note", 4], ["#note-1", 8], ["#note-2", null], ["#api", 9], ["#api-1", 10], ["#_api_", 11], ["#mapk-v-dpij", 12]]) {
    assert.equal(headingLine(source, name), line);
  }
});

test("preview links open only external URLs or existing regular files relative to the document", async () => {
  const source = fileURLToPath(import.meta.url);
  const target = (href) => linkTarget(href, source, async (path) => (await stat(path)).isFile());
  assert.equal(await target("javascript:alert(1)"), null);
  assert.equal(await target(new URL(".", import.meta.url).href), null);
  assert.equal(await target("missing-file.md"), null);
  assert.deepEqual(await target("https://example.org/"), { url: "https://example.org/" });
  assert.deepEqual(await target(basename(source)), { op: "open", path: source });
});
