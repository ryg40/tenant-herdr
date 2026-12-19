#!/usr/bin/env node
// The manifest of the recorded question screens of the screen check.
//
//   node scripts/question-screens.mjs --check [--dir DIR]
//   node scripts/question-screens.mjs --update [--dir DIR]
//
// docs/fixtures/question-screens/ holds one JSON file for each recorded screen of a question dialog
// at one step of its key plan, and MANIFEST.json: {"v": 1, "files": {"<name>.json": "<sha256>"}},
// the names in sorted order, two spaces of indent, one newline at the end. The test
// mods-local/_lib/test/question-keys.test.js reads every file and checks its verdict; other
// repositories copy the folder byte for byte and compare it with this manifest.
//
// --check   Compares the folder with MANIFEST.json: every listed file is there with its SHA-256,
//           no other entry is there, and MANIFEST.json is in the form above.
// --update  Writes MANIFEST.json again from the files of the folder (after a new recording).
// --dir     The folder to read (default: docs/fixtures/question-screens below the repository root).
//
// Exit status: 0 when the folder matches (or --update wrote the manifest), 1 when a file changed,
// is missing or is not listed, or the manifest is not in its form, 2 when the command cannot run:
// a bad argument, no folder, a missing or bad manifest, or an entry that --update cannot list.
// Messages name the entries of the folder only, and never quote the text of a file.
// Node standard library only.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MANIFEST = "MANIFEST.json";
const DEFAULT_DIR = fileURLToPath(new URL("../docs/fixtures/question-screens/", import.meta.url));
// A fixture name: lower-case letters, digits, ".", "-" and "_", ending in ".json".
const NAME = /^[a-z0-9][a-z0-9._-]*\.json$/;
const HASH = /^[0-9a-f]{64}$/;

class Refusal extends Error {}

function refuse(message) {
  throw new Refusal(message);
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function hashOf(dir, name) {
  try {
    return sha256(readFileSync(join(dir, name)));
  } catch {
    refuse(`cannot read: ${name}`);
  }
}
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

function parseArgs(argv) {
  let mode = null;
  let dir = DEFAULT_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check" || arg === "--update") {
      if (mode) refuse("give one of --check and --update");
      mode = arg.slice(2);
    } else if (arg === "--dir") {
      if (i + 1 >= argv.length) refuse("--dir needs a folder");
      dir = argv[++i];
    } else {
      refuse(`unknown argument: ${arg}`);
    }
  }
  if (!mode) refuse("give --check or --update");
  return { mode, dir };
}

// The entries of the folder other than MANIFEST.json, sorted, as {name, kind}.
function entries(dir) {
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    refuse("no fixture folder");
  }
  if (!stat.isDirectory()) refuse("the fixture folder is not a folder");
  return readdirSync(dir)
    .filter((name) => name !== MANIFEST)
    .sort()
    .map((name) => {
      const s = lstatSync(join(dir, name));
      return { name, kind: s.isSymbolicLink() ? "link" : s.isFile() ? "file" : "other" };
    });
}

function manifestText(files) {
  const sorted = Object.fromEntries(Object.keys(files).sort().map((name) => [name, files[name]]));
  return `${JSON.stringify({ v: 1, files: sorted }, null, 2)}\n`;
}

function readManifest(dir) {
  const path = join(dir, MANIFEST);
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (err?.code === "ENOENT") refuse(`no ${MANIFEST}`);
    if (err?.code === "ELOOP" || err?.code === "EISDIR" || err?.code === "ENXIO" || err?.code === "EOPNOTSUPP") {
      refuse(`${MANIFEST} is not a regular file`);
    }
    throw err;
  }
  let text;
  try {
    if (!fstatSync(fd).isFile()) refuse(`${MANIFEST} is not a regular file`);
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    refuse(`${MANIFEST} is not JSON`);
  }
  if (!isObject(data) || data.v !== 1 || !isObject(data.files) || Object.keys(data).length !== 2) {
    refuse(`${MANIFEST} is not {"v": 1, "files": {...}}`);
  }
  for (const [name, hash] of Object.entries(data.files)) {
    if (!NAME.test(name) || name === MANIFEST) refuse(`${MANIFEST} lists a bad name: ${JSON.stringify(name)}`);
    if (typeof hash !== "string" || !HASH.test(hash)) refuse(`${MANIFEST} has a bad hash for ${name}`);
  }
  return { files: data.files, canonical: text === manifestText(data.files) };
}

function check(dir) {
  const listing = entries(dir);
  const { files, canonical } = readManifest(dir);
  const problems = [];
  if (!canonical) problems.push(`${MANIFEST} is not in its form: run --update`);
  const present = new Set();
  for (const { name, kind } of listing) {
    present.add(name);
    if (!Object.hasOwn(files, name)) {
      problems.push(`not listed: ${name}`);
    } else if (kind !== "file") {
      problems.push(`not a regular file: ${name}`);
    } else if (hashOf(dir, name) !== files[name]) {
      problems.push(`changed: ${name}`);
    }
  }
  for (const name of Object.keys(files)) {
    if (!present.has(name)) problems.push(`missing: ${name}`);
  }
  for (const line of problems) console.error(line);
  console.log(problems.length === 0
    ? `question screens match ${MANIFEST}: ${Object.keys(files).length} files`
    : `question screens differ from ${MANIFEST}: ${problems.length} problems`);
  return problems.length === 0 ? 0 : 1;
}

function update(dir) {
  const files = {};
  for (const { name, kind } of entries(dir)) {
    if (kind !== "file") refuse(`not a regular file: ${name}`);
    if (!NAME.test(name)) refuse(`not a fixture name: ${name}`);
    files[name] = hashOf(dir, name);
  }
  const path = join(dir, MANIFEST);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, manifestText(files), { flag: "wx" });
  renameSync(tmp, path);
  console.log(`wrote ${MANIFEST}: ${Object.keys(files).length} files`);
  return 0;
}

try {
  const { mode, dir } = parseArgs(process.argv.slice(2));
  process.exitCode = mode === "check" ? check(dir) : update(dir);
} catch (err) {
  // A refusal names its cause; a failed read or write names only its error code.
  console.error(`question-screens: ${err instanceof Refusal ? err.message : `cannot run (${err?.code ?? "error"})`}`);
  process.exitCode = 2;
}
