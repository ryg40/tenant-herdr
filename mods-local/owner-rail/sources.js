// The link of an owner rail with two or more producers (`props.sources`): one Link of transport.js
// for each producer socket, which the Rail sees as one link. Each surface gets a rail ID that names
// its source (`<tag>:<surface ID>`, rail.js `sourcedId`), so two producers that send the same
// surface ID make two cards, and each action goes back on the socket of the producer that sent its
// card, with the surface ID of that producer. No import from "herdr", so `node --test` tests it.
import { A2UI_LIMITS } from "../_lib/a2ui/a2ui-core.js";
import { clipLine } from "../_lib/a2ui/surfaces.js";
import { Link } from "../_lib/a2ui/transport.js";
import { sourceTag, sourcedId, toSourcedId } from "./rail.js";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const reasonOf = (error) => clipLine(String(error?.message ?? error ?? "") || "unknown error");

/**
 * The frame `data` of the source `tag`, with the surface ID of each message as a rail ID. A frame
 * that is no JSON text, or is longer than the frame limit, stays as it is: the rail refuses it.
 * An empty surface ID stays empty too, so the rail refuses it as on a rail with one source.
 */
export function tagFrame(data, tag) {
  if (typeof data !== "string" || data.length > A2UI_LIMITS.bytes) return data;
  let parsed;
  try { parsed = JSON.parse(data); } catch { return data; }
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!isObject(message)) continue;
    for (const [kind, body] of Object.entries(message)) {
      if (kind !== "version" && isObject(body) && typeof body.surfaceId === "string" && body.surfaceId !== "") {
        body.surfaceId = toSourcedId(tag, body.surfaceId);
      }
    }
  }
  return JSON.stringify(parsed);
}

// The bounded end of one stop, never a rejection.
function stopOne(link, deadline) {
  try {
    return Promise.resolve(link.stop(deadline)).then(
      (end) => end ?? { closed: true },
      (error) => ({ closed: false, reason: reasonOf(error) }),
    );
  } catch (error) {
    return Promise.resolve({ closed: false, reason: reasonOf(error) });
  }
}

/**
 * One Link for each source `{ url, machine }`, with the members of a Link that the Rail uses:
 * `url`, `state`, `stopped`, `current`, `run(hooks)`, `send(message)` and `stop(deadline)`.
 *
 * `run` runs the links of all sources and ends when each has ended. The Rail sees one state:
 * - "connected" from the first socket that opens (then `onOpen`), while any socket is open. A
 *   source that opens later adds its surfaces with its frames.
 * - When a socket closes while another stays open, `onDrop(test)` asks the Rail to drop the
 *   surfaces of that source only (`test(railId)` is true for them).
 * - When no socket is open, the state of the last source that changed, or "failed" when one
 *   source failed.
 * - A source fails when the close of its socket is not confirmed (transport.js): its link opens no
 *   new socket. Then the other sources stop too (one whose close is not confirmed fails too), and
 *   "failed" comes when none is open, so Connect anyway of the Rail opens every source again. The
 *   run ends with "failed".
 */
export class SourcesLink {
  constructor(sources, { connect }) {
    this.parts = sources.map((source) => ({
      tag: sourceTag(source.machine),
      link: new Link(source.url, { connect }),
      state: { kind: "connecting" },
    }));
    this.url = this.parts[0]?.link.url ?? null;
    this.stopped = false;
    this.ran = false;
    // True from the "connected" given to the Rail until a state that is not "connected".
    this.up = false;
    this.state = { kind: "connecting" };
    // Set by run(): ends the wait of the run after stop() (see run).
    this.onStop = null;
  }

  /** An open, closing or unconfirmed connection of a source, or null when no source has one. */
  get current() {
    for (const part of this.parts) {
      if (part.link.current) return part.link.current;
    }
    return null;
  }

  async run({
    sleep,
    deadline = () => new Promise(() => {}),
    onState = () => {},
    onOpen = () => {},
    onFrame = () => {},
    onDrop = () => {},
  } = {}) {
    if (this.ran) return;
    this.ran = true;
    const tell = (hook, value) => {
      try { hook(value); } catch { /* a defect of the view: the loops go on */ }
    };
    let failed = null;
    const failing = new Promise((resolve) => { failed = resolve; });
    const set = (state) => {
      this.state = state;
      tell(onState, state);
      // "failed" comes when no socket is open: each source has ended its read or failed, or opens
      // no new socket after its wait. So the run ends now, and does not wait for that wait.
      if (state.kind === "failed") failed();
    };
    const change = (part, state) => {
      const wasOpen = part.state.kind === "connected";
      part.state = state;
      // "connected" is told with the open hook of the socket, below.
      if (state.kind === "connected") return;
      if (state.kind === "failed" && !this.stopped) {
        // The link fails: it sends no more, and each other source stops. A source whose close is
        // not confirmed fails too, so the Rail gets "failed" and its Connect anyway.
        this.stopped = true;
        for (const other of this.parts) {
          if (other === part) continue;
          stopOne(other.link, null).then((end) => {
            if (end.closed !== true) change(other, { kind: "failed", reason: end.reason });
          });
        }
      }
      if (this.parts.some((p) => p.state.kind === "connected")) {
        if (wasOpen && this.up) tell(onDrop, (railId) => sourcedId(railId)?.tag === part.tag);
        return;
      }
      this.up = false;
      set(this.parts.find((p) => p.state.kind === "failed")?.state ?? state);
    };
    const ends = this.parts.map((part) => part.link.run({
      sleep,
      deadline,
      onState: (state) => change(part, state),
      onOpen: () => {
        if (this.up) return;
        this.up = true;
        set({ kind: "connected" });
        tell(onOpen);
      },
      onFrame: (data) => tell(onFrame, tagFrame(data, part.tag)),
    }).then(() => {}, () => {}));
    // After stop(), the run ends when each source that had a connection then has ended its run (its
    // pending read settles with the close), as the Rail waits for the run of one Link only while it
    // has a connection. A source that waits between connections ends later, on its own.
    let stopped = null;
    const stopping = new Promise((resolve) => { stopped = resolve; });
    this.onStop = () => stopped(this.parts.map((part, i) => (part.link.current ? ends[i] : null)));
    if (this.stopped) this.onStop();
    await Promise.race([Promise.all(ends), stopping.then((open) => Promise.all(open)), failing]);
  }

  /**
   * Sends a Button action on the socket of the source that its rail ID names, with the surface ID
   * of that producer. Never on another socket. Returns `{ ok }` or `{ ok: false, error }`.
   */
  async send(message) {
    const from = sourcedId(message?.action?.surfaceId);
    const part = from ? this.parts.find((p) => p.tag === from.tag) : null;
    if (!part) return { ok: false, error: "Not sent: no source of this rail sent this card." };
    if (this.stopped) return { ok: false, error: "Not sent: the connection is closed." };
    return part.link.send({ ...message, action: { ...message.action, surfaceId: from.id } });
  }

  /**
   * Stops each source. `{ closed: true }` when each close is confirmed, else the first end that is
   * not confirmed.
   */
  stop(deadline = null) {
    this.stopped = true;
    const ends = this.parts.map((part) => stopOne(part.link, deadline));
    try { this.onStop?.(); } catch { /* the run then ends with its sources */ }
    return Promise.all(ends).then((list) => list.find((end) => end?.closed !== true) ?? { closed: true });
  }
}
