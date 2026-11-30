// The transport of the panel: one WebSocket to one local address, one A2UI message per text frame,
// and a reconnect after each close. Pure: the socket comes from the `connect` function that the
// caller gives (WebSocket.connect in the mod, a stand-in in a test), and the waits from `sleep`.
import { clipLine } from "./surfaces.js";

export const DEFAULT_ADDRESS = "ws://127.0.0.1:18765/a2ui";
/** The waits before the next try, in ms: the first, the second, and each one after. */
export const BACKOFF = Object.freeze([2000, 5000, 15000]);
const HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const ADDRESS_CHARS = 2048;

/**
 * The address guard of this proof: `ws://` on 127.0.0.1, localhost or [::1] only, with no user
 * name, password or fragment. The host is compared after URL parsing (its canonical form), so
 * `WS://LOCALHOST` passes as localhost. Returns `{ ok: true, url }` or `{ ok: false, error }`.
 */
export function checkAddress(value) {
  const refused = (why) => ({ ok: false, error: clipLine(`The address is refused: ${why} This proof connects only to ws:// on 127.0.0.1, localhost or [::1].`) });
  if (typeof value !== "string" || value === "" || value.length > ADDRESS_CHARS) return refused("it is not a text of 1 to 2048 characters.");
  // An empty fragment ("/#") parses to an empty hash: the delimiter itself is refused.
  if (value.includes("#")) return refused("it has a fragment.");
  let url;
  try { url = new URL(value); } catch { return refused("it is not an absolute URL."); }
  if (url.protocol !== "ws:") return refused(`the scheme is ${url.protocol.slice(0, 20)}.`);
  if (!HOSTS.has(url.hostname)) return refused("the host is not this computer.");
  if (url.username !== "" || url.password !== "") return refused("it has a user name or a password.");
  return { ok: true, url: url.href };
}

/**
 * How the panel starts. In a check, `{ kind: "sample" }`, and no prop is read. Else the `address`
 * prop of this copy of the mod (`readProps()` gives the copy's props) goes through the guard:
 * `{ kind: "connect", url }` or `{ kind: "refused", error }`. The default address stands in only
 * when the prop is absent; a present value of any type goes through the guard.
 */
export function startOf(isChecking, readProps) {
  if (isChecking) return { kind: "sample" };
  const given = readProps();
  const present = given !== null && typeof given === "object" && Object.hasOwn(given, "address");
  const address = checkAddress(present ? given.address : DEFAULT_ADDRESS);
  return address.ok ? { kind: "connect", url: address.url } : { kind: "refused", error: address.error };
}

// A reason is never empty: a failure that says nothing is still a failure.
const reasonOf = (error) => clipLine(String(error?.message ?? error ?? "") || "unknown error");
/** The longest wait, in ms, for a socket to confirm its close; without that, no new connection starts. */
export const CLOSE_DEADLINE = 5000;
// The exact texts of gpui-shell for a socket whose actor has ended (vendor/gpui-kit/crates/shell/src/engine/quickjs/
// standard/websocket.rs): a command to a socket that is gone (:318), and the error of a close that the actor ran, after
// which it ends (:337 and :339, operation_error; :369-382). Any other refusal (a full command queue, :315) leaves it open.
const gone = (text) => text === "WebSocket connection is closed" || text === "WebSocket close timed out" || text.startsWith("WebSocket close failed: ");

// Closes one socket once: each later call gets the same promise, which never rejects. Rule: a close is confirmed only
// when close() resolves or rejects with an exact host text of gone(); any other outcome is `{ closed: false, reason }`.
function closer(socket) {
  let done = null;
  return () => (done ??= (async () => {
    try {
      await socket.close();
      return { closed: true };
    } catch (error) {
      return gone(typeof error?.message === "string" ? error.message : "") ? { closed: true } : { closed: false, reason: reasonOf(error) };
    }
  })());
}

// Races one close/retirement wait against CLOSE_DEADLINE from `useDeadline`, cancelling the timer
// when `work` wins. A deadline that cannot be set or that fails is an unknown outcome, so not confirmed.
async function bounded(work, useDeadline) {
  const timeout = { closed: false, reason: `the socket did not confirm its close within ${CLOSE_DEADLINE / 1000} s.` };
  const unknown = { closed: false, reason: "the deadline of the close failed, so its end is not known." };
  let late = null;
  try { late = useDeadline(CLOSE_DEADLINE); } catch { /* unknown */ }
  const end = late ? await Promise.race([work, Promise.resolve(late).then(() => timeout, () => unknown)]) : unknown;
  try { late?.cancel?.(); } catch { /* the deadline then ends on its own */ }
  return end;
}

/**
 * One connection at a time to one address, with a reconnect after each close: 2 s, then 5 s,
 * then 15 s. A connection that gave at least one frame starts the waits again at 2 s.
 * `connect(url)` gives a socket with `read()`, `write(text)` and `close()`, as gpui-shell's
 * WebSocket.connect does.
 *
 * `run(hooks)` runs until `stop()`, once per link. The hooks belong to the task that runs it (the
 * mod keeps no `cx`): `sleep(ms)` for the waits; `deadline(ms)`, a promise that resolves after
 * `ms` and may have a `cancel()`, for the close of a socket (CLOSE_DEADLINE; without it, the close
 * has no deadline); `onState(state)` with `{ kind: "connecting" | "connected" | "closed" |
 * "failed" | "stopped", reason?, wait? }`; `onOpen()` when a socket opens, before its first
 * frame; and `onFrame(data)` for each frame, a text or bytes, in order. The read loop always keeps
 * one read pending: the socket of gpui-shell closes when 8 unread messages wait. Each connection
 * owns its socket from the open hook to the last frame: an error of a hook ends the connection,
 * and that socket is closed before the next connect. A close that is not confirmed may leave the
 * socket open: then the loop ends with "failed", and no new connection starts.
 */
export class Link {
  constructor(url, { connect }) {
    this.url = url;
    this.connect = connect;
    /** The connection whose socket is open, closing or not confirmed closed, `{ socket, live, close, retired, closed }`, or null. */
    this.current = null;
    /** The in-flight dial promise while `connect()` is pending, or null. */
    this.dialing = null;
    this.stopped = false;
    this.ran = false;
    this.deadline = () => new Promise(() => {});
    this.state = { kind: "connecting" };
  }

  async run({ sleep, deadline = () => new Promise(() => {}), onState = () => {}, onOpen = () => {}, onFrame = () => {} }) {
    // One loop per link: a second one could open a socket beside one that may still be open.
    if (this.ran) return;
    this.ran = true;
    this.deadline = deadline;
    const set = (state) => {
      this.state = state;
      try { onState(state); } catch { /* a defect of the view: the loop goes on */ }
    };
    let tries = 0, failed = null;
    while (!this.stopped) {
      set({ kind: "connecting" });
      let reason = "the connection closed.";
      const attempt = (async () => {
        try {
          return { socket: await this.connect(this.url), error: null };
        } catch (error) {
          return { socket: null, error };
        }
      })();
      // Track the in-flight dial so stop() waits for it and closes any late socket, even if a hot
      // reload strands this run() task before the await resumes.
      let dial = null;
      dial = attempt.then((result) => {
        const open = result.socket ? { socket: result.socket, live: !this.stopped, close: closer(result.socket), retired: null, closed: false } : null;
        if (this.dialing === dial) this.dialing = null;
        if (open) {
          this.current = open;
          if (this.stopped) {
            open.close().then((end) => {
              if (end.closed) {
                open.closed = true;
                if (this.current === open) this.current = null;
              }
            });
          }
        }
        return { open, error: result.error };
      });
      this.dialing = dial;
      const dialed = await dial;
      if (dialed.error) reason = reasonOf(dialed.error);
      if (dialed.open) {
        const open = dialed.open;
        let frames = 0;
        try {
          if (this.stopped) break;
          set({ kind: "connected" });
          onOpen();
          for (;;) {
            const data = await open.socket.read();
            if (this.stopped) break;
            frames += 1;
            onFrame(data);
          }
        } catch (error) {
          reason = reasonOf(error);
        } finally {
          const end = await this.retire(open);
          if (!end.closed) failed = end;
        }
        if (failed) break;
        if (frames > 0) tries = 0;
      }
      if (this.stopped) break;
      const wait = BACKOFF[Math.min(tries, BACKOFF.length - 1)];
      tries += 1;
      set({ kind: "closed", reason, wait });
      await sleep(wait);
    }
    set(failed ? { kind: "failed", reason: failed.reason } : { kind: "stopped" });
  }

  /**
   * The bounded end of one connection, raced with CLOSE_DEADLINE. The close starts first.
   * When `deadline` is given (e.g. from a hot-reloaded view whose own `cx` is live), it races the
   * shared close promise with that fresh deadline instead of an earlier build's stranded timer.
   * Only a confirmed close lets the connection go from `current`.
   */
  retire(open, deadline = null) {
    open.live = false;
    if (open.closed) return Promise.resolve({ closed: true });
    const run = async () => {
      const end = await bounded(open.close(), deadline ?? this.deadline);
      if (end.closed) {
        open.closed = true;
        if (this.current === open) this.current = null;
      }
      return end;
    };
    return deadline ? run() : (open.retired ??= run());
  }

  /** Sends one message as one text frame. Returns `{ ok }` or `{ ok: false, error }`. */
  async send(message) {
    const open = this.current;
    if (this.stopped || !open?.live) return { ok: false, error: "Not sent: the connection is closed." };
    try {
      await open.socket.write(JSON.stringify(message));
      return { ok: true };
    } catch (error) {
      return { ok: false, error: clipLine(`Not sent: ${reasonOf(error)}`) };
    }
  }

  /**
   * Stops the loop. Returns the bounded end of any connection that is open, closing, not confirmed
   * closed, or still dialing (raced with `deadline ?? this.deadline`), or `{ closed: true }`.
   */
  stop(deadline = null) {
    this.stopped = true;
    if (this.current) return this.retire(this.current, deadline);
    const dial = this.dialing;
    if (!dial) return Promise.resolve({ closed: true });
    const work = dial.then((dialed) => {
      if (!dialed.open) return { closed: true };
      dialed.open.live = false;
      return dialed.open.close().then((end) => {
        if (end.closed) {
          dialed.open.closed = true;
          if (this.current === dialed.open) this.current = null;
        }
        return end;
      });
    });
    return bounded(work, deadline ?? this.deadline);
  }
}
