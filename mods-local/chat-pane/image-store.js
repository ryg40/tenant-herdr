// The programs behind image input in the chat view (ticket 486, Linux and macOS): image-files.js
// with the `exec` of the "herdr" module, and `hc put` for a terminal on another machine.
// Never called while checking() is true.
import { exec, hc, window as herdrWindow } from "herdr";
import { createImageStore } from "./image-files.js";

// The window's platform picks the programs of each step (macOS: image-files-macos.js).
function platform() {
  try {
    return herdrWindow()?.platform ?? null;
  } catch {
    return null;
  }
}

// Shared by the copies of the view (module code runs once per source version, defaults/AGENTS.md).
const images = createImageStore({ exec, platform });

/** { dir, kept, checked, remote, sent, sizes, unsafe, version }: what the thread and the tray read. */
export function imageStore() {
  return images.store;
}

/** At the start of a chat view: checks the folder, runs the 7-day cleanup, reads the names. */
export function openImageStore(appHomeDir, scheduleSave) {
  return images.open(appHomeDir, undefined, scheduleSave);
}

/** Before a paste or a pick: the store, opened once (no new cleanup run). */
export function readyImageStore(appHomeDir) {
  return images.ready(appHomeDir);
}

export function keepClipboardImage(count) {
  return images.keepClipboardImage(count);
}

export function hasClipboardImage() {
  return images.hasClipboardImage();
}

export function pickAndKeepImages(count) {
  return images.pickAndKeepImages(count);
}

export function removeKeptImages(paths) {
  return images.removeKeptImages(paths);
}

export function verifyKeptImages(list) {
  return images.verifyImages(list);
}

/** Whether a kept copy may be drawn now; else it waits for the store's next draw check. */
export function requestImageDraw(name) {
  return images.requestDraw(name);
}

/** One run of the store's checks (shared by the views), or null when nothing waits. */
export function runImageChecks() {
  return images.runChecks();
}

/** The sent record: a message on its way ({ terminal, text, paths }); returns its token. */
export function beginSentRecord(entry) {
  return images.beginSent(entry);
}

/** The end of that send: a delivered message stays in the record, a failed one is dropped. */
export function endSentRecord(token, delivered) {
  return images.endSent(token, delivered);
}

export function recordRemoteImages(entries) {
  return images.recordRemoteImages(entries);
}

/** `hc put --json <terminal> <file>`: the copy beside a terminal on its machine. */
export function putImage(address, path) {
  return hc(["put", "--json", address, path]);
}
