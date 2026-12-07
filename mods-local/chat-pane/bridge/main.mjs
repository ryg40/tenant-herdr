#!/usr/bin/env node
// The chat bridge: the chat logic of this fork outside the app, with no window and no network port.
//   node <Herdr home>/mods/chat-pane/bridge/main.mjs list
//   node <Herdr home>/mods/chat-pane/bridge/main.mjs stream <terminal address>
//   node <Herdr home>/mods/chat-pane/bridge/main.mjs screen <terminal address>
// Standard output holds only JSON. Each other text goes to standard error.
import { Console } from "node:console";
import { supplyHost } from "./host.mjs";
import { BridgeError, DocumentOutput, StreamOutput } from "./output.mjs";

const LIST_USAGE = "usage: main.mjs list";
const SCREEN_USAGE = "usage: main.mjs screen <terminal address>";
const USAGE = `${LIST_USAGE} | main.mjs stream <terminal address> | main.mjs screen <terminal address>`;

// The signals that stop the modes `list` and `screen` (the mode `stream` has its own).
const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"];

// A signal that aborts on SIGTERM, SIGINT or SIGHUP: the mode then ends the programs that it runs
// and waits until they have ended. The handlers stay until `run` has settled: a second signal during
// that wait does not end the bridge before its children have ended. Then they go, before the bridge
// writes its result: a later signal ends the bridge also when standard output does not drain.
async function untilStopped(run) {
  const stop = new AbortController();
  const reason = new BridgeError("stopped", "The chat bridge got a signal to stop.");
  const onStop = () => stop.abort(reason);
  for (const name of STOP_SIGNALS) process.on(name, onStop);
  try {
    const value = await run(stop.signal);
    // A stop that came while the children ended: no document.
    stop.signal.throwIfAborted();
    return value;
  } finally {
    for (const name of STOP_SIGNALS) process.off(name, onStop);
  }
}

// Each mode loads after supplyHost(): the files of _lib can import "herdr".
const MODES = {
  list: async (args, output) => {
    if (args.length > 0) throw new BridgeError("usage", LIST_USAGE, 2);
    output.write(await untilStopped(async (signal) => {
      const { listDocument } = await import("./list.mjs");
      return listDocument({ signal });
    }));
  },
  screen: async ([address, ...more], output) => {
    if (!address || more.length > 0) throw new BridgeError("usage", SCREEN_USAGE, 2);
    output.write(await untilStopped(async (signal) => {
      const { screenDocument } = await import("./screen.mjs");
      return screenDocument(address, { signal });
    }));
  },
  stream: async ([address, ...more], output) => {
    if (!address || more.length > 0) throw new BridgeError("usage", USAGE, 2);
    const { runStream } = await import("./stream.mjs");
    await runStream(address, output);
  },
};

async function main([mode, ...args]) {
  globalThis.console = new Console(process.stderr);
  const output = mode === "stream" ? new StreamOutput(args[0]) : new DocumentOutput();
  try {
    if (!Object.hasOwn(MODES, mode ?? "")) throw new BridgeError("usage", USAGE, 2);
    supplyHost();
    await MODES[mode](args, output);
  } catch (error) {
    if (!(error instanceof BridgeError)) console.error(error);
    await output.fail(error);
  }
}

await main(process.argv.slice(2));
