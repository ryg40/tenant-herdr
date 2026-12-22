// Pure Markdown rendering helpers shared by chat-pane and timeline-panel: theme hex normalization,
// external link filtering, and converting Markdown images to links for TextView.markdown.
// No import from "gpui-kit", "gpui-base", or "herdr".

const OPENABLE_URL_RE = /^(?:https?:\/\/|mailto:)/i;
const FENCE_RE = /^([ \t>*+\-.)0-9]*)(`{3,}|~{3,})(.*)$/;
const CODE_RE = /\\[\s\S]|(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|`+/g;
const IMAGE_RE = /(\\*)!\[([^[\]\n]*)\](?:(\(\s*[^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\))|\[([^[\]\n]*)\])?/g;
const refKey = (label) => label.trim().replace(/\s+/g, " ").toLowerCase();

// A theme color as "#rrggbb" or "#rrggbbaa", else undefined. The app also takes a theme color with
// no "#"; the style of TextView.markdown throws on one, and an undefined field keeps the theme value.
export function hexColor(color) {
  if (typeof color !== "string") return undefined;
  const trimmed = color.trim();
  const text = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  if (/^#[0-9a-f]{3}$/i.test(text)) {
    const r = text[1];
    const g = text[2];
    const b = text[3];
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(text) ? text : undefined;
}

export function isOpenableUrl(url) {
  return typeof url === "string" && OPENABLE_URL_RE.test(url.trim());
}

export function openExternalUrl(url, cx) {
  if (!isOpenableUrl(url)) return;
  try { cx.open_url(url.trim()); } catch { /* ignore */ }
}

// Markdown that shows `text` as it was typed: no list, heading, link or code. Each line keeps its
// own line, and a leading space becomes a no-break space because Markdown drops it.
export function literalMarkdown(text) {
  return String(text ?? "").replace(/^\s*\n|\s+$/g, "").split("\n")
    .map((line) => line
      .replace(/^[ \t]+/, (lead) => lead.replaceAll("\t", "    ").replaceAll(" ", "\u00a0"))
      .replace(/[!-/:-@[-`{-~]/g, "\\$&"))
    .join("\\\n");
}

// A view without image access gets links with the same labels and targets. A caller that
// can draw some images passes keepImage(target) to leave those images alone. Fenced
// code, code spans and indented code stay as written. Where a line can hide a fence or a code span
// (a fence after a quote or list marker or indented 4+, a closing fence at another indent, a fence
// line left of its fence, a backtick run with no partner on its line, a "<"), the text stays whole.
export function imagesAsLinks(text, keepImage) {
  if (typeof text !== "string" || !text.includes("![")) return String(text ?? "");
  const lines = text.split("\n");
  const plain = new Map(); // index of a line outside code -> its code spans
  const refs = new Map();
  // Expanding a repeated reference must not multiply a large document without a bound.
  let expansion = 1024 * 1024;
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const f = FENCE_RE.exec(line);
    const indent = /^ */.exec(line)[0].length;
    if ((f && !/^ {0,3}$/.test(f[1])) || (fence && line.trim() && indent < fence.indent)) return text;
    if (fence) {
      if (f && f[2][0] === fence.mark[0] && f[2].length >= fence.mark.length && !f[3].trim()) {
        if (indent !== fence.indent) return text;
        fence = null;
      }
    } else if (f) {
      if (f[2][0] === "`" && f[3].includes("`")) return text;
      fence = { mark: f[2], indent };
    } else {
      const spans = [];
      for (const m of line.matchAll(CODE_RE)) {
        if (m[1]) spans.push([m.index, m.index + m[0].length]);
        else if (m[0][0] === "`") return text;
      }
      if (line.includes("<")) return text;
      const def = /^ {0,3}\[([^[\]]+)\]:\s*(\S*)/.exec(line);
      if (def && !refs.has(refKey(def[1]))) refs.set(refKey(def[1]), def[2]);
      if (!/ {4}|\t/.test(/^[ \t>*+\-.)0-9]*/.exec(line)[0])) plain.set(i, spans);
    }
  }
  for (const [i, spans] of plain) {
    lines[i] = lines[i].replace(IMAGE_RE, (match, slashes, label, inline, ref, at, line) => {
      if (slashes.length % 2 || (!slashes && line[at - 1] === "!")) return match;
      if (spans.some(([start, end]) => start < at + match.length && at < end)) return match;
      if (inline === undefined && !refs.has(refKey(ref || label))) return match;
      if (keepImage) {
        const target = inline === undefined ? refs.get(refKey(ref || label)) : inline.slice(1, -1).trimStart();
        if (keepImage(target)) {
          if (inline !== undefined) return match;
          // This kit parses inline images, not image references. Keep a link if the budget runs out.
          if (target.length <= expansion) {
            expansion -= target.length;
            return `${slashes}![${label}](${target})`;
          }
        }
      }
      return `${slashes}${match.slice(slashes.length + 1)}`;
    });
  }
  return lines.join("\n");
}
