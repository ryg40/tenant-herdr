// node --test mods-local/nvim-editor/test/surface.test.js
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editorPaths, editorRoots, spaceKey } from "../../_lib/editor/paths.js";
import {
  KEY_LABEL, SHELL_LABEL, SPACE_LABEL, liveEditors, liveShells, prepare, runArgs, shellRunArgs, startEditor, startShell,
} from "../surface.js";

const HOME = "/home/p/.config/herdr-app";
const top = mkdtempSync(join(tmpdir(), "nvim-editor-surface-"));
after(() => rmSync(top, { recursive: true }));

const terminal = (address, space, more = {}) => ({
  address, state: "live", created_ms: 1, labels: { [SPACE_LABEL]: space, [KEY_LABEL]: spaceKey(HOME, space) }, ...more,
});

test("only a live terminal of this computer whose key fits its space and this app home is an editor", () => {
  const found = liveEditors([
    terminal("t1", "sp1"), terminal("t2", "sp2", { state: "dead" }), terminal("box/t3", "sp3"), { address: "t4", state: "live" },
    { ...terminal("t5", "sp5"), labels: { [SPACE_LABEL]: "sp5", [KEY_LABEL]: spaceKey("/other/home", "sp5") } },
    { ...terminal("t6", "sp6"), labels: { [SPACE_LABEL]: "sp6", [KEY_LABEL]: spaceKey(HOME, "sp1") } },
    terminal("t7", "sp1", { created_ms: 9 }), terminal("t8", "sp1", { created_ms: 5 }), null,
  ], HOME);
  assert.deepEqual([...found].map(([key, { address, space }]) => [key, address, space]), [[spaceKey(HOME, "sp1"), "t7", "sp1"]]);
});

const exec = (cmd, args) => new Promise((done) => {
  execFile(cmd, args, (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout, stderr }));
});
const rootsAt = (name, more = {}) => ({
  ...editorRoots({ appHome: join(top, name, "app"), home: join(top, name), xdg: { runtimeDir: join(top, name, "run"), uid: "1" } }), ...more,
});

test("the folders are private, and a runtime folder that is a link is refused", async () => {
  // /bin/sh: an executable at the same path on Linux and macOS (macOS has no /bin/true).
  const roots = rootsAt("it's a \"home\" $(touch x)", { nvimSetup: "/bin/sh" });
  assert.equal(await prepare(exec, roots), "/bin/sh");
  assert.equal(statSync(roots.runtime).mode & 0o777, 0o700);
  for (const folder of [roots.states, roots.outbox, roots.sessions]) assert.equal(statSync(folder).mode & 0o777, 0o700);

  const linked = rootsAt("linked");
  mkdirSync(join(top, "linked", "run"), { recursive: true });
  mkdirSync(join(top, "elsewhere"));
  symlinkSync(join(top, "elsewhere"), linked.runtime);
  await assert.rejects(prepare(exec, linked));
});

test("preparation refuses a missing Neovim", async () => {
  const bare = (cmd, args) => exec("env", ["-i", `PATH=${join(top, "bin")}`, "/bin/sh", ...args]);
  mkdirSync(join(top, "bin"));
  // /bin holds both on macOS and on Linux (with or without the merged /usr).
  for (const name of ["mkdir", "chmod"]) symlinkSync(`/bin/${name}`, join(top, "bin", name));
  await assert.rejects(prepare(bare, rootsAt("bare", { nvimSetup: "/nowhere/nvim" })));
});

test("the start names the space in its labels, and each value is one argument", async () => {
  const space = "sp 1; touch x";
  const paths = editorPaths(rootsAt("run"), space);
  const args = runArgs({ paths, space, folder: "/w/it's", nvim: "/usr/bin/nvim", features: { enabled: true } });
  assert.equal(args[0], "run");
  for (const flag of ["--bg", "--no-parent", "--no-notify"]) assert.ok(args.indexOf(flag) < args.indexOf("--") && args.includes(flag), flag);
  assert.ok(args.includes(`${SPACE_LABEL}=${space}`) && args.includes(`TENANT_EDITOR_FEATURES={"enabled":true}`));
  assert.ok(!args.some((arg) => arg.startsWith("TENANT_EDITOR_SCRATCH=")));
  assert.ok(!args.some((arg) => arg.startsWith("herdr.space")));
  assert.deepEqual(args.slice(-5), ["/usr/bin/nvim", "--listen", paths.socket, "-u", `${paths.config}/init.lua`]);

  const withScratch = runArgs({ paths, space, folder: "/w/it's", nvim: "/usr/bin/nvim", features: { enabled: true }, scratch: "/data/scratch-sp-1.md" });
  assert.ok(withScratch.includes("TENANT_EDITOR_SCRATCH=/data/scratch-sp-1.md"));
});

test("a start refuses a live socket or an overlong path before removing anything", async () => {
  const calls = [];
  const start = (hcReply, { answers = false, paths = editorPaths(editorRoots({ appHome: HOME, home: "/home/p", xdg: { runtimeDir: "/run/user/1", uid: "1" } }), "sp1") } = {}) => {
    calls.length = 0;
    return startEditor({
      execFn: async (...args) => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; },
      hcFn: async (args) => { calls.push(["hc", args]); return hcReply; },
      rpc: { answers: async () => answers },
    }, { paths, space: "sp1", folder: "/w", nvim: "nvim", features: {} });
  };
  assert.equal(await start({ code: 0, stdout: '{"address":"t9"}' }), "t9");
  await assert.rejects(start({ code: 0, stdout: '{"address":"t9"}' }, { answers: true }));
  assert.deepEqual(calls, [], "the socket of a running Neovim stays");

  const long = editorPaths(editorRoots({ appHome: HOME, home: "/home/p", xdg: { runtimeDir: `/run/${"é".repeat(40)}`, uid: "1" } }), "sp1");
  await assert.rejects(start({ code: 0, stdout: '{"address":"t9"}' }, { paths: long }));
  assert.deepEqual(calls, []);
});

const shellTerm = (address, space, more = {}) => ({
  address, state: "live", created_ms: 1, labels: { [SHELL_LABEL]: space, [KEY_LABEL]: spaceKey(HOME, space) }, ...more,
});

test("shells never count as editors, and editors never count as shells", () => {
  const list = [
    terminal("t1", "sp1"),
    shellTerm("t2", "sp1"),
    shellTerm("t3", "sp2", { state: "exited" }),
    shellTerm("box/t4", "sp3"),
    { ...shellTerm("t5", "sp1"), labels: { [SHELL_LABEL]: "sp1", [KEY_LABEL]: spaceKey("/other/home", "sp1") } },
    { ...shellTerm("t6", "sp1"), labels: { [SHELL_LABEL]: "sp1", [SPACE_LABEL]: "sp1", [KEY_LABEL]: spaceKey(HOME, "sp1") } },
    shellTerm("t7", "sp1", { created_ms: 12 }),
    shellTerm("t8", "sp1", { created_ms: 4 }),
  ];
  assert.deepEqual([...liveEditors(list, HOME)].map(([k, { address }]) => [k, address]), [[spaceKey(HOME, "sp1"), "t1"]]);
  assert.deepEqual([...liveShells(list, HOME)].map(([k, { address }]) => [k, address]), [[spaceKey(HOME, "sp1"), "t7"]]);
});

test("shell start sets editor shell labels without herdr.space and refuses remote or failed starts", async () => {
  const space = "sp 1; touch x";
  const key = spaceKey(HOME, space);
  const args = shellRunArgs({ key, space, folder: "/w/it's" });
  assert.equal(args[0], "run");
  for (const flag of ["--json", "--bg", "--no-parent", "--no-notify"]) assert.ok(args.includes(flag), flag);
  assert.ok(args.includes(`${SHELL_LABEL}=${space}`) && args.includes(`${KEY_LABEL}=${key}`));
  assert.ok(!args.some((arg) => arg.startsWith("herdr.space") || arg.startsWith("herdr.tab") || arg.startsWith(SPACE_LABEL)));
  assert.equal(args[args.indexOf("--cwd") + 1], "/w/it's");

  assert.equal(
    await startShell({ hcFn: async () => ({ code: 0, stdout: '{"address":"t12"}', stderr: "" }) }, { key, space, folder: "/w" }),
    "t12",
  );
  assert.equal(
    await startShell({ hcFn: async () => { throw new Error("should not call"); }, enabled: () => false }, { key, space, folder: "/w" }),
    null,
  );
  await assert.rejects(startShell({ hcFn: async () => ({ code: 0, stdout: '{"address":"t1"}' }) }, { key: null, space: "box/sp1", folder: "/w" }));
  await assert.rejects(startShell({ hcFn: async () => ({ code: 0, stdout: '{"address":"t1"}' }) }, { key, space, folder: "" }));
  await assert.rejects(startShell({ hcFn: async () => ({ code: 1, stdout: "", stderr: "core unavailable" }) }, { key, space, folder: "/w" }));
});
