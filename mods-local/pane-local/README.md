# pane-local

Local copy of Herdr's shipped `pane` header mod for `layouts-local/tenant-hairline.json` and
`layouts-local/tenant-pill.json`. Replaces `pane` in the tab frame so a live agent terminal pane
and its chat mode share one 30 px header bar and flip between each other in one click or keystroke.

## What it does

- **Chat button (on a live agent terminal pane)**: appears on the right of the header for every
  live Claude Code, Pi, or agy terminal pane. Clicking **Chat** splits `chat-pane`
  (`chatMode: true`) off that terminal pane and zooms it (`pane.split` + `pane.zoom`) so chat mode
  fills the tab area in place.
- **Terminal button (on a chat-mode pane)**: appears in the same right-hand slot when viewing a
  registered chat-mode `chat-pane`, alongside the bound agent icon, name, terminal label, turn
  count, and live status badge. Clicking **Terminal** closes only the chat mod pane and focuses the
  same terminal pane back in place (`pane.close` + `pane.focus`, plus restoring zoom if the pane
  was zoomed before the flip).
- **Exited bound terminal**: if the paired terminal exits while chat mode is open, the header shows
  an `exited` badge (never pointing to another terminal in the tab). When other panes remain in the
  tab, a **Close chat** button closes only the chat pane; when the chat pane is the only pane left,
  it stays open so the tab does not close unexpectedly.
- **Non-chat-mode panes**: plain shells, other programs, and non-chat-mode `chat-pane` panes
  (Desktop Chat, draft launch, manual Boxes/Classic splits) keep the standard pane header with
  program icon, name, folder, status badge, and hover actions (`split-right`, `split-down`, `zoom`,
  `close`).

## Command and key

- Command: `flat-tabs.toggle-chat` (toggles chat mode on the focused live agent pane, falling back
  to the active space's set coordinator when the focused tab has no agent pane).
- Default key: `ctrl-shift-m`. `scripts/mods-local install` adds `"ctrl-shift-m":
  "flat-tabs.toggle-chat"` to `"global"` in `keys.json` when `keys.json` exists and neither that
  key nor that command is bound there; it never changes or removes an existing binding.

## Limits

- **Tabs with 2 or more panes**: chat mode enters via `pane.split` and `pane.zoom`, so while chat
  mode is open it hides the other panes of that tab too. Flipping back via **Terminal** or
  `flat-tabs.toggle-chat` closes the chat pane and restores the tab's pane count and zoom state
  from before the flip.

## Upstream sync

`mod.json` records `cloned_from` (`pane`) and `mods-local/UPSTREAM-BASES.json` tracks the shipped
files of `defaults/mods/pane/`. When `scripts/test-mods --unit` reports a change in
`defaults/mods/pane/`:

1. Inspect the upstream change with `git diff <recorded commit> <new commit> -- defaults/mods/pane`.
2. Port relevant header changes into `mods-local/pane-local/main.js`, keeping the chat-mode
   toggle, coordinator badge, and `../_lib/look.js` hairline/pill styling.
3. Update `cloned_from.version` and `cloned_from.commit` in `mods-local/pane-local/mod.json`, then
   run `node scripts/check-upstream-forks.mjs --update --commit <new commit> pane-local`.

Uses `../_lib/chat-mode.js`, `../_lib/chat-target.js`, `../_lib/coordinator.js`,
`../_lib/coordinator-chip.js`, `../_lib/look.js`, and `../_lib/transcript.js`. The `chat.svg` icon
uses the Lucide `message-square` shape (ISC License).
