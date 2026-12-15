// rpc.js: one command to the Neovim of a space. Pure (no import of "herdr"): the caller
// gives exec(), so Node tests load this file.
//
// `nvim --server <socket> --remote-expr <expr>` evaluates a Vimscript expression in the editor. The
// request goes in as JSON in hexadecimal digits, so no part of a path or of a comment is ever read as code.

/** A command that takes longer than this, in ms, gives `{ error: "busy" }`: Neovim waits for a key. */
export const RPC_TIMEOUT_MS = 2_000;
export const BUSY = "busy";

/** The UTF-8 bytes of `text` in lowercase hexadecimal digits. */
export function hexOf(text) {
  return encodeURIComponent(text).replace(/%([0-9A-F]{2})|[^%]/g, (char, byte) =>
    byte ? byte.toLowerCase() : char.charCodeAt(0).toString(16).padStart(2, "0"));
}

/** The expression that runs `request` (`{ op, ... }`) in the editor. */
export function remoteExpr(request) {
  return `v:lua.require'tenant_editor.rpc'.call('${hexOf(JSON.stringify(request))}')`;
}

const firstLine = (text) => String(text ?? "").trim().split(/\r?\n/)[0].trim();
const failed = (error) => ({ error: error || "Neovim gave no reply" });

/** The reply of the editor from the result of exec(): `{ ok: true, ... }` or `{ error }`. */
export function replyOf(result) {
  if (result?.code !== 0) return failed(firstLine(result?.stderr) || firstLine(result?.stdout));
  let reply;
  try { reply = JSON.parse(String(result.stdout ?? "")); } catch { return failed(firstLine(result.stdout)); }
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return failed("");
  if (reply.error !== undefined) return failed(String(reply.error));
  return reply.ok === true ? reply : failed("");
}

// exec() of the app rejects with "<program> took longer than <n> s and was stopped".
const timedOut = (error) => /took longer than/.test(String(error?.message ?? error));

/**
 * The commands to the editors. `execFn`: exec() of "herdr". `socketOf(key)`: the socket of the
 * editor of a space key, or null. `nvim()`: the Neovim program that talks to it. No call rejects.
 *
 * `call(key, { op, ... })`  the reply of the editor, `{ ok: true, ... }` or `{ error }`
 * `answers(key)`            true when a program listens at the socket, also one that is busy
 */
export function createRpc({ execFn, socketOf, nvim = () => "nvim", timeout = RPC_TIMEOUT_MS }) {
  const remote = (socket, expr) => execFn(nvim(), ["--server", socket, "--remote-expr", expr], { timeout });
  return {
    async call(key, request) {
      const socket = socketOf(key);
      if (!socket) return failed("No editor");
      try {
        return replyOf(await remote(socket, remoteExpr(request)));
      } catch (error) {
        return failed(timedOut(error) ? BUSY : firstLine(error?.message ?? error));
      }
    },
    async answers(key) {
      const socket = socketOf(key);
      if (!socket) return false;
      try {
        return (await remote(socket, "1")).code === 0;
      } catch (error) {
        return timedOut(error);
      }
    },
  };
}
