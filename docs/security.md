# Security and privacy

## Mods have your access

A mod is trusted JavaScript running inside Herdr. It can run programs with your environment, fetch URLs and read files.
The built-in file API limits writes to the app home, but a mod can run a program to write elsewhere. That is not a security boundary.
Mods can also run programs on connected machines.
The host denies direct network access to `nvim-editor`. This does not restrict programs it starts.
The editor preview uses no browser engine. Local Markdown images stay links on macOS.
On Linux, the preview checks image paths and sizes before loading local images.

There is no permission prompt for each program or network request. Read a mod before installing it, and treat it like a shell script you would run yourself.
Layouts can load mods. Check those references too.

## Local producers

The producer port of the `owner-rail` mod on the loopback address has no authentication.
Use it on a single-user machine only.
Another local process that takes the port first can show a false card and read the typed answer.

## What stays on disk

The default app home is `~/.config/herdr-app`, including on macOS and Windows (under your user home).
`XDG_CONFIG_HOME` changes the config root. `HERDR_APP_HOME` selects an app home directly and takes precedence.

This folder holds your settings, keys, layouts, mods, generated agent guide and API types.
It also holds mod data, shared state, window positions, this screen's focus and zoom, release notes and cached media.
Mods may store sensitive data here. Herdr does not encrypt this folder.
The [installed guide's file map](../defaults/AGENTS.md#the-files) explains the files.

Spaces, tabs and splits are stored in each machine's core document, not in the app home.
Terminals and their output belong to [herdr-core](https://github.com/herdrdev/herdr-core).
Removing the app home does not stop the core or erase its data.

The app exposes a local control socket in its home so agents can inspect and drive the window.
Treat access to that home as access to the window and its commands.
Remote connections use SSH through the core by default. Herd is optional and off by default.

Herdr shows app and agent alerts in the app by default. Settings → Alerts can send them to the operating system instead.
Mods can also post system notifications directly. The operating system may display their contents outside the app.

## Updates and signing

> **Fork notice.** This fork sends no telemetry or feedback. It has no default release address.
> By default, the setup screen hides both "Install it for me" and "Update herdr-core" and downloads nothing; instead it shows manual build-from-source steps.
> Only when a person sets `HERDR_RELEASES_URL` to a non-empty value do those buttons appear and use that address when clicked (including the macOS bundle completion after `hc update`).
> A value that is empty after trimming spaces and trailing slashes counts as not set.

No build checks for updates, downloads release notes or media, or applies a staged update.
The app reads bundled notes and can use existing local caches. Restarting only relaunches the app.
The `updates` setting remains valid for compatibility. It cannot enable self-update.

Build newer versions from source. Keep package-managed cores under their package manager.
Do not assume a build has a signature or Apple notarization.

## Telemetry

This fork neither collects nor sends usage data. The `telemetry` setting and endpoint overrides cannot enable collection.
The app leaves existing telemetry files alone.

Feedback opens a local draft. You choose what to post in a [fork issue](https://github.com/ryg40/tenant-herdr/issues).
Report security flaws [privately](../SECURITY.md).

[Back to Herdr](../README.md)
