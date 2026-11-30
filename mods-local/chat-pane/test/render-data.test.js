// node --test mods-local/chat-pane/test/render-data.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Stand-ins for app UI modules so render.js loads under Node to test its TextView link handler.
const mdCalls = [];
globalThis.__chatPaneRenderStub = { mdCalls };
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "gpui-kit") return { url: "stub:chat-pane-render-gpui-kit", shortCircuit: true };
    if (specifier === "gpui-base") return { url: "stub:chat-pane-render-gpui-base", shortCircuit: true };
    if (specifier === "herdr" && context.parentURL && (context.parentURL.includes("/_lib/look.js") || context.parentURL.includes("/chat-pane/render.js"))) {
      return { url: "stub:chat-pane-render-herdr", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const sources = {
      "stub:chat-pane-render-gpui-kit": `
        function chain() {
          const proxy = new Proxy(() => proxy, {
            get(_t, prop) {
              if (prop === "when") return (_c, fn) => { if (_c && typeof fn === "function") fn(proxy); return proxy; };
              return () => proxy;
            },
          });
          return proxy;
        }
        export const div = () => chain();
        export const svg = () => chain();
      `,
      "stub:chat-pane-render-gpui-base": `
        function chain(record = null) {
          const proxy = new Proxy(() => proxy, {
            get(_t, prop) {
              if (prop === "on_link_click" && record) {
                return (fn) => { record.onLinkClick = fn; return proxy; };
              }
              if (prop === "when") return (_c, fn) => { if (_c && typeof fn === "function") fn(proxy); return proxy; };
              return () => proxy;
            },
          });
          return proxy;
        }
        export const h_flex = () => chain();
        export const v_flex = () => chain();
        export const TextView = {
          markdown(id, text, style) {
            const record = { id, text, style, onLinkClick: null };
            globalThis.__chatPaneRenderStub.mdCalls.push(record);
            return chain(record);
          },
        };
      `,
      "stub:chat-pane-render-herdr": `
        export const settings = () => ({ theme: "tokyo-pill" });
      `,
    };
    if (sources[url]) return { format: "module", shortCircuit: true, source: sources[url] };
    return nextLoad(url, context);
  },
});

test("render.js link handler opens only http, https, and mailto URLs", async () => {
  mdCalls.length = 0;
  const { chatLook, renderMarkdown } = await import("../render.js");
  renderMarkdown({}, "JetBrains Mono", chatLook(), "Visit [docs](https://herdr.dev/docs)", "chat-md-1");
  // The link handler of the native view that draws this text.
  const handler = mdCalls.find((call) => call.id === "chat-md-1").onLinkClick;

  const opened = [];
  const cx = { open_url(url) { opened.push(url); } };

  for (const blocked of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,hi",
    "ftp://example.com/a",
    "ssh://example.com",
    "relative/path.md",
    "",
    "   ",
    null,
    undefined,
  ]) {
    handler(blocked, cx);
  }
  assert.deepEqual(opened, []);

  for (const allowed of [
    "https://herdr.dev/docs",
    "http://example.com/page",
    "mailto:owner@example.com",
  ]) {
    handler(allowed, cx);
  }
  assert.deepEqual(opened, [
    "https://herdr.dev/docs",
    "http://example.com/page",
    "mailto:owner@example.com",
  ]);
});
