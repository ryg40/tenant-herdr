# Layouts and mods

You can change the whole window, not just its colors. Layouts arrange it; mods draw the panels inside it.

Read the [layout and mod guide](../defaults/AGENTS.md). This is the same guide Herdr writes into your app home on every start, so people and agents work from one source of truth.
It covers layouts, settings, keys, overlays, mod code and the app API.

For live folder updates, `watchFolder(path)` returns an awaitable promise with
`cancel()`. Keep the promise and cancel it when the folder is no longer shown;
it resolves with `[]` and releases that call without stopping other mods' watches.

<!-- HERDR-FORK: the shared modules folder mods/_lib. -->
Mods can share code: put the modules in `mods/_lib/` and import them with `../_lib/<file>.js`.
Herdr does not load `_lib` as a mod, mods cannot write into it, and saving a file there reloads the mods.
If Herdr cannot watch files (it then polls), a `_lib` edit applies when a mod reloads for its own edit, or at the next start.
Hidden files, and files in hidden folders or in `node_modules` of `_lib`, give no reload.
The guide has the import rules.

The generated `herdr.d.ts` and `gpui-kit.d.ts` beside your installed guide describe the full API for your version.

Start with Settings for fonts, colors and sounds.
For deeper changes, duplicate a shipped layout or mod from the command palette, then edit the copy.
Shipped files update on start; personal copies do not.
A mod can add its own entries to the command palette with a `palette` list in its `mod.json`.
Save to reload. Check for errors, even when the old screen still looks fine.

```sh
herdr-app check ~/.config/herdr-app/mods/my-panel
herdr-app status
```

The check loads a mod and renders it once. It does not replace looking at the result in the window.

Mods can run programs and read files. The host grants network access to all mods except `nvim-editor`.
Only install code you trust.
See [security and privacy](security.md).

[Back to Herdr](../README.md)
