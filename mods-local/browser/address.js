// What a text typed into the location field becomes. Pure: no host calls.
//
// The rule, in this order:
// 1. Outer whitespace goes. An empty text does nothing. A control character
//    gives the hint.
// 2. A text that starts with `http:` or `https:` loads only when `webAddress`
//    proves it (below), else it gives the hint.
// 3. A text that starts with another known scheme name and a colon (KNOWN)
//    goes to the engine as it is, whatever follows (`file:80`, `data:` with
//    spaces). The page's policy loads it or refuses it, and the mod shows why.
// 4. Else a space or a backslash gives the hint.
// 5. The authority is the text up to the first `/`, `?` or `#`. An `@` in it
//    gives the hint. `name:digits` is a host with a port only when the name
//    is in brackets, a loopback name or holds a dot (`localhost:3000`,
//    `example.com:8080`); any other (`foo:80`, `123:80`, `%66oo:80`) gives
//    the hint. Any other `name:rest` is an unknown scheme: as it is, and
//    the policy refuses it.
// 6. A bare host gets `http://` for `localhost`, `*.localhost`, `127.0.0.1`
//    and `[::1]`, else `https://`. A single word without a dot, a port or
//    brackets gives the hint: no search engine is asked. The result loads
//    only when `webAddress` proves it.
//
// Apart from that rule, the mod loads no `http:` or `https:` address with a
// user name or a password (`credentials`), from any input, and a link only
// through `linkAddress`, which also needs `webAddress`.
//
// The rule for a bare host follows the earlier app's
// `WebUrl::from_typed`, with one change: a single word
// without a dot or a port is no address here.

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const KNOWN = new Set(["http", "https", "data", "about", "blob", "file", "javascript", "ftp", "ws", "wss",
  "mailto", "tel", "view-source", "chrome", "resource"]);

// `name:` at the start, as RFC 3986 spells a scheme.
const SCHEME = /^([a-z][a-z0-9+.-]*):(.*)$/is;
// C0 controls and DEL: the URL parser drops or rejects them.
const CONTROL = /[\u0000-\u001f\u007f]/;
// An authority: a host in brackets or up to the first colon, then `:rest`.
const AUTHORITY = /^(\[[^\]]*\]|[^:]*)(?::(.*))?$/s;

/**
 * Whether the URL parser reads `url`, an `http:` or `https:` address, with
 * the host that its text spells. The mod does not trust its own splitter:
 * - the text is `http://` or `https://` and then the authority, with no
 *   backslash, space or control character;
 * - `new URL(url)` parses it (no `URL` in the runtime: no proof);
 * - the host that the text spells (the authority up to the first `/`, `?`
 *   or `#`, after its last `@`, without a `:port` at its end, in lower case)
 *   is the parsed `hostname` exactly. Only two other forms are the same
 *   host: an IPv6 address in brackets (the parser writes it short), and an
 *   IDN, where each label is the same or is a non-ASCII label that became
 *   an `xn--` label. So `123`, `0x7f.1`, `%66oo` or `０ｘ７ｆ.１` that the
 *   parser makes another host give no proof.
 */
export function webAddress(url) {
  if (typeof url !== "string" || typeof URL !== "function") return false;
  const text = /^https?:\/\/([^\s\\\u0000-\u001f\u007f]*)$/i.exec(url);
  if (!text) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const authority = text[1].split(/[/?#]/, 1)[0];
  const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:[0-9]*$/, "").toLowerCase();
  if (host === parsed.hostname) return true;
  if (/^\[[0-9a-f:.]+\]$/.test(host)) return parsed.hostname.startsWith("[");
  if (!/[^\u0000-\u007f]/.test(host) || host.includes("%")) return false;
  const typed = host.split(".");
  const read = parsed.hostname.split(".");
  return typed.length === read.length && typed.every((label, i) =>
    label === read[i] || (/[^\u0000-\u007f]/.test(label) && read[i].startsWith("xn--")));
}

/** @returns {{kind: "go", url: string} | {kind: "none"} | {kind: "hint"}} */
export function addressOf(text) {
  const typed = typeof text === "string" ? text.trim() : "";
  if (typed === "") return { kind: "none" };
  if (CONTROL.test(typed)) return { kind: "hint" };
  const scheme = SCHEME.exec(typed);
  const named = scheme?.[1].toLowerCase();
  if (named === "http" || named === "https") return proved(typed);
  if (KNOWN.has(named)) return { kind: "go", url: typed };
  if (/[\s\\]/.test(typed)) return { kind: "hint" };
  const authority = AUTHORITY.exec(typed.split(/[/?#]/, 1)[0]);
  if (!authority || authority[0].includes("@")) return { kind: "hint" };
  const host = authority[1].toLowerCase();
  const port = authority[2];
  const bracket = host.startsWith("[");
  const loopback = LOOPBACK.has(host) || host.endsWith(".localhost");
  if (port !== undefined && !/^[0-9]+$/.test(port)) return scheme ? { kind: "go", url: typed } : { kind: "hint" };
  if (port !== undefined && !bracket && !loopback && !host.includes(".")) return { kind: "hint" };
  if (host === "") return { kind: "hint" };
  if (loopback) return proved(`http://${typed}`);
  const dotted = host.includes(".") && !host.startsWith(".") && !host.endsWith(".");
  if (!dotted && port === undefined && !bracket) return { kind: "hint" };
  return proved(`https://${typed}`);
}

function proved(url) {
  return webAddress(url) ? { kind: "go", url } : { kind: "hint" };
}

/**
 * Whether `url` is an `http:` or `https:` address with a user name or a
 * password. Two reads, and either one refuses: the runtime's WHATWG `URL`
 * when there is one (the mod runtime and node have it), and the authority
 * as the URL rule cuts it (leading and trailing spaces and controls go, tabs
 * and newlines inside go; after the scheme any `/` or `\`; the authority
 * ends at the first `/`, `\`, `?` or `#`; an `@` in it means user
 * information, even an empty one). An `@` in a path, a query or a `data:`
 * page is no credential.
 */
export function credentials(url) {
  if (typeof url !== "string") return false;
  const text = url.replace(/^[\u0000- ]+|[\u0000- ]+$/g, "").replace(/[\t\n\r]/g, "");
  const special = /^https?:[/\\]*([^/\\?#]*)/i.exec(text);
  if (!special) return false;
  if (special[1].includes("@")) return true;
  if (typeof URL === "function") {
    try {
      const parsed = new URL(text);
      return parsed.username !== "" || parsed.password !== "";
    } catch {
      return false;
    }
  }
  return false;
}

/** The address a Ctrl-clicked link may load: one that `webAddress` proves
 *  (`http:` or `https:`, no space, backslash or control character, the host
 *  that the text spells), with no credentials. Else null. */
export function linkAddress(url) {
  return webAddress(url) && !credentials(url) ? url : null;
}

/** The path of a local `file:` address (host empty or `localhost`),
 *  decoded, as written: no link followed. Else null, also for a path with
 *  a control character. The view asks the system for its real file
 *  (main.js) before a page gets a folder. */
export function filePathOf(url) {
  if (typeof url !== "string" || typeof URL !== "function") return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:" || (parsed.hostname !== "" && parsed.hostname !== "localhost")) return null;
  let path;
  try {
    path = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  return path.startsWith("/") && !CONTROL.test(path) ? path : null;
}

/** The `file:` address of an absolute path: each part percent-encoded, so
 *  that `%`, `#`, `?` and `\` stay parts of the name. */
export function fileUrlOf(path) {
  return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

// link.js runs `browser.link:<url>`; the host hands `link:<url>` to
// nextCommand() of each shown copy (src/window.rs, run_as).
export const LINK = "link:";

/** The address that a command of link.js carries, or null: a bare `link`
 *  or any other command carries none. */
export function linkOf(command) {
  return typeof command === "string" && command.startsWith(LINK) ? linkAddress(command.slice(LINK.length)) : null;
}
