// A render of role-set-panel.js with stub gpui modules, shared by the render tests. Each element records its id,
// its children, its tooltip and its click handler; every other builder call returns the element.
import { registerHooks } from "node:module";

function makeElement(kind) {
  const node = { kind, elementId: null, kids: [], tip: null, handlers: new Map() };
  const proxy = new Proxy(node, {
    get(target, prop) {
      if (prop === "id") return (value) => { target.elementId = value; return proxy; };
      if (prop === "child") return (child) => { target.kids.push(child); return proxy; };
      if (prop === "children") return (list) => { for (const c of list) target.kids.push(c); return proxy; };
      if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
      if (prop === "tooltip") return (text) => { target.tip = text; return proxy; };
      if (prop === "on_click") return (fn) => { target.handlers.set(prop, fn); return proxy; };
      if (prop in target) return target[prop];
      return () => proxy;
    },
  });
  return proxy;
}

/** Every text child below `node`, in order. */
export function texts(node, out = []) {
  if (typeof node === "string") out.push(node);
  else if (node && typeof node === "object") for (const kid of node.kids ?? []) texts(kid, out);
  return out;
}

/** Every tooltip below `node` (and its own). */
export function tips(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (typeof node.tip === "string") out.push(node.tip);
  for (const kid of node.kids ?? []) tips(kid, out);
  return out;
}

/** Every element below `node` whose id starts with `prefix`. */
export function findAll(node, prefix, out = []) {
  if (!node || typeof node !== "object") return out;
  if (typeof node.elementId === "string" && node.elementId.startsWith(prefix)) out.push(node);
  for (const kid of node.kids ?? []) findAll(kid, prefix, out);
  return out;
}

/**
 * Imports role-set-panel.js with the stub modules and runs `run(panel, setTheme)`. Use one `tag` for each test file:
 * the shared modules (look.js) keep the stub of the first call of the process.
 */
export async function withPanel(tag, run) {
  const stub = { makeElement, theme: "obsidian-hairline" };
  const sources = {
    [`stub-panel-${tag}:gpui-kit`]: `export const div = () => globalThis[import.meta.url].makeElement("div"); export const svg = () => globalThis[import.meta.url].makeElement("svg");`,
    [`stub-panel-${tag}:gpui-base`]: `export const v_flex = () => globalThis[import.meta.url].makeElement("v_flex"); export const h_flex = () => globalThis[import.meta.url].makeElement("h_flex");`,
    [`stub-panel-${tag}:herdr`]: `export const settings = () => ({ theme: globalThis[import.meta.url].theme, zoom: 1 });`,
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (["gpui-kit", "gpui-base", "herdr"].includes(specifier)) return { url: `stub-panel-${tag}:${specifier}`, shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (sources[url]) return { format: "module", shortCircuit: true, source: sources[url] };
      return nextLoad(url, context);
    },
  });
  try {
    // Cached modules look up the current stub by their own URL on every call.
    for (const url of Object.keys(sources)) globalThis[url] = stub;
    const panel = await import(`../role-set-panel.js?${tag}`);
    await run(panel, (theme) => { stub.theme = theme; });
  } finally {
    hooks.deregister();
    for (const url of Object.keys(sources)) delete globalThis[url];
  }
}
