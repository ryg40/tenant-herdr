// The mode `screen`: a read-only text snapshot of one terminal of this machine, from `hc read`.
import { setTimeout as sleep } from "node:timers/promises";
import { splitAddress } from "../../_lib/chat-target.js";
import { runHc } from "./hc.mjs";
import { stopPrograms } from "./host.mjs";
import { parseObject } from "./lines.mjs";
import { BridgeError } from "./output.mjs";

// The snapshot ends within this time: below the 5 s that servr gives a mode.
const SCREEN_MS = 4_000;
/** The most bytes of the text (UTF-8): its last part stays. A quarter of the line limit (fit.mjs), so
 *  the document stays below it even when JSON doubles each byte. */
export const SCREEN_BYTES = 65_536;
// The exit codes of `hc` for the error kinds "not_found" and "unavailable".
const NOT_FOUND_EXIT = 3;
const UNAVAILABLE_EXIT = 5;

// The states of plainText(): the text, ESC, ESC with intermediate bytes, a CSI sequence, a control
// string. The transitions follow the parser of Ghostty (vendor/ghostty/src/terminal/parse_table.zig
// of herdr-core).
const TEXT = 0;
const ESCAPE = 1;
const ESCAPE_MORE = 2;
const CSI = 3;
const OSC = 4;
// DCS, SOS, PM and APC: only ST ends them, not BEL.
const STRING = 5;
// The control strings and CSI, after ESC (7-bit) and as one C1 character (8-bit).
const AFTER_ESC = { "[": CSI, "]": OSC, P: STRING, X: STRING, "^": STRING, _: STRING };
const C1 = { 0x9b: CSI, 0x9d: OSC, 0x90: STRING, 0x98: STRING, 0x9e: STRING, 0x9f: STRING };

/**
 * The text without the control sequences of a terminal, as a terminal parses them (the state
 * machine of the DEC VT500): CSI, the control strings OSC, DCS, SOS, PM and APC in their 7-bit
 * (ESC ]) and 8-bit (U+009D) forms, and ESC sequences with their intermediate bytes. ESC, CAN and
 * SUB end any sequence. In a control string, only ST (ESC \ or U+009C) ends it, and BEL also ends
 * OSC: each other character, also a C1 character, is its payload. Outside a control string, a C1
 * character ends a sequence. A string with no end runs to the end of the text. A line feed and a
 * tab stay, also inside ESC and CSI (a terminal executes them there); each other control character
 * goes, so a CR LF line end is one line feed.
 */
export function plainText(text) {
  const parts = [];
  let state = TEXT;
  let from = 0;
  const leave = (at) => {
    if (state === TEXT && at > from) parts.push(text.slice(from, at));
  };
  for (let at = 0; at < text.length; at += 1) {
    const c = text.charCodeAt(at);
    let next = state;
    if (c === 0x1b) next = ESCAPE;
    else if (c === 0x18 || c === 0x1a) next = TEXT;
    else if (state === OSC || state === STRING) {
      if (c !== 0x9c && !(state === OSC && c === 0x07)) continue;
      next = TEXT;
    } else if (c >= 0x80 && c <= 0x9f) next = C1[c] ?? TEXT;
    else if (state === TEXT) {
      if (c >= 0x20 ? c !== 0x7f : c === 0x0a || c === 0x09) continue;
    } else if (c === 0x0a || c === 0x09) {
      parts.push(text[at]);
      continue;
    } else if (c < 0x20 || c === 0x7f) continue;
    else if (state === ESCAPE) next = AFTER_ESC[text[at]] ?? (c < 0x30 ? ESCAPE_MORE : TEXT);
    else if (state === ESCAPE_MORE) next = c < 0x30 ? ESCAPE_MORE : TEXT;
    else if (state === CSI) next = c >= 0x40 && c <= 0x7e ? TEXT : CSI;
    // This character is no text: the text before it stays, and the text starts again after it.
    leave(at);
    state = next;
    from = at + 1;
  }
  leave(text.length);
  return parts.join("");
}

/** The last part of a text within `limit` UTF-8 bytes, cut at a character: { text, cut }. */
export function lastPart(text, limit = SCREEN_BYTES) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return { text, cut: false };
  let from = bytes.length - limit;
  // Not inside a character: its continuation bytes are 10xxxxxx.
  while (from < bytes.length && (bytes[from] & 0xc0) === 0x80) from += 1;
  return { text: bytes.subarray(from).toString("utf8"), cut: true };
}

// `signal`: when it aborts, the read stops and this rejects with its reason.
async function readScreen(address, signal) {
  let late = false;
  const stop = new AbortController();
  const timer = sleep(SCREEN_MS, null, { signal: stop.signal }).then(() => {
    late = true;
  }, () => {});
  const stopped = new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
  try {
    signal?.throwIfAborted();
    // `--`: an address that starts with "-" is no option. `hc read` changes no terminal.
    const res = await Promise.race([runHc(["read", "--json", "--", address]), timer, stopped]);
    signal?.throwIfAborted();
    if (late) throw new BridgeError("hc_timeout", "The command hc gave no screen in 4 seconds.");
    return res;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("no_hc", "The command hc (herdr-core) cannot start. It must be on the PATH.");
  } finally {
    stop.abort();
    // The read ends, and the mode waits until it has ended.
    await stopPrograms();
  }
}

/** The document of the mode `screen` for a terminal of this machine. */
export async function screenDocument(address, { signal } = {}) {
  if (splitAddress(address).machine !== null) {
    throw new BridgeError("other_machine", "This terminal is on another machine. The chat bridge reads only its own machine.");
  }
  const { code, stdout, stderr, stdoutCut } = await readScreen(address, signal);
  if (stderr.trim()) console.error(`hc read: ${stderr.trim()}`);
  if (code === NOT_FOUND_EXIT) throw new BridgeError("no_terminal", "The Herdr core has no such terminal.");
  if (code === UNAVAILABLE_EXIT) throw new BridgeError("no_core", "No Herdr core answers.");
  // The answer of `hc read` is read up to 8 MiB (host.mjs), and its JSON holds the text as a whole.
  if (stdoutCut) throw new BridgeError("too_large", "The screen of the terminal is above the 8 MiB that the chat bridge reads.");
  const answer = code === 0 ? parseObject(stdout.trim()) : null;
  if (typeof answer?.text !== "string") throw new BridgeError("hc_failed", "The command hc read failed.");
  const { text, cut } = lastPart(plainText(answer.text));
  return { v: 1, address, text, cut };
}
