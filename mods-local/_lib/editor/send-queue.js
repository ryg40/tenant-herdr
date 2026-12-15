// One space, no host calls. “Sends when the coordinator stops”: the first queued item needs
// idle/done. Each later one also needs a higher turn on the terminal of the last receipt.
// Core counts stops, not successful answers. An interruption counts, and so does a stop at
// a question (nothing goes while blocked, but idle afterwards can release the next item).
// A handoff pauses if work remains, even before the first send. Resume accepts the new coordinator.
// The host flushes `sending` before hc. A restart before the receipt is saved means we cannot
// tell whether hc typed the text: stop at `unconfirmed` until a person retries or removes it.
import { sessionAgentKind } from "../chat-target.js";
import { deliveryPlan } from "../deliver.js";
import { DELIVERY_UNCONFIRMED_LINE } from "../send.js";

const MAX_ITEMS = 200;
const MAX_SENT = 20;
export const preview = (text) => [...text.trimStart()].slice(0, 120).join("");
const MAX_BYTES = 100_000;
const CHANGED = "coordinator changed";
const validTurn = (n) => Number.isSafeInteger(n) && n >= 0;

export function empty(space) {
  return { space, items: [], paused: false, reason: null, bound: null, last: null };
}

function invalid(item) {
  if (typeof item?.id !== "string" || !item.id.trim() || !["now", "queue"].includes(item.mode)) return "Invalid request";
  const text = item.text;
  if (typeof text !== "string" || !text.trim() || text.includes("\0")) return "Invalid message";
  // QuickJS has no TextEncoder. Each percent escape is one byte; a lone surrogate throws.
  try {
    if (text.length > MAX_BYTES || encodeURIComponent(text).replace(/%../g, ".").length > MAX_BYTES) {
      return "Message exceeds 100,000 UTF-8 bytes";
    }
  } catch { return "Invalid message encoding"; }
  return null;
}

const known = (q, id) => q.items.some((i) => i.id === id) || q.removed?.includes(id);

/** Never evict work to make room for a new item. */
export function enqueue(q, item) {
  if (known(q, item?.id)) return q;
  const notice = invalid(item) || (q.items.length >= MAX_ITEMS ? "Queue full. Remove an item first." : null);
  if (notice) return { ...q, notice };
  const { id, mode, text } = item;
  return { ...q, notice: null, items: [...q.items, { id, mode, text, state: "pending" }] };
}

// Bind on first sight, not just after a send. A missing terminal is not a new coordinator.
// Also catch a reused address or a different reported session in the same terminal.
function identity({ address, created, app, record }) {
  return { address, created, app, record };
}

function changed(bound, target) {
  return bound && target && (bound.address !== target.address
    || (bound.created != null && bound.created !== target.created)
    || (bound.app && target.app && bound.app !== target.app)
    || (bound.record && bound.record !== target.record));
}

export function pause(q, reason = "Queue paused") {
  return q.paused && q.reason === reason ? q : { ...q, paused: true, reason };
}

function bind(q, target) {
  const newTerminal = q.bound && (q.bound.address !== target.address || q.bound.created !== target.created);
  return { ...q, bound: target && identity(target), last: newTerminal ? null : q.last };
}

export function observe(q, target) {
  if (!target) return q;
  if (changed(q.bound, target)) {
    if (q.items.some((i) => ["pending", "sending", "unconfirmed"].includes(i.state))) return pause(q, CHANGED);
    return bind(q, target);
  }
  if (q.bound && (q.bound.app || !target.app) && (q.bound.record || !target.record)) return q;
  return { ...q, bound: identity(target) };
}

export function resume(q, target) {
  if (!q.paused || (!target && q.bound) || q.items.some((i) => i.state === "sending")) return q;
  return { ...bind(q, target), paused: false, reason: null };
}

export function condition(target) {
  if (!target || target.invalidReport) return null;
  const { app, status, record } = target;
  return deliveryPlan({
    agent: target.agent ?? sessionAgentKind(app, { allowAgy: true }), status,
    reportedApp: app, reportedState: status, recordTitle: record, sessionId: record,
  });
}

/** The host checks again after the disk write, just before asking hc to type. */
export function waitFor(q, item, target) {
  if (q.paused) return q.reason;
  if (q.items.some((i) => i.state === "unconfirmed")) return DELIVERY_UNCONFIRMED_LINE;
  if (!target?.address || target.address.includes("/")) return "No local coordinator in this space";
  if (changed(q.bound, target)) return CHANGED;
  if (target.status === "blocked") return "Answer the question in the terminal first";
  if (!condition(target)) return "The coordinator does not accept messages";
  if (item.mode === "now") return null;
  if (target.status !== "idle" && target.status !== "done") return "Waiting for the coordinator to stop";
  if (q.last && (q.last.address !== target.address || !validTurn(target.turn) || target.turn <= q.last.turn)) {
    return "Waiting for the next turn to end";
  }
  return null;
}

/** Send now bypasses the turn gate, not the single send slot or a pause. */
export function next(q, target) {
  if (q.items.some((i) => i.state === "sending")) return { wait: "Sending" };
  if (q.items.some((i) => i.state === "unconfirmed")) return { wait: DELIVERY_UNCONFIRMED_LINE };
  if (q.paused) return { wait: q.reason };
  const item = q.items.find((i) => i.state === "pending" && i.mode === "now") ?? q.items.find((i) => i.state === "pending");
  if (!item) return null;
  const wait = waitFor(q, item, target);
  return wait ? { wait, id: item.id } : { send: item };
}

function replace(q, id, fields) {
  const old = q.items.find((i) => i.id === id);
  if (!old || Object.keys(fields).every((k) => old[k] === fields[k])) return q;
  return { ...q, items: q.items.map((i) => i === old ? { ...i, ...fields } : i) };
}

export function sending(q, id, address) {
  if (q.items.some((i) => i.state === "sending" || i.state === "unconfirmed")
      || !q.items.some((i) => i.id === id && i.state === "pending")) return q;
  return replace(q, id, { state: "sending", address, reason: null });
}

export function sent(q, id, turn) {
  const item = q.items.find((i) => i.id === id && i.state === "sending");
  if (!item || !validTurn(turn)) return q;
  // Keep the gate even when the user removes the receipt from the list.
  const last = { address: item.address, turn };
  return history({ ...replace(q, id, { state: "sent", turn, sentAt: Date.now(), text: preview(item.text) }), last });
}

// Send now can overtake queued items. Keep the last receipts, not the last requests.
// Use the same removal record as Remove so an old outbox file cannot replay a send.
function history(q) {
  const sent = q.items.filter((i) => i.state === "sent").sort((a, b) => (a.sentAt ?? 0) - (b.sentAt ?? 0));
  const old = sent.slice(0, -MAX_SENT);
  return old.length ? discard(q, (i) => old.includes(i), q.notice) : q;
}

export function refused(q, id, reason, state = "refused") {
  if (!q.items.some((i) => i.id === id && ["pending", "sending"].includes(i.state))) return q;
  return replace(q, id, { state, reason });
}

export function recover(q) {
  const ids = new Set();
  for (const item of q.items) {
    if (invalid(item) || ids.has(item.id) || !["pending", "sending", "sent", "unconfirmed", "refused"].includes(item.state)) {
      throw new Error("Invalid stored item");
    }
    ids.add(item.id);
    if (item.state === "sending") q = refused(q, item.id, DELIVERY_UNCONFIRMED_LINE, "unconfirmed");
    if (item.state === "sent") q = replace(q, item.id, { text: preview(item.text) });
  }
  return history(q);
}

export function retry(q, id) {
  if (!q.items.some((i) => i.id === id && ["refused", "unconfirmed"].includes(i.state))) return q;
  return replace(q, id, { state: "pending", reason: null });
}

// Remember removals across an interrupted outbox unlink. Clear is not an answer to an
// unconfirmed send: that item needs an explicit Retry or Remove. Never erase an in-flight send.
function discard(q, matches, notice = null) {
  const removed = q.items.filter((i) => i.state !== "sending" && matches(i));
  if (!removed.length) return q;
  return { ...q, items: q.items.filter((i) => !removed.includes(i)), notice,
    removed: [...(q.removed ?? []), ...removed.map((i) => i.id)].slice(-MAX_ITEMS) };
}

export const remove = (q, id) => discard(q, (i) => i.id === id);
export const clear = (q) => discard(q, (i) => i.state !== "unconfirmed");
