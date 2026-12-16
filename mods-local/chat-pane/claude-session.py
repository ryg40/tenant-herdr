#!/usr/bin/env python3
"""Claude Code hook of chat-pane (SessionStart, SessionEnd and PreToolUse on AskUserQuestion): the Claude Code twin of pi-session.js.

On SessionStart it writes the OSC 7501 child record desktop-chat with the session ID (title) and
the transcript path (msg) to Claude Code's terminal; on SessionEnd it clears the record. On
PreToolUse (matcher AskUserQuestion) it does nothing (`record()` returns None, prints nothing,
exits 0), so it does not change the permission flow of the tool; Claude Code writes a waiting
question into its session file only with a matching PreToolUse hook (Claude Code 2.1.337). The root
record (Claude Code's own working/done/idle report) stays as it is. Desktop Chat checks the
record before each follow-up (`hc send --if-record desktop-chat=<id>`), and finds a Claude Code
that it did not start by it.

It acts only in a herdr-core terminal (HC_TERMINAL_ID), never prints to stdout (Claude Code reads
the hook's output), and always exits 0. Claude Code runs hooks without a terminal, so the record
goes to the terminal of the Claude Code process: the first parent that is not a shell or Python.
When that process has no terminal (claude -p in a pipe, for example) nothing is written.
All `ps` calls of one run and its wait for its turn (below) share one deadline of 2 s, and the
record goes in one write that does not block (a full terminal drops it). The reads of standard
input and of the order file are not bounded by that deadline. Standard library and `ps` only.

The hook can run twice for one event: a Desktop Chat from the + menu passes it with --settings,
and the Claude Code settings can hold it too (with other text: the same text runs once). Both
runs write the same record. Claude Code does not wait for SessionStart hooks before it takes
input, so a slow run of a start can end after a /clear, whose SessionEnd and next SessionStart are
newer. So the runs of one terminal take turns (a lock), and a run writes nothing over the record of
an event that started after it: an order file per terminal device keeps the start time of the
last event that wrote (herdr-chat-pane-<uid>/ in XDG_RUNTIME_DIR, else in the temp folder; a few
bytes each, gone when that folder is cleared). That time never goes back: a second run of the
same event keeps the later time. The order is the order in which the runs start, not the order of
Claude Code's events (the hook gets none): a run that Claude Code starts late counts as late.

A run with a valid event and a terminal that cannot take its turn before the deadline, or cannot
use, read or write the order file, writes the clear record and nothing else: an older record must
not stay when this run cannot tell if its event is newer. The chat then sends nothing until a
later run reports again. Such a clear can remove the valid record of a newer event: that is the
safe side. A note that cannot be read is replaced by a mark of the time of that clear, so the
runs that start later report again. Without file locks (fcntl), a terminal or a valid event, a
run writes nothing.

Settings (`scripts/mods-local claude-hook --config DIR --apply` adds them; the command names this file in the app home, in single quotes as
the menu passes it, a ' in the path as '\''):
  "hooks": {
    "SessionStart": [{"hooks": [{"type": "command", "command": "python3 -I '<app home>/mods/chat-pane/claude-session.py'"}]}],
    "SessionEnd":   [{"hooks": [{"type": "command", "command": "python3 -I '<app home>/mods/chat-pane/claude-session.py'"}]}],
    "PreToolUse":   [{"matcher": "AskUserQuestion", "hooks": [{"type": "command", "command": "python3 -I '<app home>/mods/chat-pane/claude-session.py'"}]}]
  }
"""
import base64
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time

try:
    import fcntl
except ImportError:  # no file locks here: the hook writes nothing
    fcntl = None

# The clock of the order, the same for every process since the boot: CLOCK_MONOTONIC. On Linux it
# is the clock of time.monotonic(); on macOS that one starts at 0 in each Python 3.9 process.
_CLOCK = getattr(time, "CLOCK_MONOTONIC", None)


def clock():
    return time.clock_gettime(_CLOCK) if _CLOCK is not None else time.monotonic()


# The start of this run: its place in the order of the hook's events, taken before any slow step.
STARTED = clock()
# The boot of this computer as this run sees it: order times of another boot do not compare.
BOOT = time.time() - STARTED

RECORD = "desktop-chat"
APP = "claude-code"
CLEAR = "state=clear"
# An order note is about 130 bytes; a longer one is not of this hook.
NOTE_MAX = 1024
SESSION_ID_RE = re.compile(r"\A[A-Za-z0-9-]+\Z")
# The programs that can stand between Claude Code and this hook.
RUNNERS = {"sh", "bash", "dash", "zsh", "fish", "ksh", "ash", "python3", "python", "env"}
MAX_PARENTS = 8
# One deadline for all `ps` calls and the turn of one run together.
DEADLINE_S = 2.0
END = STARTED + DEADLINE_S
# Order times whose boot differs by more than this are of another boot (or a clock change, a suspend).
BOOT_SLACK_S = 5.0


def b64(text):
    return base64.b64encode(text.encode("utf-8")).decode("ascii")


def process(pid, timeout):
    """(tty, parent pid, program name) of `pid`, or None (also when `ps` takes longer than `timeout`)."""
    try:
        out = subprocess.run(["ps", "-o", "tty=,ppid=,comm=", "-p", str(pid)],
                             capture_output=True, text=True, timeout=timeout).stdout.split(None, 2)
    except (OSError, subprocess.SubprocessError):
        return None
    if len(out) != 3 or not out[1].isdigit():
        return None
    return out[0], int(out[1]), os.path.basename(out[2].strip())


def agent_tty():
    """The terminal device of the Claude Code process that runs this hook, or None (also after the deadline)."""
    pid = os.getppid()
    for _ in range(MAX_PARENTS):
        left = END - clock()
        if pid <= 1 or left <= 0:
            return None
        info = process(pid, left)
        if info is None:
            return None
        tty, parent, name = info
        if name.lstrip("-") not in RUNNERS:
            # Claude Code itself: its terminal, or none.
            return None if tty in ("?", "??", "-", "") else "/dev/" + tty
        pid = parent
    return None


def record(data):
    """The fields of the record for this hook event, or None."""
    if data.get("agent_id"):
        return None  # a subagent's event
    event = data.get("hook_event_name")
    if event == "SessionEnd":
        return CLEAR
    sid, path = data.get("session_id"), data.get("transcript_path")
    if (event != "SessionStart" or not isinstance(sid, str) or not SESSION_ID_RE.fullmatch(sid)
            or not isinstance(path, str) or not os.path.isabs(path)):
        return None
    return f"state=idle:app={APP}:title={b64(sid)}:msg={b64(path)}"


def order_path(tty):
    """The order file of terminal `tty` in this user's private folder, or None."""
    base = os.environ.get("XDG_RUNTIME_DIR") or ""
    if not os.path.isabs(base) or not os.path.isdir(base):
        base = tempfile.gettempdir()
    folder = os.path.join(base, f"herdr-chat-pane-{os.getuid()}")
    try:
        os.mkdir(folder, 0o700)
    except FileExistsError:
        pass
    info = os.lstat(folder)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        return None  # not a private folder of this user
    return os.path.join(folder, re.sub(r"[^A-Za-z0-9]+", "-", tty).strip("-"))


def take_turn(path):
    """The open order file, locked for this run, or None (also after the deadline). Closing it ends the turn."""
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except BlockingIOError:
            if clock() >= END:
                os.close(fd)
                return None
            time.sleep(0.01)


def read_note(fd):
    """The note of the last event that wrote: a dict, None for none yet (an empty file), or False
    when it cannot be read (not a note of this hook, or a torn one)."""
    raw = os.pread(fd, NOTE_MAX + 1, 0)
    if not raw:
        return None
    try:
        last = json.loads(raw) if len(raw) <= NOTE_MAX else None
    except ValueError:
        return False
    if (not isinstance(last, dict) or not isinstance(last.get("t"), (int, float))
            or not isinstance(last.get("boot"), (int, float))):
        return False
    return last


def same_boot(last):
    return abs(last["boot"] - BOOT) <= BOOT_SLACK_S


def newer_wrote(last, event, session):
    """True when the order note names another event (or session) that started after this run."""
    if not last or not same_boot(last):
        return False
    return last["t"] > STARTED and (last.get("event"), last.get("session")) != (event, session)


def write_note(fd, note):
    """Replaces the order note; False when it was not written whole."""
    data = json.dumps(note).encode()
    os.ftruncate(fd, 0)
    return os.pwrite(fd, data, 0) == len(data)


def write_record(tty, fields):
    """One OSC 7501 write of `fields` to `tty`. It never raises: a failure writes nothing."""
    # Its own open file, non-blocking: Claude Code's own descriptors of the terminal keep their mode.
    try:
        fd = os.open(tty, os.O_WRONLY | os.O_NOCTTY | os.O_NONBLOCK)
    except OSError:
        return
    try:
        if os.isatty(fd):
            data = f"\x1b]7501;id={RECORD}:{fields}\x1b\\".encode("ascii")
            # One write; a full terminal (EAGAIN) gets nothing. A part of it would leave the OSC
            # string open: one more try to end it, which may fail the same way.
            if 0 < os.write(fd, data) < len(data):
                os.write(fd, b"\x1b\\")
    except OSError:
        pass
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def report(fd, tty, fields, event, session):
    """The step of a run in its turn (`fd`: the locked order file). True when it wrote its record
    or a newer event wrote; False when the order file cannot be read or written."""
    last = read_note(fd)
    if last is False:
        # The last event is unknown. A mark of now: every run that started before it (the one that
        # wrote the note too) writes nothing, and the next events report again.
        write_note(fd, {"t": clock(), "boot": BOOT, "event": None, "session": None})
        return False
    if newer_wrote(last, event, session):
        return True
    # The time never goes back: a run of the same event that started before the last one keeps
    # the later time, so an event that started between the two still writes nothing.
    at = max(STARTED, last["t"]) if last and same_boot(last) else STARTED
    # The order first: a run that Claude Code ends after this still counts as this event.
    if not write_note(fd, {"t": at, "boot": BOOT, "event": event, "session": session}):
        return False
    write_record(tty, fields)
    return True


def main():
    if not os.environ.get("HC_TERMINAL_ID") or fcntl is None:
        return
    try:
        data = json.load(sys.stdin)
    except ValueError:
        return
    fields = record(data) if isinstance(data, dict) else None
    tty = agent_tty() if fields else None
    if not tty:
        return
    try:
        path = order_path(tty)
        fd = take_turn(path) if path else None
    except Exception:
        fd = None
    if fd is None:
        # No turn: an older record must not stay (see the docstring).
        write_record(tty, CLEAR)
        return
    try:
        done = report(fd, tty, fields, data.get("hook_event_name"), data.get("session_id"))
    except Exception:
        done = False
    try:
        if not done:
            write_record(tty, CLEAR)
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


if __name__ == "__main__":
    try:
        main()
    except Exception:  # never fail Claude Code's start or end
        pass
    sys.exit(0)
