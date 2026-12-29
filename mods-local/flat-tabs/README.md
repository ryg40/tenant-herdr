# Flat tabs

The header row of the window: the tabs of the shown space as flat tabs with
an underline on the active one, the buttons of the Files and Changes panel,
the buttons of the right rail, and the window buttons. It is Herdr's shipped
`tabs` mod (app 0.1.16) with another look; the look follows Orca Tabs
(github.com/mhenke/herdr-orca-mods, Apache-2.0).

## The buttons of the right rail

Icon buttons show and hide the blocks of the right rail, in this order: Files,
Artifacts and Walkr, then the panels To-do (`todo-panel`) and
Timeline (`timeline-panel`). A lit button means that its block shows.

- A click on a shown block hides it. When it was the last shown of these
  blocks, the whole column `right` hides too.
- A click on a hidden block shows it, shows each hidden node above it, and
  makes each stack above it select it. So it also comes back from the
  Overview, from a hidden rail, and from the collapsed `rail-resize` icon
  strip (restoring the rail's last open split via
  `mods-local/_lib/rail-resize.js`).
- The panel list, icons, path helpers and count-mark rules are shared with
  `rail-resize` in `mods-local/_lib/rail-panels.js` (re-exported from
  `rail-buttons.js` and `rail-mark.js`).
- A block is found inside the layout node `right`: by its id (`tree`,
  `artifacts`, `walkr`, `todo-panel`, `timeline-panel`), else as the
  first block that shows the mod (`files` or `rail-files`, `artifacts`,
  `walkr`, `todo-panel`, `timeline-panel`). A layout without the
  block gets no button.
- `layouts-local/tenant-hairline.json` has the hidden blocks of the two
  panels, after Walkr; `layouts-local/tenant-pill.json` has none, so it
  shows no To-do or Timeline button. `scripts/mods-local install` installs
  a missing panel without its flag, also with `--no-defaults`, when it writes
  `tenant-hairline.json` (the home has none) or the home's
  `tenant-hairline.json` names it; a panel folder that is there changes only
  with `--with-todo-panel` or `--with-timeline-panel`. `scripts/mods-local
  layout-plan NAME --apply` adds their hidden blocks,
  with the id above, after the other blocks of the rail of a personal layout.
  The two buttons come last because the plan appends the blocks at the end
  of the rail, and the three other buttons keep their places.

The icons `rail-*.svg` use shapes of Lucide (ISC License): a folder, a scroll for Artifacts, footprints for Walkr and a list with check marks for To-do (`rail-todo.svg`). The Timeline icon (`rail-timeline.svg`, three dots on a line beside three text lines) comes from the Timeline prototype. The window
buttons on Windows show the icons of the shipped `tabs` mod (`mods/tabs/win-*.svg`).

When the Walkr, Artifacts or To-do block is hidden or folded to its header and
its mod has published a count (`walkr.waiting`, `artifacts.new` or
`todo-panel.overdue`) since this tab bar started and at most 3 minutes ago, that
rail button shows the count in a corner mark (`9+` above 9). A 60 s timer
redraws the bar while a mark is shown so an expired mark clears even when idle.
Values written before this tab bar started are ignored; because a mod copy
starts only the first time its block shows, no mark appears until that block has
shown once in this run, and the Artifacts mark clears when the local artifacts
server leaves the running state.

A click on the Walkr or Artifacts button while it shows a mark opens the
panel and asks its mod to open the oldest waiting page in the system
browser (the button's tooltip says so). A click on the To-do button while it
shows an overdue count opens or hides the panel only and writes no open request.
The click is decided at click time (`railClick` of `rail-buttons.js`):

- The panel opens and stays open: each hidden node on the way shows, and a
  block folded to its header gets its saved size back (`rail.folded`, as a
  click on its header does). It is not hidden.
- Before the layout commands run, the bar writes one request
  `{ id, at, block }` (a new random id, and the id of the block that the
  commands show) to the shared key `walkr.open-request` or
  `artifacts.open-request` (`mods-local/_lib/rail-open.js`). The bar does not
  know the pages: the panel copy of that block chooses the page, takes
  the request one time and clears the key before the page opens. When more
  than one live copy of the panel mod passes the block check (the same mod
  and props, for example a pane in a tab beside the rail block), no copy
  opens a page: the request is cleared and the panel only opens. The mod
  READMEs say which page is the oldest and when a request waits or is dropped.
- Without a mark (also while the panel is open, as then no mark shows), a
  click shows or hides the block as before and writes no request; so does a
  click on a block that does not show the mod of its button (for example a
  Files block with the id `artifacts`), or on a folded block that the bar
  cannot open. A panel mod from before this version takes no request: the
  click opens the panel only, and the request stays in the store, where it
  opens nothing (a panel copy of this version clears it when it starts).

## The coordinator mark

The tab that holds the set coordinator of the shown space shows a small `C` in a
frame after its name (`coordinatorBadge` in `mods-local/_lib/coordinator-chip.js`):
a 14 px square in Obsidian Hairline and a 15 px circle in Tokyo Pill, in the
color of the tab text (muted on other tabs; foreground, or accent in pill, on
the selected tab). Its tooltip says `Coordinator set: <name> (terminal
<address>) in tab <tab>`; a terminal with no name gives `Coordinator set:
terminal <address>`, and the `in tab` part is left out when the tab has no name.
The mark and its gap come out of the 170 px width limit of the name, so a
marked tab with a long name is as wide as the same tab without the mark; only a
tab with a short name gets wider by the mark. The status dot, the spinner and
the close button stay.

The rule is the one of the coordinator tile of `spaces-status`
(`mods-local/_lib/coordinator.js`, see `mods-local/spaces-status/README.md`):
the label `skill.role=coordinator` plus a running agent (a report that names an
app, or a foreground program that the app's program table names as an agent,
such as `claude`, `pi` or `agy`), the newest of two. Its tab is the tab of a
pane that shows the terminal, else the tab of its `herdr.tab` label. The bar
reads `terminals()` in each render, so the mark follows `Set`, a handoff and the
end of the terminal at the next change of the terminal list. With no set
coordinator no tab has a mark.

## The name of a coordinator tab

A tab that has only its number gets the name `coordinator` when a live terminal
in it has the label `skill.role=coordinator`, in every space, also on other
machines (`mods-local/_lib/coordinator-tab-name.js`). Unlike the mark, the name
does not need a running agent, and it stays when the terminal ends.

- A tab that has a name keeps it. That includes the name that the app stores
  when `terminal.open` starts a program in a new tab, for example `claude`.
- The bar sends the name one time for each tab. A tab that you set back to its
  number, or whose rename fails, keeps the number until the app or the mod
  starts again. Each running mod remembers only its own sends, so the name can
  also come back from the app on another computer that shows the same machine.
  To keep the number for good, type it as the name.
- A tab on a machine whose layout is not ready gets the name when it is ready.
- A pane of the tab must show the terminal. The tab label of a terminal with no
  pane renames nothing; the tab gets its name when the pane is there.

## Looks and layouts

`flat-tabs` draws either the Tokyo Pill look or the Obsidian Hairline look from
`settings().theme` via `mods-local/_lib/look.js` (any theme whose name ends in
`-hairline` uses hairline shapes; every other theme uses pill shapes). The mod
edits no layout file. Its panel and rail buttons still ask the app to show or
hide blocks, and the app saves that click state; the mod also keeps its own
store (below).

To switch between pill card spacing and hairline zero-gap spacing, use two
layouts and switch with `layout.switch` — for example
`layouts-local/tenant-pill.json` (`tokyo-pill`) and
`layouts-local/tenant-hairline.json` (`obsidian-hairline`):

- Use Herdr's built-in palette entries `Layout: Tenant-pill` and
  `Layout: Tenant-hairline`, or run
  `herdr-app do layout.switch '{"name":"tenant-hairline"}'`. Typing `look` or
  `tenant` matches both entries. Of the two, `pill` matches only
  `Layout: Tenant-pill`, and `hairline` matches only `Layout: Tenant-hairline`.
  The palette matches loosely, so the same words can also match theme entries,
  for example `Theme: tokyo pill`.
- Do not name either layout `tokyo-pill` or `obsidian-hairline`. The palette
  treats a theme with the name of a layout as that layout's own theme: it
  hides `Theme: <name>` while a different layout is active.
- The clicks that the app saves (hidden blocks, sizes, the active child of a
  stack, and the theme pick, in `layouts/.state/<name>.json`) belong to one
  layout.
- The Files/Changes choice does not: `flat-tabs` keeps the open panel of each
  space in its own store, `data/flat-tabs/store.json`, and both templates use
  `flat-tabs` without `props`, so they share it. Open Changes in
  `tenant-pill`, switch to `tenant-hairline` in the same space, and Changes
  opens there too, although the hairline template starts with the panel
  hidden.
- Structural edits (adding, moving, or removing blocks or changing mod `props`)
  go into both layout files.
- No zero-spacing restore note is needed because the removed `look-switch.js`
  layout writer was never installed.

Tests: `scripts/test-mods --unit` (or `node --test test/*.test.js` in this folder).

## Chat mode toggle (`flat-tabs.toggle-chat`)

`flat-tabs` handles the command `flat-tabs.toggle-chat` via `nextCommand()` to flip an agent
terminal pane in and out of chat mode (`chat-pane` in "Folded history" view, paired with the
**Chat** / **Terminal** button in `pane-local`):

- **Default key**: `cmd-shift-m` on a Mac and `ctrl-shift-m` on Linux. For a custom `keys.json`,
  `scripts/mods-local install` adds the binding to `global` only if neither the key nor
  `flat-tabs.toggle-chat` already has a binding there.
- **Target rule**: when the active tab is zoomed on a registered chat-mode pane (or focused on an
  unzoomed chat-mode pane), `flat-tabs.toggle-chat` flips back to its terminal pane (closing only
  the chat pane and restoring the tab's pre-flip pane count and zoom state). Otherwise it enters
  chat mode on the focused live agent pane (Claude Code, Pi, or agy), else the first live agent
  pane in the active tab, else switches to and enters chat mode on the active space's set
  coordinator pane (`skill.role=coordinator`). Tabs zoomed on a Desktop Chat pane stay untouched.
- **Tab zoom label**: tabs zoomed into a registered chat-mode pane hide the trailing `Z` suffix;
  normal zoomed tabs and Desktop Chat tabs keep `Z`.
- **Limit**: chat mode uses `pane.split` and `pane.zoom`, so in a tab with 2 or more panes,
  entering chat mode hides the other panes of that tab while chat mode is open; flipping back
  restores the split and zoom state.

## Tab right-click menu ("Set coordinator")

Right-clicking a tab opens `flat-tabs`'s own popup menu (`tab-menu.js`) in the
same look as the shipped `menu` mod, with **Rename**, **New tab**, **Set
coordinator**, and **Close**. Pane and space right-click menus stay on the
shipped `menu` mod.

Clicking **Set coordinator** decides busy at click time (refusing immediately
with a toast and never queueing if a run is active), closes the popup right
away, and wakes the persistent `flat-tabs` tab bar copy through `nextCommand()`
with a per-click request ID (`set-coordinator/<id>`) carrying the captured
`(machine, space, tab)` target (`coordinator-click.js`) so quick clicks never
swap targets and dispatch matches both machine and space ID (refusing no match
or more than one match before any call). The bar runs
`herdr-role-set --coordinator <space> <tab>` (no `--dry-run`) on the space's
machine through the one shared runner (`mods-local/_lib/role-set-runner.js`,
shared with `spaces-status`):

- Only the exact remote `<machine>/` prefix is removed from `<space>` and
  `<tab>`, without trimming. Whitespace, control characters, lone surrogates,
  reserved flag tokens (`--dry-run`, `--coordinator`), a closed or ambiguous
  space match, a tab that no longer belongs to the captured space, or an
  unreachable machine (using the same layout + `hc machine ls` check as
  `spaces-status`) are refused before any call.
- Helper path resolution reads `props.helper` on the first layout block whose
  mod is `spaces-status` (in depth-first layout order when there are several),
  then falls back to `props.helper` on a legacy `role-set` block if present,
  else `herdr-role-set` with the `.local/bin/herdr-role-set` fallback and a
  30 s timeout (`mods-local/spaces-status/README.md` states the rule). Blocks
  of other mods (even with `id: "spaces"` or `id: "role-set"`) are ignored,
  and `flat-tabs` has no `props.helper` of its own.
- Lock compatibility: it shares the `role-set.active-run` lock with `--models`,
  `--dry-run`, and `Start` (writing `kind: "dry-run"` with
  `action: "coordinator"` so runner copies from before this branch honor the
  full 40 s local / 50 s remote lease) to serialize normal dispatches across
  both mods (`flat-tabs` and `spaces-status`). The host limits documented in
  `mods-local/spaces-status/README.md` still apply: the grace margin (10 s
  local, 20 s remote) covers spawn and remote wrapper/kill delay up to that
  length and no more, and the host does not report process exit for a closed
  view or a remote helper that outlives `hc exec --timeout`, so strict
  exclusion after lease expiry is not guaranteed by the host.
- Preview invalidation is separate from the lock promise: runner copies from
  before this branch honor `role-set.active-run` but do not read
  `role-set.preview-epoch`. The mark and preview state use the space ID alone,
  so when two machines show a space with the same ID string (a local space
  whose ID has the `<machine>/<id>` form of a remote space), a coordinator run
  on one also holds `Start` of the other until its preview is fresh, and
  opening `Set` brings it back. See `mods-local/spaces-status/README.md` for
  how current copies mark and refresh `Start` previews across mods.
- Results appear as a short toast notification (coordinator set, already the
  coordinator, no agent in this tab, partial exit-1 with `flagged: true`, not
  confirmed on exit-1 `flagged: false` / timeout / post-dispatch error / broken
  or inconsistent reply / helper `done: 0` form, older helper rejecting
  `--coordinator`, busy refusal, or confirmed pre-call / clean helper error).

## Install

Linux and macOS are supported. Windows is not supported.

Run `scripts/mods-local install` from this checkout. The installer copies the mods from
`mods-local/` into the app home (`~/.config/herdr-app` by default). It also copies the
shared modules from `mods-local/_lib/`, the local themes and any missing layout templates.
It applies the fork defaults from `defaults-local/` and saves what it replaces for
`scripts/mods-local rollback`.

Use `--with-todo-panel` to install or update `todo-panel`. Use `--with-timeline-panel`
to install or update `timeline-panel`.

Without a panel's flag, the installer leaves its existing folder unchanged. For each
`layouts-local/*.json` template, it checks the layout with the same name in the app home.
If that layout is missing, the installer adds and checks the template instead. It copies
any missing panel that the checked layout names. The `tenant-hairline.json` template
names both panels. These panel rules also apply with `--no-defaults`.

Close the app first, and read `scripts/mods-local diff` before (it writes nothing).
`scripts/mods-local --help` names the limits.

1. Put it in the header of a layout: `"content": { "mod": "flat-tabs" }`. The
   paired pill and hairline templates already have it (see
   `layouts-local/README.md`); the install adds a template only when it is
   missing, so it never overwrites a personal layout. The `+` button opens
   `plus-menu`, which the install puts in too.
2. Check it with an isolated app home:
   ```sh
   HERDR_APP_HOME=$(mktemp -d) herdr-app check ~/.config/herdr-app/mods/flat-tabs
   ```
