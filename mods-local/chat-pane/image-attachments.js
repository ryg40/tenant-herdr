// Pure rules of image input in the chat view (ticket 486): the limits, the kept copies under the
// app home, the cleanup plan, the picker result, the sent text and the `[image: <path>]` lines of
// a sent message. No import from "gpui-kit", "gpui-base", or "herdr", so Node tests run it directly.
// image-files.js runs the programs; main.js, folded-view.js and thread-view.js use these rules.
import { deliveryPlan } from "../_lib/deliver.js";

/** The kept copies: `<appHome>/data/chat-pane/images/` (folder 0700, files 0600). */
export const IMAGE_DIR_REL = "data/chat-pane/images";
/** The map of a copy on another machine (the path `hc put` printed) to its local copy. */
export const REMOTE_MAP_NAME = "remote-paths.json";
/** The record of the messages that this mod delivered: per terminal, a key of the whole text and its image paths. */
export const SENT_RECORD_NAME = "sent-record.json";
export const MAX_IMAGES = 3;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_THREAD_CARD_HEIGHT = 320;
/** The footer (name) of a thread card and its border, inside MAX_THREAD_CARD_HEIGHT. */
export const THREAD_CARD_FOOTER = 24;
export const THREAD_CARD_BORDER = 2;
/** A card stays this wide (at most the column) so that its footer stays readable. */
export const MIN_THREAD_CARD_WIDTH = 120;
/** The most messages in the sent record; with the age limit KEEP_MS, whichever ends first. */
export const MAX_SENT_MESSAGES = 2000;
/** The most UTF-8 bytes of one command argument (Linux takes at most 128 KiB in one). */
export const MAX_ARG_BYTES = 96 * 1024;
/** The most UTF-8 bytes of the record file and of the map file (the reader takes at most 1 MiB). */
export const MAX_DATA_BYTES = 768 * 1024;

export const TOO_MANY_LINE = "Up to 3 images per message.";
export const WRONG_TYPE_LINE = "Only PNG, JPEG, WebP or GIF images.";
export const TOO_BIG_LINE = "An image can be at most 5 MB.";
export const READ_FAILED_LINE = "Cannot read the image.";
export const SEND_OFF_LINE = "Send is off. Message not sent.";
export const PUT_FAILED_LINE = "Cannot copy the image to the agent's machine. Message not sent.";
export const FOLDER_LINE = "Cannot use the image folder safely. No image added.";
export const PICK_FAILED_LINE = "The file picker failed. No image added.";
export const DECODER_LINE = "Install Pillow for python3 (python3-pil or python3-pillow) or ImageMagick 7 (magick) to add images.";
/** macOS: the steps run on python3, which comes with the Command Line Tools. */
export const MAC_TOOLS_LINE = "Install the Command Line Tools (xcode-select --install) to add images.";
export const HIDDEN_IMAGES_LINE = "This chat cannot show the images of the draft. Message not sent.";
export const WINDOWS_LINE = "Images cannot go to a terminal on Windows. Message not sent.";
export const UNKNOWN_SYSTEM_LINE = "Images go only to a terminal whose machine shows a Linux or macOS folder. Message not sent.";
export const CHANGED_LINE = "An image of the message changed or is gone. Message not sent.";
export const IMAGE_SESSION_UNVERIFIED_LINE = "Cannot verify the image's chat now. Retry when the terminal is available.";
export const PI_IMAGE_RECORD_LINE = "Pi images need a live desktop-chat record. Load pi-session.js in this terminal.";
export const SESSION_CHANGED_IMAGE_LINE = "Cannot confirm the same chat. Add the removed images again.";
export const REMOTE_DRAFT_IMAGE_LINE = "Images in a new chat work only on this computer. Send the first message, then add the image.";

/** The four types, by the first bytes of the file. */
const TYPES = Object.freeze({
  png: { ext: "png", magic: (h) => h.startsWith("89504e470d0a1a0a") },
  jpeg: { ext: "jpg", magic: (h) => h.startsWith("ffd8ff") },
  gif: { ext: "gif", magic: (h) => h.startsWith("474946383761") || h.startsWith("474946383961") },
  webp: { ext: "webp", magic: (h) => h.startsWith("52494646") && h.slice(16, 24) === "57454250" },
});

// The names that image input makes, and only those: a kept copy `img-<ms>-<6>[-<label>].<ext>`,
// and a part file `img-<ms>-<6>.part` (mktemp) while it is written. The cleanup and the remove
// touch no other name. OWN_FIND_REGEX is the same rule for `find -regextype posix-extended`.
const OWN_IMAGE_RE = /^img-[0-9]{1,16}-[0-9A-Za-z]{6}(?:-[A-Za-z0-9._-]{1,40})?\.(?:png|jpg|webp|gif)$/;
const OWN_PART_RE = /^img-[0-9]{1,16}-[0-9A-Za-z]{6}\.part$/;
export const OWN_FIND_REGEX = ".*/img-[0-9]{1,16}-[0-9A-Za-z]{6}((-[A-Za-z0-9._-]{1,40})?\\.(png|jpg|webp|gif)|\\.part)";

/** The image type of a file from the hex of its first 12 bytes, or null. */
export function imageTypeFromMagic(hex) {
  const h = String(hex ?? "").toLowerCase().replace(/[^0-9a-f]/g, "");
  for (const [type, spec] of Object.entries(TYPES)) {
    if (spec.magic(h)) return type;
  }
  return null;
}

export function extOfType(type) {
  return TYPES[type]?.ext ?? null;
}

/**
 * The check of one image before it goes into the tray, and again before a send:
 * at most MAX_IMAGES in the tray with it, one of the four types, at most MAX_IMAGE_BYTES.
 * `count`: the images in the tray before this one.
 */
export function checkImage({ bytes, type, count = 0 }) {
  if (!Number.isSafeInteger(count) || count >= MAX_IMAGES) return { ok: false, refusal: TOO_MANY_LINE };
  if (!TYPES[type]) return { ok: false, refusal: WRONG_TYPE_LINE };
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return { ok: false, refusal: READ_FAILED_LINE };
  if (bytes > MAX_IMAGE_BYTES) return { ok: false, refusal: TOO_BIG_LINE };
  return { ok: true, type };
}

function trimSlashes(p) {
  return typeof p === "string" && p.length > 1 ? p.replace(/\/+$/, "") : p;
}

/** The absolute folder of the kept copies, or null when the app home is no absolute POSIX path. */
export function imagesDir(appHomeDir) {
  if (typeof appHomeDir !== "string" || !appHomeDir.startsWith("/") || /[\0\r\n\]]/.test(appHomeDir)) return null;
  if (appHomeDir.split("/").includes("..")) return null;
  const root = trimSlashes(appHomeDir);
  if (!root || root === "/") return null;
  return `${root}/${IMAGE_DIR_REL}`;
}

/** A kept copy's own name (`img-<ms>-<6>[-<label>].<ext>`). */
export function isOwnImageName(name) {
  return typeof name === "string" && OWN_IMAGE_RE.test(name);
}

/** A name that image input made: a kept copy or a part file. */
export function isOwnFileName(name) {
  return typeof name === "string" && (OWN_IMAGE_RE.test(name) || OWN_PART_RE.test(name));
}

/** The name of a kept copy, when `path` is one directly in `dir`; else null. */
export function keptNameOf(path, dir) {
  if (typeof path !== "string" || typeof dir !== "string" || !dir) return null;
  const prefix = `${dir}/`;
  if (!path.startsWith(prefix)) return null;
  const name = path.slice(prefix.length);
  return isOwnImageName(name) ? name : null;
}

/**
 * A new name for a kept copy: the time and a random part, so no two copies meet, and the name of
 * a picked file without its type (`label`), in letters a shell and a line take.
 */
export function newImageStem(nowMs = Date.now(), random = Math.random, label = "") {
  const rand = Math.floor(random() * 0x1000000).toString(16).padStart(6, "0");
  const base = String(label ?? "").replace(/\.[A-Za-z0-9]{1,5}$/, "").replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^[._-]+/, "").slice(0, 40);
  return `img-${Math.max(0, Math.floor(nowMs))}-${rand}${base ? `-${base}` : ""}`;
}

const STEM_RE = /^img-\d+-[0-9A-Za-z]{6}(?:-(.+))?(\.[A-Za-z0-9]+)$/;

/** What a card shows for a kept copy (or its copy on another machine): the picked file's name, or "Pasted image". */
export function imageDisplayName(nameOrPath) {
  const base = basenameOf(nameOrPath);
  const m = STEM_RE.exec(base);
  if (!m) return base;
  return m[1] ? `${m[1]}${m[2]}` : "Pasted image";
}

/**
 * The lines of `find <dir> -mindepth 1 -maxdepth 1 -type f -regex OWN_FIND_REGEX -printf '%T@\t%f\n'`:
 * one { name, mtimeMs } per own file. find prints only own names, and an own name holds no line
 * break, so each line is one whole name. A line that does not parse is left out.
 */
export function parseListing(stdout) {
  const out = [];
  for (const line of String(stdout ?? "").split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const secs = Number(line.slice(0, tab));
    const name = line.slice(tab + 1);
    if (!Number.isFinite(secs) || !isOwnFileName(name)) continue;
    out.push({ name, mtimeMs: Math.round(secs * 1000) });
  }
  return out;
}

/** What the cleanup at the start of the chat view deletes: each own file older than KEEP_MS. */
export function cleanupNames(entries, nowMs = Date.now()) {
  const names = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !isOwnFileName(entry.name)) continue;
    if (!Number.isFinite(entry.mtimeMs)) continue;
    if (nowMs - entry.mtimeMs <= KEEP_MS) continue;
    names.push(entry.name);
  }
  return names;
}

/**
 * The output of the picker script: `stderr` ends with `picker <tool> <exit status>` (or `missing`),
 * and `stdout` is the picker's own output. zenity and osascript (macOS) join the picked paths
 * with `//`, which no absolute path from the picker holds; kdialog picks one file. Each path stays one record, also
 * with a line break in it. Returns { paths }, { cancel }, { missing } or { failed }.
 * A name that is not valid UTF-8 reaches the mod with U+FFFD in place of its bytes
 * (src/mods.rs, exec output): such a result could name another file, so it fails.
 */
export function parsePickerOutput({ stdout = "", stderr = "" } = {}) {
  const status = String(stderr ?? "").trimEnd().split("\n").pop() ?? "";
  if (status === "missing") return { missing: true };
  const m = /^picker (zenity|kdialog|osascript) (\d+)$/.exec(status);
  if (!m) return { failed: true };
  const rc = Number(m[2]);
  if (rc === 1) return { cancel: true };
  if (rc !== 0) return { failed: true };
  const raw = String(stdout ?? "");
  if (raw.includes("�")) return { failed: true };
  if (raw === "" || raw === "\n") return { cancel: true };
  if (!raw.endsWith("\n")) return { failed: true };
  const body = raw.slice(0, -1);
  const paths = m[1] === "kdialog" ? [body] : body.split("//");
  const whole = (p) => p.length > 1 && p.startsWith("/") && !p.endsWith("/") && !p.includes("\0");
  if (!paths.every(whole)) return { failed: true };
  return { paths };
}

/** A path that can stand in one `[image: <path>]` line. */
export function isLinePath(path) {
  return typeof path === "string" && path.startsWith("/") && !/[\0\r\n\]]/.test(path);
}

/** A Windows path: a drive letter or a UNC share. */
export function isWindowsPath(path) {
  return typeof path === "string" && (/^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\"));
}

/**
 * A terminal on a Windows machine: its folder, as the core on its machine reports it
 * (`terminals()` cwd and foreground cwd, _lib/chat-target.js terminalSessionMeta), is a Windows path.
 */
export function terminalOnWindows(target) {
  return isWindowsPath(target?.cwd) || isWindowsPath(target?.fgCwd);
}

function isPosixAbsolute(path) {
  return typeof path === "string" && path.startsWith("/") && !path.startsWith("//");
}

/**
 * Positive evidence that the terminal's machine is not Windows, before any copy goes there:
 * the foreground folder, which the core reads from the OS (herdr-core foreground.rs `about`:
 * /proc or proc_pidinfo, a `C:\...` path on Windows), is a POSIX absolute path; without a
 * foreground folder, the terminal's folder is one. No Windows-form folder in either.
 * The machine record has no OS field (herdr-core machines.rs `Machine`).
 */
export function terminalOnPosix(target) {
  if (terminalOnWindows(target)) return false;
  const fg = target?.fgCwd;
  if (typeof fg === "string" && fg) return isPosixAbsolute(fg);
  return isPosixAbsolute(target?.cwd);
}

/**
 * The sent text: the message text as it is, an empty line, then one line per image,
 * `[image: <path>]`. Without text, only the image lines. Null when a path cannot stand in such a line.
 */
export function composeImageMessage(text, paths) {
  const body = String(text ?? "");
  const list = Array.isArray(paths) ? paths : [];
  if (list.length === 0) return body;
  if (!list.every(isLinePath)) return null;
  const lines = list.map((p) => `[image: ${p}]`).join("\n");
  return body.trim() ? `${body}\n\n${lines}` : lines;
}

/**
 * The reply of `hc put --json`: { path } on the terminal's machine, { windows } when that path is
 * a Windows path, or {} when the copy failed.
 */
export function readPutReply(res) {
  if (!res || res.code !== 0) return {};
  let parsed = null;
  try { parsed = JSON.parse(String(res.stdout ?? "").trim()); } catch { return {}; }
  const path = parsed && typeof parsed === "object" ? parsed.path : null;
  if (isLinePath(path)) return { path };
  if (isWindowsPath(path)) return { windows: true };
  return {};
}

/**
 * Whether Send may go now: not while an image is checked (`imageBusy`) or a message with images
 * is on its way (`imageSending`), and not with images that the view does not show (another
 * theme, agent or draft): that refuses with one line. The button and the keys use this gate.
 */
export function imageSendGate({ imageBusy = false, imageSending = false, images = [], trayShown = false } = {}) {
  if (imageBusy || imageSending) return { ok: false, refusal: null };
  if (Array.isArray(images) && images.length > 0 && !trayShown) return { ok: false, refusal: HIDDEN_IMAGES_LINE };
  return { ok: true };
}

/**
 * The checks of a message with images before anything goes: the send rules of the chat
 * (`canSend`, a blocked or read-only agent gives false), then the limits for each image again.
 */
function canSendNow(canSend) {
  return typeof canSend === "function" ? Boolean(canSend()) : Boolean(canSend);
}

export function planImageMessage({ text, images, canSend }) {
  if (!canSendNow(canSend)) return { ok: false, refusal: SEND_OFF_LINE };
  const list = Array.isArray(images) ? images : [];
  if (list.length > MAX_IMAGES) return { ok: false, refusal: TOO_MANY_LINE };
  for (let i = 0; i < list.length; i += 1) {
    const check = checkImage({ bytes: list[i]?.bytes, type: list[i]?.type, count: i });
    if (!check.ok) return { ok: false, refusal: check.refusal };
    if (!isLinePath(list[i]?.path)) return { ok: false, refusal: READ_FAILED_LINE };
  }
  if (!String(text ?? "").trim() && list.length === 0) return { ok: false, refusal: null };
  return { ok: true };
}

// The machine of a remote target, checked again right before a copy: the live target
// (`destination()`, else the target of the start) is the same terminal and still shows a
// POSIX folder. Returns null when the copy may go, else the refusal line.
function destinationRefusal(target, destination) {
  let live = target;
  if (typeof destination === "function") {
    try { live = destination(); } catch { live = null; }
  }
  if (!live || live.address !== target.address) return SEND_OFF_LINE;
  if (terminalOnWindows(live)) return WINDOWS_LINE;
  return terminalOnPosix(live) ? null : UNKNOWN_SYSTEM_LINE;
}

/**
 * Sends a message with images, or refuses it with one line and sends nothing.
 * - verify(images): each kept copy is still there, with the bytes that were checked when it
 *   went into the tray (the content hash of the keep). Asked for all images first, and again for
 *   each image right before its copy: a change refuses the whole message and stops the next copy.
 *   A local terminal reads the kept copy by its path after the send; the view checks the hashes
 *   once more right before the delivery (main.js dispatchSend `beforeDeliver`).
 * - target.machine (an address with `/`): the terminal's machine must show a POSIX folder
 *   (terminalOnPosix) before any copy: a Windows folder or no evidence is refused at once.
 *   `put(address, localPath)` copies each image to the terminal's machine (`hc put --json`), and
 *   the line names the path that it printed. `onRemote([{ remotePath, localPath }])` records them.
 * - canSend() and the destination (`destination()`: the live target) are asked before, after the
 *   verification, before each copy, and after the copies. A block stops the next copy.
 * - onSending({ message, paths }) runs right before send (the sent record), send(message) one
 *   time, only when every check passed.
 * Returns { sent: false, refusal } or { sent: true, message, value } (value: what send returned).
 */
export async function sendImageMessage({
  text, images, target, canSend, verify = null, put = null, onRemote = null, destination = null, onSending = null, send,
}) {
  const plan = planImageMessage({ text, images, canSend });
  if (!plan.ok) return { sent: false, refusal: plan.refusal };
  const list = Array.isArray(images) ? images : [];
  const remoteTarget = Boolean(target?.machine) && list.length > 0;
  if (remoteTarget) {
    if (terminalOnWindows(target)) return { sent: false, refusal: WINDOWS_LINE };
    if (!terminalOnPosix(target)) return { sent: false, refusal: UNKNOWN_SYSTEM_LINE };
  }
  if (typeof verify === "function" && list.length > 0) {
    let ok = false;
    try { ok = Boolean(await verify(list)); } catch { ok = false; }
    if (!ok) return { sent: false, refusal: CHANGED_LINE };
  }
  let paths = list.map((img) => img.path);
  if (remoteTarget) {
    if (typeof put !== "function" || typeof target.address !== "string" || !target.address) {
      return { sent: false, refusal: PUT_FAILED_LINE };
    }
    const remote = [];
    for (const img of list) {
      // The bytes of this copy again, right before `hc put` reads it (an earlier copy took time).
      if (typeof verify === "function") {
        let same = false;
        try { same = Boolean(await verify([img])); } catch { same = false; }
        if (!same) return { sent: false, refusal: CHANGED_LINE };
      }
      if (!canSendNow(canSend)) return { sent: false, refusal: SEND_OFF_LINE };
      const refusal = destinationRefusal(target, destination);
      if (refusal) return { sent: false, refusal };
      let res = null;
      try { res = await put(target.address, img.path); } catch { res = null; }
      const reply = readPutReply(res);
      if (reply.windows) return { sent: false, refusal: WINDOWS_LINE };
      if (!reply.path) return { sent: false, refusal: PUT_FAILED_LINE };
      remote.push({ remotePath: reply.path, localPath: img.path });
    }
    paths = remote.map((r) => r.remotePath);
    if (!canSendNow(canSend)) return { sent: false, refusal: SEND_OFF_LINE };
    const refusal = destinationRefusal(target, destination);
    if (refusal) return { sent: false, refusal };
    onRemote?.(remote);
  } else if (!canSendNow(canSend)) {
    return { sent: false, refusal: SEND_OFF_LINE };
  }
  const message = composeImageMessage(text, paths);
  if (message === null || !message.trim()) return { sent: false, refusal: READ_FAILED_LINE };
  try { onSending?.({ message, paths }); } catch { /* the record is no condition of the send */ }
  return { sent: true, message, value: send(message) };
}

/**
 * The send of a delivery with one more check right before it: a local message with images
 * checks the hashes of its kept copies after the session check (main.js dispatchSend), because
 * the terminal reads each copy by its path after the send. The check takes time, so after it
 * the live target (`current()`, as deliverChecked asks it) and its delivery plan are asked
 * again, with no wait between them and `send(address, text, plan)`. A changed copy gives
 * CHANGED_LINE; a target that no longer takes the message (blocked, a transcript read error,
 * another terminal, no `current`) gives SEND_OFF_LINE; both send nothing. Without `check`,
 * `send` as it is.
 */
export function sendAfterCheck(send, check, current = null) {
  if (typeof check !== "function") return send;
  const refused = (error) => ({ ok: false, skipped: false, unconfirmed: false, error });
  return async (address, text) => {
    let unchanged = false;
    try { unchanged = Boolean(await check()); } catch { unchanged = false; }
    if (!unchanged) return refused(CHANGED_LINE);
    let now = null;
    try { now = typeof current === "function" ? current() : null; } catch { now = null; }
    const plan = now?.kind === "ready" && now.address === address ? deliveryPlan(now) : null;
    if (!plan) return refused(SEND_OFF_LINE);
    return send(address, text, plan);
  };
}

export function basenameOf(filePath) {
  if (typeof filePath !== "string" || !filePath) return "image";
  const cleaned = trimSlashes(filePath);
  const idx = cleaned.lastIndexOf("/");
  return (idx >= 0 ? cleaned.slice(idx + 1) : cleaned) || "image";
}

/** A path whose file name is one that image input makes (its copy here or on another machine). */
export function hasOwnImageName(path) {
  return isLinePath(path) && isOwnImageName(basenameOf(path));
}

// --- The sent record (ticket 486): the messages that this view delivered ---
//
// One entry per delivered message: the terminal address, a key of the whole sent text (no
// message text), its image paths (the local copies or the paths `hc put` printed) and the time.
// A user entry of a transcript is a message of this view only when the key of its whole text is
// an entry of the same terminal: only then are its `[image: ...]` lines images, and only then
// does a Claude Code paste envelope around it show as the text inside. Any other message stays
// as recorded. Kept for KEEP_MS or MAX_SENT_MESSAGES messages, whichever ends first; a message
// that leaves the record early shows as recorded (its image lines as text).

/** The match form of a sent text: plain line ends, no space at either end. */
export function normalizeSentText(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

/** A short key of a sent text (two 32-bit hashes), so that the record holds no message text. */
export function sentTextKey(text) {
  const s = normalizeSentText(text);
  let a = 0x811c9dc5;
  let b = 0x9e3779b9 ^ s.length;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s.charCodeAt(i);
    a = Math.imul(a ^ ch, 0x01000193);
    b = Math.imul(b ^ ch, 0x5bd1e995);
    b ^= b >>> 15;
  }
  const hex = (n) => (n >>> 0).toString(16).padStart(8, "0");
  return `${hex(a)}${hex(b)}:${s.length}`;
}

const SENT_KEY_RE = /^[0-9a-f]{16}:\d{1,9}$/;

function isTerminalAddress(address) {
  return typeof address === "string" && address.length > 0 && address.length <= 256 && !/[\0-\x1f\x7f]/.test(address);
}

function messageId(terminal, key) {
  return `${terminal}\n${key}`;
}

/**
 * The record: `messages` (delivered, in the record file), `pending` (on their way, in memory
 * only: the queued row matches them; a failed delivery drops them), and a version per terminal
 * that changes with each change of its messages (a view of another terminal keeps its rows).
 */
export function createSentRecord() {
  return {
    messages: new Map(), // id -> { terminal, key, paths, at }
    pending: new Map(), // id -> { terminal, key, paths, count }
    versions: new Map(), // terminal -> number
    version: 0, // changes with each change of any terminal
  };
}

function touch(rec, terminal) {
  rec.versions.set(terminal, (rec.versions.get(terminal) ?? 0) + 1);
  rec.version += 1;
}

/** The version of the messages of one terminal. */
export function sentRecordVersion(rec, terminal) {
  return rec?.versions?.get?.(terminal) ?? 0;
}

/**
 * The message of `terminal` whose whole text is `text` ({ paths, ... }), delivered or on its way;
 * else null. An image message and a text-only message of the same whole text share one key:
 * the one with image paths wins.
 */
export function findSentMessage(rec, terminal, text) {
  if (!rec || !isTerminalAddress(terminal)) return null;
  const s = normalizeSentText(text);
  if (!s) return null;
  const id = messageId(terminal, sentTextKey(s));
  const done = rec.messages.get(id) ?? null;
  const going = rec.pending.get(id) ?? null;
  if (done?.paths?.length > 0 || !going?.paths?.length) return done ?? going;
  return going;
}

// A later entry of the same key (the same whole text in the same terminal) never takes the image
// paths of an earlier one away: a text-only message keeps the entry with the paths.
function keptPaths(have, paths) {
  return (paths.length === 0 && have?.paths?.length > 0 ? have.paths : paths).slice();
}

/** What the thread of one terminal reads: `messageOf(text)` and the `version` of its messages. */
export function sentRecordView(rec, terminal) {
  return {
    terminal: isTerminalAddress(terminal) ? terminal : null,
    version: sentRecordVersion(rec, terminal),
    messageOf: (text) => findSentMessage(rec, terminal, text),
  };
}

/**
 * Whether `localPath` is named by any delivered or in-flight message of the sent record `rec`
 * (directly, or through `remote`: remote path -> local path).
 */
export function isSentImagePath(rec, localPath, remote = null) {
  if (!rec || typeof localPath !== "string" || !localPath) return false;
  const uses = (entry) => Array.isArray(entry?.paths)
    && entry.paths.some((p) => p === localPath || remote?.get?.(p) === localPath);
  for (const m of rec.messages?.values?.() ?? []) if (uses(m)) return true;
  for (const p of rec.pending?.values?.() ?? []) if (uses(p)) return true;
  return false;
}

/**
 * The paths of `paths` that Remove may delete: none that a delivered or in-flight sent record
 * names (directly or through `remote`).
 */
export function removableImagePaths(paths, { sent = null, remote = null } = {}) {
  const list = Array.isArray(paths) ? paths : [];
  return list.filter((p) => typeof p === "string" && p && !isSentImagePath(sent, p, remote));
}

function oldestFirst(rec) {
  return [...rec.messages].sort((x, y) => x[1].at - y[1].at);
}

function capMessages(rec) {
  if (rec.messages.size <= MAX_SENT_MESSAGES) return false;
  const sorted = oldestFirst(rec);
  for (const [id, m] of sorted.slice(0, sorted.length - MAX_SENT_MESSAGES)) {
    rec.messages.delete(id);
    touch(rec, m.terminal);
  }
  return true;
}

/**
 * A message on its way to `terminal` (text-only messages too): it matches at once, in memory
 * only, until endSentMessage. Returns its token, or null (no terminal address or no text).
 */
export function beginSentMessage(rec, { terminal, text, paths = [] } = {}) {
  if (!rec || !isTerminalAddress(terminal)) return null;
  const s = normalizeSentText(text);
  if (!s) return null;
  const list = (Array.isArray(paths) ? paths : []).filter(isLinePath).slice(0, MAX_IMAGES);
  const key = sentTextKey(s);
  const id = messageId(terminal, key);
  const have = rec.pending.get(id);
  if (have) have.count += 1;
  else rec.pending.set(id, { terminal, key, paths: list, count: 1 });
  touch(rec, terminal);
  return id;
}

/**
 * The end of a send: a delivered message becomes an entry (at `atMs`); a failed one is dropped.
 * Returns true when the delivered messages changed (the record file is written again).
 */
export function endSentMessage(rec, token, delivered, atMs = Date.now()) {
  const p = rec?.pending?.get?.(token);
  if (!p) return false;
  p.count -= 1;
  if (p.count <= 0) rec.pending.delete(token);
  touch(rec, p.terminal);
  if (!delivered) return false;
  const have = rec.messages.get(token);
  rec.messages.delete(token);
  rec.messages.set(token, { terminal: p.terminal, key: p.key, paths: keptPaths(have, p.paths), at: atMs });
  capMessages(rec);
  return true;
}

/** Drops messages older than KEEP_MS and over MAX_SENT_MESSAGES. Returns true when it dropped one. */
export function pruneSentRecord(rec, nowMs = Date.now()) {
  let dropped = false;
  for (const [id, m] of [...rec.messages]) {
    if (!Number.isFinite(m.at) || nowMs - m.at > KEEP_MS) {
      rec.messages.delete(id);
      touch(rec, m.terminal);
      dropped = true;
    }
  }
  if (capMessages(rec)) dropped = true;
  return dropped;
}

/**
 * Merges the record file's JSON ({ v: 2, messages: [[terminal, key, ms, [paths]], ...] }) into
 * `rec`: a newer time wins. Entries older than KEEP_MS, or older than all entries of a full
 * record, stay out. Returns true when it changed `rec`.
 */
export function mergeSentRecordText(rec, text, nowMs = Date.now()) {
  let parsed = null;
  try { parsed = JSON.parse(String(text ?? "")); } catch { return false; }
  if (!parsed || typeof parsed !== "object" || parsed.v !== 2 || !Array.isArray(parsed.messages)) return false;
  let floor = -Infinity;
  if (rec.messages.size >= MAX_SENT_MESSAGES) {
    for (const m of rec.messages.values()) floor = floor === -Infinity ? m.at : Math.min(floor, m.at);
  }
  let changed = false;
  for (const row of parsed.messages) {
    if (!Array.isArray(row) || row.length !== 4) continue;
    const [terminal, key, at, paths] = row;
    if (!isTerminalAddress(terminal) || typeof key !== "string" || !SENT_KEY_RE.test(key)) continue;
    if (!Number.isFinite(at) || nowMs - at > KEEP_MS) continue;
    if (!Array.isArray(paths) || paths.length > MAX_IMAGES || !paths.every(isLinePath)) continue;
    const id = messageId(terminal, key);
    const have = rec.messages.get(id);
    // An older row still gives its image paths to a text-only entry of the same key.
    if (have ? have.at >= at && (paths.length === 0 || have.paths.length > 0) : at <= floor) continue;
    rec.messages.set(id, { terminal, key, paths: keptPaths(have, paths), at: have ? Math.max(have.at, at) : at });
    touch(rec, terminal);
    changed = true;
  }
  if (changed) capMessages(rec);
  return changed;
}

function charBytes(s, i) {
  const c = s.charCodeAt(i);
  if (c < 0x80) return [1, 1];
  if (c < 0x800) return [2, 1];
  if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) return [4, 2];
  return [3, 1];
}

/** The UTF-8 length of a string (a lone surrogate counts as U+FFFD, 3 bytes). */
export function utf8Length(text) {
  const s = String(text ?? "");
  let n = 0;
  for (let i = 0; i < s.length;) {
    const [bytes, units] = charBytes(s, i);
    n += bytes;
    i += units;
  }
  return n;
}

/**
 * `text` in parts of at most `maxBytes` UTF-8 bytes each, for the command arguments of a write
 * (Linux takes at most 128 KiB in one argument). A part never splits a character.
 */
export function argParts(text, maxBytes = MAX_ARG_BYTES) {
  const s = String(text ?? "");
  const parts = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < s.length;) {
    const [b, units] = charBytes(s, i);
    if (bytes + b > maxBytes && i > start) {
      parts.push(s.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += b;
    i += units;
  }
  if (start < s.length) parts.push(s.slice(start));
  return parts;
}

// A JSON text of `rows` between `head` and `tail`, at most `maxBytes` UTF-8 bytes: the first
// (oldest) rows go first.
function boundedJson(head, rows, tail, sep, maxBytes) {
  const sizes = rows.map(utf8Length);
  let total = utf8Length(head) + utf8Length(tail) + sizes.reduce((sum, n) => sum + n, 0)
    + Math.max(0, rows.length - 1) * sep.length;
  let start = 0;
  while (total > maxBytes && start < rows.length) {
    total -= sizes[start] + (rows.length - start > 1 ? sep.length : 0);
    start += 1;
  }
  return `${head}${rows.slice(start).join(sep)}${tail}`;
}

/** The record file's text, at most `maxBytes` UTF-8 bytes (the oldest messages go first). */
export function sentRecordText(rec, maxBytes = MAX_DATA_BYTES) {
  const rows = oldestFirst(rec).map(([, m]) => JSON.stringify([m.terminal, m.key, m.at, m.paths]));
  return boundedJson('{"v":2,"messages":[\n', rows, "\n]}\n", ",\n", maxBytes);
}

/**
 * The text and the message of a user entry as the thread shows it (`sent`: sentRecordView of
 * the thread's terminal):
 * - the whole entry (`raw`) is a message of the record: no unwrap of an envelope (also a literal
 *   envelope that was typed and sent as it is). An image message shows as recorded; a text-only
 *   message keeps `fallback`, the parser's display text (for example a Pi slash command);
 * - else the text inside a Claude Code paste envelope (`pasted`) is one: that text;
 * - else `fallback`, and no message: its `[image: ...]` lines stay text.
 */
export function sentMessageText({ raw = null, pasted = null, fallback = "" } = {}, sent = null) {
  const messageOf = typeof sent?.messageOf === "function" ? sent.messageOf : null;
  if (messageOf) {
    const rawHit = typeof raw === "string" && raw ? messageOf(raw) : null;
    if (rawHit) return { text: rawHit.paths?.length > 0 ? raw : String(fallback ?? ""), message: rawHit };
    const pastedHit = typeof pasted === "string" && pasted ? messageOf(pasted) : null;
    if (pastedHit) return { text: pasted, message: pastedHit };
  }
  return { text: String(fallback ?? ""), message: null };
}

/**
 * The text of a message of the record without its images: the `[image: <path>]` lines of
 * `paths` at its end (in that order) and the one empty line before them, which the sent text
 * put there (composeImageMessage). Blank lines of the message text stay. Returns
 * { displayText, paths }, or null when the text does not end so (it then stays as it is).
 */
export function splitMessageImages(text, paths) {
  const list = Array.isArray(paths) ? paths : [];
  if (list.length === 0 || list.length > MAX_IMAGES || !list.every(isLinePath)) return null;
  const lines = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end -= 1;
  const first = end - list.length;
  if (first < 0) return null;
  for (let i = 0; i < list.length; i += 1) {
    if (lines[first + i] !== `[image: ${list[i]}]`) return null;
  }
  if (first === 0) return { displayText: "", paths: list.slice() };
  if (lines[first - 1] !== "") return null;
  return { displayText: lines.slice(0, first - 1).join("\n"), paths: list.slice() };
}

// The images of a sent message (ticket 486): `resolveImage` (main.js threadImageResolver) gives
// the message of the sent record whose whole text is `text` (`messageOf`), and the card of each
// of its image paths (`image`). Only then are the `[image: <path>]` lines at the end images: the
// text without them and the one empty line before them, and a card each. Any other message
// stays text as it is. "Copy message" copies `shownText`: blank lines of the message stay.
export function splitSentImages(text, resolveImage) {
  const plain = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (typeof resolveImage?.messageOf !== "function" || typeof resolveImage?.image !== "function") {
    return { shownText: plain, images: [] };
  }
  const split = splitMessageImages(plain, resolveImage.messageOf(plain)?.paths);
  if (!split) return { shownText: plain, images: [] };
  const images = split.paths.map((p) => resolveImage.image(p));
  if (images.some((img) => !img)) return { shownText: plain, images: [] };
  return { shownText: split.displayText, images };
}

function positiveDim(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null;
}

/**
 * The card of one image path of a message of the sent record (splitMessageImages), or null for
 * a path that cannot stand in a line. Only paths of such a message come here: any other
 * `[image: ...]` line stays text. { name, keptName, assetPath, width, height }: assetPath is the
 * path `image()` takes (relative to the app home), or null for a placeholder (the copy is gone,
 * older than 7 days, changed, or not checked yet); width and height are the image's pixel size
 * when known.
 * - dir: imagesDir(appHome()); kept: the names in it; remote: remote path -> local path (live
 *   copies only); sizes: keptName -> { width, height }; drawable(keptName): checked for the draw.
 */
export function resolveThreadImage(path, { dir = null, kept = null, remote = null, sizes = null, drawable = null } = {}) {
  if (!isLinePath(path)) return null;
  const localPath = dir && keptNameOf(path, dir) ? path : (remote?.get?.(path) ?? null);
  const keptName = dir ? keptNameOf(localPath, dir) : null;
  const name = imageDisplayName(path);
  if (!keptName) return { name, keptName: null, assetPath: null, width: null, height: null };
  const shown = Boolean(kept?.has?.(keptName)) && (typeof drawable !== "function" || Boolean(drawable(keptName)));
  const size = sizes?.get?.(keptName) ?? null;
  const width = positiveDim(size?.width);
  const height = positiveDim(size?.height);
  return {
    name,
    keptName,
    assetPath: shown ? `${IMAGE_DIR_REL}/${keptName}` : null,
    width: width && height ? width : null,
    height: width && height ? height : null,
  };
}

/**
 * The size of each image card in the thread. `width` is the card's outer width, `height` the
 * height of its media area, `outerHeight` the whole card (media, footer, border):
 * - One image alone with a known size takes its own width: the whole card is at most the column
 *   width and MAX_THREAD_CARD_HEIGHT high, the image keeps its aspect ratio and is never scaled
 *   up. The card stays at least MIN_THREAD_CARD_WIDTH wide (at most the column) so that its
 *   footer stays readable; a smaller image then sits in the middle of the card.
 *   Without a known size, it uses the column fallback.
 * - Two or three images sit side by side when they fit, or wrap cleanly to fit a narrow pane.
 */
export function threadCardImageSize(count, colWidth = 760, imageSize = null) {
  const safeCol = Math.max(MIN_THREAD_CARD_WIDTH, Math.floor(Number.isFinite(colWidth) ? colWidth : 760));
  const n = Math.max(1, Math.min(MAX_IMAGES, Math.floor(Number(count) || 1)));
  const maxMediaH = MAX_THREAD_CARD_HEIGHT - THREAD_CARD_FOOTER - THREAD_CARD_BORDER;
  const sized = (width, height, imageWidth, imageHeight, gap) => ({
    width, height, imageWidth, imageHeight, gap, outerHeight: height + THREAD_CARD_FOOTER + THREAD_CARD_BORDER,
  });
  if (n === 1) {
    const natW = positiveDim(imageSize?.width);
    const natH = positiveDim(imageSize?.height);
    if (natW && natH) {
      const scale = Math.min(1, (safeCol - THREAD_CARD_BORDER) / natW, maxMediaH / natH);
      const imageWidth = Math.max(1, Math.floor(natW * scale));
      const imageHeight = Math.max(1, Math.floor(natH * scale));
      const width = Math.min(safeCol, Math.max(MIN_THREAD_CARD_WIDTH, imageWidth + THREAD_CARD_BORDER));
      const height = Math.min(maxMediaH, Math.max(32, imageHeight));
      return sized(width, height, imageWidth, imageHeight, 0);
    }
    const height = Math.min(maxMediaH, Math.round(safeCol * 0.45));
    return sized(safeCol, height, safeCol - THREAD_CARD_BORDER, height, 0);
  }
  const gap = safeCol < 360 ? 8 : 10;
  const minSideBySide = 128;
  const perRow = Math.max(1, Math.min(n, Math.floor((safeCol + gap) / (minSideBySide + gap))));
  const width = Math.min(256, Math.max(1, Math.floor((safeCol - gap * (perRow - 1)) / perRow)));
  const height = Math.min(maxMediaH, Math.round(width * 0.625));
  return sized(width, height, width - THREAD_CARD_BORDER, height, gap);
}

/**
 * The size of each card in the composer tray: Look C (144x114) on wide panes, shrinking (and
 * wrapping if needed) so three cards and every remove control stay reachable at a 360 px pane.
 */
export function composerCardSize(count, paneWidth = 800, wrapPadX = 24) {
  const safePane = Math.max(200, Math.floor(Number.isFinite(paneWidth) ? paneWidth : 800));
  const safePad = Math.max(0, Math.floor(Number.isFinite(wrapPadX) ? wrapPadX : 24));
  const boxInnerW = Math.max(120, Math.min(760, safePane - safePad * 2) - 2);
  const narrow = boxInnerW < 490;
  const padX = narrow ? 10 : 16;
  const gap = narrow ? 8 : 12;
  const availW = Math.max(72, boxInnerW - padX * 2);
  const n = Math.max(1, Math.min(MAX_IMAGES, Math.floor(Number(count) || 1)));
  const fit = Math.floor((availW - gap * (n - 1)) / n);
  let width;
  let imageHeight;
  let footerHeight;
  let removeSize;
  let removeInset;
  if (fit >= 144) {
    width = 144;
    imageHeight = 88;
    footerHeight = 24;
    removeSize = 22;
    removeInset = 5;
  } else if (fit >= 72) {
    width = fit;
    imageHeight = Math.max(48, Math.round((width * 88) / 144));
    footerHeight = 22;
    removeSize = width >= 84 ? 20 : 18;
    removeInset = width >= 84 ? 4 : 3;
  } else {
    const perRow = Math.max(1, Math.floor((availW + gap) / (72 + gap)));
    width = Math.min(144, Math.max(72, Math.floor((availW - gap * (perRow - 1)) / perRow)));
    imageHeight = Math.max(48, Math.round((width * 88) / 144));
    footerHeight = 22;
    removeSize = 18;
    removeInset = 3;
  }
  return {
    width,
    height: imageHeight + footerHeight + 2,
    imageHeight,
    footerHeight,
    gap,
    padX,
    removeSize,
    removeInset,
  };
}

/** The map file's JSON: { "<remote path>": "<local path>" }, only entries of a kept copy of `dir`. */
export function parseRemoteMap(text, dir) {
  const map = new Map();
  let parsed = null;
  try { parsed = JSON.parse(String(text ?? "")); } catch { return map; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return map;
  for (const [remotePath, localPath] of Object.entries(parsed)) {
    if (isLinePath(remotePath) && keptNameOf(localPath, dir)) map.set(remotePath, localPath);
  }
  return map;
}

/**
 * The map file's text: only entries whose local copy still exists (`kept`), the newest last,
 * at most `maxBytes` UTF-8 bytes (the oldest go first; the writer passes it in argParts).
 */
export function remoteMapText(map, kept, dir, maxBytes = MAX_DATA_BYTES) {
  const rows = [];
  for (const [remotePath, localPath] of map) {
    const name = keptNameOf(localPath, dir);
    if (name && kept?.has?.(name)) rows.push(`${JSON.stringify(remotePath)}: ${JSON.stringify(localPath)}`);
  }
  return boundedJson("{\n", rows, "\n}\n", ",\n", maxBytes);
}
