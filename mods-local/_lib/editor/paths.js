// paths.js: the names and places of the editor of one space. Pure (no import of
// "herdr" or "gpui-kit"), so mods and Node tests load this file directly.
//
// A space id is data of other programs (a label, a layout document): only its key goes into a
// path, so no id leaves the runtime folder or the data folder.

/** The name of the isolated Neovim app (NVIM_APPNAME) and of the socket and session folders. */
export const APP_NAME = "tenant-herdr-nvim";
/** The most characters of a space id that its key keeps in clear. */
export const KEPT_CHARS = 40;
/** The most bytes of a socket path: sun_path holds 108 bytes on Linux and 104 on macOS, end mark included. */
export const SOCKET_BYTES = 100;
/** The Neovim that `scripts/nvim-editor setup --nvim` installs. */
export const NVIM_SETUP = "nvim-0.13.0";

const trimmed = (path) => path.replace(/\/+$/, "") || "/";

// The 32 bit FNV-1a hash of the UTF-16 units of `text` (low byte first), as 8 hexadecimal digits.
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    for (const byte of [unit & 0xff, unit >> 8]) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * The key of a space of the app home `appHome`: the characters `[A-Za-z0-9_-]` of the id (at most
 * 40), `-`, and 8 hexadecimal digits of a hash of the app home and the whole id. So two ids that
 * differ in a dropped character, and two app homes, get different keys. Null for an empty id and
 * for a space on another machine (`<machine>/...`): the editor runs on this computer only.
 */
export function spaceKey(appHome, spaceId) {
  if (typeof appHome !== "string" || !appHome) return null;
  if (typeof spaceId !== "string" || !spaceId || spaceId.includes("/")) return null;
  return `${spaceId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, KEPT_CHARS)}-${fnv1a(`${trimmed(appHome)}\n${spaceId}`)}`;
}

const absolute = (path) => typeof path === "string" && /^\/[^\0\r\n]*$/.test(path);
const folder = (path, fallback) => trimmed(absolute(path) ? path : fallback);

/**
 * The folders that the paths start from. `appHome`: appHome() of the app; `home`: home(); `xdg`:
 * the result of readXdg. A folder of the environment that is not set, or is no absolute path,
 * takes its fallback.
 *
 * macOS (`system` "Darwin") always takes the fallback runtime folder. An app started from the Dock
 * gets no shell variable there but PATH, so the app and `scripts/nvim-editor` in a terminal can see
 * different XDG_RUNTIME_DIR values. Both use the same /tmp folder, which also keeps the socket
 * path below the 103 bytes of macOS.
 */
export function editorRoots({ appHome, home, xdg = {} }) {
  const { runtimeDir = null, stateHome = null, dataHome = null, uid = null, system = null } = xdg;
  const app = trimmed(appHome);
  const data = `${app}/data/nvim-editor`;
  const ownRuntime = system !== "Darwin" && absolute(runtimeDir);
  return {
    appHome: app,
    runtime: ownRuntime ? `${trimmed(runtimeDir)}/${APP_NAME}` : `/tmp/${APP_NAME}-${uid ?? "user"}`,
    states: `${data}/state`,
    outbox: `${data}/outbox`,
    config: `${app}/mods/nvim-editor/nvim`,
    sessions: `${folder(stateHome, `${trimmed(home)}/.local/state`)}/${APP_NAME}/sessions`,
    nvimSetup: `${folder(dataHome, `${trimmed(home)}/.local/share`)}/${APP_NAME}/${NVIM_SETUP}/bin/nvim`,
  };
}

/**
 * The paths of the editor of a space: `{ key, socket, state, outbox, config, session }`, or null
 * when the space has no key. `outbox` is one folder for all spaces.
 */
export function editorPaths(roots, spaceId) {
  const key = spaceKey(roots?.appHome, spaceId);
  return key && {
    key,
    socket: `${roots.runtime}/${key}.sock`,
    state: `${roots.states}/${key}.json`,
    outbox: roots.outbox,
    config: roots.config,
    session: `${roots.sessions}/${key}.vim`,
  };
}

/**
 * The folders of the app's environment, the user id and the system name (`uname -s`), as
 * `{ runtimeDir, stateHome, dataHome, uid, system }` (null when not set). A mod cannot read its
 * environment, so a shell prints the values. `execFn` is exec() of "herdr".
 */
export async function readXdg(execFn) {
  const script = 'printf "%s\\n" "$XDG_RUNTIME_DIR" "$XDG_STATE_HOME" "$XDG_DATA_HOME"; id -u; uname -s';
  const res = await execFn("sh", ["-c", script]).catch(() => null);
  const [runtimeDir, stateHome, dataHome, uid, system] = String(res?.stdout ?? "").split("\n").map((line) => line || null);
  return {
    runtimeDir: runtimeDir ?? null, stateHome: stateHome ?? null, dataHome: dataHome ?? null,
    uid: /^\d+$/.test(uid ?? "") ? uid : null, system: system ?? null,
  };
}
