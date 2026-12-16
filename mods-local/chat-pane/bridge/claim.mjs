// The claim of one question by one answer of `question.answer`, for every bridge process of this
// user: a file made with an exclusive create before the first key. Another stream, or the same one
// after a reconnect, finds the file and sends no key. The claim stays after a partial or uncertain
// send; only a refusal that proves that no key went out removes it. A claim older than
// CLAIM_MAX_AGE_MS is stale: one later answer can take it over.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync,
  unlinkSync, writeSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

// Far longer than one answer takes (its keys, then ANSWER_WAIT_MS of handlers.mjs).
export const CLAIM_MAX_AGE_MS = 10 * 60_000;
// At most 2 remote chat streams run at once per user.
export const MAX_REMOTE_SLOTS = 2;
// An unreadable or empty slot file older than this is treated as abandoned.
const EMPTY_SLOT_STALE_MS = 10_000;

const uidNow = () => process.getuid?.();

/**
 * The folder of the claims, the same for each process of the user whatever its environment or
 * login state: `<home of the user>/.local/state/herdr-app-claims/question-claims`. The home comes
 * from the user database, not from `$HOME`; no runtime folder, as it comes and goes with logins.
 */
export function claimFolder({ home = null } = {}) {
  let base = home;
  try {
    base ??= userInfo().homedir;
  } catch {
    base = null;
  }
  return join(base || "/nonexistent", ".local", "state", "herdr-app-claims", "question-claims");
}

// A folder of this user, no link, with no group or other bits.
function privateDir(path) {
  const info = lstatSync(path);
  const uid = uidNow();
  return info.isDirectory() && (uid === undefined || info.uid === uid) && (info.mode & 0o077) === 0;
}

// The folder of the claims and its parent: made with mode 0700 when missing; each is a folder of
// this user, no link, with no group or other bits. Then no one else can rename or replace a claim.
function privateFolder(path) {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return privateDir(dirname(path)) && privateDir(path);
  } catch {
    return false;
  }
}

/** The name of the claim file of one question: a hash, so no part of a key names a path. */
export function claimName({ instanceKey, session, item }) {
  return `${createHash("sha256").update(JSON.stringify([instanceKey, session, item])).digest("hex")}.claim`;
}

// The start time of a process, or null: with the PID, it names one process, also after its PID is
// used again. Linux: field 22 of /proc/<pid>/stat. macOS has no /proc: the start as `ps` prints it
// (to the second) in the C locale and UTC, so two reads give the same text; one short `ps` each.
function startOf(pid) {
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC0" }, stdio: ["ignore", "pipe", "ignore"], timeout: 2_000,
      });
      return out.trim().replace(/\s+/g, " ") || null;
    } catch {
      return null;
    }
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

// The PID and start time of this process, read at its first mark.
let self = null;
const selfMark = () => (self ??= { pid: process.pid, start: startOf(process.pid) });

// True when the process of a mark is gone: no process with its PID, or one with another start time.
// A mark without a start time (an older version wrote it) holds while its PID runs. `starts`: the
// start times read so far in one walk of the marks, so that a PID is read once.
function gone({ pid, start }, starts = new Map()) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") return true;
  }
  if (start == null) return false;
  if (!starts.has(pid)) starts.set(pid, startOf(pid));
  const now = starts.get(pid);
  return now !== null && now !== start;
}

// Codes of `linkSync` on a file system without hard links.
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

// Makes `path` with `fields` and the PID and start time of this process: written to a private
// temporary file first, then a hard link to `path`, which fails when `path` is there (exclusive
// like O_EXCL), so it is never visible without them. Its inode, or null when it is there already.
// A file system without hard links gets an exclusive create of `path`, then the write: a reader
// treats a young empty or unreadable file as held.
function create(path, fields) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const text = `${JSON.stringify({ ...selfMark(), ...fields })}\n`;
  const write = (target) => {
    const fd = openSync(target, flags, 0o600);
    try {
      writeSync(fd, text);
      return fstatSync(fd).ino;
    } catch (error) {
      // This process made `target` just now: no one else can hold it yet.
      try {
        unlinkSync(target);
      } catch {
        // Gone already.
      }
      throw error;
    } finally {
      closeSync(fd);
    }
  };
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const ino = write(temp);
    try {
      linkSync(temp, path);
    } catch (error) {
      if (!NO_HARD_LINKS.has(error?.code)) throw error;
      return write(path);
    }
    return ino;
  } catch (error) {
    if (error?.code === "EEXIST") return null;
    throw error;
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Gone already.
    }
  }
}

function readMark(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

// Takes over a stale claim file: one taker for each claim file (inode and time), by an exclusive
// create of a takeover mark. A mark whose process is gone, or older than `maxAge`, holds nothing:
// the next mark of the same claim file is tried, with no limit (marks are never removed, so a live
// one is never removed). A young mark that cannot be read holds. True when the stale file is gone.
function takeOver(path, now, maxAge) {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    return error?.code === "ENOENT";
  }
  if (!info.isFile() || now - info.mtimeMs < maxAge) return false;
  const stem = `${path}.${info.ino}-${Math.trunc(info.mtimeMs)}.takeover`;
  const starts = new Map();
  for (let n = 0; ; n += 1) {
    const mark = `${stem}.${n}`;
    if (create(mark, { at: now }) !== null) break;
    const other = readMark(mark);
    let age = 0;
    try {
      age = now - lstatSync(mark).mtimeMs;
    } catch {
      age = 0;
    }
    // A taker that runs now (or one whose mark cannot be read): it takes the claim file.
    if ((other === null || !gone(other, starts)) && age < maxAge) return false;
  }
  try {
    const again = lstatSync(path);
    if (again.ino !== info.ino || again.mtimeMs !== info.mtimeMs) return false;
    unlinkSync(path);
    return true;
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

/**
 * Claims one question: { claim } with `claim.held()` (the claim file is still this one: the same
 * inode and token) and `claim.release()` (only when no key went out), or { reason }: "taken"
 * (another answer holds it) or "no_folder" (no private folder for claims).
 * `key`: { instanceKey, session, item }.
 */
export function claimQuestion(key, { folder = claimFolder(), now = Date.now(), maxAge = CLAIM_MAX_AGE_MS } = {}) {
  if (!privateFolder(folder)) return { reason: "no_folder" };
  const path = join(folder, claimName(key));
  const token = randomUUID();
  let ino;
  try {
    ino = create(path, { at: now, token });
    if (ino === null && takeOver(path, now, maxAge)) ino = create(path, { at: now, token });
  } catch {
    return { reason: "no_folder" };
  }
  if (ino === null) return { reason: "taken" };
  const held = () => {
    try {
      return lstatSync(path).ino === ino && readMark(path)?.token === token;
    } catch {
      return false;
    }
  };
  return {
    claim: {
      path,
      held,
      // Only while the claim file is still this one: a claim of another answer is never touched.
      // Then it moves the claim file aside (atomic) and checks it again; a claim of another answer
      // that came in place in between is linked back, not deleted.
      release() {
        if (!held()) return;
        const aside = `${path}.${token}.release`;
        try {
          renameSync(path, aside);
        } catch {
          return;
        }
        try {
          if (lstatSync(aside).ino !== ino || readMark(aside)?.token !== token) linkSync(aside, path);
        } catch {
          // A new claim is there already: the other owner sees it lost its claim.
        } finally {
          try {
            unlinkSync(aside);
          } catch {
            // Gone already.
          }
        }
      },
    },
  };
}

/**
 * The folder of the remote stream slot files: test override `HERDR_CHAT_REMOTE_SLOTS_DIR` when set
 * (must be an absolute path; a non-absolute value returns `/nonexistent` so tests never fall back
 * to the real state folder), else `<home of the user>/.local/state/herdr-app-claims/remote-streams`.
 */
export function remoteSlotFolder({ home = null, env = process.env } = {}) {
  const override = typeof env?.HERDR_CHAT_REMOTE_SLOTS_DIR === "string" ? env.HERDR_CHAT_REMOTE_SLOTS_DIR.trim() : "";
  if (override) return isAbsolute(override) ? override : "/nonexistent";
  let base = home;
  try {
    base ??= userInfo().homedir;
  } catch {
    base = null;
  }
  return join(base || "/nonexistent", ".local", "state", "herdr-app-claims", "remote-streams");
}

function reclaimStaleSlot(path, now) {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    return error?.code === "ENOENT";
  }
  if (!info.isFile()) return false;
  const holder = readMark(path);
  const starts = new Map();
  const stale = holder !== null ? gone(holder, starts) : now - info.mtimeMs >= EMPTY_SLOT_STALE_MS;
  if (!stale) return false;
  const stem = `${path}.${info.ino}-${Math.trunc(info.mtimeMs)}.takeover`;
  let mark = null;
  for (let n = 0; ; n += 1) {
    const candidate = `${stem}.${n}`;
    if (create(candidate, { at: now }) !== null) {
      mark = candidate;
      break;
    }
    const other = readMark(candidate);
    let age = 0;
    try {
      age = now - lstatSync(candidate).mtimeMs;
    } catch {
      age = 0;
    }
    if ((other === null || !gone(other, starts)) && age < EMPTY_SLOT_STALE_MS) return false;
  }
  try {
    const again = lstatSync(path);
    if (again.ino !== info.ino || again.mtimeMs !== info.mtimeMs) return false;
    if (holder !== null && readMark(path)?.token !== holder.token) return false;
    unlinkSync(path);
    return true;
  } catch (error) {
    return error?.code === "ENOENT";
  } finally {
    if (mark) {
      try {
        unlinkSync(mark);
      } catch {
        // Gone already.
      }
    }
  }
}

/**
 * Acquires one of at most `maxSlots` remote stream slots for this user: { slot } with
 * `slot.held()` and `slot.release()`, or { reason }: "busy" or "no_folder".
 */
export function acquireRemoteSlot({
  folder = remoteSlotFolder(),
  maxSlots = MAX_REMOTE_SLOTS,
  now = Date.now(),
} = {}) {
  if (!privateFolder(folder)) return { reason: "no_folder" };
  const token = randomUUID();
  for (let i = 0; i < maxSlots; i += 1) {
    const path = join(folder, `slot-${i}.lock`);
    let ino;
    try {
      ino = create(path, { at: now, token });
      if (ino === null && reclaimStaleSlot(path, now)) ino = create(path, { at: now, token });
    } catch {
      return { reason: "no_folder" };
    }
    if (ino === null) continue;
    const held = () => {
      try {
        return lstatSync(path).ino === ino && readMark(path)?.token === token;
      } catch {
        return false;
      }
    };
    let released = false;
    return {
      slot: {
        path,
        held,
        release() {
          if (released) return;
          released = true;
          if (!held()) return;
          const aside = `${path}.${token}.release`;
          try {
            renameSync(path, aside);
          } catch {
            return;
          }
          try {
            if (lstatSync(aside).ino !== ino || readMark(aside)?.token !== token) linkSync(aside, path);
          } catch {
            // A new holder is there already.
          } finally {
            try {
              unlinkSync(aside);
            } catch {
              // Gone already.
            }
          }
        },
      },
    };
  }
  return { reason: "busy" };
}
