# Fork defaults

The defaults of this fork: the owner's choices that `scripts/mods-local install` writes into a
Herdr app home where a person did not choose a value. The app does not read this folder; only
the install tool does.

| File | Written into the app home | Default |
| --- | --- | --- |
| `settings.json` | `settings.json` | `"ui_font": "JetBrains Mono"`, `"theme": "claude-dark"` (`themes-local/claude-dark.json`) |
| `shared.json` | `shared.json` | `"layout": "tenant-hairline"`: the start layout. `"workspace.panels": ["changes"]`: keeps Changes in the top bar while the right-rail Files tree serves as the single file tree. `editor.features`: the editor is off; its other switches default to on. |
| `keys.json` | `keys.json` | Linux and Windows shortcuts, including `alt-shift-t` for `nvim-editor.terminal` |
| `keys.macos.json` | `keys.json` | Mac shortcuts, including all shortcuts from `defaults/keys.macos.json` and `cmd-shift-t` for `nvim-editor.terminal` |

`zoom` and `font_size` are no fork defaults: they depend on the display. The role models of
`shared.json` are no fork default.

## Close the app first

Close the app before `install` and `rollback`. The app reads `settings.json` and `shared.json`
again before saving. The app and the tool can still overwrite each other's changes to the same key
or replace the same file at the same time.

- Install writes these two files only while no app runs on the home. Rollback changes nothing
  while an app may run, and exits 1. To find out, the tool opens and closes the control socket
  `herdr-app.sock` of the home, with nothing sent. Only two states count as "no app": no
  `herdr-app.sock`, or a socket there that refuses the connect. Anything else, such as a folder or
  another file at that path, counts as an app that may run: check that the app is stopped, then
  move that path aside.
- The tool moves `settings.json`, `shared.json` or `keys.json` aside before it puts its version in.
  It removes the version that it moved aside only when that is the version that it planned on and
  its own version is in place. On every other outcome (a program saved the file in the meantime, or
  the tool cannot put its version in), it gives that version back, or keeps it beside the file as
  `<name>.kept-by-mods-local-<time>`. Then it says so, records no write and exits 1.
- An install or rollback that stops after the move leaves the file as
  `.<name>.mods-local-old-<pid>`. The next `install` or `rollback` puts it back while the file is
  absent; else it refuses and names that copy.
- The tool cannot prove that an app that starts in that moment has not read a file yet.
- A command that writes holds a lock of the app home from its first read of the record to its last
  write. A second `install`, `rollback`, `layout-plan --apply` or `claude-hook --apply` on the same
  home refuses until the first one ends. `diff` and the plans without `--apply` take no lock.

## When install writes a default

- `settings.json` and `shared.json`: each key that the file of the home does not have. A key that
  the home has keeps its value.
  - The tool never makes `settings.json`. The app makes it at its first start, with a zoom that
    fits the display. In a home with no `settings.json`, install writes no settings default and
    says that they come with the next install after the first start of the app.
  - The tool makes `shared.json` when the home has none: so the start layout reaches a new home.
- The tool writes the whole `keys.json` only if the record has no marks for key bindings.
  An earlier install record without key marks does not prevent this update.
  The file must be missing or match one of these files byte for byte on the same platform:
  - The current app original in `defaults/` or an earlier one in `src/keys/shipped/`.
  - An app original with only the chat line from an earlier install.
  - An earlier fork default in `keys-earlier/macos/` on a Mac or `keys-earlier/` elsewhere.
- The tool keeps personal shortcuts. It can add only the global shortcut for `flat-tabs.toggle-chat`:
  `cmd-shift-m` on a Mac or `ctrl-shift-m` elsewhere. The tool adds it once, even with
  `--no-defaults`, if the file exists and neither the shortcut nor the command has a binding.
  A chord that starts with the shortcut also blocks the change. An existing chat shortcut stays,
  including `ctrl-shift-m` from an earlier Mac install. If you remove a chat shortcut that
  the tool recorded, it does not add another.
- The theme file `themes-local/claude-dark.json`: only when `themes/` of the home has no
  `claude-dark.json`, or still the copy that install wrote. A theme of your own with that name
  stays. An install with `--no-defaults` does not copy it. The file is no setting: a later install
  without `--no-defaults` copies it as any theme of `themes-local/`, and the declined `"theme"` key
  of `settings.json` stays unwritten.
- The panels `todo-panel` and `timeline-panel`: the template `tenant-hairline.json` needs both. A
  panel whose folder `mods/<panel>/` is missing comes without its flag, also with `--no-defaults`,
  when install writes the template (the home has no `layouts/tenant-hairline.json`), or when the
  home's `layouts/tenant-hairline.json` names it. A panel folder that is there is replaced or
  updated only with `--with-todo-panel` or `--with-timeline-panel`.
- Each default one time. The record of the tool, `.local-mods-installed.json`, marks each default
  that install wrote, or found set by the person, or that `--no-defaults` declined. A default with
  a mark is never written again, so a default that a person removes later does not come back. The
  same holds after the escape hatch `ctrl-alt-shift-escape`, which gives the home the app's own keys.
- Before each write the record gets a pending mark, and after the write the mark of the write. An
  install that stops in between leaves the pending mark. A pending mark proves no write, also when
  the file holds the planned value: a person can have saved it. So the next run keeps the file as
  it is, counts the default as done (the mark kept), and claims no write of it: rollback does not
  remove or change that value.

## Mac shortcuts

The fork keeps the app's Mac shortcuts and adds these bindings.
In a shortcut, `cmd` means Command and `alt` means Option.
A space separates two keystrokes.

| Shortcut | Action |
| --- | --- |
| `cmd-shift-m` | Show or hide chat |
| `cmd-alt-b` | Show or hide the right panel |
| `cmd-alt-shift-b` | Show or hide the status bar |
| `cmd-alt-shift-w` | Close this window. macOS uses `cmd-alt-w` to close all windows of an app. |
| `cmd-shift-e` | Show or hide the editor |
| `cmd-shift-j` | Move focus between the editor and the previous pane |
| `cmd-shift-k` | Start or stop block selection |
| `cmd-shift-s` | Send the marks now |
| `cmd-shift-u` | Add the marks to the queue |
| `cmd-shift-v` | Switch between Preview and Source |
| `cmd-shift-t` | Toggle the terminal below the editor (`nvim-editor.terminal`; `alt-shift-t` on Linux) |
| `ctrl-b x` | Close the pane |
| `ctrl-b v` | Split the pane to the right |
| `ctrl-b -` | Split the pane down |
| `ctrl-b ctrl-b` | Send Ctrl+B to the terminal program |

## The start layout

Install writes `"layout": "tenant-hairline"` into each home whose `shared.json` has no `"layout"`
key, or that has no `shared.json`. A home whose `shared.json` has the key keeps its value. The app
writes `"layout"` into `shared.json` each time it shows a layout, also `"main"` at its first start,
so a home where the app has run has the key.

To start a new home with this layout, install before the first start of the app:

```sh
mkdir -p ~/.config/herdr-app
scripts/mods-local install
```

Then start the app one time, close it, and run `scripts/mods-local install` again: the app made
`settings.json` at its first start, and this install adds the settings defaults to it.

If the home has the key, open the palette (Command+Shift+P on a Mac, Ctrl+Shift+P elsewhere).
Choose `Layout: Tenant-hairline` once. The app keeps that choice.

## Keep the app's own defaults

```sh
scripts/mods-local install --no-defaults
```

This writes no fork default and marks each one as declined: a later `install` without the flag
does not write them either. A later `install` without the flag copies the theme file
`claude-dark.json` all the same (see above); `settings.json` keeps its own `"theme"`.

## Rollback

`scripts/mods-local rollback` takes back what install wrote:

- A key of `settings.json` or `shared.json`, only while it holds the value that install wrote and
  the record shows that write. A key that a person changed since stays. Rollback removes the whole
  file only when install made it and nothing else is in it after that; else it writes the file
  without the key, and the other keys stay as they are. These keys go first: rollback stops at
  the first of the two files that it cannot write, and changes no other file of the install.
- After each of these files, the record claims its keys and the file no more: a later rollback
  leaves a value that a person saves after it. The keys keep a mark, so no later install writes
  them again.
- Rollback removes no layout, theme or mod that a selection which stays after it needs: the layout
  of `shared.json` (also a key that rollback leaves, such as a pending key or a key that is there
  twice), the mods and the theme that this layout names, and the theme of `settings.json`. Then it
  names them, changes nothing and exits 1: choose another layout or theme in the app, close it, and
  run rollback again.
- `keys.json` as it was before the first install, as for the other files of the tool. A
  `keys.json` that a person changed after the install is refused, by name, unless `--force`: then
  rollback saves it first.
- A rollback that ends with exit 1 keeps every mark of the fork defaults.
- A whole rollback is the uninstall: it removes the record with all its marks, also the declines of
  `--no-defaults`. So after a rollback, pass `--no-defaults` again at the next install to keep the
  app's own defaults.
- A rollback can change the white space of an empty JSON object: a `settings.json` or `shared.json`
  that was an empty object with blank lines before the install is `{}` after the rollback, with the
  line end of the file.

## Limits of the tool

- The tool does not guard against a second program of the same user that replaces the app home
  folder, for example by a link to another folder, while the tool runs.
- The same holds for `~/.local/bin` of `--with-chat-bridge` and each folder on its path: the tool
  checks the path again before it makes a folder of it, and directly before it writes or removes
  the launcher, not during the write.
- A file that another program puts at the launcher path between the last ownership check of the
  tool and its replace or removal is replaced or removed.
- A file that another program swaps in at the launcher path between the placement of the launcher
  and the read of its identity is recorded as the launcher.
- After a run that stopped between the placement of the launcher and its record, `rollback` keeps
  the launcher, names it and settles the record, so remove that file by hand.
- While a stopped launcher write is pending and a file is at the launcher path of the `HOME` of the
  run, `install` and `claude-hook --apply` refuse until a `rollback` ran, as for each other target
  in an unknown state.
- A chat line `ctrl-shift-m` that the tool of an earlier version wrote, and that a person then
  removed, comes back one time at the first install of this version. The tool before the fork
  defaults added it at each run.

## Change a default

- A key that you add to `settings.json` or `shared.json` reaches each home one time, at its next
  install. A new value of a key that is there already does not reach a home that got the old value
  or has its own.
- A new binding reaches only a home that gets the whole file (see above).
  A home with marks for an earlier fork default keeps it.
- Before you change `keys.json`, copy it to `keys-earlier/<yyyymmdd>.json`.
  For `keys.macos.json`, use `keys-earlier/macos/<yyyymmdd>.json`.
  This keeps the originals for each platform separate.
- Put no host value here: no host name, address, account, path, token, window size or click state.
