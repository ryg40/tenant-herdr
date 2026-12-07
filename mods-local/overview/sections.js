// The Overview's rows and sections. Pure (no herdr imports), so `node --test mods-local/overview/`
// loads it. The section rules and their order are the earlier app's Overview.

/** Idle rows shown before the "+N idle" row that opens the rest. */
export const IDLE_SHOWN = 5;

/** The sections, top to bottom. */
export const SECTIONS = ["needs", "ready", "working", "idle"];

// As the shipped agents mod ranks a status: the most urgent wins.
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };

/**
 * The section of a status word. Blocked and error need you, done is ready for review, working
 * works. Idle and any other word (unknown, none) go to Idle, as the earlier app files an unknown status:
 * no agent vanishes from the page.
 */
export function sectionOf(status) {
  switch (status) {
    case "blocked":
    case "error":
      return "needs";
    case "done":
      return "ready";
    case "working":
      return "working";
    default:
      return "idle";
  }
}

// A sub-agent's word as the shipped agents mod reads it: error counts as blocked; its done is
// its parent's news, so it counts as idle.
const kidWord = (s) => (s === "error" ? "blocked" : s === "done" ? "idle" : s);

/**
 * The status that places an agent: its own, or a more urgent one of its live sub-agents that have
 * no row of their own (no pane, so not in agents()). A sub-agent with a pane has its own row, so it
 * never moves its parent: one blocked terminal is one row in Needs you. A child started with
 * `--no-notify` (`notify: false`) is driven by its parent and does not move it either.
 */
export function placeStatus(agent, children, listed) {
  let best = agent.status;
  // The agent's own error needs you as much as blocked: it ranks as blocked, so no sub-agent moves
  // it out of Needs you, and the row keeps the status error.
  let rank = RANK[best === "error" ? "blocked" : best] ?? 0;
  const seen = new Set([agent.address]);
  // A chain of sub-agents can be long: the walk keeps its own stack (one iterator per level), not
  // one call frame per sub-agent. It visits the sub-agents in the order of a recursive walk, each
  // once (`seen`), so it gives the same result.
  const stack = [(children.get(agent.address) ?? [])[Symbol.iterator]()];
  while (stack.length) {
    const next = stack[stack.length - 1].next();
    if (next.done) {
      stack.pop();
      continue;
    }
    const kid = next.value;
    if (listed.has(kid.address) || seen.has(kid.address) || kid.notify === false) continue;
    seen.add(kid.address);
    const word = kidWord(kid.status);
    if ((RANK[word] ?? 0) > rank) {
      best = word;
      rank = RANK[word];
    }
    stack.push((children.get(kid.address) ?? [])[Symbol.iterator]());
  }
  return best;
}

// From the shipped agents mod: drops what an agent puts before its title (a status glyph or
// spinner and the separator after it, Codex's "[ ! ] " mark), but keeps an opening bracket, a
// quote or an emoji.
export const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]️?(?=\s)|(?!(?:\p{Emoji}️|[#*]⃣))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

// The agent's own title when it says something: not its address, its program, a path or user@host.
function telling(a) {
  const live = clean(a.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((a.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const prog = a.program?.name;
  if (!live || path || live === a.address || live === prog || live.includes("@")) return null;
  if (live.toLowerCase() === a.program?.key) return null;
  return live;
}

/** The machine of an address: `vps/t7` is on vps, a bare `t7` on this computer (null). */
export const machineOf = (address) => (typeof address === "string" && address.includes("/") ? address.split("/")[0] : null);

/**
 * One row per agent of agents(), in its order (space, tab, pane). `title` is what the agent says it
 * does, else its name; `name` is its pane's name, else its tab's name when someone named the tab,
 * else its program. `status` places the row (see placeStatus); `own` is the agent's own status,
 * `seq` the agent's count of status changes.
 */
export function rowsOf({ agents = [], terminals = [], spaces = [], panes = [] } = {}) {
  const listed = new Set(agents.map((a) => a.address));
  const children = new Map();
  for (const t of terminals) {
    if (!t?.parent || t.state !== "live") continue;
    if (!children.has(t.parent)) children.set(t.parent, []);
    children.get(t.parent).push(t);
  }
  const tabs = new Map();
  for (const s of spaces) for (const tab of s.tabs ?? []) tabs.set(tab.id, { tab, space: s });
  const paneOf = new Map(panes.map((p) => [p.pane, p]));
  return agents.map((a, order) => {
    const where = tabs.get(a.tab);
    const prog = a.program?.name || null;
    const name = a.pane_name || (where?.tab.named ? where.tab.name : null) || prog || a.address;
    const title = telling(a) ?? name;
    const detail = title === name ? (prog && prog !== name ? prog : null) : name;
    return {
      address: a.address,
      pane: a.pane,
      order,
      status: placeStatus(a, children, listed),
      own: a.status,
      seq: a.seq ?? null,
      title,
      name,
      detail,
      space: a.space,
      spaceName: a.space_name || where?.space.name || "",
      branch: paneOf.get(a.pane)?.branch ?? where?.space.branch ?? null,
      machine: where ? (where.space.machine ?? null) : machineOf(a.address),
      program: a.program ?? null,
      pinned: Boolean(a.pinned),
      focused: Boolean(a.focused),
      since: null,
    };
  });
}

/**
 * Stamps each row whose section changed, in `changed` ({address: {s, at}}), as the shipped agents
 * mod does: done and idle count as one, since looking at a finished agent turns done into idle.
 * A row seen for the first time gets `firstSeen(row)` (its tab's last change), else `now`.
 * Forgets rows gone for 30 days. Returns true when `changed` was modified.
 */
export function track(changed, rows, now, firstSeen = () => null) {
  let dirty = false;
  for (const r of rows) {
    const s = r.status === "done" ? "idle" : sectionOf(r.status);
    const was = changed[r.address];
    if (was?.s === s) continue;
    changed[r.address] = { s, at: was ? now : (firstSeen(r) ?? now) };
    dirty = true;
  }
  // The expiry runs whether or not a row changed; a deleted record marks the store dirty, so it is
  // saved.
  const listed = new Set(rows.map((r) => r.address));
  for (const [k, c] of Object.entries(changed)) {
    if (listed.has(k) || !(now - c.at > 30 * 86400000)) continue;
    delete changed[k];
    dirty = true;
  }
  return dirty;
}

/**
 * The `changed` record as `localStorage.getItem("changed")` gives it (a JSON string or null).
 * Stored data can be old or edited: only entries whose value is an object with a string `s` and a
 * finite number `at` are kept, so `track` never meets a bad one. Any other record gives {}. Never
 * throws.
 */
export function readChanged(json) {
  const out = {};
  let data;
  try {
    data = JSON.parse(json ?? "{}");
  } catch {
    return out;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return out;
  for (const [address, v] of Object.entries(data)) {
    // A "__proto__" key would set the prototype, not an entry.
    if (address === "__proto__" || !v || typeof v !== "object" || typeof v.s !== "string" || !Number.isFinite(v.at)) continue;
    out[address] = { s: v.s, at: v.at };
  }
  return out;
}

/** Rows with `since` from `changed`. */
export const withSince = (rows, changed) => rows.map((r) => ({ ...r, since: changed[r.address]?.at ?? null }));

// Pinned rows lead; the rest keep their order (stable on `order`, whatever the engine's sort is).
const pinnedFirst = (rows) => [...rows].sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.order - b.order);

/**
 * The page's sections. Each row is in exactly one: needs, ready, working, or idle (shown, then
 * rest). Needs, ready and working keep the order of agents(), pinned first. Idle puts the most
 * recently changed first, so the "+N idle" row holds the longest idle. Working is grouped by
 * machine when rows are on more than one machine. `badge` is the count of Needs you.
 */
export function sections(rows, { idleShown = IDLE_SHOWN } = {}) {
  const by = { needs: [], ready: [], working: [], idle: [] };
  for (const r of rows) by[sectionOf(r.status)].push(r);
  const needs = pinnedFirst(by.needs);
  const ready = pinnedFirst(by.ready);
  const working = pinnedFirst(by.working);
  const idle = [...by.idle].sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.since ?? 0) - (a.since ?? 0) || a.order - b.order);
  const machines = [];
  for (const r of rows) if (!machines.includes(r.machine)) machines.push(r.machine);
  // This computer first, as Spaces lists machines.
  machines.sort((a, b) => Number(a !== null) - Number(b !== null));
  const groups = machines.length > 1
    ? machines.map((machine) => ({ machine, rows: working.filter((r) => r.machine === machine) })).filter((g) => g.rows.length)
    : null;
  return {
    needs,
    ready,
    working,
    workingGroups: groups,
    idle: idle.slice(0, idleShown),
    idleRest: idle.slice(idleShown),
    counts: { needs: needs.length, working: working.length, ready: ready.length, idle: idle.length },
    badge: needs.length,
    machines,
  };
}

/** How long ago, in its largest unit: now, 5m, 7h, 2d. Empty when unknown. */
export function age(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "";
  const m = Math.floor(ms / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}
