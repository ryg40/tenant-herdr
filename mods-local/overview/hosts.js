// The Overview's host cards: which machines, their agent counts and their listening ports.
// Pure (no herdr imports). The CPU and memory figures come from proc.js (Linux) and macos.js (macOS) in the view.
import { sectionOf } from "./sections.js";

/** Ports a card lists; a "+N" says the rest (as the earlier app's host card). */
export const PORTS_SHOWN = 6;

/** A key for a machine name, this computer (null) included. */
export const hostKey = (machine) => machine ?? "";

/** How the Spaces sidebar names a machine. */
export const hostLabel = (machine) => machine ?? "This computer";

/**
 * One card per machine with spaces or agents: this computer first, then in the order of spaces.
 * `link` is that machine's layout state from machines() ("ready", "loading", "unavailable"); this
 * computer is ready when machines() does not list it. `ports` are `:3000 vite` labels from the
 * shared state "live-ports" (its spaces' ports on that machine), lowest first, without repeats.
 */
export function hostList({ spaces = [], rows = [], machines = [], ports = null } = {}) {
  const names = [];
  const add = (m) => { if (!names.includes(m)) names.push(m); };
  for (const s of spaces) add(s.machine ?? null);
  for (const r of rows) add(r.machine ?? null);
  names.sort((a, b) => Number(a !== null) - Number(b !== null));
  return names.map((machine) => {
    const mine = rows.filter((r) => (r.machine ?? null) === machine);
    const state = machines.find((m) => (m?.name ?? null) === machine)?.layout;
    const listed = new Map();
    for (const s of spaces) {
      if ((s.machine ?? null) !== machine) continue;
      const listedHere = ports?.bySpace?.[s.id];
      for (const p of Array.isArray(listedHere) ? listedHere : []) {
        if (!Number.isInteger(p?.port) || (p.machine ?? null) !== machine) continue;
        listed.set(`${p.port} ${p.name ?? ""}`, p);
      }
    }
    const labels = [...listed.values()].sort((a, b) => a.port - b.port).map((p) => `:${p.port}${p.name ? ` ${p.name}` : ""}`);
    return {
      machine,
      key: hostKey(machine),
      label: hostLabel(machine),
      link: state ?? (machine === null ? "ready" : "loading"),
      total: mine.length,
      working: mine.filter((r) => sectionOf(r.status) === "working").length,
      ports: labels.slice(0, PORTS_SHOWN),
      morePorts: Math.max(0, labels.length - PORTS_SHOWN),
    };
  });
}

/** The card's agent line, leaving out a count of none as the earlier app does. */
export function agentsLine(total, working) {
  const agents = total === 0 ? "No agents" : `${total} agent${total === 1 ? "" : "s"}`;
  return working > 0 ? `${agents} · ${working} working` : agents;
}
