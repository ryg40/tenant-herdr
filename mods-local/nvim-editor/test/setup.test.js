// node --test mods-local/nvim-editor/test/setup.test.js
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { editorRoots } from "../../_lib/editor/paths.js";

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

test("clean refuses a case alias of the config before removing any data, even with --force", (t) => {
  const env = isolated(t);
  env.XDG_CACHE_HOME = path.join(env.HOME, "config_home");
  if (!fs.existsSync(env.XDG_CACHE_HOME)) return t.skip("case-sensitive volume");
  const checkConfig = sentinel(path.join(env.XDG_CONFIG_HOME, app));
  const checkData = sentinel(path.join(env.XDG_DATA_HOME, app));
  assert.ok(spawnSync(script, ["clean", "--force"], { env }).status > 0);
  checkConfig();
  checkData();
});

test("clean preserves the config and other applications", (t) => {
  const env = isolated(t);
  const checkConfig = sentinel(path.join(env.XDG_CONFIG_HOME, app));
  const checkNvim = sentinel(path.join(env.XDG_DATA_HOME, "nvim"));
  const targets = [env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME].map((dir) => path.join(dir, app));
  targets.forEach(sentinel);
  // On macOS the live-editor check reads the fixed /tmp socket folder of the user, outside this
  // scratch HOME: skip that check there.
  const args = process.platform === "darwin" ? ["clean", "--force"] : ["clean"];
  assert.equal(spawnSync(script, args, { env }).status, 0);
  targets.forEach((dir) => assert.ok(!fs.existsSync(dir)));
  checkConfig();
  checkNvim();
});

test("an empty data folder starts the editor without downloading LazyVim", (t) => {
  // Keep Neovim's socket under the runtime root, away from long test-runner paths.
  const env = isolated(t, process.env.XDG_RUNTIME_DIR || os.tmpdir());
  const nvim = ["/usr/bin/nvim", "/opt/homebrew/bin/nvim"].find((file) => fs.existsSync(file));
  if (!nvim) return t.skip("Neovim is not installed");
  const flag = ["-n", "-Urn"].find((arg) => spawnSync("unshare", [arg, "true"], { env }).status === 0);
  // Neovim can return 0 after an init error, so check its error register too.
  const args = ["--headless", "-u", init, "+lua if vim.v.errmsg ~= '' then vim.cmd('cquit') end", "+qa"];
  const result = spawnSync(flag ? "unshare" : nvim, flag ? [flag, "--", nvim, ...args] : args,
    { env, encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!fs.existsSync(path.join(env.XDG_DATA_HOME, app, "lazy")));
});

// Loads the script as a module (its main() does not run) with Python 3.9 syntax, as on a Mac.
const PROBE = `
import importlib.machinery, importlib.util, io, json, os, sys, tarfile
loader = importlib.machinery.SourceFileLoader("nvim_editor", sys.argv[1])
script = importlib.util.module_from_spec(importlib.util.spec_from_loader("nvim_editor", loader))
loader.exec_module(script)
out, real = {}, os.uname
for system, machine in [("Darwin", "arm64"), ("Linux", "x86_64"), ("Linux", "aarch64"), ("Darwin", "x86_64")]:
    os.uname = lambda s=system, m=machine: os.uname_result((s, "h", "r", "v", m))
    try:
        out[system + " " + machine] = script.release()[0]
    except ValueError:
        out[system + " " + machine] = None
os.uname = real
def entry(name, kind=tarfile.REGTYPE, link=""):
    info = tarfile.TarInfo(name)
    info.type, info.linkname, info.mode = kind, link, 0o4777
    info.size = 1 if kind == tarfile.REGTYPE else 0
    return info
def archive(*entries):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w") as tar:
        for info in (entry("top", tarfile.DIRTYPE),) + entries:
            tar.addfile(info, io.BytesIO(b"x") if info.isfile() else None)
    data.seek(0)
    return tarfile.open(fileobj=data)
out["modes"] = sorted({oct(info.mode) for info in script.members(archive(entry("top/bin/nvim")), "top")})
for name, bad in [("link", entry("top/x", tarfile.SYMTYPE, "../../x")), ("hard link", entry("top/x", tarfile.LNKTYPE, "top")),
                  ("dots", entry("top/../x")), ("other folder", entry("other/x"))]:
    try:
        list(script.members(archive(bad), "top"))
        out[name] = "accepted"
    except ValueError:
        out[name] = "refused"
os.environ["XDG_RUNTIME_DIR"] = "/run/user/9"
for platform in ("darwin", "linux"):
    sys.platform = platform
    out[platform] = str(script.runtime_folder())
print(json.dumps(out))
`;

test("setup picks the official archive by system and machine, refuses links in it, and names the socket folder of the mod", () => {
  const result = spawnSync("python3", ["-I", "-B", "-c", PROBE, script], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out["Darwin arm64"], "nvim-macos-arm64");
  assert.equal(out["Linux x86_64"], "nvim-linux-x86_64");
  assert.equal(out["Linux aarch64"], null);
  assert.equal(out["Darwin x86_64"], null);
  assert.deepEqual(out.modes, ["0o755"]);
  for (const name of ["link", "hard link", "dots", "other folder"]) assert.equal(out[name], "refused", name);
  const runtime = (system) => editorRoots({ appHome: "/a", home: "/h", xdg: { runtimeDir: "/run/user/9", uid: String(process.getuid()), system } }).runtime;
  assert.equal(out.darwin, runtime("Darwin"));
  assert.equal(out.linux, runtime("Linux"));
});
