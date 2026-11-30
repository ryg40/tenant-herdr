# Security and privacy

## Mods have your access

A mod is trusted JavaScript running inside Herdr. It can run programs with your environment, fetch URLs and read files.
The built-in file API limits writes to the app home, but a mod can run a program to write elsewhere. That is not a security boundary.
Mods can also run programs on connected machines.

There is no permission prompt for each program or network request. Read a mod before installing it, and treat it like a shell script you would run yourself.
Layouts can load mods. Check those references too.

## Local producers

The producer port of the `owner-rail` mod on the loopback address has no authentication.
Use it on a single-user machine only.
Another local process that takes the port first can show a false card and read the typed answer.

## Web pages

The `servo` build feature is optional, Linux only and off by default. A default build has no web element.
In a `servo` build, the web engine runs inside the app process.
A page can load `http:` and `https:` addresses, also on loopback and in private networks: there is no address filter.
So a page can send a request to a local service.
The service can refuse a request by its `Origin` header, but some requests carry none.
If page script can read the answer is another question: a request can have an effect when script cannot read the answer.
A local HTML file that you open may read its own folder through `file:` and send it out through `https:`.
The `browser` mod is installed only with `--with-browser`.
It loads an `http:` or `https:` link that you Ctrl-click in a terminal only when the layout names `browser` in `link_handlers` and a browser view is shown.
Herdr adds that name itself, one time, to a personal layout that is open (not to a shipped layout), when it can save that layout.

## What stays on disk

The default app home is `~/.config/herdr-app`, including on macOS and Windows (under your user home).
`XDG_CONFIG_HOME` changes the config root. `HERDR_APP_HOME` selects an app home directly and takes precedence.

This folder holds your settings, keys, layouts, mods, generated agent guide and API types.
It also holds mod data, shared state, window positions, this screen's focus and zoom, update notes and cached media, and telemetry while enabled.
Mods may store sensitive data here. Herdr does not encrypt this folder.
The [installed guide's file map](../defaults/AGENTS.md#the-files) explains the files.

Spaces, tabs and splits are stored in each machine's core document, not in the app home.
Terminals and their output belong to [herdr-core](https://github.com/herdrdev/herdr-core).
Removing the app home does not stop the core or erase its data.

The app exposes a local control socket in its home so agents can inspect and drive the window.
Treat access to that home as access to the window and its commands.
Remote connections use SSH through the core.

## Updates and signing

> **Fork notice.** This part and [Telemetry](#telemetry) describe upstream's release; this fork sends no telemetry and no feedback, the app does not update itself, and it has no default release address.
> By default, the setup screen hides both "Install it for me" and "Update herdr-core" and downloads nothing; instead it shows manual build-from-source steps.
> Only when a person sets `HERDR_RELEASES_URL` to a non-empty value do those buttons appear and use that address when clicked (including the macOS bundle completion after `hc update`).
> A value that is empty after trimming spaces and trailing slashes counts as not set.

Installed releases check the Herdr release service, download an update, and check its SHA-256 checksum against the release manifest before unpacking it.
The app switches to the downloaded version on quit. Source builds do not update themselves.
Core updates are handled separately by the core's updater.

A checksum from the same service detects a damaged download; it is not an independent signature on the manifest.
The app does not verify a separate cryptographic signature on update manifests.

The release pipeline supports Apple Developer ID signing on macOS and Azure artifact signing on Windows when their credentials are configured.
Without them, packages can be unsigned or ad hoc signed.
On macOS the installer and updater verify certificate-signed bundles and preserve their signatures.
Apple notarization is tested separately; it is not required for publishing a release.
Do not assume every download is notarized or signed.

## Telemetry

Usage telemetry is **on by default**. Release builds send a small daily report to `https://telemetry.herdr.dev/v1/report` with a random install ID.
Reports include app and core versions, OS and architecture, bucketed usage time and counts, known agent names, built-in layout names, mod counts, app command names, and fixed event counters.
Custom layout names become `custom`; custom mod names are not sent.
Terminal text, prompts, file contents, folder paths and free-text names are not included.

Turn it off in **Settings → Privacy**. That page also lets you inspect the report.
Or set this field in your existing `settings.json`:

```json
{
  "telemetry": false
}
```

Turning it off deletes the local install ID and unsent reports. It cannot recall reports already sent.
For one run, set `DO_NOT_TRACK=1` or `HERDR_TELEMETRY=0`. CI environments disable collection too.
Ordinary source builds collect locally while enabled but do not send, unless pointed at a test endpoint with `HERDR_TELEMETRY_URL`.

Telemetry being off does not stop update checks, mod network requests or feedback you choose to send.
Feedback is drafted for you to review and send, not sent silently.

[Back to Herdr](../README.md)
