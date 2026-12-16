# plus-menu

This local replacement for `new-menu` adds **Desktop Chat** below **Start an agent**. **Terminal** stays first. The normal agent rows and their `1`-`9` shortcuts still open terminal tabs. The chat rows use `knownAgents()` for the space's machine and the `chat-agent.js` support rule shared with `chat-pane`. If the machine changes, reopen the menu to check the new machine.

Agent terminal tabs follow the running program name. Desktop Chat keeps the selected agent name on the draft tab.

## What opens

Desktop Chat opens a draft chat: a tab whose only pane is `chat-pane`, with
`runResult("tab.new", {name, space, mod: "chat-pane", props: {pendingLaunch}})`. No agent
starts yet. `pendingLaunch` holds a durable draft ID (`randomUUID()` of the `"crypto"` module), the agent row (key,
name, the `run` argv of `knownAgents()`), the space with its machine, and the folder of the
terminal that the menu was opened from when it is a terminal of that space on its machine (the
agent starts there, as a direct start would; else in the app's default folder). A folder whose
name holds a control character, such as a tab or a newline, is not kept: that agent starts in
the default folder too. The menu
records the draft's tab and pane by its ID in shared state (`chat-pane.draft-tabs`); the first
Send finds the draft's space by that record, so another window, which has no record, starts
nothing. The first Send of the draft starts the agent with that message as its first prompt, opens the bound chat
beside it, and closes the draft when it is unchanged (`chat-pane` README, prop
`pendingLaunch`). Before the first Send, the draft offers a model picker (for Pi, from the profile's
`enabledModels` on the space's machine; for Claude Code, a fixed list) and a fixed thinking (Pi) or
effort (Claude Code) picker, both starting at `Default`; any non-default choice is passed before
`--` unless `run` already sets that flag. Send a draft from the window that made it. Each Desktop Chat agent gets a fresh
`--session-id` and the file of the installed `chat-pane` (on the space's machine) that reports
the live session ID and path: Pi the `pi-session.js` extension, Claude Code the
`claude-session.py` hook as `--settings` JSON text. So a menu chat of Claude Code sends
follow-ups with no change of the Claude Code settings. When the menu's Claude Code command has
its own `--settings`, the chat adds none and keeps the owner's (Claude Code uses only the last
one); then the hook must be in those settings or in the Claude Code settings, which
`scripts/mods-local claude-hook` adds for a Claude Code started by hand (`chat-pane` README). When the file is not on that
machine, the draft starts nothing and says so. An agent command (`run`) that holds the word `--`
starts nothing too: the chat's options and its own `--` go after the words of the command, and
after an earlier `--` they would be prompt text. The draft says so: remove `--` and the words
after it from `run` in `programs.json`, then open a new Desktop Chat. Claude Code's folder trust
question shows in the chat as a card with **Terminal**: the owner answers it in the terminal,
and the first message runs after that.

The window itself runs the command (`runResult()`): no program starts, so the menu needs no
path of the app's executable. Even for a remote space, the local window runs it. A failed
reply leaves no draft and shows a notification.

## Install or roll back

Linux and macOS are supported. Windows is not supported.

`plus-menu` needs a Herdr app that has `runResult()` (a fork patch of this repository). In an older app the import fails and the mod does not load.

Install with `scripts/mods-local install` from this checkout: it copies each mod of
`mods-local/`, the shared modules of `mods-local/_lib/`,
the local themes and the missing layout templates into the app home (`~/.config/herdr-app` by
default), and saves what it replaces for `scripts/mods-local rollback`.
The two right-rail panels `todo-panel` and `timeline-panel` come without a flag when a
layout template needs them and their folder is missing. Otherwise, and for each later
update, they need `--with-todo-panel` or `--with-timeline-panel`. Close the app first,
and read `scripts/mods-local diff` before (it writes nothing).
`scripts/mods-local --help` names the limits.

1. Use the install on each viewer: it puts in `chat-pane`, `plus-menu` and `flat-tabs`, whose `+` popup opens `plus-menu`. Use a layout that shows `flat-tabs` (the templates do); do not edit a shipped layout or mod.
2. For remote launches, `chat-pane` (with `pi-session.js` and `claude-session.py`) must be under `mods/` in the agent machine's Herdr home too. The tool writes only into a local app home: run it on that machine, or copy the folder there. The agent machine needs `python3` and `ps`, Pi with `--session-id` and `--extension`, and Claude Code with `--session-id` and `--settings`.
3. Run `herdr-app check` on both installed mod folders, or give the install `--bin <herdr-app>`. Open `+` and check that **Terminal** is first.
4. To roll back, run `scripts/mods-local rollback`: it puts back what the tool changed for all mods at once, `chat-pane` too, which open chat panes need. An edit of an installed file makes the rollback refuse that file until `--force`.

Both mods import the chat agent support rule from the shared folder: `../_lib/chat-agent.js`. `node --test mods-local/plus-menu/` checks the window command; the tests of the first Send are in `chat-pane`.
