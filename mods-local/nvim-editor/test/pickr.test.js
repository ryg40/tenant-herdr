import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate } from "node:timers/promises";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
// The same binary and scratch folder overrides as nvim-plugin.test.js.
const NVIM = process.env.TENANT_EDITOR_TEST_NVIM || "nvim";
const ROOT = process.env.TENANT_EDITOR_TEST_ROOT;

test("Pickr keeps notes through edits and refusals, then publishes the complete batch only once", async (t) => {
  const root = mkdtempSync(join(ROOT || tmpdir(), "pickr-"));
  if (!ROOT) t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (name) => {
    const path = join(root, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const outbox = dir("outbox");
  const env = {
    PATH: process.env.PATH, HOME: root, NVIM_APPNAME: "tenant-herdr-nvim",
    XDG_CONFIG_HOME: dir("config"), XDG_DATA_HOME: dir("data"), XDG_STATE_HOME: dir("state"),
    XDG_CACHE_HOME: dir("cache"), XDG_RUNTIME_DIR: dir("run"),
    TENANT_EDITOR_KEY: "test-1234abcd", TENANT_EDITOR_OUTBOX: outbox,
  };
  const child = spawn(NVIM, ["--headless", "-n", "-i", "NONE", "-u", "NONE", "-l",
    here("pickr.lua"), here("../nvim")], { cwd: root, env, timeout: 10000 });
  let output = "", error, done = false;
  child.on("error", (err) => { error = err; });
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  child.on("close", () => { done = true; });

  // Read concurrently, not just after Neovim exits. Every published name
  // must yield the whole request even on the first read.
  let packet, readError;
  while (!done) {
    for (const name of readdirSync(outbox).filter((file) => file.endsWith(".json"))) {
      try {
        const item = JSON.parse(readFileSync(join(outbox, name), "utf8"));
        if (!packet) {
          packet = item;
          writeFileSync(join(root, "seen"), "");
        }
        assert.deepEqual(item, packet);
      } catch (err) { readError = err; }
    }
    await setImmediate();
  }
  if (error?.code === "ENOENT" && !process.env.TENANT_EDITOR_TEST_NVIM) return t.skip("Neovim is not installed");
  if (error) throw error;
  if (readError) throw readError;
  assert.equal(child.exitCode, 0, output);
  if (existsSync(join(root, "unsupported"))) return t.skip("Neovim 0.12 or newer is required");
  assert.ok(packet);
  assert.match(packet.id, /^test-1234abcd--\d+-\d+$/);
  assert.deepEqual(readdirSync(outbox), [packet.id + ".json"]);
  assert.equal(packet.v, 1);
  assert.equal(packet.mode, "queue");
  assert.equal(packet.marks.length, 12);
  assert.equal(packet.text.split("é").length - 1, 48000);
  assert.ok(packet.text.indexOf("batch.txt:1-1") < packet.text.indexOf("batch.txt:12-12"));
  assert.match(packet.text, /\n```\nline 12\n```$/);
});
