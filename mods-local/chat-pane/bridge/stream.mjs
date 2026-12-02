// The mode `stream`: one session as events of the chat stream contract, until standard input closes,
// a signal ends the bridge, or the terminal ends.
import { setTimeout as sleep } from "node:timers/promises";
import { liveTerminalKind, splitAddress } from "../../_lib/chat-target.js";
import { Commands } from "./commands.mjs";
import { lineId } from "./fit.mjs";
import { bindCommand, streamHandlers } from "./handlers.mjs";
import { hcTimeout, runHc, SNAPSHOT_MS } from "./hc.mjs";
import { stopPrograms } from "./host.mjs";
import { BridgeError } from "./output.mjs";
import { SessionReader } from "./session.mjs";
import { agentName, chatState, followTerminal, liveTerminal } from "./terminals.mjs";
import { Thread } from "./thread.mjs";

// The times of the read loop of chat-pane/main.js, and its most parts of one read.
const POLL_WORKING_MS = 1_000;
const POLL_IDLE_MS = 3_000;
const POLL_PARTS = 20;
// The agent can report its state a moment before it writes the last lines of the turn.
const SETTLE_MS = 1_000;
// How long the loop stays fast after a change of the state: a turn can end in this time.
const FAST_MS = 5_000;
// The limit of the last read, after the end of the terminal.
const LAST_READ_MS = 1_000;
const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"];
const TURN_OVER = new Set(["idle", "done", "error"]);

class Chat {
  #output;
  #thread;
  #terminal = null;
  #target = null;
  // What runs in the terminal as the stream saw it last (liveTerminal of terminals.mjs), with the
  // generation of its foreground process: apart from the target that the session keeps for its reads.
  #live = null;
  #status = null;
  // When the state changed, or the agent came or went.
  #since = -Infinity;
  // { key, id, target, reader, shown, live, ready, problem }: `shown` when a line named it, `live` after
  // its snapshot, `ready` the count of its session.ready lines (one more after its file starts again).
  #session = null;
  #resolve = null;
  #woken = false;
  // The terminal has ended.
  #ended = false;
  // `can_send` of the last `hello`.
  #canSend = false;
  // The ID of the session that the first `hello` found no session file of (no_session_file), until
  // its file appears: then one more `hello` says `can_send` true. Null for good after the stream
  // binds a session with another ID.
  #waitsForFile = null;

  constructor(output) {
    this.#output = output;
    this.#thread = new Thread(output);
  }

  /** The stream now, for the commands (handlers.mjs). */
  now() {
    return { canSend: this.#canSend, session: this.#session, live: this.#live };
  }

  /** Takes the terminal as it is now. */
  update(terminal) {
    this.#terminal = terminal;
    this.#live = liveTerminal(terminal, this.#live);
    this.#target = this.#live.target;
    if (!this.#output.opened && !this.#agent()) this.#refuseAgent();
    this.#bind();
    this.#noteStatus();
  }

  #agent() {
    return liveTerminalKind(this.#terminal);
  }

  #refuseAgent() {
    const agent = agentName(this.#terminal, this.#target);
    this.#output.hello({ agent, can_send: false, read_only_reason: "unsupported_agent" });
    throw new BridgeError("unsupported_agent", "No agent with a chat runs in this terminal.");
  }

  // The session that the terminal names. A terminal that names none any more keeps its session: /clear
  // and /new clear the record before the next one comes, and an agent that ends clears it too.
  #bind() {
    const target = this.#target;
    const chat = chatState(target);
    const known = this.#session;
    let key = "none";
    if (chat === "record") {
      key = JSON.stringify([target.agent, target.recordTitle, target.claudePath ?? target.piPath]);
    } else if (chat === "guessed") {
      key = `guess ${target.agent}`;
    }
    if (known?.key === key) {
      if (chat !== "none") known.target = target;
      return;
    }
    if (known && (chat === "none" || (chat === "guessed" && known.id !== null))) return;
    const id = chat === "record" ? lineId(target.recordTitle) : null;
    // Another session ends the wait for good: a later return to the first one stays read-only. A new
    // record of the same session (its path comes later) keeps it.
    if (id !== this.#waitsForFile) this.#waitsForFile = null;
    this.#session = {
      key, id, target: chat === "none" ? null : target, reader: new SessionReader(),
      shown: Boolean(known?.shown), live: false, ready: 0, problem: null,
    };
    if (known?.shown) this.#output.write("session.changed", { session: id, previous: known.id });
    this.#wake();
  }

  #noteStatus() {
    const { report, turn } = this.#terminal;
    const before = this.#status;
    const now = {
      state: report?.state ?? null, kind: report?.kind ?? null, msg: report?.msg || null, core_turn: turn ?? null,
    };
    const agent = this.#agent();
    this.#status = { ...now, agent };
    if (!before) return;
    if (before.state !== now.state || before.agent !== agent) {
      this.#since = performance.now();
      this.#wake();
    }
    if (this.#session.live && Object.keys(now).some((key) => now[key] !== before[key])) {
      this.#output.write("session.state", now);
    }
  }

  /** Reads the session again and again until `signal` aborts, or to its last part after end(). */
  async run(signal) {
    signal.addEventListener("abort", () => this.#wake());
    while (!signal.aborted) {
      this.#woken = false;
      const last = this.#ended;
      const more = await this.#readOnce(this.#session, signal, last);
      if (more) continue;
      if (last) return;
      await this.#pause();
    }
  }

  /** The terminal has ended: run() reads the session one last time. */
  end() {
    this.#ended = true;
    // A read that runs now can miss the last entry, and its guess can miss the agent: it is not taken.
    stopPrograms();
    this.#wake();
  }

  #wake() {
    this.#woken = true;
    this.#resolve?.();
  }

  async #pause() {
    if (this.#woken) return;
    const { state } = this.#status;
    const fast = state === "working" || state === "blocked" || performance.now() - this.#since < FAST_MS;
    let timer;
    await new Promise((resolve) => {
      this.#resolve = resolve;
      timer = setTimeout(resolve, fast ? POLL_WORKING_MS : POLL_IDLE_MS);
    });
    clearTimeout(timer);
    this.#resolve = null;
  }

  // One read of the session, and its lines. True when there is more to read at once. `last`: the read
  // started after the end of the terminal.
  async #readOnce(session, signal, last) {
    const started = performance.now();
    let part = { found: false, guessed: true, replaced: false, more: false };
    // Without a record the session is found by the running agent.
    const readable = session.target && (session.id !== null || this.#target.kind === "ready" || last);
    if (session.target && !readable) {
      if (!this.#output.opened) this.#hello(session, part);
      return false;
    }
    for (let count = 0; readable && count < POLL_PARTS; count += 1) {
      const res = await session.reader.read(session.target, last);
      if (signal.aborted || session !== this.#session || last !== this.#ended) return false;
      part = session.reader.take(res);
      if (!this.#output.opened) this.#hello(session, part);
      else this.#fileFound(session, part);
      if (part.replaced && session.live) {
        session.live = false;
        this.#output.write("session.changed", { session: session.id, previous: session.id });
      }
      if (part.error || !part.more) break;
    }
    if (!this.#output.opened) this.#hello(session, part);
    this.#noteProblem(session, part);
    if (part.error) return false;
    if (part.more) return true;
    const { turns } = session.reader.parser;
    if (!session.live) this.#writeSnapshot(session, turns);
    this.#thread.write(turns, (turn) => last || this.#isOver(turn, started));
    if (!session.live) {
      this.#output.write("session.ready", { session: session.id });
      session.shown = true;
      session.live = true;
      session.ready += 1;
    }
    return false;
  }

  #hello(session, part) {
    let reason = null;
    if (session.id === null) reason = part.found ? "guessed" : "no_record";
    // A record names the session, but its agent writes the file only at the first prompt, and a send
    // needs the file. The first read can also fail.
    else if (!part.found) reason = "no_session_file";
    // A record names the session, so the reader must not have guessed it.
    else if (part.guessed) reason = "guessed";
    this.#canSend = reason === null && !this.#ended;
    this.#waitsForFile = reason === "no_session_file" ? session.id : null;
    this.#output.hello({
      agent: agentName(this.#terminal, this.#target),
      can_send: this.#canSend,
      read_only_reason: reason,
    });
  }

  // The file of the session that the first `hello` found none of: one more `hello` says `can_send`
  // true, before any line of the file. The only change of `can_send` in one stream. Not after the end
  // of the terminal, and not after the terminal named another session (#bind), also when it names the
  // first one again later.
  #fileFound(session, part) {
    if (this.#waitsForFile === null || session.id !== this.#waitsForFile || this.#ended) return;
    if (!part.found || part.guessed) return;
    this.#waitsForFile = null;
    this.#canSend = true;
    this.#output.hello({ agent: agentName(this.#terminal, this.#target), can_send: true, read_only_reason: null });
  }

  // One error line when a problem starts. The text of the reader can name a path: standard error only.
  #noteProblem(session, part) {
    let problem = null;
    if (part.error) problem = "read_failed";
    else if (!part.found && session.id === null) problem = "no_session";
    if (problem === session.problem) return;
    session.problem = problem;
    if (problem === "read_failed") {
      console.error(part.error);
      const text = "The session file cannot be read now. The chat bridge tries again.";
      this.#output.write("error", { code: problem, text, fatal: false });
    } else if (problem === "no_session") {
      const text = "No session of this terminal is found. The chat bridge looks again.";
      this.#output.write("error", { code: problem, text, fatal: false });
    }
  }

  #writeSnapshot(session, turns) {
    const { model, thinkingLevel } = session.reader.parser;
    const { state, kind } = this.#status;
    this.#output.write("session.snapshot", {
      session: session.id, state, kind, model, thinking: thinkingLevel, cwd: this.#terminal.cwd || null,
      ...this.#thread.start(turns),
    });
  }

  // The last turn is over: the agent does not work and runs no tool, or it is gone. `started`: when
  // the read of the turn started.
  #isOver(turn, started) {
    if (started - this.#since < SETTLE_MS) return false;
    const { state, agent } = this.#status;
    return !agent || (TURN_OVER.has(state) && turn.runningTools === 0);
  }
}

async function follow(address, chat, commands, signal, failed) {
  let running = null;
  const slow = setTimeout(() => failed(hcTimeout()), SNAPSHOT_MS);
  for await (const terminal of followTerminal(address, { signal })) {
    clearTimeout(slow);
    chat.update(terminal);
    running ??= chat.run(signal).catch(failed);
  }
  clearTimeout(slow);
  if (!running) throw new BridgeError("no_terminal", "This terminal is not running.");
  commands.close();
  chat.end();
  await Promise.race([running, sleep(LAST_READ_MS)]);
}

/** Runs to the end of the stream and ends the process. Throws the error that ends the stream. */
export async function runStream(address, output) {
  if (splitAddress(address).machine !== null) {
    output.hello({ read_only_reason: "other_machine" });
    throw new BridgeError("other_machine", "This terminal is on another machine. The chat bridge reads only its own machine.");
  }
  const stop = new AbortController();
  const failed = (error) => stop.abort(error);
  const chat = new Chat(output);
  const handlers = streamHandlers({ stream: () => chat.now(), hcFn: runHc });
  const commands = new Commands(output, handlers, { bind: () => bindCommand(chat.now()) });
  const stopped = new Promise((resolve) => stop.signal.addEventListener("abort", resolve));
  stop.signal.addEventListener("abort", () => commands.close());
  for (const name of STOP_SIGNALS) process.once(name, () => stop.abort("signal"));
  process.stdout.on("error", () => stop.abort("stdout_closed"));
  commands.read(process.stdin).then(() => stop.abort("stdin_closed"), () => stop.abort("stdin_closed"));
  follow(address, chat, commands, stop.signal, failed).then(() => stop.abort("terminal_ended"), failed);
  await stopped;
  stopPrograms();
  if (!output.opened) output.hello();
  commands.finish();
  const { reason } = stop.signal;
  if (typeof reason !== "string") throw reason;
  await output.exit(reason);
}
