// The mode `list`: the live terminals and their chat, as one document of the chat stream contract.
import { isLiveTerminal } from "../../_lib/chat-target.js";
import { allTerminals } from "./hc.mjs";
import { stopPrograms } from "./host.mjs";
import { verifySession } from "./session.mjs";
import { spaceName, spaceNames } from "./spaces.mjs";
import { appTerminal, chatTarget, listEntry } from "./terminals.mjs";

// The list ends within this time after its start: below the 5 s that servr gives the mode `list`.
const LIST_MS = 4_000;
// The most readers that run at one time. The start of each one holds the bridge for a moment, so a
// list with many rows must not start them all at once.
const READERS = 8;

// The reader finds the session file of the record, as the stream needs it for `can_send`.
async function sessionFileFound(terminal) {
  const res = await verifySession(chatTarget(terminal));
  return res.ok === true && typeof res.path === "string" && res.guessed === false;
}

/** The document of the mode `list`. When `signal` aborts, it stops each read and rejects with its reason. */
export async function listDocument({ signal } = {}) {
  // A stop that came before the list started: no read starts.
  signal?.throwIfAborted();
  const until = performance.now() + LIST_MS;
  // The names of the spaces come at the same time as the terminals (spaces.mjs). Their reads end with
  // the list; at its end the list takes the names that came, else the label `where`.
  const stopNames = new AbortController();
  const stopAll = () => stopNames.abort();
  signal?.addEventListener("abort", stopAll, { once: true });
  const names = spaceNames({ signal: stopNames.signal });
  let live;
  let timer;
  let open = true;
  try {
    live = (await allTerminals({ signal })).filter(isLiveTerminal).map(appTerminal);
    const terminals = live.map((terminal) => listEntry(terminal));
    // A row can send only when the session file of its record is found in time (no_session_file of `hello`).
    const found = terminals.map(() => false);
    const waiting = terminals.flatMap((entry, i) => (entry.can_send ? [i] : []));
    const work = async () => {
      // No reader starts after the time is over.
      while (open && waiting.length > 0 && performance.now() < until) {
        const i = waiting.shift();
        found[i] = await sessionFileFound(live[i]).catch(() => false);
      }
    };
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, Math.max(0, until - performance.now()));
      signal?.addEventListener("abort", resolve, { once: true });
    });
    await Promise.race([Promise.all(Array.from({ length: READERS }, work)), late]);
    // A name counts when its source gives it, also when its child has not ended yet.
    await Promise.race([names.answered, late]);
    signal?.throwIfAborted();
    const spaces = names.current();
    terminals.forEach((entry, i) => {
      entry.can_send = found[i];
      entry.space = spaceName(live[i], spaces);
    });
    return { v: 1, terminals };
  } finally {
    open = false;
    clearTimeout(timer);
    signal?.removeEventListener("abort", stopAll);
    // A read that did not end in time: each one ends, and the list waits until it has. The caller
    // checks the stop again after this wait.
    stopNames.abort();
    await Promise.all([stopPrograms(), names.done]);
  }
}
