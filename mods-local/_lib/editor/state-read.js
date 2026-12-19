// state-read.js: the state file that the Neovim plugin writes for one space. Pure (no
// import of "herdr"): the caller gives readTextFile(), so Node tests load this file.
//
// A missing file, bad JSON or another version gives null: "no editor state". A bad entry in a good
// file is left out, so a view can read each field of the result without a check.

export const STATE_VERSION = 1;
export const LIMITS = Object.freeze({ buffers: 200, marks: 50, comment: 8000, text: 200 });

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const string = (value) => (typeof value === "string" ? value : "");
const textOrNull = (value) => (typeof value === "string" && value ? value : null);
const count = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

function bufferOf(value) {
  if (!isObject(value) || !Number.isInteger(value.id)) return null;
  const path = string(value.path);
  return {
    id: value.id, path, name: string(value.name) || path.split("/").at(-1) || "[No Name]",
    modified: value.modified === true, current: value.current === true, filetype: string(value.filetype),
  };
}

function markOf(value) {
  if (!isObject(value) || typeof value.id !== "string" || !value.id) return null;
  const from = count(value.from);
  return {
    id: value.id, path: string(value.path), from, to: Math.max(from, count(value.to)),
    comment: [...string(value.comment)].slice(0, LIMITS.comment).join(""),
    text: [...string(value.text)].slice(0, LIMITS.text).join(""),
  };
}

function scratchOf(value) {
  if (!isObject(value)) return null;
  const id = Number.isInteger(value.id) && value.id >= 1 ? value.id : null;
  const saved_at = Number.isFinite(value.saved_at) && value.saved_at > 0 ? Math.floor(value.saved_at) : null;
  const hide = count(value.hide);
  const conflict = value.conflict === true;
  return id === null && saved_at === null && hide === 0 && !conflict
    ? null
    : { id, saved_at, hide, conflict };
}

/** The editor state in the text of a state file, or null. */
export function stateOf(text) {
  let raw;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!isObject(raw) || raw.v !== STATE_VERSION) return null;
  const { cursor, diagnostics, pickr } = raw;
  return {
    v: STATE_VERSION, key: string(raw.key), pid: count(raw.pid), seq: count(raw.seq), cwd: string(raw.cwd), mode: string(raw.mode),
    tick: count(raw.tick),
    buffers: list(raw.buffers).map(bufferOf).filter(Boolean).slice(0, LIMITS.buffers),
    cursor: { line: count(cursor?.line), col: count(cursor?.col), lines: count(cursor?.lines) },
    diagnostics: {
      error: count(diagnostics?.error), warn: count(diagnostics?.warn), info: count(diagnostics?.info), hint: count(diagnostics?.hint),
    },
    branch: textOrNull(raw.branch), lsp: list(raw.lsp).filter(textOrNull), breadcrumbs: list(raw.breadcrumbs).filter(textOrNull),
    cmdline: textOrNull(raw.cmdline), message: textOrNull(raw.message),
    pickr: { on: pickr?.on === true, marks: list(pickr?.marks).map(markOf).filter(Boolean).slice(0, LIMITS.marks) },
    scratch: scratchOf(raw.scratch),
  };
}

/** Reads the state file at `path`, or gives null. `readTextFile` is the one of "herdr". */
export async function readState(readTextFile, path) {
  try {
    return stateOf(await readTextFile(path));
  } catch {
    return null;
  }
}
