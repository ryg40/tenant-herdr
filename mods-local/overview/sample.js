// The fixed sample that `herdr-app check` draws (checking() is true there and the app has no
// agents): every section, two machines, the "+N idle" row, host cards with load and ports, the
// excerpt of a blocked agent. Never used in a live window.

const claude = { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, tile: null, color: null, shell: false, agent: true };
const pi = { key: "pi", name: "Pi", icon: "icons/pi.svg", tint: true, tile: null, color: null, shell: false, agent: true };

const tab = (id, name, named = true) => ({ id, index: 1, name, named, active: false, status: null, panes: 1, zoomed: false, settled: false, settled_at: null, changed_at: null, working_since: null });

const spaces = [
  { id: "sp-a", index: 1, name: "example-app", named: false, folder: "/home/user/git/example-app", machine: null, branch: "main", active: true, status: "blocked",
    tabs: [tab("tb-a1", "coordinator"), tab("tb-a2", "worker"), tab("tb-a3", "scout"), tab("tb-a4", "3", false)] },
  { id: "sp-b", index: 2, name: "docs-site", named: false, folder: "/home/user/git/docs-site", machine: null, branch: "main", active: false, status: "done",
    tabs: [tab("tb-b1", "worker"), tab("tb-b2", "coordinator")] },
  { id: "server-1/sp-c", index: 3, name: "api-server", named: false, folder: "/home/user/git/api-server", machine: "server-1", branch: "local-dev", active: false, status: "blocked",
    tabs: [tab("server-1/tb-c1", "coordinator"), tab("server-1/tb-c2", "worker"), tab("server-1/tb-c3", "reviewer"), tab("server-1/tb-c4", "worker-2")] },
  { id: "server-1/sp-d", index: 4, name: "build-tools", named: false, folder: "/home/user/git/build-tools", machine: "server-1", branch: "local-dev", active: false, status: "working",
    tabs: [tab("server-1/tb-d1", "worker"), tab("server-1/tb-d2", "coordinator"), tab("server-1/tb-d3", "scout")] },
];

const agent = (address, space, tabId, status, title, program = claude, more = {}) => {
  const s = spaces.find((x) => x.id === space);
  const t = s.tabs.find((x) => x.id === tabId);
  return { address, pane: `p-${address}`, space, space_name: s.name, tab: tabId, tab_index: t.index, tab_name: t.name, status, app: program.key, program, title, pane_name: null, seq: 1, pinned: false, focused: false, ...more };
};

const agents = [
  agent("t2", "sp-a", "tb-a1", "blocked", "✳ Example-app worker port migration"),
  agent("t3", "sp-a", "tb-a2", "done", "✳ Cache pruning report and checklist"),
  agent("t4", "sp-a", "tb-a3", "idle", "π - example-app-worker", pi),
  agent("t5", "sp-a", "tb-a4", "idle", "claude"),
  agent("t6", "sp-b", "tb-b1", "done", "✳ Docs-site link check index rule", claude, { pinned: true }),
  agent("t7", "sp-b", "tb-b2", "idle", "HANDOFF-coordinator-2 docs-site sidebar"),
  agent("server-1/t1", "server-1/sp-c", "server-1/tb-c1", "blocked", "✳ API-server token refresh merge and route cleanup fixes"),
  agent("server-1/t2", "server-1/sp-c", "server-1/tb-c2", "idle", "API-rate-limits task-204a"),
  agent("server-1/t3", "server-1/sp-c", "server-1/tb-c3", "working", "π - api-server-wt-schema-diff-session", pi),
  agent("server-1/t4", "server-1/sp-c", "server-1/tb-c4", "idle", "π - api-server", pi),
  agent("server-1/t5", "server-1/sp-d", "server-1/tb-d1", "working", "✳ Build-tools zero-copy batch run"),
  agent("server-1/t6", "server-1/sp-d", "server-1/tb-d2", "idle", "HANDOFF-12-build-coordinator takeover"),
  agent("server-1/t7", "server-1/sp-d", "server-1/tb-d3", "idle", "✳ Lint pass on the sample templates"),
];

const panes = agents.map((a) => ({ pane: a.pane, terminal: a.address, tab: a.tab, title: a.title, name: null, cwd: null, branch: a.space.startsWith("server-1/") ? "local-dev" : "main", status: a.status, app: a.app, program: a.program, focused: false, zoomed: false, movable: false }));

// A sub-agent without a pane, blocked under an idle agent: it pulls its parent into Needs you.
const terminals = [{ address: "server-1/t9", parent: "server-1/t6", state: "live", status: "blocked" }];

const ago = (minutes) => Date.now() - minutes * 60000;
const changed = Object.fromEntries([
  ["t2", 1], ["t3", 1], ["t4", 53], ["t5", 40], ["t6", 420], ["t7", 51], ["server-1/t1", 1], ["server-1/t2", 5],
  ["server-1/t3", 2], ["server-1/t4", 33], ["server-1/t5", 42], ["server-1/t6", 3], ["server-1/t7", 90],
].map(([address, minutes]) => [address, { s: "sample", at: ago(minutes) }]));

const port = (port, name, machine) => ({ port, pid: port, name, address: `localhost:${port}`, machine, reachable: machine === null });

export const SAMPLE = {
  agents,
  terminals,
  spaces,
  panes,
  machines: [{ name: null, layout: "ready" }, { name: "server-1", layout: "ready" }],
  ports: {
    bySpace: {
      "sp-a": [port(33199, "claude", null), port(34169, "claude", null), port(5173, "vite", null)],
      "server-1/sp-c": [port(4827, "MainThread", "server-1"), port(5482, "ssh", "server-1"), port(19222, "ssh", "server-1"), port(35361, "MainThread", "server-1"), port(36541, "MainThread", "server-1"), port(37043, "aws", "server-1"), port(38239, "claude", "server-1")],
    },
    external: [],
  },
  load: { "": { cpu: 16, mem: { used: 77, total: 100 } }, "server-1": { cpu: 14, mem: { used: 26, total: 100 } } },
  changed,
  // The screen of the blocked agent t2, as `hc read` gives it: the check draws its excerpt, the
  // last 3 lines that say something (the rule and the empty line under them say nothing).
  screens: {
    t2: [
      "Which layout do you want for the rail?",
      "\x1b[1m3. Keep the current layout\x1b[0m",
      "4. Type something.",
      "Enter to select · ↑/↓ to navigate · Esc to cancel",
      "────────────────────────────────",
      "",
    ].join("\n"),
  },
  layout: {
    id: "root", type: "row", children: [
      { id: "sidebar", type: "column", size: { px: 260 }, children: [
        { id: "overview-entry", type: "block", content: { mod: "overview", props: { view: "entry" } } },
        { id: "overview", type: "block", content: { mod: "overview", props: { view: "panel", close_on_focus: true } }, size: { weight: 0.5 } },
        { id: "sidebar-lists", type: "column", size: { weight: 1 }, children: [] },
      ] },
    ],
  },
};
