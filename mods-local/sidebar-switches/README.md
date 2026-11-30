# Sidebar switches

A row of three buttons at the top of the left rail's lists: **Quota**,
**Hosts** and **Agents**. A click switches its component on or off: the
block of the component shows or hides. Spaces has no button: it always
shows and takes the space that the others leave. With all three off, Spaces
fills the list area.

## The buttons

- Each button has an icon, its label and a tooltip (`Hide Quota in the left
  rail`, `Show Agents in the left rail`). A button that is on is filled; a
  button that is off is an outline in the muted color, as the right-rail
  buttons of the tab bar (`flat-tabs`).
- A button finds its block in the layout node `sidebar`: a block of its mod
  (`quota-meters`; `overview` with `"view": "hosts"`; `agents-local` or the
  shipped `agents`), the block with the id `quota`, `hosts` or `agents`
  first. A layout without the block gets no button and no command. So a
  personal layout of the old form (no `hosts` block) shows only Quota and
  Agents.
- A click runs `layout.hide {id}` on a block that shows and `layout.show
  {id}` on a hidden one. Hidden, a block takes no space: the column gives it
  to the other blocks of `sidebar-lists`.

## The state

The state of a component is the `hidden` flag of its block. The app saves a
click on it with the layout's clicks (`layouts/.state/<name>.json` of the
app home), so the state comes back after a restart. The mod keeps no store
of its own and no shared key.

The layout file gives the start state. The templates of `layouts-local/`
and the sandbox fixture layouts start with Quota on, Hosts on and Agents
off (`"hidden": true` on the `agents` block). A saved click wins over the
file. A later edit of that field in the file wins over the saved click (the
app's rule for layout clicks).

## Where the row sits

The row is the first block of `sidebar-lists`, below the brand, the
Overview entry and the Overview panel when it shows. Its size is fixed
(`min` and `max` equal to its `px`), so a drag of the boundary below it
changes nothing.

- **The Overview panel**: it sits above `sidebar-lists` and pushes the row
  and the lists down. The row stays at the top of the lists that it
  switches, and a click works while the panel shows: the lists below the
  panel share their height again, and the panel keeps its own. In an older
  layout with the panel in the stack `sidebar-body`, the panel covers
  `sidebar-lists` with the row, and a fold of the panel brings them back as
  they were.
- **The folded rail** (under 160 px): the row draws no button. It stays an
  empty strip of the rail's color, and each component keeps its state. An
  unfold shows the buttons again.

```json
{ "id": "sidebar-switches", "type": "block", "content": { "mod": "sidebar-switches" }, "size": { "px": 32 }, "min": 32, "max": 32 }
```

The hairline template uses 32 px, the pill template 34 px.

The icons `quota.svg`, `hosts.svg` and `agents.svg` use shapes of Lucide
(ISC License): a gauge, a server and a robot head.

## Check and test

```sh
node --test mods-local/sidebar-switches/
HERDR_APP_HOME=$(mktemp -d) herdr-app check mods-local/sidebar-switches --print-spec
```

The tests check the decision of a click (which block shows or hides, no
command for a missing block) and the start state of the four layouts. In a
check (`checking()`), the mod draws a sample left rail with the three
components, Agents off.

## Install

Install with `scripts/mods-local install` from this checkout, as the other
mods of `mods-local/`. Then add the block to a personal layout: the
templates of `layouts-local/` have it.
