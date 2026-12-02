# Local layout templates

Neutral layout templates for the local mod suite in `mods-local/`, one per look:

- `tenant-pill.json`: `theme: "tokyo-pill"` with standard card spacing (`padding: 8`, `gap: 8`, rounded `sidebar` and `pane` frames).
- `tenant-hairline.json`: `theme: "obsidian-hairline"` with zero inner spacing (`padding: 0`, `gap: 0`, `radius: 0`, `pane.gap: 0`, `pane.radius: 0`) and `1 px` hairline dividers between panels.

Both layouts carry the same block set, except the two panel blocks that only `tenant-hairline.json` has (below): `workspace-chrome-local` (`brand` and `sidebar-footer`), `overview` (sidebar `entry`, `panel` between the entry and `sidebar-lists`, and the `hosts` component in `sidebar-lists`), `sidebar-switches`, `spaces-status` (with the placeholder `"helper": "herdr-role-set"` and no retired `role-set` block), `quota-meters`, `agents-local`, `flat-tabs`, the active tab block (pane header `pane-local`) with the always-loaded `owner-rail` host block under it in `work-main` (`"min": 360`, `"place": "right"`, `"size": { "px": 0 }`), the hidden `Files`/`Changes` slide-out (`files`, `changes`), the right rail (`right` stack with `"min": 44` and no `"max"`, bottom `header` running `rail-resize`, `right-panels` holding `rail-files`, `artifacts`, `walkr` and the `owner-rail-right` display block at the end with `"role": "display"` and `"size": { "px": 0 }`, and `right-strip` holding the collapsed icon strip of `rail-resize`), and `workspace-status-local`.

`tenant-hairline.json` is the start layout of the fork defaults (`defaults-local/`) and has the owner's form: in `right-panels`, after `walkr`, the hidden blocks of the panels `todo-panel` (To-do) and `timeline-panel` (Timeline), and the `quota` block at `"weight": 0.3` (`0.42` in `tenant-pill.json`). `tenant-pill.json` has no block of the two panels.

In both templates, `rail-resize` sits as the bottom `header` of the `right` stack (`28 px` in `tenant-hairline.json`, `34 px` in `tenant-pill.json`) and cycles the split between `work-main` and `right` through 1/2 (`weight` 1:1), 1/3 (`weight` 2:1), 1/4 (`weight` 3:1) and collapsed (`right-strip` at `44 px`, showing the panel icons vertically and the resize button at the bottom). Because open splits use layout weights, window resizes keep the split ratio automatically, while `"min": 360` on `work-main` keeps the terminal usable and `"min": 44` with no `"max"` on `right` lets every state fit without clamping. `right-strip` is a `column` child after `right-panels`, so `scripts/mods-local layout-plan` still appends opt-in panels (`todo-panel`, `timeline-panel`) into `right-panels` above the bottom button. See `mods-local/rail-resize/README.md`.

In `right-panels`, `artifacts` and `walkr` use their slim default forms and fixed `px` heights with `"min": 42` (their folded header height) so they stay compact at the top of the rail and leave room below them for the `owner-rail` cards even when `tree` is hidden:

- `tenant-hairline.json`: `artifacts` has `"size": { "px": 244 }` (fits header, 5 recent rows, and the not-shown footer) and `walkr` has `"size": { "px": 112 }` (fits header and launch link; waiting rows scroll inside the block).
- `tenant-pill.json`: `artifacts` has `"size": { "px": 322 }` and `walkr` has `"size": { "px": 116 }` for the taller pill rows.
- To restore the full form of either panel in a personal layout, add `"props": { "full": true }` to its block `content` (and switch `size` back to `{ "weight": 1 }` if you want it to fill remaining space). Because `walkr` is the last visible block when no owner-task cards show and has a `px` size, edit its `size.px` in the layout file to change its height (or temporarily show a panel below it to drag).

In both templates, `owner-rail` uses two cooperating blocks with no overlay window: the always-loaded host block (`owner-rail` in `work-main` at `0 px` with `"place": "right"`) owns the single WebSocket connection, and the display block (`owner-rail-right` at the end of `right-panels` at `0 px` with `"role": "display"`, `"host": "owner-rail"`) draws the one-column cards without opening a second connection. When a coordinator has open owner tasks in the active space, the host reveals a hidden `right` rail if needed (and hides it again at close unless the owner changed rail or panel visibility meanwhile), resizes `owner-rail-right` via `layout.resize` so its first card row aligns with the matching tagged row (`[A]`, or the first open row) under the latest `Next` heading in the lone active terminal (local or remote via `props.machine`, including alternate-screen fullscreen TUIs where `panes().scroll` is `null` and while the agent works on a later prompt below the report, clamping at the top of the room allowed by sibling panels when the row is near the top of the rail), lowers fixed-height panels (`artifacts`, `walkr`) toward `1 px` above their fold headers (`min + 1`, so `fold.js` never reads a lowered panel as folded and folding or unfolding keeps the pre-card height) when needed so cards always keep a usable height (restoring each panel's old size on close, across a mod reload, and when switching back to a layout or restarting the app, while keeping any size the owner dragged by hand), and falls back to drawing under the terminal in `work-main` with a positive usable height if the right rail cannot show the cards (without repeatedly showing and hiding a hidden rail whose display never registers). Closing a copy during `layout.switch` runs no restore command on the incoming layout and preserves the outgoing layout's restore records until that layout loads again. When the active pane is scrolled up in history, a tab has two or more panes, or no `Next` heading with report items is on screen, the block falls back to `380 px` at the bottom of `right-panels`. While cards show — in both exact and fallback modes — the mod temporarily widens a pixel-sized `right` rail (up to `480 px` when the baseline is `480 px` or less, or by up to `140 px` up to `right.max` when wider than `480 px`, keeping at least `360 px` for the terminal) only as far as every `Next` row still fits in at most two terminal lines, skips widening for weighted (non-pixel) `right` nodes or unknown terminal `cols`, records its last placement decision in `shared("owner-rail.place")`, adopts any width set by hand while cards show as the width to keep on close, and restores the baseline width and `0 px` block height when cards close (including across a mod reload or layout switch). Personal layouts that omit `"place": "right"` keep the bottom strip under the terminal in `work-main` with its existing height limits unchanged; personal layouts that already have `owner-rail` with `"place": "right"` in `work-main` keep that block untouched and append `owner-rail-right` to the end of `right-panels.children` (after any opt-in panels). See `mods-local/owner-rail/README.md`.

In the left rail, `sidebar` stays non-resizable around the fixed `brand`, `overview-entry` and `sidebar-footer` blocks. Between the entry and the inner resizable column `sidebar-lists` (`"size": { "weight": 1 }`) sits the Overview panel `overview` (`"close_on_focus": true`, `"hidden": true`, `"size": { "weight": 0.5 }`). The entry shows and hides it; when it shows, it pushes `sidebar-lists` down, and the lists keep showing below it with less height. The panel sets its own weight: as high as its content, at most half of the height that it shares with `sidebar-lists`, and not into the height that the button row and the switched-on list blocks need; above that its list scrolls. This keeps the lists usable in an ordinary window, not at every height: in a very short window the panel keeps its head and about one row, and the blocks at the bottom of `sidebar-lists` are cut (`mods-local/overview/README.md`, "The height"). When the left rail is folded (under 160 px), a click on the closed Overview entry widens the rail (to the width that its fold button saved, else 268 px, as the fold button) and shows the panel.

`sidebar-lists` holds, top to bottom:

- `sidebar-switches`: the row of the Quota, Hosts and Agents buttons, fixed at 32 px (hairline) or 34 px (pill) with equal `min` and `max`, so a drag of its boundary changes nothing.
- `spaces`, `quota`, `hosts` (the `overview` mod with `"view": "hosts"`) and `agents`, with weights: dragging a boundary between two of them resizes only those two while neither is at its `min`, and saves their sizes by block id.

A button shows or hides its block (`layout.show` / `layout.hide`); the app saves the `hidden` flag with the layout's clicks. A hidden block takes no space, and Spaces, which has no button, takes what the others leave. The templates start with Quota on, Hosts on and Agents off (`"hidden": true` on `agents`). The Overview panel sits above the button row, so the buttons work while it shows, and in the folded rail the row draws no button; each component keeps its state. See `mods-local/sidebar-switches/README.md`.

## Switching looks with `layout.switch`

To change the look, switch to the other layout with `layout.switch`. No layout file is edited in place:

- Open the command palette and choose `Layout: Tenant-pill` or `Layout: Tenant-hairline` (Herdr's built-in layout entries, `defaults/frame/palette/main.js`). Typing `look` or `tenant` matches both entries. Of the two, `pill` matches only `Layout: Tenant-pill`, and `hairline` matches only `Layout: Tenant-hairline`. The palette matches loosely, so the same words can also match theme entries, for example `Theme: tokyo pill`.
- Or run `herdr-app do layout.switch '{"name":"tenant-hairline"}'` / `'{"name":"tenant-pill"}'`.
- Do not name a layout `tokyo-pill` or `obsidian-hairline`. The palette treats a theme with the name of a layout as that layout's own theme: it hides `Theme: <name>` while a different layout is active.

The layout gives the spacing and the theme. Each local mod that uses `../_lib/look.js` picks its shapes from the theme (`settings().theme`): a theme whose name ends in `-hairline` gives hairline shapes, every other theme gives pill shapes. A mod that does not use `look.js` keeps its own shapes.

No mod edits a layout file. The app still saves click state (see below), and mods still keep their own storage in `data/<mod>/` of the app home.

## Personal layouts

- **The app's clicks belong to one layout**: hidden blocks (also the components that the left rail's buttons switch), panel sizes, the active child of a stack, and the theme pick are saved per layout in `layouts/.state/<name>.json` of the app home.
- **The Files/Changes choice follows a switch**: `flat-tabs` keeps the open panel (Files, Changes or none) of each space in its own store, `data/flat-tabs/store.json`. Both templates use `flat-tabs` without `props`, so they share that store. Open Changes in `tenant-pill`, switch to `tenant-hairline` in the same space, and `flat-tabs` opens Changes there too, although the hairline template starts with the panel hidden.
- **Structural edits go into both**: if you add, move, or remove a block or change a mod's `props` (such as `spaces-status`'s `props.helper` or `owner-rail`'s `props.address` / optional `props.machine`), apply the same change to both layout files.
- **No zero-spacing restore step is needed**: `flat-tabs/look-switch.js` was never installed in a live app home, so existing personal layouts keep their original spacing intact.

## Install

Install with `scripts/mods-local install` from this checkout: it copies each mod of
`mods-local/` (the opt-in mods only with their flag: `browser` with `--with-browser`, the panels
`todo-panel` with `--with-todo-panel` and `timeline-panel` with `--with-timeline-panel`; a panel
whose folder is missing comes without its flag, also with `--no-defaults`, when install writes
`tenant-hairline.json`, which names both, or when the home's `tenant-hairline.json` names it: the
app does not offer a layout whose mod is missing; a panel folder that is there changes only with
its flag), the shared modules of `mods-local/_lib/`, the local themes and the missing layout
templates into the app home (`~/.config/herdr-app` by default), adds
`"ctrl-shift-m": "flat-tabs.toggle-chat"` to `keys.json` one time when that file exists, neither
the key nor the command is bound there and no chord starts with the key, writes the
fork defaults of `defaults-local/` that the home does not have (with the start layout
`tenant-hairline`; see `defaults-local/README.md`), and saves
what it replaces for `scripts/mods-local rollback`. Close the app first,
and read `scripts/mods-local diff` before (it writes nothing).
`scripts/mods-local --help` names the limits.

Templates are neutral (no host names, personal paths, or account names). The install adds a template only when `layouts/` of the app home does not have it, so it never overwrites a personal layout. A home that has an older `tenant-hairline.json` keeps it. To get the new form, close the app, move that file out of `layouts/`, and run `scripts/mods-local install`: it writes the template, because the file is missing (the clicks of the layout stay in `layouts/.state/`). Or keep the file: first install the two panels with `scripts/mods-local install --with-todo-panel --with-timeline-panel` (`layout-plan` adds a block only for an installed panel, and the older file does not name them), then run `scripts/mods-local layout-plan tenant-hairline`, then the same with `--apply`: it adds the two panel blocks at the end of `right-panels`, after `owner-rail-right` (the template has them before it), and the `quota` weight stays. For a personal layout, `scripts/mods-local layout-plan NAME` prints the change that takes a retired `role-set` block out of `layouts/NAME.json` and makes its hairline twin `NAME-hairline.json`; it writes them only with `--apply`.

`flat-tabs` shows a rail button for each block of a panel that it finds, so a block of a panel that is not installed would give a button for an empty block. `tenant-pill.json` has no block of the two panels. With the panels installed, `layout-plan NAME --apply` adds a hidden block of each installed panel after the blocks of the right rail of `layouts/NAME.json`, for example in `right-panels` of these templates:

```json
{ "id": "todo-panel", "type": "block", "hidden": true, "content": { "mod": "todo-panel" }, "size": { "weight": 1 }, "min": 42, "title": "To-do" }
```

The same block goes into the twin `NAME-hairline.json`: a new twin is made from the new layout, and a twin that exists gets the same edit. A layout with the hairline look already (such as `tenant-hairline`) gets no new twin. A panel that has a block gets no second one, and a layout without a node `right` stays as it is. The rail button of the panel in `flat-tabs` then shows and hides the block. `scripts/mods-local rollback` takes the layouts back to their state before the first run of the tool.

## Structural check

`mods-local/flat-tabs/test/layouts-local.test.js` reads the two templates by name and checks that:

- each file parses as JSON;
- each mod that a block names (`content.mod`, the pane header mod, a header mod) has a `main.js` in `mods-local/<mod>/` or `defaults/mods/<mod>/`;
- no block names the retired `role-set` mod;
- in `tenant-hairline.json`, each `gap`, `padding`, `pane.gap` and `pane.radius` is zero or absent (the app reads an absent value as zero).

```sh
scripts/test-mods --unit
```
