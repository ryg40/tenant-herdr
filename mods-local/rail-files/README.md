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

- The root uses the chosen folder in shared key `editor.tree-root`
  (`{ <spaceKey>: "<absolute folder>" }`) when set and valid. Otherwise it uses
  the folder of the space, regardless of focus. Without a space folder, it uses
  the first live space terminal's working folder or your home folder, like the
  editor.
- **Folder path buttons and Home:** The editor's path bar shows Back, Forward,
  Up and one clickable button for each ancestor folder of the current file
  (showing your home folder as `~`, and collapsing middle folders into a `…`
  popup menu when narrow). Back and Forward step through up to 50 visited files
  per space in memory. Clicking a folder button sets that folder in
  `editor.tree-root` (even outside the space); Up sets the parent folder of the
  current tree root; **Home** in the Files block header clears the custom root
  and returns to the space folder. Each space keeps its own root.
- **Revealing the Files block (`editor.tree-reveal`):** Clicking a folder button
  or Up writes `{ space: <spaceKey>, seq }` to `editor.tree-reveal` and ensures
  the right rail and Files block are visible and unfolded. `rail-files` closes
  any open inline preview for that space so the tree shows immediately.
- **Outside-space files and deleted-root fallback:** Clicking a file under a
  chosen root outside the space still opens it in the same space's editor via
  `editor.open-request`. If a chosen custom root folder is deleted or cannot be
  listed, `rail-files` shows a notice, clears that space's `editor.tree-root`
  entry and falls back to the space folder.
- **Git status and ignored files:** Git marks show only when the active tree
  root sits inside a Git repository. Directory listings still show Git-ignored
  files and folders (skipping `.git`).
- Open folders and the selected file for the space folder are saved per space
  key in `localStorage` (`rail-files.spaces`) and come back after a restart.
- With `column` on, a plain click writes a request to `editor.open-request`
  (`_lib/editor/open-request.js`) for the editor of the space.
  With `column` off, the same click opens the preview.
- A modifier-click (`Shift`, `Alt`, `Ctrl` or `Cmd` + click) opens the
  built-in read-only preview inside the block.
- The file shown by the editor (`current: true` in the space's state file)
  is marked in the tree, and its folders expand one time when that file
  changes and lies strictly below the active tree root, without moving scroll
  position. The `state/` folder is watched with `watchFolder` when it exists.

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
