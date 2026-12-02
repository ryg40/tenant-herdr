// The mode `list`: the live terminals and their chat, as one document of the chat stream contract.
import { isLiveTerminal } from "../../_lib/chat-target.js";
import { allTerminals } from "./hc.mjs";
import { stopPrograms } from "./host.mjs";
import { verifySession } from "./session.mjs";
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

export async function listDocument() {
  const until = performance.now() + LIST_MS;
  const live = (await allTerminals()).filter(isLiveTerminal).map(appTerminal);
  const terminals = live.map((terminal) => listEntry(terminal));
  // A row can send only when the session file of its record is found in time (no_session_file of `hello`).
  const found = terminals.map(() => false);
  const waiting = terminals.flatMap((entry, i) => (entry.can_send ? [i] : []));
  let open = true;
  const work = async () => {
    // No reader starts after the time is over.
    while (open && waiting.length > 0 && performance.now() < until) {
      const i = waiting.shift();
      found[i] = await sessionFileFound(live[i]).catch(() => false);
    }
  };
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, Math.max(0, until - performance.now()));
  });
  try {
    await Promise.race([Promise.all(Array.from({ length: READERS }, work)), late]);
  } finally {
    open = false;
    clearTimeout(timer);
    // A read that did not end in time.
    stopPrograms();
  }
  terminals.forEach((entry, i) => {
    entry.can_send = found[i];
  });
  return { v: 1, terminals };
}
