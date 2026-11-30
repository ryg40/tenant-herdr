import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// host.js imports "herdr", which only the app has: this stub records the calls of host.js.
const host = { calls: [], reply: null };
globalThis.__plusMenuHost = host;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr") return { url: "stub:plus-menu-herdr", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url !== "stub:plus-menu-herdr") return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: `
      const h = globalThis.__plusMenuHost;
      export const runResult = async (...args) => { h.calls.push(["runResult", ...args]); return h.reply; };
    ` };
  },
});
const { appCommand } = await import("../host.js");

test("Desktop Chat commands run in the window, and a failed reply stops the launch", async () => {
  host.calls = [];
  const args = { name: "Pi", space: "sp1", argv: ["pi"] };
  host.reply = { space: "sp1", tab: "tb2", terminal: "t2" };
  assert.deepEqual(await appCommand("tab.new", args), host.reply);
  for (const reply of [{ error: "no space \"sp1\"" }, null, "ok"]) {
    host.reply = reply;
    await assert.rejects(appCommand("tab.new", args), reply?.error ? /no space/ : /No confirmed tab.new reply/);
  }
  assert.deepEqual(host.calls.map((c) => c[0]), ["runResult", "runResult", "runResult", "runResult"]);
  assert.deepEqual(host.calls[0], ["runResult", "tab.new", args]);
});
