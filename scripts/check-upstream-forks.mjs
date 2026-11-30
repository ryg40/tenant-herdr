#!/usr/bin/env node
// The upgrade guard of the local mods that started as copies of shipped mods.
//
//   node scripts/check-upstream-forks.mjs [--root DIR]
//   node scripts/check-upstream-forks.mjs --update --commit HASH LOCAL_MOD... [--root DIR]
//
// mods-local/UPSTREAM-BASES.json (the record) names, for each such local mod, the shipped mod of
// defaults/mods/ that it came from, the upstream commit of its last merge, and the SHA-256 of
// each file of the shipped mod at that commit. The cloned_from field of mods-local/<mod>/mod.json
// names the same shipped mod ("name") and commit ("commit").
//
// The check hashes the files of defaults/mods/<shipped>/ again. A changed, new or removed file
// means that upstream changed the shipped mod and the local copy does not have the change yet:
// merge it by hand, then --update. The check also compares the record with each mod.json that has
// cloned_from. It calls no git, so it also runs on a plain copy of the tree.
//
// --update  Writes the entries of the named local mods again, and only these: the commit of
//           --commit (the full 40-character hash of the upstream commit that you merged) and the
//           hashes of the present files. It refuses, and writes nothing, unless the root is the top
//           folder of a git checkout, --commit names a commit of it, defaults/mods/<shipped>/ holds
//           exactly the files of that commit (no change, no untracked or ignored file), and
//           cloned_from of each named mod already names the shipped mod and that commit.
//           An entry that holds only "shipped" is a new one and gets its first hashes.
// --root    The repository root to read (default: the folder above scripts/).
//
// Exit status: 0 when the record matches (or --update wrote it), 1 when a shipped file changed,
// was added or was removed since the record, 2 when the guard cannot run: a bad argument, a
// missing or bad record, a record that disagrees with a mod.json, or a refused update.
// Messages name paths below the root only, and never quote the text of a file.
// Node standard library only.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const RECORD = "mods-local/UPSTREAM-BASES.json";
const LOCAL = "mods-local";
const SHIPPED = "defaults/mods";
const SELF = "node scripts/check-upstream-forks.mjs";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const COMMIT = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
// One part of a file path that the record can hold: not "." or "..", no "/", "\" or control character.
const PART = /^(?!\.\.?$)[^/\\\x00-\x1f\x7f]+$/;

class Refusal extends Error {}

function refuse(message) {
  throw new Refusal(message);
}

const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const own = (map, key) => Object.hasOwn(map, key);
const sha256 = data => createHash("sha256").update(data).digest("hex");
// A relative path below a shipped folder, with "/" between its parts and no drive letter.
const isFileKey = key => key.split("/").every(part => PART.test(part)) && !/^[A-Za-z]:/.test(key);

function parseArgs(argv) {
  const args = { root: fileURLToPath(new URL("..", import.meta.url)), update: false, commit: undefined, mods: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--update") args.update = true;
    else if (arg === "--root" || arg === "--commit") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) refuse(`${arg} needs a value`);
      args[arg.slice(2)] = value;
    } else if (arg.startsWith("-")) refuse(/^--?[a-z-]+$/.test(arg) ? `unknown argument: ${arg}` : "unexpected argument");
    else if (NAME.test(arg)) args.mods.push(arg);
    else refuse("unexpected argument: a local mod is named by its folder name in mods-local/");
  }
  if (!args.update) {
    if (args.commit !== undefined) refuse("--commit goes only with --update");
    if (args.mods.length) refuse("local mod names go only with --update");
  } else {
    if (!COMMIT.test(args.commit ?? "")) {
      refuse("--update needs --commit <the full 40-character hash of the upstream commit that you merged>");
    }
    if (!args.mods.length) {
      refuse("--update needs the name of each local mod that you merged, for example: --update --commit <hash> flat-tabs");
    }
  }
  args.mods = [...new Set(args.mods)];
  return args;
}

// The SHA-256 of each file below defaults/mods/<shipped>/, by its path in that folder with "/"
// between the parts, or null when the folder is gone. The map has no prototype, so a file named
// __proto__ is a key like any other.
function shippedFiles(root, shipped) {
  const where = `${SHIPPED}/${shipped}`;
  const dir = join(root, SHIPPED, shipped);
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    refuse(`cannot read ${where} (${error.code ?? error.name})`);
  }
  // readdirSync follows a link, so a link in place of the folder would pass as the folder.
  if (stat.isSymbolicLink()) refuse(`${where} is a link; the guard reads only a plain folder`);
  if (!stat.isDirectory()) refuse(`${where} is no folder`);
  const files = Object.create(null);
  const walk = rel => {
    const at = rel ? `${where}/${rel}` : where;
    let entries;
    try {
      entries = readdirSync(join(dir, rel), { withFileTypes: true });
    } catch (error) {
      refuse(`cannot read ${at} (${error.code ?? error.name})`);
    }
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (!isFileKey(path)) refuse(`a file in ${at} has a name that the record cannot hold`);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files[path] = sha256(readFileSync(join(dir, path)));
      else refuse(`${where}/${path} is no plain file or folder`);
    }
  };
  walk("");
  return files;
}

// The fixed message of a file that is no valid JSON: the error of JSON.parse can quote the file,
// so only the position goes out.
function invalidJson(file, error) {
  const at = /\bposition (\d+)/.exec(String(error?.message ?? ""));
  return `${file} is no valid JSON${at ? ` (at position ${at[1]})` : ""}`;
}

function readRecord(root, update) {
  let text;
  try {
    text = readFileSync(join(root, RECORD), "utf8");
  } catch (error) {
    refuse(`cannot read ${RECORD} (${error.code ?? error.name})`);
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch (error) {
    refuse(invalidJson(RECORD, error));
  }
  if (!isObject(record) || !Object.keys(record).length) refuse(`${RECORD} must map each local mod to its shipped base`);
  for (const [local, entry] of Object.entries(record)) {
    const at = `${RECORD}, entry "${NAME.test(local) ? local : "?"}"`;
    if (!NAME.test(local)) refuse(`${at}: the key must be the folder name of a local mod`);
    if (!isObject(entry) || !matches(NAME, entry.shipped)) refuse(`${at}: "shipped" must name a folder of ${SHIPPED}`);
    // An entry with only "shipped" is new: --update gives it its commit and hashes.
    if (entry.commit === undefined && entry.files === undefined) {
      if (update) continue;
      refuse(`${at}: a new entry has no hashes yet; run ${SELF} --update --commit <hash> ${local}`);
    }
    if (!matches(COMMIT, entry.commit)) refuse(`${at}: "commit" must be a full 40-character commit hash`);
    if (!isObject(entry.files)) refuse(`${at}: "files" must map each shipped file to its SHA-256`);
    for (const [file, hash] of Object.entries(entry.files)) {
      // Checked before any message can print the key.
      if (!isFileKey(file)) refuse(`${at}: a key of "files" is no relative path below ${SHIPPED}/${entry.shipped}`);
      if (!matches(HASH, hash)) refuse(`${at}: "files" must map each shipped file to its SHA-256`);
    }
  }
  return record;
}

// The cloned_from value of mods-local/<local>/mod.json, or undefined when the folder, its mod.json
// or the field is missing.
function clonedFrom(root, local) {
  const file = `${LOCAL}/${NAME.test(local) ? local : "?"}/mod.json`;
  let text;
  try {
    text = readFileSync(join(root, LOCAL, local, "mod.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    refuse(`cannot read ${file} (${error.code ?? error.name})`);
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    refuse(invalidJson(file, error));
  }
  return isObject(manifest) ? manifest.cloned_from : undefined;
}

// The cloned_from value of each local mod whose mod.json has one, by folder name.
function clones(root) {
  let names;
  try {
    names = readdirSync(join(root, LOCAL)).sort();
  } catch (error) {
    refuse(`cannot read ${LOCAL} (${error.code ?? error.name})`);
  }
  const found = new Map();
  for (const name of names) {
    // As in scripts/test-mods, a folder whose name starts with "_" (or ".") is no mod.
    if (name.startsWith("_") || name.startsWith(".")) continue;
    try {
      if (!statSync(join(root, LOCAL, name)).isDirectory()) continue;
    } catch (error) {
      if (error.code === "ENOENT") continue;
      refuse(`cannot read ${LOCAL}/${NAME.test(name) ? name : "?"} (${error.code ?? error.name})`);
    }
    if (!NAME.test(name)) {
      if (clonedFrom(root, name) !== undefined) refuse(`a folder of ${LOCAL} whose name the record cannot hold has cloned_from in its mod.json`);
      continue;
    }
    const from = clonedFrom(root, name);
    if (from !== undefined) found.set(name, from);
  }
  return found;
}

// One line for each local mod and field where the record and the mod.json files disagree.
function disagreements(record, found) {
  const lines = [];
  for (const local of found.keys()) {
    if (!own(record, local)) lines.push(`${LOCAL}/${local}/mod.json has cloned_from, and ${RECORD} has no entry "${local}"`);
  }
  for (const [local, { shipped, commit }] of Object.entries(record)) {
    const file = `${LOCAL}/${local}/mod.json`;
    if (!found.has(local)) {
      lines.push(`${RECORD} has an entry "${local}", and ${file} has no cloned_from`);
      continue;
    }
    const from = found.get(local);
    if (!isObject(from) || from.name !== shipped) {
      lines.push(`${file}: cloned_from.name is not "${shipped}", the shipped mod of its entry in the record`);
    }
    if (!isObject(from) || from.commit !== commit) {
      lines.push(`${file}: cloned_from.commit is not ${commit}, the commit of its entry in the record`);
    }
  }
  return lines;
}

function differences(recorded = {}, present) {
  const now = present ?? {};
  return [...new Set([...Object.keys(recorded), ...Object.keys(now)])].sort().flatMap(file => {
    if (!own(now, file)) return [[file, "removed"]];
    if (!own(recorded, file)) return [[file, "new"]];
    return recorded[file] === now[file] ? [] : [[file, "changed"]];
  });
}

function check({ root }) {
  const record = readRecord(root, false);
  const disagree = disagreements(record, clones(root));
  if (disagree.length) {
    console.error([
      `upstream-forks: ${RECORD} and the cloned_from fields of the local mods disagree:`,
      ...disagree.map(line => `  ${line}`),
      `Repair the record or the mod.json; this is no upstream change to merge.`,
    ].join("\n"));
    return 2;
  }
  let failed = 0;
  for (const [local, { shipped, commit, files }] of Object.entries(record)) {
    const present = shippedFiles(root, shipped);
    const diff = differences(files, present);
    if (!diff.length) continue;
    failed++;
    const where = `${SHIPPED}/${shipped}`;
    const lines = [`upstream-forks: mods-local/${local} is a copy of the shipped mod ${shipped}, merged at upstream commit ${commit}.`];
    if (present) {
      lines.push(
        "These shipped files differ from the record:",
        ...diff.map(([file, what]) => `  ${where}/${file}: ${what}`),
        `Next step: see the change with \`git diff ${commit} <new commit> -- ${where}\`, where <new commit> is the`,
        `upstream commit that you merged, and merge it into mods-local/${local} by hand. Set cloned_from.commit and`,
        `cloned_from.version in mods-local/${local}/mod.json, then run`,
        `\`${SELF} --update --commit <new commit> ${local}\`.`,
      );
    } else {
      lines.push(
        `The folder ${where} is gone: upstream renamed or removed the shipped mod.`,
        `Next step: decide by hand what happens to mods-local/${local}, then edit its pairing in ${RECORD} and in`,
        `mods-local/${local}/mod.json: set "shipped" and cloned_from.name to the new name, or remove the entry and cloned_from.`,
        `After a new name, set cloned_from.commit and cloned_from.version in mods-local/${local}/mod.json, then run`,
        `\`${SELF} --update --commit <new commit> ${local}\` to refresh the record, where <new commit> is`,
        "the upstream commit that you merged.",
      );
    }
    console.error(lines.join("\n"));
  }
  if (failed) return 1;
  console.log(`upstream-forks: the shipped bases of ${Object.keys(record).length} local mods match ${RECORD}`);
  return 0;
}

// Runs git in the root. The guard never prints what git prints.
function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
  });
  if (result.error) refuse(result.error.code === "ENOENT" ? "--update needs git, and git is not on PATH" : `cannot run git (${result.error.code ?? result.error.name})`);
  return result;
}

// --update hashes the working tree, so git must first show that the root is a checkout and that
// --commit names one of its commits.
function checkoutAt(root, commit) {
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  let same = false;
  try {
    same = top.status === 0 && realpathSync(top.stdout.trim()) === realpathSync(root);
  } catch {
    same = false;
  }
  if (!same) refuse("--update needs the top folder of a git checkout as the root, to compare the shipped files with --commit");
  const found = git(root, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]);
  if (found.status !== 0 || found.stdout.trim() !== commit) refuse(`--commit ${commit} names no commit of this checkout`);
}

// Refuses unless defaults/mods/<shipped>/ of the working tree holds exactly the files of the commit.
function sameAsCommit(root, commit, shipped) {
  const where = `${SHIPPED}/${shipped}`;
  const diff = git(root, ["diff", "--quiet", "--no-ext-diff", "--no-textconv", commit, "--", where]);
  if (diff.status === 1) {
    refuse(`${where} differs from commit ${commit}: merge that commit first, or name the commit that you merged`);
  }
  if (diff.status !== 0) refuse(`git cannot compare ${where} with commit ${commit}`);
  // Without an exclude option, --others lists the ignored files too.
  const others = git(root, ["ls-files", "--others", "-z", "--", where]);
  if (others.status !== 0) refuse(`git cannot list the files of ${where}`);
  if (others.stdout.length) refuse(`${where} holds a file that commit ${commit} does not have (an untracked or ignored file)`);
}

// The same value with the keys of each object sorted, so that the record diffs cleanly.
function sorted(value) {
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
}

function update({ root, commit, mods }) {
  const record = readRecord(root, true);
  for (const local of mods) {
    if (!own(record, local)) refuse(`${RECORD} has no entry "${local}"; add "${local}": { "shipped": "<shipped mod>" } first`);
  }
  checkoutAt(root, commit);
  const changed = [];
  // Every named mod is checked before the record is written, so a refusal writes nothing.
  for (const local of mods) {
    const entry = record[local];
    const file = `${LOCAL}/${local}/mod.json`;
    const from = clonedFrom(root, local);
    if (!isObject(from)) refuse(`${file} has no cloned_from; set its name to "${entry.shipped}" and its commit to ${commit} first`);
    if (from.name !== entry.shipped) refuse(`${file}: cloned_from.name is not "${entry.shipped}", the shipped mod of its entry; set it first`);
    if (from.commit !== commit) refuse(`${file}: cloned_from.commit is not ${commit}; set it to the commit that you merged first`);
    const present = shippedFiles(root, entry.shipped);
    if (!present) {
      refuse(`${SHIPPED}/${entry.shipped} is gone: decide by hand what happens to mods-local/${local}, and edit its pairing first`);
    }
    sameAsCommit(root, commit, entry.shipped);
    if (entry.commit === commit && entry.files && !differences(entry.files, present).length) continue;
    entry.commit = commit;
    entry.files = present;
    changed.push(local);
  }
  if (!changed.length) {
    console.log(`upstream-forks: the entries of ${mods.join(", ")} already hold commit ${commit}; ${RECORD} stays as it is`);
    return 0;
  }
  const path = join(root, RECORD);
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(sorted(record), null, 2)}\n`);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    refuse(`cannot write ${RECORD} (${error.code ?? error.name})`);
  }
  console.log(`upstream-forks: wrote ${RECORD}: commit ${commit} and new hashes for ${changed.join(", ")}`);
  return 0;
}

try {
  const args = parseArgs(process.argv.slice(2));
  process.exitCode = args.update ? update(args) : check(args);
} catch (error) {
  const message = error instanceof Refusal ? error.message : `unexpected error (${error.code ?? error.name})`;
  console.error(`upstream-forks: ${message}`);
  process.exitCode = 2;
}
