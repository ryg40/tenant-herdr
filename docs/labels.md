# Shared state in labels

Herdr clients (the desktop app, the phone app, a terminal UI) share two
things through herdr-core terminal labels: which agents a person has seen,
and which are pinned. Look at an agent on one client and it stops being
"done" on all of them; pin it on one and it's pinned everywhere.

Labels live on the terminal, so this state ends with it. Every client
already gets them: `events.subscribe` snapshots carry `labels` and `turn`,
and each `labels` event carries the whole map. Remote terminals
(`mac/t7`) work the same way.

Clients that don't know these labels keep working: everything here is
optional, and a missing label falls back to what the client did before.

## `herdr.seen=<turn>`: the last turn a person looked at

`turn` is core's counter: it goes up each time the terminal stops working.

Showing an agent:

1. `blocked` or `error`: needs you.
2. `working`: working.
3. Otherwise (`idle`, `done`, ...): **done** when `turn > herdr.seen`,
   else **idle**.

With no `herdr.seen` label, use your own seen rules for that terminal.
A missing label is not `0`.

Writing it:

- When a person is looking at an agent, write `herdr.seen=<turn>`. Write
  only to raise it, and also when it's missing (so terminals started
  elsewhere join).
- "Looking" means really in front of someone: the window or app in the
  foreground and that agent drawn on screen (a peek or a floating view
  counts; a pane covered by another terminal doesn't). A screen left on in an empty room
  shouldn't clear everyone's "done".
- Write once per turn while it stays on screen, not on every update: then
  a "mark unread" from another client isn't overruled by a screen nobody
  watches. Looking again later raises it again.
- A turn ends with a `status` event first, then a `turn` event. Decide on
  the `turn` event.
- Mark unread is the one lower write: `herdr.seen=<turn - 1>`. At turn 0
  nothing has finished yet, so there is nothing to mark.
- A terminal a client starts gets `herdr.seen=0`.

Last writer wins. Turn counts observed progress: an agent that goes from
blocked to idle without working again keeps its turn.

How long a done row stays in place while you look at it is up to each
client.

## `herdr.pinned=1`: pinned

Present and non-empty: pinned. Unpin by writing it empty
(`herdr.pinned=`), which removes it. Pinned agents go first, in the
client's usual order.

In the desktop app, mods pin with `terminal.pin {terminal, pinned}` and
read `pinned` from `agents()`; they never write the label themselves.

## `herdr.tab.name=<name>`: the name of a new tab

Local to this fork; upstream Herdr does not read it.

A terminal labeled `herdr.space` and `herdr.tab` shows in that tab, and a tab
id the desktop app doesn't know makes a new tab. That tab takes its name from
`herdr.tab.name` of the terminal that made it: one line, at most 64
characters. A script on a machine that has `hc` but not the app names its tab
this way:

```sh
hc run --keep --label herdr.space=<id> --label herdr.tab=<id> --label herdr.tab.name=scout -- claude
```

The label is read once, when the tab is made. It never renames a tab that
exists, and a later rename in the app does not change the label. Without the
label the tab is called by its number, as before.

## `herdr.split=right|down|auto`: where a new pane goes

Local to this fork; upstream Herdr does not read it.

A labeled terminal that arrives in a tab that has panes gets a pane to the
right of the tab's last pane. With `herdr.split`, the script chooses:
`right` puts the pane beside, `down` below, as the directions of
`pane.split`. The target is the pane of the terminal that started it (the
`parent` of the core's record, `hc run --parent`) when that pane is in the
same tab, else the tab's last pane. In a tab with one pane, `down` gives two
panes of the full width, the older one on top.

```sh
hc run --keep --parent <terminal> --label herdr.space=<id> --label herdr.tab=<id> --label herdr.split=down -- claude
```

`auto` lets the app tile: the new pane splits the visible pane of the tab
with the largest area (the first of equals), to the right when that pane is
wide, else below. Wide means more than about 2.2 terminal columns per row. So
five panes give two columns with rows, not five narrow columns. The parent
does not matter. A script that fills a tab with workers uses it:

```sh
hc run --keep --label herdr.space=<id> --label herdr.tab=<id> --label herdr.split=auto -- claude
```

The app measures by the shares of the layout in an area of 16 by 10, not by
the pixels of the window: a tab that is not shown has no size. When a pane
closes, its share goes back to the pane it was split from; the others keep
their sizes, and the next `auto` pane takes the largest place again.

The label is read once, when the pane is placed. Any other value, or no
label, places the pane as before. It does nothing for a terminal that gets a
new tab.

## `skill.coordinator=<address>`: the coordinator of a task pane

Local to this fork; upstream Herdr does not read it.

The herdr skill of tenant-pi writes it on a task pane (role `researcher`,
`scout`, `worker` or `reviewer`) that a coordinator starts, and moves it to
the new coordinator after a handoff. The value is the bare address of the
coordinator terminal on the same core, for example `t2pw`: at most 15
characters, `^t[1-9][0-9a-z]{0,13}$`.

The chat bridge reads it into the field `coordinator` of its mode `list`
(`docs/chat-stream.md`). With no label, a task pane falls back to the
`parent` of the core's record. The link is for display only and gives no
permission. Any program of the user can set it, so a reader checks it: a
bad value, or one that names no live coordinator, gives no link. For a
terminal of another machine, the reader adds that machine to the value.

It has the `skill.` prefix, as `skill.role`, because the skill is its one
writer.

## Adding more

Labels suit small values that change at human speed. Use the `herdr.`
prefix. Bigger or app-wide state belongs in documents (`doc.get`,
`doc.set`), and state for one device stays on that device.
