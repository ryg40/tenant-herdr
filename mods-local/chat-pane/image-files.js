// The files of image input in the chat view (ticket 486): the kept copies in
// `<appHome>/data/chat-pane/images/`, the cleanup at start, the clipboard (wl-paste on Wayland,
// xclip on X11), the picker (zenity or kdialog), the map of copies on other machines, and the
// checks before a send and before a draw. The rules are in image-attachments.js.
// The scripts below are the Linux ones. On macOS one program of image-files-macos.js does the
// same steps under the same rules and prints the same lines (no GNU tools there).
// No import from "herdr": image-store.js gives it `exec`, so Node tests run the scripts.
// No path of an image goes to a log.
//
// Safety of the folder (each script, before each use): each part below the app home (data,
// chat-pane, images) is a real folder (stat does not follow a link), owned by the user and not
// writable by group or others; the images folder has mode 0700. A part that fails stops the
// script ("unsafe"), and nothing is written. Inside the checked folder only the user can add or
// swap an entry. A new file is made by mktemp (O_EXCL, 0600, a random name) and goes under its
// final name with `ln -T` (no -f: any entry at that name refuses it); the map and the sent record
// are written to a mktemp file and renamed in the folder (a link at the name is replaced, never
// followed), their text in arguments of at most 96 KiB each. A copy is drawn only after a full
// decode, and only while its file is unchanged (its identity is checked again from the poll; a
// failed check takes the mark away); a send checks the sha256 of the kept bytes.
import {
  DECODER_LINE,
  FOLDER_LINE,
  MAC_TOOLS_LINE,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  OWN_FIND_REGEX,
  PICK_FAILED_LINE,
  READ_FAILED_LINE,
  REMOTE_MAP_NAME,
  SENT_RECORD_NAME,
  TOO_BIG_LINE,
  TOO_MANY_LINE,
  WRONG_TYPE_LINE,
  IMAGE_DIR_REL,
  argParts,
  basenameOf,
  beginSentMessage,
  checkImage,
  cleanupNames,
  createSentRecord,
  endSentMessage,
  extOfType,
  imageDisplayName,
  imageTypeFromMagic,
  imagesDir,
  isOwnFileName,
  isOwnImageName,
  keptNameOf,
  mergeSentRecordText,
  newImageStem,
  parseListing,
  parsePickerOutput,
  parseRemoteMap,
  pruneSentRecord,
  remoteMapText,
  removableImagePaths,
  sentRecordText,
} from "./image-attachments.js";
import { MAC_PICK_JXA, MAC_PICK_SCRIPT, MAC_PROGRAM, MAC_RUN_SCRIPT } from "./image-files-macos.js";

// $1: the app home. Sets $dir to the checked images folder; `open_dir "$1" create` makes a
// missing part (mode 0700) first. `ident`: the identity of a file (device, inode, size, the
// times of its last write and last change, in ns); any write or swap changes it. `content`: the
// same without the change time, which a link or unlink of the same inode also moves.
// `decode $file $fmt $mime $pil`: the full decode (Pillow, else ImageMagick with its temporary
// files in the checked folder and no disk spill); prints "<w> <h>"; status 1 bad, 2 no decoder.
const FOLDER_CHECK = `umask 077
uid=$(id -u) || exit 0
safe_dir() {
  info=$(LC_ALL=C stat -c '%F:%u:%a' -- "$1" 2>/dev/null) || return 1
  case "$info" in "directory:$uid:"*) ;; *) return 1 ;; esac
  mode=\${info##*:}
  if [ "$2" = own ]; then [ "$mode" = 700 ]; return; fi
  case "$mode" in *[2367]? | *[2367]) return 1 ;; esac
  return 0
}
open_dir() {
  dir=$1
  for part in data chat-pane images; do
    dir=$dir/$part
    if [ "$2" = create ] && [ ! -e "$dir" ] && [ ! -L "$dir" ]; then mkdir -m 700 -- "$dir" 2>/dev/null; fi
    if [ "$part" = images ]; then safe_dir "$dir" own || return 1; else safe_dir "$dir" || return 1; fi
  done
  return 0
}
own_name() {
  case "$1" in img-*) ;; *) return 1 ;; esac
  case "$1" in */* | *"
"*) return 1 ;; esac
  return 0
}
ident() { LC_ALL=C stat -c '%d:%i:%s:%.9Y:%.9Z' -- "$1" 2>/dev/null; }
content() { LC_ALL=C stat -c '%d:%i:%s:%.9Y' -- "$1" 2>/dev/null; }
regular() { [ -f "$1" ] && [ ! -L "$1" ]; }
magic_of() { head -c 12 -- "$1" | od -An -tx1 | tr -d ' \\n'; }
type_of() {
  case "$1" in
    89504e470d0a1a0a*) fmt=PNG; ext=png; mime=image/png ;;
    ffd8ff*) fmt=JPEG; ext=jpg; mime=image/jpeg ;;
    474946383761* | 474946383961*) fmt=GIF; ext=gif; mime=image/gif ;;
    52494646????????57454250*) fmt=WEBP; ext=webp; mime=image/webp ;;
    *) return 1 ;;
  esac
}
decode() {
  if command -v file >/dev/null 2>&1; then
    [ "$(file --brief --mime-type -- "$1" 2>/dev/null)" = "$3" ] || return 1
  fi
  if python3 -I -c 'import PIL' >/dev/null 2>&1; then
    python3 -I -c "$4" "$1" "$2" 2>/dev/null || return 1
  elif command -v magick >/dev/null 2>&1; then
    got=$(MAGICK_TEMPORARY_PATH=$dir TMPDIR=$dir magick -regard-warnings -define registry:temporary-path="$dir" \\
      -limit memory 256MiB -limit map 512MiB -limit disk 0 -limit width 16KP -limit height 16KP -limit area 64MP \\
      -limit time 20 "$2:$1" -format '%w %h\\n' info: 2>/dev/null) || return 1
    printf '%s\\n' "$got" | head -n 1
  else
    return 2
  fi
}
dims_of() {
  w=0; h=0
  [ -n "$1" ] || return 0
  set -f; set -- $1; set +f
  case "$1:$2" in
    [1-9]*:[1-9]*)
      case "$1$2" in *[!0-9]*) ;; *) w=$1; h=$2 ;; esac
      ;;
  esac
}
sum_of() {
  s=$(sha256sum -- "$1" 2>/dev/null) || return 1
  s=\${s%% *}
  case "$s" in *[!0-9a-f]*) return 1 ;; esac
  [ \${#s} -eq 64 ] || return 1
  printf '%s\\n' "$s"
}
`;

// $1 home, $2 the find regex of own names. Prints "ok", then one line per own file.
const OPEN_SCRIPT = `${FOLDER_CHECK}
open_dir "$1" create || { echo unsafe; exit 0; }
echo ok
find "$dir" -mindepth 1 -maxdepth 1 -type f -regextype posix-extended -regex "$2" -printf '%T@\\t%f\\n' 2>/dev/null
exit 0
`;

// $1 home, then own names: deletes each one that is a regular file directly in the folder.
const REMOVE_SCRIPT = `${FOLDER_CHECK}
open_dir "$1" || { echo unsafe; exit 0; }
shift
for n in "$@"; do
  own_name "$n" || continue
  if regular "$dir/$n"; then rm -f -- "$dir/$n"; fi
done
echo ok
`;

// $1 home, $2 the mode, $3 the most bytes, $4 the Pillow check, then own names. One line each:
// - "stat": "id <name> <ident>" (the recheck of the copies that may be drawn), from one `stat`
//   of all names; a name without a line was not confirmed;
// - "send": "ok <name> <bytes> <magic> <sha256> <ident>" (the check before a send);
// - "draw": "ok <name> <bytes> <magic> <ident> <w> <h>" after a full decode of an unchanged
//   file, or "bad <name>" (not one of the four types, too big, a failed decode or size read, or
//   a file that changed while it was read), or "nodecoder <name>";
// - "gone <name>" when the name is no regular file directly in the folder.
const VERIFY_SCRIPT = `${FOLDER_CHECK}
open_dir "$1" || { echo unsafe; exit 0; }
mode=$2; max=$3; pil=$4
shift 4
case "$max" in '' | *[!0-9]*) echo fail; exit 0 ;; esac
for n in "$@"; do
  shift
  own_name "$n" && set -- "$@" "$n"
done
if [ "$mode" = stat ]; then
  cd "$dir" || { echo fail; exit 0; }
  for n in "$@"; do
    shift
    if [ -e "$n" ] || [ -L "$n" ]; then set -- "$@" "$n"; else echo "gone $n"; fi
  done
  [ "$#" -gt 0 ] || exit 0
  LC_ALL=C stat -c '%F|%d:%i:%s:%.9Y:%.9Z|%n' -- "$@" 2>/dev/null | while IFS='|' read -r kind id n; do
    case "$kind" in "regular file") echo "id $n $id" ;; *) echo "gone $n" ;; esac
  done
  exit 0
fi
for n in "$@"; do
  f=$dir/$n
  if ! regular "$f"; then echo "gone $n"; continue; fi
  id=$(ident "$f") || { echo "gone $n"; continue; }
  before=$(content "$f")
  size=$(wc -c < "$f" | tr -d ' ')
  magic=$(magic_of "$f")
  if [ "$mode" = send ]; then
    sum=$(sum_of "$f") || { echo "gone $n"; continue; }
    [ "$(content "$f")" = "$before" ] || { echo "gone $n"; continue; }
    echo "ok $n $size $magic $sum $id"
    continue
  fi
  { [ -n "$size" ] && [ "$size" -gt 0 ] && [ "$size" -le "$max" ]; } || { echo "bad $n"; continue; }
  type_of "$magic" || { echo "bad $n"; continue; }
  got=$(decode "$f" "$fmt" "$mime" "$pil"); rc=$?
  if [ "$rc" -eq 2 ]; then echo "nodecoder $n"; continue; fi
  [ "$rc" -eq 0 ] || { echo "bad $n"; continue; }
  dims_of "$got"
  { [ "$w" -gt 0 ] && [ "$h" -gt 0 ]; } || { echo "bad $n"; continue; }
  [ "$(ident "$f")" = "$id" ] || { echo "bad $n"; continue; }
  echo "ok $n $size $magic $id $w $h"
done
`;

// The shell owns the lock, not a pane's promise. Closing a pane cannot strand later writes.
const DATA_FILE = `${FOLDER_CHECK}
open_dir "$1" || exit 1
case "$2" in map) f=$dir/${REMOTE_MAP_NAME} ;; sent) f=$dir/${SENT_RECORD_NAME} ;; *) exit 1 ;; esac
exec 9<"$dir" || exit 1
flock -x 9 || exit 1
version=none
if regular "$f"; then version=$(ident "$f") || exit 1; fi
`;

const DATA_READ_SCRIPT = `${DATA_FILE}
echo "$version"
if regular "$f"; then head -c 1048576 -- "$f"; fi
`;

// $1 home, $2 the file ("map" or "sent"), $3 ms of the part name, $4 version, then text parts (each
// at most MAX_ARG_BYTES). Writes a part file, then renames it in the folder (a link at the name
// is replaced, never followed). Prints "ok" only when both steps passed.
const DATA_WRITE_SCRIPT = `${DATA_FILE}
[ "$version" = "$4" ] || { echo changed; exit 0; }
case "$3" in '' | *[!0-9]*) echo fail; exit 0 ;; esac
ms=$3
shift 4
tmp=$(mktemp --suffix=.part "$dir/img-$ms-XXXXXX" 2>/dev/null) || { echo fail; exit 0; }
printf '%s' "$@" > "$tmp" || { rm -f -- "$tmp"; echo fail; exit 0; }
mv -fT -- "$tmp" "$f" 2>/dev/null || { rm -f -- "$tmp"; echo fail; exit 0; }
echo ok
`;

// The full decode of the image (Pillow, else ImageMagick), with limits of size and time.
// Prints "<width> <height>" on success so the thread card can match the image's aspect ratio.
const PIL_CHECK = `import sys, warnings
from PIL import Image
warnings.simplefilter("error", Image.DecompressionBombWarning)
Image.MAX_IMAGE_PIXELS = 64000000
with Image.open(sys.argv[1], formats=[sys.argv[2]]) as im:
    w, h = im.size
    for i in range(getattr(im, "n_frames", 1)):
        im.seek(i)
        im.load()
    print(f"{w} {h}")
`;

// $1 home, $2 "clip" or "file", $3 the stem of the copy, $4 the most bytes, $5 ms of the part
// name, $6 the picked file (file), $7 the Pillow check. Prints one line:
// "kept <bytes> <magic> <name> <w> <h> <sha256> <ident>", or "unsafe", "missing <package>",
// "none" (no image on the clipboard), "type", "big", "bad", "fail", "nodecoder".
// The copy goes under its final name with `ln -T` (no -f): any entry at that name (a file, a
// folder, a link) refuses it, and nothing is written through such an entry.
const KEEP_SCRIPT = `${FOLDER_CHECK}
open_dir "$1" || { echo unsafe; exit 0; }
how=$2; stem=$3; max=$4; ms=$5; src=$6
own_name "$stem" || { echo fail; exit 0; }
case "$max$ms" in '' | *[!0-9]*) echo fail; exit 0 ;; esac
pick() { for t in image/png image/jpeg image/webp image/gif; do printf '%s\\n' "$1" | grep -qx "$t" && { echo "$t"; return 0; }; done; return 1; }
other() { if printf '%s\\n' "$1" | grep -q '^image/'; then echo type; else echo none; fi; }
if [ "$how" = clip ]; then
  if [ -n "$WAYLAND_DISPLAY" ]; then
    command -v wl-paste >/dev/null 2>&1 || { echo "missing wl-clipboard"; exit 0; }
    types=$(wl-paste --list-types 2>/dev/null) || { echo none; exit 0; }
    reader=wl
  elif [ -n "$DISPLAY" ]; then
    command -v xclip >/dev/null 2>&1 || { echo "missing xclip"; exit 0; }
    types=$(xclip -selection clipboard -t TARGETS -o 2>/dev/null) || { echo none; exit 0; }
    reader=x
  else
    echo none; exit 0
  fi
  t=$(pick "$types") || { other "$types"; exit 0; }
else
  [ -f "$src" ] && [ -r "$src" ] || { echo fail; exit 0; }
fi
part=$(mktemp --suffix=.part "$dir/img-$ms-XXXXXX" 2>/dev/null) || { echo fail; exit 0; }
blocks=$(( max / 512 + 2 ))
if [ "$how" = clip ] && [ "$reader" = wl ]; then
  ( ulimit -f "$blocks" || exit 97; exec wl-paste --no-newline --type "$t" ) > "$part" 2>/dev/null
elif [ "$how" = clip ]; then
  ( ulimit -f "$blocks" || exit 97; exec xclip -selection clipboard -t "$t" -o ) > "$part" 2>/dev/null
else
  ( ulimit -f "$blocks" || exit 97; exec cat -- "$src" ) > "$part" 2>/dev/null
fi
rc=$?
size=$(wc -c < "$part" | tr -d ' ')
drop() { rm -f -- "$part"; echo "$1"; exit 0; }
[ -n "$size" ] || drop fail
[ "$size" -gt "$max" ] && drop big
[ "$rc" -eq 0 ] || drop fail
[ "$size" -gt 0 ] || drop fail
before=$(content "$part") || drop fail
magic=$(magic_of "$part")
type_of "$magic" || drop type
got=$(decode "$part" "$fmt" "$mime" "$7"); rc=$?
[ "$rc" -eq 2 ] && drop nodecoder
[ "$rc" -eq 0 ] || drop bad
dims_of "$got"
sum=$(sum_of "$part") || drop fail
[ "$(content "$part")" = "$before" ] || drop fail
name=$stem.$ext
ln -T -- "$part" "$dir/$name" 2>/dev/null || drop fail
regular "$dir/$name" || drop fail
[ "$(LC_ALL=C stat -c '%d:%i' -- "$dir/$name" 2>/dev/null)" = "$(LC_ALL=C stat -c '%d:%i' -- "$part" 2>/dev/null)" ] || drop fail
rm -f -- "$part"
id=$(ident "$dir/$name") || { echo fail; exit 0; }
[ "$(content "$dir/$name")" = "$before" ] || { rm -f -- "$dir/$name"; echo fail; exit 0; }
echo "kept $size $magic $name $w $h $sum $id"
`;

// No folder, no copy: checks whether the clipboard currently advertises any `image/*` target.
const CLIP_IMAGE_SCRIPT = `if [ -n "$WAYLAND_DISPLAY" ]; then
  command -v wl-paste >/dev/null 2>&1 || { echo no; exit 0; }
  types=$(wl-paste --list-types 2>/dev/null) || { echo no; exit 0; }
elif [ -n "$DISPLAY" ]; then
  command -v xclip >/dev/null 2>&1 || { echo no; exit 0; }
  types=$(xclip -selection clipboard -t TARGETS -o 2>/dev/null) || { echo no; exit 0; }
else
  echo no; exit 0
fi
if printf '%s\\n' "$types" | grep -q '^image/'; then echo yes; else echo no; fi
`;

// No folder: prints the picker's own output; stderr ends with "picker <tool> <exit status>" or
// "missing". zenity joins the picked paths with "//"; kdialog picks one file.
const PICK_SCRIPT = `case "$XDG_CURRENT_DESKTOP" in *KDE*) order="kdialog zenity" ;; *) order="zenity kdialog" ;; esac
for tool in $order; do
  command -v "$tool" >/dev/null 2>&1 || continue
  if [ "$tool" = zenity ]; then
    zenity --file-selection --multiple --title="Add images" --separator=// \\
      --file-filter="Images | *.png *.jpg *.jpeg *.webp *.gif *.PNG *.JPG *.JPEG *.WEBP *.GIF" 2>/dev/null
  else
    kdialog --title "Add images" --getopenfilename "$HOME" "Images (*.png *.jpg *.jpeg *.webp *.gif)" 2>/dev/null
  fi
  echo "picker $tool $?" >&2
  exit 0
done
echo missing >&2
`;

// The Linux script of each step. On macOS MAC_PROGRAM takes the step name and the same arguments.
const LINUX_SCRIPTS = Object.freeze({
  open: OPEN_SCRIPT,
  remove: REMOVE_SCRIPT,
  verify: VERIFY_SCRIPT,
  read: DATA_READ_SCRIPT,
  write: DATA_WRITE_SCRIPT,
  keep: KEEP_SCRIPT,
  clip: CLIP_IMAGE_SCRIPT,
  pick: PICK_SCRIPT,
});

// Node tests run the program of their own system; the view passes the window's platform.
const NODE_PLATFORM = globalThis.process?.platform === "darwin" ? "macos" : "linux";

function lastLine(out) {
  return String(out?.stdout ?? "").trimEnd().split("\n").pop() ?? "";
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const IDENT_RE = /^\d+:\d+:\d+:\d+(?:\.\d+)?:\d+(?:\.\d+)?$/;
/** How often the copies that may be drawn are checked again (store level, from the poll). */
export const RECHECK_MS = 5_000;
/** The most files of one draw check (each gets a full decode), so that one run stays short. */
export const DRAW_BATCH = 3;
/** A copy whose draw check failed waits this long before the next try. */
const FAILED_RETRY_MS = 60_000;
const RETRY_MS = 5_000;

/**
 * The store of one app home, shared by the copies of the view (module code runs once per source
 * version). `exec(command, args, options)`: the `exec` of the "herdr" module, or a stand-in.
 * `platform`: "macos" runs MAC_PROGRAM, any other value the Linux scripts; a function is asked
 * at each step. `pasteboard`: on macOS, the name of the pasteboard to read ("": the clipboard).
 */
export function createImageStore({
  exec, now = () => Date.now(), random = Math.random, platform = NODE_PLATFORM, pasteboard = "",
} = {}) {
  const store = {
    home: null,
    dir: null, // set once the folder passed its checks
    unsafe: false,
    missing: null, // the refusal line when a program of the steps is missing (macOS: python3)
    kept: new Set(), // own names of the kept copies that exist
    // keptName -> the file's identity when a full check passed (keep or draw check). Only these
    // may be drawn; the recheck drops a name whose file changed or is gone.
    checked: new Map(),
    // keptName -> identity: a mark that a failed or timed-out recheck took away. Not drawn; the
    // next recheck (one per RECHECK_MS) gives the mark back while the identity is the same.
    unconfirmed: new Map(),
    hashes: new Map(), // keptName -> sha256 of the bytes checked when it went into the tray
    sizes: new Map(), // keptName -> { width, height } from the decode of a check
    addedAt: new Map(),
    remote: new Map(), // remote path -> local path, live copies only (the map file)
    sent: createSentRecord(), // what this mod sent (the record file), apart from the live copies
    pending: new Set(), // names that wait for a draw check, shared by all views of the store
    inFlight: new Set(), // names of the draw check that runs now (no second request meanwhile)
    tries: new Map(), // keptName -> ms of the last draw check that did not pass
    failed: new Set(),
    run: null, // the check that runs now (one per store)
    recheckAt: 0,
    version: 0, // changes when a copy may be drawn, or no longer
    opened: null,
    openedAt: 0,
  };

  let sentRevision = 0;
  let savedRevision = 0;

  const onMac = () => (typeof platform === "function" ? platform() : platform) === "macos";

  // One step: its Linux script, or on macOS MAC_PROGRAM with the step name (the picker: osascript).
  async function sh(step, args, timeout = 30_000) {
    if (typeof exec !== "function") return null;
    let argv = ["-c", LINUX_SCRIPTS[step], "sh", ...args];
    if (onMac()) argv = step === "pick" ? ["-c", MAC_PICK_SCRIPT, "sh", MAC_PICK_JXA] : ["-c", MAC_RUN_SCRIPT, "sh", MAC_PROGRAM, step, ...args];
    try {
      return await exec("sh", argv, { timeout });
    } catch {
      return null;
    }
  }

  // The last argument of a keep (Linux: the Pillow check; macOS: the pasteboard) and of a check
  // (macOS: none).
  const keepDecoder = () => (onMac() ? pasteboard : PIL_CHECK);
  const verifyDecoder = () => (onMac() ? "-" : PIL_CHECK);

  async function readData(kind) {
    const out = await sh("read", [store.home, kind]);
    const text = String(out?.stdout ?? "");
    const nl = text.indexOf("\n");
    const version = text.slice(0, nl);
    if (out?.code !== 0 || nl < 0 || !(version === "none" || IDENT_RE.test(version))) return null;
    return { version, text: text.slice(nl + 1) };
  }

  async function readMap() {
    const file = await readData("map");
    return parseRemoteMap(file?.text, store.dir);
  }

  // Each caller merges independently. If another write wins the rename, reread before retrying.
  async function updateData(kind, merge) {
    for (;;) {
      const file = await readData(kind);
      if (!file) return false;
      const text = merge(file.text);
      if (text === file.text) return true;
      const out = await sh("write", [store.home, kind, String(Math.max(0, Math.floor(now()))), file.version, ...argParts(text)]);
      if (out?.code !== 0) return false;
      if (lastLine(out) !== "changed") return lastLine(out) === "ok";
    }
  }

  function forget(name) {
    const had = store.checked.delete(name);
    store.unconfirmed.delete(name);
    store.kept.delete(name);
    store.sizes.delete(name);
    store.hashes.delete(name);
    store.pending.delete(name);
    store.tries.delete(name);
    store.failed.delete(name);
    store.addedAt.delete(name);
    if (had) store.version += 1;
  }

  /**
   * Checks (or makes) the folder, deletes each own file in it that is older than 7 days, and
   * reads the names of the copies that stay, the map of copies on other machines and the sent
   * record. Both files are written again when the open dropped an entry. Runs at the start of a
   * chat view; two views that start within a minute share one run.
   */
  async function open(homeDir, nowMs = now(), scheduleSave = (save) => save()) {
    const opened = await openFolder(homeDir, nowMs);
    // The shared folder reply can belong to another view. Each view queues at most one
    // repair on its own timer or poll. Recheck there: a different save may have finished.
    if (opened?.dir && savedRevision < sentRevision) {
      await scheduleSave(() => savedRevision < sentRevision && saveSent());
    }
    return opened;
  }

  function openFolder(homeDir, nowMs) {
    if (!imagesDir(homeDir)) return Promise.resolve(null);
    if (store.opened && store.home === homeDir && nowMs - store.openedAt < 60_000) return store.opened;
    store.home = homeDir;
    store.openedAt = nowMs;
    store.opened = (async () => {
      const startedAt = now();
      const out = await sh("open", [homeDir, OWN_FIND_REGEX]);
      const text = String(out?.stdout ?? "");
      if (!out || out.code !== 0 || !text.startsWith("ok\n")) {
        store.dir = null;
        store.missing = text === "nopython\n" ? MAC_TOOLS_LINE : null;
        store.unsafe = !store.missing;
        store.kept = new Set();
        store.checked = new Map();
        store.unconfirmed = new Map();
        store.hashes = new Map();
        store.sizes = new Map();
        store.remote = new Map();
        store.pending = new Set();
        store.version += 1;
        return store;
      }
      const dir = imagesDir(homeDir);
      store.dir = dir;
      store.unsafe = false;
      store.missing = null;
      const entries = parseListing(text.slice(3));
      const stale = new Set(cleanupNames(entries, nowMs));
      const kept = new Set(entries.map((e) => e.name).filter((n) => isOwnImageName(n) && !stale.has(n)));
      for (const [name, at] of store.addedAt) if (at >= startedAt) kept.add(name);
      for (const name of [...store.kept, ...store.checked.keys()]) if (!kept.has(name)) forget(name);
      store.kept = kept;
      if (stale.size > 0) await sh("remove", [homeDir, ...stale]);

      const onDisk = await readMap();
      const map = new Map(onDisk);
      for (const [remotePath, localPath] of store.remote) if (!map.has(remotePath)) map.set(remotePath, localPath);
      store.remote = new Map([...map].filter(([, localPath]) => kept.has(keptNameOf(localPath, dir))));
      const mapPruned = [...onDisk.keys()].some((k) => !store.remote.has(k));

      const sentFile = await readData("sent");
      const sentText = sentFile && sentFile.version !== "none" ? sentFile.text : null;
      if (sentText !== null) mergeSentRecordText(store.sent, sentText, nowMs);
      pruneSentRecord(store.sent, nowMs);
      if (mapPruned) recordRemoteImages([]);
      // The file held an entry that the record no longer keeps (older than 7 days, over the cap,
      // or an unknown form): it is written again.
      if (sentText !== null && sentText !== sentRecordText(store.sent)) sentRevision += 1;
      store.version += 1;
      return store;
    })();
    return store.opened;
  }

  /** The store, opened once for this home (no new cleanup run). */
  function ready(homeDir) {
    if (store.opened && store.home === homeDir) return store.opened;
    return openFolder(homeDir, now());
  }

  async function keep(how, stem, count, src = "") {
    const ms = String(Math.max(0, Math.floor(now())));
    const out = await sh("keep", [store.home, how, stem, String(MAX_IMAGE_BYTES), ms, src, keepDecoder()], 30_000);
    const line = lastLine(out);
    if (!out || out.code !== 0) return { refusal: READ_FAILED_LINE };
    if (line === "unsafe") return { refusal: FOLDER_LINE };
    if (line === "nopython") return { refusal: MAC_TOOLS_LINE };
    if (line.startsWith("missing ")) return { refusal: `Install ${line.slice(8)} to paste images.` };
    if (line === "none") return {};
    if (line === "type") return { refusal: WRONG_TYPE_LINE };
    if (line === "big") return { refusal: TOO_BIG_LINE };
    if (line === "nodecoder") return { refusal: DECODER_LINE };
    const m = /^kept (\d+) ([0-9a-f]+) (\S+) (\d+) (\d+) (\S+) (\S+)$/.exec(line);
    if (!m) return { refusal: READ_FAILED_LINE };
    const bytes = Number(m[1]);
    const type = imageTypeFromMagic(m[2]);
    const name = m[3];
    const w = Number(m[4]);
    const h = Number(m[5]);
    const sha256 = m[6];
    const ident = m[7];
    const width = Number.isSafeInteger(w) && w > 0 ? w : null;
    const height = Number.isSafeInteger(h) && h > 0 ? h : null;
    const check = checkImage({ bytes, type, count });
    if (!check.ok || name !== `${stem}.${extOfType(type)}` || !isOwnImageName(name) || !SHA256_RE.test(sha256) || !IDENT_RE.test(ident)) {
      if (isOwnImageName(name)) await sh("remove", [store.home, name]);
      return { refusal: check.ok ? READ_FAILED_LINE : check.refusal };
    }
    store.kept.add(name);
    store.checked.set(name, ident);
    store.hashes.set(name, sha256);
    if (width && height) store.sizes.set(name, { width, height });
    store.addedAt.set(name, now());
    store.version += 1;
    return {
      image: {
        path: `${store.dir}/${name}`,
        name: imageDisplayName(name),
        bytes,
        type,
        sha256,
        assetPath: `${IMAGE_DIR_REL}/${name}`,
        width,
        height,
      },
    };
  }

  /**
   * A paste (Ctrl+V, Cmd+V on macOS) found no text on the clipboard: keeps a copy of its image.
   * Returns { image }, { refusal } (a line for the composer), or {} when the clipboard holds no image.
   */
  async function keepClipboardImage(count) {
    if (count >= MAX_IMAGES) return { refusal: TOO_MANY_LINE };
    if (!store.dir) return { refusal: store.missing ?? (store.unsafe ? FOLDER_LINE : READ_FAILED_LINE) };
    return keep("clip", newImageStem(now(), random), count);
  }

  /**
   * The picker button: lets the person pick image files and keeps a copy of each. All or none:
   * a refused file (or more than the tray takes) adds none of them. A failed or ambiguous picker
   * result opens no file. Returns { images }, { refusal }, or {} when the person cancels.
   */
  async function pickAndKeepImages(count) {
    if (count >= MAX_IMAGES) return { refusal: TOO_MANY_LINE };
    if (!store.dir) return { refusal: store.missing ?? (store.unsafe ? FOLDER_LINE : READ_FAILED_LINE) };
    const out = await sh("pick", [], 600_000);
    const picked = out && out.code === 0 ? parsePickerOutput(out) : { failed: true };
    if (picked.missing) return { refusal: "Install zenity to pick images." };
    if (picked.cancel) return {};
    if (!picked.paths) return { refusal: PICK_FAILED_LINE };
    if (count + picked.paths.length > MAX_IMAGES) return { refusal: TOO_MANY_LINE };
    const images = [];
    for (const src of picked.paths) {
      const kept = await keep("file", newImageStem(now(), random, basenameOf(src)), count + images.length, src);
      if (!kept.image) {
        await removeKeptImages(images.map((img) => img.path));
        return { refusal: kept.refusal ?? READ_FAILED_LINE };
      }
      images.push(kept.image);
    }
    return { images };
  }

  /** Checks whether the clipboard currently holds an image target, without copying any file. */
  async function hasClipboardImage() {
    const out = await sh("clip", onMac() ? [pasteboard] : [], 10_000);
    return Boolean(out && out.code === 0 && lastLine(out) === "yes");
  }

  /** Deletes kept copies at once (a removed image), skipping any path a sent record or in-flight send names. */
  async function removeKeptImages(paths) {
    const dir = store.dir;
    const deletable = removableImagePaths(paths, { sent: store.sent, remote: store.remote });
    const names = deletable.map((p) => keptNameOf(p, dir)).filter(Boolean);
    if (names.length === 0) return;
    for (const name of names) {
      forget(name);
      store.addedAt.delete(name);
    }
    await sh("remove", [store.home, ...names]);
  }

  async function verifyNames(mode, names) {
    const own = [...new Set(names)].filter(isOwnFileName);
    if (!store.dir || own.length === 0) return null;
    const out = await sh("verify", [store.home, mode, String(MAX_IMAGE_BYTES), verifyDecoder(), ...own], 60_000);
    if (!out || out.code !== 0) return null;
    const lines = String(out.stdout ?? "").split("\n").filter(Boolean);
    if (lines[0] === "unsafe") {
      // The folder no longer passes its checks (a link, other owner or mode): nothing is drawn.
      if (store.checked.size > 0) store.version += 1;
      store.checked = new Map();
      store.unconfirmed = new Map();
      return null;
    }
    if (lines[0] === "fail") return null;
    const gone = new Set();
    for (const line of lines) {
      const no = /^gone (\S+)$/.exec(line);
      if (no) gone.add(no[1]);
    }
    for (const name of gone) forget(name);
    return { lines, gone };
  }

  /**
   * The recheck of the copies that may be drawn: one `stat` of all of them, at most once per
   * RECHECK_MS per store (from the poll). A copy that changed or is gone loses its mark, so the
   * next draw shows the placeholder. Fail closed: a recheck that fails or times out takes the
   * mark of each copy that it did not confirm (`unconfirmed`); the next recheck gives it back
   * while the file's identity is the same, and until then the card shows the placeholder.
   */
  async function recheck(force = false) {
    const nowMs = now();
    if (!force && nowMs - store.recheckAt < RECHECK_MS) return;
    store.recheckAt = nowMs;
    const want = new Map([...store.unconfirmed, ...store.checked]);
    if (want.size === 0) return;
    const res = await verifyNames("stat", [...want.keys()]);
    const seen = new Map();
    for (const line of res?.lines ?? []) {
      const m = /^id (\S+) (\S+)$/.exec(line);
      if (m && IDENT_RE.test(m[2])) seen.set(m[1], m[2]);
    }
    let changed = false;
    for (const [name, ident] of want) {
      if (!store.kept.has(name)) {
        store.unconfirmed.delete(name);
        continue;
      }
      const cur = store.checked.get(name);
      if (cur !== undefined && cur !== ident) continue; // a newer check marked it meanwhile
      const got = seen.get(name);
      if (got === ident) {
        if (cur === undefined && store.unconfirmed.get(name) === ident) {
          store.checked.set(name, ident);
          changed = true;
        }
        store.unconfirmed.delete(name);
      } else if (got !== undefined) {
        // Changed: only a new full check marks it again.
        if (cur !== undefined) changed = true;
        store.checked.delete(name);
        store.unconfirmed.delete(name);
        store.sizes.delete(name);
      } else {
        if (cur !== undefined) changed = true;
        store.checked.delete(name);
        store.unconfirmed.set(name, ident);
      }
    }
    if (changed) store.version += 1;
  }

  /**
   * The check before a send (and before each copy to another machine, and before a local
   * delivery): each kept copy is still there, a regular file with the bytes that were checked
   * when it went into the tray (its sha256), so a copy of the same size with other bytes is
   * refused. False when one is not. Only these files are read; a copy that fails, or whose
   * identity changed, also loses its draw mark.
   */
  async function verifyImages(images) {
    const list = Array.isArray(images) ? images : [];
    const names = list.map((img) => keptNameOf(img?.path, store.dir));
    if (names.some((n) => !n)) return false;
    const res = await verifyNames("send", names);
    if (!res) return false;
    const found = new Map();
    for (const line of res.lines) {
      const ok = /^ok (\S+) (\d+) ([0-9a-f]*) ([0-9a-f]{64}) (\S+)$/.exec(line);
      if (ok) found.set(ok[1], { bytes: Number(ok[2]), type: imageTypeFromMagic(ok[3]), sha256: ok[4], ident: ok[5] });
    }
    let all = true;
    let changed = false;
    list.forEach((img, i) => {
      const name = names[i];
      const f = found.get(name);
      const want = img.sha256 ?? store.hashes.get(name) ?? null;
      const same = Boolean(f) && Boolean(want) && f.sha256 === want && f.bytes === img.bytes && f.type === img.type;
      if (!same) all = false;
      const mark = store.checked.get(name);
      if (mark !== undefined && (!same || mark !== f.ident)) {
        store.checked.delete(name);
        store.sizes.delete(name);
        changed = true;
      }
      if (!same) store.unconfirmed.delete(name);
    });
    if (changed) store.version += 1;
    return all;
  }

  /**
   * A copy may be drawn when its full check passed and its file has not changed since. Else
   * the name waits for a draw check (one per store, shared by all views); the card shows the
   * placeholder until then. Returns whether it may be drawn now.
   */
  function requestDraw(name) {
    if (store.checked.has(name)) return true;
    if (!store.dir || !isOwnImageName(name) || !store.kept.has(name)) return false;
    // It waits for the recheck (no decode), or a draw check waits for it or runs for it now.
    if (store.unconfirmed.has(name) || store.pending.has(name) || store.inFlight.has(name)) return false;
    const triedAt = store.tries.get(name) ?? 0;
    const wait = store.failed.has(name) ? FAILED_RETRY_MS : RETRY_MS;
    if (now() - triedAt < wait) return false;
    store.pending.add(name);
    return false;
  }

  async function drawCheck(names) {
    // The mark again right before the decode: a name that a check marked meanwhile is not decoded.
    const todo = names.filter((n) => store.kept.has(n) && !store.checked.has(n));
    if (todo.length === 0) return;
    const nowMs = now();
    for (const name of todo) store.tries.set(name, nowMs);
    const res = await verifyNames("draw", todo);
    if (!res) return;
    const passed = new Set();
    for (const line of res.lines) {
      const ok = /^ok (\S+) (\d+) ([0-9a-f]*) (\S+) (\d+) (\d+)$/.exec(line);
      if (!ok || !store.kept.has(ok[1]) || !IDENT_RE.test(ok[4])) continue;
      const w = Number(ok[5]);
      const h = Number(ok[6]);
      store.checked.set(ok[1], ok[4]);
      store.unconfirmed.delete(ok[1]);
      store.sizes.set(ok[1], { width: w, height: h });
      store.failed.delete(ok[1]);
      store.tries.delete(ok[1]);
      passed.add(ok[1]);
    }
    for (const name of todo) if (!passed.has(name) && !res.gone.has(name)) store.failed.add(name);
    if (passed.size > 0) store.version += 1;
  }

  /**
   * One run of the checks of the store: the recheck when it is due, then a draw check of at most
   * DRAW_BATCH waiting names, which stay "in flight" for the whole run. One run at a time: a
   * caller while it runs gets the same promise. Null when there is nothing to do.
   */
  function runChecks() {
    if (store.run) return store.run;
    const marks = store.checked.size + store.unconfirmed.size;
    const due = marks > 0 && now() - store.recheckAt >= RECHECK_MS;
    if (!store.dir || (!due && store.pending.size === 0)) return null;
    const batch = [...store.pending].slice(0, DRAW_BATCH);
    for (const name of batch) {
      store.pending.delete(name);
      store.inFlight.add(name);
    }
    store.run = (async () => {
      try {
        if (due) await recheck();
        if (batch.length > 0) await drawCheck(batch);
      } finally {
        for (const name of batch) store.inFlight.delete(name);
        store.run = null;
      }
    })();
    return store.run;
  }

  /** The draw check of these names now (each kept one that is not checked or in flight). */
  async function checkDrawable(names) {
    if (store.run) await store.run.catch(() => {});
    const list = (Array.isArray(names) ? names : [])
      .filter((n) => store.kept.has(n) && !store.checked.has(n) && !store.inFlight.has(n));
    for (const name of list) store.inFlight.add(name);
    try {
      if (list.length > 0) await drawCheck(list);
    } finally {
      for (const name of list) store.inFlight.delete(name);
    }
    return true;
  }

  /**
   * Records copies on another machine ({ remotePath, localPath }) in the map file of the folder.
   * Resolves to true when the file was written (a failed write is tried again with the next entry).
   */
  function recordRemoteImages(entries) {
    const dir = store.dir;
    if (!dir) return Promise.resolve(false);
    for (const { remotePath, localPath } of Array.isArray(entries) ? entries : []) {
      if (keptNameOf(localPath, dir)) store.remote.set(remotePath, localPath);
    }
    return updateData("map", (text) => {
      for (const [k, v] of parseRemoteMap(text, dir)) {
        if (store.kept.has(keptNameOf(v, dir)) && !store.remote.has(k)) store.remote.set(k, v);
      }
      return remoteMapText(store.remote, store.kept, dir);
    });
  }

  /**
   * A message on its way to a terminal (sent record): its text (the whole sent text) and its
   * `[image: ...]` paths. It matches at once, in memory only. Returns its token for endSent.
   */
  function beginSent({ terminal, text, paths = [] } = {}) {
    return beginSentMessage(store.sent, { terminal, text, paths });
  }

  /**
   * The end of that send: a delivered message goes into the record file of the folder (merged
   * with what another view wrote); a failed one is dropped. Resolves to true when the file holds
   * the record; a failed write keeps the record in memory, and the next change writes it again.
   */
  function endSent(token, delivered) {
    if (!endSentMessage(store.sent, token, Boolean(delivered), now())) return Promise.resolve(false);
    sentRevision += 1;
    return saveSent();
  }

  // The record file: merged with what another view wrote, pruned, then written.
  async function saveSent() {
    if (!store.dir) return false;
    const revision = sentRevision;
    const saved = await updateData("sent", (text) => {
      mergeSentRecordText(store.sent, text, now());
      pruneSentRecord(store.sent, now());
      return sentRecordText(store.sent);
    });
    if (saved) savedRevision = Math.max(savedRevision, revision);
    return saved;
  }

  return {
    store,
    open,
    ready,
    keepClipboardImage,
    hasClipboardImage,
    pickAndKeepImages,
    removeKeptImages,
    verifyImages,
    requestDraw,
    runChecks,
    checkDrawable,
    recordRemoteImages,
    beginSent,
    endSent,
  };
}
