// CPU and memory on macOS from sysctl, vm_stat and iostat text. Pure (no herdr imports), so
// `node --test mods-local/overview/` loads it.

/** Exit code from MAC_STATS_SCRIPT when `uname -s` is not Darwin. */
export const NOT_DARWIN_CODE = 65;

/** Timeout (ms) for one macOS stats call (~1 s wall for `iostat -w 1`; under START_MS = 5 s). */
export const MAC_TIMEOUT_MS = 4000;

/** Longest macOS stats stdout parsed (characters); real output is ~2 KiB. */
export const MAC_STDOUT_LIMIT = 65536;

const SYSCTL_MARK = "---SYSCTL---";
const VM_STAT_MARK = "---VM_STAT---";
const IOSTAT_MARK = "---IOSTAT---";

/**
 * One POSIX sh command run through `exec("sh", ["-c", MAC_STATS_SCRIPT], opts)` on a Mac (local
 * or remote with `{ on: machine }`). Sets PATH so `/usr/sbin` (`sysctl`, `iostat`) resolves even
 * under a minimal Finder or SSH environment, and `LC_ALL=C` for stable output. Exits with
 * NOT_DARWIN_CODE on non-Darwin machines before running any macOS tool. Ends with `:` so one
 * failing tool still leaves the other section's output intact (parsed independently; no false 0).
 */
export const MAC_STATS_SCRIPT = [
  "PATH=/usr/sbin:/usr/bin:/bin",
  "export LC_ALL=C",
  `[ "$(uname -s)" = Darwin ] || exit ${NOT_DARWIN_CODE}`,
  `printf '%s\\n' '${SYSCTL_MARK}'`,
  "sysctl -n hw.memsize hw.pagesize 2>/dev/null",
  `printf '%s\\n' '${VM_STAT_MARK}'`,
  "vm_stat 2>/dev/null",
  `printf '%s\\n' '${IOSTAT_MARK}'`,
  "iostat -d -C -n 0 -c 2 -w 1 2>/dev/null",
  ":",
].join("\n");

/** Parse a non-negative base-10 integer string, or null. */
function uint(text) {
  if (typeof text !== "string" || !/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** `sysctl -n hw.memsize hw.pagesize` as `{ memsize, pagesize }` in bytes, or null. */
export function sysctlMemory(text) {
  if (typeof text !== "string") return null;
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 2) return null;
  const memsize = uint(lines[0]);
  const pagesize = uint(lines[1]);
  if (!memsize || !pagesize) return null;
  return { memsize, pagesize };
}

/**
 * macOS memory from `sysctl -n hw.memsize hw.pagesize` and `vm_stat` as `{ used, total }` in
 * bytes, or null.
 *
 * Counts `(Anonymous pages - Pages purgeable) + Pages wired down + Pages occupied by compressor`:
 * Activity Monitor's Memory Used (App Memory + Wired Memory + Compressed). Leaving out reclaimable
 * `File-backed pages` and `Pages purgeable` matches Linux's `MemTotal - MemAvailable` semantics
 * and avoids counting active file cache as used or missing inactive anonymous app pages.
 * Uses `vm_stat`'s reported page size when present (the unit of its counters), else `hw.pagesize`.
 */
export function macMemory(sysctlText, vmStatText) {
  const sys = sysctlMemory(sysctlText);
  if (!sys || typeof vmStatText !== "string" || !vmStatText) return null;
  let pageSize = sys.pagesize;
  const headerSize = vmStatText.match(/\(page size of (\d+) bytes\)/);
  if (headerSize) {
    const parsed = uint(headerSize[1]);
    if (!parsed) return null;
    pageSize = parsed;
  }
  const pages = (label) => {
    const m = vmStatText.match(new RegExp(`^${label}:\\s+(\\d+)\\.?\\s*$`, "m"));
    return m ? uint(m[1]) : null;
  };
  const anonymous = pages("Anonymous pages");
  const purgeable = pages("Pages purgeable");
  const wired = pages("Pages wired down");
  const compressed = pages("Pages occupied by compressor");
  if (anonymous === null || purgeable === null || wired === null || compressed === null) return null;
  const app = Math.max(0, anonymous - purgeable);
  const used = (app + wired + compressed) * pageSize;
  if (!Number.isSafeInteger(used) || used < 0 || used > sys.memsize) return null;
  return { used, total: sys.memsize };
}

/**
 * macOS CPU busy % across all cores from `iostat -d -C -n 0 -c 2 -w 1` (or full `iostat -c 2 -w 1`)
 * text, or null. Requires at least two data samples after the `us sy id` header and uses the last
 * sample (the first is averaged since boot).
 */
export function iostatCpuPercent(text) {
  if (typeof text !== "string" || !text) return null;
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let headIdx = -1;
  let col = -1;
  for (let i = 0; i < lines.length; i++) {
    const cols = lines[i].split(/\s+/);
    for (let j = 0; j + 2 < cols.length; j++) {
      if (cols[j] === "us" && cols[j + 1] === "sy" && cols[j + 2] === "id") {
        headIdx = i;
        col = j;
        break;
      }
    }
    if (headIdx >= 0) break;
  }
  if (headIdx < 0) return null;
  const rows = [];
  for (let i = headIdx + 1; i < lines.length; i++) {
    const cols = lines[i].split(/\s+/);
    if (cols.length < col + 3) continue;
    if (!cols.every((tok) => /^\d+(?:\.\d+)?$/.test(tok))) continue;
    rows.push(cols);
  }
  // Row 0 is since boot; need at least one interval sample after it.
  if (rows.length < 2) return null;
  const sample = rows[rows.length - 1];
  const us = uint(sample[col]);
  const sy = uint(sample[col + 1]);
  const id = uint(sample[col + 2]);
  if (us === null || sy === null || id === null || us > 100 || sy > 100 || id > 100) return null;
  const sum = us + sy + id;
  if (sum < 95 || sum > 105) return null;
  return Math.max(0, Math.min(100, 100 - id));
}

/**
 * Parse `{ code, stdout, stderr }` from `exec("sh", ["-c", MAC_STATS_SCRIPT], opts)`.
 * `darwin` is true on a confirmed Darwin reply, false when `uname -s` exited with NOT_DARWIN_CODE,
 * and null on any other error or truncated reply. `cpu` and `mem` are parsed independently.
 */
export function parseMacStats(result) {
  if (!result || typeof result.code !== "number") return { darwin: null, cpu: null, mem: null };
  if (result.code === NOT_DARWIN_CODE) return { darwin: false, cpu: null, mem: null };
  if (result.code !== 0 || typeof result.stdout !== "string" || result.stdout.length > MAC_STDOUT_LIMIT) {
    return { darwin: null, cpu: null, mem: null };
  }
  const lines = result.stdout.split(/\r?\n/);
  const sIdx = lines.indexOf(SYSCTL_MARK);
  const vIdx = sIdx >= 0 ? lines.indexOf(VM_STAT_MARK, sIdx + 1) : -1;
  const iIdx = vIdx >= 0 ? lines.indexOf(IOSTAT_MARK, vIdx + 1) : -1;
  if (sIdx < 0 || vIdx < 0 || iIdx < 0) return { darwin: null, cpu: null, mem: null };
  const sysctlText = lines.slice(sIdx + 1, vIdx).join("\n");
  const vmStatText = lines.slice(vIdx + 1, iIdx).join("\n");
  const iostatText = lines.slice(iIdx + 1).join("\n");
  return {
    darwin: true,
    cpu: iostatCpuPercent(iostatText),
    mem: macMemory(sysctlText, vmStatText),
  };
}

/** True when `exec("sh", ...)` rejected because POSIX `sh` could not be found/started on the host. */
export function missingShError(err) {
  const msg = String(err?.message ?? err ?? "");
  return msg.startsWith("cannot start sh:") || msg.startsWith("cannot run sh:");
}
