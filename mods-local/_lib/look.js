// look.js: which shapes a local mod draws. A mod imports it from the shared folder: `../_lib/look.js`.
//
// The theme name picks the shapes. A theme whose name ends in "-hairline" (obsidian-hairline)
// draws the hairline shapes; every other theme draws the tokyo pill shapes, as before.
// themes-local/obsidian-hairline.md gives the hairline shapes in words.
import { settings } from "herdr";

export { HAIRLINE_SHAPES } from "./shapes.js";

export const PILL = "pill";
export const HAIRLINE = "hairline";

// The name of the theme that the app draws with now. The app sets `settings().theme` in the same
// step as the colors (`app.theme`, `layout.switch`), so the name needs no theme list and no file read.
export function themeName() {
  const name = settings?.()?.theme;
  return typeof name === "string" ? name : "";
}

// "hairline" or "pill".
export function look() {
  return /-hairline$/.test(themeName()) ? HAIRLINE : PILL;
}

export const isHairline = () => look() === HAIRLINE;
