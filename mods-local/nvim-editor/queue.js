// Only the sync copy consumes the flat outbox, owns localStorage and talks to hc.
import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import { foregroundProgram, liveTerminalKind, readDesktopChatRecord, sessionAgentKind } from "../_lib/chat-target.js";
import { coordinatorOf } from "../_lib/coordinator.js";
import { AGENT_CHANGED_LINE, sendMessage } from "../_lib/send.js";
import * as queue from "../_lib/editor/send-queue.js";

const STORE = "queue";
const OWNER = "queue.owner";
const FILE = /^([A-Za-z0-9_-]+)--(\d+)-(\d+)\.json$/;
const agentOf = (word) => sessionAgentKind(word, { allowAgy: true });

// terminals() gives the actual report, not the seen/unseen status of agents(). Keep the
// desktop-chat condition whenever present. Never turn a conflicting record into no guard.
function targetOf(terminal) {
  if (!terminal) return null;
  const { address, turn, created_ms: created, status, report } = terminal;
  const app = report?.app;
  const agent = [app, terminal.program?.key, foregroundProgram(terminal)].some((a) => agentOf(a) === "agy")
    ? "agy" : agentOf(app);
  const { raw, record } = readDesktopChatRecord(terminal, agent);
  return {
    address, turn, created, app, agent, status: status ?? report?.state, record: record?.title ?? null,
    invalidReport: (raw != null && !record?.title) || (status && report?.state && status !== report.state)
      || (agent && !liveTerminalKind(terminal, { allowAgy: true })),
  };
}

/** The request files in `dir`, oldest first. `readdir` is a test seam. */
export async function filesIn(dir, exec, readdir = fs.readdir) {
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    // fs reads only below HOME (src/mods.rs). A sandbox can put appHome beside HOME.
    if (!exec || !dir.startsWith("/")) throw error;
    // -print0 and -maxdepth work in GNU and BSD find (macOS); -printf is GNU only.
    const result = await exec("find", [".", "-maxdepth", "1", "-type", "f", "-print0"], { cwd: dir });
    if (result.code !== 0) throw error;
    names = result.stdout.split("\0").map((name) => name.replace(/^\.\//, ""));
  }
  return names.map((name) => FILE.exec(name)).filter(Boolean)
    .sort((a, b) => Number(a[2]) - Number(b[2]) || Number(a[3]) - Number(b[3]));
}

function requestOf(text) {
  let item;
  try { item = JSON.parse(text); } catch { return null; }
  if (item?.v !== 1 || !Array.isArray(item.marks) || item.marks.some((id) => typeof id !== "string")) return null;
  return item;
}

/**
 * host = { hc, exec, readTextFile, terminals, queueEnabled, storage, onChange }. Call tick([{space, key,
 * outbox}]) on terminal and outbox changes, and on the slow timer. Concurrent ticks join.
 * items(key) is a snapshot array, oldest first; .paused and .reason describe the whole list.
 */
export function createQueue(host) {
  const { storage } = host;
  const owner = randomUUID();
  const spaces = new Map();
  const errors = new Map();
  let queues = new Map();
  let fault = null;
  const running = new Map();
  const retryAfter = new Map();

  const get = (key) => queues.get(key) ?? queue.empty(spaces.get(key));
  const held = (item) => item.mode === "queue" && host.queueEnabled?.() === false;
  const target = (key) => targetOf(coordinatorOf(get(key).space, host.terminals()));
  function persist(map) {
    // A continuation can run under another mod's store, or a new controller can take over ours.
    if (storage.getItem(OWNER) !== owner) throw new Error("This controller no longer owns the queue store");
    storage.setItem(STORE, JSON.stringify(Object.fromEntries(map)));
  }

  try {
    storage.setItem(OWNER, owner);
    const saved = JSON.parse(storage.getItem(STORE) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("Invalid queue");
    let recovered = false;
    for (const [key, value] of Object.entries(saved)) {
      if (typeof value?.space !== "string" || !value.space || value.space.includes("/") || !Array.isArray(value.items)) {
        throw new Error("Invalid stored queue");
      }
      const q = queue.recover(value);
      recovered ||= q !== value;
      queues.set(key, q);
    }
    if (recovered) persist(queues);
  } catch (error) {
    // Do not overwrite unreadable data with an empty queue or re-import its requests.
    fault = `Cannot load the send queue: ${error.message}`;
  }

  function warn(key, message) {
    if (errors.get(key) === message) return;
    errors.set(key, message);
    host.onChange();
  }

  // No await between reading the live map and publishing its replacement. A send in one
  // space can finish while another space imports or while the person presses a button.
  function save(key, q) {
    if (fault || !q.space || q === queues.get(key)) return;
    const updated = new Map(queues).set(key, q);
    persist(updated); // May throw, e.g. the host's 1 MiB per-value limit. Keep the old map.
    queues = updated;
    errors.delete(key);
    host.onChange();
  }

  function items(key) {
    const q = get(key);
    const reason = fault ?? errors.get(key) ?? q.reason ?? q.notice;
    const rows = q.items.map((i) => ({ ...i, ...(i.state === "pending" && q.paused ? { reason: q.reason } : {}) }));
    return Object.defineProperties(rows, { paused: { value: q.paused }, reason: { value: reason } });
  }

  async function take(key, dir, name) {
    const path = `${dir}/${name}`;
    let text;
    try { text = await host.readTextFile(path); } catch (error) {
      // readTextFile refuses invalid UTF-8 and files over 1 MiB. Keep their original bytes.
      if (!/UTF-8|exceeds 1 MiB/i.test(error.message)) throw error;
      text = await fs.readFile(path);
    }
    if (text === null) return;
    const item = typeof text === "string" ? requestOf(text) : null;
    const q = get(key);
    const previous = item && q.items.find((i) => i.id === item.id);
    const textToCompare = previous?.state === "sent" && typeof item.text === "string" ? queue.preview(item.text) : item?.text;
    const conflict = previous && (previous.text !== textToCompare || previous.mode !== item.mode);
    const updated = item && !conflict ? queue.enqueue(q, item) : { ...q, notice: "Invalid outbox request" };
    if (updated !== q && updated.notice) {
      // This includes a full queue. Preserve the refused message outside the queue.
      await fs.mkdir(`${dir}/bad`, { recursive: true });
      await fs.writeFile(`${dir}/bad/${name}`, text);
      save(key, { ...get(key), notice: `${updated.notice} See bad/${name}` });
    } else if (updated !== q) {
      save(key, queue.observe({ ...updated, notice: q.notice }, target(key)));
    }
    // Also flush an already known ID: a previous attempt may have failed at this barrier.
    await storage.flush();
    await fs.unlink(path);
  }

  async function send(key, q, item, to) {
    const { id, text, mode } = item;
    const claimed = queue.sending(q, id, to.address);
    if (claimed === q) return;
    save(key, claimed);
    try {
      await storage.flush();
    } catch (error) {
      const reason = `Cannot save the send: ${error.message}`;
      save(key, queue.refused(get(key), id, reason, mode === "now" ? "refused" : "pending"));
      return;
    }

    const live = target(key);
    const stored = get(key);
    const current = queue.observe(stored, live);
    const wait = held(item) ? "Send queue is off" : queue.waitFor(current, item, live);
    if (wait) {
      save(key, queue.refused(current, id, wait, mode === "now" && !current.paused ? "refused" : "pending"));
      return;
    }
    // A first session record can arrive during the flush. Journal it on the next tick
    // so a refusal cannot retry against another session without Resume.
    if (current.bound !== stored.bound) {
      save(key, queue.refused(current, id, null, "pending"));
      return;
    }
    let exit;
    const result = await sendMessage({
      address: live.address, text, condition: queue.condition(live),
      hcFn: async (args) => {
        const reply = await host.hc(args);
        exit = reply.code;
        return reply;
      },
    });
    // Only a definite refusal before typing can go back to pending automatically.
    const transient = exit === 10 || exit === 12 || result.error === AGENT_CHANGED_LINE;
    if (transient) retryAfter.set(key, Date.now() + 5_000);
    const state = result.unconfirmed ? "unconfirmed" : mode === "queue" && transient ? "pending" : "refused";
    const before = get(key);
    const after = result.ok ? queue.sent(before, id, result.turn) : queue.refused(before, id, result.error, state);
    try {
      save(key, queue.observe(after, target(key)));
      await storage.flush();
    } catch (error) {
      // The durable copy may still say `sending`. Do not undo an actual send or try it again.
      // Keep a pause, removal or new arrival made while waiting for the receipt write.
      if (get(key) === before) queues.set(key, after);
      warn(key, `Cannot save the send result: ${error.message}`);
    }
  }

  async function step({ key, outbox }, files) {
    try {
      const initial = target(key);
      if (queues.has(key)) save(key, queue.observe(get(key), initial));
      for (const [name, owner] of await files) {
        if (owner !== key) continue;
        if (!queues.has(key) && initial) save(key, queue.observe(get(key), initial));
        await take(key, outbox, name);
      }
      if (!queues.has(key)) return;
      const to = target(key);
      const q = queue.observe(get(key), to);
      if (Date.now() < retryAfter.get(key)) return save(key, q);
      retryAfter.delete(key);
      const plan = queue.next(q, to);
      if (plan?.send && held(plan.send)) {
        save(key, queue.refused(q, plan.send.id, "Send queue is off", "pending"));
      } else if (plan?.send) {
        await send(key, q, plan.send, to);
      } else if (plan?.id) {
        const now = q.items.find((i) => i.id === plan.id).mode === "now";
        save(key, queue.refused(q, plan.id, plan.wait, now ? "refused" : "pending"));
      } else {
        save(key, q);
      }
    } catch (error) {
      warn(key, `Cannot update the send queue: ${error.message}`);
    }
  }

  async function run(entries) {
    if (fault) return;
    const folders = new Map();
    const active = [];
    for (const entry of entries) {
      const { key, space, outbox } = entry;
      if (!key || !space || space.includes("/") || (get(key).space && get(key).space !== space)) continue;
      spaces.set(key, space);
      if (!running.has(key)) {
        if (outbox && !folders.has(outbox)) folders.set(outbox, filesIn(outbox, host.exec));
        const work = Promise.resolve().then(() => step(entry, folders.get(outbox) ?? []));
        running.set(key, work.finally(() => running.delete(key)));
      }
      active.push(running.get(key));
    }
    await Promise.all(active);
  }

  function change(key, edit) {
    if (fault || !get(key).space) return;
    try { save(key, edit(get(key))); } catch (error) { warn(key, `Cannot save the queue: ${error.message}`); }
  }

  return {
    items,
    tick: run,
    keys: () => [...queues].filter(([, q]) => q.items.some((i) => i.state === "pending"))
      .map(([key, q]) => ({ key, space: q.space })),
    remove: (key, id) => change(key, (q) => queue.remove(q, id)),
    clear: (key) => change(key, queue.clear),
    retry: (key, id) => change(key, (q) => queue.retry(q, id)),
    pause: (key) => change(key, queue.pause),
    resume: (key) => change(key, (q) => queue.resume(q, target(key))),
  };
}
