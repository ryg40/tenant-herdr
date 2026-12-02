#!/usr/bin/env node
// The chat bridge: the chat logic of this fork outside the app, with no window and no network port.
//   node <Herdr home>/mods/chat-pane/bridge/main.mjs list
//   node <Herdr home>/mods/chat-pane/bridge/main.mjs stream <terminal address>
// Standard output holds only JSON. Each other text goes to standard error.
import { Console } from "node:console";
import { supplyHost } from "./host.mjs";
import { BridgeError, DocumentOutput, StreamOutput } from "./output.mjs";

const LIST_USAGE = "usage: main.mjs list";
const USAGE = `${LIST_USAGE} | main.mjs stream <terminal address>`;

// Each mode loads after supplyHost(): the files of _lib can import "herdr".
const MODES = {
  list: async (args, output) => {
    if (args.length > 0) throw new BridgeError("usage", LIST_USAGE, 2);
    const { listDocument } = await import("./list.mjs");
    output.write(await listDocument());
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
