# Artifacts

A Herdr app panel for the local servr server and artifactr store of tenant-pi
(the `servr` and `artifactr` programs). It does for the Herdr app what the
Artifacts button and status item do for the earlier app, with no web view: each page
opens in the system browser.

## What it shows

The panel has two forms:

- **Default (slim):** built for a shared right rail. It keeps only the launch
  and links: `Open index` in the header while the server runs, `Start` in the
  header while the server is stopped, and one reason line when `servr` is not
  installed or its status cannot be read. While the server runs, it lists at
  most 5 stored pages that are not archived, newest first, and only pages made
  in the last 12 hours by the creation time of `artifactr --json --here list`
  (a page with no readable creation time, including the text form of an older
  CLI, is not listed). When no page matches that window, one short line says
  so; when stored pages are left out (older, untimed, or past the 5-row cap),
  one line under the list names how many are not shown. The status row with
  `Stop` and `Restart`, the filter field, and the row-count picker are omitted.
  A shown page drops out within 1 s of crossing the 12-hour mark.
- **Full (`"props": { "full": true }`):** adds the server status row with
  `Stop` and `Restart`, the filter field on title, repo and slug, and the
  row-count picker (10, 25, 50, All) over all retained unarchived entries.

Details of both forms:

- Server controls (`Start` in both forms; `Stop` and `Restart` in the full
  form only): `Start` (`servr start`) runs on one click when stopped; `Stop`
  (`servr off`) and `Restart` (`off`, then `start`) run on a second click: the
  first click changes the label to "Confirm stop" or "Confirm restart" for 4 s,
  and only a click on that same button for the same server in that time runs
  it. Then the panel reads `servr --json status` again and runs nothing when it
  names another server (another origin or pid) or none: it shows why instead. A
  known limit: a server that replaces the confirmed one between that read and
  the command still gets the command, because `servr off` takes no pid. A
  failed run shows its exit code and its error text (at most 1200 characters,
  each line of the CLI ended with a stop; the last line stays whole first, and
  the lines before it get the room that is left) until you dismiss it or run
  the next command. For example, a first `servr start` on a computer with no
  usable password system exits 6 and starts no server, and its text names the
  fix: unlock a password system, or choose a store with `servr setup
  --key-store`. An `off` that exits 0 with text on stderr refused (for example
  `no signal sent`, when the server on the port is not the one of the state
  file): the panel shows that text, and Restart does not run `start`.
- Open index: opens `pages.artifactr` of `servr --json status`.
- Rows: stored pages that are not archived, newest first. A click opens the
  viewer page `/v/<slug>`. The list is a virtual list. In the default form it
  shows at most 5 pages from the last 12 hours; in the full form
  (`props.full: true`) it adds the filter on title, repo and slug and the row
  count beside it (see "Rows").
- When `artifactr --json --here list` fails, or its answer is no list (see
  "Rows"), while the status says running: the reason above the list, until a
  read succeeds. A run with a nonzero exit shows the command, its exit code and the error
  text of the CLI cut to 300 characters; an answer that is no list shows the
  panel's own reason. The rows of the last good read stay, and may be old.
- While the panel is hidden or folded, only the right-rail copy counts
  accepted, retained pages that are not archived and whose slug is not yet in
  `artifacts.seen`, and publishes `{ count, at }` to `artifacts.new` so
  `flat-tabs` can mark the Artifacts rail button (overlay and non-rail copies
  write nothing). The first complete list with no valid `artifacts.seen`
  records those slugs as the baseline with count 0; opening the panel
  acknowledges the accepted retained slugs of the last successful list read
  within 1 s. A page stored after that read counts on the next list read: a
  list read normally starts about every 10 s, and a running command or a
  failed read (30 s) delays it. The baseline and an open panel record the
  slugs of archived pages too, so a page that was seen, archived and restored
  does not count as new. Newness is tracked by slug only, so reusing the same
  slug is not counted as new. When the list is cut at `MAX_ENTRIES` or has
  dropped rows, count 0 is published and `artifacts.seen` is left unchanged.
  When the server leaves the running state, or another server (another origin
  or pid) replaces it, its rows go and count 0 is published once;
  `artifacts.seen` stays. Failed list reads do not acknowledge or publish from
  old entries. Because a mod copy starts only the first time its block shows,
  no mark appears before the Artifacts block has shown once in this run.
- A click on the Artifacts button of `flat-tabs` while it shows the mark
  opens this panel and opens the oldest new page, as a click on its row does
  (see "The rail button").
- **Arrival signals (toast and temporary rail peek):** when a new unarchived
  artifact arrives on a complete list read while the panel is hidden, folded, or
  collapsed (never for pages already present at startup, never for restored
  archived pages from startup, never on repeat polls, and never while the owner
  is already looking at the panel), the right-rail copy uses two signals.
  A poll shows at most three toasts and counts each slug once:
  1. A non-focus-stealing toast (`notify()`, 12 s default) with an Artifactr
     icon, title, repository, and click action
     (`flat-tabs.signal-open/artifacts/<slug>`) that checks a fresh list.
     Only a matching page opens the panel and that page through `openTarget`.
     A failed check shows an ordinary toast without opening the panel. With `"toast": "toast-local"` on the
     layout root, the toast renders with an accent left bar, tinted icon tile,
     uppercase eyebrow, and **Open** / `×` controls.
  2. A temporary right-rail peek (`rail.signal-peek`, 8 s default) that expands
     a collapsed rail, unhides a hidden rail or block, or unfolds a folded block
     so the highlighted new row shows, then restores the exact prior layout
     state. While open only due to the temporary peek, `artifacts.seen` is NOT
     advanced so `artifacts.new` still marks the button if the rail collapses
     again. This protection lasts until the layout shows the panel closed.
     Using the filter, row selector or other panel controls keeps the owner's
     layout, as does resizing a panel. A rail action cancels pending peeks
     for both panels. Each panel checks its settings again before a retry.
     After left-button motion, the mod waits for the drag to end and one
     second of quiet. It cannot detect a divider press before the first move.
     Each layout has its own snapshot. The mod discards it without a restore
     after more than five seconds past expiry.
  Configure or disable signals in `shared.json` under `rail.signals`
  (`{ "toast": true, "peek": true, "toastMs": 12000, "peekMs": 8000, "artifacts": true }`,
  or `false` to disable all) or via the command palette commands
  `Toggle Walkr & Artifactr toasts` (`flat-tabs.toggle-signal-toast`) and
  `Toggle Walkr & Artifactr rail peek` (`flat-tabs.toggle-signal-peek`).

## What it runs

| When | What |
|---|---|
| Every 10 s while stopped or unknown, every 30 s while running, every 60 s while not installed | `servr --json status` |
| Every 10 s while running, 30 s after a failed read | `artifactr --json --here list` |
| On a click | `servr start` or `servr off`; a page opens through `cx.open_url` (no program), as on a request of the rail button |

Each interval counts from the end of the last read of its kind, a success or a
failure, so a slow read does not run again at once; a due read of the other
kind starts at once. The timer tries a failed read again. One automatic read
runs at a time: a read that is due while another one or a click's command runs
waits for it, and the first command of a click waits for the automatic read
that runs. Each copy of the panel has its own turn: a second copy, for example
in an overlay, does not wait for the reads of the first. When the
command that ran last is gone, the other place runs in the same call; a
refusal, a timeout or a permission error does not try the other place.

The panel reads the server only through `servr` and `artifactr` and sends no
HTTP request of its own. It holds no key or token. `servr --json status`
asks only `/healthz`, which is outside the login of the server, and
`artifactr --json --here list` reads the store files. So the panel works with a server
from before the login too. One read of the list serves the change check and the
rows: the panel takes a new list when the output of the command changed. A page
stored while the server runs joins the list on the next good list read when
it is one of the retained entries (see "Rows"); the filter finds it from then
on, and the row count can still hide it. A list read
normally starts about every 10 s, and a running command (the status read or a
click's command) or a failed read (30 s) delays it.

The pages need the login of the server. A page that the panel opens shows the
login form of the server in the browser until you sign in there as `admin`
with the key; `servr login status` names the password system and the item
that hold the key. A session lasts 7 days after its last request. A new key and
a restart of the server end it, also Restart in this panel.

`--here` lists the store of this computer, the store that the local server
shows, also when the key `remote` of the servr configuration is set.

The mod opens only an address on the host and port of the last status answer,
on a loopback host, while that answer says running. It drops a list entry whose
slug is not 32 URL-safe characters, and builds each page address from the slug
only. It hands the address to `cx.open_url` of
the mod runtime, which opens it in the system browser and takes only an
absolute `http` or `https` URL with a host. The panel shows a refusal of
`cx.open_url`, but not what the browser does after it.

During `herdr-app check`, the panel shows a fixed running state and runs no
program.

## The rail button

A click on the Artifacts button of `flat-tabs` while it shows the mark
writes one request `{ id, at, block }` to the shared key `artifacts.open-request`
(`mods-local/_lib/rail-open.js`): `block` is the layout block that the click
shows. Only the copy of that block serves it (`ownBlock`: the app tells a
copy no block id, so the block must show `artifacts` with the props of the
copy, and no other block of the layout may), on its 1 s tick and after each
list read. No tick runs while Start, Stop or Restart runs. When more than one
live copy of the mod passes this check (the same props, for example a pane in
a tab beside the rail block), no copy opens a page: the request is cleared
and the panel only opens.

- **The oldest:** of the pages that count for the mark (retained, not
  archived, slug not in `artifacts.seen`), the one with the oldest creation
  time; of two with the same time, the later one in the list. When a new page
  has no time (the text form of an older CLI has none), the last new row of
  the list, as the list is newest first. With a missing or damaged
  `artifacts.seen`, or a list cut at `MAX_ENTRIES` or with dropped rows, no
  page counts, so none is chosen.
- **The order:** the open panel marks the pages as seen. The copy serves the
  request before it updates `artifacts.seen`, and while a fresh request
  waits, for this copy or another, it does not update it, so the page is
  chosen from the seen list of the mark.
- **The page:** it opens as a click on its row does: only an address on the
  host and port of the running server (`openTarget`), built from a checked
  slug.
- **One time:** the copy clears the key when it takes the request. The ids
  that the copies took are kept in one set of the mod, which all its copies
  share, so the same value written again opens nothing, also in another copy
  or in a copy that replaces it. A value of its own block that is in the
  store when the copy starts (a reload of the mod, a new start of the app:
  shared values stay on disk) is cleared and never served; a value of another
  block stays in the store for that block. A request older than 10 s, at or
  before the start of the copy, or in the future opens nothing.
- **Waits or opens nothing:** the request waits before the first status
  answer, while the status is unknown, while Start, Stop or Restart runs, and
  until the first list read of a running server; at the first tick after
  10 s it is dropped. When the server is stopped or the command is not
  installed, the last list read failed (the rows of an earlier good read stay
  on the screen), or no page is new (the mark was old), the panel only opens.

## Rows

A row shows the title and, below it, the repo, the local creation time and
the expiry, each only when known: `demo-repo · Nov 27, 5:02 PM`. A creation
time of another year shows the year (`Jun 1, 2025, 11:04 AM`). An expiry shows
only when the page has one, and not for `never`: a time in the supported form
(an ISO time with its zone, from 1970 to 9999) as a short date
(`expires Dec 31`), other text as one line of at most 40 characters. The slug is not shown, except
as the title of a page whose title is empty once control and direction
characters are removed.

The panel runs one command for the list, `artifactr --json --here list`, and
reads two forms of its answer:

- The JSON form: one array, newest first, of objects with `slug`, `title`,
  `expires` (`never`, an ISO time or other text), `repo` (a string) and
  `created` or `createdAt` (a time such as `2026-11-27T22:02:01Z`, seconds
  and a fraction optional, `Z` or a `±hh:mm` zone; or epoch ms; from 1970 to
  the year 9999). A missing or bad `repo` or creation time is unknown, not an
  error; so is an impossible creation date such as `2026-02-30`. An expiry
  that is no real time shows as text. `archived` is a boolean (see below).
  Other keys (`fileName`, `url`) are not read. An answer that is JSON, or
  starts as an array or an object, but is not one whole array is a failed
  read: the rows stay and the reason shows. The app cuts the output of a
  command at 8 MiB, so a JSON array that ends after that limit fails each
  read until the list is shorter.
- The text form: one tab-separated line for each page, slug, title and expiry,
  and a fourth field `archived` on an archived page. The CLI of tenant-pi
  prints the JSON form in its newer versions. An older CLI takes
  `--json` and prints the text form for the same command, with the same exit
  codes. A CLI that does not take `--json` fails each read. With the text form
  a row has no repo and no time: it shows the title, and the expiry when there
  is one.

The panel hides archived pages. In both forms, a valid page that is archived
(the JSON value `true`, or the exact text field `archived`; no other value)
gets no row, and the filter does not find it. It is in no count: not the count
beside the title, not the note on skipped entries, not the line under the
list. After `artifactr restore <slug>`, the next list read shows the page as a
row when it is among the first 5,000 valid pages (see below). A restore does
not move the page: the CLI lists the pages newest first by creation time.

In both forms, an answer with items of which none is a valid page, such as
`[null,{}]` or the text line `no store`, is a failed read too, also when the
items are marked archived. `[]` and blank output have no items, and a list of
only archived pages has no rows: the panel takes each as an empty list. Invalid
items beside a valid page are skipped and counted. After the 5,000th valid
page, archived pages included, the checks go on through invalid items up to
the next valid page; that page and the items after it are not checked. Past
that point, the count beside the title leaves out each item with an archive
mark, also one with an invalid slug, and counts each other item.

In the full form (`"props": { "full": true }`), the row count beside the filter
(10, 25, 50, All) limits the rows after the filter. The filter and All cover the
retained entries: the pages that are not archived among the first 5000 valid
pages in the order of the answer (`MAX_ENTRIES`), the newest when the CLI lists
newest first; not the ones past that cap. When the count hides matches, a line
under the list says how many. The choice is saved in the shared key
`artifacts.rows` (a number or `"all"`), so it stays after a restart and holds
for both looks and each copy of the panel. The default is 25, and a value that
is not one of the choices counts as 25: a list of up to 25 pages shows as many
rows as before. With no valid saved choice, a longer store opens on its first
25 rows, also when the panel showed every page before this version; All shows
the rest, up to the cap. In the default slim form, the filter and row-count
picker are hidden; the list keeps only entries with a readable creation time in
the last 12 hours, newest first, up to 5 rows, and the line under the list
names how many retained entries are not shown. The rail mark (`artifacts.new`,
`artifacts.seen`) still tracks all new unarchived retained slugs regardless of
the 12-hour display window.

## Files

- `main.js`: the view.
- `logic.js`: the parsers, the address guard, the second click of Stop and
  Restart with the server check after it, the steps of a button, which
  automatic read starts when, and which line the list shows when it has no
  row or stops at the cap, with no import from `herdr` or `gpui-kit`.
- `logic.test.js`: the tests of `logic.js`.
- `new-mark.js`: the rail-mark helper (`countNewPages`, `isPanelOpen`,
  `sameSeen`) and the page of the rail button (`oldestNewPage`, `openPlan`),
  with no import from `herdr` or `gpui-kit`.
- `new-mark.test.js`: the tests of `new-mark.js`.
- `open.test.js`: the tests of the rail button request: the oldest new page,
  when a request waits, and the order of the choice and the seen list in the
  view, which it loads with stand-ins of `gpui-kit` and `herdr`
  (`registerHooks` of `node:module`, Node 22.15 or newer).

`scripts/test-mods --unit` runs the three test files: it finds each `*.test.js`
file of the mod. To run only these tests, name the files:
`node --test mods-local/artifacts/*.test.js`. The folder form
(`node --test mods-local/artifacts/`) fails: Node 22 loads a folder argument
as one module, and this folder has no entry module.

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

The first time the app sees the folder, it docks one copy of the panel on the
right of the shown layout, 320 px wide. After that, the layout decides where it
is. The app writes `gpui-kit.d.ts` and `jsconfig.json` into the folder when it
loads the mod; `.gitignore` keeps them out of Git.

Not out of the box: the panel does not take back the port, save downloads,
render Markdown, or show servers on other machines.
