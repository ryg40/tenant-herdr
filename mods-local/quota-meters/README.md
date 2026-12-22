# Quota meters

The subscription meters of the left rail, directly above the Agents section. They show the quota rows of
the tenant-pi operations footer (`ops-footer`) as chips: one row for each account, one chip for each usage
window. The mod only reads files that other programs write. It sends no request and writes no file.

## What it shows

- A section label: `Quota` in the tokyo pill look, `QUOTA` in the obsidian hairline look. A hover on the
  label shows which subscription has a shared reading now.
- One row for each account, in identity order: `Codex1`, `Codex2`, ... then `Claude` (or `Claude1`,
  `Claude2` and `Claude3`), then `Copilot`, then `Google` (Google AI Ultra), then `Antigravity`, then `OpenRouter`. `*` marks the Claude slot of the last `claude-account`
  switch. Percent, state and reset time never change the order.
- Row labels take their provider color from the theme via the shared `_lib/provider-color.js` helper
  (matching the role tiles): Codex in green (`ansi2`), Claude in red (`ansi1`, including the `*` mark on
  the active slot), Google in cyan (`ansi6`), and Antigravity in blue (`ansi4`), each with a fallback when the theme lacks that
  token. Any other provider (such as `Copilot` and `OpenRouter`) keeps `muted`.
- The rows that show: an account with a reading, and an account whose last collection failed (`✗ error`).
  An account with no reading and no error takes no row. A Codex account with no login takes no row, as in
  the Claude Code status line.
- One chip for each window. The fill has the width of the remaining percent (for OpenRouter, the money
  left on a fixed $25 scale).
- No 5-hour window shows, as in the footer: Claude `session` and `five_hour`, a Codex window labeled `5h`,
  and the Antigravity `5h` window give no chip. They also give no state, no reset time and no age to the row.
  An account with only a 5-hour window takes no row. A used-up 5-hour limit is not visible here: the row
  shows only the longer windows, and their reset.

| State | Chip | Theme token |
| --- | --- | --- |
| Normal | `7d 80%` | `working` |
| Low, 25 % or less | `⚠ 7d 20%` | `blocked` |
| Exhausted, 10 % or less | `✗ 7d 2%` | `ansi1` |
| Unavailable: no percent, or the reset of the window has passed | `7d n/a`, dim, full width | `dim` |

- `stale`: the row is older than its lifetime (see "Freshness"). The row keeps its chips.
- `✗ error`: the last collection of the account failed.
- Columns: one label column as wide as the longest label (monospace), then 3 chip columns. When the widest
  chip text of all rows does not fit, every row uses 2 columns (or 1). A row with more windows than
  columns wraps under the same columns, so the chips stay in columns.
- The free cells of the last line of a row show `stale`, else the relative reset of the lowest window
  (`↺ 2h 47m`). With no free cell, `stale` takes a line of its own, and the reset is only in the details.
- A hover on a row shows its details: for each window the percent left (or the dollars left for OpenRouter), the
  absolute reset time and the relative one; the plan of a Codex or Copilot account; where the money left of an
  OpenRouter account comes from (`$18.18 left of the balance` or `$9.50 left of the key limit`); the saved subscription period end of a Codex account with a
  token file, with the footer's words (`period end 2026-12-05 (cached)`, `(cached, stale)`,
  `(cached, past)`; a cached date, never a billing date); the age of the reading and its files.
- Times are local. The JavaScript of the app has no `Intl`, so the zone shows as the UTC offset (`UTC-5`),
  not as a zone name (`EST`).

## Meter controls

With the tenant-pi account tools, replace `N` with `1`, `2` or `3`.
Each command changes one meter for this user on this machine. The choice persists across restarts.

| Meter | Allow a row | Hide the row |
| --- | --- | --- |
| Codex | `codex-account activate N` or `codex-account use N` | `codex-account deactivate N` |
| Claude | `claude-account activate N` | `claude-account deactivate N` |

These commands leave logins, models and account settings alone.

Warning: `claude-account use N` switches the live login. It allows the meter only after success, including when the slot was already active.

The local rail reads preferences on the app host. The chat footer reads them on the terminal host.
For remote chat, change the preference on the remote host, not the app host.
Each refresh checks `codex-N.json` and `claude-N.json` in `~/.local/state/tenant-pi/quota-meters/`.

- The user must own the home folder and each folder down to `quota-meters`.
  The path must have no symbolic links. The group and others must have no write access to these folders.
  An unsafe folder hides all six controlled meters.
- Each preference must be a regular file of at most 1024 bytes, with one hard link.
  The user must own the file. Use owner read access (`0400`) or owner read and write access (`0600`).
  The reader rejects execute permissions, special permission bits and all permissions for the group or others.
- A missing file or `{"enabled":true}` keeps the usual source rules. A meter still needs a reading or a collection error.
- `{"enabled":false}` hides even a cached row at the next successful refresh.
  An invalid or unsafe file also hides that slot. The reader leaves the file alone.
- Hiding the active Claude row leaves the other slot numbers and the active slot unchanged.
  These preferences do not affect the unnumbered `Claude` fallback.

## Sources

Every reading is a file in one of two folders below the home folder: `~/.cache/claude-pi-footer/` (the
shared folder of the tenant-pi writers) and `~/.local/state/claude-accounts/` (the account store). The mod
follows no folder from the environment (`XDG_CACHE_HOME`, `XDG_STATE_HOME`, `PI_CODING_AGENT_DIR`,
`PI_FOOTER_PROFILE`) and reads no settings file. A writer that uses another folder is not read. The name of
the Google reading comes from the Pi profile: the first folder of `tenant-pi`, `tenant-pi-full` and `main` in
`~/.pi/profiles/` (see "Privacy").

| Account | File | Shape | Writer |
| --- | --- | --- | --- |
| `Claude` | `usage.json`, `rate-limits.json` | `{ attemptAt, at, limits }`, and `{ at, limits }` of the status line | `anthropic-usage` in Pi; the Claude Code status line of tenant-pi (`packages/tenantext/claude-code/scripts/statusline-pi-footer.mjs`), which writes the `rate-limits` file and also refreshes the `usage` file; the `agy` status line of tenant-pi (`packages/agy/scripts/statusline-ops-footer.mjs`) also refreshes the `usage` file. [The chat pane document](../chat-pane/README.md) gives its install steps |
| `Claude1`, `Claude2`, `Claude3` | `usage-<slot>.json`, `rate-limits-<slot>.json`, with the store `state.json` | The same; a usage file also holds `account`, a 12-character hash | The same writers, with the account store of `claude-account` |
| `Codex<n>` | `codex-usage.json` | `{ attemptAt, at, goodAt, snapshot }`; `snapshot` is the `CodexStatusSnapshot` of tenant-pi | `codex-accounts` in Pi (`shared/codex-cache.mjs`, `sharePiReading`), so a machine with Pi only has the row too; the same Claude Code status line, when the Codex meter is on and a login exists; also the `agy` status line. The writers share the one file. The mod reads only this plain file name, which the writers write for the default Pi profile only |
| `Copilot` | `copilot-usage.json` | `{ attemptAt, at, snapshot }`; `snapshot` is the `CopilotStatusSnapshot` of tenant-pi | The same two status lines, when the Copilot meter is on and a login exists, with the same limit to the default Pi profile. `copilot-usage` in Pi writes no file, so a machine with Pi only has no `Copilot` row |
| `Google` | `google-ultra-<login>.json`, of the login of the Pi profile only | `{ checkedAt, remaining, resetsAt, shares }` (`shares` is dropped by the reader) | `google-ultra-usage` in Pi (one request in 5 minutes for the login). The Claude Code status line only reads it |
| `Antigravity` | `antigravity-usage.json` | `{ attemptAt, at, windows, other, backoffAt, backoffUntil }` | `ops-footer` in Pi (`agy -p "/usage"`, one run in 5 minutes for the computer); the two status lines run the same reading when it is configured |
| `OpenRouter` | `openrouter-usage.json` | `{ attemptAt, at, limit, spent, interval, resetsAt, balance }` (`key` is dropped by the reader) | `ops-footer` in Pi (`GET /api/v1/key` and `/api/v1/credits`, one run in 5 minutes for the computer) |

- Codex needs a usable `codex-usage.json`. Copilot needs a usable `copilot-usage.json`.
  An older version of the Claude Code status line writes neither file.
- Claude: the usage reading holds every window of the usage endpoint. The status line reading (`7d` only;
  its `five_hour` is left out) is newer while a Claude Code session runs. Each window comes from the newest reading that has
  it (the usage reading on a tie). When both readings give a window with the same reset (still ahead) and their percents differ, the
  reading with less left wins: each Claude Code session writes its own last percent with the time of now, so an idle
  session can write an old percent as the newest one, and the use of one window never falls. A reading that gives no window does not count, not even its age.
- Two accounts in one slot: when both readings of a slot hold an account hash and the two hashes differ,
  the slot changed its login between them, and the slot takes no row until the hashes agree. This holds
  also when one of the readings is older than a day: the age only selects the windows. A newer time
  does not prove which account the slot holds now: a late usage poll of the old account can end after a
  session reading of the new one. No permitted file names the account of a slot (see "Known limits").
- The store: when `state.json` names slot `1`, `2` or `3`, the rows are `Claude1`, `Claude2` and `Claude3`, each from its
  own slot files. Else one `Claude` row from `usage.json` and `rate-limits.json`.
- Codex: an account with `login: false` takes no row. After a credential failure the status line keeps the
  last good reading of the account as `unknown`; its age is the time in `goodAt`. Without a valid time
  there, its percents show as `n/a`: a cached percent of an unknown age is no reading.
- Copilot: a reading with `state` `ok` and no metered window shows one `unlimited` chip (normal state,
  full fill) and its plan in the hover. `absent` gives no row and `error` gives `✗ error`.
- OpenRouter: the chip shows the money left, as the `OpenRouter` row of ops-footer. The amount is the account
  `balance`; with no `balance`, or when the key limit left (`limit - spent`, for a `limit` above 0) is smaller,
  it is the limit left. The fill is `min(max(amount, 0), 25) / 25`: empty at $0 left, full at $25 left and
  above. The text is the window label and the dollars left: `left $18.18` for the balance (no reset time),
  or the interval label for the limit left (for example `month $9.50`, with its reset time). A fill of 25
  percent ($6.25) or less is low (`⚠`), 10 percent ($2.50) or less is exhausted (`✗`), as in the footer, so
  an empty chip is the alarm. A reading with no `balance` and no `limit` above 0 gives no row: no amount of
  money left is known, and a spend meter would show the reverse. A `limit` of 0 gives no row, also with a
  `balance`, as in the footer. An old reading, a missing `spent`, a passed
  reset (`n/a`) or a refused shape follows the existing rules.
- A back-off of the Antigravity reading, or an empty reading (an API-key sign-in), gives no row, as in the
  footer.
- Google: one `month` chip with the percent left of the monthly allowance. A reading with only `checkedAt` (a poll that
  runs now or that failed) shows `month n/a`, as `Google unknown` in the footer. The reading of another login, a profile
  without the `google-ai-ultra` login or without its public key, and a link at the path give no row. Pi writes its
  reading also without a public key, named from the profile folder; the mod reads no such file.
- To refresh the Antigravity row, the owner runs `tenant-pi account login antigravity`. Add `--no-browser` on a host without a browser.
- The mod never runs `agy`. The footer and the status lines run it, and only with a sign-in file or with the footer setting
  `antigravityUsage` `"on"`.

## Freshness

A row is `stale` when its age is its lifetime or more. A row whose reading is older than a day takes no
row.

| Account | Age | Lifetime |
| --- | --- | --- |
| Claude | The time of the oldest reading that gives a window of the row | 2 x 300 s (the default poll period) + 45 s |
| Codex | `checkedAt` of the snapshot; for the cached percents of an `unknown` account, its time in `goodAt`, when a chip shows one of them (a percent whose reset has passed shows `n/a` and does not count) | `staleAfter` (at most 2 hours), at least 2 x 300 s + 33 s (the Codex poll of the status line), + 45 s |
| Copilot | `checkedAt` of the snapshot | `staleAfter` (at most 2 hours), at least 153 s, + 45 s |
| Antigravity | `at` | 15 minutes + 45 s |
| OpenRouter | `at` | 15 minutes + 45 s |
| Google | `checkedAt` | 5 minutes + 153 s (the cutoff of the Claude Code status line) + 45 s |

The 45 s are one refresh of the mod. The mod reads no `pollSeconds`: a longer poll period in the Pi
settings can show a row as `stale` before its next reading.

Known limits:

- The `*` mark comes from `active` in `state.json`: the slot of the last switch. The footer compares the
  live login with the slot logins, which needs the credential files; this mod never opens them. The two
  differ only after a login outside `claude-account`.
- The account hash check needs a hash in both readings of a slot. Today only the usage files hold one: the
  status lines write none into `rate-limits-<slot>.json`. So after a `claude-account login` of another
  account into a slot, the row can show windows of the old account beside windows of the new one until
  the next reading (5 minutes by default). No permitted file names the account of a slot now, so two
  different hashes hide the slot. The proposals:
  - the status line writes `account` into `rate-limits-<slot>.json`, as the usage writers do;
  - `claude-account` writes a non-secret slot id, the 12-character account hash of each slot, into
    `state.json`. Then the mod can show the reading of the account of the slot instead of no row, and it
    needs no credential file for that.
- An older Claude Code status line writes no `codex-usage.json` and no `copilot-usage.json`; another writer can give them (see above).

## Validation

The rules of the footer adapters (`extensions/ops-footer/adapters.ts`), so no free text of a provider
reaches the view. The reader checks each field with the same lists before it writes its answer, and
`sources.js` checks each value again:

- Account labels come from fixed ids, never from a label in a file: `openai-codex` is `Codex1`,
  `openai-codex-<n>` is `Codex<n>` (n below 900); the slots `1`, `2` and `3`; any other id gives no row.
- Window labels: Claude `7d`, `opus`, `sonnet`, `fable`. Codex: a duration of 1 to 3 digits with `m`,
  `h` or `d`, or `week`, `weekly` (shown as `week`) and `daily` (shown as `24h`); any other label shows as
  `window`, and `5h` gives no chip. Copilot `premium`, `chat`, `compl` (or `unlimited` when `state` is `ok` with no metered window).
  Antigravity `7d`. Google `month`. OpenRouter: `daily` (`24h`), `weekly` (`week`), `monthly` (`month`), or `total`
  for a limit that never resets.
- Percents: numbers in 0 to 100. A string is not a percent.
- Times: a reading time after 2001 and at most 5 minutes after the clock. An ISO reset needs a real
  calendar date and a zone (`Z` or `+hh:mm`). A reset more than 400 days from now is no reset.
- The plan shows for Codex (from its list of normalized plans) and Copilot (`[a-z_]{1,40}`). Summaries,
  error texts, group names, account hashes, OpenRouter `key` hashes and other fields never cross.

## Refresh

The mod runs the reader again every 45 seconds (`REFRESH_MS` in `sources.js`). A failed run, or an answer
that lacks one of the 14 readings or has a value of the wrong type, keeps the last files, so their rows turn
`stale` and then go. Only a complete answer replaces them: then a file that is gone takes its row with it.
`render()` reads no file, runs no program and makes no request: it draws the rows of the last read, with
the relative times of now, in the look of the theme now (`_lib/look.js` takes the theme name from
`settings()`). A theme change draws the mod again, so the new look shows at once.

## Add the block to a personal layout

In a layout that has the `sidebar-lists` column, for example a personal layout in `~/.config/herdr-app/layouts/`, the column can be
inside `sidebar` > `sidebar-body`, a stack of an older personal form. A block `role-set` of the retired mod there
goes: `scripts/mods-local layout-plan` takes it out (`mods-local/spaces-status/README.md`). Add this block to
the `children` of the column, between the block `spaces` (the mod `spaces-status`) and the block `agents`. The templates of
`layouts-local/` have no stack: `sidebar` > `sidebar-lists`, with `hosts` between `quota` and `agents`. The
block, as the templates have it:

```json
{
  "id": "quota",
  "type": "block",
  "content": { "mod": "quota-meters" },
  "size": { "weight": 0.42 },
  "min": 60
}
```

The tenant layouts in `layouts-local/` give `spaces`, `quota` and `agents` weights inside `sidebar-lists`
so that you can drag either boundary and resize only the two blocks beside it (a fixed `px` block between
two weighted blocks shifts the other boundary too when dragged).

For a fixed height (`"size": { "px": ... }`), or to judge the height a given row count needs without
scrolling, count 1 px for the top border, 34 px for the label (30 px in the hairline look), 22 px for each
line, and 8 px at the bottom (43 + 22 per line in pill, 39 + 22 per line in hairline). For example,
`Claude1` on one line and `Claude2*` on two: 109 px in pill, 105 px in hairline. With three Codex rows more,
each on one line: 175 px in pill, 171 px in hairline.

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

The shared folder counts: `quota-sources.js` and `quota_read.py` live in `mods-local/_lib/`
(installed as `mods/_lib/`) so `quota-meters` and `chat-pane` share one reader and one set of
validation rules without copying code. The mod runs `mods/_lib/quota_read.py` of the app folder.
Install `mods-local/_lib/quota-sources.js` and `mods-local/_lib/quota_read.py` together with one
`scripts/mods-local install`. `readerFiles` in `quota-sources.js` needs every key of `FILE_KEYS`,
so a new `quota-sources.js` with an older `quota_read.py` hides every quota row.
The app loads the mod when the layout names it, and again when its files change.
Copying only runtime files does not update the documentation.
It also does not replace reader code that the remote chat bridge already cached.

## Privacy

- One reader opens the files: `quota_read.py`, run as `python3 -I` with no argument. Its list of files is
  fixed: the 13 files of the Sources table with fixed names, the six files in Meter controls, `auth.json` of the Pi
  profile and the Google reading that it names. It writes nothing.
- The reader parses each file and writes only the fields that `sources.js` reads, each after its check:
  numbers in their range, strict times (a real calendar date, clock and zone offset, the checks of
  `sources.js`), the ids of the Codex accounts, the short account hash and fixed
  labels. No other text of a file leaves the reader: not an error text, an account label, a summary, or a
  plan or model name outside the fixed lists. A file that is not a JSON object is no reading.
- A file name is not proof of a file. Each step below home opens with `O_NOFOLLOW`, so a symbolic link
  refuses its folder or its file at the time it opens. The reader also refuses a file that is not a
  regular file, a file with a second hard link, a file of another user and a text that is not UTF-8.
  For quota readings only, the reader follows links to the home folder and accepts up to 64 KiB per file.
  For preferences, the stricter rules in Meter controls apply.
- The mod reads no settings file and one credential file: `auth.json` of the Pi profile, with the same open rules
  and up to 256 KiB. It uses only `dpopKey.x` and `dpopKey.y` of the `google-ai-ultra` login there: the public key
  that Pi makes at the login. The login id is the first 24 hex digits of the SHA-256 of `[x, y]` as JSON, as
  `sharedReadingPath` of `google-ultra-usage` makes it. No token, no private key and no other field is used, and no
  field of the file leaves the reader. It reads no other credential file: not `~/.claude/.credentials.json`, not
  `~/.claude.json`, not a Codex token file, not the sign-in file of `agy`.
- The shared files hold times and percents. A slot file also holds a short account hash; the mod only
  compares it, and it never reaches the view. The details name only file names.
- It sends no request, writes no file and keeps no state on disk. The one program that it runs is the
  reader.

## Check and test

```sh
node --check mods-local/quota-meters/main.js
node --test mods-local/quota-meters/test/*.test.js
herdr-app check <mod folder>    # with HERDR_APP_HOME set to a scratch home
```

The tests need `python3`: they run the reader on made-up homes. They use made-up fixtures only. On Node 24,
`node --test` with the folder `test` finds no test file; name the files as above.
