// The read of one session file, with the rules of the read loop of chat-pane/main.js (pollOnce).
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { readTranscript } from "../../_lib/chat-read.js";
import { TranscriptParser } from "../../_lib/transcript.js";

// The most bytes of the start of a session file that the session check of chat_read.py reads: lines
// while it has read less than its limit of 65,536 bytes, each line at most that limit.
const HEAD_BYTES = 2 * 65_536;

/** The verify-only read of the session of `target`, as the chat view does it before a send. */
export function verifySession(target) {
  return readTranscript({ ...target, address: target.bare, verifyOnly: true });
}

export class SessionReader {
  #parser = new TranscriptParser();
  #path = null;
  #fileId = null;
  #offset = 0;

  get parser() {
    return this.#parser;
  }

  /** The verify-only read of the session of `target` (verifySession). */
  verify(target) {
    return verifySession(target);
  }

  /** The session file of the reads before: { path, fileId }, each null before the first one. */
  get file() {
    return { path: this.#path, fileId: this.#fileId };
  }

  /** The bytes of that file that the reads before took. */
  get offset() {
    return this.#offset;
  }

  /**
   * `file` ({ path, fileId }) is the file of the reads before, and it is on disk now, as one open file
   * shows it: the same device and inode as the reader gives them (file_id), not shorter than the part
   * that the reads took (a file that starts again in place keeps its inode), and the same start as
   * the verify-only read gave as `head` ({ bytes, sha256 }: the lines up to the one that names the
   * session). An append passes; a session header that changed in place fails, and so does a missing
   * `head`. The bridge reads only this machine.
   */
  onDisk(file, head) {
    if (this.#fileId === null || file.path !== this.#path || file.fileId !== this.#fileId) return false;
    const { bytes, sha256 } = head ?? {};
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > HEAD_BYTES || typeof sha256 !== "string") return false;
    let fd = null;
    try {
      // No wait for a writer if another kind of file took the place: a session file is a regular file.
      fd = openSync(this.#path, constants.O_RDONLY | constants.O_NONBLOCK);
      const info = fstatSync(fd, { bigint: true });
      if (`${info.dev}:${info.ino}` !== this.#fileId || info.size < BigInt(Math.max(this.#offset, bytes))) return false;
      const start = Buffer.alloc(bytes);
      let got = 0;
      while (got < bytes) {
        const n = readSync(fd, start, got, bytes - got, got);
        if (n === 0) break;
        got += n;
      }
      return got === bytes && createHash("sha256").update(start).digest("hex") === sha256;
    } catch {
      return false;
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  /**
   * The size of `file` ({ path, fileId }) on disk now, from one open file (as onDisk), or null when
   * it is not the file of the reads before or cannot be read.
   */
  sizeOnDisk(file) {
    if (this.#fileId === null || file.path !== this.#path || file.fileId !== this.#fileId) return null;
    let fd = null;
    try {
      fd = openSync(this.#path, constants.O_RDONLY | constants.O_NONBLOCK);
      const info = fstatSync(fd, { bigint: true });
      if (`${info.dev}:${info.ino}` !== this.#fileId || info.size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      return Number(info.size);
    } catch {
      return null;
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  /**
   * Checks whether `file` ({ path, fileId }) is still the session file of the reads before, with
   * the same `head` ({ bytes, sha256 }) and valid size (at least `offset`, or equal to `offset`
   * when `exactSize` is true). Local terminals check one open file on disk (onDisk / sizeOnDisk);
   * remote terminals run one fresh verify-only read through `verify()` (`hc exec --on <machine>`).
   * Returns null when valid, else "unread" (remote read failed or timed out), "changed", or "unread_lines".
   */
  async checkFile(target, file, head, { exactSize = false } = {}) {
    if (this.#fileId === null || file?.path !== this.#path || file?.fileId !== this.#fileId) {
      return "changed";
    }
    const { bytes, sha256 } = head ?? {};
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > HEAD_BYTES || typeof sha256 !== "string") {
      return "changed";
    }
    if (!target?.machine) {
      if (!this.onDisk(file, head)) return "changed";
      if (!exactSize) return null;
      const size = this.sizeOnDisk(file);
      if (size === null) return "changed";
      return size === this.#offset ? null : "unread_lines";
    }
    let res;
    try {
      const verifyTarget = target.agent === "claude" ? { ...target, claudePath: this.#path } : target;
      res = await this.verify(verifyTarget);
    } catch {
      return "unread";
    }
    if (!res?.ok) return "unread";
    if (
      res.guessed !== false
      || res.path !== this.#path
      || res.file_id !== this.#fileId
      || typeof res.size !== "number"
      || !Number.isFinite(res.size)
      || res.size < Math.max(this.#offset, bytes)
      || !res.head
      || res.head.bytes !== bytes
      || res.head.sha256 !== sha256
    ) {
      return "changed";
    }
    if (exactSize && res.size !== this.#offset) return "unread_lines";
    return null;
  }

  /**
   * Reads the next part of the session of `target` (of resolveBoundTarget, "ready"), for take(). It
   * changes nothing here. `ended`: the terminal has ended, so no agent runs that a guess could start
   * from, and the read takes the file that the guess found. The reader does not check that file then:
   * this read gives no line unless it is the file of the reads before (see #sameFile).
   */
  async read(target, ended = false) {
    const file = ended && target.recordTitle === null ? this.#path : null;
    const res = await readTranscript({
      ...target, file, address: target.bare, path: this.#path, fileId: this.#fileId, offset: this.#offset,
    });
    if (file === null || !res.ok || this.#sameFile(res)) return res;
    // Standard error only, as the texts of the reader. It names no path.
    console.error("The last read is not of the session file of the reads before: it gives no line.");
    return { ok: true, path: this.#path, file_id: this.#fileId, offset: this.#offset, eof: true, lines: [] };
  }

  // The read was of the file that the reads before took: the same device and inode, as the reader
  // takes them from the file that it opened and read, and not shorter (the reader starts it again then).
  #sameFile(res) {
    return res.path === this.#path && res.file_id === this.#fileId && this.#fileId !== null && !res.reset;
  }

  /**
   * Takes the result of the last read().
   * - { error }: the read failed, and nothing changed.
   * - { found, guessed, replaced, more }: `found` is false with no session file. `replaced`: the file
   *   is another one than before, or it starts again, so the parser started again too. `more`: one
   *   more part can be there.
   */
  take(res) {
    if (!res.ok) return { error: String(res.error ?? "The read of the session failed.") };
    const replaced = Boolean(res.reset)
      || (this.#path !== null && res.path !== this.#path)
      || (this.#fileId !== null && typeof res.file_id === "string" && res.file_id !== this.#fileId);
    if (replaced) this.#parser.reset();
    this.#path = res.path ?? null;
    this.#fileId = typeof res.file_id === "string" ? res.file_id : null;
    this.#offset = this.#path !== null && typeof res.offset === "number" ? res.offset : 0;
    const lines = Array.isArray(res.lines) ? res.lines : [];
    this.#parser.pushLines(lines);
    return {
      found: this.#path !== null,
      // A reader without the field counts as a guess.
      guessed: res.guessed !== false,
      replaced,
      more: !res.eof && lines.length > 0,
    };
  }
}
