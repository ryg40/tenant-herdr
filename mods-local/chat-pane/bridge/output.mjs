// What the bridge writes to standard output, and the errors that end it. docs/chat-stream.md of the
// repository is the contract of these lines.
import { setTimeout as sleep } from "node:timers/promises";
import { fitLine, LINE_BYTES } from "./fit.mjs";

// The longest text of one command line on standard input, without its line feed.
export const COMMAND_BYTES = 65_536;
// A reader that takes no more bytes does not keep the bridge from ending.
const FLUSH_MS = 1_000;

/** An error with a code and a line of the chat stream contract. The line names no path and no
 *  environment value: a reader can show it on a page. */
export class BridgeError extends Error {
  constructor(code, text, exitCode = 1) {
    super(text);
    this.code = code;
    this.exitCode = exitCode;
  }
}

function errorFields(error) {
  const known = error instanceof BridgeError;
  return {
    code: known ? error.code : "internal",
    text: known ? error.message : "The chat bridge failed. Its standard error names the cause.",
    fatal: true,
  };
}

const exitCodeOf = (error) => (error instanceof BridgeError ? error.exitCode : 1);

/** The output of the mode `list`: one JSON document, or one error line. */
export class DocumentOutput {
  write(value) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
  }

  fail(error) {
    this.write({ type: "error", ...errorFields(error) });
    process.exitCode = exitCodeOf(error);
  }
}

/** The output of the mode `stream`: `hello` is its first line and `exit` its last one. */
export class StreamOutput {
  #address;
  #seq = 0;
  #ended = false;
  #open;
  /** Settles when `hello` is written. */
  opening = new Promise((resolve) => {
    this.#open = resolve;
  });

  constructor(address = null) {
    this.#address = address;
  }

  get opened() {
    return this.#seq > 0;
  }

  write(type, fields) {
    if (this.#ended) return;
    this.#seq += 1;
    process.stdout.write(`${fitLine({ type, seq: this.#seq, ...fields })}\n`);
  }

  hello({ agent = null, can_send = false, read_only_reason = null } = {}) {
    const limits = { line_bytes: LINE_BYTES, command_bytes: COMMAND_BYTES };
    this.write("hello", { v: 1, address: this.#address, agent, can_send, read_only_reason, limits });
    this.#open();
  }

  /** Ends the process: it leaves no other work of the bridge to end. */
  async exit(reason, exitCode = 0) {
    if (!this.opened) this.hello();
    this.write("exit", { reason, exit_code: exitCode });
    this.#ended = true;
    await Promise.race([new Promise((done) => process.stdout.write("", done)), sleep(FLUSH_MS)]);
    process.exit(exitCode);
  }

  async fail(error) {
    if (!this.opened) this.hello();
    this.write("error", errorFields(error));
    await this.exit("error", exitCodeOf(error));
  }
}
