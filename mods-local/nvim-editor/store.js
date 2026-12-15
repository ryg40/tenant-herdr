// store.js: what the controller (./sync.js) shows the views of this mod. All copies of a mod share
// its module state, so the controller publishes here and each view copy reads (main.js: `copy`).
import { DEFAULT_FEATURES, featuresOf } from "../_lib/editor/features.js";

export const BUSY_NOTICE = "Neovim waits for a key";

/**
 * The editor of the shown space:
 *   features  the switches, each with its default
 *   space     the id of the shown space, or null
 *   key       its key, or null: a space on another machine has no editor
 *   status    "off"       the feature is off, or no controller runs
 *             "none"      no editor runs for this space
 *             "starting"  its terminal starts
 *             "live"      its Neovim runs (`state` is null until the plugin wrote its first state)
 *   terminal  the address of its terminal, or null
 *   state     the state file (_lib/editor/state-read.js), or null
 *   preview   { id, path, kind, modified, active } when a preview is available, else null
 *   queue     `{ items, paused, reason }`, oldest first, with a pause or error reason
 *   coordinator  `{ address, name, status }` of the coordinator of the space, or null
 *   notice    the text of the last failure, or null
 */
export const EMPTY = Object.freeze({
  features: DEFAULT_FEATURES, space: null, key: null, status: "off", terminal: null, state: null, preview: null, queue: { items: [], paused: false, reason: null },
  coordinator: null, notice: null,
});

let published = EMPTY;
const waiting = new Set();

/** The snapshot that the controller published last. */
export const current = () => published;

/** A promise that settles at the next publish. */
export const changed = () => new Promise((done) => waiting.add(done));

/** Publishes the next snapshot and wakes the views. */
export function publish(snapshot) {
  published = snapshot;
  const woken = [...waiting];
  waiting.clear();
  for (const done of woken) done();
}

const NO_CONTROLLER = Object.freeze({
  call: async () => ({ error: "No editor" }),
  command: () => {},
  queue: () => {},
});
let acting = NO_CONTROLLER;

/** The actions of the running controller: call(request), command(name), queue(action). */
export const controller = () => acting;

/** The controller of this mod starts with its actions, or ends (null). */
export function setController(actions) {
  acting = actions ?? NO_CONTROLLER;
}

/** The snapshot that each view draws during `herdr-app check`. */
export const SAMPLE = Object.freeze({
  features: featuresOf({ enabled: true }),
  space: "sample", key: "sample", status: "live", terminal: "t1",
  preview: { id: 2, path: "/home/user/project/README.md", kind: "markdown", modified: false, active: true },
  state: {
    v: 1, key: "sample", pid: 1, seq: 1, tick: 3, cwd: "/home/user/project", mode: "n",
    buffers: [
      { id: 1, path: "/home/user/project/src/main.rs", name: "main.rs", modified: true, current: false, filetype: "rust" },
      { id: 2, path: "/home/user/project/README.md", name: "README.md", modified: false, current: true, filetype: "markdown" },
    ],
    cursor: { line: 10, col: 4, lines: 200 },
    diagnostics: { error: 1, warn: 2, info: 0, hint: 0 },
    branch: "main", lsp: ["rust_analyzer"], breadcrumbs: [],
    cmdline: null, message: null,
    pickr: { on: true, marks: [{ id: "m1", path: "/home/user/project/src/main.rs", from: 10, to: 14, comment: "Split this function.", text: "fn main() {" }] },
  },
  queue: { items: [
    { id: "q1", text: "Look at the open comments.", mode: "queue", state: "pending" },
    { id: "q2", text: "Fix the test.", mode: "queue", state: "refused", reason: "No coordinator in this space" },
  ], paused: false, reason: null },
  coordinator: { address: "t2", name: "coordinator", status: "working" },
  notice: null,
});
