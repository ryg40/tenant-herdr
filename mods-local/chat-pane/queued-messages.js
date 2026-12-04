// Pure queued-message state and transcript reconciliation for chat mode.
// No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.

/**
 * Grace window after a confirmed send once the agent is no longer working:
 * if at least one transcript poll completes and this duration passes without
 * the transcript holding the message, the optimistic entry expires so it never
 * remains as a false "sent" forever.
 */
export const IDLE_EXPIRY_MS = 30_000;

// The match key of a message: its text with plain line ends, without space at either end.
export function normalizeQueuedText(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

export function transcriptCursor(turns) {
  if (!Array.isArray(turns) || turns.length === 0) {
    return { lastTurnId: 0, lastTurnQueuedCount: 0 };
  }
  const last = turns[turns.length - 1];
  const lastTurnId = typeof last?.id === "number" && Number.isFinite(last.id) ? last.id : 0;
  const lastTurnQueuedCount = Array.isArray(last?.queued) ? last.queued.length : 0;
  return { lastTurnId, lastTurnQueuedCount };
}

// `pastedUser`: the text inside a Claude Code paste envelope (_lib/transcript.js), which a sent
// text of more than one line gets there. Other harnesses keep the sent text as it was.
function turnMatchesText(turn, normText) {
  if (!turn || turn.notice) return false;
  if (turn.rawUser && normalizeQueuedText(turn.rawUser) === normText) return true;
  if (turn.user && normalizeQueuedText(turn.user) === normText) return true;
  if (typeof turn.pastedUser === "string" && normalizeQueuedText(turn.pastedUser) === normText) return true;
  return false;
}

function queuedMatchesText(item, normText) {
  if (normalizeQueuedText(item?.text) === normText) return true;
  return typeof item?.pasted === "string" && normalizeQueuedText(item.pasted) === normText;
}

/**
 * Tracks optimistic chat-mode messages from the moment a guarded send starts
 * until the transcript holds them (either as a new user turn or as a Claude
 * Code `queued_command` attachment), or until the send is refused/fails/expires.
 *
 * Uses 1-to-1 FIFO matching with persistent consumed-turn and consumed-attachment
 * sets (cleared only on `reset()`) so:
 * - A message already in the transcript before Send never absorbs a new send.
 * - Two identical texts sent one after the other both show, and each transcript
 *   item absorbs at most one queued message across repeated polls.
 */
export class PendingMessageQueue {
  constructor() {
    this.nextId = 1;
    this.items = [];
    this.consumedTurns = new Set();
    this.consumedQueued = new Set();
    this.pendingPromotions = [];
  }

  get size() {
    return this.items.length;
  }

  reset() {
    const hadItems = this.items.length > 0;
    this.items = [];
    this.consumedTurns.clear();
    this.consumedQueued.clear();
    this.pendingPromotions = [];
    return hadItems;
  }

  beginSend({ text, turns = [], working = false, nowMs = Date.now(), allowed = true } = {}) {
    if (!allowed) return null;
    const normText = normalizeQueuedText(text);
    if (!normText) return null;
    const { lastTurnId, lastTurnQueuedCount } = transcriptCursor(turns);
    // `text`: what was sent, shown as the thread shows a sent turn (folded-history.js
    // promptPreview: no empty line at either end); `normText`: only the match key.
    const entry = {
      id: this.nextId++,
      text: String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/^\n+|\n+$/g, ""),
      normText,
      sentAt: nowMs,
      confirmedAt: null,
      status: "sending",
      queuedWhileWorking: Boolean(working),
      afterTurnId: lastTurnId,
      afterQueuedCount: lastTurnQueuedCount,
      idleSince: null,
      pollsSinceConfirm: 0,
    };
    this.items.push(entry);
    return entry;
  }

  confirmSend(id, { nowMs = Date.now(), working = null } = {}) {
    const entry = this.items.find((it) => it.id === id);
    if (!entry) return false;
    entry.status = "queued";
    entry.confirmedAt = nowMs;
    if (working === true) entry.queuedWhileWorking = true;
    return true;
  }

  cancelSend(id) {
    const idx = this.items.findIndex((it) => it.id === id);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    return true;
  }

  reconcile(turns, {
    working = false,
    nowMs = Date.now(),
    pollCompleted = false,
    idleExpiryMs = IDLE_EXPIRY_MS,
  } = {}) {
    if (this.items.length === 0 && this.pendingPromotions.length === 0) {
      return { changed: false, absorbed: 0, expired: [] };
    }
    const list = Array.isArray(turns) ? turns : [];
    let changed = false;
    let absorbed = 0;
    const expired = [];

    // 1. Claim user turns that correspond to earlier Claude queued_command attachments.
    if (this.pendingPromotions.length > 0) {
      const remainingPromos = [];
      for (const promo of this.pendingPromotions) {
        const matchTurn = list.find(
          (t) => t && t.id > promo.afterTurnId && !this.consumedTurns.has(t.id) && turnMatchesText(t, promo.normText),
        );
        if (matchTurn) {
          this.consumedTurns.add(matchTurn.id);
          continue;
        }
        if (!working && pollCompleted && nowMs - promo.createdAt >= idleExpiryMs) {
          continue;
        }
        remainingPromos.push(promo);
      }
      this.pendingPromotions = remainingPromos;
    }

    // 2. FIFO 1-to-1 match against new user turns or new queued_command attachments.
    const nextItems = [];
    for (const entry of this.items) {
      const matchTurn = list.find(
        (t) => t && t.id > entry.afterTurnId && !this.consumedTurns.has(t.id) && turnMatchesText(t, entry.normText),
      );
      if (matchTurn) {
        this.consumedTurns.add(matchTurn.id);
        absorbed += 1;
        changed = true;
        continue;
      }

      let matchedAttachment = null;
      for (const t of list) {
        if (!t || !Array.isArray(t.queued) || t.queued.length === 0) continue;
        if (t.id < entry.afterTurnId) continue;
        const startIdx = t.id === entry.afterTurnId ? entry.afterQueuedCount : 0;
        for (let qi = startIdx; qi < t.queued.length; qi += 1) {
          const key = `${t.id}:${qi}`;
          if (this.consumedQueued.has(key)) continue;
          if (queuedMatchesText(t.queued[qi], entry.normText)) {
            matchedAttachment = { key, turnId: t.id };
            break;
          }
        }
        if (matchedAttachment) break;
      }
      if (matchedAttachment) {
        this.consumedQueued.add(matchedAttachment.key);
        this.pendingPromotions.push({
          afterTurnId: matchedAttachment.turnId,
          normText: entry.normText,
          createdAt: nowMs,
        });
        absorbed += 1;
        changed = true;
        continue;
      }

      // 3. Expire confirmed entries only after the agent is no longer working
      // and at least one post-confirm transcript poll completed without them.
      if (entry.status === "queued") {
        if (working) {
          entry.idleSince = null;
        } else {
          if (pollCompleted) entry.pollsSinceConfirm += 1;
          if (entry.idleSince === null) entry.idleSince = nowMs;
          // Only a fresh read of the transcript at or after the window can expire an entry:
          // a slow transcript must not lose a message that the agent did receive.
          if (pollCompleted && nowMs - entry.idleSince >= idleExpiryMs) {
            expired.push(entry);
            changed = true;
            continue;
          }
        }
      }

      nextItems.push(entry);
    }

    this.items = nextItems;
    return { changed, absorbed, expired };
  }

  visibleItems({ working = false } = {}) {
    return this.items.map((entry) => ({
      id: entry.id,
      text: entry.text,
      sentAt: entry.sentAt,
      status: entry.status,
      showQueuedMark: Boolean(entry.queuedWhileWorking || (working && entry.status === "queued")),
    }));
  }
}

/**
 * Runs the guarded send flow alongside the optimistic queue:
 * - Refused pre-send guard (`!canSendNow` or blank text): enqueues nothing.
 * - Valid send: enqueues immediately and calls `onEnqueue` before awaiting `deliver()`.
 * - Refused, failed, unconfirmed, or stale session: removes the entry immediately.
 * - Confirmed delivery (`sent && result.ok`): keeps it queued until transcript reconciliation.
 */
export async function runGuardedQueuedSend({
  queue,
  canSendNow,
  target,
  text,
  turns = [],
  now = () => Date.now(),
  onEnqueue = null,
  deliver,
  isStillCurrent = () => true,
}) {
  if (!canSendNow || !queue) {
    return { queued: false, sent: false, result: null, entry: null };
  }
  const workingAtSend = target?.kind === "ready" && target.status === "working";
  const entry = queue.beginSend({
    text,
    turns,
    working: workingAtSend,
    nowMs: now(),
    allowed: true,
  });
  if (!entry) {
    return { queued: false, sent: false, result: null, entry: null };
  }
  onEnqueue?.(entry);

  let outcome;
  try {
    outcome = await deliver();
  } catch (err) {
    queue.cancelSend(entry.id);
    throw err;
  }

  const sent = Boolean(outcome?.sent);
  const result = outcome?.result ?? null;
  if (!sent || !result?.ok || !isStillCurrent()) {
    queue.cancelSend(entry.id);
    return { queued: false, sent, result, entry };
  }

  queue.confirmSend(entry.id, { nowMs: now() });
  return { queued: true, sent: true, result, entry };
}
