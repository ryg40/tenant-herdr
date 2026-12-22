# The chat stream contract, version 1

The chat bridge is a headless program of the mod `chat-pane` (`mods-local/chat-pane/bridge/`). It
reads the chat of one Herdr terminal and gives it to another program as JSON. This page is the
contract between the bridge and that program. A reader is, for example, a local web server that
passes each line to a page, unchanged.

```sh
node <Herdr home>/mods/chat-pane/bridge/main.mjs list
node <Herdr home>/mods/chat-pane/bridge/main.mjs stream <terminal address>
node <Herdr home>/mods/chat-pane/bridge/main.mjs screen <terminal address>
```

The program opens no network port and sends nothing over the network.
`mods-local/chat-pane/README.md` says what it needs.

Each type in the tables below is a JSON type. `time` is a whole number of milliseconds since
1970-01-01 UTC. `A or null` can be null.

## The mode `list`

It prints one JSON document and ends with exit code 0:

```json
{ "v": 1, "terminals": [ { "address": "t7", "name": "worker-1", "machine": null, "space": "demo",
  "role": "worker", "coordinator": "t2", "agent": "claude-code", "state": "working", "kind": null, "chat": "record", "can_send": true, "title": "Fix the tests",
  "cwd": "/work/demo", "updated_at": 1767261600000 } ] }
```

It holds each live terminal of this core and of its connected machines, in no fixed order.

| Field | Type | Meaning |
| --- | --- | --- |
| `address` | string | The address of the terminal, for the mode `stream`. |
| `name` | string or null | The name of the terminal. |
| `machine` | string or null | The name of another machine. Null: this machine. |
| `space` | string or null | The name of the Herdr space of the terminal, as the app shows it. The name that the window of the app gives (`herdr-app ls`, also for other machines) wins. Else the name in the core document `herdr-app` of this machine (spaces that someone named; not read on macOS, where `hc connect` can restart a running core). Each source that answers before the end of the list counts, also when the other one does not answer, and also when its `hc` command has not ended yet. Else the first part of the label `where` of the terminal, which the app writes as `<space> / <tab>` (`demo / 1` gives `demo`; a name with ` / ` in it comes back cut). With no window, a space of another machine has only `where`. Null when none is known, and for a terminal with no label `herdr.space`. |
| `role` | string or null | The `skill.role` label of the terminal (for example `coordinator` or `worker`), else null. |
| `coordinator` | string or null | The `address` of the coordinator of a task pane: another row of the same document, with `role` `coordinator` and the same `machine`. The source is the label `skill.coordinator` of the terminal (`docs/labels.md`). With no such label, a row whose `role` is `researcher`, `scout`, `worker` or `reviewer` takes the `parent` of the core (the terminal that started it). Null for a coordinator, for a label that is not a bare address (`^t[1-9][0-9a-z]{0,13}$`; it does not fall back to `parent`), and when the target is no live coordinator row of the same machine or is the row itself. The bridge adds the machine of the row to the label of a row of another machine. It is for display only: it gives no permission and does not change `can_send`. |
| `agent` | string or null | `claude-code`, `pi` or the app that the program reports. Null for a shell. |
| `state` | string or null | The state that the agent itself reports: `idle`, `working`, `done`, `blocked`, `error`. |
| `kind` | string or null | What a `blocked` agent waits for, when it says so: `question`, `permission` or `auth`. Null when `state` is not `blocked` or the agent reports no kind. |
| `chat` | string | `record`: the terminal names its session in its record `desktop-chat`. `guessed`: Claude Code or Pi without that record, so only a guess can find the session (the list does not look for its session file and does not say that one exists). `none`: each other terminal, and a record that the chat cannot use. |
| `can_send` | boolean | True for a `record` on this machine, or for a Claude Code `record` on another machine whose `role` is `coordinator`, whose session file the reader finds, as for `can_send` of `hello`. False for a session with no session file yet (`no_session_file` of `hello`), for all other remote terminals, and when the reader gives no answer in time. It is a hint: `can_send` of the `hello` of a stream decides. It does not follow the state: a `blocked` agent keeps it, and a send to it is refused then. |
| `title` | string or null | The title of the terminal. |
| `cwd` | string or null | The folder of the terminal. |
| `updated_at` | time or null | The last change of the session file, by the clock of the machine of the terminal. Only for a `record` whose session file the reader finds: on this machine, or of a Claude Code or Pi terminal on another machine whose `role` is `coordinator`. The state of the terminal does not change this. Null for each other row and when the reader gives no answer in time: the list waits at most 1 second for a read that it needs only for this field. A bridge from before this field sends none. |

On a failure it prints one line `{"type":"error","code":...,"text":...,"fatal":true}` with no `seq`,
and the exit code is not 0. The codes are in the part on `error` below.

## The mode `screen`

A read-only text snapshot of one terminal of this machine, for a terminal with no chat. It runs
`hc read` once, and no other command of `hc`. It prints one JSON document and ends with exit code 0.
It waits at most 4 seconds for `hc` (the start of Node and the output take more time):

```json
{ "v": 1, "address": "t7", "text": "$ npm test\n...", "cut": false }
```

| Field | Type | Meaning |
| --- | --- | --- |
| `address` | string | The address as the command line gave it. |
| `text` | string | The screen of the terminal as text, without the control sequences of the terminal (CSI, ESC sequences with their intermediate bytes, and the control strings OSC, DCS, SOS, PM and APC in their 7-bit and 8-bit forms). ST (`ESC \` or U+009C) ends a control string, and BEL also ends OSC; another C1 character inside it is its payload. CAN (U+0018) or SUB (U+001A) cancels a control string: the text goes on after it. An ESC that does not start ST cancels the control string and starts a new sequence. A line feed and a tab inside an ESC or CSI sequence stay in the text, as a terminal executes them there. At most 65536 bytes of UTF-8: the last part of the screen. It is not redacted: it holds what the terminal shows, also a path or a secret. |
| `cut` | boolean | True when the start of the text was cut off to keep it within that limit. |

On a failure it prints one error line, as the mode `list`, and the exit code is not 0. A terminal of
another machine gives `other_machine`, an unknown one `no_terminal`, no answer of `hc` within
4 seconds `hc_timeout`, and an answer of `hc read` above 8 MiB `too_large`.

SIGTERM, SIGINT or SIGHUP stop the modes `list` and `screen`: the bridge ends the `hc` commands that
they run and closes the socket of the window, then it prints the error line `stopped`. A signal before
a mode starts its reads keeps them from starting. A signal that comes while the bridge waits for its
commands to end also gives `stopped`, not the document. A second signal changes nothing: the bridge
still waits for its commands to end and prints the one error line. After its commands have ended,
a signal ends the bridge at once, also while it writes its document or error line to a reader that
does not read: that reader gets no full line.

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
| `can_send` | boolean | True: this connection is eligible for `prompt.send`, `turn.stop`, `question.answer` and `request.respond`, because the record of the terminal names the session (on this machine, or for a Claude Code terminal on another machine whose `skill.role` is `coordinator`). It is no promise: each command reads the terminal again, and a rule can refuse it (see the part on the commands). It changes inside one connection only from false with `no_session_file` to true, by one more `hello` (above). Each other value stays: a terminal that gets its record later is eligible in a new connection. A Pi `coordinator` on another machine has `can_send` false (`other_machine`), but takes `request.respond` on a Pi question `hook` request (see `request.respond`). |
| `read_only_reason` | string or null | Why `can_send` is false (below), or null. |
| `limits` | object | `line_bytes` (number): the limit of one line of the bridge with its line feed. `command_bytes` (number): the limit of one command line without its line feed. |

| `read_only_reason` | Meaning | What follows |
| --- | --- | --- |
| `no_record` | The terminal names no session that the chat can use, and the first read found none by a guess. | An `error` `no_session` and a snapshot with no turns. The bridge looks again. When the first read failed, an `error` `read_failed` comes first. When a session is found before the first snapshot, the snapshot is of that session, and no `no_session` comes. A session that is found later comes in this stream too, read-only. When each read fails, or the bridge cannot read yet (no agent runs that a guess can start from), the stream can end with no snapshot and no `no_session`. |
| `no_session_file` | The record of the terminal names a session, but the bridge has read no session file of it yet: its agent writes the file at the first prompt, or the first read failed. | The stream of that session, as for `can_send` true: with no file, a snapshot with no turns; after a failed first read, an `error` `read_failed` and no snapshot yet. When the file of this session appears, one more `hello` with `can_send` true, then its turns. Not when the terminal ends first, and not after the terminal named a session with another ID: that change ends this wait for the connection, also when the terminal names the first session again later, with its file. A new record with the same ID does not end it. Version 1 sends no first prompt of a new session: a person types it in the terminal. |
| `guessed` | The bridge guessed the session: the terminal names none, and the bridge found one by its running process or its folder, or the reader does not confirm that the session of the record is not a guess. | The stream of that session. `session` is null when no record gives an ID, else the ID of the record. |
| `unsupported_agent` | No Claude Code and no Pi runs in the terminal. | A fatal `error`, and `exit`. |
| `other_machine` | The terminal is on another machine and is not a Claude Code `coordinator`. | For a Claude Code terminal whose `skill.role` is `coordinator`: `hello` follows the local rules (`can_send` true and `read_only_reason` null once its session file is verified; `no_session_file`, `no_record` or `guessed` otherwise). For any other Claude Code terminal on another machine (workers, task panes, or no role): read-only stream (`can_send` false, `read_only_reason` `other_machine`), and every command (`prompt.send`, `turn.stop`, `question.answer`, `request.respond`) is refused with reason `other_machine`. For all remote Claude Code streams, session reads run through `hc exec --on <machine>` at most once every 3 seconds per stream, and at most 2 remote streams run at once per user (a third gets fatal `error` `busy` and `exit`). For a Pi terminal whose `skill.role` is `coordinator` when the stream starts: a read-only stream (`can_send` false, `read_only_reason` `other_machine`) of its Pi session, read through `hc exec --on <machine>` with the path of its record, under the same limits as a remote Claude Code stream. Its Pi question can get a `hook` request that `request.respond` answers (see `request.respond`); every other command is refused with `other_machine`. For a Pi terminal with another role or no role, agy or any other terminal on another machine: a fatal `error` (`other_machine`), and `exit`. After `hello`, a remote stream ends with a fatal `error` (`other_machine`) and `exit` when another chat agent runs in its terminal (Pi after Claude Code, or Claude Code after Pi), or when the terminal of a Pi stream is no `coordinator` any more; a read that runs then writes no line. A new stream gets the `hello` of the terminal as it is then. A record that goes away does not end the stream. |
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
When Pi continues after a reply without a new prompt, the stream starts a notice turn.
When a Claude Code Stop hook blocks the end of a turn and later assistant work continues that turn, the earlier reply stays on the turn and items after the Stop hook block (including a pending question) stay open until a later final reply or interruption.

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

A question of the agent to the owner, in place of `tool.start`. The owner answers it in the terminal,
or with `question.answer` or `request.respond` (see "Commands").

| Field | Type | Meaning |
| --- | --- | --- |
| `turn` | number | The turn. |
| `item` | string | The item. |
| `item_stable` | boolean | True: the call has an ID, so a replay of the session file gives this question the same `item`. False: the call has no ID, and `item` comes from the turn and a count. A shorter session file can give the question another `item`, or give its `item` to another question. A reader then keeps no draft or answer under that `item` and offers no answer: the owner answers in the terminal. The `request.open` of such a question has `method: "terminal"`. The bridge does not refuse a `question.answer` for such an `item`, which can reach another question with the same labels: a reader must not send one. A bridge from before this field sends none; its calls count as stable. |
| `questions` | array | The questions (below). |

| Field of a question | Type | Meaning |
| --- | --- | --- |
| `question` | string | The text. |
| `header` | string or null | A short title. |
| `multi_select` | boolean | If more than one option can be picked. |
| `options` | array | Objects with `label` (string), `description` (string or null) and `preview` (string or null). |

### `question.answered`

The question got its result, in place of `tool.end`.
For a Claude Code hook answer, the sending stream uses the structured selections and text
when the receipt and raw result match. Other streams, including a reconnect, have only the
transcript. Claude Code stores one string per question. The display parser can read a label
after a comma as a selection, even when the sender typed it. That display never proves delivery.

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
| `reason_code` | string (optional) | Present only when a screen check of `question.answer` fails (a refusal before key 0, or a mid-sequence stop): the fixed safe enum code from `verifyQuestionScreenRead` (for example `screen_scrolled`, `screen_cursor_moved`, `screen_other_modified`, `screen_transcript_open`, `screen_unrecognized`). Never includes terminal screen text. |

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
| `other_machine` | true | The terminal is on another machine (`screen`, or `stream` for a terminal that runs neither Claude Code nor a Pi `coordinator`; later in a `stream`, when another chat agent runs in the terminal, or a Pi is no `coordinator` any more). |
| `busy` | true | `stream`: at most 2 remote streams can run at once for this user. |
| `no_hc` | true | There is no command `hc` on the `PATH`. |
| `no_core` | true | No Herdr core answers. |
| `hc_failed` | true | The command `hc` ended, for example because the core ended. |
| `hc_timeout` | true | The command `hc` gave no terminals (or, for `screen`, no screen) in 4 seconds. |
| `too_large` | true | `screen`: the answer of `hc read` is above the 8 MiB that the bridge reads. |
| `stopped` | true | `list` or `screen`: the bridge got SIGTERM, SIGINT or SIGHUP. |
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

- The bridge reads standard input only after its start. A start that fails before (a remote stream
  over the 2-stream limit, a wrong command line, a Node that is too old) ends with `hello`, a fatal
  `error` and `exit`, and no line of standard input gets a `command.result`. On a remote terminal
  that is not a Claude Code `coordinator`, every `prompt.send`, `turn.stop`, `question.answer` and
  `request.respond` gets `command.result` `refused` with reason `other_machine` without running
  `hc send`, `hc keys`, `hc interrupt`, `hc get`, the permission helper or a claim. On a remote
  Claude Code `coordinator` stream, the commands run every local check in the same order, using a
  fresh verify-only read through `hc exec --on <machine>` (fixed program text and the reader's own
  session path; no phone text in the arguments) where a local check reads local disk, sending
  `hc send`, `hc keys` and `hc interrupt` to `<machine>/<address>` with the same core conditions,
  and passing permission answers only on stdin through `hc exec -i --json --on <machine> -- python3 -I -c <helper source>`.
  A Pi terminal on another machine takes one command only: `request.respond` on a Pi question
  `hook` request, when its `skill.role` is `coordinator` when the line was read and at each check, with
  the same checks and helper run (the helper through `hc exec -i --json --on <machine>`, the answer on
  stdin only); every other command for it gets `other_machine`, also `request.respond` on any other
  request.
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
  That answer does not say that `hc send`, `hc interrupt` or `hc keys` ran: the command can still have been
  checking the session file or the terminal. The bridge ends the `hc` of that command; this does not
  prove what the core did, and a text or a key that the core already typed or pressed stays.
- A command with no `command.result` before `exit` was not run. The exception is a connection whose
  last lines were lost (see `exit`): there the reader cannot know it.

| `type` | Fields | What it does |
| --- | --- | --- |
| `prompt.send` | `id`, `text` (string, at most 60,000 bytes in UTF-8) | Types `text` into the agent and presses its submit key (`hc send`): Enter, unless the template of the terminal names another key. It sends with conditions that the core checks again as typing starts: the state of a new read (`idle`, `working` or `done`), the app of the agent and the record `desktop-chat` of the session. `accepted`, with `reason` null: the core gave its receipt, so the text went in. The receipt says that the agent started working, or that the core does not know it (an agent that reports no state). |
| `question.answer` | `id`, `item`, `answers` | Answers the open question of the session. For Claude Code text, see "Claude Code question text" below. The following rules apply to labels alone. `item` is the `item` of its `question.open`. `answers` holds one object for each question: `question_index` (the place in `questions`, from 0) and `selected` (an array of option labels; exactly one for a single-select question, at least one for a multi-select question). The bridge builds the keys itself from the labels (the digits of the options, and Tab or Enter to submit, never Esc) and presses each key with its own `hc keys`. Before the first key it claims the question for all bridge processes of the user (see "One answer per question"). Directly before each key it reads the terminal again (`hc get`: the same process in front, still the agent, the same terminal instance and session, `blocked` with the kind `question`), reads the screen (`hc read`: the question of the item at the step of that key, see "Screen checks"), and checks the session file again (its size on disk now is the part that the stream read; the item is still the newest open question of its turn in the session). As each key goes out, the core checks its own conditions (see "What the core checks"). `accepted`, with `reason` null: each key got a receipt of the core, and the same session (no new `session.ready`, the same file) showed `question.answered` with the state `answered` for `item` in its turn within 15 seconds after the last key (the time when the stream wrote that line counts, not the time when the bridge looked). Proven live through the bridge on Claude Code 2.1.337: one single-select question, one multi-select question, and two streams that answered one item at the same moment. On Claude Code 2.1.339: one single-select question, one multi-select question, and 3 questions with a multi-select question in the middle. Pi is refused (see the reason `the bridge cannot read the key bindings of Pi`). Not supported: Pi, the agent agy, a question with more than 9 options, more than 12 questions, and a skipped question. |
| `turn.stop` | `id` | Presses the stop key of the agent (`hc interrupt`), only when a new read of the terminal shows the state `working` and the record of the session of the stream. `accepted`: the receipt of the core names the key that went out, and `reason` is what the core saw after it: `stopped`, `still_working`, `exited` or `unknown`. The core has no condition for this key: a change between the read and the key is not caught. |
| `request.respond` | `id`, `request_id`, `session`, `decision`, `answers` (frame limit: 16,384 bytes) | Answers an open `request.open` of the stream. A non-null `message` is refused. A `permission` request gets `method: "hook"` and `respond: {"decisions":["accept","decline"],"free_text":false}` only on a sendable Claude Code terminal when its spool record is `pending`, not expired on the host clock, has `expires_at`, and `arg_truncated: false` (records without `expires_at` stay `method: "terminal"`). For `permission` (`method: "hook"`), the bridge re-checks the session, open request, expiry, session file, and a new `hc get` (`blocked` with kind `permission`), then runs `request-answer.py` once with `{"v":1,"id":...,"session":...,"terminal":...,"decision":...}` on stdin (<= 4,096 bytes; local `python3 -I <helper>`, remote `hc exec -i --json --on <machine> -- python3 -I -c <source>`). Never logs answers or decisions and never retries. `accepted` with `confirmed:true` gives `accepted`; `confirmed:false` or any timeout/lost link/unparsable reply gives `unconfirmed`; `stale`, `replayed`, `unknown`, `invalid`, or a helper that never started gives `refused`. For a Claude Code question with `method: "hook"`, see "Claude Code question text". For `question` (`method: "keys"`), maps `request_id` to its `question.open` item and runs `question.answer` with the same `answers` and checks. A Pi `question` gets `method: "hook"`, `respond: {"decisions":["accept"],"free_text":true}`, `expires_at: null` and `item` (the `item` of its `question.open`) when the stream can send (for a Pi `coordinator` on another machine, whose stream is read-only: when a read verified its session, until the terminal ends), the live `desktop-chat` record of the terminal names the session, and the record of `pi-requests.js` (`docs/fixtures/chat-requests/question-record-pi.json`) of this terminal, verified session and running question call is pending and its lease has not passed; the earlier `method: "terminal"` request of the same question (the line of the call or of the blocked state) closes with `superseded` (`docs/fixtures/chat-requests/request-open-question-pi.json`). When the live record no longer names the session (the stream still reads it), the line goes back to `method: "terminal"` at the terminal update that shows it, with the same `id` and lease, with no wait for a read of the session or of the spool, also while those reads fail. A later `request.open` with the same `id` replaces the whole open request, also `method` and `respond`, with no `request.closed` between them. For it, `decision` is `accept` only and `answers` holds one object for each question: `question_index`, `selected` (labels of that question, no repeat) and `custom_text` (null or a typed answer of at most 2,000 characters, not blank; new line and tab pass, each other control character, DEL, C1 and a lone surrogate are refused). A single-select question takes one label or `custom_text`, not both; a multi-select question takes labels, `custom_text` or both. The bridge checks them against the `questions` of the line, then checks again directly before the helper: the session file, a new `hc get` (the same terminal instance, process and session, `blocked` with kind `question`), the open line, the lease of its record and the open question of its call. Then it runs `request-answer.py` once with `{"v":1,"id":...,"session":...,"terminal":...,"decision":"accept","answers":[...]}` on stdin (<= 16,384 bytes; `docs/fixtures/chat-requests/question-answer-pi.json`). Never a key, never a retry. `accepted` with `confirmed:true` (the publisher applied the answer) gives `accepted`; `not_applied` with a receipt code, `stale`, `replayed`, `unknown` or `invalid` gives `refused`; `confirmed:false`, no reply, a bad reply or a lost link gives `unconfirmed`. `question.answer` still refuses Pi. `auth`, `method: "terminal"`, unknown, or closed requests are refused without running any helper. |

### Claude Code question text

The fixtures below are in `docs/fixtures/chat-requests/`.

- `question-input-claude.json` shows a sanitized `PermissionRequest`. It has a prompt ID,
  not a tool call ID. The hook reads at most the last 4 MiB of the named session file.
  It needs the current prompt, one outstanding `AskUserQuestion` and the exact tool input.
  The ID in `question-record-claude.json` uses the first 32 hex digits of SHA-256 over
  compact UTF-8 JSON `["claude",terminal,session,prompt_id,tool_call_id]` plus LF.
  Duplicate hooks contend for one file. A later call in that prompt has its own tool ID.
- `list` and `stream` match the bare terminal, verified session, tool ID and questions.
  A sendable terminal with that live session, blocked on the question, gets
  `request-open-question-claude.json` only for a pending record with time left.
  The host clock sets the lease. Read time shortens it. The hook waits up to 600 seconds.
  After expiry, the stream closes the hook request. The question can still use guarded
  keys or the terminal, not bridge text. A read failure does not authorize text.
- Send `request-respond-question-claude.json` or use `question.answer` with the same
  `answers` and the open `item`. Labels alone still use keys, even with `method: "hook"`.
  Any non-null `custom_text` sends the whole answer through the hook, never as keys.
  The Pi text and selection rules above apply. The bridge checks the session file up
  to its exact size, the foreground process, terminal, blocked kind, open call and lease.
  Keys and text share the same claim. No automatic retry follows a send.
- `question-answer-claude.json` shows the helper input. It adds `agent: "claude"` and
  `tool_call_id` to the Pi form. Both use the 16,384-byte helper limit including LF,
  so the same file checks and remote transport apply. The command limit applies separately.
  The helper requires `question-receipt-claude.json`: the entire input plus
  `type: "question.receipt"`. This proves consumption, not delivery.
- The hook returns `allow` with `updatedInput.questions` unchanged. It joins each
  answer's labels in the given order and optional text with `, ` for
  `updatedInput.answers[question]`. The sending stream needs the matching receipt
  and the same session's successful result for that call within 15 seconds of the helper reply.
  It checks `permissionDecision.source` equals `hook` and compares the raw
  `toolUseResult.answers` map exactly, including spaces. A different value or terminal source
  gives `unconfirmed` (`the agent did not take the answer`), never `accepted`.
  A closed request gets `refused`. Missing proof stays `unconfirmed`.

### Command binding

The commands act only on a stream with `can_send` true in its last `hello`. The bridge binds each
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
- The session file on disk, read through one open file (or, on another machine, by one fresh
  verify-only read through `hc exec --on <machine>` with fixed program text and the session path
  that the stream's own reader found; no command text reaches `hc exec`), is the same file, is not
  shorter than the part that the bridge read (and equal to that size before each key of
  `question.answer`), and starts with the same bytes up to the line that names the session, as the
  reader checked them. An append keeps these bytes. If that remote verify read fails or times out,
  the command is refused (`the session file cannot be read`) and the stream goes on.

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
| `the stream is read-only` | all | `can_send` of the last `hello` is false when the command runs (on this machine, or on a remote Claude Code `coordinator` whose session file is not verified). |
| `other_machine` | all | The terminal is on another machine and is not a Claude Code `coordinator` (or its `skill.role` is no longer `coordinator`). A Pi `coordinator` passes only for `request.respond` on a Pi question `hook` request. The chat bridge sends nothing to it and makes no claim. |
| `the command came before this session was ready` | all | When the bridge read the line, the stream showed no session after its `session.ready`, or at a check of the command, up to the moment before the text or the key, the stream shows another session than then. |
| `the session is not ready` | all | The session file of the session of the command started again or was replaced after the command came, and its next `session.ready` has not come yet. |
| `the session file cannot be read` | all | No session file of the session is known yet (a record can name a session before its agent writes the file), or the verify-only check of the file before the command (or before a key on another machine) failed or timed out. |
| `the session file changed` | all | The check of the file before the command, or the last check before the text or the key, found another file in its place, no file, a file that it cannot read, a file that is shorter than the part that the bridge read, a file whose first lines up to the session line are not the ones that the reader checked (for example another session header), or a file that the reader found only by a guess. Also when the stream read the file again from its start (a new `session.ready`) after the command came, or found its session file only after the command came. The reason does not prove that the file changed: only that the bridge cannot show that it is the same. |
| `the terminal cannot be read` | all | The new read of the terminal failed, or it gave another terminal. |
| `the terminal has ended` | all | The new read shows that the terminal has ended. |
| `the record names another session` | all | The record `desktop-chat` of the new read names another session than the command, names it for another app than the agent of the stream, or is missing. Also when the stream shows such a change of the record, with the same process in front, after the command came. |
| `the agent is blocked` | `prompt.send` | The agent waits for an answer in the terminal (a question, a permission, a login). A prompt must not answer it. |
| `the agent is not working` | `turn.stop` | The state of the new read is not `working` (no turn runs), or its report names no app, or an app of another kind of agent than the record. (A Pi can report `pi-bolt` while its record says `pi`: that is the same kind.) |
| `the agent takes no prompt now` | `prompt.send` | Another rule of a send says no: the agent reports no state, the state `error` or no app; the process in front does not show itself as the agent (another program, or no process); the new read shows another terminal instance or process in front than the stream showed when the bridge read the command; the stream saw the process in front change after it read the command; or the new read gives other or unusable session data (for example another session path in the record). |
| `another process runs in the terminal` | `turn.stop`, `question.answer` | The process in front does not show itself as the agent (another program, or no process); the new read shows another terminal instance or process in front than the stream showed when the bridge read the command; the stream saw the process in front change after it read the command; or the new read gives other or unusable session data (for example another session path in the record). |
| `the agent changed before the text went in` | `prompt.send` | As typing started, the core found that a condition was no longer true (the state, the app or the record). |
| `the agent's input holds a draft` | `prompt.send`, `question.answer` | The core typed nothing: text that `hc type` typed waits in the input of the agent, and nobody sent or released it. |
| `hc cannot check the send conditions` | `prompt.send` | `hc send` ended with a usage error (exit code 2), before it asked the core. Send conditions exist only in a current tenant-herdr-core; on another core, send in the terminal. |
| `the core cannot check the send conditions` | `prompt.send` | The core has no conditions for `hc send`: update tenant-herdr-core. On another core, send in the terminal. |
| `the core refused the send` | `prompt.send` | Another answer that proves that nothing was typed: a refusal of the core before typing (for example a `blocked` agent), or a check of the send helper before it runs `hc`. |
| `the core refused the stop` | `turn.stop` | A refusal of the core that it gives only before the key: the terminal is not found or has finished, the time is not valid, or text that `hc type` typed waits in the input. |
| `no item` | `question.answer` | `item` is missing, or is no text that is not empty. |
| `no answers` | `question.answer`, `request.respond` | `answers` is missing, is no array, or is empty. |
| `custom text is not supported` | `question.answer` | A typed answer has no matching live Claude Code question hook. The bridge never sends free text as keys. |
| `no such question` | `question.answer`, `request.respond` | An answer is no object, or its `question_index` is no whole number of a question of the item. |
| `a question has two answers` | `question.answer`, `request.respond` | Two answers name the same `question_index`. |
| `a label is not an option of the question` | `question.answer`, `request.respond` | A label in `selected` is no text, or is not the exact `label` of an option of that question. |
| `a single-select question needs exactly one label` | `question.answer`, `request.respond` | `selected` of a single-select question is no array, or holds no label or more than one. For a hook answer: one label or `custom_text`, not both and not none. |
| `a multi-select question needs at least one label` | `question.answer`, `request.respond` | `selected` of a multi-select question is no array, or is empty. For a hook answer: no label and no `custom_text`. |
| `a label is given twice` | `question.answer`, `request.respond` | A label of a hook answer appears twice in `selected`. |
| `the typed answer is not valid` | `question.answer`, `request.respond` | `custom_text` of a hook answer is no string, is blank, has more than 2,000 characters, or holds a control character other than new line and tab, DEL, a C1 character or a lone surrogate. Nothing is cut. |
| `a question has no answer` | `question.answer`, `request.respond` | A question of the item has no answer. The bridge does not skip a question. |
| `this question must be answered in the terminal` | `question.answer` | The agent or the form has no proven key path: agy, a question with no option or with more than 9 options, more than 12 questions, or two options with the same label. |
| `the item is not the open question` | `question.answer` | The stream showed no `question.open` for `item` in this session, or that question is not the newest call of the last turn that waits for its result (for example a permission prompt or a login with no question item). |
| `the question is already answered` | `question.answer` | The stream showed `question.answered` for `item`. |
| `an answer to this question was already sent` | `question.answer` | Another `question.answer` of any bridge process of this user claimed `item` of this terminal instance and session, and did not prove that no key went out. A second answer is never sent while the claim lasts (10 minutes). |
| `the bridge cannot keep a claim for the answer` | `question.answer` | The bridge cannot make its claim file: no private folder for claims (see "One answer per question"). No key went out. |
| `the bridge cannot read the key bindings of Pi` | `question.answer` | The agent is Pi. Its question UI (`@juicesharp/rpiv-ask-user-question`) checks the key bindings of Pi and its own `notesKey` and `collapseKey` before the digit of an option, so a user binding can give a digit another action. Pi reads them at its start from the files of its own profile (`PI_CODING_AGENT_DIR`, `XDG_CONFIG_HOME`), which the bridge cannot read safely. |
| `the agent is not blocked` | `question.answer` | The state of the new read is not `blocked`. |
| `the agent waits for something other than a question` | `question.answer`, `request.respond` | The new read is `blocked`, but its kind is not `question` (a permission, a login). |
| `the session has lines that the stream did not read yet` | `question.answer` | Directly before the first key, the session file on disk is longer than the part that the stream read: the question can already have its answer there. Send again after the stream reads it. |
| `The terminal view is scrolled up. Scroll it to the bottom, then send again.` | `question.answer` | Directly before the first key, the screen shows a scrolled-up full-screen viewport (`reason_code`: `screen_scrolled`) and still fails after one guarded `ctrl+end` scroll-to-bottom key. Zero answer keys went out. |
| `The cursor in the terminal is not on option 1. Move it back, then send again.` | `question.answer` | Directly before the first key, the dialog cursor is not on option 1 (including on `Type something else`; `reason_code`: `screen_cursor_moved`). No key went out. |
| `A typed answer is open in the terminal.` | `question.answer` | Directly before the first key, the custom-answer row holds a draft or an open custom-answer editor (`reason_code`: `screen_other_modified`). No key went out. |
| `The transcript view (ctrl+o) is open in the terminal.` | `question.answer` | Directly before the first key, Claude Code's detailed transcript view (`ctrl+o`) covers the dialog (`reason_code`: `screen_transcript_open`). No key went out. |
| `The terminal dialog is already at the Submit step.` | `question.answer` | Directly before the first key, the terminal already shows the Review or Submit step (`reason_code`: `screen_review_active`). No key went out. |
| `A box is already checked in the terminal.` | `question.answer` | Directly before the first key, a multi-select checkbox is already checked (`reason_code`: `screen_checked_box`). No key went out. |
| `The terminal dialog is past its start.` | `question.answer` | Directly before the first key, the terminal shows another question of the call or an already-answered question (`reason_code`: `screen_wrong_question` or `screen_question_answered`). No key went out. |
| `Could not read the terminal screen.` | `question.answer` | Directly before the first key, `hc read --json --lines 0` failed or returned an incomplete, empty, or invalid screen (`reason_code`: `screen_unreadable`, `screen_invalid_json`, `screen_incomplete`, `screen_not_exact`, `screen_empty`, `screen_control_chars`, or `screen_read_error`). No key went out. |
| `the terminal does not show the question as expected` | `question.answer` | Directly before the first key, the screen of the terminal (`hc read`) failed the screen check with any other fixed code (`screen_unrecognized`, `screen_tab_mismatch`, `screen_question_mismatch`, `screen_option_mismatch`, etc.; see "Screen checks"). No key went out. |
| `the agent changed before the key went` | `question.answer` | The new read of the terminal directly before the first key gave other key conditions, or failed; or as the first key went out, the core found that a condition was no longer true (blocked with the kind `question`, the app or the record). No key went out. |
| `hc cannot check the key conditions` | `question.answer` | `hc keys` ended with a usage error (exit code 2). Key conditions exist only in a current tenant-herdr-core; on another core, answer in the terminal. |
| `the core cannot check the key conditions` | `question.answer` | The core has no conditions for `hc keys`: update tenant-herdr-core. On another core, answer in the terminal. |
| `the core refused the keys` | `question.answer` | The core refused the first key as not valid. No key went out. |
| `no request_id` | `request.respond` | `request_id` is missing or invalid. |
| `unsupported request version` | `request.respond` | `v` is present and not `1`. |
| `permission message is not supported` | `request.respond` | `message` is present and not null. |
| `wrong session` | `request.respond` | `session` is missing or does not match the bound session. |
| `the request is not open` | `request.respond` | `request_id` is unknown, closed, or not `pending`. |
| `this request must be answered in the terminal` | `request.respond` | The request is `auth`, has `method: "terminal"`, or uses no supported method. |
| `unsupported decision` | `request.respond` | `decision` is not `accept` or `decline` (permission), or is not `accept` (question). |
| `permission requests do not take answers` | `request.respond` | `answers` is non-empty on a permission request. |
| `the request has expired` | `request.respond` | The permission request expired on the host clock, or the question record's lease passed. |
| `the agent waits for something other than a permission` | `request.respond` | The new `hc get` is `blocked` with a kind other than `permission`. |
| `the request is no longer pending` | `request.respond` | The helper reported `stale` (closed or expired). |
| `an answer to this request was already sent` | `request.respond` | The helper reported `replayed` (already claimed). |
| `the request was not found in the spool` | `request.respond` | The helper reported `unknown`. |
| `the permission response is not valid` | `request.respond` | The helper reported `invalid` (or rejected the fields). |
| `the permission helper could not start` | `request.respond` | The helper binary or script could not start; nothing reached the spool. |
| `the agent did not take the answer` | `request.respond` | Pi question: the helper reported `not_applied`. The publisher wrote a receipt `applied: false` (for example the dialog closed, the answer did not fit it, or the lease of the record ended before the publisher took the answer: `not_found`) and closed the record; the question stays in the terminal. |
| `the chat bridge ends` | all | The end of the bridge started before the command acted. |
| `id is not a safe integer` | each line | Its `id` is a number that is not a whole number from -9007199254740991 to 9007199254740991. A reader that reads JSON numbers as floating-point numbers could get it back as another number. The answer has `id` null. |

`unconfirmed` means that the command can have taken effect. Look at the terminal before you send again:

| `reason` | Why |
| --- | --- |
| `the core gave no receipt` | `hc send`, `hc interrupt` or the first `hc keys` failed, gave no answer or no full receipt that the bridge knows, or ran longer than 30 seconds. A receipt of a stop needs a known word and the key, with no error. A receipt of a key is exit 0 with the JSON object of `terminal.keys`, `{"status": <text or null>, "turn": <whole number>}`, both fields present; exit 0 with no such object counts as no receipt, and the answer stops (the key can have gone out). The text of an error is no receipt, whatever it says. The answer `unavailable` counts here too: the core also gives it after the text or the key went out, when it cannot save its list of terminals in time. |
| `the answer stopped after some keys` | `question.answer` only: some keys went out, then a check before the next key (the terminal, the screen, the session file or the item) or the core stopped the rest, or a later key got no receipt. The question can be half answered: finish it in the terminal. |
| `the session changed before the answer showed` | `question.answer` or `request.respond`: the bridge sent the keys or confirmed the Claude Code hook receipt. Before the answer appeared, the stream changed sessions, read the file again from its start (a new `session.ready`), or found another file. An answer to an item with the same ID in the new session does not count. |
| `the session shows no answer in time` | `question.answer` or `request.respond`: the bridge sent the keys or confirmed the Claude Code hook receipt. The stream showed no `question.answered` with the state `answered` for the item within 15 seconds (or it showed the state `cancelled`). A line written after the 15 seconds does not count, also when the bridge sees it late. |
| `the agent did not start working` | The receipt of the core (`started: false`) says that it typed the text, but the agent did not report `working` within a few seconds. Only a receipt gives this reason. |
| `the hook gave no receipt` | `request.respond` or a typed `question.answer`: the helper claimed the answer (`accepted`), but saw no receipt of the hook or of the Pi publisher within 2 seconds (`confirmed: false`). |
| `the permission helper gave no valid reply` | `request.respond` or a typed `question.answer`: the helper timed out, lost the remote link, exited non-zero without JSON, or printed unparsable output. The claim may have happened; do not retry. |
| `the chat bridge ends` | The command had not finished when the end of the bridge started: it can still have been checking, or its `hc send`, `hc interrupt` or `hc keys` can have run. |
| `The chat bridge failed. Its standard error names the cause.` | A failure of the bridge. |

No text of an error of the core goes into the stream: each `reason` is one of these fixed texts.

### `question.answer`: the checks in detail

#### One answer per question

Before the first key, the bridge makes a claim file with an exclusive create (mode 0600) in one
folder for every process of the user, whatever its `XDG_RUNTIME_DIR`, `TMPDIR`, `HOME` or login
state: `<home>/.local/state/herdr-app-claims/question-claims/`, with the home from the user
database. The bridge makes the folder and its parent with mode 0700 when they are missing. Each of
the two must be a folder of the user that is no link and has no group or other bits (mode 0700 or
less); else no key goes out (`the bridge cannot keep a claim for the answer`). With hard links, the
claim file and each takeover mark are never visible without their contents: the bridge writes a
private temporary file, then makes a hard link with the final name, which fails when that name
exists. On a file system without hard links (the link fails with `EPERM`, `ENOTSUP`, `EOPNOTSUPP`
or `ENOSYS`), the bridge falls back to an exclusive create of the final name (mode 0600) and then
writes it. With that fallback, a claim file or takeover mark can be visible empty for a moment, and
a young file that is empty or cannot be read holds; if the process crashes at that point, the item
waits until the claim or mark ages out (10 minutes), and no key goes out. The name is a hash of the
terminal instance, the session (its ID, path and file) and the item. While the claim holds, a second
answer of the same item, from this stream, another stream or a stream after a reconnect, finds the
file and sends no key. The claim stays after a partial or uncertain send. It goes only when a
refusal proves that no key went out (a check before the first key, or a refusal of the core of the
first key). A claim that is at least 10 minutes old is stale: one later answer takes it over. A
taker first makes a takeover mark with an exclusive create, with its PID and, when Linux `/proc` is
readable, the start time of its process. A mark stops holding when it is at least 10 minutes old, or
when the bridge detects that its process is gone or can verify a different start time (from Linux
`/proc`): the next taker makes the next mark, with no limit on their number. Without a readable
start time, a reused PID can keep a young mark holding until it ages out. A young mark that cannot
be read holds. No mark is removed. So once its mark has contents and the bridge detects that its
process is gone (or verifies a different start time), a taker that exits between its mark and the
takeover does not block the item, and two live takers never share one mark; with the
exclusive-create fallback, a crash before the mark is written leaves an empty mark that delays
recovery up to 10 minutes (no key goes out during that wait). When no key went out, the owner checks
ownership (the same inode and token) before it moves the claim file aside to a private name: an
owner that already lost its claim leaves the file alone. After the move, it checks the moved file
again (inode and token) and attempts to restore a replacement claim with a hard link before it
removes the private name; if that restore link fails (for example on a file system without hard
links, or because another claim took the path), the replacement can be lost. Known limit: a takeover
between the ownership check and the move needs a claim that is at least 10 minutes old at that
moment. The claim file holds a random token. Directly before each key the owner checks that the
claim file is still its own (the same inode and token); after a takeover, the old owner stops when
its next ownership check detects the takeover (`an answer to this question was already sent`). A key
that already passed the last check before the takeover can still go (the core keeps its own checks). The question
card of the chat view does not use the claim: the mods of the app have no file access of their own
(they read files only through `host.js`), so a claim there needs a new helper program. A card answer
and a bridge answer at the same moment are not excluded by a claim; the screen check before each key
narrows that case.

#### Screen checks

Directly before each key, the bridge reads the screen (`hc read --json --lines 0`) up to 3 times, 100
ms apart, and needs the screen of that step:

| Key | The screen before it |
| --- | --- |
| The first key of a question | The question of the item at its start: its text, its options in order, the row `Type something` untouched, the cursor on option 1, no box checked, no answer mark, the tab bar (Claude Code: `☐ <header>` alone for one single-select question; else `← ☐ ... ✔ Submit →` with the questions before it marked). Claude Code 2.1.339, 2.1.346 and 2.1.352 draw the dialog in another form, the Ask form (below). |
| A later digit, or Tab, of a multi-select question | The same question with exactly the boxes of the digits before it checked, its tab marked, and the cursor on an option row (not on `Type something`, which is a text field). The row below `Type something` is `Next` in a call of several questions, `Submit` for one question; on the last question of several, Claude Code 2.1.337 shows `Submit` and an earlier recording shows `Next`: both match. Claude Code 2.1.339, 2.1.346 and 2.1.352 show `Next` on each question of several, also the last. |
| The last Enter | The Review step with the summary of all picks and the cursor on `1. Submit answers`. Claude Code 2.1.339, 2.1.346 and 2.1.352 have no Review step for one multi-select question: Tab puts the cursor on its `Submit` row. That screen must show exactly the boxes of the picks checked. |

An open custom-answer field (the cursor on its row, or a draft in it), detailed transcript view
(`ctrl+o`), a notes line, another dialog step, another program, a hidden dialog, or a screen that
cannot be read gives no match: no answer keys go out (`refused` before the first key, `unconfirmed`
after it). Each failed screen check maps its fixed `verifyQuestionScreenRead` enum code to one plain
sentence in `command.result.reason`, includes that fixed code (never screen text) in
`command.result.reason_code`, and writes one diagnostic line to standard error of the bridge
(`chat-bridge: question.answer screen check failed terminal=... key=... step=... code=... recovered=...`).
Not checked: the key bindings of Claude Code (`~/.claude/keybindings.json`); a binding that gives a
digit of the question dialog another action is not caught.

The Ask form of Claude Code 2.1.339, 2.1.346 and 2.1.352 differs from the older form in these parts:

- Below the last rule: `Ask · <header>` for one question. For several questions, the tab bar
  `Ask  <h1>   <h2>   Submit`, with ` ✔` after each answered header. A checked box marks the header
  of its own question too. A narrow terminal puts the tab bar on more lines (4 headers of 12
  characters take 2 lines at 70 columns). The check reads up to 4 lines of it as one line. In plan
  mode (`--permission-mode plan`, recorded on Claude Code 2.1.352), one `  Planning: <path>` line
  (wrapping onto up to 4 contiguous 2-space-indented lines in narrow terminals such as 70 or 46
  columns, ending in `.md`) and exactly one blank line appear immediately below the last rule and
  above `Ask · <header>` or the tab bar (omitted on the multi-question Review step). The check
  accepts that optional plan-mode header block and nothing else in that place; scrolled-up
  `ctrl+end` recovery works the same in plan mode, and Claude Code's plan approval dialog
  (`ExitPlanMode`, "Would you like to proceed?") is never treated as a question and gets no key.
- No rule below the options, and no `Chat about this` row. The custom row is `Type something else`.
- The Review step of several questions has no `Review your answers` heading. It shows one row
  `<header>:  <answer>` for each question in order, then `❯ 1. Submit answers`, `2. Cancel` and the
  footer. A long answer goes on in the rows below its row. Each answer must be the exact text of its
  pick (the labels of a multi-select question in option order, joined with `, `).
- The footer is the last line and names the step. Claude Code 2.1.346 and 2.1.352 write the key names
  of each footer in lower case. A step accepts only its footer of 2.1.339 or its footer of
  2.1.346/2.1.352, exactly; a footer that mixes the two spellings (`Enter to select · esc to cancel`)
  does not match:

| Step | Footer of 2.1.339 | Footer of 2.1.346 and 2.1.352 |
| --- | --- | --- |
| One single-select question | `↑/↓ to navigate · Enter to select · Esc to cancel` | `↑/↓ to navigate · enter to select · esc to cancel` |
| One multi-select question | `↑/↓ to navigate · Space to toggle · Esc to cancel` | `↑/↓ to navigate · space to toggle · esc to cancel` |
| Its `Submit` row (the last Enter) | `↑/↓ to navigate · Enter to confirm · Esc to cancel` | `↑/↓ to navigate · enter to confirm · esc to cancel` |
| A single-select question of several, and the Review step | `↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel` | `↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel` |
| A multi-select question of several | `↑/↓ to navigate · ←/→ to switch · Space to toggle · Esc to cancel` | `↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel` |

In a terminal narrower than the whole footer (67 cells with its indent for several questions, 51 or 52
for one), Claude Code 2.1.346 and 2.1.352 cut the footer from the front: first `↑/↓ to navigate · `,
then `←/→ to switch · `. The hint of the step and `esc to cancel` stay. Each step also accepts the cut
footers of its row, exactly and only in lower case (no narrow 2.1.339 screen is recorded):

| Step | Cut footers of 2.1.346 and 2.1.352 |
| --- | --- |
| One single-select question | `enter to select · esc to cancel` |
| One multi-select question | `space to toggle · esc to cancel` |
| Its `Submit` row (the last Enter) | `enter to confirm · esc to cancel` |
| A single-select question of several, and the Review step | `←/→ to switch · enter to select · esc to cancel` (64 columns), `enter to select · esc to cancel` (46 and 40 columns) |
| A multi-select question of several | `←/→ to switch · space to toggle · esc to cancel` (64 columns), `space to toggle · esc to cancel` (46 and 40 columns) |

A cut footer is the same text on more than one step; the check takes the step from the question and
its picks, and the tab bar or the header and the rows above the footer must match that step. A
screen with a footer that starts with `↑/↓ to navigate`, with a cut footer above, with an open
custom-answer footer, or with the exact scrolled-up footer below is checked only in the Ask form;
any other screen only in the older form. So a mix of the parts of the two forms does not match. An
open custom-answer field shows another footer (`Enter to confirm · ctrl+g to edit in nano · Esc to
cancel`, or `Enter to submit · ...` for one single-select question; on 2.1.346 and 2.1.352 `enter to
submit · ctrl+g to edit in nano · esc to cancel`, `enter to confirm · ctrl+g to edit in nano · esc
to cancel`, or with `↑/↓ to navigate · ` in front in a wide terminal) and never matches: when the
dialog rows match, an untouched focused `Type something else` row reports `screen_cursor_moved`, and
a typed draft reports `screen_other_modified`. Detailed transcript view (`ctrl+o`, footer starting
with `dialog waiting · Showing detailed transcript`) never matches and reports
`screen_transcript_open`. In full-screen mode, a viewport scrolled up even one notch replaces the
footer with `Waiting for your answer (ctrl+end) ↓`; a digit pressed there only scrolls back down
without selecting an option. When the last non-blank line is exactly `Waiting for your answer
(ctrl+end) ↓` and every dialog row required for the step is otherwise in place, the verifier returns
`screen_scrolled`. Before the first answer key of a Claude Code call, the sender recovers once by
sending `ctrl+end` (kept outside the answer-key allowlist and sent with the same core conditions
`--if-blocked question --if-app claude-code --if-record desktop-chat=<session>` after re-checking
the terminal, claim, and session file), then reads the screen again and continues only if the full
screen check now passes. If the second read still fails, no answer key goes out, the claim is
released, and the command is refused with the resulting reason and `reason_code` (`screen_scrolled`
when still scrolled up). No other failed screen check (including a scrolled-up screen with a moved
cursor, checked box, missing dialog rows, or partial narrow-terminal overlay) ever sends a recovery
key.

The recorded screens of these checks are files in `docs/fixtures/question-screens/`, named
`<harness>-<version>-<form>-<step>-<case>.json` (version `none` for a made-up screen): one screen of
a dialog at one step of the key plan of its question. Each file holds `question` (the `questions`
of the call), `picks`, `keys` (the key plan of the picks), `step`, `expect` (`{"ok": true}`, or
`{"ok": false, "code": <reason>}`) and `read` (the object of `hc read --json --lines 0`), with
`version` and `columns` of the recording (null when not recorded) and `origin`. `form` gives the
recorded order of a complete form, a dialog recorded before each key of its key plan:
`{"name": <the file name before the step, for example claude-2.1.346-two-mixed-c70>, "index": <the
place of the screen, from 0>, "count": <the screens of the form>}`. `form` is null in each other file (a refused screen, or a form not recorded
at each step). The bridge checks the screen before key `index` at step `index`, so the order
matters. A test of `mods-local/_lib/test/question-keys.test.js` checks the verdict and the key plan
of each file; another test checks each complete form: the `step` values of its files in `index`
order are the steps of the key plan in order, and each screen passes at its own `index`.
`MANIFEST.json` holds the SHA-256 of each file: `node scripts/question-screens.mjs --check` compares
the folder with it, and `--update` writes it again after a new recording. A recording holds no host
name, personal path or real project name.

#### What the core checks

`hc keys --if-blocked question --if-app <app> --if-record desktop-chat=<session>` (herdr-core 0.1.22):
the core checks these conditions once, under its lock, as the key goes out after its quiet pause, and
refuses an unreadable foreground or a shell in front (Unix). It does not check the item, the question,
the step of the dialog, the screen, the session file, or the exact process of the bridge's read. Its
quiet pause lets the terminal change after the bridge's last check. The core turn is not compared
between keys: the core counts a turn each time a report leaves `working`, and Claude Code 2.1.337
reports `working` for a moment after a key of the question.

#### What remains

The checks narrow the window between the bridge's last check and the key; they do not close it. When
someone answers the same question in the terminal at the same instant, the digit of the bridge can
reach the next question or another screen. For a remote `coordinator` on another machine, no
cross-machine claim lock exists either: the remote desktop chat or a terminal user on that machine
can answer the same question at the same moment, while the core conditions on each key and the
screen check before each key limit the damage. Version 1 accepts this window, also for remote
coordinators; the core gets no new guard for it now.

#### Versions

Proven through the bridge: Claude Code 2.1.337, 2.1.339, 2.1.346 and 2.1.352. On 2.1.352
(2026-12-17, an isolated core, full-screen mode, 188 columns), one single-select question with long
descriptions and a call of 3 mixed questions (single, multi, single) each got its answer; with the
viewport scrolled up one mouse-wheel notch (`Waiting for your answer (ctrl+end) ↓`), the bridge sent
`ctrl+end` once, verified the restored dialog, sent option `1`, and returned `accepted` with option 1
answered; with the cursor moved to `4. Type something else`, the bridge refused with `The cursor in
the terminal is not on option 1. Move it back, then send again.` (`reason_code`:
`screen_cursor_moved`), logged one diagnostic line on stderr, and sent zero keys. Live probes on
2.1.352 proved that `ctrl+end` only scrolls back to the bottom (at bottom, after wheel-up, after
PageUp, on multi-select, and even with the cursor on `Type something else`: it picks no option,
types nothing, and leaves the dialog open). Real 2.1.352 screens match the 2.1.346 Ask form and
footers with no difference: one single-select question at 188, 70, 64 and 46 columns, one
multi-select question at 70 and 46 columns, and 3 mixed questions at 188, 70, 64 and 46 columns. In
plan mode (`--permission-mode plan`, 2026-12-18, isolated core, full-screen mode, 188 columns), the
bridge accepted a single-select answer (choosing option 2), recovered and accepted a scrolled-up
plan-mode single-select answer via one `ctrl+end`, and refused a moved-cursor plan-mode screen with
`screen_cursor_moved` and zero keys; real plan-mode screens at 188, 70 and 46 columns (including
wrapped `Planning:` paths and the 3-question mixed call with Review) pass, while recorded
`ExitPlanMode` plan approval screens at 188 and 46 columns are refused with zero keys. On 2.1.346 (2026-12-13, a
sandbox core, full-screen mode), a call of 3 single-select questions with long texts got its answers
at 182 columns and, with the cut footer, at 64 columns. Before the cut footers were in the check,
the bridge refused that call at 64 columns with `the terminal does not show the question as
expected` and sent no key. Real screens of each step match their checks: 3 questions at 64 columns,
2 questions at 64, 46 and 40 columns, one question at 46 columns. At 52 columns an option label of
that call takes 2 lines, and the check refuses the screen. On 2.1.346 (2026-12-12, a 70-column
terminal), real screens of each step of
one single-select question, one multi-select question and a call of 2 questions (single-select, then
multi-select) match their checks. Its only change from 2.1.339 in these screens is the footer, with
the key names in lower case. On 2.1.339 (2026-12-07, a sandbox
core, a 70-column terminal): one single-select question, one multi-select question, and a call of 3
questions with a multi-select question in the middle each got its answer; with the cursor moved
before the answer, the bridge refused it and sent no key. Real 2.1.339 screens of each step of
calls of 1, 2, 3 and 4 questions match their checks, also a tab bar on 2 lines and a long Review
answer on 3 lines. The chat view's card was proven on Claude Code 2.1.333 and on Pi 1.7.0 with `@juicesharp/rpiv-ask-user-question` 2.16.0 (the source names it
"Pi-Bolt 1.7.0"). `pi --version` on this machine prints `1.7.0 (Pi-Bolt 1.4.0, linux-x64, JIT off)`:
Pi 1.7.0, Pi-Bolt build 1.4.0.

`id` is a text that is not empty, or a safe integer: a whole number from -9007199254740991 to
9007199254740991. Use a text `id` for exact matching. The bridge refuses a line with any other number
as `id` before a handler acts, with `id` null in the answer. `type` is a text. A line gets `refused`
with one of these reasons, and the bridge runs on: `not a JSON object`, `no id`, `id is not a safe
integer`, `too long` (the line is above the limit), or `not supported` (its `type` is no text, or
names no command of the bridge). A line above the limit of waiting lines and a line at the end of the
bridge get the reasons above.

## Example

A recorded session with made-up texts: `mods-local/chat-pane/test/fixtures/chat-stream-v1.jsonl`.
Shared remote-coordinator fixtures (shape only): `docs/fixtures/remote-coordinator/list.json`,
`docs/fixtures/remote-coordinator/stream.jsonl` (sendable remote coordinator) and
`docs/fixtures/remote-coordinator/stream-readonly.jsonl` (read-only remote worker).
Shared coordinator-link fixture (the field `coordinator`): `docs/fixtures/coordinator-link/list.json`.
