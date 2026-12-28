// coordinator-tab-name.js: which tabs get the name "coordinator". Pure, as coordinator.js.
//
// The rule: a tab that has only its number (`named` is false: its stored name is empty) and holds a
// live terminal with the label `skill.role=coordinator`. The label of a live terminal is enough here;
// isSetCoordinator also asks for a running agent, because it marks who coordinates now. The name says
// what the tab is for, and it stays when the agent ends or starts again.
//
// A rename needs a pane of the tab that shows the terminal now. The label `herdr.tab` is no proof: a
// listing can be older than the end or the move of the terminal, and the name would stay. So the label
// fallback of coordinatorTabId is for the badge only.
import { COORDINATOR_ROLE, terminalSpace } from "./coordinator.js";

// Exactly this text: the herdr skill of tenant-pi accepts only "coordinator" or "1" as the first tab.
export const COORDINATOR_TAB_NAME = "coordinator";

/**
 * The ids of the tabs to rename now. `sent` holds each tab id that was sent before: the caller adds
 * the result to it and never removes one, so a tab is sent at most once. `named` is no proof that a
 * rename worked: the app sets it before the layout is saved, and a failed save takes it back.
 * A tab on a machine whose layout is not ready is skipped, and is sent when the layout is ready. A tab
 * whose terminal has no pane yet is skipped too, and is sent when the pane is there.
 */
export function coordinatorTabRenames({ spaces, terminals, panes, machines }, sent) {
  const ready = new Set(machines.filter((m) => m.layout === "ready").map((m) => m.name ?? null));
  const coordinators = terminals.filter((t) => t.state === "live" && t.labels?.["skill.role"] === COORDINATOR_ROLE);
  const send = new Set();
  for (const space of spaces) {
    if (!ready.has(space.machine ?? null)) continue;
    const open = new Set(space.tabs.filter((tab) => tab.named === false && !sent.has(tab.id)).map((tab) => tab.id));
    if (!open.size) continue;
    for (const terminal of coordinators) {
      if (terminalSpace(terminal) !== space.id) continue;
      for (const pane of panes) {
        if (pane.terminal === terminal.address && open.has(pane.tab)) send.add(pane.tab);
      }
    }
  }
  return [...send];
}
