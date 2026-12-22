# chat-pane

A native GPUI chat front end for one live agent terminal (Claude Code or Pi).
The terminal stays the real session: this pane binds to one terminal, reads its
discovered transcript file incrementally, and sends the owner's text to that
terminal with `hc send`. It replaces no terminal; when an agent reports a
`blocked` state (the folder trust question of Claude Code too), it directs the
owner to the terminal instead of answering prompts or approvals. A draft chat
from the `+` menu (`plus-menu`) starts its agent on the first Send.

## Install

Linux and macOS are supported. Windows is not supported.

Install with `scripts/mods-local install` from this checkout: it copies each mod of
`mods-local/`, the shared modules of `mods-local/_lib/`,
the local themes and the missing layout templates into the app home (`~/.config/herdr-app` by
default), and saves what it replaces for `scripts/mods-local rollback`.
The two right-rail panels `todo-panel` and `timeline-panel` come without a flag when a
layout template needs them and their folder is missing. Otherwise, and for each later
update, they need `--with-todo-panel` or `--with-timeline-panel`. Close the app first,
and read `scripts/mods-local diff` before (it writes nothing).
`scripts/mods-local --help` names the limits.
A remote agent needs `chat-pane` in the Herdr home of its machine too: see the install part of
the `plus-menu` README.

## Shared modules

The chat readers and the send rules are shared modules in `mods-local/_lib/` (installed as
`mods/_lib/`), so that other local mods use the same copy:

- `chat_read.py`: the session reader. It runs with `python3` on the machine of the terminal:
  for this machine from `mods/_lib/` of the app home, for another machine as program text
  (`python3 -I -c`), so that machine needs only `python3` for a read. When the chat loads the
  reader and the file is not in `mods/_lib/`, the chat shows `"chat_read.py is missing from
  mods/_lib: install the local mods again (scripts/mods-local install)."` For another machine,
  the chat keeps the loaded program text until the mods reload.
- The agy reader, in `chat_read.py` too: `--agent agy --pid <foreground process> --shell-pid
  <terminal process>` reads the conversation of an agy (Antigravity CLI) terminal. It runs the
  same two ways. The foreground process must be `agy` and a descendant of the terminal's process;
  else there is no session (`no_agy_session`), never another conversation of the folder. The
  conversation comes from the files that the process holds open (one `presence/<id>.lock`, or
  with no lock one `conversations/<id>.db`), else from the last `Streaming conversation <id>`
  line of its log, and the reader returns the lines of
  `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`.
  Right after `/fork`, before a prompt, the new conversation has no log yet
  (`no_agy_transcript`). A forked log holds only the prompts after the fork. Linux only: it
  reads `/proc`, and on another system it gives `agy_unsupported_system` and no session. Tested
  with agy 1.5.20. Chat mode reads agy terminals read-only; Desktop Chat (`Boxes`/`Classic`) stays
  Claude Code and Pi.
- `chat-mode.js`: pure helpers shared with `pane-local` and `flat-tabs` for chat-mode pair
  tracking (`chat-pane.mode-pairs`), metadata (`chat-pane.mode-meta`), state cleanup, zoom-preserving
  flip back (`exitChatModeCommands`), and `flat-tabs.toggle-chat` target selection.
- `chat-read.js`: the host bridge (`readTranscript`) that runs `chat_read.py` locally or as
  program text on another machine, including `--pid` and `--shell-pid` for agy and for the
  Claude Code no-record fallback.
- `chat-target.js`: terminal address splitting, live agent classification, `desktop-chat` record
  reading, and terminal session metadata shared with `timeline-panel`. `foregroundAgentKind` (the
  chat bridge uses it) gives the agent kind that the process in front shows itself by its name or
  command line, never by the agent's report.
- `markdown.js`: theme hex color normalization, link filtering (`openExternalUrl`), and converting
  Markdown images to links (`imagesAsLinks`) for `TextView.markdown`.
- `transcript.js`: the parser of Claude Code and Pi transcripts and of agy logs, including the
  shared context-token formula (`contextTokensOf`, `contextPercent`), incremental context-source
  estimates (`sys`, `prompt`, `assistant`, `think`, `tools`), thinking blocks (shown in chat mode
  only), and per-turn changed files, commands, and output tokens. `piRawQuestions(item.question)`
  gives the raw `questions` input of a Pi question call, which the parser keeps off the item.
  When a Claude Code Stop hook blocks the end of a turn (`Stop hook feedback:` or a `Stop`
  `hook_blocking_error`), later assistant work of that turn keeps the earlier reply visible and
  reopens `activeOpenTurn` for items after the block so a subsequent `AskUserQuestion` stays
  answerable until a later final reply or interruption.
- `quota_read.py`, `quota-sources.js`, and `quota-read.js`: the shared quota file reader and
  validation rules (shared with `quota-meters` with no copy), runnable locally or on another
  machine (`{ on: machine }`).
- `ops-footer.js` and `ops-footer-read.js`: pure ops-footer layout v4 math (context bar Hamilton
  allocation, settings validation, quota row budget, model/location/state formatting) and host
  readers for ops-footer settings, `anthropic-usage/settings.json` (`pollSeconds`), Git facts
  (`--no-optional-locks`), and optional agy session metadata cache.
- `harness-colors.js`: terminal text color table per harness (`pi`, `claude`, `agy`) used for chat
  mode conversation content on dark themes (falling back to app theme tokens on light themes).
- `send.js`: `hc send` with the conditions `--if`, `--if-app` and `--if-record`, and the
  refusal lines.
- `deliver.js`: the conditions of a follow-up from the agent's own report (nothing goes to a
  `blocked` agent), and the last check of the session before the send.
- `stop.js`: the stop of a turn (used by the chat bridge and the picked chat-mode composer): a new `hc get` of the same address (or a
  new read that the caller made and checked), then `hc interrupt` only while the agent reports
  `working` and its `desktop-chat` record names the chat's session. `accepted` needs the full
  receipt of the core (a known word and the key); an answer that can come after the key, such as
  `unavailable`, is `unconfirmed`. `hc interrupt` has no condition option, so a change between the
  read and the key is not caught.
- `question-keys.js` and `question-screen.js`: the pure guard, terminal-screen verifiers,
  condition builder, and guarded `hc keys` sequence sender for answering live question cards in
  proven harnesses (`pi` and `claude`) with a hard answer-key allowlist (`1`–`9`, `tab`, `up`,
  `enter`; never `Esc`). Every `hc keys` call carries `--if-blocked question --if-app <app>` (plus
  `--if-record desktop-chat=<id>` where the session has one), sent one key per call behind the
  mod's fresh terminal and transcript check. Before the first key of a multi-question or
  multi-select card (and at question and Review/Submit transitions), `question-screen.js` reads
  the live terminal screen with `hc read --json --lines 0 -- <terminal>` and checks with a
  harness-specific pure verifier that this call's dialog is at its expected step, failing closed
  with zero keys sent when it cannot prove the screen. When a Claude Code full-screen viewport fails
  only because it is scrolled up (exact `Waiting for your answer (ctrl+end) ↓` footer with all
  required dialog rows in place, `screen_scrolled`), `sendQuestionScrollBottomKey` sends `ctrl+end`
  once (kept outside the answer-key allowlist, with the same core conditions), re-reads the screen,
  and continues only if the full check now passes; no other failed check ever sends a recovery key.
  `questionScreensBeforeKeys` gives the screen
  of every key (the step kind `toggled` between multi-select digits, Claude Code only); the chat
  bridge checks it before each key, the card does not. On a local `hc` or core without
  `--if-blocked` (probed via `hc keys --help` or on `exit 2` / `needs_update`), cards stay
  read-only with **Answer in the terminal**. Multi-step sequences stop immediately on the first
  refusal, state change, or screen mismatch, send no further keys (never `Esc`), show an error,
  and offer only **Finish in the terminal** with no retry.

The rest stays in `chat-pane`: the default `Boxes` view (`boxes.js`, `boxes-view.js`), the
`Classic` view (`render.js`), chat mode (`folded-history.js`, `folded-view.js`, `thread-format.js`,
`thread-view.js`, `chat-theme.js`, `question-card.js`, `queued-messages.js`, `composer-stop.js`),
the shared composer key rules (`composer-keys.js`), the target binding (`target.js`), the host bridge
(`host.js`), the draft launch, and the two files that report a session (`pi-session.js` and
`claude-session.py`): a launch finds them in the installed `chat-pane` of the space's machine.
The icons `arrow-up.svg`, `arrow-down.svg`, `copy.svg`, and `image.svg` use Lucide shapes (ISC License).
The tests of the shared modules are in `mods-local/_lib/test/` (`chat-read.test.js`,
`chat-readers.test.js`, `transcript.test.js`, `send-safety.test.js`, `question-keys.test.js`,
`agy-reader.test.js`, `stop.test.js`). The recorded question screens of `question-keys.test.js`
are files in `docs/fixtures/question-screens/` (see "Screen checks" in `docs/chat-stream.md`).
`scripts/test-mods --unit` runs them with the tests of `chat-pane`.

## Chat bridge (outside the app)

`bridge/` is a headless Node program: the chat logic of this fork outside the app. It needs no
window, opens no network port, sends nothing over the network and has no npm dependency. It loads
the shared modules of `_lib` and `target.js` unchanged, it asks `hc` for the terminals, and it sends
a prompt or the stop key through `hc`. It has
three modes, and `docs/chat-stream.md` of the repository is the contract of what they write (version 1):

```sh
node <Herdr home>/mods/chat-pane/bridge/main.mjs list
node <Herdr home>/mods/chat-pane/bridge/main.mjs stream <terminal address>
node <Herdr home>/mods/chat-pane/bridge/main.mjs screen <terminal address>
```

### The mode `list`

It prints one JSON document and ends with exit code 0: each live terminal of this core and of its
connected machines.

```json
{ "v": 1, "terminals": [ { "address": "t7", "name": "worker-1", "machine": null, "space": "demo",
  "role": "worker", "agent": "claude-code", "state": "working", "kind": null, "chat": "record", "can_send": true, "title": "Fix the tests",
  "cwd": "/home/me/repo", "updated_at": 1767261600000 } ] }
```

- `machine`: null for this machine. `name`, `title` and `cwd` are null when the terminal has none.
- `space`: the name of the Herdr space of the terminal (its label `herdr.space` is only an id). At
  the same time as the terminals, the list asks the window of the app (`ls` on `herdr-app.sock` of
  the Herdr home, read only) and the core (`hc connect`, `doc.get` of the document `herdr-app`).
  The window's name wins: it is the name that the app shows, also a computed one and those of other
  machines. Then the core document (spaces that someone named, on this machine; not read on macOS,
  where `hc connect` can restart a running core), then the first part of the label `where` that the
  app writes (`demo / 1`). Null when none is known or the terminal has no space label. Both reads
  end with the list, within its 4 s, and the list takes what each one gave by then (an answer
  counts when it comes, also when its `hc` command has not ended yet). With no window,
  a space of another machine has only `where`.
- `role`: the `skill.role` label of the terminal (for example `coordinator` or `worker`), else null.
- `agent`: `claude-code` or `pi`, else the app that the program reports, else null (a shell).
- `state`: the state that the agent itself reports (`idle`, `working`, `done`, `blocked`, `error`),
  else null.
- `kind`: what a `blocked` agent waits for (`question`, `permission` or `auth`), else null.
- `chat`: `record` when the `desktop-chat` record of the terminal names its session, `guessed` for
  Claude Code or Pi without that record (only a guess can find the session: the list does not look
  for its session file and does not say that one exists), `none` for each other terminal and for a
  record that the chat cannot use.
- `can_send`: true for a `record` on this machine whose session file the reader finds. A new
  session has no file before its first prompt: false then. It does not follow the state: a
  `blocked` agent keeps it, and a send to it is refused then.
- `updated_at`: the last change of the session file in milliseconds, for a `record` whose session
  file the reader finds, on this machine or of a `coordinator` on another machine; else null. The
  list waits at most 1 second for a read that it needs only for this field.
- `requests`: array of the open `request.open` objects for the row (same shape as `stream`,
  without `seq`), empty when no open request was found.
- `requests_state`: `current`, `unknown` (timed out or hit the 4 s budget) or `unavailable` (failed
  or unsafe spool/transcript read). A failed, timed-out or budget-limited read is never reported as
  an empty `current` list. Remote permission spools are read through `hc exec --on <machine>` using
  `bridge/requests_read.py` sent via `python3 -I -c`.

Standard output holds only JSON. On a failure it holds one line
`{"type":"error","code":...,"text":...,"fatal":true}`, and the exit code is not 0. The codes are
`no_hc` (no `hc` on the `PATH`), `no_core` (no core answers), `hc_failed`, `hc_timeout` (no
terminals within 4 s), `unsupported` (a system where the bridge cannot keep `hc` from starting a
core, such as Windows), `old_node`, `usage` (exit code 2), `stopped` (SIGTERM, SIGINT or SIGHUP:
the bridge ends its `hc` commands and closes the window socket first; a signal while it waits for them
also gives `stopped`, and a second signal changes nothing; after they have ended, a signal ends the
bridge at once, also while its output does not drain) and `internal`. Each other text, also
that of `hc`, goes to standard error.

### The mode `screen`

It prints one JSON document `{"v":1,"address":"t7","text":"...","cut":false}`: the screen of one
terminal of this machine as text, from one `hc read --json` (run as from no terminal, as the
commands of the stream). It runs no other command of `hc`, so it changes no terminal. It refuses a
terminal of another machine (`other_machine`). It removes the control sequences of the terminal and
keeps the last 65536 bytes of the text (`cut` true when it cut). The text is not redacted: it holds
what the terminal shows. It waits at most 4 s for `hc` (`hc_timeout`), reads at most 8 MiB of its
answer (`too_large`), and leaves no child behind, also on a signal (`stopped`). A failure gives one
error line as `list`.

### The mode `stream`

It writes the session of one terminal as JSON lines: `hello`, a snapshot of the last 30 turns, then
each new or changed item and each change of the agent state, until its standard input closes, it
gets SIGTERM, or the terminal ends. `test/fixtures/chat-stream-v1.jsonl` is a recorded session with
made-up texts.

- The state and the session record come from one child `hc events --terminal <address>`. Its first
  line holds the terminal, and the bridge applies each later change to it. The stream runs no
  `hc get`: from an agent's terminal, that marks a terminal as seen by its parent. A command runs
  its `hc` as from no terminal (see below).
- The session is read again each second while the agent works or waits for an answer, each 3 seconds
  else, and at once when the state or the record changes. While the agent works, a new line of the
  session file shows in about a second. The rules of the read are those of `pollOnce` in `main.js`.
- The parser has no events. The bridge compares the turns after each read and writes what is new or
  changed. It also decides that a turn is over: the next turn starts, or the agent does not work, runs
  no tool, and reported its state at least one second before the read.
- When the terminal ends, the bridge reads the session one last time, for at most 1 second, before it
  writes `exit`: the last entry often comes after the last read. It ends at once when its standard input
  closes and on a signal.
- A record of another session gives `session.changed` and a new snapshot. A record that goes away
  alone changes nothing: `/clear` and `/new` clear it before the next one comes.
- Open requests emit `request.open` (re-sent after `session.snapshot` on reconnect, before
  `session.ready`) and `request.closed` when no longer actionable (`answered`, `cancelled`,
  `state_changed`, `superseded`, `session_changed`, `terminal_ended`, `stdin_closed`, `signal`,
  `error`). Question requests derive from `question.open` (which stays for existing clients) with
  `method: "keys"` within bounds (1–4 questions, 1–4 options, 16,384 B max) for verified Claude Code
  sessions, else `method: "terminal"`, also for a call without an ID: its `question.open` has
  `item_stable: false`, because a shorter session file can change its `item`. A live Claude Code question hook replaces that line with
  its record ID, item and expiry. Only a sendable session with the matching live record gets
  `method: "hook"` and `respond.free_text: true`. Labels alone still use guarded keys.
  When the hook closes or expires, the terminal dialog still accepts answers.
  A verified Pi session blocked on a question reads the spool
  for the record of `pi-requests.js` (below): the newest valid record of this terminal, session and
  running question call (`tool_call_id`; a closed record counts), when it is pending and unexpired,
  gives the request line in its place (the line of the call or of the blocked state closes with
  `superseded`), with the record's `id` and `questions`, `item` (the `item` of its `question.open`)
  and `expires_at: null`, within 16,384 B as a whole stream line; `list` does the same. When the
  stream (or the row of `list`) can send, or the terminal is a Pi `coordinator` on another machine
  whose session a read verified, and the live `desktop-chat` record of the terminal names the
  session, the line has `method: "hook"` and
  `respond: {"decisions":["accept"],"free_text":true}`, else `method: "terminal"`. When the record ends, no line of the call follows. A
  failed or late spool read keeps an open record line as it is while the session, the call and the
  blocked question stay the same and the last lease of the record (`expires_at`, turned into the
  bridge clock) is in the future, but a `hook` line goes back to `method: "terminal"` (the same `id`
  and lease) at the terminal update that shows that the live record no longer names the session, with
  no wait for a read of the session or of the spool. A later `request.open` with the same `id`
  replaces the whole open request, also `method` and `respond`, with no `request.closed` between
  them. The line closes (`state_changed`) when that lease passes before the
  terminal ends, also when the session file cannot be read. A Pi
  line from the call (no valid record) passes the checks of a record on the raw `questions` input of
  the call (before the parser trims text and drops blank options), else it carries no question
  text. Permission requests read the host spool
  (`permission-request.py` records, remotely via `requests_read.py`, comparing timestamps on the
  host clock via `now_ms`) only while `blocked` with kind `permission`, showing only the newest
  pending, unexpired record bound to the bare terminal, verified session and current blocked
  episode (`method: "terminal"` with `tool`, `arg`, `arg_truncated`, `expires_at`; fallback
  `method: "terminal"` line when no record matches). The hook closes its record on every exit and
  sets `expires_at`; the readers never fall back to an older pending record in place of a closed or
  expired one. Auth requests emit `method: "terminal"` from the blocked state. Shared wire fixtures
  live under `docs/fixtures/chat-requests/`.
- A terminal without a record streams read-only, with the session that the reader guesses. A Claude
  Code terminal on another machine reads its session through `hc exec --on <machine>` (the same
  `chat_read.py` program text as the desktop chat) at most once every 3 seconds per stream. At most
  2 remote streams run at once per user, tracked with PID slot files in
  `~/.local/state/herdr-app-claims/remote-streams` (stale PIDs are reclaimed; tests set
  `HERDR_CHAT_REMOTE_SLOTS_DIR`); a third gets fatal `error` `busy` and ends. When that remote
  Claude Code terminal has `skill.role` `coordinator`, `hello` gives `can_send` true once its
  session is verified (as on this machine) and `list` gives `can_send` true; `prompt.send`,
  `turn.stop` and `question.answer` run every local check in the same order, using one fresh
  `chat_read.py --verify-only` read through `hc exec --on <machine>` (fixed program text and the
  reader's own session path, with no phone text in the arguments) where local checks read disk, and
  send `hc send`, `hc keys` and `hc interrupt` to `<machine>/<address>` with the same core
  conditions. If a remote verify fails or times out, the command is refused (`the session file
  cannot be read`) and the stream goes on. Every other remote Claude Code terminal stays read-only
  (`can_send` false, `read_only_reason` `other_machine`) and refuses all commands with
  `other_machine` before any `hc` call or claim. A Pi terminal on another machine whose `skill.role`
  is `coordinator` when the stream starts streams read-only (`can_send` false, `read_only_reason`
  `other_machine`): its Pi session (the path of its record) and its question record are read through
  `hc exec --on <machine>`, under the same limits. `request.respond` on its Pi question `hook`
  request runs the checks above and the fixed helper through `hc exec -i --json --on <machine>`, the
  answer on stdin only; each other command, also `request.respond` on another request, stays
  `other_machine`. As for a Claude Code `coordinator`, a Pi `coordinator` on any machine that is
  connected to the Herdr core takes these answers: no list of machines limits it. A Pi worker or a
  Pi with no role, agy and other terminals on another machine keep the fatal `other_machine` refusal
  at the start of the stream. After its `hello`, a remote stream ends with the same fatal error when
  another chat agent runs in its terminal, or when the terminal of a Pi stream is no `coordinator`
  any more; a read that runs then writes no line, and a new stream gets the right `hello`. A record
  that goes away keeps the reads.
- A record whose session has no file yet (a new session before its first prompt) streams read-only
  with `read_only_reason` `no_session_file`. When the file of that session appears, one more `hello`
  says `can_send` true, but not after the terminal named another session. The first prompt of a new
  session goes in the terminal.
- Standard input is read as commands, one JSON object in each line: `prompt.send` (`id`, `text`),
  `turn.stop` (`id`) and `question.answer` (`id`, `item`, `answers`). At most 32 of them wait, one runs at a time, and each one that waits gets its
  answer before `exit`. Each line gets one `command.result`, with one exception: before `hello`, the
  lines above the 32 that wait share one `command.result` with `id` null (`too many commands before
  hello`), as `docs/chat-stream.md` says. A client matches the answers by `id`, not by their order,
  and uses text IDs: a numeric `id` that is not a safe integer gets `refused` with `id` null.
- The bridge binds each command, when it reads the line, to the session that the stream shows then
  (after its `session.ready`), and to the process in front of its terminal then. The command acts only
  while the stream still shows that session from the same file: it never follows a later session.
- The commands act only while the agent itself is in front: the process in front shows itself as the
  agent by its name or command line (`foregroundAgentKind` of `_lib/chat-target.js`: `claude`, the Pi
  names, `node .../pi`, or a shell wrapper whose command names the agent). The report and the record
  do not prove it: the core can keep them after another program took the agent's place. A command is
  refused when the stream saw the process in front change after it read the line, also when the new
  `hc get` does not show that change.
- `prompt.send` keeps the send rules of the chat view, unchanged: `deliverChecked` of `_lib/deliver.js`
  (the reader checks the session file again, and a new `hc get` gives the terminal of this moment),
  then `sendMessage` of `_lib/send.js` (`hc send --if <state> --if-app <app> --if-record
  desktop-chat=<session>`). Nothing goes to a `blocked` agent, to a terminal whose record names
  another session than the stream, after the session file changed, from a read-only stream, or with an
  empty text, a text with a NUL or one above 60,000 bytes. Directly before `hc send`, the bridge checks
  again that the stream shows the session with no change of the process in front, and that the
  session file on disk, read through one open file, is the same file, not shorter than the part read,
  and starts with the bytes that the verify-only read of `_lib/chat_read.py` checked up to the line
  that names the session (its `head`). A send counts as refused only when the answer of `hc` proves
  that nothing was typed; `unavailable` can come after typing, so it gives `unconfirmed`. Only a
  receipt with `started: false` gives `the agent did not start working`.
- `turn.stop` passes the same checks as a send (`deliverChecked`: the session file, a new `hc get`
  with the same terminal instance and the same process in front, which shows itself as the agent,
  the last check before the key), then runs
  `hc interrupt` (`_lib/stop.js`) only when that read shows the state `working` and the record of the
  stream; `accepted` carries the word of `hc interrupt` in `reason`.
- `question.answer` and `request.respond` send a Claude Code answer with any `custom_text`
  through the matching question hook (below). They never type text. With labels alone,
  `question.answer` passes the same checks as a stop, with the
  conditions of `questionKeyCondition` (`_lib/question-keys.js`) in place of the send plan: the new
  `hc get` must show `blocked` with the kind `question`. The item must be the `question.open` of this
  session with no `question.answered`, and the newest call of the last turn that waits. Each label
  must be an option of its question (one for a single-select, at least one for a multi-select), and
  every question needs an answer. Pi is refused: rpiv checks user key bindings before a digit, and
  the bridge cannot read them safely. Before the first key, `bridge/claim.mjs` claims the question
  with a file (exclusive create by a hard link of a written temporary file, mode 0600; without hard
  links an exclusive create of the final name) for every
  bridge process of the user, in one folder whatever the environment or login state:
  `~/.local/state/herdr-app-claims/question-claims` (home from the user database); the folder and
  its parent must be the user's, no link, no group or other bits. The claim stays unless no key went
  out (then the owner checks ownership before the move; attempts to restore a replacement), and is
  stale at 10 minutes; takeover marks with contents stop holding when the bridge detects that the
  process is gone or can verify a different start time (Linux `/proc`, macOS `ps -o lstart=` in
  UTC), however many there are
  (without a start time a reused PID, and an empty fallback mark, can delay recovery up to 10
  minutes). Before each key the owner checks that the claim is still its own.
  Then `deliverQuestionAnswers` of `_lib/question-keys.js`, the path of the chat view's card, builds
  the proven keys (digits, Tab, Enter; never Esc), one guarded `hc keys` each. Directly before each
  key the bridge reads the terminal again (`hc get`), checks the screen of that step
  (`questionScreensBeforeKeys` of `_lib/question-keys.js`, single-select too), and checks the session
  file size on disk and the item again. Before key 0 on Claude Code, if the screen check fails only
  with `screen_scrolled` (exact `Waiting for your answer (ctrl+end) ↓` footer with all dialog rows
  in place), the bridge sends `ctrl+end` once with the same guards and re-reads the screen, refusing
  and releasing its claim if the check still fails. Every failed screen check maps its fixed enum
  code to a plain reason sentence, includes `reason_code` (never screen text) on `command.result`,
  and writes one diagnostic line on stderr. A key counts only with the JSON receipt of the core
  (`{status, turn}`). `accepted` only when the same session (same `session.ready`, same file) shows
  `question.answered` (state `answered`) for the item in its turn, written within 15 s; else `unconfirmed`.
  Custom text, agy and unproven forms are refused. See `docs/chat-stream.md` for what remains.
- The `hc` of a command runs without the `HC_TERMINAL_ID` of the program that started the bridge: the
  core adds no sender tag to the text, so it does not show as a note of another agent. (A text that
  itself looks like a note of `hc` still shows as one.) `docs/chat-stream.md` names each reason of a
  refusal.

### What it needs

- Node 22.15 or later.
- `hc` (herdr-core) on the `PATH`, with a running core. The bridge never starts a core, where `hc`
  itself would start one. On a system with no runtime folder (no `XDG_RUNTIME_DIR` and no
  `/run/user/<uid>`, such as macOS), set `HC_SOCKET` to the socket of the core: without it the
  bridge answers `no_core` there.
- `python3` on the `PATH` for a session read (`_lib/chat_read.py`). The mode `list` uses it only to
  find the session file of each record on this machine.
- The installed layout: `<Herdr home>/mods/chat-pane/bridge/` beside `<Herdr home>/mods/_lib/`. The
  session reader comes from the same `mods/_lib` as the JavaScript.

Its files: `main.mjs` (the modes), `host.mjs` (the module `herdr` for `_lib`: `appHome`, `exec`
locally or via `hc exec --on <machine>`, and `readTextFile` for this machine only), `hc.mjs` (the lines of `hc events`, and the `hc`
of a command),
`terminals.mjs` (the map from a terminal of `hc` to the shape of the app and to its chat, and one
terminal with its changes), `list.mjs` and `stream.mjs` (one for each mode), `session.mjs` (the read of
a session), `thread.mjs` (the turns as lines), `requests.mjs` and `requests_read.py` (request lines and bounded
local/remote spool reader), `commands.mjs` (standard input), `handlers.mjs` (the
commands `prompt.send`, `turn.stop` and `question.answer`), `lines.mjs` (lines end at the line feed only), `fit.mjs` (the
size limit of a line) and `output.mjs`. The tests are `test/bridge.test.js`, with a fake `hc`, and
`test/bridge-commands.test.js`, with a fake `hc` function.

### The launcher `herdr-chat-bridge`

servr of tenant-pi looks for the program `herdr-chat-bridge` on its `PATH` at each use. The install
of the local mods writes it with one flag:

```sh
scripts/mods-local install --with-chat-bridge
```

- The launcher is `~/.local/bin/herdr-chat-bridge` (of the `HOME` of the run). `HOME` must be the
  absolute path of a folder, and the real path of `~/.local/bin` must be inside the real path of
  `HOME` and outside the real path of the Herdr home; else install names the folder, writes nothing
  and exits 1. Install makes the missing folders of `~/.local/bin` with mode 0755 less the umask,
  and leaves the mode of a folder that is there. It says one line when `node` or `~/.local/bin` is
  not on the `PATH` (each entry as written: a literal `~` does not count).
- It is a shell file with one command:
  `exec node '<Herdr home>/mods/chat-pane/bridge/main.mjs' "$@"`. `exec` puts node in the place of
  the shell, so a program that stops its child stops the bridge.
- `scripts/mods-local diff --with-chat-bridge` and `install --with-chat-bridge --dry-run` name it and
  write nothing. Without the flag, install writes nothing outside the Herdr home and leaves an earlier
  launcher as it is.
- The record of the Herdr home keeps the identity of the launcher (inode, times, mode) and its
  content. Install never writes over a file at that path that it did not place for this Herdr home,
  also not a copy with the same bytes: it names the file, writes nothing and exits 1.
- The reverse step: `scripts/mods-local rollback` removes the launcher while it is the file that
  install placed. Another file at that path stays, and rollback names it: also a copy with the same
  bytes, and a file after a run that stopped before its record. Remove such a file by hand when it
  is yours. Rollback with another `HOME` than the install skips the launcher, names it and exits 1.
  The folder `~/.local/bin` stays.
- A `scripts/mods-local` from before `--with-chat-bridge` refuses a record that holds the launcher.
  Run `rollback` with the new tool first, and do not remove the record to get past the refusal.

The launcher belongs to one Herdr home. With two homes, decide which home servr uses, and give the
flag only to the install of that home. The install of the other home with the flag refuses, because
the launcher is a file that its record did not write. To move the launcher to the other home:

1. Remove it: run `scripts/mods-local rollback --home <first home>` (it rolls back the whole install
   of that home), or move `~/.local/bin/herdr-chat-bridge` away by hand.
2. Run `scripts/mods-local install --home <other home> --with-chat-bridge`.

A later rollback of the first home leaves the launcher of the other home. The bridge of a home
without the launcher runs as `node <Herdr home>/mods/chat-pane/bridge/main.mjs`.

## Opening the pane

Split it into the active tab with `pane.split`:

```sh
herdr-app do pane.split '{"direction":"right","mod":"chat-pane","props":{"terminal":"t10c"}}'
```

For a terminal on another machine, pass its full address (for example `"otherbox/t7"`).
The remote machine must have `python3` on `PATH` and its transcript files under the
exec account's default session roots (`~/.claude` or Pi session roots).

To preview a local session transcript file directly (read-only, with no composer):

```sh
herdr-app do pane.split '{"direction":"right","mod":"chat-pane","props":{"file":"/abs/path/to/session.jsonl","agent":"claude"}}'
```

## Props

- `terminal` (optional string): terminal address such as `"t10c"` or `"otherbox/t7"`.
  Wins over `file` when both are given. The pane binds to this address and keeps it.
  When `terminal` is omitted, a valid `file` (absolute path) paired with `agent`
  (`"claude"` or `"pi"`) opens a read-only file preview; invalid or incomplete
  `file`/`agent` props fall through to coordinator lookup once at startup. For
  coordinator lookup, the focused space must contain exactly one live terminal with
  the label `skill.role=coordinator` that is actually a pane in that space. With none
  or more than one, the pane shows a line naming the `terminal` prop and shows no
  composer. After binding, changing focus or switching spaces never retargets the pane.
- `file` (optional string): absolute path to a local Claude Code or Pi JSONL transcript
  file for read-only preview. Requires `agent` (`"claude"` or `"pi"`). Runs local
  `python3`, shows the header chip `"file"`, tails the file as it grows, and omits the
  composer.
- `agent` (optional string): `"claude"` or `"pi"`, used with `file`.
- `pendingLaunch` (draft from the menu): `{ id, agent: { key, name, run }, space: { id, machine }, folder? }`.
  `id` is the draft's durable ID; `folder` is the folder of the terminal that the menu was
  opened from (on the space's machine), so the agent starts there, as a direct start would.
  The pane shows an empty chat with the composer and no terminal. Before the first Send, the draft
  shows model and thinking (Pi) or effort (Claude Code) pickers above the composer: each starts at
  `Default` (which adds no option so the agent starts as configured). For Pi, the draft reads the
  profile's `settings.json` on the space's machine (resolving `PI_CODING_AGENT_DIR` from the
  launcher of `run[0]`, then the environment, then `~/.pi/agent`, read-only and never running the
  launcher) to list `enabledModels` with the profile default first and show the default model and
  thinking level as hints on `Default`; if unreadable, `Default` alone is offered and the draft
  still starts. The picker offers concrete model IDs only: an `enabledModels` entry that is a pattern (for example `*sonnet*`) is left out, because `--model` does not take it. A profile folder given as a relative path offers `Default` only. For Claude Code, the lists are `fable`, `opus`, `sonnet`, `haiku` and `low`,
  `medium`, `high`, `xhigh`, `max`. Any flag already present in `run` (`--model`, `--thinking`, or
  `--effort`) is shown as fixed and is not added a second time. Running chats keep their existing
  read-only model display and have no model picker. On Linux and macOS, a local Claude Code or Pi draft and a
  running Claude Code or Pi Desktop Chat also take images (Ctrl+V, Cmd+V on macOS, or the picker button, the same
  image tray, limits, and kept copies under `<appHome>/data/chat-pane/images/`): directly before
  `tab.new` in a draft, each kept copy is hash-checked and placement is rechecked, the first
  message goes as `task` with an empty line and `[image: <path>]` lines (trimmed on both ends with
  the same Unicode whitespace rule as `src/window.rs`), and the sent record is saved for the new
  terminal so the bound chat renders the images in the thread (a text-only draft writes no sent
  record, and the shared draft claim keeps only the composer text). Closing an unsent draft deletes
  its kept copies; a failed check starts no agent and keeps the draft and its images. In a running
  chat, the picker and paste bind each image to the conversation at the start of input.
  A conversation change can discard an open pick or remove a staged image. The composer keeps its text.
  See [Image input](#image-input) for the checks and their limits. An agent command that holds
  the word `--` starts nothing: the chat puts its own options after the words of the command,
  and after a `--` they would be prompt text. The card says so: remove `--` and the words after
  it from the agent's `run` in `programs.json`, then open a new Desktop Chat (the draft keeps the
  command that it was opened with). Else the first Send turns Send off at once, writes a claim
  for the draft's ID to shared state (`chat-pane.draft-claims`; until the launch worked, with
  the whole message: shared state has no size limit for a value, and every mod can read it),
  and finds the draft's own tab: the tab and pane that `plus-menu` of this window recorded for
  the draft's ID from the reply of its `tab.new` (`chat-pane.draft-tabs`). That pane must be a
  `chat-pane` pane with no terminal in that tab, and the one space that holds the tab must have
  the draft's saved ID and machine. Without that, the card says `"This window cannot find this
  draft's tab, so it cannot tell its space: send it from the window that opened it."`, nothing
  starts, and the claim is freed. Focus and the active space play no part. Then it makes a
  fresh session ID (`randomUUID()` from `crypto`). It finds the file that reports the session in the installed `chat-pane` of the
  space's machine: for Pi
  `pi-session.js`, for Claude Code the hook `claude-session.py` (unless the agent's command has
  its own `--settings`, below). It runs `tab.new {name, space, argv, task}` (and `folder` when the draft has one) in the space of
  the draft's own tab, with `argv` =
  the agent's command, `--session-id <id>` (Pi: `--extension <pi-session.js>`; Claude Code:
  `--settings` with the hook), any non-default draft options (`--model`, and `--thinking` for Pi
  or `--effort` for Claude Code), and `--`, and the message as `task`, so the message is the agent's
  first prompt after `--`. While it starts, the composer shows the message and takes no edits. It
  splits the bound chat off that terminal pane and zooms it. Then it closes the draft tab: the
  tab that the first Send found, only when the record still names that tab and pane, the tab
  still holds only this chat pane, and the composer still holds the sent text; else the tab
  stays, with a note. The draft starts one agent at most, also after a reload, and after an app
  restart when its claim was saved (Limits): a draft that finds a claim for its ID starts
  nothing and shows `"This draft may have started an agent"` (it knows that a start was begun,
  not that it worked) with the message when the claim still holds it (the whole message back
  in the box, to copy): while a start runs, and after a start whose outcome is unknown. After
  a launch that worked, the claim holds only its state and nonce, no message. When
  anything fails after `tab.new` went out, it shows the error and sends nothing more, and
  nothing is retried; use the agent's tab or a new Desktop Chat. A failure that proves that nothing started (before
  `tab.new`, such as a window that cannot find the draft's tab, no `pi-session.js` or
  `claude-session.py` on the space's machine, or a
  `tab.new` error that the app gives before it starts a terminal: no such space, a bad argument,
  a machine without its layout) shows the reason in a card, frees the claim, and the owner may
  send again.
- `binding` (menu): the tab, terminal pane and terminal IDs local to the agent's machine, the agent kind and the launch session ID. Each viewer requires one pane matching all three IDs. The menu never uses focus or a viewer-relative terminal address. Old menu tabs without these IDs must be reopened.
- `starting` (optional boolean) and `launchedMs`: set by the first Send of a draft. Until the
  reader verifies the session file, the pane shows a startup card and Send is off:
  `"Starting <agent>…"` (up to 60 s from the terminal start, and again from the last trust
  question), `"Trust this folder?"` while Claude Code asks it (the owner answers in the
  terminal: Down to "Yes, I trust this folder", then Enter; the first message runs after
  that), a question of the agent, `"<agent> did not start"`, or `"Cannot verify that <agent>
  started"` after the grace time. Each card but the first has a **Terminal** button.
- `agentName` (optional string): display name (such as `"Claude Code"` or `"Pi"`) shown during
  startup before the terminal record arrives.
- `chatMode` (optional boolean), `termPane` (optional string), and `wasZoomed` (optional boolean):
  chat mode ("Folded history") for flipping any live agent terminal pane (Claude Code, Pi, or
  read-only agy) in place. Open it from the **Chat** button in `pane-local`, the command
  `flat-tabs.toggle-chat`, or the default key `ctrl-shift-m` on Linux or `cmd-shift-m` on macOS (added to `keys.json` by
  `scripts/mods-local install` when neither the key nor the command is bound there). Chat mode has
  two theme-selected thread views sharing one centered reading column, earlier folded turns (one
  quiet row each, clickable to expand), hover **Copy** actions, and sticky-bottom scrolling with a
  floating **Jump to bottom** button when scrolled up:
  - **Legacy themes** (`tokyo-pill`, `slate-glass`, `obsidian-hairline`, where `hasChatTokens` is
    false; `folded-view.js`): draws the newest turn and clicked older turns with compact
    right-aligned user bubbles, plain Markdown replies with framed code/tables, one clickable
    disclosure line per thinking block (`"Thought for 12 s"` when timestamps measure a duration)
    and per adjacent tool group (`"Ran 3 commands"`), terminal text colors per harness
    (`../_lib/harness-colors.js`) on dark themes, a borderless working line with a soft breathing
    dot (native `gpui-base` opacity motion), app theme tokens for frames/controls, and the 60-turn
    starting window that grows on **Show earlier**.
  - **Picked Torch Light Thread view** (`torch-light`, `statue-light`, `statue-dark`, `soft-day`,
    where `hasChatTokens` is true; `thread-format.js`, `thread-view.js`): uses chat tokens only
    (`chat-theme.js`, never harness colors) and renders the 56 px header band (agent mark,
    agent/model/level, folder/branch line, live state with time or an explicit `Error` pill when
    the agent reports `error`, `"N question(s)"` pill (sharing one blocked-question display selector
    with picked cards that skips trailing non-closing background-task and skipped-entry notices,
    capturing the rendered question and session at render time) that unfolds the turn and
    reveals/scrolls to that exact pending question (cancelling the jump if the captured session or
    question no longer matches) even outside the mounted window, and `Chat` / `Terminal` pill switch), the continuous vertical
    thread line with one node per event row, borderless user bubbles, assistant Markdown with
    numbered code blocks and header Copy buttons, individual one-click foldable thinking and tool
    rows with chevrons (no tool grouping) whose disclosure keys are scoped per turn so folding or
    unfolding another turn never moves open state, spinning nodes and live elapsed clocks for
    running tools while the turn is active (unrelated notices such as skipped long entries or
    background task notices leave them running; an interruption notice belonging to the turn marks
    them `interrupted` in both expanded and folded picked turn summaries; closing a turn without
    interruption evidence leaves unresolved tools in a static `no result` state in both expanded
    rows and folded picked turn summaries, even when the turn has a reply, with no spinner,
    running clock, or `interrupted` label), and dashed rails for queued bubbles. Edit and write
    rows parse output lazily when opened (and cache the parsed result until the transcript
    changes). Ordinary tool output draws a diff card only when each `@@` hunk has valid
    safe-integer ranges (nonempty ranges start at line 1 or above) and satisfies its declared
    old/new line counts without consuming file headers (`--- a/...`, `+++ b/...`, `diff --git ...`,
    or a `---`/`+++` pair before `@@`) or hunk headers (`@@ ...`) (with a transcript-reader
    `truncated` cut at EOF as the only exception for the last hunk); an invalid hunk and all text
    after it stay plain output, and `(+N -M)` count hints count only on a single-line edit summary
    (`Updated <path> (+N -M)`). Explicit `item.diff` fields also accept strict numbered (1-based
    safe-integer) or bare patches (leaving unknown line numbers blank and keeping body lines such
    as `--- old` and `+++ new`). File boundaries, hunk descriptions (text after the second `@@`),
    `\ No newline at end of file`, and git extended headers (`index`, similarity/dissimilarity
    index, mode, rename/copy, and `Binary files ... differ` notices) stay visible as unnumbered
    metadata rows without counting as source lines; a file section with no hunk is drawn only
    beside a valid hunk for a complete metadata-only change (`old mode` + `new mode`, a
    rename/copy `from`/`to` pair, `Binary files ... differ`, or `index` with `new file mode` or
    `deleted file mode`, with no `---`/`+++` pair or unpaired header line). Ambiguous headers,
    text outside hunks, and header-shaped text after the last hunk stay in the separate plain
    output box; a final trailing newline is not counted as a context row; and capped or
    reader-truncated patches report partial counts. Ordinary signed or numbered output,
    summary-only responses, and failed edit diagnostics render as plain output. For 1,000+ row threads, the view starts on the latest
    `120` rows and moves a bounded sliding window (up to `160` mounted rows, stepping by `80` with
    **Show earlier** and **Show newer**). While unpinned, the window anchors to a row estimated to
    be in the current viewport (from measured content/viewport bounds when available, preserving
    its window offset) and keeps the previously-latest turn expanded without inserting an
    older-turn heading, history bar, or earlier-page button above the reader when a new turn
    arrives (clearing the auto-preserved state once the reader returns to the bottom or folds
    older turns, and moving those turn IDs into `openTurns` when leaving the picked chat themes).
  A large rounded composer with a circular send button sits above
  ops-footer layout v4 rows. On the four chat themes (`torch-light`, `statue-light`, `statue-dark`,
  `soft-day`), the chat-mode composer aligns to the 760 px thread column with a top tray showing the
  known pane values (model, thinking level, folder, Git branch with changed count when known for the
  current folder, and pane address; unknown values are omitted), a roomy text area with a queue/send
  hint line, a 38 px round send button (off when empty or unready), and a **Stop** button shown only
  while the agent reports `working` on a verified Claude Code or Pi session with its `desktop-chat`
  record. The tray's changed count is the sum of the footer's staged, modified, and untracked
  counters, so a file with both staged and unstaged changes counts twice, as in the footer. Clicking
  **Stop** verifies the session file with the verify-only reader and a fresh `hc get` (matching
  terminal identity, foreground process, and record path) and runs `stopTurn` from `../_lib/stop.js`
  only while the button's session and turn stay live, shows the returned outcome (`stopped`,
  `still_working`, `exited`, `unknown`, `refused` with its reason, or `unconfirmed`) in a calm line
  above the composer while that scope still matches, and never sends a second key by itself. **Esc**
  in the composer does not stop the agent: only the **Stop** button does. Legacy themes (`tokyo-pill`,
  `slate-glass`, `obsidian-hairline`) keep the earlier chat-mode composer without the tray or
  **Stop** button.
  Footer below the composer:
  - On the four chat themes (`torch-light`, `statue-light`, `statue-dark`, `soft-day`), the footer
    aligns to the 760 px column on the muted ground with three terminal-style sections (model and
    location live in the header band and composer tray):
    1. **Context line**: `context`, `used/window` tokens, floored percentage (from the 0–1 clamped
       ratio), and a stage badge (`PLAN` at 60%, `WARN` at 75%, `CRIT` at 90%; omitted below 60%
       and when window size is unknown) from the same `contextStageForPercent` rule on the left,
       with session `in`, `out`, `cache`, and cost totals on the right.
    2. **Context bar**: 22 px proportional segments (`sys`, `prompt`, `assistant`, `think`, `tools`,
       `free`) using `chatTokens(t)` (`seg_sys`..`seg_free`, `seg_ink`, `seg_ink_think`, all at
       >= 4.5:1 contrast), with overhanging 60% (`plan`), 75% (`warn`), and 90% (`crit`) threshold
       marks and labels derived from that same floored percentage and `contextStageForPercent` rule.
    3. **Quota rows**: one single-line aligned row per account showing the first `cols` windows
       that fit the pane width (1–3 slots) as 22 px filled meter boxes (`meter` / `meter_low`,
       `"<window> <pct>% left"`, `"<window> $<left>"` for OpenRouter (the money left on a $25 scale), or `"<window> n/a"`) and relative reset times beside each meter
       when wide enough (`again.svg`), keeping remaining windows and full period/reset details in
       the row hover tooltip.
    With no context file and no quota files, the footer renders a calm empty state (`no context
    file` / `No context data` and `quota  no quota data`) without failing.
  - On legacy themes (`tokyo-pill`, `slate-glass`, `obsidian-hairline`), the footer keeps the
    earlier 4-section ops-footer layout v4 unchanged:
  1. **Model row**: muted provider, model name, bold thinking level (`warning` for `high`/`xhigh`/`max`,
     `accent` for other levels, hidden when `off`), and right-aligned session token totals and cost.
  2. **Location row**: directory name, branch, Git facts (`staged`, `modified`, `untracked`,
     `ahead`, `behind`), worktree count, and `pwd` on the left; live agent state (`working`,
     `idle`, `blocked`) and duration on the right.
  3. **Context bar**: one full-width proportional bar (`sys`, `prompt`, `assistant`, `think`,
     `tools`, `free`) with 60%, 75%, and 90% threshold markers and right-aligned totals/stage word
     (`PLAN`, `WARN`, `CRIT`). **The context bar breakdown is an estimate** computed from transcript
     text lengths (roughly 4 characters per token, 1024 tokens per image, with `sys` inferred from
     the first reported prompt input total) and reconciled to reported context usage. When the
     model's context window size is not reported, the bar shows used tokens and no percent (it
     never invents a window). Claude Code and `agy` write the window size to no session file: the
     bar takes it from the session cache of the status line of the kit on the terminal's machine
     (`~/.cache/claude-pi-footer/session-<id>.json` and `agy-session-<id>.json`, key
     `input.context_window.context_window_size`). Without the status line of the kit, or with an
     older one, the window stays unknown: the bar then shows the used tokens, when it has a
     positive count, and no percent. The two files have different writers:
     - `session-<id>.json`: the Claude Code status line of tenant-pi
       (`packages/tenantext/claude-code/scripts/statusline-pi-footer.mjs`). The first snapshot
       tag with it is `portable/20261201-383f108`. It is opt-in. The target is the Claude Code
       config folder: `~/.claude`, or `CLAUDE_CONFIG_DIR` when it is set, or the folder of
       `--claude-dir`. The folder must exist: run Claude Code one time first. On the terminal's
       machine, in the root of a tenant-pi checkout of that tag or a later one, with Node 24:
       1. `node packages/tenantext/claude-code/install-statusline.mjs plan` prints what a
          change would do and changes nothing.
       2. `node packages/tenantext/claude-code/install-statusline.mjs apply` writes the
          `statusLine` key of `settings.json` in that folder. It makes a backup first when it
          changes a file that exists. When the file has a `statusLine` of the user, the command prints a line that starts with
          `skipped:`, changes nothing and exits with 0.
       3. Only to replace the user's own status line: the same command with `--replace`.
       `remove` takes out only the key that the installer wrote and that nobody changed since.
       The installer handles Claude Code only.
     - `agy-session-<id>.json`: the `agy` status line of tenant-pi
       (`packages/agy/scripts/statusline-ops-footer.mjs`); the tenant-pi documents give its
       setup.
     The bar reads both files below `~/.cache` of the terminal's machine only. When
     `XDG_CACHE_HOME` names another folder there, the status line writes to that folder, and the
     app does not see the new files.
  4. **Quota rows**: one row per account from `../_lib/quota-sources.js` and `../_lib/quota_read.py`
     (including the `OpenRouter` row of the money left and an `unlimited` `Copilot` row when present),
     refreshed calmly every 45 seconds (never during `render()`). Reads `maximumRows` (3..12,
     default 8) and `antigravityUsage` (`auto`|`on`|`off`, default `auto`) read-only from the
     terminal machine's ops-footer settings files (`.pi/agent/ops-footer/settings.json` overridden
     by `ops-footer/settings.json` of the Pi profile), and Claude `pollSeconds` (60..3600,
     default 300) from `.pi/agent/anthropic-usage/settings.json` (overridden by
     `anthropic-usage/settings.json` of the Pi profile: the first folder of `tenant-pi`,
     `tenant-pi-full` and `main` in `.pi/profiles/`; when that check or a read fails, the last
     settings of the machine stay), all treated as untrusted input so
     Claude stale detection matches the terminal footer. Billing period details stay in the row
     hover tooltip rather than inline. Row budget keeps alerts first, drops `no login` rows first,
     preserves identity order, and appends dim `+N` on the last kept row when accounts are omitted.
     Memory rows (OpenViking, LLM Wiki, okknow, servr) and the services row are not included.
  Sends go only through `../_lib/deliver.js` and `../_lib/send.js` to the bound terminal and are
  refused while the agent is `blocked` (or for read-only agy). Structured question tool calls
  (`AskUserQuestion`, `ask_user_question`, `ask_question`) render inline in the open turn as A2UI
  cards through `../_lib/a2ui/` (`question-card.js`): single-select questions use `ChoicePicker`
  with option descriptions and multi-select questions use `CheckBox` rows. Answered and cancelled
  cards render read-only. Every `hc keys` call passes `--if-blocked question --if-app <app>` (and
  `--if-record desktop-chat=<id>` where the session reports one), one key per call behind the fresh
  mod guard; on an `hc` or core without `--if-blocked`, live cards render read-only with
  **Answer in the terminal**. In proven harnesses (`pi` and `claude`) on a core that supports
  guarded keys:
  - On the four chat themes (`torch-light`, `statue-light`, `statue-dark`, `soft-day`), every live
    inline question card renders with a colored head (`ask`, `ask_foreground`, `ask_label`,
    `ask_muted`), numbered option rows with key hints, and a **Recommended** pill for any option
    whose label ends with `"(Recommended)"` (showing the label without that suffix, passed through
    A2UI `walkr_optionDetails`). Clicking an option or pressing a plain number key (`1`–`9` after
    focusing the card or using the question pill, while the composer is not focused; startup never
    steals focus) only selects it locally and sends no keys; option rows, the root digit handler,
    and **Send answer** are bound to the rendered instance, transcript file, and question item
    (and **Send answer** also checks the rendered draft revision/selection, refusing stale clicks
    after a session or draft change). **Send answer** stays off until every question has a valid
    answer. **Answer in the terminal** remains available. With labels only, **Send answer** sends
    the guarded keys. All views in one app process share one send slot for keys and text.
    Separate app processes can each send once, even if they use the same app home.
    Before the first key command or the answer helper starts, the card saves a lock in `chat-pane.mode-state`.
    The lock covers the terminal address, session, item key and call ID. A proven refusal before
    dispatch frees the slot. The card keeps the lock on `sent` or an unknown outcome (a throw, lost reply, or
    mid-sequence stop) across remounts, transcript resets, incomplete reads, and instance-key drift
    until a verified read that starts after dispatch shows the call and its result or the end of its turn.
    A new user turn or a final reply ends the turn. A skipped line or a task notice does not.
    An explicit final stop can free the slot and show the question again if a later record changes that message ID to an error.
    A verified session ID change or a terminal exit also clears the lock.
    A changed file path, a missing call, or a missing terminal does not.
    A path-only lock can survive a result or a new session ID until the terminal exits.
    At 1,024 unresolved locks, the app refuses new card sends instead of dropping a lock. Use the terminal.
    If the outcome is unknown or the wait ends, the card offers **Answer in the terminal** instead of a second Send.
    When a trailing non-closing notice follows a live blocked question and the unchanged
    send guard cannot prove it, the card stays live with **Answer in the terminal** only (and keeps
    its draft) so it agrees with the header pill. Once answered, the card folds to one calm
    `"You answered"` row naming the answer; clicking that row opens the full card read-only.
  - On those four themes, each live Pi question has a text field below its options when
    `pi-requests.js` has a pending record for the call and the installed `request-answer.py`
    supports file input.
  - On the same themes, Claude Code gets a field only while its `PermissionRequest` hook offers
    free text for the open `AskUserQuestion`. The pending record must match the terminal, verified
    main session, call ID and question content. The card subtracts the read time from the lease.
    A fresh terminal read must still show Claude Code blocked on a question. Without a matching
    record, including with an old hook, a subagent or after 600 seconds, use options or the terminal.
    If the record closes while you type, the card hides the field or refuses the send.
    It never sends the labels in place of a text draft.
  - For one choice, typing clears the pick and picking clears the text.
    For multiple choices, enter text, pick labels, or do both. Number keys in a field type digits.
    Enter up to 2,000 characters per answer. Blank text and control characters other than new
    lines and tabs are invalid. Clear the field to use labels alone.
  - If any answer contains text, the card sends all answers as data, never as keys. It checks
    the request, its lease, the session file and a fresh `hc get` for the same terminal instance,
    foreground agent and session, still blocked on a question. It runs the helper once with
    a private file (0600 in a 0700 folder). The app writer resolves links. The helper refuses
    a symbolic link at the folder or file itself. It checks both owners and modes and requires
    a regular file with one link. It removes the input before it waits for a receipt. If cleanup
    fails, the mod logs the folder path without the answer.
    On another machine, the local helper passes the data through `hc exec -i` to the
    helper on that machine. The complete JSON input must fit in 16,384 bytes. Nothing is cut.
    Pi confirms acceptance with a receipt. The card never retries the helper.
  - For Claude Code, the helper waits up to 2 seconds for a receipt. This proves only that the
    hook read the answer. **Accepted** requires that receipt and the exact tool result from the hook
    in the same session and call within 15 seconds of the helper reply. The sending card keeps
    labels and text separate for display. Another view or a reload can read a label after a comma
    as a selection. **Answered in terminal** shows the terminal answer when it wins the race.
    **Refused** shows why the send failed. **Unconfirmed** means the receipt or proof is missing,
    late or does not match. Check the terminal. The hook needs the prompt and call in the last
    4 MiB of the transcript. It supports 1–4 questions with 2–4 options each. The private records
    on the session host and the Claude Code transcript can contain the answer.
  - On legacy themes (`tokyo-pill`, `slate-glass`, `obsidian-hairline`), a live 1-question
    single-select card (1–9 options) keeps its 1-click send and earlier look, and answered cards
    stay expanded read-only. After a timeout or an unknown reply, legacy cards no longer allow a retry.
    They show **Answer in the terminal** instead.
  - For labels alone, a live multi-question or multi-select card (1–9 options per question) collects picks locally in
    the card (sending nothing while picking) and enables a primary **Submit** button once every
    question has a pick; clicking **Submit** runs a fresh state and transcript read, reads the live
    terminal screen (`hc read --json --lines 0 -- <terminal>`) to verify that this call's dialog is
    still at its untouched start (first question active, cursor on option 1, no question marked
    answered, no box checked, not on Review/Submit), and then sends the proven key sequence one key
    per guarded `hc keys` call (also verifying the screen at question switches and right before the
    final `Enter`). If the start screen check fails, nothing is sent, the card shows why and offers
    **Answer in the terminal**, and a later **Submit** can pass once the dialog is fresh again. If
    a sequence stops partway through, the card stops at once, sends no more keys (never `Esc`),
    shows the error, and offers only **Finish in the terminal** (no retry).
  - Use the terminal for unproven harnesses (`agy`) or more than 9 options.
    For free text, use the terminal on legacy themes or when the field is absent.
  - The Claude Code screen check is proven on 2.1.333 and 2.1.334. It accepts the dim `│ ` bar that
    Claude Code draws before each line of a question text wider than 80 cells (or with a line
    break), on the question step and on the Review heading, only when every line of that text has it.
    A question text can take up to 12 screen lines: the terminal behind the chat view can be about
    70 columns wide, where a text of about 300 characters takes 5 lines.
  - Claude Code 2.1.339 draws the dialog in a new form, the Ask form, and the screen check matches
    each of its steps: `Ask · <header>` for one question, or the tab bar `Ask  <h1>   <h2>   Submit`
    with ` ✔` after each answered header (in a narrow terminal on up to 4 lines); no rule below the
    options; the last row `Type something else`; `Next` below a multi-select question of several;
    the Review rows `<header>:  <answer>` above `❯ 1. Submit answers`. One multi-select question
    has no Review step: Tab puts the cursor on its `Submit` row, and that screen must show exactly
    the picked boxes. The footer starts with `↑/↓ to navigate` and names the step; a screen with
    such a footer is checked only in the Ask form, so a mix with the older form is refused. The
    full list is in "Screen checks" of `docs/chat-stream.md`. Proven through the bridge on 2.1.339:
    one single-select question, one multi-select question, and 3 questions with a multi-select
    question in the middle.
  - Claude Code 2.1.346 and 2.1.352 draw the same Ask form and write the key names of each footer in
    lower case (`↑/↓ to navigate · enter to select · esc to cancel`). In a terminal narrower than the
    footer, they cut the footer from the front: first `↑/↓ to navigate · `, then `←/→ to switch · `
    (at 64 columns, `←/→ to switch · enter to select · esc to cancel`). Each step accepts only its
    exact footer: the whole footer of 2.1.339, or the footer of 2.1.346/2.1.352 whole or cut in this
    way; never a mix of the two spellings. Only 2.1.346 and 2.1.352 have accepted cut footers: no
    narrow 2.1.339 screen is recorded. Real 2.1.346 screens of each step at 70, 64 and 46 columns
    match their checks, and real 2.1.352 screens of each step at 188, 70, 64 and 46 columns match the
    same checks with no layout difference from 2.1.346. Proven through the bridge on 2.1.346
    (2026-12-13): a call of 3 questions at 182 and at 64 columns. Proven through the bridge on
    2.1.352 (2026-12-17, isolated core, full-screen mode, 188 columns): one single-select question
    with long descriptions and a call of 3 mixed questions (single, multi, single) each got its
    answer; a viewport scrolled up one wheel notch (`Waiting for your answer (ctrl+end) ↓`, where
    pressing `1` only scrolls back down) recovered once with guarded `ctrl+end`, verified the
    restored dialog, and accepted option 1; moving the cursor to `4. Type something else` was
    refused with `"The cursor in the terminal is not on option 1. Move it back, then send again."`
    (`reason_code: "screen_cursor_moved"`), logged one safe line on stderr, and sent zero keys.
    Detailed transcript view (`ctrl+o`) refuses with `"The transcript view (ctrl+o) is open in the
    terminal."` (`screen_transcript_open`), and a typed draft in the custom-answer row refuses with
    `"A typed answer is open in the terminal."` (`screen_other_modified`). In plan mode
    (`--permission-mode plan`, recorded and proven through the bridge on 2.1.352, 2026-12-18), the
    screen check also accepts the single `  Planning: <path>` block (1 line at 188 columns, or
    wrapped across up to 4 contiguous 2-space-indented lines at 70 and 46 columns, ending in `.md`)
    plus one blank line immediately below the top rule and above `Ask · <header>` or the tab bar
    (with the same moved-cursor, draft, and scrolled-up `ctrl+end` checks), while Claude Code's plan
    approval dialog (`ExitPlanMode`, `"Would you like to proceed?"`) is never treated as a question
    and receives no keys. Before the cut footers
    were known, the card of several questions failed in a terminal narrower than about 67 columns
    with "the terminal does not show the question as expected".
  - Limit: the screen check fails closed whenever the dialog screen cannot be confirmed (a terminal
    so narrow that an option label wraps, a clipped or scrolled terminal, a preview box, another
    version of the program, or an incomplete read) and sends nothing; **Submit** also cannot see a
    keystroke typed in the terminal during the short non-atomic gap between the screen read and the
    first `hc keys` call,
    and a 1-question single-select click skips the screen read (a digit picks the numbered option
    even after arrowing between options, though typing into `Type something.` or notes in the
    terminal still captures digits).
  - Limit: the stop after a broken sequence is kept in memory. A reload of the mod forgets it.
  Permission, auth, and other blocked prompts without a pending question call render no answer
  buttons. For faster card loading, chat mode wakes its poll loop immediately on terminal status
  changes and local transcript folder updates (`watchFolder`), caches parsed transcripts across
  Terminal/Chat flips (rendering read-only on frame 1 until the fresh incremental poll verifies the
  file), and memoizes folded turn lists, picked thread projections, parsed diffs, and question card
  surfaces. In chat mode, a message that passes the send guard renders in the thread immediately as
  a right-aligned user bubble: when sent while the agent is working (`showQueuedMark: true`), it
  carries a `"queued"` mark (and a dashed rail plus `"Queued"` / `"starts after this turn"` caption
  on the picked view); when sent to an idle agent (`showQueuedMark: false`), it renders as a plain
  user bubble with no `"Queued"` mark or dashed rail while waiting for the transcript to record it.
  Each entry is replaced 1-to-1 once the transcript holds it (`queued-messages.js`); refused,
  failed, or unconfirmed sends remove it immediately, terminal exit or transcript switch clears the
  queue, and a confirmed queued message whose agent returns to a non-`working` state expires after
  30 seconds, at a fresh completed transcript poll without pickup. Clicking **Terminal** (or running
  `flat-tabs.toggle-chat` again) closes only the chat mod pane, focuses `termPane` back in place,
  and restores the tab's pre-flip pane count and zoom state while keeping unsent draft text and
  opened turn/thinking state in `chat-pane.mode-state`. If the bound terminal exits while chat mode
  is open, chat mode never closes the only pane of a tab and offers **Close chat** when sibling
  panes remain.

## Composer keys

In both chat mode and Desktop Chat composers:

- **Enter** sends the message through the guarded send path.
- **Shift+Enter** inserts a new line without sending.
- **Ctrl+Enter** (**Cmd+Enter** on macOS) also sends the message.
- Limit: a reload of `keys.json` drops these keys in an open chat view (Enter then adds a
  line; the Send button still sends). A chat view that opens after the reload has them again.
- **Enter** while an input method (IME) composition is active does not send.
- **Enter** when the composer is empty/whitespace and the image tray is empty, or when sending is disabled (for example a
  `blocked` or read-only agent) sends nothing and adds no new line.
- **Esc** in the composer does not stop the agent; only the **Stop** button (in the picked
  chat-mode composer) does.

## Image input

On Linux and macOS, a running Claude Code or Pi chat (Desktop Chat and chat mode) and a local Claude Code or
Pi draft accept images. Paste an image with Ctrl+V (Cmd+V on macOS) or add files with the picker button.
A paste of text stays a text paste: only a paste without text looks for an image. A remote
draft has no terminal yet and accepts no images. `agy` stays read-only and accepts no images.
Windows accepts no images.

A live `desktop-chat` record identifies the conversation, including before Pi creates its first file.
Running Pi image input requires the live record from `pi-session.js`. A verified saved pane record allows manual text-only sends, not images.
The chat checks the live identity before and after image input and before each remote copy.
If it cannot check the identity, it keeps the unsent copy for a retry in the original conversation.
If the conversation changes, it removes the old images from the tray. A folder guess allows neither text nor images.

What it needs on Linux:

- Pillow for `python3` (`python3-pil` or `python3-pillow`) or ImageMagick 7 (`magick`) to decode
  and verify images.
- `flock` (from `util-linux`) to read and write the sent record and the remote image path map.
- `wl-paste` (from `wl-clipboard`) on Wayland or `xclip` on X11 to paste from the clipboard.
- `zenity` or `kdialog` for the file picker (`kdialog` first on KDE, `zenity` first elsewhere).

What it needs on macOS: `python3` (the system Python 3.9 of the Command Line Tools, or a later
one; standard library only), and `osascript`, `sips` and `file` of macOS. Without the Command Line
Tools the chat runs no `python3` (it would ask to install them) and says
`Install the Command Line Tools (xcode-select --install) to add images.`

- One Python program (`image-files-macos.js`) does the steps of the Linux scripts under the same
  rules: each folder part is opened from the one before without following a link, and the later
  steps work in that open folder (exclusive create, hard link to the final name, rename in the
  folder, `flock` on the folder).
- Paste reads the clipboard through AppKit (`osascript`): PNG, JPEG, WebP or GIF data as it is,
  else a TIFF (a screenshot copy) converted to PNG by `sips`. The TIFF of a file copied in Finder
  (its icon) is not taken. The types and the data come from two reads of the clipboard; the data
  read refuses when the clipboard changed after the types read (its change count), and the paste
  then keeps nothing and says `Cannot read the image.`
- The picker is the system file dialog (`choose file`, several files). A cancel adds nothing and
  shows no line.

Limits:

- At most 3 images per message.
- At most 5 MB per image.
- Formats: PNG, JPEG, WebP, or GIF. Each image is checked by its first bytes, by `file` MIME type
  when present, and by a full decode (at most 64 MP; ImageMagick also limits width and height to
  16 KP). On macOS: a walk of the whole file structure (each frame at most 16,384 px a side and
  64 MP, all frames of an animation together at most 256 MP), the type that `sips` reads, and a
  full decode by `sips` of the first frame, in one time limit (25 seconds for a paste or a picked
  file); the later frames of an animation are checked by that walk, not decoded. `file` and
  `sips` read a copy of the bytes that the check read, in a private temporary folder of the
  system, never the kept file; the copy and the decoded copy are deleted after the check.
- A sent message appends an empty line and one `[image: <path>]` line per image, or sends only the
  image lines when the composer text is empty.

Kept data:

- Local copies stay under `<appHome>/data/chat-pane/images/` (folder mode `0700`, files `0600`) for
  7 days. Startup cleanup deletes only this mod's own files (`img-*`) older than 7 days. Removing
  an image from the tray or closing an unsent draft deletes its copy unless a sent or in-flight
  record names it.
- `sent-record.json` in that folder (at most 768 KiB) stores hashes of delivered messages per
  terminal and their image paths, with no message text. Entries stay for 7 days or 2,000 messages,
  whichever ends first. Only recorded messages render their `[image: <path>]` lines as image cards.
- `remote-paths.json` in that folder (at most 768 KiB) maps each remote path back to its live local
  copy so the thread can show the image card.
- For a running terminal on another Linux or macOS machine (shown by a POSIX folder; Windows and
  unknown systems are refused), `hc put --json` copies each image to the terminal's machine before
  sending, and the `[image: <path>]` lines name those remote paths. This mod does not delete remote
  copies that `hc put` placed.

## Header, view switch, Terminal button, and live status

- The header shows the agent name (`"Claude Code"` or `"Pi"`), the terminal name or address,
  the `Boxes` / `Classic` view switch, the live status pill, elapsed time, and a `"Terminal"`
  button for live targets. It skips path-like names and common file names such as `session.jsonl`.
- Clicking `Boxes` or `Classic` in any chat header switches every open chat pane immediately
  between the default `Boxes` view and the full-width `Classic` view. The choice is saved in
  shared state (`chat-pane.view` in `shared.json`), so it persists across app restarts; a missing
  or invalid stored value defaults to `Boxes`. No layout prop controls the view.
- Clicking `"Terminal"` (in the header or in the `blocked` notice) un-zooms and focuses the
  bound terminal's pane when it has one, or opens Herdr's `terminal.peek` overlay when the
  terminal is hidden. The chat pane stays bound to its terminal.
- While the agent reports `working`, a 1-second timer updates the elapsed duration in the header
  and in the live working status row, which also shows the last recorded step.

## Thread view (`Boxes` and `Classic`)

Every chat pane opens in the `Boxes` view by default (from a layout, from the `+` menu, from
chat startup, or from a file preview):

- **Grouped tool chips**: adjacent tool calls fold into one chip row (for example
  `"Ran 18 commands"` or `"Read 4 files"`). Clicking a chip opens one row per call with its
  duration and status (`failed`, spinner, or check mark); clicking a call row shows its full
  tool output block.
- **Folded inter-agent notes**: every prompt from another agent (an `<hc from=...>` note, also
  inside `<pasted_content>`) folds into a chip (`"↳ name: first line"`), even when short.
  Clicking the chip opens the full note as Markdown with no lost text.
- **Copy menu**: right-clicking a reply, an owner message, or an opened agent note opens a popup
  with `"Copy message"`; right-clicking a fenced code box offers `"Copy code"` and
  `"Copy message"`.
- **Time lines**: a centered time separator appears after a gap of 15 minutes or on a new day.
- **Framed tables and code boxes**: Markdown tables render inside a bordered frame with a filled
  header row and column widths sized from the content; fenced code blocks render in bordered
  monospace boxes.
- **Reading column**: thread entries stay centered in a reading column of at most 760 px.

Switching to `Classic` in the header restores the earlier full-width view with one block per tool
call, native Markdown tables and code blocks, and centered sender lines for `<hc from=...>` notes.

Parts of the `Boxes` view (`boxes.js`, `boxes-view.js`) and `<pasted_content>`/`<hc>` note
parsing (`mods-local/_lib/transcript.js`) are adapted from `minchenlee/flockbook`
(https://github.com/minchenlee/flockbook, MIT License). Each file containing adapted code retains
its MIT copyright and permission notice.

## Session discovery and what the pane cannot prove

- **Claude Code**: a menu chat reads the thread of its launch ID (`--session-id`), and a Claude
  Code terminal that reports the `desktop-chat` record of `claude-session.py` (below) always uses
  that record (`guessed: false`, no fallback). The reader looks for
  `<config root>/projects/*/<id>.jsonl` with the roots `CLAUDE_CONFIG_DIR` (when set in the
  reader's environment) and `~/.claude`, and for the path that the session reported when it
  has that shape (any config folder, such as one of another account). A candidate counts only
  when its first record that names a session names this ID; the open file of each read is
  checked again.
  When a manually started Claude Code terminal has no `desktop-chat` record, the reader runs a
  process-bound read-only fallback on Linux (works locally and over `python3 -I -c` on another
  Linux machine): it walks `/proc` from the terminal's foreground process up to the terminal's
  shell process to find the outermost Claude Code process (`claude`, `claude1`, `claude2`, `claude3`), reads
  only `CLAUDE_CONFIG_DIR` from `/proc/<pid>/environ` (used only when that folder belongs to the user
  of the reader or of the process), and checks `<config root>/sessions/<pid>.json`
  across that directory and `claude_config_roots()` (verifying `pid` and exact `procStart` against
  `/proc/<pid>/stat` field 22, or `startedAt` within 60 s when `procStart` is absent). If no
  session file exists, it falls back to open non-deleted `.../claude-<uid>/<slug>/<id>/tasks`
  descriptors in `/proc/<pid>/fd`. Exactly one matching transcript file (verified by its header)
  loads with `guessed: true`: the pane shows the thread read-only with a one-line notice and a
  **Terminal** button, and refuses composer sends, queued messages, and question keys. As soon as
  the `desktop-chat` record appears later (after `/compact` or a restart with the hook installed),
  the pane upgrades automatically to the verified writable state. None or more than one candidate
  fails closed (`no_claude_session` or `ambiguous_claude_session`), and non-Linux systems without
  `/proc` (such as macOS) fail closed with `claude_fallback_unsupported_system`: any old thread is
  cleared and the `"No session file yet"` card states why and points to
  `scripts/mods-local claude-hook` plus `/compact` or restarting the session.
- **Claude Code session record** (`claude-session.py`): a `SessionStart`, `SessionEnd` and
  `PreToolUse` (`AskUserQuestion`) hook that writes the same child OSC 7501 record as
  `pi-session.js` (id `desktop-chat`, app `claude-code`, the session ID as title, the transcript
  path as message) to Claude Code's terminal, and clears it at the end. On `PreToolUse`
  (`AskUserQuestion`) it does nothing, prints nothing, and exits 0 (it does not change the
  permission flow); Claude Code writes a waiting question into its session file only with a
  matching `PreToolUse` hook (Claude Code 2.1.337). Claude Code runs hooks without a terminal, so
  the hook writes to the terminal of its Claude Code process (found with `ps`); it does nothing
  outside a herdr-core terminal (`HC_TERMINAL_ID`) or when Claude Code has no terminal, prints
  nothing, and exits 0. Two places can give Claude Code the hook:
  - **A Desktop Chat from the menu passes it at its start**, with no install step and in every
    Claude Code account or config folder: `--settings <JSON text>` before `--`, whose
    `SessionStart`, `SessionEnd` and `PreToolUse` (`AskUserQuestion`) hook is `python3 -I '<path>'`
    for `claude-session.py` and whose `PermissionRequest` hook is `python3 -I '<path>'` for
    `permission-request.py` in the installed `chat-pane` of the space's machine as one
    shell word (a `'` in it as `'\''`). No file is written for it. Claude Code adds these hooks to
    those of its settings files. When `claude-session.py` is not there, the chat starts nothing and
    says so; when `permission-request.py` is not there, Claude Code falls back to its normal
    permission prompt.
  - **A Claude Code started by hand in a terminal** needs the hook in the Claude Code settings.
    `scripts/mods-local claude-hook --config <folder>` shows that change first and adds it there
    with `--apply`; with this text (the menu's form) a menu chat runs it once:
    ```json
    "hooks": {
      "SessionStart": [{ "hooks": [{ "type": "command", "command": "python3 -I '<app home>/mods/chat-pane/claude-session.py'" }] }],
      "SessionEnd": [{ "hooks": [{ "type": "command", "command": "python3 -I '<app home>/mods/chat-pane/claude-session.py'" }] }],
      "PreToolUse": [{ "matcher": "AskUserQuestion", "hooks": [{ "type": "command", "command": "python3 -I '<app home>/mods/chat-pane/claude-session.py'" }] }],
      "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "python3 -I '<app home>/mods/chat-pane/permission-request.py'", "timeout": 630 }] }]
    }
    ```
  When the menu's Claude Code command has its own `--settings` (a JSON text or a file), the chat
  adds none: Claude Code keeps only the last `--settings` of its command line and drops the
  others without a word, and the chat never drops the owner's option. The hook must then be in
  those settings or in the Claude Code settings; else the chat shows the no-record card
  (`"Send is off: no record of this session now"`). A command with `--bare` skips every
  settings hook.

  When both places hold the hook with the same command text, Claude Code runs it once; with
  another text, it runs twice, and both runs write the same record. Claude Code does not wait
  for `SessionStart` hooks before it takes input, so a slow run of a start could end after a
  `/clear` and write the old session over the new one. So the runs of one terminal take turns
  (a lock), and a run writes nothing over the record of an event that started after it: the
  order file `herdr-chat-pane-<uid>/<terminal device>` in `XDG_RUNTIME_DIR` (else in the temp
  folder) keeps the start time of the last event that wrote. That time never goes back: a
  second run of the same event keeps the later time. It holds a few bytes per terminal
  device and goes when that folder is cleared (logout or reboot); nothing else removes it. The
  `ps` calls and the wait for the turn of one run share one deadline of 2 s; the reads of
  standard input and of the order file are not bounded by it. (Claude Code 2.1.332 ended a
  `SessionEnd` hook after about 1.5 s in the live run.) A run that cannot take its turn
  before that deadline, or cannot use, read or write the order file (no private folder of this
  user, a read-only file, for example), writes the clear record: the chat then sends nothing
  until a later run reports again. Such a clear can remove the valid record of a newer event:
  that is the safe side. The order is the order in which the runs start, because Claude Code
  gives the hook no order of its events: a second run of an event that Claude Code starts late
  can still report an older session. The chat checks its send condition against the record as
  the terminal reports it at the send.

  A Claude Code chat sends only while the terminal reports this record with the chat's session
  ID, and each follow-up names it (`--if-record desktop-chat=<id>`). In the live run of Claude
  Code 2.1.332, `/clear`, and `/resume` of another session, started another session in the same
  terminal: the record named the new session, and a menu chat showed `"This Claude Code terminal
  runs another session now. Use Terminal."` and sent nothing. `/resume` of the chat's own
  session named it again, and `/compact` kept the session ID. That is what this version did,
  not a promise of Claude Code. With no record of its session now (no hook, an own `--settings`
  without it, `--bare`, a session that ended, or a clear of the hook) a menu chat's thread stays
  readable, and the composer is a card that says what is missing now and names these causes.
  A Claude Code that the chat did not start falls back on Linux to a read-only, process-bound
  transcript view when no `desktop-chat` record is present; without a unique process match (or on
  macOS, which has no `/proc`), its card names the hook (`scripts/mods-local claude-hook`) and
  `/compact` or restarting the session. The first message of a new chat needs no
  record: it is the launch task.
- **Claude Code permission hook and answer helper** (`permission-request.py`, `request-answer.py`):
  `permission-request.py` is a `PermissionRequest` hook (Claude hook `"timeout": 630`). Inside a
  herdr-core terminal (`HC_TERMINAL_ID` set, not a subagent event), it handles `AskUserQuestion`
  separately. It joins the hook's `prompt_id` and exact tool input to the only outstanding
  question in the last 4 MiB of the main session. The question must belong to the current
  prompt. A result for that call counts even before the call. Conflicting identifiers,
  incomplete records and ambiguous calls get no hook answer. The private record has `kind: "question"`, `agent: "claude"`,
  `tool_call_id`, `prompt_id` and the questions. Its ID covers the terminal, session,
  prompt and call. It requires exclusive creation by hard link. The hook watches for a
  blocked Claude Code question for up to 600 seconds. A signal, timeout, invalid answer
  or lost question leaves the terminal in control. Each state poll checks for a
  transcript change. A complete result for that call in the same session closes the
  request even if another question is blocked. A partial write, a foreign result or a
  side-chain result does not end the wait.
  The hook accepts same-owner hard links to the transcript, record and answer.
  A link alone does not change the contents. Publication itself briefly uses two links.
  Keep these files and their aliases under your control.
  For ordinary permissions it writes one pending JSON
  record (`req_<32 hex>.json`, mode 0600, created exclusively via temp file and link/rename) to
  `~/.local/state/herdr-app/chat-requests/` (from `HOME`, mode 0700, refused if the spool or a
  parent is a symlink; test override `HERDR_CHAT_REQUESTS_DIR`), with `v`, `type`
  (`"request.open"`), random `id`, verified `session`, `terminal`, `kind` (`"permission"`), `status`
  (`"pending"`), `method` (`"terminal"`), `tool` (capped at 128 chars), `arg` (one allowlisted tool
  input string, keeping newlines with `\r\n`/`\r` turned into `\n`, NUL rejected, other control
  characters turned into a space, ends stripped, capped at 2,000 chars with `…`), `arg_truncated`
  (`true` when `arg` was cut; answers are refused when `true`), `created_at`, and `expires_at`
  (`created_at` plus the 600 s deadline). It then waits up to 600 s for `<id>.answer.json` while
  watching its terminal state via `hc get --json <id>` about every 250 ms; if the initial state
  cannot be read it does not wait. When the terminal leaves `blocked` with kind `permission`, ends,
  receives `SIGTERM`/`SIGHUP`, or hits the deadline, it exits 0 with no stdout. On every exit path
  it atomically marks `<id>.json` closed (`status: "closed"`). On a valid `accept` or `decline`
  answer, it writes `<id>.receipt.json` (mode 0600) just before printing the Claude `allow` or fixed
  `deny` decision (`"Denied from the phone."`) and exiting 0 (never exits 2). Pruning drops
  records, answers, receipts, and `.tmp.*` files older than 1 hour and caps at 200 records
  (removing answer/receipt files only after their record, preserving replay protection).
  `request-answer.py` (runnable directly or via `python3 -I -c <source>`) reads one JSON object on
  stdin (<= 4,096 bytes: `v`, `id`, `session`, `terminal`, `decision`), validates every field
  against `<id>.json` in its own `HOME` spool, atomically claims `<id>.answer.json` with an
  exclusive create (mode 0600; a second answer returns `replayed`), waits up to 2 s for
  `<id>.receipt.json` (it opens the record and the receipt with no block, so a FIFO there is
  `invalid` or no receipt; very deep JSON on stdin or in the record is `invalid`, and a receipt that
  does not decode, very deep JSON too, counts as no receipt: `confirmed: false` after the wait), prints one JSON
  line (`{"ok":true,"result":"accepted","confirmed":true|false}` or
  `{"ok":false,"result":"stale"|"replayed"|"unknown"|"invalid"}`), and logs no answer.
  The desktop card uses `--file <path>` for private Pi and Claude Code question inputs instead of stdin.
  The Claude Code question input adds `agent: "claude"` and `tool_call_id` to the Pi answer
  below. At least one answer must have text. The same 16,384-byte limit applies. The helper
  checks the entire structured receipt. The hook returns the original questions and joins
  each answer's labels and optional text with comma and space. The bridge requires both
  that receipt and the exact tool result with source `hook` before it reports acceptance.
  See `docs/chat-stream.md` for the display rule and fixtures.
  An input with `answers` alone is the question form of a Pi record (<= 16,384 bytes; exact keys `v`, `id`,
  `session`, `terminal`, `decision` `accept`, `answers`): the record must be `kind: "question"`,
  `agent: "pi"`, pending and unexpired, with questions within the bounds of the publisher. Each answer
  is `{"question_index","selected","custom_text"}`: each question one time, labels of that question
  with no repeat, one choice with one label or a text, several choices with at least one. A typed
  text has at most 2,000 characters and is not blank; new line and tab pass, each other control
  character, DEL, C1 and a lone surrogate give `invalid`. Nothing is cut. The answer file holds the
  input (`docs/fixtures/chat-requests/question-answer-pi.json`). A receipt that exists before the claim
  gives `replayed`. A receipt counts only with the exact keys of the publisher's receipt and `code`
  `null` exactly when `applied` is `true`. A receipt with `applied: true` gives
  `{"ok":true,"result":"accepted","confirmed":true}`, one with `applied: false` gives
  `{"ok":false,"result":"not_applied","code":"<code>"}`; no valid receipt in 2 s gives
  `confirmed: false`.
  In `list` and `stream`, a pending spool record with `expires_at` and `arg_truncated: false` on a
  sendable Claude Code terminal gets `method: "hook"` and `respond: {"decisions":["accept","decline"],"free_text":false}`
  (records without `expires_at` stay `method: "terminal"`). The stream command `request.respond`
  (16,384-byte frame limit; keeps the remote `coordinator` rule and refuses non-null `message`)
  answers `method: "hook"` permissions by re-checking `hc get` (`blocked`/`permission`) and running
  `request-answer.py` once on stdin (local `python3 -I <helper>`, remote `hc exec -i --json --on <machine> -- python3 -I -c <source>`)
  without retrying or logging decisions, delegates `method: "keys"` questions to `question.answer`,
  and refuses `auth` and `method: "terminal"` requests. For a Pi question `hook` request it takes
  `decision` `accept` and `answers` only: it checks them against the `questions` of the line by the
  rules of the helper above (labels of the question with no repeat, a typed text of at most 2,000
  characters with no control character but new line and tab), then checks again directly before the
  helper (the session file, `hc get` with `blocked`/`question`, the open line, the lease of its record
  and the open question of its call), runs the helper once with `answers` on stdin, and never sends a
  key. `accepted` with `confirmed: true` gives `accepted`; `not_applied`, `stale`, `replayed`, `unknown`
  and `invalid` give `refused`; `confirmed: false` and no or a bad reply give `unconfirmed`.
- **Pi question publisher** (`pi-requests.js`, loaded by `pi-session.js`): in a herdr-core
  terminal (`HC_TERMINAL_ID`) of a Pi in `tui` mode on Linux or macOS, each `rpiv:ask-user:prompt`
  event of the question tool writes one record `req_<32 hex>.json` (mode 0600, exclusive) to the
  spool of the permission hook (same path, checks and prune; the checks again before each write,
  rename and prune, also of the heartbeat, the close and the exit handler), with `kind: "question"`, `agent: "pi"`,
  `tool_call_id`, `questions` (`question`, `header`, `multi_select`, `options` with `label` and
  `description`; no preview) and `expires_at` 20 s ahead, renewed each 5 s while the lease holds.
  A renewal at or after `expires_at` (for example a Pi that was stopped and continued) marks the
  record `closed` with its old `expires_at`: an expired record never becomes pending again. One
  clock time serves the check and the new `expires_at`.
  `rpiv:ask-user:blocked` with `active: false`, `session_shutdown` and the exit of Pi mark it
  `closed`; a killed Pi leaves it to expire. A failed check or write, and a failed prune after the
  first write, end the writes of that record: the file stays and expires. A write whose second check fails leaves its temporary
  file; the prune of a later record removes it after one hour. No record when a bound breaks
  (1–4 questions, 1–4 options; 2,000, 128, 256, 1,000 characters; 16,384 bytes, also when closed; a
  duplicate question or label; a control character other than new line and tab, or a lone surrogate,
  also in a blank header or description) or when the file system has no hard link: the question
  stays terminal-only. A new prompt with the call ID of an open record closes that record first (with
  `not_found` for an unread answer file), also when the new questions get no record. It sends no key.
  Each 250 ms it makes the spool checks, then looks for `<id>.receipt.json`, then `<id>.answer.json`
  of each open record (the checks again before each read and write; a failed check ends the work of
  that record and writes nothing; a receipt that exists before the read, with or without an answer
  file, ends it too, with no event and no more renewal). It checks the lease before the read of an
  answer file and again after the read and the check, directly before the event. An answer file
  that it finds or reads at or after `expires_at` gets no event: the record closes, and the file
  gets `applied: false`, `not_found` (the host helper then reports `not_applied`). The last check
  and the event are not atomic: a stop of Pi between them can still deliver a late answer. It reads the file
  only when it is no symlink, a regular file of the own user with no group or other bits, of 1 to
  16,384 bytes; checks it as the helper does, with
  `id`, `session` and `terminal` of the record; maps each label to its option index in its own list;
  and emits `rpiv:ask-user:answer` with the `tool_call_id`. The verdict (`rpiv:ask-user:answer-result`,
  inside the emit; with no verdict the record closes with no receipt) goes into `<id>.receipt.json`,
  one time (exclusive, mode 0600):
  `{"v":1,"id","session","terminal","decision":"accept","applied","code"}`, `code` `null` or the code
  of the package (`not_found`, `invalid_payload`, `invalid_answer`, `unsupported_host`). A file that
  fails its checks gets `applied: false` with `invalid_payload` (shape, target or text) or
  `invalid_answer` (a label or count that the question does not allow), and no event. After
  `applied: false` the record closes; the question stays in the terminal. An answer file that no
  poll read when the record closes gets `applied: false`, `not_found`. It logs no answer, text or
  question.
- **Menu-launched Pi**: the menu selects a fresh `--session-id` and loads `pi-session.js` with `--extension`. This extension reports the current session ID and path in a child OSC 7501 record. It updates on session start and clears on shutdown, including session switches. The reader requires that ID on the bound terminal and in the open file's header. It never searches for another file. The first message is the launch task, so Pi writes the file at once.
- **Manually attached Pi with the extension**: when the terminal reports the `desktop-chat`
  record of `pi-session.js`, the chat takes the session ID and path from it, and the reader
  verifies them as for a menu Pi (the path under the Pi session roots, the ID in the header;
  no folder search). A record that it cannot check (another app, no absolute path) shows
  `"This Pi terminal reports a session that the chat cannot verify. Use Terminal."`, and a
  path outside the Pi session roots (or with `..`, a trailing `.`, a non-directory ancestor, or
  a dangling symlink ancestor) fails the read and sends nothing. Because a hand-started Pi writes
  its session file only after its first message, when the reader reports that the recorded path is
  under valid Pi session roots and does not exist yet (`pi_missing_path` with `"no_pi_session"`,
  not guessed, no read error), the empty view says that the first message starts the Pi session
  and Send turns on for one first message (including images, with the usual hash check and sent
  record). Pinned menu-launched Pi bindings never use this exception. Before dispatching `hc send`,
  the first send brackets a verify-only reader check with fresh `hc get` reads (requiring the same
  terminal instance, session ID, record path, and a sendable state; if Pi wrote the file meanwhile,
  its header must match the record's session ID and any `file_id` the view already bound), and for
  local images runs the final image hash check and synchronous live check directly before invoking
  `hc send`. After `hc send` is dispatched (including any core draft or quiet wait), herdr-core
  checks state, app, and `--if-record` (`title` / session ID) atomically as typing starts; the
  record path, session file header, foreground PID, and image bytes on disk are checked
  pre-dispatch by the app rather than atomically by the core. While the file is still missing, the first-send lock distinguishes
  sending in progress, confirmed delivery waiting for the session file, and an unconfirmed
  outcome (check Terminal before sending again). No second send goes out while the file is still
  missing until the session file appears and verifies, the terminal instance is proven to have
  ended, or the attempt is known to have refused before typing (including pre-send check
  failures, exit 10 `status_mismatch`, and exit 12 `draft_held`, which release the lock for a
  safe retry). The lock belongs to the pane that sends: when that pane closes before `hc send`
  started, the lock is freed (nothing went out) and a new pane may send; when it closes after
  `hc send` started with no receipt, the lock becomes unconfirmed. Each follow-up names the session (`--if-record`); a new record clears the shown
  thread.
- **Manually attached Pi**: without the extension, the shown thread
  is a best match, not proof. The reader checks a saved Herdr-skill pane record only
  when it matches the pane, a Pi harness, the terminal's name (when set), the
  terminal's CWD, a resolved path under the Pi session roots, a header timestamp not
  earlier than the record, and no newer session in the same folder. The record must
  also not be older than the start of this terminal (`created_ms`, 2 s slack): an
  older record is of an earlier terminal that had the same address, and a terminal
  without `created_ms` gets no saved record. Otherwise it
  accepts a session file only when exactly one file under the Pi session roots has the
  terminal's CWD in its header and both its header timestamp and mtime are not earlier
  than the terminal start (`created_ms`, with 2 s slack; without `created_ms` there is no
  match). With no match yet it reports `"no_pi_session"`
  (`"Starting Pi…"` during fresh launch, else `"No Pi session file found for this terminal."`);
  with more than one match it fails closed immediately with `"ambiguous_pi_session"`
  (`"Chat cannot tell which Pi session belongs to this terminal."`). A thread found by this
  folder and time fallback is a guess (`"guessed": true` in the reader's answer): the chat
  shows it but sends nothing to it. A valid saved record allows text-only sends.
  [Image input](#image-input) requires a matching live record.
- **Sending**: Send is enabled only when the bound terminal is live for the current
  instance, the last poll of this instance found a session path that it did not guess (or,
  for one first message only, a hand-started Pi — never a pinned menu binding — with a
  `desktop-chat` record whose path under valid Pi session roots does not exist yet), the
  agent itself reports `idle`, `working` or `done` and names its app, no startup card shows,
  and the last read had no error. With no report (a shell, an agent before its first report
  or after it cleared it to exit), `blocked`, or any other state, Send is off. Immediately
  before each send, the pane checks the live agent, discovers the session again and compares
  the path and file identity (or, for that first Pi message, brackets the verify-only read with
  fresh `hc get` checks before dispatch to confirm the same Pi record, path, and either the
  missing path under valid Pi session roots or a newly written file matching the session ID and
  any bound file identity, followed for local images by the final hash check and synchronous live
  check right before `hc send`). Then it runs `hc send --if <state> --if-app <app>`, plus
  `--if-record desktop-chat=<session ID>` (Claude Code: always, Send is off without the record;
  Pi: when it reports the record): after any draft or quiet wait, the core checks state, app, and
  record title (`--if-record`) atomically as typing starts (not the record path or image bytes on
  disk, which the app checks before dispatch), and a shell in front refuses too. There
  is no send without these conditions. Nothing is typed, and the pane says so, when a
  condition failed (exit 10), when a draft is held in the terminal input (exit 12 /
  `draft_held`), when `hc` has no send conditions (exit 2: the conditions exist only in a current tenant-herdr-core; on another core, send in the terminal), when
  the core is too old (`needs_update`: restart or update it), and for the other refusals that
  come before typing (`blocked`, `not_found`, ...). `unavailable` and `cancelled` are refusals only for a terminal on this machine. For a terminal on another
  machine they also come after the call went out (the line dropped, or its reply did not come
  in time): the pane shows the unconfirmed warning, keeps the message, and shows the core's
  message and hint as the detail. A send succeeds only on exit 0 with the core's send receipt
  on stdout (`turn`, `status` and `started`) and `started` not false. A receipt with
  `started: false` (the core typed it, but the agent did not start working within a few
  seconds) is unconfirmed, with that reason as the detail. Timeouts, exceptions, another JSON
  object, or any other result are unconfirmed: the pane keeps the draft and shows the
  unconfirmed warning with the first line of the error text. Claude Code reports `done`
  after a turn and `idle` after `/clear` or an interrupt; Pi reports `done` after a turn.
- **What the pane cannot prove**:
  - The core checks the conditions one time, as typing starts: an agent that changes in the
    short time after the check still gets the text and Enter (`hc send --help`, "Limits").
    It checks what the program reports (state, app, record), not the agent process.
  - The Claude Code transcript path that the session record reports is checked by its file
    name (`<id>.jsonl` in a `projects` folder) and by the session ID in its header, not by
    the folder it is in: a process of the same user can point the chat at a copy of the
    session in another folder. The chat trusts the processes of its own user.
  - `terminals()` does not guarantee a unique terminal UUID across core restarts; the
    pane tracks `address`, `id` (if present), `created_ms`, and `pid`, and clears the
    thread if that identity or the session file path/inode changes.
  - When an agent reports `blocked`, a notice directs the owner to the terminal, and
    herdr-core rejects unforced sends to reported blocked terminals; the pane cannot
    detect an unreported prompt.

## Limits

- Send a draft from the window that made it. The claim and the tab record of a draft live in
  that window's shared state: another viewer has no record of the draft's tab, so its Send
  starts nothing. A window that lost the record (the menu closed before the reply of its
  `tab.new`) cannot start the draft either: open a new Desktop Chat. The record is the only
  link from a draft to its pane: the pane list shows no props of a mod pane, and a mod pane
  gets no prop with its own pane ID. A second pane with a copy of the draft's props (a copied
  machine layout document) is not seen: its Send can start the agent in the original draft's
  space and close the original's tab.
- The draft's props name the program that the first Send starts (`pendingLaunch.agent.run`).
  The chat does not check it against the programs of the machine, so a layout file from
  another person can name another program than the agent that the tab title says, and the
  first Send gives that program the message.
- Known limit (draft option detection): the draft reads `--model`, `--thinking`, and `--effort` in
  `run` by their long names; a short alias of a wrapper, or one of these words used as the value
  of another option, is not understood.
- Known limit (images in a remote draft): a draft of a space on another machine has no terminal
  before its first Send, so `hc put` has no target. It shows no image tray and no picker button,
  and a paste of an image shows a refusal line without copying a file; send the first message, then
  add images in the running chat. Agy drafts stay without image input.
- A draft starts no second agent after an app restart only when its claim reached
  `shared.json`. The app saves shared state after it changes it in memory, and it does not tell
  the mod when a save failed (a read-only file, for example): then the restarted draft finds
  no claim, and its Send can start another agent.
- The first message goes as the launch task, and the app trims Unicode whitespace from both ends of
  the whole task (`src/window.rs`, `str::trim`): leading whitespace and trailing whitespace at the
  end of the whole task do not reach the agent (with images, whitespace at the end of the composer
  text stays before the appended `[image: ...]` lines), unlike a follow-up, which goes as written. When the agent program does not start (it was removed
  after the menu checked it, for example), the draft still closes when its close checks pass,
  and the terminal shows the error: the message is gone from the claim, because after a launch
  that worked the claim keeps no message text. The claim of a start whose outcome is unknown keeps the whole message
  (`chat-pane.draft-claims` in `shared.json`, which every mod can read). Nothing removes it,
  and the draft has no discard action. Claims stay there, and claims of launches from before
  this change keep their message.
- The manually attached Pi thread is a best match, not a process-bound link: Pi names no session for a
  terminal, so the pane shows the only Pi session of that folder started after the
  terminal (or a validated saved record of this terminal) and notes this below the header.
  Without that saved record the chat sends nothing to it: use the terminal.
- A Claude Code chat needs the record of the `claude-session.py` hook to send: without it the
  chat shows the thread read-only (via the Linux process-bound fallback when a unique session
  matches, or the `"No session file yet"` card on macOS or when ambiguous). A menu chat passes the
  hook at its start, except when the menu's
  Claude Code command has its own `--settings`; a Claude Code started by hand needs the hook in
  its settings. A Claude Code that a program of the agent starts in the same terminal
  (a nested one) can replace or clear the agent's `desktop-chat` record: the chat then
  refuses to send until the agent starts a new session. A hook run that cannot use its order
  file clears the record too.
- A file preview expects an append-only file (or inode replacement); in-place truncation
  and regrowth of the same inode past the saved offset is not detected.
- The follow-up conditions need a herdr-core with send conditions (`hc` and the core of the
  agent's machine): with an older one the chat sends nothing.
- Supported agents: Claude Code and Pi; other agents show
  `"This agent has no chat view yet. Use its terminal."` when detected.
- Assistant reply text renders with Herdr's native `TextView.markdown` (selectable and
  copyable, styled from `theme()` and `chatLook()`; a fenced code block keeps the native
  vertical padding, so its language label in the top right corner covers no glyph of the
  first line). Pre-tool text of a good reply stays
  in order; text of a reply attempt that stops with `error` or `aborted` is hidden, and a
  later good attempt with the same message ID shows. Links open
  only for `http` and `https` URLs with a host. The pane passes `mailto` links too
  (`render.js`), but the app's opener (`cx.open_url`) refuses them, so a click on a mail link
  does nothing.
- A failure with no message ID hides only the text of the record with no ID and no stop reason
  right before it in the same turn: the transcript shows no other link between a failure and
  earlier text, so that text stays.
- Thinking blocks are shown in chat mode only (folded by default, clickable to expand, in the
  harness's thinking text color); Desktop Chat (`Boxes` and `Classic`) does not show thinking blocks
  and keeps its theme-only look. In `Boxes` view, adjacent tool calls group into chips that
  expand to per-call lines and full tool blocks; in `Classic` view, each tool call renders as a
  status-tinted block with its result body below the header. In both views, long tool results
  fold to the first 6 lines (or clip long lines) and toggle on click. Stored output per tool
  result is capped at 1,500 lines or 120,000 characters, and expanded labels report how many lines
  are shown and how many were omitted.
- A prompt that is one `<hc from=...>` note (also inside one `<pasted_content>`) folds into
  an openable chip in `Boxes` view while preserving body indentation; mixed prompts, multiple
  notes, or unmatched `<hc>` tags show in full as written. In `Classic` view, direct `<hc from=...>`
  messages render as a small centered sender line. Synthetic notices (background tasks, compaction,
  interrupts, skipped long entries) render as centered notice lines; other plain user text renders
  as owner text.
- Records larger than one read chunk are skipped with an `"one long entry skipped"`
  notice once the entry has a terminating newline, rather than split into fragments.
- Remote read output budgets and helper source packaging/versioning are not bounded or
  version-checked in this round.
- `ScrollHandle` does not expose the current scroll offset or viewport end directly. Legacy chat
  mode and Desktop Chat use a wheel-direction heuristic; the picked chat view computes follow
  state from measured content and viewport `bounds` on wheel and pointer events (never guessing
  from pointer position on the scrollbar track), and falls back to wheel direction on wheel
  events only when bounds have not been measured yet. On pointer release, if content or viewport
  bounds are not yet measured, or if a scrollbar drag is released outside the window without
  moving the pointer back into the thread, the prior follow state is kept until the next pointer
  or wheel measurement inside the thread.
- Known limit (picked chat scrollbar release): releasing the scrollbar thumb inside the window
  can read content `bounds` from the previous frame, so the follow state can be wrong until the
  next pointer or wheel event.
- Known limit (picked chat auto-preserved turn fold): a turn that stays open because the reader was
  in it has no fold control until the reader returns to the bottom or uses the fold of the older
  turns.
- Known limit (picked chat auto-preserved turn growth): these turns stay open, and their count
  grows, until the reader returns to the bottom.
- Desktop Chat starts with the latest 80 blocks and grows by 80 blocks with `"Show earlier"`, and
  legacy chat mode starts with the latest 60 turns and grows with `"Show earlier"`, rather than
  using a virtual list or bounded parser memory store. The picked chat view uses a bounded sliding
  window (starting at 120 rows, up to 160 mounted rows) over the in-memory parsed transcript.
- **Chat mode in a tab with 2 or more panes**: chat mode enters with `pane.split` and `pane.zoom`,
  so while chat mode is open it hides the other panes of that tab too. Flipping back via
  **Terminal** or `flat-tabs.toggle-chat` (`ctrl-shift-m` on Linux, `cmd-shift-m` on macOS) closes the chat pane and restores the
  tab's pane count and zoom state from before the flip.
- Hidden tabs do not pause polling while the mod instance remains mounted.
- Not included: chat list sidebar, outputs panel, model/thinking/effort pickers in a running chat,
  provider/tool pickers, message editing, or a Stop button in Desktop Chat (`Boxes`/`Classic`) or
  legacy themes. (New Desktop Chat drafts include model and thinking/effort pickers before the
  first Send.)

## What the native view does not show

The native view draws the Markdown of a reply, not its source. These parts do not show:

- An HTML comment (`<!-- note -->`), and the body of a `<script>` or `<style>` block outside a
  fence.
- The extra cells of a table row with more cells than the header in `Classic` view: the native
  view cuts them, as GitHub does. (`Boxes` view draws framed tables wide enough for the widest
  row.)
- An image itself: the view loads no local or relative image, and the app installs no HTTP
  client. The chat gives the view each image as a link with the same label and target
  (`![label](src)` becomes `[label](src)`, a reference image the same way), outside fenced code,
  code spans and indented code; the link opens by the link rule above. A reply where a fence or
  a code span can hide (a fence after a quote or list marker, a line with `<`, a backtick with
  no partner on its line) keeps its images as written, and they show nothing.

A very long reply has no length cap: the view draws all of its text.
