// node --test mods-local/nvim-editor/test/setup.test.js
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../scripts/nvim-editor", import.meta.url));
const init = fileURLToPath(new URL("../nvim/init.lua", import.meta.url));
const app = "tenant-herdr-nvim";

function isolated(t, tmp = os.tmpdir()) {
  // A symlink in the temporary root is not one of the redirects this test supplies.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(tmp), "nvim-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const env = { HOME: home, PATH: process.env.PATH, TMPDIR: dir, NVIM_APPNAME: app };
  for (const name of ["DATA_HOME", "STATE_HOME", "CACHE_HOME", "CONFIG_HOME", "RUNTIME_DIR"]) {
    env[`XDG_${name}`] = path.join(home, name);
    fs.mkdirSync(env[`XDG_${name}`], { recursive: true, mode: 0o700 });
  }
  return env;
}

function sentinel(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "keep");
  fs.writeFileSync(file, "safe");
  return () => assert.equal(fs.readFileSync(file, "utf8"), "safe");
}

test("clean refuses swap files, an XDG redirect or a symlink before removing any editor data", (t) => {
  const env = isolated(t);
  const outside = path.join(env.TMPDIR, "other");
  const checkOther = sentinel(path.join(outside, app));
  const checkData = sentinel(path.join(env.XDG_DATA_HOME, app));
  const refused = (vars, ...args) => {
    const { status } = spawnSync(script, ["clean", ...args], { env: { ...env, ...vars } });
    assert.ok(status > 0);
  };
  const checkSwap = sentinel(path.join(env.XDG_STATE_HOME, app, "swap"));
  refused({}, "--dry-run");
  refused({});
  checkSwap();
  checkData();
  fs.unlinkSync(path.join(env.XDG_STATE_HOME, app, "swap", "keep"));
  refused({ XDG_DATA_HOME: outside });
  checkOther();
  fs.symlinkSync(path.join(outside, app), path.join(env.XDG_CACHE_HOME, app));
  refused({});
  checkOther();
  checkData();
});

test("clean preserves the config and other applications", (t) => {
  const env = isolated(t);
  const checkConfig = sentinel(path.join(env.XDG_CONFIG_HOME, app));
  const checkNvim = sentinel(path.join(env.XDG_DATA_HOME, "nvim"));
  const targets = [env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME].map((dir) => path.join(dir, app));
  targets.forEach(sentinel);
  assert.equal(spawnSync(script, ["clean"], { env }).status, 0);
  targets.forEach((dir) => assert.ok(!fs.existsSync(dir)));
  checkConfig();
  checkNvim();
});

test("an empty data folder starts the editor without downloading LazyVim", (t) => {
  // Keep Neovim's socket under the runtime root, away from long test-runner paths.
  const env = isolated(t, process.env.XDG_RUNTIME_DIR || os.tmpdir());
  const nvim = "/usr/bin/nvim";
  if (!fs.existsSync(nvim)) return t.skip("Neovim is not installed");
  const flag = ["-n", "-Urn"].find((arg) => spawnSync("unshare", [arg, "true"], { env }).status === 0);
  // Neovim can return 0 after an init error, so check its error register too.
  const args = ["--headless", "-u", init, "+lua if vim.v.errmsg ~= '' then vim.cmd('cquit') end", "+qa"];
  const result = spawnSync(flag ? "unshare" : nvim, flag ? [flag, "--", nvim, ...args] : args,
    { env, encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!fs.existsSync(path.join(env.XDG_DATA_HOME, app, "lazy")));
});
