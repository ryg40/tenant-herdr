# chat-pane

A native GPUI chat front end for one live agent terminal (Claude Code or Pi).
The terminal stays the real session: this pane binds to one terminal, reads its
discovered transcript file incrementally, and sends the owner's text to that
terminal with `hc send`. It replaces no terminal; when an agent reports a
`blocked` state (the folder trust question of Claude Code too), it directs the
owner to the terminal instead of answering prompts or approvals. A draft chat
from the `+` menu (`plus-menu`) starts its agent on the first Send.

## Install

Linux is Tier 1. macOS is supported next. Windows is not supported.

Install with `scripts/mods-local install` from this checkout: it copies each mod of
`mods-local/` (`browser` only with `--with-browser`), the shared modules of `mods-local/_lib/`,
the local themes and the missing layout templates into the app home (`~/.config/herdr-app` by
default), and saves what it replaces for `scripts/mods-local rollback`. Close the app first,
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
  with agy 1.5.20. The chat pane does not read agy terminals yet.
- `chat-read.js`: the host bridge (`readTranscript`) that runs `chat_read.py` locally or as
  program text on another machine, including `--pid` and `--shell-pid` for agy.
- `chat-target.js`: terminal address splitting, live agent classification, `desktop-chat` record
  reading, and terminal session metadata shared with `timeline-panel`.
- `markdown.js`: theme hex color normalization, link filtering (`openExternalUrl`), and converting
  Markdown images to links (`imagesAsLinks`) for `TextView.markdown`.
- `transcript.js`: the parser of Claude Code and Pi transcripts and of agy logs, including the
  shared context-token formula (`contextTokensOf`, `contextPercent`) and per-turn changed files,
  commands, and output tokens.
- `send.js`: `hc send` with the conditions `--if`, `--if-app` and `--if-record`, and the
  refusal lines.
- `deliver.js`: the conditions of a follow-up from the agent's own report (nothing goes to a
  `blocked` agent), and the last check of the session before the send.

The rest stays in `chat-pane`: the default `Boxes` view (`boxes.js`, `boxes-view.js`), the
`Classic` view (`render.js`), the target binding (`target.js`), the host bridge (`host.js`), the
draft launch, and the two files that report a session (`pi-session.js` and `claude-session.py`):
a launch finds them in the installed `chat-pane` of the space's machine.
The tests of the shared modules are in `mods-local/_lib/test/` (`chat-read.test.js`,
`chat-readers.test.js`, `transcript.test.js`, `send-safety.test.js`, `agy-reader.test.js`).
`scripts/test-mods --unit` runs them with the tests of `chat-pane`.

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
  The pane shows an empty chat with the composer and no terminal. An agent command that holds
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
  `--settings` with the hook) and `--`, and the message as `task`, so the message is the agent's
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

- **Claude Code**: found by its session ID only; no process of the computer is inspected. A
  menu chat reads the thread of its launch ID (`--session-id`). A Claude Code that the chat did
  not start is known by the `desktop-chat` record of `claude-session.py` (below). The reader looks for
  `<config root>/projects/*/<id>.jsonl` with the roots `CLAUDE_CONFIG_DIR` (when set in the
  reader's environment) and `~/.claude`, and for the path that the session reported when it
  has that shape (any config folder, such as one of another account). A candidate counts only
  when its first record that names a session names this ID; the open file of each read is
  checked again. Exactly one file: its thread. None or more than one: `"No Claude Code session
  file found for this terminal."` (or the startup card), and any old thread is cleared.
- **Claude Code session record** (`claude-session.py`): a `SessionStart` and `SessionEnd` hook
  that writes the same child OSC 7501 record as `pi-session.js` (id `desktop-chat`, app
  `claude-code`, the session ID as title, the transcript path as message) to Claude Code's
  terminal, and clears it at the end. Claude Code runs hooks without a terminal, so the hook
  writes to the terminal of its Claude Code process (found with `ps`); it does nothing outside
  a herdr-core terminal (`HC_TERMINAL_ID`) or when Claude Code has no terminal, prints nothing,
  and exits 0. Two places can give Claude Code the hook:
  - **A Desktop Chat from the menu passes it at its start**, with no install step and in every
    Claude Code account or config folder: `--settings <JSON text>` before `--`, whose
    `SessionStart` and `SessionEnd` hook is `python3 -I '<path>'`, the path of
    `claude-session.py` in the installed `chat-pane` of the space's machine as one shell word
    (a `'` in it as `'\''`). No file is written for it. Claude Code adds these hooks to those of
    its settings files. When the file is not there, the chat starts nothing and says so.
  - **A Claude Code started by hand in a terminal** needs the hook in the Claude Code settings.
    `scripts/mods-local claude-hook --config <folder>` shows that change first and adds it there
    with `--apply`; with this text (the menu's form) a menu chat runs it once:
    ```json
    "hooks": {
      "SessionStart": [{ "hooks": [{ "type": "command", "command": "python3 -I '<app home>/mods/chat-pane/claude-session.py'" }] }],
      "SessionEnd": [{ "hooks": [{ "type": "command", "command": "python3 -I '<app home>/mods/chat-pane/claude-session.py'" }] }]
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
  A Claude Code that the chat did not start shows no thread without the record: its card names
  the hook in the Claude Code settings and `--bare`. The first message of a new chat needs no
  record: it is the launch task.
- **Menu-launched Pi**: the menu selects a fresh `--session-id` and loads `pi-session.js` with `--extension`. This extension reports the current session ID and path in a child OSC 7501 record. It updates on session start and clears on shutdown, including session switches. The reader requires that ID on the bound terminal and in the open file's header. It never searches for another file. The first message is the launch task, so Pi writes the file at once.
- **Manually attached Pi with the extension**: when the terminal reports the `desktop-chat`
  record of `pi-session.js`, the chat takes the session ID and path from it, and the reader
  verifies them as for a menu Pi (the path under the Pi session roots, the ID in the header;
  no folder search). A record that it cannot check (another app, no absolute path) shows
  `"This Pi terminal reports a session that the chat cannot verify. Use Terminal."`. Each
  follow-up names the session (`--if-record`); a new record clears the shown thread.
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
  shows it but sends nothing to it. A thread from a valid saved record is not a guess.
- **Sending**: Send is enabled only when the bound terminal is live for the current
  instance, the last poll of this instance found a session path that it did not guess, the
  agent itself reports `idle`, `working` or `done` and names its app, no startup card shows,
  and the last read had no error. With no report (a shell, an agent before its first report
  or after it cleared it to exit), `blocked`, or any other state, Send is off. Immediately
  before each send, the pane checks the live agent, discovers the session again and compares
  the path and file identity. Then it runs `hc send --if <state> --if-app <app>`, plus
  `--if-record desktop-chat=<session ID>` (Claude Code: always, Send is off without the record;
  Pi: when it reports the record): the core types
  only when all of them still hold as typing starts, and a shell in front refuses too. There
  is no send without these conditions. Nothing is typed, and the pane says so, when a
  condition failed (exit 10), when `hc` is too old to know the options (exit 2: update
  herdr-core), when the core is too old (`needs_update`: restart or update it), and for the
  other refusals that come before typing (`blocked`, `not_found`, ...). `unavailable` and
  `cancelled` are refusals only for a terminal on this machine. For a terminal on another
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
- A draft starts no second agent after an app restart only when its claim reached
  `shared.json`. The app saves shared state after it changes it in memory, and it does not tell
  the mod when a save failed (a read-only file, for example): then the restarted draft finds
  no claim, and its Send can start another agent.
- The first message goes as the launch task, and the app trims it (`src/window.rs`): leading
  spaces and trailing newlines of the first message do not reach the agent, unlike a
  follow-up, which goes as written. When the agent program does not start (it was removed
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
  chat only shows the thread. A menu chat passes the hook at its start, except when the menu's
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
- Thinking blocks are not shown. In `Boxes` view, adjacent tool calls group into chips that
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
- Scroll-follow uses a wheel-direction heuristic because `ScrollHandle` does not expose
  the current scroll offset or viewport end.
- History starts with the latest 80 blocks and grows by 80 blocks with `"Show earlier"`,
  rather than using a virtual list or bounded parser memory store.
- Hidden tabs do not pause polling while the mod instance remains mounted.
- Not included: chat list sidebar, outputs panel, model/provider/thinking/tool pickers,
  abort button, or message editing.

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
