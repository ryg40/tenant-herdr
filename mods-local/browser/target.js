// What `side-browser open <target>` loads: an http(s) address, or a local
// file. Node only (side-browser.js and its tests): the view never loads it.
//
// The rule, in this order:
// 1. A `file:` address is a local file. Any other text that starts with a
//    scheme name and a colon (`about:blank`, `data:,x`, `https://…`, also
//    `localhost:8000`) is an address, also when a file of that name exists:
//    `./about:blank` names that file.
// 2. A text that starts with `/`, `./`, `../` or `~/`, a relative path that
//    exists, and a bare name that ends in `.html` or `.htm` (no web address
//    ends so) are local files. Anything else is read as the location field
//    reads it (addressOf in address.js).
// 3. A local file is found with its real path first, by the system
//    (`realpath`): each part of the path as written must exist, symbolic
//    links are followed and `..` is resolved in order, so no link and no
//    `..` leads around a check, and `absent/../page.html` is missing. It
//    must be a file, and its folder must lie inside the home folder or the
//    app home, not be one of them, and not be in `web-profile/` of the app
//    home. The view finds the same real file again and gives the page its
//    folder (main.js): the page reads nothing else. The app's own policy
//    checks the folder again (src/web/policy/folder.rs).
// 4. An address loads only as `http:` or `https:`, without a user name or
//    a password. Every other scheme is refused. A refusal never repeats the
//    user name or the password.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { addressOf, credentials } from "./address.js";

const refuse = (refused, reason) => ({ refused, reason });

const under = (child, parent) => child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

// The system's realpath(3): unlike fs.realpathSync, it does not drop a
// `..` before it has checked the part before it.
function real(file) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return null;
  }
}

const CREDENTIALS = "the address has a user name or a password; give it without them";

/**
 * The page to open for `target`, or why not.
 * @param {string} target the text after `open`
 * @param {{ home: string, appHome: string, cwd: string }} where the home
 *   folder, the app home and the folder that a relative path starts from
 * @returns {{ url: string, folder: string | null } |
 *   { refused: "address" | "scheme" | "credentials" | "missing" | "not-a-file" | "outside", reason: string }}
 */
export function resolveTarget(target, where) {
  const text = typeof target === "string" ? target.trim() : "";
  if (text === "") return refuse("address", "no address or local file given");
  if (/^file:/i.test(text)) return fileAddress(text, where);
  // The path as written: path.resolve would drop `..` before the system
  // checks the part before it.
  const written = text.startsWith("~/") ? `${where.home}/${text.slice(2)}` : path.isAbsolute(text) ? text : `${where.cwd}/${text}`;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    if (/^(\/|\.\.?\/|~\/)/.test(text) || real(written) !== null || /^[^/]+\.html?$/i.test(text)) {
      return localFile(written, where);
    }
  }
  const next = addressOf(text);
  if (next.kind !== "go") {
    if (credentials(text) || credentials(`https://${text}`)) return refuse("credentials", CREDENTIALS);
    return refuse("address", `${text} is no web address and no local file`);
  }
  const scheme = next.url.slice(0, next.url.indexOf(":")).toLowerCase();
  if (scheme !== "http" && scheme !== "https") return refuse("scheme", `${scheme}: addresses are not loaded; use http:, https: or a local file`);
  if (credentials(next.url)) return refuse("credentials", CREDENTIALS);
  return { url: next.url, folder: null };
}

function fileAddress(text, where) {
  let file;
  try {
    const url = new URL(text);
    if (url.hostname !== "" && url.hostname !== "localhost") return refuse("address", "the file: address names another computer");
    file = fileURLToPath(url);
  } catch {
    // Not repeated: the text could hold a user name and a password.
    return refuse("address", "the file: address is no local file address");
  }
  return localFile(file, where);
}

function localFile(file, where) {
  const found = real(file);
  if (found === null) return refuse("missing", `no file at ${file}`);
  let info;
  try {
    info = fs.statSync(found);
  } catch {
    return refuse("missing", `no file at ${file}`);
  }
  if (!info.isFile()) return refuse("not-a-file", `${found} is no file`);
  const folder = path.dirname(found);
  const roots = [real(where.home), real(where.appHome)].filter(Boolean);
  if (roots.includes(folder) || !roots.some((root) => under(folder, root))) {
    return refuse("outside", `${found} is not in a subfolder of the home folder or of the app home`);
  }
  const appHome = real(where.appHome);
  const profile = appHome && (real(path.join(appHome, "web-profile")) ?? path.join(appHome, "web-profile"));
  if (profile && (folder === profile || under(folder, profile))) {
    return refuse("outside", `${found} is in the web profile of the app`);
  }
  return { url: pathToFileURL(found).href, folder };
}
