# timeline-panel

A right-rail mod that lists one row for each prompt of the focused agent session (Claude Code, Pi, or agy). It reads the session incrementally through the shared modules in `mods-local/_lib/` and keeps no copy of a reader.

## Install and add to a layout

Linux and macOS are supported. Windows is not supported.

1. Close Herdr, inspect the plan with `scripts/mods-local diff --with-timeline-panel`, then install:
   ```sh
   scripts/mods-local install --with-timeline-panel
   ```
   The panel comes without its flag, also with `--no-defaults`, when the home has no `mods/timeline-panel/` and `tenant-hairline.json` names it: install writes `layouts-local/tenant-hairline.json` (the home has no `layouts/tenant-hairline.json`), or the home's file names it. A panel folder that is there is replaced or updated only with the flag.
2. Add the hidden `timeline-panel` block to the right rail of a personal layout (and its hairline twin, if any):
   ```sh
   scripts/mods-local layout-plan <layout-name>
   scripts/mods-local layout-plan <layout-name> --apply
   ```
3. Reopen Herdr and click the **Timeline** button in the top-right rail buttons of `flat-tabs` to show or hide the panel.

`layouts-local/tenant-hairline.json` has the hidden `timeline-panel` block already; `layouts-local/tenant-pill.json` does not. `scripts/mods-local rollback` removes the installed mod and restores the layout.

## What it shows

- **Header**: fold toggle (via `../_lib/fold.js`), title, prompt count badge, and token totals (`↓` output and `ctx` using the same formula and helpers as `chat-pane`: input, cache read, cache write, and output from `../_lib/transcript.js`).
- **Sub-header**: live status dot, session/pane label, and model (or agent kind).
- **Folded row** (newest first): chronological prompt number (`#1`, `#2`, ...), time, sender chip for prompts from another agent (`<hc from=...>`, also inside `<pasted_content>`), first line of the prompt, duration (`working` or `done HH:MM`), output tokens, changed-file count, command count, and the first sentence of the reply.
- **Opened row**, in order:
  1. **PROMPT** in a short scrollable box with an **All N lines** / **Compact** toggle when longer than 5 lines;
  2. **CHANGED FILES** (shortened against `~`, with full-path tooltips);
  3. **COMMANDS** showing the first 4 commands with **+ N more** and an **All N** / **Compact** toggle;
  4. **REPLY** as selectable Markdown (`TextView.markdown`), with links filtered through `../_lib/markdown.js`.
- **Keyboard**: `Up` and `Down` move the selection, `Enter` opens or folds the selected row, and `Escape` folds an open row.

## Agents and remote terminals

- **Claude Code**: uses the `desktop-chat` OSC 7501 record (`claude-session.py` hook, see `mods-local/chat-pane/README.md`) or `props.file`. Without the hook record, the process fallback needs Linux `/proc`, so on macOS Claude Code needs the hook or `props.file`.
- **Pi**: uses the `desktop-chat` record of `pi-session.js`, a validated saved pane record, or an unambiguous session file for the terminal's folder.
- **agy (Antigravity CLI)**: runs `mods/_lib/chat_read.py --agent agy --pid <foreground pid> --shell-pid <terminal pid>` on Linux only. Automatic discovery reads Linux `/proc`; on macOS, live `agy` terminals show no session (use `props.file` to preview a local transcript file). After `/fork` or `/resume`, the reader switches to the new `transcript_full.jsonl` from offset 0 and clears rows from the old session. Defaults: a fork shows only its own prompts, and a subagent row does not open the subagent's log.
- **Remote terminals**: for a terminal on another machine (`<machine>/<bare>`), `../_lib/chat-read.js` sends `mods/_lib/chat_read.py` as program text (`python3 -I -c`) with `{ on: machine }`, so the other machine needs `python3` on `PATH` and its session files under the account's standard roots.

## Props

- `file` (optional string): path to a local JSONL transcript file to preview directly instead of following the focused terminal.
- `agent` (optional string): `"claude"`, `"pi"`, or `"agy"` when using `file` (defaults to `"claude"`).

## Shared modules

`timeline-panel` imports from `mods-local/_lib/`:

- `chat-read.js` (`readTranscript`, running `chat_read.py`)
- `chat-target.js` (address splitting, live agent detection, `desktop-chat` record parsing, and terminal session metadata)
- `transcript.js` (`TranscriptParser`, `contextPercent`, `formatTokens`, `withAlpha`)
- `markdown.js` (`hexColor`, `imagesAsLinks`, `openExternalUrl`)
- `fold.js` and `look.js` (right-rail header fold and hairline/pill look)

## Credit

Concept adapted from `herunan/herdr-over9k` (`over9k-timeline`): https://github.com/herunan/herdr-over9k (MIT License).
