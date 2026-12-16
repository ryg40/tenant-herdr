# Rail files

Herdr's shipped `files` mod (app 0.1.21) for the Files block of the right
rail, with two local changes: a click on its header folds the block, and when
the local editor and `tree` are on, the tree belongs to the space.
A plain click opens a file in the editor only with `tree` and `column` on. The app replaces a shipped mod at each start, so the
changes live in this copy. It draws the icons of the shipped mod
(`mods/files/*.svg`).

The Files and Changes panels share Git status scans for each repository on each machine.
The tree pauses regular scans while the window lacks focus. The editor state watch stays active.

## Editor tree (per space)

When `editor.features` has `enabled` and `tree` set to `true` for a local
space:

- The root stays on the folder of the space and does not follow the focused
  pane. Without a space folder, it uses the first live space terminal's
  working folder or the home folder, like the editor.
- Open folders and the selected file are saved per space key in
  `localStorage` (`rail-files.spaces`) and come back after a restart.
- With `column` on, a plain click writes a request to `editor.open-request`
  (`_lib/editor/open-request.js`) for the editor of the space.
  With `column` off, the same click opens the preview.
- A modifier-click (`Shift`, `Alt`, `Ctrl` or `Cmd` + click) opens the
  built-in read-only preview inside the block.
- The file shown by the editor (`current: true` in the space's state file)
  is marked in the tree, and its folders expand one time when that file
  changes without moving the scroll position. The `state/` folder is watched
  with `watchFolder` when it exists.

When `enabled` or `tree` is off, or for a remote space, the tree follows
the pane and previews files. In both modes, a folder closes if it fails to load.

## The fold of a rail panel

The panels of the right rail (`rail-files`, `artifacts`, `walkr`)
import the same file `../_lib/fold.js`. A click on the header of a panel sends
`layout.resize` for its block: to the height of the header (42 px), or back to
the size that the block had. The earlier size is kept in
the shared value `rail.folded`. The mark before the name is `▸` for a folded
panel and `▾` for an open one. A copy of a mod that is no block below the
layout node `right` has no mark and folds nothing.

Give each block a `"min"` of 42 to allow folding.
For a panel without a frame, set `"props": { "bare": true }` in its content.
Use `"min": 32` for the shorter header. The existing 42 px minimum keeps the taller header.

## Install

Linux and macOS are supported. Windows is not supported.

Install with `scripts/mods-local install` from this checkout: it copies each mod of
`mods-local/`, the shared modules of `mods-local/_lib/`,
the local themes and the missing layout templates into the app home (`~/.config/herdr-app` by
default), and saves what it replaces for `scripts/mods-local rollback`.
The two right-rail panels `todo-panel` and `timeline-panel` come without a flag when a
layout template needs them and their folder is missing. Otherwise, and for each later
update, they need `--with-todo-panel` or `--with-timeline-panel`. Close the app first,
and read `scripts/mods-local diff` before (it writes nothing).
`scripts/mods-local --help` names the limits.

1. In the layout, give the Files block of the rail `"content": { "mod": "rail-files" }`.
2. Check it: `herdr-app check ~/.config/herdr-app/mods/rail-files`.
