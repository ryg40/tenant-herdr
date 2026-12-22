// The stack hides the terminal, not the Neovim process. Only a modified buffer needs an RPC.
import { div } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle, TextView } from "gpui-base";
import { exec, fonts, home, keys, notify, readTextFile, settings, spaces, theme, watchFolder, window } from "herdr";
import { isHairline, HAIRLINE_SHAPES as S } from "../../_lib/look.js";
import { hexColor, imagesAsLinks, openExternalUrl } from "../../_lib/markdown.js";
import { folderOf, frontMatter, headingLine, imageRoot, linkTarget, localImage, previewKind, previewLine } from "../../_lib/editor/preview.js";
import { changed } from "../store.js";
import { reportEditorCall } from "./status.js";

// The highlighter runs during layout. QuickJS has no TextEncoder; one percent escape is one UTF-8 byte.
const COLOR_BYTES = 32 * 1024;
const canColor = (text) => text.length <= COLOR_BYTES && encodeURIComponent(text).replace(/%../g, ".").length <= COLOR_BYTES;

// A display choice only. The native loader still checks the opened directory and each target.
// GNU realpath: this runs only where LOCAL_IMAGES is true.
async function inHome(root) {
  try {
    const result = await exec("realpath", ["-e", "-z", "--", home(), root], { timeout: 5_000 });
    const [base, folder, end] = result.stdout.split("\0");
    return result.code === 0 && end === "" && (folder === base || folder.startsWith(base === "/" ? base : base + "/"));
  } catch { return false; }
}

// The native loader of local images exists only in the Linux build of the shell: it finds the
// opened folder through /proc/self/fd (vendor/gpui-kit/crates/shell/src/materialize/text_view.rs).
// Elsewhere, local Markdown images stay links.
const LOCAL_IMAGES = () => window()?.platform === "linux";

async function content(file, text) {
  if (text.includes("\0")) return { error: "Cannot preview a binary file." };
  const source = text;
  if (file.kind === "markdown") {
    const local = text.includes("![") && LOCAL_IMAGES() && await (file.inHome ??= inHome(file.root));
    text = imagesAsLinks(frontMatter(text), local ? localImage : undefined);
  }
  return { source, text };
}

async function load(file) {
  try {
    const text = await readTextFile(file.path);
    if (text == null) return { error: "No saved file to preview." };
    return content(file, text);
  } catch (error) {
    return { error: String(error).includes("1 MiB") ? "The file exceeds 1 MiB." : "Cannot read the saved file as text." };
  }
}

function current(copy, file) {
  const { key, preview, state } = copy.editor;
  return !copy.own.closed && preview?.active && key === file.key && preview.path === file.path && copy.own.file === file
    && state.pid === file.pid && preview.id === file.id && preview.modified === file.modified;
}

function show(file, result, cx) {
  const old = file.result;
  if (old?.text === result.text && old?.source === result.source && old?.error === result.error
    && old?.fallback === result.fallback && old?.tick === result.tick && old?.state === result.state) return;
  file.result = result;
  cx.notify();
}

// Cursor and mode changes do not restart the wait. A save changes the file object
// and retires all its requests, including any retry after a busy reply.
async function buffer(copy, file, cx, request) {
  const wanted = () => current(copy, file) && file.request === request && copy.editor.state.tick === file.state.tick;
  if (request > 1) await cx.sleep(200);
  while (wanted()) {
    const reply = await copy.call({ op: "text", id: file.id });
    if (!wanted()) return;
    if (reply.error === "buffer exceeds 1 MiB") {
      file.disk = false;
      return show(file, { error: "The buffer exceeds 1 MiB." }, cx);
    }
    if (reply.ok && reply.path === file.path && Number.isInteger(reply.tick) && typeof reply.text === "string") {
      const result = await content(file, reply.text);
      if (!wanted() || reply.tick < file.state.tick || reply.tick < file.shown) return;
      file.shown = reply.tick;
      file.disk = false;
      return show(file, { ...result, tick: reply.tick }, cx);
    }
    if (!file.disk) {
      file.disk = true;
      cx.spawn(() => reload(copy, file, cx));
    }
    // Pressing the requested key need not change the buffer or the state file.
    if (reply.error !== "busy") return;
    await cx.sleep(500);
  }
}

// The host shares concurrent reads of a path. A new number or file object
// requests one fresh read after the old one ends, even across space changes.
async function reload(copy, file, cx) {
  const { reading } = copy.own;
  const { path } = file;
  file.read++;
  if (reading.has(path)) return;
  while (file?.path === path && file.disk && current(copy, file)) {
    const { read, state } = file;
    reading.add(path);
    const result = await load(file);
    reading.delete(path);
    if (!current(copy, file) || !file.disk || file.read !== read) {
      file = copy.own.file;
      continue;
    }
    return show(file, { ...result, state, fallback: file.modified }, cx);
  }
}

async function follow(copy, file, cx) {
  const folder = folderOf(file.path);
  while (current(copy, file)) {
    try {
      file.watch = watchFolder(folder);
      // A report may name a symlink target or only the folder itself.
      await file.watch;
    } catch {
      // A very large directory tree can exceed the host's watch limit.
      await cx.sleep(5_000);
    }
    if (current(copy, file) && file.disk) cx.spawn(() => reload(copy, file, cx));
  }
}

export function init(copy, cx) {
  if (copy.checking) {
    copy.own.file = { ...copy.editor.preview, key: copy.editor.key, pid: copy.editor.state.pid, result: { text: "# Preview\n\nSaved Markdown." } };
    return;
  }
  copy.own.reading = new Set();
  // changed() can resume under the controller's scope. Keep this view's own task
  // context for notify(), not the context of a nested spawn in that scope.
  cx.spawn(async (cx) => {
    while (!copy.own.closed) {
      const { key, preview, state } = copy.editor;
      // Source or a missing preview leaves the last reading position intact.
      const position = copy.own.position;
      if (position && (position.key !== key || (preview?.active && position.path !== preview.path))) {
        position.handle.release();
        copy.own.position = null;
      }
      let file = copy.own.file;
      if (file && !current(copy, file)) {
        file.watch?.cancel();
        file = copy.own.file = null;
      }
      if (preview?.active) {
        copy.own.position ??= { key, path: preview.path, handle: ScrollHandle.new() };
        if (!file) {
          const folder = spaces().find((space) => space.id === copy.editor.space)?.folder;
          const root = imageRoot(preview.path, folder);
          file = copy.own.file = { ...preview, key, root, pid: state.pid, read: 0, disk: !preview.modified, request: 0, shown: 0 };
          cx.spawn(() => follow(copy, file, cx));
        }
        if (file.state !== state) {
          const previous = file.state;
          file.state = state;
          if (!file.modified) cx.spawn(() => reload(copy, file, cx));
          else if (!previous || previous.tick !== state.tick) {
            const request = ++file.request;
            cx.spawn(() => buffer(copy, file, cx, request));
          }
        }
      }
      await changed();
    }
  });
}

export function close(copy) {
  copy.own.closed = true;
  copy.own.position?.handle.release();
  copy.own.file?.watch?.cancel();
}

// The handler of the system: `open` on macOS, `xdg-open` on Linux. macOS `open` documents no "--",
// and xdg-open honors it only with an opt-in variable. So only an absolute path or a mailto URL
// goes in: no value starts with "-".
async function openSystem(target) {
  const opener = window()?.platform === "macos" ? "open" : "xdg-open";
  try {
    if (/^(?:\/|mailto:)/i.test(target) && (await exec(opener, [target])).code === 0) return;
  } catch { /* report the failure below */ }
  notify({ title: "Editor", body: `Could not open the link or file with ${opener}.`, level: "warning" });
}

async function followLink(copy, file, href, cx) {
  if (!current(copy, file)) return;
  const click = file.click = {};
  const latest = () => current(copy, file) && file.click === click;
  const { handle } = copy.own.position;
  const markdown = file.kind === "markdown" && typeof handle.scroll_to_line === "function";
  if (href.startsWith("#")) {
    if (markdown && file.result?.source) {
      const line = headingLine(file.result.source, href);
      if (line) {
        handle.scroll_to_line(previewLine(file.result.source, line), "top");
        cx.notify();
      }
    }
    return;
  }
  const target = await linkTarget(href, file.path, async (path) => (await exec("test", ["-f", path])).code === 0);
  if (!target || !latest()) return;
  // The kit restricts cx.open_url to HTTP(S), even though the shared filter accepts mailto.
  if (target.url) return /^mailto:/i.test(target.url) ? openSystem(target.url) : openExternalUrl(target.url, cx);
  const hash = href.indexOf("#");
  if (markdown && hash >= 0 && previewKind(target.path) === "markdown") {
    try {
      const text = await readTextFile(target.path);
      const line = text != null && headingLine(text, href.slice(hash));
      if (line) target.line = line;
    } catch { /* Still open the file without a position. */ }
    if (!latest()) return;
  }
  const editor = copy.editor;
  const reply = await copy.call(target);
  if (latest()) reportEditorCall(editor, reply);
}

// The keys of the footer that work in Preview, as the person bound them; an unbound one is left out.
const FOOTER = [["preview", "edit in Neovim"], ["terminal", "terminal"], ["toggle", "hide editor"]];

function footer(copy, t) {
  const bound = copy.checking ? [] : keys();
  const hint = (key, text) => h_flex().flex_none().gap(5)
    .child(div().text_color(t.ansi4).child(key)).child(div().text_color(t.muted).child(text));
  const hints = FOOTER.flatMap(([name, text]) => {
    const found = bound.find((entry) => entry.section === "global" && entry.action === `nvim-editor.${name}`);
    return found?.keys ? [hint(found.keys, text)] : [];
  });
  if (settings().copy_on_select !== false) hints.push(hint("select", "copy"));
  return h_flex().id("editor-preview-footer").w_full().min_w(0).flex_none().overflow_hidden().items_center()
    .gap(12).px(S.padX).py(3).border_t(S.border).border_color(t.border).bg(t.chrome)
    .text_size(S.fontSize.label).children(hints);
}

export function render(copy) {
  const t = theme(), hairline = isHairline();
  const size = settings().font_size ?? 14;
  const body = v_flex().size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(size);
  const file = copy.own.file;
  if (!file || !current(copy, file)) return body;
  const { result, kind, path } = file;
  const html = kind === "html";
  const button = (label, click) => h_flex().id(label).h(S.controlHeight).px(8).flex_none().items_center()
    .rounded(hairline ? S.radius.control : 999).border_1().border_color(t.input).bg(t.raised)
    .text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => { if (!copy.checking && current(copy, file)) click(cx); }).child(label);
  const bar = () => h_flex().w_full().flex_none().items_center().gap(S.gap).px(S.padX).py(4)
    .border_b(S.border).border_color(t.border).bg(t.chrome).text_size(S.fontSize.small).text_color(t.muted);
  const source = !copy.editor.features.chrome;
  if (html || source) body.child(bar()
    .child(div().flex_1().min_w(0).whitespace_normal().child(html ? "Reader mode: no stylesheets, scripts or remote images." : "Preview"))
    .when(html && !!result && !result.error, (el) => el.child(button("Open in browser", (cx) => cx.spawn(() => openSystem(path)))))
    .when(source, (el) => el.child(button("Source", () => copy.command("preview")))));
  if (result?.fallback) body.child(bar().child("Preview omits unsaved changes."));
  if (!result || result.error) return body.child(div().p(S.padX).text_color(t.muted).child(result?.error ?? "Loading…"));
  const style = {
    foreground: hexColor(t.foreground), muted_foreground: hexColor(t.muted), link: hexColor(t.ansi4),
    heading_color: hexColor(t.foreground), border: hexColor(t.border), code_background: hexColor(t.chrome),
    inline_code_background: hexColor(t.raised), code_block_radius: hairline ? S.radius.card : 8,
    code_text_size: size, paragraph_gap: 8,
  };
  // A large replacement parses asynchronously. Do not leave saved text under a cleared fallback notice.
  const id = `editor-preview-${file.key}-${result.fallback ? "fallback" : "document"}-${path}`;
  let view = html ? TextView.html(id, result.text, style) : TextView.markdown(id, result.text, style);
  if (typeof view.local_images === "function") {
    view.local_images(folderOf(path), file.root ?? folderOf(path));
  } else if (!html && result.text.includes("![")) {
    // Older binaries can only show Markdown images as links.
    view = TextView.markdown(id, result.links ??= imagesAsLinks(result.text), style);
  }
  if (typeof view.code_highlight === "function" && (result.highlight ??= canColor(result.text))) view.code_highlight();
  // Linux needs bold and italic faces. The bundled Geist has only Regular.
  if (html && window()?.platform === "linux") {
    if (!copy.own.htmlFont) {
      const installed = fonts();
      copy.own.htmlFont = ["Liberation Sans", "Noto Sans", "DejaVu Sans"].find((name) => installed.includes(name)) ?? "JetBrains Mono";
    }
    view.font_family(copy.own.htmlFont);
  }
  const position = copy.own.position;
  if (typeof position?.handle.scroll_to_line === "function") {
    view.track_scroll(position.handle);
    const { state } = copy.editor, { cursor } = state;
    // Wait for this state's disk read or the matching draft, never the saved fallback.
    const ready = file.modified ? result.tick === state.tick : result.state === state;
    if (!html && cursor.line && position.line !== cursor.line && ready) {
      if (position.line || cursor.line !== 1) {
        position.handle.scroll_to_line(previewLine(result.source, cursor.line), position.line ? "visible" : "top");
      }
      position.line = cursor.line;
    }
  }
  return body.child(view.selectable(true).scrollable(true).flex_1().min_h(0).w_full().px(S.padX).py(8)
    .on_selection_change((selection, cx) => {
      // Copy on select, as in the panes and in Neovim.
      if (selection && settings().copy_on_select !== false) cx.write_to_clipboard(selection.text);
    })
    .on_link_click((href, cx) => cx.spawn((cx) => followLink(copy, file, href, cx))))
    .child(footer(copy, t));
}
