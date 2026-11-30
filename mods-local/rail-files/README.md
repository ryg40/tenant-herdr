# Rail files

Herdr's shipped `files` mod (app 0.1.17) for the Files block of the right
rail, with one change: a click on its header folds the block. The app
replaces a shipped mod at each start, so the change lives in this copy. It
draws the icons of the shipped mod (`mods/files/*.svg`).

## The fold of a rail panel

The panels of the right rail (`rail-files`, `artifacts`, `walkr`)
import the same file `../_lib/fold.js`. A click on the header of a panel sends
`layout.resize` for its block: to the height of the header (42 px), or back to
the size that the block had. The earlier size is kept in
the shared value `rail.folded`. The mark before the name is `▸` for a folded
panel and `▾` for an open one. A copy of a mod that is no block below the
layout node `right` has no mark and folds nothing.

The layout must allow the small height: give each block `"min"` of its
header height (42).

## Install

Linux is Tier 1. macOS is supported next. Windows is not supported.

Install with `scripts/mods-local install` from this checkout: it copies each mod of
`mods-local/` (`browser` only with `--with-browser`), the shared modules of `mods-local/_lib/`,
the local themes and the missing layout templates into the app home (`~/.config/herdr-app` by
default), and saves what it replaces for `scripts/mods-local rollback`. Close the app first,
and read `scripts/mods-local diff` before (it writes nothing).
`scripts/mods-local --help` names the limits.

1. In the layout, give the Files block of the rail `"content": { "mod": "rail-files" }`.
2. Check it: `herdr-app check ~/.config/herdr-app/mods/rail-files`.
