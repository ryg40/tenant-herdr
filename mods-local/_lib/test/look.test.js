// The look comes from the name of the theme that the app draws with (`settings().theme`), not from its colors.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// look.js imports "herdr", which only the app has: this stub gives the settings and counts the theme list reads.
const host = { theme: "", themesCalls: 0 };
globalThis.__libLookHost = host;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr") return { url: "stub:lib-look-herdr", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url !== "stub:lib-look-herdr") return nextLoad(url, context);
    return { format: "module", shortCircuit: true, source: `
      const h = globalThis.__libLookHost;
      const colors = { background: "#111111", canvas: "#111111", chrome: "#111111", surface: "#161616",
        border: "#262626", foreground: "#e6e6e6", muted: "#8a8a8a", accent: "#e6e6e6" };
      export const settings = () => ({ theme: h.theme });
      export const theme = () => ({ ...colors });
      export const themes = () => { h.themesCalls += 1; return [{ name: "alias", colors }, { name: "alias-hairline", colors }]; };
    ` };
  },
});
const { look } = await import("../look.js");

test("two themes with the same colors keep their own look, and no theme list is read", () => {
  host.theme = "alias-hairline";
  assert.equal(look(), "hairline");
  host.theme = "alias";
  assert.equal(look(), "pill");
  assert.equal(host.themesCalls, 0);
});
