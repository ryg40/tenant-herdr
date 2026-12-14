// provider-color.js: theme color of an AI provider, shared by the role tiles (spaces-status)
// and the Quota rail (quota-meters). Uses the terminal colors of the theme (`ansi1` Claude red,
// `ansi2` Codex green, `ansi6` Google (Pi) cyan, `ansi4` Antigravity / agy blue, `ansi5` Copilot violet,
// `muted` for Any)
// with a fallback when the theme lacks that token. Pure (no import of "herdr" or "gpui-kit").

const FALLBACK = {
  claude: "#e29d99",
  codex: "#9ad1ab",
  agy: "#9ec0f2",
  google: "#8fd6d0",
  copilot: "#c5a8eb",
  any: "#93938d",
};

const TOKEN = {
  claude: "ansi1",
  codex: "ansi2",
  agy: "ansi4",
  google: "ansi6",
  copilot: "ansi5",
  any: "muted",
};

function normalizeProvider(provider) {
  if (provider === "antigravity") return "agy";
  return typeof provider === "string" && Object.hasOwn(TOKEN, provider) ? provider : "any";
}

export function providerColor(t, provider, fallbacks = null) {
  const key = normalizeProvider(provider);
  const color = t?.[TOKEN[key]];
  if (color) return color;
  return fallbacks?.[key]?.val ?? FALLBACK[key] ?? fallbacks?.any?.val ?? FALLBACK.any;
}
