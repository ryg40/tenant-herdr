// node --test mods-local/browser/
// The refusals of `side-browser open`: what an agent may not load.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveTarget } from "./target.js";

// A scratch home folder, an app home inside it (as ~/.config/herdr-app), and
// a folder outside both.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "side-browser-")));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
const home = path.join(base, "home");
const appHome = path.join(home, ".config", "herdr-app");
const outside = path.join(base, "outside");
const where = { home, appHome, cwd: path.join(home, "site") };
const write = (file) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "<title>t</title>");
  return file;
};
const page = write(path.join(home, "site", "page.html"));
const secret = write(path.join(outside, "page", "secret.html"));
write(path.join(home, "top.html"));
write(path.join(appHome, "top.html"));
write(path.join(appHome, "web-profile", "kept.html"));
fs.symlinkSync(secret, path.join(home, "site", "link.html"));
fs.symlinkSync(path.join(outside, "page"), path.join(home, "site", "linked"));
// Files whose names are also addresses.
write(path.join(home, "site", "about:blank"));
write(path.join(home, "site", "data:,x"));
const fileUrl = (file) => pathToFileURL(file).href;

const refused = (target, kind) => {
  const got = resolveTarget(target, where);
  assert.equal(got.refused, kind, `${target}: ${JSON.stringify(got)}`);
  assert.equal(got.url, undefined, target);
};

test("a local file in a subfolder of the home folder opens with that folder", () => {
  assert.deepEqual(resolveTarget(page, where), { url: fileUrl(page), folder: path.join(home, "site") });
  assert.deepEqual(resolveTarget("https://example.org/a", where), { url: "https://example.org/a", folder: null });
});

test("another scheme is refused", () => {
  for (const target of ["ftp://example.org/", "javascript:alert(1)", "data:text/html,<p>x</p>", "herdr-x:thing"]) {
    refused(target, "scheme");
  }
});

test("a text with a scheme is an address, also when a file of that name exists", () => {
  for (const target of ["about:blank", "data:,x"]) refused(target, "scheme");
});

test("an address with a user name or a password is refused without repeating them", () => {
  for (const target of ["https://agent-name:pw-s3cret@example.org/", "http://agent-name@127.0.0.1:8000/", "agent-name:pw-s3cret@example.org"]) {
    refused(target, "credentials");
  }
  for (const target of ["https://agent-name:pw-s3cret@example.org/", "agent-name:pw-s3cret@example.org", "file://agent-name:pw-s3cret@example.org/x.html"]) {
    const got = JSON.stringify(resolveTarget(target, where));
    assert.ok(!got.includes("pw-s3cret") && !got.includes("agent-name"), `${target}: ${got}`);
  }
});

test("a missing file is refused", () => {
  for (const target of [path.join(home, "site", "nope.html"), "./nope.html", "nope.html", fileUrl(path.join(home, "site", "nope.html"))]) {
    refused(target, "missing");
  }
});

test("a folder is refused", () => {
  for (const target of [path.join(home, "site"), "./", "~/site/", fileUrl(path.join(home, "site"))]) {
    refused(target, "not-a-file");
  }
});

test("a file outside a subfolder of the home folder or the app home is refused", () => {
  for (const target of [secret, fileUrl(secret), path.join(home, "top.html"), path.join(appHome, "top.html"),
    path.join(appHome, "web-profile", "kept.html")]) {
    refused(target, "outside");
  }
});

test("no .. and no symbolic link leads around the folder rule", () => {
  // The `..` stays in the text: path.join would take it out before the test.
  for (const target of [`${home}/site/../../outside/page/secret.html`, "../../outside/page/secret.html",
    "./link.html", path.join(home, "site", "linked", "secret.html"), fileUrl(path.join(home, "site", "linked", "secret.html"))]) {
    refused(target, "outside");
  }
});
