#!/usr/bin/env python3
"""Fixed answer helper for chat-pane permission requests and Pi questions (local or `python3 -I -c <source>`)."""
import datetime as dt, errno, json, os, re, secrets, stat, sys, time
from pathlib import Path

REQ_RE, SESS_RE = re.compile(r"\Areq_[0-9a-f]{32}\Z"), re.compile(r"\A[A-Za-z0-9-]{1,128}\Z")
TERM_RE, ISO_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z"), re.compile(r"\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z\Z")
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
# O_NONBLOCK: a FIFO in the spool does not block the open; the fstat of read_json refuses it.
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
NEW_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
NO_HARD_LINKS = {errno.EPERM, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS}
STDIN_MAX, RECORD_MAX, RECEIPT_MAX, WAIT_S, POLL_S = 4096, 16384, 4096, 2.0, 0.025
# A Pi question (the input has `answers`): the bounds of pi-requests.js. Each C0 character but tab and new line,
# DEL, C1 and a lone surrogate can drive the terminal.
QUESTION_MAX, BAD_TEXT = 16384, re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]")
CODES, ENTRY_KEYS = ("not_found", "invalid_answer", "invalid_payload", "unsupported_host"), {"question_index", "selected", "custom_text"}
RECEIPT_KEYS = {"v", "id", "session", "terminal", "decision", "applied", "code"}

def reply(obj, code):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()
    sys.exit(code)

fail = lambda result: reply({"ok": False, "result": result}, 1)

# A text of the bounds (JavaScript trim: \ufeff is blank too); None only when `nullable`. Nothing is cut.
ok_text = lambda v, limit, nullable=False: (nullable if v is None else isinstance(v, str) and len(v) <= limit
                                            and not BAD_TEXT.search(v) and bool(v.replace("\ufeff", "").strip()))

def questions_ok(qs):
    if not isinstance(qs, list) or not 1 <= len(qs) <= 4:
        return False
    for i, q in enumerate(qs):
        if (not isinstance(q, dict) or not ok_text(q.get("question"), 2000) or any(q["question"] == p.get("question") for p in qs[:i])
                or not ok_text(q.get("header"), 128, True) or type(q.get("multi_select")) is not bool
                or not isinstance(q.get("options"), list) or not 1 <= len(q["options"]) <= 4
                or not all(isinstance(o, dict) and ok_text(o.get("label"), 256) and ok_text(o.get("description"), 1000, True) for o in q["options"])
                or len({o["label"] for o in q["options"]}) != len(q["options"])):
            return False
    return True

# Each question one time; a known label with no repeat; one choice: one label or a text; several: at least one.
def answers_ok(answers, qs):
    seen = set()
    for a in answers:
        i, sel, n = a["question_index"], a["selected"], len(a["selected"]) + (a["custom_text"] is not None)
        if (not 0 <= i < len(qs) or i in seen or len(set(sel)) != len(sel) or n == 0 or (n != 1 and not qs[i]["multi_select"])
                or any(label not in [o["label"] for o in qs[i]["options"]] for label in sel)):
            return False
        seen.add(i)
    return len(seen) == len(qs)

def parse_input():
    raw = sys.stdin.buffer.read(QUESTION_MAX + 1) if len(sys.argv) == 1 else b""
    try:
        d = json.loads(raw.decode("utf-8")) if 0 < len(raw) <= QUESTION_MAX else None
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None
    ask = isinstance(d, dict) and "answers" in d
    if not isinstance(d, dict) or set(d) != {"v", "id", "session", "terminal", "decision"} | ({"answers"} if ask else set()) \
            or len(raw) > (QUESTION_MAX if ask else STDIN_MAX):
        return None
    v, rid, sid, term, dec = d["v"], d["id"], d["session"], d["terminal"], d["decision"]
    if (type(v) is not int or v != 1 or not isinstance(rid, str) or not REQ_RE.fullmatch(rid)
            or not isinstance(sid, str) or not SESS_RE.fullmatch(sid)
            or not isinstance(term, str) or not TERM_RE.fullmatch(term) or dec not in (("accept",) if ask else ("accept", "decline"))):
        return None
    answers = d.get("answers")
    if ask and not (isinstance(answers, list) and all(
            isinstance(a, dict) and set(a) == ENTRY_KEYS and type(a["question_index"]) is int and isinstance(a["selected"], list)
            and all(isinstance(label, str) for label in a["selected"]) and ok_text(a["custom_text"], 2000, True) for a in answers)):
        return None
    return rid, sid, term, dec, answers

def open_spool():
    override = os.environ.get("HERDR_CHAT_REQUESTS_DIR", "").strip()
    try:
        if override:
            parts = [p for p in Path(override).parts if p != "/"]
            if "\x00" in override or not os.path.isabs(override) or not parts or "." in parts or ".." in parts:
                return None, "invalid"
            fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        else:
            home = os.environ.get("HOME", "")
            if not home or "\x00" in home or not os.path.isabs(home):
                return None, "invalid"
            fd, parts = os.open(home.rstrip("/") or "/", DIR_FLAGS), (".local", "state", "herdr-app", "chat-requests")
    except FileNotFoundError:
        return None, "unknown"
    except OSError:
        return None, "invalid"
    try:
        for part in parts:
            nxt = os.open(part, DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = nxt
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or (st.st_mode & 0o077):
            os.close(fd)
            return None, "invalid"
        return fd, None
    except FileNotFoundError:
        os.close(fd); return None, "unknown"
    except OSError:
        os.close(fd); return None, "invalid"

def read_json(dir_fd, name, limit, uid):
    try:
        fd = os.open(name, FILE_FLAGS, dir_fd=dir_fd)
    except FileNotFoundError:
        return None, "missing"
    except OSError:
        return None, "invalid"
    with os.fdopen(fd, "rb") as handle:
        st = os.fstat(handle.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or (st.st_mode & 0o077) or not (0 < st.st_size <= limit):
            return None, "invalid"
        raw = handle.read(limit + 1)
    try:
        obj = json.loads(raw.decode("utf-8")) if len(raw) <= limit else None
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None, "invalid"
    return (obj, None) if isinstance(obj, dict) else (None, "invalid")

def write_all(fd, data):
    view = memoryview(data)
    while view:
        n = os.write(fd, view)
        if n <= 0:
            raise OSError(errno.EIO, "short write")
        view = view[n:]
    os.fsync(fd)

def claim(dir_fd, rid, encoded):
    ans_name, tmp_name = f"{rid}.answer.json", f".tmp.{rid}.{os.getpid()}.{secrets.token_hex(4)}"
    fd = os.open(tmp_name, NEW_FLAGS, 0o600, dir_fd=dir_fd)
    try:
        try: write_all(fd, encoded)
        finally: os.close(fd)
        try: os.link(tmp_name, ans_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        except FileExistsError: return "replayed"
        except OSError as exc:
            if exc.errno not in NO_HARD_LINKS: raise
            try: afd = os.open(ans_name, NEW_FLAGS, 0o600, dir_fd=dir_fd)
            except FileExistsError: return "replayed"
            try: write_all(afd, encoded)
            finally: os.close(afd)
        return "accepted"
    finally:
        try: os.unlink(tmp_name, dir_fd=dir_fd)
        except OSError: pass

def main():
    parsed = parse_input()
    if parsed is None: fail("invalid")
    rid, sid, term, dec, answers = parsed
    ask = answers is not None
    dir_fd, err = open_spool()
    if err or dir_fd is None: fail(err or "invalid")
    uid = os.getuid()
    try:
        rec, rerr = read_json(dir_fd, f"{rid}.json", RECORD_MAX, uid)
        if rerr == "missing": fail("unknown")
        if (rerr or type(rec.get("v")) is not int or rec["v"] != 1 or rec.get("id") != rid
                or rec.get("session") != sid or rec.get("terminal") != term
                or not ((rec.get("kind") == "question" and rec.get("agent") == "pi" and questions_ok(rec.get("questions"))) if ask
                        else (rec.get("kind") == "permission" and rec.get("arg_truncated") is False))):
            fail("invalid")
        # A question also needs no receipt yet: a receipt before the claim would confirm an answer that the publisher never took.
        for name in (f"{rid}.answer.json", f"{rid}.receipt.json") if ask else (f"{rid}.answer.json",):
            try: os.lstat(name, dir_fd=dir_fd); fail("replayed")
            except FileNotFoundError: pass
        exp = rec.get("expires_at")
        try: exp_dt = dt.datetime.fromisoformat(exp.replace("Z", "+00:00")) if isinstance(exp, str) and ISO_RE.fullmatch(exp) else None
        except ValueError: exp_dt = None
        if rec.get("status") != "pending" or exp_dt is None or dt.datetime.now(dt.timezone.utc) >= exp_dt: fail("stale")
        if ask and not answers_ok(answers, rec["questions"]): fail("invalid")
        body = {"v": 1, "id": rid, "session": sid, "terminal": term, "decision": dec}
        if ask: body["answers"] = [{k: a[k] for k in ("question_index", "selected", "custom_text")} for a in answers]
        encoded = (json.dumps(body, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        if len(encoded) > QUESTION_MAX: fail("invalid")
        try:
            if claim(dir_fd, rid, encoded) == "replayed": fail("replayed")
        except OSError: fail("invalid")
        deadline, confirmed, code = time.monotonic() + WAIT_S, False, None
        while True:
            obj, err = read_json(dir_fd, f"{rid}.receipt.json", RECEIPT_MAX, uid)
            # A question receipt also says whether the publisher applied the answer, and if not, why.
            if (err is None and type(obj.get("v")) is int and obj["v"] == 1 and obj.get("id") == rid
                    and obj.get("session") == sid and obj.get("terminal") == term and obj.get("decision") == dec
                    and (not ask or set(obj) == RECEIPT_KEYS and ((obj["applied"] is True and obj["code"] is None)
                                                                  or (obj["applied"] is False and obj["code"] in CODES)))):
                confirmed, code = True, obj.get("code") if ask else None
                break
            left = deadline - time.monotonic()
            if left <= 0: break
            time.sleep(min(POLL_S, left))
        if code: reply({"ok": False, "result": "not_applied", "code": code}, 1)
        reply({"ok": True, "result": "accepted", "confirmed": confirmed}, 0)
    finally:
        os.close(dir_fd)

if __name__ == "__main__":
    main()
