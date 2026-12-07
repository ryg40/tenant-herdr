// The names of the Herdr spaces, for the field `space` of the mode `list`. A terminal names its space
// only by an id (its label `herdr.space`). The names come from, in this order:
// 1. the window of the app: `ls` on its socket (src/control.rs) gives each space as the app shows
//    it, also a space with no name of its own (the app computes one) and those of other machines;
// 2. the core document `herdr-app` of this machine (`doc.get`, as src/mirror_sync.rs reads it): the
//    spaces that someone named, also when no window runs;
// 3. the first part of the label `where` ("tenant-herdr / coordinator"): the app writes it as
//    "<space> / <tab>" (src/window.rs). Only a fallback: a name that holds " / " comes back cut.
// Each source that ends in time counts, also when the other one does not end.
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { hcCall } from "./hc.mjs";
import { appHome } from "./host.mjs";
import { parseObject, splitLines } from "./lines.mjs";
import { splitAddress } from "../../_lib/chat-target.js";

// The longest answer of the window that the bridge reads.
const ANSWER_BYTES = 8 * 1024 * 1024;

// The folder of the app's socket: the home that the bridge runs from, else the rule of the app
// (src/mods.rs, app_dir).
function appFolder() {
  try {
    return appHome();
  } catch {
    const env = (name) => process.env[name] || null;
    return env("HERDR_APP_HOME") ?? path.join(env("XDG_CONFIG_HOME") ?? path.join(homedir(), ".config"), "herdr-app");
  }
}

// A Map from each id of `spaces` to its name, for the spaces with a name that is not empty.
function namesOf(spaces) {
  const names = new Map();
  if (!Array.isArray(spaces)) return names;
  for (const space of spaces) {
    if (typeof space?.id === "string" && typeof space.name === "string" && space.name.trim()) {
      names.set(space.id, space.name);
    }
  }
  return names;
}

/** The spaces as the window shows them (`ls`): a Map from the id (`machine/id` on another machine)
 *  to the name. Empty when no window answers. Read only: `ls` changes nothing. */
export async function windowSpaceNames({ signal } = {}) {
  const socket = net.createConnection(path.join(appFolder(), "herdr-app.sock"));
  const stop = () => socket.destroy();
  signal?.addEventListener("abort", stop, { once: true });
  socket.on("error", () => {});
  try {
    socket.write(`${JSON.stringify({ ls: true })}\n`);
    for await (const line of splitLines(socket, ANSWER_BYTES)) {
      return namesOf(parseObject(line)?.spaces);
    }
    return new Map();
  } catch {
    return new Map();
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
  }
}

/** The spaces of this machine that someone named, from the core document `herdr-app`:
 *  { names, ended }. `names` settles with a Map from the id to the name as soon as the core answers
 *  (empty when it gives none), `ended` when the `hc` child has ended. */
export function coreSpaceNames({ signal } = {}) {
  // On macOS `hc connect` can repair the login session of the core and so restart a running core
  // (herdr-core platform/macos_session.rs). The window and `where` remain.
  if (process.platform === "darwin") return { names: Promise.resolve(new Map()), ended: Promise.resolve() };
  const { answer, ended } = hcCall("doc.get", { name: "herdr-app" }, { signal });
  const names = answer.then((result) => namesOf(result?.value?.spaces), () => new Map());
  return { names, ended };
}

/**
 * Both sources at once. `answered` settles when both have given their names or failed, `done`
 * when also each child has ended; each source ends when `signal` aborts. `current()` gives the
 * names that the sources gave so far: the window wins for each id, the core document fills in.
 * A name counts when it comes, not when its child has ended.
 */
export function spaceNames({ signal } = {}) {
  let window = new Map();
  let core = new Map();
  const fromCore = coreSpaceNames({ signal });
  const answered = Promise.all([
    windowSpaceNames({ signal }).then((names) => { window = names; }),
    fromCore.names.then((names) => { core = names; }),
  ]).then(() => {}, () => {});
  const done = Promise.all([answered, fromCore.ended]).then(() => {}, () => {});
  return { answered, done, current: () => new Map([...core, ...window]) };
}

/**
 * The name of the Herdr space of a terminal (in the app's shape), or null: a name of `names`
 * (spaceNames()), else the first part of its label `where`. Null for a terminal with no label
 * `herdr.space`.
 */
export function spaceName(terminal, names = new Map()) {
  const labels = terminal.labels && typeof terminal.labels === "object" ? terminal.labels : {};
  const id = labels["herdr.space"];
  if (typeof id !== "string" || !id) return null;
  // The labels of a terminal of another machine omit its prefix; the app's ids have it.
  const { machine } = splitAddress(terminal.address);
  const key = machine === null ? id : `${machine}/${id}`;
  if (names.has(key)) return names.get(key);
  const where = typeof labels.where === "string" ? labels.where.split(" / ")[0].trim() : "";
  return where || null;
}
