# Editor (`nvim-editor`)

The editor runs one Neovim server per local space on Linux and macOS. The server stays in herdr-core when the window closes.
Native GPUI views draw the tabs, path, status and side panel around a terminal grid.

## Turn it on

1. Install the fork mods with `scripts/mods-local install` while the app is closed.
   Use `--dry-run` first to list the files. The install includes Lua and the lock file but skips tests. Rollback covers the mod.
2. For a personal layout without editor blocks, run `scripts/mods-local layout-plan <name> --apply` after installation.
   Both templates already have `editor-sync`, the hidden `editor` column and the hidden `editor-side` block.
   The tool refuses conflicting block IDs. The commands need the `editor-sync` controller.
3. Turn on **Settings > Editor > Editor (Neovim) per space**.
   The section needs a rebuilt and installed app. The command `nvim-editor.enable` also works without the section.
4. Click **Open editor** with the editor column on. A plain file click also opens the editor when both `tree` and `column` are on.
   The **Editor** button in the tab bar starts the editor if necessary. Otherwise it shows or hides the column.
   Each space remembers the column visibility. Drag a divider to change the column width.

The shared object `editor.features` applies to all local spaces. The master switch starts off.
The other switches start on and keep their values when the master is off.
Turning the master off hides the column and side panel and stops new sends. It never ends an editor.
A send already waiting for a draft still runs to completion or timeout.

| Key | Setting | Effect |
| --- | --- | --- |
| `enabled` | Editor (Neovim) per space | Master switch |
| `column` | Editor column | Shows the column between the main panes and the right rail |
| `chrome` | Native tab line and status bar | Replaces the Neovim bars with native views |
| `tree` | Files open in the editor | Uses the space folder and opens files in its editor when `column` is on |
| `side` | Side panel (marks and queue) | Shows the Editor panel in the right rail |
| `pickr` | Pickr block selection | Makes block selection available |
| `queue` | Send queue | Allows queued sends. Off holds pending items but still allows Send now |
| `lazyvim` | LazyVim base | Uses LazyVim at startup if setup succeeded |
| `preview` | File preview | Enables Preview in the editor column |
| `wrap` | Word wrap | Wraps long lines at word boundaries and keeps the indent, from the next editor start |

## Keys and commands

The global bindings in `defaults-local/keys.json` (Linux) and `defaults-local/keys.macos.json` (macOS) work in panes and in the editor.
The app keeps these shortcuts even when the editor is off.

| Linux | macOS | Command | Action |
| --- | --- | --- | --- |
| `alt-shift-e` | `cmd-shift-e` | `nvim-editor.toggle` | Start, show or hide the editor |
| `alt-shift-f` | `cmd-shift-j` | `nvim-editor.focus` | Move focus between the visible terminal of the editor and the previous pane |
| `alt-shift-p` | `cmd-shift-k` | `nvim-editor.pickr` | Toggle block selection |
| `alt-shift-s` | `cmd-shift-s` | `nvim-editor.send-now` | Send the marks now |
| `alt-shift-q` | `cmd-shift-u` | `nvim-editor.queue` | Add the marks to the queue |
| `alt-shift-v` | `cmd-shift-v` | `nvim-editor.preview` | Switch between Preview and Source |
| `alt-shift-t` | `cmd-shift-t` | `nvim-editor.terminal` | Show or hide the terminal below the editor |
| None | None | `nvim-editor.enable` | Turn the master on |
| None | None | `nvim-editor.disable` | Turn the master off |

- **Files:** The tree uses the chosen folder in `editor.tree-root`, or the space folder when unset, regardless of focus. Without a space folder, it uses a live terminal's folder in that space or your home folder.
  Open folders and selection persist per space in `rail-files.spaces`.
  The tree marks the current file and expands its parent folders only for files under the active tree root.
  Shift, Alt, Ctrl or Cmd with a click opens the read-only preview.
  With the column off, a plain click opens the preview and the tab bar hides the Editor button.
  With the editor or tree off, or in remote spaces, the tree follows the pane and previews files.
- **Tabs and path bar:** Click a tab to switch buffers. The scratch page stays pinned as the first tab and cannot close with ×. A dot marks unsaved changes. Duplicate names show a parent folder when the displayed path includes one.
  A file directly in the working folder has no parent hint. Paths inside the working folder are relative to it.
  Outside that folder, paths use `~` for your home folder or show the absolute path.
  Middle-click or click × to close other buffers. A buffer with unsaved changes or marks stays open.
  Below the tabs, the path bar shows Back, Forward, Up and one button for each folder of the current file.
  Clicking a folder button sets that folder as the root of the right-rail Files tree and reveals the Files block.
  When the path bar is narrow, middle folders collapse into a `…` popup menu. Back and Forward keep up to 50 files per space in memory.
- **Copy on select:** Release the mouse over a selection to copy it to the clipboard, in Neovim and in Preview. Blank text copies nothing. Preview drops spaces at both ends of the selection.
  The app setting `copy_on_select` turns this off; Neovim reads it at the next editor start. `y` copies in both cases.
- **Key hints:** The last row of Neovim shows the help menu (`Space`), the search of all keys (`Space s k`), `:help` and common keys for the current mode.
  A narrow column drops the last hints. Without LazyVim, the row leaves out the LazyVim keys. With native bars off, LazyVim or Neovim draws its own status line there.
  Preview has its own row with the shortcuts that work there.
- **Status:** The bar shows the mode, branch, diagnostics, language servers, file type, scratch save age (`saved 1 s ago`), the **Terminal** button and cursor position.
  If a prompt blocks a request, check the Neovim command line for a key to press.
  With native bars on, `:set laststatus=2` takes effect only after you turn them off.

## Refresh or restart the editor

Click the refresh icon beside **Editor** in the right rail to clear this space's panel and Mini chat errors.
It checks the running editor again without starting one. It keeps the chat input, snippet edits, marks and pending or running sends.

After a mod update, Neovim can still run the old code. The panel shows a notice and blocks incompatible requests.
Click **Restart editor** to ask that space's Neovim to quit with `:qa`.
Neovim quits only when it is idle in Normal mode, has no changed files and holds no unsent marks.
If it stays open, the notice names the cause. Save or close the changed files, send or remove the marks,
or finish or cancel the typed input (for example with Esc). Then click **Restart editor** again.
The next use starts Neovim with the updated code. Retry the blocked action then.

## Scratch page

Each local space opens its own Markdown scratch page (`<dir>/scratch-<space>.md`) when Neovim starts.
The shared key `editor.scratch` holds `{ "dir": "<absolute folder>" }` and defaults to `<appHome>/data/nvim-editor/scratch`.
`<space>` uses the space name in lower case (non-`a-z0-9._` runs become `-`), with a short suffix from the space key on a name clash.
The chosen filename is kept in `<dir>/snippets.json`, so renaming a space keeps its file.

- **Start and autosave:** Previous session buffers still load, but the scratch page shows first unless an open request targets another file.
  The scratch page saves 1 second after the last change, when you leave its buffer and when Neovim exits. Other files save only with `:w`.
- **Outside changes:** If another program changes the scratch file while the buffer has no unsaved edits, Neovim reloads it.
  If both changed, autosave pauses for that buffer and Neovim warns you to choose `:e!` or `:w!`.
- **Quit rules in the last window:**
  - On another file: `:q` refuses unsaved changes (`E37`), `:wq`, `:x` and `ZZ` save and switch to the scratch page, and `:q!` drops edits and switches to the scratch page.
  - On the scratch page: `:q`, `:wq`, `:x`, `ZZ` and `:q!` save the scratch page and hide the editor column while Neovim stays running. Press `alt-shift-e` (`cmd-shift-e` on macOS) to show it again.
  - In a split window, `:q` closes only that split. `:qa` exits Neovim completely.

## Terminal below the editor

Each local space can run one shell terminal in the lower 20% of the editor column (`editor-shell`).
It starts in the space folder the first time it shows.

- Press `alt-shift-t` (`cmd-shift-t` on macOS) or click **Terminal** in the status bar or **Hide** in the 24 px terminal bar to toggle it.
- Hiding the terminal keeps its shell running. If the shell exits, the block hides and the next toggle starts a fresh shell.
- Drag the border between Neovim and the terminal to resize it.
- Each space remembers its hidden state in mod `localStorage` under `shell-hidden` (beside `hidden`).
- The shell uses labels `tenant.editor.shell` and `tenant.editor.key` without `herdr.space`, so it stays out of the tab bar and pane list.
- Layouts without `editor-shell` and `editor-shells` stay valid with the terminal off; run `scripts/mods-local layout-plan <name> --apply` to add them.

## File preview

Click **Preview** on the tab line for a `.md`, `.markdown`, `.html` or `.htm` file.
With native bars off, use `alt-shift-v` on Linux or `cmd-shift-v` on macOS.
Click **Source** to return to the running Neovim.
The focus command cannot target the hidden terminal during Preview.
The shared key `editor.preview` remembers the mode per space.
Clicks on tabs, tree entries and links show other supported files in that mode.
Neovim shows other files without taking keyboard focus; click the editor or press `alt-shift-f` (`cmd-shift-j` on macOS) to focus it.

- Preview shows the unsaved buffer. It requests the text again 200 ms after the last change.
  For a buffer above 1 MiB, Preview shows a size warning instead.
  If Neovim is busy or the request fails, Preview shows a notice with the saved file
  (if readable within 1 MiB) or an error line.
  Press the requested key in **Source** if Neovim waits for input.
- Without unsaved changes, Preview reads the saved UTF-8 file up to 1 MiB.
  It reloads after a save or an outside change. Preview never writes the file.
- Select text in the view to copy it. Scroll with the mouse or touchpad.
- Markdown shows leading YAML as code. In both formats, code blocks in known languages use the editor colors for preview text up to 32 KiB.
  Larger previews show plain code.
- HTML reader mode omits stylesheets, scripts and remote images. **Open in browser** uses `xdg-open` (Linux) or `open` (macOS) on the saved file.
- On Linux, both formats show local images relative to the file.
  Images must stay inside the space folder, even through symbolic links.
  Outside the space, the file's folder sets the limit instead. That folder or space must be inside your home folder.
  The loader drops the query and fragment, then decodes percent escapes once.
  The file system resolves symbolic links and `..` in path order. A `file:` URL needs an empty host or `localhost`.
  Each image must be a regular file up to 8 MiB. The view skips SVG files that reference other files.
  A missing or refused image can leave a blank space.
  Supported Markdown images stay links for remote targets or an image root outside your home folder.
  On macOS, local Markdown images stay links: the image loader of the app exists only on Linux.
  `nvim-editor` has no network grant. Preview starts no network request.
  On older app builds, code stays plain and supported local Markdown images also appear as links.
- Markdown opens with the cursor line as close to the top as the end of the file permits.
  When the cursor moves, Preview leaves a fully visible line in place. Otherwise it puts the line near the top.
  After you scroll by hand, both formats keep your place through reloads, saves and a switch to Source and back.
  Preview keeps the offset in an edited block, even if the file briefly goes empty.
  Lines added above your place inside the same list, table or code block move the text down by those lines.
  Changing spaces or opening another file in Preview clears your place. Opening it in Source does not.
  HTML does not follow the cursor.
- In Markdown, `#name` jumps to a heading and `#top` jumps to the start.
  A repeated name gets the next free suffix (`-1`, `-2` and so on), as on GitHub.
  A link such as `other.md#name` opens the file at the line of that heading in the saved text.
  Older builds without `scroll_to_line` ignore heading fragments and do not keep the position.
- Web and mail links use the system handlers. Local links open existing files in the editor, relative to the displayed file.
- For an older layout, use the layout command in step 2 under **Turn it on** to add `editor-preview`.
  Until then the button stays hidden and the command does nothing.

## Pickr and the side panel

Click the Editor panel header to fold it. The panel shows four sections from top to bottom: **Marks**, **Chat**, **Snippets** and **Queue** (folded by default).
The Marks bar provides **Add to Snippets** and the model button. The shortcuts `alt-shift-s` / `alt-shift-q` (`cmd-shift-s` / `cmd-shift-u` on macOS) and `<leader>as` / `<leader>aq` still send marks directly to the coordinator queue.
Pickr starts off. Point inside the active file window or move the cursor to select a block.

| Neovim key or command | Action |
| --- | --- |
| `<leader>ap` or `:TenantPickr [on\|off]` | Toggle selection |
| `]` or `[` in normal mode | Grow or shrink the block |
| Enter or `c` | Open the comment field |
| Ctrl+Enter or normal-mode Enter | Save the comment |
| Escape | Cancel the comment |
| Backspace or `0` | Remove the selected mark |
| `<leader>as` or `:TenantSend now` | Send now |
| `<leader>aq` or `:TenantSend queue` | Add to queue |

Click a mark to jump to its file and line. The path must name an existing regular file.
You cannot jump to an unnamed buffer, a new file before its first save or a deleted file.
Click × to remove the mark. Turning Pickr off keeps marks.
Deleting the buffer or ending Neovim removes its marks. Sessions do not save them.

New messages start with `Editor notes:` and include the path, line range, comment and excerpt.
The editor does not add this header to older requests. Paths outside the working folder stay absolute.
With no marks, the send keys use the current block or the lines of a visual selection.
Repeating a send on the same unchanged selection does nothing.
Saving a request to the outbox consumes the marks. A failure to write it keeps them. Delivery is a separate step.

## Snippets

Each local space keeps a persistent list of snippets in `<dir>/snippets.json` (shared with the scratch folder in `editor.scratch`).
All writes use compare-and-swap (`writeTextFile` with read-reapply-write retries) so outside edits merge safely. A file that is not valid JSON is never overwritten; the panel shows an error notice instead.

- **Add to Snippets:** Each Neovim mark becomes one checked snippet at the top of the list. A snippet holds `path:from-to`, the comment and up to 20,000 characters of marked text in a code fence. Neovim clears marks only after the save succeeds. Without marks, it uses the visual selection or Pickr block.
- **Row controls:** Each row has a checkbox, `+`, `−`, an editable text box, **COPY** and **Enhance**. Click `+` to add an empty box below. Click `−` to open a **Keep** or **Delete** popup, even on an empty box. After Enhance replaces the text, **Original** also appears.
- **Resize and save:** Drag the bottom handle of a snippet box to resize it between 44 and 600 px. Edits save 500 ms after typing stops. They also save when the box loses focus, the space changes or you send to the editor.
- **Snippets to Editor:** Click this button to insert all checked snippets below the cursor line of the scratch page. The editor inserts them in list order with one blank line between snippets. One `u` undoes the whole insert. If another file is open, the scratch page shows first. The boxes uncheck after insertion, and no model runs.
- **Limits:** Up to 100 snippets per space, 20,000 characters per snippet, and 1 MiB total for `snippets.json` across all spaces.

## Model button and runner (`editor-run`)

One button in the Editor panel shows `<model> · <thinking>` for both Mini chat and Enhance.
Each local space stores its choice in the shared key `editor.model` (default: `claude`, `sonnet5.6`, `medium`).
Clicking the button loads the local model table from `herdr-role-set --models`; unavailable rows appear dim with their reason. When `agy` is listed or active, the UI shows the note `"agy can run commands"`.

Chat and Enhance execute through `mods-local/nvim-editor/run/editor-run`, a Python runner that starts one harness (`claude`, `pi` or `agy`) in print mode with its configured launcher, streams events, enforces token and time caps, and stops the entire child process group on cap or **Stop**.

- **Token count:** Counts new input tokens (including cache creation writes) plus output tokens. Cached input reads do not count.
- **Caps (`editor.caps`):** Shared key holding `{ "small": 50000, "medium": 150000, "large": 200000, "chat": 75000 }`. `large` applies per role, with both turns of the lead counted together.
- **Time limits:** Mini chat and Enhance Small allow 5 minutes. Enhance Medium allows 40 minutes. Enhance Large allows 40 minutes for each part.
- **Startup-cost warning:** Starting `pi` uses about 28,000 tokens and `agy` uses about 40,000 tokens. The Enhance popup warns whenever a harness's startup cost exceeds half of a level's cap.
- **Safety:** Prompts go through stdin or private `0600` files under `<dir>/packets/.runs/<run id>/`, never through a shell command. Workspace text, snippets, marks, file trees and tickets are framed as untrusted data. No model or network request starts without a user click or Enter. The app sets no tool limit for `agy`, so `agy` can run commands. The prompt only asks for no tool calls in Mini chat and for read-only inspection in Enhance.

## Mini chat

Mini chat provides one per-space conversation in the Editor panel for reorganizing or cleaning the space's scratch page.

- **Text:** Drag over a message to select it, then copy it with the copy key of your system. Answers show their Markdown. Your questions show as typed.
- **Send and Stop:** Press `Enter` to send (`Shift+Enter` inserts a new line). One request runs at a time per space; **Send** becomes **Stop**.
- **Context:** Each request sends the open scratch page buffer (including unsaved text), checked snippets (kept checked), marks, queue items, the active rail file tree and the last 10 messages (without earlier page copies). `claude` and `pi` get read-only codebase tools. `agy` has no tool limit (see **Safety** above).
- **Applying edits:** When the model returns a replacement scratch page, the app applies it in one undo step (`u` in Neovim or **Undo** in chat). **Show change** opens a line diff.
- **Conflict protection:** If you edited the scratch page while the request ran, nothing is overwritten; chat shows **Apply** and **Drop** buttons instead. Replacements that are empty, above 1 MiB or cut by the token cap are refused.
- **History:** Persisted in `snippets.json` (up to 50 messages per space) and folded to the last exchange with an `"n earlier messages"` toggle. **New** clears the space's chat history.

## Enhance

Clicking **Enhance** on a snippet opens a popup with **Small**, **Medium** and **Large**. Clicking a level starts immediately with the space's chosen model without moving keyboard focus or switching the active tab.

| Level | Behavior | Terminals | Default cap | Time limit |
| --- | --- | --- | --- | --- |
| Small | Cleans text and adds verified project paths, URLs and ticket details | Hidden | 50,000 | 5 min |
| Medium | One `scout` (code) or `researcher` (code + web) produces snippet bullets and a Markdown packet | 1 terminal in tab `Editor` | 150,000 | 40 min |
| Large | 4 roles (1 lead and 3 gatherers): `lead-plan` splits work into 3 briefs, 3 gatherers run in parallel, and `lead-join` writes the snippet and packet | Up to 5 terminals in tab `Editor` (`lead-plan`, 3 gatherers, `lead-join`) | 200,000 / role (lead turns share cap) | 40 min / part |

- **Roles and tools:** In Medium, the model picks `scout` or `researcher` on its first line (`ROLE: scout` or `ROLE: researcher`). In Large, `lead-plan` assigns each gatherer `scout` (code read tools only) or `researcher` (code read plus web search and fetch where supported). For `agy`, these tool limits are only a request (see **Safety** above).
- **Large roles, terminals and cap:** Large runs 4 roles (1 lead and 3 gatherers) across up to 5 separate terminals in tab `Editor`. It starts `lead-plan`, then 3 gatherers in parallel, then `lead-join`. Each part gets up to 40 minutes. Both lead turns share one 200,000-token cap, so `lead-join` gets `cap - leadPlanTokens`.
- **Large partial failure:** If 1 gatherer fails or hits its cap, its pane stays open. `lead-join` still joins the other 2 gatherers and notes the gap in the snippet and packet. If 2 or 3 gatherers fail or hit their cap, Large stops without starting `lead-join`. The snippet stays unchanged.
- **Panes, Show and Stop:** Medium and Large terminals open in the space's `Editor` tab (`herdr.tab.name=Editor`, `tenant.editor.run=<runId>`, and `tenant.editor.part=<part>` for Large). Succeeded panes close automatically. Failed, capped or stopped panes stay open for inspection. While running, the snippet shows the level, role or stage (`lead · planning`, `gatherers N/3`, `lead · joining`), seconds and tokens. Click **Show** to focus the active phase's verified `Editor` pane or tab, or to toggle the Small output tail. Click **Stop** to persist cancellation, write private `stop` markers and end all run process groups. If stopping fails, **Retry Stop** stays active.
- **Packets and Original toggle:** Medium and Large write private `0600` Markdown files under `<dir>/packets/<date>-<time>-<words>.md`. Both keep `Packet: <path>` as the last line of the enhanced snippet. Click **Original** to switch between the enhanced text and the earlier text.
- **Edit during run:** If you edit a snippet while Enhance runs, your saved or unsaved edit stays untouched. Enhance inserts the new result into a box directly below.
- **Limits and restart recovery:** Local spaces allow at most 1 active run per snippet and 3 per space. On app restart, Medium resumes from its pane labels and `<runDir>/state.json`. Large resumes from its pane labels, `<runDir>/plan.json` and each part's `<partDir>/state.json`. Recovered runs deliver at most once. Interrupted Small runs become stopped.
- **Tickets:** Explicit numeric issue/PR references (`#123`, `issue 123`, `PR #45` or matching repository URLs, up to 5) are pre-fetched via `gh` for GitHub remotes. If `gh` is missing, logged out or the remote uses another forge, Enhance continues and notes the limitation.

## Coordinator queue

Use one app window per app home. Two windows can send the same request.
In a space with no local coordinator, a send-now request becomes `refused`. Start a coordinator, then click **Retry**. While the queue is paused or has an `unconfirmed` request, the send-now request stays `pending` instead.
The queue shortcut can save a request before a coordinator starts.
A queue without a target uses the first coordinator it sees in the space.
If it sees several at once, it chooses the newest terminal.
**Sends when the coordinator stops** means the first queued item waits for `idle` or `done`.
After a send, the next queued item waits for the same terminal to report a turn above the receipt counter.
Changing sessions in that terminal keeps this check. Moving the coordinator to another terminal ends it.
Removing a sent row does not bypass this check. The counter measures stops, not successful answers.
An interruption or a question can raise it. Nothing goes while blocked. Returning to idle can release the next item.

- **Send now** can interrupt work. It still checks the status, app and session record when applicable.
  During a pause it waits for **Resume**. It cannot bypass an uncertain delivery.
- **Pause** holds the queue. A change of coordinator, terminal instance or known session pauses the queue if any request is `pending`, `sending` or `unconfirmed`.
  A `refused` request alone does not trigger a pause. If the first session record arrives during the disk write, the queue saves it before sending.
  A change to another session then pauses a pending retry.
  Only **Resume** ends a pause, even after **Clear**. Check the new target before clicking **Resume**.
- **Retry** of a refused request uses the current coordinator, not necessarily the one that refused it.
- A request starts as `pending`. **Send now** can go straight to `refused`, for example when the coordinator is blocked.
  A `sending` request can return to `pending` or become `sent`, `refused` or `unconfirmed`.
  A restart or layout switch during a send can leave the item `unconfirmed` and stop the queue.
  **Remove** discards the request. **Clear** keeps in-flight and unconfirmed requests.

In both send modes, each key you type in the coordinator prompt restarts the 60-second wait for an unfinished draft.
If you keep typing for 10 minutes after the send starts, the editor stops waiting.
The item becomes `unconfirmed` even though the core has not typed the message.

Warning: After 60 seconds without a key, herdr-core can type the message after your draft and submit both together.

Warning: Check the terminal before **Retry**. An unconfirmed request may already have arrived.

| Limit | Value |
| --- | --- |
| Buffers in the state file | 200 |
| Marks | 50 |
| Nonblank comment | At most 8,000 characters; under 200,000 total |
| Excerpt | First 200 characters |
| Outbox message | Neovim writes fewer than 100,000 UTF-8 bytes of message text. The queue accepts up to and including 100,000 bytes. |
| State file | The writer aims for less than 512 KiB before adding `seq`. It shortens displayed comments and can trim the buffer list down to one. The final file can exceed 512 KiB. |
| Queue per space | 200 items, including previews of the last 20 sent messages. A full queue moves new requests to `bad/`. |
| Removal list per space | The last 200 removed IDs, including IDs of expired previews |
| Shared queue storage | 1 MiB across spaces; an import that cannot save leaves its file in the outbox |

Warning: Restoring an old outbox file can send the message again.
Once 200 later removals push its ID off the removal list, the editor treats the file as a new request.
For example, with no manual removals, 220 later sends replace the 20 previews and the 200 IDs.

## Optional LazyVim setup

Without setup, the editor uses the plain config and shows a notice if LazyVim is on.
The switch does not install plugins. Setup downloads code from GitHub.
Use Git, Python 3.9 or later and a compatible Neovim. The tested versions are 0.12.7 on Linux and 0.13.0 from Homebrew on macOS.
The editor runs on Neovim 0.13.0 and prefers the isolated binary when present. Otherwise it uses `nvim` on `PATH`.
The only 0.13-specific change is the event for the modified flag: `OptionSet modified` instead of `BufModifiedSet`.

```sh
scripts/nvim-editor setup --dry-run  # List the pinned repositories
scripts/nvim-editor setup --lazyvim  # Same as setup without flags
scripts/nvim-editor setup --nvim     # Only the SHA-256 checked release for Linux x86_64 or macOS arm64
scripts/nvim-editor setup --nvim --lazyvim
scripts/nvim-editor doctor           # Test startup with this environment, not the app settings
scripts/nvim-editor clean --dry-run  # Run the same checks as clean without removing files
```

Setup restores the pinned plugins with lazy.nvim. Run setup again after a change to the shipped pins.
Restart Neovim after setup or a change to startup plugins.
With native bars on, startup disables noice, bufferline, lualine, the Snacks explorer and the notifier.
Startup does not install missing plugins or parsers. Explicit third-party commands such as `:Lazy update` can access the network.

Warning: `scripts/nvim-editor clean` removes private data, plugins, the binary, state, sessions, swap files and cache.
It refuses while an editor answers at a runtime socket or the swap folder contains files.
Recover unsaved text before cleanup. The `--force` option bypasses these two checks.
It keeps the config and refuses paths outside HOME, config aliases and symlink redirects.

## Programs and data

The mod runs `hc` to start terminals (Neovim, the editor shell and Enhance panes) and send messages. It runs `nvim` with `NVIM_APPNAME=tenant-herdr-nvim` and a private socket, and runs `mods-local/nvim-editor/run/editor-run` for Mini chat and Enhance.
It uses `nvim --server` for requests. Terminal labels are `tenant.editor.space` and `tenant.editor.key` for Neovim, `tenant.editor.shell` and `tenant.editor.key` for the editor shell, and `tenant.editor.run` (plus `tenant.editor.part` for Large) for Enhance panes.
The editor stores state and send requests under `<appHome>/data/nvim-editor/`.
The mod also updates the layout file through `layout.set` when it adds or removes editor terminal blocks.
It uses local tools including `sh`, `python3`, `git`, `gh` (for optional GitHub ticket lookup during Enhance), `mkdir` and `find` for environment, private run-file and folder checks.
The mod makes no background network requests; model runs and optional Enhance web/ticket lookups start only after a user click or Enter. It does not use the owner's Neovim config.

The space key keeps up to 40 characters from `[A-Za-z0-9_-]` in the ID.
A hyphen and eight hexadecimal digits follow. They encode the FNV-1a hash of the app home, a newline and the full ID.

### Shared keys

| Shared key | Form | Purpose |
| --- | --- | --- |
| `editor.features` | `{ enabled, column, chrome, tree, side, pickr, queue, lazyvim, preview, wrap }` | Global feature switches for local spaces (`enabled` starts off; others start on) |
| `editor.scratch` | `{ "dir": "<absolute folder>" }` | Scratch folder holding `scratch-<space>.md`, `snippets.json` and `packets/` (default `<appHome>/data/nvim-editor/scratch`) |
| `editor.model` | `{ <spaceKey>: { harness, model, thinking } }` | Per-space model choice for Mini chat and Enhance (default `claude`, `sonnet5.6`, `medium`) |
| `editor.caps` | `{ small, medium, large, chat }` | Token caps (defaults `50000`, `150000`, `200000` per pane, `75000`) |
| `editor.tree-root` | `{ <spaceKey>: "<absolute folder>" }` | Custom right-rail Files tree root per local space |
| `editor.tree-reveal` | `{ space: <spaceKey>, seq: <integer> }` | Signals `rail-files` to close Preview and reveal the Files tree on folder-button clicks |
| `editor.open-request` | `{ id, space, path, line?, col?, at }` | Opens a file in a local space's Neovim editor |
| `editor.preview` | `{ <spaceKey>: true }` | Per-space Preview/Source mode toggle |

| Data | Location |
| --- | --- |
| Socket | `<XDG_RUNTIME_DIR>/tenant-herdr-nvim/<key>.sock`; fallback folder `/tmp/tenant-herdr-nvim-<uid>/`, always on macOS |
| State | `<appHome>/data/nvim-editor/state/<key>.json` |
| Scratch pages | `<scratchDir>/scratch-<space>.md` |
| Snippets and chat | `<scratchDir>/snippets.json` |
| Enhance packets | `<scratchDir>/packets/<date>-<time>-<words>.md` (mode `0600`) |
| Run work files | `<scratchDir>/packets/.runs/<runId>/` (`0700` dirs, `0600` `request.json`, `prompt.txt`, `events.jsonl`, `result.txt`, `state.json`, `plan.json`, `stop`) |
| Outbox | `<appHome>/data/nvim-editor/outbox/<key>--<ms>-<n>.json`. The importer moves malformed requests, messages over 100,000 UTF-8 bytes and requests for a full queue to `bad/`. A storage failure leaves the request in the outbox. |
| Queue and visibility | Mod `localStorage`: `queue`, `queue.owner`, `hidden` (editor column), `shell-hidden` (editor terminal), `side` |
| Session | `<XDG_STATE_HOME or ~/.local/state>/tenant-herdr-nvim/sessions/<key>.vim` |
| Read-only mod config | `<appHome>/mods/nvim-editor/nvim/` |
| Private config | `<XDG_CONFIG_HOME or ~/.config>/tenant-herdr-nvim/` contains `lazy-lock.json` and `startup.json` |
| Binary and plugins | `<XDG_DATA_HOME or ~/.local/share>/tenant-herdr-nvim/` |

The session restores files, windows, folds and the folder, not terminals.
The session check looks only at the first and last lines. It moves a cut file to `<key>.vim.bad` but can miss damage between them.
After a crash, use `:recover` to recover text saved in a swap file.
If the terminal dies, unsaved text in a buffer without a name does not return automatically. Look for its swap file.
The space plugin stays inactive without the app environment.
To test another Neovim, run `TENANT_EDITOR_TEST_NVIM=<path> node --test mods-local/nvim-editor/test/nvim-plugin.test.js`.

## What v0 leaves out

- Remote spaces and Windows are outside the tested scope.
- Neovim draws the text, command line, messages and completion popup. There is no native text grid or symbol path.
- `pane.go` skips the editor. A space switch can briefly show the previous editor.
  Deleting a space leaves its editor running.
- The tree cannot rename or delete files. There is no Mermaid renderer, agent-file picker or Alt+wheel stepping.

## Credit

The prototype uses the server, comment and tree model ideas of ChmaraX/herdr-nvim.
It adapts Lua from commit `7c6af25` (MIT; see `LICENSE-herdr-nvim`).
The fork keeps its own `rail-files` tree. It does not install the upstream per-tab Rust program or layout patcher.
LazyVim (Apache-2.0) provides the optional base config.
The prototype uses only the method of hiding duplicate bars from vscode-neovim. Its extension needs VS Code.
