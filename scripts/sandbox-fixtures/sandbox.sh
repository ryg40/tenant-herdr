# shellcheck shell=bash disable=SC2154 # root, name, here and bin come from scripts/sandbox
# The fork's part of scripts/sandbox (sourced by it): a prebuilt binary, a linked herdr-core, and
# the fixture (a scratch HOME, stubs, local mods, fixture layouts, made-up services, its own
# network). Settings, read at `up`; later commands keep what `up` set ($root/mode):
#
#   HERDR_APP_BIN                skips `cargo build` too.
#   HERDR_CORE_BIN=<herdr-core>  runs that core: the app and `scripts/sandbox hc` use only it.
#   HERDR_APP_SANDBOX_USER_HOME=$root/user   a separate HOME for a non-fixture window and hc.
#     The root is /var/tmp/herdr-app-<name>, with -sandbox appended if it is a checkout.
#     A fixture accepts only its fixed $root/user-home.
#   HERDR_APP_SANDBOX_FIXTURE=pill|hairline   the fixture: HOME=$root/user-home, stubs for
#     xdg-open, open, okknow and artifacts, the mods of mods-local, themes-local,
#     the layouts fixture-pill and fixture-hairline (the named one shows first) and the made-up
#     services of mock_services.py on free loopback ports. Only a short list of variables
#     reaches the app, its core and its terminals.
#   HERDR_APP_SANDBOX_NET=none|host   none (the fixture's default): the app, its core, its
#     terminals and the mock services share their own network with only its loopback: no port
#     of this computer, no internet. When that network cannot be made, `up` fails and starts
#     nothing. host: this computer's network, for a live agent; only when this same command
#     sets it (`up`, `restart` and `hc`), never from the saved mode. Without a fixture the
#     sandbox runs on this computer's network, as before.
#   HERDR_APP_SANDBOX_PASS="NAME ..."   these variables of the caller reach what the sandbox runs
#     (the app, its core and terminals, `hc`), for the gateway key of a live agent. Only with
#     HERDR_APP_SANDBOX_NET=host in the same command, only plain names (no pattern is expanded)
#     that are set and are not the sandbox's own (HC_*, HERDR_*, XDG_*, each name of the fixture's
#     fixed list below, and PWD, OLDPWD, SHLVL, _). The log names them; no value is printed or put
#     on a command line. In a fixture the child's environment is built from nothing: the fixed
#     list and these names, nothing else of the caller (no other variable, no exported function).
#     To withdraw a credential, run `down` and then a clean `up`: `restart` starts only a new
#     window, and the core and the terminals of a running sandbox keep their environment.
#
# Always: the name is one short path component; the root is this user's own folder that `up`
# made and marked ($root/herdr-app-sandbox), and no command takes over or deletes a folder
# without that marker; `up` saves the mode before it starts anything, and until a start finishes
# ($root/ready) only `down`, `log` and `opened` run on the root; the core
# listens on $root/run/hc.sock (HC_SOCKET, which wins over a `socket` in the core's config);
# a pid of the root is signalled only when its process is the sandbox's own; the display is
# only the sandbox's own Weston, never the caller's DISPLAY; `down` keeps the root and fails
# while a process of the sandbox still runs.
#
# Not hidden: the files of this computer by their full path and the sockets under /run/user.
#
# Needs: root, name, here and bin of scripts/sandbox, and its `ours` at call time.

# The name goes into the path that `down` deletes: checked before any file access.
fork_letters=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-
if [[ ${HERDR_APP_SANDBOX+set} && -z $HERDR_APP_SANDBOX ]] || ((${#name} > 32)) || [[ -n ${name//[$fork_letters]/} ]]; then
  echo "HERDR_APP_SANDBOX is 1 to 32 letters, digits, - or _: refused" >&2
  exit 2
fi
# Check each candidate before looking inside it. A linked worktree has a .git file.
fork_check_dir() {
  if [[ -L $1 || ( -e $1 && ( ! -d $1 || ! -O $1 ) ) ]]; then
    echo "$1 is a link, not a folder, or not yours: refused" >&2
    exit 2
  fi
}
fork_checkout() { [[ -e $root/.git || -L $root/.git ]]; }
fork_check_dir "$root"
if fork_checkout; then
  root=$root-sandbox
  fork_check_dir "$root"
  if fork_checkout; then echo "sandbox directory is a git checkout: $root" >&2; exit 2; fi
fi
fork_root_ok() { [[ ! -L $root && -d $root && -O $root ]] && ! fork_checkout; }
# The marker that `up` writes into a root that it made: no command takes over or deletes a
# folder without it (a folder of the same name that no sandbox made, or one of an older script).
fork_marker=$root/herdr-app-sandbox
fork_marked() { [[ -f $fork_marker && ! -L $fork_marker && $(<"$fork_marker") == "herdr-app sandbox $name" ]]; }
fork_require_owned() {
  if ! { fork_root_ok && fork_marked; }; then
    echo "$root is not an owned sandbox directory with a matching marker: refused" >&2
    exit 2
  fi
}
if [[ -e $root ]]; then fork_require_owned; fi

cmd=${1:-}
# The fixture's fixed list: the variables that `inside` sets in a fixture (fork_fixed), and the
# caller's that it keeps when they are set (fork_kept). Nothing else of the caller reaches it.
fork_fixed=(PATH HC_SOCKET HERDR_CORE_DIRS HOME XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME
  XDG_RUNTIME_DIR TMPDIR HC_SESSION HERDR_APP_HOME HERDR_APP_NO_SOUND HERDR_TELEMETRY DO_NOT_TRACK)
fork_kept=(USER LOGNAME SHELL LANG LANGUAGE LC_ALL LC_CTYPE TERM TZ DISPLAY)
# HERDR_APP_SANDBOX_PASS: the values are kept here before the caller's variables go (below), and
# `inside` gives them to the child. A refusal never echoes the refused item: it can be a value.
fork_pass=()
declare -A fork_pass_value=()
if [[ -n ${HERDR_APP_SANDBOX_PASS:-} ]]; then
  if [[ ${HERDR_APP_SANDBOX_NET:-} != host ]]; then
    echo "HERDR_APP_SANDBOX_PASS needs HERDR_APP_SANDBOX_NET=host in the same command: refused" >&2
    exit 2
  fi
  # Split at blanks with no pathname expansion: an item `*` is an item, not the files here.
  set -f
  # shellcheck disable=SC2206 # the split is wanted, the glob is off
  fork_items=($HERDR_APP_SANDBOX_PASS)
  set +f
  for fork_v in "${fork_items[@]}"; do
    if [[ ! $fork_v =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      echo "HERDR_APP_SANDBOX_PASS: an item is not a variable name: refused" >&2
      exit 2
    fi
    # The names of the fixture itself, and those of the launcher of `inside` (bash's own).
    if [[ $fork_v == HC_* || $fork_v == HERDR_* || $fork_v == XDG_* || " ${fork_fixed[*]} ${fork_kept[*]} WAYLAND_DISPLAY PWD OLDPWD SHLVL _ " == *" $fork_v "* ]]; then
      echo "HERDR_APP_SANDBOX_PASS: $fork_v is the sandbox's own: refused" >&2
      exit 2
    fi
    if [[ ! -v $fork_v ]]; then echo "HERDR_APP_SANDBOX_PASS: $fork_v is not set: refused" >&2; exit 2; fi
    fork_pass+=("$fork_v")
    fork_pass_value[$fork_v]=${!fork_v}
  done
  unset fork_v fork_items
fi
prebuilt=${HERDR_APP_BIN:+yes}
core=${HERDR_CORE_BIN:-}
fixture=${HERDR_APP_SANDBOX_FIXTURE:-}
asked_net=${HERDR_APP_SANDBOX_NET:-}
asked_home=${HERDR_APP_SANDBOX_USER_HOME:-}
# The caller's Herdr, core and Claude Code variables (a pane's HC_TERMINAL_SOCKET,
# HERDR_BRIDGE_TOKEN, CLAUDE_CODE_SESSION_ID) reach neither the sandbox nor this script's `hc`.
while read -r v; do case $v in CLAUDE* | HC_* | HERDR_*) unset "$v" ;; esac; done < <(compgen -e)
# Only the display of this sandbox, once verified (scripts/sandbox reads $root/display).
unset DISPLAY
# The sandbox's own core socket for the app, its core and each `hc` of this script: HC_SOCKET
# wins over a `socket` in the core's config (herdr-core paths.rs), so no stop finds another core.
export HC_SOCKET=$root/run/hc.sock

case $fixture in '' | pill | hairline) ;; *) echo "HERDR_APP_SANDBOX_FIXTURE is pill or hairline" >&2; exit 2 ;; esac
case $asked_net in '' | none | host) ;; *) echo "HERDR_APP_SANDBOX_NET is none or host" >&2; exit 2 ;; esac
had_net=
had_home=
if [[ -f $root/mode ]]; then
  read -r had_fixture had_net had_home <"$root/mode"
  if [[ -n $had_home && $had_home != user ]]; then echo "sandbox $name: unknown home in $root/mode: refused" >&2; exit 2; fi
  [[ $had_fixture == - ]] && had_fixture=
  if [[ ($cmd == up || $cmd == restart) && -n $fixture && $fixture != "$had_fixture" ]]; then
    echo "sandbox $name runs with fixture '${had_fixture:-none}': run scripts/sandbox down first" >&2
    exit 2
  fi
  fixture=$had_fixture
fi
# Never pass a caller path through to mkdir or HOME. Save only the choice of a private
# home, not its path, so a later restart cannot silently revert to the caller's HOME.
private_home=
if [[ -n $fixture ]]; then
  private_home=$root/user-home
elif [[ $had_home == user || -n $asked_home ]]; then
  private_home=$root/user
fi
if [[ -n $asked_home && $asked_home != "$private_home" ]]; then
  echo "HERDR_APP_SANDBOX_USER_HOME must be $private_home: refused" >&2
  exit 2
fi
if [[ -n $private_home ]]; then fork_check_dir "$private_home"; fi
# The network that this command asks for: a fixture's own one unless it sets host.
if [[ -n $fixture ]]; then wanted=${asked_net:-none}; else wanted=${asked_net:-host}; fi
if [[ $wanted == none && -z $fixture ]]; then echo "HERDR_APP_SANDBOX_NET=none needs HERDR_APP_SANDBOX_FIXTURE" >&2; exit 2; fi
net=${had_net:-$wanted}
case $net in none | host) ;; *) echo "sandbox $name: unknown network '$net' in $root/mode: run scripts/sandbox down" >&2; exit 2 ;; esac
if [[ $net != "$wanted" && ($cmd == up || $cmd == restart || $cmd == hc) ]]; then
  if [[ $net == host ]]; then
    echo "sandbox $name runs on this computer's network: set HERDR_APP_SANDBOX_NET=host in this command, or run scripts/sandbox down" >&2
  else
    echo "sandbox $name runs in its own network: run scripts/sandbox down first" >&2
  fi
  exit 2
fi

# Whether process $1 is the program $2 (its comm; any when empty) with each argument $3...,
# and has this sandbox's app home in its environment: its identity, not only its number.
fork_runs() {
  local pid=$1 comm=$2 c want a found args=() envs=()
  shift 2
  [[ $pid =~ ^[1-9][0-9]*$ ]] || return 1
  { read -r c <"/proc/$pid/comm" && mapfile -d '' -t args <"/proc/$pid/cmdline" &&
    mapfile -d '' -t envs <"/proc/$pid/environ"; } 2>/dev/null || return 1
  [[ -z $comm || $c == "$comm" ]] || return 1
  for want in "$@"; do
    found=
    for a in "${args[@]}"; do [[ $a == "$want" ]] && found=1 && break; done
    [[ -n $found ]] || return 1
  done
  for a in "${envs[@]}"; do [[ $a == "HERDR_APP_HOME=$root/home" ]] && return 0; done
  return 1
}

# The sandbox's Weston: its log file is in this root.
fork_is_display() { fork_runs "$1" weston "--log=$root/weston.log"; }

# The holder of the sandbox's own network: `sleep infinity` of this root, in a network that is
# not the caller's. Prints its pid.
fork_holder() {
  local pid
  [[ -f $root/ns.pid ]] && pid=$(<"$root/ns.pid") && fork_runs "$pid" sleep infinity || return 1
  [[ $(readlink "/proc/$pid/ns/net" 2>/dev/null) != "$(readlink /proc/self/ns/net)" ]] || return 1
  echo "$pid"
}

# $root/ready: the last `up` or `restart` finished. Until then (a start that failed or still
# runs) the saved mode may lack its network or files, so no client and no new start runs on it.
fork_require_ready() {
  [[ -f $root/ready && ! -L $root/ready ]] && return 0
  echo "sandbox $name: its last start did not finish (no $root/ready): nothing runs; run scripts/sandbox down" >&2
  exit 1
}

# The commands that drive a running sandbox: only on its verified root and Weston, so no
# screenshot, input or client ever reaches the caller's display or another sandbox.
fork_require_up() {
  local x d lines
  if fork_root_ok && fork_marked && [[ -f $root/xpid && -f $root/display ]] && x=$(<"$root/xpid") && fork_is_display "$x" &&
    d=$(<"$root/display") && [[ $d =~ ^:[0-9]+$ ]] &&
    lines=$(grep -oE 'xserver listening on display :[0-9]+' "$root/weston.log" 2>/dev/null) &&
    [[ $'\n'$lines$'\n' == *$'\n'"xserver listening on display $d"$'\n'* ]]; then
    fork_require_ready
    return 0
  fi
  echo "sandbox $name is not up (no verified display of its own in $root): run scripts/sandbox up" >&2
  exit 1
}

case $cmd in
  down) if [[ ! -e $root ]]; then echo "sandbox $name is not up (no $root): nothing to stop"; exit 0; fi ;;
  up | restart) if [[ -e $root ]]; then fork_require_ready; fi ;;
  shot | move | click | drag | type | key | hold | release | sequence | do | status | hc) fork_require_up ;;
esac

# `cargo build`, unless a binary was given. Then the root: made here (exclusive, private, with
# its marker) or checked again, and its mode saved before the display or any other child of the
# sandbox starts. $root/ready comes only at the end of a start that worked (fork_up).
fork_build() {
  if [[ -n $prebuilt ]]; then echo "sandbox $name: HERDR_APP_BIN is set, no cargo build: $bin"; else (cd "$here/.." && cargo build --locked); fi
  if [[ ! -e $root && ! -L $root ]]; then
    # mkdir fails on a folder that appeared meanwhile: that one is never taken over.
    mkdir -m 700 "$root" || { echo "$root: not made by this command: refused" >&2; exit 2; }
    printf 'herdr-app sandbox %s\n' "$name" >"$fork_marker"
  fi
  fork_require_owned
  rm -f "$root/ready"
  local mode="${fixture:--} $net"
  if [[ -n $private_home ]]; then
    fork_check_dir "$private_home"
    if [[ -z $fixture ]]; then
      if [[ ! -d $private_home ]]; then mkdir -m 700 "$private_home"; fi
      mode+=" user"
    fi
  fi
  echo "$mode" >"$root/mode.new"
  mv -f "$root/mode.new" "$root/mode"
}

# Execs a program as the sandbox runs it: $root/bin first on PATH, the sandbox's core socket,
# only the linked core (HERDR_CORE_DIRS), and in the sandbox's own network when it has one;
# when that network is gone, nothing runs. In a fixture its environment is built from nothing:
# the fixed list (the scratch HOME, an own runtime folder, where herdr-core runs its core as a
# plain process, not as a systemd user service outside the sandbox's network, and fork_kept),
# then the names of HERDR_APP_SANDBOX_PASS. Their values never go on a command line: `printf`
# (a builtin) writes NAME=value pairs to a pipe, and a launcher started by `env -i` exports
# them and execs the program; env -u drops bash's own PWD, OLDPWD, SHLVL and _ on the way.
# "$@" may start with NAME=value assignments for env (`inside WAYLAND_DISPLAY= setsid ...`).
# shellcheck disable=SC2016 # The launcher expands these variables, not this script.
fork_launcher='while IFS= read -r -d "" kv; do export "$kv" || exit 1; done <&3; exec 3<&-; exec env -u _ -u PWD -u OLDPWD -u SHLVL "$@"'
inside() {
  local envs=(PATH="$root/bin:$PATH" HC_SOCKET="$HC_SOCKET") ns=() v h=$private_home holder
  if [[ -L $root/bin/herdr-core ]]; then envs+=(HERDR_CORE_DIRS="$root/bin"); fi
  if [[ $net == none ]]; then
    holder=$(fork_holder) || { echo "sandbox $name: its own network is gone (no holder of $root/ns.pid): nothing runs; run scripts/sandbox down" >&2; exit 1; }
    ns=(nsenter -t "$holder" -U -n --preserve-credentials)
  fi
  if [[ -z $fixture ]]; then
    # No fixture: keep the caller's environment except for an approved scratch HOME.
    if [[ -n $h ]]; then envs+=(HOME="$h"); fi
    for v in "${fork_pass[@]}"; do export "$v=${fork_pass_value[$v]}"; done
    exec "${ns[@]}" env "${envs[@]}" "$@"
  fi
  envs+=(HOME="$h" XDG_CONFIG_HOME="$h/.config" XDG_DATA_HOME="$h/.local/share"
    XDG_CACHE_HOME="$h/.cache" XDG_STATE_HOME="$XDG_STATE_HOME" XDG_RUNTIME_DIR="$root/run" TMPDIR="$root/tmp"
    HC_SESSION="$HC_SESSION" HERDR_APP_HOME="$HERDR_APP_HOME" HERDR_APP_NO_SOUND=1 HERDR_TELEMETRY=0 DO_NOT_TRACK=1)
  for v in "${fork_kept[@]}"; do
    if [[ -v $v ]]; then envs+=("$v=${!v}"); fi
  done
  exec "${ns[@]}" env -i "${envs[@]}" "$BASH" --noprofile --norc -c "$fork_launcher" sandbox-launcher "$@" \
    3< <(for v in "${fork_pass[@]}"; do printf '%s=%s\0' "$v" "${fork_pass_value[$v]}"; done)
}

# HERDR_CORE_BIN: that herdr-core (a patched build) as $root/bin/herdr-core and hc.
link_core() {
  [[ -n $core ]] || return 0
  if [[ ! -x $core || $("$core" --version 2>/dev/null) != "hc "* ]]; then
    echo "HERDR_CORE_BIN is not a herdr-core: $core" >&2
    return 1
  fi
  ln -sfn "$(realpath "$core")" "$root/bin/herdr-core"
  ln -sfn herdr-core "$root/bin/hc"
  echo "sandbox $name: core $(realpath "$core") ($("$core" --version))"
}

# The files of a fixture. Mods and themes are copied again at each start; the layouts come from
# the mock services, which know the ports.
install_fixture() {
  local h=$HERDR_APP_HOME m names=()
  mkdir -p "$h/mods" "$h/themes" "$h/layouts" "$root/tmp"
  mkdir -p "$root/run" && chmod 700 "$root/run"
  if [[ ! -d $root/user-home ]]; then
    mkdir -p "$root/user-home/.config"
    cp -r "$here/sandbox-fixtures/user-home/." "$root/user-home/"
  fi
  for m in "$here"/../mods-local/*/; do
    m=$(basename "$m")
    rm -rf "${h:?}/mods/$m"
    cp -r "$here/../mods-local/$m" "$h/mods/$m"
    names+=("$m")
  done
  cp "$here"/../themes-local/*.json "$h/themes/"
  # Mods already seen: the app docks none on its own (a docked owner-rail would use its default address).
  if [[ ! -f $h/seen.json ]]; then
    python3 -I -c 'import json, sys; print(json.dumps(sorted(sys.argv[1:])))' "${names[@]}" >"$h/seen.json"
  fi
  # A new home opens the welcome, or What's new, over each screenshot: a fixture home has seen both.
  local v
  if [[ ! -f $h/shared.json ]]; then echo '{"frame.welcomed":"skipped"}' >"$h/shared.json"; fi
  if [[ ! -f $h/update-notes.json ]] && v=$("$bin" --version 2>/dev/null) && [[ $v == "herdr-app "* ]]; then
    printf '{"last_run":"%s","presented":[]}\n' "${v#herdr-app }" >"$h/update-notes.json"
  fi
  # okknow would write to the owner's OpenKnowledge server, artifacts act on the real artifacts server.
  # An argument of okknow can hold the text of a page: its stub logs one line per call, the first
  # argument only when it is a plain word of at most 32 letters, digits, - or _ (else "other"),
  # and the count of the arguments ("write args=3"). It reads no input.
  {
    printf '#!/bin/sh\nlog=%q\n' "$root/okknow.log"
    cat <<'STUB'
op=other
case ${1-} in
  '' | *[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-]*) ;;
  *) if [ "${#1}" -le 32 ]; then op=$1; fi ;;
esac
printf '%s args=%s\n' "$op" "$#" >>"$log"
echo "okknow (sandbox stub): nothing was sent" >&2
STUB
  } >"$root/bin/okknow"
  printf '#!/bin/sh\nexec python3 -I %q artifacts %q "$@"\n' "$here/sandbox-fixtures/mock_services.py" "$root" >"$root/bin/artifacts"
  chmod +x "$root/bin/okknow" "$root/bin/artifacts"
}

# The fixture's own network: a holder process keeps a user and a network namespace with only its
# loopback up, and `inside` enters it. Where the kernel refuses it, `up` fails: no fallback.
start_ns() {
  if fork_holder >/dev/null; then return 0; fi
  rm -f "$root/ns.pid" "$root/ns.ready"
  # shellcheck disable=SC2016 # the inner shells expand them
  unshare -rn sh -c 'ip link set lo up && exec unshare -U --map-user="$1" --map-group="$2" sh -c ": >\"\$0\" && exec sleep infinity" "$3"' \
    sh "$(id -u)" "$(id -g)" "$root/ns.ready" >"$root/ns.log" 2>&1 </dev/null &
  local pid=$!
  for _ in $(seq 50); do
    if [[ -f $root/ns.ready ]]; then
      echo "$pid" >"$root/ns.pid"
      # Ready before its last exec: the holder is `sleep infinity` a moment later.
      if fork_holder >/dev/null; then echo "sandbox $name: own network namespace (loopback only)"; return 0; fi
    fi
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  kill "$pid" 2>/dev/null || true # this script's own child, started above
  rm -f "$root/ns.pid"
  echo "sandbox $name: no network namespace of its own ($(tr '\n' ' ' <"$root/ns.log" | head -c 200)): nothing started. Run scripts/sandbox down; HERDR_APP_SANDBOX_NET=host runs a fixture on this computer's network" | tee -a "$root/net.log" >&2
  return 1
}

# The mock services' process: mock_services.py serving this root.
fork_is_mock() { fork_runs "$1" "" "$here/sandbox-fixtures/mock_services.py" serve "$root"; }

# The made-up services, in the sandbox's network; their ports are in $root/ports.json.
start_mocks() {
  if [[ -f $root/mock.pid ]] && fork_is_mock "$(<"$root/mock.pid")"; then return 0; fi
  rm -f "$root/ports.json"
  inside python3 -I "$here/sandbox-fixtures/mock_services.py" serve "$root" \
    --layouts "$here/sandbox-fixtures" --into "$HERDR_APP_HOME/layouts" >>"$root/mock.err" 2>&1 </dev/null &
  echo $! >"$root/mock.pid"
  for _ in $(seq 50); do
    if [[ -f $root/ports.json ]]; then echo "sandbox $name: mock services $(cat "$root/ports.json")"; return 0; fi
    kill -0 "$(cat "$root/mock.pid")" 2>/dev/null || break # its environ reads empty while it execs
    sleep 0.1
  done
  cat "$root/mock.err" >&2
  echo "sandbox $name: the mock services did not start" >&2
  return 1
}

# Before the window starts: the linked core, then the fixture's own network (or the end of `up`),
# its files and its services.
fork_start() {
  link_core
  if ((${#fork_pass[@]})); then echo "sandbox $name: passes ${fork_pass[*]} from the caller (names only)"; fi
  if [[ -n $fixture ]]; then
    if [[ $net == none ]]; then start_ns || exit 1; fi
    install_fixture
    start_mocks
  fi
}

# Once the window answers: a new fixture shows its layout. Then the start is finished.
fork_up() {
  if [[ -n $fixture && -n $1 ]] && ! "$bin" "do" layout.switch "{\"name\":\"fixture-$fixture\"}" >/dev/null; then
    echo "sandbox $name: layout.switch to fixture-$fixture failed" >&2
    return 1
  fi
  : >"$root/ready"
}

# At `down`: a stop only to the sandbox's own core socket, never to one that a config names.
fork_stop_core() {
  if [[ ! -S $HC_SOCKET || -L $HC_SOCKET ]]; then echo "sandbox $name: no core socket $HC_SOCKET, no stop sent"; return 0; fi
  if [[ $net == none ]] && ! fork_holder >/dev/null; then echo "sandbox $name: its own network is gone, no stop sent"; return 0; fi
  (inside hc server stop) >/dev/null 2>&1 || true
}

# The sandbox's own network namespace, from its verified holder.
own_net() {
  local holder
  holder=$(fork_holder) || return 1
  readlink "/proc/$holder/ns/net"
}

# The processes of network namespace $1 (one `ls` for all of /proc).
pids_in() {
  # shellcheck disable=SC2012 # the link targets, not file names
  ls -l /proc/[0-9]*/ns/net 2>/dev/null | awk -v ns="$1" '$NF == ns { split($(NF - 2), part, "/"); print part[3] }' || true
}

# Signal $2 to each process of namespace $1 that is still in it when it gets the signal.
signal_ns() {
  local p
  for p in $(pids_in "$1"); do
    if [[ $(readlink "/proc/$p/ns/net" 2>/dev/null) == "$1" ]]; then kill -s "$2" "$p" 2>/dev/null || true; fi
  done
}

# At `down`, after the core stops: the mock services, then each process left in the sandbox's
# network (the holder among them).
fork_down() {
  local mock ns
  if [[ -f $root/mock.pid ]] && mock=$(<"$root/mock.pid") && fork_is_mock "$mock"; then
    kill "$mock" 2>/dev/null || true
    for _ in $(seq 30); do fork_is_mock "$mock" || break; sleep 0.1; done
  fi
  ns=$(own_net) || return 0
  signal_ns "$ns" TERM
  for _ in $(seq 20); do
    [[ -n $(pids_in "$ns") ]] || return 0
    sleep 0.1
  done
  signal_ns "$ns" KILL
}

# At `down`: the display only when $root/xpid is the sandbox's own Weston.
fork_stop_display() {
  local x
  [[ -f $root/xpid ]] || return 0
  x=$(<"$root/xpid")
  if fork_is_display "$x"; then kill "$x" 2>/dev/null || true; return 0; fi
  echo "sandbox $name: $root/xpid ($x) is not a running Weston of it: no signal"
}

# The processes that still carry this sandbox's app home or core socket in their environment
# (not this script).
fork_pids() {
  local found p
  found=$(env -u HERDR_APP_HOME -u HC_SOCKET grep -lzxF -e "HERDR_APP_HOME=$root/home" -e "HC_SOCKET=$HC_SOCKET" /proc/[0-9]*/environ 2>/dev/null) || true
  for p in $found; do
    p=${p#/proc/} p=${p%/environ}
    if [[ $p != "$$" && $p != "$BASHPID" && -d /proc/$p ]]; then echo "$p"; fi
  done
}

# At `down`, before the root goes: when a process of the sandbox still runs, it lists them,
# keeps the root (its logs) and fails.
fork_left() {
  local pids=() p
  for _ in $(seq 30); do
    mapfile -t pids < <(fork_pids)
    ((${#pids[@]})) || return 0
    sleep 0.1
  done
  echo "sandbox $name: these processes still run, so $root stays:" >&2
  for p in "${pids[@]}"; do ps -o pid=,args= -p "$p" >&2 || true; done
  exit 1
}
