// The side-browser command (side-browser.js) and the browser view (main.js)
// talk through mod commands and one state file. Pure: no host calls, so the
// view and node both import it.
//
// Commands, sent with `herdr-app do browser.<command>`; the host hands
// `<command>` to nextCommand() of each shown copy of the mod:
// - `open:<json>`: `{ url, size?, token? }`, an `http:` or `https:`
//   address or a local `file:` address; the view refuses any other. It
//   makes a `file:` page from the real file and that file's folder
//   (realFile in main.js), never from the folder of the address as written.
// - `reload:<token>`, `state:<token>`: a reload, a fresh state write.
// - `size:<preset>:<token>`: the width, then a reload, so that the CSS
//   `@media` rules of the page apply at once.
// The token of the last command goes into the state file (`token`) when
// the view takes the command's action, and `handled` lists the last tokens
// that it took, the newest last: the command knows when the view has taken
// its own command, and when a later one came first.

/** The state file in the app home. */
export const STATE_FILE = "side-browser-state.json";

/** The width of each preset in CSS px; `fit` fills the block. */
export const SIZES = { fit: null, phone: 390, tablet: 768, desktop: 1280 };

export function isSize(name) {
  return typeof name === "string" && Object.hasOwn(SIZES, name);
}

const text = (value) => (typeof value === "string" && value !== "" ? value : null);

/** A side-browser command, or null for any other command. */
export function sideCommandOf(command) {
  if (typeof command !== "string") return null;
  const colon = command.indexOf(":");
  if (colon < 0) return null;
  const kind = command.slice(0, colon);
  const rest = command.slice(colon + 1);
  if (kind === "open") {
    let parsed = null;
    try {
      parsed = JSON.parse(rest);
    } catch {
      return { kind, bad: true };
    }
    if (!parsed || typeof parsed !== "object") return { kind, bad: true };
    return { kind, url: typeof parsed.url === "string" ? parsed.url : "", size: parsed.size ?? null, token: text(parsed.token) };
  }
  if (kind === "reload" || kind === "state") return { kind, token: text(rest) };
  if (kind === "size") {
    const sep = rest.indexOf(":");
    return sep < 0 ? { kind, size: rest, token: null } : { kind, size: rest.slice(0, sep), token: text(rest.slice(sep + 1)) };
  }
  return null;
}
