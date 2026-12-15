// Editor previews. The controller owns the per-space mode; only the view reads the file.
import { featureOn } from "./features.js";
import { isOpenableUrl } from "../markdown.js";

export const PREVIEW_KEY = "editor.preview";

export function previewKind(path) {
  if (/\.(md|markdown)$/i.test(path)) return "markdown";
  if (/\.html?$/i.test(path)) return "html";
  return null;
}

export function toggled(modes, key) {
  const next = { ...modes };
  if (next[key] === true) delete next[key];
  else next[key] = true;
  return next;
}

// A null result hides the button and leaves the stack on source, without forgetting the mode.
export function previewFor(nodes, key, options) {
  if (!nodes?.preview || !key || !options || !featureOn(options.features, "preview") || !options.features.column) return null;
  const buffer = options.state?.buffers.find((buf) => buf.current);
  const kind = previewKind(buffer?.path);
  if (!kind || !buffer.path.startsWith("/")) return null;
  return { id: buffer.id, path: buffer.path, modified: buffer.modified, kind, active: options.modes?.[key] === true };
}

// Use a fence longer than any backtick run in the YAML, including a multiline string.
export function frontMatter(text) {
  const start = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
  if (!start) return text;
  const rest = text.slice(start[0].length);
  const end = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!end) return text;
  const yaml = rest.slice(0, end.index);
  let length = 3;
  for (const ticks of yaml.matchAll(/`+/g)) length = Math.max(length, ticks[0].length + 1);
  const fence = "`".repeat(length);
  return `${fence}yaml\n${yaml}${fence}\n\n${rest.slice(end.index + end[0].length)}`;
}

export const folderOf = (path) => path.slice(0, path.lastIndexOf("/")) || "/";

// Only local file: URLs and paths name files. Reject other schemes, network paths and anchors.
// Let the filesystem traverse '..' so that paths through symlinks keep their meaning.
export async function linkTarget(href, source, isFile) {
  const url = typeof href === "string" ? href.trim() : "";
  if (!url || /[\x00-\x1f\x7f]/.test(url)) return null;
  if (isOpenableUrl(url)) return { url };
  let path = url.split(/[?#]/, 1)[0];
  if (/^file:/i.test(path)) {
    path = path.replace(/^file:(?:\/\/(?:localhost)?)?/i, "");
    if (!path.startsWith("/")) return null;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return null;
  try {
    path = decodeURIComponent(path);
    if (!path || path.startsWith("//") || /[\x00-\x1f\x7f]/.test(path)) return null;
    if (!path.startsWith("/")) path = source.slice(0, source.lastIndexOf("/") + 1) + path;
    return path.startsWith("/") && await isFile(path) ? { op: "open", path } : null;
  } catch {
    return null;
  }
}
