// node --test mods-local/chat-pane/test/image-attachments.test.js
// Image input in the chat view (ticket 486): a refusal sends nothing (also for a kept copy that
// is gone or has other bytes, a copy that changes while an earlier copy goes to another machine,
// a remote machine without a POSIX folder, a target that is blocked between two copies, and a
// local target that is blocked or unread after the last hash check), the cleanup deletes only
// old own files of the images folder, the sent text has the decided form (remote: the hc put
// path), the store stays in its folder (also with an entry at the final name
// of a copy), a picked name stays one record, a text-only message goes as it was typed, and only
// a message that this view delivered to the terminal is an image message (a literal image line
// or envelope stays as typed). The store tests run its shell scripts on a scratch folder.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deliverChecked, deliveryPlan } from "../../_lib/deliver.js";
import { sendMessage } from "../../_lib/send.js";
import { parseTranscript } from "../../_lib/transcript.js";
import { handleComposerKeyDown } from "../composer-keys.js";
import { promptPreview } from "../folded-history.js";
import {
  CHANGED_LINE,
  KEEP_MS,
  MAX_IMAGE_BYTES,
  PUT_FAILED_LINE,
  SEND_OFF_LINE,
  TOO_BIG_LINE,
  TOO_MANY_LINE,
  UNKNOWN_SYSTEM_LINE,
  WRONG_TYPE_LINE,
  beginSentMessage,
  composeImageMessage,
  createSentRecord,
  endSentMessage,
  imageSendGate,
  imagesDir,
  removableImagePaths,
  resolveThreadImage,
  sendAfterCheck,
  sendImageMessage,
  sentRecordView,
  splitSentImages,
} from "../image-attachments.js";
import { createImageStore } from "../image-files.js";
import { MAC_PROGRAM } from "../image-files-macos.js";
import { PendingMessageQueue, runGuardedQueuedSend } from "../queued-messages.js";

const HOME = "/srv/herdr-test/app-home";
const DIR = imagesDir(HOME);
const SID = "0b7c2e51-1f4a-4d0e-9a55-3c1d2e4f5a60";
// A 1x1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
// A 1x1 TIFF, as a macOS screenshot copy puts on the clipboard.
const TIFF = Buffer.from("SUkqAAgAAAAKAAABBAABAAAAAQAAAAEBBAABAAAAAQAAAAIBAwADAAAAhgAAAAMBAwABAAAAAQAAAAYBAwABAAAAAgAAABEBBAABAAAAjAAAABUBAwABAAAAAwAAABYBBAABAAAAAQAAABcBBAABAAAAAwAAABwBAwABAAAAAQAAAAAAAAAIAAgACADIHh4=", "base64");
// osascript (macOS): with no step argument it is the picker; the pasteboard steps of
// image-files-macos.js read $STUB_TYPES and one file per type in $STUB_BOARD, never a real pasteboard.
// The types step gives the change count 1. The data step gets that count and exits 5 when it is
// not $STUB_NOW (default 1), the count at the data read.
const OSASCRIPT = `#!/bin/sh
shift 4
case "$1" in
  types) echo 1; [ -n "$STUB_TYPES" ] && printf '%s\\n' "$STUB_TYPES"; exit 0 ;;
  data) [ "$4" = "\${STUB_NOW:-1}" ] || exit 5; f=$STUB_BOARD/$2; [ -f "$f" ] || exit 4; [ "$(wc -c < "$f")" -le "$3" ] || exit 3; cat "$f"; exit 0 ;;
esac
printf '%s\\n' "$STUB_PICK"
exit "\${STUB_RC:-0}"
`;
// Where macOS is not: sips gives the type from the first bytes and a size of 1x1, and writes the
// PNG of $STUB_PNG at --out; xcode-select finds the tools.
const FAKE_SIPS = `#!/bin/sh
if [ "$1" = -g ]; then
  for last; do :; done
  case "$(head -c 4 -- "$last" | od -An -tx1 | tr -d ' \\n')" in
    89504e47) f=png ;; ffd8ff*) f=jpeg ;; 47494638) f=gif ;; 52494646) f=webp ;; 49492a00) f=tiff ;; *) exit 13 ;;
  esac
  printf '%s\\n  format: %s\\n  pixelWidth: 1\\n  pixelHeight: 1\\n' "$last" "$f"
  exit 0
fi
for a; do [ "$prev" = --out ] && out=$a; prev=$a; done
cp -- "$STUB_PNG" "$out"
`;

function img(name, { type = "png", bytes = 2048 } = {}) {
  return { path: `${DIR}/${name}`, name, type, bytes };
}

function target({ state = "idle", status = state, agent = "claude", machine = null, cwd = "/srv/work", fgCwd = null } = {}) {
  return {
    kind: "ready",
    address: machine ? `${machine}/t4` : "t4",
    machine,
    cwd,
    fgCwd,
    agent,
    status,
    reportedState: state,
    reportedApp: agent === "pi" ? "pi" : "claude-code",
    sessionId: SID,
    recordTitle: SID,
    instanceKey: `ready:t4|${agent}|${SID}`,
  };
}

function spies({ putPath = (n) => `/var/lib/core/files/t4/${n}` } = {}) {
  const sent = [];
  const events = [];
  return {
    sent,
    events,
    send: (message) => { sent.push(message); events.push("send"); return { ok: true }; },
    put: async (address, p) => {
      const name = p.slice(p.lastIndexOf("/") + 1);
      events.push(`put ${name}`);
      return { code: 0, stdout: JSON.stringify({ path: putPath(name) }), stderr: "" };
    },
  };
}

// A scratch app home and a store whose `exec` runs the real scripts there, with stub pickers.
function scratch(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "chat-images-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  for (const tool of ["zenity", "kdialog"]) {
    fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\nprintf \'%s\\n\' "$STUB_PICK"\nexit "${STUB_RC:-0}"\n', { mode: 0o755 });
  }
  fs.writeFileSync(path.join(bin, "osascript"), OSASCRIPT, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_CURRENT_DESKTOP: "", WAYLAND_DISPLAY: "", DISPLAY: "" };
  const exec = (cmd, args, opts = {}) => new Promise((resolve) => {
    execFile(cmd, args, { env, timeout: opts.timeout ?? 30_000, maxBuffer: 8 << 20, encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr });
    });
  });
  const home = path.join(base, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  return { base, bin, home, env, newStore: (opts = {}) => createImageStore({ exec, ...opts }) };
}

function snapshot(root) {
  const out = {};
  const walk = (p) => {
    const rel = path.relative(root, p) || ".";
    let fd;
    try {
      fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch (err) {
      if (err?.code === "ELOOP") {
        out[rel] = `link ${fs.readlinkSync(p)}`;
        return;
      }
      if (err?.code === "EISDIR") {
        const st = fs.lstatSync(p);
        out[rel] = `dir ${(st.mode & 0o777).toString(8)}`;
        for (const n of fs.readdirSync(p)) walk(path.join(p, n));
        return;
      }
      throw err;
    }
    let isDir = false;
    try {
      const st = fs.fstatSync(fd);
      if (st.isDirectory()) {
        out[rel] = `dir ${(st.mode & 0o777).toString(8)}`;
        isDir = true;
      } else {
        out[rel] = `${(st.mode & 0o777).toString(8)} ${st.mtimeMs} ${fs.readFileSync(fd, "base64")}`;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (isDir) {
      for (const n of fs.readdirSync(p)) walk(path.join(p, n));
    }
  };
  walk(root);
  return out;
}

const OLD = (Date.now() - KEEP_MS - 3_600_000) / 1000;

test("a refusal sends nothing: wrong type, over 5 MB, a fourth image, a blocked or read-only agent, a copy that changes during an earlier copy, a local target that changes during the last hash check", async (t) => {
  const ready = target();
  const canSend = () => deliveryPlan(ready) !== null;
  const cases = [
    { images: [img("a.png"), img("b.bmp", { type: null })], refusal: WRONG_TYPE_LINE },
    { images: [img("a.png", { bytes: MAX_IMAGE_BYTES + 1 })], refusal: TOO_BIG_LINE },
    { images: [img("a.png"), img("b.png"), img("c.png"), img("d.png")], refusal: TOO_MANY_LINE },
  ];
  for (const c of cases) {
    const s = spies();
    const out = await sendImageMessage({ text: "Look", images: c.images, target: ready, canSend, put: s.put, send: s.send });
    assert.equal(out.refusal, c.refusal);
    assert.equal(s.sent.length, 0);
  }
  // Exactly 5 MB goes.
  const at = spies();
  await sendImageMessage({ text: "Look", images: [img("a.png", { bytes: MAX_IMAGE_BYTES })], target: ready, canSend, send: at.send });
  assert.equal(at.sent.length, 1);

  // Blocked, and agy (read only in the chat view): the send rules of the chat refuse it.
  for (const t of [target({ state: "blocked" }), target({ agent: "agy" })]) {
    const s = spies();
    const out = await sendImageMessage({
      text: "Look", images: [img("a.png")], target: t, canSend: () => deliveryPlan(t) !== null, put: s.put, send: s.send,
    });
    assert.equal(out.refusal, SEND_OFF_LINE);
    assert.equal(s.sent.length, 0);
  }

  // Another machine: an agent blocked after the first copy gets no second copy, and nothing.
  let blockedNow = false;
  const s1 = spies();
  const out1 = await sendImageMessage({
    text: "Look", images: [img("img-1-aaaaaa.png"), img("img-2-bbbbbb.png")], target: target({ machine: "box" }),
    canSend: () => !blockedNow, put: async (...args) => { blockedNow = true; return s1.put(...args); }, send: s1.send,
  });
  assert.equal(out1.refusal, SEND_OFF_LINE);
  assert.deepEqual(s1.events, ["put img-1-aaaaaa.png"]);

  // Another machine whose terminal shows no POSIX folder (no folder, or a relative one): no copy.
  for (const t of [target({ machine: "box", cwd: null }), target({ machine: "box", cwd: "srv/work" })]) {
    const s = spies();
    const out = await sendImageMessage({ text: "Look", images: [img("img-1-aaaaaa.png")], target: t, canSend: () => true, put: s.put, send: s.send });
    assert.equal(out.refusal, UNKNOWN_SYSTEM_LINE);
    assert.deepEqual(s.events, []);
  }

  // Another machine: the second kept copy gets other bytes while the first `hc put` runs. It is
  // not copied, and nothing is sent.
  const { base, home, env, newStore } = scratch(t);
  const pics = path.join(base, "pics");
  fs.mkdirSync(pics);
  const store = newStore();
  await store.open(home);
  const kept = [];
  for (const n of ["a.png", "b.png"]) {
    fs.writeFileSync(path.join(pics, n), PNG);
    env.STUB_PICK = path.join(pics, n);
    env.STUB_RC = "0";
    const picked = await store.pickAndKeepImages(kept.length);
    assert.ok(Array.isArray(picked.images), `pickAndKeepImages failed: ${picked.refusal ?? "no images"}`);
    kept.push(...picked.images);
  }
  const other = Buffer.from(PNG);
  other[other.length - 20] ^= 0xff;
  const copied = [];
  const s2 = spies();
  const out2 = await sendImageMessage({
    text: "Look", images: kept, target: target({ machine: "box" }), canSend: () => true, verify: store.verifyImages,
    put: async (address, p) => {
      copied.push(p);
      if (p === kept[0].path) fs.writeFileSync(kept[1].path, other);
      return s2.put(address, p);
    },
    send: s2.send,
  });
  assert.equal(out2.sent, false);
  assert.deepEqual(copied, [kept[0].path]);
  assert.deepEqual(s2.sent, []);

  // This machine: the hashes once more after the session check (main.js dispatchSend). An agent
  // that turns blocked, or a transcript read that fails, while that check runs: nothing is sent.
  const proof = { ok: true, guessed: false, path: "/srv/work/session.jsonl", file_id: "f1" };
  for (const change of ["none", "blocked", "read error"]) {
    let live = target();
    let readError = false;
    const current = () => (readError ? null : live);
    const typed = [];
    const out3 = await sendImageMessage({
      text: "Look", images: [img("img-1-aaaaaa.png")], target: target(), canSend: () => true, verify: async () => true,
      send: (message) => deliverChecked({
        target: target(), text: message, expect: { path: proof.path, fileId: proof.file_id }, verify: async () => proof, current,
        send: sendAfterCheck(async (...args) => { typed.push(args); return { ok: true }; }, async () => {
          if (change === "blocked") live = target({ state: "blocked" });
          if (change === "read error") readError = true;
          return true;
        }, current),
      }),
    });
    const delivery = await out3.value;
    if (change === "none") {
      assert.equal(delivery.result.ok, true);
      assert.equal(typed.length, 1);
      continue;
    }
    assert.equal(delivery.result.ok, false, change);
    assert.equal(delivery.result.error, SEND_OFF_LINE, change);
    assert.deepEqual(typed, [], change);
  }
});

test("a kept copy that is gone, or has other bytes of the same length, before Send: the whole message is refused", async (t) => {
  const { base, home, env, newStore } = scratch(t);
  const pics = path.join(base, "pics");
  fs.mkdirSync(pics);
  const store = newStore();
  await store.open(home);
  const kept = [];
  for (const n of ["a.png", "b.png"]) {
    fs.writeFileSync(path.join(pics, n), PNG);
    env.STUB_PICK = path.join(pics, n);
    env.STUB_RC = "0";
    const picked = await store.pickAndKeepImages(kept.length);
    assert.ok(Array.isArray(picked.images), `pickAndKeepImages failed: ${picked.refusal ?? "no images"}`);
    kept.push(...picked.images);
  }
  assert.equal(kept.length, 2);
  const send = async () => {
    const s = spies();
    const out = await sendImageMessage({
      text: "Look", images: kept, target: target(), canSend: () => true, verify: store.verifyImages, send: s.send,
    });
    return { out, sent: s.sent };
  };
  // Same length, same PNG signature, other bytes.
  const other = Buffer.from(PNG);
  other[other.length - 20] ^= 0xff;
  fs.writeFileSync(kept[1].path, other);
  let r = await send();
  assert.equal(r.out.refusal, CHANGED_LINE);
  assert.equal(r.sent.length, 0);
  fs.writeFileSync(kept[1].path, PNG);
  fs.unlinkSync(kept[0].path);
  r = await send();
  assert.equal(r.out.refusal, CHANGED_LINE);
  assert.equal(r.sent.length, 0);
});

test("two remote copies, the first hc put succeeds and the second fails: nothing is sent", async () => {
  const s = spies();
  let puts = 0;
  const out = await sendImageMessage({
    text: "Look", images: [img("img-1-aaaaaa.png"), img("img-2-bbbbbb.png")], target: target({ machine: "box" }), canSend: () => true,
    put: async (...args) => (++puts === 1 ? s.put(...args) : { code: 1, stdout: "", stderr: "unavailable" }),
    send: s.send,
  });
  assert.equal(out.refusal, PUT_FAILED_LINE);
  assert.equal(puts, 2);
  assert.equal(s.sent.length, 0);
});

test("the cleanup deletes only own files directly in the images folder, and only those older than 7 days", async (t) => {
  const { base, home, newStore } = scratch(t);
  const dir = imagesDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside);
  const put = (p, when) => { fs.writeFileSync(p, PNG); if (when) fs.utimesSync(p, when, when); };
  put(path.join(dir, "img-1-aaaaaa.png"), OLD);
  put(path.join(dir, "img-2-bbbbbb.part"), OLD);
  put(path.join(dir, "img-3-cccccc.jpg"));
  put(path.join(dir, "notes.png"), OLD);
  put(path.join(dir, "remote-paths.json"), OLD);
  fs.mkdirSync(path.join(dir, "sub"));
  put(path.join(dir, "sub", "img-4-dddddd.png"), OLD);
  put(path.join(outside, "img-5-eeeeee.png"), OLD);
  fs.symlinkSync(path.join(outside, "img-5-eeeeee.png"), path.join(dir, "img-6-ffffff.png"));
  const before = snapshot(outside);

  const st = await newStore().open(home);
  assert.equal(st.dir, dir);
  const left = new Set(fs.readdirSync(dir));
  for (const n of ["img-1-aaaaaa.png", "img-2-bbbbbb.part"]) assert.equal(left.has(n), false, n);
  for (const n of ["img-3-cccccc.jpg", "notes.png", "remote-paths.json", "sub", "img-6-ffffff.png"]) assert.ok(left.has(n), n);
  assert.ok(fs.existsSync(path.join(dir, "sub", "img-4-dddddd.png")));
  assert.deepEqual(snapshot(outside), before);
});

test("a link in the path of the images folder, or at remote-paths.json: the store refuses and writes nothing outside the folder", async (t) => {
  const { base, home, newStore } = scratch(t);
  // A link at each part of the path below the app home, to a folder with an old own file.
  const parts = ["data", "chat-pane", "images"];
  for (let i = 0; i < parts.length; i += 1) {
    const h = path.join(home, `h${i}`);
    const outside = path.join(base, `outside${i}`);
    fs.mkdirSync(path.join(h, ...parts.slice(0, i)), { recursive: true, mode: 0o700 });
    const rest = path.join(outside, ...parts.slice(i + 1));
    fs.mkdirSync(rest, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(rest, "img-1-aaaaaa.png"), PNG);
    fs.utimesSync(path.join(rest, "img-1-aaaaaa.png"), OLD, OLD);
    fs.symlinkSync(outside, path.join(h, ...parts.slice(0, i + 1)));
    const before = snapshot(outside);
    const store = newStore();
    const st = await store.open(h);
    assert.equal(st.dir, null, parts[i]);
    assert.equal((await store.pickAndKeepImages(0)).images, undefined);
    assert.equal((await store.keepClipboardImage(0)).image, undefined);
    await store.recordRemoteImages([{ remotePath: "/r/img-1-aaaaaa.png", localPath: path.join(imagesDir(h), "img-1-aaaaaa.png") }]);
    assert.deepEqual(snapshot(outside), before, parts[i]);
  }

  // A link at remote-paths.json: the map is written in the folder, the link's target stays.
  const dir = imagesDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, "img-7-aaaaaa.png"), PNG);
  const outside = path.join(base, "outside-map");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "target.json"), "KEEP\n", { mode: 0o644 });
  fs.symlinkSync(path.join(outside, "target.json"), path.join(dir, "remote-paths.json"));
  const before = snapshot(outside);
  const store = newStore();
  await store.open(home);
  await store.recordRemoteImages([{ remotePath: "/r/img-7-aaaaaa.png", localPath: path.join(dir, "img-7-aaaaaa.png") }]);
  assert.deepEqual(snapshot(outside), before);
});

test("an entry at the final name of a copy (a link to an outside folder, a folder, a file): the keep refuses and writes nothing through it", async (t) => {
  const { base, home, env, newStore } = scratch(t);
  const pick = path.join(base, "pick.png");
  fs.writeFileSync(pick, PNG);
  env.STUB_PICK = pick;
  env.STUB_RC = "0";
  const dir = imagesDir(home);
  // A fixed clock and random part give the copy a known final name.
  const finalName = "img-1700000000000-000000-pick.png";
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep.txt"), "KEEP\n");
  const entries = {
    link: () => fs.symlinkSync(outside, path.join(dir, finalName)),
    folder: () => fs.mkdirSync(path.join(dir, finalName)),
    file: () => fs.writeFileSync(path.join(dir, finalName), "OTHER\n"),
  };
  for (const [kind, make] of Object.entries(entries)) {
    const store = newStore({ now: () => 1_700_000_000_000, random: () => 0 });
    await store.open(home);
    fs.rmSync(path.join(dir, finalName), { recursive: true, force: true });
    make();
    const before = { outside: snapshot(outside), entry: snapshot(path.join(dir, finalName)) };
    const out = await store.pickAndKeepImages(0);
    assert.equal(out.images, undefined, kind);
    assert.ok(out.refusal, kind);
    assert.deepEqual(snapshot(outside), before.outside, kind);
    assert.deepEqual(snapshot(path.join(dir, finalName)), before.entry, kind);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n !== finalName), [], kind);
  }
});

test("a picker result with a line break in a file name, and a failed picker: nothing is attached", async (t) => {
  const { base, home, env, newStore } = scratch(t);
  const pics = path.join(base, "pics");
  fs.mkdirSync(pics);
  // The picked file `<pics>/q\n<pics>/a.png` (a text file): split at the line break, its two
  // parts would name two other files, both PNG images.
  fs.writeFileSync(path.join(pics, "q"), PNG);
  fs.writeFileSync(path.join(pics, "a.png"), PNG);
  const picked = `${pics}/q\n${pics}/a.png`;
  fs.mkdirSync(path.dirname(picked), { recursive: true });
  fs.writeFileSync(picked, "not an image\n");
  const store = newStore();
  const st = await store.open(home);
  assert.ok(st.dir);

  env.STUB_PICK = picked;
  env.STUB_RC = "0";
  assert.equal((await store.pickAndKeepImages(0)).images, undefined);
  env.STUB_PICK = `${pics}/a.png`;
  env.STUB_RC = "5";
  assert.equal((await store.pickAndKeepImages(0)).images, undefined);
  assert.deepEqual(fs.readdirSync(st.dir), []);
});

test("macOS: a pasted PNG, and the TIFF of a screenshot copy as a PNG, become copies that may be drawn; a copied file's icon, a clipboard that changed between its two reads and a body that differs from its magic add nothing", async (t) => {
  const { base, bin, home, env, newStore } = scratch(t);
  const board = path.join(base, "board");
  fs.mkdirSync(board);
  env.STUB_BOARD = board;
  env.STUB_PNG = path.join(base, "stub.png");
  fs.writeFileSync(env.STUB_PNG, PNG);
  if (process.platform !== "darwin") {
    fs.writeFileSync(path.join(bin, "sips"), FAKE_SIPS, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "xcode-select"), "#!/bin/sh\necho /Library/Developer/CommandLineTools\n", { mode: 0o755 });
  }
  const store = newStore({ platform: "macos" });
  const st = await store.open(home);
  assert.ok(st.dir, "the folder opens");
  const drawable = async (image) => {
    const name = path.basename(image.path);
    store.store.checked.delete(name);
    await store.checkDrawable([name]);
    return store.requestDraw(name);
  };

  fs.writeFileSync(path.join(board, "public.png"), PNG);
  env.STUB_TYPES = "public.png\npublic.tiff";
  const png = await store.keepClipboardImage(0);
  assert.ok(png.image, png.refusal);
  assert.equal(png.image.type, "png");
  assert.ok(await drawable(png.image));

  fs.writeFileSync(path.join(board, "public.tiff"), TIFF);
  env.STUB_TYPES = "public.tiff";
  const shot = await store.keepClipboardImage(1);
  assert.ok(shot.image, shot.refusal);
  assert.equal(shot.image.type, "png");
  assert.ok(shot.image.path.endsWith(".png"));
  assert.ok(await drawable(shot.image));

  env.STUB_TYPES = "public.file-url\npublic.tiff";
  assert.deepEqual(await store.keepClipboardImage(2), {});

  // The clipboard changed after its types were read: nothing is kept.
  env.STUB_TYPES = "public.tiff";
  env.STUB_NOW = "2";
  const changed = await store.keepClipboardImage(2);
  assert.equal(changed.image, undefined);
  assert.ok(changed.refusal);
  delete env.STUB_NOW;

  const fake = path.join(base, "fake.gif");
  fs.writeFileSync(fake, Buffer.concat([Buffer.from("GIF89a"), PNG.subarray(6)]));
  env.STUB_PICK = fake;
  env.STUB_RC = "0";
  const picked = await store.pickAndKeepImages(2);
  assert.equal(picked.images, undefined);
  assert.ok(picked.refusal);
  env.STUB_RC = "1";
  assert.deepEqual(await store.pickAndKeepImages(2), {}, "a cancel is no error");
  assert.deepEqual(fs.readdirSync(st.dir).sort(), [png.image.path, shot.image.path].map((p) => path.basename(p)).sort());
});

test("macOS pasteboard script: a copy after any read but the last of its types and data steps writes nothing", () => {
  const jxa = MAC_PROGRAM.split('PASTEBOARD_JXA = r"""')[1].split('"""')[0];
  const paste = (changeAfter) => {
    let count = 1, reads = 0, wrote = null;
    const seen = (v) => { if (++reads === changeAfter) count++; return v; };
    const pb = {
      get changeCount() { return seen(count); },
      get types() { return seen(Object.assign(["public.tiff"], { isNil: () => false })); },
      dataForType: () => seen({ isNil: () => false, length: 4, copy: count }),
    };
    const $ = { NSPasteboard: { generalPasteboard: pb }, NSFileHandle: { fileHandleWithStandardOutput: { writeData: (d) => { wrote = d.copy; } } }, exit: (rc) => { throw rc; } };
    const run = new Function("$", "ObjC", `${jxa}\nreturn run;`)($, { import() {}, deepUnwrap: (t) => t });
    const count0 = run(["types", ""]).split("\n")[0];
    try { run(["data", "public.tiff", "100", count0, ""]); } catch (rc) { return { rc, wrote, reads }; }
  };
  const stable = paste(0);
  assert.deepEqual([stable.rc, stable.wrote], [0, 1], "an unchanged clipboard gives its bytes");
  for (let k = 1; k < stable.reads; k++) {
    const { rc, wrote } = paste(k);
    assert.deepEqual([rc, wrote], [5, null], `a copy after read ${k}`);
  }
});

test("Enter while an image is checked: nothing is sent", () => {
  // The view (main.js handleSend) asks imageSendGate first; the button and Enter both end there.
  const view = { imageBusy: true, imageSending: false, composerImages: [], sent: [] };
  const handleSend = () => {
    const gate = imageSendGate({ imageBusy: view.imageBusy, imageSending: view.imageSending, images: view.composerImages, trayShown: true });
    if (gate.ok) view.sent.push("Look");
  };
  const enter = () => handleComposerKeyDown({ key: "enter", modifiers: {} }, { stop_propagation() {} }, {
    canSend: () => true, getText: () => "Look", onSend: handleSend,
  });
  enter();
  assert.deepEqual(view.sent, []);
});

test("a text-only message with a literal <pasted_content></pasted_content> is sent unchanged", async () => {
  const literal = "<pasted_content></pasted_content>";
  const queue = new PendingMessageQueue();
  const delivered = [];
  const out = await runGuardedQueuedSend({
    queue, canSendNow: true, target: target(), text: literal,
    deliver: async () => { delivered.push(literal); return { sent: true, result: { ok: true } }; },
  });
  assert.equal(out.sent, true);
  assert.equal(queue.visibleItems()[0].text, literal);

  // In the transcript of Claude Code (one line: no paste envelope) and of Pi: shown as typed.
  const claude = parseTranscript([JSON.stringify({ type: "user", timestamp: "2026-12-02T10:00:00.000Z", message: { role: "user", content: literal } })]);
  const pi = parseTranscript([
    JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-02T10:00:00.000Z" }),
    JSON.stringify({ type: "message", id: "m1", timestamp: "2026-12-02T10:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "<pasted_content>x</pasted_content>" }] } }),
  ]);
  assert.equal(promptPreview(claude.turns[0]).fullText, literal);
  assert.equal(promptPreview(pi.turns[0]).fullText, "<pasted_content>x</pasted_content>");
  queue.reconcile(claude.turns, { pollCompleted: true });
  assert.equal(queue.size, 0);
});

test("the sent text: the message, an empty line, one [image: <path>] line per image; remote names the hc put path", async () => {
  const a = img("img-1-aaaaaa.png");
  const b = img("img-2-bbbbbb.jpg", { type: "jpeg" });
  assert.equal(composeImageMessage("  ", [a.path]), `[image: ${a.path}]`);

  // Local terminal: the kept copies, sent one time; the text stays as typed.
  const local = spies();
  await sendImageMessage({
    text: "Compare these two.  ", images: [a, b], target: target(), canSend: () => true, put: local.put, send: local.send,
  });
  assert.deepEqual(local.events, ["send"]);
  assert.deepEqual(local.sent, [`Compare these two.  \n\n[image: ${a.path}]\n[image: ${b.path}]`]);

  // Terminal on another machine: every hc put first, and the lines name the path that it printed.
  const remote = spies();
  await sendImageMessage({
    text: "Compare these two.", images: [a, b], target: target({ machine: "box" }), canSend: () => true,
    put: remote.put, send: remote.send,
  });
  assert.deepEqual(remote.events, ["put img-1-aaaaaa.png", "put img-2-bbbbbb.jpg", "send"]);
  const rA = "/var/lib/core/files/t4/img-1-aaaaaa.png";
  const rB = "/var/lib/core/files/t4/img-2-bbbbbb.jpg";
  assert.deepEqual(remote.sent, [`Compare these two.\n\n[image: ${rA}]\n[image: ${rB}]`]);
});

test("only a message that this view delivered to the terminal is an image message; a literal image line or envelope stays as typed", async () => {
  const rec = createSentRecord();
  const deliver = (text, paths = []) => endSentMessage(rec, beginSentMessage(rec, { terminal: "t4", text, paths }), true);
  const p = `${DIR}/img-1-aaaaaa.png`;
  const wire = composeImageMessage("Look at this\n", [p]);
  deliver(wire, [p]);
  // Typed in the terminal (not in the record): a line with the path that the message above sent.
  const literalLine = `Look again\n\n[image: ${p}]`;
  // A literal envelope, sent as it is, after its body went as a message of its own.
  const envelope = '<pasted_content id="7">\nsame\ntext\n</pasted_content id="7">';
  deliver("same\ntext");
  deliver(envelope);
  const user = (content) => JSON.stringify({ type: "user", timestamp: "2026-12-03T10:00:00.000Z", message: { role: "user", content } });
  const pasted = `<pasted_content id="9">\n${wire}\n</pasted_content id="9">`;
  const turns = parseTranscript([user(wire), user(literalLine), user(envelope), user(pasted)]).turns;
  const view = sentRecordView(rec, "t4");
  const resolver = {
    messageOf: view.messageOf,
    image: (path) => resolveThreadImage(path, { dir: DIR, kept: new Set(["img-1-aaaaaa.png"]) }),
  };
  const shown = (turn, v = view, r = resolver) => splitSentImages(promptPreview(turn, v).fullText, r);

  // The recorded message: its image is drawn, and Copy leaves out the image line and the
  // separator, not the blank line of the message text.
  const image = shown(turns[0]);
  assert.deepEqual(image.images.map((card) => card.keptName), ["img-1-aaaaaa.png"]);
  assert.ok(image.images[0].assetPath);
  assert.equal(image.shownText, "Look at this\n");
  // A Claude Code paste envelope around it shows the same.
  assert.deepEqual(shown(turns[3]), image);
  // The same text in the thread of another terminal is no image message.
  const other = sentRecordView(rec, "t5");
  assert.deepEqual(shown(turns[0], other, { ...resolver, messageOf: other.messageOf }).images, []);
  // A literal image line stays text, also in Copy.
  assert.deepEqual(shown(turns[1]), { shownText: literalLine, images: [] });
  // A literal envelope that was sent as it is shows as typed, although its body was sent too.
  assert.equal(promptPreview(turns[2], view).fullText, envelope);

  // Remove after a typed and not started send (started: false -> typed: true, ok: false):
  // the sent record names the path, so Remove schedules no delete for it (nor for an in-flight send).
  const typedPath = `${DIR}/img-2-bbbbbb.png`;
  const typedWire = composeImageMessage("Typed but not started", [typedPath]);
  const typedTok = beginSentMessage(rec, { terminal: "t4", text: typedWire, paths: [typedPath] });
  const typedRes = await sendMessage({
    address: "t4",
    text: typedWire,
    condition: deliveryPlan(target()),
    hcFn: async () => ({ code: 0, stdout: JSON.stringify({ turn: 2, status: "idle", started: false }), stderr: "" }),
  });
  assert.equal(typedRes.ok, false);
  endSentMessage(rec, typedTok, Boolean(typedRes.ok || typedRes.typed === true));
  assert.deepEqual(removableImagePaths([typedPath], { sent: rec }), []);

  const remoteLocal = `${DIR}/img-3-cccccc.png`;
  const remotePath = "/var/lib/core/files/t4/img-3-cccccc.png";
  const remoteMap = new Map([[remotePath, remoteLocal]]);
  deliver(composeImageMessage("Remote typed", [remotePath]), [remotePath]);
  assert.deepEqual(removableImagePaths([remoteLocal], { sent: rec, remote: remoteMap }), []);

  const inFlightPath = `${DIR}/img-4-dddddd.png`;
  const pendingTok = beginSentMessage(rec, { terminal: "t4", text: composeImageMessage("In flight", [inFlightPath]), paths: [inFlightPath] });
  assert.deepEqual(removableImagePaths([inFlightPath], { sent: rec }), []);
  endSentMessage(rec, pendingTok, false);

  const unsentPath = `${DIR}/img-5-eeeeee.png`;
  assert.deepEqual(removableImagePaths([unsentPath], { sent: rec, remote: remoteMap }), [unsentPath]);
});
