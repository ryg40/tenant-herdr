# The chat stream contract, version 1

The chat bridge is a headless program of the mod `chat-pane` (`mods-local/chat-pane/bridge/`). It
reads the chat of one Herdr terminal and gives it to another program as JSON. This page is the
contract between the bridge and that program. A reader is, for example, a local web server that
passes each line to a page, unchanged.

```sh
node <Herdr home>/mods/chat-pane/bridge/main.mjs list
node <Herdr home>/mods/chat-pane/bridge/main.mjs stream <terminal address>
```

The program opens no network port and sends nothing over the network.
`mods-local/chat-pane/README.md` says what it needs.

Each type in the tables below is a JSON type. `time` is a whole number of milliseconds since
1970-01-01 UTC. `A or null` can be null.

## The mode `list`

It prints one JSON document and ends with exit code 0:

```json
{ "v": 1, "terminals": [ { "address": "t7", "name": "worker-1", "machine": null, "agent": "claude-code",
  "state": "working", "chat": "record", "can_send": true, "title": "Fix the tests", "cwd": "/work/demo" } ] }
```

It holds each live terminal of this core and of its connected machines, in no fixed order.

| Field | Type | Meaning |
| --- | --- | --- |
| `address` | string | The address of the terminal, for the mode `stream`. |
| `name` | string or null | The name of the terminal. |
| `machine` | string or null | The name of another machine. Null: this machine. |
| `agent` | string or null | `claude-code`, `pi` or the app that the program reports. Null for a shell. |
| `state` | string or null | The state that the agent itself reports: `idle`, `working`, `done`, `blocked`, `error`. |
| `chat` | string | `record`: the terminal names its session in its record `desktop-chat`. `guessed`: Claude Code or Pi without that record, so only a guess can find the session (the list does not look for its session file and does not say that one exists). `none`: each other terminal, and a record that the chat cannot use. |
| `can_send` | boolean | True for a `record` on this machine whose session file the reader finds, as for `can_send` of `hello`. False for a session with no session file yet (`no_session_file` of `hello`), and when the reader gives no answer in time. It is a hint: `can_send` of the `hello` of a stream decides. It does not follow the state: a `blocked` agent keeps it, and a send to it is refused then. |
| `title` | string or null | The title of the terminal. |
| `cwd` | string or null | The folder of the terminal. |

On a failure it prints one line `{"type":"error","code":...,"text":...,"fatal":true}` with no `seq`,
and the exit code is not 0. The codes are in the part on `error` below.

## The mode `stream`

It runs until its standard input closes, it gets SIGTERM (or SIGINT, SIGHUP), or the terminal ends.
It ends within 2 seconds after its standard input closes and after a signal. After the end of the
terminal it first reads the session one last time, for at most 1 second, writes what is new, and ends
the last turn. It leaves no child process.

The last read after the end of the terminal has these limits:

- For a guessed session it reads only the file of the reads before. When the file at that place is
  another one (another device or inode) or is shorter than the part read before, the bridge takes no
  line of it: it ends the last turn and the stream as when nothing is new.
- When it fails or does not end within the second, new item lines and the last `turn.end` can be
  missing. A `read_failed` of this read is not tried again: the stream ends.

Rules of a line:

- One JSON object in each line of standard output, in UTF-8, at most 262,144 bytes with its line
  feed. Only the line feed ends a line. Each other text goes to standard error.
- Each line has `type` (string) and `seq` (number): 1 for the first line (`hello`), plus 1 for each
  line. `seq` is for the order and for a gap inside one connection only.
- A reader ignores an unknown `type` and an unknown field.
- A line that would be too long keeps only the start of its longest texts. It then has `cut` (true)
  and `full_bytes` (number: the UTF-8 bytes of these texts in full). A text of at most 200 bytes is
  never cut (the bytes between its quotes in JSON). When a line has so many texts that this is not
  enough, its lists are empty, and `full_bytes` is then the UTF-8 bytes of the whole line before
  the cut, without its line feed.
- The ID of an item and the ID of a session are never cut. An ID above 200 bytes (as above) goes out as
  `sha256:` with the SHA-256 in lowercase hex, in each line that names it. The input of the hash is
  the ID as a JSON string, with its quotes, in UTF-8, as JavaScript `JSON.stringify` writes it: a
  lone surrogate is an escape such as `\ud800` there, so two IDs never give one input. So the ID of
  an item is the same in all its lines, whatever else a line holds. A reader compares an ID and takes
  no part of it.
- The thread goes out by item, not by turn. `turn` (number) is the ID of a turn and `item` (string)
  the ID of an item. A line with a known `turn` and `item` replaces the earlier content of that item;
  `tool.start` and `tool.end` are two parts of one item, and `question.open` and `question.answered`
  too. The IDs count inside one session: they start again after `session.changed`.
- The bridge puts no path of the session file and no environment value into a line. The texts of
  the thread, `cwd` and `msg` are as the agent and the terminal gave them.

The order of the lines: `hello`, then `session.snapshot`, the last 30 turns, `session.ready`, then
each change as it comes, and `exit` as the last line. An `error` and a `command.result` can stand at each
place after `hello`, also inside a snapshot. `session.state` comes only after `session.ready`. After a
`hello` with `no_session_file`, one more `hello` can come, one time, at a place between two lines
(see `hello`).

A reader must also handle a stream that stops early:

- The stream can end with no snapshot, or with no snapshot after its last `session.changed`: after a
  fatal `error` (also at the start, as `hello`, `error`, `exit`), when standard input closes, after a
  signal, and while each read of the session fails.
- After `session.changed`, one more `session.changed` can come before the snapshot of the first one.
  The newest one counts: the next snapshot is of its session.

### `hello`

The first line. It comes one more time in one case only: the first `hello` has `read_only_reason`
`no_session_file`, and then the session file of that session appears before the terminal names a
session with another ID (see `no_session_file` below). That `hello` has `can_send` true and
`read_only_reason` null, its other fields as in the first one, and the next `seq`. It comes before
each line of the content of that file. A reader takes `can_send` from the last `hello`.

```json
{"type":"hello","seq":4,"v":1,"address":"t7","agent":"claude-code","can_send":true,"read_only_reason":null,"limits":{"line_bytes":262144,"command_bytes":65536}}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `v` | number | The version of this contract: 1. |
| `address` | string or null | The address that the bridge was started with. |
| `agent` | string or null | `claude-code` or `pi`, else what the terminal reports, as in the mode `list`. Null when the bridge did not see the terminal. |
| `can_send` | boolean | True: this connection is eligible for `prompt.send` and `turn.stop`, because the record of the terminal names the session. It is no promise: each command reads the terminal again, and a rule can refuse it (see the part on the commands). It changes inside one connection only from false with `no_session_file` to true, by one more `hello` (above). Each other value stays: a terminal that gets its record later is eligible in a new connection. |
| `read_only_reason` | string or null | Why `can_send` is false (below), or null. |
| `limits` | object | `line_bytes` (number): the limit of one line of the bridge with its line feed. `command_bytes` (number): the limit of one command line without its line feed. |

| `read_only_reason` | Meaning | What follows |
| --- | --- | --- |
| `no_record` | The terminal names no session that the chat can use, and the first read found none by a guess. | An `error` `no_session` and a snapshot with no turns. The bridge looks again. When the first read failed, an `error` `read_failed` comes first. When a session is found before the first snapshot, the snapshot is of that session, and no `no_session` comes. A session that is found later comes in this stream too, read-only. When each read fails, or the bridge cannot read yet (no agent runs that a guess can start from), the stream can end with no snapshot and no `no_session`. |
| `no_session_file` | The record of the terminal names a session, but the bridge has read no session file of it yet: its agent writes the file at the first prompt, or the first read failed. | The stream of that session, as for `can_send` true: with no file, a snapshot with no turns; after a failed first read, an `error` `read_failed` and no snapshot yet. When the file of this session appears, one more `hello` with `can_send` true, then its turns. Not when the terminal ends first, and not after the terminal named a session with another ID: that change ends this wait for the connection, also when the terminal names the first session again later, with its file. A new record with the same ID does not end it. Version 1 sends no first prompt of a new session: a person types it in the terminal. |
| `guessed` | The bridge guessed the session: the terminal names none, and the bridge found one by its running process or its folder, or the reader does not confirm that the session of the record is not a guess. | The stream of that session. `session` is null when no record gives an ID, else the ID of the record. |
| `unsupported_agent` | No Claude Code and no Pi runs in the terminal. | A fatal `error`, and `exit`. |
| `other_machine` | The terminal is on another machine. | A fatal `error`, and `exit`. |
| null with `can_send` false | The bridge or the terminal ended before the bridge read the session. | `exit`, after a fatal `error` when there is one. When the terminal ended, the thread can come before `exit`. |

### `session.snapshot`

After `hello`, and again after `session.changed`, unless the stream ends first or one more
`session.changed` comes first (see the order of the lines). The last 30 turns follow as `turn.start`,
item lines and `turn.end`.

| Field | Type | Meaning |
| --- | --- | --- |
| `session` | string or null | The ID of the session, as the record of the terminal gives it. Null when no record gives an ID. A guessed read under a record keeps the ID of the record. |
| `state` | string or null | As in `session.state`. |
| `kind` | string or null | As in `session.state`. |
| `model` | string or null | The last model that the session names. |
| `thinking` | string or null | The last thinking level that the session names. |
| `cwd` | string or null | The folder of the terminal. |
| `turns_total` | number | The turns of the session. |
| `turns_sent` | number | The turns that follow, at most 30. |
| `first_turn` | number or null | The ID of the first one that follows. |

### `session.ready`

The last line of a snapshot. The lines after it are live.

| Field | Type | Meaning |
| --- | --- | --- |
| `session` | string or null | As in `session.snapshot`. |

### `session.state`

Each change of the state that the agent reports, and of the turn counter of the terminal. The end of
a turn can give two lines with the same `state`: the counter rises right after the state changes.

| Field | Type | Meaning |
| --- | --- | --- |
| `state` | string or null | `idle`, `working`, `done`, `blocked` or `error`. Null: the agent reports none, or it ended. |
| `kind` | string or null | What a `blocked` agent waits for, when it says so: `question`, `permission` or `auth`. |
| `msg` | string or null | The message that the agent reports with its state. |
| `core_turn` | number or null | The turn counter of the terminal. It rises each time the state leaves `working`. It is not the ID of a turn of this stream. |

### `session.changed`

The terminal names a new session, for example after `/clear` or `/new`, or the session file starts
again (`session` and `previous` are the same then). The reader drops the thread. A new snapshot
follows, unless the stream ends first or one more `session.changed` comes first. No line of the
earlier thread comes after this one.

| Field | Type | Meaning |
| --- | --- | --- |
| `session` | string or null | The new session. |
| `previous` | string or null | The session before it. |

### `turn.start`

A new turn.

| Field | Type | Meaning |
| --- | --- | --- |
| `turn` | number | The ID of the turn. |
| `at` | time or null | When the turn started. |
| `user` | object or null | The prompt (below). Null: the turn has none. |
| `notice` | string or null | The line of a turn that is no prompt, such as `Conversation compacted` or `Request interrupted`. |

| Field of `user` | Type | Meaning |
| --- | --- | --- |
| `text` | string | The prompt to show. For a whole note of `hc send` it is the text of the note, as in `hc_note`. |
| `from` | string | `owner`, or `hc` for a prompt that came by `hc send`. |
| `hc_from` | string or null | The sender of `hc send`. |
| `hc_note` | object or null | A prompt that is one whole note of `hc send`: `from` (string) and `text` (string). |

### `message`

A new or changed text of the agent.

| Field | Type | Meaning |
| --- | --- | --- |
| `turn` | number | The turn. |
| `item` | string | The item. |
| `role` | string | `assistant`. |
| `text` | string | The whole text, in Markdown. |
| `at` | time or null | When the agent wrote it. |

### `thinking`

A new or changed thinking text of the agent.

| Field | Type | Meaning |
| --- | --- | --- |
| `turn` | number | The turn. |
| `item` | string | The item. |
| `text` | string | The whole text. |
| `at` | time or null | When the agent wrote it. |

### `tool.start`

A tool call starts. A call with `tool.start` and no `tool.end` runs.

| Field | Type | Meaning |
| --- | --- | --- |
| `turn` | number | The turn. |
| `item` | string | The item. |
| `tool` | string | The name of the tool. |
| `header` | string | The call as one short text, such as `$ make test`. It can have more than one line. |
| `arg` | string | The most telling argument in one line, or an empty text. |
| `at` | time or null | When the call started. |

### `tool.end`

The result of the call.

| Field | Type | Meaning |
| --- | --- | --- |
| `turn` | number | The turn. |
| `item` | string | The item. |
| `status` | string | `ok` or `error`. |
| `output` | string | The output, at most 1,500 lines and 120,000 characters of it. |
| `total_lines` | number | The lines of the whole output. |
| `truncated` | boolean | If `output` is not the whole output. (`cut` is apart: the limit of a line.) |
| `duration_ms` | number or null | How long the call ran. |

### `question.open`

A question of the agent to the owner, in place of `tool.start`. Version 1 shows it; the answer is given
in the terminal.

| Field | Type | Meaning |
| --- | --- | --- |
| `turn` | number | The turn. |
| `item` | string | The item. |
| `questions` | array | The questions (below). |

| Field of a question | Type | Meaning |
| --- | --- | --- |
| `question` | string | The text. |
| `header` | string or null | A short title. |
| `multi_select` | boolean | If more than one option can be picked. |
| `options` | array | Objects with `label` (string), `description` (string or null) and `preview` (string or null). |

### `question.answered`

The question got its result, in place of `tool.end`.

| Field | Type | Meaning |
| --- | --- | --- |
| `turn` | number | The turn. |
| `item` | string | The item. |
| `state` | string | `answered` or `cancelled`. |
| `answers` | array | The answers (below). It can be empty. |

| Field of an answer | Type | Meaning |
| --- | --- | --- |
| `question_index` | number or null | The place of the question in `questions`, from 0. |
| `question` | string or null | The text of the question. |
| `kind` | string | `option`, `multi`, `custom`, `unanswered`, or `note`: a text for the questions as a whole, in `notes`. |
| `selected` | array | The labels of the picked options. |
| `custom_text` | string or null | The text that the owner typed. |
| `notes` | string or null | A note of the owner. |

### `item.removed`

The item is gone from the thread, for example the text of an attempt that failed.

| Field | Type | Meaning |
| --- | --- | --- |
| `turn` | number | The turn. |
| `item` | string | The item. |

### `turn.end`

The turn is over. The bridge decides it: the next turn starts, or the agent does not work any more and
runs no tool, or the agent or the terminal has ended. A turn with a later item line (`message`,
`thinking`, a tool line or a question line) runs again, and one more `turn.end` follows. An
`item.removed` alone does not make the turn run again.

The last turn can have no `turn.end` before `exit`: when standard input closes, after a signal or a
fatal `error`, and when the last read after the end of the terminal fails or does not end in time.

An exception is the state `blocked`: an agent that goes from `working` to `blocked` does not end its turn,
also when it runs no tool. It waits for the owner, and the same turn goes on after the answer. So the last
turn gets no `turn.end` while the agent is `blocked`. (`core_turn` is not a count of these turns: it rises
there.)

| Field | Type | Meaning |
| --- | --- | --- |
| `turn` | number | The turn. |
| `at` | time or null | The time of the last part of the turn. |
| `reason` | string | `next_turn`, `interrupted` (the owner stopped it, and the session file says so) or `idle` (each other end). |

### `command.result`

One for each line on standard input, with these exceptions (the part on the commands below names them):
a line above the limit of waiting lines gets its answer at once, before the answers of earlier lines;
before `hello`, the lines above that limit share one answer with `id` null; and after a start that
fails before the bridge reads standard input, no line gets an answer. So a reader matches each answer
to its command by `id`, not by the place of the answer, and gives each command its own `id`. A text
`id` comes back exactly; a number only within the limits in the part on the commands.

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string, number or null | The `id` of the command. Null in a refused line with no usable `id`: it has none, its `id` is a number that is not a safe integer, it is no JSON object, or it is too long (the bridge does not parse it then). Null also in the one answer of the lines above the limit before `hello`. |
| `command` | string or null | The `type` of the command. Null in a refused line with no `type` that is a string, or that is no JSON object or too long. |
| `result` | string | `accepted`, `refused` or `unconfirmed`. |
| `reason` | string or null | Why it was refused, or what is not sure (the tables of the part on the commands). For an accepted `turn.stop`: what the core saw after the key. Null for an accepted `prompt.send`. |

### `error`

A problem.

| Field | Type | Meaning |
| --- | --- | --- |
| `code` | string | The kind of the problem (below). |
| `text` | string | A line for a person. |
| `fatal` | boolean | True: `exit` follows. False: the stream goes on. |

| `code` | `fatal` | Meaning |
| --- | --- | --- |
| `read_failed` | false | The session file cannot be read now. One line when it starts; the bridge tries again, except in the last read after the end of the terminal. |
| `no_session` | false | No session of this terminal is found. One line when it starts; the bridge looks again. |
| `no_terminal` | true | The core has no such terminal, or it has ended. |
| `unsupported_agent` | true | No agent with a chat runs in the terminal. |
| `other_machine` | true | The terminal is on another machine. |
| `no_hc` | true | There is no command `hc` on the `PATH`. |
| `no_core` | true | No Herdr core answers. |
| `hc_failed` | true | The command `hc` ended, for example because the core ended. |
| `hc_timeout` | true | The command `hc` gave no terminals in 4 seconds. |
| `unsupported` | true | A system where the bridge cannot keep `hc` from starting a core. |
| `old_node` | true | The bridge needs Node 22.15 or later. |
| `usage` | true | A wrong command line. The exit code is 2. |
| `internal` | true | A failure of the bridge. Its standard error names the cause. |

### `exit`

The last line. A reader that closed the standard output of the bridge, or that takes no bytes for
1 second at the end, can miss it and lines before it.

| Field | Type | Meaning |
| --- | --- | --- |
| `reason` | string | `stdin_closed`, `signal`, `terminal_ended`, `stdout_closed` (the bridge cannot write any more, so this line does not arrive) or `error` (after a fatal `error`). |
| `exit_code` | number | The exit code of the program: 0, or 1 or 2 after a fatal `error`. |

A reader that connects again starts a new bridge and gets a new snapshot.

## Commands

One JSON object in each line of standard input, in UTF-8, at most 65,536 bytes without its line feed.
Only the line feed ends a line. Each line gets one `command.result`, the first one after `hello`.

- The bridge reads standard input only after its start. A start that fails before (a terminal on
  another machine, a wrong command line, a Node that is too old) ends with `hello`, a fatal `error`
  and `exit`, and no line of standard input gets a `command.result`.
- At most 32 lines wait, for `hello` and for the answer of an earlier command. A line above that gets
  `refused` at once (`too many commands wait`), so before the answers of the lines that wait. Before
  `hello`, all lines above that get one `command.result` together, after the others, with `id` and
  `command` null (`too many commands before hello`).
- From the moment when the bridge starts to end, also while it reads the session one last time, it runs
  no more command. Before `exit` (and before a fatal `error`) each line that waits gets its answer: a
  line that is no command gets its own reason (`not a JSON object`, `no id`, `id is not a safe
  integer`, `too long`, `not supported`), because the bridge checks the line first; each other line
  gets `refused` (`the chat bridge ends`). The end does not cancel a command that runs at that moment:
  it gets its own answer when it is done before then, else `unconfirmed` (`the chat bridge ends`).
  That answer does not say that `hc send` or `hc interrupt` ran: the command can still have been
  checking the session file or the terminal. The bridge ends the `hc` of that command; this does not
  prove what the core did, and a text or a key that the core already typed or pressed stays.
- A command with no `command.result` before `exit` was not run. The exception is a connection whose
  last lines were lost (see `exit`): there the reader cannot know it.

| `type` | Fields | What it does |
| --- | --- | --- |
| `prompt.send` | `id`, `text` (string, at most 60,000 bytes in UTF-8) | Types `text` into the agent and presses its submit key (`hc send`): Enter, unless the template of the terminal names another key. It sends with conditions that the core checks again as typing starts: the state of a new read (`idle`, `working` or `done`), the app of the agent and the record `desktop-chat` of the session. `accepted`, with `reason` null: the core gave its receipt, so the text went in. The receipt says that the agent started working, or that the core does not know it (an agent that reports no state). |
| `turn.stop` | `id` | Presses the stop key of the agent (`hc interrupt`), only when a new read of the terminal shows the state `working` and the record of the session of the stream. `accepted`: the receipt of the core names the key that went out, and `reason` is what the core saw after it: `stopped`, `still_working`, `exited` or `unknown`. The core has no condition for this key: a change between the read and the key is not caught. |

Both commands act only on a stream with `can_send` true in its last `hello`. The bridge binds each
line, when it reads it, to the session that the stream shows at that moment: the session after its
`session.ready`, with its terminal, its session file, and the process in front of the terminal. A
command acts only on that session, and only while the stream still shows it from the same file: it
does not follow a later session.

A command acts only while the agent itself is in front of the terminal: the process in front shows
itself as the agent by its name or its command line (`claude`, `pi`, `pi-bolt` or `pi-coding-agent`,
a script `node .../pi`, or a shell wrapper whose command names the agent). The report and the record
of the agent do not prove it: the core can keep them after another program took the place of the
agent.

Before it acts, each command checks the session file again with the reader (the same file, found by
the record and not by a guess, not shorter than the part that the bridge read, and with the session
in its first lines), then reads the terminal again (`hc get`): the same terminal, the same terminal
instance, the same process in front (its PID, name and command line), that process shows itself as
the agent, and the record of the session. Directly before the text or the key goes, the bridge checks
one more time:

- The stream shows the same session, and it saw no change of the process in front since the bridge
  read the line. This also covers a change that the new read does not show, for example when the
  core made its reply to `hc get` before the change.
- The session file on disk, read through one open file, is the same file, is not shorter than the
  part that the bridge read, and starts with the same bytes up to the line that names the session, as
  the reader checked them. An append keeps these bytes.

The checks cannot prove these: a change in the terminal after the last check (the core checks the
state, the app and the record once more as typing starts, but not the process in front, and it has
no condition for the stop key); which child of a wrapper in front runs; and a change in place of the
session file after the line that names the session, when the file stays as long or longer.

The bridge runs `hc` for the commands as from no terminal: the core adds no sender tag to the text,
also when another agent started the bridge. (The reader of the session still shows a text that
itself looks like a note of `hc` as `from: "hc"`.) One command runs at a time. Each `hc` of a command
runs at most 30 seconds, but a command can wait longer: for the check of the session file, the new
read of the terminal, and the commands before it.

A command that a rule refuses gets `refused`, and nothing goes to the terminal:

| `reason` | Command | Why |
| --- | --- | --- |
| `no text` | `prompt.send` | `text` is missing or is no string. |
| `empty text` | `prompt.send` | `text` is empty or holds only white space. |
| `text too long` | `prompt.send` | `text` is above 60,000 bytes in UTF-8. |
| `text with a NUL character` | `prompt.send` | `text` holds the character U+0000. No program argument can hold it. |
| `the stream is read-only` | both | `can_send` of the last `hello` is false when the command runs. |
| `the command came before this session was ready` | both | When the bridge read the line, the stream showed no session after its `session.ready`, or at a check of the command, up to the moment before the text or the key, the stream shows another session than then. |
| `the session is not ready` | both | The session file of the session of the command started again or was replaced after the command came, and its next `session.ready` has not come yet. |
| `the session file cannot be read` | both | No session file of the session is known yet (a record can name a session before its agent writes the file), or the check of the file before the command failed. |
| `the session file changed` | both | The check of the file before the command, or the last check before the text or the key, found another file in its place, no file, a file that it cannot read, a file that is shorter than the part that the bridge read, a file whose first lines up to the session line are not the ones that the reader checked (for example another session header), or a file that the reader found only by a guess. Also when the stream read the file again from its start (a new `session.ready`) after the command came, or found its session file only after the command came. The reason does not prove that the file changed: only that the bridge cannot show that it is the same. |
| `the terminal cannot be read` | both | The new read of the terminal failed, or it gave another terminal. |
| `the terminal has ended` | both | The new read shows that the terminal has ended. |
| `the record names another session` | both | The record `desktop-chat` of the new read names another session than the command, names it for another app than the agent of the stream, or is missing. Also when the stream shows such a change of the record, with the same process in front, after the command came. |
| `the agent is blocked` | `prompt.send` | The agent waits for an answer in the terminal (a question, a permission, a login). A prompt must not answer it. |
| `the agent is not working` | `turn.stop` | The state of the new read is not `working` (no turn runs), or its report names no app, or an app of another kind of agent than the record. (A Pi can report `pi-bolt` while its record says `pi`: that is the same kind.) |
| `the agent takes no prompt now` | `prompt.send` | Another rule of a send says no: the agent reports no state, the state `error` or no app; the process in front does not show itself as the agent (another program, or no process); the new read shows another terminal instance or process in front than the stream showed when the bridge read the command; the stream saw the process in front change after it read the command; or the new read gives other or unusable session data (for example another session path in the record). |
| `another process runs in the terminal` | `turn.stop` | The process in front does not show itself as the agent (another program, or no process); the new read shows another terminal instance or process in front than the stream showed when the bridge read the command; the stream saw the process in front change after it read the command; or the new read gives other or unusable session data (for example another session path in the record). |
| `the agent changed before the text went in` | `prompt.send` | As typing started, the core found that a condition was no longer true (the state, the app or the record). |
| `the agent's input holds a draft` | `prompt.send` | The core typed nothing: text that `hc type` typed waits in the input of the agent, and nobody sent or released it. |
| `hc cannot check the send conditions` | `prompt.send` | `hc send` ended with a usage error (exit code 2), before it asked the core. Mostly this `hc` has no conditions for `hc send`: update herdr-core. |
| `the core cannot check the send conditions` | `prompt.send` | The core has no conditions for `hc send`: update herdr-core. |
| `the core refused the send` | `prompt.send` | Another answer that proves that nothing was typed: a refusal of the core before typing (for example a `blocked` agent), or a check of the send helper before it runs `hc`. |
| `the core refused the stop` | `turn.stop` | A refusal of the core that it gives only before the key: the terminal is not found or has finished, the time is not valid, or text that `hc type` typed waits in the input. |
| `the chat bridge ends` | both | The end of the bridge started before the command acted. |
| `id is not a safe integer` | each line | Its `id` is a number that is not a whole number from -9007199254740991 to 9007199254740991. A reader that reads JSON numbers as floating-point numbers could get it back as another number. The answer has `id` null. |

`unconfirmed` means that the command can have taken effect. Look at the terminal before you send again:

| `reason` | Why |
| --- | --- |
| `the core gave no receipt` | `hc send` or `hc interrupt` failed, gave no answer or no full receipt that the bridge knows, or ran longer than 30 seconds. A receipt of a stop needs a known word and the key, with no error. The text of an error is no receipt, whatever it says. The answer `unavailable` counts here too: the core also gives it after the text or the key went out, when it cannot save its list of terminals in time. |
| `the agent did not start working` | The receipt of the core (`started: false`) says that it typed the text, but the agent did not report `working` within a few seconds. Only a receipt gives this reason. |
| `the chat bridge ends` | The command had not finished when the end of the bridge started: it can still have been checking, or its `hc send` or `hc interrupt` can have run. |
| `The chat bridge failed. Its standard error names the cause.` | A failure of the bridge. |

No text of an error of the core goes into the stream: each `reason` is one of these fixed texts.

`id` is a text that is not empty, or a safe integer: a whole number from -9007199254740991 to
9007199254740991. Use a text `id` for exact matching. The bridge refuses a line with any other number
as `id` before a handler acts, with `id` null in the answer. `type` is a text. A line gets `refused`
with one of these reasons, and the bridge runs on: `not a JSON object`, `no id`, `id is not a safe
integer`, `too long` (the line is above the limit), or `not supported` (its `type` is no text, or
names no command of the bridge). A line above the limit of waiting lines and a line at the end of the
bridge get the reasons above.

## Example

A recorded session with made-up texts: `mods-local/chat-pane/test/fixtures/chat-stream-v1.jsonl`.
