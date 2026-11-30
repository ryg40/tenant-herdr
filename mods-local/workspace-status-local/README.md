# workspace-status-local

Local clone of the shipped `workspace-status` mod (`cloned_from`: `workspace-status` `0.1.17`, recorded in `mod.json`).

## What this clone adds

- Adds the **obsidian hairline** look alongside the shipped look, switched automatically by `look.js` whenever the active theme name ends in `-hairline` (for example `obsidian-hairline`).
- With every non-`-hairline` theme (including `tokyo-pill` and shipped presets), the mod draws the same icons, dot, typography, and spacing as shipped `workspace-status`.
- On `-hairline` themes:
  - Renders the status bar on `chrome` with a `1px` `border` line above in `11px` monospace `muted` text: host name (`This computer` or remote machine), git branch (when present), agent count (plus blocked count in `blocked` when needed), and the palette hint at the right.
  - Neighboring status-row blocks (`live-ports`, `sysstat`) remain separate mods outside this repository.
- Uses only theme tokens from `theme()` (no hardcoded hex colors) and sizes from `HAIRLINE_SHAPES` in `look.js`.
- Layout block using this clone: `status`.

## Bringing in a later upstream change

1. Compare the newly shipped `defaults/mods/workspace-status/` with this clone:
   ```sh
   diff -ru defaults/mods/workspace-status mods-local/workspace-status-local \
     --exclude=style.js --exclude=README.md \
     --exclude=package.json --exclude=test --exclude=.gitignore
   ```
2. Port upstream behavior changes from `defaults/mods/workspace-status/main.js` into `mods-local/workspace-status-local/main.js`, keeping the `isHairline()` hairline branch and the shared `../_lib/look.js` import (the folder `mods-local/_lib/` beside the mods).
3. In `mod.json`, set `cloned_from.version` to the new shipped version and `cloned_from.commit` to the upstream commit that you merged. Then update the record: in the root of the checkout, run `node scripts/check-upstream-forks.mjs --update --commit <new commit> workspace-status-local`. Check each JS file and run the tests from this directory:
   ```sh
   node --check main.js
   node --check style.js
   node --check test/workspace-status.test.js
   node --test test/*.test.js
   ```
