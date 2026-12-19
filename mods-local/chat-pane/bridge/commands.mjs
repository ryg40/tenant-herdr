// The commands on standard input: one JSON object in each line.
import { parseObject, splitLines } from "./lines.mjs";
import { COMMAND_BYTES } from "./output.mjs";

// The most lines that wait at one time: for `hello`, and for the answer of an earlier command.
const MAX_WAITING = 32;
// The longest `request.respond` command line, in UTF-8 bytes (contract bound).
export const REQUEST_COMMAND_BYTES = 16_384;
// Stands for all lines above it that came before `hello`.
const MORE = Symbol("more lines");

/** The reason of a command that the end of the bridge meets. */
export const ENDING_REASON = "the chat bridge ends";
// The reason of a numeric `id` that JSON numbers of the reader may not give back exactly.
const UNSAFE_ID_REASON = "id is not a safe integer";
const refused = (reason) => ({ result: "refused", reason });
// A number only as a safe integer: a larger one or a fraction can come back as another number.
const isId = (value) => (typeof value === "string" && value !== "") || Number.isSafeInteger(value);

/**
 * Answers each line with one `command.result`, one command after the other, the first one after
 * `hello`. `handlers` gives the function of each command type: it takes the command, a signal
 * that aborts when the end starts, and the value of `bind()` when the line was read, and gives
 * { result, reason }. The end does not stop a handler: it must look at the signal directly before
 * a step that acts. `bind()` (optional) runs when a line is read: what the line acts on.
 */
export class Commands {
  #output;
  #handlers;
  #bind;
  // { line, bound } of each line that waits.
  #waiting = [];
  #running = null;
  #closed = false;
  #ending = new AbortController();

  constructor(output, handlers = {}, { bind = () => null } = {}) {
    this.#output = output;
    this.#handlers = handlers;
    this.#bind = bind;
    output.opening.then(() => this.#work());
  }

  /** Takes the lines of `input`. Ends with the input, also while a command runs. */
  async read(input) {
    for await (const line of splitLines(input, COMMAND_BYTES)) {
      if (this.#waiting.length < MAX_WAITING) this.#waiting.push({ line, bound: this.#bind() });
      else if (this.#output.opened) this.#answer(parseObject(line), refused("too many commands wait"));
      else if (this.#waiting.length === MAX_WAITING) this.#waiting.push({ line: MORE, bound: null });
      this.#work();
    }
  }

  /** The end starts: from here on no handler is called. */
  close() {
    this.#closed = true;
    this.#ending.abort();
  }

  /** Answers each command that has no answer yet. Call it after `hello`. */
  finish() {
    this.close();
    const command = this.#running;
    this.#running = null;
    if (command) this.#answer(command, { result: "unconfirmed", reason: ENDING_REASON });
    this.#work();
  }

  // Runs up to the first command with a handler at once, so finish() needs no wait.
  async #work() {
    while (this.#output.opened && !this.#running && this.#waiting.length > 0) {
      const { line, bound } = this.#waiting.shift();
      const command = parseObject(line);
      const reason = this.#refusal(line, command);
      if (reason) {
        this.#answer(command, refused(reason));
        continue;
      }
      this.#running = command;
      const answer = await this.#run(command, bound);
      // finish() gave the answer.
      if (this.#running !== command) return;
      this.#running = null;
      this.#answer(command, answer);
    }
  }

  #refusal(line, command) {
    if (line === MORE) return "too many commands before hello";
    if (line === null) return "too long";
    if (!command) return "not a JSON object";
    if (typeof command.id === "number" && !Number.isSafeInteger(command.id)) return UNSAFE_ID_REASON;
    if (!isId(command.id)) return "no id";
    // A name only, and only one of the table itself: a lookup turns an array into its text.
    if (typeof command.type !== "string" || !Object.hasOwn(this.#handlers, command.type)) return "not supported";
    if (command.type === "request.respond" && Buffer.byteLength(line, "utf8") > REQUEST_COMMAND_BYTES) return "too long";
    return this.#closed ? ENDING_REASON : null;
  }

  async #run(command, bound) {
    try {
      const { result, reason, reason_code } = await this.#handlers[command.type](command, this.#ending.signal, bound);
      return typeof reason_code === "string" && reason_code ? { result, reason, reason_code } : { result, reason };
    } catch (error) {
      console.error(error);
      return { result: "unconfirmed", reason: "The chat bridge failed. Its standard error names the cause." };
    }
  }

  #answer(command, { result, reason = null, reason_code = undefined }) {
    this.#output.write("command.result", {
      id: isId(command?.id) ? command.id : null,
      command: typeof command?.type === "string" ? command.type : null,
      result,
      reason,
      ...(typeof reason_code === "string" && reason_code ? { reason_code } : {}),
    });
  }
}
