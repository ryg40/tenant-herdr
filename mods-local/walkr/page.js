// The address of the private Compare page of a waiting session, from the
// Walkr server of this home via walkr_read.py (`page`), with the earlier app's address
// check (waiting/remote.rs, `page_address`). Pure: the caller gives the reader
// call. Nothing here starts a program or a server: when no server answers, the
// panel says so.
//
// The address is a capability URL: the path `/_walkr/compare/g/<secret>` is a
// secret of that server run (packages/walkr/src/compare-server.js, `page`).
// The agent token stays inside walkr_read.py and never enters JavaScript.
//
// One `Lookup` holds the deadline and the cancel state of a click.

import { isSessionId } from "./sessions.js";

/** The longest page address. */
export const ADDRESS_LIMIT = 2048;
const PAGE_PATH = /^\/_walkr\/compare\/g\/[0-9a-f]{1,256}$/;
const HOSTS = ["127.0.0.1:", "localhost:", "[::1]:"];
const LATE = { none: "late" };
/** The error of `lookupPage` for each reason of `findPage`. */
const ERRORS = {
  session: "id",
  missing: "not-running",
  stopped: "not-running",
  refused: "record-refused",
  invalid: "record-invalid",
  server: "other-server",
  "timed-out": "timed-out",
};

/**
 * The deadline and the cancel state of one lookup. Once the deadline passes,
 * `live()` cancels too.
 */
export class Lookup {
  constructor(ms, now = () => Date.now()) {
    this.now = now;
    this.end = now() + ms;
    this.cancelled = false;
  }

  /** Whether the lookup may go on: not cancelled, and before its deadline. */
  live() {
    if (!this.cancelled && this.now() >= this.end) this.cancel();
    return !this.cancelled;
  }

  /** The milliseconds left, 0 when it is over. */
  left() {
    return this.live() ? Math.max(0, this.end - this.now()) : 0;
  }

  cancel() {
    this.cancelled = true;
  }
}

/**
 * Whether `address` is a page address the earlier app opens: `http` on a loopback host
 * with a port and no user info, the page path, and the session ID as its
 * fragment (or no fragment without one), in at most 2,048 bytes.
 */
export function checkAddress(address, id) {
  if (typeof address !== "string" || address.length > ADDRESS_LIMIT || !/^[\x21-\x7e]+$/.test(address)) return false;
  if (!address.startsWith("http://")) return false;
  const rest = address.slice("http://".length);
  const host = HOSTS.find((name) => rest.startsWith(name));
  if (!host) return false;
  const after = rest.slice(host.length);
  const port = /^[0-9]{1,5}/.exec(after);
  if (!port || Number(port[0]) === 0 || Number(port[0]) > 65535) return false;
  const tail = after.slice(port[0].length);
  const hash = tail.indexOf("#");
  const path = hash < 0 ? tail : tail.slice(0, hash);
  const fragment = hash < 0 ? null : tail.slice(hash + 1);
  if (!PAGE_PATH.test(path)) return false;
  return id === null ? fragment === null : isSessionId(id) && fragment === id;
}

/**
 * The page of session `id` from the Walkr server of this home. `io` gives
 * `readPage(lookup)` (`pageOf`: `{ port, path }`, `{ none }` or `{ fault }`).
 *
 * Answers `{ url }`, or `{ none }`: "session" (not a session ID), "reader"
 * (with the reader's `fault`), "missing" (no record), "refused" (the reader
 * refused the record), "invalid" (not a record to trust), "stopped" (no
 * answer), "server" (another server, or no page), or "late" (the lookup
 * ended).
 */
export async function findPage(io, id, lookup) {
  if (!isSessionId(id)) return { none: "session" };
  if (!lookup.live()) return LATE;
  const read = await io.readPage(lookup);
  if (!lookup.live()) return LATE;
  if (read.fault) return { none: "reader", fault: read.fault };
  if (read.none) return { none: read.none };
  const { port, path } = read;
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return { none: "server" };
  if (typeof path !== "string" || !PAGE_PATH.test(path)) return { none: "server" };
  const url = `http://127.0.0.1:${port}${path}#${id}`;
  return checkAddress(url, id) ? { url } : { none: "server" };
}

/**
 * The page of waiting session `id` from the live Walkr server of this home.
 * Answers `{ url }` or `{ error }`: "timed-out", "not-running" (no record,
 * or its server does not answer), "record-refused", "record-invalid",
 * "other-server", "id", or a fault of the reader. No error names a part of
 * an address.
 */
export async function lookupPage(io, id, lookup) {
  const found = await findPage(io, id, lookup);
  if (!lookup.live() || found.none === "late") return { error: "timed-out" };
  if (found.url) return found;
  if (found.none === "reader") return { error: found.fault };
  return { error: ERRORS[found.none] ?? "failed" };
}
