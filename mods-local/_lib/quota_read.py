#!/usr/bin/env python3
"""The one file reader of the quota-meters mod. Standard library only; it writes nothing.

It opens only the readings in FILES, the six slot preferences in METERS and the Google AI Ultra reading of the Pi login
(GOOGLE: the auth.json of the Pi profile names it; only two public key fields of that file are used), and takes no
argument. Each step below home opens with O_NOFOLLOW, so a symbolic link refuses its folder or its file at the time it
opens. A file that is not a regular file, a file with a second hard link, a file of another user, a file over LIMIT
bytes (AUTH_LIMIT for auth.json) and a text that is not UTF-8 are refused too. A missing file is no reading, not a refusal.

It parses each file here and writes only the fields that sources.js reads, each after its check (SHAPES): numbers in
their range, strict times, identifiers and fixed labels. No other text of a file leaves this process: not an error
text, a label, a summary, a plan or model name outside the fixed lists, or any field that sources.js does not read. A
file that is not a JSON object is no reading ("json").

Prints one JSON object with every key of FILES and the key "google", the checked fields of a reading or null for none:
  {"ok": true, "files": {"usage": {"at": 1795000000000, "limits": [...]}, "usage-1": null, ...}, "refused": {"usage-2": "link", ...}}
"""
import calendar
import errno
import hashlib
import json
import math
import os
import re
import stat
import sys

LIMIT = 64 * 1024
PREFERENCE_LIMIT = 1024
SHARED = (".cache", "claude-pi-footer")
STORE = (".local", "state", "claude-accounts")
SLOTS = ("1", "2", "3")
PREFERENCES = (".local", "state", "tenant-pi", "quota-meters")
METERS = {(provider, slot): f"{provider}-{slot}.json" for provider in ("codex", "claude") for slot in SLOTS}
# The key, the folder below home and the name of every reading that the mod accepts.
FILES = (
    ("store", STORE, "state.json"),
    ("usage", SHARED, "usage.json"),
    ("usage-1", SHARED, "usage-1.json"),
    ("usage-2", SHARED, "usage-2.json"),
    ("usage-3", SHARED, "usage-3.json"),
    ("rate-limits", SHARED, "rate-limits.json"),
    ("rate-limits-1", SHARED, "rate-limits-1.json"),
    ("rate-limits-2", SHARED, "rate-limits-2.json"),
    ("rate-limits-3", SHARED, "rate-limits-3.json"),
    ("codex", SHARED, "codex-usage.json"),
    ("copilot", SHARED, "copilot-usage.json"),
    ("antigravity", SHARED, "antigravity-usage.json"),
    ("openrouter", SHARED, "openrouter-usage.json"),
)
# GOOGLE: the reading of google-ultra-usage in Pi is google-ultra-<login>.json in SHARED, for the login of the Pi
# profile (`sharedReadingPath` of google-ultra-usage/shared.ts). The profile is tenant-pi, else tenant-pi-full (the
# folder of an older install), else main (the name of INSTALL.md of tenant-pi), as the Claude Code status line and the
# Codex cache of tenant-pi pick it. Its auth.json holds every login of the profile with its tokens: only `dpopKey.x` and
# `dpopKey.y` of the `google-ai-ultra` login are used, and no field of that file leaves `google_login`.
PROFILES = (".pi", "profiles")
PROFILE_NAMES = ("tenant-pi", "tenant-pi-full", "main")
AUTH = "auth.json"
AUTH_LIMIT = 256 * 1024
GOOGLE_PROVIDER = "google-ai-ultra"
GOOGLE_PREFIX = "google-ultra-"
# A coordinate of the public key: base64url, as a JWK has it. Node's JSON.stringify and json.dumps write such a text the
# same way, so the login matches the one of Pi. Another text gives no login and no row.
COORDINATE = re.compile(r"[A-Za-z0-9_-]{1,512}")
# Plain names only: no separator and no "..".
for _, folder, name in FILES + tuple((key, PREFERENCES, name) for key, name in METERS.items()) + tuple(
        ("google", PROFILES + (profile,), AUTH) for profile in PROFILE_NAMES):
    assert re.fullmatch(r"[a-z0-9-]+\.json", name)
    assert all(re.fullmatch(r"\.?[a-z0-9-]+", part) for part in folder)

NOFOLLOW = getattr(os, "O_NOFOLLOW", None)
FLAGS = os.O_RDONLY | (NOFOLLOW or 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOCTTY", 0)
# Linux and macOS give ELOOP for a link under O_NOFOLLOW, FreeBSD gives EMLINK.
LINK_ERRORS = {errno.ELOOP, getattr(errno, "EMLINK", errno.ELOOP)}


# --- The checks. A value that fails its check is left out; sources.js checks each value again. -------------------

# The ranges of the numbers. sources.js compares each time with its clock; here only the range of its kind counts.
PERCENT = (0, 100)
COUNT = (0, 10_000_000)
MONEY = (0, 1_000_000_000)
BALANCE = (-1_000_000_000, 1_000_000_000)
EPOCH_MS = (1e12, 1e13)
EPOCH_S = (1e9, 1e10)
# The longest lifetime of a snapshot in sources.js (`snapshotLifetime`): a longer `staleAfter` counts as this.
MAX_DURATION_MS = 2 * 60 * 60 * 1000
# An ISO 8601 time with a zone, as `zonedTime` of sources.js, and the account hash of a Claude slot reading.
ISO_TIME = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})?(?:Z|[+-]([0-9]{2}):([0-9]{2}))")
ACCOUNT_HASH = re.compile(r"[0-9a-f]{12}")
# The fixed labels and ids of sources.js. Keep them the same there.
CLAUDE_KINDS = {"session", "weekly_all", "weekly_scoped"}
CLAUDE_MODELS = {"opus", "sonnet", "fable"}
CODEX_PROVIDER = re.compile(r"openai-codex(?:-([1-9][0-9]{0,2}))?")
CODEX_WINDOW = re.compile(r"(?:[1-9][0-9]{0,2}[mhd]|week|weekly|daily)", re.ASCII | re.IGNORECASE)
CODEX_STATES = {"ok", "error", "unknown"}
CODEX_PLANS = {"free", "go", "plus", "pro", "pro_lite", "team", "business", "enterprise", "edu"}
COPILOT_STATES = {"ok", "error", "absent"}
COPILOT_WINDOWS = {"premium", "chat", "compl"}
COPILOT_PLAN = re.compile(r"[a-z_]{1,40}")
ANTIGRAVITY_WINDOWS = {"5h", "7d"}
OPENROUTER_INTERVALS = {"daily", "weekly", "monthly"}
# The whitespace that a model name may have around it: ASCII and the no-break space, as `ASCII_SPACE` of sources.js.
# str.strip() with no argument and String.prototype.trim() remove different Unicode spaces, so neither runs.
ASCII_SPACE = " \t\n\v\f\r\u00a0"


def number(value, bounds):
    """A JSON number in its range, or None. A bool, a string and NaN are no number."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value if bounds[0] <= value <= bounds[1] else None


def duration(value):
    """A finite duration of 0 ms or more, at most MAX_DURATION_MS, or None. A longer one is clamped, not left out:
    sources.js clamps it the same way, and a left-out value would give its shorter fallback."""
    n = number(value, (0, math.inf))
    if n is None:
        return None
    try:
        float(n)  # JSON.parse of sources.js reads an integer beyond the float range as Infinity: left out, as there.
    except OverflowError:
        return None
    return min(n, MAX_DURATION_MS)


def label(value, names):
    """A fixed label of the set, or None."""
    return value if isinstance(value, str) and value in names else None


def matching(value, pattern):
    """A string that the strict pattern matches in full, or None."""
    return value if isinstance(value, str) and pattern.fullmatch(value) else None


def zoned_time(value):
    """An ISO 8601 time with a real calendar date, real clock fields and a real zone offset, or None. The same checks
    as `zonedTime` of sources.js: at most 40 characters, a year from 2000, a day of its month, hours to 23, minutes and
    seconds to 59, and an offset of at most 23:59."""
    m = ISO_TIME.fullmatch(value) if isinstance(value, str) and len(value) <= 40 else None
    if not m:
        return None
    year, month, day, hour, minute, second = (int(x) for x in m.groups()[:6])
    offset_hours, offset_minutes = (int(x) if x else 0 for x in m.groups()[6:])
    if year < 2000 or not 1 <= month <= 12 or not 1 <= day <= calendar.monthrange(year, month)[1]:
        return None
    if hour > 23 or minute > 59 or second > 59 or offset_hours > 23 or offset_minutes > 59:
        return None
    return value


def flag(value):
    return value if isinstance(value, bool) else None


def fields(**checked):
    """An object of the values that passed their check."""
    return {key: value for key, value in checked.items() if value is not None}


def nested(value, shape):
    """An object in its shape, or None when it is no object."""
    return shape(value) if isinstance(value, dict) else None


def items(value, count, shape):
    """The objects among the first `count` items of a list, each in its shape, or None when it is no list."""
    if not isinstance(value, list):
        return None
    return [shape(item) for item in value[:count] if isinstance(item, dict)]


# --- The shapes: the fields of each file that sources.js reads. ----------------------------------------------------

def store_shape(v):
    """state.json of claude-account: the active slot."""
    return fields(active=label(v.get("active"), SLOTS))


def model_shape(scope):
    """The model of a weekly_scoped limit, in lowercase, when it is a metered model."""
    model = scope.get("model")
    name = model.get("display_name") if isinstance(model, dict) else None
    label = name.strip(ASCII_SPACE).lower() if isinstance(name, str) and len(name) <= 32 else None
    if label in CLAUDE_MODELS:
        return {"model": {"display_name": label}}
    return None


def usage_shape(v):
    """usage.json and usage-<slot>.json of anthropic-usage."""
    return fields(
        at=number(v.get("at"), EPOCH_MS),
        account=matching(v.get("account"), ACCOUNT_HASH),
        limits=items(v.get("limits"), 16, lambda limit: fields(
            kind=label(limit.get("kind"), CLAUDE_KINDS),
            percent=number(limit.get("percent"), PERCENT),
            resets_at=zoned_time(limit.get("resets_at")),
            scope=nested(limit.get("scope"), model_shape),
        )),
    )


def session_window(w):
    return fields(used_percentage=number(w.get("used_percentage"), PERCENT), resets_at=number(w.get("resets_at"), EPOCH_S))


def session_shape(v):
    """rate-limits.json and rate-limits-<slot>.json of the Claude Code status line."""
    return fields(
        at=number(v.get("at"), EPOCH_MS),
        account=matching(v.get("account"), ACCOUNT_HASH),
        limits=nested(v.get("limits"), lambda limits: fields(
            five_hour=nested(limits.get("five_hour"), session_window),
            seven_day=nested(limits.get("seven_day"), session_window),
        )),
    )


def codex_provider(value):
    """`openai-codex`, or `openai-codex-<n>` with n below 900: the ids of Codex1, Codex2, ..."""
    m = CODEX_PROVIDER.fullmatch(value) if isinstance(value, str) else None
    return value if m and (m.group(1) is None or int(m.group(1)) < 900) else None


def codex_window(w):
    name = matching(w.get("label"), CODEX_WINDOW)
    return fields(
        label=name.lower() if name else None,
        remainingPercent=number(w.get("remainingPercent"), PERCENT),
        resetsAt=zoned_time(w.get("resetsAt")),
        unavailable=flag(w.get("unavailable")),
    )


def codex_subscription(s):
    return fields(
        source=label(s.get("source"), {"token-file"}),
        state=label(s.get("state"), {"unavailable"}),
        periodEndsAt=zoned_time(s.get("periodEndsAt")),
        providerCheckedAt=zoned_time(s.get("providerCheckedAt")),
    )


def codex_account(a):
    return fields(
        provider=codex_provider(a.get("provider")),
        state=label(a.get("state"), CODEX_STATES),
        login=flag(a.get("login")),
        plan=label(a.get("plan"), CODEX_PLANS),
        windows=items(a.get("windows"), 8, codex_window),
        subscription=nested(a.get("subscription"), codex_subscription),
    )


def codex_shape(v):
    """codex-usage.json of the status line: the CodexStatusSnapshot in `snapshot`, the last good times in `goodAt`."""
    snapshot = nested(v.get("snapshot"), lambda s: fields(
        checkedAt=number(s.get("checkedAt"), EPOCH_MS),
        staleAfter=duration(s.get("staleAfter")),
        accounts=items(s.get("accounts"), 8, codex_account),
    ))
    # A time of `goodAt` crosses only under the checked id of an account of the snapshot.
    ids = [a["provider"] for a in (snapshot or {}).get("accounts", []) if "provider" in a]
    good = v.get("goodAt")
    good_at = {p: good[p] for p in ids if number(good.get(p), EPOCH_MS) is not None} if isinstance(good, dict) else None
    return fields(goodAt=good_at, snapshot=snapshot)


def copilot_window(w):
    return fields(
        label=label(w.get("label"), COPILOT_WINDOWS),
        remainingPercent=number(w.get("remainingPercent"), PERCENT),
        remaining=number(w.get("remaining"), COUNT),
        entitlement=number(w.get("entitlement"), COUNT),
        resetsAt=zoned_time(w.get("resetsAt")),
    )


def copilot_shape(v):
    """copilot-usage.json of the status line: the CopilotStatusSnapshot in `snapshot`."""
    return fields(snapshot=nested(v.get("snapshot"), lambda s: fields(
        checkedAt=number(s.get("checkedAt"), EPOCH_MS),
        staleAfter=duration(s.get("staleAfter")),
        state=label(s.get("state"), COPILOT_STATES),
        plan=matching(s.get("plan"), COPILOT_PLAN),
        windows=items(s.get("windows"), 4, copilot_window),
    )))


def antigravity_shape(v):
    """antigravity-usage.json of ops-footer."""
    return fields(
        at=number(v.get("at"), EPOCH_MS),
        backoffAt=number(v.get("backoffAt"), EPOCH_MS),
        backoffUntil=number(v.get("backoffUntil"), EPOCH_MS),
        windows=items(v.get("windows"), 2, lambda w: fields(
            name=label(w.get("name"), ANTIGRAVITY_WINDOWS),
            percent=number(w.get("percent"), PERCENT),
            resetsAt=number(w.get("resetsAt"), EPOCH_MS),
        )),
    )


def google_shape(v):
    """google-ultra-<login>.json of google-ultra-usage: the percent left of the monthly allowance and its reset. The
    model `shares` never leave the reader."""
    return fields(
        checkedAt=number(v.get("checkedAt"), EPOCH_MS),
        remaining=number(v.get("remaining"), PERCENT),
        resetsAt=number(v.get("resetsAt"), EPOCH_MS),
    )


def openrouter_shape(v):
    """openrouter-usage.json of ops-footer. `key` never leaves the reader."""
    return fields(
        at=number(v.get("at"), EPOCH_MS),
        attemptAt=number(v.get("attemptAt"), EPOCH_MS),
        limit=number(v.get("limit"), MONEY),
        spent=number(v.get("spent"), MONEY),
        interval=label(v.get("interval"), OPENROUTER_INTERVALS),
        resetsAt=number(v.get("resetsAt"), EPOCH_MS),
        balance=number(v.get("balance"), BALANCE),
    )


SHAPES = {
    "store": store_shape,
    "usage": usage_shape, "usage-1": usage_shape, "usage-2": usage_shape, "usage-3": usage_shape,
    "rate-limits": session_shape, "rate-limits-1": session_shape, "rate-limits-2": session_shape, "rate-limits-3": session_shape,
    "codex": codex_shape, "copilot": copilot_shape, "antigravity": antigravity_shape, "openrouter": openrouter_shape,
    "google": google_shape,
}
assert list(SHAPES) == [key for key, _, _ in FILES] + ["google"]


class Refused(Exception):
    pass


def emit(value):
    sys.stdout.write(json.dumps(value, ensure_ascii=False, allow_nan=False))
    sys.stdout.write("\n")


def check_preference_dir(info):
    if info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise Refused("unsafe-folder")


def open_below(dir_fd, name, want_dir, *, private=False, limit=None):
    """Opens one name in a folder with O_NOFOLLOW. None: it does not exist."""
    try:
        fd = os.open(name, FLAGS, dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    except OSError as e:
        raise Refused("link" if e.errno in LINK_ERRORS else "error") from None
    try:
        info = os.fstat(fd)
        if want_dir:
            if not stat.S_ISDIR(info.st_mode):
                raise Refused("not-folder")
            if private:
                check_preference_dir(info)
        else:
            if not stat.S_ISREG(info.st_mode):
                raise Refused("not-file")
            if info.st_nlink != 1:
                raise Refused("hard-link")
            if info.st_uid != os.geteuid():
                raise Refused("owner")
            if private and info.st_mode & 0o7177:
                raise Refused("permissions")
            if info.st_size > (limit or (PREFERENCE_LIMIT if private else LIMIT)):
                raise Refused("large")
    except BaseException:
        os.close(fd)
        raise
    return fd


def open_folder(home_fd, parts, *, private=False):
    """The folder below home, one step at a time. None: a step does not exist."""
    fd = os.dup(home_fd)
    try:
        for part in parts:
            step = open_below(fd, part, True, private=private)
            os.close(fd)
            fd = step
            if fd is None:
                return None
        return fd
    except BaseException:
        if fd is not None:
            os.close(fd)
        raise


def is_folder(home_fd, path):
    """Whether the path below home leads to a folder, also through a link. True when that cannot be read."""
    try:
        return stat.S_ISDIR(os.stat(path, dir_fd=home_fd).st_mode)
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError:
        return True


def read_text(dir_fd, name, *, private=False, limit=None):
    limit = limit or (PREFERENCE_LIMIT if private else LIMIT)
    fd = open_below(dir_fd, name, False, private=private, limit=limit)
    if fd is None:
        return None
    try:
        chunks, size = [], 0
        while True:
            chunk = os.read(fd, limit + 1 - size if private else 16384)
            if not chunk:
                break
            size += len(chunk)
            if size > limit:
                raise Refused("large")
            chunks.append(chunk)
    except OSError:
        raise Refused("error") from None
    finally:
        os.close(fd)
    try:
        return b"".join(chunks).decode("utf-8")
    except UnicodeDecodeError:
        raise Refused("encoding") from None


def refuse_constant(_name):
    raise ValueError("NaN and Infinity are no JSON")


def reading(dir_fd, name, key):
    """The checked fields of one file in its shape, or None when the file does not exist."""
    text = read_text(dir_fd, name)
    if text is None:
        return None
    try:
        value = json.loads(text, parse_constant=refuse_constant)
    except (ValueError, RecursionError):
        raise Refused("json") from None
    if not isinstance(value, dict):
        raise Refused("json")
    try:
        return SHAPES[key](value)
    except Exception:
        # No shape raises on purpose. If one does, its file is no reading, and no text of the error is written.
        raise Refused("shape") from None


def google_login(home_fd):
    """The login id of the Google AI Ultra reading of the Pi profile, as `sharedReadingPath` of google-ultra-usage makes
    it: the first 24 hex digits of the SHA-256 of the JSON text [x, y]. x and y are `dpopKey.x` and `dpopKey.y` of the
    `google-ai-ultra` login in auth.json of the profile: the public key that Pi makes at the login. No other field of the
    file is used, and none leaves this function. None: no profile, no auth.json, no such login or no public key. Pi
    falls back to the profile folder without a key; this reader takes no fallback, so no other file can show."""
    profile = None
    for name in PROFILE_NAMES:
        try:
            profile = open_folder(home_fd, PROFILES + (name,))
        except Refused:
            # A file or a dead link is no profile, so the next name counts. A link to a folder stays refused.
            if is_folder(home_fd, "/".join(PROFILES + (name,))):
                raise
        if profile is not None:
            break
    if profile is None:
        return None
    try:
        text = read_text(profile, AUTH, limit=AUTH_LIMIT)
    finally:
        os.close(profile)
    if text is None:
        return None
    try:
        auth = json.loads(text[1:] if text.startswith("\ufeff") else text, parse_constant=refuse_constant)
    except (ValueError, RecursionError):
        raise Refused("json") from None
    login = auth.get(GOOGLE_PROVIDER) if isinstance(auth, dict) else None
    key = login.get("dpopKey") if isinstance(login, dict) else None
    x, y = (matching(key.get(axis), COORDINATE) for axis in ("x", "y")) if isinstance(key, dict) else (None, None)
    if x is None or y is None:
        return None
    return hashlib.sha256(json.dumps([x, y], separators=(",", ":")).encode("ascii")).hexdigest()[:24]


def google_reading(home_fd, shared):
    """The checked fields of the Google AI Ultra reading of the login of the Pi profile, or None when there is none."""
    login = google_login(home_fd)
    if login is None:
        return None
    if isinstance(shared, Refused):
        raise shared
    return None if shared is None else reading(shared, f"{GOOGLE_PREFIX}{login}.json", "google")


def meter_enabled(dir_fd, name):
    """Absent preserves the old behavior. Only a single boolean true can enable a present preference."""
    try:
        text = read_text(dir_fd, name, private=True)
        if text is None:
            return True
        # Keep the pairs to reject duplicate keys. A JSON array is a list, not a tuple.
        pairs = json.loads(text, object_pairs_hook=tuple, parse_constant=refuse_constant)
        return isinstance(pairs, tuple) and len(pairs) == 1 and pairs[0][0] == "enabled" and pairs[0][1] is True
    except (Refused, OSError, ValueError, RecursionError):
        return False


def apply_preferences(home_fd, files):
    """Filter a complete answer for both the rail and chat. Never change the store or the unnumbered fallback."""
    try:
        # Match the kit's HOME checks for preferences only. Quota readings may follow links to home.
        home = os.environ.get("HOME", "")
        if not os.path.isabs(home) or ".." in home.split("/"):
            raise Refused("unsafe-home")
        # Like Node's path.resolve, collapse even a double leading slash.
        if os.path.realpath(home) != os.path.normpath("/" + home.lstrip("/")):
            raise Refused("unsafe-home")
        check_preference_dir(os.fstat(home_fd))
        folder = open_folder(home_fd, PREFERENCES, private=True)
    except (Refused, OSError):
        disabled = METERS  # No preference below an unsafe path can be trusted.
    else:
        if folder is None:
            return
        try:
            disabled = [key for key, name in METERS.items() if not meter_enabled(folder, name)]
        finally:
            os.close(folder)

    hidden = set()
    for provider, slot in disabled:
        if provider == "claude":
            files[f"usage-{slot}"] = files[f"rate-limits-{slot}"] = None
        else:
            hidden.add(f"openai-codex-{slot}")
            if slot == "1":
                hidden.add("openai-codex")
    codex = files["codex"]
    if codex and hidden:
        snapshot = codex.get("snapshot", {})
        if "accounts" in snapshot:
            snapshot["accounts"] = [a for a in snapshot["accounts"] if a.get("provider") not in hidden]
        for provider in hidden:
            codex.get("goodAt", {}).pop(provider, None)


def main():
    if len(sys.argv) > 1:
        return emit({"ok": False, "error": "no argument is taken"})
    if NOFOLLOW is None or os.open not in os.supports_dir_fd:
        return emit({"ok": False, "error": "this system cannot refuse links"})
    home = os.path.expanduser("~")
    if not os.path.isabs(home):
        return emit({"ok": False, "error": "no home folder"})
    try:
        # The home folder is the root of trust: links in the path to it are followed, none below it.
        home_fd = os.open(home, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_CLOEXEC", 0))
    except OSError:
        return emit({"ok": False, "error": "no home folder"})
    files, refused, folders = {}, {}, {}
    try:
        for key, folder, name in FILES:
            files[key] = None
            if folder not in folders:
                try:
                    folders[folder] = open_folder(home_fd, folder)
                except Refused as r:
                    folders[folder] = r
            place = folders[folder]
            if isinstance(place, Refused):
                refused[key] = str(place)
                continue
            if place is None:
                continue
            try:
                files[key] = reading(place, name, key)
            except Refused as r:
                refused[key] = str(r)
        files["google"] = None
        try:
            files["google"] = google_reading(home_fd, folders[SHARED])
        except Refused as r:
            refused["google"] = str(r)
        apply_preferences(home_fd, files)
    finally:
        for place in folders.values():
            if isinstance(place, int):
                os.close(place)
        os.close(home_fd)
    emit({"ok": True, "files": files, "refused": refused})


if __name__ == "__main__":
    main()
