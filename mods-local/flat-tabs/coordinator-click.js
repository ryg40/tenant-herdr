// Per-click handoff from the short-lived tab menu popup copy to the persistent
// flat-tabs bar copy. Decides busy at click time so a click made during an active
// run is refused immediately and never runs later, and tags each accepted click
// with its own request id so quick clicks never swap targets.

export const COORDINATOR_CMD_PREFIX = "set-coordinator/";
const MAX_PENDING_CLICKS = 32;

function normalizeMachine(machine) {
  return typeof machine === "string" && machine.length > 0 ? machine : null;
}

export function resolveCoordinatorSpace(spaceList, { spaceId, machine }) {
  if (typeof spaceId !== "string" || !spaceId || (machine !== null && typeof machine !== "string")) {
    return { ok: false, reason: "missing", space: null, error: "Space is no longer open" };
  }
  const wantMachine = normalizeMachine(machine);
  const matches = Array.isArray(spaceList)
    ? spaceList.filter((s) => s && s.id === spaceId && normalizeMachine(s.machine) === wantMachine)
    : [];
  if (matches.length === 0) {
    return { ok: false, reason: "missing", space: null, error: "Space is no longer open" };
  }
  if (matches.length > 1) {
    return { ok: false, reason: "ambiguous", space: null, error: "More than one space matches this target" };
  }
  return { ok: true, reason: null, space: matches[0], error: null };
}

export function dispatchCoordinatorRequest({
  spaceList,
  spaceId,
  tabId,
  machine,
  helper,
  isReachable,
  runner,
  onToast,
  owner = null,
}) {
  const resolved = resolveCoordinatorSpace(spaceList, { spaceId, machine });
  if (!resolved.ok) {
    onToast?.({ title: "Set coordinator failed", body: resolved.error, level: "error" });
    return null;
  }
  const space = resolved.space;
  if (!Array.isArray(space.tabs) || !space.tabs.some((tab) => tab?.id === tabId)) {
    onToast?.({ title: "Set coordinator failed", body: "Tab is no longer in this space", level: "error" });
    return null;
  }
  const reachable = typeof isReachable === "function" ? isReachable(space) : true;
  return runner.setCoordinator({
    space,
    tabId,
    helper,
    reachable,
    owner,
  });
}

export function createCoordinatorClickBridge() {
  const pending = new Map();
  let seq = 0;

  return {
    submit({ spaceId, tabId, machine, isBusy, onBusy }) {
      if (typeof isBusy === "function" && isBusy()) {
        onBusy?.();
        return { accepted: false, reason: "busy" };
      }
      seq += 1;
      const id = String(seq);
      const entry = machine === undefined
        ? { spaceId, tabId }
        : { spaceId, tabId, machine: normalizeMachine(machine) };
      pending.set(id, entry);
      while (pending.size > MAX_PENDING_CLICKS) {
        const oldest = pending.keys().next().value;
        pending.delete(oldest);
      }
      return { accepted: true, id, command: `${COORDINATOR_CMD_PREFIX}${id}` };
    },

    take(command) {
      if (typeof command !== "string" || !command.startsWith(COORDINATOR_CMD_PREFIX)) return null;
      const id = command.slice(COORDINATOR_CMD_PREFIX.length);
      if (!pending.has(id)) return null;
      const req = pending.get(id);
      pending.delete(id);
      return req;
    },

    size() {
      return pending.size;
    },
  };
}
