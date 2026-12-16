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

function matter(text) {
  const start = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
  if (!start) return null;
  const rest = text.slice(start[0].length);
  const end = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!end) return null;
  return { yaml: rest.slice(0, end.index), body: rest.slice(end.index + end[0].length) };
}

// Use a fence longer than any backtick run in the YAML, including a multiline string.
export function frontMatter(text) {
  const parts = matter(text);
  if (!parts) return text;
  const { yaml, body } = parts;
  let length = 3;
  for (const ticks of yaml.matchAll(/`+/g)) length = Math.max(length, ticks[0].length + 1);
  const fence = "`".repeat(length);
  return `${fence}yaml\n${yaml}${fence}\n\n${body}`;
}

// The fence adds one blank line before the body. Images change only within lines.
export function previewLine(text, line) {
  const parts = matter(text);
  return parts && line > parts.yaml.split("\n").length + 1 ? line + 1 : line;
}

// Keep code and escaped characters literal. Strip markup from labels and emphasis.
// Remove HTML tags and common entities, but keep text like Map<K, V>.
// A reference link needs a definition in refs, so dp[i][j] stays text.
const INLINE = /\\([!-/:-@[-`{-~])|(`+)(.+?)\2|!?\[([^\]]*)\](?:\([^)]*\)|\[([^\]]*)\])|(?<![\p{L}\p{N}_])(_{1,3})(?=_*[^\s_])((?:\\.|`[^`]*`|`(?![^`]*`)|[^\\`])+?)(?<=\S)\6(?![\p{L}\p{N}_])|<(?:!--.*?--|\/?[A-Za-z][A-Za-z\d-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?)>|&(?:#\w+|[a-z]{2,}\d*);/gu;
const visible = (text, refs) => text.replace(INLINE, (_all, char, _ticks, code, label, ref, _mark, inner) =>
  char ?? code ?? visible(label ?? inner ?? "", refs) + (ref && !refs.has(ref.toLowerCase()) ? visible(ref, refs) : ""));

// Return a source line, also suitable for Neovim's open operation.
// Give up after one second: a file made to be slow must not block the app.
export function headingLine(text, fragment) {
  const end = Date.now() + 1000;
  let name;
  try { name = decodeURIComponent(fragment.slice(1)); } catch { return null; }
  if (!name || name === "top") return 1;
  const parts = matter(text);
  const lines = (parts?.body ?? text.replace(/^\uFEFF/, "")).split(/\r?\n/);
  const offset = parts ? parts.yaml.split("\n").length + 1 : 0;
  const refs = new Set(lines.map((line) => /^ {0,3}\[([^\]]+)\]:/.exec(line)?.[1].toLowerCase()));
  const used = new Map();
  let fence;
  for (let i = 0; i < lines.length && Date.now() < end; i++) {
    const line = lines[i];
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = null;
      continue;
    }
    if (mark && (mark[1][0] === "~" || !mark[2].includes("`"))) {
      fence = mark[1];
      continue;
    }
    const atx = /^ {0,3}#{1,6}(?=[ \t]|$)(.*)$/.exec(line);
    let title;
    if (atx) title = atx[1].replace(/(?<![ \t])[ \t]+#+[ \t]*$/, "");
    else if (/^ {0,3}\S/.test(line) && /^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[i + 1])) title = line;
    else continue;
    const base = visible(title.trim().slice(0, 1000), refs)
      .toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "").replace(/ /g, "-");
    let slug = base, next = used.get(base) ?? 0;
    while (used.has(slug)) slug = base + "-" + ++next;
    if (slug === name) return i + 1 + offset;
    used.set(base, next);
    if (slug !== base) used.set(slug, 0);
  }
  return null;
}

export const folderOf = (path) => path.slice(0, path.lastIndexOf("/")) || "/";

// A local target stays an image. The native loader checks the actual file and the root.
export function localImage(target) {
  if (/^file:/i.test(target)) return /^file:(?:\/\/(?:localhost)?)?\/(?!\/)/i.test(target);
  return !!target && !/^(?:\/\/|[a-z][a-z0-9+.-]*:)/i.test(target);
}

export function imageRoot(path, spaceFolder) {
  if (!spaceFolder?.startsWith("/")) return folderOf(path);
  const space = spaceFolder.replace(/\/+$/, "");
  return path.startsWith(space + "/") ? space || "/" : folderOf(path);
}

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
