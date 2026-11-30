import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SWITCHES, switchState, switchCommands } from "../switches.js";

const entry = Object.fromEntries(SWITCHES.map((e) => [e.id, e]));
// The two templates and the two sandbox fixture layouts: each starts with the same components.
const LAYOUTS = [
  "layouts-local/tenant-hairline.json",
  "layouts-local/tenant-pill.json",
  "scripts/sandbox-fixtures/layout-hairline.json",
  "scripts/sandbox-fixtures/layout-pill.json",
];
const read = (path) => JSON.parse(readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8"));
const nodeOf = (node, id) => {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = nodeOf(child, id);
    if (found) return found;
  }
  return null;
};
const states = (tree) => Object.fromEntries(SWITCHES.map((e) => [e.id, switchState(tree, e)]));
// What the app does with the commands: layout.show and layout.hide set the node's hidden flag.
const apply = (tree, commands) => {
  for (const [name, args] of commands) nodeOf(tree, args.id).hidden = name === "layout.hide";
};
const click = (tree, id) => apply(tree, switchCommands(tree, entry[id]));

test("a click hides the block of a component that is on and shows one that is off; a missing block gives no command", () => {
  const tree = read(LAYOUTS[0]);
  assert.deepEqual(switchCommands(tree, entry.quota), [["layout.hide", { id: "quota" }]]);
  assert.deepEqual(switchCommands(tree, entry.hosts), [["layout.hide", { id: "hosts" }]]);
  assert.deepEqual(switchCommands(tree, entry.agents), [["layout.show", { id: "agents" }]]);
  click(tree, "agents");
  click(tree, "hosts");
  click(tree, "quota");
  assert.deepEqual(states(tree), { quota: false, hosts: false, agents: true });
  assert.deepEqual(switchCommands(tree, entry.hosts), [["layout.show", { id: "hosts" }]]);

  // A personal layout of the old form: no Hosts block. The Overview's entry and panel blocks are
  // not the Hosts component, so the Hosts button has no block and no command; the others act.
  const old = read(LAYOUTS[1]);
  const lists = nodeOf(old, "sidebar-lists");
  lists.children = lists.children.filter((c) => c.id !== "hosts" && c.id !== "sidebar-switches");
  assert.equal(switchState(old, entry.hosts), null);
  assert.deepEqual(switchCommands(old, entry.hosts), []);
  assert.deepEqual(switchCommands(old, entry.quota), [["layout.hide", { id: "quota" }]]);

  // A block of the component's mod under another id is found by its mod; a block outside the
  // left rail is not a component of it.
  const moved = read(LAYOUTS[0]);
  nodeOf(moved, "quota").id = "my-quota";
  assert.deepEqual(switchCommands(moved, entry.quota), [["layout.hide", { id: "my-quota" }]]);
  const outside = read(LAYOUTS[0]);
  const agents = nodeOf(outside, "agents");
  nodeOf(outside, "sidebar-lists").children = nodeOf(outside, "sidebar-lists").children.filter((c) => c !== agents);
  outside.children.push(agents);
  assert.deepEqual(switchCommands(outside, entry.agents), []);
  assert.deepEqual(switchCommands({ id: "root", type: "row", children: [] }, entry.quota), []);
});

test("the start state is Quota on, Hosts on, Agents off", () => {
  for (const path of LAYOUTS) assert.deepEqual(states(read(path)), { quota: true, hosts: true, agents: false }, path);
});
