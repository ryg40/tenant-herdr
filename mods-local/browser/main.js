// One web page with a bar: back, forward, reload, the location field, the
// width buttons and the page title. Needs a build with the `servo` feature
// (Linux). The side-browser command drives it with mod commands and reads
// its state file (side.js).
import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { WebPage, Web } from "gpui-component";
import { props, theme, nextCommand, appHome, readTextFile, writeTextFile, checking, exec } from "herdr";
import { addressOf, credentials, linkOf, filePathOf, fileUrlOf } from "./address.js";
import { STATE_FILE, SIZES, isSize, sideCommandOf } from "./side.js";

const HINT = "Not a web address. Type one such as example.com or https://example.com/.";
const BAD_PROP = "The url prop is not a text: the page starts at about:blank.";
const CREDENTIALS = "An address with a user name or a password is not loaded.";
const BAD_SIZE = "A width is fit, phone, tablet or desktop.";
const BAD_OPEN = "The open command carries no address that loads.";
const BAD_SCHEME = "The open command loads only http:, https: and local files.";
const NO_FILE = "The open command or the url prop names no existing local file.";
// Key commands: keys.json `mod:browser` bindings and the bar's own keys.
const KEYS = { "ctrl-l": "location", "f5": "reload", "ctrl-r": "reload", "alt-left": "back", "alt-right": "forward" };
const SIZE_BUTTONS = [["fit", "Fit"], ["phone", "Phone"], ["tablet", "Tablet"], ["desktop", "Desktop"]];
// A block narrower than this gets the width buttons and the title in a
// second row: in one row they would not fit beside the location field.
const NARROW = 480;
// A new width reaches the page at the next frame; the reload waits for it,
// so that the page's CSS `@media` rules read the new width.
const RESIZE_MS = 150;
// The height of the strip under a preset page that holds its scroll bar.
const SCROLL_STRIP = 12;
// How long the system may take to find the real file of a `file:` address.
const SYSTEM_MS = 5000;
// The tokens of the last side-browser commands that the state file lists.
const MAX_HANDLED = 8;

const isFile = (url) => typeof url === "string" && /^file:/i.test(url);
const isWeb = (url) => typeof url === "string" && /^https?:/i.test(url);

// The real file of a local `file:` address and that file's folder, as the
// system finds them (`realpath -e`, then `test -f`): each part of the path
// must exist, links are followed and `..` is resolved in order. Null when
// the address names no local file. A page gets this pair, never the folder
// of the address as written: a link can name a file deeper inside its own
// folder, and that folder would give the page more to read.
async function realFile(url) {
  const file = filePathOf(url);
  if (!file) return null;
  try {
    const found = await exec("realpath", ["-e", "-z", "--", file], { timeout: SYSTEM_MS });
    const real = found.code === 0 && found.stdout.endsWith("\0") ? found.stdout.slice(0, -1) : "";
    if (!real.startsWith("/") || /[\u0000-\u001f\u007f]/.test(real)) return null;
    const plain = await exec("test", ["-f", real], { timeout: SYSTEM_MS });
    if (plain.code !== 0) return null;
    const slash = real.lastIndexOf("/");
    // The query and the fragment of the address stay: they select a view of the same file.
    const cut = url.search(/[?#]/);
    return { url: fileUrlOf(real) + (cut === -1 ? "" : url.slice(cut)), folder: slash === 0 ? "/" : real.slice(0, slash) };
  } catch {
    return null;
  }
}

export default class Browser extends View {
  init(_props, cx) {
    const p = props() ?? {};
    const start = p.url;
    const first = typeof start === "string" ? addressOf(start) : { kind: "none" };
    const refused = first.kind === "go" && credentials(first.url);
    const url = first.kind === "go" && !refused ? first.url : "about:blank";
    // A `file:` address (side-browser's split) starts blank; the page of its
    // real file, with that file's folder, comes once the system found it.
    const file = isFile(url) ? url : null;
    this.page = WebPage(file ? "about:blank" : url);
    this.folder = null;
    this.size = isSize(p.size) ? p.size : "fit";
    const token = typeof p.token === "string" && p.token !== "" ? p.token : null;
    // The last side-browser token that the view took, and the tokens before it.
    this.token = null;
    this.handled = [];
    if (!file) this.took(token);
    this.sawLoading = false;
    this.hint = refused ? CREDENTIALS : first.kind === "hint" ? HINT : start != null && typeof start !== "string" ? BAD_PROP
      : p.size != null && !isSize(p.size) ? BAD_SIZE : null;
    // A line stays until a later success, or until the page's address moves.
    this.error = null; // { text, at }
    this.refusal = null; // { kind, scheme, at }
    this.lastError = null;
    this.lastRefusal = null;
    this.editing = false;
    this.blockWidth = null;
    // The state file: the last state seen, the last text written, and the
    // next one to write.
    this.shown = null;
    this.written = undefined;
    this.pending = null;
    this.wake = null;
    this.input = InputState.new({ placeholder: "Address" });
    // GPUI sends focus and blur only while the window is the active one, so
    // the mod also starts and ends the editing itself (edit(), a press on
    // the page, a successful Enter).
    this.input.on("focus", (_e, cx) => { this.edit(); cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.editing = false; cx.notify(); });
    this.input.on("submit", (_e, cx) => { this.submit(); cx.notify(); });
    this.handle = cx.focus_handle();
    if (!checking()) cx.spawn(async () => { await this.writeStates(); });
    // One command at a time, in the order they come: the host queues them.
    cx.spawn(async (cx) => {
      if (file) {
        await this.startFile(file, token);
        cx.notify();
      }
      for (;;) {
        const name = await nextCommand();
        const side = sideCommandOf(name);
        if (side) await this.side(side, cx);
        else this.command(name);
        cx.notify();
      }
    });
  }

  // A side-browser token: it goes into the state file when the view takes
  // the command's action, so the command reads the result of that action.
  took(token) {
    if (!token) return;
    this.token = token;
    this.handled = [...this.handled.filter((t) => t !== token), token].slice(-MAX_HANDLED);
  }

  // The field shows the page's address once, as the editing starts, and the
  // user's text after that.
  edit() {
    if (!this.editing) {
      this.editing = true;
      this.showAddress();
    }
  }

  // The field takes the page's address, all of it selected.
  showAddress() {
    this.input.set_value(this.page.url());
    this.input.set_selected_range({ start: 0, end: this.input.value().length });
  }

  // A success of the mod's own action ends the lines.
  done(worked) {
    if (worked) {
      this.hint = null;
      this.refusal = null;
    }
    return worked;
  }

  // A new page in place of the old one: for a page with another folder, or
  // with none. The old page stays when the new one is refused.
  replace(url, folder) {
    const page = folder ? WebPage(url, folder) : WebPage(url);
    const error = page.error();
    if (error) {
      this.hint = error;
      return false;
    }
    this.page = page;
    this.folder = folder;
    this.sawLoading = false;
    this.hint = null;
    this.error = null;
    this.refusal = null;
    this.lastError = null;
    this.lastRefusal = null;
    return true;
  }

  // The one place where the mod navigates. A page that leaves its local
  // file for the web loses its folder: it becomes a new page without one.
  go(url) {
    if (credentials(url)) {
      this.hint = CREDENTIALS;
      return false;
    }
    if (this.folder && isWeb(url)) return this.replace(url, null);
    this.sawLoading = false;
    return this.done(this.page.navigate(url));
  }

  // A `file:` start address: the page of its real file, with its folder.
  async startFile(url, token) {
    const real = await realFile(url);
    this.took(token);
    if (real) this.replace(real.url, real.folder);
    else this.hint = NO_FILE;
  }

  // side-browser's `open`, with the command's rules: an `http:` or `https:`
  // address, or a local file. A local file loads from its real file, in a
  // page with that file's folder; the page's policy decides whether the
  // folder may be. A refusal keeps the page and its width.
  async open(side, cx) {
    this.leave();
    const refuse = (hint) => {
      this.took(side.token);
      this.hint = hint;
    };
    if (side.bad) return refuse(BAD_OPEN);
    if (side.size != null && !isSize(side.size)) return refuse(BAD_SIZE);
    const next = addressOf(side.url);
    if (next.kind !== "go") return refuse(BAD_OPEN);
    const file = isFile(next.url);
    if (!file && !isWeb(next.url)) return refuse(BAD_SCHEME);
    const real = file ? await realFile(next.url) : null;
    if (file && !real) return refuse(NO_FILE);
    if (isSize(side.size) && side.size !== this.size) {
      // The width reaches the page at the next frame; the load waits for it.
      this.size = side.size;
      cx.notify();
      await cx.sleep(RESIZE_MS);
    }
    this.took(side.token);
    if (!file) {
      this.go(next.url);
    } else if (real.folder !== this.folder) {
      this.replace(real.url, real.folder);
    } else {
      this.sawLoading = false;
      this.done(this.page.url() === real.url ? this.page.reload() : this.page.navigate(real.url));
    }
  }

  // A side-browser command (side.js).
  async side(side, cx) {
    if (side.kind === "open") return this.open(side, cx);
    if (side.kind === "reload") {
      this.leave();
      this.reloadFor(side.token);
    } else if (side.kind === "state") {
      this.took(side.token);
    } else if (side.kind === "size") {
      if (!this.setSize(side.size)) return this.took(side.token);
      cx.notify();
      await cx.sleep(RESIZE_MS);
      this.reloadFor(side.token);
    }
  }

  // A reload whose end the state file shows under `token`.
  reloadFor(token) {
    this.took(token);
    this.sawLoading = false;
    this.done(this.page.reload());
  }

  // A new width. The reload comes after it (init and resize).
  setSize(name) {
    if (!isSize(name)) {
      this.hint = BAD_SIZE;
      return false;
    }
    this.size = name;
    if (this.hint === BAD_SIZE) this.hint = null;
    return true;
  }

  // A width button: the width, then the reload.
  resize(name, cx) {
    if (!this.setSize(name)) return;
    cx.notify();
    cx.spawn(async (cx) => {
      await cx.sleep(RESIZE_MS);
      this.reloadFor(null);
      cx.notify();
    });
  }

  submit() {
    const next = addressOf(this.input.value());
    if (next.kind === "none") return;
    if (next.kind === "hint") {
      this.hint = HINT;
      return;
    }
    this.hint = null;
    if (this.go(next.url)) this.leave();
  }

  // The keyboard leaves the field, which shows the page's address again.
  leave() {
    if (!this.editing) return;
    this.editing = false;
    this.handle.focus();
  }

  // Runs one key or link command.
  command(name) {
    if (name === "location") {
      this.edit();
      this.input.focus();
      return null;
    }
    if (name === "back" || name === "forward" || name === "reload") {
      // The page moves: the field shows where it goes, not a text typed before.
      this.leave();
      this.sawLoading = false;
      if (name === "back") this.done(this.page.back());
      else if (name === "forward") this.done(this.page.forward());
      else this.done(this.page.reload());
      return null;
    }
    // link.js sends `link:<url>`, one command per click; a bare `link`
    // carries no address and does nothing.
    const url = linkOf(name);
    if (url) {
      this.leave();
      this.go(url);
    }
    return null;
  }

  key(e, cx) {
    if (e.key === "escape" && this.editing) {
      this.showAddress();
      cx.stop_propagation();
      return;
    }
    const name = KEYS[e.keystroke];
    if (name) {
      this.command(name);
      cx.stop_propagation();
      cx.notify();
    }
  }

  // New values of error() and refused() become lines; a line goes when
  // the page's address moves away from where it came.
  lines() {
    const page = this.page;
    const url = page.url();
    const error = page.error();
    if (error !== this.lastError) {
      this.lastError = error;
      this.error = error ? { text: error, at: url } : null;
    }
    const refused = page.refused();
    const seen = refused && `${refused.kind} ${refused.scheme} ${refused.count}`;
    if (seen !== this.lastRefusal) {
      this.lastRefusal = seen;
      if (refused) this.refusal = { kind: refused.kind, scheme: refused.scheme, at: url };
    }
    if (this.error && this.error.at !== url) this.error = null;
    if (this.refusal && this.refusal.at !== url) this.refusal = null;
    const what = { navigation: "A navigation", "new-window": "A new window" };
    return [
      this.hint,
      this.error?.text,
      this.refusal && `${what[this.refusal.kind] ?? this.refusal.kind} to ${this.refusal.scheme}: was refused.`,
    ].filter(Boolean);
  }

  // What side-browser reads: written when it changes, never in a check.
  publish() {
    const page = this.page;
    const loading = page.loading();
    if (loading) this.sawLoading = true;
    const error = this.hint ?? this.error?.text ?? null;
    const state = {
      url: page.url(),
      title: page.title() ?? null,
      loading,
      loadState: loading ? "loading" : error ? "error" : "idle",
      error,
      refused: this.refusal ? { kind: this.refusal.kind, scheme: this.refusal.scheme } : null,
      canGoBack: page.canGoBack(),
      canGoForward: page.canGoForward(),
      folder: this.folder,
      size: this.size,
      width: SIZES[this.size],
      token: this.token,
      handled: this.handled,
      sawLoading: this.sawLoading,
    };
    const text = JSON.stringify(state);
    if (text === this.shown) return;
    this.shown = text;
    if (checking()) return;
    this.pending = JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2) + "\n";
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  // One writer for the state file: the last state wins. A file that another
  // copy changed is read again before the write.
  async writeStates() {
    const path = `${appHome()}/${STATE_FILE}`;
    for (;;) {
      while (this.pending === null) await new Promise((resolve) => { this.wake = resolve; });
      const text = this.pending;
      this.pending = null;
      for (let tries = 0; tries < 2; tries += 1) {
        try {
          if (this.written === undefined) this.written = await readTextFile(path);
          await writeTextFile(path, text, this.written);
          this.written = text;
          break;
        } catch {
          this.written = undefined;
        }
      }
    }
  }

  render() {
    const t = theme();
    const page = this.page;
    // Made first: the shell numbers elements in the order render makes
    // them, so a line or the field's state made before it would give the
    // page's element another id, and the page would lose the keyboard.
    const web = new Web(page);
    const lines = this.lines();
    this.publish();
    const button = (id, label, enabled, name) =>
      h_flex().id(id).w(28).h(26).flex_shrink_0().items_center().justify_center().rounded(6).text_size(15)
        .text_color(enabled ? t.foreground : t.dim)
        .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.command(name); cx.notify(); }))
        .child(label);
    const sizeButton = ([name, label]) => {
      const on = this.size === name;
      return h_flex().id(`size-${name}`).h(22).px(5).flex_shrink_0().items_center().justify_center().rounded(4).text_size(11)
        .bg(on ? t.selected : t.surface).text_color(on ? t.accent : t.muted)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.resize(name, cx))
        .child(label);
    };
    const frame = (el) => el.size_full().px(8).rounded(6).border_1().bg(t.background).text_size(12.5).text_color(t.foreground);
    const field = div().id("location").relative().flex_1().min_w(90).h(26)
      .child(frame(Input.new(this.input)).border_color(this.editing ? t.accent : t.input))
      .when(!this.editing, (el) => el.child(
        frame(h_flex().id("location-shown").absolute().top(0).left(0).items_center().cursor_text())
          .border_color(t.input)
          .on_click((_e, cx) => { this.edit(); this.input.focus(); cx.notify(); })
          .child(div().min_w(0).truncate().child(page.url()))));
    const title = page.loading() ? "Loading" : page.title() ?? "";
    const sizes = h_flex().id("sizes").flex_shrink_0().gap(2).px(2).items_center().children(SIZE_BUTTONS.map(sizeButton));
    const named = div().max_w(110).min_w(0).px(4).text_size(12).text_color(t.muted).truncate().child(title);
    const narrow = this.blockWidth !== null && this.blockWidth < NARROW;
    // A preset keeps its full width (and 1 px borders) in a narrower block,
    // which scrolls to the side, from its left edge at each new width. The
    // bar stays shown, in a strip of its own under the page: the page takes
    // the wheel and the presses over itself.
    const width = SIZES[this.size];
    const shown = width === null ? web
      : div().id(`page-scroll-${this.size}`).size_full().overflow_x_scrollbar().mode("always")
        .child(h_flex().w_full().min_w(width + 2).h_full().pb(SCROLL_STRIP).justify_center()
          .child(div().w(width + 2).flex_none().h_full().border_l(1).border_r(1).border_color(t.border).child(web)));
    return v_flex().id("browser").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .on_size_change((size, cx) => {
        if (size.width !== this.blockWidth) {
          this.blockWidth = size.width;
          cx.notify();
        }
      })
      .size_full().bg(t.surface).text_color(t.foreground)
      .child(h_flex().h(36).flex_shrink_0().px(6).gap(4).items_center().border_b(1).border_color(t.border)
        .child(button("back", "‹", page.canGoBack(), "back"))
        .child(button("forward", "›", page.canGoForward(), "forward"))
        .child(button("reload", "↻", true, "reload"))
        .child(field)
        .when(!narrow, (el) => el.child(sizes).child(named)))
      .when(narrow, (el) => el.child(h_flex().h(30).flex_shrink_0().px(6).gap(4).items_center().border_b(1).border_color(t.border)
        .child(sizes).child(named)))
      .children(lines.map((line, i) =>
        div().id(`line-${i}`).flex_shrink_0().px(10).py(3).text_size(12).text_color(t.blocked).truncate().child(line)))
      .child(div().id("page").flex_1().min_h(0).when(width !== null, (el) => el.bg(t.canvas))
        .on_mouse_down("left", (_e, cx) => { if (this.editing) { this.editing = false; cx.notify(); } })
        .child(shown));
  }
}
