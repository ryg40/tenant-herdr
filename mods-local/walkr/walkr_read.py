# The read-only reader of the Walkr panel. The panel starts it as
# `python3 -I walkr_read.py COMMAND` and reads one JSON document from its
# standard output. Standard library only. It writes no file and keeps
# nothing, and it never takes a path from its caller.
#
#   list        the saved sessions: the count of the waiting ones, the
#               newest 100 waiting rows and the newest 100 other rows. A
#               waiting Feedback session whose record the Walkr server reads
#               is a waiting row too; one that waits for nothing is not listed
#   detail ID   one session as bounded text; ID must be a session ID
#   page        the port and private Compare page path of this home's Walkr
#               server on 127.0.0.1 (10 s alarm, 8 s HTTP budget, 16 KiB
#               output limit)
#   page feedback  the same for a Feedback session: the server must serve the
#               Compare and the Feedback folder of this home
#   route       the servr public origin config and live servr identity facts
#               (servr /healthz); sends no token and mints no grant
#   probe ORIGIN PORT  identity facts of a loopback forward ORIGIN using
#               Host: 127.0.0.1:PORT; sends no token and carries no page path
#
# The home is the trust anchor: its real path opens as it is. Each folder
# below it opens from the handle of its parent with O_NOFOLLOW, so a link
# or a file in place of a folder is refused. A file opens with O_NOFOLLOW
# and O_NONBLOCK; the checks (a regular file, within its bound) run on that
# handle before any byte is read, so a FIFO cannot block the reader. These
# are the rules of the earlier app's readers
# (waiting/reader.py, history/open.rs, history/list.rs, history/pending.rs).
#
# The agent token never leaves this process: `page` asks only 127.0.0.1 with
# Python's http.client (no proxy, no redirect), sends the token only after the
# server's `/health` names the pid and protocol of its record, and prints only
# the port and page path. A process of the same user on that port is trusted.
# Standard error carries at most one fixed line, never a value.
import errno
import hashlib
import http.client
import json
import os
import re
import select
import signal
import socket
import stat
import struct
import sys
import time
from datetime import datetime, timedelta, timezone

ENTRY_LIMIT = 5000
KEPT = 100
RECORD_LIMIT = 16 * 1024 * 1024
# A row reads this much of its record; `repo.name` this much (pending.rs).
PREFIX = 8 * 1024
REPO_PREFIX = 64 * 1024
SERVER_LIMIT = 64 * 1024
HEAD_LIMIT = 8 * 1024
ANSWER_LIMIT = 16 * 1024
# Below the 8 MiB that the app keeps of a program's output.
OUTPUT_LIMIT = 6 * 1024 * 1024
LOOKUP_OUTPUT_LIMIT = 16 * 1024
TITLE = 200
FIELD = 8000
OPTION_BYTES = 256 * 1024
ITEMS = 64
SCHEMA = "walkr-compare-session"
FEEDBACK_SCHEMA = "walkr-feedback-session"
# The protocols of the Walkr server (SERVER_PROTOCOL of tenant-pi packages/walkr/src/paths.js) that this
# reader knows: the record, /health, the Compare capabilities and the page answer are the same in each.
# 11 added Feedback mode; 12 switched session ratings to 1-4 whole stars (scale 4); 13 removed ratings and kept these routes;
# 14 added the optional item field `tileWidth`, which this reader does not use.
# A record and a /health of another number are refused.
PROTOCOLS = frozenset((10, 11, 12, 13, 14))
FEEDBACK_PROTOCOL = 11
SESSIONS = (".local", ".walkr", "compare", "sessions")
# Feedback mode keeps its sessions in <root>/sessions (feedback-store.js); its page is the Compare page
# with the session ID as fragment. Its scan has a budget of its own: FEEDBACK_ENTRY_LIMIT entries, and
# FEEDBACK_SECONDS from the start of `list`. It runs in a child process (`within`), so a scan that
# hangs cannot hold the Compare answer. Past either, it gives no row, and the Compare list stays as it is.
FEEDBACK_ROOT = (".local", ".walkr", "feedback")
FEEDBACK_ENTRY_LIMIT = 5000
FEEDBACK_SECONDS = 6
FEEDBACK_REPLY_LIMIT = 4 * 1024 * 1024
# A Feedback session waits while an open item has no response ("partial": some have one).
FEEDBACK_WAITING = ("open", "partial")
STATE = (".human-review",)
SERVR_SERVICE = "tenant-servr"
SERVR_CONFIG_FILE = "config.json"
SERVR_DEFAULT_PORT = 6790
SERVR_SCHEMA = 2
MODULES_LIMIT = 64
MODULE_NAME = re.compile(r"\A[A-Za-z0-9._-]{1,64}\Z")
PROC_TCP = "/proc/net/tcp"
PROC_TCP6 = "/proc/net/tcp6"
PROC_NET_LIMIT = 4 * 1024 * 1024
TCP_LISTEN = "0A"
ADDR4_RE = re.compile(r"\A([0-9A-Fa-f]{8}):([0-9A-Fa-f]{4})\Z")
ADDR6_RE = re.compile(r"\A([0-9A-Fa-f]{32}):([0-9A-Fa-f]{4})\Z")
STATE_RE = re.compile(r"\A[0-9A-Fa-f]{2}\Z")
DEC_RE = re.compile(r"\A[0-9]+\Z")
PUBLIC_KEY = "publicOrigin"
OLD_PUBLIC_KEY = "walkrPublicOrigin"
PUBLIC_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
PUBLIC_ORIGIN = re.compile(
    r"\Ahttps://(?P<name>" + PUBLIC_LABEL + r"(?:\." + PUBLIC_LABEL + r")*)(?::(?P<port>[1-9][0-9]{0,4}))?\Z"
)
PUBLIC_IP_LAST = re.compile(r"\A(?:[0-9]+|0x[0-9a-f]*)\Z")
LOOPBACK_ORIGIN = re.compile(r"\Ahttp://(?P<host>127\.0\.0\.1|localhost|\[::1\]):(?P<port>[1-9][0-9]{0,4})\Z")
PORT_TEXT = re.compile(r"\A[1-9][0-9]{0,4}\Z")
RECORD = "session.json"
SERVER = "server.json"
CAPABILITIES_PATH = "/_walkr/compare/api/capabilities"
FEEDBACK_CAPABILITIES_PATH = "/_walkr/feedback/api/capabilities"
PAGE_API_PATH = "/_walkr/compare/api/page"
# Each command ends itself after this many seconds, wherever it waits.
SECONDS = {"list": 10, "detail": 10, "page": 10, "route": 10, "probe": 10}
PAGE_HTTP_SECONDS = 8.0
TIMED_OUT = 4
SESSION_ID = re.compile(r"\A[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}\Z")
REPO_NAME = re.compile(r"\A[A-Za-z0-9._-]{1,100}\Z")
TOKEN = re.compile(r"\A[\x21-\x7e]{1,1024}\Z")
PAGE_PATH = re.compile(r"\A/_walkr/compare/g/[0-9a-f]{1,256}\Z")
CONTENT_LENGTH = re.compile(r"\A[0-9]{1,8}\Z")
# A key that JavaScript orders as an array index (below 2**32 - 1).
INDEX_KEY = re.compile(r"\A(?:0|[1-9][0-9]{0,9})\Z")
TIME = re.compile(
    r"\A([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt]([0-9]{2}):([0-9]{2}):([0-9]{2})"
    r"(\.[0-9]+)?([Zz]|[+-][0-9]{2}:[0-9]{2})\Z"
)
# Every control character but newline and tab (Rust's `char::is_control`).
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
# The string fields of a row; a field of another type ends the read.
ROW_TEXT = ("schema", "sessionId", "createdAt", "updatedAt", "status", "workflow", "title")
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def flag(name):
    return getattr(os, name, 0)


DIR_FLAGS = os.O_RDONLY | flag("O_DIRECTORY") | flag("O_NOFOLLOW") | flag("O_CLOEXEC")
FILE_FLAGS = os.O_RDONLY | flag("O_NOFOLLOW") | flag("O_NONBLOCK") | flag("O_CLOEXEC")
PROC_FLAGS = os.O_RDONLY | flag("O_NOFOLLOW") | flag("O_CLOEXEC")


def supported():
    """Whether this system can open by handle without following links."""
    return (
        all(hasattr(os, name) for name in ("O_DIRECTORY", "O_NOFOLLOW", "O_NONBLOCK", "O_CLOEXEC"))
        and os.open in os.supports_dir_fd
        and os.stat in os.supports_dir_fd
        and os.scandir in os.supports_fd
        and hasattr(signal, "SIGALRM")
    )


class Missing(Exception):
    """A name that is not there."""


class Refused(Exception):
    """A link, or not the kind of file asked for."""


class TooLarge(Exception):
    """A file over its bound."""


class Invalid(Exception):
    """A record that is not a valid Compare record, or a value whose JavaScript text is not sure."""


class BadResponse(Exception):
    """An HTTP response over its limits, or of another type than JSON."""


class LookupTimedOut(Exception):
    """The server lookup exceeded its deadline."""


# ---- opening ----------------------------------------------------------------


def open_dir(name, parent):
    try:
        return os.open(name, DIR_FLAGS, dir_fd=parent)
    except FileNotFoundError:
        raise Missing()
    except OSError as error:
        # ELOOP (EMLINK on BSD): a link. ENOTDIR: a file in place of a folder.
        if error.errno in (errno.ELOOP, errno.EMLINK, errno.ENOTDIR):
            raise Refused()
        raise


def real_home():
    home = os.path.realpath(os.path.expanduser("~"))
    if not os.path.isabs(home):
        raise Missing()
    return home


def walk(parts, home=None):
    """An open handle of the folder `parts` below the home."""
    root = real_home() if home is None else home
    try:
        folder = os.open(root, os.O_RDONLY | flag("O_DIRECTORY") | flag("O_CLOEXEC"))
    except FileNotFoundError:
        raise Missing()
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.EMLINK, errno.ENOTDIR):
            raise Refused()
        raise
    try:
        for part in parts:
            child = open_dir(part, folder)
            os.close(folder)
            folder = child
    except BaseException:
        os.close(folder)
        raise
    return folder


def owned(info, mode):
    """Whether `info` is of this user with the permission bits `mode` (store-files.js `inspect`)."""
    return info.st_uid == os.getuid() and info.st_mode & 0o777 == mode


def read_file(name, folder, limit, prefix, private=False):
    """At most `prefix` bytes of `name` in `folder`, a regular file of at most `limit` bytes.
    `private`: also of this user, with mode 0600 and one link, as the Walkr server reads a Feedback record."""
    try:
        fd = os.open(name, FILE_FLAGS, dir_fd=folder)
    except FileNotFoundError:
        raise Missing()
    except OSError as error:
        # ENXIO: a socket.
        if error.errno in (errno.ELOOP, errno.EMLINK, errno.ENOTDIR, errno.ENXIO):
            raise Refused()
        raise
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or private and not (info.st_nlink == 1 and owned(info, 0o600)):
            raise Refused()
        if info.st_size > limit:
            raise TooLarge()
        chunks = []
        left = prefix
        while left > 0:
            try:
                chunk = os.read(fd, min(left, 65536))
            except BlockingIOError:
                raise Refused()
            if not chunk:
                break
            chunks.append(chunk)
            left -= len(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


# ---- text and values --------------------------------------------------------


def whole(value):
    # JSON `true` is an int in Python, and `5.0` equals `5`: neither counts.
    return isinstance(value, int) and not isinstance(value, bool)


def clean(text, limit):
    """At most `limit` characters of `text`, without control characters."""
    return CONTROL.sub("", text)[:limit]


def clean_bytes(text, limit):
    """At most `limit` UTF-8 bytes of `text`, cleaned, and whether some was cut."""
    text = CONTROL.sub("", text)
    data = text.encode("utf-8")
    if len(data) <= limit:
        return text, False
    # Only a character cut at the end is dropped: the rest is valid.
    return data[:limit].decode("utf-8", "ignore"), True


def encodable(value):
    """Whether every string of `value` has a UTF-8 form (no lone surrogate)."""
    try:
        json.dumps(value, ensure_ascii=False).encode("utf-8")
        return True
    except (UnicodeEncodeError, ValueError, RecursionError):
        return False


def no_constant(name):
    raise ValueError(name)


DECODER = json.JSONDecoder(parse_constant=no_constant)


def millis(moment):
    return (moment - EPOCH) // timedelta(milliseconds=1)


def parse_time(value):
    """Milliseconds of an RFC 3339 time of a record, or None."""
    match = TIME.match(value) if isinstance(value, str) else None
    if match is None:
        return None
    try:
        zone = match.group(8)
        offset = timedelta(0)
        if zone not in ("Z", "z"):
            offset = timedelta(hours=int(zone[1:3]), minutes=int(zone[4:6]))
            offset = -offset if zone[0] == "-" else offset
        fraction = match.group(7)
        micro = int((fraction[1:] + "000000")[:6]) if fraction else 0
        parts = [int(match.group(n)) for n in range(1, 7)]
        return millis(datetime(*parts, micro, tzinfo=timezone(offset)))
    except (ValueError, OverflowError):
        return None


def name_time(session_id):
    """Milliseconds of the UTC time at the start of a session ID."""
    s = session_id
    try:
        moment = datetime(int(s[0:4]), int(s[4:6]), int(s[6:8]), int(s[9:11]), int(s[11:13]), int(s[13:15]), tzinfo=timezone.utc)
    except ValueError:
        return None
    return millis(moment)


def first(value, other):
    return value if value is not None else other


def status_of(value):
    return value if value in ("open", "submitted") else "other"


# ---- rows -------------------------------------------------------------------


def prefix_text(data):
    """The text of a prefix up to its first invalid UTF-8, as a cut can end inside a character."""
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as error:
        return data[: error.start].decode("utf-8")


def skip(text, at):
    while at < len(text) and text[at] in " \t\r\n":
        at += 1
    return at


def members(text):
    """The top-level members of a JSON object cut at any point, in order,
    until the cut or the first value that does not parse."""
    at = skip(text, 0)
    if not text.startswith("{", at):
        return
    at += 1
    while True:
        at = skip(text, at)
        try:
            key, at = DECODER.raw_decode(text, at)
            at = skip(text, at)
            if not isinstance(key, str) or not text.startswith(":", at):
                return
            value, at = DECODER.raw_decode(text, skip(text, at + 1))
        except (ValueError, RecursionError):
            return
        yield key, value
        at = skip(text, at)
        if not text.startswith(",", at):
            return
        at += 1


def repo_value(value):
    name = value.get("name") if isinstance(value, dict) else None
    return name if isinstance(name, str) and REPO_NAME.match(name) else None


def row_fields(text):
    """The fields of a row from the start of a record, as the earlier app's list.rs
    takes them: the values before the cut count, the first copy of a key
    wins, and a field of another type ends the read. `repo` counts when the
    start holds it."""
    found = {}
    for key, value in members(text):
        if key == "version":
            if found.get("version") is not None or value is None:
                continue
            if not whole(value) or value < 0:
                break
            found["version"] = value
        elif key in ROW_TEXT:
            if key in found:
                continue
            if not isinstance(value, str) or not encodable(value):
                break
            found[key] = value
        elif key == "repo" and "repo" not in found:
            found["repo"] = repo_value(value)
        if len(found) == len(ROW_TEXT) + 2:
            break
    return found


def row(root, name):
    """The row of session folder `name` from the first 8 KiB of its record, or None."""
    try:
        folder = open_dir(name, root)
    except (Missing, Refused, OSError):
        return None
    try:
        data = read_file(RECORD, folder, RECORD_LIMIT, PREFIX)
    except (Missing, Refused, TooLarge, OSError):
        return None
    finally:
        os.close(folder)
    found = row_fields(prefix_text(data))
    version = found.get("version")
    if found.get("schema") != SCHEMA or not whole(version) or version != 1 or found.get("sessionId") != name:
        return None
    title = found.get("title")
    return {
        "id": name,
        "created": first(parse_time(found.get("createdAt")), name_time(name)),
        # The time of the last change: a pick changes it, so a picked session is the newest of the history.
        "updated": parse_time(found.get("updatedAt")),
        "status": status_of(found.get("status")),
        "title": clean(title, TITLE) if isinstance(title, str) else None,
        "repo": found.get("repo"),
        "_repo": "repo" in found,
    }


def repo_of(root, name):
    """`repo.name` from the first 64 KiB of a record; the read stops at `repo`."""
    try:
        folder = open_dir(name, root)
    except (Missing, Refused, OSError):
        return None
    try:
        data = read_file(RECORD, folder, RECORD_LIMIT, REPO_PREFIX)
    except (Missing, Refused, TooLarge, OSError):
        return None
    finally:
        os.close(folder)
    for key, value in members(prefix_text(data)):
        if key == "repo":
            return repo_value(value)
    return None


def newest(item):
    created = item["created"]
    return (created if created is not None else float("-inf"), item["id"])


def latest(item):
    """The order of the history: the last change first (the pick), else the creation."""
    changed = item["updated"] if item["updated"] is not None else item["created"]
    return (changed if changed is not None else float("-inf"), item["id"])


def compare_list(names):
    """At most 5,000 entries of the Compare sessions folder, in the order the
    system gives them, every entry counted; the rows read, sorted newest
    first. Each session ID of the folder goes to `names`."""
    try:
        root = walk(SESSIONS)
    except Missing:
        return {"state": "absent"}
    except Refused:
        return {"state": "refused"}
    rows = []
    taken = 0
    try:
        with os.scandir(root) as entries:
            while taken < ENTRY_LIMIT:
                entry = next(entries, None)
                if entry is None:
                    break
                taken += 1
                name = entry.name
                if not SESSION_ID.match(name):
                    continue
                names.add(name)
                try:
                    if not entry.is_dir(follow_symlinks=False):
                        continue
                except OSError:
                    continue
                found = row(root, name)
                if found is not None:
                    rows.append(found)
        waiting = sorted((item for item in rows if item["status"] == "open"), key=newest, reverse=True)
        history = sorted((item for item in rows if item["status"] != "open"), key=latest, reverse=True)
        # The oldest waiting session of all, also past the KEPT listed ones: the rail button opens it.
        oldest = waiting[-1] if waiting else None
        kept = waiting[:KEPT] + history[:KEPT] + ([oldest] if len(waiting) > KEPT else [])
        for item in kept:
            # Walkr writes `repo` after the brief: a kept row reads up to it.
            if not item.pop("_repo"):
                item["repo"] = repo_of(root, item["id"])
    finally:
        os.close(root)
    return {
        "state": "ok",
        "count": len(waiting),
        # A folder of 5,000 entries may hold more that were not read.
        "limited": taken >= ENTRY_LIMIT,
        "waiting": waiting[:KEPT],
        "history": history[:KEPT],
        "oldest": oldest,
    }


def js_order(value):
    """`value` with the key order of JSON.stringify in the Walkr server: in an object the keys that
    are array indexes first, ascending, then the others in their order. Invalid for a number that is
    not a whole number below 2**53: its JavaScript text can differ from Python's."""
    if isinstance(value, dict):
        index = sorted((key for key in value if INDEX_KEY.match(key) and int(key) < 2 ** 32 - 1), key=int)
        chosen = set(index)
        return {key: js_order(value[key]) for key in index + [key for key in value if key not in chosen]}
    if isinstance(value, list):
        return [js_order(item) for item in value]
    if isinstance(value, float) or (whole(value) and not -(2 ** 53) < value < 2 ** 53):
        raise Invalid()
    return value


def viewable(doc):
    """Whether `summary` and `view` of feedback-store.js take `doc` without an error, so that the page
    gets its row and not "Not readable": `items` a list of objects whose `options` are none or a list
    of objects, `ratings` absent or a list (absent in protocol 13; a list in older records), and
    `expandRequests` none or a list of objects whose pending ones name a list `optionIds`. A few
    shapes that the server takes but never writes are refused too.
    Of what the browser reads with no guard when it loads the session (compare.js `context`): a list
    `clarifications` of objects. Not more: a record with a valid checksum can still fail on the page."""
    items, requests, clarifications = doc.get("items"), doc.get("expandRequests"), doc.get("clarifications")
    if not isinstance(items, list) or not isinstance(requests, (list, type(None))):
        return False
    if "ratings" in doc and not isinstance(doc["ratings"], list):
        return False
    if not isinstance(clarifications, list) or not all(isinstance(entry, dict) for entry in clarifications):
        return False
    for item in items:
        if not isinstance(item, dict):
            return False
        options = item.get("options")
        if not isinstance(options, (list, type(None))) or not all(isinstance(option, dict) for option in options or ()):
            return False
    return all(
        isinstance(request, dict) and (request.get("status") != "pending" or isinstance(request.get("optionIds"), list))
        for request in requests or ()
    )


def feedback_record(data, name):
    """The Feedback record in `data` as the Walkr server takes it (feedback-store.js `#load`), or None:
    a JSON object whose `checksum` is the SHA-256 of JSON.stringify of its other fields, with `schema`,
    `version` 1 and the `sessionId` `name`, that `viewable` takes. A text that this reader cannot repeat
    exactly (a number that is not a whole number below 2**53, a string that is not valid Unicode)
    counts as refused."""
    try:
        doc = json.loads(data.decode("utf-8"), parse_constant=no_constant)
        if not isinstance(doc, dict):
            return None
        checksum = doc.pop("checksum", None)
        text = json.dumps(js_order(doc), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    except (ValueError, RecursionError, Invalid):
        return None
    version = doc.get("version")
    if (
        not isinstance(checksum, str)
        or checksum != hashlib.sha256(text).hexdigest()
        or doc.get("schema") != FEEDBACK_SCHEMA
        or not whole(version)
        or version != 1
        or doc.get("sessionId") != name
        or not viewable(doc)
    ):
        return None
    return doc


def feedback_row(sessions, name):
    """The waiting row of Feedback session folder `name`, or None. The checks are those by which the
    Walkr server reads it (store-files.js `inspect`, feedback-store.js `#load`): a folder of this user
    with mode 0700, a record of this user with mode 0600 and one link, then `feedback_record`. The whole
    record (at most 16 MiB) is read only when its first 8 KiB names a waiting status."""
    try:
        folder = open_dir(name, sessions)
    except (Missing, Refused, OSError):
        return None
    try:
        if not owned(os.fstat(folder), 0o700):
            return None
        start = row_fields(prefix_text(read_file(RECORD, folder, RECORD_LIMIT, PREFIX, private=True)))
        if start.get("status") not in FEEDBACK_WAITING:
            return None
        # One byte over the bound tells a record that grew since its size was seen.
        data = read_file(RECORD, folder, RECORD_LIMIT, RECORD_LIMIT + 1, private=True)
    except (Missing, Refused, TooLarge, OSError):
        return None
    finally:
        os.close(folder)
    doc = feedback_record(data, name) if len(data) <= RECORD_LIMIT else None
    if doc is None or doc.get("status") not in FEEDBACK_WAITING:
        return None
    title = doc.get("title")
    return {
        "id": name,
        "created": first(parse_time(doc.get("createdAt")), name_time(name)),
        "updated": parse_time(doc.get("updatedAt")),
        "status": "open",
        "title": clean(title, TITLE) if isinstance(title, str) else None,
        "repo": repo_value(doc.get("repo")),
        "feedback": True,
    }


def feedback_rows(names):
    """The waiting rows of the Feedback sessions folder. None when the folder is missing, a link or not
    as the Walkr server keeps it (feedback-store.js `#ensureRoot`: a root of this user that only this
    user can write, a sessions folder of mode 0700), when it holds more than FEEDBACK_ENTRY_LIMIT
    entries, or when the scan itself fails. A record that fails to read is skipped (`feedback_row`).
    A session ID in `names` (the Compare folder holds it) gives no row."""
    try:
        root = walk(FEEDBACK_ROOT)
    except (Missing, Refused, OSError):
        return []
    rows = []
    try:
        info = os.fstat(root)
        if info.st_uid != os.getuid() or info.st_mode & 0o022:
            return []
        folder = open_dir("sessions", root)
        try:
            if not owned(os.fstat(folder), 0o700):
                return []
            with os.scandir(folder) as entries:
                for taken, entry in enumerate(entries, 1):
                    if taken > FEEDBACK_ENTRY_LIMIT:
                        return []
                    name = entry.name
                    if not SESSION_ID.match(name) or name in names:
                        continue
                    try:
                        if not entry.is_dir(follow_symlinks=False):
                            continue
                    except OSError:
                        continue
                    found = feedback_row(folder, name)
                    if found is not None:
                        rows.append(found)
        finally:
            os.close(folder)
    except (Missing, Refused, OSError):
        return []
    finally:
        os.close(root)
    return rows


def within(seconds, work):
    """The value of `work()` (a list of rows), or None when it runs past `seconds` or fails. `work` runs
    in a child process that writes its value to a pipe, and this process waits on the pipe only: no
    open, read or decode of `work` can hold it, and its alarm and its handles stay as they are. The
    child is killed at the end and is not waited for, because a kill cannot end each kernel wait."""
    if seconds <= 0 or not hasattr(os, "fork"):
        return None
    deadline = time.monotonic() + seconds
    source, sink = os.pipe()
    child = os.fork()
    if child == 0:
        code = 1
        try:
            os.close(source)
            data = json.dumps(work()).encode("ascii")
            while data:
                data = data[os.write(sink, data):]
            code = 0
        except BaseException:
            pass
        os._exit(code)
    os.close(sink)
    data = b""
    try:
        while len(data) <= FEEDBACK_REPLY_LIMIT:
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([source], [], [], left)[0]:
                return None
            part = os.read(source, 65536)
            if not part:
                break
            data += part
        else:
            return None
    finally:
        os.close(source)
        try:
            os.kill(child, signal.SIGKILL)
            os.waitpid(child, os.WNOHANG)
        except OSError:
            pass
    try:
        rows = json.loads(data)
    except ValueError:
        return None
    return rows if isinstance(rows, list) else None


def list_sessions():
    """The Compare list (`compare_list`), and the waiting Feedback sessions (`feedback_rows`) among its
    waiting rows. None of them when the Compare scan is cut (an ID past the cut can be the ID of a
    Feedback session) or when the Feedback scan runs past FEEDBACK_SECONDS from the start. The
    Feedback rows change no Compare row and not `limited`."""
    deadline = time.monotonic() + FEEDBACK_SECONDS
    names = set()
    listed = compare_list(names)
    if listed["state"] == "refused" or listed.get("limited"):
        return listed
    feedback = within(deadline - time.monotonic(), lambda: feedback_rows(names))
    if not feedback:
        return listed
    if listed["state"] == "absent":
        listed = {"state": "ok", "count": 0, "limited": False, "waiting": [], "history": [], "oldest": None}
    # The newest KEPT of both are among the KEPT listed Compare rows and the Feedback rows.
    waiting = sorted(listed["waiting"] + feedback, key=newest, reverse=True)
    oldest = min([row for row in (listed["oldest"],) if row is not None] + feedback, key=newest)
    return {**listed, "count": listed["count"] + len(feedback), "waiting": waiting[:KEPT], "oldest": oldest}


# ---- one session ------------------------------------------------------------

MISSING = object()


def text(obj, key):
    value = obj.get(key, MISSING)
    if value is MISSING:
        return ""
    if not isinstance(value, str):
        raise Invalid()
    return value


def optional_text(obj, key):
    value = obj.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise Invalid()
    return value


def items(obj, key):
    value = obj.get(key)
    if value is None:
        return []
    if not isinstance(value, list):
        raise Invalid()
    return value


def optional_object(obj, key):
    value = obj.get(key)
    if value is None:
        return None
    if not isinstance(value, dict):
        raise Invalid()
    return value


def cut(value, limit):
    return None if value is None else clean(value, limit)


def option_of(option):
    if not isinstance(option, dict):
        raise Invalid()
    form = text(option, "format")
    content = text(option, "content")
    if form in ("text", "markdown"):
        shown, was_cut = clean_bytes(content, OPTION_BYTES)
        body = {"format": form, "text": shown, "cut": was_cut}
    else:
        # The content of an HTML option, or of a format not known here, stays here.
        body = {"format": "none", "bytes": len(content.encode("utf-8"))}
    return {
        "id": clean(text(option, "optionId"), TITLE),
        "label": clean(text(option, "label"), TITLE),
        "summary": cut(optional_text(option, "summary"), FIELD),
        "body": body,
    }


def comment_of(option, comment):
    if not isinstance(comment, str):
        raise Invalid()
    return {"option": clean(option, TITLE), "comment": clean(comment, FIELD)}


def to_detail(doc, session_id):
    # Compare detail ignores any stored `ratings` field regardless of shape (the app no longer uses it).
    clarifications = items(doc, "clarifications")
    questions = []
    for item in clarifications[:ITEMS]:
        if not isinstance(item, dict):
            raise Invalid()
        questions.append({"question": clean(text(item, "question"), FIELD), "answer": clean(text(item, "answer"), FIELD)})
    options = items(doc, "options")
    result = optional_object(doc, "result")
    outcome = optional_object(doc, "outcome")
    pick = None
    if result is not None:
        pairs = list((optional_object(result, "comments") or {}).items())
        pick = {
            "pick": cut(optional_text(result, "pick"), TITLE),
            "comments": [comment_of(option, comment) for option, comment in pairs[:ITEMS]],
            "commentsOmitted": max(0, len(pairs) - ITEMS),
            "note": cut(optional_text(result, "note"), FIELD),
        }
    return {
        "id": session_id,
        "title": clean(text(doc, "title"), TITLE),
        "workflow": clean(text(doc, "workflow"), TITLE),
        "status": status_of(optional_text(doc, "status")),
        "created": first(parse_time(optional_text(doc, "createdAt")), name_time(session_id)),
        "brief": clean(text(doc, "brief"), FIELD),
        "clarifications": questions,
        "clarificationsOmitted": max(0, len(clarifications) - ITEMS),
        "options": [option_of(option) for option in options[:ITEMS]],
        "optionsOmitted": max(0, len(options) - ITEMS),
        "result": pick,
        "outcome": None if outcome is None else clean(text(outcome, "summary"), FIELD),
    }


def parse_detail(session_id, data):
    try:
        doc = json.loads(data.decode("utf-8"), parse_constant=no_constant)
    except (UnicodeDecodeError, ValueError, RecursionError):
        return {"error": "invalid"}
    if not isinstance(doc, dict) or not encodable(doc):
        return {"error": "invalid"}
    if doc.get("schema") != SCHEMA:
        return {"error": "schema"}
    version = doc.get("version")
    if not whole(version) or version != 1:
        return {"error": "version", "version": version if whole(version) and 0 <= version < 2 ** 31 else 0}
    if doc.get("sessionId") != session_id:
        return {"error": "mismatch"}
    try:
        return {"detail": to_detail(doc, session_id)}
    except Invalid:
        return {"error": "invalid"}


def detail(session_id):
    """One session by its ID: the whole record, at most 16 MiB."""
    if not SESSION_ID.match(session_id):
        return {"error": "id"}
    try:
        folder = walk(SESSIONS + (session_id,))
    except Missing:
        return {"error": "missing"}
    except Refused:
        return {"error": "refused"}
    try:
        # One byte over the bound tells a record that grew since its size was seen.
        data = read_file(RECORD, folder, RECORD_LIMIT, RECORD_LIMIT + 1)
    except Missing:
        return {"error": "missing"}
    except Refused:
        return {"error": "refused"}
    except TooLarge:
        return {"error": "too-large"}
    finally:
        os.close(folder)
    if len(data) > RECORD_LIMIT:
        return {"error": "too-large"}
    return parse_detail(session_id, data)


# ---- the server record and the page lookup ---------------------------------


def server_record():
    """`~/.human-review/server.json` when it is a regular file of a folder of
    its own, of at most 64 KiB. Else why not: "missing" (no folder or no
    record), "refused" (a link, not a regular file, too large or unreadable)
    or "invalid" (not a record of a protocol of PROTOCOLS)."""
    try:
        root = real_home()
        folder = walk(STATE, root)
    except Missing:
        return {"none": "missing"}
    except Refused:
        return {"none": "refused"}
    try:
        # One byte over the bound tells a record that grew since its size was seen.
        data = read_file(SERVER, folder, SERVER_LIMIT, SERVER_LIMIT + 1)
    except Missing:
        return {"none": "missing"}
    except (Refused, TooLarge, OSError):
        return {"none": "refused"}
    finally:
        os.close(folder)
    if len(data) > SERVER_LIMIT:
        return {"none": "refused"}
    try:
        record = json.loads(data.decode("utf-8"), parse_constant=no_constant)
    except (UnicodeDecodeError, ValueError, RecursionError):
        return {"none": "invalid"}
    if not isinstance(record, dict):
        return {"none": "invalid"}
    port, token, pid, protocol = (record.get(key) for key in ("port", "token", "pid", "protocol"))
    if (
        not whole(port)
        or not 0 < port < 65536
        or not whole(pid)
        or not -(2 ** 53) < pid < 2 ** 53
        or not isinstance(token, str)
        or not TOKEN.match(token)
        or not whole(protocol)
        or protocol not in PROTOCOLS
    ):
        return {"none": "invalid"}
    return {"record": {"port": port, "token": token, "pid": pid, "protocol": protocol}, "home": root}


def time_left(deadline):
    left = deadline - time.monotonic()
    if left <= 0:
        raise LookupTimedOut()
    return left


def media_type(value):
    return value.split(";", 1)[0].strip().lower() if isinstance(value, str) else None


def get_json(conn, port, path, deadline, token=None):
    """One `GET path` on `conn`: `(status, object)`, the object None unless the
    answer is 200 with a JSON object. A connection that the server closed, a
    head over 8 KiB, a body over 16 KiB, a `Content-Length` that is not one
    number, comes with `Transfer-Encoding` or names more bytes than came, and a
    200 that is not `application/json` are refused (BadResponse).
    http.client follows no redirect: a 3xx is a status like any other."""
    headers = {"Host": f"127.0.0.1:{port}", "Accept": "application/json"}
    if token is not None:
        headers["x-human-review-token"] = token
    # Every request goes over the one connection that page_lookup opened (auto_open is off). The
    # server closed it after an answer: the next request is refused, with no new connection.
    if conn.sock is None:
        raise BadResponse()
    conn.timeout = time_left(deadline)
    conn.sock.settimeout(conn.timeout)
    conn.request("GET", path, headers=headers)
    response = conn.getresponse()
    try:
        if sum(len(name) + len(value) + 4 for name, value in response.getheaders()) > HEAD_LIMIT:
            raise BadResponse()
        length = response.getheader("Content-Length")
        if length is not None and (not CONTENT_LENGTH.match(length) or int(length) > ANSWER_LIMIT):
            raise BadResponse()
        if length is not None and response.getheader("Transfer-Encoding") is not None:
            raise BadResponse()
        body = response.read(ANSWER_LIMIT + 1)
        if len(body) > ANSWER_LIMIT:
            raise BadResponse()
        # read() gives a short body at the end of the stream without an error.
        if length is not None and len(body) != int(length):
            raise BadResponse()
    finally:
        response.close()
    if response.status != 200:
        return response.status, None
    if media_type(response.getheader("Content-Type")) != "application/json":
        raise BadResponse()
    try:
        value = json.loads(body.decode("utf-8"), parse_constant=no_constant)
    except (UnicodeDecodeError, ValueError, RecursionError):
        return 200, None
    return 200, value if isinstance(value, dict) else None


def root_id(home, mode):
    """The `rootId` that the Walkr server gives for the folder of `mode` of this home: the SHA-256 of its path."""
    return hashlib.sha256(os.path.join(home, ".local", ".walkr", mode).encode("utf-8")).hexdigest()


def page_lookup(http_seconds=PAGE_HTTP_SECONDS, feedback=False):
    """Reads `~/.human-review/server.json`, asks `127.0.0.1:<port>` for
    `/health` without the token (it must name the pid and protocol of the
    record), then with the token for the capabilities of the Compare root of
    this home (`feedback`: then of its Feedback root too) and `/page`, all over
    one connection, and returns `{"port", "path"}` or `{"none": reason}`."""
    read = server_record()
    if "record" not in read:
        return read
    record = read["record"]
    # A server from before Feedback mode cannot show a Feedback session: nothing is asked.
    if feedback and record["protocol"] < FEEDBACK_PROTOCOL:
        return {"none": "server"}
    port, token, pid = record["port"], record["token"], record["pid"]
    deadline = time.monotonic() + http_seconds
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=http_seconds)
    try:
        try:
            conn.timeout = time_left(deadline)
            conn.connect()
        except (LookupTimedOut, socket.timeout, TimeoutError):
            return {"none": "timed-out"}
        except OSError:
            return {"none": "stopped"}
        # No second connection: http.client would open one for a request after the server
        # closed this one, and that listener has answered no /health.
        conn.auto_open = 0

        # The token goes only over the connection whose server named the pid and protocol of the record.
        status, health = get_json(conn, port, "/health", deadline)
        if (
            status != 200
            or health is None
            or health.get("ok") is not True
            or not whole(health.get("protocol"))
            or health.get("protocol") != record["protocol"]
            or not whole(health.get("pid"))
            or health.get("pid") != pid
        ):
            return {"none": "server"}

        # The Compare root of this home, also for a Feedback page: the page lists the sessions of both
        # roots, and `list` gives no Feedback row for an ID that its scan of this Compare root saw.
        status, caps = get_json(conn, port, CAPABILITIES_PATH, deadline, token=token)
        if (
            status != 200
            or caps is None
            or not whole(caps.get("compare"))
            or caps.get("compare") != 1
            or caps.get("rootId") != root_id(read["home"], "compare")
        ):
            return {"none": "server"}
        if feedback:
            # The Feedback root of this home, and the record form that `list` checked.
            status, caps = get_json(conn, port, FEEDBACK_CAPABILITIES_PATH, deadline, token=token)
            if (
                status != 200
                or caps is None
                or not whole(caps.get("feedback"))
                or caps.get("feedback") != 1
                or caps.get("rootId") != root_id(read["home"], "feedback")
                or caps.get("schema") != FEEDBACK_SCHEMA
                or not whole(caps.get("version"))
                or caps.get("version") != 1
            ):
                return {"none": "server"}

        status, page = get_json(conn, port, PAGE_API_PATH, deadline, token=token)
        if status != 200 or page is None:
            return {"none": "server"}
        path = page.get("path")
        if not isinstance(path, str) or not PAGE_PATH.match(path):
            return {"none": "server"}
        return {"port": port, "path": path}
    except (LookupTimedOut, socket.timeout, TimeoutError):
        return {"none": "timed-out"}
    except (BadResponse, http.client.HTTPException):
        # Before OSError: http.client's RemoteDisconnected is both.
        return {"none": "server"}
    except OSError:
        return {"none": "stopped"}
    finally:
        conn.close()


# ---- servr config, route facts and forward probe ---------------------------


def valid_public_origin(value):
    """The origin of `value` in lower case when it fits the servr publicOrigin rule
    (tenant-pi packages/servr/server/artifactr_store.py `valid_public_origin`), else None."""
    if not isinstance(value, str) or not value.isascii():
        return None
    value = value.lower()
    match = PUBLIC_ORIGIN.match(value)
    if match is None:
        return None
    name, port = match.group("name", "port")
    last = name.rsplit(".", 1)[-1]
    if (
        len(name) > 253
        or PUBLIC_IP_LAST.match(last)
        or name == "localhost"
        or name.endswith(".localhost")
        or (port and (int(port) > 65535 or port == "443"))
    ):
        return None
    return value


def read_servr_config():
    """Reads `$XDG_CONFIG_HOME/tenant-servr/config.json` (when XDG_CONFIG_HOME is an
    absolute path) else `~/.config/tenant-servr/config.json` without following links.
    Returns `{"public": ..., "port": int|None}`."""
    xdg = os.environ.get("XDG_CONFIG_HOME") or ""
    try:
        if os.path.isabs(xdg):
            base = os.path.realpath(xdg)
            if not os.path.isabs(base):
                raise Missing()
            folder = walk((SERVR_SERVICE,), base)
        else:
            folder = walk((".config", SERVR_SERVICE))
    except Missing:
        return {"public": {"state": "absent"}, "port": SERVR_DEFAULT_PORT}
    except Refused:
        return {"public": {"state": "refused"}, "port": None}
    except OSError:
        return {"public": {"state": "refused"}, "port": None}
    try:
        data = read_file(SERVR_CONFIG_FILE, folder, SERVER_LIMIT, SERVER_LIMIT + 1)
    except Missing:
        return {"public": {"state": "absent"}, "port": SERVR_DEFAULT_PORT}
    except (Refused, TooLarge, OSError):
        return {"public": {"state": "refused"}, "port": None}
    finally:
        os.close(folder)
    if len(data) > SERVER_LIMIT:
        return {"public": {"state": "refused"}, "port": None}
    try:
        config = json.loads(data.decode("utf-8"), parse_constant=no_constant)
    except (UnicodeDecodeError, ValueError, RecursionError):
        return {"public": {"state": "invalid"}, "port": None}
    if not isinstance(config, dict):
        return {"public": {"state": "invalid"}, "port": None}
    # Precedence and validation of artifactr_store.py `public_origin_of`:
    # `publicOrigin` wins over `walkrPublicOrigin`, and an invalid value is an error, never a fallback.
    key = PUBLIC_KEY if PUBLIC_KEY in config else OLD_PUBLIC_KEY
    value = config.get(key)
    if value is None:
        public = {"state": "absent"}
    else:
        origin = valid_public_origin(value)
        public = {"state": "ok", "origin": origin} if origin is not None else {"state": "invalid"}
    raw_port = config.get("port", SERVR_DEFAULT_PORT)
    port = raw_port if whole(raw_port) and 1 <= raw_port <= 65535 else None
    return {"public": public, "port": port}


def servr_identity_from(data, remote_port, own_uid=None):
    """Verified identity facts from a servr `/healthz` response, or None."""
    if not isinstance(data, dict):
        return None
    pid, uid = data.get("pid"), data.get("uid")
    if (
        data.get("status") != "ok"
        or data.get("service") != SERVR_SERVICE
        or not whole(data.get("schema"))
        or data.get("schema") != SERVR_SCHEMA
        or not whole(data.get("port"))
        or data.get("port") != remote_port
        or not whole(pid)
        or not 0 < pid < 2 ** 53
        or not whole(uid)
        or not 0 <= uid < 2 ** 53
    ):
        return None
    if own_uid is not None and uid != own_uid:
        return None
    modules = data.get("modules")
    pages = data.get("pages")
    if (
        not isinstance(modules, list)
        or not 0 < len(modules) <= MODULES_LIMIT
        or not all(isinstance(name, str) and MODULE_NAME.match(name) for name in modules)
        or "walkr" not in modules
        or not isinstance(pages, dict)
        or pages.get("walkr") != "/walkr"
    ):
        return None
    return {
        "kind": "servr",
        "port": remote_port,
        "pid": pid,
        "uid": uid,
        "schema": SERVR_SCHEMA,
        "modules": sorted(modules),
    }


def ipv4_hex(ip):
    return f"{struct.unpack('=I', socket.inet_aton(ip))[0]:08X}"


def ipv6_hex(ip):
    return "".join(f"{w:08X}" for w in struct.unpack("=4I", socket.inet_pton(socket.AF_INET6, ip)))


def read_proc_file(path):
    """Reads a /proc/net/tcp* file with O_NOFOLLOW|O_CLOEXEC and S_ISREG, up to PROC_NET_LIMIT bytes."""
    try:
        fd = os.open(path, PROC_FLAGS)
    except FileNotFoundError:
        raise
    except OSError:
        raise Refused()
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise Refused()
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > PROC_NET_LIMIT:
                raise Refused()
            chunks.append(chunk)
        return b"".join(chunks).decode("ascii")
    except (OSError, UnicodeDecodeError):
        raise Refused()
    finally:
        os.close(fd)


def parse_proc_listeners(text, ipv6=False):
    """Parses Linux /proc/net/tcp (or tcp6) listening rows into `(loc_ip_hex, port, uid)`."""
    if not isinstance(text, str):
        raise Refused()
    lines = text.splitlines()
    if not lines:
        raise Refused()
    header = lines[0].split()
    if (
        len(header) < 12
        or header[0] != "sl"
        or header[1] != "local_address"
        or header[2] not in ("rem_address", "remote_address")
        or header[3] != "st"
        or header[9] != "uid"
    ):
        raise Refused()
    addr_re = ADDR6_RE if ipv6 else ADDR4_RE
    listeners = []
    for line in lines[1:]:
        parts = line.split()
        if len(parts) < 10:
            raise Refused()
        m_loc = addr_re.match(parts[1])
        m_rem = addr_re.match(parts[2])
        if not m_loc or not m_rem or not STATE_RE.match(parts[3]) or not DEC_RE.match(parts[7]):
            raise Refused()
        if parts[3].upper() == TCP_LISTEN and int(m_rem.group(2), 16) == 0:
            listeners.append((m_loc.group(1).upper(), int(m_loc.group(2), 16), int(parts[7])))
    return listeners


def check_listener_tables(tcp4_text, tcp6_text, host, port, expected_uid):
    """Checks every listening socket able to accept `host:port` belongs to `expected_uid`.
    Returns 'ok', 'none' (no matching listener), or 'refused' (other uid or bad input/table)."""
    if (
        host not in ("127.0.0.1", "localhost", "[::1]")
        or not whole(port)
        or not 0 < port < 65536
        or not whole(expected_uid)
        or expected_uid < 0
    ):
        return "refused"
    try:
        listeners4 = parse_proc_listeners(tcp4_text, ipv6=False)
        listeners6 = parse_proc_listeners(tcp6_text, ipv6=True) if tcp6_text is not None else []
    except Refused:
        return "refused"
    allowed4 = {ipv4_hex("127.0.0.1"), ipv4_hex("0.0.0.0")} if host in ("127.0.0.1", "localhost") else set()
    if host == "127.0.0.1":
        allowed6 = {ipv6_hex("::ffff:127.0.0.1"), ipv6_hex("::")}
    elif host == "[::1]":
        allowed6 = {ipv6_hex("::1"), ipv6_hex("::")}
    else:
        allowed6 = {ipv6_hex("::1"), ipv6_hex("::ffff:127.0.0.1"), ipv6_hex("::")}
    uids = [uid for ip, p, uid in listeners4 if p == port and ip in allowed4]
    uids.extend(uid for ip, p, uid in listeners6 if p == port and ip in allowed6)
    if not uids:
        return "none"
    return "ok" if all(uid == expected_uid for uid in uids) else "refused"


def mac_listener_owner_state(host, port):
    """On a Mac, netstat shows no TCP table to a program that is not from Apple, such as this app,
    and lsof shows only the sockets of the current user. So each address that `host` names
    (`localhost`: both) needs a listener of this user at exactly that address; a wildcard does not
    count. XNU refuses another non-root user a bind to the exact address and port that our socket
    holds, also with SO_REUSEADDR or SO_REUSEPORT (in_pcbbind, in6_pcbbind), and a connection
    takes the listener of its exact address before a wildcard one (in_pcblookup_hash)."""
    import subprocess

    need = {"127.0.0.1": ("127.0.0.1",), "[::1]": ("[::1]",), "localhost": ("127.0.0.1", "[::1]")}.get(host)
    try:
        result = subprocess.run(["/usr/sbin/lsof", "-nP", "-a", f"-iTCP:{port}", "-sTCP:LISTEN", "-Fpufn"],
                                capture_output=True, timeout=2, text=True)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return "refused"
    data = result.stdout
    if result.returncode == 1 and not data and not result.stderr:
        return "none"
    # Each process (p) must be this user (u) and name at least one file (f) with an address (n).
    if (need is None or result.returncode or result.stderr
            or not re.fullmatch(rf"(?:p[0-9]+\nu{os.getuid()}\n(?:f[0-9]+\nn[^\n]+\n)+)+", data)):
        return "refused"
    names = re.findall(r"^n(.+)$", data, re.M)
    return "ok" if all(f"{ip}:{port}" in names for ip in need) else "refused"


def listener_owner_state(host, port):
    """Only a verified listener may receive a page grant, even when /healthz matches."""
    if sys.platform == "darwin":
        return mac_listener_owner_state(host, port)
    try:
        tcp4 = read_proc_file(PROC_TCP)
    except (FileNotFoundError, Refused):
        return "refused"
    if not hasattr(os, "getuid"):
        return "refused"
    try:
        tcp6 = read_proc_file(PROC_TCP6)
    except FileNotFoundError:
        tcp6 = None
    except Refused:
        return "refused"
    return check_listener_tables(tcp4, tcp6, host, port, os.getuid())


def ask_health(connect_host, connect_port, host_port, path, deadline):
    """One unauthenticated GET `path` to `(connect_host, connect_port)` with `Host: 127.0.0.1:<host_port>`.
    Returns `(status, body, None)` on a reply, or `(None, None, reason)` on error."""
    conn = None
    try:
        conn = http.client.HTTPConnection(connect_host, connect_port, timeout=time_left(deadline))
        conn.connect()
        conn.auto_open = 0
        status, body = get_json(conn, host_port, path, deadline)
        return status, body, None
    except (LookupTimedOut, socket.timeout, TimeoutError):
        return None, None, "timed-out"
    except (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError):
        return None, None, "stopped"
    except (BadResponse, http.client.HTTPException):
        return None, None, "server"
    except OSError:
        return None, None, "stopped"
    finally:
        if conn is not None:
            conn.close()


def route_info(http_seconds=PAGE_HTTP_SECONDS):
    """Reports the servr public origin config and, when absent, the live servr identity
    facts of this home without sending the agent token or minting a page grant."""
    config = read_servr_config()
    if config["public"]["state"] != "absent":
        return {"public": config["public"], "identities": []}
    identities = []
    servr_port = config["port"]
    if servr_port is not None:
        deadline = time.monotonic() + http_seconds
        status, body, _ = ask_health("127.0.0.1", servr_port, servr_port, "/healthz", deadline)
        if status == 200 and body is not None:
            found = servr_identity_from(body, servr_port, own_uid=os.getuid())
            if found is not None:
                identities.append(found)
    return {"public": config["public"], "identities": identities}


def probe_forward(origin, remote_port_text, http_seconds=PAGE_HTTP_SECONDS):
    """Asks `/healthz` through a loopback forward `origin` with
    `Host: 127.0.0.1:<remote_port>`, sending no token and no page path, and returns
    `{"identity": ...}` or `{"none": reason}`. Accepts a match only when
    listener_owner_state proves that the forward listener belongs to the current user."""
    if not isinstance(origin, str) or not isinstance(remote_port_text, str):
        return {"none": "invalid"}
    match = LOOPBACK_ORIGIN.match(origin)
    if match is None or not PORT_TEXT.match(remote_port_text):
        return {"none": "invalid"}
    forward_port = int(match.group("port"))
    remote_port = int(remote_port_text)
    if not (1 <= forward_port <= 65535 and 1 <= remote_port <= 65535):
        return {"none": "invalid"}
    host = match.group("host")
    if listener_owner_state(host, forward_port) == "refused":
        return {"none": "refused"}
    connect_host = "::1" if host == "[::1]" else host
    deadline = time.monotonic() + http_seconds
    status, body, err = ask_health(connect_host, forward_port, remote_port, "/healthz", deadline)
    if err is not None:
        return {"none": err}
    if status == 200 and body is not None:
        found = servr_identity_from(body, remote_port)
        if found is not None:
            if listener_owner_state(host, forward_port) != "ok":
                return {"none": "refused"}
            return {"identity": found}
    return {"none": "server"}


# ---- the program ------------------------------------------------------------

# What a command answers when the system refuses a read (no permission).
FAILED = {
    "list": {"state": "failed"},
    "detail": {"error": "unreadable"},
    "page": {"none": "refused"},
    "route": {"public": {"state": "refused"}, "identities": []},
    "probe": {"none": "refused"},
}


def out_of_time(*_):
    sys.stderr.write("walkr reader: out of time\n")
    sys.stderr.flush()
    # A hard exit: the deadline holds inside any blocked call.
    os._exit(TIMED_OUT)


def emit(value, limit=OUTPUT_LIMIT, overflow=b'{"error":"too-long"}'):
    data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(data) > limit:
        data = overflow
    sys.stdout.buffer.write(data + b"\n")
    sys.stdout.buffer.flush()


def main():
    args = sys.argv[1:]
    if args == ["list"]:
        work = list_sessions
    elif len(args) == 2 and args[0] == "detail":
        work = lambda: detail(args[1])  # noqa: E731
    elif args == ["page"]:
        work = page_lookup
    elif args == ["page", "feedback"]:
        work = lambda: page_lookup(feedback=True)  # noqa: E731
    elif args == ["route"]:
        work = route_info
    elif len(args) == 3 and args[0] == "probe":
        work = lambda: probe_forward(args[1], args[2])  # noqa: E731
    else:
        sys.stderr.write("walkr reader: unknown command\n")
        return 2
    cmd = args[0]
    is_lookup = cmd in ("page", "route", "probe")
    limit = LOOKUP_OUTPUT_LIMIT if is_lookup else OUTPUT_LIMIT
    overflow = b'{"none":"refused"}' if is_lookup else b'{"error":"too-long"}'
    if not supported():
        emit({"unsupported": True}, limit=limit, overflow=overflow)
        return 0
    signal.signal(signal.SIGALRM, out_of_time)
    signal.alarm(SECONDS[cmd])
    try:
        reply = work()
    except OSError:
        reply = FAILED[cmd]
    emit(reply, limit=limit, overflow=overflow)
    return 0


if __name__ == "__main__":
    try:
        code = main()
    except Exception:
        # Never a traceback: its message could quote a record.
        sys.stderr.write("walkr reader: failed\n")
        code = 1
    sys.exit(code)
