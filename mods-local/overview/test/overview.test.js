// node --test mods-local/overview/
// What loses or doubles an agent on the page, hangs, throws, or acts where it must refuse: which
// agent goes where and the counts, the host cards and their /proc readings, the rail toggle, what a
// click on the entry does, the excerpt reads and the hidden text of a screen. No texts, colors,
// sizes or orders that the owner can change.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { rowsOf, sections, sectionOf } from "../sections.js";
import { hostList } from "../hosts.js";
import { pathTo, panelBlock, isShown, toggle, closeOwn, closeOnFocus, ownPanel, fitCommand, listsNeed } from "../rail.js";
import { SAMPLE } from "../sample.js";
import { toRead, excerptLines } from "../excerpt.js";
import { cpuTimes, cpuPercent, memory } from "../proc.js";
import { NOT_DARWIN_CODE, sysctlMemory, macMemory, iostatCpuPercent, parseMacStats, missingShError } from "../macos.js";

const program = { key: "claude", name: "Claude Code", icon: null, tint: false };
let n = 0;
const agent = (status, more = {}) => {
  n += 1;
  return { address: `t${n}`, pane: `p${n}`, space: "sp", space_name: "repo", tab: `tb${n}`, tab_name: String(n), status, program, title: `task ${n}`, pane_name: null, pinned: false, focused: false, ...more };
};

// Every row of a sections() result, each section in page order.
const placed = (s) => ({ needs: s.needs, ready: s.ready, working: s.working, idle: [...s.idle, ...s.idleRest] });

test("each agent is in exactly one section, whatever its status", () => {
  const statuses = ["blocked", "done", "working", "idle", "error", "unknown", null, undefined, "", "Working"];
  const list = statuses.map((status) => agent(status));
  const s = sections(rowsOf({ agents: list }));
  const all = Object.values(placed(s)).flat().map((r) => r.address);
  assert.equal(all.length, list.length, "no row lost and none twice");
  assert.deepEqual(new Set(all), new Set(list.map((a) => a.address)));
  for (const [section, rows] of Object.entries(placed(s))) {
    for (const r of rows) assert.equal(sectionOf(r.status), section, `${r.address} (${r.status}) sits in ${section}`);
  }
});

test("an agent of an unknown status does not vanish: it is listed under Idle", () => {
  const odd = agent("thinking");
  const none = agent(null);
  const s = sections(rowsOf({ agents: [agent("working"), odd, none] }));
  const idle = [...s.idle, ...s.idleRest].map((r) => r.address);
  assert.ok(idle.includes(odd.address));
  assert.ok(idle.includes(none.address));
  assert.equal(s.counts.idle, 2);
});

test("the badge count equals the Needs you rows, and the three counts their sections", () => {
  for (const mix of [[], ["idle"], ["blocked"], ["blocked", "error", "done", "working", "working", "idle"], Array(9).fill("blocked")]) {
    const s = sections(rowsOf({ agents: mix.map((status) => agent(status)) }));
    assert.equal(s.badge, s.needs.length);
    assert.equal(s.counts.needs, s.needs.length);
    assert.equal(s.counts.ready, s.ready.length);
    assert.equal(s.counts.working, s.working.length);
    assert.equal(s.counts.idle, s.idle.length + s.idleRest.length);
  }
  const s = sections(rowsOf({ agents: [agent("blocked"), agent("error"), agent("done"), agent("working")] }));
  assert.deepEqual([s.badge, s.counts.working, s.counts.ready], [2, 1, 1]);
});

test("when Working is grouped by machine, each Working row is in exactly one group", () => {
  const spaces = [
    { id: "a", name: "here", machine: null, tabs: [{ id: "ta", name: "w", named: true }] },
    { id: "vps/b", name: "there", machine: "vps", tabs: [{ id: "vps/tb", name: "w", named: true }] },
  ];
  const list = [
    agent("working", { space: "a", tab: "ta" }),
    agent("working", { address: "vps/t9", space: "vps/b", tab: "vps/tb" }),
    agent("idle", { address: "vps/t8", space: "vps/b", tab: "vps/tb" }),
    agent("working", { space: "a", tab: "ta" }),
    // No space listed: its machine comes from its address.
    agent("working", { address: "far/t3", space: "far/x", tab: "far/tx" }),
  ];
  const s = sections(rowsOf({ agents: list, spaces }));
  assert.ok(s.workingGroups, "agents on more than one machine: grouped");
  const grouped = s.workingGroups.flatMap((g) => g.rows.map((r) => r.address));
  assert.equal(grouped.length, s.working.length, "none twice");
  assert.deepEqual(new Set(grouped), new Set(s.working.map((r) => r.address)), "none lost");
});

test("the excerpt reads only blocked agents, only while the panel shows, never one whose read runs or that was read in the last 5 s", () => {
  const parent = agent("idle");
  const [blocked, error, working, running, recent, old] = ["blocked", "error", "working", "blocked", "blocked", "blocked"].map((status) => agent(status));
  const terminals = [{ address: "t950", parent: parent.address, state: "live", status: "blocked" }];
  const rows = rowsOf({ agents: [parent, blocked, error, working, running, recent, old], terminals });
  assert.equal(rows[0].status, "blocked", "the parent sits in Needs you through its sub-agent");
  const now = 100000;
  const last = new Map([[recent.address, now - 4999], [old.address, now - 5000]]);
  const pick = (shown) => toRead({ rows, shown, busy: new Set([running.address]), last, now });
  assert.deepEqual(pick(true), [blocked.address, old.address]);
  assert.deepEqual(pick(false), []);
});

test("a blocked sub-agent without a pane puts its parent in Needs you; one with a pane has its own row", () => {
  const parent = agent("idle");
  const kept = agent("blocked");
  const terminals = [
    { address: "t900", parent: parent.address, state: "live", status: "blocked" },
    { address: kept.address, parent: parent.address, state: "live", status: "blocked" },
    { address: "t901", parent: kept.address, state: "exited", status: "blocked" },
  ];
  const s = sections(rowsOf({ agents: [parent, kept], terminals }));
  assert.deepEqual(s.needs.map((r) => r.address).sort(), [kept.address, parent.address].sort());
  assert.equal(s.badge, 2);
  // Only the kept one: its parent stays idle, so the blocked terminal counts once.
  const s2 = sections(rowsOf({ agents: [parent, kept], terminals: terminals.slice(1) }));
  assert.deepEqual(s2.needs.map((r) => r.address), [kept.address]);
  // A sub-agent's done is not news: the parent stays where it is.
  const s3 = sections(rowsOf({ agents: [parent], terminals: [{ address: "t902", parent: parent.address, state: "live", status: "done" }] }));
  assert.equal(s3.counts.idle, 1);
});

test("a blocked live child with notify false leaves an idle parent out of Needs you", () => {
  const parent = agent("idle");
  const driven = [{ address: "t903", parent: parent.address, state: "live", status: "blocked", notify: false }];
  const s = sections(rowsOf({ agents: [parent], terminals: driven }));
  assert.deepEqual(s.needs, []);
  assert.equal(s.badge, 0);
  assert.equal(s.counts.idle, 1);
  // Without notify (or with notify: true), a blocked live child still puts its parent in Needs you.
  const normal = [{ address: "t904", parent: parent.address, state: "live", status: "blocked" }];
  const s2 = sections(rowsOf({ agents: [parent], terminals: normal }));
  assert.deepEqual(s2.needs.map((r) => r.address), [parent.address]);
  assert.equal(s2.badge, 1);
  const explicit = [{ address: "t905", parent: parent.address, state: "live", status: "blocked", notify: true }];
  const s3 = sections(rowsOf({ agents: [parent], terminals: explicit }));
  assert.deepEqual(s3.needs.map((r) => r.address), [parent.address]);
  assert.equal(s3.badge, 1);
});

test("an agent with an error stays the one Needs-you row while its sub-agent without a pane works", () => {
  const parent = agent("error");
  const terminals = [{ address: "t960", parent: parent.address, state: "live", status: "working" }];
  const s = sections(rowsOf({ agents: [parent], terminals }));
  assert.deepEqual(s.needs.map((r) => [r.address, r.status]), [[parent.address, "error"]]);
  assert.equal(s.badge, 1);
});

test("hosts: one card per machine with spaces or agents, and the cards' agent totals add up to the rows", () => {
  const rows = rowsOf(SAMPLE);
  // A machine with no space and no agent gets no card.
  const hosts = hostList({ spaces: SAMPLE.spaces, rows, machines: [...SAMPLE.machines, { name: "spare", layout: "ready" }], ports: SAMPLE.ports });
  assert.equal(hosts.length, 2);
  assert.deepEqual(new Set(hosts.map((h) => h.machine)), new Set([null, "server-1"]));
  assert.equal(hosts.reduce((sum, h) => sum + h.total, 0), rows.length);
  assert.deepEqual(hostList({ spaces: [], rows: [] }), []);
});

// The proposed right rail: a stack of the four panels and the Overview, with the id "right".
const rail = (active = "right-panels", hidden = false) => ({
  id: "root", type: "row", children: [
    { id: "sidebar", type: "column", size: { px: 268 }, children: [] },
    { id: "right", type: "stack", active, hidden, children: [
      { id: "right-panels", type: "column", children: [{ id: "tree", type: "block" }] },
      { id: "overview", type: "block", content: { mod: "overview", props: { view: "panel" } } },
    ] },
  ],
});

test("the close click undoes only the open click's changes, and without a record selects only in the nearest stack", () => {
  // A third child before the Overview: going back to it differs from the fallback (the first sibling).
  const three = (active, hidden = false) => {
    const tree = rail(active, hidden);
    tree.children[1].children.splice(1, 0, { id: "notes", type: "block" });
    return tree;
  };
  const open = toggle(three("notes", true), null);
  assert.deepEqual(open.commands, [["layout.show", { id: "right" }], ["layout.select", { stack: "right", child: "overview" }]]);
  // The next close click with the record: the earlier child again, and the rail hidden again.
  const close = toggle(three("overview"), open.back);
  assert.deepEqual(close.commands, [["layout.select", { stack: "right", child: "notes" }], ["layout.hide", { id: "right" }]]);
  // Without a record (a new copy): the panel's sibling in the nearest stack, nothing hidden.
  assert.deepEqual(toggle(three("overview"), null).commands, [["layout.select", { stack: "right", child: "right-panels" }]]);
  // An outer stack that already selects the column of the rail: neither click selects in it.
  const outer = (active) => {
    const tree = rail(active);
    tree.children[1] = { id: "outer", type: "stack", active: "col", children: [
      { id: "col", type: "column", children: [tree.children[1]] },
      { id: "elsewhere", type: "block" },
    ] };
    return tree;
  };
  const inner = toggle(outer("right-panels"), null);
  assert.deepEqual(inner.commands, [["layout.select", { stack: "right", child: "overview" }]]);
  assert.deepEqual(toggle(outer("overview"), inner.back).commands, [["layout.select", { stack: "right", child: "right-panels" }]]);
  assert.deepEqual(toggle(outer("overview"), null).commands, [["layout.select", { stack: "right", child: "right-panels" }]]);
});

test("a hidden rail is shown for the Overview and hidden again on the way back, with no other change", () => {
  const open = toggle(rail("right-panels", true), null);
  assert.deepEqual(open.commands, [["layout.show", { id: "right" }], ["layout.select", { stack: "right", child: "overview" }]]);
  const back = toggle(rail("overview", false), open.back);
  assert.deepEqual(back.commands, [["layout.select", { stack: "right", child: "right-panels" }], ["layout.hide", { id: "right" }]]);
  // The rail was hidden with the Overview on it: the open click only shows it, whatever an earlier
  // record held, and the next close click only hides it again, with no selection.
  const again = toggle(rail("overview", true), { selects: [{ stack: "right", child: "right-panels" }], shows: [] });
  assert.deepEqual(again.commands, [["layout.show", { id: "right" }]]);
  assert.deepEqual(toggle(rail("overview"), again.back).commands, [["layout.hide", { id: "right" }]]);
});

test("malformed stored state (back state, live-ports) is skipped, not thrown on", () => {
  for (const back of ["right", 5, { selects: 5, shows: "right" }, { selects: [null, { stack: 1 }], shows: [null, 3] }]) {
    assert.deepEqual(toggle(rail("overview"), back).commands, [["layout.select", { stack: "right", child: "right-panels" }]]);
    assert.deepEqual(toggle(rail(), back).commands, [["layout.select", { stack: "right", child: "overview" }]]);
  }
  const spaces = [{ id: "a", machine: null, tabs: [] }];
  for (const ports of ["x", { bySpace: 5 }, { bySpace: { a: 7 } }, { bySpace: { a: [null, { port: "80" }, { port: 81, machine: "other" }] } }]) {
    assert.deepEqual(hostList({ spaces, rows: [], ports })[0].ports, []);
  }
});

test("a cycle of sub-agent parents ends", () => {
  const a = agent("idle");
  const terminals = [
    { address: "t700", parent: a.address, state: "live", status: "working" },
    { address: "t701", parent: "t700", state: "live", status: "idle" },
    { address: "t700", parent: "t701", state: "live", status: "working" },
  ];
  const s = sections(rowsOf({ agents: [a], terminals }));
  assert.equal(s.working[0].address, a.address);
});

test("without an Overview node the toggle runs nothing and says so", () => {
  const r = toggle({ id: "root", type: "row", children: [] }, null);
  assert.equal(r.missing, true);
  assert.deepEqual(r.commands, []);
});

test("the panel is found by its block and counts as shown only on the selected child", () => {
  assert.equal(isShown(pathTo(rail("overview"), panelBlock("overview"))), true);
  assert.equal(isShown(pathTo(rail("right-panels"), panelBlock("overview"))), false);
  assert.equal(isShown(pathTo(rail("overview", true), panelBlock("overview"))), false);
  assert.equal(isShown(null), false);
});

// The left rail of the templates as a small model: panel blocks of the mod, then the lists (the
// button row, three list blocks and a hidden one).
const panelCopy = (id, props) => ({ id, type: "block", content: { mod: "overview", props }, size: { weight: 0.5 } });
const lists = (on = false) => ({ id: "lists", type: "column", size: { weight: 1 }, children: [
  { id: "row", type: "block", size: { px: 32 }, min: 32, max: 32 },
  ...[90, 60, 90].map((min, i) => ({ id: `list-${i}`, type: "block", size: { weight: 1 }, min })),
  { id: "off", type: "block", hidden: !on, size: { weight: 1 }, min: 90 },
] });
const leftRail = (...panels) => ({ id: "root", type: "row", children: [{ id: "sidebar", type: "column", children: [...panels, lists()] }] });

test("a click on a row closes only a shown panel that asks for it, and only the clicked copy", () => {
  const props = (close) => ({ view: "panel", close_on_focus: close });
  const side = (active, close) => ({
    id: "root", type: "row", children: [
      { id: "sidebar", type: "column", children: [
        { id: "sidebar-body", type: "stack", active, children: [
          { id: "sidebar-lists", type: "column", children: [] },
          { id: "overview", type: "block", content: { mod: "overview", props: { view: "panel", close_on_focus: close } } },
        ] },
      ] },
    ],
  });
  assert.deepEqual(closeOnFocus(side("overview", true), "overview", props(true)), [["layout.select", { stack: "sidebar-body", child: "sidebar-lists" }]]);
  assert.deepEqual(closeOnFocus(side("overview", undefined), "overview", props(undefined)), []);
  assert.deepEqual(closeOnFocus(side("sidebar-lists", true), "overview", props(true)), []);
  // A panel above the lists (in a column, no stack) hides.
  const above = side("overview", true);
  above.children[0].children = above.children[0].children[0].children.reverse();
  assert.deepEqual(closeOnFocus(above, "overview", props(true)), [["layout.hide", { id: "overview" }]]);
  // Two shown copies: a row click or the folded close icon of one copy hides that copy only.
  const [a, b] = ["a", "b"].map((copy) => ({ ...props(true), copy }));
  const two = leftRail(panelCopy("ov-a", a), panelCopy("ov-b", b));
  assert.deepEqual(closeOnFocus(two, "overview", b), [["layout.hide", { id: "ov-b" }]]);
  assert.deepEqual(closeOwn(two, "overview", a), [["layout.hide", { id: "ov-a" }]]);
  // Two blocks with the same props: neither copy can tell its own, so neither hides the other.
  assert.deepEqual(closeOnFocus(leftRail(panelCopy("ov-a", a), panelCopy("ov-b", a)), "overview", a), []);
});

// The app shares `area` (window px) between the column's shown weighted blocks by their weights,
// puts each edge on a whole pixel and keeps a weight as a 32-bit float. In each frame every copy
// measures its block (a head of `head`, cut when the block is lower, and a list of `list`) and
// fits, then the app runs the resizes; until no copy asks for one. Gives the heights and the
// resizes sent; a fit that takes turns between heights fails.
function settle(tree, copies, area, { head = 30, list = 1000, zoom = 1 } = {}) {
  const sent = [];
  const snap = (x) => Math.ceil(x - 0.5);
  for (let frame = 0; frame < 10; frame++) {
    const shown = tree.children[0].children.filter((c) => !c.hidden);
    const total = shown.reduce((sum, c) => sum + c.size.weight, 0);
    let edge = 0;
    const h = {};
    for (const c of shown) h[c.id] = -snap(edge) + snap((edge += (area * c.size.weight) / total));
    const asks = copies.map((props) => {
      const path = ownPanel(tree, "overview", props);
      const block = h[path?.at(-1).id];
      return { props, path, command: fitCommand(path, { block, view: Math.max(0, block - head), list }, zoom) };
    }).filter((ask) => ask.command);
    if (!asks.length) return { h, sent };
    for (const { props, path, command } of asks) {
      sent.push(props);
      path.at(-1).size = { weight: Math.fround(command[1].weight) };
    }
  }
  assert.fail("the fit did not settle");
}

test("one panel copy with rounded heights settles: it does not take turns between two heights", () => {
  // Agents on, zoom 1.5, 681 px of area, a head of 62 px and a start weight that cuts the head.
  const tree = leftRail({ ...panelCopy("overview", { view: "panel" }), size: { weight: 0.05 } });
  pathTo(tree, "off").at(-1).hidden = false;
  assert.ok(settle(tree, [{ view: "panel" }], 681, { head: 62, zoom: 1.5 }).sent.length <= 4);
});

test("a list switched on or off asks for a fit with the same sizes of the panel", () => {
  const tree = leftRail(panelCopy("overview", { view: "panel" }));
  const path = () => ownPanel(tree, "overview", { view: "panel" });
  let { h } = settle(tree, [{ view: "panel" }], 455);
  for (const on of [true, false]) {
    const before = listsNeed(path());
    pathTo(tree, "off").at(-1).hidden = !on;
    // The draw sees a new need and fits; the fit then resizes, though no size of the panel changed.
    assert.notEqual(listsNeed(path()), before);
    assert.ok(fitCommand(path(), { block: h.overview, view: h.overview - 30, list: 1000 }), `Agents ${on}`);
    ({ h } = settle(tree, [{ view: "panel" }], 455));
    if (on) assert.ok(h.lists >= listsNeed(path()), `lists ${h.lists}`);
  }
});

test("two panel copies with their own props beside the lists: one fit for the column, none by the second copy", () => {
  const [a, b] = ["a", "b"].map((copy) => ({ view: "panel", copy }));
  const { sent } = settle(leftRail(panelCopy("ov-a", a), panelCopy("ov-b", b)), [a, b], 600);
  assert.ok(sent.length <= 1, `${sent.length} resizes`);
  assert.ok(!sent.includes(b), "the second copy keeps the size that the layout gives it");
  // Two blocks with the same props: no copy fits.
  assert.deepEqual(settle(leftRail(panelCopy("ov-a", a), panelCopy("ov-b", a)), [a], 600).sent, []);
});

test("a short area: the panel leaves the lists the height that their shown blocks need, else it keeps its head", () => {
  const head = 30;
  // [area, Agents on, room for the lists' need and a panel row]
  for (const [area, on, room] of [[400, false, true], [700, true, true], [300, false, false]]) {
    const tree = leftRail(panelCopy("overview", { view: "panel" }));
    pathTo(tree, "off").at(-1).hidden = !on;
    const need = pathTo(tree, "lists").at(-1).children.filter((c) => !c.hidden).reduce((sum, c) => sum + (c.size.px ?? c.min), 0);
    const { h } = settle(tree, [{ view: "panel" }], area, { head });
    if (room) assert.ok(h.lists >= need, `area ${area}: lists ${h.lists} < ${need}`);
    assert.ok(h.overview > head && (room || h.overview <= area / 2), `area ${area}: panel ${h.overview}`);
  }
});

test("an excerpt shows only what the screen shows: escape sequences, their payloads and control characters go", () => {
  // Colors (CSI), a window title (OSC ended by BEL) and a hyperlink (OSC 8 ended by ST).
  assert.deepEqual(excerptLines("\x1b[1;31mError\x1b[0m: disk full"), ["Error: disk full"]);
  assert.deepEqual(excerptLines("\x1b]0;hidden title\x07Proceed? \x1b]8;;https://example.invalid\x1b\\docs\x1b]8;;\x1b\\"), ["Proceed? docs"]);
  // The 8-bit forms of CSI and OSC, and DCS and APC strings ended by ST.
  assert.deepEqual(excerptLines("\x9b31mred\x9b0m \x9d0;hidden\x9cplain"), ["red plain"]);
  assert.deepEqual(excerptLines("\x1bPq#hidden\x1b\\\x1b_hidden apc\x1b\\Visible"), ["Visible"]);
  // A string across a line break hides both of its parts; one without an end hides the rest.
  assert.deepEqual(excerptLines("Question one?\n\x1b]0;hidden\nhidden two\x07Question two?"), ["Question one?", "Question two?"]);
  assert.deepEqual(excerptLines("Question?\n\x1b]0;never ends\nhidden"), ["Question?"]);
  // Characters that turn the direction of text, and C0 controls.
  assert.deepEqual(excerptLines("Allow‮ evil‬ \x07now?"), ["Allow evil now?"]);
  // A long screen is cut inside a string: the scan starts after the string, never inside it. So no
  // text of the string shows, and the visible end stays (a scan of the whole text keeps `Before` too).
  const long = `Before\n\x1b]0;${"hidden line\n".repeat(30000)}\x07\nAfter?`;
  const lines = excerptLines(long);
  assert.ok(lines.every((line) => !line.includes("hidden")), JSON.stringify(lines));
  assert.equal(lines.at(-1), "After?");
});

test("host stats from malformed /proc text give no reading, never a wrong number or a throw", () => {
  for (const stat of [null, undefined, "", "garbage", "cpu  1 2 3", "cpu  1 2 x 4", "cpu  1e999 2 3 4", "intr 1 2 3 4\ncpu0 1 2 3 4"]) {
    assert.equal(cpuTimes(stat), null, JSON.stringify(stat));
  }
  assert.deepEqual(cpuTimes("cpu  10 0 10 70 10 0 0 0 0 0\ncpu0 1 2 3 4"), [20, 100]);
  // No earlier reading, or a counter that went back (a reboot): no percent.
  assert.equal(cpuPercent(null, [20, 100]), null);
  assert.equal(cpuPercent([20, 100], [20, 100]), null);
  assert.equal(cpuPercent([20, 100], [10, 50]), null);
  // Busy time that went back reads 0 %, never below.
  assert.equal(cpuPercent([50, 100], [40, 200]), 0);
  assert.equal(cpuPercent([20, 100], [70, 200]), 50);
  for (const info of [null, undefined, "", "MemTotal: 100 kB", "MemTotal: 0 kB\nMemAvailable: 0 kB", "MemTotal: 100 kB\nMemAvailable: 200 kB", "MemTotal: x kB\nMemAvailable: 1 kB"]) {
    assert.equal(memory(info), null, JSON.stringify(info));
  }
  assert.deepEqual(memory("MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 250 kB"), { used: 750 * 1024, total: 1000 * 1024 });
});

test("the alert queue is the Needs you order: pinned first, then the agents() order", () => {
  const blocked = agent("blocked");
  const error = agent("error");
  const parent = agent("idle");
  const pinned = agent("blocked", { pinned: true });
  const terminals = [{ address: "t990", parent: parent.address, state: "live", status: "blocked" }];
  const needs = sections(rowsOf({ agents: [agent("working"), blocked, error, parent, agent("done"), pinned], terminals })).needs;
  assert.deepEqual(needs.map((r) => r.pane), [pinned.pane, blocked.pane, error.pane, parent.pane]);
});

// The entry and panel copies of main.js, loaded with stand-ins for the herdr and gpui modules. The
// stand-in `run` queues each command, as the app does; `flush` applies the queue to the layout:
// a pane focus, a stack's selected child, a node's width or hidden flag. The layout is a copy of
// the real tenant-hairline template.
const HAIRLINE_TEXT = readFileSync(new URL("../../../layouts-local/tenant-hairline.json", import.meta.url), "utf8");
const STUBS = {
  "gpui-kit": `
    export class View {}
    export const div = () => globalThis.__overview.element();
    export const svg = () => globalThis.__overview.element();
    export const image = () => globalThis.__overview.element();
  `,
  "gpui-base": `
    export const h_flex = () => globalThis.__overview.element();
    export const v_flex = () => globalThis.__overview.element();
    export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) };
  `,
  herdr: `
    const s = () => globalThis.__overview;
    export const agents = () => s().agents;
    export const terminals = () => [];
    export const panes = () => [];
    export const spaces = () => s().spaces;
    export const machines = () => s().machines;
    export const layout = () => s().tree;
    export const props = () => s().props;
    export const run = (name, args) => { s().queue.push([name, args]); return null; };
    export const theme = () => new Proxy({}, { get: () => "#808080" });
    export const shared = (key) => s().shared[key] ?? null;
    export const setShared = (key, value) => { s().shared[key] = value; return null; };
    export const settings = () => ({ theme: "obsidian-hairline", zoom: 1 });
    export const readTextFile = (path, opts) => s().readTextFile(path, opts);
    export const checking = () => false;
    export const notify = (note) => { s().notes.push(note); return "n1"; };
    export const exec = (cmd, args, opts) => s().exec(cmd, args, opts);
  `,
};

// An element that keeps its id, its click handler and its children, and takes every other call.
function element() {
  const node = { id: null, click: null, kids: [] };
  const el = new Proxy(node, {
    get(target, prop) {
      if (prop === "__node") return target;
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "id") return (id) => { target.id = id; return el; };
      if (prop === "on_click") return (fn) => { target.click = fn; return el; };
      if (prop === "child") return (kid) => { target.kids.push(kid); return el; };
      if (prop === "children") return (kids) => { target.kids.push(...kids); return el; };
      if (prop === "when") return (on, fn) => (on ? fn(el) : el);
      return () => el;
    },
  });
  return el;
}
const byId = (el, id) => {
  const node = el?.__node;
  if (!node) return null;
  if (node.id === id) return node;
  for (const kid of node.kids) {
    const found = byId(kid, id);
    if (found) return found;
  }
  return null;
};
const nodeOf = (tree, id) => pathTo(tree, id)?.at(-1);
let modSeq = 0;

async function withCopies(fn, { runSpawn = false } = {}) {
  const state = {
    agents: [], spaces: [], machines: [], tree: null, props: {}, queue: [], shared: {}, notes: [], focused: [], timers: [],
    readTextFile: async () => null,
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
    element,
  };
  const flush = () => {
    for (const [name, args] of state.queue.splice(0)) {
      if (name === "pane.focus") state.focused.push(args.pane);
      else if (name === "layout.select") nodeOf(state.tree, args.stack).active = args.child;
      else if (name === "layout.resize") nodeOf(state.tree, args.id).size = { px: args.px };
      else if (name === "layout.show" || name === "layout.hide") nodeOf(state.tree, args.id).hidden = name === "layout.hide";
    }
  };
  const store = new Map();
  const pending = [];
  const cx = {
    notify() {},
    spawn(task) {
      if (!runSpawn) return;
      const p = Promise.resolve().then(() => task(cx));
      pending.push(p);
    },
    timer: { every: (_ms, tick) => (state.timers.push(tick), { cancel() {} }), after: () => ({ cancel() {} }) },
  };
  const drain = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  globalThis.__overview = state;
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const hooks = registerHooks({
    resolve: (specifier, context, next) => (specifier in STUBS ? { url: `overview-stub:${specifier}`, shortCircuit: true } : next(specifier, context)),
    load: (url, context, next) => (url.startsWith("overview-stub:") ? { format: "module", shortCircuit: true, source: STUBS[url.slice("overview-stub:".length)] } : next(url, context)),
  });
  try {
    const { default: Overview } = await import(`../main.js?case=${++modSeq}`);
    // A new copy as the app makes one for a block with these props.
    const copy = async (props) => {
      state.props = props;
      const view = new Overview();
      view.init(props, cx);
      return view;
    };
    // One click on the entry, as the owner gives it, then the app runs the queued commands.
    const click = (entry) => {
      state.props = { view: "entry" };
      byId(entry.render(cx), "overview-toggle").click();
      flush();
    };
    await fn({ state, copy, click, cx, drain });
  } finally {
    hooks.deregister();
    delete globalThis.__overview;
    delete globalThis.localStorage;
  }
}

test("a click on the entry: shown hides, an alert focuses its first pane and shows, a folded rail unfolds for a show", async () => {
  await withCopies(async ({ state, copy, click }) => {
    const entry = await copy({ view: "entry" });
    // The panel is a block above the lists: it shows and hides, and the lists always show.
    const shown = () => !nodeOf(state.tree, "overview").hidden;
    const lists = () => !nodeOf(state.tree, "sidebar-lists").hidden;
    const width = () => nodeOf(state.tree, "sidebar").size.px;
    const working = agent("working");
    const blocked = agent("blocked");
    const pinned = agent("blocked", { pinned: true });
    const fresh = () => {
      state.tree = JSON.parse(HAIRLINE_TEXT);
      state.focused = [];
    };

    // Closed with an alert: the first pane of the queue gets the focus and the panel shows above the lists.
    fresh();
    state.agents = [working, blocked, pinned];
    click(entry);
    assert.deepEqual(state.focused, [pinned.pane]);
    assert.equal(shown(), true);
    assert.equal(lists(), true);
    // Shown: the click hides the panel, also with the alert, and moves no focus.
    click(entry);
    assert.deepEqual(state.focused, [pinned.pane]);
    assert.equal(shown(), false);
    assert.equal(lists(), true);

    // Closed with no alert: the panel shows, no focus. A new entry copy (no record of the open) hides it.
    fresh();
    state.agents = [working];
    click(entry);
    assert.deepEqual(state.focused, []);
    assert.equal(shown(), true);
    click(await copy({ view: "entry" }));
    assert.equal(shown(), false);

    // Folded rail, closed, with an alert: focus, the rail gets the width that the fold control
    // saved, and the panel shows. The next click hides the panel and keeps that width.
    fresh();
    nodeOf(state.tree, "sidebar").size = { px: 44 };
    state.shared = { "sidebar.width": 300, "sidebar.collapsed": true };
    state.agents = [working, blocked];
    click(entry);
    assert.deepEqual(state.focused, [blocked.pane]);
    assert.equal(width(), 300);
    assert.equal(state.shared["sidebar.collapsed"], false);
    assert.equal(shown(), true);
    click(entry);
    assert.equal(shown(), false);
    assert.equal(width(), 300);
    assert.equal(state.shared["sidebar.width"], 300, "the fold control still finds its width");

    // Folded rail, closed, no alert, no saved width: the rail gets the fold control's default.
    fresh();
    nodeOf(state.tree, "sidebar").size = { px: 44 };
    state.shared = { "sidebar.collapsed": true };
    state.agents = [working];
    click(entry);
    assert.equal(width(), 268);
    assert.equal(state.shared["sidebar.collapsed"], false);
    assert.equal(shown(), true);

    // Shown while the owner folded the rail by hand: the click hides the panel, the rail stays folded.
    nodeOf(state.tree, "sidebar").size = { px: 44 };
    state.shared["sidebar.collapsed"] = true;
    click(entry);
    assert.equal(shown(), false);
    assert.equal(width(), 44);
    assert.equal(state.shared["sidebar.collapsed"], true);

    // An older personal layout: the panel in the stack `sidebar-body` over the lists. The click
    // selects it with the focus, and the next click selects the lists again.
    fresh();
    const rail = nodeOf(state.tree, "sidebar");
    const old = rail.children.filter((c) => c.id === "overview" || c.id === "sidebar-lists");
    delete old[0].hidden;
    rail.children.splice(rail.children.indexOf(old[0]), 2, { id: "sidebar-body", type: "stack", active: "sidebar-lists", children: [old[1], old[0]] });
    state.agents = [working, blocked];
    click(entry);
    assert.deepEqual(state.focused, [blocked.pane]);
    assert.equal(nodeOf(state.tree, "sidebar-body").active, "overview");
    click(entry);
    assert.equal(nodeOf(state.tree, "sidebar-body").active, "sidebar-lists");

    // A personal layout with the panel in the right rail: the folded left rail stays folded.
    fresh();
    const panel = nodeOf(state.tree, "overview");
    nodeOf(state.tree, "sidebar").children = nodeOf(state.tree, "sidebar").children.filter((c) => c !== panel);
    delete panel.hidden;
    nodeOf(state.tree, "right").children.push(panel);
    nodeOf(state.tree, "sidebar").size = { px: 44 };
    state.shared = { "sidebar.collapsed": true };
    state.agents = [working, blocked];
    click(entry);
    assert.deepEqual(state.focused, [blocked.pane]);
    assert.equal(nodeOf(state.tree, "right").active, "overview");
    assert.equal(width(), 44);
    assert.equal(state.shared["sidebar.collapsed"], true);

    // A layout without the panel node: a warning, and neither a focus nor a change.
    fresh();
    nodeOf(state.tree, "sidebar").children = nodeOf(state.tree, "sidebar").children.filter((c) => c.id !== "overview");
    nodeOf(state.tree, "sidebar").size = { px: 44 };
    state.shared = { "sidebar.collapsed": true };
    state.notes = [];
    click(entry);
    assert.deepEqual(state.focused, []);
    assert.equal(state.notes.length, 1);
    assert.equal(width(), 44);
    assert.equal(state.shared["sidebar.collapsed"], true);
  });
});

test("a new alert alone opens nothing: it only changes the entry's count", async () => {
  await withCopies(async ({ state, copy, cx }) => {
    state.tree = JSON.parse(HAIRLINE_TEXT);
    state.agents = [agent("working")];
    const entry = await copy({ view: "entry" });
    const panel = await copy({ view: "panel", close_on_focus: true });
    state.props = { view: "entry" };
    entry.render(cx);
    state.agents = [...state.agents, agent("blocked")];
    for (let i = 0; i < 3; i++) {
      for (const tick of state.timers) tick(cx);
      state.props = { view: "entry" };
      entry.render(cx);
      state.props = { view: "panel", close_on_focus: true };
      panel.render(cx);
    }
    assert.deepEqual(state.queue, []);
    assert.equal(nodeOf(state.tree, "overview").hidden, true);
  });
});

// Real output captured from an Apple Silicon Mac (macOS 27.3, 16 GiB RAM, 16384 B pages).
const REAL_MAC_SYSCTL = "17179869184\n16384\n";
const REAL_MAC_VM_STAT = [
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
  "Pages free:                                   175286.",
  "Pages active:                                 135798.",
  "Pages inactive:                               138347.",
  "Pages speculative:                              5856.",
  "Pages throttled:                                   0.",
  "Pages wired down:                             184895.",
  "Pages purgeable:                                2200.",
  "File-backed pages:                            142473.",
  "Anonymous pages:                              137528.",
  "Pages stored in compressor:                   752732.",
  "Pages occupied by compressor:                 367794.",
].join("\n");
const REAL_MAC_IOSTAT = [
  "      cpu",
  " us sy id",
  "  8  3 89",
  " 50 25 26",
].join("\n");
const REAL_MAC_IOSTAT_FULL = [
  "              disk0               disk4       cpu    load average",
  "    KB/t  tps  MB/s     KB/t  tps  MB/s  us sy id   1m   5m   15m",
  "   41.41  114  4.62   405.24    0  0.01   7  3 90  2.04 1.93 1.85",
  "  685.33    3  1.99     0.00    0  0.00   3  2 95  2.04 1.93 1.85",
].join("\n");
const REAL_MAC_STDOUT = `---SYSCTL---\n${REAL_MAC_SYSCTL}---VM_STAT---\n${REAL_MAC_VM_STAT}\n---IOSTAT---\n${REAL_MAC_IOSTAT}\n`;

test("macOS stats parsers handle real Mac output and return null (never false zero) on bad or partial text", () => {
  assert.deepEqual(sysctlMemory(REAL_MAC_SYSCTL), { memsize: 17179869184, pagesize: 16384 });
  assert.deepEqual(macMemory(REAL_MAC_SYSCTL, REAL_MAC_VM_STAT), {
    used: ((137528 - 2200) + 184895 + 367794) * 16384,
    total: 17179869184,
  });
  // Zero purgeable pages is valid, not missing.
  assert.deepEqual(macMemory(REAL_MAC_SYSCTL, REAL_MAC_VM_STAT.replace("2200.", "0.")), {
    used: (137528 + 184895 + 367794) * 16384,
    total: 17179869184,
  });
  assert.equal(iostatCpuPercent(REAL_MAC_IOSTAT), 74);
  assert.equal(iostatCpuPercent(REAL_MAC_IOSTAT_FULL), 5);
  assert.deepEqual(parseMacStats({ code: 0, stdout: REAL_MAC_STDOUT, stderr: "" }), {
    darwin: true,
    cpu: 74,
    mem: { used: 11272470528, total: 17179869184 },
  });

  // Single-sample iostat (since-boot only) or bogus 0/0/0 row must yield null, never boot average or 100%.
  for (const bad of [null, undefined, "", "us sy id\n 8 3 89\n", "us sy id\n 8 3 89\n 0 0 0\n", "us sy id\n 8 3 89\n x y z\n", "us sy id\n 8 3 89\n 50 50 50\n"]) {
    assert.equal(iostatCpuPercent(bad), null, JSON.stringify(bad));
  }
  for (const bad of [null, undefined, "", "17179869184\n", "0\n16384\n", "17179869184\n0\n", "17179869184\nabc\n"]) {
    assert.equal(sysctlMemory(bad), null, JSON.stringify(bad));
  }
  // Missing required vm_stat lines or used > total must yield null, never false zero.
  assert.equal(macMemory(REAL_MAC_SYSCTL, REAL_MAC_VM_STAT.replace(/^Anonymous pages:.*$/m, "")), null);
  assert.equal(macMemory(REAL_MAC_SYSCTL, REAL_MAC_VM_STAT.replace(/^Pages occupied by compressor:.*$/m, "")), null);
  assert.equal(macMemory("16384\n16384\n", REAL_MAC_VM_STAT), null);

  // Partial failure: one failing tool leaves the other value intact and sets the failed one to null.
  assert.deepEqual(parseMacStats({ code: 0, stdout: `---SYSCTL---\n${REAL_MAC_SYSCTL}---VM_STAT---\n${REAL_MAC_VM_STAT}\n---IOSTAT---\n`, stderr: "" }), {
    darwin: true,
    cpu: null,
    mem: { used: 11272470528, total: 17179869184 },
  });
  assert.deepEqual(parseMacStats({ code: 0, stdout: `---SYSCTL---\n---VM_STAT---\n---IOSTAT---\n${REAL_MAC_IOSTAT}\n`, stderr: "" }), {
    darwin: true,
    cpu: 74,
    mem: null,
  });
  // Non-Darwin exit, non-zero exit, missing markers, and missing-sh error helper.
  assert.deepEqual(parseMacStats({ code: NOT_DARWIN_CODE, stdout: "", stderr: "" }), { darwin: false, cpu: null, mem: null });
  assert.deepEqual(parseMacStats({ code: 1, stdout: REAL_MAC_STDOUT, stderr: "" }), { darwin: null, cpu: null, mem: null });
  assert.deepEqual(parseMacStats({ code: 0, stdout: "---SYSCTL---\n17179869184\n16384\n", stderr: "" }), { darwin: null, cpu: null, mem: null });
  assert.equal(missingShError(new Error("cannot start sh: No such file")), true);
  assert.equal(missingShError(new Error("cannot run sh: No such file")), true);
  assert.equal(missingShError(new Error("sh took longer than 4 s and was stopped")), false);
});

test("host stats remember Linux vs macOS per machine, never overlap per machine, and re-probe after reconnect", async () => {
  await withCopies(async ({ state, copy, cx, drain }) => {
    state.tree = JSON.parse(HAIRLINE_TEXT);
    nodeOf(state.tree, "hosts").hidden = false;
    state.spaces = [
      { id: "sp-local", name: "here", machine: null, tabs: [] },
      { id: "mac/sp-1", name: "mac-repo", machine: "mac", tabs: [] },
      { id: "win/sp-1", name: "win-repo", machine: "win", tabs: [] },
    ];
    state.machines = [
      { name: null, layout: "ready" },
      { name: "mac", layout: "ready" },
      { name: "win", layout: "ready" },
    ];

    const procCalls = [];
    const execCalls = [];
    let procSeq = 0;
    let macGate = null;
    let macMode = "macos";
    let localReject = false;

    state.readTextFile = async (path, opts) => {
      const on = opts?.on ?? null;
      procCalls.push({ on, path });
      if (on === null) {
        if (localReject) throw new Error("transient read error");
        procSeq += 1;
        if (path === "/proc/stat") return `cpu  ${10 * procSeq} 0 10 ${70 * procSeq} 10 0 0 0\n`;
        return "MemTotal: 1000 kB\nMemAvailable: 250 kB\n";
      }
      if (on === "mac" && macMode === "linux") {
        if (path === "/proc/stat") return "cpu  20 0 10 70 0 0 0 0\n";
        return "MemTotal: 2000 kB\nMemAvailable: 500 kB\n";
      }
      return null;
    };
    state.exec = async (cmd, args, opts) => {
      execCalls.push({ cmd, on: opts?.on ?? null, timeout: opts?.timeout });
      if (opts?.on === "win") return { code: NOT_DARWIN_CODE, stdout: "", stderr: "" };
      if (macGate) await macGate;
      return { code: 0, stdout: REAL_MAC_STDOUT, stderr: "" };
    };

    const hostsView = await copy({ view: "hosts" });
    // Tick 1: Linux local stays on /proc (no exec); Mac remote probes /proc once then runs macOS exec;
    // Windows remote probes /proc, gets NOT_DARWIN_CODE, and caches "none" for one minute.
    hostsView.readAll(10_000, cx);
    await drain();
    assert.equal(execCalls.filter((c) => c.on === null).length, 0, "Linux machine never starts a macOS command");
    assert.equal(execCalls.filter((c) => c.on === "mac").length, 1);
    assert.equal(execCalls.find((c) => c.on === "mac").timeout > 0, true);
    assert.equal(hostsView.hub.load["mac"].cpu, 74);
    assert.deepEqual(hostsView.hub.load["mac"].mem, { used: 11272470528, total: 17179869184 });
    assert.deepEqual(hostsView.hub.load[""].mem, { used: 750 * 1024, total: 1000 * 1024 });

    // Tick 2: Mac skips /proc completely; Linux still never runs exec; Windows is skipped for one minute.
    const procBefore = procCalls.length;
    const execBefore = execCalls.length;
    hostsView.readAll(15_000, cx);
    await drain();
    assert.equal(procCalls.slice(procBefore).filter((c) => c.on === "mac").length, 0, "Mac does not retry /proc");
    assert.equal(procCalls.slice(procBefore).filter((c) => c.on === "win").length, 0, "unsupported host skipped for one minute");
    assert.equal(execCalls.slice(execBefore).filter((c) => c.on === null).length, 0, "Linux never runs exec");
    assert.equal(execCalls.slice(execBefore).filter((c) => c.on === "mac").length, 1);
    assert.equal(execCalls.slice(execBefore).filter((c) => c.on === "win").length, 0);

    // At most one call in flight per machine: a second tick while mac's exec is pending starts none.
    let releaseMac;
    macGate = new Promise((r) => { releaseMac = r; });
    const execBeforeBusy = execCalls.length;
    hostsView.readAll(20_000, cx);
    await Promise.resolve();
    hostsView.readAll(25_000, cx);
    await Promise.resolve();
    assert.equal(execCalls.slice(execBeforeBusy).filter((c) => c.on === "mac").length, 1, "no overlapping exec per machine");
    releaseMac();
    macGate = null;
    await drain();

    // Transient /proc rejection on Linux does not trigger a macOS command.
    localReject = true;
    const execBeforeErr = execCalls.length;
    hostsView.readAll(30_000, cx);
    await drain();
    assert.equal(execCalls.slice(execBeforeErr).filter((c) => c.on === null).length, 0);
    localReject = false;

    // Reconnect: mac goes unavailable then returns as a Linux machine -> re-probed fresh.
    state.machines = [
      { name: null, layout: "ready" },
      { name: "mac", layout: "unavailable" },
      { name: "win", layout: "ready" },
    ];
    hostsView.readAll(31_000, cx);
    assert.equal(hostsView.hub.load["mac"].source, null);
    assert.equal(hostsView.hub.load["mac"].cpu, null);
    assert.equal(hostsView.hub.load["mac"].mem, null);

    macMode = "linux";
    state.machines = [
      { name: null, layout: "ready" },
      { name: "mac", layout: "ready" },
      { name: "win", layout: "ready" },
    ];
    const procBeforeRe = procCalls.length;
    const execBeforeRe = execCalls.length;
    hostsView.readAll(36_000, cx);
    await drain();
    assert.equal(procCalls.slice(procBeforeRe).filter((c) => c.on === "mac").length, 2, "reconnected machine re-probes /proc");
    assert.equal(execCalls.slice(execBeforeRe).filter((c) => c.on === "mac").length, 0);
    assert.deepEqual(hostsView.hub.load["mac"].mem, { used: 1500 * 1024, total: 2000 * 1024 });
  }, { runSpawn: true });

  // Local Mac (machine === null): exec receives no `on` property and skips /proc after probe;
  // an unprobed machine whose /proc read rejects never starts a macOS command.
  await withCopies(async ({ state, copy, cx, drain }) => {
    state.tree = JSON.parse(HAIRLINE_TEXT);
    nodeOf(state.tree, "hosts").hidden = false;
    state.spaces = [
      { id: "sp-local", name: "mac-local", machine: null, tabs: [] },
      { id: "glitch/sp-1", name: "glitch-repo", machine: "glitch", tabs: [] },
    ];
    state.machines = [
      { name: null, layout: "ready" },
      { name: "glitch", layout: "ready" },
    ];
    const procCalls = [];
    const execOpts = [];
    state.readTextFile = async (path, opts) => {
      const on = opts?.on ?? null;
      procCalls.push({ on, path });
      if (on === "glitch") throw new Error("hc exec: timed out");
      return null;
    };
    state.exec = async (_cmd, _args, opts) => {
      execOpts.push(opts);
      return { code: 0, stdout: REAL_MAC_STDOUT, stderr: "" };
    };
    const hostsView = await copy({ view: "hosts" });
    hostsView.readAll(10_000, cx);
    await drain();
    assert.equal(execOpts.length, 1, "only local Mac ran exec; rejected /proc did not");
    assert.equal("on" in execOpts[0], false, "local Mac exec omits `on`");
    assert.equal(hostsView.hub.load[""].cpu, 74);
    assert.equal(hostsView.hub.load["glitch"].source, null);

    const procBefore = procCalls.length;
    hostsView.readAll(15_000, cx);
    await drain();
    assert.equal(procCalls.slice(procBefore).filter((c) => c.on === null).length, 0, "local Mac skips /proc after probe");
  }, { runSpawn: true });
});
