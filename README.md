# Herdr

## This repository is a fork

This repository is a fork of [herdrdev/herdr-app](https://github.com/herdrdev/herdr-app) with local mods (`mods-local`, `layouts-local`, `themes-local`).
Install it by a build from source. It needs [just](https://github.com/casey/just), Rust and Zig;
[portable-checks.yml](.github/workflows/portable-checks.yml) names the versions of Rust and Zig and the Linux packages.

```sh
git clone --recurse-submodules https://github.com/ryg40/tenant-herdr.git
cd tenant-herdr
just build
scripts/install-linux
```

On macOS, run `scripts/install-macos`; on Windows, run `scripts/install-windows.ps1`. Linux is the main platform of the fork.
Then close the app, and install the local mods with `scripts/mods-local install`.
It also writes the fork defaults of `defaults-local/` (UI font, theme, key bindings and the start layout `tenant-hairline`) where the app home has no value of its own, the UI font and theme only into a `settings.json` that the app made; `--no-defaults` leaves them out. Close the app before you run it.
The start layout goes into each app home whose `shared.json` has no `"layout"` key. The app writes that key at its first start, so to start a new home with this layout, run the install before the first start: [defaults-local/README.md](defaults-local/README.md) gives the steps.

The optional [Neovim editor](mods-local/nvim-editor/README.md) supports only local Linux spaces and is off by default.
It downloads nothing until you run setup.
With a compatible Neovim already installed, `scripts/nvim-editor setup` (or `setup --lazyvim`) downloads the pinned LazyVim plugins from GitHub.
On Linux x86_64, `setup --nvim` downloads only Neovim from GitHub, and `setup --nvim --lazyvim` downloads both.
Add `--dry-run` to list the downloads without fetching them.

This fork sends no telemetry and no feedback, the app does not update itself, and it has no default release address.
By default, the setup screen hides both "Install it for me" and "Update herdr-core" and downloads nothing; instead it shows manual build-from-source steps.
Only when a person sets `HERDR_RELEASES_URL` to a non-empty value do those buttons appear and use that address (including the macOS bundle completion after `hc update`).
A value that is empty after trimming spaces and trailing slashes counts as not set.

### Companion snapshots

The local mods use parts of two other repositories. These are the first snapshot tags that hold those parts:

- [ryg40/tenant-herdr-core](https://github.com/ryg40/tenant-herdr-core), tag `portable/20261201-51dbc3a`: `hc keys` with `--if-blocked`, `--if-app` and `--if-record`, and guarded `hc send` with `--if`, `--if-app` and `--if-record`. Question cards in chat mode send keys only with these conditions (an older or an upstream core makes the card read only), and guarded chat and hand-started Pi first-message sends rely on `hc send --if-record`. On an upstream core, chat Send is refused: send in the terminal.
- [ryg40/tenant-pi](https://github.com/ryg40/tenant-pi), tag `portable/20261201-383f108`: the tracked Claude Code status line and its installer. When the transcript of a Claude Code session does not report the context window, the context bar of chat mode takes it from the cache of this status line. When neither source reports it, the bar shows no percent for that session. [The chat pane document](mods-local/chat-pane/README.md) gives the install steps.
- [ryg40/tenant-pi](https://github.com/ryg40/tenant-pi), tag `portable/20261202-3f2065f`: the section Chatr of servr, the local web server of tenant-pi. It is the reader of the chat bridge (see below). An older tenant-pi has no such section.
- [ryg40/tenant-pi](https://github.com/ryg40/tenant-pi), tag `portable/20261204-196f612`: `herdr-role-set --dry-run` returning `role_models_text` and coordinator rules for `[Herdr app Role models]` (**Copy Subagents** in `spaces-status` stays disabled against an older helper that omits `role_models_text`); the managed `tenant-pi` Pi launcher loading `pi-session.js` in Herdr terminals when `HC_TERMINAL_ID` is non-empty and the installed extension is readable ([Herdr setup in tenant-pi](https://github.com/ryg40/tenant-pi/blob/portable/20261204-196f612/docs/herdr-setup.md)), so `chat-pane` can turn on first-message Send when a live, sendable Pi reports a valid session path under the Pi session roots that the reader confirms is not yet present; and Walkr server protocol 12 (`walkr` accepts protocols 10, 11, 12, 13 and 14 for Compare page lookup, accepts protocols 11, 12, 13 and 14 for Feedback page lookup, reads Feedback and Compare records with or without `ratings`, and omits ratings from the saved-session document).
- [ryg40/tenant-pi](https://github.com/ryg40/tenant-pi), tag `portable/20261207-af47ae3`: the parts of servr and of Walkr that the newer chat bridge and the mod `walkr` use. In the section Chatr, you answer an open question card of Claude Code from the page (`question.answer`), the list groups the terminals by space and shows what a waiting terminal waits for (`space` and `kind` of the bridge), a terminal with no chat has a read-only page of its screen (the mode `screen` of the bridge), and the list also holds the Claude Code coordinators of another machine, each with its thread. For Walkr: server protocol 14 with the optional item field `tileWidth` (the mod does not use the field), and the servr key `publicOrigin`, which the mod reads before the old key `walkrPublicOrigin` to find the address of the Walkr page. An older tenant-pi has none of these parts; the parts of the tags above work as before.
- [ryg40/tenant-pi](https://github.com/ryg40/tenant-pi), tag `portable/20261209-875712b`: the parts of servr, the herdr skill and the quota writers that the newer chat bridge, `quota-meters` and `chat-pane` use. In the section Chatr of servr, open Claude Code permission requests show cards with **Allow** and **Deny** (`request.respond`, whereas an older servr shows no permission card), open Pi questions show an interactive card you can answer from the page also for a Pi coordinator on another machine (an older servr leaves Pi questions read-only), and the list groups local task panes below their coordinator (`coordinator` of the bridge, which an older servr ignores and lists in each pane's own space). The herdr skill writes and moves the `skill.coordinator` label on task panes across handoffs and coordinator changes (without it, the bridge falls back to the core `parent`, so task panes lose their coordinator link after a handoff or reassignment). For the OpenRouter money left, the Pi footer `ops-footer` and the Claude Code status line write `~/.cache/claude-pi-footer/openrouter-usage.json`, which `quota-meters` and the `chat-pane` footer read (an older tenant-pi writes no such file, so no OpenRouter row or chip of the money left shows). An older tenant-pi has none of these parts; the parts of the tags above work as before.
- [ryg40/tenant-pi](https://github.com/ryg40/tenant-pi), tag `portable/20261209-f4fa1b1`: the third Claude account slot of `claude-account` (the `claude3` launcher), whose quota writers write `~/.cache/claude-pi-footer/usage-3.json` and `rate-limits-3.json`, which the `Claude3` row of `quota-meters` reads. An older tenant-pi writes readings only for slots 1 and 2. Without a recent slot 3 reading, `quota-meters` shows no `Claude3` row.
- [ryg40/tenant-pi](https://github.com/ryg40/tenant-pi), tag `portable/20261210-661c054`: the role set helper `herdr-role-set` that knows `google/neon` (Pi with `google-ai-ultra/gemini-4-neon`). A helper from before Google support refuses `google/neon`, so a role set with it fails at Start. The role sets of `spaces-status` also offer `agy/neon`, `agy/opus` and `agy/sonnet`. The helper of the tag `portable/20261210-661c054` refuses all three `agy/*` labels, so a role set with any of them fails at Start with that tag. The helper of the tag `portable/20261214-676a043` (below) accepts all three.
- [ryg40/tenant-pi](https://github.com/ryg40/tenant-pi), tag `portable/20261214-676a043`: the full edition restores `agy/neon` and the agy status line and adds `agy/opus` and `agy/sonnet` to `herdr-role-set`. The Role models window of `spaces-status` lists rows from `herdr-role-set --models` (`table`) and shows dry-run refusals (`start_refusal`); with `portable/20261210-661c054` it reports no model table and keeps the fixed models and the usual Start checks. Unlike that tag, the agy status line writes `agy-session-<id>.json` for the chat context percentage, and `codex-account` and `claude-account` offer `activate` and `deactivate` for `quota-meters` and the `chat-pane` footer (without the session file, no percentage; without preferences in `~/.local/state/tenant-pi/quota-meters/`, the usual meter sources apply). In Chatr, servr now accepts typed answers to Claude Code and Pi questions in the inbox pages as well as the thread page when the bridge offers `respond.free_text` (thread only in `portable/20261210-661c054`).

### Chat bridge

View and send to the chat of a Herdr terminal in a web page. The section Chatr of servr shows the terminals of the core and the thread of one agent terminal, live. You can send a prompt from the page and stop a turn with Stop.
The page, servr and Herdr run on the same machine: the bridge opens no network port and sends nothing over the network.

The chat bridge is a headless Node program of the mod `chat-pane`. Install it and its launcher `herdr-chat-bridge` with `scripts/mods-local install --with-chat-bridge`. It needs `node` and `hc` on the `PATH`, and a running core.
[The chat pane document](mods-local/chat-pane/README.md#chat-bridge-outside-the-app) gives the details, and [docs/chat-stream.md](docs/chat-stream.md) is the contract of its output (version 1).

The parts below about updates, telemetry and feedback describe upstream's release.

Herdr is a desktop app for terminals and coding agents. Keep work in spaces, see which agents need you, and leave terminals running when you close the window.

## Install

> **Upstream's release.** This block installs the release of upstream Herdr, not this fork. For the fork, see [above](#this-repository-is-a-fork).

### Linux and macOS

```sh
curl -fsSL https://releases.herdr.dev/app/install.sh | sh
```

Linux needs a desktop session and a working Vulkan driver. macOS builds are available for Apple Silicon; Intel Mac users can [build from source](#build-from-source). Linux builds are x86-64 and ARM64.

The installer adds Herdr to your apps and puts the command in `~/.local/bin`.
Add that folder to your PATH if the installer asks.
On macOS the app lives in `~/Applications/Herdr.app`.
For drag-and-drop installation on Apple Silicon, download [Herdr.dmg](https://releases.herdr.dev/app/Herdr.dmg) and drag Herdr to Applications.

On macOS (Apple Silicon), you can also install with [Homebrew](https://brew.sh/):

```sh
brew install --cask herdr-app
```

### Windows

Run in PowerShell on x64 Windows with curl and tar installed (Windows 10 1803 or newer):

```powershell
irm https://releases.herdr.dev/app/install.ps1 | iex
```

Herdr appears in the Start menu. The installer adds `%LOCALAPPDATA%\Programs\herdr-app` to your user PATH. Open a new terminal to pick it up.

The shell and PowerShell installers download and run code. Read the [shell installer](distribution/install.sh) or [PowerShell installer](distribution/install.ps1) first if you prefer.
They also install [herdr-core](https://github.com/herdrdev/herdr-core) if it is missing.
The app can help install or update a core it cannot use.

## Find your work

A **space** holds work on one machine, usually in one repo. Each space has **tabs**. Split a tab into **panes** to put terminals or mod panels beside each other.

An unnamed space follows its first terminal's folder. Name a space or tab when you want a label that stays.
New tabs start in the focused terminal's folder.

The agents sidebar brings agents from your spaces into one list, including workers started by another agent.
Agents that report status show as:

- **Working:** still busy.
- **Blocked:** waiting for you.
- **Done:** finished while you were looking elsewhere.
- **Idle:** not working, or a finished agent you have looked at.

Click an agent to see it. A worker without a pane opens in **peek**, over your tab. Keep it as a tab if you want it beside your other work.
Ctrl-click a live terminal address in terminal text to peek at it; use Cmd-click on macOS.
An address such as `t7` means a terminal on the same machine as the terminal showing it. `vps/t7` names one on another machine.

The window arranges terminals. The core runs them.
Closing the window leaves them running; closing a pane or tab ends its terminals.
After a reboot or core crash, kept panes get fresh shells in their last folders, not their old programs.

## Work on another machine

Add an SSH machine from Settings → Machines or the sidebar's Add machine action.
Pick a host from your SSH config or type how SSH reaches it.
Spaces on that machine run their terminals there, not on your computer.

Each machine keeps its spaces, tabs and splits in its core. Connected screens share that structure and the live terminals, but keep their own focus and zoom.
Remote work keeps running when your local window closes or your laptop sleeps, as long as the remote machine and core stay up.

## Make it yours

Open the command palette to find an action by name, or open Settings to change fonts, colors, sounds and other preferences.
Settings > Look also adjusts terminal line height, cell width and scroll speed. All default to 100%; layouts can override them with `terminal_line_height` (0.8–2), `terminal_cell_width` (0.8–2) and `terminal_scroll_speed` (0.1–5).
The built-in layouts include Herdr, Terminals and Herdr 98.
A **layout** arranges the window. **Mods** are small JavaScript programs that draw its panels, menus and dialogs.

Duplicate a shipped layout or mod before changing its structure or code. Your copies stay yours; Herdr updates the shipped ones on start.
Save a personal layout, mod or key file and the window reloads it.
A broken edit keeps the last good version and reports the error.

Ctrl+Shift+P shows every command and its key (Cmd+Shift+P on macOS). Change any key in `keys.json`; see [the keys section](defaults/AGENTS.md#keys-keysjson) of the mod guide for the format, including JSON objects for named, typed command arguments.

On macOS, Cmd+A selects the terminal's whole screen and scrollback, ready for Cmd+C.
In vim and other alternate-screen apps, it selects only that screen.
Linux and Windows keep Ctrl+A for the shell; bind `terminal.select_all` in `keys.json` if desired.

[Layouts and mods](docs/mods.md) · [Commands](docs/commands.md)

## Updates and privacy

Installed releases check for updates in the background and download a new app beside the running one. It takes over when you quit and reopen, or choose the update action. Your terminals keep running in the core.
Settings → Updates shows what is available. What's New opens after an update; you can open it again from the command palette.
Builds from source do not update themselves.

Usage telemetry is on by default in releases. Turn it off in Settings → Privacy.
Mods are trusted code, not sandboxed extensions. Read [security and privacy](docs/security.md) before installing someone else's mod.

## For agents

```sh
herdr-app --skill
```

This prints the agent guide for driving the window. The herdr-core skill points agents here.
Use herdr-core for running and coordinating programs; use the app to change what you see.

```sh
herdr-app ls
herdr-app status
herdr-app commands
```

The first two inspect the open window. The command list also works without one.
See the [command reference](docs/commands.md) for arguments.

## Build from source

For bugs, mod API requests and code contributions, see [Contributing](CONTRIBUTING.md).

Clone this repo with its submodules. Use Rust 1.95.0 and Zig 0.16.0, the versions used in [CI](.github/workflows/ci.yml).
Linux needs the development packages listed in that workflow.

```sh
git clone --recurse-submodules https://github.com/herdrdev/herdr-app.git
cd herdr-app
just build
just test
just install
```

Install [just](https://github.com/casey/just) to use these recipes.
The platform installer builds a release and adds the app to your desktop.
On Linux it links to this checkout, so keep the checkout in place.
Quit and reopen Herdr to use the new build.

Documentation checks also need [Bun](https://bun.sh): `just docs-check` checks generated pages and CLI examples; `just docs-generate` refreshes the reference pages.

To compare drawing changes on Windows, Linux or macOS, run the same fixed workloads against each build:

```sh
python scripts/bench.py --bin <app executable> --set spinners --seconds 20
```

The runner requires `hc` on PATH and uses the Python executable running the script. It prints a unique artifact folder with the run settings, counters and results, then stops its private app, terminals and core. Every set uses Python fixture programs; the default set’s TUI workload replaces historical `btop` measurements. `--only spinners` measures just the quiet native spinner scenario. `--set titles` runs eight agents whose titles spin after a prefix (`π ⠹ task`) on the main layout. Keep the window visible and the display awake, and compare the same window activity and display settings; inactive windows may draw at a lower rate. Windows records visibility, foreground activity and display Hz at each measurement boundary; other platforms mark these observations unavailable. Visibility does not establish occlusion. Draws are window render calls. Render-to-paint elapsed time stops before scene finalization, backend drawing, uploads and presentation; it is separate from OS process CPU time. Neither measures physical presentation or the FPS HUD’s derived MAX FPS.

`python scripts/bench_compare.py ghostty --root <artifact folder>` reuses a run’s fake agent for the macOS comparison. Benchmark checks: `python -m unittest discover -s scripts -p test_bench.py`.
