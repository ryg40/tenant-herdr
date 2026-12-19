// store.js: what the controller (./sync.js) shows the views of this mod. All copies of a mod share
// its module state, so the controller publishes here and each view copy reads (main.js: `copy`).
import { DEFAULT_FEATURES, featuresOf } from "../_lib/editor/features.js";
import {
  DEFAULT_CAPS,
  DEFAULT_MODEL_CHOICE,
  idleMachineModels,
  parseModelsOutput,
} from "../_lib/editor/model-choice.js";

export const BUSY_NOTICE = "Neovim waits for a key";
export const OUTDATED_NOTICE = "This editor runs older code. Restart it to use the updated features.";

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
 *   shell     { available, visible, status, terminal, cwd, spaceName } of the terminal below the editor
 *   treeRoot  active absolute folder shown in the rail Files tree for this space, or null
 *   history   { canBack, canForward, backPath, forwardPath } in-memory file navigation for this space
 *   queue     `{ items, paused, reason }`, oldest first, with a pause or error reason
 *   snippets  `{ items, loaded, error }` of the shown local space from `<scratchDir>/snippets.json`
 *   enhance   `{ activeCount, runs, error }` live Enhance Small & Medium run states for the shown local space
 *   chat      `{ messages, running, error, loaded, scratchFile }` of the shown local space's Mini chat
 *   model     `{ choice, caps, machineModels }` active per-space model choice, normalized caps, and local table
 *   scratchDir active scratch directory path for local spaces, or null
 *   coordinator  `{ address, name, status }` of the coordinator of the space, or null
 *   outdated  { pid } of the editor that needs a restart, or null
 *   notice    the text of the last failure, or null
 */
export const EMPTY = Object.freeze({
  features: DEFAULT_FEATURES, space: null, key: null, status: "off", terminal: null, state: null, preview: null,
  shell: { available: false, visible: false, status: "off", terminal: null, cwd: null, spaceName: null },
  treeRoot: null,
  history: { canBack: false, canForward: false, backPath: null, forwardPath: null },
  queue: { items: [], paused: false, reason: null },
  snippets: { items: [], loaded: false, error: null },
  enhance: { activeCount: 0, runs: {}, error: null },
  chat: { messages: [], running: null, busyAction: null, historyOpen: false, error: null, loaded: false, scratchFile: null },
  model: { choice: DEFAULT_MODEL_CHOICE, caps: DEFAULT_CAPS, machineModels: idleMachineModels() },
  scratchDir: null,
  coordinator: null, outdated: null, notice: null,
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
  panel: () => {},
  queue: () => {},
  navigate: () => {},
  snippets: async () => ({ ok: false, error: "No editor" }),
  enhance: async () => ({ ok: false, error: "No editor" }),
  chat: async () => ({ ok: false, error: "No editor" }),
  model: async () => ({ ok: false, error: "No editor" }),
});
let acting = NO_CONTROLLER;

/** The actions of the running controller: call(request), command(name), panel(action), queue(action), navigate(action), snippets(action), enhance(action), chat(action), model(action). */
export const controller = () => acting;

/** The controller of this mod starts with its actions, or ends (null). */
export function setController(actions) {
  acting = actions ?? NO_CONTROLLER;
}

const SAMPLE_MACHINE_MODELS = parseModelsOutput({
  code: 0,
  stderr: "",
  stdout: JSON.stringify({
    version: 1,
    ok: true,
    providers: {},
    table: {
      version: 1,
      status: "ok",
      error: null,
      active: { claude: "1", codex: "2" },
      rows: [
        {
          label: "table/claude/sonnet5.5",
          name: "sonnet5.5",
          harness: "claude",
          family: "claude",
          levels: ["low", "medium", "high", "xhigh", "max"],
          needs_level: false,
          account: "1",
          accounts: ["1", "2"],
          model: "claude-sonnet-5-5",
          problem: null,
        },
        {
          label: "table/claude/opus5.5",
          name: "opus5.5",
          harness: "claude",
          family: "claude",
          levels: ["low", "medium", "high", "xhigh", "max"],
          needs_level: false,
          account: "1",
          accounts: ["1", "2"],
          model: "claude-opus-5-5",
          problem: "Sample unavailable row",
        },
        {
          label: "table/pi/astra",
          name: "astra",
          harness: "pi",
          family: "codex",
          levels: ["low", "medium", "high", "xhigh"],
          needs_level: false,
          account: "2",
          accounts: ["1", "2"],
          model: "openai-codex-2/gpt-6.3-astra",
          problem: null,
        },
        {
          label: "table/agy/neon",
          name: "neon",
          harness: "agy",
          family: "antigravity",
          levels: ["low", "medium", "high", "xhigh"],
          needs_level: true,
          account: "antigravity",
          accounts: ["antigravity"],
          model: "gemini-4-neon-<level>",
          problem: null,
        },
      ],
      left_out: [
        { name: "left-out-sample", harness: "pi", cause: "Not enabled on this machine" },
      ],
      labels: {},
    },
  }),
});

/** The snapshot that each view draws during `herdr-app check`. */
export const SAMPLE = Object.freeze({
  features: featuresOf({ enabled: true }),
  space: "sample", key: "sample", status: "live", terminal: "t1",
  preview: { id: 2, path: "/home/user/project/README.md", kind: "markdown", modified: false, active: true },
  shell: { available: true, visible: true, status: "live", terminal: "t3", cwd: "/workspace/project", spaceName: "sample" },
  treeRoot: "/home/user/project",
  history: { canBack: true, canForward: false, backPath: "/home/user/project/src/main.rs", forwardPath: null },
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
    scratch: { id: 2, saved_at: 1700000000000, hide: 0, conflict: false },
  },
  queue: { items: [
    { id: "q1", text: "Look at the open comments.", mode: "queue", state: "pending" },
    { id: "q2", text: "Fix the test.", mode: "queue", state: "refused", reason: "No coordinator in this space" },
  ], paused: false, reason: null },
  snippets: {
    loaded: true,
    error: null,
    items: [
      {
        id: "s1",
        text: "src/main.rs:10-14\nSplit this function.\n```\nfn main() {\n```",
        checked: true,
        height: 96,
        original: null,
        run: null,
      },
      {
        id: "s2",
        text: "Check fold width at 44 px.",
        checked: false,
        height: 72,
        original: "Earlier text.",
        run: null,
      },
    ],
  },
  enhance: {
    activeCount: 0,
    runs: {},
    error: null,
  },
  chat: {
    loaded: true,
    error: null,
    running: null,
    scratchFile: "scratch-sample.md",
    messages: [
      { id: "c1", role: "user", text: "Clean up markdown formatting.", createdAt: 1700000000000 },
      { id: "c2", role: "assistant", text: "Normalized heading spacing.", createdAt: 1700000001000, status: "done", applied: true, changeSummary: "+2 / -2 lines" },
      { id: "c3", role: "user", text: "Reorder the task list. Task A at the top.", createdAt: 1700000002000, snippetCount: 1 },
      {
        id: "c4",
        role: "assistant",
        text: "Task A is first. The other tasks keep their order.",
        createdAt: 1700000003000,
        status: "done",
        applied: true,
        canUndo: true,
        hasDiff: true,
        changeSummary: "+1 / -1 lines",
        diff: {
          changed: true,
          added: 1,
          removed: 1,
          summary: "+1 / -1 lines",
          lines: [
            { type: "ctx", text: "## Tasks" },
            { type: "add", text: "- [ ] Task A" },
            { type: "ctx", text: "- [ ] Task B" },
            { type: "del", text: "- [ ] Task A" },
          ],
          truncated: false,
          totalDiffLines: 4,
        },
      },
    ],
  },
  model: {
    choice: DEFAULT_MODEL_CHOICE,
    caps: DEFAULT_CAPS,
    machineModels: { ...SAMPLE_MACHINE_MODELS, loading: false },
  },
  scratchDir: "/home/user/.config/herdr-app/data/nvim-editor/scratch",
  coordinator: { address: "t2", name: "coordinator", status: "working" },
  notice: null,
});
