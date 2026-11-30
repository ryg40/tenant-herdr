# Obsidian hairline: the shapes

The theme `obsidian-hairline.json` gives the colors. This page gives the shapes that the local mods draw when `look()` of `mods-local/_lib/look.js` returns `"hairline"`. With every other theme, `look()` returns `"pill"` and the mods draw the tokyo pill shapes as before.

Reference picture: the owner's mockup (1072 x 711 px). Sample its colors with Python PIL when a color is not clear.

## Rules

- Use theme tokens from `theme()` for every color. Write no hex color in a mod: the same shapes must work with each theme whose name ends in `-hairline`.
- Use the numbers of `HAIRLINE_SHAPES` (`../_lib/look.js`) for sizes. Do not change the pill code path: with the `tokyo-pill` theme, each mod must look as it does on `local-dev`.

## Surfaces

| Part | Fill | Edge | Radius |
| --- | --- | --- | --- |
| Side panels, bars, the right rail, the owner tasks panel | `chrome` | 1px `border` line between panels, no gap | 0 |
| The terminal area | `background` | none | 0 |
| Recessed areas (the answered column) | `canvas` | 1px `border` | 0 |
| Cards (role models, artifact server, an answered item) | `surface` | 1px `border` | 4 |
| Popovers and menus | `popover` | 1px `border` | 4 |

## Controls

| Part | Idle | Hover | Active or selected |
| --- | --- | --- | --- |
| Button | `raised` fill, 1px `input` edge, `foreground` text, height 22, radius 4 | `hover` fill | - |
| Primary button (Start, Send, Confirm) | `solid` fill, `solid_foreground` text, no edge, height 22, radius 4 | 90 % opacity | - |
| Chip (answer options, header toggles Files / Changes / Artifacts) | no fill, 1px `border` edge, `foreground` text, height 22, radius 3 | `hover` fill | answer chip: `solid` fill and `solid_foreground` text with a check mark; header toggle: `hover` fill, no edge |
| Text input | `canvas` fill, 1px `input` edge, height 24, radius 4, `dim` placeholder | - | 1px `ring` edge on focus |
| Badge (counts "14", "1 live") | no fill, 1px `border` edge, `muted` text, radius 999 | - | a live badge: `done` text and a `done` edge |

## Rows and text

- List rows (spaces, agents, files, artifacts): height 24, radius 0, no edge. Hover: `hover` fill. Selected: `selected` fill.
- Artifact rows have two lines: 34 px, no edge.
- A selected space row with controls (Set, Start) is a card: `surface` fill, 1px `border` edge, radius 4.
- Section labels (SPACES, AGENTS, Working, Idle): upper case for top sections, size 10, letter spacing about 0.06 em, `dim` color.
- Metadata (ids, ports, token counts, model and effort, times): the monospace font, size 11, `muted` color.
- Status dots: 6 px circles in the status tokens (`working`, `blocked`, `done`, `idle`) or the space color.
- Tabs: text tabs with no pill. The active tab has a 2 px `foreground` underline and `foreground` text; the other tabs have `muted` text. A 6 px dot comes before the name, and a close mark after it.
- Progress bar: 3 px high, `border` track, `foreground` fill, radius 0.
- A warning row: `blocked` text, a 1px edge of `blocked` at 40 % alpha, a fill of `blocked` at 8 % alpha, radius 4.
- Git marks in the file tree: `M` in `blocked`, `A` in `done`, `D` in ansi red (`ansi1`).
