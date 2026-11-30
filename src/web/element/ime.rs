//! The element's input handler: GPUI's composed text for the
//! page that has the keyboard and asks for an input method, as the
//! [`Ime`] the engine turns into Servo's composition events. The rules,
//! the one receiver for each character among them, are in
//! [`crate::web::input::ime`]; this is GPUI's side of them.
//!
//! - The element registers the handler in its paint (`Window::handle_input`,
//!   which keeps it for the next frame only and only for the focused
//!   element), while its page has the keyboard and the page asks for an
//!   input method (`EmbedderControl::InputMethod`, kept by the engine until
//!   the page dismisses it).
//! - Marked text starts or updates a composition; a commit ends it with its
//!   text; a commit of nothing over marked text cancels it; `unmark_text`
//!   ends it as it is. The element keeps the marked text only to answer
//!   GPUI's questions about it (`marked_text_range`, which the platform's
//!   cancel needs); the engine's record decides Servo's events, so the two
//!   records cannot make Servo see a composition twice or end none.
//! - A focus loss, a hide (the element leaves: a blur), a reset and a page
//!   the engine let go of end the element's record with the page's input
//!   ([`WebState::forget_input`]); the engine ends Servo's composition at the
//!   same reset. When the page focuses another field, the old record ends
//!   without an event. The next paint forgets its mark, even if no paint saw
//!   the dismissal. The new field starts its own composition. We do not ask
//!   the platform's input method to reset; its behavior is to be checked.
//! - Rule (refusal): text over [`ime::TEXT`] is refused before the element
//!   copies or queues it. The element reports the error and forgets its mark.
//!   It queues an unmark after earlier input for the same field, without
//!   changing the focus epoch. If the queue refuses the unmark, the page
//!   reports the queue error and resets its input (M1); earlier input can be lost.
//! - Where: GPUI asks the handler where its text is
//!   (`bounds_for_range`) for the candidate window of the system input
//!   method; the answer is the field's area that Servo gives
//!   (`InputMethodControl::position`), mapped to the window once
//!   ([`ime::window_bounds`]). Limit: Servo gives the field's area, not the
//!   caret's, and sends no new area when the page scrolls or the field
//!   moves; the candidate window stays at the area of the last request.
use super::state::WebState;
use crate::web::{
    Error,
    engine::PageId,
    input::ime::{self, Ime, Request},
};
use gpui::{App, Bounds, Pixels, Point, UTF16Selection, Window};
use std::{
    cell::{Cell, RefCell},
    ops::Range,
};

/// The element's record of the composition: the marked text GPUI gave it
/// last, and the input method request its last paint saw.
#[derive(Default)]
pub(super) struct Marked {
    text: RefCell<Option<String>>,
    seen: Cell<Option<Field>>,
}

impl Marked {
    fn mark(&self, text: &str) -> Ime {
        *self.text.borrow_mut() = Some(text.to_owned());
        Ime::Marked(text.to_owned())
    }

    /// A commit of `text`; of nothing, over marked text, a cancel.
    fn commit(&self, text: &str) -> Option<Ime> {
        let open = self.text.borrow_mut().take().is_some();
        if text.is_empty() {
            open.then_some(Ime::Cancel)
        } else {
            Some(Ime::Commit(text.to_owned()))
        }
    }

    fn unmark(&self) -> Option<Ime> {
        self.text.borrow_mut().take().map(|_| Ime::Unmark)
    }

    /// The record ends: the page's input was reset or the page dismissed
    /// its input method.
    pub(super) fn forget(&self) {
        self.text.borrow_mut().take();
    }

    /// The marked text's range, in UTF-16 units, as GPUI counts.
    fn range(&self) -> Option<Range<usize>> {
        self.text
            .borrow()
            .as_ref()
            .map(|text| 0..text.encode_utf16().count())
    }

    fn text_in(&self, range: Range<usize>) -> Option<String> {
        let text = self.text.borrow();
        let units: Vec<u16> = text.as_ref()?.encode_utf16().collect();
        let range = range.start.min(units.len())..range.end.min(units.len());
        String::from_utf16(units.get(range)?).ok()
    }
}

/// Request serials identify fields within one native page, not across pages.
#[derive(Clone, Copy, PartialEq)]
struct Field {
    page: PageId,
    request: Request,
}

/// GPUI's input handler for one frame of the element.
struct PageInput {
    state: WebState,
    field: Field,
    area: Bounds<Pixels>,
}

impl WebState {
    fn field(&self) -> Option<Field> {
        let page = self.0.page.borrow();
        let page = page.as_deref()?;
        Some(Field {
            page: page.id(),
            request: page.input_method()?,
        })
    }

    /// Registers the element's input handler, in its paint at `origin` and
    /// the image's `scale`, while the page has the keyboard and asks for an
    /// input method; a page that dismissed it ends the element's record.
    pub(super) fn listen_ime(
        &self,
        origin: Point<Pixels>,
        scale: f32,
        window: &mut Window,
        cx: &App,
    ) {
        let field = self.field();
        // Do not carry a mark to another field, even across a single paint.
        if self.0.marked.seen.replace(field) != field {
            self.0.marked.forget();
        }
        let Some(field) = field else { return };
        let focus = self.0.focus.borrow().clone();
        if let Some(focus) = focus.filter(|_| self.focused(window)) {
            let area = ime::window_bounds(field.request.position, origin, scale);
            let state = self.clone();
            window.handle_input(&focus, PageInput { state, field, area }, cx);
        }
    }
}

impl PageInput {
    fn current(&self) -> bool {
        self.state.field() == Some(self.field)
    }

    fn compose(
        &self,
        window: &mut Window,
        bytes: usize,
        make: impl FnOnce(&Marked) -> Option<Ime>,
    ) {
        if !self.current() || !ime::text_to_page(self.state.focused(window)) {
            return;
        }
        let oversized = bytes > ime::TEXT;
        if oversized {
            self.state.fail(&Error::LongComposition { max: ime::TEXT });
            self.state.schedule(window);
        }
        if !self.state.send(window, |page| {
            let marked = &self.state.0.marked;
            if oversized {
                // End the engine's mark after earlier input, not with a new focus epoch.
                marked.forget();
                return page.ime(self.field.request.serial, Ime::Unmark);
            }
            match make(marked) {
                Some(ime) => page.ime(self.field.request.serial, ime),
                None => Ok(()),
            }
        }) {
            self.state.reset_input(window);
        }
    }
}

/// For the frame callback: whether the input method the page asks for
/// changed since the element's last paint, which registers the handler.
pub(super) fn request_changed(state: &WebState) -> bool {
    state.field() != state.0.marked.seen.get()
}

impl gpui::InputHandler for PageInput {
    /// The caret at the end of the marked text: the element does not know
    /// the field's text.
    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut App,
    ) -> Option<UTF16Selection> {
        if !self.current() {
            return None;
        }
        let end = self.state.0.marked.range().map_or(0, |range| range.end);
        Some(UTF16Selection {
            range: end..end,
            reversed: false,
        })
    }

    fn marked_text_range(&mut self, _: &mut Window, _: &mut App) -> Option<Range<usize>> {
        if !self.current() {
            return None;
        }
        self.state.0.marked.range()
    }

    fn text_for_range(
        &mut self,
        range: Range<usize>,
        _: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut App,
    ) -> Option<String> {
        if !self.current() {
            return None;
        }
        self.state.0.marked.text_in(range)
    }

    fn replace_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        window: &mut Window,
        _: &mut App,
    ) {
        self.compose(window, text.len(), |marked| marked.commit(text));
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        _: Option<Range<usize>>,
        window: &mut Window,
        _: &mut App,
    ) {
        self.compose(window, text.len(), |marked| Some(marked.mark(text)));
    }

    fn unmark_text(&mut self, window: &mut Window, _: &mut App) {
        self.compose(window, 0, Marked::unmark);
    }

    fn accepts_text_input(&mut self, window: &mut Window, _: &mut App) -> bool {
        self.current() && self.state.focused(window)
    }

    fn bounds_for_range(
        &mut self,
        _: Range<usize>,
        _: &mut Window,
        _: &mut App,
    ) -> Option<Bounds<Pixels>> {
        self.current().then_some(self.area)
    }

    fn character_index_for_point(
        &mut self,
        _: Point<Pixels>,
        _: &mut Window,
        _: &mut App,
    ) -> Option<usize> {
        None
    }
}

#[cfg(test)]
impl WebState {
    /// The handler the element registers in its paint, for the tests that
    /// call it as GPUI's platform does.
    pub(super) fn input_handler(&self, area: Bounds<Pixels>) -> impl gpui::InputHandler {
        PageInput {
            state: self.clone(),
            field: self.0.marked.seen.get().expect("a painted input request"),
            area,
        }
    }
}
