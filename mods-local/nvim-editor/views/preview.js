// The stack hides the terminal, not the Neovim process. Only a modified buffer needs an RPC.
import { div } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { exec, notify, readTextFile, settings, theme, watchFolder } from "herdr";
import { isHairline, HAIRLINE_SHAPES as S } from "../../_lib/look.js";
import { hexColor, imagesAsLinks, openExternalUrl } from "../../_lib/markdown.js";
import { folderOf, frontMatter, linkTarget } from "../../_lib/editor/preview.js";
import { changed } from "../store.js";
import { reportEditorCall } from "./status.js";

function content(kind, text) {
  if (text.includes("\0")) return { error: "Cannot preview a binary file." };
  return { text: kind === "markdown" ? imagesAsLinks(frontMatter(text)) : text };
}

async function load({ path, kind }) {
  try {
    const text = await readTextFile(path);
    if (text == null) return { error: "No saved file to preview." };
    return content(kind, text);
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
  if (old?.text === result.text && old?.error === result.error && old?.fallback === result.fallback) return;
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
      if (reply.tick < file.state.tick || reply.tick < file.shown) return;
      file.shown = reply.tick;
      file.disk = false;
      return show(file, content(file.kind, reply.text), cx);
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
    const read = file.read;
    reading.add(path);
    const result = await load(file);
    reading.delete(path);
    if (!current(copy, file) || !file.disk || file.read !== read) {
      file = copy.own.file;
      continue;
    }
    return show(file, { ...result, fallback: file.modified }, cx);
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
      let file = copy.own.file;
      if (file && !current(copy, file)) {
        file.watch?.cancel();
        file = copy.own.file = null;
      }
      if (preview?.active) {
        if (!file) {
          file = copy.own.file = { ...preview, key, pid: state.pid, read: 0, disk: !preview.modified, request: 0, shown: 0 };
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
  copy.own.file?.watch?.cancel();
}

async function openSystem(target) {
  try {
    if ((await exec("xdg-open", [target])).code === 0) return;
  } catch { /* report the failure below */ }
  notify({ title: "Editor", body: "Could not open the link or file with xdg-open.", level: "warning" });
}

async function followLink(copy, file, href, cx) {
  const target = await linkTarget(href, file.path, async (path) => (await exec("test", ["-f", path])).code === 0);
  if (!target || !current(copy, file)) return;
  // The kit restricts cx.open_url to HTTP(S), even though the shared filter accepts mailto.
  if (target.url) return /^mailto:/i.test(target.url) ? openSystem(target.url) : openExternalUrl(target.url, cx);
  const editor = copy.editor;
  const reply = await copy.call(target);
  if (current(copy, file)) reportEditorCall(editor, reply);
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
    .child(div().flex_1().min_w(0).whitespace_normal().child(html ? "Reader mode: no stylesheets, scripts or images." : "Preview"))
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
  const id = `editor-preview-${file.key}-${path}`;
  const view = html ? TextView.html(id, result.text, style) : TextView.markdown(id, result.text, style);
  return body.child(view.selectable(true).scrollable(true).flex_1().min_h(0).w_full().px(S.padX).py(8)
    .on_link_click((href, cx) => cx.spawn((cx) => followLink(copy, file, href, cx))));
}
