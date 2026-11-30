// side-browser: an agent shows a page or a local file in the browser block
// beside its terminal (README.md, "The side-browser command"). It runs
// `herdr-app do browser.<command>` and reads the state file that the view
// writes (side.js). Node only.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { STATE_FILE, isSize } from "./side.js";
import { resolveTarget } from "./target.js";

const USAGE = `Usage:
  side-browser open <address or local file> [--size fit|phone|tablet|desktop] [--timeout <ms>]
  side-browser reload [--timeout <ms>]
  side-browser size fit|phone|tablet|desktop [--timeout <ms>]
  side-browser state

Each command prints the state of the page as JSON. The page loads from
http: and https: addresses, and local files in a subfolder of the home
folder or of the app home. The app home is HERDR_APP_HOME, else
~/.config/herdr-app; the app is HERDR_APP_BIN, else herdr-app on PATH.
`;
// A page that loads between two frames shows no loading: the command takes
// it as loaded when its state stays so this long.
const SETTLE_MS = 1000;
const NO_BLOCK = "no browser block is shown; run 'side-browser open <address or local file>' first";

// One deadline for the whole command (`--timeout`): each call of herdr-app
// and the wait for the view end by it.
let deadline = Infinity;
let budget = 0;
const left = () => deadline - Date.now();
const late = (what) => `${what} in ${budget} ms`;

function stop(message, code = 1) {
  process.stderr.write(`side-browser: ${message}\n`);
  process.exit(code);
}

function appHome() {
  const env = (name) => (process.env[name] ? process.env[name] : null);
  return env("HERDR_APP_HOME") ?? path.join(env("XDG_CONFIG_HOME") ?? path.join(os.homedir(), ".config"), "herdr-app");
}

// `herdr-app <args>`: its reply as JSON (or null), and whether it worked.
// It is stopped at the deadline.
function app(args, home) {
  const bin = process.env.HERDR_APP_BIN || "herdr-app";
  const timeout = Math.ceil(left());
  if (timeout <= 0) stop(late("no result"));
  const res = spawnSync(bin, args, { encoding: "utf8", env: { ...process.env, HERDR_APP_HOME: home }, timeout, killSignal: "SIGKILL" });
  if (res.error?.code === "ETIMEDOUT") {
    const what = args[0] === "do" ? `do ${String(args[1]).split(":")[0]}` : args[0];
    stop(late(`herdr-app ${what} gave no reply`));
  }
  if (res.error) stop(`cannot run ${bin}: ${res.error.code ?? res.error.message} (set HERDR_APP_BIN or put herdr-app on PATH)`);
  let data = null;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    data = null;
  }
  return { ok: res.status === 0, data, stderr: (res.stderr ?? "").trim() };
}

// A `browser.<command>` that a shown copy of the mod took; false when no
// copy is shown. Any other failure stops the command.
function send(command, home) {
  const res = app(["do", `browser.${command}`], home);
  if (res.ok) return true;
  const error = res.data?.error ?? res.stderr;
  if (/unknown command/i.test(error)) return false;
  stop(error || "the app did not take the command");
}

// The pane of the calling terminal ($HC_TERMINAL_ID), or null without one.
// A terminal that the window does not list stops the command before any
// split: the focused pane may be another one.
function callerPane(home) {
  const id = process.env.HC_TERMINAL_ID;
  if (!id) return null;
  const res = app(["ls"], home);
  if (!res.ok) stop(`cannot list the window to find the calling terminal ${id} (HC_TERMINAL_ID): ${res.data?.error ?? (res.stderr || "herdr-app ls failed")}; no pane was split`);
  for (const space of res.data?.spaces ?? []) {
    for (const tab of space.tabs ?? []) {
      for (const term of tab.terminals ?? []) {
        if (term.terminal === id && term.pane) return term.pane;
      }
    }
  }
  stop(`the calling terminal ${id} (HC_TERMINAL_ID) is not in this Herdr window; no pane was split (unset HC_TERMINAL_ID to split the focused pane)`);
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The view's result for `token`, before the deadline. The view took the
// command when its token is in the state (`token`). The result is
// confirmed at once, or (load) once the page has an error, or was seen
// loading and is idle again, or stayed idle for SETTLE_MS since the token
// came. `handled` lists the last tokens the view took: when it holds this
// token but `token` is another one, a later command came first and this
// one has no result of its own (`superseded`). Else, at the deadline,
// `last` is the state of the token seen last, if any.
async function waitFor(file, token, load) {
  let first = null;
  let last = null;
  for (;;) {
    const state = readState(file);
    if (state?.token === token) {
      last = state;
      first ??= Date.now();
      if (!load || state.error || (!state.loading && (state.sawLoading || Date.now() - first >= SETTLE_MS))) {
        return { state };
      }
    } else if (state && (last || (Array.isArray(state.handled) && state.handled.includes(token)))) {
      return { superseded: true };
    }
    if (left() <= 0) return { last };
    await sleep(Math.max(1, Math.min(50, left())));
  }
}

function print(state, extra = {}) {
  const shown = {
    url: state.url ?? null,
    title: state.title ?? null,
    loading: Boolean(state.loading),
    loadState: state.loadState ?? null,
    error: state.error ?? null,
    refused: state.refused ?? null,
    canGoBack: Boolean(state.canGoBack),
    canGoForward: Boolean(state.canGoForward),
    folder: state.folder ?? null,
    size: state.size ?? null,
    width: state.width ?? null,
    updatedAt: state.updatedAt ?? null,
    ...extra,
  };
  process.stdout.write(JSON.stringify(shown, null, 2) + "\n");
  return shown;
}

// Waits for the view's result and prints it; exits 1 on an error. Without
// a confirmed result it prints no state and exits 1.
async function answer(file, token, load, extra) {
  const got = await waitFor(file, token, load);
  if (got.superseded) stop("another command reached the browser block before this one had its result; run 'side-browser state' to read the page now");
  if (got.last?.loading) stop(late("the page did not finish loading"));
  if (got.last) stop(late("the browser block took the command, but the end of its load was not seen"));
  if (!got.state) stop(late(`no answer of the browser block (${file})`));
  const shown = print(got.state, extra);
  if (load && shown.error) process.exit(1);
}

// The options of a command: `--size` and `--timeout` where `allowed` has
// them, and at most `words` other words.
function options(args, allowed, words) {
  const out = { words: [], size: null, timeout: 15000 };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--size" && allowed.includes("size")) {
      out.size = args[++i];
      if (!isSize(out.size)) stop(`--size is fit, phone, tablet or desktop`, 2);
    } else if (arg === "--timeout" && allowed.includes("timeout")) {
      out.timeout = Number(args[++i]);
      if (!Number.isInteger(out.timeout) || out.timeout <= 0) stop("--timeout is a number of milliseconds above 0", 2);
    } else if (arg.startsWith("--") || out.words.length >= words) {
      stop(`unexpected argument ${arg}\n${USAGE}`, 2);
    } else {
      out.words.push(arg);
    }
  }
  return out;
}

const token = () => `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "-h" || command === "--help") {
    process.stdout.write(USAGE);
    return;
  }
  const home = appHome();
  const file = path.join(home, STATE_FILE);
  const id = token();
  // The deadline starts with the command, before its first call of herdr-app.
  const begin = (timeout) => {
    budget = timeout;
    deadline = Date.now() + timeout;
  };
  if (command === "open") {
    const opts = options(rest, ["size", "timeout"], 1);
    begin(opts.timeout);
    if (opts.words.length !== 1) stop(`open needs an address or a local file\n${USAGE}`, 2);
    const target = resolveTarget(opts.words[0], { home: os.homedir(), appHome: home, cwd: process.cwd() });
    if (target.refused) stop(`refused (${target.refused}): ${target.reason}`);
    const open = { url: target.url, token: id, ...(opts.size ? { size: opts.size } : {}) };
    let placement = "shown";
    if (!send(`open:${JSON.stringify(open)}`, home)) {
      // No shown browser block: a new one beside the calling terminal,
      // which keeps the keyboard.
      const pane = callerPane(home);
      const split = app(["do", "pane.split", JSON.stringify({ direction: "right", mod: "browser", props: open, ...(pane ? { pane } : {}) })], home);
      if (!split.ok) stop(split.data?.error ?? (split.stderr || "pane.split failed"));
      if (pane) app(["do", "pane.focus", JSON.stringify({ pane })], home);
      placement = "split";
    }
    await answer(file, id, true, { placement });
  } else if (command === "reload") {
    const opts = options(rest, ["timeout"], 0);
    begin(opts.timeout);
    if (!send(`reload:${id}`, home)) stop(NO_BLOCK);
    await answer(file, id, true);
  } else if (command === "size") {
    const opts = options(rest, ["timeout"], 1);
    begin(opts.timeout);
    if (!isSize(opts.words[0])) stop(`size needs fit, phone, tablet or desktop\n${USAGE}`, 2);
    if (!send(`size:${opts.words[0]}:${id}`, home)) stop(NO_BLOCK);
    await answer(file, id, true);
  } else if (command === "state") {
    options(rest, [], 0);
    begin(5000);
    if (!send(`state:${id}`, home)) stop(NO_BLOCK);
    await answer(file, id, false);
  } else {
    stop(`${command ? `unknown command ${command}` : "no command"}\n${USAGE}`, 2);
  }
}

main().catch((err) => stop(err?.message ?? String(err)));
