// A Desktop Chat from the menu: the draft tab whose first Send starts the agent with that message,
// and what the chat shows until the agent's session is there. No import from "gpui-kit",
// "gpui-base", or "herdr", so Node tests run it directly.

import { chatAgentKind } from "../_lib/chat-agent.js";
import {
  CLAUDE_EFFORT_LEVELS,
  CLAUDE_MODELS,
  PI_THINKING_LEVELS,
  isValidModelId,
} from "./draft-options.js";
import {
  CHANGED_LINE,
  READ_FAILED_LINE,
  REMOTE_DRAFT_IMAGE_LINE,
  SEND_OFF_LINE,
  composeImageMessage,
  planImageMessage,
} from "./image-attachments.js";
import { STARTUP_GRACE_MS } from "./target.js";

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The draft's own ID (plus-menu launch.js), the key of its claim of one launch.
const DRAFT_ID_RE = SESSION_ID_RE;
// Errors of tab.new that the app gives before it starts any terminal (src/window.rs run_as and
// new_tab: an argument check, no such space, a machine without its layout). Every other error,
// and no reply, is an unknown outcome: a terminal may run.
const NO_SPAWN_REPLIES = [/^tab\.new: /, /^no space /, /^This machine's layout is unavailable\./, /^Herdr has no machine called /];

/** True when `error` (thrown by command(), with the app's reply as error.reply) proves that tab.new started nothing. */
export function provedNoSpawn(error) {
  const text = error?.reply?.error;
  return typeof text === "string" && NO_SPAWN_REPLIES.some((re) => re.test(text));
}

// The app gives viewer-qualified IDs. Never strip an arbitrary machine prefix.
function localId(id, machine) {
  const prefix = machine ? `${machine}/` : "";
  if (typeof id !== "string" || !id.startsWith(prefix)) return null;
  const bare = id.slice(prefix.length);
  return /^[^/\s\x00-\x1f]+$/.test(bare) ? bare : null;
}

export const DRAFT_PLACE_LINE = "This window cannot find this draft's tab, so it cannot tell its space: "
  + "send it from the window that opened it.";

/**
 * Where a draft is on this viewer: { tab, pane, space } when `where` ({ tab, pane }: what plus-menu
 * of this window recorded for the draft's ID from the reply of its tab.new) names one chat-pane
 * pane with no terminal in that tab, and the one space that holds the tab has the draft's saved
 * ID and machine (`space`). Else null. The record is the only link from a draft to its pane:
 * panes() shows no props of a mod pane, and a mod pane gets no prop with its own ID. Another
 * viewer has no record (shared state is its own), so the saved space ID, which it can read as
 * another space, is never enough. Focus and the active space play no part.
 */
export function draftPlace({ where, space, panes, spaces }) {
  if (typeof where?.tab !== "string" || typeof where?.pane !== "string" || typeof space?.id !== "string") return null;
  const own = (Array.isArray(panes) ? panes : []).filter((p) => p?.pane === where.pane);
  if (own.length !== 1 || own[0].tab !== where.tab || own[0].mod !== "chat-pane" || own[0].terminal) return null;
  const holds = (Array.isArray(spaces) ? spaces : []).filter((s) => (s?.tabs ?? []).some((t) => t?.id === where.tab));
  if (holds.length !== 1 || holds[0].id !== space.id || (holds[0].machine ?? null) !== (space.machine ?? null)) return null;
  return { tab: where.tab, pane: where.pane, space: holds[0].id };
}

/**
 * True when the agent's own command already carries `flag` (as `--flag` or `--flag=...`).
 */
export function hasOwnOption(run, flag) {
  if (!Array.isArray(run) || typeof flag !== "string" || !flag) return false;
  const prefix = `${flag}=`;
  return run.some((a) => a === flag || (typeof a === "string" && a.startsWith(prefix)));
}

/**
 * The value of `flag` already present in `run` (`--flag val` or `--flag=val`), or null when absent.
 */
export function ownOptionValue(run, flag) {
  if (!Array.isArray(run) || typeof flag !== "string" || !flag) return null;
  const prefix = `${flag}=`;
  for (let i = 0; i < run.length; i += 1) {
    const a = run[i];
    if (typeof a !== "string") continue;
    if (a === flag) return typeof run[i + 1] === "string" && run[i + 1].trim() ? run[i + 1].trim() : "";
    if (a.startsWith(prefix)) return a.slice(prefix.length).trim();
  }
  return null;
}

/**
 * True when the agent's own command already has a `--settings` option. Claude Code keeps only the
 * last `--settings` of its command line (Step 0 of C1 round 2), so the chat adds none then: the
 * owner's settings stay as they are, and the hook must come from them or from the user settings.
 */
export function hasOwnSettings(run) {
  return hasOwnOption(run, "--settings");
}

/**
 * The refusal of an agent command that holds the word `--`, or null. The chat puts its options
 * (`--session-id`, `--extension` or `--settings`) and its own `--` after the words of the
 * command: after an earlier `--` they would be prompt text. Pi and Claude Code alike.
 */
export function separatorRefusal(run, { key = null, name = null } = {}) {
  if (!Array.isArray(run) || !run.includes("--")) return null;
  const agent = name || key || "this agent";
  const where = key ? `"run" of "${key}" in programs.json` : "its \"run\" in programs.json";
  return `The command of ${agent} holds the word --, so the chat cannot add its options before the `
    + `message. Remove -- and the words after it from ${where}, then open a new Desktop Chat.`;
}

// One word for a POSIX shell: Claude Code runs a hook command with sh or bash.
function shellWord(text) {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function siblingHook(hook, name) {
  const slash = Math.max(hook.lastIndexOf("/"), hook.lastIndexOf("\\"));
  return slash >= 0 ? `${hook.slice(0, slash + 1)}${name}` : name;
}

const PERMISSION_HOOK_TIMEOUT_S = 630;

/**
 * The `--settings` JSON text of a Claude Code menu chat: `hook` (the path of claude-session.py on
 * the agent's machine) as its SessionStart, SessionEnd and PreToolUse (matcher AskUserQuestion)
 * hook, and sibling `permission-request.py` as its PermissionRequest hook (timeout 630 s). Claude
 * Code adds these hooks to those of its settings files; a hook with the same command text in the
 * user settings runs once.
 */
export function claudeHookSettings(hook, permissionHook = siblingHook(hook, "permission-request.py")) {
  const hooks = [{ type: "command", command: `python3 -I ${shellWord(hook)}` }];
  const session = [{ hooks }];
  const question = [{ matcher: "AskUserQuestion", hooks }];
  const permission = [{ hooks: [{ type: "command", command: `python3 -I ${shellWord(permissionHook)}`, timeout: PERMISSION_HOOK_TIMEOUT_S }] }];
  return JSON.stringify({
    hooks: { SessionStart: session, SessionEnd: session, PreToolUse: question, PermissionRequest: permission },
  });
}

/**
 * The argv of the agent of a first Send: its own command, the fresh session ID, what reports the
 * session (Pi: the extension; Claude Code: the hook as `--settings`, when `session.hook` is set),
 * any chosen draft options (`--model`, and `--thinking` for Pi or `--effort` for Claude Code,
 * skipping any flag already present in `run`), then `--`. The message is not in it: it goes as the
 * task of `tab.new`, which the app puts after the argv, so after `--` (a message that starts with
 * `-` is never an option).
 */
export function launchArgv(run, kind, session, options = {}) {
  const report = kind === "pi" ? ["--extension", session.extension]
    : session.hook ? ["--settings", claudeHookSettings(session.hook)] : [];
  const chosen = [];
  if (kind === "pi") {
    const offeredModels = Array.isArray(options?.offeredModels) ? options.offeredModels : [];
    const model = isValidModelId(options?.model) && offeredModels.includes(options.model) ? options.model : null;
    if (model && !hasOwnOption(run, "--model")) {
      chosen.push("--model", model);
    }
    const thinking = typeof options?.thinking === "string" && PI_THINKING_LEVELS.includes(options.thinking) ? options.thinking : null;
    if (thinking && !hasOwnOption(run, "--thinking")) {
      chosen.push("--thinking", thinking);
    }
  } else if (kind === "claude") {
    const model = typeof options?.model === "string" && CLAUDE_MODELS.includes(options.model) ? options.model : null;
    if (model && !hasOwnOption(run, "--model")) {
      chosen.push("--model", model);
    }
    const effort = typeof options?.effort === "string" && CLAUDE_EFFORT_LEVELS.includes(options.effort) ? options.effort : null;
    if (effort && !hasOwnOption(run, "--effort")) {
      chosen.push("--effort", effort);
    }
  }
  return [...run, "--session-id", session.id, ...report, ...chosen, "--"];
}

/**
 * Starts the agent of a draft chat with `text` as its first message and opens the bound chat
 * beside it: tab.new {name, space, folder?, argv, task}, then the chat pane split off that
 * terminal pane, zoomed. `folder` is the draft's (the terminal that the menu was opened from, on
 * the space's machine); without it the app picks its default folder. IO: prepareSession(machine,
 * kind, { hook }) -> { id, extension?, hook? } (it throws when the file is not on that machine);
 * command(name, args) -> reply (throws on an error reply, with the reply as error.reply);
 * listPanes(); listSpaces(); draftTab(id) (this window's record of the draft's tab, draftPlace);
 * zoom(pane). Claude Code gets the hook unless its command has its own `--settings`.
 * A command that holds `--` starts nothing (separatorRefusal; `newDraft` is true then), and so
 * does a draft that this viewer cannot place (draftPlace): tab.new goes only to its space.
 * Returns { ok: true, place } or { ok: false, opened, error }; `opened` is true once tab.new went
 * out, unless its reply proves that it started nothing (provedNoSpawn): then a terminal may run,
 * and the draft never starts another one.
 */
// Matches Rust `str::trim` (Unicode `White_Space`, including U+0085) used by `agent_argv` in src/window.rs.
const RUST_TRIM_RE = /^\p{White_Space}+|\p{White_Space}+$/gu;

export function trimDraftTask(text) {
  return String(text ?? "").replace(RUST_TRIM_RE, "");
}

// Checks a draft's attached images before any claim or launch: remote drafts are refused, and
// local images follow the exact rules of image-attachments.js (planImageMessage, composeImageMessage).
function prepareDraftTask(text, images, space, canSend = true) {
  const list = Array.isArray(images) ? images : [];
  if (list.length === 0) {
    if (typeof text !== "string" || !trimDraftTask(text)) return { ok: false, refusal: null, error: "No message to send." };
    return { ok: true, taskText: text, paths: [], images: [] };
  }
  if (space?.machine) {
    return { ok: false, refusal: REMOTE_DRAFT_IMAGE_LINE, error: REMOTE_DRAFT_IMAGE_LINE };
  }
  const plan = planImageMessage({ text, images: list, canSend });
  if (!plan.ok) {
    return { ok: false, refusal: plan.refusal, error: plan.refusal ?? SEND_OFF_LINE };
  }
  const paths = list.map((img) => img.path);
  const body = typeof text === "string" && trimDraftTask(text) ? text : "";
  const composed = composeImageMessage(body, paths);
  const taskText = composed === null ? "" : trimDraftTask(composed);
  if (!taskText) {
    return { ok: false, refusal: READ_FAILED_LINE, error: READ_FAILED_LINE };
  }
  return { ok: true, taskText, paths, images: list };
}

export async function launchAgentChat({
  pending, text, options = {}, images = [],
  canSend = null, verify = null, beginSent = null, endSent = null,
  prepareSession, command, listPanes, listSpaces = () => [], draftTab = () => null, zoom, nowMs = Date.now(),
}) {
  const kind = chatAgentKind(pending?.agent?.key);
  const run = pending?.agent?.run;
  const space = pending?.space;
  if (!kind || !Array.isArray(run) || !run.length || !run.every((a) => typeof a === "string" && a)
      || !space?.id || !localId(space.id, space.machine ?? null)) {
    return { ok: false, opened: false, error: "No agent or space to start this chat in." };
  }
  const preparedTask = prepareDraftTask(text, images, space, canSend ?? true);
  if (!preparedTask.ok) {
    return { ok: false, opened: false, refusal: preparedTask.refusal, error: preparedTask.error };
  }
  if (preparedTask.images.length > 0 && typeof verify !== "function") {
    return { ok: false, opened: false, refusal: READ_FAILED_LINE, error: READ_FAILED_LINE };
  }
  const separator = separatorRefusal(run, pending.agent);
  if (separator) return { ok: false, opened: false, error: separator, newDraft: true };
  const place = draftPlace({ where: draftTab(pending.id), space, panes: listPanes(), spaces: listSpaces() });
  if (!place) return { ok: false, opened: false, error: DRAFT_PLACE_LINE };
  const machine = space.machine ?? null;
  const folder = typeof pending.folder === "string" && pending.folder ? pending.folder : null;
  let opened = false;
  try {
    const hook = kind === "claude" && !hasOwnSettings(run);
    const prepared = await prepareSession(machine, kind, { hook });
    if (!SESSION_ID_RE.test(prepared?.id ?? "") || (kind === "pi" && typeof prepared.extension !== "string")
        || (hook && (typeof prepared.hook !== "string" || !prepared.hook))) {
      throw new Error("Cannot prepare the chat session.");
    }
    const session = { ...prepared, hook: hook ? prepared.hook : null };
    if (preparedTask.images.length > 0) {
      let verified = false;
      try { verified = Boolean(await verify(preparedTask.images)); } catch { verified = false; }
      if (!verified) return { ok: false, opened: false, refusal: CHANGED_LINE, error: CHANGED_LINE };
      if (typeof canSend === "function" && !canSend()) {
        return { ok: false, opened: false, refusal: SEND_OFF_LINE, error: SEND_OFF_LINE };
      }
    }
    const freshPlace = draftPlace({ where: draftTab(pending.id), space, panes: listPanes(), spaces: listSpaces() });
    if (!freshPlace || freshPlace.tab !== place.tab || freshPlace.pane !== place.pane || freshPlace.space !== place.space) {
      return { ok: false, opened: false, error: DRAFT_PLACE_LINE };
    }
    const name = pending.agent.name || kind;
    opened = true;
    let result;
    try {
      result = await command("tab.new", {
        name,
        space: place.space,
        ...(folder ? { folder } : {}),
        argv: launchArgv(run, kind, session, options),
        task: preparedTask.taskText,
      });
    } catch (e) {
      if (provedNoSpawn(e)) opened = false;
      throw e;
    }
    const tab = localId(result.tab, machine);
    const terminal = localId(result.terminal, machine);
    if (result.space !== place.space || !tab || !terminal) throw new Error("Unexpected agent tab reply.");
    // The bound chat reads the shared record immediately. Disk persistence must not delay the split.
    if (preparedTask.images.length > 0 && typeof beginSent === "function") {
      let token = null;
      try {
        token = beginSent({ terminal: result.terminal, text: preparedTask.taskText, paths: preparedTask.paths });
      } catch { /* the record is no condition of the launch */ }
      if (token !== null && token !== undefined && typeof endSent === "function") {
        try { Promise.resolve(endSent(token, true)).catch(() => {}); } catch { /* kept in memory; next write saves it */ }
      }
    }
    const matches = listPanes().filter((p) => p.tab === result.tab && p.terminal === result.terminal);
    const pane = matches.length === 1 && localId(matches[0].pane, machine);
    if (!pane) throw new Error("Cannot identify the terminal pane.");
    const binding = { tab, pane, terminal, agent: kind, sessionId: session.id };
    const chat = await command("pane.split", {
      pane: matches[0].pane, direction: "right", mod: "chat-pane",
      props: { binding, starting: true, agentName: name, launchedMs: nowMs },
    });
    if (!localId(chat.pane, machine) || chat.pane === matches[0].pane) throw new Error("Unexpected chat pane reply.");
    zoom(chat.pane);
    return { ok: true, place };
  } catch (e) {
    const detail = String(e?.message ?? e).split(/\r?\n/)[0];
    return { ok: false, opened, error: opened ? `Use the agent's terminal tab. ${detail}` : detail };
  }
}

/**
 * The first Send of one draft chat. `send(text)` starts at most one launch: while it runs, and
 * after it opened a terminal tab (also when a later step failed), every other Send does nothing.
 * The launch is claimed by the draft's durable ID before tab.new (claims, in shared state): a
 * draft that finds a claim for its ID starts nothing (`claim`), also after a reload or an app
 * restart. Only a failure that proves that nothing started (before tab.new, or a no-spawn reply of
 * tab.new) frees the claim and lets the owner send again; an unknown outcome keeps it, and
 * nothing is retried. While the launch runs, and after an unknown outcome, the claim keeps the
 * whole message, for the owner to copy after a reload (shared state, src/mods.rs, has no size
 * limit for a value, and every mod can read it). After a launch that worked it keeps only its
 * state and nonce: that blocks a second launch, and no message text stays. An agent command that holds `--`
 * is refused before the claim (separatorRefusal): nothing starts, and `newDraft` is true, because
 * this draft keeps that command. IO as launchAgentChat, and claims { get(id), set(id, claim),
 * clear(id) }; onLaunched(text, place) runs once after a launch that worked, with the draft's
 * own pane that draftPlace found before tab.new (the draft tab closes when unchanged).
 */
export class DraftLaunch {
  constructor({
    pending, prepareSession, command, listPanes, listSpaces, draftTab, zoom, claims, onLaunched = () => {}, now = () => Date.now(),
  }) {
    this.io = { pending, prepareSession, command, listPanes, listSpaces, draftTab, zoom };
    this.claims = claims;
    this.onLaunched = onLaunched;
    this.now = now;
    this.id = typeof pending?.id === "string" && DRAFT_ID_RE.test(pending.id) ? pending.id : null;
    this.state = "draft"; // "launching", "launched" (a terminal may run), or "draft" again
    this.error = null;
    // True when this draft cannot start its agent after a fix: a new draft is needed.
    this.newDraft = false;
  }

  /** The claim of this draft's launch, or null: one that this view made, or another one (a reload, a restart). */
  get claim() {
    const claim = this.id ? this.claims.get(this.id) : null;
    return claim && typeof claim === "object" ? claim : null;
  }

  /** A claim that this view did not make: the draft started an agent before, and starts none now. */
  get claimedElsewhere() { return this.state === "draft" && this.claim !== null; }

  get busy() { return this.state !== "draft" || !this.id || this.claim !== null; }

  async send(text, options = {}, extra = {}) {
    const images = Array.isArray(extra?.images) ? extra.images : [];
    if (this.state !== "draft" || typeof text !== "string" || (!trimDraftTask(text) && images.length === 0)) {
      return { ok: false, skipped: true };
    }
    if (!this.id) return { ok: false, skipped: false, error: "This draft has no ID. Open a new Desktop Chat." };
    if (this.claim) return { ok: false, skipped: false, claimed: true };
    const preparedTask = prepareDraftTask(text, images, this.io.pending?.space, extra?.canSend ?? true);
    if (!preparedTask.ok) {
      this.error = null;
      this.newDraft = false;
      return { ok: false, opened: false, refusal: preparedTask.refusal, error: preparedTask.error };
    }
    const separator = separatorRefusal(this.io.pending?.agent?.run, this.io.pending?.agent ?? {});
    if (separator) {
      this.error = separator;
      this.newDraft = true;
      return { ok: false, opened: false, error: separator, newDraft: true };
    }
    const claim = { at: this.now(), nonce: Math.random().toString(36).slice(2), agent: this.io.pending?.agent?.key ?? null,
      text, state: "launching" };
    this.claims.set(this.id, claim);
    const kept = this.claim;
    if (!kept || kept.nonce !== claim.nonce) {
      this.error = "Cannot record this draft's launch.";
      return { ok: false, skipped: false, error: this.error };
    }
    this.state = "launching";
    this.error = null;
    this.newDraft = false;
    const result = await launchAgentChat({
      ...this.io,
      text,
      options,
      images,
      canSend: extra?.canSend ?? null,
      verify: extra?.verify ?? null,
      beginSent: extra?.beginSent ?? null,
      endSent: extra?.endSent ?? null,
    });
    if (result.ok) {
      // Only what blocks a second launch stays in shared state: no message text.
      this.claims.set(this.id, { nonce: claim.nonce, state: "launched" });
      this.state = "launched";
      this.onLaunched(text, result.place);
    } else if (!result.opened) {
      // Nothing started: the owner may send again.
      this.claims.clear(this.id);
      this.state = "draft";
      this.error = result.refusal ? null : result.error;
      this.newDraft = Boolean(result.newDraft);
    } else {
      this.claims.set(this.id, { ...claim, state: "unknown" });
      this.state = "launched";
      this.error = result.error;
    }
    return result;
  }
}

/**
 * The tab to close after a draft's launch worked: the tab of `place` (the draft's own pane, that
 * draftPlace found before tab.new) when this window's record of the draft's ID (`where`, read
 * again now) still names that tab and pane, the tab holds only that chat pane, and the composer
 * still holds the sent text: { tab }. Else { keep }: "unknown" (no place), "changed" (another
 * record, other panes, or another pane), "edited" (other text). Nothing is closed by focus.
 */
export function draftTabToClose({ place, where, panes, text, sentText }) {
  if (typeof place?.tab !== "string" || typeof place?.pane !== "string") return { keep: "unknown" };
  if (where?.tab !== place.tab || where?.pane !== place.pane) return { keep: "changed" };
  const inTab = (Array.isArray(panes) ? panes : []).filter((p) => p?.tab === place.tab);
  if (inTab.length !== 1 || inTab[0].pane !== place.pane || inTab[0].mod !== "chat-pane" || inTab[0].terminal) return { keep: "changed" };
  if (typeof text !== "string" || text !== sentText) return { keep: "edited" };
  return { tab: place.tab };
}

function agentIsLive(target) {
  return target?.kind === "ready";
}

/** Claude Code's folder trust question, from its own report (the owner answers in the terminal). */
export function isTrustQuestion(target) {
  return target?.kind === "ready" && target.status === "blocked" && target.report?.kind === "permission"
    && /\btrust this folder\b/i.test(String(target.report?.msg ?? ""));
}

/**
 * The startup phase of a chat that the menu launched, or null for the normal chat view.
 * - "starting": the terminal or the agent is on its way (at most the grace time).
 * - "trust": Claude Code asks if it may trust the folder: the owner answers in the terminal.
 * - "question": the agent asks another question in its terminal.
 * - "failed": the agent ended before the chat was ready: this pane saw it go, or the terminal
 *   ended or shows no agent after the grace time of a start that this pane saw.
 * - "unverified": the chat saw the launch start, and by the end of the grace time the agent
 *   was not ready, or never showed.
 * After the chat was ready once (its session file was verified), the normal view applies. So do
 * chats that did not see their start (`launch.sawStart`), such as an old chat after a restart.
 */
export function startupPhase({ launched, launch, target, ready, nowMs, startedMs, graceMs = STARTUP_GRACE_MS }) {
  if (!launched || launch?.everReady || ready) return null;
  // The trust question waits for the owner, however long that takes.
  if (isTrustQuestion(target)) return "trust";
  const young = typeof startedMs === "number" && nowMs - startedMs < graceMs;
  if (agentIsLive(target)) {
    if (!young && !launch?.sawStart) return null;
    if (target.status === "blocked") return "question";
    return young ? "starting" : "unverified";
  }
  // No agent now. It ended before the chat was ready, or it is still on its way.
  if (launch?.seenAgent) return "failed";
  if (young) return "starting";
  return launch?.sawStart ? "unverified" : null;
}

/**
 * One step of the startup of a menu chat: the sticky launch facts and the phase. The grace time
 * counts from the terminal start, and again from the last folder trust question: the agent
 * starts only after the answer, which can come late.
 */
export function startupStep(prev, { launched, target, ready, nowMs, startedMs, graceMs = STARTUP_GRACE_MS }) {
  const trustAt = isTrustQuestion(target) ? nowMs : (prev?.trustAt ?? null);
  const from = Math.max(startedMs, trustAt ?? Number.NEGATIVE_INFINITY);
  const young = nowMs - from < graceMs;
  const launch = {
    seenAgent: Boolean(prev?.seenAgent) || agentIsLive(target),
    everReady: Boolean(prev?.everReady) || Boolean(ready),
    sawStart: Boolean(prev?.sawStart) || Boolean(launched && young),
    trustAt,
  };
  return { launch, phase: startupPhase({ launched, launch, target, ready, nowMs, startedMs: from, graceMs }) };
}

/** Title and detail of a startup phase. */
export function startupText(phase, { agentName = "The agent", folder = null } = {}) {
  switch (phase) {
    case "starting":
      return { title: `Starting ${agentName}…`, detail: "Your first message goes in when the agent is ready." };
    case "trust":
      return {
        title: "Trust this folder?",
        detail: `${agentName} asks in the terminal if it may work in ${folder || "this folder"}. `
          + "Open the terminal, choose Yes, and press Enter. Your first message runs after that.",
      };
    case "question":
      return { title: `${agentName} asks a question`, detail: "Answer it in the terminal. Send turns on after that." };
    case "failed":
      return { title: `${agentName} did not start`, detail: "Open the terminal to see why." };
    case "unverified":
      return { title: `Cannot verify that ${agentName} started`, detail: "Send stays off. Open the terminal to see what it shows." };
    default:
      return null;
  }
}
