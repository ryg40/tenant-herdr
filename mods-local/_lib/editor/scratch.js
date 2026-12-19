// scratch.js: shared scratch settings (`editor.scratch`), space file naming, and the
// `<dir>/snippets.json` store for persistent space scratch filenames. Pure (no import of
// "herdr" or "gpui-kit"), so mods and Node tests load this file directly.

/** Shared key holding `{ dir: "<absolute folder>" }`. */
export const SCRATCH_KEY = "editor.scratch";
export const STORE_VERSION = 1;
export const STORE_FILE = "snippets.json";
export const MAX_SLUG = 60;
export const CONFLICT_RETRIES = 6;

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const trimmed = (path) => String(path ?? "").replace(/\/+$/, "") || "/";
const isAbsolutePath = (path) => typeof path === "string" && /^\/[^\0\r\n]*$/.test(path);

/** Default scratch folder when `editor.scratch.dir` is unset or invalid. */
export function defaultScratchDir(appHome) {
  return `${trimmed(appHome)}/data/nvim-editor/scratch`;
}

/** Resolves the scratch directory from a shared `editor.scratch` value. */
export function scratchDirOf(value, appHome) {
  if (isObject(value) && isAbsolutePath(value.dir)) return trimmed(value.dir);
  return defaultScratchDir(appHome);
}

/** Reads the scratch directory from the app's `shared` accessor. */
export function readScratchDir(shared, appHome) {
  return scratchDirOf(shared(SCRATCH_KEY), appHome);
}

/** Path of `<dir>/snippets.json`. */
export function storePathOf(dir) {
  return `${trimmed(dir)}/${STORE_FILE}`;
}

/**
 * Normalizes a space name into the `<space>` slug of `scratch-<space>.md`:
 * lower case, runs outside `a-z`, `0-9`, `.`, `_` become `-`, leading/trailing `-` trimmed.
 */
export function scratchSlug(spaceName) {
  const raw = typeof spaceName === "string" ? spaceName.toLowerCase() : "";
  const cleaned = raw
    .replace(/[^a-z0-9._]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG)
    .replace(/-+$/g, "");
  if (!cleaned || /^\.+$/.test(cleaned)) return "space";
  return cleaned;
}

const SCRATCH_FILE_RE = /^scratch-([a-z0-9._](?:[a-z0-9._-]*[a-z0-9._])?)\.md$/;

const CHECK_SCRATCH_FILE_PY = `
import json, os, stat, sys
d, f = sys.argv[1], sys.argv[2]
rd = os.path.realpath(d)
if not os.path.isdir(rd):
    sys.stderr.write("Scratch folder is not a directory\\n")
    sys.exit(2)
p = os.path.join(rd, f)
try:
    ls = os.lstat(p)
except FileNotFoundError:
    print(json.dumps({"dir": rd, "path": p, "target": p}))
    sys.exit(0)
if stat.S_ISLNK(ls.st_mode):
    sys.stderr.write(f"{f} is a symlink\\n")
    sys.exit(3)
if not stat.S_ISREG(ls.st_mode):
    sys.stderr.write(f"{f} is not a regular file\\n")
    sys.exit(4)
if ls.st_nlink > 1:
    sys.stderr.write(f"{f} has multiple hard links\\n")
    sys.exit(5)
print(json.dumps({"dir": rd, "path": p, "target": p}))
`.trim();

/**
 * True when `file` follows the `scratch-<space>.md` naming rule:
 * single lowercase filename, valid slug, not all dots, <= 200 chars, never `snippets.json`.
 */
export function isSafeScratchFile(file) {
  if (typeof file !== "string" || file.length === 0 || file.length > 200) return false;
  if (file.toLowerCase() === STORE_FILE) return false;
  const match = SCRATCH_FILE_RE.exec(file);
  if (!match) return false;
  return !/^\.+$/.test(match[1]);
}

/** True when `targetPath` lies strictly inside `resolvedDir` (both absolute, already resolved). */
export function isPathInsideDir(targetPath, resolvedDir) {
  if (!isAbsolutePath(targetPath) || !isAbsolutePath(resolvedDir)) return false;
  const dir = trimmed(resolvedDir);
  if (dir === "/") return targetPath.startsWith("/") && targetPath.length > 1;
  return targetPath.startsWith(`${dir}/`);
}

/**
 * Verifies that `file` inside `dir` follows the scratch naming rule and is not a symbolic link,
 * a non-regular file, or a regular file with more than one hard link. A symbolic link for `dir`
 * itself stays allowed. Returns `{ ok: true, dir, path, target }` or `{ ok: false, error }`.
 */
export async function checkScratchFile(execFn, dir, file) {
  if (!isAbsolutePath(dir)) return { ok: false, error: "Invalid scratch directory" };
  if (!isSafeScratchFile(file)) return { ok: false, error: `Invalid scratch file name: ${file}` };
  let res;
  try {
    res = await execFn("python3", ["-I", "-c", CHECK_SCRATCH_FILE_PY, trimmed(dir), file]);
  } catch (error) {
    return { ok: false, error: `Could not validate scratch file ${file}: ${error?.message ?? error}` };
  }
  if (res?.code !== 0) {
    const detail = String(res?.stderr ?? "").trim() || `Validation failed for ${file}`;
    return { ok: false, error: detail };
  }
  let info;
  try {
    info = JSON.parse(String(res.stdout ?? ""));
  } catch {
    return { ok: false, error: `Invalid validation output for ${file}` };
  }
  if (!isObject(info) || !isAbsolutePath(info.dir) || !isAbsolutePath(info.path) || !isAbsolutePath(info.target)) {
    return { ok: false, error: `Incomplete validation output for ${file}` };
  }
  if (info.target !== info.path) {
    return { ok: false, error: `${file} is a symlink` };
  }
  if (!isPathInsideDir(info.target, info.dir)) {
    return { ok: false, error: `${file} resolves outside the resolved scratch folder` };
  }
  if (info.target.split("/").at(-1)?.toLowerCase() === STORE_FILE) {
    return { ok: false, error: `${file} resolves to ${STORE_FILE}` };
  }
  return { ok: true, dir: info.dir, path: info.path, target: info.target };
}

function keyPrefix6(spaceKey) {
  const clean = String(spaceKey ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 6)
    .replace(/-+$/, "");
  return clean || "space";
}

function keyHashTail(spaceKey) {
  const tail = String(spaceKey ?? "").toLowerCase().split("-").at(-1)?.replace(/[^a-z0-9]/g, "") ?? "";
  return tail || "alt";
}

/**
 * Chooses a unique `scratch-<space>.md` filename for one space.
 * On a clash with `usedFiles` (case-insensitive), appends `-<first 6 chars of spaceKey>`;
 * if that still clashes (two keys sharing a 6-char prefix), falls back to the key's hash tail
 * and then a numeric counter.
 */
export function chooseScratchFile({ spaceName, spaceKey, usedFiles = new Set() }) {
  const used = new Set([...usedFiles].map((f) => String(f).toLowerCase()));
  const slug = scratchSlug(spaceName);
  const base = `scratch-${slug}.md`;
  if (!used.has(base.toLowerCase())) return base;

  const withPrefix = `scratch-${slug}-${keyPrefix6(spaceKey)}.md`;
  if (!used.has(withPrefix.toLowerCase())) return withPrefix;

  const withTail = `scratch-${slug}-${keyHashTail(spaceKey)}.md`;
  if (!used.has(withTail.toLowerCase())) return withTail;

  for (let n = 2; n < 10_000; n += 1) {
    const candidate = `scratch-${slug}-${keyPrefix6(spaceKey)}-${n}.md`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `scratch-${slug}-${Date.now()}.md`;
}

function isConflictError(error) {
  const msg = String(error?.message ?? error ?? "");
  return /file changed (outside|while saving)|file exists|EEXIST|stale/i.test(msg);
}

/**
 * Ensures `<dir>/snippets.json` has a persistent `{ name, file }` record for `spaceKey`.
 * Uses `writeTextFile(path, text, expected)` with read-apply-write retries on conflict.
 * Never overwrites a file that is not valid JSON (or has an unexpected structure).
 *
 * Returns `{ ok: true, file, path, written }` or `{ ok: false, invalid, error }`.
 */
export async function ensureScratchEntry({ readTextFile, writeTextFile, dir, spaceKey, spaceName, checkFile }) {
  if (!isAbsolutePath(dir)) return { ok: false, invalid: false, error: "Invalid scratch directory" };
  if (typeof spaceKey !== "string" || !spaceKey) return { ok: false, invalid: false, error: "Invalid space key" };

  const cleanDir = trimmed(dir);
  const storePath = storePathOf(cleanDir);
  const displayName = typeof spaceName === "string" && spaceName.trim() ? spaceName.trim() : spaceKey;

  for (let attempt = 0; attempt < CONFLICT_RETRIES; attempt += 1) {
    let raw;
    try {
      raw = await readTextFile(storePath);
    } catch (error) {
      return { ok: false, invalid: false, error: `Could not read ${STORE_FILE}: ${error?.message ?? error}` };
    }

    let doc;
    if (raw === null) {
      doc = { v: STORE_VERSION, spaces: {} };
    } else {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { ok: false, invalid: true, error: `${storePath} is not valid JSON; kept unchanged.` };
      }
      if (!isObject(parsed) || (parsed.v !== undefined && parsed.v !== STORE_VERSION)
        || (parsed.spaces !== undefined && !isObject(parsed.spaces))) {
        return { ok: false, invalid: true, error: `${storePath} has an unsupported format; kept unchanged.` };
      }
      doc = { ...parsed, v: parsed.v ?? STORE_VERSION, spaces: { ...(parsed.spaces ?? {}) } };
    }

    const usedFiles = new Map();
    for (const [k, entry] of Object.entries(doc.spaces)) {
      if (!isObject(entry)) {
        return { ok: false, invalid: true, error: `${storePath} has an invalid space entry for ${k}; kept unchanged.` };
      }
      if (entry.file !== undefined) {
        if (!isSafeScratchFile(entry.file)) {
          return { ok: false, invalid: true, error: `${storePath} has an invalid scratch file for ${k}; kept unchanged.` };
        }
        const lower = entry.file.toLowerCase();
        if (usedFiles.has(lower)) {
          return { ok: false, invalid: true, error: `${storePath} assigns ${entry.file} to multiple spaces; kept unchanged.` };
        }
        usedFiles.set(lower, k);
      }
    }

    const existing = isObject(doc.spaces[spaceKey]) ? doc.spaces[spaceKey] : null;
    let chosenFile;
    let needsWrite = false;
    if (existing && existing.file !== undefined) {
      chosenFile = existing.file;
      if (existing.name !== displayName) {
        doc.spaces[spaceKey] = { ...existing, name: displayName };
        needsWrite = true;
      }
    } else {
      const otherFiles = new Set();
      for (const [lower, owner] of usedFiles) {
        if (owner !== spaceKey) otherFiles.add(lower);
      }
      chosenFile = chooseScratchFile({ spaceName: displayName, spaceKey, usedFiles: otherFiles });
      doc.spaces[spaceKey] = { ...(existing ?? {}), name: displayName, file: chosenFile };
      needsWrite = true;
    }

    let resolvedPath = `${cleanDir}/${chosenFile}`;
    if (typeof checkFile === "function") {
      const checked = await checkFile(cleanDir, chosenFile);
      if (!checked?.ok) {
        return { ok: false, invalid: false, error: checked?.error || `Invalid scratch file ${chosenFile}` };
      }
      if (isAbsolutePath(checked.path)) resolvedPath = checked.path;
      if (isAbsolutePath(checked.target) && isAbsolutePath(checked.dir)) {
        const prefix = checked.dir === "/" ? "/" : `${trimmed(checked.dir)}/`;
        if (checked.target.startsWith(prefix)) {
          const rel = checked.target.slice(prefix.length);
          if (!rel.includes("/")) {
            const targetOwner = usedFiles.get(rel.toLowerCase());
            if (targetOwner && targetOwner !== spaceKey) {
              return { ok: false, invalid: false, error: `${chosenFile} links to another space's scratch file` };
            }
          }
        }
      }
    }

    if (!needsWrite) {
      return { ok: true, file: chosenFile, path: resolvedPath, written: false };
    }

    const nextText = `${JSON.stringify(doc, null, 2)}\n`;
    if (nextText === raw) {
      return { ok: true, file: chosenFile, path: resolvedPath, written: false };
    }

    try {
      await writeTextFile(storePath, nextText, raw);
      return { ok: true, file: chosenFile, path: resolvedPath, written: true };
    } catch (error) {
      if (isConflictError(error) && attempt + 1 < CONFLICT_RETRIES) continue;
      return { ok: false, invalid: false, error: `Could not save ${STORE_FILE}: ${error?.message ?? error}` };
    }
  }

  return { ok: false, invalid: false, error: `Could not save ${STORE_FILE}: repeated conflicts` };
}

/** Formats a scratch save timestamp (epoch ms) as `"saved 1 s ago"` etc., or null. */
export function formatSavedAgo(savedAt, now = Date.now()) {
  if (!Number.isFinite(savedAt) || savedAt <= 0) return null;
  const sec = Math.max(0, Math.floor((now - savedAt) / 1000));
  if (sec < 1) return "saved now";
  if (sec < 60) return `saved ${sec} s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `saved ${min} m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `saved ${hr} h ago`;
  const days = Math.floor(hr / 24);
  return `saved ${days} d ago`;
}
