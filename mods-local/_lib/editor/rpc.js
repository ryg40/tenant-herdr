// rpc.js: one command to the Neovim of a space. Pure (no import of "herdr"): the caller
// gives exec(), so Node tests load this file.
//
// `nvim --server <socket> --remote-expr <expr>` evaluates a Vimscript expression in the editor. The
// request goes in as JSON in hexadecimal digits, so no part of a path or of a comment is ever read as code.

/** A command that takes longer than this, in ms, gives `{ error: "busy" }`: Neovim waits for a key. */
export const RPC_TIMEOUT_MS = 2_000;
export const BUSY = "busy";
/** Max `--remote-expr` length (ASCII bytes) before passing text through a private 0600 file. */
export const MAX_INLINE_EXPR_BYTES = 96 * 1024;
/** Host `writeTextFile` byte limit (`src/mod_files.rs`) for private transfer files. */
export const MAX_TRANSFER_BYTES = 1024 * 1024;

const NON_ASCII_RE = /[^\x00-\x7f]/;

function utf8ByteLength(text) {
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

/** The UTF-8 bytes of `text` in lowercase hexadecimal digits. */
export function hexOf(text) {
  return encodeURIComponent(text).replace(/%([0-9A-F]{2})|[^%]/g, (char, byte) =>
    byte ? byte.toLowerCase() : char.charCodeAt(0).toString(16).padStart(2, "0"));
}

/** The expression that runs `request` (`{ op, ... }`) in the editor. */
export function remoteExpr(request) {
  return `v:lua.require'tenant_editor.rpc'.call('${hexOf(JSON.stringify(request))}')`;
}

const firstLine = (text) => String(text ?? "").trim().split(/\r?\n/)[0].trim();
const failed = (error) => ({ error: error || "Neovim gave no reply" });

/** The reply of the editor from the result of exec(): `{ ok: true, ... }` or `{ error }`. */
export function replyOf(result) {
  if (result?.code !== 0) return failed(firstLine(result?.stderr) || firstLine(result?.stdout));
  let reply;
  try { reply = JSON.parse(String(result.stdout ?? "")); } catch { return failed(firstLine(result.stdout)); }
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return failed("");
  if (reply.error !== undefined) return failed(String(reply.error));
  return reply.ok === true ? reply : failed("");
}

// exec() of the app rejects with "<program> took longer than <n> s and was stopped".
const timedOut = (error) => /took longer than/.test(String(error?.message ?? error));

let transferSeq = 0;

const MK_XFER_DIR_PY = `
import json, os, stat, sys
run_dir, name = sys.argv[1], sys.argv[2]
if not os.path.isabs(run_dir) or "/" in name or name in ("", ".", ".."):
    sys.stderr.write("invalid transfer path\\n")
    sys.exit(2)
ls = os.lstat(run_dir)
if stat.S_ISLNK(ls.st_mode) or not stat.S_ISDIR(ls.st_mode):
    sys.stderr.write("runtime folder is not a non-symlink directory\\n")
    sys.exit(3)
if hasattr(os, "getuid") and ls.st_uid != os.getuid():
    sys.stderr.write("runtime folder belongs to another user\\n")
    sys.exit(4)
xfer = os.path.join(run_dir, name)
os.mkdir(xfer, 0o700)
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_DIRECTORY", 0)
dfd = os.open(xfer, flags)
try:
    os.fchmod(dfd, 0o700)
    st = os.fstat(dfd)
    xls = os.lstat(xfer)
    if (st.st_mode & 0o777) != 0o700 or xls.st_dev != st.st_dev or xls.st_ino != st.st_ino:
        sys.stderr.write("transfer folder failed verification\\n")
        sys.exit(5)
    print(json.dumps({"dir": xfer, "dev": st.st_dev, "ino": st.st_ino}))
finally:
    os.close(dfd)
`.trim();

const LOCK_XFER_FILE_PY = `
import json, os, stat, sys
path = sys.argv[1]
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
fd = os.open(path, flags)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        sys.stderr.write("transfer file is not a regular file\\n")
        sys.exit(2)
    if st.st_nlink != 1:
        sys.stderr.write("transfer file has multiple hard links\\n")
        sys.exit(3)
    if hasattr(os, "getuid") and st.st_uid != os.getuid():
        sys.stderr.write("transfer file belongs to another user\\n")
        sys.exit(4)
    os.fchmod(fd, 0o600)
    st2 = os.fstat(fd)
    ls = os.lstat(path)
    if (st2.st_mode & 0o777) != 0o600 or ls.st_dev != st2.st_dev or ls.st_ino != st2.st_ino:
        sys.stderr.write("transfer file changed during lockdown\\n")
        sys.exit(5)
    print(json.dumps({"dev": st2.st_dev, "ino": st2.st_ino}))
finally:
    os.close(fd)
`.trim();

const CLEAN_XFER_PY = `
import errno, os, stat, sys
xfer_dir, file_path, exp_dev, exp_ino, dir_dev, dir_ino = sys.argv[1:7]
if exp_dev != "" and exp_ino != "":
    want_dev, want_ino = int(exp_dev), int(exp_ino)
    try:
        ls = os.lstat(file_path)
    except FileNotFoundError:
        ls = None
    if ls is not None and not stat.S_ISLNK(ls.st_mode) and stat.S_ISREG(ls.st_mode) and ls.st_dev == want_dev and ls.st_ino == want_ino:
        try:
            os.unlink(file_path)
        except FileNotFoundError:
            pass
if dir_dev != "" and dir_ino != "":
    want_ddev, want_dino = int(dir_dev), int(dir_ino)
    try:
        dls = os.lstat(xfer_dir)
    except FileNotFoundError:
        dls = None
    if dls is not None and not stat.S_ISLNK(dls.st_mode) and stat.S_ISDIR(dls.st_mode) and dls.st_dev == want_ddev and dls.st_ino == want_dino:
        try:
            os.rmdir(xfer_dir)
        except OSError as err:
            if err.errno not in (errno.ENOENT, errno.ENOTEMPTY):
                raise
`.trim();

function parseIdentity(stdout) {
  let info;
  try { info = JSON.parse(String(stdout ?? "")); } catch { return null; }
  if (!info || typeof info !== "object" || Array.isArray(info)) return null;
  if (!Number.isSafeInteger(info.dev) || !Number.isSafeInteger(info.ino)) return null;
  return { dev: info.dev, ino: info.ino };
}

/**
 * Sends an RPC op carrying `text` (such as `{ op: "insert" }`).
 * Small payloads go inline as `{ op, ...args, text }`; payloads whose hex-encoded expression
 * exceeds `maxExprBytes` (staying safely below Linux's 128 KiB `MAX_ARG_STRLEN`) go through
 * a one-shot `0700` transfer directory and an exclusive (`create_new`) `0600` file inside
 * `runDir`, unlinked in `finally` only if `(dev, ino)` still matches.
 */
export async function callWithText({
  call,
  execFn,
  writeTextFile,
  runDir,
  op,
  text,
  args = {},
  maxExprBytes = MAX_INLINE_EXPR_BYTES,
}) {
  if (typeof text !== "string") return failed("Missing text");
  if (utf8ByteLength(text) > MAX_TRANSFER_BYTES) {
    return failed("Text exceeds the 1 MiB transfer limit");
  }
  const inlineReq = { ...args, op, text };
  if (remoteExpr(inlineReq).length <= maxExprBytes) {
    return call(inlineReq);
  }
  if (typeof runDir !== "string" || !runDir.startsWith("/") || /[\0\r\n]/.test(runDir)) {
    return failed("Missing runtime folder for large transfer");
  }
  const cleanRunDir = runDir.replace(/\/+$/, "") || "/";
  transferSeq = (transferSeq + 1) % 1_000_000;
  const rand = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  const dirName = `.rpc-xfer-${Date.now()}-${transferSeq}-${rand}`;
  const xferDir = `${cleanRunDir}/${dirName}`;
  const filePath = `${xferDir}/payload.txt`;

  let dirIdentity = null;
  let fileIdentity = null;
  try {
    const mk = await execFn("python3", ["-I", "-c", MK_XFER_DIR_PY, cleanRunDir, dirName]);
    if (mk?.code !== 0) {
      return failed(firstLine(mk?.stderr) || "Cannot create private transfer folder");
    }
    dirIdentity = parseIdentity(mk.stdout);
    if (!dirIdentity) {
      return failed("Invalid transfer folder identity");
    }

    // Passing `expected = null` uses Rust's `create_new(true)` (O_CREAT | O_EXCL) without symlink following.
    await writeTextFile(filePath, text, null);

    const locked = await execFn("python3", ["-I", "-c", LOCK_XFER_FILE_PY, filePath]);
    if (locked?.code !== 0) {
      return failed(firstLine(locked?.stderr) || "Cannot lock down private transfer file");
    }
    fileIdentity = parseIdentity(locked.stdout);
    if (!fileIdentity) {
      return failed("Invalid transfer file identity");
    }

    return await call({ ...args, op, file: filePath });
  } catch (error) {
    return failed(firstLine(error?.message ?? error) || "Cannot write private transfer file");
  } finally {
    if (dirIdentity || fileIdentity) {
      await execFn("python3", [
        "-I",
        "-c",
        CLEAN_XFER_PY,
        xferDir,
        filePath,
        fileIdentity ? String(fileIdentity.dev) : "",
        fileIdentity ? String(fileIdentity.ino) : "",
        dirIdentity ? String(dirIdentity.dev) : "",
        dirIdentity ? String(dirIdentity.ino) : "",
      ]).catch(() => {});
    }
  }
}

/**
 * The commands to the editors. `execFn`: exec() of "herdr". `socketOf(key)`: the socket of the
 * editor of a space key, or null. `nvim()`: the Neovim program that talks to it. No call rejects.
 *
 * `call(key, { op, ... })`  the reply of the editor, `{ ok: true, ... }` or `{ error }`
 * `answers(key)`            true when a program listens at the socket, also one that is busy
 */
export function createRpc({ execFn, socketOf, nvim = () => "nvim", timeout = RPC_TIMEOUT_MS }) {
  const remote = (socket, expr) => execFn(nvim(), ["--server", socket, "--remote-expr", expr], { timeout });
  return {
    async call(key, request) {
      const socket = socketOf(key);
      if (!socket) return failed("No editor");
      try {
        return replyOf(await remote(socket, remoteExpr(request)));
      } catch (error) {
        return failed(timedOut(error) ? BUSY : firstLine(error?.message ?? error));
      }
    },
    async answers(key) {
      const socket = socketOf(key);
      if (!socket) return false;
      try {
        return (await remote(socket, "1")).code === 0;
      } catch (error) {
        return timedOut(error);
      }
    },
  };
}
