# Local layout templates

Neutral layout templates for the local mod suite in `mods-local/`, one per look:

- `tenant-pill.json`: `theme: "tokyo-pill"` with standard card spacing (`padding: 8`, `gap: 8`, rounded `sidebar` and `pane` frames).
- `tenant-hairline.json`: `theme: "obsidian-hairline"` with zero inner spacing (`padding: 0`, `gap: 0`, `radius: 0`, `pane.gap: 0`, `pane.radius: 0`) and `1 px` hairline dividers between panels.

Both layouts set `"toast": "toast-local"` at the root so notifications use the local toast mod (`mods-local/toast-local/README.md`), and carry the same block set, except the two panel blocks that only `tenant-hairline.json` has (below): `workspace-chrome-local` (`brand` and `sidebar-footer`), `overview` (sidebar `entry`, `panel` between the entry and `sidebar-lists`, and the `hosts` component in `sidebar-lists`), `sidebar-switches`, `spaces-status` (with the placeholder `"helper": "herdr-role-set"` and no retired `role-set` block), `quota-meters`, `agents-local`, `flat-tabs`, the active tab block (pane header `pane-local`) inside `work-main` (`"min": 360`), the hidden `Files`/`Changes` slide-out (`files`, `changes`), the right rail (`right` stack with `"min": 44` and no `"max"`, bottom `header` running `rail-resize`, `right-panels` holding `rail-files`, `artifacts`, `walkr`, and `right-strip` holding the collapsed icon strip of `rail-resize`), and `workspace-status-local`. Neither template includes `owner-rail`; owner cards show on the phone, and a personal layout that wants the desktop panel can add `owner-rail` per `mods-local/owner-rail/README.md`.

`tenant-hairline.json` is the start layout of the fork defaults (`defaults-local/`) and has the owner's form: in `right-panels`, after `walkr`, the hidden blocks of the panels `todo-panel` (To-do) and `timeline-panel` (Timeline), and the `quota` block at `"weight": 0.3` (`0.42` in `tenant-pill.json`). `tenant-pill.json` has no block of the two panels.

In both templates, `rail-resize` sits as the bottom `header` of the `right` stack (`28 px` in `tenant-hairline.json`, `34 px` in `tenant-pill.json`) and cycles the split between `work-main` and `right` through 1/2 (`weight` 1:1), 1/3 (`weight` 2:1), 1/4 (`weight` 3:1) and collapsed (`right-strip` at `44 px`, showing the panel icons vertically and the resize button at the bottom). Because open splits use layout weights, window resizes keep the split ratio automatically, while `"min": 360` on `work-main` keeps the terminal usable and `"min": 44` with no `"max"` on `right` lets every state fit without clamping. `right-strip` is a `column` child after `right-panels`, so `scripts/mods-local layout-plan` still appends opt-in panels (`todo-panel`, `timeline-panel`) into `right-panels` above the bottom button. See `mods-local/rail-resize/README.md`.

In `right-panels`, `artifacts` and `walkr` use their slim default forms and fixed `px` heights with `"min": 42` (their folded header height) so they stay compact at the top of the rail even when `tree` is hidden:

- `tenant-hairline.json`: `artifacts` has `"size": { "px": 244 }` (fits header, 5 recent rows, and the not-shown footer) and `walkr` has `"size": { "px": 112 }` (fits header and launch link; waiting rows scroll inside the block).
- `tenant-pill.json`: `artifacts` has `"size": { "px": 322 }` and `walkr` has `"size": { "px": 116 }` for the taller pill rows.
- To restore the full form of either panel in a personal layout, add `"props": { "full": true }` to its block `content` (and switch `size` back to `{ "weight": 1 }` if you want it to fill remaining space). Because `walkr` is the last visible block and has a `px` size, edit its `size.px` in the layout file to change its height (or temporarily show a panel below it to drag).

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
- **Structural edits go into both**: if you add, move, or remove a block or change a mod's `props` (such as `spaces-status`'s `props.helper` or `owner-rail`'s `props.sources`, or its `props.address` / optional `props.machine`), apply the same change to both layout files.
- **No zero-spacing restore step is needed**: `flat-tabs/look-switch.js` was never installed in a live app home, so existing personal layouts keep their original spacing intact.

## Install

Install with `scripts/mods-local install` from this checkout: it copies each mod of
`mods-local/` (the opt-in panels
`todo-panel` with `--with-todo-panel` and `timeline-panel` with `--with-timeline-panel`; a panel
whose folder is missing comes without its flag, also with `--no-defaults`, when install writes
`tenant-hairline.json`, which names both, or when the home's `tenant-hairline.json` names it: the
app does not offer a layout whose mod is missing; a panel folder that is there changes only with
its flag), the shared modules of `mods-local/_lib/`, the local themes and the missing layout
templates into the app home (`~/.config/herdr-app` by default).
It installs missing fork defaults, including the start layout `tenant-hairline`
(see `defaults-local/README.md`). It saves what it replaces for `scripts/mods-local rollback`.

On a Mac, the fork uses `keys.macos.json` as the source for the home's `keys.json`.
The tool keeps personal bindings. It can add only the shortcut for `flat-tabs.toggle-chat`:
`cmd-shift-m` on a Mac or `ctrl-shift-m` elsewhere. It adds it once if neither the key nor the
command has a binding and no chord starts with the key.

Close the app first. Run `scripts/mods-local diff` to see the plan without changing files.
`scripts/mods-local --help` names the limits.

Templates are neutral (no host names, personal paths, or account names). The install adds a template only when `layouts/` of the app home does not have it, so it never overwrites a personal layout. A home that has an older `tenant-hairline.json` keeps it. To get the new form, close the app, move that file out of `layouts/`, and run `scripts/mods-local install`: it writes the template, because the file is missing (the clicks of the layout stay in `layouts/.state/`). Or keep the file: first install the two panels with `scripts/mods-local install --with-todo-panel --with-timeline-panel` (`layout-plan` adds a block only for an installed panel, and the older file does not name them), then run `scripts/mods-local layout-plan tenant-hairline`, then the same with `--apply`: it adds the two panel blocks at the end of `right-panels`, and the `quota` weight stays. For a personal layout, `scripts/mods-local layout-plan NAME` prints the change that takes a retired `role-set` block out of `layouts/NAME.json` and makes its hairline twin `NAME-hairline.json`; it writes them only with `--apply`.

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
