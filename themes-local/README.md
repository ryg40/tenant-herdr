# Local themes

Color themes of this fork that the app does not ship. The local mods under `mods-local/` draw the shapes; a theme gives the colors.

- `tokyo-pill.json`: indigo panels with blue accents. The mods draw pill shapes.
- `slate-glass.json`: slate panels with violet accents. The mods draw pill shapes.
- `obsidian-hairline.json`: near-black panels with thin 1px borders. The mods draw the hairline shapes of `obsidian-hairline.md`.

The theme name picks the shapes: `mods-local/_lib/look.js` returns `"hairline"` for a theme whose name ends in `-hairline`, and `"pill"` for every other theme. It reads the name of the theme that shows from `settings().theme`. Each mod that draws a look imports it from the shared folder: `import { isHairline } from "../_lib/look.js"`.

Install: copy a file to `~/.config/herdr-app/themes/`, then set `"theme"` in `settings.json` or on the root of the layout file, or pick it in the palette (`Theme: obsidian hairline`).
