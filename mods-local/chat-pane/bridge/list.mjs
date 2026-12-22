// The mode `list`: the live terminals and their chat, as one document of the chat stream contract.
import { isLiveTerminal, splitAddress } from "../../_lib/chat-target.js";
import { newestUnansweredToolCall } from "../../_lib/transcript.js";
import { lineId } from "./fit.mjs";
import { allTerminals } from "./hc.mjs";
import { stopPrograms } from "./host.mjs";
import {
  fallbackRequest, permissionRequestFromRecord, piLeaseMs, questionRequestFromCall, questionRequestFromRecord,
  readErrState, readPermissionSpool, selectPermissionRecord, selectQuestionRecord,
} from "./requests.mjs";
import { SessionReader, verifySession } from "./session.mjs";
import { spaceName, spaceNames } from "./spaces.mjs";
import { appTerminal, chatTarget, coordinatorLinks, listEntry, remotePiCoordinator } from "./terminals.mjs";

// The list ends within this time after its start: below the 5 s that servr gives the mode `list`.
const LIST_MS = 4_000;
// The list waits this long, from the start of its reads, for the reads that give only `updated_at`.
const AGE_MS = 1_000;
// The most readers that run at one time. The start of each one holds the bridge for a moment, so a
// list with many rows must not start them all at once.
const READERS = 8;

// The reader finds the session file of the record, as the stream needs it for `can_send`.
const sessionFileFound = (res) => res.ok === true && typeof res.path === "string" && res.guessed === false;

// The last change of that file, or null: only for a session that the record of the terminal names.
const changedAt = (res) => (sessionFileFound(res) && Number.isSafeInteger(res.mtime_ms) && res.mtime_ms > 0 ? res.mtime_ms : null);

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
  let ageTimer;
  let open = true;
  let doc;
  // The rows of a question record: the index of the row, the lease of the record on the local clock
  // (as RequestTracker.sync maps it), and the line that the row gives when the lease has passed.
  const leases = [];
  try {
    live = (await allTerminals({ signal })).filter(isLiveTerminal).map(appTerminal);
    const terminals = live.map((terminal) => listEntry(terminal));
    // The links need each live row of the snapshot, and no other read.
    coordinatorLinks(live).forEach((link, i) => { terminals[i].coordinator = link; });
    // A row can send only when the session file of its record is found in time (no_session_file of `hello`).
    const found = terminals.map(() => false);
    const updated = terminals.map(() => null);
    // The rows that can have `updated_at`: a record on this machine, or of a coordinator on another one.
    // The state of the terminal does not count.
    const dated = terminals.map((entry, i) => entry.can_send || (entry.chat === "record" && remotePiCoordinator(live[i])));
    const reqs = terminals.map(() => []);
    const reqState = terminals.map(() => "current");
    const blockedQ = [];
    const verifyQ = [];
    terminals.forEach((entry, i) => {
      const k = entry.state === "blocked" ? entry.kind : null;
      if (k === "auth") { reqs[i] = [fallbackRequest("auth", live[i], null)]; if (entry.can_send) verifyQ.push(i); }
      else if (k === "permission") {
        if (entry.chat === "record") { reqState[i] = "unknown"; blockedQ.push(i); }
        else reqs[i] = [fallbackRequest("permission", live[i], null)];
      } else if (k === "question") {
        if (entry.chat !== "none") { reqState[i] = "unknown"; blockedQ.push(i); }
        else reqs[i] = [fallbackRequest("question", live[i], null)];
      } else if (entry.can_send) verifyQ.push(i);
    });
    const waiting = [...blockedQ, ...verifyQ];
    // The rows that no other read covers: the read is only for `updated_at`.
    const ageOnly = [...dated.keys()].filter((i) => dated[i] && !waiting.includes(i));
    const inspect = async (i) => {
      const terminal = live[i];
      const entry = terminals[i];
      const target = chatTarget(terminal);
      const k = entry.state === "blocked" ? entry.kind : null;
      if (k === "question") {
        const reader = new SessionReader();
        let part = { found: false, guessed: true, more: false };
        let ran = false;
        for (let n = 0; n < 20 && open && performance.now() < until; n += 1) {
          ran = true;
          const res = await reader.read(target, false);
          part = reader.take(res);
          updated[i] = changedAt(res);
          if (!open || part.error || !part.more) break;
        }
        if (!open || !ran || part.more) return;
        if (part.error) { reqState[i] = readErrState(part.error); return; }
        const verified = entry.chat === "record" && part.found && !part.guessed;
        found[i] = entry.can_send && verified;
        const sid = verified ? target.recordTitle : null;
        const call = newestUnansweredToolCall(reader.parser.turns);
        const asked = call?.question?.state === "pending";
        // Use the same record, call checks and lease as RequestTracker.sync.
        let recordReq = null;
        let leaseMs = null;
        if (asked && sid && (target.agent === "pi" || target.agent === "claude")) {
          const left = Math.floor(until - performance.now());
          if (left <= 0) return;
          const spool = await readPermissionSpool({ machine: entry.machine, terminal: splitAddress(terminal.address).bare, session: sid, kind: "question", agent: target.agent, timeoutMs: left });
          if (!open) return;
          if (!spool.ok && target.agent === "pi") { reqState[i] = spool.state; return; }
          const rec = spool.ok && selectQuestionRecord(spool.records, { call, nowMs: spool.nowMs });
          // The `hook` line of the stream: a sendable row, or a Pi coordinator of another machine (a read-only stream).
          const hook = found[i] || (entry.machine !== null && remotePiCoordinator(terminal, target));
          recordReq = rec ? questionRequestFromRecord(rec, sid, lineId(call.itemKey), { hook }) : null;
          if (recordReq) leaseMs = piLeaseMs(spool, rec);
        }
        const line = asked
          ? questionRequestFromCall(call, terminal, sid, { canKeys: found[i] && target.agent === "claude" })
          : fallbackRequest("question", terminal, sid);
        if (recordReq) leases.push({ i, leaseMs, line });
        reqs[i] = [recordReq ?? line];
        reqState[i] = "current";
      } else if (k === "permission") {
        const res = await verifySession(target);
        if (!open) return;
        if (!res.ok) { reqState[i] = readErrState(res.error); return; }
        const verified = sessionFileFound(res);
        updated[i] = changedAt(res);
        found[i] = entry.can_send && verified;
        if (!verified) { reqs[i] = [fallbackRequest("permission", terminal, null)]; reqState[i] = "current"; return; }
        const left = Math.floor(until - performance.now());
        if (left <= 0) return;
        const spool = await readPermissionSpool({ machine: entry.machine, terminal: splitAddress(terminal.address).bare, session: target.recordTitle, timeoutMs: left });
        if (!open) return;
        if (!spool.ok) { reqState[i] = spool.state; return; }
        const rec = selectPermissionRecord(spool.records, { createdMs: terminal.created_ms, nowMs: spool.nowMs });
        reqs[i] = [rec
          ? permissionRequestFromRecord(rec, terminal, target.recordTitle, { canHook: found[i] && target.agent === "claude", nowMs: spool.nowMs })
          : fallbackRequest("permission", terminal, target.recordTitle)];
        reqState[i] = "current";
      } else {
        const res = await verifySession(target);
        if (!open) return;
        const ok = sessionFileFound(res);
        updated[i] = changedAt(res);
        found[i] = entry.can_send && ok;
        if (k === "auth" && found[i]) reqs[i] = [fallbackRequest("auth", terminal, target.recordTitle)];
      }
    };
    const work = async (queue) => {
      // No reader starts after the time is over.
      while (open && queue.length > 0 && performance.now() < until) {
        const i = queue.shift();
        await inspect(i).catch(() => { found[i] = false; });
      }
    };
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, Math.max(0, until - performance.now()));
      signal?.addEventListener("abort", resolve, { once: true });
    });
    const ageLate = new Promise((resolve) => { ageTimer = setTimeout(resolve, AGE_MS); });
    const readers = Array.from({ length: READERS }, () => work(waiting));
    // A reader with no other row left takes the rows that need only their time.
    const ages = readers.map((reader) => reader.then(() => work(ageOnly)));
    await Promise.race([Promise.all(readers), late]);
    // A name counts when its source gives it, also when its child has not ended yet.
    await Promise.race([names.answered, late]);
    await Promise.race([Promise.all(ages), ageLate, late]);
    signal?.throwIfAborted();
    const spaces = names.current();
    terminals.forEach((entry, i) => {
      entry.can_send = found[i];
      entry.updated_at = dated[i] ? updated[i] : null;
      entry.space = spaceName(live[i], spaces);
      entry.requests = reqs[i];
      entry.requests_state = reqState[i];
    });
    doc = { v: 1, terminals };
  } finally {
    open = false;
    clearTimeout(timer);
    clearTimeout(ageTimer);
    signal?.removeEventListener("abort", stopAll);
    // A read that did not end in time: each one ends, and the list waits until it has. The caller
    // checks the stop again after this wait.
    stopNames.abort();
    await Promise.all([stopPrograms(), names.done]);
  }
  // A record can expire while the list waits for other rows, the names and the end of each read: its
  // row then gives the line of an expired record.
  const now = performance.now();
  for (const { i, leaseMs, line } of leases) if (leaseMs <= now) doc.terminals[i].requests = [line];
  return doc;
}
