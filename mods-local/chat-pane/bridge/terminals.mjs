// The terminal map: from a terminal of `hc` to the shape of the app and to its chat.
import { APP_OF, foregroundAgentKind, isLiveTerminal } from "../../_lib/chat-target.js";
import { appTerminal, chatTarget, foregroundIdentity, splitAddress, terminalInstanceKey } from "../target.js";
import { hcEvents } from "./hc.mjs";

export { appTerminal, chatTarget, foregroundIdentity, terminalInstanceKey };

/**
 * What runs in a terminal (in the app's shape), apart from the session that the stream reads:
 * { target, identity, agent, role, generation }. `target` is its chat target, `identity` the process in
 * front (foregroundIdentity), `agent` the agent kind that this process shows itself
 * (foregroundAgentKind of _lib/chat-target.js, not the report), `role` its `skill.role` label or null,
 * and `generation` counts each change of `identity` since the first one: `before` is the value of the
 * terminal before this change.
 */
export function liveTerminal(terminal, before = null) {
  const identity = foregroundIdentity(terminal);
  const generation = (before?.generation ?? 0) + (before && before.identity === identity ? 0 : 1);
  return {
    target: chatTarget(terminal),
    identity,
    agent: foregroundAgentKind(terminal),
    role: roleOf(terminal),
    generation,
  };
}

/**
 * - "record": the terminal names its session in its desktop-chat record.
 * - "guessed": a chat agent without that record. Only a guess can find its session.
 * - "none": no chat agent, or a record that the chat cannot use.
 */
export function chatState(target) {
  if (target.kind !== "ready") return "none";
  return target.recordTitle ? "record" : "guessed";
}

/** The name of the agent in a terminal, as the contract gives it, or null (a shell). */
export function agentName(terminal, target) {
  return APP_OF[target.agent] ?? terminal.report?.app ?? null;
}

/** The `skill.role` label of a terminal, or null. */
export function roleOf(terminal) {
  const labels = terminal?.labels && typeof terminal.labels === "object" ? terminal.labels : null;
  const role = labels?.["skill.role"];
  return typeof role === "string" && role.trim() ? role.trim() : null;
}

// The roles of a task pane, and the bound of the label `skill.coordinator`: the bare address of a
// terminal on the same core (docs/chat-stream.md, the field `coordinator` of the mode `list`).
const TASK_ROLES = new Set(["researcher", "scout", "worker", "reviewer"]);
const COORDINATOR_LABEL = /^t[1-9][0-9a-z]{0,13}$/;

/**
 * The field `coordinator` of each terminal of one snapshot, in its order: the address of the live
 * coordinator on the same machine that the label `skill.coordinator` names, else for a task pane with
 * no such label its `parent`; else null. Labels and `parent` are not trusted: a bad label gives null
 * and does not fall back to `parent`, and only a row with `role` `coordinator` is a target.
 */
export function coordinatorLinks(terminals) {
  const coordinators = new Set(terminals.filter((t) => roleOf(t) === "coordinator").map((t) => t.address));
  return terminals.map((terminal) => {
    const role = roleOf(terminal);
    if (role === "coordinator") return null;
    const { machine } = splitAddress(terminal.address);
    const labels = terminal?.labels && typeof terminal.labels === "object" ? terminal.labels : {};
    let target;
    if (Object.hasOwn(labels, "skill.coordinator")) {
      const value = labels["skill.coordinator"];
      if (typeof value !== "string" || !COORDINATOR_LABEL.test(value)) return null;
      // The core gives a label of another machine as it is: the machine of the row itself is added.
      target = machine ? `${machine}/${value}` : value;
    } else if (TASK_ROLES.has(role) && typeof terminal.parent === "string") {
      target = terminal.parent;
    } else {
      return null;
    }
    // The row itself is no target: a coordinator row has null above.
    if (!coordinators.has(target)) return null;
    return splitAddress(target).machine === machine ? target : null;
  });
}

/** True when a terminal on another machine is eligible to send: Claude Code with `skill.role` "coordinator". */
export function remoteCanSend(terminal, target = chatTarget(terminal)) {
  return target?.agent === "claude" && roleOf(terminal) === "coordinator";
}

/** True for Pi with `skill.role` "coordinator": on another machine the bridge reads it (a read-only stream), and it
 *  takes only `request.respond` on a Pi question `hook` request (contract B3). */
export function remotePiCoordinator(terminal, target = chatTarget(terminal)) {
  return target?.agent === "pi" && roleOf(terminal) === "coordinator";
}

/** One terminal of the list document, from a terminal in the app's shape. The mode `list` fills in
 *  `space` (spaceName() of spaces.mjs) when the names of the spaces have come. */
export function listEntry(terminal) {
  const target = chatTarget(terminal);
  const chat = chatState(target);
  const { machine } = splitAddress(terminal.address);
  const role = roleOf(terminal);
  return {
    address: terminal.address,
    name: terminal.name || null,
    machine,
    space: null,
    role,
    // The mode `list` fills it in from the whole snapshot (coordinatorLinks).
    coordinator: null,
    agent: agentName(terminal, target),
    state: terminal.status,
    kind: terminal.status === "blocked" ? terminal.report?.kind ?? null : null,
    chat,
    // Local record terminals, and remote Claude Code coordinators with a record.
    can_send: chat === "record" && (machine === null || remoteCanSend(terminal, target)),
    title: terminal.title || null,
    cwd: terminal.cwd || null,
    // The mode `list` fills it in from the read of the session file.
    updated_at: null,
    requests: [],
    requests_state: "current",
  };
}

// A terminal of `hc` after one event about it (herdr-core, schema/README.md): null when it is gone.
// The chat reads no other fact of a terminal.
function applyEvent(terminal, type, data) {
  switch (type) {
    case "created":
    case "restarted": return data;
    case "removed": return null;
    case "finished": return { ...terminal, state: "finished" };
    case "lost": return { ...terminal, pid: null, foreground: null };
    case "status": return { ...terminal, status: data.status, records: data.records };
    case "turn": return { ...terminal, turn: data.turn };
    case "labels": return { ...terminal, labels: data.labels };
    case "foreground": return { ...terminal, foreground: data };
    default: return terminal;
  }
}

/**
 * Yields the live terminal at `address`, now and after each change that the chat reads, in the shape
 * of the app. Ends when the terminal ends, and at once when there is none. Throws as hcEvents.
 */
export async function* followTerminal(address, { signal } = {}) {
  let terminal = null;
  let seq = 0;
  const at = (terminals) => terminals.find((entry) => entry?.address === address) ?? null;
  for await (const event of hcEvents(["--terminal", address], { signal })) {
    const { params } = event;
    let next = terminal;
    // The first line, and the fresh start for a reader that fell behind.
    const whole = Array.isArray(event.terminals) ? event : event.method === "missed" ? params : null;
    if (whole) {
      next = at(whole.terminals);
      seq = whole.seq;
    } else if (event.method === "event" && params.terminal === address && params.seq > seq) {
      next = applyEvent(terminal, params.type, params.data);
    }
    if (!next || !isLiveTerminal(next)) return;
    if (next !== terminal) yield appTerminal(terminal = next);
  }
}
