// The macOS side of image input in the chat view: the same steps as the Linux scripts of
// image-files.js, with the same output lines, in one program for the system Python 3 (3.9 and
// later, standard library only) and the tools of macOS: osascript (the pasteboard through AppKit,
// the file picker) and sips (the full decode). image-files.js runs it when the window's platform
// is "macos"; Linux keeps its scripts. No import from "herdr", so Node tests run it.
//
// The safety rules of image-files.js hold here by the calls of the program itself, with no path
// below the app home read twice: each part below it is opened from the one before (O_NOFOLLOW)
// and checked on the open folder (a real folder of the user, not writable by group or others;
// images 0700); every later step works in that open folder (dir_fd): a new file by an exclusive
// create (0600, a random own name), the final name by a hard link (an entry at the name refuses
// it), the map and the sent record by a rename in the folder, the lock by flock on the folder. A
// file is the same while its device, inode, size and ns times are. Before a draw or a keep, an
// image passes a walk of its structure (each frame within 16384 px a side and 64 MP), its "file"
// MIME type, the type that sips reads, and a full decode by sips, in one deadline. file and sips
// read only a copy of the bytes that the program read through the open folder, in a private
// temporary folder: never a path below the app home. The bytes of the pasteboard go to the part
// file through standard output: no file is named to osascript. The types call also gives the
// change count of the pasteboard; the data call refuses when the count differs before or after
// its read, so the data and the types are of the same copy. A TIFF (a screenshot copy) becomes a
// PNG before these checks.

// $1: the program, then its arguments. /usr/bin/python3 asks to install the Command Line Tools
// (a dialog) when they are missing: then nothing runs, and "nopython" says so.
export const MAC_RUN_SCRIPT = `p=$(command -v python3 2>/dev/null) || { echo nopython; exit 0; }
if [ "$p" = /usr/bin/python3 ] && ! xcode-select -p >/dev/null 2>&1; then echo nopython; exit 0; fi
prog=$1
shift
exec "$p" -I -c "$prog" "$@"
`;

// The file picker: prints the picker's own output (the picked paths joined with "//", which no
// absolute path from it holds); stderr ends with "picker osascript <exit status>": 1 when the
// person cancels, 2 when the picker fails. $1: MAC_PICK_JXA.
export const MAC_PICK_SCRIPT = `osascript -l JavaScript -e "$1" 2>/dev/null
echo "picker osascript $?" >&2
`;

export const MAC_PICK_JXA = String.raw`ObjC.import("stdlib");
function run() {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  let picked;
  try {
    app.activate();
    picked = app.chooseFile({
      withPrompt: "Add images",
      ofType: ["public.png", "public.jpeg", "org.webmproject.webp", "com.compuserve.gif"],
      multipleSelectionsAllowed: true,
    });
  } catch (e) {
    $.exit(e.errorNumber === -128 ? 1 : 2);
  }
  return [].concat(picked).map((p) => p.toString()).join("//");
}
`;

// Arguments: the step ("open", "remove", "verify", "read", "write", "keep" or "clip"), then the
// arguments of the Linux script of that step; "keep" and "clip" end with the name of the
// pasteboard ("" for the general one), "verify" takes "-" in place of the Pillow check.
export const MAC_PROGRAM = String.raw`import fcntl, hashlib, os, re, secrets, stat, subprocess, sys, tempfile, time, zlib

STARTED = time.monotonic()
os.umask(0o077)
OUT = sys.stdout.buffer
MAX_SIDE = 16384
MAX_PIXELS = 64000000
# sips decodes the first frame only: all frames of an animation together stay below this, in
# place of the time that a decode of every frame takes on Linux.
MAX_ALL_FRAMES = 256000000
TIFF_MAX = 128 * 1024 * 1024
DATA_MAX = 1048576
LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
DIRECT = ("public.png", "public.jpeg", "org.webmproject.webp", "com.compuserve.gif")
TIFF = "public.tiff"
OTHER = ("public.heic", "public.heif", "public.avif", "com.microsoft.bmp", "com.microsoft.ico",
         "com.apple.icns", "public.jpeg-2000", "public.svg-image", "com.adobe.photoshop-image",
         "com.truevision.tga-image", "com.apple.pict", "public.camera-raw-image")
TYPES = (("89504e470d0a1a0a", "png", "image/png"), ("ffd8ff", "jpeg", "image/jpeg"),
         ("474946383761", "gif", "image/gif"), ("474946383961", "gif", "image/gif"))
FLAGS = os.O_NOFOLLOW | os.O_CLOEXEC

# The pasteboard (argv: "types" or "data <type> <most bytes> <change count>", then its name;
# none: the general one). "types" prints the change count, then one type per line. "data" writes
# the bytes to standard output (no file is named here) when the change count is the one given,
# before and after the read: else it exits 5 and writes nothing.
PASTEBOARD_JXA = r"""
ObjC.import("AppKit");
ObjC.import("stdlib");
function run(argv) {
  const name = argv[argv.length - 1];
  const pb = name ? $.NSPasteboard.pasteboardWithName(name) : $.NSPasteboard.generalPasteboard;
  if (argv[0] === "types") {
    // The count before the types: a copy after this read changes the count, so "data" refuses.
    const count = String(pb.changeCount);
    const types = pb.types;
    return [count].concat(types.isNil() ? [] : ObjC.deepUnwrap(types)).join("\n");
  }
  // The bridge can give the count as a string: compare the decimal text.
  const count = argv[3];
  if (String(pb.changeCount) !== count) $.exit(5);
  const data = pb.dataForType(argv[1]);
  if (String(pb.changeCount) !== count) $.exit(5);
  if (data.isNil()) $.exit(4);
  if (data.length > Number(argv[2])) $.exit(3);
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
  $.exit(0);
}
"""


class Unsafe(Exception):
    pass


def say(*parts):
    OUT.write(b" ".join(p if isinstance(p, bytes) else os.fsencode(str(p)) for p in parts) + b"\n")
    OUT.flush()


def left(deadline, most):
    return max(0.1, min(most, deadline - time.monotonic()))


def ns(t):
    return "%d.%09d" % divmod(t, 1000000000)


def ident(st):
    """Device, inode, size, the times of the last write and change (ns): any write or swap moves it."""
    return "%d:%d:%d:%s:%s" % (st.st_dev & 0xFFFFFFFF, st.st_ino, st.st_size, ns(st.st_mtime_ns), ns(st.st_ctime_ns))


def content(st):
    """The same without the change time, which a link or unlink of the same inode also moves."""
    return "%d:%d:%d:%s" % (st.st_dev & 0xFFFFFFFF, st.st_ino, st.st_size, ns(st.st_mtime_ns))


def checked_dir(home, create=False):
    """The images folder, open, after the checks of each part below the app home (data, chat-pane,
    images): a real folder (never a link), owned by the user, not writable by group or others; the
    images folder has mode 0700. Each part is opened from the one before (no path again)."""
    uid = os.getuid()
    try:
        fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    except OSError:
        raise Unsafe()
    try:
        for part in ("data", "chat-pane", "images"):
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            st = os.stat(part, dir_fd=fd, follow_symlinks=False)
            mode = stat.S_IMODE(st.st_mode)
            if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid:
                raise Unsafe()
            if (mode != 0o700) if part == "images" else (mode & 0o022):
                raise Unsafe()
            sub = os.open(part, os.O_RDONLY | os.O_DIRECTORY | FLAGS, dir_fd=fd)
            os.close(fd)
            fd = sub
            now = os.fstat(fd)
            if (now.st_dev, now.st_ino) != (st.st_dev, st.st_ino):
                raise Unsafe()
        return fd
    except OSError:
        os.close(fd)
        raise Unsafe()
    except BaseException:
        os.close(fd)
        raise


def own_name(name):
    return name.startswith("img-") and "/" not in name and "\n" not in name


def entry(d, name):
    try:
        return os.stat(name, dir_fd=d, follow_symlinks=False)
    except OSError:
        return None


def open_regular(d, name):
    """(fd, stat) of a regular file directly in the folder (no link followed, no wait on a pipe), or None."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | FLAGS, dir_fd=d)
    except OSError:
        return None
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        os.close(fd)
        return None
    return fd, st


def same(a, b):
    return a is not None and b is not None and (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino)


def read_most(fd, most):
    """At most 'most' + 1 bytes from the start: more than 'most' means too big."""
    os.lseek(fd, 0, os.SEEK_SET)
    chunks, got = [], 0
    while got <= most:
        b = os.read(fd, min(1 << 20, most + 1 - got))
        if not b:
            break
        chunks.append(b)
        got += len(b)
    return b"".join(chunks)


def write_all(fd, data):
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def new_part(d, ms):
    """A new file 'img-<ms>-XXXXXX.part' (exclusive create, 0600, no link followed): (name, fd)."""
    for _ in range(100):
        name = "img-%s-%s.part" % (ms, "".join(secrets.choice(LETTERS) for _ in range(6)))
        try:
            return name, os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL | FLAGS, 0o600, dir_fd=d)
        except FileExistsError:
            continue
    raise OSError("no free part name")


def drop(d, name):
    try:
        os.unlink(name, dir_fd=d)
    except OSError:
        pass


def type_of(magic):
    for head, fmt, mime in TYPES:
        if magic.startswith(head):
            return fmt, mime
    if magic.startswith("52494646") and magic[16:24] == "57454250":
        return "webp", "image/webp"
    return None


def u16be(b, i):
    return b[i] << 8 | b[i + 1]


def fits(w, h):
    return 0 < w <= MAX_SIDE and 0 < h <= MAX_SIDE and w * h <= MAX_PIXELS


def png_size(b):
    """(width, height, pixels of all frames) after a walk of every chunk (length, CRC, IHDR first,
    IDAT, IEND), or None."""
    pos, n, w, h, frames, idat = 8, len(b), 0, 0, 0, False
    while pos + 12 <= n:
        size = int.from_bytes(b[pos:pos + 4], "big")
        kind = b[pos + 4:pos + 8]
        end = pos + 12 + size
        if end > n or zlib.crc32(b[pos + 4:end - 4]) != int.from_bytes(b[end - 4:end], "big"):
            return None
        data = b[pos + 8:end - 4]
        if pos == 8:
            if kind != b"IHDR" or size != 13:
                return None
            w, h = int.from_bytes(data[0:4], "big"), int.from_bytes(data[4:8], "big")
        elif kind == b"fcTL" and size >= 12:
            fw, fh = int.from_bytes(data[4:8], "big"), int.from_bytes(data[8:12], "big")
            if not fits(fw, fh):
                return None
            frames += fw * fh
        elif kind == b"IDAT":
            idat = True
        elif kind == b"IEND":
            return (w, h, max(frames, w * h)) if idat else None
        pos = end
    return None


def gif_blocks(b, pos):
    """The end of a run of data sub-blocks, or None when the file ends first."""
    n = len(b)
    while pos < n:
        size = b[pos]
        pos += 1 + size
        if size == 0:
            return pos
    return None


def gif_size(b):
    """(width, height, pixels of all frames) after a walk of every block, or None."""
    n = len(b)
    if n < 13:
        return None
    w, h, flags, pos = b[6] | b[7] << 8, b[8] | b[9] << 8, b[10], 13
    if flags & 0x80:
        pos += 3 << ((flags & 7) + 1)
    frames, total = 0, 0
    while pos < n:
        kind = b[pos]
        if kind == 0x3B:
            break
        if kind == 0x21:
            pos = gif_blocks(b, pos + 2)
        elif kind == 0x2C and pos + 11 <= n:
            fw, fh, fl = b[pos + 5] | b[pos + 6] << 8, b[pos + 7] | b[pos + 8] << 8, b[pos + 9]
            pos += 10
            if fl & 0x80:
                pos += 3 << ((fl & 7) + 1)
            if pos >= n or not 1 <= b[pos] <= 12 or not fits(fw, fh):
                return None
            pos = gif_blocks(b, pos + 1)
            frames += 1
            total += fw * fh
        else:
            return None
        if pos is None or pos > n:
            return None
    return (w, h, max(total, w * h)) if frames else None


def jpeg_size(b):
    """(width, height, pixels) after a walk of the markers up to EOI (each scan to its end), or None."""
    pos, n, w, h, scan = 2, len(b), 0, 0, False
    while pos + 2 <= n:
        if b[pos] != 0xFF:
            return None
        m = b[pos + 1]
        if m == 0xFF:
            pos += 1
            continue
        if m == 0xD9:
            return (w, h, w * h) if scan and w else None
        if 0xD0 <= m <= 0xD7 or m == 0x01:
            pos += 2
            continue
        if pos + 4 > n:
            return None
        size = u16be(b, pos + 2)
        if size < 2 or pos + 2 + size > n:
            return None
        if 0xC0 <= m <= 0xCF and m not in (0xC4, 0xC8, 0xCC) and size >= 7:
            h, w = u16be(b, pos + 5), u16be(b, pos + 7)
        pos += 2 + size
        if m == 0xDA:
            scan = True
            while True:
                i = b.find(b"\xff", pos)
                if i < 0 or i + 1 >= n:
                    return None
                if b[i + 1] == 0x00 or 0xD0 <= b[i + 1] <= 0xD7:
                    pos = i + 2
                elif b[i + 1] == 0xFF:
                    pos = i + 1
                else:
                    pos = i
                    break
    return None


def webp_size(b):
    """(width, height, pixels of all frames) after a walk of every RIFF chunk, or None."""
    if len(b) < 20 or b[8:12] != b"WEBP":
        return None
    end = 8 + int.from_bytes(b[4:8], "little")
    if end > len(b):
        return None
    pos, w, h, frames, first = 12, 0, 0, 0, None
    while pos + 8 <= end:
        kind = b[pos:pos + 4]
        size = int.from_bytes(b[pos + 4:pos + 8], "little")
        stop = pos + 8 + size
        if stop > end:
            return None
        d = b[pos + 8:stop]
        first = first or kind
        if kind == b"VP8X" and size >= 10:
            w, h = 1 + int.from_bytes(d[4:7], "little"), 1 + int.from_bytes(d[7:10], "little")
        elif kind == b"VP8 " and size >= 10 and first == kind:
            if d[3:6] != b"\x9d\x01\x2a":
                return None
            w, h = int.from_bytes(d[6:8], "little") & 0x3FFF, int.from_bytes(d[8:10], "little") & 0x3FFF
        elif kind == b"VP8L" and size >= 5 and first == kind:
            if d[0] != 0x2F:
                return None
            bits = int.from_bytes(d[1:5], "little")
            w, h = (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
        elif kind == b"ANMF" and size >= 16:
            fw, fh = 1 + int.from_bytes(d[6:9], "little"), 1 + int.from_bytes(d[9:12], "little")
            if not fits(fw, fh):
                return None
            frames += fw * fh
        pos = stop + (size & 1)
    if pos < end or first not in (b"VP8X", b"VP8 ", b"VP8L"):
        return None
    return w, h, max(frames, w * h)


SIZES = {"png": png_size, "gif": gif_size, "jpeg": jpeg_size, "webp": webp_size}


def tool(argv, timeout):
    """The output of a program, None when it is not installed, False when it fails or runs too long."""
    try:
        r = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    except FileNotFoundError:
        return None
    except (OSError, subprocess.SubprocessError):
        return False
    return r.stdout.decode("utf-8", "replace") if r.returncode == 0 else False


def props(text):
    out = {}
    for row in text.splitlines()[1:]:
        k, _, v = row.strip().partition(": ")
        out[k] = v
    return out


def decode(data, fmt, mime, deadline):
    """The full check of the bytes of an image: a walk of its structure (each frame within the
    limits: 16384 px a side, 64 MP), then on a copy of 'data' in a private temporary folder
    (deleted after) its 'file' MIME type, the type and size that sips reads, and a full decode by
    sips. The tools never read the kept file itself: a folder swapped meanwhile cannot give them
    other bytes. (w, h), None when bad, "nodecoder" without sips."""
    got = SIZES[fmt](data)
    if not got or not fits(got[0], got[1]) or got[2] > MAX_ALL_FRAMES:
        return None
    w, h = got[0], got[1]
    with tempfile.TemporaryDirectory(prefix="herdr-chat-") as tmp:
        path = os.path.join(tmp, "check." + fmt)
        with open(path, "xb") as f:
            f.write(data)
        kind = tool(["file", "--brief", "--mime-type", path], left(deadline, 5))
        if kind is False or (kind is not None and kind.strip() != mime):
            return None
        seen = tool(["sips", "-g", "format", "-g", "pixelWidth", "-g", "pixelHeight", path], left(deadline, 5))
        if seen is None:
            return "nodecoder"
        seen = props(seen) if seen else {}
        sw, sh = seen.get("pixelWidth", ""), seen.get("pixelHeight", "")
        # The size that sips reads stays within the limits too (of a GIF: its first frame).
        if seen.get("format") != fmt or not (sw.isdigit() and sh.isdigit() and fits(int(sw), int(sh))):
            return None
        if tool(["sips", "-s", "format", "png", path, "--out", os.path.join(tmp, "out.png")], left(deadline, 15)) is False:
            return None
    return w, h


def file_check(d, name, mx, deadline):
    """The draw check of one kept copy: ("ok", ...), ("bad",), ("nodecoder",) or ("gone",)."""
    st = entry(d, name)
    if st is None or not stat.S_ISREG(st.st_mode):
        return ("gone",)
    opened = open_regular(d, name)
    if opened is None:
        return ("gone",)
    fd, fst = opened
    try:
        if not same(st, fst):
            return ("gone",)
        size = fst.st_size
        if not 0 < size <= mx:
            return ("bad",)
        data = read_most(fd, mx)
    finally:
        os.close(fd)
    magic = data[:12].hex()
    t = type_of(magic)
    if len(data) != size or t is None:
        return ("bad",)
    got = decode(data, t[0], t[1], deadline)
    if got == "nodecoder":
        return ("nodecoder",)
    now = entry(d, name)
    if got is None or now is None or ident(now) != ident(st):
        return ("bad",)
    return ("ok", str(size), magic, ident(st), str(got[0]), str(got[1]))


def send_check(d, name):
    st = entry(d, name)
    opened = open_regular(d, name) if st is not None and stat.S_ISREG(st.st_mode) else None
    if opened is None:
        return None
    fd, fst = opened
    try:
        if not same(st, fst):
            return None
        h, size, head = hashlib.sha256(), 0, b""
        while True:
            b = os.read(fd, 1 << 20)
            if not b:
                break
            if len(head) < 12:
                head = (head + b)[:12]
            h.update(b)
            size += len(b)
    finally:
        os.close(fd)
    now = entry(d, name)
    if now is None or content(now) != content(st):
        return None
    return str(size), head.hex(), h.hexdigest(), ident(st)


def op_open(home, regex):
    try:
        d = checked_dir(home, create=True)
    except Unsafe:
        say("unsafe")
        return
    say("ok")
    rx = re.compile(regex)
    for e in os.scandir(d):
        if not rx.fullmatch("./" + e.name):
            continue
        try:
            st = e.stat(follow_symlinks=False)
        except OSError:
            continue  # gone meanwhile (another view removed it)
        if stat.S_ISREG(st.st_mode):
            say("%s\t%s" % (ns(st.st_mtime_ns), e.name))


def op_remove(home, *names):
    d = checked_dir(home)
    for n in names:
        st = entry(d, n) if own_name(n) else None
        if st is not None and stat.S_ISREG(st.st_mode):
            drop(d, n)
    say("ok")


def op_verify(home, mode, mx, _decoder, *names):
    d = checked_dir(home)
    if not mx.isdigit():
        say("fail")
        return
    mx = int(mx)
    deadline = STARTED + 55
    for n in [n for n in names if own_name(n)]:
        if mode == "stat":
            st = entry(d, n)
            if st is None:
                say("gone", n)
            else:
                say("id", n, ident(st)) if stat.S_ISREG(st.st_mode) else say("gone", n)
        elif mode == "send":
            got = send_check(d, n)
            say("ok", n, *got) if got else say("gone", n)
        else:
            got = file_check(d, n, mx, deadline)
            say(got[0], n, *got[1:])


def data_file(home, kind):
    """The locked folder and the name of the map or the sent record, with its version
    (its identity, or "none"). The lock holds until the program ends: one writer at a time."""
    try:
        d = checked_dir(home)
    except Unsafe:
        sys.exit(1)
    name = {"map": "remote-paths.json", "sent": "sent-record.json"}[kind]
    fcntl.flock(d, fcntl.LOCK_EX)
    opened = open_regular(d, name)
    return d, name, opened


def op_read(home, kind):
    d, name, opened = data_file(home, kind)
    if opened is None:
        say("none")
        return
    fd, st = opened
    say(ident(st))
    OUT.write(read_most(fd, DATA_MAX - 1))


def op_write(home, kind, ms, version, *parts):
    d, name, opened = data_file(home, kind)
    now = "none"
    if opened is not None:
        now = ident(opened[1])
        os.close(opened[0])
    if now != version:
        say("changed")
        return
    if not ms.isdigit():
        say("fail")
        return
    part, fd = new_part(d, ms)
    try:
        write_all(fd, b"".join(os.fsencode(p) for p in parts))
        os.close(fd)
        fd = -1
        # Renamed in the folder: an entry at the name is replaced, a link never followed.
        os.rename(part, name, src_dir_fd=d, dst_dir_fd=d)
    except OSError:
        if fd >= 0:
            os.close(fd)
        drop(d, part)
        say("fail")
        return
    say("ok")


def pasteboard(args, deadline, stdout=subprocess.PIPE):
    try:
        return subprocess.run(["osascript", "-l", "JavaScript", "-e", PASTEBOARD_JXA] + args,
                              stdin=subprocess.DEVNULL, stdout=stdout, stderr=subprocess.DEVNULL,
                              timeout=left(deadline, 10))
    except (OSError, subprocess.SubprocessError):
        return None


def clip_types(board, deadline):
    """(the change count, the types) of the pasteboard, or None."""
    r = pasteboard(["types", board], deadline)
    if r is None or r.returncode != 0:
        return None
    lines = r.stdout.decode("utf-8", "replace").split("\n")
    if not re.fullmatch(r"-?[0-9]+", lines[0]):
        return None
    return lines[0], lines[1:]


def clip_data(t, most, count, board, deadline, out):
    """The bytes of type 't' to 'out', when the change count is still 'count' (of the types call):
    the exit status of osascript (0 done, 3 over 'most', 4 none, 5 the clipboard changed), or None."""
    r = pasteboard(["data", t, str(most), count, board], deadline, stdout=out)
    return None if r is None else r.returncode


def clip_pick(types):
    """The type to read ("tiff" for a TIFF that becomes a PNG), "type" for another image, or None."""
    for t in DIRECT:
        if t in types:
            return t
    # A file copied in Finder brings its icon as a TIFF: that is not the image.
    if TIFF in types and "public.file-url" not in types:
        return TIFF
    return "type" if any(t in OTHER for t in types) else None


def tiff_to_png(fd, count, board, mx, deadline):
    """The clipboard's TIFF (as a macOS screenshot copy holds) as a PNG in the part file 'fd':
    "" when done, else the word of the refusal."""
    with tempfile.TemporaryDirectory(prefix="herdr-chat-") as tmp:
        src, out = os.path.join(tmp, "clip.tiff"), os.path.join(tmp, "clip.png")
        with open(src, "xb") as f:
            rc = clip_data(TIFF, TIFF_MAX, count, board, deadline, f)
        if rc == 3:
            return "big"
        if rc != 0:
            return "fail"
        with open(src, "rb") as f:
            head = f.read(4)
        if head not in (b"II*\x00", b"MM\x00*"):
            return "type"
        seen = tool(["sips", "-g", "pixelWidth", "-g", "pixelHeight", src], left(deadline, 5))
        if seen is None:
            return "nodecoder"
        seen = props(seen) if seen else {}
        w, h = seen.get("pixelWidth", ""), seen.get("pixelHeight", "")
        if not (w.isdigit() and h.isdigit() and fits(int(w), int(h))):
            return "bad"
        if tool(["sips", "-s", "format", "png", src, "--out", out], left(deadline, 15)) is False:
            return "bad"
        with open(out, "rb") as f:
            data = f.read(mx + 1)
    if len(data) > mx:
        return "big"
    write_all(fd, data)
    return ""


def op_keep(home, how, stem, mx, ms, src, board=""):
    try:
        d = checked_dir(home)
    except Unsafe:
        say("unsafe")
        return
    if not own_name(stem) or not (mx + ms).isdigit():
        say("fail")
        return
    mx = int(mx)
    deadline = STARTED + 25
    t = count = None
    if how == "clip":
        count, types = clip_types(board, deadline) or (None, [])
        t = clip_pick(types)
        if t is None or t == "type":
            say(t or "none")
            return
    else:
        try:
            sfd = os.open(src, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
        except OSError:
            say("fail")
            return
        if not stat.S_ISREG(os.fstat(sfd).st_mode):
            os.close(sfd)
            say("fail")
            return
    part, fd = new_part(d, ms)
    result = ("fail",)
    try:
        result = keep_part(d, part, fd, how, t, count, sfd if how != "clip" else None, board, stem, mx, deadline)
    finally:
        # Also after an error: no part file stays.
        os.close(fd)
        if result[0] != "kept":
            drop(d, part)
    say(*result)


def keep_part(d, part, fd, how, t, count, sfd, board, stem, mx, deadline):
    # A clipboard that changed after its types were read (exit 5) gives "fail": nothing is kept.
    if how == "clip" and t == TIFF:
        word = tiff_to_png(fd, count, board, mx, deadline)
        if word:
            return (word,)
    elif how == "clip":
        rc = clip_data(t, mx, count, board, deadline, fd)
        if rc == 3:
            return ("big",)
        if rc != 0:
            return ("fail",)
    else:
        data = read_most(sfd, mx)
        os.close(sfd)
        if len(data) > mx:
            return ("big",)
        write_all(fd, data)
    st = os.fstat(fd)
    if st.st_size > mx:
        return ("big",)
    if st.st_size == 0:
        return ("fail",)
    data = read_most(fd, mx)
    magic = data[:12].hex()
    t = type_of(magic)
    if t is None:
        return ("type",)
    got = decode(data, t[0], t[1], deadline)
    if got == "nodecoder":
        return ("nodecoder",)
    if got is None:
        return ("bad",)
    total = hashlib.sha256(data).hexdigest()
    before = content(st)
    now = entry(d, part)
    if len(data) != st.st_size or now is None or not same(now, st) or content(now) != before:
        return ("fail",)
    name = "%s.%s" % (stem, {"png": "png", "jpeg": "jpg", "gif": "gif", "webp": "webp"}[t[0]])
    try:
        # Exclusive: any entry at the final name (a file, a folder, a link) refuses it.
        os.link(part, name, src_dir_fd=d, dst_dir_fd=d, follow_symlinks=False)
    except OSError:
        return ("fail",)
    final = entry(d, name)
    if final is None or not stat.S_ISREG(final.st_mode) or not same(final, st):
        return ("fail",)
    drop(d, part)
    # The identity after the unlink of the part name, which moves the change time.
    final = entry(d, name)
    if final is None or content(final) != before:
        drop(d, name)
        return ("fail",)
    return ("kept", str(st.st_size), magic, name, str(got[0]), str(got[1]), total, ident(final))


def op_clip(board=""):
    _, types = clip_types(board, STARTED + 10) or (None, [])
    say("yes" if clip_pick(types) is not None else "no")


OPS = {"open": op_open, "remove": op_remove, "verify": op_verify, "read": op_read,
       "write": op_write, "keep": op_keep, "clip": op_clip}

if __name__ == "__main__":
    try:
        OPS[sys.argv[1]](*sys.argv[2:])
    except Unsafe:
        say("unsafe")
    except Exception:
        sys.exit(1)
`;
