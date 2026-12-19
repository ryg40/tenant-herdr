// run-files.js: shared descriptor-relative private 0700/0600 run-directory, stop-file,
// packet-file, bounded tree-listing, and large-result helpers used by Mini chat (chat.js)
// and Enhance (enhance.js). No direct import of "herdr" or "gpui-kit": callers inject
// host `exec`, `readTextFile`, and `writeTextFile` so Node tests load this module directly.

export const CHAT_HELPER_ACTIONS = Object.freeze({
  CREATE_STAGE: "chat-create-stage",
  CLEAN_STAGE: "chat-clean-stage",
  COMMIT_RUN_DIR: "chat-commit-run-dir",
  WRITE_STOP: "chat-write-stop",
  LIST_TREE: "chat-list-tree",
  READ_LARGE_RESULT: "chat-read-large-result",
});

export const RUN_HELPER_ACTIONS = Object.freeze({
  ...CHAT_HELPER_ACTIONS,
  WRITE_PACKET: "editor-write-packet",
  CHECK_STOP: "editor-check-stop",
  CREATE_RUN_DIR: "editor-create-run-dir",
  COMMIT_PART_DIR: "editor-commit-part-dir",
  WRITE_PLAN: "editor-write-plan",
  DISCOVER_RUN_PARTS: "editor-discover-run-parts",
  INSPECT_PART_ARTIFACTS: "editor-inspect-part-artifacts",
});

export const MAX_RESULT_READ_BYTES = 2 * 1024 * 1024;
export const PROMPT_CHUNK_BYTES = 512 * 1024;
const TREE_MAX_DEPTH = 3;
const TREE_TIMEOUT_MS = 3_000;

export const firstLine = (text) => String(text ?? "").trim().split(/\r?\n/)[0].trim();

export function parseJsonSafe(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const PY_OPEN_DIR_NOFOLLOW = `
def open_dir_nofollow(abs_path, label):
    if not isinstance(abs_path, str) or not os.path.isabs(abs_path) or "\\x00" in abs_path or "\\r" in abs_path or "\\n" in abs_path:
        sys.stderr.write(f"invalid {label}\\n")
        sys.exit(2)
    parts = [p for p in abs_path.split("/") if p]
    if any(p in (".", "..") for p in parts):
        sys.stderr.write(f"invalid {label} segments\\n")
        sys.exit(2)
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
    cur_fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in parts:
            try:
                next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            except OSError as exc:
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    sys.stderr.write(f"refusing symlink or non-directory component: {part}\\n")
                    sys.exit(5)
                raise
            os.close(cur_fd)
            cur_fd = next_fd
        st = os.fstat(cur_fd)
        if not stat.S_ISDIR(st.st_mode):
            sys.stderr.write(f"{label} is not a directory\\n")
            sys.exit(5)
    except Exception:
        os.close(cur_fd)
        raise
    return cur_fd, "/" + "/".join(parts)
`.trim();

const PY_PRIVATE_STAGE_HELPERS = `
def current_uid():
    if hasattr(os, "geteuid"):
        return os.geteuid()
    if hasattr(os, "getuid"):
        return os.getuid()
    return None

def require_private_runtime_dir(dfd, label):
    st = os.fstat(dfd)
    if not stat.S_ISDIR(st.st_mode):
        sys.stderr.write(f"{label} is not a directory\\n")
        sys.exit(6)
    uid = current_uid()
    if uid is not None and st.st_uid != uid:
        sys.stderr.write(f"{label} is not owned by the current user\\n")
        sys.exit(6)
    if (stat.S_IMODE(st.st_mode) & 0o077) != 0:
        sys.stderr.write(f"{label} is not private\\n")
        sys.exit(6)
    return st

def verify_stage_fd(sfd, exp_dev, exp_ino):
    st = os.fstat(sfd)
    if not stat.S_ISDIR(st.st_mode) or st.st_dev != exp_dev or st.st_ino != exp_ino:
        sys.stderr.write("staging dir identity mismatch\\n")
        sys.exit(7)
    uid = current_uid()
    if uid is not None and st.st_uid != uid:
        sys.stderr.write("staging dir is not owned by the current user\\n")
        sys.exit(7)
    if (stat.S_IMODE(st.st_mode) & 0o777) != 0o700:
        sys.stderr.write("staging dir is not private 0700\\n")
        sys.exit(7)
    return st

def rmdir_verified_stage(parent_fd, stage_name, exp_dev, exp_ino):
    try:
        lst = os.lstat(stage_name, dir_fd=parent_fd)
    except OSError:
        return
    uid = current_uid()
    if (
        not stat.S_ISLNK(lst.st_mode)
        and stat.S_ISDIR(lst.st_mode)
        and lst.st_dev == exp_dev
        and lst.st_ino == exp_ino
        and (uid is None or lst.st_uid == uid)
        and (stat.S_IMODE(lst.st_mode) & 0o777) == 0o700
    ):
        try:
            os.rmdir(stage_name, dir_fd=parent_fd)
        except OSError:
            pass

def unlink_verified_tmp(dfd, name, exp_dev, exp_ino):
    if dfd is None or not name or exp_dev is None or exp_ino is None:
        return
    try:
        lst = os.lstat(name, dir_fd=dfd)
    except OSError:
        return
    u = current_uid()
    if (
        not stat.S_ISLNK(lst.st_mode)
        and stat.S_ISREG(lst.st_mode)
        and lst.st_dev == exp_dev
        and lst.st_ino == exp_ino
        and (u is None or lst.st_uid == u)
        and stat.S_IMODE(lst.st_mode) == 0o600
    ):
        try:
            os.unlink(name, dir_fd=dfd)
        except OSError:
            pass
`.trim();

export const CREATE_STAGE_PY = `
import errno, json, os, stat, sys

os.umask(0o077)
${PY_OPEN_DIR_NOFOLLOW}
${PY_PRIVATE_STAGE_HELPERS}

action, base_dir, stage_name = sys.argv[1], sys.argv[2], sys.argv[3]
if action != "${CHAT_HELPER_ACTIONS.CREATE_STAGE}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
if not base_dir or not os.path.isabs(base_dir) or "\\x00" in base_dir or "\\r" in base_dir or "\\n" in base_dir:
    sys.stderr.write("runtime folder must be an absolute path\\n")
    sys.exit(2)
if "/" in stage_name or stage_name in ("", ".", ".."):
    sys.stderr.write("invalid stage_name\\n")
    sys.exit(2)

base_clean = base_dir.rstrip("/") or "/"
try:
    bls = os.lstat(base_clean)
except OSError as exc:
    sys.stderr.write(f"runtime folder unavailable: {exc}\\n")
    sys.exit(6)
if stat.S_ISLNK(bls.st_mode) or not stat.S_ISDIR(bls.st_mode):
    sys.stderr.write("runtime folder is a symlink or not a directory\\n")
    sys.exit(5)

real_base = os.path.realpath(base_clean)
base_fd, canonical_base = open_dir_nofollow(real_base, "runtime folder")
dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
sfd = None
stage_verified = False
stage_dev = None
stage_ino = None
try:
    require_private_runtime_dir(base_fd, "runtime folder")
    os.mkdir(stage_name, 0o700, dir_fd=base_fd)
    try:
        sfd = os.open(stage_name, dir_flags, dir_fd=base_fd)
        os.fchmod(sfd, 0o700)
        st = os.fstat(sfd)
        uid = current_uid()
        if not stat.S_ISDIR(st.st_mode) or (stat.S_IMODE(st.st_mode) & 0o777) != 0o700:
            sys.stderr.write("failed verifying private staging dir\\n")
            sys.exit(6)
        if uid is not None and st.st_uid != uid:
            sys.stderr.write("staging dir is not owned by the current user\\n")
            sys.exit(6)
        stage_verified = True
        stage_dev = st.st_dev
        stage_ino = st.st_ino
        print(json.dumps({
            "stage_dir": os.path.join(canonical_base, stage_name),
            "dev": st.st_dev,
            "ino": st.st_ino,
        }))
    except BaseException:
        if sfd is not None:
            os.close(sfd)
            sfd = None
        if stage_verified:
            rmdir_verified_stage(base_fd, stage_name, stage_dev, stage_ino)
        raise
finally:
    if sfd is not None:
        os.close(sfd)
    os.close(base_fd)
`.trim();

export const CLEAN_STAGE_PY = `
import errno, os, stat, sys

${PY_OPEN_DIR_NOFOLLOW}
${PY_PRIVATE_STAGE_HELPERS}

action, stage_dir, exp_dev_s, exp_ino_s, chunk_count_s = sys.argv[1:6]
part_prefix = sys.argv[6] if len(sys.argv) > 6 else "prompt"
if action != "${CHAT_HELPER_ACTIONS.CLEAN_STAGE}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
if part_prefix not in ("prompt", "packet", "plan"):
    sys.stderr.write("invalid part_prefix\\n")
    sys.exit(2)
exp_dev, exp_ino, chunk_count = int(exp_dev_s), int(exp_ino_s), int(chunk_count_s)
stage_clean = stage_dir.rstrip("/")
parent = os.path.dirname(stage_clean)
base = os.path.basename(stage_clean)
if not parent or not os.path.isabs(parent) or not base or "/" in base or base in (".", ".."):
    sys.stderr.write("invalid stage_dir\\n")
    sys.exit(2)

dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
pfd, _ = open_dir_nofollow(parent, "runtime folder")
sfd = None
stage_verified = False
try:
    require_private_runtime_dir(pfd, "runtime folder")
    try:
        sfd = os.open(base, dir_flags, dir_fd=pfd)
    except FileNotFoundError:
        sys.exit(0)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            sys.stderr.write("staging dir is a symlink or non-directory\\n")
            sys.exit(7)
        raise
    verify_stage_fd(sfd, exp_dev, exp_ino)
    stage_verified = True
finally:
    if stage_verified and sfd is not None:
        names = (["req.json"] if part_prefix == "prompt" else []) + [
            f"{part_prefix}.part.{i:03d}" for i in range(max(0, chunk_count))
        ]
        for name in names:
            try:
                os.unlink(name, dir_fd=sfd)
            except FileNotFoundError:
                pass
    if sfd is not None:
        os.close(sfd)
        sfd = None
    if stage_verified:
        rmdir_verified_stage(pfd, base, exp_dev, exp_ino)
    os.close(pfd)
`.trim();

export const COMMIT_RUN_DIR_PY = `
import errno, json, os, re, stat, sys

os.umask(0o077)
${PY_OPEN_DIR_NOFOLLOW}
${PY_PRIVATE_STAGE_HELPERS}

action, scratch_dir, cwd, run_id, stage_dir, stage_dev_s, stage_ino_s, chunk_count_s = sys.argv[1:9]
if action != "${CHAT_HELPER_ACTIONS.COMMIT_RUN_DIR}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
stage_dev = int(stage_dev_s)
stage_ino = int(stage_ino_s)
chunk_count = int(chunk_count_s)

if not os.path.isabs(scratch_dir) or not os.path.isabs(cwd):
    sys.stderr.write("scratchDir and cwd must be absolute paths\\n")
    sys.exit(2)
if not re.match(r"^[A-Za-z0-9._-]{1,80}$", run_id) or run_id in (".", ".."):
    sys.stderr.write("invalid run_id\\n")
    sys.exit(2)
if chunk_count < 1 or chunk_count > 64:
    sys.stderr.write("invalid chunk_count\\n")
    sys.exit(2)

dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
read_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
write_excl_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)

MAX_REQ_BYTES = 256 * 1024
MAX_PROMPT_BYTES = 4 * 1024 * 1024

def read_staged_file(dfd, name, max_bytes):
    fd = os.open(name, read_flags, dir_fd=dfd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            sys.stderr.write(f"staged file is not a regular single-link file: {name}\\n")
            sys.exit(7)
        uid = current_uid()
        if uid is not None and st.st_uid != uid:
            sys.stderr.write(f"staged file is not owned by the current user: {name}\\n")
            sys.exit(7)
        chunks = []
        total = 0
        while True:
            buf = os.read(fd, 65536)
            if not buf:
                break
            total += len(buf)
            if total > max_bytes:
                sys.stderr.write(f"staged file exceeds size limit: {name}\\n")
                sys.exit(7)
            chunks.append(buf)
        return b"".join(chunks)
    finally:
        os.close(fd)

def open_child_dir(parent_fd, name, mode, *, exclusive=False, require_private=False, reject_world_writable=False):
    if exclusive:
        os.mkdir(name, mode, dir_fd=parent_fd)
    else:
        try:
            os.mkdir(name, mode, dir_fd=parent_fd)
        except FileExistsError:
            pass
    try:
        fd = os.open(name, dir_flags, dir_fd=parent_fd)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            sys.stderr.write(f"refusing symlink or non-directory component: {name}\\n")
            sys.exit(5)
        raise
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode):
            sys.stderr.write(f"{name} is not a directory\\n")
            sys.exit(5)
        if require_private or reject_world_writable:
            uid = current_uid()
            if uid is not None and st.st_uid != uid:
                sys.stderr.write(f"{name} directory is not owned by the current user\\n")
                sys.exit(6)
        if reject_world_writable and (stat.S_IMODE(st.st_mode) & 0o002) != 0:
            sys.stderr.write(f"{name} directory must not be world-writable\\n")
            sys.exit(6)
        if require_private:
            os.fchmod(fd, 0o700)
            st2 = os.fstat(fd)
            if (stat.S_IMODE(st2.st_mode) & 0o077) != 0:
                sys.stderr.write(f"cannot set private mode 0700 on {name}\\n")
                sys.exit(6)
    except BaseException:
        os.close(fd)
        raise
    return fd

def write_private_exclusive(dfd, name, data, created_list):
    fd = os.open(name, write_excl_flags, 0o600, dir_fd=dfd)
    created_list.append(name)
    try:
        os.fchmod(fd, 0o600)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            raise OSError(f"{name} is not a regular file")
        uid = current_uid()
        if uid is not None and st.st_uid != uid:
            raise OSError(f"{name} is not owned by the current user")
        if stat.S_IMODE(st.st_mode) != 0o600:
            raise OSError(f"failed setting mode 0600 on {name}")
        view = memoryview(data)
        written = 0
        while written < len(view):
            n = os.write(fd, view[written:])
            if n <= 0:
                raise OSError("short write")
            written += n
    finally:
        os.close(fd)

# 1. Read staged payload from verified 0700 staging directory under a verified private runtime parent.
stage_clean = stage_dir.rstrip("/")
stage_parent = os.path.dirname(stage_clean)
stage_base = os.path.basename(stage_clean)
if not stage_parent or not os.path.isabs(stage_parent) or not stage_base or "/" in stage_base or stage_base in (".", ".."):
    sys.stderr.write("invalid stage_dir\\n")
    sys.exit(2)
stage_pfd, _ = open_dir_nofollow(stage_parent, "runtime folder")
stage_fd = None
stage_verified = False
req_bytes = b""
prompt_bytes = b""
try:
    require_private_runtime_dir(stage_pfd, "runtime folder")
    try:
        stage_fd = os.open(stage_base, dir_flags, dir_fd=stage_pfd)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            sys.stderr.write("staging dir is a symlink or non-directory\\n")
            sys.exit(7)
        raise
    verify_stage_fd(stage_fd, stage_dev, stage_ino)
    stage_verified = True
    req_bytes = read_staged_file(stage_fd, "req.json", MAX_REQ_BYTES)
    prompt_parts = []
    prompt_total = 0
    for idx in range(chunk_count):
        part = read_staged_file(stage_fd, f"prompt.part.{idx:03d}", MAX_PROMPT_BYTES - prompt_total)
        prompt_total += len(part)
        prompt_parts.append(part)
    prompt_bytes = b"".join(prompt_parts)
finally:
    if stage_verified and stage_fd is not None:
        for name in ["req.json"] + [f"prompt.part.{i:03d}" for i in range(chunk_count)]:
            try:
                os.unlink(name, dir_fd=stage_fd)
            except FileNotFoundError:
                pass
    if stage_fd is not None:
        os.close(stage_fd)
        stage_fd = None
    if stage_verified:
        rmdir_verified_stage(stage_pfd, stage_base, stage_dev, stage_ino)
    os.close(stage_pfd)

# 2. Verify cwd and scratch_dir via ancestor-by-ancestor O_NOFOLLOW traversal from /.
if not os.path.exists(scratch_dir):
    os.makedirs(scratch_dir, exist_ok=True)
real_scratch = os.path.realpath(scratch_dir)
if not os.path.isdir(real_scratch):
    sys.stderr.write("scratch folder is not a directory\\n")
    sys.exit(3)

real_cwd = os.path.realpath(cwd)
if not os.path.isdir(real_cwd):
    sys.stderr.write("workspace folder is not a directory\\n")
    sys.exit(4)
cwd_fd, canonical_cwd = open_dir_nofollow(real_cwd, "cwd")
os.close(cwd_fd)

# Inject canonical cwd into request JSON cleanly as data.
req_obj = json.loads(req_bytes.decode("utf-8"))
req_obj["cwd"] = canonical_cwd
final_req_bytes = (json.dumps(req_obj, indent=2) + "\\n").encode("utf-8")

# 3. Create packets/.runs/<run_id> and write 0600 files relative to the single open run_fd.
root_fd, canonical_scratch = open_dir_nofollow(real_scratch, "scratch_dir")
packets_fd = runs_fd = run_fd = None
created_run_dir = False
created_files = []
try:
    packets_fd = open_child_dir(root_fd, "packets", 0o755, reject_world_writable=True)
    runs_fd = open_child_dir(packets_fd, ".runs", 0o700, require_private=True)
    run_fd = open_child_dir(runs_fd, run_id, 0o700, exclusive=True, require_private=True)
    created_run_dir = True

    write_private_exclusive(run_fd, "request.json", final_req_bytes, created_files)
    write_private_exclusive(run_fd, "prompt.txt", prompt_bytes, created_files)

    rst = os.fstat(run_fd)
    run_dir = os.path.join(canonical_scratch, "packets", ".runs", run_id)
    print(json.dumps({
        "run_dir": run_dir,
        "dev": rst.st_dev,
        "ino": rst.st_ino,
        "cwd": canonical_cwd,
    }))
except BaseException:
    if run_fd is not None:
        for fname in created_files:
            try:
                os.unlink(fname, dir_fd=run_fd)
            except OSError:
                pass
        os.close(run_fd)
        run_fd = None
    if created_run_dir and runs_fd is not None:
        try:
            os.rmdir(run_id, dir_fd=runs_fd)
        except OSError:
            pass
    raise
finally:
    for fd in (run_fd, runs_fd, packets_fd, root_fd):
        if fd is not None:
            os.close(fd)
`.trim();

export const WRITE_STOP_FILE_PY = `
import errno, os, stat, sys

os.umask(0o077)
${PY_OPEN_DIR_NOFOLLOW}

action = sys.argv[1]
if action != "${CHAT_HELPER_ACTIONS.WRITE_STOP}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
run_dir = sys.argv[2]
exp_dev = sys.argv[3] if len(sys.argv) > 3 else ""
exp_ino = sys.argv[4] if len(sys.argv) > 4 else ""

dfd, _ = open_dir_nofollow(run_dir, "run_dir")
try:
    dst = os.fstat(dfd)
    if hasattr(os, "geteuid") and dst.st_uid != os.geteuid():
        sys.stderr.write("run_dir is not owned by the current user\\n")
        sys.exit(2)
    if (stat.S_IMODE(dst.st_mode) & 0o077) != 0:
        sys.stderr.write("run_dir is not private\\n")
        sys.exit(3)
    if exp_dev != "" and exp_ino != "":
        if dst.st_dev != int(exp_dev) or dst.st_ino != int(exp_ino):
            sys.stderr.write("run_dir identity changed\\n")
            sys.exit(6)

    excl_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    reopen_flags = os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    created_new = False
    try:
        fd = os.open("stop", excl_flags, 0o600, dir_fd=dfd)
        created_new = True
    except FileExistsError:
        try:
            fd = os.open("stop", reopen_flags, 0o600, dir_fd=dfd)
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                sys.stderr.write("refusing symlink: stop\\n")
                sys.exit(4)
            raise

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            sys.stderr.write("stop is not a private regular file\\n")
            sys.exit(4)
        if hasattr(os, "geteuid") and st.st_uid != os.geteuid():
            sys.stderr.write("stop is not owned by the current user\\n")
            sys.exit(5)
        os.fchmod(fd, 0o600)
        st2 = os.fstat(fd)
        if stat.S_IMODE(st2.st_mode) != 0o600:
            sys.stderr.write("cannot set mode 0600 on stop\\n")
            sys.exit(5)
        payload = b"stop\\n"
        written = 0
        while written < len(payload):
            n = os.write(fd, payload[written:])
            if n <= 0:
                raise OSError("short write")
            written += n
    except BaseException:
        os.close(fd)
        fd = None
        if created_new:
            try:
                os.unlink("stop", dir_fd=dfd)
            except OSError:
                pass
        raise
    finally:
        if fd is not None:
            os.close(fd)
finally:
    os.close(dfd)
`.trim();

export const CHECK_STOP_FILE_PY = `
import errno, json, os, stat, sys

${PY_OPEN_DIR_NOFOLLOW}

action = sys.argv[1]
if action != "${RUN_HELPER_ACTIONS.CHECK_STOP}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
run_dir = sys.argv[2]
exp_dev = sys.argv[3] if len(sys.argv) > 3 else ""
exp_ino = sys.argv[4] if len(sys.argv) > 4 else ""

try:
    dfd, _ = open_dir_nofollow(run_dir, "run_dir")
except FileNotFoundError:
    print(json.dumps({"present": False}))
    sys.exit(0)
try:
    dst = os.fstat(dfd)
    if hasattr(os, "geteuid") and dst.st_uid != os.geteuid():
        sys.stderr.write("run_dir is not owned by the current user\\n")
        sys.exit(2)
    if (stat.S_IMODE(dst.st_mode) & 0o077) != 0:
        sys.stderr.write("run_dir is not private\\n")
        sys.exit(3)
    if exp_dev != "" and exp_ino != "":
        if dst.st_dev != int(exp_dev) or dst.st_ino != int(exp_ino):
            sys.stderr.write("run_dir identity changed\\n")
            sys.exit(6)

    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open("stop", flags, dir_fd=dfd)
    except FileNotFoundError:
        print(json.dumps({"present": False}))
        sys.exit(0)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            sys.stderr.write("refusing symlink: stop\\n")
            sys.exit(4)
        raise
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            sys.stderr.write("stop is not a private regular file\\n")
            sys.exit(4)
        if hasattr(os, "geteuid") and st.st_uid != os.geteuid():
            sys.stderr.write("stop is not owned by the current user\\n")
            sys.exit(5)
        if stat.S_IMODE(st.st_mode) != 0o600:
            sys.stderr.write("stop is not private\\n")
            sys.exit(5)
    finally:
        os.close(fd)
    print(json.dumps({"present": True}))
finally:
    os.close(dfd)
`.trim();

export const WRITE_PACKET_FILE_PY = `
import errno, json, os, re, secrets, stat, sys

os.umask(0o077)
${PY_OPEN_DIR_NOFOLLOW}
${PY_PRIVATE_STAGE_HELPERS}

action, scratch_dir, file_name, stage_dir, stage_dev_s, stage_ino_s, chunk_count_s = sys.argv[1:8]
allow_existing = (sys.argv[8] if len(sys.argv) > 8 else "0") == "1"
run_suffix = sys.argv[9] if len(sys.argv) > 9 else ""
if action != "${RUN_HELPER_ACTIONS.WRITE_PACKET}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
stage_dev = int(stage_dev_s)
stage_ino = int(stage_ino_s)
chunk_count = int(chunk_count_s)

if not os.path.isabs(scratch_dir) or "\\x00" in scratch_dir or "\\r" in scratch_dir or "\\n" in scratch_dir:
    sys.stderr.write("scratchDir must be an absolute path\\n")
    sys.exit(2)
if not re.match(r"^[a-z0-9][a-z0-9._-]{0,127}\\.md$", file_name) or "/" in file_name or file_name in (".", ".."):
    sys.stderr.write("invalid packet filename\\n")
    sys.exit(2)
if run_suffix and not re.match(r"^[a-z0-9]{1,24}$", run_suffix):
    sys.stderr.write("invalid run_suffix\\n")
    sys.exit(2)
if chunk_count < 1 or chunk_count > 64:
    sys.stderr.write("invalid chunk_count\\n")
    sys.exit(2)

dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
read_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
write_excl_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
MAX_PACKET_BYTES = 4 * 1024 * 1024

def read_staged_file(dfd, name, max_bytes):
    fd = os.open(name, read_flags, dir_fd=dfd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            sys.stderr.write(f"staged file is not a regular single-link file: {name}\\n")
            sys.exit(7)
        uid = current_uid()
        if uid is not None and st.st_uid != uid:
            sys.stderr.write(f"staged file is not owned by the current user: {name}\\n")
            sys.exit(7)
        chunks = []
        total = 0
        while True:
            buf = os.read(fd, 65536)
            if not buf:
                break
            total += len(buf)
            if total > max_bytes:
                sys.stderr.write(f"staged file exceeds size limit: {name}\\n")
                sys.exit(7)
            chunks.append(buf)
        return b"".join(chunks)
    finally:
        os.close(fd)

def build_candidates(preferred, suffix):
    out = [preferred]
    if not suffix:
        return out
    stem = preferred[:-3]
    base_max = max(1, 128 - len(suffix) - 4)
    base_stem = stem[:base_max].rstrip(".-_") or stem[:1]
    out.append(f"{base_stem}-{suffix}.md")
    for n in range(2, 65):
        num_s = str(n)
        n_max = max(1, 128 - len(suffix) - len(num_s) - 5)
        n_stem = stem[:n_max].rstrip(".-_") or stem[:1]
        out.append(f"{n_stem}-{suffix}-{num_s}.md")
    return out

# 1. Read staged packet chunks from verified 0700 stage dir under verified private runtime dir.
stage_clean = stage_dir.rstrip("/")
stage_parent = os.path.dirname(stage_clean)
stage_base = os.path.basename(stage_clean)
if not stage_parent or not os.path.isabs(stage_parent) or not stage_base or "/" in stage_base or stage_base in (".", ".."):
    sys.stderr.write("invalid stage_dir\\n")
    sys.exit(2)
stage_pfd, _ = open_dir_nofollow(stage_parent, "runtime folder")
stage_fd = None
stage_verified = False
packet_bytes = b""
try:
    require_private_runtime_dir(stage_pfd, "runtime folder")
    try:
        stage_fd = os.open(stage_base, dir_flags, dir_fd=stage_pfd)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            sys.stderr.write("staging dir is a symlink or non-directory\\n")
            sys.exit(7)
        raise
    verify_stage_fd(stage_fd, stage_dev, stage_ino)
    stage_verified = True
    parts = []
    total = 0
    for idx in range(chunk_count):
        part = read_staged_file(stage_fd, f"packet.part.{idx:03d}", MAX_PACKET_BYTES - total)
        total += len(part)
        parts.append(part)
    packet_bytes = b"".join(parts)
finally:
    if stage_verified and stage_fd is not None:
        for idx in range(chunk_count):
            try:
                os.unlink(f"packet.part.{idx:03d}", dir_fd=stage_fd)
            except FileNotFoundError:
                pass
    if stage_fd is not None:
        os.close(stage_fd)
        stage_fd = None
    if stage_verified:
        rmdir_verified_stage(stage_pfd, stage_base, stage_dev, stage_ino)
    os.close(stage_pfd)

# 2. Traverse <realpath(scratchDir)>/packets ancestor-by-ancestor with O_NOFOLLOW from /.
if not os.path.exists(scratch_dir):
    os.makedirs(scratch_dir, exist_ok=True)
real_scratch = os.path.realpath(scratch_dir)
if not os.path.isdir(real_scratch):
    sys.stderr.write("scratch folder is not a directory\\n")
    sys.exit(3)

root_fd, canonical_scratch = open_dir_nofollow(real_scratch, "scratch_dir")
packets_fd = None
tmp_name = None
tmp_dev = None
tmp_ino = None
try:
    try:
        os.mkdir("packets", 0o700, dir_fd=root_fd)
    except FileExistsError:
        pass
    try:
        packets_fd = os.open("packets", dir_flags, dir_fd=root_fd)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            sys.stderr.write("refusing symlink or non-directory component: packets\\n")
            sys.exit(5)
        raise
    pst = os.fstat(packets_fd)
    if not stat.S_ISDIR(pst.st_mode):
        sys.stderr.write("packets is not a directory\\n")
        sys.exit(5)
    uid = current_uid()
    if uid is not None and pst.st_uid != uid:
        sys.stderr.write("packets directory is not owned by the current user\\n")
        sys.exit(6)
    if (stat.S_IMODE(pst.st_mode) & 0o002) != 0:
        sys.stderr.write("packets directory must not be world-writable\\n")
        sys.exit(6)

    # 3. Write complete packet to a unique private 0600 temporary file inside verified packets_fd.
    tfd = None
    for _ in range(16):
        cand_tmp = f".packet.tmp.{os.getpid()}.{secrets.token_hex(8)}"
        try:
            tfd = os.open(cand_tmp, write_excl_flags, 0o600, dir_fd=packets_fd)
            tmp_name = cand_tmp
            break
        except FileExistsError:
            continue
    if tfd is None or tmp_name is None:
        sys.stderr.write("could not allocate temporary packet file\\n")
        sys.exit(7)
    try:
        os.fchmod(tfd, 0o600)
        tst = os.fstat(tfd)
        tmp_dev = tst.st_dev
        tmp_ino = tst.st_ino
        if not stat.S_ISREG(tst.st_mode) or tst.st_nlink != 1:
            raise OSError("temporary packet file is not a regular single-link file")
        if uid is not None and tst.st_uid != uid:
            raise OSError("temporary packet file is not owned by the current user")
        if stat.S_IMODE(tst.st_mode) != 0o600:
            raise OSError("failed setting mode 0600 on temporary packet file")
        view = memoryview(packet_bytes)
        written = 0
        while written < len(view):
            n = os.write(tfd, view[written:])
            if n <= 0:
                raise OSError("short write")
            written += n
        os.fsync(tfd)
    finally:
        os.close(tfd)

    # 4. Publish atomically without replacing any existing file via os.link on verified packets_fd.
    link_kwargs = {"src_dir_fd": packets_fd, "dst_dir_fd": packets_fd}
    if os.link in os.supports_follow_symlinks:
        link_kwargs["follow_symlinks"] = False

    def inspect_existing(name):
        try:
            rfd = os.open(name, read_flags, dir_fd=packets_fd)
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                return "symlink"
            if exc.errno == errno.ENOENT:
                return "missing"
            return "mismatch"
        try:
            est = os.fstat(rfd)
            if not stat.S_ISREG(est.st_mode) or est.st_nlink != 1:
                return "mismatch"
            if uid is not None and est.st_uid != uid:
                return "mismatch"
            if stat.S_IMODE(est.st_mode) != 0o600:
                return "mismatch"
            if est.st_size != len(packet_bytes):
                return "mismatch"
            chunks = []
            total = 0
            limit = len(packet_bytes) + 1
            while total < limit:
                buf = os.read(rfd, min(65536, limit - total))
                if not buf:
                    break
                chunks.append(buf)
                total += len(buf)
            return "match" if b"".join(chunks) == packet_bytes else "mismatch"
        finally:
            os.close(rfd)

    published = None
    for cand in build_candidates(file_name, run_suffix):
        try:
            os.link(tmp_name, cand, **link_kwargs)
            published = (cand, False)
            break
        except FileExistsError:
            status = inspect_existing(cand)
            if status == "symlink":
                sys.stderr.write("refusing symlink packet file\\n")
                sys.exit(5)
            if allow_existing and status == "match":
                published = (cand, True)
                break
            continue
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                sys.stderr.write("refusing symlink packet file\\n")
                sys.exit(5)
            raise

    if published is None:
        sys.stderr.write("packet file already exists\\n")
        sys.exit(8)

    final_name, existed = published
    packet_path = os.path.join(canonical_scratch, "packets", final_name)
    print(json.dumps({"packet_path": packet_path, "existed": existed}))
finally:
    unlink_verified_tmp(packets_fd, tmp_name, tmp_dev, tmp_ino)
    for fd in (packets_fd, root_fd):
        if fd is not None:
            os.close(fd)
`.trim();

export const LIST_TREE_PY = `
from collections import deque
import json, os, sys

action = sys.argv[1]
if action != "${CHAT_HELPER_ACTIONS.LIST_TREE}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
root = sys.argv[2]
max_entries = max(0, int(sys.argv[3]))
max_depth = max(1, int(sys.argv[4]))
SKIP = {".git", "node_modules", "target", "__pycache__", ".venv", ".mypy_cache", ".pytest_cache"}

if not os.path.isabs(root) or max_entries == 0:
    print(json.dumps({"entries": [], "truncated": False}))
    sys.exit(0)
real_root = os.path.realpath(root)
if not os.path.isdir(real_root):
    print(json.dumps({"entries": [], "truncated": False}))
    sys.exit(0)

entries = []
truncated = False
q = deque([("", real_root, 0)])
while q and not truncated:
    rel_prefix, abs_dir, depth = q.popleft()
    remaining = max_entries - len(entries)
    dirs = []
    files = []
    dir_truncated = False
    try:
        with os.scandir(abs_dir) as it:
            for entry in it:
                name = entry.name
                if name in SKIP:
                    continue
                if len(dirs) + len(files) >= remaining:
                    dir_truncated = True
                    break
                try:
                    is_dir = entry.is_dir(follow_symlinks=False)
                except OSError:
                    continue
                if is_dir:
                    dirs.append(name)
                else:
                    files.append(name)
    except OSError:
        continue
    dirs.sort()
    files.sort()
    for name in dirs:
        rel = f"{rel_prefix}{name}/"
        entries.append(rel)
        if not dir_truncated and depth + 1 < max_depth:
            q.append((rel, os.path.join(abs_dir, name), depth + 1))
    for name in files:
        entries.append(f"{rel_prefix}{name}")
    if dir_truncated:
        truncated = True
        break

print(json.dumps({"entries": entries, "truncated": truncated}))
`.trim();

export const READ_LARGE_RESULT_PY = `
import os, stat, sys

action = sys.argv[1]
if action != "${CHAT_HELPER_ACTIONS.READ_LARGE_RESULT}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
path = sys.argv[2]
max_bytes = int(sys.argv[3])
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
fd = os.open(path, flags)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        sys.stderr.write("result is not a regular file\\n")
        sys.exit(2)
    if hasattr(os, "geteuid") and st.st_uid != os.geteuid():
        sys.stderr.write("result is not owned by the current user\\n")
        sys.exit(3)
    chunks = []
    total = 0
    while total < max_bytes:
        chunk = os.read(fd, min(65536, max_bytes - total))
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
    sys.stdout.buffer.write(b"".join(chunks))
finally:
    os.close(fd)
`.trim();

export const CREATE_RUN_DIR_PY = `
import errno, json, os, re, stat, sys

os.umask(0o077)
${PY_OPEN_DIR_NOFOLLOW}
${PY_PRIVATE_STAGE_HELPERS}

action, scratch_dir, cwd, run_id = sys.argv[1:5]
if action != "${RUN_HELPER_ACTIONS.CREATE_RUN_DIR}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
if not os.path.isabs(scratch_dir) or not os.path.isabs(cwd):
    sys.stderr.write("scratchDir and cwd must be absolute paths\\n")
    sys.exit(2)
if not re.match(r"^[A-Za-z0-9._-]{1,80}$", run_id) or run_id in (".", ".."):
    sys.stderr.write("invalid run_id\\n")
    sys.exit(2)

dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)

def open_child_dir(parent_fd, name, mode, *, exclusive=False, require_private=False, reject_world_writable=False):
    if exclusive:
        os.mkdir(name, mode, dir_fd=parent_fd)
    else:
        try:
            os.mkdir(name, mode, dir_fd=parent_fd)
        except FileExistsError:
            pass
    try:
        fd = os.open(name, dir_flags, dir_fd=parent_fd)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            sys.stderr.write(f"refusing symlink or non-directory component: {name}\\n")
            sys.exit(5)
        raise
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode):
            sys.stderr.write(f"{name} is not a directory\\n")
            sys.exit(5)
        if require_private or reject_world_writable:
            uid = current_uid()
            if uid is not None and st.st_uid != uid:
                sys.stderr.write(f"{name} directory is not owned by the current user\\n")
                sys.exit(6)
        if reject_world_writable and (stat.S_IMODE(st.st_mode) & 0o002) != 0:
            sys.stderr.write(f"{name} directory must not be world-writable\\n")
            sys.exit(6)
        if require_private:
            os.fchmod(fd, 0o700)
            st2 = os.fstat(fd)
            if (stat.S_IMODE(st2.st_mode) & 0o077) != 0:
                sys.stderr.write(f"cannot set private mode 0700 on {name}\\n")
                sys.exit(6)
    except BaseException:
        os.close(fd)
        raise
    return fd

if not os.path.exists(scratch_dir):
    os.makedirs(scratch_dir, exist_ok=True)
real_scratch = os.path.realpath(scratch_dir)
if not os.path.isdir(real_scratch):
    sys.stderr.write("scratch folder is not a directory\\n")
    sys.exit(3)

real_cwd = os.path.realpath(cwd)
if not os.path.isdir(real_cwd):
    sys.stderr.write("workspace folder is not a directory\\n")
    sys.exit(4)
cwd_fd, canonical_cwd = open_dir_nofollow(real_cwd, "cwd")
os.close(cwd_fd)

root_fd, canonical_scratch = open_dir_nofollow(real_scratch, "scratch_dir")
packets_fd = runs_fd = run_fd = None
created_run_dir = False
try:
    packets_fd = open_child_dir(root_fd, "packets", 0o755, reject_world_writable=True)
    runs_fd = open_child_dir(packets_fd, ".runs", 0o700, require_private=True)
    run_fd = open_child_dir(runs_fd, run_id, 0o700, exclusive=True, require_private=True)
    created_run_dir = True
    rst = os.fstat(run_fd)
    run_dir = os.path.join(canonical_scratch, "packets", ".runs", run_id)
    print(json.dumps({
        "run_dir": run_dir,
        "dev": rst.st_dev,
        "ino": rst.st_ino,
        "cwd": canonical_cwd,
    }))
except BaseException:
    if run_fd is not None:
        os.close(run_fd)
        run_fd = None
    if created_run_dir and runs_fd is not None:
        try:
            os.rmdir(run_id, dir_fd=runs_fd)
        except OSError:
            pass
    raise
finally:
    for fd in (run_fd, runs_fd, packets_fd, root_fd):
        if fd is not None:
            os.close(fd)
`.trim();

export const COMMIT_PART_DIR_PY = `
import errno, json, os, secrets, stat, sys

os.umask(0o077)
${PY_OPEN_DIR_NOFOLLOW}
${PY_PRIVATE_STAGE_HELPERS}

action, run_dir, run_dev_s, run_ino_s, cwd, part_key, stage_dir, stage_dev_s, stage_ino_s, chunk_count_s = sys.argv[1:11]
if action != "${RUN_HELPER_ACTIONS.COMMIT_PART_DIR}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
stage_dev = int(stage_dev_s)
stage_ino = int(stage_ino_s)
chunk_count = int(chunk_count_s)

ALLOWED_PARTS = {"lead-plan", "gatherer-1", "gatherer-2", "gatherer-3", "lead-join"}
LAUNCHED_ARTIFACTS = ("state.json", "events.jsonl", "result.txt")
if part_key not in ALLOWED_PARTS:
    sys.stderr.write("invalid part_key\\n")
    sys.exit(2)
if not os.path.isabs(run_dir) or not os.path.isabs(cwd):
    sys.stderr.write("runDir and cwd must be absolute paths\\n")
    sys.exit(2)
if chunk_count < 1 or chunk_count > 64:
    sys.stderr.write("invalid chunk_count\\n")
    sys.exit(2)

dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
read_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
write_excl_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)

MAX_REQ_BYTES = 256 * 1024
MAX_PROMPT_BYTES = 4 * 1024 * 1024

def read_staged_file(dfd, name, max_bytes):
    fd = os.open(name, read_flags, dir_fd=dfd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            sys.stderr.write(f"staged file is not a regular single-link file: {name}\\n")
            sys.exit(7)
        uid = current_uid()
        if uid is not None and st.st_uid != uid:
            sys.stderr.write(f"staged file is not owned by the current user: {name}\\n")
            sys.exit(7)
        chunks = []
        total = 0
        while True:
            buf = os.read(fd, 65536)
            if not buf:
                break
            total += len(buf)
            if total > max_bytes:
                sys.stderr.write(f"staged file exceeds size limit: {name}\\n")
                sys.exit(7)
            chunks.append(buf)
        return b"".join(chunks)
    finally:
        os.close(fd)

def check_private_target(dfd, name):
    try:
        lst = os.lstat(name, dir_fd=dfd)
    except FileNotFoundError:
        return
    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_nlink != 1:
        sys.stderr.write(f"refusing symlink or non-regular {name}\\n")
        sys.exit(5)
    uid = current_uid()
    if uid is not None and lst.st_uid != uid:
        sys.stderr.write(f"{name} is not owned by the current user\\n")
        sys.exit(6)

def write_private_atomic(dfd, name, data, created_list):
    check_private_target(dfd, name)
    tmp_name = None
    tmp_dev = None
    tmp_ino = None
    tfd = None
    try:
        for _ in range(16):
            cand = f".{name}.tmp.{os.getpid()}.{secrets.token_hex(6)}"
            try:
                tfd = os.open(cand, write_excl_flags, 0o600, dir_fd=dfd)
                tmp_name = cand
                break
            except FileExistsError:
                continue
        if tfd is None or tmp_name is None:
            sys.stderr.write(f"could not allocate temporary file for {name}\\n")
            sys.exit(7)
        try:
            tst0 = os.fstat(tfd)
            tmp_dev = tst0.st_dev
            tmp_ino = tst0.st_ino
            os.fchmod(tfd, 0o600)
            tst = os.fstat(tfd)
            tmp_dev = tst.st_dev
            tmp_ino = tst.st_ino
            if not stat.S_ISREG(tst.st_mode) or tst.st_nlink != 1:
                raise OSError(f"{name} temp file is not a regular single-link file")
            uid = current_uid()
            if uid is not None and tst.st_uid != uid:
                raise OSError(f"{name} temp file is not owned by the current user")
            if stat.S_IMODE(tst.st_mode) != 0o600:
                raise OSError(f"failed setting mode 0600 on {name}")
            view = memoryview(data)
            written = 0
            while written < len(view):
                n = os.write(tfd, view[written:])
                if n <= 0:
                    raise OSError("short write")
                written += n
            os.fsync(tfd)
        finally:
            os.close(tfd)
        check_private_target(dfd, name)
        os.replace(tmp_name, name, src_dir_fd=dfd, dst_dir_fd=dfd)
        tmp_name = None
        created_list.append(name)
    finally:
        unlink_verified_tmp(dfd, tmp_name, tmp_dev, tmp_ino)

stage_clean = stage_dir.rstrip("/")
stage_parent = os.path.dirname(stage_clean)
stage_base = os.path.basename(stage_clean)
if not stage_parent or not os.path.isabs(stage_parent) or not stage_base or "/" in stage_base or stage_base in (".", ".."):
    sys.stderr.write("invalid stage_dir\\n")
    sys.exit(2)
stage_pfd, _ = open_dir_nofollow(stage_parent, "runtime folder")
stage_fd = None
stage_verified = False
req_bytes = b""
prompt_bytes = b""
try:
    require_private_runtime_dir(stage_pfd, "runtime folder")
    try:
        stage_fd = os.open(stage_base, dir_flags, dir_fd=stage_pfd)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            sys.stderr.write("staging dir is a symlink or non-directory\\n")
            sys.exit(7)
        raise
    verify_stage_fd(stage_fd, stage_dev, stage_ino)
    stage_verified = True
    req_bytes = read_staged_file(stage_fd, "req.json", MAX_REQ_BYTES)
    prompt_parts = []
    prompt_total = 0
    for idx in range(chunk_count):
        part = read_staged_file(stage_fd, f"prompt.part.{idx:03d}", MAX_PROMPT_BYTES - prompt_total)
        prompt_total += len(part)
        prompt_parts.append(part)
    prompt_bytes = b"".join(prompt_parts)
finally:
    if stage_verified and stage_fd is not None:
        for name in ["req.json"] + [f"prompt.part.{i:03d}" for i in range(chunk_count)]:
            try:
                os.unlink(name, dir_fd=stage_fd)
            except FileNotFoundError:
                pass
    if stage_fd is not None:
        os.close(stage_fd)
        stage_fd = None
    if stage_verified:
        rmdir_verified_stage(stage_pfd, stage_base, stage_dev, stage_ino)
    os.close(stage_pfd)

real_cwd = os.path.realpath(cwd)
if not os.path.isdir(real_cwd):
    sys.stderr.write("workspace folder is not a directory\\n")
    sys.exit(4)
cwd_fd, canonical_cwd = open_dir_nofollow(real_cwd, "cwd")
os.close(cwd_fd)

req_obj = json.loads(req_bytes.decode("utf-8"))
req_obj["cwd"] = canonical_cwd
final_req_bytes = (json.dumps(req_obj, indent=2) + "\\n").encode("utf-8")

run_fd, canonical_run = open_dir_nofollow(run_dir, "run_dir")
part_fd = None
created_part_dir = False
already_existed = False
created_files = []
try:
    rst = require_private_runtime_dir(run_fd, "run_dir")
    if run_dev_s != "" and run_ino_s != "":
        if rst.st_dev != int(run_dev_s) or rst.st_ino != int(run_ino_s):
            sys.stderr.write("run_dir identity changed\\n")
            sys.exit(6)

    try:
        os.mkdir(part_key, 0o700, dir_fd=run_fd)
        created_part_dir = True
    except FileExistsError:
        already_existed = True

    try:
        part_fd = os.open(part_key, dir_flags, dir_fd=run_fd)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            sys.stderr.write(f"refusing symlink or non-directory component: {part_key}\\n")
            sys.exit(5)
        raise

    if created_part_dir:
        os.fchmod(part_fd, 0o700)
    pst = os.fstat(part_fd)
    if not stat.S_ISDIR(pst.st_mode):
        sys.stderr.write(f"{part_key} is not a directory\\n")
        sys.exit(5)
    uid = current_uid()
    if uid is not None and pst.st_uid != uid:
        sys.stderr.write(f"{part_key} is not owned by the current user\\n")
        sys.exit(6)
    if stat.S_IMODE(pst.st_mode) != 0o700:
        sys.stderr.write(f"{part_key} is not private 0700\\n")
        sys.exit(6)

    part_dir = os.path.join(canonical_run, part_key)
    already_launched = False
    if already_existed:
        for artifact in LAUNCHED_ARTIFACTS:
            try:
                os.lstat(artifact, dir_fd=part_fd)
                already_launched = True
                break
            except FileNotFoundError:
                continue

    if already_launched:
        print(json.dumps({
            "part_dir": part_dir,
            "dev": pst.st_dev,
            "ino": pst.st_ino,
            "cwd": canonical_cwd,
            "already_prepared": True,
            "already_launched": True,
        }))
    else:
        write_private_atomic(part_fd, "request.json", final_req_bytes, created_files)
        write_private_atomic(part_fd, "prompt.txt", prompt_bytes, created_files)
        print(json.dumps({
            "part_dir": part_dir,
            "dev": pst.st_dev,
            "ino": pst.st_ino,
            "cwd": canonical_cwd,
            "already_prepared": already_existed,
            "already_launched": False,
        }))
except BaseException:
    if part_fd is not None:
        if created_part_dir:
            for fname in created_files:
                try:
                    os.unlink(fname, dir_fd=part_fd)
                except OSError:
                    pass
        os.close(part_fd)
        part_fd = None
    if created_part_dir:
        try:
            os.rmdir(part_key, dir_fd=run_fd)
        except OSError:
            pass
    raise
finally:
    if part_fd is not None:
        os.close(part_fd)
    os.close(run_fd)
`.trim();

export const WRITE_PLAN_FILE_PY = `
import errno, json, os, secrets, stat, sys

os.umask(0o077)
${PY_OPEN_DIR_NOFOLLOW}
${PY_PRIVATE_STAGE_HELPERS}

action, run_dir, run_dev_s, run_ino_s, stage_dir, stage_dev_s, stage_ino_s, chunk_count_s = sys.argv[1:9]
if action != "${RUN_HELPER_ACTIONS.WRITE_PLAN}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
stage_dev = int(stage_dev_s)
stage_ino = int(stage_ino_s)
chunk_count = int(chunk_count_s)
if not os.path.isabs(run_dir) or chunk_count < 1 or chunk_count > 64:
    sys.stderr.write("invalid arguments\\n")
    sys.exit(2)

dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
read_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
write_excl_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
MAX_PLAN_BYTES = 2 * 1024 * 1024

def read_staged_file(dfd, name, max_bytes):
    fd = os.open(name, read_flags, dir_fd=dfd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            sys.stderr.write(f"staged file is not a regular single-link file: {name}\\n")
            sys.exit(7)
        uid = current_uid()
        if uid is not None and st.st_uid != uid:
            sys.stderr.write(f"staged file is not owned by the current user: {name}\\n")
            sys.exit(7)
        chunks = []
        total = 0
        while True:
            buf = os.read(fd, 65536)
            if not buf:
                break
            total += len(buf)
            if total > max_bytes:
                sys.stderr.write(f"staged file exceeds size limit: {name}\\n")
                sys.exit(7)
            chunks.append(buf)
        return b"".join(chunks)
    finally:
        os.close(fd)

def check_plan_target(dfd):
    try:
        lst = os.lstat("plan.json", dir_fd=dfd)
    except FileNotFoundError:
        return
    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_nlink != 1:
        sys.stderr.write("refusing symlink or non-regular plan.json\\n")
        sys.exit(5)
    uid = current_uid()
    if uid is not None and lst.st_uid != uid:
        sys.stderr.write("plan.json is not owned by the current user\\n")
        sys.exit(6)

stage_clean = stage_dir.rstrip("/")
stage_parent = os.path.dirname(stage_clean)
stage_base = os.path.basename(stage_clean)
if not stage_parent or not os.path.isabs(stage_parent) or not stage_base or "/" in stage_base or stage_base in (".", ".."):
    sys.stderr.write("invalid stage_dir\\n")
    sys.exit(2)
stage_pfd, _ = open_dir_nofollow(stage_parent, "runtime folder")
stage_fd = None
stage_verified = False
plan_bytes = b""
try:
    require_private_runtime_dir(stage_pfd, "runtime folder")
    try:
        stage_fd = os.open(stage_base, dir_flags, dir_fd=stage_pfd)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            sys.stderr.write("staging dir is a symlink or non-directory\\n")
            sys.exit(7)
        raise
    verify_stage_fd(stage_fd, stage_dev, stage_ino)
    stage_verified = True
    parts = []
    total = 0
    for idx in range(chunk_count):
        part = read_staged_file(stage_fd, f"plan.part.{idx:03d}", MAX_PLAN_BYTES - total)
        total += len(part)
        parts.append(part)
    plan_bytes = b"".join(parts)
finally:
    if stage_verified and stage_fd is not None:
        for idx in range(chunk_count):
            try:
                os.unlink(f"plan.part.{idx:03d}", dir_fd=stage_fd)
            except FileNotFoundError:
                pass
    if stage_fd is not None:
        os.close(stage_fd)
        stage_fd = None
    if stage_verified:
        rmdir_verified_stage(stage_pfd, stage_base, stage_dev, stage_ino)
    os.close(stage_pfd)

run_fd, canonical_run = open_dir_nofollow(run_dir, "run_dir")
tmp_name = None
tmp_dev = None
tmp_ino = None
try:
    rst = require_private_runtime_dir(run_fd, "run_dir")
    if run_dev_s != "" and run_ino_s != "":
        if rst.st_dev != int(run_dev_s) or rst.st_ino != int(run_ino_s):
            sys.stderr.write("run_dir identity changed\\n")
            sys.exit(6)
    check_plan_target(run_fd)
    tfd = None
    for _ in range(16):
        cand = f".plan.tmp.{os.getpid()}.{secrets.token_hex(6)}"
        try:
            tfd = os.open(cand, write_excl_flags, 0o600, dir_fd=run_fd)
            tmp_name = cand
            break
        except FileExistsError:
            continue
    if tfd is None or tmp_name is None:
        sys.stderr.write("could not allocate temporary plan file\\n")
        sys.exit(7)
    try:
        tst0 = os.fstat(tfd)
        tmp_dev = tst0.st_dev
        tmp_ino = tst0.st_ino
        os.fchmod(tfd, 0o600)
        tst = os.fstat(tfd)
        tmp_dev = tst.st_dev
        tmp_ino = tst.st_ino
        uid = current_uid()
        if not stat.S_ISREG(tst.st_mode) or tst.st_nlink != 1:
            raise OSError("temporary plan file is not a regular single-link file")
        if uid is not None and tst.st_uid != uid:
            raise OSError("temporary plan file is not owned by the current user")
        if stat.S_IMODE(tst.st_mode) != 0o600:
            raise OSError("failed setting mode 0600 on temporary plan file")
        view = memoryview(plan_bytes)
        written = 0
        while written < len(view):
            n = os.write(tfd, view[written:])
            if n <= 0:
                raise OSError("short write")
            written += n
        os.fsync(tfd)
    finally:
        os.close(tfd)
    check_plan_target(run_fd)
    os.replace(tmp_name, "plan.json", src_dir_fd=run_fd, dst_dir_fd=run_fd)
    tmp_name = None
    print(json.dumps({"plan_path": os.path.join(canonical_run, "plan.json")}))
finally:
    unlink_verified_tmp(run_fd, tmp_name, tmp_dev, tmp_ino)
    os.close(run_fd)
`.trim();

export const DISCOVER_RUN_PARTS_PY = `
import errno, json, os, stat, sys

${PY_OPEN_DIR_NOFOLLOW}
${PY_PRIVATE_STAGE_HELPERS}

action = sys.argv[1]
if action != "${RUN_HELPER_ACTIONS.DISCOVER_RUN_PARTS}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
run_dir = sys.argv[2]
exp_dev_s = sys.argv[3] if len(sys.argv) > 3 else ""
exp_ino_s = sys.argv[4] if len(sys.argv) > 4 else ""

ALLOWED_PARTS = ("lead-plan", "gatherer-1", "gatherer-2", "gatherer-3", "lead-join")
LAUNCHED_ARTIFACTS = ("state.json", "events.jsonl", "result.txt")
MAX_PLAN_BYTES = 2 * 1024 * 1024

dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
read_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)

run_fd, canonical_run = open_dir_nofollow(run_dir, "run_dir")
try:
    rst = require_private_runtime_dir(run_fd, "run_dir")
    if exp_dev_s != "" and exp_ino_s != "":
        if rst.st_dev != int(exp_dev_s) or rst.st_ino != int(exp_ino_s):
            sys.stderr.write("run_dir identity changed\\n")
            sys.exit(6)

    uid = current_uid()
    parts = {}
    for key in ALLOWED_PARTS:
        try:
            pfd = os.open(key, dir_flags, dir_fd=run_fd)
        except FileNotFoundError:
            continue
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                sys.stderr.write(f"refusing symlink or non-directory component: {key}\\n")
                sys.exit(5)
            raise
        try:
            pst = os.fstat(pfd)
            if not stat.S_ISDIR(pst.st_mode):
                sys.stderr.write(f"{key} is not a directory\\n")
                sys.exit(5)
            if uid is not None and pst.st_uid != uid:
                sys.stderr.write(f"{key} is not owned by the current user\\n")
                sys.exit(6)
            if stat.S_IMODE(pst.st_mode) != 0o700:
                sys.stderr.write(f"{key} is not private 0700\\n")
                sys.exit(6)
            has_launched = False
            for artifact in LAUNCHED_ARTIFACTS:
                try:
                    os.lstat(artifact, dir_fd=pfd)
                    has_launched = True
                    break
                except FileNotFoundError:
                    continue
            parts[key] = {
                "dir": os.path.join(canonical_run, key),
                "dev": pst.st_dev,
                "ino": pst.st_ino,
                "has_launched_artifact": has_launched,
            }
        finally:
            os.close(pfd)

    plan_present = False
    plan_invalid = False
    plan_error = None
    try:
        plfd = os.open("plan.json", read_flags, dir_fd=run_fd)
    except FileNotFoundError:
        plfd = None
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            sys.stderr.write("refusing symlink or non-regular plan.json\\n")
            sys.exit(5)
        raise

    if plfd is not None:
        plan_present = True
        raw_plan = b""
        try:
            plst = os.fstat(plfd)
            if not stat.S_ISREG(plst.st_mode) or plst.st_nlink != 1:
                sys.stderr.write("plan.json is not a regular single-link file\\n")
                sys.exit(5)
            if uid is not None and plst.st_uid != uid:
                sys.stderr.write("plan.json is not owned by the current user\\n")
                sys.exit(6)
            if stat.S_IMODE(plst.st_mode) != 0o600:
                sys.stderr.write("plan.json is not private 0600\\n")
                sys.exit(6)
            chunks = []
            total = 0
            while True:
                buf = os.read(plfd, 65536)
                if not buf:
                    break
                total += len(buf)
                if total > MAX_PLAN_BYTES:
                    sys.stderr.write("plan.json exceeds size limit\\n")
                    sys.exit(6)
                chunks.append(buf)
            raw_plan = b"".join(chunks)
        finally:
            os.close(plfd)

        plan_data = None
        try:
            parsed_plan = json.loads(raw_plan.decode("utf-8"))
            if isinstance(parsed_plan, dict):
                plan_data = parsed_plan
            else:
                plan_invalid = True
                plan_error = "plan.json must contain a JSON object"
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            plan_invalid = True
            plan_error = f"plan.json is invalid: {exc}"

        if isinstance(plan_data, dict) and isinstance(plan_data.get("parts"), dict):
            for key, entry in plan_data["parts"].items():
                if key not in ALLOWED_PARTS or not isinstance(entry, dict):
                    continue
                pdir = entry.get("dir")
                if not isinstance(pdir, str) or not pdir:
                    continue
                expected_dir = os.path.join(canonical_run, key)
                if os.path.normpath(pdir) != expected_dir:
                    sys.stderr.write(f"plan.json part dir escapes run_dir: {key}\\n")
                    sys.exit(6)
                if key not in parts:
                    sys.stderr.write(f"plan.json references missing part dir: {key}\\n")
                    sys.exit(6)
                pdev = entry.get("dev")
                pino = entry.get("ino")
                if isinstance(pdev, int) and not isinstance(pdev, bool) and isinstance(pino, int) and not isinstance(pino, bool):
                    if parts[key]["dev"] != pdev or parts[key]["ino"] != pino:
                        sys.stderr.write(f"part dir identity changed: {key}\\n")
                        sys.exit(6)

    print(json.dumps({
        "run_dir": canonical_run,
        "dev": rst.st_dev,
        "ino": rst.st_ino,
        "plan_present": plan_present,
        "plan_invalid": plan_invalid,
        "plan_error": plan_error,
        "parts": parts,
    }))
finally:
    os.close(run_fd)
`.trim();

export const INSPECT_PART_ARTIFACTS_PY = `
import errno, json, os, stat, sys

${PY_OPEN_DIR_NOFOLLOW}
${PY_PRIVATE_STAGE_HELPERS}

action = sys.argv[1]
if action != "${RUN_HELPER_ACTIONS.INSPECT_PART_ARTIFACTS}":
    sys.stderr.write("invalid helper action\\n")
    sys.exit(2)
part_dir = sys.argv[2]
exp_dev_s = sys.argv[3] if len(sys.argv) > 3 else ""
exp_ino_s = sys.argv[4] if len(sys.argv) > 4 else ""

LAUNCHED_ARTIFACTS = ("state.json", "events.jsonl", "result.txt")

try:
    pfd, canonical_part = open_dir_nofollow(part_dir, "part_dir")
except FileNotFoundError:
    print(json.dumps({
        "exists": False,
        "part_dir": None,
        "dev": None,
        "ino": None,
        "has_launched_artifact": False,
        "artifacts": [],
    }))
    sys.exit(0)
try:
    pst = os.fstat(pfd)
    if not stat.S_ISDIR(pst.st_mode):
        sys.stderr.write("part_dir is not a directory\\n")
        sys.exit(5)
    uid = current_uid()
    if uid is not None and pst.st_uid != uid:
        sys.stderr.write("part_dir is not owned by the current user\\n")
        sys.exit(6)
    if stat.S_IMODE(pst.st_mode) != 0o700:
        sys.stderr.write("part_dir is not private 0700\\n")
        sys.exit(6)
    if exp_dev_s != "" and exp_ino_s != "":
        if pst.st_dev != int(exp_dev_s) or pst.st_ino != int(exp_ino_s):
            sys.stderr.write("part_dir identity changed\\n")
            sys.exit(6)

    found = []
    for artifact in LAUNCHED_ARTIFACTS:
        try:
            lst = os.lstat(artifact, dir_fd=pfd)
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode):
            sys.stderr.write(f"refusing symlink or non-regular artifact: {artifact}\\n")
            sys.exit(5)
        found.append(artifact)

    print(json.dumps({
        "exists": True,
        "part_dir": canonical_part,
        "dev": pst.st_dev,
        "ino": pst.st_ino,
        "has_launched_artifact": len(found) > 0,
        "artifacts": found,
    }))
finally:
    os.close(pfd)
`.trim();

/** Internal stage-helper scripts exported read-only for direct failure-path tests. */
export const CHAT_STAGE_HELPERS = Object.freeze({
  CREATE_STAGE_PY,
  CLEAN_STAGE_PY,
  COMMIT_RUN_DIR_PY,
  WRITE_STOP_FILE_PY,
});

export const RUN_STAGE_HELPERS = Object.freeze({
  ...CHAT_STAGE_HELPERS,
  CHECK_STOP_FILE_PY,
  WRITE_PACKET_FILE_PY,
  CREATE_RUN_DIR_PY,
  COMMIT_PART_DIR_PY,
  WRITE_PLAN_FILE_PY,
  DISCOVER_RUN_PARTS_PY,
  INSPECT_PART_ARTIFACTS_PY,
});

let runSeq = 0;
let stageSeq = 0;

export function makeRunId(prefix = "run", nowMs = Date.now()) {
  runSeq = (runSeq + 1) % 1_000_000;
  const safePrefix = typeof prefix === "string" && /^[a-z0-9_-]{1,16}$/.test(prefix) ? prefix : "run";
  const rand = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  return `${safePrefix}-${Math.max(0, Math.floor(nowMs)).toString(36)}-${runSeq.toString(36)}-${rand}`;
}

export function makeStageName(prefix = "chat", nowMs = Date.now()) {
  stageSeq = (stageSeq + 1) % 1_000_000;
  const safePrefix = typeof prefix === "string" && /^[a-z0-9_-]{1,16}$/.test(prefix) ? prefix : "chat";
  const rand = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  return `.${safePrefix}-stage-${Math.max(0, Math.floor(nowMs)).toString(36)}-${stageSeq.toString(36)}-${rand}`;
}

export function splitUtf8Chunks(text, maxBytes = PROMPT_CHUNK_BYTES) {
  if (!text) return [""];
  const chunks = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    let charLen = 1;
    let charBytes = 1;
    if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charLen = 2;
        charBytes = 4;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes && i > start) {
      chunks.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += charBytes;
    if (charLen === 2) i += 1;
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks.length > 0 ? chunks : [""];
}

export async function listRailTree({ exec, rootDir, maxEntries = 200, maxDepth = TREE_MAX_DEPTH, timeout = TREE_TIMEOUT_MS }) {
  if (typeof rootDir !== "string" || !rootDir.startsWith("/")) {
    return { entries: [], truncated: false };
  }
  try {
    const res = await exec(
      "python3",
      [
        "-I",
        "-c",
        LIST_TREE_PY,
        CHAT_HELPER_ACTIONS.LIST_TREE,
        rootDir,
        String(maxEntries),
        String(maxDepth),
      ],
      { timeout },
    );
    if (res?.code !== 0) return { entries: [], truncated: false };
    const parsed = parseJsonSafe(res.stdout);
    if (!parsed || !Array.isArray(parsed.entries)) return { entries: [], truncated: false };
    return { entries: parsed.entries, truncated: parsed.truncated === true };
  } catch {
    return { entries: [], truncated: false };
  }
}

export async function writePrivateRunFiles({
  exec,
  writeTextFile,
  scratchDir,
  cwd,
  runId,
  runtimeDir,
  requestObj,
  promptText,
  stagePrefix = "chat",
  now = () => Date.now(),
}) {
  const reqJson = `${JSON.stringify(requestObj, null, 2)}\n`;
  const promptChunks = splitUtf8Chunks(promptText, PROMPT_CHUNK_BYTES);
  const stageName = makeStageName(stagePrefix, now());
  const baseStageDir = typeof runtimeDir === "string" && runtimeDir.startsWith("/") ? runtimeDir : "";
  if (!baseStageDir || /[\0\r\n]/.test(baseStageDir)) {
    return { ok: false, error: "Private runtime folder is unavailable." };
  }

  const stageRes = await exec("python3", [
    "-I",
    "-c",
    CREATE_STAGE_PY,
    CHAT_HELPER_ACTIONS.CREATE_STAGE,
    baseStageDir,
    stageName,
  ]);
  if (stageRes?.code !== 0) {
    return { ok: false, error: firstLine(stageRes?.stderr) || "Could not create private staging folder" };
  }
  const stageInfo = parseJsonSafe(stageRes.stdout);
  if (
    !stageInfo
    || typeof stageInfo.stage_dir !== "string"
    || !Number.isSafeInteger(stageInfo.dev)
    || !Number.isSafeInteger(stageInfo.ino)
  ) {
    return { ok: false, error: "Invalid staging folder metadata from helper" };
  }

  const { stage_dir: stageDir, dev: stageDev, ino: stageIno } = stageInfo;
  let committed = false;

  try {
    await writeTextFile(`${stageDir}/req.json`, reqJson, null);
    for (let i = 0; i < promptChunks.length; i += 1) {
      const partName = `prompt.part.${String(i).padStart(3, "0")}`;
      await writeTextFile(`${stageDir}/${partName}`, promptChunks[i], null);
    }

    const commitRes = await exec("python3", [
      "-I",
      "-c",
      COMMIT_RUN_DIR_PY,
      CHAT_HELPER_ACTIONS.COMMIT_RUN_DIR,
      scratchDir,
      cwd,
      runId,
      stageDir,
      String(stageDev),
      String(stageIno),
      String(promptChunks.length),
    ]);
    if (commitRes?.code !== 0) {
      return { ok: false, error: firstLine(commitRes?.stderr) || "Could not prepare private run files" };
    }
    const info = parseJsonSafe(commitRes.stdout);
    if (
      !info
      || typeof info.run_dir !== "string"
      || typeof info.cwd !== "string"
      || !Number.isSafeInteger(info.dev)
      || !Number.isSafeInteger(info.ino)
    ) {
      return { ok: false, error: "Invalid run folder metadata from helper" };
    }
    committed = true;
    return {
      ok: true,
      runDir: info.run_dir,
      runDev: info.dev,
      runIno: info.ino,
      cwd: info.cwd,
    };
  } catch (error) {
    return { ok: false, error: firstLine(error?.message ?? error) || "Could not write private run files" };
  } finally {
    if (!committed) {
      await exec("python3", [
        "-I",
        "-c",
        CLEAN_STAGE_PY,
        CHAT_HELPER_ACTIONS.CLEAN_STAGE,
        stageDir,
        String(stageDev),
        String(stageIno),
        String(promptChunks.length),
      ]).catch(() => {});
    }
  }
}

export async function writePrivateStopFile({ exec, runDir, runDev = null, runIno = null }) {
  try {
    const args = ["-I", "-c", WRITE_STOP_FILE_PY, CHAT_HELPER_ACTIONS.WRITE_STOP, runDir];
    if (Number.isSafeInteger(runDev) && Number.isSafeInteger(runIno)) {
      args.push(String(runDev), String(runIno));
    }
    const res = await exec("python3", args);
    if (res?.code !== 0) {
      return { ok: false, error: firstLine(res?.stderr) || "Could not write stop marker" };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: firstLine(error?.message ?? error) || "Could not write stop marker" };
  }
}

export async function hasPrivateStopFile({ exec, runDir, runDev = null, runIno = null }) {
  if (typeof exec !== "function" || typeof runDir !== "string" || !runDir.startsWith("/")) {
    return { ok: true, present: false };
  }
  try {
    const args = ["-I", "-c", CHECK_STOP_FILE_PY, RUN_HELPER_ACTIONS.CHECK_STOP, runDir];
    if (Number.isSafeInteger(runDev) && Number.isSafeInteger(runIno)) {
      args.push(String(runDev), String(runIno));
    }
    const res = await exec("python3", args);
    if (res?.code !== 0) {
      return { ok: false, present: false, error: firstLine(res?.stderr) || "Could not inspect stop marker" };
    }
    const parsed = parseJsonSafe(res.stdout);
    return { ok: true, present: parsed?.present === true };
  } catch (error) {
    return { ok: false, present: false, error: firstLine(error?.message ?? error) || "Could not inspect stop marker" };
  }
}

export async function writePrivatePacketFile({
  exec,
  writeTextFile,
  scratchDir,
  runtimeDir,
  fileName,
  content,
  allowExisting = false,
  runSuffix = "",
  now = () => Date.now(),
}) {
  const body = typeof content === "string" ? content : "";
  const chunks = splitUtf8Chunks(body, PROMPT_CHUNK_BYTES);
  const stageName = makeStageName("packet", now());
  const baseStageDir = typeof runtimeDir === "string" && runtimeDir.startsWith("/") ? runtimeDir : "";
  if (!baseStageDir || /[\0\r\n]/.test(baseStageDir)) {
    return { ok: false, error: "Private runtime folder is unavailable." };
  }

  const stageRes = await exec("python3", [
    "-I",
    "-c",
    CREATE_STAGE_PY,
    CHAT_HELPER_ACTIONS.CREATE_STAGE,
    baseStageDir,
    stageName,
  ]);
  if (stageRes?.code !== 0) {
    return { ok: false, error: firstLine(stageRes?.stderr) || "Could not create private packet staging folder" };
  }
  const stageInfo = parseJsonSafe(stageRes.stdout);
  if (
    !stageInfo
    || typeof stageInfo.stage_dir !== "string"
    || !Number.isSafeInteger(stageInfo.dev)
    || !Number.isSafeInteger(stageInfo.ino)
  ) {
    return { ok: false, error: "Invalid staging folder metadata from helper" };
  }

  const { stage_dir: stageDir, dev: stageDev, ino: stageIno } = stageInfo;
  const safeSuffix = typeof runSuffix === "string"
    ? runSuffix.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 24)
    : "";
  let committed = false;

  try {
    for (let i = 0; i < chunks.length; i += 1) {
      const partName = `packet.part.${String(i).padStart(3, "0")}`;
      await writeTextFile(`${stageDir}/${partName}`, chunks[i], null);
    }

    const commitArgs = [
      "-I",
      "-c",
      WRITE_PACKET_FILE_PY,
      RUN_HELPER_ACTIONS.WRITE_PACKET,
      scratchDir,
      fileName,
      stageDir,
      String(stageDev),
      String(stageIno),
      String(chunks.length),
      allowExisting ? "1" : "0",
    ];
    if (safeSuffix) commitArgs.push(safeSuffix);
    const commitRes = await exec("python3", commitArgs);
    if (commitRes?.code !== 0) {
      return {
        ok: false,
        exists: commitRes?.code === 8,
        error: firstLine(commitRes?.stderr) || "Could not write packet file",
      };
    }
    const info = parseJsonSafe(commitRes.stdout);
    if (!info || typeof info.packet_path !== "string" || !info.packet_path) {
      return { ok: false, error: "Invalid packet path metadata from helper" };
    }
    committed = true;
    return {
      ok: true,
      packetPath: info.packet_path,
      existed: info.existed === true,
    };
  } catch (error) {
    return { ok: false, error: firstLine(error?.message ?? error) || "Could not write packet file" };
  } finally {
    if (!committed) {
      await exec("python3", [
        "-I",
        "-c",
        CLEAN_STAGE_PY,
        CHAT_HELPER_ACTIONS.CLEAN_STAGE,
        stageDir,
        String(stageDev),
        String(stageIno),
        String(chunks.length),
        "packet",
      ]).catch(() => {});
    }
  }
}

export async function createPrivateRunDir({ exec, scratchDir, cwd, runId }) {
  try {
    const res = await exec("python3", [
      "-I",
      "-c",
      CREATE_RUN_DIR_PY,
      RUN_HELPER_ACTIONS.CREATE_RUN_DIR,
      scratchDir,
      cwd,
      runId,
    ]);
    if (res?.code !== 0) {
      return { ok: false, error: firstLine(res?.stderr) || "Could not create private run folder" };
    }
    const info = parseJsonSafe(res.stdout);
    if (
      !info
      || typeof info.run_dir !== "string"
      || typeof info.cwd !== "string"
      || !Number.isSafeInteger(info.dev)
      || !Number.isSafeInteger(info.ino)
    ) {
      return { ok: false, error: "Invalid run folder metadata from helper" };
    }
    return {
      ok: true,
      runDir: info.run_dir,
      runDev: info.dev,
      runIno: info.ino,
      cwd: info.cwd,
    };
  } catch (error) {
    return { ok: false, error: firstLine(error?.message ?? error) || "Could not create private run folder" };
  }
}

export async function writePrivateRunPartFiles({
  exec,
  writeTextFile,
  runDir,
  runDev = null,
  runIno = null,
  cwd,
  partKey,
  runtimeDir,
  requestObj,
  promptText,
  stagePrefix = "enhance-part",
  now = () => Date.now(),
}) {
  const reqJson = `${JSON.stringify(requestObj, null, 2)}\n`;
  const promptChunks = splitUtf8Chunks(promptText, PROMPT_CHUNK_BYTES);
  const stageName = makeStageName(stagePrefix, now());
  const baseStageDir = typeof runtimeDir === "string" && runtimeDir.startsWith("/") ? runtimeDir : "";
  if (!baseStageDir || /[\0\r\n]/.test(baseStageDir)) {
    return { ok: false, error: "Private runtime folder is unavailable." };
  }

  const stageRes = await exec("python3", [
    "-I",
    "-c",
    CREATE_STAGE_PY,
    CHAT_HELPER_ACTIONS.CREATE_STAGE,
    baseStageDir,
    stageName,
  ]);
  if (stageRes?.code !== 0) {
    return { ok: false, error: firstLine(stageRes?.stderr) || "Could not create private staging folder" };
  }
  const stageInfo = parseJsonSafe(stageRes.stdout);
  if (
    !stageInfo
    || typeof stageInfo.stage_dir !== "string"
    || !Number.isSafeInteger(stageInfo.dev)
    || !Number.isSafeInteger(stageInfo.ino)
  ) {
    return { ok: false, error: "Invalid staging folder metadata from helper" };
  }

  const { stage_dir: stageDir, dev: stageDev, ino: stageIno } = stageInfo;
  let committed = false;

  try {
    await writeTextFile(`${stageDir}/req.json`, reqJson, null);
    for (let i = 0; i < promptChunks.length; i += 1) {
      const partName = `prompt.part.${String(i).padStart(3, "0")}`;
      await writeTextFile(`${stageDir}/${partName}`, promptChunks[i], null);
    }

    const commitRes = await exec("python3", [
      "-I",
      "-c",
      COMMIT_PART_DIR_PY,
      RUN_HELPER_ACTIONS.COMMIT_PART_DIR,
      runDir,
      Number.isSafeInteger(runDev) ? String(runDev) : "",
      Number.isSafeInteger(runIno) ? String(runIno) : "",
      cwd,
      partKey,
      stageDir,
      String(stageDev),
      String(stageIno),
      String(promptChunks.length),
    ]);
    if (commitRes?.code !== 0) {
      return { ok: false, error: firstLine(commitRes?.stderr) || `Could not prepare private files for ${partKey}` };
    }
    const info = parseJsonSafe(commitRes.stdout);
    if (
      !info
      || typeof info.part_dir !== "string"
      || typeof info.cwd !== "string"
      || !Number.isSafeInteger(info.dev)
      || !Number.isSafeInteger(info.ino)
    ) {
      return { ok: false, error: "Invalid part folder metadata from helper" };
    }
    committed = true;
    return {
      ok: true,
      partDir: info.part_dir,
      dir: info.part_dir,
      partDev: info.dev,
      dev: info.dev,
      partIno: info.ino,
      ino: info.ino,
      cwd: info.cwd,
      alreadyPrepared: info.already_prepared === true,
      alreadyLaunched: info.already_launched === true,
    };
  } catch (error) {
    return { ok: false, error: firstLine(error?.message ?? error) || `Could not write private files for ${partKey}` };
  } finally {
    if (!committed) {
      await exec("python3", [
        "-I",
        "-c",
        CLEAN_STAGE_PY,
        CHAT_HELPER_ACTIONS.CLEAN_STAGE,
        stageDir,
        String(stageDev),
        String(stageIno),
        String(promptChunks.length),
      ]).catch(() => {});
    }
  }
}

export async function writePrivatePlanFile({
  exec,
  writeTextFile,
  runDir,
  runDev = null,
  runIno = null,
  runtimeDir,
  planObj,
  now = () => Date.now(),
}) {
  const body = `${JSON.stringify(planObj, null, 2)}\n`;
  const chunks = splitUtf8Chunks(body, PROMPT_CHUNK_BYTES);
  const stageName = makeStageName("plan", now());
  const baseStageDir = typeof runtimeDir === "string" && runtimeDir.startsWith("/") ? runtimeDir : "";
  if (!baseStageDir || /[\0\r\n]/.test(baseStageDir)) {
    return { ok: false, error: "Private runtime folder is unavailable." };
  }

  const stageRes = await exec("python3", [
    "-I",
    "-c",
    CREATE_STAGE_PY,
    CHAT_HELPER_ACTIONS.CREATE_STAGE,
    baseStageDir,
    stageName,
  ]);
  if (stageRes?.code !== 0) {
    return { ok: false, error: firstLine(stageRes?.stderr) || "Could not create private plan staging folder" };
  }
  const stageInfo = parseJsonSafe(stageRes.stdout);
  if (
    !stageInfo
    || typeof stageInfo.stage_dir !== "string"
    || !Number.isSafeInteger(stageInfo.dev)
    || !Number.isSafeInteger(stageInfo.ino)
  ) {
    return { ok: false, error: "Invalid staging folder metadata from helper" };
  }

  const { stage_dir: stageDir, dev: stageDev, ino: stageIno } = stageInfo;
  let committed = false;

  try {
    for (let i = 0; i < chunks.length; i += 1) {
      const partName = `plan.part.${String(i).padStart(3, "0")}`;
      await writeTextFile(`${stageDir}/${partName}`, chunks[i], null);
    }

    const commitRes = await exec("python3", [
      "-I",
      "-c",
      WRITE_PLAN_FILE_PY,
      RUN_HELPER_ACTIONS.WRITE_PLAN,
      runDir,
      Number.isSafeInteger(runDev) ? String(runDev) : "",
      Number.isSafeInteger(runIno) ? String(runIno) : "",
      stageDir,
      String(stageDev),
      String(stageIno),
      String(chunks.length),
    ]);
    if (commitRes?.code !== 0) {
      return { ok: false, error: firstLine(commitRes?.stderr) || "Could not write plan.json" };
    }
    const info = parseJsonSafe(commitRes.stdout);
    if (!info || typeof info.plan_path !== "string" || !info.plan_path) {
      return { ok: false, error: "Invalid plan path metadata from helper" };
    }
    committed = true;
    return { ok: true, planPath: info.plan_path };
  } catch (error) {
    return { ok: false, error: firstLine(error?.message ?? error) || "Could not write plan.json" };
  } finally {
    if (!committed) {
      await exec("python3", [
        "-I",
        "-c",
        CLEAN_STAGE_PY,
        CHAT_HELPER_ACTIONS.CLEAN_STAGE,
        stageDir,
        String(stageDev),
        String(stageIno),
        String(chunks.length),
        "plan",
      ]).catch(() => {});
    }
  }
}

export async function discoverPrivateRunParts({ exec, runDir, runDev = null, runIno = null }) {
  if (typeof exec !== "function" || typeof runDir !== "string" || !runDir.startsWith("/")) {
    return { ok: false, parts: {}, error: "Invalid Large run directory." };
  }
  try {
    const args = ["-I", "-c", DISCOVER_RUN_PARTS_PY, RUN_HELPER_ACTIONS.DISCOVER_RUN_PARTS, runDir];
    if (Number.isSafeInteger(runDev) && Number.isSafeInteger(runIno)) {
      args.push(String(runDev), String(runIno));
    }
    const res = await exec("python3", args);
    if (res?.code !== 0) {
      return {
        ok: false,
        parts: {},
        error: firstLine(res?.stderr) || "Could not discover Large part directories",
      };
    }
    const info = parseJsonSafe(res.stdout);
    if (
      !info
      || typeof info.run_dir !== "string"
      || !info.parts
      || typeof info.parts !== "object"
      || Array.isArray(info.parts)
    ) {
      return { ok: false, parts: {}, error: "Invalid part discovery metadata from helper" };
    }
    const parts = {};
    for (const [key, entry] of Object.entries(info.parts)) {
      if (
        !entry
        || typeof entry !== "object"
        || typeof entry.dir !== "string"
        || !Number.isSafeInteger(entry.dev)
        || !Number.isSafeInteger(entry.ino)
      ) {
        continue;
      }
      parts[key] = {
        dir: entry.dir,
        dev: entry.dev,
        ino: entry.ino,
        hasLaunchedArtifact: entry.has_launched_artifact === true,
      };
    }
    return {
      ok: true,
      runDir: info.run_dir,
      runDev: Number.isSafeInteger(info.dev) ? info.dev : null,
      runIno: Number.isSafeInteger(info.ino) ? info.ino : null,
      planPresent: info.plan_present === true,
      planInvalid: info.plan_invalid === true,
      ...(typeof info.plan_error === "string" && info.plan_error ? { planError: info.plan_error } : {}),
      parts,
    };
  } catch (error) {
    return {
      ok: false,
      parts: {},
      error: firstLine(error?.message ?? error) || "Could not discover Large part directories",
    };
  }
}

export async function inspectPrivatePartArtifacts({ exec, partDir, partDev = null, partIno = null }) {
  if (typeof exec !== "function" || typeof partDir !== "string" || !partDir.startsWith("/")) {
    return { ok: false, exists: false, hasLaunchedArtifact: false, artifacts: [], error: "Invalid Large part directory." };
  }
  try {
    const args = ["-I", "-c", INSPECT_PART_ARTIFACTS_PY, RUN_HELPER_ACTIONS.INSPECT_PART_ARTIFACTS, partDir];
    if (Number.isSafeInteger(partDev) && Number.isSafeInteger(partIno)) {
      args.push(String(partDev), String(partIno));
    }
    const res = await exec("python3", args);
    if (res?.code !== 0) {
      return {
        ok: false,
        exists: false,
        hasLaunchedArtifact: false,
        artifacts: [],
        error: firstLine(res?.stderr) || "Could not inspect Large part artifacts",
      };
    }
    const info = parseJsonSafe(res.stdout);
    if (!info || typeof info.exists !== "boolean" || !Array.isArray(info.artifacts)) {
      return {
        ok: false,
        exists: false,
        hasLaunchedArtifact: false,
        artifacts: [],
        error: "Invalid part artifact metadata from helper",
      };
    }
    const artifacts = info.artifacts.filter((a) => typeof a === "string");
    return {
      ok: true,
      exists: info.exists === true,
      partDir: typeof info.part_dir === "string" ? info.part_dir : null,
      dev: Number.isSafeInteger(info.dev) ? info.dev : null,
      ino: Number.isSafeInteger(info.ino) ? info.ino : null,
      hasLaunchedArtifact: info.has_launched_artifact === true || artifacts.length > 0,
      artifacts,
    };
  } catch (error) {
    return {
      ok: false,
      exists: false,
      hasLaunchedArtifact: false,
      artifacts: [],
      error: firstLine(error?.message ?? error) || "Could not inspect Large part artifacts",
    };
  }
}

export async function readResultText({ readTextFile, exec, resultPath, maxBytes = MAX_RESULT_READ_BYTES }) {
  try {
    const text = await readTextFile(resultPath);
    return typeof text === "string" ? text : "";
  } catch (error) {
    const msg = String(error?.message ?? error);
    if (/exceeds 1 MiB/i.test(msg)) {
      try {
        const res = await exec("python3", [
          "-I",
          "-c",
          READ_LARGE_RESULT_PY,
          CHAT_HELPER_ACTIONS.READ_LARGE_RESULT,
          resultPath,
          String(maxBytes),
        ]);
        if (res?.code === 0 && typeof res.stdout === "string") return res.stdout;
      } catch { /* fall through */ }
    }
    return "";
  }
}
