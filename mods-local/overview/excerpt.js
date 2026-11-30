// The excerpt of a blocked agent: the last lines of its screen that say something, in a box under
// its row in Needs you, as the earlier app shows them. Pure (no
// herdr imports), so `node --test mods-local/overview/` loads it. The view reads with `hc read`.

/** Lines an excerpt shows. */
export const EXCERPT_LINES = 3;
/** Characters a line keeps: terminal text is untrusted. */
export const LINE_LIMIT = 200;
/** At most one read of an agent's screen in this time (ms). */
export const SCREEN_MS = 5000;
/** At most this many reads start in one tick. */
export const READS_PER_TICK = 8;
/**
 * A screen read is stopped after this time (ms): `exec`'s timeout. It is shorter than the 5 s in
 * which a new copy reads nothing, so a read from before a reload ends before the new copy reads.
 */
export const READ_TIMEOUT = 3000;
/** The end of a screen text that is scanned (UTF-16 units); a screen is far smaller. */
const SCAN_LIMIT = 262144;
/** The longest `hc read` reply that is parsed (characters); a screen's JSON is far smaller. */
export const STDOUT_LIMIT = 1048576;

/**
 * The `hc` arguments that read the screen of `address` without history: `t7` on this computer,
 * `machine/t7` on another (the form of an agent's address). `--` keeps an address that starts with
 * a dash an address.
 */
export const readArgs = (address) => ["read", "--json", "--lines", "0", "--", address];

/**
 * The addresses whose screen to read now: rows whose own agent is blocked (not error, not a parent
 * of a blocked sub-agent), only while the panel is `shown`, none whose read still runs (`busy`, a
 * Set or a Map of address), none read less than `every` ms ago (`last`, a Map of address to the ms
 * of a monotonic clock, as `now`), at most `max`, in the order of `queue`: the addresses that wait
 * for a read, the longest waiting first. `queue` (an array) is updated in place.
 */
export function toRead({ rows = [], shown = false, busy = new Set(), last = new Map(), now = 0, every = SCREEN_MS, max = READS_PER_TICK, queue = [] } = {}) {
  if (!shown) return [];
  const waiting = new Set();
  for (const r of rows) if (r?.own === "blocked" && typeof r.address === "string" && r.address) waiting.add(r.address);
  // Fair order: an agent that waits is passed over only by agents that waited longer. An agent
  // that left the list (or is no longer blocked) leaves the queue; a newcomer goes behind the
  // agents that wait, in row order.
  const order = [];
  const seen = new Set();
  for (const address of [...queue, ...waiting]) {
    if (!waiting.has(address) || seen.has(address)) continue;
    seen.add(address);
    order.push(address);
  }
  // The cooldown and the busy check are apart from the order: an agent that cannot be read now
  // keeps its place.
  const out = [];
  for (const address of order) {
    if (out.length >= max) break;
    if (busy.has(address)) continue;
    // A read time later than `now` counts as recent too: no read comes early.
    if (now - last.get(address) < every) continue;
    out.push(address);
  }
  // An agent just read goes behind the agents that wait.
  const picked = new Set(out);
  queue.length = 0;
  for (const address of order) if (!picked.has(address)) queue.push(address);
  queue.push(...out);
  return out;
}

// One forward parser of terminal text, as a terminal reads it; the clean-up (`unescaped`) and the
// cut finder (`lineBreakAfter`) both use it, so the two cannot disagree. Each sequence starts at
// ESC or at a C1 control:
// - A control string: OSC (ESC ] or 0x9D), DCS (ESC P or 0x90), SOS (ESC X or 0x98), PM (ESC ^ or
//   0x9E), APC (ESC _ or 0x9F). It runs to its terminator, across line breaks: ST (ESC \ or C1
//   0x9C) for every type, and BEL (0x07) for OSC only. An ESC in the string that does not start ST
//   does not end it. A string without a terminator runs to the end of the text. Source: XTerm
//   Control Sequences (invisible-island.net/xterm/ctlseqs, patch #411): "ESC \ String Terminator
//   (ST is 0x9c)"; OSC is "OSC Ps ; Pt BEL" or "OSC Ps ; Pt ST"; DCS, PM and APC forms end in ST
//   only ("APC Pt ST"); SOS has no form, so ST only. The vte crate (0.15) agrees: "OSC Strings can
//   be terminated by 0x07", its DCS and SOS/PM/APC states ignore BEL.
// - A CSI (ESC [ or 0x9B) with its parameters, intermediates and final.
// - Any other ESC with its intermediates and final.
const OPENS = /[\x1b\x90\x98\x9b\x9d\x9e\x9f]/g;
const OSC_END = /[\x07\x9c]|\x1b\\/g;
const ST_END = /\x9c|\x1b\\/g;
const CSI_REST = /[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]?/y;
const ESC_REST = /[\x20-\x2f]*[\x30-\x7e]?/y;
// C0, DEL and C1 controls, and the characters that turn the direction of text or break a line,
// which the earlier app's safe_text drops too.
const UNSAFE = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const SAYS = /[\p{L}\p{N}]/u;

// The next escape sequence at or after `from`: {start, end} (end exclusive), or null. Each regex
// scans forward from where the last one stopped, so a walk over the text is linear in its length.
function nextSequence(text, from) {
  OPENS.lastIndex = from;
  const open = OPENS.exec(text);
  if (!open) return null;
  const start = open.index;
  const c = text[start];
  const d = c === "\x1b" ? text[start + 1] : "";
  let rest = null;
  let body = start + 1;
  if (c === "\x1b" && d === "[") [rest, body] = [CSI_REST, start + 2];
  else if (c === "\x9b") rest = CSI_REST;
  else if (c === "\x1b" && (!d || !"]PX^_".includes(d))) rest = ESC_REST;
  if (rest) {
    rest.lastIndex = body;
    return { start, end: body + rest.exec(text)[0].length };
  }
  // A control string: from its opener to its terminator, or to the end of the text.
  if (c === "\x1b") body = start + 2;
  const end = c === "\x9d" || d === "]" ? OSC_END : ST_END;
  end.lastIndex = body;
  const stop = end.exec(text);
  return { start, end: stop ? stop.index + stop[0].length : text.length };
}

/** Terminal text without its escape sequences; line breaks and other characters stay. */
export function unescaped(text) {
  const s = String(text);
  const parts = [];
  let i = 0;
  for (let q; (q = nextSequence(s, i)); i = q.end) parts.push(s.slice(i, q.start));
  parts.push(s.slice(i));
  return parts.join("");
}

// A line without control characters (a tab is a space).
const safe = (line) => line.replace(/\t/g, " ").replace(UNSAFE, "");

// The first line break at or after `at` that is outside every sequence (only a control string can
// span one), or -1. The parser starts at the start of the text, where none is open: so a string
// that opens before `at` and runs past a line break is seen too.
function lineBreakAfter(text, at) {
  let nl = text.indexOf("\n", at);
  for (let i = 0, q; nl >= 0 && (q = nextSequence(text, i)) && q.start < nl; i = q.end) {
    if (q.end > nl) nl = text.indexOf("\n", q.end);
  }
  return nl;
}

/** A line of terminal text as plain text: no escape sequence, no control character (a tab is a space). */
export const plain = (line) => safe(unescaped(line));

// The first `limit` characters (code points) of `s`.
function cut(s, limit) {
  if (s.length <= limit) return s;
  const chars = Array.from(s);
  return chars.length <= limit ? s : chars.slice(0, limit).join("").trimEnd();
}

/**
 * The excerpt of a screen text: its last `lines` lines that hold a letter or a digit (a rule or a
 * box edge says nothing), in screen order (oldest first), each plain, trimmed and cut to `limit`
 * characters. Null when no line says something.
 */
export function excerptLines(text, { lines = EXCERPT_LINES, limit = LINE_LIMIT } = {}) {
  if (typeof text !== "string" || !text) return null;
  let scan = text;
  // A cut can fall inside a line or a sequence: the scan of a cut text starts after the first line
  // break past the cut that is outside every sequence, so it never starts inside one.
  if (text.length > SCAN_LIMIT) {
    const at = lineBreakAfter(text, text.length - SCAN_LIMIT);
    scan = at < 0 ? "" : text.slice(at + 1);
  }
  // The sequences go before the split: a string that runs across a line break leaves no payload.
  const all = unescaped(scan).split("\n");
  const found = [];
  for (let i = all.length - 1; i >= 0 && found.length < lines; i--) {
    const line = cut(safe(all[i]).trim(), limit);
    if (SAYS.test(line)) found.push(line);
  }
  return found.length ? found.reverse() : null;
}

/**
 * The excerpt in what `exec("hc", readArgs(address), …)` gave (`{code, stdout, stderr}`, stdout the JSON
 * `{text, how, complete}`). Null when the read exited non-zero, gave no JSON or no line that
 * says something, or when its stdout is longer than STDOUT_LIMIT.
 */
export function excerptOf(result) {
  if (!result || result.code !== 0 || typeof result.stdout !== "string") return null;
  // JSON.parse costs time and memory for the whole reply before any other bound: a reply too long
  // for a screen is not parsed.
  if (result.stdout.length > STDOUT_LIMIT) return null;
  let text;
  try {
    text = JSON.parse(result.stdout)?.text;
  } catch {
    return null;
  }
  return excerptLines(text);
}

/**
 * True when `excerpt` ({seq, lines}) still belongs to `row`: its agent is blocked, and its `seq`
 * (the app counts it up at each status change) is the one of the read. So an excerpt goes at each
 * status change, and an old question never shows as the one that waits.
 */
export const current = (excerpt, row) => Boolean(excerpt?.lines && row && row.own === "blocked" && excerpt.seq === row.seq);
