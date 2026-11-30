//! Composition (IME) for a page: what the element's GPUI input
//! handler hands the page ([`Ime`]), the engine's record of the composition
//! Servo has open ([`Composition`]), and where the system input method puts
//! its candidate window ([`window_bounds`]). Pure, no GPUI window and no
//! Servo. The earlier implementation has no IME code; this follows Servo
//! 1879c93b (`handle_ime_event` in `components/script/dom/document/
//! document_event_handler.rs`, the text control's editing actions in
//! `components/script/dom/html/form_controls/text_input.rs`) and GPUI's
//! input handler (`InputHandler`, `vendor/gpui-pre/src/platform.rs`).
//!
//! # One receiver for each character
//!
//! The one place that says which path carries what, while the element's
//! input handler is registered (only while its page has the keyboard and
//! the page asks for an input method, `crate::web::element`'s IME):
//!
//! - Plain typing is the key path. A key down that GPUI dispatches and no
//!   configured binding takes reaches the element's key listener
//!   ([`super::order`]: app bindings first, then the page), which hands it
//!   to the page as a key event and stops it, whatever it does with it.
//!   GPUI's platform gives the input handler the character of a key down
//!   only when nothing stopped it (`handle_input` in
//!   `vendor/gpui-pre-linux/src/linux/{wayland,x11}/window.rs`,
//!   `Window::dispatch_keystroke`, and a chord's replay in
//!   `replay_pending_input`), so a key the page got never comes as text
//!   too, and a key a binding took reaches neither.
//! - Composed text is the input handler's path: marked text (GPUI's
//!   `replace_and_mark_text_in_range`), a commit (`replace_text_in_range`),
//!   the end of the marked text as it is (`unmark_text`) and a cancel (a
//!   commit of nothing over the marked text). GPUI's Linux backends send a
//!   finished composition as text and then no key down of it: the compose
//!   of a dead key (`Composed`, `handle_ime(InsertText)` instead of the key
//!   down), XIM's and text-input-v3's commits of more than one byte. So the
//!   page gets that text once, as [`Ime`].
//! - Text the handler gets while its page does not have the keyboard (a
//!   handler GPUI keeps until the next frame after the focus left, and the
//!   platform's text for a key down nobody stopped there) goes to nobody:
//!   the page has no keyboard, and no other element registered the
//!   handler. Rule: [`text_to_page`].
//!
//! Limits (to check with an input method): text-input-v3's
//! commit of exactly one byte comes as a key down with no key up
//! (`CommitString` in `vendor/gpui-pre-linux/src/linux/wayland/client.rs`),
//! with or without the handler, as before the handler existed: the page then
//! holds that key until a release that pairs with nothing ends it (F4), a reset
//! or a focus change. A key that GPUI's compose took (the dead key, the
//! key that finished it) has its up and no down: as before, it pairs with
//! nothing at the page (F4). For a pending chord, GPUI sets a timeout only
//! if a timer already existed, the pending input has a complete binding, or
//! a key down has a `key_char` and the handler accepts text input
//! (`dispatch_key_event`). A registered handler alone does not start a timer.
//!
//! # The composition Servo has open
//!
//! Servo's text control at 1879c93b keeps the composition as its selection:
//! `InsertCompositionText` replaces the selection with the text and selects
//! it, `EndComposition` only collapses the selection and does not use its
//! text, `StartComposition` does nothing to the text. So the engine sends
//! ([`Composition::apply`]):
//!
//! - marked text: a composition start (no text), then an update with the
//!   text, once; later marked text: an update;
//! - a commit with a composition open: an update with the committed text,
//!   then the end; with none: `ImeEvent::Commit`, which inserts the text;
//! - a cancel: an update with no text, which removes the marked text, then
//!   the end;
//! - the end as it is ([`Composition::end`], for `unmark_text`, a focus
//!   loss, a hide, a reset and a navigation the app starts): the end alone,
//!   which leaves the marked text in the field, as a browser commits a
//!   composition when its field loses the focus.
//!
//! The page's dismissal of the input method (`hide_embedder_control`) and
//! its own navigation end the record with no event
//! ([`Composition::forget`]): the field lost Servo's focus already, or the
//! document that held it is gone, and Servo hands a composition event to
//! the element that has its focus now (`handle_ime_composition`), not to
//! the field. Not `ImeEvent::Dismissed`: Servo moves the page's focus to
//! the viewport with it. When focus moves to another field, the old record
//! ends without an event and the new field starts its own composition. The
//! embedder ignores callbacks and queued text for an old request. It does
//! not reset the platform's input method; what that sends is to be checked.
use gpui::{Bounds, Pixels, Point, px};
use servo::{CompositionEvent, CompositionState, DeviceIntRect, ImeEvent};

/// The byte limit for one mark or commit: 1 MiB. The element checks the
/// borrowed text before copying, retaining or queuing it. This does not
/// bound the platform's buffer or the total bytes of several commands.
pub const TEXT: usize = 1 << 20;

/// What the element's input handler hands the page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Ime {
    /// The input method's marked text, replacing the earlier one.
    Marked(String),
    /// Text the input method committed, replacing the marked text.
    Commit(String),
    /// The marked text stays as it is, and the composition ends.
    Unmark,
    /// The marked text goes, and the composition ends.
    Cancel,
}

/// Rule (one receiver): whether text that GPUI hands the element's input
/// handler goes to the page: only while the page has the keyboard. Else it
/// goes to nobody (see the module docs).
pub fn text_to_page(page_has_keyboard: bool) -> bool {
    page_has_keyboard
}

/// The input method a page asks the embedder for: which of the page's
/// requests it is (one more for each), and the area of its field, in the
/// page's device pixels (`InputMethodControl::position`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Request {
    pub serial: u64,
    pub position: DeviceIntRect,
}

/// The engine's record of the composition Servo has open for one page: its
/// marked text, if one is open.
#[derive(Debug, Default)]
pub struct Composition {
    open: Option<String>,
}

fn event(state: CompositionState, data: &str) -> ImeEvent {
    ImeEvent::Composition(CompositionEvent {
        state,
        data: data.to_owned(),
    })
}

impl Composition {
    /// Servo's events for `ime`, in order (module docs). Text over
    /// [`TEXT`] never reaches Servo; an oversized commit still ends the old mark.
    pub fn apply(&mut self, ime: Ime) -> Vec<ImeEvent> {
        match ime {
            Ime::Marked(text) if text.len() > TEXT => Vec::new(),
            Ime::Commit(text) if text.len() > TEXT => self.end().into_iter().collect(),
            Ime::Marked(text) => match self.open.replace(text.clone()) {
                Some(_) => vec![event(CompositionState::Update, &text)],
                // An empty marked text starts no composition.
                None if text.is_empty() => {
                    self.open = None;
                    Vec::new()
                }
                None => vec![
                    event(CompositionState::Start, ""),
                    event(CompositionState::Update, &text),
                ],
            },
            Ime::Commit(text) => match self.open.take() {
                Some(_) => vec![
                    event(CompositionState::Update, &text),
                    event(CompositionState::End, &text),
                ],
                None if text.is_empty() => Vec::new(),
                None => vec![ImeEvent::Commit(text)],
            },
            Ime::Unmark => self.end().into_iter().collect(),
            Ime::Cancel => match self.open.take() {
                Some(_) => vec![
                    event(CompositionState::Update, ""),
                    event(CompositionState::End, ""),
                ],
                None => Vec::new(),
            },
        }
    }

    /// Ends an open composition as it is: Servo's end, which leaves the
    /// marked text in the field. For a focus loss, a hide, a reset, a close
    /// and a navigation the app starts.
    pub fn end(&mut self) -> Option<ImeEvent> {
        self.open
            .take()
            .map(|marked| event(CompositionState::End, &marked))
    }

    /// Ends the record with no event: the page dismissed its input method,
    /// or its document went (module docs).
    pub fn forget(&mut self) {
        self.open = None;
    }

    #[cfg(test)]
    pub fn is_open(&self) -> bool {
        self.open.is_some()
    }
}

/// The window area of `position`, a field's area in the page's device
/// pixels, for a page drawn at `origin` at `scale` device pixels per point:
/// the inverse of the pointer's mapping (`super::pointer::device`). Servo
/// gives the area with the page's zoom applied already
/// (`map_pipeline_rect_to_device_rect`, which uses its device pixels per
/// page pixel, zoom included), so the zoom is applied once, by Servo, and
/// not here. A scale that is not a positive number is taken as 1.
pub fn window_bounds(position: DeviceIntRect, origin: Point<Pixels>, scale: f32) -> Bounds<Pixels> {
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let points = |pixels: i32| px(pixels as f32 / scale);
    Bounds::new(
        gpui::point(
            origin.x + points(position.min.x),
            origin.y + points(position.min.y),
        ),
        gpui::size(points(position.width()), points(position.height())),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(events: &[ImeEvent]) -> Vec<String> {
        events
            .iter()
            .map(|event| match event {
                ImeEvent::Composition(event) => format!("{:?} {}", event.state, event.data),
                ImeEvent::Commit(text) => format!("Commit {text}"),
                ImeEvent::Dismissed => "Dismissed".to_owned(),
            })
            .collect()
    }

    #[test]
    fn a_composition_starts_once_updates_and_ends_with_its_commit() {
        let mut composition = Composition::default();
        let marked = |text: &str| Ime::Marked(text.to_owned());
        assert_eq!(
            kinds(&composition.apply(marked("に"))),
            ["Start ", "Update に"]
        );
        assert!(composition.is_open());
        assert_eq!(kinds(&composition.apply(marked("にほ"))), ["Update にほ"]);
        // The commit replaces the marked text: Servo's end alone keeps it.
        assert_eq!(
            kinds(&composition.apply(Ime::Commit("日本".to_owned()))),
            ["Update 日本", "End 日本"]
        );
        assert!(!composition.is_open());
        // A commit with no composition open inserts its text.
        assert_eq!(
            kinds(&composition.apply(Ime::Commit("é".to_owned()))),
            ["Commit é"]
        );
    }

    #[test]
    fn a_cancel_removes_the_marked_text_and_a_focus_loss_keeps_it() {
        let mut composition = Composition::default();
        composition.apply(Ime::Marked("か".to_owned()));
        assert_eq!(kinds(&composition.apply(Ime::Cancel)), ["Update ", "End "]);
        assert!(!composition.is_open());
        assert!(composition.apply(Ime::Cancel).is_empty(), "nothing open");
        // A focus loss, a hide or a reset end it as it is, once.
        composition.apply(Ime::Marked("か".to_owned()));
        assert_eq!(
            kinds(&composition.end().into_iter().collect::<Vec<_>>()),
            ["End か"]
        );
        assert!(composition.end().is_none());
        // The page's own dismissal ends the record with no event.
        composition.apply(Ime::Marked("か".to_owned()));
        composition.forget();
        assert!(!composition.is_open());
        assert_eq!(
            kinds(&composition.apply(Ime::Marked("き".to_owned()))),
            ["Start ", "Update き"],
            "the next marked text starts a new one"
        );
    }

    #[test]
    fn oversized_text_never_reaches_servo_but_a_commit_still_ends_the_mark() {
        let mut composition = Composition::default();
        let long = "x".repeat(TEXT + 1);
        assert!(composition.apply(Ime::Marked(long.clone())).is_empty());
        assert!(!composition.is_open());
        composition.apply(Ime::Marked("a".to_owned()));
        let events = composition.apply(Ime::Commit(long));
        assert!(events.iter().any(|e| matches!(e, ImeEvent::Composition(c) if c.state == CompositionState::End && c.data == "a")));
        assert!(!composition.is_open());
    }

    #[test]
    fn the_candidate_area_is_the_pointer_mapping_backwards_and_the_zoom_servos() {
        let origin = gpui::point(px(100.0), px(40.0));
        let field = DeviceIntRect::new(
            servo::DeviceIntPoint::new(20, 10),
            servo::DeviceIntPoint::new(320, 70),
        );
        let bounds = window_bounds(field, origin, 2.0);
        assert_eq!(bounds.origin, gpui::point(px(110.0), px(45.0)));
        assert_eq!(bounds.size, gpui::size(px(150.0), px(30.0)));
        // The field's corner maps back to the device place it came from.
        let corner = super::super::pointer::device(bounds.origin, origin, 2.0);
        assert_eq!(corner, servo::DevicePoint::new(20.0, 10.0));
        // Servo's area has the zoom in it already: a zoomed page's area is
        // larger in device pixels, and nothing here scales it again.
        let zoomed = DeviceIntRect::new(
            servo::DeviceIntPoint::new(40, 20),
            servo::DeviceIntPoint::new(640, 140),
        );
        assert_eq!(
            window_bounds(zoomed, origin, 2.0).size,
            gpui::size(px(300.0), px(60.0))
        );
    }
}
