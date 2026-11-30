// Which terminal is the set coordinator of a space, and which tab gets the C mark.
import test from "node:test";
import assert from "node:assert/strict";
import { coordinatorOf, coordinatorsBySpace, coordinatorTabId } from "../coordinator.js";

const SPACE = "sp1";
const TAB = "tb1";
const agent = (address, extra = {}) => ({
  address,
  state: "live",
  created_ms: 1000,
  labels: { "herdr.space": SPACE, "herdr.tab": TAB, where: "repo / 1" },
  report: { app: "claude-code", state: "working" },
  status: "working",
  program: { key: "claude", agent: true },
  ...extra,
});
const explicit = (address, extra = {}) => {
  const t = agent(address, extra);
  t.labels = { ...t.labels, "skill.role": "coordinator", ...(extra.labels ?? {}) };
  return t;
};

test("a live agent with the coordinator label is the set coordinator", () => {
  assert.equal(coordinatorOf(SPACE, [explicit("t1")])?.address, "t1");
});

test("a first-tab agent with no role label (the helper's fallback) is no set coordinator", () => {
  assert.equal(coordinatorOf(SPACE, [agent("t1")]), null);
  // A coordinator name without the label: the label of an old coordinator is cleared by "Set".
  assert.equal(coordinatorOf(SPACE, [agent("t1", { name: "repo-coordinator-2" })]), null);
  assert.equal(coordinatorOf(SPACE, [explicit("t1", { labels: { "herdr.space": SPACE, "herdr.tab": TAB, "skill.role": "" } })]), null);
});

test("an ended terminal or a terminal with no agent is no set coordinator", () => {
  assert.equal(coordinatorOf(SPACE, [explicit("t1", { state: "finished" })]), null);
  assert.equal(coordinatorOf(SPACE, [explicit("t1", { state: undefined })]), null);
  const shell = explicit("t1", { report: null, status: null, program: { key: "shell", name: "bash", shell: true, agent: false } });
  assert.equal(coordinatorOf(SPACE, [shell]), null);
  // Before its first report the app names the program from its foreground argv: key "claude",
  // agent false (src/programs.rs, resolve). An agent of the app's table counts.
  const starting = explicit("t1", { report: null, status: null, program: { key: "claude", name: "Claude Code", shell: false, agent: false } });
  assert.equal(coordinatorOf(SPACE, [starting])?.address, "t1");
});

test("of two candidates the newest wins, on equal times the first", () => {
  const older = explicit("t1", { created_ms: 1000 });
  const newer = explicit("t2", { created_ms: 2000 });
  assert.equal(coordinatorOf(SPACE, [newer, older])?.address, "t2");
  assert.equal(coordinatorOf(SPACE, [older, newer])?.address, "t2");
  assert.equal(coordinatorOf(SPACE, [explicit("t1"), explicit("t2")])?.address, "t1");
  assert.equal(coordinatorOf(SPACE, [explicit("t1", { created_ms: undefined }), explicit("t2")])?.address, "t2");
});

test("each space gets its own coordinator; a remote terminal counts for the machine's space", () => {
  const other = explicit("t2");
  other.labels = { ...other.labels, "herdr.space": "sp2" };
  const remote = explicit("prox/t9");
  const found = coordinatorsBySpace([explicit("t1"), other, remote, null, { address: 7 }]);
  assert.equal(found.get(SPACE)?.address, "t1");
  assert.equal(found.get("sp2")?.address, "t2");
  assert.equal(found.get(`prox/${SPACE}`)?.address, "prox/t9");
  assert.equal(found.size, 3);
});

test("the tab of a pane that shows the coordinator gets the mark, else the tab of its label", () => {
  const space = { id: SPACE, tabs: [{ id: TAB }, { id: "tb2" }] };
  const c = explicit("t1");
  assert.equal(coordinatorTabId(space, c, [{ pane: "p1", tab: "tb2", terminal: "t1" }]), "tb2");
  assert.equal(coordinatorTabId(space, c, [{ pane: "p1", tab: "tb2", terminal: "t5" }]), TAB);
  assert.equal(coordinatorTabId(space, c, []), TAB);
});

test("no tab gets the mark without a coordinator or when its tab is not in the space", () => {
  const space = { id: SPACE, tabs: [{ id: "tb2" }] };
  assert.equal(coordinatorTabId(space, null, []), null);
  assert.equal(coordinatorTabId(space, explicit("t1"), []), null);
  assert.equal(coordinatorTabId(space, explicit("t1"), [{ pane: "p1", tab: "tb9", terminal: "t1" }]), null);
  const remote = { id: "prox/sp1", tabs: [{ id: `prox/${TAB}` }] };
  assert.equal(coordinatorTabId(remote, explicit("prox/t9"), []), `prox/${TAB}`);
});
