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
| None | None | `nvim-editor.enable` | Turn the master on |
| None | None | `nvim-editor.disable` | Turn the master off |

- **Files:** The tree uses the space folder, regardless of focus. Without one, it uses a live terminal's folder in that space or your home folder.
  Open folders and selection persist per space in `rail-files.spaces`.
  The tree marks the current file and expands its parent folders only for files under the tree root.
  Shift, Alt, Ctrl or Cmd with a click opens the read-only preview.
  With the column off, a plain click opens the preview and the tab bar hides the Editor button.
  With the editor or tree off, or in remote spaces, the tree follows the pane and previews files.
- **Tabs:** Click a tab to switch buffers. A dot marks unsaved changes. Duplicate names show a parent folder when the displayed path includes one.
  A file directly in the working folder has no parent hint. Paths inside the working folder are relative to it.
  Outside that folder, paths use `~` for your home folder or show the absolute path.
  Middle-click or click × to close. A buffer with unsaved changes or marks stays open.
- **Status:** The bar shows the mode, branch, diagnostics, language servers, file type and cursor position.
  If a prompt blocks a request, check the Neovim command line for a key to press.
  With native bars on, `:set laststatus=2` takes effect only after you turn them off.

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
- Select and copy text in the view. Scroll with the mouse or touchpad.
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

Click the Editor panel header to fold it. Pickr starts off. Point inside the active file window or move the cursor to select a block.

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

## Coordinator queue

Use one app window per app home. Two windows can send the same request.
The side panel enables both send buttons only when the space has a coordinator.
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

The mod runs `hc` to start a terminal and send messages. It runs `nvim` with `NVIM_APPNAME=tenant-herdr-nvim` and a private socket.
It uses `nvim --server` for requests. The terminal labels are `tenant.editor.space` and `tenant.editor.key`.
The editor stores state and send requests under `<appHome>/data/nvim-editor/`.
The mod also updates the layout file through `layout.set` when it adds or removes editor terminal blocks.
It uses local tools including `sh`, `mkdir` and `find` for environment and folder checks.
The mod makes no network requests. It does not use the owner's Neovim config.

The space key keeps up to 40 characters from `[A-Za-z0-9_-]` in the ID.
A hyphen and eight hexadecimal digits follow. They encode the FNV-1a hash of the app home, a newline and the full ID.

| Data | Location |
| --- | --- |
| Socket | `<XDG_RUNTIME_DIR>/tenant-herdr-nvim/<key>.sock`; fallback folder `/tmp/tenant-herdr-nvim-<uid>/`, always on macOS |
| State | `<appHome>/data/nvim-editor/state/<key>.json` |
| Outbox | `<appHome>/data/nvim-editor/outbox/<key>--<ms>-<n>.json`. The importer moves malformed requests, messages over 100,000 UTF-8 bytes and requests for a full queue to `bad/`. A storage failure leaves the request in the outbox. |
| Queue | Controller local storage keys `queue` (requests and receipts) and `queue.owner` (current controller) |
| File requests | Shared key `editor.open-request` |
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
