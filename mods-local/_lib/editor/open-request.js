// open-request.js: another mod asks the editor to open a file.
// It writes one request to the shared key below; the controller of nvim-editor (role
// `sync`) serves each request id one time, starts the editor of the space when it does not run, and
// opens the file there. Pure (no import of "herdr").
//
//   setShared(OPEN_KEY, openRequest(Date.now(), { space: spaceId, path: "/abs/file", line: 10 }))
//
// The value stays in shared.json after that. So a request from before the start of the controller and
// a request older than OPEN_MAX_AGE_MS open nothing.

export const OPEN_KEY = "editor.open-request";
export const OPEN_MAX_AGE_MS = 10_000;

const position = (value) => (Number.isInteger(value) && value > 0 ? value : null);

/** A request at `now` to open the absolute `path` in the editor of the space `space`. */
export function openRequest(now, { space, path, line = null, col = null }, random = Math.random) {
  return { id: `${Math.floor(now).toString(36)}-${Math.floor(random() * 2 ** 40).toString(36)}`, at: now, space, path, line, col };
}

/** The request in the shared value that a controller started at `startedAt` serves at `now`, or null. */
export function freshRequest(value, now, startedAt) {
  if (!value || typeof value !== "object" || typeof value.id !== "string" || !Number.isFinite(value.at)) return null;
  if (value.at <= startedAt || value.at > now || now - value.at > OPEN_MAX_AGE_MS) return null;
  if (typeof value.space !== "string" || typeof value.path !== "string" || !value.path.startsWith("/") || value.path.includes("\0")) return null;
  return { id: value.id, space: value.space, path: value.path, line: position(value.line), col: position(value.col) };
}
