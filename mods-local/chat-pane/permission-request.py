#!/usr/bin/env python3
"""Claude Code PermissionRequest hook of chat-pane: waits for an answer as data."""
import datetime as dt, errno, hashlib, json, os, re, runpy, secrets, select, signal, stat, subprocess, sys, time
from pathlib import Path

SESSION_ID_RE = re.compile(r"\A[A-Za-z0-9-]{1,128}\Z")
TERMINAL_ID_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
RECORD_NAME_RE = re.compile(r"\Areq_[0-9a-f]{32}\.json\Z")
AUX_NAME_RE = re.compile(r"\Areq_[0-9a-f]{32}\.(?:answer|receipt)\.json\Z")
TMP_NAME_RE = re.compile(r"\A\.tmp\.req_[0-9a-f]{32}\.[0-9]+\.[0-9a-f]{8}\Z")
TOOL_MAX, ARG_MAX, RECORD_MAX_BYTES, ANSWER_MAX_BYTES = 128, 2000, 16384, 4096
WAIT_S, STATE_POLL_S, ANSWER_POLL_S, START_GRACE_S, HC_TIMEOUT_S = 600.0, 0.25, 0.05, 2.0, 0.75
MAX_AGE_S, MAX_RECORDS, DENY_MESSAGE = 3600, 200, "Denied from the phone."
# Claude Code 2.1.353 writes the call row of a question 0.1 to 1.7 s after PermissionRequest.
ROW_WAIT_S, ROW_POLL_S = 3.0, 0.05
NO_HARD_LINKS = {errno.EPERM, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS}
ARG_KEYS = ("command", "cmd", "file_path", "notebook_path", "path", "url", "uri", "pattern", "query", "skill", "description")
SPOOL_PARTS = (".local", "state", "herdr-app", "chat-requests")
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC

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


def same_json(left, right):
    # Python equality treats true as 1 and false as 0, even inside a question.
    return json.dumps(left, sort_keys=True) == json.dumps(right, sort_keys=True)


# Only tool_use blocks use id and name for the tool. In the spool, id names the request.
ALIASES = {
    "call": ("tool_use_id", "toolUseId", "toolUseID", "tool_call_id", "toolCallId", "call_id", "callId", "id"),
    "tool": ("tool_name", "toolName", "tool", "name"),
    "session": ("session_id", "sessionId", "session"),
    "prompt": ("prompt_id", "promptId"),
    "agent": ("agent_id", "agentId"),
    "side": ("isSidechain", "is_sidechain"),
    "terminal": ("terminal", "terminal_id", "terminalId", "address"),
    "report": ("status", "report"),
}
MISSING, CONFLICT, NOT_YET = object(), object(), object()


class IncompleteTranscript(ValueError):
    pass


def identity(obj, field, tool_use=False):
    value = MISSING
    for key in ALIASES[field]:
        if key not in obj or (not tool_use and key in ("id", "name")):
            continue
        if value is not MISSING and not same_json(value, obj[key]):
            return CONFLICT
        value = obj[key]
    return value


def identities(obj, inherited=None, *, tool_use=False):
    fields = dict(inherited or {})
    for field in ALIASES:
        if field == "report":  # Only hc uses status as a report.
            continue
        value = identity(obj, field, tool_use)
        if value is MISSING:
            continue
        if value is CONFLICT or (field in fields and not same_json(value, fields[field])):
            raise ValueError("conflicting question identity")
        fields[field] = value
    # Bad markers are not evidence of a different branch. The poll skips a bad
    # row, but the full scan must refuse a decision while it remains damaged.
    if not isinstance(fields.get("side", False), bool) or not isinstance(obj.get("isMeta", False), bool):
        raise ValueError("invalid question marker")
    agent = fields.get("agent")
    if agent is not None and (not isinstance(agent, str) or not agent or re.search(r"[\s\x00-\x1f\x7f-\x9f]", agent)):
        raise ValueError("invalid agent ID")
    return fields


def side_chain(fields):
    return fields.get("agent") is not None or fields.get("side") is True


def question_row(row, sid, terminal):
    if row.get("type") not in ("assistant", "user"):
        return None
    fields = identities(row)
    if side_chain(fields):
        return None
    session = fields.get("session", sid)
    if not isinstance(session, str) or not SESSION_ID_RE.fullmatch(session):
        raise ValueError("invalid row session")
    if session != sid:
        return None
    if fields.get("terminal", terminal) != terminal:
        raise ValueError("wrong terminal")
    fields["terminal"] = terminal
    content = row["message"]["content"]
    use = row["type"] == "assistant"
    block_type = "tool_use" if use else "tool_result"
    blocks = [b for b in content if b.get("type") == block_type] if isinstance(content, list) else []
    if row.get("isMeta") is True and (use or not blocks):
        return None
    if not use and not blocks:
        return "prompt", fields, []
    if not use and "session" not in fields:
        raise ValueError("unbound result")
    tools = []
    for block in blocks:
        ids = identities(block, {**fields, "session": sid}, tool_use=use)
        if side_chain(ids):
            continue
        call = block.get("id") if use else identity(block, "call")
        if not isinstance(call, str) or not call:
            raise ValueError("missing tool ID")
        tools.append((ids, block))
    return ("call" if use else "result"), fields, tools


def transcript_rows(data, helper, terminal, *, polling=False):
    path, sid = Path(data["transcript_path"]), data["session_id"]
    if not path.is_absolute() or path.name != sid + ".jsonl":
        raise ValueError("wrong transcript")
    with os.fdopen(os.open(path, FILE_FLAGS), "rb") as handle:
        st = os.fstat(handle.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
            raise ValueError("unsafe transcript")
        start = max(0, st.st_size - 4 * 1024 * 1024)
        if start:
            handle.seek(start - 1)
        partial = start and handle.read(1) != b"\n"
        lines = handle.read(st.st_size - start).split(b"\n")
    if lines.pop() and not polling:
        raise IncompleteTranscript("incomplete transcript")
    for line in lines[1 if partial else 0:]:
        if not line:
            continue
        try:
            row = json.loads(line, object_pairs_hook=helper["unique_object"])
            if polling and row.get("type") != "user":
                continue
            parsed = question_row(row, sid, terminal)
            if parsed:
                yield parsed
        except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
            if not polling:
                raise


def pending_call(data, helper, terminal=None):
    # Results span the whole window, even before a call. Only the current prompt
    # can supply the question. Count ID reuse across all tools and prompts.
    questions, counts, completed, prompt = {}, {}, set(), None
    for kind, fields, tools in transcript_rows(data, helper, terminal):
        if kind == "prompt":
            prompt = fields.get("prompt") if "session" in fields else None
        if prompt == data["prompt_id"] and fields.get("prompt", prompt) != prompt:
            return None
        for ids, block in tools:
            call = ids["call"]
            if prompt == data["prompt_id"] and ids.get("prompt", prompt) != prompt:
                return None
            if kind == "result":
                completed.add(call)
            else:
                counts[call] = counts.get(call, 0) + 1
                if block.get("name") == "AskUserQuestion":
                    questions[call] = (prompt, block["input"])
    pending = questions.keys() - completed
    # A later row can still bring the call of this prompt. Every other mismatch is a refusal.
    if prompt != data["prompt_id"] or not any(questions[c][0] == prompt for c in pending):
        return NOT_YET
    if len(pending) != 1:
        return None
    call = next(iter(pending))
    call_prompt, tool_input = questions[call]
    if (call_prompt != prompt or len(call.encode()) > 1024 or re.search(r"[\x00-\x1f\x7f-\x9f]", call)
            or counts[call] != 1 or not same_json(tool_input, data["tool_input"])
            or identity(data, "call") not in (MISSING, call)):
        return None
    return call


def completed_call(data, helper, rec):
    for kind, _, tools in transcript_rows(data, helper, rec["terminal"], polling=True):
        if kind == "result" and any(ids["call"] == rec["tool_call_id"] and ids.get("prompt", rec["prompt_id"]) == rec["prompt_id"]
                                    and ids.get("tool", rec["tool"]) == rec["tool"] for ids, _ in tools):
            return True
    return False


def poll_call(data, helper, terminal):
    # Read again only when the transcript changed: each read parses up to 4 MiB.
    end, seen = time.monotonic() + ROW_WAIT_S, None
    while True:
        try:
            st = os.stat(data["transcript_path"], follow_symlinks=False)
            mark = (st.st_size, st.st_mtime_ns)
        except (OSError, KeyError, TypeError, ValueError):
            mark = None  # The read below then fails as before.
        if mark is None or mark != seen:
            seen = mark
            try:
                call = pending_call(data, helper, terminal)
            except IncompleteTranscript:  # Claude Code is writing the row now.
                call = NOT_YET
            if call is not NOT_YET:
                return call
        if time.monotonic() >= end:
            return None
        time.sleep(ROW_POLL_S)


def question_record(data, terminal, wait_s, helper):
    prompt, inp = data.get("prompt_id"), data.get("tool_input")
    if (not isinstance(prompt, str) or not SESSION_ID_RE.fullmatch(prompt)
            or side_chain(identities(data, {"terminal": terminal}))
            or not isinstance(inp, dict) or set(inp) != {"questions"}
            or not isinstance(inp["questions"], list) or not 1 <= len(inp["questions"]) <= 4):
        return None
    questions = []
    for q in inp["questions"]:
        if (not isinstance(q, dict) or set(q) != {"question", "header", "multiSelect", "options"}
                or not isinstance(q["header"], str) or not isinstance(q["options"], list) or not 2 <= len(q["options"]) <= 4):
            return None
        options = []
        for opt in q["options"]:
            if (not isinstance(opt, dict) or not {"label", "description"} <= set(opt) <= {"label", "description", "preview"}
                    or not isinstance(opt["description"], str) or not isinstance(opt.get("preview", ""), str)):
                return None
            options.append({"label": opt["label"], "description": opt["description"]})
        questions.append({"question": q["question"], "header": q["header"], "multi_select": q["multiSelect"], "options": options})
    if not helper["questions_ok"](questions):
        return None
    call = poll_call(data, helper, terminal)
    if not call:
        return None
    sid = data["session_id"]
    # Identical hook registrations for one call must contend for the same exclusive file.
    key = jbytes(["claude", terminal, sid, prompt, call])
    rid = "req_" + hashlib.sha256(key).hexdigest()[:32]
    now = dt.datetime.now(dt.timezone.utc)
    rec = {"v": 1, "type": "request.open", "id": rid, "session": sid, "terminal": terminal,
           "kind": "question", "agent": "claude", "tool": "AskUserQuestion", "status": "pending",
           "prompt_id": prompt, "tool_call_id": call, "questions": questions, "created_at": iso_utc(now),
           "expires_at": iso_utc(now + dt.timedelta(seconds=wait_s))}
    if len(jbytes({**rec, "status": "closed", "closed_at": rec["created_at"]})) <= RECORD_MAX_BYTES:
        return rid, rec, jbytes(rec)


def build_record(data, terminal, wait_s, helper):
    if not isinstance(data, dict) or data.get("agent_id") or data.get("hook_event_name") != "PermissionRequest":
        return None
    sid, raw_tool = data.get("session_id"), data.get("tool_name")
    if not isinstance(sid, str) or not SESSION_ID_RE.fullmatch(sid) or not isinstance(raw_tool, str) or not raw_tool.strip():
        return None
    tool = clip_inline(raw_tool, TOOL_MAX)
    if helper:
        return question_record(data, terminal, wait_s, helper)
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


def write_record(dir_fd, req_id, encoded, final_name=None, exclusive=True, require_link=False):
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
                if require_link or exc.errno not in NO_HARD_LINKS:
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


def read_state(terminal, kind, helper, rec=None):
    env = {k: v for k, v in os.environ.items() if k != "HC_TERMINAL_ID"}
    try:
        res = subprocess.run(["hc", "get", "--json", terminal], stdin=subprocess.DEVNULL,
                             capture_output=True, text=True, timeout=HC_TIMEOUT_S, env=env)
    except (OSError, subprocess.SubprocessError):
        return "unreadable"
    if res.returncode == 3:
        return "gone"
    try:
        term = json.loads(res.stdout, object_pairs_hook=helper and helper["unique_object"]) if res.returncode == 0 else None
    except ValueError:
        return "unreadable"
    if not isinstance(term, dict) or term.get("address") != terminal:
        return "unreadable"
    if term.get("state") not in (None, "live"):
        return "gone"
    rep = term.get("status") if isinstance(term.get("status"), dict) else term.get("report")
    if helper:
        try:
            fields = identities(term, identities(rec) if rec else None)
            if identity(term, "report") is CONFLICT or side_chain(fields):
                return "unreadable"
            if isinstance(rep, dict) and (side_chain(identities(rep, fields)) or rep.get("app") != "claude-code"):
                return "other"
        except ValueError:
            return "unreadable"
    return "blocked" if isinstance(rep, dict) and rep.get("state") == "blocked" and rep.get("kind") == kind else "other"


def read_answer(dir_fd, rec, uid, helper):
    req_id, sid, terminal = rec["id"], rec["session"], rec["terminal"]
    limit = helper["QUESTION_MAX"] if helper else ANSWER_MAX_BYTES
    try:
        fd = os.open(f"{req_id}.answer.json", FILE_FLAGS, dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    except OSError:
        return "invalid"
    with os.fdopen(fd, "rb") as handle:
        st = os.fstat(handle.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or (st.st_mode & 0o077) or st.st_size > limit:
            return "invalid"
        if st.st_size == 0:
            return "empty"
        raw = handle.read(limit + 1)
    if helper:
        parsed = helper["parse_input"](raw)
        if not parsed or parsed[:4] != (req_id, sid, terminal, "accept") or parsed[5] != rec["tool_call_id"]:
            return "invalid"
        return raw if helper["answers_ok"](parsed[4], rec["questions"]) else "invalid"
    try:
        ans = json.loads(raw.decode("utf-8")) if len(raw) <= limit else None
    except (UnicodeDecodeError, ValueError):
        return "invalid"
    if (isinstance(ans, dict) and set(ans) == {"v", "id", "session", "terminal", "decision"}
            and type(ans.get("v")) is int and ans["v"] == 1 and ans.get("id") == req_id
            and ans.get("session") == sid and ans.get("terminal") == terminal and ans.get("decision") in ("accept", "decline")):
        return ans["decision"]
    return "invalid"


def wait_decision(dir_fd, rec, deadline, stopped, wake_fd, helper, data):
    terminal, kind = rec["terminal"], rec["kind"]
    state = read_state(terminal, kind, helper, rec)
    last_change = None
    if stopped[0] or state in ("unreadable", "gone"):
        return None
    uid, started = os.getuid(), time.monotonic()
    next_state, saw_blocked, empty_n, unread_n = started + STATE_POLL_S, state == "blocked", 0, 0
    while not stopped[0]:
        ans = read_answer(dir_fd, rec, uid, helper)
        if isinstance(ans, bytes) or ans in ("accept", "decline"):
            if stopped[0] or (helper and (read_state(terminal, kind, helper, rec) != "blocked" or time.monotonic() >= deadline)):
                return None
            return ans
        if ans == "invalid" or (ans == "empty" and (empty_n := empty_n + 1) >= 4):
            return None
        now = time.monotonic()
        if now >= deadline:
            return None
        if now >= next_state:
            if helper:
                if not same_json(helper["read_json"](dir_fd, rec["id"] + ".json", RECORD_MAX_BYTES, uid)[0], rec):
                    return None
                # A partial append or a read error does not prove completion.
                try:
                    st = os.stat(data["transcript_path"], follow_symlinks=False)
                    change = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
                    if change != last_change:
                        if completed_call(data, helper, rec):
                            return None
                        last_change = change
                except (OSError, ValueError):
                    pass
            state, next_state = read_state(terminal, kind, helper, rec), time.monotonic() + STATE_POLL_S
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


def finish_question(dir_fd, data, rec, raw, stopped, deadline, helper):
    if not isinstance(raw, bytes) or stopped[0] or pending_call(data, helper, rec["terminal"]) != rec["tool_call_id"]:
        return
    answer = json.loads(raw, object_pairs_hook=helper["unique_object"])
    questions = data["tool_input"]["questions"]
    values = {}
    for a in answer["answers"]:
        text = a["custom_text"]
        values[questions[a["question_index"]]["question"]] = ", ".join(a["selected"] + ([] if text is None else [text]))
    decision = {"behavior": "allow", "updatedInput": {"questions": questions, "answers": values}}
    wire = jbytes({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}})
    receipt = jbytes({**answer, "type": "question.receipt"})
    rid = rec["id"]
    def live():
        return not stopped[0] and time.monotonic() < deadline and iso_utc(dt.datetime.now(dt.timezone.utc)) < rec["expires_at"]
    # The final hc get can block. Do not acknowledge a changed or removed answer.
    if read_answer(dir_fd, rec, os.getuid(), helper) == raw and live():
        write_record(dir_fd, rid, receipt, final_name=f"{rid}.receipt.json", require_link=True)
        if live():
            sys.stdout.buffer.write(wire)
            sys.stdout.buffer.flush()


def main():
    terminal = os.environ.get("HC_TERMINAL_ID", "")
    if not TERMINAL_ID_RE.fullmatch(terminal):
        return
    try:
        raw = sys.stdin.read()
        data = json.loads(raw)
    except ValueError:
        return
    wait_s = wait_seconds()
    # Reuse the installed helper's validators. It also runs standalone via python3 -I -c.
    helper = None
    # A tool-name conflict leaves the original tool_name permission route in control.
    if (isinstance(data, dict) and data.get("tool_name") == "AskUserQuestion" and not data.get("agent_id")
            and identity(data, "tool") is not CONFLICT):
        helper = runpy.run_path(str(Path(__file__).with_name("request-answer.py")))
        data = json.loads(raw, object_pairs_hook=helper["unique_object"])
    built = build_record(data, terminal, wait_s, helper)
    if built is None:
        return
    req_id, rec, encoded = built
    deadline = time.monotonic() + wait_s
    dir_fd = open_spool_dir()
    if dir_fd is None:
        return
    stopped, (r_fd, w_fd) = [False], os.pipe()
    os.set_blocking(r_fd, False); os.set_blocking(w_fd, False)
    prev_wake = signal.set_wakeup_fd(w_fd, warn_on_full_buffer=False)
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(sig, lambda _s, _f: stopped.__setitem__(0, True))
    wrote, decision = False, None
    try:
        if helper:
            for suffix in ("answer", "receipt"):
                try:
                    os.lstat(f"{req_id}.{suffix}.json", dir_fd=dir_fd)
                    return
                except FileNotFoundError:
                    pass
        final_name = write_record(dir_fd, req_id, encoded, require_link=bool(helper))
        wrote = True
        try:
            prune_spool(dir_fd, time.time(), final_name)
        except OSError:
            pass
        decision = wait_decision(dir_fd, rec, deadline, stopped, r_fd, helper, data)
    finally:
        if wrote:
            try:
                if helper and not same_json(helper["read_json"](dir_fd, final_name, RECORD_MAX_BYTES, os.getuid())[0], rec):
                    decision = None
                write_record(dir_fd, req_id, jbytes({**rec, "status": "closed", "closed_at": iso_utc(dt.datetime.now(dt.timezone.utc))}), exclusive=False)
                if helper:
                    finish_question(dir_fd, data, rec, decision, stopped, deadline, helper)
            except OSError:
                pass
        if not helper and not stopped[0] and decision in ("accept", "decline"):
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
