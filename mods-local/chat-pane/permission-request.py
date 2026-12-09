#!/usr/bin/env python3
"""Claude Code PermissionRequest hook of chat-pane: waits for an answer as data."""
import datetime as dt, errno, json, os, re, secrets, select, signal, stat, subprocess, sys, time
from pathlib import Path

SESSION_ID_RE = re.compile(r"\A[A-Za-z0-9-]{1,128}\Z")
TERMINAL_ID_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
RECORD_NAME_RE = re.compile(r"\Areq_[0-9a-f]{32}\.json\Z")
AUX_NAME_RE = re.compile(r"\Areq_[0-9a-f]{32}\.(?:answer|receipt)\.json\Z")
TMP_NAME_RE = re.compile(r"\A\.tmp\.req_[0-9a-f]{32}\.[0-9]+\.[0-9a-f]{8}\Z")
TOOL_MAX, ARG_MAX, RECORD_MAX_BYTES, ANSWER_MAX_BYTES = 128, 2000, 16384, 4096
WAIT_S, STATE_POLL_S, ANSWER_POLL_S, START_GRACE_S, HC_TIMEOUT_S = 600.0, 0.25, 0.05, 2.0, 0.75
MAX_AGE_S, MAX_RECORDS, DENY_MESSAGE = 3600, 200, "Denied from the phone."
NO_HARD_LINKS = {errno.EPERM, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS}
ARG_KEYS = ("command", "cmd", "file_path", "notebook_path", "path", "url", "uri", "pattern", "query", "skill", "description")
SPOOL_PARTS = (".local", "state", "herdr-app", "chat-requests")
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC

iso_utc = lambda ts: ts.strftime("%Y-%m-%dT%H:%M:%S.") + f"{ts.microsecond // 1000:03d}Z"
jbytes = lambda obj: (json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def wait_seconds():
    if os.environ.get("HERDR_CHAT_REQUESTS_DIR", "").strip():
        try:
            v = float(os.environ.get("HERDR_CHAT_REQUEST_DEADLINE_S", "").strip() or 0)
            if 0 < v <= WAIT_S:
                return v
        except ValueError:
            pass
    return WAIT_S


def clip_inline(text, limit):
    if not isinstance(text, str) or "\x00" in text:
        return None
    single = re.sub(r"[\x00-\x1f\x7f\s]+", " ", text).strip()
    return single if len(single) <= limit else single[: limit - 1] + "…"


def clip_arg(text, limit):
    if not isinstance(text, str) or "\x00" in text:
        return None, False
    cleaned = re.sub(r"[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]", " ", text.replace("\r\n", "\n").replace("\r", "\n")).strip()
    if len(cleaned) <= limit:
        return cleaned, False
    return cleaned[: limit - 1] + "…", True


def extract_arg(tool_input):
    if not isinstance(tool_input, dict):
        return "", False
    for key in ARG_KEYS:
        val = tool_input.get(key)
        if isinstance(val, str) and val.strip():
            return clip_arg(val, ARG_MAX)
    return "", False


def build_record(data, terminal, wait_s):
    if not isinstance(data, dict) or data.get("agent_id") or data.get("hook_event_name") != "PermissionRequest":
        return None
    sid, raw_tool = data.get("session_id"), data.get("tool_name")
    if not isinstance(sid, str) or not SESSION_ID_RE.fullmatch(sid) or not isinstance(raw_tool, str) or not raw_tool.strip():
        return None
    tool = clip_inline(raw_tool, TOOL_MAX)
    arg, arg_truncated = extract_arg(data.get("tool_input"))
    if not tool or arg is None:
        return None
    now = dt.datetime.now(dt.timezone.utc)
    req_id = f"req_{secrets.token_hex(16)}"
    rec = {
        "v": 1, "type": "request.open", "id": req_id, "session": sid, "terminal": terminal,
        "kind": "permission", "status": "pending", "method": "terminal", "tool": tool, "arg": arg,
        "arg_truncated": arg_truncated, "created_at": iso_utc(now), "expires_at": iso_utc(now + dt.timedelta(seconds=wait_s)),
    }
    encoded = jbytes(rec)
    return (req_id, rec, encoded) if len(encoded) <= RECORD_MAX_BYTES else None


def open_dir_chain(fd, parts):
    try:
        for part in parts:
            try:
                nxt = os.open(part, DIR_FLAGS, dir_fd=fd)
            except FileNotFoundError:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
                nxt = os.open(part, DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = nxt
        return fd
    except OSError:
        os.close(fd)
        return None


def open_spool_dir():
    override = os.environ.get("HERDR_CHAT_REQUESTS_DIR", "").strip()
    if override:
        parts = [p for p in Path(override).parts if p != "/"]
        if "\x00" in override or not os.path.isabs(override) or not parts or "." in parts or ".." in parts:
            return None
        dir_fd = open_dir_chain(os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC), parts)
    else:
        home = os.environ.get("HOME", "")
        if not home or "\x00" in home or not os.path.isabs(home):
            return None
        dir_fd = open_dir_chain(os.open(home.rstrip("/") or "/", DIR_FLAGS), SPOOL_PARTS)
    if dir_fd is None:
        return None
    st = os.fstat(dir_fd)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or (st.st_mode & 0o077):
        os.close(dir_fd)
        return None
    return dir_fd


def write_record(dir_fd, req_id, encoded, final_name=None, exclusive=True):
    final_name = final_name or f"{req_id}.json"
    tmp_name = f".tmp.{req_id}.{os.getpid()}.{secrets.token_hex(4)}"
    fd = os.open(tmp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dir_fd)
    try:
        try:
            view = memoryview(encoded)
            while view:
                written = os.write(fd, view)
                if written <= 0:
                    raise OSError(errno.EIO, "short write")
                view = view[written:]
            os.fsync(fd)
        finally:
            os.close(fd)
        if not exclusive:
            os.replace(tmp_name, final_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        else:
            try:
                os.link(tmp_name, final_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
            except OSError as exc:
                if exc.errno not in NO_HARD_LINKS:
                    raise
                os.rename(tmp_name, final_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    finally:
        try:
            os.unlink(tmp_name, dir_fd=dir_fd)
        except OSError:
            pass
    return final_name


def prune_spool(dir_fd, now_s, keep_name):
    keep = {keep_name, f"{keep_name[:-5]}.answer.json", f"{keep_name[:-5]}.receipt.json"}
    os.lseek(dir_fd, 0, os.SEEK_SET)
    entries = []
    for name in os.listdir(dir_fd):
        is_record = bool(RECORD_NAME_RE.fullmatch(name))
        if not is_record and not AUX_NAME_RE.fullmatch(name) and not TMP_NAME_RE.fullmatch(name):
            continue
        try:
            st = os.lstat(name, dir_fd=dir_fd)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        if name not in keep and (now_s - st.st_mtime) > MAX_AGE_S:
            try:
                os.unlink(name, dir_fd=dir_fd)
                continue
            except OSError:
                pass
        if is_record:
            entries.append((st.st_mtime_ns, name))
    if len(entries) > MAX_RECORDS:
        entries.sort()
        for _, name in entries[: len(entries) - MAX_RECORDS]:
            if name not in keep:
                try:
                    os.unlink(name, dir_fd=dir_fd)
                    for ext in (".answer.json", ".receipt.json"):
                        try:
                            os.unlink(name[:-5] + ext, dir_fd=dir_fd)
                        except OSError:
                            pass
                except OSError:
                    pass


def read_state(terminal):
    env = {k: v for k, v in os.environ.items() if k != "HC_TERMINAL_ID"}
    try:
        res = subprocess.run(["hc", "get", "--json", terminal], stdin=subprocess.DEVNULL,
                             capture_output=True, text=True, timeout=HC_TIMEOUT_S, env=env)
    except (OSError, subprocess.SubprocessError):
        return "unreadable"
    if res.returncode == 3:
        return "gone"
    try:
        term = json.loads(res.stdout) if res.returncode == 0 else None
    except ValueError:
        return "unreadable"
    if not isinstance(term, dict) or term.get("address") != terminal:
        return "unreadable"
    if term.get("state") not in (None, "live"):
        return "gone"
    rep = term.get("status") if isinstance(term.get("status"), dict) else term.get("report")
    return "blocked" if isinstance(rep, dict) and rep.get("state") == "blocked" and rep.get("kind") == "permission" else "other"


def read_answer(dir_fd, req_id, sid, terminal, uid):
    try:
        fd = os.open(f"{req_id}.answer.json", FILE_FLAGS, dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    except OSError:
        return "invalid"
    with os.fdopen(fd, "rb") as handle:
        st = os.fstat(handle.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or (st.st_mode & 0o077) or st.st_size > ANSWER_MAX_BYTES:
            return "invalid"
        if st.st_size == 0:
            return "empty"
        raw = handle.read(ANSWER_MAX_BYTES + 1)
    try:
        ans = json.loads(raw.decode("utf-8")) if len(raw) <= ANSWER_MAX_BYTES else None
    except (UnicodeDecodeError, ValueError):
        return "invalid"
    if (isinstance(ans, dict) and type(ans.get("v")) is int and ans["v"] == 1 and ans.get("id") == req_id
            and ans.get("session") == sid and ans.get("terminal") == terminal and ans.get("decision") in ("accept", "decline")):
        return ans["decision"]
    return "invalid"


def wait_decision(dir_fd, req_id, sid, terminal, wait_s, stopped, wake_fd):
    state = read_state(terminal)
    if stopped[0] or state in ("unreadable", "gone"):
        return None
    uid, started = os.getuid(), time.monotonic()
    deadline, next_state, saw_blocked, empty_n, unread_n = started + wait_s, started + STATE_POLL_S, state == "blocked", 0, 0
    while not stopped[0]:
        ans = read_answer(dir_fd, req_id, sid, terminal, uid)
        if ans in ("accept", "decline"):
            return None if stopped[0] else ans
        if ans == "invalid" or (ans == "empty" and (empty_n := empty_n + 1) >= 4):
            return None
        now = time.monotonic()
        if now >= deadline:
            return None
        if now >= next_state:
            state, next_state = read_state(terminal), time.monotonic() + STATE_POLL_S
            if stopped[0] or state == "gone":
                return None
            if state == "blocked":
                saw_blocked, unread_n = True, 0
            elif state == "other":
                if saw_blocked or (time.monotonic() - started) >= START_GRACE_S:
                    return None
            elif (unread_n := unread_n + 1) >= 2:
                return None
        left = min(ANSWER_POLL_S, max(0.0, deadline - time.monotonic()))
        if left > 0:
            try:
                select.select([wake_fd], [], [], left)
            except (InterruptedError, OSError):
                pass
    return None


def main():
    terminal = os.environ.get("HC_TERMINAL_ID", "")
    if not TERMINAL_ID_RE.fullmatch(terminal):
        return
    try:
        data = json.load(sys.stdin)
    except ValueError:
        return
    wait_s = wait_seconds()
    built = build_record(data, terminal, wait_s)
    if built is None:
        return
    req_id, rec, encoded = built
    dir_fd = open_spool_dir()
    if dir_fd is None:
        return
    stopped, (r_fd, w_fd) = [False], os.pipe()
    os.set_blocking(r_fd, False); os.set_blocking(w_fd, False)
    prev_wake = signal.set_wakeup_fd(w_fd, warn_on_full_buffer=False)
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, lambda _s, _f: stopped.__setitem__(0, True))
    wrote, decision = False, None
    try:
        final_name = write_record(dir_fd, req_id, encoded)
        wrote = True
        try:
            prune_spool(dir_fd, time.time(), final_name)
        except OSError:
            pass
        decision = wait_decision(dir_fd, req_id, rec["session"], terminal, wait_s, stopped, r_fd)
    finally:
        if wrote:
            try:
                write_record(dir_fd, req_id, jbytes({**rec, "status": "closed", "closed_at": iso_utc(dt.datetime.now(dt.timezone.utc))}), exclusive=False)
            except OSError:
                pass
        if not stopped[0] and decision in ("accept", "decline"):
            receipt = {"v": 1, "id": req_id, "session": rec["session"], "terminal": terminal,
                       "decision": decision, "consumed_at": iso_utc(dt.datetime.now(dt.timezone.utc))}
            try:
                write_record(dir_fd, req_id, jbytes(receipt), final_name=f"{req_id}.receipt.json", exclusive=False)
            except OSError:
                pass
            if not stopped[0]:
                dec_obj = {"behavior": "allow"} if decision == "accept" else {"behavior": "deny", "message": DENY_MESSAGE, "interrupt": False}
                sys.stdout.write(json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": dec_obj}}, ensure_ascii=False, separators=(",", ":")) + "\n")
                sys.stdout.flush()
        try:
            signal.set_wakeup_fd(prev_wake)
        except (ValueError, OSError):
            pass
        os.close(r_fd); os.close(w_fd); os.close(dir_fd)


if __name__ == "__main__":
    try:
        main()
    except Exception:  # never block Claude Code's prompt; never exit 2 (contract R5)
        pass
    sys.exit(0)
