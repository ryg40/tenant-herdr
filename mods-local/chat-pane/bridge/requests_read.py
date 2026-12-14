#!/usr/bin/env python3
"""Read-only bounded spool reader for chat-pane bridge (local or via `hc exec --on <machine>`)."""
import datetime as dt, hashlib, json, os, re, stat, sys, time
from pathlib import Path

TERM_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
SESS_RE = re.compile(r"\A[A-Za-z0-9-]{1,128}\Z")
NAME_RE = re.compile(r"\A(req_[0-9a-f]{32})\.json\Z")
ISO_RE = re.compile(r"\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z\Z")
BAD_TOOL, BAD_ARG = re.compile(r"[\x00-\x1f\x7f]"), re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
# A Pi question record (pi-requests.js): each C0 character but tab and new line, DEL and C1; none in the call ID.
BAD_TEXT, BAD_CALL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]"), re.compile(r"[\x00-\x1f\x7f-\x9f]")
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
KINDS = ("permission", "question", "claude-question")

def reply(obj, code=0):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.exit(code)

def open_spool():
    override = os.environ.get("HERDR_CHAT_REQUESTS_DIR", "").strip()
    try:
        if override:
            parts = [p for p in Path(override).parts if p != "/"]
            if "\x00" in override or not os.path.isabs(override) or not parts or "." in parts or ".." in parts:
                return None, "spool_invalid"
            fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        else:
            home = os.environ.get("HOME", "")
            if not home or "\x00" in home or not os.path.isabs(home):
                return None, "spool_invalid"
            fd, parts = os.open(home.rstrip("/") or "/", DIR_FLAGS), (".local", "state", "herdr-app", "chat-requests")
    except FileNotFoundError:
        return None, "missing"
    except OSError:
        return None, "spool_unavailable"
    try:
        for part in parts:
            nxt = os.open(part, DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = nxt
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or (st.st_mode & 0o077):
            os.close(fd)
            return None, "spool_unsafe"
        return fd, None
    except FileNotFoundError:
        os.close(fd)
        return None, "missing"
    except OSError:
        os.close(fd)
        return None, "spool_unavailable"

def unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate key")
    return obj

def sanitize(raw, expected_id, terminal, session, kind="permission"):
    status = raw.get("status") if isinstance(raw, dict) else None
    if (not isinstance(raw, dict) or raw.get("v") != 1 or raw.get("type") != "request.open"
            or raw.get("kind") != kind or status not in ("pending", "closed")
            or raw.get("id") != expected_id or raw.get("terminal") != terminal or raw.get("session") != session):
        return None
    tool, arg, trunc = raw.get("tool"), raw.get("arg"), raw.get("arg_truncated")
    created, expires = raw.get("created_at"), raw.get("expires_at")
    if kind == "question":
        return sanitize_question(raw, expected_id, terminal, session, status, created, expires)
    if (not isinstance(tool, str) or not tool or len(tool) > 128 or BAD_TOOL.search(tool)
            or not isinstance(arg, str) or len(arg) > 2000 or BAD_ARG.search(arg)
            or not isinstance(trunc, bool) or not isinstance(created, str) or not ISO_RE.fullmatch(created)
            or (expires is not None and (not isinstance(expires, str) or not ISO_RE.fullmatch(expires)))):
        return None
    try:
        tool.encode("utf-8")
        arg.encode("utf-8")
        created_dt = dt.datetime.fromisoformat(created.replace("Z", "+00:00"))
        exp_dt = dt.datetime.fromisoformat(expires.replace("Z", "+00:00")) if expires is not None else None
    except (UnicodeEncodeError, ValueError):
        return None
    rec = {"id": expected_id, "session": session, "terminal": terminal, "kind": "permission", "status": status,
           "method": "terminal", "tool": tool, "arg": arg, "arg_truncated": trunc, "created_at": created}
    if expires is not None:
        rec["expires_at"] = expires
    return created_dt, exp_dt, rec

# A text of a question record as cleanQuestions of pi-requests.js checks it. JS trim() also strips U+FEFF.
def text_ok(v, limit, optional=False):
    if v is None:
        return optional
    if not isinstance(v, str) or len(v) > limit or BAD_TEXT.search(v) or not v.replace("\ufeff", "").strip():
        return False
    try:
        v.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True

# The questions of a record with the fields of the contract only, or None (cleanQuestions of pi-requests.js).
def clean_questions(qs):
    if not isinstance(qs, list) or not 1 <= len(qs) <= 4:
        return None
    out, seen = [], set()
    for q in qs:
        opts = q.get("options") if isinstance(q, dict) else None
        if (not isinstance(opts, list) or not 1 <= len(opts) <= 4 or not text_ok(q.get("question"), 2000)
                or q["question"] in seen or not text_ok(q.get("header"), 128, True) or not isinstance(q.get("multi_select"), bool)):
            return None
        seen.add(q["question"])
        labels, options = set(), []
        for o in opts:
            if not isinstance(o, dict) or not text_ok(o.get("label"), 256) or o["label"] in labels or not text_ok(o.get("description"), 1000, True):
                return None
            labels.add(o["label"])
            options.append({"label": o["label"], "description": o.get("description")})
        out.append({"question": q["question"], "header": q.get("header"), "multi_select": q["multi_select"], "options": options})
    return out

# A question record, checked before the selection: an invalid record hides no valid one.
def sanitize_question(raw, expected_id, terminal, session, status, created, expires):
    call, qs = raw.get("tool_call_id"), clean_questions(raw.get("questions"))
    agent = raw.get("agent")
    if agent == "claude" and (type(raw["v"]) is not int or raw.get("tool") != "AskUserQuestion"
                              or not isinstance(raw.get("prompt_id"), str)
                              or not SESS_RE.fullmatch(raw["prompt_id"])):
        return None
    if (agent not in ("pi", "claude") or not isinstance(call, str) or not call or BAD_CALL.search(call) or qs is None
            or not isinstance(created, str) or not ISO_RE.fullmatch(created)
            or not isinstance(expires, str) or not ISO_RE.fullmatch(expires)):
        return None
    try:
        if len(call.encode("utf-8")) > 1024:
            return None
        if agent == "claude":
            key = json.dumps(["claude", terminal, session, raw["prompt_id"], call], ensure_ascii=False, separators=(",", ":"))
            if "req_" + hashlib.sha256((key + "\n").encode("utf-8")).hexdigest()[:32] != expected_id:
                return None
        created_dt = dt.datetime.fromisoformat(created.replace("Z", "+00:00"))
        exp_dt = dt.datetime.fromisoformat(expires.replace("Z", "+00:00"))
    except (UnicodeEncodeError, ValueError):
        return None
    return created_dt, exp_dt, {"id": expected_id, "session": session, "terminal": terminal, "kind": "question", "agent": agent,
                                "status": status, "tool_call_id": call, "questions": qs, "created_at": created, "expires_at": expires}


def main():
    argc = len(sys.argv)
    if (argc not in (3, 4) or not TERM_RE.fullmatch(sys.argv[1]) or not SESS_RE.fullmatch(sys.argv[2])
            or (argc == 4 and sys.argv[3] not in KINDS)):
        reply({"ok": False, "error": "invalid_args"}, 1)
    terminal, session, kind = sys.argv[1], sys.argv[2], sys.argv[3] if argc == 4 else "permission"
    # The original "question" reader (including the Pi card) still returns only Pi records.
    agent = "claude" if kind == "claude-question" else "pi"
    if kind == "claude-question":
        kind = "question"
    dir_fd, err = open_spool()
    if err == "missing":
        reply({"ok": True, "now_ms": time.time_ns() // 1_000_000, "records": []})
    if err or dir_fd is None:
        reply({"ok": False, "error": err or "spool_unavailable"}, 1)
    uid, out = os.getuid(), []
    try:
        names = os.listdir(dir_fd)
        if agent == "claude":
            claimed = {n.split(".")[0] for n in names if n.endswith((".answer.json", ".receipt.json"))}
        for name in [n for n in names if NAME_RE.fullmatch(n)][:256]:
            if agent == "claude" and name[:-5] in claimed:
                continue
            try:
                fd = os.open(name, FILE_FLAGS, dir_fd=dir_fd)
            except OSError:
                continue
            with os.fdopen(fd, "rb") as handle:
                st = os.fstat(handle.fileno())
                if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or (st.st_mode & 0o077) or not (0 < st.st_size <= 16384):
                    continue
                data = handle.read(16385)
            if len(data) <= 16384:
                try:
                    raw = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object if agent == "claude" else None)
                    clean = sanitize(raw, name[:-5], terminal, session, kind)
                    if clean is not None and (kind != "question" or clean[2]["agent"] == agent):
                        out.append(clean)
                except (UnicodeDecodeError, ValueError, RecursionError):
                    pass
    except OSError:
        reply({"ok": False, "error": "spool_unavailable"}, 1)
    finally:
        os.close(dir_fd)
    now = dt.datetime.now(dt.timezone.utc)
    now_ms = int(now.timestamp() * 1000)
    out.sort(key=lambda item: (item[0], item[2]["id"]), reverse=True)
    records = []
    if kind == "question":
        # The newest record of each call, closed records included: requests.mjs takes the one of the running call.
        calls = set()
        for _c_dt, c_exp, c_rec in out:
            if c_rec["tool_call_id"] not in calls:
                calls.add(c_rec["tool_call_id"])
                if c_rec["status"] == "pending" and c_exp > now:
                    records.append(c_rec)
    # Never fall back to an older pending record when the newest record is closed or expired (L1).
    elif out:
        newest_dt, exp_dt, newest = out[0]
        if exp_dt is None:
            for c_dt, c_exp, c_rec in out[1:]:
                if c_exp is not None and (newest_dt - c_dt).total_seconds() <= 5.0:
                    exp_dt, newest = c_exp, c_rec
                    break
        if newest["status"] == "pending" and (exp_dt is None or exp_dt > now):
            records = [newest]
    reply({"ok": True, "now_ms": now_ms, "records": records})

if __name__ == "__main__":
    main()
