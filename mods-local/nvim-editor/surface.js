// surface.js: the terminal of the editor of one space. herdr-core runs Neovim in
// a terminal with the labels below and no `herdr.space` label, so it is no pane and no tab, and it
// lives on while the window is closed. No import of "herdr" or "gpui-kit": the caller gives the host
// functions, so Node tests load this file.
import { SOCKET_BYTES, spaceKey } from "../_lib/editor/paths.js";
import { hexOf } from "../_lib/editor/rpc.js";

export const SPACE_LABEL = "tenant.editor.space";
export const SHELL_LABEL = "tenant.editor.shell";
export const KEY_LABEL = "tenant.editor.key";

const firstLine = (text) => String(text ?? "").trim().split(/\r?\n/)[0].trim();
const jsonOf = (text) => {
  try { return JSON.parse(text); } catch { return null; }
};

/**
 * The live editors of this app: a Map from the space key to `{ address, space }`, from `terminals()`.
 * The label with the key must be the key of the label with the space: so an editor of another app
 * home on the same core does not count. A shell terminal never counts as an editor.
 * Of two for one key the newest wins.
 */
export function liveEditors(terminals, appHome) {
  const found = new Map();
  for (const terminal of terminals) {
    const { address, state, labels, created_ms: created = 0 } = terminal ?? {};
    if (state !== "live" || typeof address !== "string" || address.includes("/")) continue;
    if (labels?.[SHELL_LABEL]) continue;
    const space = labels?.[SPACE_LABEL];
    const key = spaceKey(appHome, space);
    if (!key || labels[KEY_LABEL] !== key) continue;
    if (!found.has(key) || created > found.get(key).created) found.set(key, { address, space, created });
  }
  return found;
}

/**
 * The live editor shells of this app: a Map from the space key to `{ address, space, created }`,
 * from `terminals()`. Uses `tenant.editor.shell` and `tenant.editor.key`, with no `herdr.space`
 * label, and never counts a Neovim editor terminal. Of two for one key the newest wins.
 */
export function liveShells(terminals, appHome) {
  const found = new Map();
  for (const terminal of terminals) {
    const { address, state, labels, created_ms: created = 0 } = terminal ?? {};
    if (state !== "live" || typeof address !== "string" || address.includes("/")) continue;
    if (labels?.[SPACE_LABEL]) continue;
    const space = labels?.[SHELL_LABEL];
    const key = spaceKey(appHome, space);
    if (!key || labels[KEY_LABEL] !== key) continue;
    if (!found.has(key) || created > found.get(key).created) found.set(key, { address, space, created });
  }
  return found;
}

// Makes the private folder of the sockets and the folders of the data, and names the Neovim to run.
// $1 runtime folder, $2 state folder, $3 outbox, $4 folder of the session files, $5 installed Neovim.
// /tmp is open to each user: a runtime folder that is a link or belongs to another user is refused.
const PREPARE = `umask 077
mkdir -p -m 700 "$1" || exit 3
if [ -L "$1" ] || [ ! -O "$1" ]; then echo "The folder $1 is a link or belongs to another user" >&2; exit 3; fi
chmod 700 "$1" && mkdir -p "$2" "$3" "$4" || exit 3
if [ -x "$5" ]; then echo "$5"; else command -v nvim || { echo "Neovim (nvim) is not installed" >&2; exit 4; }; fi`;

/** Makes the folders of the editors. Resolves with the Neovim program to run; rejects with the reason. */
export async function prepare(execFn, roots) {
  const res = await execFn("sh", ["-c", PREPARE, "sh", roots.runtime, roots.states, roots.outbox, roots.sessions, roots.nvimSetup]);
  const nvim = firstLine(res.stdout);
  if (res.code !== 0 || !nvim) throw new Error(firstLine(res.stderr) || "The folders of the editor cannot be made");
  return nvim;
}

/** The arguments of `hc` that start the editor. */
export function runArgs({ paths, space, folder, nvim, features, scratch }) {
  const env = {
    NVIM_APPNAME: "tenant-herdr-nvim",
    TENANT_EDITOR_KEY: paths.key,
    TENANT_EDITOR_SPACE: space,
    TENANT_EDITOR_STATE: paths.state,
    TENANT_EDITOR_OUTBOX: paths.outbox,
    TENANT_EDITOR_FEATURES: JSON.stringify(features),
  };
  if (typeof scratch === "string" && scratch.startsWith("/")) {
    env.TENANT_EDITOR_SCRATCH = scratch;
  }
  return [
    "run", "--json", "--bg", "--no-parent", "--no-notify", "--cwd", folder,
    "--label", `${SPACE_LABEL}=${space}`, "--label", `${KEY_LABEL}=${paths.key}`,
    "--", "env", ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
    nvim, "--listen", paths.socket, "-u", `${paths.config}/init.lua`,
  ];
}

/**
 * Starts the editor of a space whose terminal does not run, and resolves with the address of its
 * terminal, or null if disabled before launch. A socket that still answers belongs to a running Neovim: it
 * is never removed, and nothing starts.
 */
export async function startEditor({ execFn, hcFn, rpc, enabled }, { paths, space, folder, nvim, features, scratch }) {
  if (hexOf(paths.socket).length / 2 > SOCKET_BYTES) throw new Error(`The socket path is too long: ${paths.socket}`);
  if (await rpc.answers(paths.key)) throw new Error(`Another Neovim already uses ${paths.socket}`);
  // The files of the Neovim that ended: an old socket stops the new one, and an old state would show.
  await execFn("rm", ["-f", "--", paths.socket, paths.state]);
  if (enabled?.() === false) return null;
  const res = await hcFn(runArgs({ paths, space, folder, nvim, features, scratch }));
  const { address, error } = jsonOf(res.stdout) ?? jsonOf(res.stderr) ?? {};
  if (res.code !== 0 || typeof address !== "string" || !address) {
    throw new Error(error?.message || firstLine(res.stderr) || firstLine(res.stdout) || "herdr-core did not start the editor");
  }
  return address;
}

/** The arguments of `hc` that start the terminal shell below the editor for one space. */
export function shellRunArgs({ key, space, folder }) {
  return [
    "run", "--json", "--bg", "--no-parent", "--no-notify", "--cwd", folder,
    "--label", `${SHELL_LABEL}=${space}`, "--label", `${KEY_LABEL}=${key}`,
  ];
}

/**
 * Starts the shell terminal below the editor for one space, and resolves with its address,
 * or null if disabled before launch.
 */
export async function startShell({ hcFn, enabled }, { key, space, folder }) {
  if (!key || typeof space !== "string" || !space || space.includes("/")) {
    throw new Error("The editor terminal runs only in a local space");
  }
  if (typeof folder !== "string" || !folder) {
    throw new Error("The space has no folder for the editor terminal");
  }
  if (enabled?.() === false) return null;
  const res = await hcFn(shellRunArgs({ key, space, folder }));
  const { address, error } = jsonOf(res.stdout) ?? jsonOf(res.stderr) ?? {};
  if (res.code !== 0 || typeof address !== "string" || !address) {
    throw new Error(error?.message || firstLine(res.stderr) || firstLine(res.stdout) || "herdr-core did not start the terminal");
  }
  return address;
}
