// coordinator.js: which live terminal is the set coordinator of a space, from `terminals()` alone.
// Pure (no import of "herdr" or "gpui-kit"): spaces-status (the C tile) and flat-tabs (the C mark of
// the tab) import it, and `node --test` loads it.
//
// The rule: a live terminal of the space with the label `skill.role=coordinator` that runs an agent
// now (runsAgent). Of two, the newest (`created_ms`) wins, as in the explicit rule of the helper
// herdr-role-set (role_set.py, find_coordinator with fallback off).
// The helper's fallback (a first-tab agent with no role label and no record) does not count:
// such a space still needs "Set". The name `<project>-coordinator-<n>` does not count either: a
// "Set" on another tab clears the label of the old coordinator, and its name stays.
// Two known differences from the helper, which also reads the record files: it counts a valid
// record that has no label (only when `hc label` failed after the record was written), and it takes
// the role of a valid record over the label and the record's harness as proof that an agent runs.

export const COORDINATOR_ROLE = "coordinator";

const machineOf = (address) => {
  if (typeof address !== "string") return null;
  const cut = address.indexOf("/");
  return cut > 0 ? address.slice(0, cut) : null;
};

// The app's id for a label of a terminal: remote ids have the `machine/` prefix, labels do not.
const qualified = (terminal, label) => {
  if (typeof label !== "string" || !label) return null;
  const machine = machineOf(terminal?.address);
  return machine ? `${machine}/${label}` : label;
};

/** The app's id of the space of a terminal (its herdr.space label), or null. */
export function terminalSpace(terminal) {
  return qualified(terminal, terminal?.labels?.["herdr.space"]);
}

// The agents of the app's program table (defaults/programs.json, the entries with `run`, which
// knownAgents() lists). Before the first report of an agent, the app names the program of a
// terminal from its foreground argv (src/programs.rs, `resolve`: `claude`, `node .../pi`, `agy`
// is `antigravity`) and sets `program.key`; `program.agent` is true only after a report names an app.
const AGENT_PROGRAMS = new Set([
  "claude", "codex", "pi", "pig", "opencode", "cursor", "copilot", "amp", "grok", "dsh-tui",
  "goose", "antigravity", "kimi", "kiro", "hermes", "qoder", "crush", "gemini", "omp",
]);

/** An agent runs in the terminal now: its report names an app, or it runs an agent of the table. */
function runsAgent(terminal) {
  const app = terminal?.report?.app;
  if (typeof app === "string" && app.trim() !== "") return true;
  return AGENT_PROGRAMS.has(terminal?.program?.key);
}

/** True when the terminal (a `terminals()` record) is a live coordinator agent with the role label. */
export function isSetCoordinator(terminal) {
  if (!terminal || typeof terminal !== "object" || typeof terminal.address !== "string") return false;
  if (terminal.state !== "live") return false;
  if (terminal.labels?.["skill.role"] !== COORDINATOR_ROLE) return false;
  return runsAgent(terminal);
}

const created = (terminal) => (Number.isFinite(terminal?.created_ms) ? terminal.created_ms : -1);

/**
 * The set coordinator of each space: a Map from the app's space id to its `terminals()` record.
 * Of two candidates in one space the newest wins; on equal times the first in the list (as the
 * helper's max()).
 */
export function coordinatorsBySpace(terminals) {
  const found = new Map();
  for (const terminal of Array.isArray(terminals) ? terminals : []) {
    if (!isSetCoordinator(terminal)) continue;
    const space = terminalSpace(terminal);
    if (!space) continue;
    const best = found.get(space);
    if (!best || created(terminal) > created(best)) found.set(space, terminal);
  }
  return found;
}

/** The set coordinator of one space, or null. */
export function coordinatorOf(spaceId, terminals) {
  return coordinatorsBySpace(terminals).get(spaceId) ?? null;
}

/**
 * The id of the tab of `space` that holds `coordinator`: the tab of a pane that shows the terminal,
 * else the tab of its herdr.tab label, when that tab is in the space. Null when none is.
 */
export function coordinatorTabId(space, coordinator, panes) {
  if (!space || !coordinator || typeof coordinator.address !== "string") return null;
  const tabs = new Set((Array.isArray(space.tabs) ? space.tabs : []).map((tab) => tab?.id).filter(Boolean));
  const pane = (Array.isArray(panes) ? panes : []).find((p) => p?.terminal === coordinator.address && tabs.has(p.tab));
  if (pane) return pane.tab;
  const labelled = qualified(coordinator, coordinator.labels?.["herdr.tab"]);
  return labelled && tabs.has(labelled) ? labelled : null;
}

/** The tooltip of a C tile or a C mark: what is set, and which terminal. */
export function coordinatorTooltip(coordinator, tabName = null) {
  if (!coordinator) return null;
  const name = typeof coordinator.name === "string" && coordinator.name ? coordinator.name : null;
  const who = name ? `${name} (terminal ${coordinator.address})` : `terminal ${coordinator.address}`;
  const where = typeof tabName === "string" && tabName ? ` in tab ${tabName}` : "";
  return `Coordinator set: ${who}${where}`;
}

// Relative luminance of a #rrggbb[aa] hex color, or null if invalid.
export function hexLuminance(hex) {
  if (typeof hex !== "string" || !/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(hex)) return null;
  const ch = (i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}

/**
 * The theme color with the most contrast on `fill`, of the tokens that draw ink on a fill. The
 * letter of a hairline space tile, and the frame and the letter of every C tile and C mark.
 */
export function tokenInk(fill, t) {
  const candidates = [t.accent_foreground, t.solid_foreground, t.foreground, t.solid, t.background, t.canvas]
    .filter((c) => typeof c === "string" && hexLuminance(c) !== null);
  const fillLum = hexLuminance(fill);
  if (fillLum === null || !candidates.length) return t.accent_foreground ?? t.foreground ?? t.background;
  let best = candidates[0];
  let bestRatio = -1;
  for (const c of candidates) {
    const lum = hexLuminance(c);
    const ratio = (Math.max(fillLum, lum) + 0.05) / (Math.min(fillLum, lum) + 0.05);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      best = c;
    }
  }
  return best;
}
