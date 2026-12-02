# Local themes

Color themes of this fork that the app does not ship. The local mods under `mods-local/` draw the shapes; a theme gives the colors.

- `tokyo-pill.json`: indigo panels with blue accents. The mods draw pill shapes.
- `slate-glass.json`: slate panels with violet accents. The mods draw pill shapes.
- `obsidian-hairline.json`: near-black panels with thin 1px borders. The mods draw the hairline shapes of `obsidian-hairline.md`.
- `torch-light.json`: white page, pale aqua panels, navy chat header band, teal actions and yellow live accents. The mods draw pill shapes.
- `statue-light.json`: pale aqua page, white cards, teal actions and yellow live accents. The mods draw pill shapes.
- `statue-dark.json`: deep navy page, raised navy surfaces, yellow actions and aqua selection accents. The mods draw pill shapes.
- `soft-day.json`: cool light gray page, white cards, mint actions and deep teal accents (Fleet / Soft Day). The mods draw pill shapes.
- `claude-dark.json`: warm dark gray panels with an orange cursor and violet accents. The mods draw pill shapes. It is the theme of the fork defaults (`defaults-local/settings.json`): it shows in a layout that sets no theme of its own, such as `main`; `tenant-hairline` and `tenant-pill` set their own. Install writes it only when `themes/` of the home has no `claude-dark.json` or still the copy that install wrote; a theme of your own with that name stays. `install --no-defaults` does not write it; a later install without that flag copies the file, and the declined `"theme"` key of `settings.json` stays unwritten.

The four chat themes carry their 63 chat color tokens under `chat_<name>` keys in `colors`, matching the copy in `sources/chat-tokens.json` (which records its source commit and file in `tenant-pi`). Keeping the token copy in `sources/` keeps `themes-local/*.json` limited to installable theme files. In dark themes, ANSI black (`ansi[0]`) stays near the background color by intent.

The theme name picks the shapes: `mods-local/_lib/look.js` returns `"hairline"` for a theme whose name ends in `-hairline`, and `"pill"` for every other theme. It reads the name of the theme that shows from `settings().theme`. Each mod that draws a look imports it from the shared folder: `import { isHairline } from "../_lib/look.js"`.

Install: `scripts/mods-local install` copies each file to `themes/` of the app home. By hand: copy a file to `~/.config/herdr-app/themes/`. Then set `"theme"` in `settings.json` or on the root of the layout file, or pick it in the palette (`Theme: obsidian hairline`).
