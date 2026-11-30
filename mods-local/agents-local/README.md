# agents-local

Local clone of the shipped `agents` mod (`cloned_from`: `agents` `0.1.17`, recorded in `mod.json`).

## What this clone adds

- Adds the **obsidian hairline** look alongside the shipped look, switched automatically by `look.js` whenever the active theme name ends in `-hairline` (for example `obsidian-hairline`).
- With every non-`-hairline` theme (including `tokyo-pill` and shipped presets), the mod draws the same shapes, icons, badges, and proportions as shipped `agents`.
- On `-hairline` themes:
  - Top label `"AGENTS"` in `10px` uppercase `dim` text, keeping the sort menu trigger at the right (`openOverlay` targets `agents-local`).
  - Group headers (`Working`, `Idle`, `Needs you`, `Done`, `Pinned`, or space headers in grouped mode) with `10px` `dim` labels and right-aligned monospace counts.
  - Dense `24px` rows (`0px` radius, `hover` and `selected` fills) showing a `6px` status-token dot, `space · role` in `foreground`, and elapsed time at the right in `11px` `dim` monospace.
  - Matching dense sub-agent rows, narrow rail rows, and bordered `4px`-radius sort menu popover.
- Uses only theme tokens from `theme()` (no hardcoded hex colors) and sizes from `HAIRLINE_SHAPES` in `look.js`.
- Layout block using this clone: `agents`.

## Bringing in a later upstream change

1. Compare the newly shipped `defaults/mods/agents/` with this clone:
   ```sh
   diff -ru defaults/mods/agents mods-local/agents-local \
     --exclude=style.js --exclude=README.md \
     --exclude=package.json --exclude=test --exclude=.gitignore
   ```
2. Port upstream behavior changes from `defaults/mods/agents/main.js` into `mods-local/agents-local/main.js`, keeping:
   - The self-opening sort menu overlay pointed at `mod: "agents-local"`.
   - The `isHairline()` hairline rendering path and the shared `../_lib/look.js` import (the folder `mods-local/_lib/` beside the mods).
3. In `mod.json`, set `cloned_from.version` to the new shipped version and `cloned_from.commit` to the upstream commit that you merged. Then update the record: in the root of the checkout, run `node scripts/check-upstream-forks.mjs --update --commit <new commit> agents-local`. Check each JS file and run the tests from this directory:
   ```sh
   node --check main.js
   node --check style.js
   node --check test/agents.test.js
   node --test test/*.test.js
   ```
