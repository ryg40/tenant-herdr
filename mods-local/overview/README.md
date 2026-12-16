# Overview

Every agent of every machine on one page, sorted by what needs you: the
native Herdr form of the earlier app's Overview. One folder, three views, chosen by the
block's `props.view`:

- **The entry** (`"view": "entry"`), a 34 px block in the left sidebar: the
  pulse icon, `Overview`, and a red count of the agents that need you. No
  badge at 0; above 99 it shows `99+`. In the folded sidebar (under 160 px)
  only the icon shows, with the badge on its corner. A new alert shows only
  as the red count; the panel shows only by a click or a layout command
  (`layout.show {id: "overview"}`), never by itself. Entry click rules, in
  order, at every sidebar width:
  1. Panel shown: click hides the panel, always (also with an alert). The
     sidebar keeps its width. See "Opening, closing, and the older forms"
     for what an older layout does instead.
  2. Panel closed and an alert waits (red count 1 or more): click runs
     `pane.focus` on the first pane in the alert queue (the **Needs you**
     section order: pinned first, then `agents()` order) and opens the
     Overview panel; the panel stays open, and the next click on the entry
     hides it (rule 1).
  3. Panel closed and no alert: click shows the Overview panel above
     `sidebar-lists` (or wherever the layout places `overview`).

  When the panel sits inside the folded sidebar, an open (rule 2 or 3) also
  widens the sidebar: to the saved width, else 268 px, as the fold button.
  The saved width is the shared value `sidebar.width` that the fold button
  writes when it folds; a value that is not a number of 160 or more counts
  as none. It writes no width, so the fold button folds and widens the
  sidebar as before. While the Overview shows, the entry is highlighted.
- **The panel** (`"view": "panel"`, also without props), in the left rail
  above `sidebar-lists` (older layouts: over it in a stack, or in the right
  rail):
  - The list blocks that are switched on (Spaces, and those of Quota, Hosts
    and Agents whose button is on) stay below the panel with less height, so
    the highlighted space shows in most windows. The Spaces list scrolls
    when it is lower than its rows. A selected row below the visible part of
    Spaces, or a window too short for the lists (see "The height"), can
    still keep it out of view.
  - The head line: `Overview`, then the indicators `N need you` (blocked
    color), `N working` (working color) and `N ready` (done color). One at 0
    is left out, as in the earlier app. A click on an indicator shows only its
    section; a second click shows all of them.
  - Each open starts with only **Needs you** when an agent needs you (as
    if its indicator was clicked), else with every section. An open is a
    click on the entry, or the first draw of a panel copy. A click on the
    `N need you` indicator shows every section again.
  - If the owner folds the left sidebar below 160 px while the panel is
    open, the panel draws a single close icon instead of clipping the list;
    clicking it hides the panel of that icon, clicking the entry hides the
    panel of the entry (an older stack form selects `sidebar-lists` again),
    and the sidebar stays folded.
  - **Needs you** in a frame of the blocked color: agents with the status
    `blocked` or `error`. Under the row of an agent whose own status is
    `blocked`, a box in the terminal font shows the last 3 lines of its
    screen that hold a letter or a digit: what it asks you (see "The
    excerpt").
  - **Ready for review**: agents with the status `done`.
  - **Working**, under a line per machine when agents run on more than one
    machine (this computer first).
  - **Idle**, with hollow dots: the 5 most recently changed, then a
    `+N idle` row that opens the rest. An agent of any other status (or none)
    is listed here, so no agent vanishes.
  - Each row: status dot, program icon, the agent's title, under it
    `space · name`, then the branch, the machine (only when there is more
    than one) and how long it has been in its section. From 560 px of width
    a row is one line with columns; narrower, they close the second line
    (under 320 px, the age moves to the end of the first line and the
    second line uses a tighter indent so narrow left-rail rows fit without
    clipping). Pinned agents lead their section. A click on a row runs
    `pane.focus {pane}`, as the shipped agents list does.
  - The panel has no Hosts section: the host cards are the `hosts` view.
- **Hosts** (`"view": "hosts"`), a component of the left rail in
  `sidebar-lists`, below Quota:
  - The heading `Hosts` with the count of machines, then a card for each
    machine with spaces or agents: its agent count (`13 agents · 2
    working`), CPU and memory bars, and the ports of its spaces from the
    shared state `live-ports` (6, then `+N`). No mod of this repository
    writes `live-ports`: a producer outside it does (for example a
    `live-ports` mod in the app home), and without one the cards show no
    ports.
  - The cards fit the 260 px rail. The list scrolls when the cards are
    higher than the block.
  - In the folded sidebar (under 160 px) each machine is one icon with its
    link dot; its tooltip gives the card's line and the CPU and memory
    figures.
  - The `Hosts` button of the `sidebar-switches` mod shows and hides the
    block (its `hidden` flag, saved with the layout's clicks).

## The rules

- The section of a row is its own status, or a more urgent one of a live
  sub-agent without a pane (as the shipped `agents` mod ranks them: error
  counts as blocked, a sub-agent's done as idle). An agent's own error ranks
  as blocked too, so it stays in Needs you. A sub-agent with a pane has
  its own row and never moves its parent. A child started with `--no-notify`
  is driven by its parent and does not move it either. So the badge equals
  the rows in Needs you.
- A row's title is what the agent says it does (its terminal title, cleaned
  as the agents list cleans it), else its name. The name is the pane's name,
  else the tab's name when someone named the tab, else the program.
- The age is kept by the panel in its `localStorage` (`changed`), as the
  agents list keeps its own: done and idle count as one. An agent seen for
  the first time takes its tab's `changed_at` when it is the tab's only
  agent, else the time of the sighting. A stored entry that is not
  `{s, at}` with a string and a number is dropped when the record is read.
  The entry of an agent that is no longer listed is dropped at the next
  draw when its stored status change is more than 30 days old, also when no
  row changed. The 30 days count from that status change, not from when the
  agent left: an agent whose status did not change for 31 days is dropped
  at the first draw after it leaves.

## The excerpt

The box under a blocked agent's row shows the last lines of its screen, as
the earlier app's Overview does:

- **Which rows**: only an agent whose own status is `blocked`. No excerpt
  for `error`, and none for a parent that is in Needs you only because of a
  blocked sub-agent.
- **Which lines**: the screen only, no history. The last 3 lines that hold
  at least one letter or digit (a rule or a box edge says nothing), oldest
  first. Each line is trimmed and cut to 200 characters.
- **Untrusted text**: every escape sequence (CSI, OSC and the other ESC
  and C1 forms) and every control character (C0, DEL, C1) is removed, and so
  are the characters that turn the direction of text. One forward parser
  reads the sequences, as a terminal reads them, before the text is split
  into lines. A control string (OSC, DCS, SOS, PM, APC) runs to its
  terminator, across line breaks: ST (`ESC \` or `0x9C`) for every type, and
  BEL for OSC only (xterm's control sequences). An ESC inside the string that
  does not start ST does not end it, and a string without a terminator runs
  to the end of the text: its payload never shows. A text longer than
  262,144 characters is scanned from the first line break after the cut
  that is outside every sequence, found by the same parser. The lines show
  only as plain text.
- **Source**: `hc read --json --lines 0 -- <address>` through
  `exec("hc", …, { timeout: 3000 })`: the same core that `hc()` runs, but
  stopped after 3 seconds. The address is the agent's own: `t7` on this computer,
  `machine/t7` on another machine.
- **Bounds**: only while a panel block shows (no hidden node above it,
  each stack on the way selects it). At most one read per agent every
  5 seconds by a monotonic clock (`performance.now()`), also when the agent
  leaves the list and comes back. None while its earlier read runs, and at
  most 8 reads start per second. The blocked agents wait in a queue: one
  that waits is passed over only by agents that have waited longer, and a
  newcomer or an agent just read goes behind the agents that wait. An agent
  that leaves the list leaves the queue. So with many blocked agents each
  gets its turn, also when others come and go. A
  read that fails, exits non-zero, runs out of time, gives no line or more
  than 1,048,576 characters (not parsed) leaves no box.
- **A new copy**: a panel or Hosts copy reads nothing (screens or host load)
  in its first 5 seconds, also after a reload of the mod. With the 3-second
  timeout for screens and the 4-second timeout for local macOS stats, those
  reads from before a reload end before the new copy reads. A Linux `/proc`
  read has no timeout (see "One read per machine").
- **Two copies**: a copy does not know which layout block is its own. So
  the panel and Hosts copies share their reads and findings (module scope),
  one copy makes every read (the screens while any panel block shows, host
  load while any Hosts block shows), and every copy draws them: no agent and
  no machine is read twice, apart from the known overlaps below. When that
  copy closes, or has not ticked for 2.5 seconds, another copy takes over.
- **One read per machine**: a host load read of a machine starts only when
  the machine has no read mark, or a mark at least 75 seconds old, also
  across a takeover. A mark ends with its read. After 75 seconds it counts
  as ended, so a read that a closed copy left behind does not block its
  machine for good. The 75 seconds are a heuristic bound taken from the
  app's command deadlines (on another machine, `hc exec --timeout 30` under
  a 35-second stop, tried twice), not a proven maximum: the app gives no
  end-to-end deadline and no cancel for a remote read, and `readTextFile`
  has no timeout. A read writes its CPU and memory only while its mark and
  connection epoch still match the machine, so an old or pre-reconnect read
  never writes over a newer reading.
- **Known overlaps** of two host load reads of one machine:
  - After a save of the mod's files, a read of the old version can still
    run. The new version starts new shared state and does not see that read,
    so it can start a second read of that machine.
  - A read that stalls past 75 seconds can overlap the next read.

  On Linux, an overlap repeats both file reads of a round, `/proc/stat` and
  `/proc/meminfo`: on another machine one more remote command for each file
  (see "What it reads"), on this computer one more read of each file. On a
  remote Mac after a save, an in-flight `hc exec` call (4-second remote
  timeout plus 5-second wrapper grace) can overlap if the new copy starts
  before it ends. More saves or stalls can repeat it more than once. The old
  reading stays out of the cards: after a save it goes at most into the old
  version's shared state, which no new copy draws; after a stall the mark
  check drops it.
- **Freshness**: the app counts up an agent's `seq` at each status change.
  An excerpt is kept only while its agent is blocked with the `seq` of the
  read, so an old question never shows as the one that waits.

## What it reads

The mod opens no network connection of its own. Agents, terminals, spaces,
panes, machines and the layout come from the `herdr` module. Programs it
runs through `exec`:

- `hc read`, for the excerpt of a blocked agent (above).
- On a Mac (local or remote), one POSIX `sh` call per reading with a
  4-second timeout (see below).

CPU and memory are probed once per machine and remembered until the machine
disconnects or reconnects (when `machines()` marks it `unavailable`, drops
it from `ready` to `loading`, or removes it from the list). An unsupported
machine is probed again after one minute:

- **Linux**: `/proc/stat` and `/proc/meminfo`, read with `readTextFile` as
  the `sysstat` mod reads them (no extra process). On this computer that is
  a plain file read; on another machine the app runs a bounded command there
  through herdr-core (`src/mods.rs`). Once a machine returns `/proc` text,
  it never starts a macOS command. A rejected `/proc` read (transport error)
  does not fall back to macOS either. `proc.js` holds the three parsers of
  sysstat, under its MIT license.
- **macOS**: when a machine cleanly reports that neither `/proc/stat` nor
  `/proc/meminfo` exists (`readTextFile` resolves to `null` for both), the
  mod runs one `sh -c` call through `exec` (`{ timeout: 4000 }`, with
  `{ on: machine }` for a remote Mac) that checks `uname -s = Darwin` and
  runs `sysctl -n hw.memsize hw.pagesize`, `vm_stat`, and
  `iostat -d -C -n 0 -c 2 -w 1` under `LC_ALL=C` and
  `PATH=/usr/sbin:/usr/bin:/bin`. Once confirmed as Darwin, later ticks skip
  `/proc` and call only this command. CPU is `100 - id` from `iostat`'s
  second (1-second) sample across all cores (~18 ms CPU per read, running
  off the UI thread). Memory total is `hw.memsize`; memory used counts
  `(Anonymous pages - Pages purgeable) + Pages wired down + Pages occupied
  by compressor` times page size, matching Activity Monitor's App Memory +
  Wired + Compressed and leaving out reclaimable `File-backed pages` and
  `Pages purgeable` (as Linux's `MemTotal - MemAvailable` does). `macos.js`
  holds the macOS command and pure parsers.
- **Other systems**: a machine with no `/proc` where `uname -s` is not
  `Darwin` (or `sh` cannot start) is remembered as unsupported for one
  minute, then probed again (a temporary failure can look the same).

The reads come at most every 5 seconds by the monotonic clock (a wall clock
set back does not stop them), and only while a Hosts block shows (no hidden
ancestor, each stack on the way selects it). So a Hosts component that is
switched off, or covered by the Overview panel of an older stack layout,
reads no host load. A value that cannot be read shows `—` with an empty bar
(never a false zero); a disconnected machine (`unavailable`) shows `Not
connected` without meters.

## In the left rail (default)

In `layouts-local/tenant-hairline.json` and `layouts-local/tenant-pill.json`,
the panel is a block of `sidebar` between `overview-entry` and
`sidebar-lists`, hidden at the start, with `"close_on_focus": true`. When it
shows, it pushes `sidebar-lists` (the switch row, Spaces with Role models,
Quota, Hosts, Agents) down: they keep showing below it with less height.
The brand, `overview-entry` and `sidebar-footer` keep their size.

```json
{ "id": "overview-entry", "type": "block", "size": { "px": 34 }, "content": { "mod": "overview", "props": { "view": "entry" } } },
{ "id": "overview", "type": "block", "title": "Overview", "hidden": true, "content": { "mod": "overview", "props": { "view": "panel", "close_on_focus": true } }, "size": { "weight": 0.5 } },
{ "id": "sidebar-lists", "type": "column", "size": { "weight": 1 }, "children": [ "… sidebar-switches, spaces, quota, hosts, agents …" ] },
```

The panel sits directly under the entry that shows it, and the switch row
stays at the top of the lists that it switches.

The Hosts component is a block of `sidebar-lists`, below `quota`:

```json
{ "id": "hosts", "type": "block", "content": { "mod": "overview", "props": { "view": "hosts" } }, "size": { "weight": 1 }, "min": 90 }
```

With `"close_on_focus": true`, a click on a row focuses the agent and hides
the panel of that row. Another copy of the panel stays as it is. While more
than one agent needs you, the panel stays open after a row click, so the
next one is one click away. Without the prop the panel stays open after a
row click. A copy finds its block by its props: two panel blocks with the
same props cannot tell which one is their own, so their row clicks and close
icons hide neither (give each its own props).

### The height

A layout block has no size by its content: only `px`, a `weight`, `min` and
`max`. So the panel sets its own weight with `layout.resize {id, weight}`:

- It measures its head and its whole list, and asks for the smallest of:
  that height, half of the list area (the height that it shares with
  `sidebar-lists`), and the list area less what the lists need. The lists
  need the height of the button row and of each list block that is
  switched on: its `px` size or its `min`, else a value by its mod
  (`rail.js`, `LIST_NEED`: the values of the templates). Above that height,
  the list scrolls inside the panel.
- Its floor is its head and about one row of its list (48 px times the
  zoom). When the lists leave it less, the panel takes the floor (at most
  half of the list area) and its list scrolls. Below that window height the
  lists get less than they need: the blocks at the bottom of
  `sidebar-lists` (Hosts, and Agents when it is on) are cut, because the
  column has no outer scroll. Close the panel, switch a component off, or
  make the window higher.
- The list area comes from the panel's own height and the weights of the
  column: height × (all weights) / (the panel's weight), as the app shares
  a column. The app puts the panel's edges on whole pixels, so its height
  is up to half a pixel off its weight's share, and the area is off by that
  times (all weights) / (the panel's weight). So the panel shrinks when it
  is 2 px or more above the height that it asks for, and grows only when it
  is 2 px or more below the height that the lowest area of that error asks
  for: two rounded heights never take turns. In a model of the app's
  column with whole pixels and the app's 32-bit weights (the unit tests),
  a fit stops after a few resizes; a panel that was lower than its head
  measures its head too low at first and takes one more.
- It fits again when its content changes (an agent comes or goes, an
  excerpt changes), when the window changes height, when it shows, and
  when a list is switched on or off (the lists' need changes, also when no
  size of the panel does). It waits 50 ms after a size report or a new
  need, so one frame gives one fit.
- The weight is a layout click: the app saves it, and the next show starts
  at the last height. The `0.5` of the file counts only for the first show.
- The fit runs only for this form: a panel block in a column inside
  `sidebar`, with a weight, beside other weighted blocks without `min` or
  `max`. A panel in a stack, in the right rail or with a `px` size keeps its
  size. `sidebar` has `"resizable": false` in the templates, so no drag
  fights the fit.
- One fit for a column: when two panel blocks with their own props sit
  beside the lists, only the first one that shows fits. The other keeps the
  size that the layout gives it and never sends a resize, also when the
  first one resizes. Two panel blocks with the same props fit neither.

## Opening, closing, and the older forms

The entry finds the layout node `overview` (or the id in its
`props.panel`). An open shows every hidden node on the way (`layout.show`),
the panel itself in the templates, and makes every stack on the way select
it (`layout.select`). It records only the changes that it makes: each stack
whose child it changes, with the child before, and each node that it shows.
A stack that already showed the Overview's branch is not recorded. The
record is the entry copy's own state, not stored and not shared, so no other
copy or mod can write it. The fold click of the same copy selects the
recorded children again, hides the recorded nodes again (the panel in the
templates), and changes no other stack. The record ends with the copy: a
layout switch, a save of the mod's files and an app restart drop it. An
open by a layout command makes no record, so the fold click after it can
find none. It does not clear an older record either: when a row click or
the panel's close icon closed an entry open, its record stays, and a fold
click after a command open undoes that old record. Without a record, the
fold click selects the Overview's first other child in the nearest stack
above it, and hides nothing; with no stack above it (the templates) it
hides the panel. No fold click changes a width. A layout without the node
gets a warning toast and no change: no focus and no widened sidebar, also
with an alert.

An older personal layout puts `overview` in the stack `sidebar-body` with
`sidebar-lists` (`"active": "sidebar-lists"`). It keeps the same click
rules: the click selects the panel in the stack, which covers the lists, and
the next click (or a row click with `close_on_focus`) selects
`sidebar-lists` again. Its panel keeps the size of the stack: no fit.

```json
{ "id": "sidebar-body", "type": "stack", "active": "sidebar-lists", "children": [
    { "id": "sidebar-lists", "type": "column", "children": [ "… sidebar-switches, spaces, quota, hosts, agents …" ] },
    { "id": "overview", "type": "block", "title": "Overview", "content": { "mod": "overview", "props": { "view": "panel", "close_on_focus": true } } } ] }
```

A personal layout can also put `overview` in the right rail instead
(without `close_on_focus`). It gets the same three click rules: the panel
opens in the right rail (a hidden right rail is shown; the fold click hides
it again when it undoes the record of that entry open), and an alert click
focuses the first pane there too. A folded left sidebar changes nothing for
it: the click does not widen the sidebar.

```json
{ "id": "right", "type": "stack", "active": "right-panels", "size": { "px": 360 }, "min": 240, "max": 900,
  "children": [
    { "id": "right-panels", "type": "column", "title": "Panels", "gap": 8, "children": [ "… the former blocks …" ] },
    { "id": "overview", "type": "block", "title": "Overview", "content": { "mod": "overview", "props": { "view": "panel" } } } ] }
```

## Left out

- **Closed** and **Recent alerts**: the `herdr` module lists no closed
  agents and keeps no alert history.
- The earlier app's snooze, settle, reply and selection: the module has no such state.
- `setAgentOrder`: the agents list in the sidebar sets the order of
  `agent.next` and `agent.prev` when it draws. While it is switched off from
  the start, the app keeps its own order; after it hides, its last order
  stays. Two mods setting it would undo each other.

## Check and test

```sh
node --test mods-local/overview/
HERDR_APP_HOME=$(mktemp -d) herdr-app check mods-local/overview --print-spec
```

In a check (`checking()`), the mod draws `sample.js`: the entry, then the
panel at 260 px and at 720 px, with the excerpt of the blocked sample agent
from its sample screen, then the Hosts component at 260 px. It reads
nothing and runs no program.

## Install

Linux and macOS are supported (both as the local app and as remote machines). Windows is not supported.

Install with `scripts/mods-local install` from this checkout: it copies each mod of
`mods-local/`, the shared modules of `mods-local/_lib/`,
the local themes and the missing layout templates into the app home (`~/.config/herdr-app` by
default), and saves what it replaces for `scripts/mods-local rollback`.
The two right-rail panels `todo-panel` and `timeline-panel` come without a flag when a
layout template needs them and their folder is missing. Otherwise, and for each later
update, they need `--with-todo-panel` or `--with-timeline-panel`. Close the app first,
and read `scripts/mods-local diff` before (it writes nothing).
`scripts/mods-local --help` names the limits.
Then add the three blocks to a personal layout (the templates of `layouts-local/` have them). The folder name `overview` is in the code
(`mods/overview/pulse.svg`, the panel's block test).
