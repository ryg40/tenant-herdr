# Walkr

A panel for the Walkr Compare sessions of this computer and its waiting
Feedback sessions: the native part of the earlier app's Walkr section, with no web view.

- **The Walkr page:** the first row. When the local servr server runs, it
  is a link, `Open Walkr in the browser`: a click opens the page `/walkr` of
  that server in the system browser. That page goes on to the private
  Compare page and starts the live Walkr server when none runs. When the
  server does not run, the row is the button `Start Walkr server`.
- **The network address:** with the prop `lan` on the block
  (`"props": { "lan": "https://<host name>/walkr" }`), a second row opens
  that address in the browser, and the line below it copies the address.
  It is for the other devices of the network. Only an `https` address with
  a host name is taken; the mod itself names no address.
- **The count:** the sessions that wait for the owner (a Compare session with
  `status: "open"`, a listed Feedback session), on the header (`Waiting for
  you`). Nothing shows at 0; above 99 it shows `99+`. Only the right-rail copy
  publishes `{ count, at }` to `walkr.waiting` (overlay and non-rail copies
  write nothing), and only after a read that succeeded: a failed read writes
  nothing, also a failed read of this computer when other machines answer,
  so a stale mark clears after 3 minutes. `flat-tabs` shows the mark
  on the Walkr rail button while the panel is hidden or folded. Because a mod
  copy starts only the first time its block shows, no mark appears before the
  Walkr block has shown once in this run.
- **The list:** in the default (slim) form, only the sessions that wait for the
  owner: the newest 100 waiting sessions of this computer and the newest 100 of
  the other machines, newest first, each with its title, `repo.name` and age.
  Newer sessions of another machine never push out a waiting session of this
  computer. When no session waits, the panel shows only the first row (and the
  `lan` row when configured), with no History block and no empty-list filler.
  With `"props": { "full": true }` on the block, the panel keeps the full form:
  a `History` section with the newest 5 saved sessions, the line "Older
  sessions are on the Walkr page.", and the quiet empty/absent lines when no
  session is stored.
- **A waiting session:** when the Walkr server of this home runs, a click
  opens its private Compare page in the system browser (`cx.open_url`).
- **A Feedback session** (Walkr Feedback mode, server protocol 11, 12, 13 or 14): a
  waiting one (`status` `open` or `partial`) of this computer is a waiting
  row when the Walkr server can read its record (see "What it reads"). A
  click opens the same private page with its ID, after the server proves
  that it serves the Compare and the Feedback folder of this home (see "How
  a page opens").
  A `submitted` one is not listed: this panel shows no Feedback document.
  The Walkr page has them all.
- **The rail button with a mark:** a click on the Walkr button of
  `flat-tabs` while it shows the count opens this panel and opens the oldest
  waiting session of this computer, as a click on its row does (see "The
  rail button" below).
- **Arrival signals (toast and temporary rail peek):** when a new waiting
  session arrives on a non-limited read while the Walkr panel is hidden, folded,
  or collapsed in the right rail (never for sessions already present at startup,
  never on unchanged polls, and never while the owner is already looking at the
  panel), the right-rail copy uses two signals. A poll shows at most three toasts
  across all machines. A failed read, an incomplete list, or a machine leaving
  the poll resets its baseline. The next complete list gives no signal.
  1. A non-focus-stealing toast (`notify()`, 12 s default) with a Walkr icon,
     title, repository, and click action (`flat-tabs.signal-open/walkr/...`)
     that asks the reader to check that machine again. Only a matching waiting
     session opens the panel and starts the usual page lookup.
     A failed check shows an ordinary toast without opening the panel. With `"toast": "toast-local"` on the layout root,
     the toast renders with an accent left bar, tinted icon tile, uppercase
     eyebrow, and **Open** / `×` controls.
  2. A temporary right-rail peek (`rail.signal-peek`, 8 s default) that expands
     a collapsed rail, unhides a hidden rail or block, unfolds or grows a short
     Walkr block to 240 px so the highlighted new row shows, and then restores
     the prior state for that layout. Clicking inside a panel or changing the
     rail or a panel size keeps the owner's layout. A rail action cancels
     pending peeks for both panels. Each panel checks its settings again
     before a retry. After left-button motion, the mod waits for the drag to
     end and one second of quiet. It cannot detect a divider press before
     the first move. After more than five seconds past expiry, the mod discards
     the saved state without moving the rail.
  Configure or disable signals in `shared.json` under `rail.signals`
  (`{ "toast": true, "peek": true, "toastMs": 12000, "peekMs": 8000, "walkr": true }`,
  or `false` to disable all) or via the command palette commands
  `Toggle Walkr & Artifactr toasts` (`flat-tabs.toggle-signal-toast`) and
  `Toggle Walkr & Artifactr rail peek` (`flat-tabs.toggle-signal-peek`).
- **A saved session (`props.full: true`):** a click on a History row shows it
  here as a Markdown document (brief, questions, options, pick, outcome). `←` goes back.
- **Look:** with a `-hairline` theme (such as `obsidian-hairline`), the panel
  draws the Obsidian Hairline shapes from `../_lib/look.js`; with every other
  theme, it draws the Tokyo Pill look.

## What it reads

The list holds the sessions of this computer and of each other machine of
the app whose core answers (at most 8). On another machine the reader runs
through herdr-core from its text (`python3 -I -c <text> list`), in the home
of that machine, with the same checks (`list`, `detail`, `route`, and `page`
only after a route is chosen). A row of another machine shows its name. A
saved session of another machine opens here as a document. A machine whose
read fails gets one line. A failed read of this computer keeps its last rows
beside the lists of the other machines.

A click on a waiting row of another machine (Linux and macOS only, as the
reader) picks a route in this order, without running `servr walkr-url` and
without deriving an origin from the machine name:

1. **Public origin:** `route` reads `$XDG_CONFIG_HOME/tenant-servr/config.json`
   (else `~/.config/tenant-servr/config.json`) without following links for
   `publicOrigin`, else `walkrPublicOrigin` (`publicOrigin` wins; an invalid
   value stops with no fallback to `walkrPublicOrigin` or to a forward). When
   valid, `page` (or `page feedback`) runs on that machine and the panel opens
   `<public origin><path>#<session id>`.
2. **Proven local forward:** when no public origin is configured, the block's
   optional `props.forwards` map names a loopback `http://` origin per machine
   (`127.0.0.1`, `localhost` or `[::1]` with a port and no path), for example:

   ```json
   "props": {
     "forwards": {
       "otherhost": "http://127.0.0.1:16790"
     }
   }
   ```

   Before `page` runs on the remote machine, `probe <origin> <remote port>` on
   this computer checks `/healthz` of `servr` through the forward with
   `Host: 127.0.0.1:<remote port>` and no page path or token. The reader checks
   the local listener's owner with `/proc/net/tcp` and `/proc/net/tcp6` on Linux.
   On a Mac, `/usr/sbin/lsof` must show a listener of the current user at
   exactly each address of the forward. That protects the forward: macOS lets
   no other normal user bind the same exact address and port. A wildcard
   listener (`*`) does not count. So a forward named `localhost` needs both
   `127.0.0.1` and `[::1]` listeners; `ssh -L` binds both by default.
   If the reader cannot verify this, the panel asks for no grant.
   The reader also compares the `/healthz` identity facts (`port`, `pid`, `uid`,
   `schema`, sorted `modules`) with the facts from `route` on that machine.
   Only a match lets the panel ask that machine for the page grant and
   open `<forward origin><path>#<session id>`.
   `servr` treats a forwarded loopback request as local. Log in once at
   `<forward origin>/login` to set the session cookie for that origin.
   Then `servr` passes `/_walkr/compare/g/<hex>` to Walkr.
3. **Note:** otherwise no page opens and the row shows the cause (no public
   page and no forward, invalid forward setting, forward does not answer,
   forward reaches another server, invalid or refused servr config, or Walkr
   not running there).

To keep an SSH forward on Linux, add a systemd user unit (for example
`~/.config/systemd/user/walkr-otherhost-forward.service`):

```ini
[Unit]
Description=SSH forward of Walkr via servr: 127.0.0.1:16790 to otherhost (walkr mod of Herdr)
After=network-online.target
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/bin/ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ConnectTimeout=15 -L 127.0.0.1:16790:127.0.0.1:6790 otherhost
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
```

The first row comes from `servr --json status`, which the panel runs
when it starts, every 60 seconds and after a click (`servr` on the
PATH, else `~/.local/bin/servr`). Only the exact address
`http://<loopback host>:<port>/walkr` of that answer becomes the link; it
holds no secret. A click on `Start Walkr server` runs `servr start`
(at most 90 s), then reads the status again. Without the `servr`
program the row is one line.

Every read of the Walkr folders goes through `walkr_read.py`, a read-only
Python program in this folder (standard library only). The panel starts it
as `python3 -I <app folder>/mods/walkr/walkr_read.py COMMAND`, so install
the mod as `mods/walkr`. Beside `python3` (running `walkr_read.py`) and
`servr`, the host can start `hc` (for reads on other machines) and the
system opener behind `cx.open_url` (when opening a link or waiting row). The
Python reader's commands are `list`, `detail <session id>`, `page`, `page
feedback`, `route` and `probe <origin> <port>`. It
takes no path; it checks the ID itself. When `python3` or the
reader is missing, the panel says so in one line and reads nothing.

- `~/.local/.walkr/compare/sessions/<session id>/session.json`, read only.
  `HUMAN_REVIEW_COMPARE_ROOT` is not read. The reader opens the real path
  of the home, then each folder below it from its parent's handle without
  following a link. A link or a file in place of a folder is refused.
- A record opens without following a link and without blocking. The reader
  checks on the open handle that it is a regular file of at most 16 MiB
  before it reads a byte, so a link or a FIFO is refused.
- At most 5,000 entries of the sessions folder are taken, in the order of
  the file system; every entry counts. A row reads the first 8 KiB of its
  record (the earlier app's rule): it needs `schema`, `version` 1 and the
  `sessionId` of its folder, and the fields before a cut count. A kept row
  reads `repo.name` from the first 64 KiB. Only a click reads a whole
  record, one at a time.
- `~/.local/.walkr/feedback/sessions/<session id>/session.json`, read
  only, with the same opens. `HUMAN_REVIEW_FEEDBACK_ROOT` is not read. A
  waiting row needs the checks by which the Walkr server reads a record
  (`feedback-store.js`): the `feedback` folder of this user and writable
  only by this user, `sessions` and the session folder of this user with
  mode 0700, and the record a regular file of this user with mode 0600, one
  link and at most 16 MiB. When its first 8 KiB name `status` `open` or
  `partial`, the whole record is read: its `checksum` must be the SHA-256
  of the JSON text of its other fields as the server writes it, with
  `schema` `walkr-feedback-session`, `version` 1, the `sessionId` of its
  folder, `items`, optional `ratings` (a list when present; absent in protocol 13 and 14)
  and `expandRequests` of the shapes that the
  server's summary of the session needs, and `clarifications` a list of
  objects, which the page reads when it loads the session. The reader checks
  what the store checks and these named shapes, not all that the page
  reads: a hand-made record with a valid checksum can still fail on the
  page. Compare detail reads ignore a stored `ratings` field of any shape
  because the app no longer uses it, while Feedback still refuses a present
  non-list `ratings`. A record that the reader cannot check exactly gives no row: a
  number that is not a whole number below 2^53, a string that is not valid
  Unicode, a nesting deeper than Python reads, or a record over 16 MiB. The server writes no such number or
  nesting, and such a string only when a request holds one.
- The Feedback scan has a budget of its own: at most 5,000 entries, and
  6 seconds from the start of the read, before the 10-second alarm. It runs
  in a child process of the reader, so a scan that hangs cannot hold the
  Compare answer. A Feedback folder that is missing, a link, not kept as the server
  keeps it, over its budget or past its time gives no Feedback row at all.
  A record that fails to read is skipped; a failure of the scan itself gives
  no Feedback row. The Compare rows, the `limited` line and the rail button
  then stay as they are without it.
- A session ID that the Compare folder holds gives no Feedback row. When the
  Compare scan is cut (`limited`), no Feedback row shows: an ID past the cut
  can be the ID of a Feedback session. With the Compare root proof of `page
  feedback`, the scan has seen each Compare session ID that the page can
  show.
- No Compare sessions folder and no waiting Feedback session: count 0 (and one
  quiet line in the full form; in the default slim form only the first row and
  optional `lan` row show).
- It reads the list when the panel starts, every 60 seconds, and after a
  click on a session or on `←`. For 10 minutes after a click that opens a
  Walkr page, and after a read of a machine in which a waiting session came
  or went since the read before it, the list and the `servr` status are
  read every 10 seconds; each such click or change starts the 10 minutes
  again. So a Feedback session that you answered shows again soon when its
  next round arrives. The panel must first see that the row left: an answer
  and a next round between two reads show after up to 60 seconds. A machine
  whose read fails and comes back starts no fast reads. The machines are read side by side: the
  rows of this computer show as soon as its read ends, and a machine whose
  read takes more than 15 seconds counts as failed for that read. No second
  read of a machine starts while its first one runs. The list and
  `servr --json status` have one queue each, so a slow status never
  holds the next list read. It watches no folder.

## How a page opens

One click has one deadline of 60 seconds; the reader enforces its own 10-second
alarm and 8-second HTTP deadline. All network requests for the lookup happen
inside `walkr_read.py page`, with Python's `http.client` to `127.0.0.1:<port>`
only (no proxy, no redirect followed); the token is not returned to the panel.
A process of this user on that port is trusted: the reader makes no proof of
the owner of the port. The lookup reads no Linux-only file such as
`/proc/net/tcp`.

1. The reader reads `~/.human-review/server.json` with the same checks, at
   most 64 KiB: `port`, `token`, `pid`, and `protocol` 10, 11, 12, 13 or 14 (the set
   `PROTOCOLS` of `walkr_read.py`: 11 added Feedback mode, 12 switched session
   ratings to 1–4 whole stars, 13 removed ratings, 14 added the optional item
   field `tileWidth`, which the reader does not use, and each kept these routes).
   Another number is not valid.
2. It asks `GET /health` without the token: the answer must name that `pid`
   and the protocol of the record. Only then, with the token, it asks for the capabilities
   (the Compare root must be `~/.local/.walkr/compare`) and for the page path,
   over the same connection. When the server closes it, the lookup is refused:
   no new connection opens. For a Feedback row (`page feedback`) the record
   must name protocol 11, 12, 13 or 14, else nothing is asked. After the Compare
   capabilities come those of `/_walkr/feedback/api/capabilities`: `feedback`
   1, the root `~/.local/.walkr/feedback` (its SHA-256 as `rootId`), `schema`
   `walkr-feedback-session` and `version` 1. Both roots must be those of this
   home: the page lists the sessions of both and selects one by its ID.
3. An answer counts only with status 200 and `application/json`. A head over
   8 KiB, a body over 16 KiB, a `Content-Length` that is not one number, a
   body shorter than its `Content-Length`, and both `Content-Length` and
   `Transfer-Encoding` are refused. A redirect is not followed: it is a
   refusal.
4. The reader prints only the port and page path, never the token. The panel
   checks that the resulting address is `http` on `127.0.0.1`, `localhost` or
   `[::1]`, the path `/_walkr/compare/g/<hex>`, and the session ID as its
   fragment.

For a waiting session the panel starts no server and does not run
`servr walkr-url`. When the page is not found, the row shows one line:

- No server record, or its server does not answer: the Walkr server is not
  running, and `servr start` starts it.
- The record or its folder is a link, the record is not a regular file,
  larger than 64 KiB or not readable: it is refused. No request goes out.
- A server that names another `pid` or protocol on `/health` gets no token.
- Any other failure (a record that is not valid, another server, a server
  that does not serve the folder of the session, such as one of protocol 10
  for a Feedback row, no page, an answer that is refused, the deadline): one
  fixed line that says which.

When the panel closes during a lookup, the lookup ends: a reader run that has
not started does not start, and no page opens.

Limits that stay: another process of the same user can serve the port of the
record and get the token. The root proofs show the roots that the server
names, not that the session is still there at the click. A Compare session
that gets the ID of a listed Feedback session after the list read can open in
its place, and a click on a Compare row whose ID the Feedback root holds too
can open the Feedback session: the page selects by the ID alone. The address
holds a secret of the server run. The panel keeps it in memory for the one
call that opens it: no log, no file, no `shared`, no `localStorage`.
Warning: the system browser keeps it in its history, and on Linux the opener
gets it as a program argument.

## The rail button

A click on the Walkr button of `flat-tabs` while it shows a count mark
writes one request `{ id, at, block }` to the shared key `walkr.open-request`
(`mods-local/_lib/rail-open.js`): `block` is the layout block that the click
shows. Only the copy of that block serves it (`ownBlock`: the app tells a
copy no block id, so the block must show `walkr` with the props of the copy,
and no other block of the layout may). When more than one live copy of the
mod passes this check (the same props, for example a pane in a tab beside the
rail block), no copy opens a page: the request is cleared and the panel only
opens. Each copy looks for a request every 500 ms and after each list read.

- **The oldest:** the waiting session of this computer with the oldest
  creation time, of all its waiting sessions (Compare or Feedback): the
  reader gives it as `oldest`, also past the 100 listed (a session with no
  time counts as the oldest; of two with the same time, the smaller ID). A reader from before
  that field: the oldest of the listed rows. A waiting session of another
  machine opens no page, so it is never chosen. When the reader read only
  the first 5,000 entries of the Compare folder (`limited`), no session
  opens: the oldest may be one that it did not read. A Feedback scan over
  its budget gives no Feedback row instead, so it does not stop the button.
  A reader answer whose `oldest` is not the oldest of its complete list
  (every waiting row listed) fails, as a malformed answer does.
- **The page:** it opens as a click on its row does: the same lookup, the
  same checks of the address, the same line under the row. When the Walkr
  server does not run, that line says so and no page opens.
- **One time:** the copy clears the key when it takes the request. The ids
  that the copies took are kept in one set of the mod, which all its copies
  share, so the same value written again opens nothing, also in another copy
  or in a copy that replaces it. A value of its own block that is in the
  store when the copy starts (a reload of the mod, a new start of the app:
  shared values stay on disk) is cleared and never served; a value of another
  block stays in the store for that block. A request older than 10 s, at or
  before the start of the copy, or in the future opens nothing.
- **No list yet:** while no list read has ended well, or a page lookup runs,
  the request waits; after 10 s it is dropped. After a failed read of this
  computer, also beside a good read of another machine, it opens nothing:
  the rows on the screen are those of an earlier read. When the list has no
  waiting session of this computer (the mark was old), the panel only opens.

## What a saved session shows

Every field is shown as text. A Markdown option shows as Markdown, with no
HTML and no images: each `<` and each `![` is broken by a zero-width space.
Links do nothing. An HTML option shows only its size. Stored ratings in older
records are ignored on read and not shown.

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

## Tests

```sh
node --test mods-local/walkr/
```

`package.json` exists only for this command: its `main` is the test file,
which loads `site.test.js` and `open.test.js`. The app does not read it. The tests start the reader with `python3`, and
load `main.js` with stand-ins of `gpui-kit` and `herdr` (`registerHooks`
of `node:module`, Node 22.15 or newer).
