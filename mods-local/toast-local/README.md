# Toast (local)

Local notification mod cloned from the shipped `toast` mod (`defaults/mods/toast`, version `0.1.21`).

## What it does

- **Signal toasts (`props().signal`):** used by `walkr` and `artifacts` when a new waiting session or stored artifact arrives while the panel is closed, folded, or collapsed. Draws a full-height left accent stripe, accent border and tinted backdrop, a tinted icon tile, uppercase source tag (`WALKR · WAITING` / `ARTIFACTR · NEW`), bold title, repository subtitle, a solid **Open** action button, and a `×` dismiss control. Clicking the toast or **Open** closes the toast and requests a fresh list. Only a matching item opens the panel and page; clicking `×` dismisses it without opening. Never steals keyboard focus.
- **Ordinary toasts:** all other notifications use a fixed 340 x 72 pixel card.
  This includes unknown or malformed signals and failed attempts to open a signal item.
  A failed list check leaves the rail unchanged. The card shows only the first
  line of the title and body, truncated to fit. Each tooltip shows the full
  text. Click actions and the copyable `hc machine login` prompt still work.
- **Palette:** `Toggle Walkr & Artifactr toasts` and `Toggle Walkr & Artifactr rail peek`
  switch the two signals independently.

## Enable or revert

The local layout templates (`layouts-local/tenant-hairline.json` and `layouts-local/tenant-pill.json`) enable this mod at the layout root:

```json
"toast": "toast-local"
```

To enable it in an existing personal layout, add `"toast": "toast-local"` to the root JSON object of that layout. To revert to the shipped toast look, remove `"toast"` or set `"toast": "toast"`.

`mod.json` records `cloned_from` (`toast`), and `mods-local/UPSTREAM-BASES.json` tracks the shipped base so `node scripts/check-upstream-forks.mjs` flags upstream changes to `defaults/mods/toast/`.
