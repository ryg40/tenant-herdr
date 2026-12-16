// node --test mods-local/_lib/test/editor-paths.test.js
// A space id is data of other programs: none may lead out of the runtime or the data folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { editorPaths, editorRoots, spaceKey } from "../editor/paths.js";

const APP = "/home/u/.config/herdr-app";
const HOSTILE = [
  "..", ".", "a..b", "..\\..\\etc", "a\0b", "a\nb", "$(id)", "`id`", "a b;rm -rf ~", "~", "-rf", "\u202eevil", "ü\\..\\x",
  "x".repeat(5000), "é".repeat(5000), "a.sock", "%2e%2e%2f",
];

test("no space id leads out of the runtime folder or the data folder", () => {
  const roots = editorRoots({ appHome: APP, home: "/home/u", xdg: { runtimeDir: "/run/user/1000" } });
  for (const id of HOSTILE) {
    const paths = editorPaths(roots, id);
    assert.match(paths.key, /^[A-Za-z0-9_-]{9,49}$/, JSON.stringify(id));
    for (const [name, folder] of [["socket", "/run/user/1000/tenant-herdr-nvim"], ["state", `${APP}/data/nvim-editor/state`], ["session", "/home/u/.local/state/tenant-herdr-nvim/sessions"]]) {
      assert.equal(path.posix.normalize(paths[name]), paths[name]);
      assert.equal(path.posix.dirname(paths[name]), folder, `${name} of ${JSON.stringify(id)}`);
    }
  }
});

test("two ids that differ in one character, and one id in two app homes, have different keys", () => {
  const ids = ["a.b", "a/b".replace("/", "_"), "a b", "ab", "a..b", `${"x".repeat(50)}1`, `${"x".repeat(50)}2`];
  assert.equal(new Set(ids.map((id) => spaceKey(APP, id))).size, ids.length);
  assert.notEqual(spaceKey(APP, "s1"), spaceKey("/var/tmp/other-home", "s1"));
  assert.equal(spaceKey(APP, "s1"), spaceKey(`${APP}/`, "s1"));
});

test("a space on another machine, an empty id and a value that is no id have no editor", () => {
  for (const id of ["vps/s1", "../../etc/passwd", "/etc/passwd", "a/b", "", null, undefined, 7, {}]) {
    assert.equal(spaceKey(APP, id), null);
    assert.equal(editorPaths({ appHome: APP }, id), null);
  }
});

test("on macOS the socket folder is the one that scripts/nvim-editor uses, and the longest socket path fits there", () => {
  const roots = editorRoots({ appHome: APP, home: "/Users/u", xdg: { runtimeDir: "/var/folders/x/T", uid: "4294967294", system: "Darwin" } });
  assert.equal(roots.runtime, "/tmp/tenant-herdr-nvim-4294967294");
  const socket = editorPaths(roots, "x".repeat(5000)).socket;
  assert.ok(Buffer.byteLength(socket) <= 103, socket);
});

test("a folder of the environment counts only as an absolute path", () => {
  for (const bad of ["", "relative", "../run", null, undefined, "/run\n/evil"]) {
    const roots = editorRoots({ appHome: "/app", home: "/home/u", xdg: { runtimeDir: bad, stateHome: bad, dataHome: bad, uid: "1000" } });
    assert.equal(roots.runtime, "/tmp/tenant-herdr-nvim-1000");
    assert.equal(roots.sessions, "/home/u/.local/state/tenant-herdr-nvim/sessions");
    assert.equal(roots.nvimSetup, "/home/u/.local/share/tenant-herdr-nvim/nvim-0.13.0/bin/nvim");
  }
});
