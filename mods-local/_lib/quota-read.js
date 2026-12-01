// Shared quota reader bridge: runs mods/_lib/quota_read.py on this machine or as program text
// (`python3 -I -c`) on another machine. Never called while checking() is true.
import { appHome, exec, readTextFile } from "herdr";
import { READER, readerFiles } from "./quota-sources.js";

const READ_TIMEOUT_MS = 10_000;

let cachedPath = null;
let cachedSource = null;

function localReaderPath() {
  return `${appHome()}/mods/_lib/${READER}`;
}

async function readerSource() {
  const path = localReaderPath();
  if (cachedSource === null || cachedPath !== path) {
    const text = await readTextFile(path);
    if (typeof text !== "string" || !text.trim()) return null;
    cachedPath = path;
    cachedSource = text;
  }
  return cachedSource;
}

/**
 * Reads the validated quota files on `machine` (null for this machine).
 * Returns the validated `files` map from `readerFiles()`, or undefined on error/incomplete answer
 * so callers keep their last known files (matching quota-meters).
 */
export async function readQuotaFiles({ machine = null, timeout = READ_TIMEOUT_MS } = {}) {
  try {
    let args;
    let options;
    if (machine) {
      const source = await readerSource();
      if (!source) return undefined;
      args = ["-I", "-c", source];
      options = { timeout, on: machine };
    } else {
      args = ["-I", localReaderPath()];
      options = { timeout };
    }
    const out = await exec("python3", args, options);
    return out?.code === 0 ? readerFiles(out.stdout) : undefined;
  } catch {
    return undefined;
  }
}
