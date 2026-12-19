// snippets.js: pure snippet model, limits, mark formatter, and merge-safe `snippets.json`
// operations. No import of "herdr" or "gpui-kit", so mods and Node tests load this file directly.
import { STORE_FILE, STORE_VERSION } from "./scratch.js";

export const MAX_SNIPPETS = 100;
export const MAX_SNIPPET_CHARS = 20_000;
/** Host `readTextFile` / `writeTextFile` byte limit (`src/mod_files.rs`), across all spaces in `snippets.json`. */
export const MAX_STORE_BYTES = 1024 * 1024;
export const MAX_CHAT_MESSAGES = 50;
export const MAX_CHAT_MESSAGE_CHARS = 8_000;
export const MIN_SNIPPET_HEIGHT = 44;
export const MAX_SNIPPET_HEIGHT = 600;
export const DEFAULT_SNIPPET_HEIGHT = 96;
export const TRUNCATION_NOTE = "[truncated to 20,000 characters]";

const MAX_CHAT_SUMMARY_CHARS = 160;
const MAX_CHAT_REASON_CHARS = 400;
const MAX_CHAT_MODEL_CHARS = 120;
const MAX_RUN_BASE_TEXT_CHARS = 2_048;
const MAX_RUN_REASON_CHARS = 400;
const MAX_RUN_PATH_CHARS = 512;
const MAX_RUN_TAG_CHARS = 160;
const ALLOWED_CHAT_ROLES = new Set(["user", "assistant"]);
const ALLOWED_CHAT_STATUS = new Set(["done", "capped", "stopped", "failed", "error"]);
const ALLOWED_ENHANCE_LEVELS = new Set(["small", "medium", "large"]);
const ALLOWED_ENHANCE_ROLES = new Set(["scout", "researcher"]);
const ALLOWED_ENHANCE_STATUS = new Set(["running", "done", "capped", "stopped", "failed"]);
const ALLOWED_ENHANCE_PHASES = new Set(["plan", "gather", "join"]);
const ALLOWED_LARGE_PARTS = new Set(["lead-plan", "gatherer-1", "gatherer-2", "gatherer-3", "lead-join"]);

function normalizePartPanes(raw) {
  if (!isObject(raw)) return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (!ALLOWED_LARGE_PARTS.has(k)) continue;
    const val = clampRunString(v, 120);
    if (val) {
      out[k] = val;
      count += 1;
    }
  }
  return count > 0 ? out : null;
}

/** Compact deterministic 64-bit fingerprint (dual FNV-1a) for detecting snippet edits across restarts. */
export function fingerprintSnippetText(text) {
  const s = typeof text === "string" ? text : "";
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    h1 ^= c & 0xff;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h1 ^= (c >>> 8) & 0xff;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function clampRunString(val, maxChars) {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return clampSnippetText(trimmed, maxChars).text;
}

function normalizeEnhanceRunMeta(raw, { keepRunningDetails = false } = {}) {
  if (!isObject(raw)) return null;
  const id = clampRunString(raw.id, 120);
  if (!id) return null;
  const level = typeof raw.level === "string" && ALLOWED_ENHANCE_LEVELS.has(raw.level) ? raw.level : "small";
  const role = typeof raw.role === "string" && ALLOWED_ENHANCE_ROLES.has(raw.role) ? raw.role : null;
  const status = typeof raw.status === "string" && ALLOWED_ENHANCE_STATUS.has(raw.status) ? raw.status : "running";
  const out = {
    id,
    level,
    role,
    status,
    delivered: raw.delivered === true,
  };
  if (typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt)) {
    out.startedAt = Math.floor(raw.startedAt);
  }
  if (typeof raw.finishedAt === "number" && Number.isFinite(raw.finishedAt)) {
    out.finishedAt = Math.floor(raw.finishedAt);
  }
  if (typeof raw.tokens === "number" && Number.isFinite(raw.tokens) && raw.tokens >= 0) {
    out.tokens = Math.floor(raw.tokens);
  }
  if (typeof raw.cap === "number" && Number.isFinite(raw.cap) && raw.cap > 0) {
    out.cap = Math.floor(raw.cap);
  }
  if (typeof raw.seconds === "number" && Number.isFinite(raw.seconds) && raw.seconds >= 0) {
    out.seconds = Math.round(raw.seconds * 100) / 100;
  }
  const packetPath = clampRunString(raw.packetPath, MAX_RUN_PATH_CHARS);
  if (packetPath) out.packetPath = packetPath;
  const paneId = clampRunString(raw.paneId, 120);
  if (paneId && (keepRunningDetails || status === "capped" || status === "stopped" || status === "failed")) {
    out.paneId = paneId;
  }
  const partPanes = normalizePartPanes(raw.partPanes);
  if (partPanes && (keepRunningDetails || status === "capped" || status === "stopped" || status === "failed")) {
    out.partPanes = partPanes;
  }
  const spaceId = clampRunString(raw.spaceId, 120);
  if (spaceId && (keepRunningDetails || status === "capped" || status === "stopped" || status === "failed")) {
    out.spaceId = spaceId;
  }
  const reason = clampRunString(raw.reason, MAX_RUN_REASON_CHARS);
  if (reason) out.reason = reason;

  if (keepRunningDetails) {
    if (raw.stopRequested === true) out.stopRequested = true;
    if (typeof raw.phase === "string" && ALLOWED_ENHANCE_PHASES.has(raw.phase)) {
      out.phase = raw.phase;
    }
    const runDir = clampRunString(raw.runDir, MAX_RUN_PATH_CHARS);
    if (runDir) out.runDir = runDir;
    if (Number.isSafeInteger(raw.runDev)) out.runDev = raw.runDev;
    if (Number.isSafeInteger(raw.runIno)) out.runIno = raw.runIno;
    const packetFileName = clampRunString(raw.packetFileName, 160);
    if (packetFileName) out.packetFileName = packetFileName;
    const sBegin = clampRunString(raw.snippetBeginTag, MAX_RUN_TAG_CHARS);
    const sEnd = clampRunString(raw.snippetEndTag, MAX_RUN_TAG_CHARS);
    const pBegin = clampRunString(raw.packetBeginTag, MAX_RUN_TAG_CHARS);
    const pEnd = clampRunString(raw.packetEndTag, MAX_RUN_TAG_CHARS);
    if (sBegin) out.snippetBeginTag = sBegin;
    if (sEnd) out.snippetEndTag = sEnd;
    if (pBegin) out.packetBeginTag = pBegin;
    if (pEnd) out.packetEndTag = pEnd;
    const baseHash = clampRunString(raw.baseHash, 64);
    if (baseHash) out.baseHash = baseHash;
    if (Number.isInteger(raw.baseLen) && raw.baseLen >= 0) out.baseLen = raw.baseLen;
    if (typeof raw.baseText === "string" && raw.baseText.length <= MAX_RUN_BASE_TEXT_CHARS) {
      out.baseText = raw.baseText;
    }
  }
  return out;
}

function snippetMatchesBase(currentText, op, prevRun) {
  if (op?.editedLocally === true) return false;
  if (typeof op?.baseText === "string") return currentText === op.baseText;
  if (typeof prevRun?.baseText === "string") return currentText === prevRun.baseText;
  if (typeof prevRun?.baseHash === "string" && Number.isInteger(prevRun?.baseLen)) {
    return currentText.length === prevRun.baseLen && fingerprintSnippetText(currentText) === prevRun.baseHash;
  }
  if (typeof op?.baseHash === "string" && Number.isInteger(op?.baseLen)) {
    return currentText.length === op.baseLen && fingerprintSnippetText(currentText) === op.baseHash;
  }
  return false;
}

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const NON_ASCII_RE = /[^\x00-\x7f]/;

/** Counts UTF-8 bytes of a JS string without `TextEncoder` or `Buffer` (works in QuickJS and Node). */
export function utf8ByteLength(text) {
  if (typeof text !== "string" || !text) return 0;
  if (!NON_ASCII_RE.test(text)) return text.length;
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

let idSerial = 0;
let chatIdSerial = 0;

/** Generates a collision-resistant snippet id (`s-<time36>-<serial>-<rand>`). */
export function createSnippetId(now = Date.now()) {
  idSerial = (idSerial + 1) % 1_000_000;
  const rand = Math.floor(Math.random() * 0xffffff).toString(36).padStart(4, "0");
  return `s-${Math.max(0, Math.floor(now)).toString(36)}-${idSerial.toString(36)}-${rand}`;
}

/** Generates a collision-resistant chat message id (`c-<time36>-<serial>-<rand>`). */
export function createChatMessageId(now = Date.now()) {
  chatIdSerial = (chatIdSerial + 1) % 1_000_000;
  const rand = Math.floor(Math.random() * 0xffffff).toString(36).padStart(4, "0");
  return `c-${Math.max(0, Math.floor(now)).toString(36)}-${chatIdSerial.toString(36)}-${rand}`;
}

/** Counts Unicode code points (matching Lua UTF-32 character counting). */
export function codePointLength(text) {
  if (typeof text !== "string" || !text) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

/** Slices `text` to at most `maxChars` Unicode code points without splitting surrogate pairs. */
export function sliceCodePoints(text, maxChars) {
  if (typeof text !== "string" || !text || maxChars <= 0) return "";
  let count = 0;
  let i = 0;
  while (i < text.length && count < maxChars) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    i += 1;
    count += 1;
  }
  return text.slice(0, i);
}

/** Clamps snippet text to `maxChars` Unicode code points and reports whether it was cut. */
export function clampSnippetText(text, maxChars = MAX_SNIPPET_CHARS) {
  const raw = typeof text === "string" ? text : "";
  const limit = Number.isFinite(maxChars) && maxChars >= 0 ? Math.floor(maxChars) : MAX_SNIPPET_CHARS;
  if (raw.length <= limit) return { text: raw, truncated: false };
  const len = codePointLength(raw);
  if (len <= limit) return { text: raw, truncated: false };
  return { text: sliceCodePoints(raw, limit), truncated: true };
}

/** Clamps a snippet box height (px) into `44..600`, falling back to `DEFAULT_SNIPPET_HEIGHT`. */
export function clampSnippetHeight(height) {
  if (typeof height !== "number" || !Number.isFinite(height)) return DEFAULT_SNIPPET_HEIGHT;
  return Math.max(MIN_SNIPPET_HEIGHT, Math.min(MAX_SNIPPET_HEIGHT, Math.round(height)));
}

/** Returns a backtick fence of at least 3 backticks, strictly longer than any run in `text`. */
export function backtickFenceFor(text) {
  let width = 3;
  if (typeof text === "string" && text.includes("`")) {
    const matches = text.match(/`+/g);
    if (matches) {
      for (const run of matches) {
        if (run.length + 1 > width) width = run.length + 1;
      }
    }
  }
  return "`".repeat(width);
}

/** Formats a file path relative to `cwd` when inside `cwd`, else keeps it as given. */
export function relativeMarkPath(filePath, cwd) {
  const path = typeof filePath === "string" ? filePath : "";
  if (!path) return "[No Name]";
  const rawCwd = typeof cwd === "string" ? cwd : "";
  const base = rawCwd === "/" ? "/" : rawCwd.replace(/\/+$/, "");
  if (!base) return path;
  if (base === "/") return path.startsWith("/") ? (path.slice(1) || "/") : path;
  if (path === base) return ".";
  if (path.startsWith(`${base}/`)) return path.slice(base.length + 1);
  return path;
}

/**
 * Formats one Neovim mark (`{ path, from, to, comment, text, truncated }`) and `cwd` into
 * snippet text:
 *   <relative-or-abs-path>:<from>-<to>   (or `<path>:<from>` when `from === to`)
 *   <comment>                             (when non-empty)
 *   <dynamic backtick fence>
 *   <marked text>
 *   <dynamic backtick fence>
 *   [truncated to 20,000 characters]      (when cut to fit `maxChars` or already `mark.truncated`)
 *
 * Always returns a string of at most `maxChars` (default 20,000) Unicode code points.
 */
export function formatMarkSnippet(mark, cwd = "", maxChars = MAX_SNIPPET_CHARS) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_SNIPPET_CHARS;
  const rel = relativeMarkPath(mark?.path, cwd);
  const from = Number.isInteger(mark?.from) && mark.from > 0 ? mark.from : 0;
  const to = Number.isInteger(mark?.to) && mark.to > 0 ? Math.max(from, mark.to) : from;
  const header = from > 0 ? (to > from ? `${rel}:${from}-${to}` : `${rel}:${from}`) : rel;
  const comment = typeof mark?.comment === "string" && mark.comment.trim() ? mark.comment : "";
  const body = typeof mark?.text === "string" ? mark.text : "";
  const preTruncated = mark?.truncated === true;

  const prefixLines = comment ? [header, comment] : [header];
  const prefix = prefixLines.join("\n");

  if (!preTruncated) {
    const fence = backtickFenceFor(body);
    const full = `${prefix}\n${fence}\n${body}\n${fence}`;
    if (codePointLength(full) <= limit) return full;
  }

  // Must fit within `limit` including fences and TRUNCATION_NOTE.
  const noteSuffix = `\n${TRUNCATION_NOTE}`;
  const noteLen = codePointLength(noteSuffix);
  const prefixLen = codePointLength(prefix);

  // Two-pass fence tightening: first estimate with a conservative fence, then tighten to the sliced body.
  let fence = backtickFenceFor(body);
  let avail = limit - prefixLen - (fence.length * 2 + 3) - noteLen;
  if (avail >= 0) {
    let slice = sliceCodePoints(body, avail);
    const tighter = backtickFenceFor(slice);
    if (tighter.length < fence.length) {
      fence = tighter;
      const nextAvail = limit - prefixLen - (fence.length * 2 + 3) - noteLen;
      const nextSlice = sliceCodePoints(body, nextAvail);
      // Only take the wider slice if it does not introduce a longer backtick run.
      if (backtickFenceFor(nextSlice).length <= fence.length) slice = nextSlice;
    }
    return `${prefix}\n${fence}\n${slice}\n${fence}${noteSuffix}`;
  }

  // Pathological case: header + comment alone do not leave room for an empty fence + note.
  const minFence = "```";
  const shellLen = minFence.length * 2 + 3 + noteLen;
  if (limit > shellLen) {
    const trimmedPrefix = sliceCodePoints(prefix, limit - shellLen);
    return `${trimmedPrefix}\n${minFence}\n\n${minFence}${noteSuffix}`;
  }
  return sliceCodePoints(`${prefix}${noteSuffix}`, limit);
}

/** Normalizes one raw snippet object while preserving `original`, `run`, and any unknown future fields. */
export function normalizeSnippet(raw) {
  if (!isObject(raw) || typeof raw.id !== "string" || !raw.id) return null;
  const { text } = clampSnippetText(typeof raw.text === "string" ? raw.text : "");
  const original = typeof raw.original === "string" ? raw.original : null;
  const run = isObject(raw.run) ? raw.run : null;
  return {
    ...raw,
    id: raw.id,
    text,
    checked: raw.checked === true,
    height: clampSnippetHeight(raw.height),
    original,
    run,
  };
}

/** Builds a fresh snippet record with defaults applied. */
export function createSnippet({
  id = createSnippetId(),
  text = "",
  checked = false,
  height = DEFAULT_SNIPPET_HEIGHT,
  original = null,
  run = null,
} = {}) {
  const clamped = clampSnippetText(text);
  return {
    id: typeof id === "string" && id ? id : createSnippetId(),
    text: clamped.text,
    checked: checked === true,
    height: clampSnippetHeight(height),
    original: typeof original === "string" ? original : null,
    run: isObject(run) ? run : null,
  };
}

/**
 * Parses `<dir>/snippets.json` text.
 * Returns `{ ok: true, doc }` or `{ ok: false, invalid: true, error }`.
 * Never coerces broken JSON or structurally invalid documents.
 */
export function parseSnippetsDoc(raw, storePath = STORE_FILE) {
  if (raw === null || raw === undefined) {
    return { ok: true, doc: { v: STORE_VERSION, spaces: {} } };
  }
  if (typeof raw !== "string") {
    return { ok: false, invalid: true, error: `${storePath} could not be read as text; kept unchanged.` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, invalid: true, error: `${storePath} is not valid JSON; kept unchanged.` };
  }
  if (!isObject(parsed)
    || (parsed.v !== undefined && parsed.v !== STORE_VERSION)
    || (parsed.spaces !== undefined && !isObject(parsed.spaces))) {
    return { ok: false, invalid: true, error: `${storePath} has an unsupported format; kept unchanged.` };
  }
  const spaces = {};
  for (const [key, entry] of Object.entries(parsed.spaces ?? {})) {
    if (!isObject(entry)) {
      return { ok: false, invalid: true, error: `${storePath} has an invalid space entry for ${key}; kept unchanged.` };
    }
    if (entry.snippets !== undefined && !Array.isArray(entry.snippets)) {
      return { ok: false, invalid: true, error: `${storePath} has an invalid snippets list for ${key}; kept unchanged.` };
    }
    if (Array.isArray(entry.snippets)) {
      const seenIds = new Set();
      for (const item of entry.snippets) {
        if (!isObject(item) || typeof item.id !== "string" || !item.id) {
          return { ok: false, invalid: true, error: `${storePath} has an invalid snippet item for ${key}; kept unchanged.` };
        }
        if (seenIds.has(item.id)) {
          return { ok: false, invalid: true, error: `${storePath} has duplicate snippet id "${item.id}" for ${key}; kept unchanged.` };
        }
        seenIds.add(item.id);
      }
    }
    if (entry.chat !== undefined && !Array.isArray(entry.chat)) {
      return { ok: false, invalid: true, error: `${storePath} has an invalid chat list for ${key}; kept unchanged.` };
    }
    if (Array.isArray(entry.chat)) {
      for (const msg of entry.chat) {
        if (!isObject(msg) || typeof msg.role !== "string" || !ALLOWED_CHAT_ROLES.has(msg.role)
          || (msg.text !== undefined && typeof msg.text !== "string")) {
          return { ok: false, invalid: true, error: `${storePath} has an invalid chat message for ${key}; kept unchanged.` };
        }
      }
    }
    spaces[key] = { ...entry };
  }
  return { ok: true, doc: { ...parsed, v: parsed.v ?? STORE_VERSION, spaces } };
}

/** Reads the normalized snippet array for `spaceKey` from a parsed `snippets.json` doc. */
export function snippetsForSpace(doc, spaceKey) {
  if (!isObject(doc) || !isObject(doc.spaces) || typeof spaceKey !== "string" || !spaceKey) return [];
  const entry = doc.spaces[spaceKey];
  if (!isObject(entry) || !Array.isArray(entry.snippets)) return [];
  return entry.snippets.map(normalizeSnippet).filter(Boolean);
}

/**
 * Serializes a `snippets.json` document. Uses pretty JSON while within `MAX_STORE_BYTES` (1 MiB)
 * and falls back to compact JSON when pretty formatting would cross the host file limit.
 */
export function serializeSnippetsDoc(doc) {
  const pretty = `${JSON.stringify(doc, null, 2)}\n`;
  if (utf8ByteLength(pretty) <= MAX_STORE_BYTES) return pretty;
  return `${JSON.stringify(doc)}\n`;
}

/**
 * Applies one atomic snippet operation to a per-space snippet array.
 * Returns `{ ok: true, snippets, changed, truncated? }` or `{ ok: false, code, error }`.
 * Designed to be re-applied cleanly onto freshly read disk state on write conflicts.
 */
export function applySnippetOp(currentList, op) {
  const current = Array.isArray(currentList) ? currentList.map(normalizeSnippet).filter(Boolean) : [];
  if (!isObject(op) || typeof op.type !== "string") {
    return { ok: false, code: "invalid", error: "Invalid snippet operation" };
  }

  switch (op.type) {
    case "prepend": {
      const incoming = Array.isArray(op.items) ? op.items.map(normalizeSnippet).filter(Boolean) : [];
      if (incoming.length === 0) return { ok: true, snippets: current, changed: false };
      const existingIds = new Set(current.map((s) => s.id));
      const unique = [];
      for (const item of incoming) {
        if (existingIds.has(item.id)) continue;
        existingIds.add(item.id);
        unique.push(item);
      }
      if (unique.length === 0) return { ok: true, snippets: current, changed: false };
      if (current.length + unique.length > MAX_SNIPPETS) {
        return {
          ok: false,
          code: "cap",
          error: `Snippet limit (${MAX_SNIPPETS}) reached (${current.length} saved, ${unique.length} to add). Delete snippets first.`,
        };
      }
      return { ok: true, snippets: [...unique, ...current], changed: true };
    }

    case "insert-below": {
      const item = normalizeSnippet(op.item);
      if (!item) return { ok: false, code: "invalid", error: "Invalid snippet item" };
      if (current.some((s) => s.id === item.id)) {
        return { ok: true, snippets: current, changed: false };
      }
      if (current.length + 1 > MAX_SNIPPETS) {
        return {
          ok: false,
          code: "cap",
          error: `Snippet limit (${MAX_SNIPPETS}) reached. Delete a snippet first.`,
        };
      }
      const next = [...current];
      const idx = typeof op.afterId === "string" && op.afterId
        ? next.findIndex((s) => s.id === op.afterId)
        : -1;
      const insertAt = idx >= 0 ? idx + 1 : 0;
      next.splice(insertAt, 0, item);
      return { ok: true, snippets: next, changed: true };
    }

    case "update-text": {
      if (typeof op.id !== "string" || !op.id) {
        return { ok: false, code: "invalid", error: "Missing snippet id" };
      }
      const { text, truncated } = clampSnippetText(typeof op.text === "string" ? op.text : "");
      const hasBase = typeof op.baseText === "string";
      const baseText = hasBase ? clampSnippetText(op.baseText).text : null;
      const idx = current.findIndex((s) => s.id === op.id);

      if (idx < 0) {
        if (!text) {
          return { ok: true, snippets: current, changed: false, truncated: false, savedText: "" };
        }
        if (typeof op.conflictId === "string" && op.conflictId && current.some((s) => s.id === op.conflictId)) {
          return { ok: true, snippets: current, changed: false, truncated, savedText: text };
        }
        if (current.length + 1 > MAX_SNIPPETS) {
          return {
            ok: false,
            code: "cap",
            conflict: true,
            error: `Edited snippet was deleted externally and the ${MAX_SNIPPETS}-snippet limit is full. Copy or delete a snippet to keep your draft.`,
          };
        }
        const restored = createSnippet({
          id: typeof op.conflictId === "string" && op.conflictId ? op.conflictId : createSnippetId(),
          text,
          checked: op.checked === true,
          height: clampSnippetHeight(op.height),
        });
        return {
          ok: true,
          snippets: [restored, ...current],
          changed: true,
          truncated,
          savedText: text,
          conflict: "recreated",
          createdId: restored.id,
          notice: "Edited snippet was removed outside Herdr; saved your draft as a new snippet.",
        };
      }

      const target = current[idx];
      if (target.text === text) {
        return { ok: true, snippets: current, changed: false, truncated, savedText: text };
      }

      if (hasBase && target.text !== baseText) {
        if (typeof op.conflictId === "string" && op.conflictId && current.some((s) => s.id === op.conflictId)) {
          return { ok: true, snippets: current, changed: false, truncated, savedText: text };
        }
        if (current.length + 1 > MAX_SNIPPETS) {
          return {
            ok: false,
            code: "cap",
            conflict: true,
            error: `Snippet changed externally and the ${MAX_SNIPPETS}-snippet limit is full. Copy or delete a snippet to keep your draft.`,
          };
        }
        const forked = createSnippet({
          id: typeof op.conflictId === "string" && op.conflictId ? op.conflictId : createSnippetId(),
          text,
          checked: target.checked,
          height: target.height,
          original: null,
          run: null,
        });
        const next = [...current];
        next.splice(idx + 1, 0, forked);
        return {
          ok: true,
          snippets: next,
          changed: true,
          truncated,
          savedText: text,
          conflict: "forked",
          createdId: forked.id,
          notice: "Snippet changed outside Herdr; kept both versions.",
        };
      }

      const next = [...current];
      next[idx] = { ...next[idx], text };
      return { ok: true, snippets: next, changed: true, truncated, savedText: text };
    }

    case "toggle-checked": {
      if (typeof op.id !== "string" || !op.id) {
        return { ok: false, code: "invalid", error: "Missing snippet id" };
      }
      const idx = current.findIndex((s) => s.id === op.id);
      if (idx < 0) return { ok: true, snippets: current, changed: false };
      const nextChecked = typeof op.checked === "boolean" ? op.checked : !current[idx].checked;
      if (current[idx].checked === nextChecked) {
        return { ok: true, snippets: current, changed: false };
      }
      const next = [...current];
      next[idx] = { ...next[idx], checked: nextChecked };
      return { ok: true, snippets: next, changed: true };
    }

    case "resize": {
      if (typeof op.id !== "string" || !op.id) {
        return { ok: false, code: "invalid", error: "Missing snippet id" };
      }
      const idx = current.findIndex((s) => s.id === op.id);
      if (idx < 0) return { ok: true, snippets: current, changed: false };
      const nextHeight = clampSnippetHeight(op.height);
      if (current[idx].height === nextHeight) {
        return { ok: true, snippets: current, changed: false };
      }
      const next = [...current];
      next[idx] = { ...next[idx], height: nextHeight };
      return { ok: true, snippets: next, changed: true };
    }

    case "delete": {
      if (typeof op.id !== "string" || !op.id) {
        return { ok: false, code: "invalid", error: "Missing snippet id" };
      }
      const next = current.filter((s) => s.id !== op.id);
      if (next.length === current.length) {
        return { ok: true, snippets: current, changed: false };
      }
      return { ok: true, snippets: next, changed: true };
    }

    case "uncheck-ids": {
      const ids = new Set(Array.isArray(op.ids) ? op.ids.filter((id) => typeof id === "string" && id) : []);
      if (ids.size === 0) return { ok: true, snippets: current, changed: false };
      let changed = false;
      const next = current.map((s) => {
        if (ids.has(s.id) && s.checked) {
          changed = true;
          return { ...s, checked: false };
        }
        return s;
      });
      return { ok: true, snippets: changed ? next : current, changed };
    }

    case "enhance-start": {
      if (typeof op.id !== "string" || !op.id || !isObject(op.run)) {
        return { ok: false, code: "invalid", error: "Missing snippet id or run metadata" };
      }
      const idx = current.findIndex((s) => s.id === op.id);
      if (idx < 0) {
        return { ok: false, code: "missing", error: "Snippet no longer exists" };
      }
      const target = current[idx];
      if (target.run?.status === "running" && target.run.id && target.run.id !== op.run.id) {
        return { ok: false, code: "busy", error: "Enhance is already running on this snippet" };
      }
      const baseSource = typeof op.run.baseText === "string" ? op.run.baseText : target.text;
      const runObj = normalizeEnhanceRunMeta(
        {
          ...op.run,
          status: "running",
          delivered: false,
          baseHash: op.run.baseHash || fingerprintSnippetText(baseSource),
          baseLen: Number.isInteger(op.run.baseLen) ? op.run.baseLen : baseSource.length,
          ...(baseSource.length <= MAX_RUN_BASE_TEXT_CHARS ? { baseText: baseSource } : { baseText: undefined }),
        },
        { keepRunningDetails: true },
      );
      if (!runObj) {
        return { ok: false, code: "invalid", error: "Invalid Enhance run metadata" };
      }
      const next = [...current];
      next[idx] = { ...target, run: runObj };
      return { ok: true, snippets: next, changed: true };
    }

    case "enhance-finish": {
      if (typeof op.runId !== "string" || !op.runId) {
        return { ok: false, code: "invalid", error: "Missing Enhance runId" };
      }
      // Idempotency guard: if this runId was already delivered (in-place or inserted), never deliver again.
      if (current.some((s) => s.run?.id === op.runId && s.run?.delivered === true)) {
        return { ok: true, snippets: current, changed: false, alreadyDelivered: true };
      }
      const enhancedRaw = typeof op.enhancedText === "string" ? op.enhancedText : "";
      const { text: enhancedText, truncated } = clampSnippetText(enhancedRaw);
      if (!enhancedText.trim()) {
        return { ok: false, code: "invalid", error: "Enhanced snippet text is empty" };
      }

      const idx = typeof op.id === "string" && op.id ? current.findIndex((s) => s.id === op.id) : -1;
      const target = idx >= 0 ? current[idx] : null;
      const targetRun = target && isObject(target.run) ? target.run : null;
      if (targetRun?.id && targetRun.id !== op.runId) {
        return { ok: false, code: "superseded", error: "Enhance run was superseded by another run" };
      }
      const prevRun = targetRun?.id === op.runId ? targetRun : null;
      if (prevRun) {
        if (prevRun.stopRequested === true || prevRun.status === "stopped") {
          return { ok: false, code: "stopped", error: "Enhance run was stopped" };
        }
        if (prevRun.status !== "running") {
          return { ok: false, code: "not-running", error: "Enhance run is no longer running" };
        }
      }

      const doneRun = normalizeEnhanceRunMeta(
        {
          id: op.runId,
          level: op.level ?? prevRun?.level ?? "small",
          role: op.role ?? prevRun?.role ?? null,
          status: "done",
          startedAt: prevRun?.startedAt ?? op.startedAt ?? null,
          finishedAt: typeof op.finishedAt === "number" ? op.finishedAt : Date.now(),
          tokens: typeof op.tokens === "number" ? op.tokens : prevRun?.tokens,
          cap: typeof op.cap === "number" ? op.cap : prevRun?.cap,
          seconds: typeof op.seconds === "number" ? op.seconds : prevRun?.seconds,
          packetPath: op.packetPath ?? prevRun?.packetPath ?? null,
          delivered: true,
        },
        { keepRunningDetails: false },
      );

      const unedited = Boolean(target) && snippetMatchesBase(target.text, op, prevRun);
      if (unedited) {
        const next = [...current];
        next[idx] = {
          ...target,
          original: target.text,
          text: enhancedText,
          showingOriginal: false,
          run: doneRun,
        };
        return {
          ok: true,
          snippets: next,
          changed: true,
          truncated,
          mode: "replaced",
          targetId: target.id,
        };
      }

      // User edited the snippet during the run (or deleted it): keep user's text untouched and
      // insert the enhanced result into a new box directly below (or at top if original was deleted).
      if (typeof op.insertedId === "string" && op.insertedId && current.some((s) => s.id === op.insertedId)) {
        return { ok: true, snippets: current, changed: false, alreadyDelivered: true };
      }
      if (current.length + 1 > MAX_SNIPPETS) {
        return {
          ok: false,
          code: "cap",
          error: `Snippet limit (${MAX_SNIPPETS}) reached; could not insert Enhance result into a new box.`,
        };
      }
      const inserted = createSnippet({
        id: typeof op.insertedId === "string" && op.insertedId ? op.insertedId : createSnippetId(),
        text: enhancedText,
        checked: false,
        height: target ? target.height : DEFAULT_SNIPPET_HEIGHT,
        original: null,
        run: doneRun,
      });
      const next = [...current];
      if (idx >= 0) {
        if (target.run?.id === op.runId) {
          next[idx] = { ...target, run: null };
        }
        next.splice(idx + 1, 0, inserted);
      } else {
        next.unshift(inserted);
      }
      return {
        ok: true,
        snippets: next,
        changed: true,
        truncated,
        mode: "inserted",
        createdId: inserted.id,
      };
    }

    case "enhance-toggle-original": {
      if (typeof op.id !== "string" || !op.id) {
        return { ok: false, code: "invalid", error: "Missing snippet id" };
      }
      const idx = current.findIndex((s) => s.id === op.id);
      if (idx < 0) return { ok: true, snippets: current, changed: false };
      const target = current[idx];
      if (typeof target.original !== "string") {
        return { ok: true, snippets: current, changed: false };
      }
      const next = [...current];
      next[idx] = {
        ...target,
        text: target.original,
        original: target.text,
        showingOriginal: target.showingOriginal !== true,
      };
      return { ok: true, snippets: next, changed: true };
    }

    case "enhance-status": {
      if (typeof op.id !== "string" || !op.id) {
        return { ok: false, code: "invalid", error: "Missing snippet id" };
      }
      const idx = current.findIndex((s) => s.id === op.id);
      if (idx < 0) {
        if (op.requireRunningMatch === true) {
          return { ok: false, code: "missing", error: "Snippet no longer exists" };
        }
        return { ok: true, snippets: current, changed: false };
      }
      const target = current[idx];

      if (op.clear === true) {
        if (!target.run || target.run.status === "running") {
          return { ok: true, snippets: current, changed: false };
        }
        const next = [...current];
        next[idx] = { ...target, run: null };
        return { ok: true, snippets: next, changed: true };
      }

      if (op.requireRunningMatch === true) {
        if (typeof op.runId !== "string" || !op.runId) {
          return { ok: false, code: "invalid", error: "Missing Enhance runId" };
        }
        const curRun = isObject(target.run) ? target.run : null;
        if (!curRun || !curRun.id) {
          return { ok: false, code: "not-running", error: "Enhance run is no longer running" };
        }
        if (curRun.id !== op.runId) {
          return { ok: false, code: "superseded", error: "Enhance run was superseded by another run" };
        }
        if (curRun.status === "stopped") {
          return { ok: false, code: "stopped", error: "Enhance run was stopped" };
        }
        if (curRun.status !== "running") {
          return { ok: false, code: "not-running", error: "Enhance run is no longer running" };
        }
        if (curRun.stopRequested === true && op.status === "running" && op.stopRequested !== true) {
          return { ok: false, code: "stopped", error: "Enhance run was stopped" };
        }
      }

      if (typeof op.runId === "string" && op.runId && target.run?.id && target.run.id !== op.runId) {
        return { ok: true, snippets: current, changed: false };
      }
      if (target.run?.delivered === true && op.status !== "done") {
        return { ok: true, snippets: current, changed: false };
      }

      const prevRun = isObject(target.run) ? target.run : {};
      const nextStatus = typeof op.status === "string" && ALLOWED_ENHANCE_STATUS.has(op.status)
        ? op.status
        : "failed";
      const keepDetails = nextStatus === "running";
      let nextPartPanes = prevRun.partPanes;
      if (op.partPanes === null) {
        nextPartPanes = null;
      } else if (isObject(op.partPanes)) {
        const basePanes = op.replacePartPanes === true ? {} : { ...(isObject(prevRun.partPanes) ? prevRun.partPanes : {}) };
        for (const [k, v] of Object.entries(op.partPanes)) {
          if (!ALLOWED_LARGE_PARTS.has(k)) continue;
          if (v === null || v === "") delete basePanes[k];
          else basePanes[k] = v;
        }
        nextPartPanes = basePanes;
      }
      const nextRun = normalizeEnhanceRunMeta(
        {
          ...prevRun,
          id: op.runId || prevRun.id || createSnippetId(),
          level: op.level ?? prevRun.level ?? "small",
          role: op.role !== undefined ? op.role : (prevRun.role ?? null),
          spaceId: op.spaceId !== undefined ? op.spaceId : prevRun.spaceId,
          status: nextStatus,
          ...(op.phase !== undefined ? { phase: op.phase } : {}),
          ...(op.stopRequested === true || prevRun.stopRequested === true ? { stopRequested: true } : {}),
          ...(typeof op.tokens === "number" ? { tokens: op.tokens } : {}),
          ...(typeof op.cap === "number" ? { cap: op.cap } : {}),
          ...(typeof op.seconds === "number" ? { seconds: op.seconds } : {}),
          ...(op.paneId !== undefined ? { paneId: op.paneId } : {}),
          ...(nextPartPanes !== undefined ? { partPanes: nextPartPanes } : {}),
          ...(op.reason !== undefined ? { reason: op.reason } : {}),
          ...(nextStatus !== "running" ? { finishedAt: typeof op.finishedAt === "number" ? op.finishedAt : Date.now() } : {}),
          delivered: prevRun.delivered === true,
        },
        { keepRunningDetails: keepDetails },
      );
      if (!nextRun || JSON.stringify(nextRun) === JSON.stringify(target.run)) {
        return { ok: true, snippets: current, changed: false };
      }
      const next = [...current];
      next[idx] = { ...target, run: nextRun };
      return { ok: true, snippets: next, changed: true };
    }

    default:
      return { ok: false, code: "invalid", error: `Unknown snippet operation: ${op.type}` };
  }
}

/**
 * Applies one snippet operation onto a parsed `snippets.json` document for `spaceKey`,
 * preserving `name`, `file`, `chat`, other fields on the space entry, and all other spaces.
 */
export function applySpaceSnippetOp(doc, { spaceKey, spaceName = null, op }) {
  if (!isObject(doc) || !isObject(doc.spaces)) {
    return { ok: false, code: "invalid", error: "Invalid snippets document" };
  }
  if (typeof spaceKey !== "string" || !spaceKey) {
    return { ok: false, code: "invalid", error: "Invalid space key" };
  }
  const existing = isObject(doc.spaces[spaceKey]) ? doc.spaces[spaceKey] : null;
  const currentList = existing && Array.isArray(existing.snippets) ? existing.snippets : [];
  const applied = applySnippetOp(currentList, op);
  if (!applied.ok) return applied;
  if (!applied.changed) {
    return {
      ok: true,
      doc,
      items: applied.snippets,
      changed: false,
      truncated: applied.truncated === true,
      ...(applied.savedText !== undefined ? { savedText: applied.savedText } : {}),
      ...(applied.alreadyDelivered ? { alreadyDelivered: true } : {}),
    };
  }

  const existingName = typeof existing?.name === "string" && existing.name.trim() ? existing.name : null;
  const fallbackName = typeof spaceName === "string" && spaceName.trim() ? spaceName.trim() : spaceKey;
  const displayName = existingName ?? fallbackName;

  const nextEntry = {
    ...(existing ?? {}),
    name: displayName,
    snippets: applied.snippets,
    chat: Array.isArray(existing?.chat) ? existing.chat : [],
  };

  const nextDoc = {
    ...doc,
    v: doc.v ?? STORE_VERSION,
    spaces: {
      ...doc.spaces,
      [spaceKey]: nextEntry,
    },
  };
  return {
    ok: true,
    doc: nextDoc,
    items: applied.snippets,
    changed: true,
    truncated: applied.truncated === true,
    ...(applied.savedText !== undefined ? { savedText: applied.savedText } : {}),
    ...(applied.conflict ? { conflict: applied.conflict } : {}),
    ...(applied.createdId ? { createdId: applied.createdId } : {}),
    ...(applied.targetId ? { targetId: applied.targetId } : {}),
    ...(applied.mode ? { mode: applied.mode } : {}),
    ...(applied.notice ? { notice: applied.notice } : {}),
  };
}

/**
 * Joins checked snippets in list order separated by one empty line (`"\n\n"`).
 * Only non-empty checked snippets contribute to the joined text and `ids` to uncheck.
 */
export function joinCheckedSnippets(snippets) {
  const list = Array.isArray(snippets) ? snippets : [];
  const ids = [];
  const parts = [];
  for (const item of list) {
    if (!item || item.checked !== true || typeof item.id !== "string" || !item.id) continue;
    const text = typeof item.text === "string" ? item.text : "";
    if (!text) continue;
    ids.push(item.id);
    parts.push(text);
  }
  return { ids, text: parts.join("\n\n") };
}

/**
 * Normalizes one persisted chat message, retaining only compact bounded metadata and
 * stripping any raw scratch-page snapshots so `snippets.json` stays compact (< 1 MiB).
 */
export function normalizeChatMessage(raw, fallbackId = null) {
  if (!isObject(raw) || typeof raw.role !== "string" || !ALLOWED_CHAT_ROLES.has(raw.role)) return null;
  const id = typeof raw.id === "string" && raw.id
    ? raw.id
    : (typeof fallbackId === "string" && fallbackId ? fallbackId : createChatMessageId());
  const text = clampSnippetText(typeof raw.text === "string" ? raw.text : "", MAX_CHAT_MESSAGE_CHARS).text;
  const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? Math.floor(raw.createdAt) : null;
  const out = { id, role: raw.role, text, createdAt };

  if (typeof raw.status === "string" && ALLOWED_CHAT_STATUS.has(raw.status)) {
    out.status = raw.status;
  }
  if (typeof raw.changeSummary === "string" && raw.changeSummary.trim()) {
    out.changeSummary = clampSnippetText(raw.changeSummary.trim(), MAX_CHAT_SUMMARY_CHARS).text;
  }
  if (raw.applied === true) out.applied = true;
  if (raw.undone === true) out.undone = true;
  if (raw.dropped === true) out.dropped = true;
  if (typeof raw.refusalReason === "string" && raw.refusalReason.trim()) {
    out.refusalReason = clampSnippetText(raw.refusalReason.trim(), MAX_CHAT_REASON_CHARS).text;
  }
  if (typeof raw.tokens === "number" && Number.isFinite(raw.tokens) && raw.tokens >= 0) {
    out.tokens = Math.floor(raw.tokens);
  }
  if (typeof raw.seconds === "number" && Number.isFinite(raw.seconds) && raw.seconds >= 0) {
    out.seconds = Math.round(raw.seconds * 100) / 100;
  }
  if (typeof raw.model === "string" && raw.model.trim()) {
    out.model = clampSnippetText(raw.model.trim(), MAX_CHAT_MODEL_CHARS).text;
  }
  if (typeof raw.snippetCount === "number" && Number.isInteger(raw.snippetCount) && raw.snippetCount > 0) {
    out.snippetCount = raw.snippetCount;
  }
  return out;
}

/** Builds a fresh persisted chat message record with defaults applied. */
export function createChatMessage(fields = {}) {
  return normalizeChatMessage({
    id: typeof fields?.id === "string" && fields.id ? fields.id : createChatMessageId(),
    createdAt: typeof fields?.createdAt === "number" && Number.isFinite(fields.createdAt) ? fields.createdAt : Date.now(),
    ...fields,
  });
}

/** Reads the normalized chat message array for `spaceKey` from a parsed `snippets.json` doc. */
export function chatForSpace(doc, spaceKey) {
  if (!isObject(doc) || !isObject(doc.spaces) || typeof spaceKey !== "string" || !spaceKey) return [];
  const entry = doc.spaces[spaceKey];
  if (!isObject(entry) || !Array.isArray(entry.chat)) return [];
  const list = entry.chat
    .map((msg, idx) => normalizeChatMessage(msg, `c-legacy-${idx}`))
    .filter(Boolean);
  return list.length > MAX_CHAT_MESSAGES ? list.slice(-MAX_CHAT_MESSAGES) : list;
}

/**
 * Applies one atomic chat operation (`chat-append`, `chat-update`, `chat-clear`) to a per-space
 * chat array. Trims oldest messages beyond `MAX_CHAT_MESSAGES` (50) and deduplicates by `id`
 * so CAS conflict retries stay idempotent.
 */
export function applyChatOp(currentChat, op) {
  const current = Array.isArray(currentChat)
    ? currentChat.map((msg, idx) => normalizeChatMessage(msg, `c-legacy-${idx}`)).filter(Boolean)
    : [];
  if (!isObject(op) || typeof op.type !== "string") {
    return { ok: false, code: "invalid", error: "Invalid chat operation" };
  }

  switch (op.type) {
    case "chat-append": {
      const rawList = Array.isArray(op.messages) ? op.messages : (op.message ? [op.message] : []);
      const incoming = rawList.map((m) => normalizeChatMessage(m)).filter(Boolean);
      if (incoming.length === 0) return { ok: true, messages: current, changed: false };
      const existingIds = new Set(current.map((m) => m.id));
      const unique = [];
      for (const msg of incoming) {
        if (existingIds.has(msg.id)) continue;
        existingIds.add(msg.id);
        unique.push(msg);
      }
      if (unique.length === 0) return { ok: true, messages: current, changed: false };
      let next = [...current, ...unique];
      if (next.length > MAX_CHAT_MESSAGES) {
        next = next.slice(-MAX_CHAT_MESSAGES);
      }
      return { ok: true, messages: next, changed: true };
    }

    case "chat-update": {
      if (typeof op.id !== "string" || !op.id) {
        return { ok: false, code: "invalid", error: "Missing chat message id" };
      }
      const idx = current.findIndex((m) => m.id === op.id);
      if (idx < 0) return { ok: true, messages: current, changed: false };
      const patch = isObject(op.patch) ? op.patch : {};
      const merged = normalizeChatMessage({
        ...current[idx],
        ...patch,
        id: current[idx].id,
        role: current[idx].role,
      });
      if (!merged || JSON.stringify(merged) === JSON.stringify(current[idx])) {
        return { ok: true, messages: current, changed: false };
      }
      const next = [...current];
      next[idx] = merged;
      return { ok: true, messages: next, changed: true };
    }

    case "chat-clear": {
      if (current.length === 0) return { ok: true, messages: [], changed: false };
      return { ok: true, messages: [], changed: true };
    }

    default:
      return { ok: false, code: "invalid", error: `Unknown chat operation: ${op.type}` };
  }
}

/**
 * Applies one chat operation onto a parsed `snippets.json` document for `spaceKey`,
 * preserving `name`, `file`, `snippets`, other space fields, and all other spaces.
 */
export function applySpaceChatOp(doc, { spaceKey, spaceName = null, op }) {
  if (!isObject(doc) || !isObject(doc.spaces)) {
    return { ok: false, code: "invalid", error: "Invalid snippets document" };
  }
  if (typeof spaceKey !== "string" || !spaceKey) {
    return { ok: false, code: "invalid", error: "Invalid space key" };
  }
  const existing = isObject(doc.spaces[spaceKey]) ? doc.spaces[spaceKey] : null;
  const currentChat = existing && Array.isArray(existing.chat) ? existing.chat : [];
  const applied = applyChatOp(currentChat, op);
  if (!applied.ok) return applied;
  if (!applied.changed) {
    return {
      ok: true,
      doc,
      messages: applied.messages,
      changed: false,
    };
  }

  const existingName = typeof existing?.name === "string" && existing.name.trim() ? existing.name : null;
  const fallbackName = typeof spaceName === "string" && spaceName.trim() ? spaceName.trim() : spaceKey;
  const displayName = existingName ?? fallbackName;

  const nextEntry = {
    ...(existing ?? {}),
    name: displayName,
    snippets: Array.isArray(existing?.snippets) ? existing.snippets : [],
    chat: applied.messages,
  };

  const nextDoc = {
    ...doc,
    v: doc.v ?? STORE_VERSION,
    spaces: {
      ...doc.spaces,
      [spaceKey]: nextEntry,
    },
  };
  return {
    ok: true,
    doc: nextDoc,
    messages: applied.messages,
    changed: true,
  };
}

/**
 * Ensures a `snippets.json` doc stays within `maxBytes` (1 MiB) after a chat update by trimming
 * oldest chat messages in `spaceKey` only (never altering snippets or other spaces).
 * If `requireNonEmpty` is true (e.g. after `chat-append`), refuses cleanly rather than writing
 * an empty chat when snippets alone leave no room.
 */
export function fitSpaceChatToStoreLimit(
  doc,
  spaceKey,
  { maxBytes = MAX_STORE_BYTES, requireNonEmpty = false } = {},
) {
  let candidateDoc = doc;
  let text = serializeSnippetsDoc(candidateDoc);
  let bytes = utf8ByteLength(text);
  if (bytes <= maxBytes) {
    return { ok: true, doc: candidateDoc, text, bytes, trimmed: 0 };
  }

  const entry = isObject(candidateDoc?.spaces?.[spaceKey]) ? candidateDoc.spaces[spaceKey] : null;
  const origChat = entry && Array.isArray(entry.chat) ? entry.chat : [];
  let chat = [...origChat];
  let trimmed = 0;

  while (bytes > maxBytes && chat.length > 0) {
    chat = chat.slice(1);
    trimmed += 1;
    if (requireNonEmpty && chat.length === 0) break;
    candidateDoc = {
      ...candidateDoc,
      spaces: {
        ...candidateDoc.spaces,
        [spaceKey]: {
          ...entry,
          chat,
        },
      },
    };
    text = serializeSnippetsDoc(candidateDoc);
    bytes = utf8ByteLength(text);
  }

  if (bytes > maxBytes || (requireNonEmpty && chat.length === 0)) {
    return {
      ok: false,
      code: "size",
      bytes,
      error: `${STORE_FILE} would exceed the 1 MiB file limit (${bytes} bytes). Shorten or remove snippets to save chat history.`,
    };
  }
  return { ok: true, doc: candidateDoc, text, bytes, trimmed };
}
