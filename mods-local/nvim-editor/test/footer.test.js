// node --test mods-local/nvim-editor/test/footer.test.js
// The key hints and copy on select in a real Neovim with no screen (./footer.lua).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const NVIM = process.env.TENANT_EDITOR_TEST_NVIM || "nvim";

test("the footer follows the mode and a mouse selection goes to the clipboard", (t) => {
  const run = spawnSync(NVIM, ["--headless", "--clean", "-n", "-i", "NONE", "-l", here("footer.lua"), here("../nvim")],
    { encoding: "utf8", timeout: 20_000 });
  if (run.error?.code === "ENOENT" && !process.env.TENANT_EDITOR_TEST_NVIM) return t.skip("Neovim is not installed");
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout + run.stderr, /footer ok/);
});
