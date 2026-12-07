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

import { isSessionId, validIdentity } from "./sessions.js";

/** The longest page address. */
export const ADDRESS_LIMIT = 2048;
const PAGE_PATH = /^\/_walkr\/compare\/g\/[0-9a-f]{1,256}$/;
const HOSTS = ["127.0.0.1:", "localhost:", "[::1]:"];
const PUBLIC_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const PUBLIC_ORIGIN = new RegExp(`^https://(${PUBLIC_LABEL}(?:\\.${PUBLIC_LABEL})*)(?::([1-9][0-9]{0,4}))?$`);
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
 * Whether `origin` is `http://` on a loopback host (`127.0.0.1`, `localhost`,
 * `[::1]`) with a valid port (1–65535, no leading zero) and no path, query,
 * fragment or user info. Returns `origin`, or null.
 */
export function loopbackOrigin(origin) {
  if (typeof origin !== "string" || origin.length > ADDRESS_LIMIT || !/^[\x21-\x7e]+$/.test(origin)) return null;
  if (!origin.startsWith("http://")) return null;
  const rest = origin.slice("http://".length);
  const host = HOSTS.find((name) => rest.startsWith(name));
  if (!host) return null;
  const port = rest.slice(host.length);
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return null;
  return origin;
}

/**
 * `value` in lower case when it fits the servr publicOrigin rule (`https://NAME`
 * or `https://NAME:PORT`, DNS name, no IP address, no localhost/.localhost, port
 * 1–65535 and not 443, no path/query/fragment/user info), else null.
 */
export function checkPublicOrigin(value) {
  if (typeof value !== "string" || value.length > ADDRESS_LIMIT || !/^[\x21-\x7e]+$/.test(value)) return null;
  const lower = value.toLowerCase();
  const match = PUBLIC_ORIGIN.exec(lower);
  if (!match) return null;
  const [, name, port] = match;
  const last = name.slice(name.lastIndexOf(".") + 1);
  if (
    name.length > 253
    || /^(?:[0-9]+|0x[0-9a-f]*)$/.test(last)
    || name === "localhost"
    || name.endsWith(".localhost")
    || (port && (Number(port) > 65535 || port === "443"))
  ) return null;
  return lower;
}

/**
 * The configured forward origin for `machine` from the block's `props.forwards`
 * map: `{ origin }` when valid loopback `http://`, `{ invalid: true }` when a
 * value is present for `machine` but invalid, or `{ none: true }` when absent.
 */
export function forwardOf(given, machine) {
  if (!given || typeof given !== "object" || Array.isArray(given)) return { none: true };
  if (typeof machine !== "string" || !machine) return { none: true };
  const forwards = given.forwards;
  if (!forwards || typeof forwards !== "object" || Array.isArray(forwards)) return { none: true };
  if (!Object.hasOwn(forwards, machine)) return { none: true };
  const raw = forwards[machine];
  if (raw === undefined || raw === null) return { none: true };
  const origin = loopbackOrigin(raw);
  return origin ? { origin } : { invalid: true };
}

/** Whether two server identity records from `route` and `probe` are valid and equal. */
export function sameIdentity(a, b) {
  const left = validIdentity(a), right = validIdentity(b);
  if (!left || !right) return false;
  return left.port === right.port
    && left.pid === right.pid
    && left.uid === right.uid
    && left.schema === right.schema
    && left.modules.length === right.modules.length
    && left.modules.every((name, i) => name === right.modules[i]);
}

/**
 * Whether `address` is a page address the earlier app opens: `http` on a loopback host
 * with a port and no user info, the page path, and the session ID as its
 * fragment (or no fragment without one), in at most 2,048 bytes.
 */
export function checkAddress(address, id) {
  if (typeof address !== "string" || address.length > ADDRESS_LIMIT || !/^[\x21-\x7e]+$/.test(address)) return false;
  const slash = address.indexOf("/", "http://".length);
  if (slash < 0 || !loopbackOrigin(address.slice(0, slash))) return false;
  const tail = address.slice(slash);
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

/**
 * The page of waiting session `id` on another machine.
 * Route order:
 *   1. Valid configured public origin on that machine (invalid/refused stops, never falls back).
 *   2. Configured loopback `http://` forward in `props.forwards`, proven against the remote
 *      machine's server identity facts via `probeForward` (no grant or page path sent).
 *   3. Otherwise an error naming the cause.
 * `io.readPage(lookup)` runs on the remote machine only after a route is chosen and proven.
 */
export async function lookupRemotePage(io, id, lookup, { forward = { none: true } } = {}) {
  if (!isSessionId(id)) return { error: "id" };
  if (!lookup.live()) return { error: "timed-out" };
  const route = await io.readRoute(lookup);
  if (!lookup.live()) return { error: "timed-out" };
  if (route.fault) return { error: route.fault };

  let origin = null;
  let isPublic = false;

  if (route.public.state === "invalid") return { error: "public-invalid" };
  if (route.public.state === "refused") return { error: "public-refused" };
  if (route.public.state === "ok") {
    origin = checkPublicOrigin(route.public.origin);
    if (!origin) return { error: "public-invalid" };
    isPublic = true;
  } else {
    if (forward?.invalid) return { error: "forward-invalid" };
    if (!forward?.origin) return { error: "no-route" };
    origin = forward.origin;
    const identities = Array.isArray(route.identities) ? route.identities : [];
    if (identities.length === 0) return { error: "not-running" };
    let matched = false;
    for (const expected of identities) {
      if (!lookup.live()) return { error: "timed-out" };
      const probed = await io.probeForward(origin, expected.port, lookup);
      if (!lookup.live()) return { error: "timed-out" };
      if (probed.fault) return { error: probed.fault };
      if (probed.none === "stopped") return { error: "forward-stopped" };
      if (probed.none === "timed-out") return { error: "timed-out" };
      if (probed.none === "invalid") return { error: "forward-invalid" };
      if (probed.identity && sameIdentity(expected, probed.identity)) {
        matched = true;
        break;
      }
    }
    if (!matched) return { error: "forward-other" };
  }

  // Only after a route is chosen (and proven, for a forward) ask the remote machine for the page grant.
  if (!lookup.live()) return { error: "timed-out" };
  const read = await io.readPage(lookup);
  if (!lookup.live()) return { error: "timed-out" };
  if (read.fault) return { error: read.fault };
  if (read.none) return { error: ERRORS[read.none] ?? "failed" };
  const { port, path } = read;
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return { error: "other-server" };
  if (typeof path !== "string" || !PAGE_PATH.test(path)) return { error: "other-server" };
  const url = `${origin}${path}#${id}`;
  if (isPublic) return url.length <= ADDRESS_LIMIT ? { url } : { error: "other-server" };
  return checkAddress(url, id) ? { url } : { error: "other-server" };
}
