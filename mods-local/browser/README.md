# Browser

One web page in a block, with a bar above it: back, forward, reload, the
location field, the width buttons and the page title. An agent shows a page
or a local file in it with the `side-browser` command. It needs a Herdr
app built with the `servo` feature, on Linux: in another build `WebPage`
does not exist and the mod fails to load. That is why it lives here and not in `defaults/mods/`,
which every build ships.

## What it does

- **Back and forward** look dim when the page has no history in that
  direction (`canGoBack()`, `canGoForward()`).
- **Reload** reloads the page. There is no stop: the `web` element has none.
- **The location field** shows the page's address. A click (or the
  `location` command) puts the address into the field, all of it selected;
  from then on the field keeps what the user types. Enter loads the text,
  Escape puts the page's address back. A successful Enter, back, forward,
  reload or a press on the page ends the editing.
- **The width buttons** (Fit, Phone, Tablet, Desktop) set the width of the
  page and reload it, so that its CSS `@media` rules apply at once. Fit
  fills the block. Phone is 390 px, Tablet 768 px and Desktop 1280 px wide,
  with a 1 px border on each side. In a narrower block the page keeps its
  full width and starts at its left edge; a scroll bar in a strip under the
  page moves it to the side (drag the bar, or turn a side wheel over the
  strip: over the page, the page takes the wheel). In a block narrower than
  480 px, the width buttons and the title go to a second row under the bar.
- **The title** is the page's title, or "Loading" while it loads.
- **Lines under the bar:** the element's own error text (`error()`), and a
  line with the kind and the scheme of a new refusal of the page's own
  (`refused()`, a link to `ftp:` for example). The line goes away at the
  next navigation that the mod starts or when the address changes. A
  page's own navigation to the same address keeps it. `render()` makes the
  page's element first, so a line that comes or goes does not change its id
  (the shell numbers elements in the order they are made): the page keeps
  the keyboard.

### What a typed text becomes (`address.js`)

The checks run in this order. Outer whitespace (spaces, tabs, line ends)
is trimmed first. Then a control character gives the hint, then the scheme
decides, then a space or a backslash gives the hint for a text that is not a
known scheme. Every `http:` or `https:` address that goes out is parsed with
the URL parser first: it loads only when the parsed host is the host that
the text spells.

| Typed | Loaded |
| --- | --- |
| `http:` or `https:` and `//`, then the authority (`https://example.com/a`) | as it is, when the URL parser reads the host that the text spells; else nothing, and the hint line |
| Another known scheme name and a colon, whatever follows (`data:…` also with spaces, `about:blank`, `blob:…`, `file:80`, `javascript:1`) | as it is: the page's policy loads it or refuses it |
| Another scheme (`herdr-x:thing`) | as it is: the policy refuses it and the line says why; with an `@` before the first `/`, `?` or `#` (`custom:user@example.com`), nothing and the hint line instead |
| A bare host: `example.com/path`, `example.com:8080`, `1.2.3.4`, `[2001:db8::1]` | `https://` + the text, with the same parser check |
| `localhost`, `*.localhost`, `127.0.0.1`, `[::1]`, with or without a port | `http://` + the text, with the same parser check |
| An empty text | nothing |
| A word without a dot or a port; `name:digits` where the name has no dot and is no loopback name (`foo:80`, `123:80`); a host that the parser reads as another host (`0x7f.1`, `127.1`, `%66oo.test`); a text with a control character; a space or a backslash in an `http(s)` address or in a text with no known scheme | nothing, and a hint line: no search engine |
| An `http:` or `https:` address with a user name or a password (`https://user:pass@example.com/`) from the field or the `url` prop | nothing, and a line |

A Ctrl-clicked terminal link with a user name or a password, a space, a
backslash or a host that the parser reads otherwise is not loaded and shows
no line: `link.js` passes it to the next handler.

The policy loads `http:`, `https:`, `data:`, `blob:`, `about:blank` and
`about:srcdoc`; it refuses `file:` without a folder and every other scheme.
An `@` in a path, a query or a `data:` page is no user name.

A page has a folder only when it starts from a `file:` address: from
`side-browser open` or the `url` prop. The view first asks the system for
the real file (`realpath -e`, then `test -f`): each part of the path must
exist, symbolic links are followed and `..` is resolved in order. The page
is then made as `WebPage(<the real file>, <its folder>)`, and it loads
`file:` addresses only inside that folder (the app's policy checks the
folder and each address). The folder is never the folder of the address as
written: a link can name a file deeper inside its own folder, and that
folder would give the page more to read. An address that names no existing
file loads nothing and shows a line. Every other page is made as
`WebPage(url)` with no folder, so it loads no `file:` address. A page with
a folder that goes to an `http:` or `https:` address from the field, a link
or `side-browser open` becomes a new page without a folder; its history
starts again.

### What a page can reach

A page runs inside the app process. It can load `http:` and `https:`
addresses, also on loopback and in private networks: there is no address
filter. So it can send a request to a local service. The service can refuse a
request by its `Origin` header, but some requests carry none. If page script
can read the answer is another question.
A local HTML file that you open may read its own folder and send it out
through `https:`. The `servo` feature is optional and off by default. See
"Web pages" in `docs/security.md`.

## Props

- `url`: the start address, read with the rules above. Without it, or when
  it gives no address, the page starts at `about:blank`. A `file:` address
  starts the page at its real file, with that file's folder (above): the
  page is blank until the system has found it.
- `size`: the start width, `fit` (the default), `phone`, `tablet` or
  `desktop`.
- `token`: set by `side-browser` when it splits a pane for the block; it
  goes into the state file.

One page per copy of the mod; no tabs. A page's `window.open` and
`target=_blank` links load in the same page.

## The side-browser command

`side-browser` lets an agent show a page or a local file beside its
terminal, change the width, reload the page and read its state. After the
install it is `mods/browser/side-browser` in the app home (in this checkout:
`mods-local/browser/side-browser`). It needs `node`, and `herdr-app` on
`PATH` (or `HERDR_APP_BIN`); the app home is `HERDR_APP_HOME`, else
`~/.config/herdr-app`.

```sh
side-browser open <address or local file> [--size fit|phone|tablet|desktop]
side-browser reload
side-browser size fit|phone|tablet|desktop
side-browser state
```

- `open` loads the page in the browser block that is shown. When none is
  shown, it splits the pane of the calling terminal (`$HC_TERMINAL_ID`) to
  the right with a new browser block, and gives the keyboard back to the
  terminal. Without `$HC_TERMINAL_ID` it splits the focused pane. When
  `$HC_TERMINAL_ID` is set but the window does not list that terminal (or
  `herdr-app ls` fails), the command exits with 1 and splits nothing. The
  output names the `placement`: `shown` or `split`.
- `reload` reloads the page. `size` sets the width (as the width buttons)
  and reloads the page, so that its CSS `@media` rules apply at once.
- `open`, `reload` and `size` wait for a confirmed result: the view took the
  command, and the page has an error, or the view saw it load and it is
  idle again, or it stayed idle for 1 second after the view took the
  command (a page that loads between two frames shows no loading). Then
  each command prints the state of the page as JSON. `state` waits only
  until the view took it. `open`, `reload` and `size` exit with 1 when the
  state has an error; a refusal exits with 1, a wrong argument with 2.
- One deadline holds for the whole command: 15 seconds by default,
  `--timeout <ms>` for `open`, `reload` and `size`, 5 seconds for `state`.
  Each call of `herdr-app` is stopped at it too. Without a confirmed result
  by then, or when another command reached the browser block before this
  one had its result, the command prints no state, says why on stderr and
  exits with 1. Run `side-browser state` to read the page then.
- The view writes the state to `side-browser-state.json` in the app home
  each time it changes: `url`, `title`, `loading`, `loadState` (`loading`,
  `error` or `idle`), `error` (the first line under the bar, or null),
  `refused` (the page's own last refusal, `{ kind, scheme }`, or null),
  `canGoBack`, `canGoForward`, `folder` (the local folder of the page, or
  null), `size`, `width` (CSS px, null for fit) and `updatedAt`. The file
  also holds what the command uses to wait: `token` (the last command that
  the view took), `handled` (the last tokens that it took, the newest last)
  and `sawLoading`.
- For a picture of the page, run `herdr-app shot <file.png>`. The command
  cannot read the text of a page, click or type in it: that needs new
  `WebPage` methods in the app's core.

What `open` takes (`target.js`):

| Target | Loaded |
| --- | --- |
| A `file:` address (no host, or `localhost`); a path that starts with `/`, `./`, `../` or `~/`; a relative path that exists; a bare name that ends in `.html` or `.htm` | the file, with its folder, when the rules below allow it |
| Any other text that starts with a scheme name and a colon (`https://…`, `about:blank`, `localhost:8000`), also when a file of that name exists; `./about:blank` names the file | an address: read as the location field reads it (above) |
| A bare host (`example.com`) | read as the location field reads it (above) |

The command refuses, before it asks the app:

- every other scheme (`ftp:`, `data:`, `javascript:`, `about:` and others);
- an address with a user name or a password (`https://user:pass@example.com/`,
  also `user:pass@example.com`); the message does not repeat them;
- a file that does not exist, and a path that is no file (a folder);
  each part of the path as written must exist (`./absent/../page.html` is
  missing);
- a file whose folder is not a subfolder of the home folder or of the app
  home: a file directly in one of them, a file elsewhere, and a file in
  `web-profile/` of the app home. The real path counts: the system resolves
  each symbolic link and each `..` in order first (`realpath`), so neither
  leads around the rule.

The view keeps the same scheme rule for an `open` that comes as
`herdr-app do 'browser.open:{"url":…}'` without the command: it loads only
an `http:` or `https:` address or a local file, and shows a line for any
other. For a local file it finds the real file and its folder itself
(above), whatever the address spells.

The page reads only files in the folder of the opened file and below it: a
page that loads `../style.css` gets no style. Open the file from the
folder that holds all of its parts.

Limits:

- More than one shown browser block: each one gets the command and loads the
  page, and the state file holds the state that was written last.
- The state file is written by every shown browser block, also when no
  agent uses the command.
- The command runs on the computer of the window only. A terminal on
  another machine has no `herdr-app` that reaches the window.
- The person presses each Submit: nothing in the command fills or sends a
  form.

The idea of the command comes from the side-browser skill of quaresc/cockpit
(`plugin/skills/side-browser/SKILL.md`), MIT: https://github.com/quaresc/cockpit.
This mod has its own code; none is copied.

## Install

Linux is Tier 1. macOS is supported next. Windows is not supported. This mod is an exception:
it needs the `servo` feature, which only a Linux build has (Limits), so it runs on Linux only.

Install with `scripts/mods-local install` from this checkout: it copies each mod of
`mods-local/` (`browser` only with `--with-browser`), the shared modules of `mods-local/_lib/`,
the local themes and the missing layout templates into the app home (`~/.config/herdr-app` by
default), and saves what it replaces for `scripts/mods-local rollback`. Close the app first,
and read `scripts/mods-local diff` before (it writes nothing).
`scripts/mods-local --help` names the limits.

1. Add `--with-browser` to the install: without it, the tool leaves this mod out.
   Keep the name `browser`: `link.js` and the key commands use it.
2. Copy `example-layout.json` to `~/.config/herdr-app/layouts/browser.json`,
   or put a block with `"content": { "mod": "browser", "props": { "url": "…" } }`
   into a personal layout.
3. Check it with the Servo build: `herdr-app check ~/.config/herdr-app/mods/browser`.
4. For agents: `~/.config/herdr-app/mods/browser/side-browser` is the
   command (see above). The install puts no link on `PATH`.

## The example layout

`example-layout.json` shows the tab bar and the active tab on the left and
the browser block (640 px) on the right. Its root names the mod in
`"link_handlers": ["browser"]`, and `mod.json` declares the rule
`(?i)^https?://`: a Ctrl-click on an `http:` or `https:` link in a terminal
loads it in the browser block. `link.js` sends the address in the command
itself (`browser.link:<url>`, one command per click) and stores nothing: a
bare `browser.link` loads nothing, and two quick clicks load their own
addresses in turn. `link.js` passes the link to the next handler (when all
pass, the usual opener) when no shown copy of the mod whose view loaded gets
the command (`runResult()` gives no `{ ok: true }`), or when the address has
a user name, a password, a space, a backslash or a control character, or a
host that the URL parser reads otherwise than its text. The window decides
which copies are shown: a block, a stack's header, a float, an overlay and a
pane of the shown tab count; a hidden block, a block under a hidden parent,
a stack child behind another child and a hidden float do not. In a build
without `servo` the view does not load, so every link passes.

## Keys

A mod cannot ship bindings, and the page takes every key that no binding
takes. Bind the commands in `keys.json`; they work while the page has the
keyboard:

```json
"mod:browser": { "ctrl-l": "browser.location", "f5": "browser.reload",
                 "alt-left": "browser.back", "alt-right": "browser.forward" }
```

While the bar has the keyboard, the mod takes Ctrl+L, F5, Ctrl+R, Alt+Left
and Alt+Right itself. App bindings keep working while the page has the
keyboard.

## Limits

- Linux and the `servo` feature only.
- No downloads, no permission prompts, no file pickers, no tabs, no way to
  clear the profile (cookies and storage stay in `web-profile/` of the app's
  home).
- A link reaches only shown copies of the mod whose view loaded
  (`browser.link:<url>` goes to `nextCommand()` of each), and every one loads
  it, a browser in a pane of the shown tab too. `"handled"` means that a view
  got the link, not that the page loaded: when the page refuses it, the link
  does not go to the system browser. It needs a Herdr app that has
  `runResult()` (a fork patch of this repository).
- Any installed mod can ask the browser block to load a web address: mods
  are trusted code with `run`, so one can send `browser.link:<url>` too. The
  mod accepts only `http:` and `https:` addresses without credentials, and
  with the host that the text spells, that way, and the page's policy still decides what loads.
  The same holds for `browser.open:<json>`, which also takes a local file.
- The command cannot see the end of a load that the view did not see
  start: a page that starts to load more than 1 second after the view took
  the command counts as loaded with its old state.
- GPUI reports the field's focus and blur only while the window is active.
  The mod starts and ends the editing itself as well (a click, a command, a
  successful Enter, a press on the page), so the field works without them.

## Tests

`scripts/test-mods --unit` runs the tests of the mod: `address.test.js`
(what a typed text becomes), `link.test.js` (a Ctrl-clicked link) and
`target.test.js` (the refusals of `side-browser open`). The command and the
view need a Servo build: `scripts/test-mods --check --with-browser --bin
<servo build>` checks the view.
