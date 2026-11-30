//! The style option of `TextView.markdown` and `TextView.html`
//! (`vendor/gpui-kit/crates/shell/src/text_view_style.rs`). The vendored
//! crate's own tests do not run under `cargo test --locked`, so these drive
//! it through its public API.

use gpui::{
    Bounds, IntoElement, Modifiers, MouseButton, Pixels, Point, Render, TestAppContext,
    VisualTestContext, point, px, size,
};
use gpui_shell::{HostModule, HostValue, ShellRoot, ShellRuntime, policy::Policy};
use std::{
    cell::{Cell, RefCell},
    io::ErrorKind,
    ops::Deref,
    path::PathBuf,
    rc::Rc,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

/// A mod folder with one `main.js` in the platform's temp folder. The folder
/// is made new (a name that exists is skipped, never reused), and only that
/// folder is removed on drop.
struct Fixture(PathBuf);
impl Fixture {
    fn new(source: &str) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        for _ in 0..100 {
            let dir = std::env::temp_dir().join(format!(
                "herdr-text-view-style-{}-{nanos}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match std::fs::create_dir(&dir) {
                Ok(()) => {
                    let fixture = Self(dir);
                    std::fs::write(fixture.0.join("main.js"), source).unwrap();
                    return fixture;
                }
                Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("cannot make {}: {error}", dir.display()),
            }
        }
        panic!("no free fixture name in {}", std::env::temp_dir().display());
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Empty;
impl Render for Empty {
    fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl IntoElement {
        gpui::div()
    }
}

struct Mounted(gpui::Entity<ShellRoot>);
impl Render for Mounted {
    fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl IntoElement {
        self.0.clone()
    }
}

/// Installs a `fixture` module: `note(text)` the test reads back, and
/// `gap()`, the paragraph gap the test sets.
fn fixture_module(gap: Rc<Cell<f64>>) -> Rc<RefCell<Vec<String>>> {
    let notes = Rc::new(RefCell::new(Vec::new()));
    let sink = notes.clone();
    gpui_shell::policy::set_default(
        Policy::new()
            .with_host_module(
                HostModule::new("fixture")
                    .function("note", move |args| {
                        sink.borrow_mut().push(args.string(0)?.to_owned());
                        Ok(HostValue::Null)
                    })
                    .function("gap", move |_| Ok(HostValue::Number(gap.get()))),
            )
            .unwrap(),
    );
    notes
}

/// Loads, describes and materializes the fixture once, as `herdr-app check` does.
fn check(cx: &mut TestAppContext, runtime: &Rc<ShellRuntime>, fixture: &Fixture) -> String {
    let window = cx.add_window(|_, _| Empty);
    window
        .update(cx, |_, window, cx| runtime.check(&fixture.0, window, cx))
        .unwrap()
        .expect("check")
}

fn draw(visual: &mut VisualTestContext) {
    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.run_until_parked();
    visual.update(|window, cx| window.draw(cx).clear(cx));
}

/// Moves the pointer to `at`; the mod's `on_mouse_move` reports the bounds of
/// the box around its text view, which are read back from its last note.
fn measure(visual: &mut VisualTestContext, notes: &RefCell<Vec<String>>, at: Point<Pixels>) -> Bounds<Pixels> {
    notes.borrow_mut().clear();
    visual.simulate_mouse_move(at, None, Modifiers::default());
    visual.run_until_parked();
    let note = notes.borrow().iter().rev().find(|note| note.starts_with("bounds ")).cloned();
    let note = note.unwrap_or_else(|| panic!("no bounds reported at {at:?}"));
    let [x, y, width, height] = note["bounds ".len()..]
        .split(' ')
        .map(|number| number.parse::<f32>().unwrap())
        .collect::<Vec<_>>()[..]
    else {
        panic!("bad note {note:?}")
    };
    Bounds::new(point(px(x), px(y)), size(px(width), px(height)))
}

#[gpui::test]
fn a_style_change_lays_out_the_same_selectable_view_with_its_link_callback(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let gap = Rc::new(Cell::new(8.));
    let notes = fixture_module(gap.clone());
    let fixture = Fixture::new(
        r##"
import { View, div } from "gpui-kit";
import { TextView, v_flex } from "gpui-base";
import { note, gap } from "fixture";
const STYLE = {
  foreground: "#c0caf5", muted_foreground: "#565f89", link: "#7aa2f7", selection: "#7aa2f744",
  code_background: "#16161e", border: "#3b4261", heading_color: "#e0af68",
  heading_sizes: [16, 14.5, 13.5, 13.5, 13.5, 13.5], heading_weight: 700,
  inline_code_color: "#7dcfff", inline_code_background: "#c0caf517",
  code_block_radius: 3, code_block_border: 1, code_block_padding_x: 10, code_block_padding_y: 7,
  code_text_size: 11.5, code_line_height: 1.4,
};
const TEXT = "[example link](https://example.com/docs) starts the styled words with `code`.\n\n"
  + "A second paragraph.\n\n## Heading\n\nA third paragraph.\n\n```js\nlet x = 1;\n```";
export default class extends View {
  init() { this.gap = gap(); }
  render() {
    return v_flex().size_full().child(
      div()
        .on_mouse_move((event, cx) => {
          const b = event.bounds;
          note(`bounds ${b.x} ${b.y} ${b.width} ${b.height}`);
          // A new gap from the test renders the same id again.
          if (gap() !== this.gap) { this.gap = gap(); cx.notify(); }
        })
        .child(
          TextView.markdown("reply", TEXT, { ...STYLE, paragraph_gap: this.gap })
            .selectable(true)
            .on_link_click((url, _cx) => note(url)),
        ),
    );
  }
}
"##,
    );
    let runtime = ShellRuntime::new_isolated().unwrap();
    check(cx, &runtime, &fixture);

    let window = cx.add_window(|window, cx| Mounted(runtime.try_load(&fixture.0, window, cx).unwrap()));
    let mut visual = VisualTestContext::from_window(*window.deref(), cx);
    draw(&mut visual);

    // The view is the first child of the window's column: its top left corner
    // is the window's. Every later point comes from the bounds it reports.
    let narrow = measure(&mut visual, &notes, point(px(1.), px(1.)));
    gap.set(40.);
    measure(&mut visual, &notes, narrow.center());
    draw(&mut visual);
    let wide = measure(&mut visual, &notes, narrow.center());
    assert_eq!(wide.origin, narrow.origin);
    assert!(
        wide.size.height > narrow.size.height,
        "paragraph_gap 40 is not taller than 8: {wide:?}, {narrow:?}"
    );

    // A click on the link, the first words of the view, reaches the mod's
    // callback instead of the default opener.
    let on_link = wide.origin + point(px(2.), px(2.));
    notes.borrow_mut().clear();
    visual.simulate_mouse_down(on_link, MouseButton::Left, Modifiers::default());
    visual.simulate_mouse_up(on_link, MouseButton::Left, Modifiers::default());
    visual.run_until_parked();
    let links = |notes: &RefCell<Vec<String>>| {
        notes.borrow().iter().filter(|note| !note.starts_with("bounds ")).cloned().collect::<Vec<_>>()
    };
    assert_eq!(links(&notes), ["https://example.com/docs"]);
    assert_eq!(visual.opened_url(), None);

    // A drag from there to below the view selects all of its text, and opens
    // no link.
    notes.borrow_mut().clear();
    let below = point(wide.right() - px(1.), wide.bottom() + px(20.));
    visual.simulate_mouse_down(on_link, MouseButton::Left, Modifiers::default());
    draw(&mut visual);
    visual.simulate_mouse_move(wide.center(), Some(MouseButton::Left), Modifiers::default());
    draw(&mut visual);
    visual.simulate_mouse_move(below, Some(MouseButton::Left), Modifiers::default());
    draw(&mut visual);
    visual.simulate_mouse_up(below, MouseButton::Left, Modifiers::default());
    draw(&mut visual);
    let selected = visual.update(|window, cx| gpui_base::TextSelection::selected_text(window, cx));
    assert!(selected.contains("starts the styled words with code"), "{selected:?}");
    assert!(selected.contains("A third paragraph."), "{selected:?}");
    assert!(selected.contains("let x = 1;"), "{selected:?}");
    assert_eq!(links(&notes), Vec::<String>::new());
    gpui_shell::policy::set_default(Policy::new());
}

#[gpui::test]
fn a_bad_style_value_throws_a_type_error(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let notes = fixture_module(Rc::new(Cell::new(0.)));
    let fixture = Fixture::new(
        r##"
import { View } from "gpui-kit";
import { TextView } from "gpui-base";
import { note } from "fixture";
const BAD = [
  ["markdown", { foreground: "red" }],
  ["markdown", { link: "#12345" }],
  ["markdown", { link: "#+12345" }],
  ["markdown", { border: 0x123456 }],
  ["markdown", { paragraph_gap: NaN }],
  ["markdown", { paragraph_gap: Infinity }],
  ["markdown", { paragraph_gap: 1e39 }],
  ["markdown", { paragraph_gap: -1 }],
  ["markdown", { paragraph_gap: -1e-100 }],
  ["markdown", { paragraph_gap: "8px" }],
  ["markdown", { code_text_size: 3.9 }],
  ["markdown", { heading_sizes: [14, NaN] }],
  ["markdown", { heading_sizes: [14, 1e-100] }],
  ["markdown", { heading_sizes: [1, 2, 3, 4, 5, 6, 7] }],
  ["markdown", { heading_sizes: 14 }],
  ["markdown", { heading_weight: 950 }],
  ["markdown", { code_line_height: 0 }],
  ["markdown", { code_line_height: 0.001 }],
  ["markdown", { paragraphGap: 8 }],
  ["markdown", "#ffffff"],
  ["markdown", [8]],
  ["markdown", { link: () => "#ffffff" }],
  ["html", { selection: "blue" }],
];
export default class extends View {
  render() {
    note(BAD.map(([format, style]) => {
      try {
        TextView[format]("bad", "text", style);
        return "accepted " + JSON.stringify(style);
      } catch (error) {
        return error instanceof TypeError ? "TypeError" : "other " + error;
      }
    }).join("\n"));
    // Omitted, undefined and null fields keep the theme's values.
    return TextView.markdown("good", "text", { link: undefined, border: null, paragraph_gap: 0 });
  }
}
"##,
    );
    let runtime = ShellRuntime::new_isolated().unwrap();
    let description = check(cx, &runtime, &fixture);
    let results = notes.borrow().last().cloned().expect("the render ran");
    let results = results.lines().collect::<Vec<_>>();
    assert_eq!(results.len(), 23);
    assert!(results.iter().all(|result| *result == "TypeError"), "{results:#?}");
    assert!(description.contains("TextView markdown \"good\" \"text\" style(paragraph_gap)"), "{description}");
    gpui_shell::policy::set_default(Policy::new());
}
