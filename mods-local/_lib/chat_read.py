#!/usr/bin/env python3
"""Read-only incremental transcript reader, shared in mods/_lib (chat-pane runs it).

Standard library only. Prints one JSON object to stdout:
  {
    "ok": true,
    "path": "/abs/path/to/session.jsonl" | null,
    "reason": null | "no_claude_session" | "ambiguous_claude_session"
              | "claude_fallback_unsupported_system"
              | "no_pi_session" | "ambiguous_pi_session"
              | "no_agy_session" | "no_agy_transcript" | "agy_unsupported_system",
    "guessed": false | true,
    "found_by": "open_files" | "log" | "claude_sessions" | "claude_open_files"   (optional),
    "file_id": "dev:ino" | null,
    "pi_missing_path": "/abs/path/to/session.jsonl"   (only when --pi-id/--pi-path is under Pi roots and missing),
    "reset": false,
    "offset": 12345,
    "size": 12345,
    "mtime_ms": 1767225600000   (the last change of the file; absent with no file),
    "head": {"bytes": 312, "sha256": "<hex>"}   (--verify-only with a session ID only),
    "eof": true,
    "lines": ["{...}", ...]
  }

"guessed" is true when:
- a manually attached Pi session was found by the folder and time fallback (find_pi_transcript step 2), or
- a Claude Code session with no desktop-chat record was found by the process fallback (find_claude_fallback).
The chat treats a guessed session as read-only and sends nothing to it.

A Claude Code session with an explicit ID (--claude-id: the menu's launch ID, or the ID that
the session reported in its desktop-chat record) is found by its ID only:
<config root>/projects/*/<id>.jsonl, where the roots are CLAUDE_CONFIG_DIR and ~/.claude, or
the path that the session reported (--claude-path) when it has that shape. No process of the
computer is inspected when an explicit ID is given.

Without an explicit ID, find_claude_fallback (Linux only, via /proc) locates the Claude Code
process inside the terminal (--pid within --shell-pid), checks its process-bound session
registry (<config root>/sessions/<pid>.json verified against /proc/<pid>/stat starttime) or
its open tasks directory fd (/proc/<pid>/fd -> .../claude-<uid>/<slug>/<id>/tasks), and reads
that session file as guessed=true (read-only). On non-Linux systems without /proc it returns
"claude_fallback_unsupported_system" and no session.

An agy (Antigravity CLI) session is found from its process, on Linux only (find_agy_transcript):
--pid is the foreground process of the terminal and --shell-pid the process of the terminal. The
reader reads only /proc of that process and of its parents, and ~/.gemini/antigravity-cli. It
writes nothing.
On another system it gives "agy_unsupported_system" and no session.
"""
import argparse
import datetime
import hashlib
import json
import os
import pathlib
import re
import signal
import stat
import sys

TIMEOUT_SECONDS = 8
DEFAULT_MAX_BYTES = 3 * 1024 * 1024  # fewer spawns on a large transcript; text that doubles in JSON (quotes, backslashes) stays under the 8 MiB stdout cap of exec()
HEADER_MAX_BYTES = 65536
SKIP_SCAN_CHUNK = 65536
CLOCK_SLACK = 2
PI_HARNESSES = ("pi", "pi-bolt")
SESSION_ID_RE = re.compile(r"\A[A-Za-z0-9-]+\Z")
SKIPPED_LONG_ENTRY = json.dumps({"type": "chat_pane_skipped", "reason": "long_entry"})
# agy 1.5.20: the files of a conversation in the agy home, and the log line of the conversation that
# the process shows (written at its start, after /fork and after /resume).
AGY_HOME = ("~", ".gemini", "antigravity-cli")
AGY_TRANSCRIPT = (".system_generated", "logs", "transcript_full.jsonl")
# A log line: "I1129 05:15:40.059450    1512 conversation_manager.go:1282] Streaming conversation <id>".
AGY_STREAMING_RE = re.compile(rb"[IWEF]\d{4} [0-9:.]+ +\d+ [^\]\s]+\] Streaming conversation ([A-Za-z0-9-]+)\s*\Z")
AGY_LOG_MAX_BYTES = 16 * 1024 * 1024
PROC_MAX_DEPTH = 64
CLAUDE_PROC_NAMES = ("claude", "claude1", "claude2", "claude3")
CLAUDE_STARTED_AT_SLACK_S = 60.0
# A process with more open files than this gets no answer from its open files (fail closed).
CLAUDE_FD_SCAN_MAX = 4096


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.write("\n")


def fail(error, code=1):
    emit({"ok": False, "error": str(error), "guessed": False})
    sys.exit(code)


def parse_iso_epoch(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value / 1000.0 if value > 1e12 else float(value)
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def claude_config_roots(extra=()):
    """Claude Code's config folders: optional extra roots, CLAUDE_CONFIG_DIR when set, then ~/.claude."""
    out = []
    for raw in (*extra, os.environ.get("CLAUDE_CONFIG_DIR"), "~/.claude"):
        if not raw:
            continue
        try:
            root = pathlib.Path(os.path.expanduser(raw)).resolve()
        except OSError:
            continue
        if root not in out and root.is_dir():
            out.append(root)
    return out


def claude_file_session(path):
    """The sessionId of the first record that names one (within HEADER_MAX_BYTES), or None."""
    try:
        with open(path, "rb") as f:
            return first_session_id(f)
    except OSError:
        return None


def first_session_id(f, taken=None):
    """From the start of the open binary file `f`. `taken` (a list) gets each line that it read."""
    seen = 0
    while seen < HEADER_MAX_BYTES:
        line = f.readline(HEADER_MAX_BYTES)
        if taken is not None:
            taken.append(line)
        if not line:
            return None
        seen += len(line)
        try:
            d = json.loads(line)
        except ValueError:
            return None
        if isinstance(d, dict) and "sessionId" in d:
            return d["sessionId"] if isinstance(d["sessionId"], str) else None
    return None


def find_claude_transcript(session_id, hint_path, roots=None, ambiguous_reason="no_claude_session", contain=False):
    """The transcript of Claude Code session `session_id`, found by its ID only.

    Candidates: <root>/projects/*/<id>.jsonl for each config root (claude_config_roots), and
    `hint_path` (the path that the session reported itself) when it has that same shape. A
    candidate counts only when its first record that names a session names this one. Exactly one
    distinct file: its path. None or more than one: no session (never a guess by folder or time).
    With `contain`, a candidate also counts only when its real path is inside the real `projects`
    folder of one of the roots: a link in a project folder cannot lead to a file outside them.
    """
    if not isinstance(session_id, str) or not SESSION_ID_RE.fullmatch(session_id):
        return None, "no_claude_session"
    name = f"{session_id}.jsonl"
    cands = []
    if isinstance(hint_path, str) and os.path.isabs(hint_path):
        hint = pathlib.Path(hint_path)
        if hint.name == name and hint.parent.parent.name == "projects":
            cands.append(hint)
    project_dirs = []
    for root in (claude_config_roots() if roots is None else roots):
        cands.extend(pathlib.Path(root, "projects").glob(f"*/{name}"))
        try:
            project_dirs.append(pathlib.Path(root, "projects").resolve())
        except OSError:
            continue
    found = set()
    for cand in cands:
        try:
            real = cand.resolve()
        except OSError:
            continue
        if contain and not any(real.parent.parent == d for d in project_dirs):
            continue
        if real.name == name and real.is_file() and claude_file_session(real) == session_id:
            found.add(str(real))
    if len(found) == 1:
        return found.pop(), None
    if len(found) > 1:
        return None, ambiguous_reason
    return None, "no_claude_session"


def proc_is_claude(pid):
    """True when /proc/<pid> runs Claude Code: its comm, argv[0], or node running a claude entry."""
    try:
        with open(f"/proc/{pid}/comm", encoding="utf-8", errors="replace") as f:
            if f.read().strip() in CLAUDE_PROC_NAMES:
                return True
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            parts = [p.decode("utf-8", errors="replace") for p in f.read().split(b"\0") if p]
    except OSError:
        return False
    if not parts:
        return False
    base0 = os.path.basename(parts[0])
    if base0 in CLAUDE_PROC_NAMES:
        return True
    if base0 in ("node", "nodejs") and len(parts) >= 2 and os.path.basename(parts[1]) in CLAUDE_PROC_NAMES:
        return True
    return False


def proc_starttime(pid):
    """Field 22 (starttime in clock ticks since boot) of /proc/<pid>/stat as a digit string, or None."""
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8", errors="replace") as f:
            fields = f.read().rsplit(")", 1)[-1].split()
        val = fields[19]
        return val if val.isdigit() else None
    except (OSError, IndexError):
        return None


def proc_boot_time():
    """System boot time in epoch seconds from /proc/stat (`btime`), or None."""
    try:
        with open("/proc/stat", encoding="utf-8", errors="replace") as f:
            for line in f:
                if line.startswith("btime "):
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].isdigit():
                        return float(int(parts[1]))
    except OSError:
        return None
    return None


def proc_start_epoch(starttime):
    """Approximate process start time in epoch seconds from /proc/<pid>/stat starttime, or None."""
    if not starttime or not starttime.isdigit():
        return None
    btime = proc_boot_time()
    if btime is None:
        return None
    try:
        clk = os.sysconf("SC_CLK_TCK")
    except (AttributeError, OSError, ValueError):
        return None
    if not isinstance(clk, int) or clk <= 0:
        return None
    return btime + int(starttime) / float(clk)


def proc_env_value(pid, key):
    """Read one exact environment variable `key` from /proc/<pid>/environ, or None."""
    prefix = f"{key}=".encode("ascii")
    try:
        with open(f"/proc/{pid}/environ", "rb") as f:
            raw = f.read(256 * 1024)
    except OSError:
        return None
    for entry in raw.split(b"\0"):
        if entry.startswith(prefix):
            val = entry[len(prefix) :].decode("utf-8", errors="replace").strip()
            return val or None
    return None


def find_claude_proc(pid, shell_pid):
    """The outermost Claude Code process on the chain from `pid` up to `shell_pid`, or None.

    The outermost one is the session that the terminal shows. A Claude Code that a tool of this
    session started (for example `claude -p`) is deeper in the chain and must not win.
    """
    chain = []
    cur = pid
    seen = set()
    for _ in range(PROC_MAX_DEPTH):
        if cur in seen:
            return None
        seen.add(cur)
        chain.append(cur)
        if cur == shell_pid:
            for candidate in reversed(chain):
                if proc_is_claude(candidate):
                    return candidate
            return None
        cur = proc_parent(cur)
        if not cur:
            return None
    return None


def claude_session_file_ids(claude_pid, starttime, roots):
    """Session IDs from <root>/sessions/<claude_pid>.json verified against `claude_pid` and `starttime`."""
    seen_files = set()
    session_ids = set()
    proc_epoch = None
    for root in roots:
        cand = pathlib.Path(root, "sessions", f"{claude_pid}.json")
        try:
            real = cand.resolve()
        except OSError:
            continue
        if real in seen_files or not real.is_file():
            continue
        seen_files.add(real)
        try:
            with open(real, "rb") as f:
                raw = f.read(HEADER_MAX_BYTES + 1)
            if len(raw) > HEADER_MAX_BYTES:
                continue
            data = json.loads(raw.decode("utf-8", errors="replace"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        rec_pid = data.get("pid")
        if isinstance(rec_pid, bool) or rec_pid != claude_pid:
            continue
        sid = data.get("sessionId")
        if not isinstance(sid, str) or not SESSION_ID_RE.fullmatch(sid):
            continue
        rec_start = data.get("procStart")
        if rec_start is not None:
            if isinstance(rec_start, bool) or str(rec_start) != starttime:
                continue
        else:
            started_at = parse_iso_epoch(data.get("startedAt"))
            if proc_epoch is None:
                proc_epoch = proc_start_epoch(starttime)
            if started_at is None or proc_epoch is None or abs(started_at - proc_epoch) > CLAUDE_STARTED_AT_SLACK_S:
                continue
        session_ids.add(sid)
    return session_ids


def claude_open_task_ids(claude_pid):
    """Session IDs from open .../claude-<uid>/<slug>/<sid>/tasks fds held by `claude_pid`."""
    try:
        uid = os.stat(f"/proc/{claude_pid}").st_uid
        names = os.listdir(f"/proc/{claude_pid}/fd")
    except OSError:
        return set()
    if len(names) > CLAUDE_FD_SCAN_MAX:
        return set()
    want_prefix = f"claude-{uid}"
    found = set()
    for name in names:
        try:
            target = os.readlink(f"/proc/{claude_pid}/fd/{name}")
        except OSError:
            continue
        if target.endswith(" (deleted)"):
            continue
        parts = pathlib.PurePosixPath(target).parts
        if len(parts) < 5 or parts[-1] != "tasks":
            continue
        sid = parts[-2]
        slug = parts[-3]
        bucket = parts[-4]
        if bucket == want_prefix and slug and SESSION_ID_RE.fullmatch(sid):
            found.add(sid)
    return found


def owned_config_dir(raw, claude_pid):
    """True when the real folder of `raw` belongs to this reader's user or to the user of `claude_pid`.

    The value comes from the environment of a process, so it is not trusted: the reader can run
    as root, and a folder of a third user must not become a config root.
    """
    try:
        real = pathlib.Path(os.path.expanduser(raw)).resolve()
        owner = os.stat(real).st_uid
        return real.is_dir() and owner in (os.geteuid(), os.stat(f"/proc/{claude_pid}").st_uid)
    except OSError:
        return False


def find_claude_fallback(pid, shell_pid):
    """Process-bound Claude Code fallback when no desktop-chat record exists.

    Returns (path, reason, found_by, session_id). Linux only (/proc). Never picks by folder alone.
    Always treated as guessed=True (read-only) by main().
    """
    if not sys.platform.startswith("linux") or not os.path.isdir("/proc/self/fd"):
        return None, "claude_fallback_unsupported_system", None, None
    if not (isinstance(pid, int) and pid > 0 and isinstance(shell_pid, int) and shell_pid > 0):
        return None, "no_claude_session", None, None
    claude_pid = find_claude_proc(pid, shell_pid)
    if claude_pid is None:
        return None, "no_claude_session", None, None
    starttime = proc_starttime(claude_pid)
    if starttime is None:
        return None, "no_claude_session", None, None
    proc_cfg = proc_env_value(claude_pid, "CLAUDE_CONFIG_DIR")
    if proc_cfg and not owned_config_dir(proc_cfg, claude_pid):
        proc_cfg = None
    roots = claude_config_roots(extra=(proc_cfg,) if proc_cfg else ())
    if not roots:
        return None, "no_claude_session", None, None

    sid, found_by = None, None
    session_ids = claude_session_file_ids(claude_pid, starttime, roots)
    if len(session_ids) == 1:
        sid, found_by = next(iter(session_ids)), "claude_sessions"
    elif len(session_ids) > 1:
        return None, "ambiguous_claude_session", None, None
    else:
        fd_ids = claude_open_task_ids(claude_pid)
        if len(fd_ids) == 1:
            sid, found_by = next(iter(fd_ids)), "claude_open_files"
        elif len(fd_ids) > 1:
            return None, "ambiguous_claude_session", None, None
        else:
            return None, "no_claude_session", None, None

    # The process can end during the lookup, and its PID go to another process.
    if not proc_is_claude(claude_pid) or not proc_in_terminal(claude_pid, shell_pid) or proc_starttime(claude_pid) != starttime:
        return None, "no_claude_session", None, None

    path, reason = find_claude_transcript(
        sid, None, roots=roots, ambiguous_reason="ambiguous_claude_session", contain=True
    )
    if not path:
        return None, reason, None, None
    return path, None, found_by, sid


def pi_session_dir_name(cwd):
    return "--" + re.sub(r"[/\\:]", "-", re.sub(r"^[/\\]", "", cwd)) + "--"


def pi_agent_dirs():
    home = pathlib.Path.home()
    raw_dirs = [os.environ.get("PI_CODING_AGENT_DIR"), home / ".pi" / "agent"]
    profiles = home / ".pi" / "profiles"
    if profiles.is_dir():
        raw_dirs.extend(sorted(profiles.glob("*")))
    out = []
    for d in raw_dirs:
        if not d:
            continue
        try:
            resolved = pathlib.Path(os.path.expanduser(str(d))).resolve()
        except OSError:
            continue
        if resolved not in out and resolved.is_dir():
            out.append(resolved)
    return out


def is_under_pi_roots(path, agent_dirs, require_file=True):
    try:
        resolved = pathlib.Path(path).resolve()
    except OSError:
        return False
    if require_file and not resolved.is_file():
        return False
    for agent_dir in agent_dirs:
        root = (agent_dir / "sessions").resolve()
        try:
            rel = resolved.relative_to(root)
            if rel.parts:
                return True
        except ValueError:
            continue
    return False


def _pi_path_segments(raw_path):
    if os.name == "nt":
        return re.split(r"[/\\]+", raw_path)
    return raw_path.split("/")


def has_valid_missing_pi_ancestors(raw_path):
    """True when `raw_path` is an absent leaf under valid existing or creatable directories.

    Rejects any `..` traversal component, trailing `.` directory leaf, any existing non-directory
    ancestor, any dangling or non-directory symlink ancestor, and any existing leaf (including a
    direct dangling symlink).
    """
    raw_parts = _pi_path_segments(raw_path)
    if "\x00" in raw_path or ".." in raw_parts or not raw_parts or raw_parts[-1] in ("", "."):
        return False
    p = pathlib.Path(raw_path)
    for anc in reversed(p.parents):
        try:
            st = os.lstat(anc)
        except FileNotFoundError:
            break
        except OSError:
            return False
        if stat.S_ISLNK(st.st_mode):
            try:
                target_st = os.stat(anc)
            except OSError:
                return False
            if not stat.S_ISDIR(target_st.st_mode):
                return False
        elif not stat.S_ISDIR(st.st_mode):
            return False
    try:
        os.lstat(raw_path)
        return False
    except FileNotFoundError:
        return True
    except OSError:
        return False


def pi_header(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            first = f.readline(HEADER_MAX_BYTES)
        d = json.loads(first)
    except (OSError, ValueError):
        return None
    return d if isinstance(d, dict) and d.get("type") == "session" else None


def pi_header_cwd(header):
    if not isinstance(header, dict) or not header.get("cwd"):
        return None
    try:
        return os.path.realpath(str(header["cwd"]))
    except OSError:
        return None


def pi_newer_session(path, started, agent_dirs):
    """True when another session file in the same session folder has a later header timestamp."""
    folder = pathlib.Path(path).parent
    try:
        me = pathlib.Path(path).resolve()
    except OSError:
        return True
    search_dirs = {folder} | {pathlib.Path(a, "sessions", folder.name) for a in agent_dirs}
    for d in search_dirs:
        if not d.is_dir():
            continue
        for other in d.glob("*.jsonl"):
            try:
                if other.resolve() == me:
                    continue
            except OSError:
                continue
            when = parse_iso_epoch((pi_header(other) or {}).get("timestamp"))
            if when is not None and when > started:
                return True
    return False


def saved_pi_record_path(address, name, created_ms, real_cwds, agent_dirs):
    """Validate a saved Herdr-skill Pi session record using _common.py rules.

    The core can give the address to a new terminal later, so the record counts only when it is
    not earlier than the start of this terminal (`created_ms`, CLOCK_SLACK seconds of slack), as
    _common.py core_record does. Without a creation time the record cannot be tied to this
    terminal and does not count.
    """
    if not address or not real_cwds:
        return None
    if isinstance(created_ms, bool) or not isinstance(created_ms, (int, float)) or not created_ms > 0:
        return None
    state_dir = os.environ.get("HERDR_SKILL_STATE_DIR") or os.path.join(
        os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state"),
        "herdr-skill",
    )
    rec_path = os.path.join(state_dir, "panes", address.replace(":", "_").replace("/", "_") + ".json")
    try:
        with open(rec_path, encoding="utf-8") as f:
            rec = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(rec, dict):
        return None
    saved = rec.get("pi_session")
    if (
        not isinstance(saved, dict)
        or rec.get("pane_id") != address
        or saved.get("pane_id") != address
        or rec.get("harness") not in PI_HARNESSES
    ):
        return None
    rec_name = rec.get("name")
    if name is not None and rec_name != name:
        return None
    if rec_name is not None and name is None:
        return None
    path = saved.get("path")
    if not isinstance(path, str) or not os.path.isfile(path) or not is_under_pi_roots(path, agent_dirs):
        return None
    hdr = pi_header(path)
    hcwd = pi_header_cwd(hdr)
    if hcwd is None or hcwd != saved.get("cwd") or hcwd not in real_cwds:
        return None
    started = parse_iso_epoch((hdr or {}).get("timestamp"))
    created = rec.get("created_at_epoch")
    if (
        started is None
        or isinstance(created, bool)
        or not isinstance(created, (int, float))
        or not created >= created_ms / 1000.0 - CLOCK_SLACK
        or started < created - CLOCK_SLACK
        or pi_newer_session(path, started, agent_dirs)
    ):
        return None
    return os.path.realpath(path)


def find_pi_transcript(address, name, created_ms, cwds):
    """Fail-closed Pi session discovery. Returns (path, reason, guessed).

    1. Validated saved record (matching _common.py rules, bounded to Pi session roots), not
       earlier than this terminal (created_ms). An older record is of an earlier terminal with
       the same address and does not count.
    2. Otherwise accept ONLY when exactly ONE session file with the terminal's cwd in its
       header was written at or after the terminal's start (created_ms). This is a guess
       (guessed=True): another Pi of the same folder can have written that file.
    Never chooses by newest write time.
    """
    real_cwds = set()
    for c in cwds:
        try:
            real_cwds.add(os.path.realpath(c))
        except OSError:
            pass
    if not real_cwds:
        return None, "no_pi_session", False
    agent_dirs = pi_agent_dirs()
    saved = saved_pi_record_path(address, name, created_ms, real_cwds, agent_dirs)
    if saved:
        return saved, None, False

    if isinstance(created_ms, bool) or not isinstance(created_ms, (int, float)) or not created_ms > 0:
        return None, "no_pi_session", False
    start_epoch = created_ms / 1000.0

    names = {pi_session_dir_name(c) for c in set(cwds) | real_cwds if c}
    matches = []
    seen = set()
    for agent_dir in agent_dirs:
        for dir_name in names:
            folder = pathlib.Path(agent_dir, "sessions", dir_name)
            if not folder.is_dir():
                continue
            for cand in folder.glob("*.jsonl"):
                try:
                    key = cand.resolve()
                    if key in seen:
                        continue
                    seen.add(key)
                    st = cand.stat()
                except OSError:
                    continue
                if not is_under_pi_roots(key, agent_dirs):
                    continue
                if st.st_mtime < start_epoch - CLOCK_SLACK:
                    continue
                hdr = pi_header(cand)
                if pi_header_cwd(hdr) not in real_cwds:
                    continue
                started = parse_iso_epoch((hdr or {}).get("timestamp"))
                if started is None or started < start_epoch - CLOCK_SLACK:
                    continue
                matches.append(str(key))
    if len(matches) == 1:
        return matches[0], None, True
    if len(matches) > 1:
        return None, "ambiguous_pi_session", False
    return None, "no_pi_session", False


def proc_is_agy(pid):
    """True when /proc/<pid> runs agy: its comm, or the file name of its argv[0]."""
    try:
        with open(f"/proc/{pid}/comm", encoding="utf-8", errors="replace") as f:
            if f.read().strip() == "agy":
                return True
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            argv0 = f.read().split(b"\0", 1)[0].decode("utf-8", errors="replace")
    except OSError:
        return False
    return os.path.basename(argv0) == "agy"


def proc_parent(pid):
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8", errors="replace") as f:
            fields = f.read().rsplit(")", 1)[-1].split()
        return int(fields[1])
    except (OSError, IndexError, ValueError):
        return None


def proc_in_terminal(pid, shell_pid):
    """True when `pid` is the process of the terminal (`shell_pid`) or one of its descendants."""
    cur = pid
    for _ in range(PROC_MAX_DEPTH):
        if cur == shell_pid:
            return True
        cur = proc_parent(cur)
        if not cur:
            return False
    return False


def agy_open_ids(pid, home):
    """(lock IDs, database IDs): the presence/<id>.lock and conversations/<id>.db files that `pid`
    holds open in the agy home, or (None, None) when its open files cannot be read."""
    fd_dir = f"/proc/{pid}/fd"
    try:
        names = os.listdir(fd_dir)
    except OSError:
        return None, None
    locks, dbs = set(), set()
    kinds = ((os.path.join(home, "presence"), ".lock", locks), (os.path.join(home, "conversations"), ".db", dbs))
    for name in names:
        try:
            target = os.readlink(os.path.join(fd_dir, name))
        except OSError:
            continue
        folder, leaf = os.path.split(target)
        for kind_folder, suffix, found in kinds:
            # A deleted file reads as "<path> (deleted)" and matches no suffix.
            if folder == kind_folder and leaf.endswith(suffix) and SESSION_ID_RE.fullmatch(leaf[: -len(suffix)]):
                found.add(leaf[: -len(suffix)])
    return locks, dbs


def agy_log_id(pid, home):
    """The ID of the last `Streaming conversation <id>` line of the process log, or None.

    agy writes its log to the file of its stdout and stderr in <agy home>/log/.
    """
    log_dir = os.path.join(home, "log")
    seen = set()
    last = None
    for fd in ("2", "1"):
        try:
            target = os.readlink(f"/proc/{pid}/fd/{fd}")
        except OSError:
            continue
        if target in seen or os.path.dirname(target) != log_dir:
            continue
        seen.add(target)
        try:
            with open(target, "rb") as f:
                st = os.fstat(f.fileno())
                if not stat.S_ISREG(st.st_mode):
                    continue
                if st.st_size > AGY_LOG_MAX_BYTES:
                    f.seek(st.st_size - AGY_LOG_MAX_BYTES)
                    f.readline()
                for line in f:
                    m = AGY_STREAMING_RE.match(line)
                    if m:
                        last = m.group(1).decode("ascii")
        except OSError:
            continue
        if last:
            return last
    return last


def find_agy_transcript(pid, shell_pid):
    """The transcript of the agy conversation of a terminal. Returns (path, reason, found_by).

    Linux only. `pid` (the foreground process of the terminal) must run agy and be `shell_pid` (the
    process of the terminal) or one of its descendants. Else there is no session: the reader never
    looks for another conversation of the folder. The conversation is
      1. the one presence lock that the process holds open ("open_files"); with no lock open, the
         one conversation database, but only when the log names no conversation;
      2. else the last `Streaming conversation <id>` line of the process log ("log"), when that
         conversation is open or none is.
    The transcript is <agy home>/brain/<id>/.system_generated/logs/transcript_full.jsonl.
    """
    if not sys.platform.startswith("linux") or not os.path.isdir("/proc/self/fd"):
        return None, "agy_unsupported_system", None
    if not (isinstance(pid, int) and pid > 0 and isinstance(shell_pid, int) and shell_pid > 0):
        return None, "no_agy_session", None
    if not proc_is_agy(pid) or not proc_in_terminal(pid, shell_pid):
        return None, "no_agy_session", None
    home = os.path.realpath(os.path.expanduser(os.path.join(*AGY_HOME)))
    locks, dbs = agy_open_ids(pid, home)
    if locks is None:
        return None, "no_agy_session", None
    conv, found_by = None, None
    if len(locks) == 1:
        conv, found_by = next(iter(locks)), "open_files"
    else:
        logged = agy_log_id(pid, home)
        open_ids = locks or dbs
        if logged and (not open_ids or logged in open_ids):
            conv, found_by = logged, "log"
        elif not logged and not locks and len(dbs) == 1:
            conv, found_by = next(iter(dbs)), "open_files"
    # The process can end during the search, and its ID go to another process.
    if conv is None or not proc_is_agy(pid) or not proc_in_terminal(pid, shell_pid):
        return None, "no_agy_session", None
    path = os.path.join(home, "brain", conv, *AGY_TRANSCRIPT)
    try:
        st = os.lstat(path)
    except OSError:
        return None, "no_agy_transcript", None
    if not stat.S_ISREG(st.st_mode) or os.path.realpath(path) != path:
        return None, "no_agy_transcript", None
    return path, None, found_by


def read_from_offset(path, offset, expected_file_id, max_bytes, pi_id=None, verify_only=False, claude_id=None, head=None, times=None):
    """Open once, fstat the open file, verify identity, and return only complete records.

    `times` (a dict) gets "mtime_ms": the last change of this open file, in milliseconds.

    With verify_only and a session ID, `head` (a dict) gets the marker of the bytes that the identity
    check read, from the start of this open file up to the line that names the session: "bytes" (the
    count) and "sha256" (lowercase hex). A later check of the same file can compare them: an append
    keeps them, a session header that changed in place does not."""
    try:
        f = open(path, "rb")
    except OSError as exc:
        fail(f"cannot open transcript: {exc}")
    with f:
        try:
            st = os.fstat(f.fileno())
        except OSError as exc:
            fail(f"cannot stat transcript: {exc}")
        taken = []
        if pi_id is not None:
            # Check the same open file we read, including for a pre-send identity check.
            try:
                first = f.readline(HEADER_MAX_BYTES)
                taken.append(first)
                header = json.loads(first)
            except (ValueError, OSError):
                header = None
            if not isinstance(header, dict) or header.get("type") != "session" or header.get("id") != pi_id:
                fail("Pi session header does not match the live agent.")
        if claude_id is not None:
            # The file of the read names the session too, not only the file that the search found.
            try:
                named = first_session_id(f, taken)
            except OSError:
                named = None
            if named != claude_id:
                fail("Claude Code session file does not match the live agent.")
        file_id = f"{st.st_dev}:{st.st_ino}"
        size = st.st_size
        if times is not None:
            times["mtime_ms"] = st.st_mtime_ns // 1_000_000
        if verify_only:
            if head is not None and taken:
                marked = b"".join(taken)
                head.update(bytes=len(marked), sha256=hashlib.sha256(marked).hexdigest())
            return [], offset, size, True, False, file_id
        reset = False
        if expected_file_id and expected_file_id != file_id:
            offset = 0
            reset = True
        elif offset < 0 or offset > size:
            offset = 0
            reset = True
        if offset == size:
            return [], offset, size, True, reset, file_id

        to_read = min(max_bytes, size - offset)
        try:
            f.seek(offset)
            chunk = f.read(to_read)
        except OSError as exc:
            fail(f"cannot read transcript: {exc}")

        last_nl = chunk.rfind(b"\n")
        if last_nl != -1:
            complete = chunk[: last_nl + 1]
            next_offset = offset + len(complete)
            lines = []
            for raw_line in complete.splitlines():
                text = raw_line.decode("utf-8", errors="replace").strip()
                if text:
                    lines.append(text)
            return lines, next_offset, size, next_offset >= size, reset, file_id

        # No newline in chunk: either a short incomplete tail at EOF, or a record exceeding max_bytes.
        if len(chunk) < max_bytes:
            return [], offset, size, True, reset, file_id

        # Oversized single record: scan forward in the open file to its newline and emit a skip marker.
        pos = offset + len(chunk)
        while pos < size:
            try:
                more = f.read(min(SKIP_SCAN_CHUNK, size - pos))
            except OSError as exc:
                fail(f"cannot read transcript: {exc}")
            if not more:
                break
            nl = more.find(b"\n")
            if nl != -1:
                next_offset = pos + nl + 1
                return [SKIPPED_LONG_ENTRY], next_offset, size, next_offset >= size, reset, file_id
            pos += len(more)

        # Oversized line has no terminating newline yet; wait without returning a fragment.
        return [], offset, size, True, reset, file_id


def parse_args(argv):
    p = argparse.ArgumentParser(add_help=False)
    p.add_argument("--agent", choices=("claude", "pi", "agy"), default=None)
    p.add_argument("--pi-id")
    p.add_argument("--pi-path")
    p.add_argument("--claude-id")
    p.add_argument("--claude-path")
    p.add_argument("--verify-only", action="store_true")
    p.add_argument("--file", default=None)
    p.add_argument("--path", default=None)
    p.add_argument("--file-id", default=None)
    p.add_argument("--created-ms", type=float, default=None)
    p.add_argument("--name", default=None)
    p.add_argument("--cwd", default=None)
    p.add_argument("--fg-cwd", default=None)
    p.add_argument("--address", default=None)
    p.add_argument("--pid", type=int, default=None)
    p.add_argument("--shell-pid", type=int, default=None)
    p.add_argument("--offset", type=int, default=0)
    p.add_argument("--max-bytes", type=int, default=DEFAULT_MAX_BYTES)
    return p.parse_args(argv)


def main(argv=None):
    if hasattr(signal, "SIGALRM"):
        signal.signal(signal.SIGALRM, lambda *_: fail("timed out", code=4))
        signal.alarm(TIMEOUT_SECONDS)

    args = parse_args(sys.argv[1:] if argv is None else argv)
    max_bytes = max(4096, min(args.max_bytes, 6 * 1024 * 1024))
    guessed = False
    found_by = None
    verify_claude_id = None
    pi_missing_path = None

    if args.file:
        target_path = os.path.expanduser(args.file)
        if not os.path.isfile(target_path):
            fail("transcript file not found")
    else:
        if not args.agent:
            fail("missing --agent or --file", code=2)
        cwds = [c for c in (args.fg_cwd, args.cwd) if c]
        if args.agent == "claude":
            if args.claude_id is not None or args.claude_path is not None:
                target_path, missing_reason = find_claude_transcript(args.claude_id, args.claude_path)
                verify_claude_id = args.claude_id
            else:
                target_path, missing_reason, found_by, verify_claude_id = find_claude_fallback(
                    args.pid, args.shell_pid
                )
                if target_path:
                    guessed = True
        elif args.agent == "agy":
            target_path, missing_reason, found_by = find_agy_transcript(args.pid, args.shell_pid)
        elif args.pi_id is not None or args.pi_path is not None:
            raw_parts = _pi_path_segments(args.pi_path) if args.pi_path else []
            trailing_sep = ("/", "\\") if os.name == "nt" else "/"
            if (
                not args.pi_id
                or not args.pi_path
                or not os.path.isabs(args.pi_path)
                or args.pi_path.endswith(trailing_sep)
                or "\x00" in args.pi_path
                or ".." in raw_parts
                or (raw_parts and raw_parts[-1] == ".")
                or not SESSION_ID_RE.fullmatch(args.pi_id)
            ):
                fail("Incomplete Pi session binding.")
            target_path = os.path.realpath(args.pi_path)
            missing_reason = "no_pi_session"
            agent_dirs = pi_agent_dirs()
            if not os.path.exists(args.pi_path):
                if (
                    not has_valid_missing_pi_ancestors(args.pi_path)
                    or not is_under_pi_roots(target_path, agent_dirs, require_file=False)
                ):
                    fail("Pi session is outside the supported session folders.")
                pi_missing_path = target_path
                target_path = None
            elif not is_under_pi_roots(target_path, agent_dirs):
                fail("Pi session is outside the supported session folders.")
        else:
            target_path, missing_reason, guessed = find_pi_transcript(
                args.address, args.name, args.created_ms, cwds
            )
        if not target_path:
            out = {
                "ok": True,
                "path": None,
                "reason": missing_reason,
                "guessed": False,
                "file_id": None,
                "reset": False,
                "offset": 0,
                "size": 0,
                "eof": True,
                "lines": [],
            }
            if pi_missing_path is not None:
                out["pi_missing_path"] = pi_missing_path
            emit(out)
            return

    known_path = args.path or ""
    offset = args.offset
    expected_file_id = args.file_id or None
    reset_from_switch = False
    if known_path and known_path != target_path:
        offset = 0
        expected_file_id = None
        reset_from_switch = True

    head, times = {}, {}
    lines, next_offset, size, eof, reset_from_file, file_id = read_from_offset(
        target_path, offset, expected_file_id, max_bytes, args.pi_id, args.verify_only,
        verify_claude_id if args.agent == "claude" and not args.file else None, head, times,
    )
    out = {
        "ok": True,
        "path": target_path,
        "reason": None,
        "guessed": guessed,
        "file_id": file_id,
        "reset": reset_from_switch or reset_from_file,
        "offset": next_offset,
        "size": size,
        **times,
        "eof": eof,
        "lines": lines,
    }
    if found_by:
        out["found_by"] = found_by
    if head:
        out["head"] = head
    emit(out)


if __name__ == "__main__":
    main()
