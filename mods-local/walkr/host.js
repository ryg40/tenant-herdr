// What the mod asks of this computer: the runs of its reader (walkr_read.py),
// and the runs of the `servr` program (its status on a refresh, and `start`
// only on a click on the Start button). Only the view calls these, and only on
// a click or a refresh, never while `herdr-app check` runs.
//
// Every read of the Walkr folders and every request to the Walkr server goes
// through the reader. This file reads no file and opens no socket itself; the
// agent token never leaves the reader process.
//
// The page address holds a secret. It is returned to the caller and goes to
// nothing else: no log, no file, no `shared`, no `localStorage`, no message.
import { appHome, exec, home, machines, readTextFile } from "herdr";
import { READER, detailOf, execFault, listOf, pageOf, probeOf, readMachines, readerReply, routeOf } from "./sessions.js";
import { lookupPage, lookupRemotePage } from "./page.js";
import { missingProgram, siteOf } from "./site.js";

/** The reader ends itself after 10 s (list, detail, page, route, probe). */
const READ_TIMEOUT = 15_000;
const PAGE_TIMEOUT = 15_000;

/** The reader of this mod, installed as `mods/walkr` in the app's folder. */
function reader() {
  return `${appHome()}/mods/walkr/${READER}`;
}

// The text of the reader, read once: another machine has no copy of this mod, so the reader runs
// there from its text (`python3 -I -c <text>`), with the same commands and the same checks.
let readerText = null;
async function readerSource() {
  if (readerText === null) {
    const text = await readTextFile(reader());
    if (typeof text !== "string" || !text.trim()) throw new Error("no reader text");
    readerText = text;
  }
  return readerText;
}

/**
 * One run of the reader: what `exec` gave, `{ code, stdout }`, or `{ fault }`.
 * `machine`: null for this computer, else the name of a machine of the app; the run goes
 * through herdr-core to the home of that machine. `page` runs there only after a route is chosen.
 */
async function run(args, timeout, machine = null) {
  try {
    const program = machine === null ? ["-I", reader()] : ["-I", "-c", await readerSource()];
    const options = machine === null ? { timeout: Math.max(1, timeout) } : { timeout: Math.max(1, timeout), on: machine };
    const { code, stdout } = await exec("python3", [...program, ...args], options);
    return { code, stdout };
  } catch (error) {
    return { fault: machine === null ? execFault(error) : "failed" };
  }
}

/** The other machines of the app whose core answers: their names, at most 8. */
function otherMachines() {
  try {
    return machines().filter((m) => typeof m.name === "string" && m.name && m.layout !== "unavailable").map((m) => m.name).slice(0, 8);
  } catch {
    return [];
  }
}

/** The status answer may take this long, and a start of the server this long. */
const STATUS_TIMEOUT = 15_000;
const START_TIMEOUT = 90_000;

// The servr program: on PATH first, then ~/.local/bin, where the kit links it and the PATH of
// a desktop start often does not reach. Only a missing program tries the next place.
async function servr(args, timeout) {
  let last;
  for (const command of ["servr", `${home()}/.local/bin/servr`]) {
    try {
      return await exec(command, args, { timeout });
    } catch (error) {
      if (!missingProgram(error)) throw error;
      last = error;
    }
  }
  throw Object.assign(new Error("missing"), { missing: true, cause: last });
}

/** The Walkr page of the local servr server; see `siteOf`. `{ state: "absent" }`: no servr program. */
export async function site() {
  try {
    const { code, stdout } = await servr(["--json", "status"], STATUS_TIMEOUT);
    return code === 0 ? siteOf(String(stdout).trim()) : { state: "failed", why: "The servr program could not give its status." };
  } catch (error) {
    return error?.missing ? { state: "absent" } : { state: "failed", why: "The servr program could not give its status." };
  }
}

/** Starts the local server (`servr start`). Null, or one line that says why it did not start. */
export async function startServer() {
  try {
    const { code } = await servr(["start"], START_TIMEOUT);
    return code === 0 ? null : "The server did not start. Run servr start in a terminal to see why.";
  } catch (error) {
    return error?.missing ? "The servr program is not installed." : "The server did not start in time.";
  }
}

/**
 * The list of this computer and of each other machine, as one list; see `readMachines` and
 * `mergeLists`. The machines are read side by side, and `onUpdate` gets the list as soon as this
 * computer has ended, without waiting for a slow machine. `prior` and `inFlight` belong to the
 * view and live between calls; `current()` is false once a newer read replaced this one;
 * `deadline` makes the timer of one read (`cx.timer.after`); `onChange` is called when a waiting
 * session of a machine came or went since its prior good read.
 */
export function sessions({ onUpdate = () => {}, onChange = () => {}, onMachineRead = () => {}, prior = new Map(), inFlight = new Map(), current = () => true, deadline = null } = {}) {
  return readMachines({
    names: [null, ...otherMachines()],
    prior,
    inFlight,
    current,
    onUpdate,
    onChange,
    onMachineRead,
    deadline,
    timeoutMs: READ_TIMEOUT,
    readMachine: async (machine) => {
      const raw = await run(["list"], READ_TIMEOUT, machine);
      return listOf(raw.fault ? raw : readerReply(raw));
    },
  });
}

/** One run of `detail ID` on `machine`, not parsed: a superseded read is dropped first. */
export function detailRaw(id, machine = null) {
  return run(["detail", id], READ_TIMEOUT, machine);
}

/** The session of a `detailRaw` result; see `detailOf`. */
export function detailParse(raw, id) {
  return detailOf(raw.fault ? raw : readerReply(raw), id);
}

async function readRoute(lookup, machine) {
  const raw = await run(["route"], Math.min(PAGE_TIMEOUT, lookup.left()), machine);
  return routeOf(raw.fault ? raw : readerReply(raw));
}

async function probeForward(origin, remotePort, lookup) {
  const raw = await run(["probe", origin, String(remotePort)], Math.min(PAGE_TIMEOUT, lookup.left()));
  return probeOf(raw.fault ? raw : readerReply(raw));
}

async function readPage(lookup, feedback, machine = null) {
  const raw = await run(feedback ? ["page", "feedback"] : ["page"], Math.min(PAGE_TIMEOUT, lookup.left()), machine);
  return pageOf(raw.fault ? raw : readerReply(raw));
}

/** The page of waiting session `id` within `lookup`; see `lookupPage`. `feedback`: a Feedback
 *  session, whose lookup proves the Feedback folder of this home (`page feedback`). */
export function page(id, lookup, feedback = false) {
  return lookupPage({ readPage: (current) => readPage(current, feedback) }, id, lookup);
}

/** The page of waiting session `id` on `machine` within `lookup`; see `lookupRemotePage`. */
export function remotePage(id, lookup, { machine, feedback = false, forward }) {
  return lookupRemotePage(
    {
      readRoute: (current) => readRoute(current, machine),
      probeForward: (origin, remotePort, current) => probeForward(origin, remotePort, current),
      readPage: (current) => readPage(current, feedback, machine),
    },
    id,
    lookup,
    { forward },
  );
}
