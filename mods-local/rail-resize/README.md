# Right rail resize

A bottom control button for the right rail (`right`) that cycles its split with the main terminal (`work-main`), plus the vertical collapsed icon strip (`view: "strip"`).

## States and cycle

Each click on the button at the bottom of the right rail advances to the next state in order and wraps back to the first:

1. **Half (`half`)**: main area and right rail each take 1/2 (`weight: 1` and `weight: 1`).
2. **Third (`third`)**: main area takes 2/3, right rail 1/3 (`weight: 2` and `weight: 1`).
3. **Quarter (`quarter`)**: main area takes 3/4, right rail 1/4 (`weight: 3` and `weight: 1`).
4. **Collapsed (`collapsed`)**: `right` switches its stack child to `right-strip` and narrows to `44 px`, showing only the vertical icons of the rail's panels and the resize button at the bottom.

Because open states size `work-main` and `right` by layout `weight`, resizing the window keeps the active split proportion automatically with no extra click. `work-main` keeps `"min": 360` so the terminal remains usable on narrow windows, and `right` sets `"min": 44` with no `"max"` so neither the collapsed strip nor wide 1/2 splits are clamped.

## Collapsed strip and shared panel definitions

Walkr and Artifactr track panel height separately from window size during a peek.
After left-button motion, both wait for release or a move without the left button.
They wait one second after drag activity before a temporary peek or restore.
A window resize alone does not cancel a restore. A divider press alone gives no signal.
Older apps without button reports rely on recent size changes, so a pause can go unnoticed.

When collapsed, `rail-strip` renders one vertical icon button per panel present in the layout (`RAIL`, icons and count marks shared with `flat-tabs` via `mods-local/_lib/rail-panels.js`). Clicking any panel icon opens the right rail at its last open split (`lastOpen`), selects `right-panels`, shows the panel if hidden, and unfolds it if folded to its header. Clicking a right-rail button in `flat-tabs` while collapsed also restores the last open split.

Dragging the divider on the left edge of `right` by hand continues to work in open and collapsed states: the next click on the resize button still advances to the next state in the cycle, dragging an open rail narrower than `140 px` (`DRAG_COLLAPSE_PX`) snaps it to the `44 px` collapsed strip while keeping `lastOpen`, and dragging a collapsed strip to at least `160 px` (`DRAG_EXPAND_PX`) switches `right` back to `right-panels` (smaller nudges snap back to `44 px`).

## Persistence and fallback

- The app persists node sizes (`weight` / `px`) and stack selection (`right-panels` / `right-strip`) per layout in `layouts/.state/<name>.json`.
- The mod stores `{ [layoutName]: { state, lastOpen } }` in `shared("rail.resize")` (`shared.json`), which survives restarts.
- Missing or damaged stored values fall back cleanly to valid states derived from the layout or default open state (`third`, next click `half`).

## Layout placement

Mount `rail-resize` as the bottom `header` of the `right` stack and add `right-strip` as a second `column` child of `right` (leaving `right-panels` as the first block container so `scripts/mods-local layout-plan` still appends opt-in panels into `right-panels`):

```json
{
  "id": "right",
  "type": "stack",
  "active": "right-panels",
  "size": { "px": 340 },
  "min": 44,
  "header": { "content": { "mod": "rail-resize" }, "height": 28, "position": "bottom" },
  "children": [
    { "id": "right-panels", "type": "column", "children": [] },
    {
      "id": "right-strip",
      "type": "column",
      "title": "Rail",
      "gap": 0,
      "children": [{ "id": "rail-strip", "type": "block", "content": { "mod": "rail-resize", "props": { "view": "strip" } } }]
    }
  ]
}
```

Use `"height": 28` in hairline layouts and `"height": 34` in pill layouts (includes the `8 px` top gap above the pill button), and add `"min": 360` to `work-main`.

The split icons (`split-half.svg`, `split-third.svg`, `split-quarter.svg`, `split-collapsed.svg`) follow the `24x24` stroke geometry of Lucide (ISC License).

## Check and test

```sh
node --test mods-local/rail-resize/test/*.test.js
HERDR_APP_HOME=$(mktemp -d) herdr-app check mods-local/rail-resize
```
