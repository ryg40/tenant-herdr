# To-do panel

A right-rail mod that keeps one Markdown to-do list for each project in the mod storage of the Herdr app home. The project is the main Git checkout of the focused local terminal, so linked worktrees share one list.

## Features

- **Header and fold:** shows the open to-do count for the active tab and folds the rail block to its 42 px header on click (`../_lib/fold.js`).
- **Project and All tabs:** switches between the focused project's list and all saved project lists. On the **All** tab, a new to-do goes to the project of the focused local terminal.
- **Edit and manage:** add box, tick/untick, inline edit (double-click or hover button), delete (hover button), and a **Done** section that starts folded. Send, Edit and Delete buttons appear only on hover (or while the Send picker is open).
- **Due dates:** `@today`, `@tomorrow` (`@tmr`, `@tmrw`), `@yesterday`, weekdays (`@mon`..`@sun`, `@fri`), or `@YYYY-MM-DD` set a due date. Overdue open items use the theme's overdue color (`ansi1`).
- **Send to running agent:** opens a picker of running local agents (same-project agents first) and sends through the shared send rules in `mods-local/_lib/send.js` and `mods-local/_lib/deliver.js` (`hc send --json --if <state> --if-app <app>`). Sends to blocked agents or agents whose state changed are refused with the messages of `chat-pane`. After a confirmed send, the row shows a short `sent` mark.
- **Overdue count on the rail button:** the right-rail copy publishes `{ count, at }` (open overdue items across saved projects) to the shared key `todo-panel.overdue` when lists load, change, and every 60 seconds. While the panel is hidden or folded, `flat-tabs` shows that count on the **To-do** rail button (`mods-local/flat-tabs/rail-mark.js`). Because a mod copy starts only the first time its block shows, no count appears until the To-do block has shown once in this run.
- **Look:** adapts between Obsidian Hairline and Tokyo Pill via `../_lib/look.js`.

## Storage and Markdown format

List files live only in `${appHome()}/data/todo-panel/` as `todo-<slug>-<hash>.md` (the 32-bit FNV-1a hash of the normalized main checkout path keeps projects with the same folder name separate).

```markdown
<!-- todo-panel -->
<!-- project: /path/to/repo -->
- [ ] Fix flaky test <!-- due: 2026-12-01 -->
- [x] Ship release <!-- done: 2026-11-29 -->
```

Reads and writes preserve every physical line in the file, including lines the panel does not parse (headings, blank lines, plain notes, and extra HTML comments), and use atomic snapshot checks (`writeTextFile`).

## Out of scope

No `todo` CLI command, no agent rule, no prompt hook, no Set up button, no `TODO.md` sync, no lists on remote machines, no multi-select, and no Log or Sync switches.

## Install and add to a layout

Linux is Tier 1. macOS is supported next. Windows is not supported.

`layouts-local/tenant-hairline.json` has the hidden `todo-panel` block; `layouts-local/tenant-pill.json` does not. Close Herdr before writing to the app home:

1. Install the local mods with the To-do panel flag:
   ```sh
   scripts/mods-local install --with-todo-panel
   ```
   The panel comes without its flag, also with `--no-defaults`, when the home has no `mods/todo-panel/` and `tenant-hairline.json` names it: install writes `layouts-local/tenant-hairline.json` (the home has no `layouts/tenant-hairline.json`), or the home's file names it. A panel folder that is there is replaced or updated only with the flag.
2. Preview, then apply, the layout plan for your layout (for example `personal`) to add the hidden `todo-panel` block to its right rail and hairline twin:
   ```sh
   scripts/mods-local layout-plan personal
   scripts/mods-local layout-plan personal --apply
   ```
3. Reopen Herdr and click the **To-do** button in the tab bar (`flat-tabs`) to show or hide the panel.

`scripts/mods-local rollback` removes the installed panel and restores the layout.

## Tests and check

```sh
scripts/test-mods --unit
scripts/test-mods --check
```

Or check the mod alone against an isolated app home:

```sh
HERDR_APP_HOME=$(mktemp -d) herdr-app check ~/.config/herdr-app/mods/todo-panel
```

## Credit

Concept source: [herunan/herdr-over9k](https://github.com/herunan/herdr-over9k) (`over9k-todo`, MIT).
