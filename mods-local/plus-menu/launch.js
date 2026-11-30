import { randomUUID } from "crypto";
import { chatAgentKind } from "../_lib/chat-agent.js";

// The shared key where the menu records each draft's tab and pane by its ID; chat-pane reads it
// (main.js, the same name) to close only that draft's tab after its first Send.
export const DRAFT_TABS = "chat-pane.draft-tabs";
const DRAFT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function desktopChatAgents(agents) {
  return agents.filter((a) => a.installed && chatAgentKind(a.key));
}

// The app returns viewer-qualified IDs. Never strip an arbitrary machine prefix.
function localId(id, machine) {
  const prefix = machine ? `${machine}/` : "";
  if (typeof id !== "string" || !id.startsWith(prefix)) return null;
  const bare = id.slice(prefix.length);
  return /^[^/\s\x00-\x1f]+$/.test(bare) ? bare : null;
}

/**
 * The folder of the terminal that the owner opened the menu from: the focused pane, when it is a
 * terminal in a tab of `space` on the space's machine and reports its folder. A direct start
 * (tab.new without folder) follows that terminal; a draft's agent starts later, from the draft
 * pane, so the draft keeps it. Else null: the app's default folder.
 */
export function launchFolder(space, panes) {
  const tabs = new Set((space?.tabs ?? []).map((t) => t?.id).filter((id) => typeof id === "string"));
  const here = (Array.isArray(panes) ? panes : []).filter((p) => p?.focused && typeof p.terminal === "string" && tabs.has(p.tab));
  if (here.length !== 1 || !localId(here[0].terminal, space.machine ?? null)) return null;
  const cwd = here[0].cwd;
  return typeof cwd === "string" && cwd.trim() && !/[\x00-\x1f]/.test(cwd) ? cwd : null;
}

/**
 * Opens a draft Desktop Chat: a tab whose only pane is chat-pane, with no agent. Its first Send
 * starts the agent with that message (chat-pane startup.js). No terminal starts here. The draft
 * gets a durable ID (its claim of one launch is keyed by it), and the folder of launchFolder().
 * remember(id, { tab, pane }) records the draft's tab and pane (DRAFT_TABS).
 */
export async function openDraftChat({ agent, space, command, folder = null, newId = randomUUID, remember = () => {} }) {
  const kind = chatAgentKind(agent?.key);
  const run = agent?.run;
  if (!kind || !Array.isArray(run) || !run.length || !space?.id || !localId(space.id, space.machine)) {
    return { ok: false, error: "No agent or space to open Desktop Chat in." };
  }
  const id = newId();
  if (!DRAFT_ID_RE.test(String(id))) return { ok: false, error: "Cannot make a draft ID." };
  const pendingLaunch = {
    id,
    agent: { key: agent.key, name: agent.name, run: [...run] },
    space: { id: space.id, machine: space.machine ?? null },
    ...(typeof folder === "string" && folder ? { folder } : {}),
  };
  try {
    const reply = await command("tab.new", { name: agent.name, space: space.id, mod: "chat-pane", props: { pendingLaunch } });
    if (reply.space !== space.id || !localId(reply.tab, space.machine) || !localId(reply.pane, space.machine)) {
      throw new Error("Unexpected chat tab reply.");
    }
    remember(id, { tab: reply.tab, pane: reply.pane });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).split(/\r?\n/)[0] };
  }
}
