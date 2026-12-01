// The last step of a follow-up send: one more check of the session and of the live agent, then
// `hc send` with conditions that the core checks again as typing starts. No import from
// "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.

// The states that `hc send --if` takes: the core types only while the agent still reports one.
const STATES = ["idle", "working", "done"];

/**
 * The conditions of a message to `target` now, from what the agent itself reports, or null.
 * - state: idle, working or done, the agent's own report (`reportedState`).
 * - app: the app of that report (`reportedApp`); with no app nothing goes.
 * - record: the title of the agent's desktop-chat record (its session ID), when it reports one;
 *   target.js refuses a record that names another session than the chat's.
 * No report (a shell, an agent before its first report or after it cleared its report to exit),
 * blocked (a question waits in the terminal), any other state: null, nothing goes.
 * Claude Code: only while its record names the chat's session. Without it nothing proves which
 * session runs (after /clear with no hook, the old file still verifies while the terminal runs
 * another session): null. A record of another session than the chat's: null.
 */
export function deliveryPlan(target) {
  if (target?.agent === "agy") return null;
  if (target?.status === "blocked") return null;
  const state = target?.reportedState;
  const app = target?.reportedApp;
  if (!STATES.includes(state) || typeof app !== "string" || !app) return null;
  const record = typeof target.recordTitle === "string" && target.recordTitle ? target.recordTitle : null;
  if (target.agent === "claude" && (record === null || record !== target.sessionId)) return null;
  if (record !== null && typeof target.sessionId === "string" && record !== target.sessionId) return null;
  return { state, app, record };
}

// The reader's check and the live target still name the session and the agent that the chat
// checked, and the reader found the session by proof, not by a guess (chat_read.py "guessed").
async function checkOnce({ target, expect, verify, current }) {
  const check = await verify();
  const now = current();
  if (!check?.ok || check.guessed !== false || !now || now.kind !== "ready"
      || now.instanceKey !== target?.instanceKey || now.address !== target.address) {
    return null;
  }
  if (!expect?.fileId || check.path !== expect.path || check.file_id !== expect.fileId) return null;
  return now;
}

/**
 * Sends `text` to the bound target only while it is the one that the chat checked.
 * - verify(): the reader's verify-only answer for the session again.
 * - current(): the bound target now, or null when the chat's own session state changed meanwhile.
 * - send(address, text, condition): `hc send` with the conditions of deliveryPlan; the core
 *   types only while they all still hold.
 * - expect: { path, fileId } of the verified session file.
 * Returns { sent: false } when a check fails (nothing was sent), else { sent: true, result }.
 */
export async function deliverChecked({ target, text, expect, verify, current, send }) {
  const now = await checkOnce({ target, expect, verify, current });
  const plan = now ? deliveryPlan(now) : null;
  if (!plan) return { sent: false };
  return { sent: true, result: await send(now.address, text, plan) };
}
