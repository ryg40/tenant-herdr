// The thread of one session as lines of the stream. The parser (_lib/transcript.js) builds turns and
// items in place and has no events: the thread keeps what it wrote and writes what is new or changed.
import { isDeepStrictEqual } from "node:util";
import { lineId } from "./fit.mjs";
import { matchesClaudeResult } from "../../_lib/question-hook.js";

export { matchesClaudeResult };

// Only the sending stream has the structured receipt. Never reconstruct it by splitting text.
const receipts = new WeakMap();
export function expectClaudeReceipt(question) {
  receipts.set(question, null);
  return (receipt) => {
    if (receipt) receipts.set(question, receipt);
    else receipts.delete(question);
  };
}

export const SNAPSHOT_TURNS = 30;

// The notice turn that the parser starts where the owner stopped the turn before it.
const INTERRUPTED = "Request interrupted";

// The key, next to the line types of an item, of the time when its question.answered line went out.
const ANSWERED_AT = "answered_at";

function userOf(turn) {
  if (turn.rawUser === null) return null;
  return {
    text: turn.hcNote?.text ?? turn.user ?? turn.rawUser,
    from: turn.isOwner ? "owner" : "hc",
    hc_from: turn.hcNote?.from ?? turn.hcFrom,
    hc_note: turn.hcNote,
  };
}

function questionsOf({ questions }) {
  return questions.map(({ question, header, multiSelect, options }) => (
    { question, header, multi_select: multiSelect, options }));
}

function answeredFields(question) {
  const receipt = receipts.get(question);
  if (receipt && matchesClaudeResult(question, receipt)) {
    const answers = receipt.answers.map((a) => {
      const q = question.questions[a.question_index];
      return { ...a, question: q.question, kind: q.multiSelect ? "multi" : a.custom_text === null ? "option" : "custom", notes: null };
    });
    return { state: "answered", answers };
  }
  const { answers, globalNote } = question;
  const list = answers.map(({ questionIndex, question, kind, selected, customText, notes }) => (
    { question_index: questionIndex, question, kind, selected, custom_text: customText, notes }));
  // A note on the questions as a whole.
  if (globalNote) {
    list.push({ question_index: null, question: null, kind: "note", selected: [], custom_text: null, notes: globalNote });
  }
  return { state: question.state, answers: list };
}

// The lines that show an item now: [type, fields].
function linesOf(item) {
  if (item.kind === "text") return [["message", { role: "assistant", text: item.text, at: item.ts ?? null }]];
  if (item.kind === "thinking") return [["thinking", { text: item.text, at: item.ts ?? null }]];
  const { question, status } = item;
  const lines = [question
    // Without a call ID the item is a turn and a count, which a shorter session file can change.
    ? ["question.open", { item_stable: Boolean(item.id), questions: questionsOf(question) }]
    : ["tool.start", { tool: item.tool, header: item.header, arg: item.arg, at: item.startedAt }]];
  // A result can beat the helper reply. Wait for that reply before formatting the answer.
  if (status === "running" || receipts.get(question) === null) return lines;
  lines.push(question
    ? ["question.answered", answeredFields(question)]
    : ["tool.end", {
      status, output: item.output, total_lines: item.totalLines, truncated: item.truncated, duration_ms: item.durationMs,
    }]);
  return lines;
}

// The fields of one line type. Most values are texts that the parser keeps: `===` is enough for them.
const same = (a, b) => a !== undefined
  && Object.keys(b).every((key) => a[key] === b[key] || isDeepStrictEqual(a[key], b[key]));

export class Thread {
  #output;
  #now;
  #first = null;
  // Turn ID -> { ended, items: Map(item ID -> Map(line type -> the fields that were written)) }.
  #turns = new Map();

  /** `now()`: the clock (ms) of the time when the thread writes a question.answered line. */
  constructor(output, { now = () => performance.now() } = {}) {
    this.#output = output;
    this.#now = now;
  }

  /** Forgets what was written: from here on the thread is the last turns of `turns`. */
  start(turns) {
    const sent = turns.slice(-SNAPSHOT_TURNS);
    this.#first = sent[0]?.id ?? null;
    this.#turns.clear();
    return { turns_total: turns.length, turns_sent: sent.length, first_turn: this.#first };
  }

  /**
   * What the stream shows of the item with the line ID `item` (lineId of its item key) now:
   * { open, answered, answeredAt, turn }, `open` true after its question.open line, `answered` the
   * fields of its question.answered line or null, `answeredAt` the time of now() when the thread
   * wrote that line (or null), `turn` the ID of its turn. Null when no line named that item since
   * start().
   */
  question(item) {
    for (const [turn, seen] of this.#turns) {
      for (const [key, written] of seen.items) {
        if (lineId(key) !== item) continue;
        return {
          open: written.has("question.open"),
          answered: written.get("question.answered") ?? null,
          answeredAt: written.get(ANSWERED_AT) ?? null,
          turn,
        };
      }
    }
    return null;
  }

  /** Writes what is new. `over(turn)` tells if the last turn is over. */
  write(turns, over) {
    turns.forEach((turn, index) => {
      if (this.#first !== null && turn.id < this.#first) return;
      let seen = this.#turns.get(turn.id);
      if (!seen) {
        seen = { ended: false, items: new Map() };
        this.#turns.set(turn.id, seen);
        this.#output.write("turn.start", { turn: turn.id, at: turn.startedAt, user: userOf(turn), notice: turn.notice });
      }
      this.#writeItems(turn, seen);
      const next = turns[index + 1];
      if (seen.ended || !(next || over(turn))) return;
      seen.ended = true;
      const reason = next ? (next.notice === INTERRUPTED ? "interrupted" : "next_turn") : "idle";
      this.#output.write("turn.end", { turn: turn.id, at: turn.endedAt, reason });
    });
  }

  #writeItems(turn, seen) {
    const gone = new Set(seen.items.keys());
    for (const item of turn.items) {
      gone.delete(item.itemKey);
      if (!seen.items.has(item.itemKey)) seen.items.set(item.itemKey, new Map());
      const written = seen.items.get(item.itemKey);
      for (const [type, fields] of linesOf(item)) {
        if (same(written.get(type), fields)) continue;
        written.set(type, fields);
        if (type === "question.answered") written.set(ANSWERED_AT, this.#now());
        // The agent went on with a turn that was over: it ends again.
        seen.ended = false;
        this.#output.write(type, { turn: turn.id, item: lineId(item.itemKey), ...fields });
      }
    }
    for (const item of gone) {
      seen.items.delete(item);
      this.#output.write("item.removed", { turn: turn.id, item: lineId(item) });
    }
  }
}
