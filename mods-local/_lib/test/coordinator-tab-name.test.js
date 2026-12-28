// Which number tabs get the name "coordinator", and that each tab is sent one time.
import test from "node:test";
import assert from "node:assert/strict";
import { coordinatorTabRenames } from "../coordinator-tab-name.js";

const READY = [{ name: null, layout: "ready" }, { name: "mac", layout: "ready" }];
// One space with one tab, and one terminal with its bare labels, as the core of its machine has them.
const state = ({ machine = null, named = false, role = "coordinator", live = "live", machines = READY, pane = true } = {}) => {
  const id = (x) => (machine ? `${machine}/${x}` : x);
  return {
    spaces: [{ id: id("sp1"), machine, tabs: [{ id: id("tb1"), named }] }],
    terminals: [{ address: id("t1"), state: live, labels: { "herdr.space": "sp1", "herdr.tab": "tb1", "skill.role": role } }],
    panes: [{ pane: id("p1"), tab: id("tb1"), terminal: id(pane ? "t1" : "t2") }],
    machines,
  };
};

test("only a number tab with a live coordinator terminal gets the name", () => {
  const table = [
    ["number tab", {}, ["tb1"]],
    ["name of a person, a script or a program", { named: true }, []],
    ["task role", { role: "worker" }, []],
    ["ended terminal", { live: "finished" }, []],
    ["other machine", { machine: "mac" }, ["mac/tb1"]],
  ];
  for (const [what, input, want] of table) assert.deepEqual(coordinatorTabRenames(state(input), new Set()), want, what);
});

test("a tab is sent one time, and first when the layout of its machine is ready and a pane shows the terminal", () => {
  const away = { machines: [READY[0], { name: "mac", layout: "unavailable" }] };
  const sends = (draws) => {
    const sent = new Set();
    return draws.map((input) => {
      const send = coordinatorTabRenames(state({ machine: "mac", ...input }), sent);
      for (const id of send) sent.add(id);
      return send.length;
    });
  };
  // The save of the layout fails: number, named, unavailable, number.
  assert.deepEqual(sends([{}, { named: true }, away, {}]), [1, 0, 0, 0]);
  assert.deepEqual(sends([away, {}, {}]), [0, 1, 0]);
  assert.deepEqual(sends([{ pane: false }, {}, {}]), [0, 1, 0]);
});
