# workspace-chrome-local

Local clone of the shipped `workspace-chrome` mod (`cloned_from`: `workspace-chrome` `0.1.21`, recorded in `mod.json`).

## What this clone adds

- The Settings row never shows an update dot. This fork does not update itself.
- Adds the **obsidian hairline** look alongside the shipped look, switched automatically by `look.js` whenever the active theme name ends in `-hairline` (for example `obsidian-hairline`).
- With every non-`-hairline` theme (including `tokyo-pill` and shipped presets), the mod draws the same shapes and proportions as shipped `workspace-chrome`.
- On `-hairline` themes:
  - **Header**: Herdr mark in a compact square tile (`18px`, `4px` radius), `"Herdr"` label, and search/sidebar icon buttons (`22px`, `4px` radius) on `chrome` with a `1px` `border` line below.
  - **Footer**: `"Settings"` (gear icon) and `"Add machine"` (plus icon) rows at `24px` height, `0px` radius, `muted` text, on `chrome` with a `1px` `border` line above.
- Uses only theme tokens from `theme()` (no hardcoded hex colors) and sizes from `HAIRLINE_SHAPES` in `look.js`.
- Layout blocks using this clone: `brand` (no props) and `sidebar-footer` (`{ "footer": true }`).

## Bringing in a later upstream change

1. Compare the newly shipped `defaults/mods/workspace-chrome/` with this clone:
   ```sh
   diff -ru defaults/mods/workspace-chrome mods-local/workspace-chrome-local \
     --exclude=style.js --exclude=README.md \
     --exclude=package.json --exclude=test --exclude=.gitignore
   ```
2. Port functional or SVG asset changes from `defaults/mods/workspace-chrome/` into `mods-local/workspace-chrome-local/`, keeping:
   - Asset paths prefixed with `mods/workspace-chrome-local/`.
   - The `isHairline()` / `chromeStyle()` styling branch and the shared `../_lib/look.js` import (the folder `mods-local/_lib/` beside the mods).
3. In `mod.json`, set `cloned_from.version` to the new shipped version and `cloned_from.commit` to the upstream commit that you merged. Then update the record: in the root of the checkout, run `node scripts/check-upstream-forks.mjs --update --commit <new commit> workspace-chrome-local`. Check each JS file and run the tests from this directory:
   ```sh
   node --check main.js
   node --check style.js
   node --check test/workspace-chrome.test.js
   node --test test/*.test.js
   ```
