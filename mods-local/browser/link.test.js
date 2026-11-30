// node --test mods-local/browser/
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// link.js imports "herdr", which only the app has: this stub records the commands of link.js.
// Which browser copies are shown and loaded is the window's decision (a Rust test checks it).
const host = { reply: null, sent: [] };
globalThis.__browserLinkHost = host;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr") return { url: "stub:browser-herdr", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url !== "stub:browser-herdr") return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: `
      const h = globalThis.__browserLinkHost;
      export const run = (name) => { h.sent.push(name); return null; };
      export const runResult = async (name) => { h.sent.push(name); return typeof h.reply === "function" ? h.reply() : h.reply; };
    ` };
  },
});
const { handleLink } = await import("./link.js");

const ADDRESS = "https://example.com/a";
const click = { link: { kind: "url", raw: ADDRESS, url: ADDRESS } };
const COMMAND = `browser.link:${ADDRESS}`;

async function clickWith(reply) {
  Object.assign(host, { reply, sent: [] });
  return { result: await handleLink(click), sent: host.sent };
}

test("a link is handled only when the window says a browser view got it", async () => {
  // No live view (a build without servo, or none shown): the command fails, the call is refused,
  // or the reply is not { ok: true }.
  const refused = [{ error: "unknown command \"browser.link:...\"" }, null, {}, { ok: false }, { ok: "true" },
    () => Promise.reject(new Error("no window takes commands"))];
  for (const reply of refused) {
    assert.deepEqual(await clickWith(reply), { result: "pass", sent: [COMMAND] }, JSON.stringify(reply));
  }
  assert.deepEqual(await clickWith({ ok: true }), { result: "handled", sent: [COMMAND] });
});
