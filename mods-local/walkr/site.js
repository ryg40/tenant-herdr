// The Walkr page of the local servr server, as `servr --json status` gives it, and the
// checks of what it gives. Pure: no import of "herdr" or "gpui-kit", so `node --test` runs it.
//
// The page `/walkr` of that server sends the browser on to the private Compare page and starts
// the live Walkr server when none runs. Its address holds no secret, so the panel can show it.

/** The schema of the status answer that this mod reads. */
export const SCHEMA = 2;
/** No status answer is longer than this. */
export const STATUS_CHARS = 4096;
const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];

const stopped = (why) => ({ state: "stopped", why });
const failed = (why) => ({ state: "failed", why });

/**
 * The Walkr page from the text of `servr --json status`:
 * `{ state: "running", url, label, live }` (`live`: the live Walkr server answers now),
 * `{ state: "stopped", why }` (no server, or a server without the Walkr page: the Start button),
 * or `{ state: "failed", why }` for an answer that is not a status. It never throws.
 */
export function siteOf(text) {
  try {
    if (typeof text !== "string" || !text.trim()) return failed("The status answer is empty.");
    if (text.length > STATUS_CHARS) return failed("The status answer is too long.");
    let data;
    try { data = JSON.parse(text); } catch { return failed("The status answer is not JSON."); }
    if (!data || typeof data !== "object" || Array.isArray(data)) return failed("The status answer is not one JSON object.");
    if (data.schema !== SCHEMA) return failed("The status answer has a schema that this panel does not read.");
    if (data.state === "stopped") return stopped("The Walkr server is not running.");
    if (data.state !== "running") return failed("The status answer names no known state.");
    const { host, port } = data;
    if (!LOOPBACK.includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) return failed("The server is not on this computer.");
    const page = data.pages && typeof data.pages === "object" ? data.pages.walkr : undefined;
    if (page === undefined) return stopped("The server that runs has no Walkr page.");
    // Only the exact page of that server: the address goes to the system browser.
    if (page !== `http://${host}:${port}/walkr`) return failed("The Walkr page is not on the host and port of the server.");
    return { state: "running", url: page, label: `${host}:${port}/walkr`, live: data.walkr?.socket === "open" };
  } catch {
    return failed("The status answer cannot be read.");
  }
}

/**
 * The address of the Walkr page for the other devices of the network, from the prop `lan` of
 * the block: `{ url, label }`, or null. Only an `https` address with a host name, no user name,
 * no port, no query and no fragment, in at most 200 characters, is taken. The repository names no
 * such address: it is a value of the owner's layout.
 */
export function lanOf(given) {
  const text = given !== null && typeof given === "object" && typeof given.lan === "string" ? given.lan : null;
  if (text === null || text.length > 200) return null;
  const match = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})(\/[A-Za-z0-9._~\/-]*)?$/.exec(text);
  return match ? { url: text, label: `${match[1]}${match[2] && match[2] !== "/" ? match[2] : ""}` } : null;
}

/** True for the error of `exec` when the program is not there (the next place is tried). */
export function missingProgram(error) {
  return /cannot run .+: .*(os error 2(?!\d)|no such file|not found|cannot find)/i.test(String(error?.message ?? error));
}
