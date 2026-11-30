//! The engine's side of a page's input. [`Router`] decides, without Servo,
//! what reaches which page and in which order; the host hands what it
//! decides to the pages' views ([`apply`]). Rules, each also at its place:
//!
//! - Rule (a), [`crate::web::input::modifiers`]: the keys Servo counts as
//!   held are settled before each event.
//! - Rule (b): each event reaches Servo once ([`deliver`]); a move is kept
//!   for the pointer's shape by the id Servo gave it
//!   ([`crate::web::input::cursor`]).
//! - Focus (B1): a page's focus comes from its slot, never the queue. Each
//!   new focus epoch is a reset: what the page holds in Servo (keys,
//!   modifiers, buttons) goes up first, then the focus changes, or stays
//!   for a reset that keeps it (M1). Input sent in an older epoch than the
//!   page's latest published one is dropped, from the queue and from the
//!   pointer's slot (M2).
//! - Buttons (B2, B6), [`crate::web::input::buttons`]: a press ends on the
//!   page that got it, a release goes only there, and another page's
//!   pointer input waits for the end of the press.
//! - Held keys (B4, F4): a key is followed by the identity the element
//!   sent with it; a key down that cannot be tracked, and a key up without
//!   its delivered down, are not delivered.
//! - Rule (F2, review 9): no pointer event sees a modifier key the app
//!   owns, also a release the router makes itself ([`Router::end`]) and a
//!   pointer event that comes without the keys held ([`Router::unowned`]).
//!   Rule (review 10 C): the router's record of the app's modifier keys
//!   changes only with a set of keys held it applies, a command's or a
//!   pointer sample's, so it is the record of the set Servo holds.
//! - Composition ([`crate::web::input::ime`]): composed text goes
//!   in its focus epoch, as a key does; every reset, and a close, ends the
//!   composition Servo has open first ([`Out::EndComposition`]), before the
//!   presses, the keys and the focus change.
//! - Clipboard: a paste, copy or cut key's grant is noted with
//!   the id Servo gives that key's event, not a modifier key sent ahead of
//!   it ([`super::super::clipboard`]).
use super::{Host, View, lock};
use crate::web::{
    engine::{
        Input, PageId, Shared,
        clipboard::{self, Pressed},
        input::{Held, Replay, wheel_event},
    },
    input::{
        buttons::{HeldButtons, Surface, release_point},
        ime::Ime,
        keys::Identity,
        modifiers::{self, HeldKeys},
        pointer::{Moved, Wheel},
    },
};
use servo::{
    InputEvent, Modifiers, MouseButtonAction, MouseButtonEvent, MouseMoveEvent, WebViewPoint,
};
use std::collections::HashMap;

/// What the router decides: an event for a page's view, its focus,
/// composed text, or the end of the composition Servo has open for it.
#[derive(Debug)]
pub(in crate::web::engine) enum Out {
    Event(PageId, InputEvent),
    Focus(PageId, bool),
    Ime(PageId, Ime),
    EndComposition(PageId),
}

/// What the router keeps of one page: the focus epoch it applied last, its
/// surface, where a release that ends a press lands, and the modifier keys
/// the app owns for it, as they came with the latest set of keys held it
/// applied ([`Router::own`]).
struct Seen {
    epoch: u64,
    surface: Surface,
    owned: Modifiers,
}

/// The input state of all pages, as one Servo holds it.
#[derive(Default)]
pub(in crate::web::engine) struct Router {
    keys: HeldKeys,
    buttons: HeldButtons,
    pages: HashMap<PageId, Seen>,
}

impl Router {
    /// A page the engine made, at focus epoch 0 (not focused).
    pub(in crate::web::engine) fn add(&mut self, id: PageId, surface: Surface) {
        self.pages.insert(
            id,
            Seen {
                epoch: 0,
                surface,
                owned: Modifiers::empty(),
            },
        );
    }

    /// The page's surface has a new size or scale.
    pub(super) fn resized(&mut self, id: PageId, width: u32, height: u32, scale: f32) {
        if let Some(seen) = self.pages.get_mut(&id) {
            seen.surface = Surface {
                width,
                height,
                scale,
                ..seen.surface
            };
        }
    }

    pub(super) fn zoomed(&mut self, id: PageId, zoom: f32) {
        if let Some(seen) = self.pages.get_mut(&id) {
            seen.surface.zoom = zoom;
        }
    }

    /// Applies the page's focus slot if it changed since. Rule (B1): a
    /// reset releases in Servo what the page holds before its focus
    /// changes, whether the page gains or loses the keyboard.
    pub(in crate::web::engine) fn sync(
        &mut self,
        id: PageId,
        shared: &Shared,
        out: &mut impl FnMut(Out),
    ) {
        let keyboard = *lock(&shared.keyboard);
        let Some(seen) = self.pages.get_mut(&id) else {
            return;
        };
        if keyboard.epoch == seen.epoch {
            return;
        }
        seen.epoch = keyboard.epoch;
        self.release(id, out);
        out(Out::Focus(id, keyboard.focused));
    }

    /// Whether input sent in `epoch` may reach the page now. Rule (M2):
    /// input is compared with the latest epoch the UI published for its
    /// page, read as the input is delivered, and a newer reset applies
    /// first; input older than it is dropped. The slot's lock is let go
    /// before Servo is called.
    fn current(
        &mut self,
        id: PageId,
        epoch: u64,
        shared: &Shared,
        out: &mut impl FnMut(Out),
    ) -> bool {
        self.sync(id, shared, out);
        let current = self.pages.get(&id).is_some_and(|seen| seen.epoch == epoch);
        if !current {
            tracing::trace!(?id, "Dropped a page's input from before its focus changed");
        }
        current
    }

    pub(in crate::web::engine) fn input(
        &mut self,
        id: PageId,
        input: Input,
        shared: &Shared,
        out: &mut impl FnMut(Out),
    ) {
        let Input {
            event,
            held,
            epoch,
            key,
            owned,
            pressed: _,
        } = input;
        if self.current(id, epoch, shared, out) {
            if held.is_some() {
                self.own(id, owned);
            }
            self.deliver(id, event, held, key.as_ref(), out);
        }
    }

    pub(in crate::web::engine) fn hold(
        &mut self,
        id: PageId,
        held: Held,
        epoch: u64,
        shared: &Shared,
        out: &mut impl FnMut(Out),
    ) {
        if !self.current(id, epoch, shared, out) {
            return;
        }
        let send = |page: PageId, event: InputEvent| out(Out::Event(page, event));
        match held {
            Held::Now { held, owned } => {
                self.own(id, owned);
                self.keys.settle(id, held, send);
            }
            Held::Keys => self.keys.release(id, send),
            // Rule (review 7 minor, review 8 E): a release that recovers a
            // lost one lands where a reset's does, at the surface's corner
            // farthest from its press; on a surface too small for that (a
            // 1 by 1 page has only the press point) it can still click.
            Held::Presses => self.lift(id, None, out),
        }
    }

    /// Rule (M1, M5): a replayed key's down and up in one turn, with the
    /// keys held as it went down; then Servo's set becomes the keys held
    /// now, so a key released meanwhile is not held after it.
    pub(in crate::web::engine) fn replay(
        &mut self,
        id: PageId,
        replay: Replay,
        shared: &Shared,
        out: &mut impl FnMut(Out),
    ) {
        let Replay {
            down,
            up,
            key,
            then,
            now,
            epoch,
            owned,
            pressed: _,
        } = replay;
        if !self.current(id, epoch, shared, out) {
            return;
        }
        self.own(id, owned);
        self.deliver(id, down, Some(then), Some(&key), out);
        self.deliver(id, up, Some(then), Some(&key), out);
        self.keys
            .settle(id, now, |page, event| out(Out::Event(page, event)));
    }

    /// Composed text sent in `epoch`, when it is the page's current one:
    /// a reset since drops it, as it drops a key (M2), and ended the
    /// composition Servo had open itself ([`Self::release`]).
    pub(in crate::web::engine) fn ime(
        &mut self,
        id: PageId,
        serial: u64,
        ime: Ime,
        epoch: u64,
        shared: &Shared,
        out: &mut impl FnMut(Out),
    ) {
        // A field can lose focus while its text waits in the same page epoch.
        if self.current(id, epoch, shared, out)
            && lock(&shared.ime).is_some_and(|request| request.serial == serial)
        {
            out(Out::Ime(id, ime));
        }
    }

    /// What waited in the page's pointer slot: the move first. Rule (F2,
    /// review 10 C): a sample that brings the keys held brings the modifier
    /// keys the app owned with them, and both apply together.
    pub(in crate::web::engine) fn pointer(
        &mut self,
        id: PageId,
        (moved, turned): (Option<Moved>, Option<Wheel>),
        shared: &Shared,
        out: &mut impl FnMut(Out),
    ) {
        if let Some(moved) = moved
            && self.current(id, moved.epoch, shared, out)
        {
            if moved.held.is_some() {
                self.own(id, moved.owned);
            }
            let event =
                InputEvent::MouseMove(MouseMoveEvent::new(WebViewPoint::Device(moved.point)));
            self.deliver(id, event, moved.held, None, out);
        }
        if let Some(wheel) = turned
            && self.current(id, wheel.epoch, shared, out)
        {
            if wheel.held.is_some() {
                self.own(id, wheel.owned);
            }
            let event = wheel_event(wheel.delta, wheel.point);
            self.deliver(id, event, wheel.held, None, out);
        }
    }

    /// The page closes: what it holds goes up first, as Servo keeps it for
    /// every other page.
    pub(super) fn close(&mut self, id: PageId, out: &mut impl FnMut(Out)) {
        self.release(id, out);
        self.pages.remove(&id);
    }

    /// The keys the engine counts as down, for the tests.
    #[cfg(test)]
    pub(in crate::web::engine) fn keys_down(&self) -> usize {
        self.keys.down()
    }

    /// Ends the page's composition as it is and its presses,
    /// then releases its keys and modifiers.
    fn release(&mut self, id: PageId, out: &mut impl FnMut(Out)) {
        out(Out::EndComposition(id));
        self.lift(id, None, out);
        self.keys
            .release(id, |page, event| out(Out::Event(page, event)));
    }

    /// Ends the page's presses, and only them. Each release lands on the
    /// page's surface or, with `within` (device pixels from its corner), on
    /// the part of it inside that too. Rule (M3b, R4): before a size the app
    /// asked for (`Host::prepare`, for the presses still tracked there),
    /// `within` is the new size, so the release lies in the overlap of the
    /// extent the router applied last and the new one; that
    /// is the extent asked for, not proof of the scene Servo hit-tests.
    pub(super) fn lift(
        &mut self,
        id: PageId,
        within: Option<(u32, u32)>,
        out: &mut impl FnMut(Out),
    ) {
        let ended = self.buttons.release(id);
        let ended = ended.into_iter().map(|(button, down)| (id, button, down));
        self.end(ended.collect(), within, out);
    }

    /// The release of each press of `ended` (its page, its button, where it
    /// went down) that the router ends itself: at a reset, a blur, a close
    /// or a lift ([`Self::lift`]), and before a press ([`Self::buttons`]).
    /// Each lands at [`release_point`] on its page's surface, and inside
    /// `within` too when given. Rule (F2, review 9 finding 2): Servo stamps
    /// its one set of held keys on each, so the modifier keys the app owns
    /// go up in Servo before the first ([`Self::unowned`]).
    fn end(
        &mut self,
        ended: Vec<(PageId, servo::MouseButton, servo::DevicePoint)>,
        within: Option<(u32, u32)>,
        out: &mut impl FnMut(Out),
    ) {
        if ended.is_empty() {
            return;
        }
        self.unowned(out);
        for (page, button, down) in ended {
            let surface = self.surface(page);
            let surface = within.map_or(surface, |(width, height)| Surface {
                width: surface.width.min(width),
                height: surface.height.min(height),
                ..surface
            });
            let point = release_point(down, None, surface);
            out(Out::Event(
                page,
                button_event(MouseButtonAction::Up, button, point),
            ));
        }
    }

    /// The modifier keys the app owns for `id`, as they came with the set
    /// of keys held the router applies now, a queued command's or a pointer
    /// sample's (review 10 C): they follow the order the router applies
    /// those sets in, as Servo's set does. An input without the keys held
    /// leaves the record of the set Servo holds.
    fn own(&mut self, id: PageId, owned: Modifiers) {
        if let Some(seen) = self.pages.get_mut(&id) {
            seen.owned = owned;
        }
    }

    /// Rule (F2, review 9 finding 2): Servo's set without the modifier keys
    /// the app owns for the page it is for ([`HeldKeys::owner`]). Servo
    /// holds one of them only on loan from a key down; the page sees it go
    /// up here, and the next key lends it again. The other keys and
    /// modifiers stay; nothing is sent when Servo holds none of them, so a
    /// release and press of a modifier happens only with a loan.
    fn unowned(&mut self, out: &mut impl FnMut(Out)) {
        let owned = self
            .keys
            .owner()
            .and_then(|owner| self.pages.get(&owner))
            .map_or(Modifiers::empty(), |seen| seen.owned);
        self.keys
            .disown(owned, |page, event| out(Out::Event(page, event)));
    }

    fn surface(&self, id: PageId) -> Surface {
        self.pages.get(&id).map_or(
            Surface {
                width: 1,
                height: 1,
                scale: 1.0,
                zoom: 1.0,
            },
            |seen| seen.surface,
        )
    }

    /// One event for the page, a key of `key` or another event: what
    /// Servo's held keys and buttons need first, then the event, or nothing
    /// when a rule refuses it.
    fn deliver(
        &mut self,
        id: PageId,
        event: InputEvent,
        held: Option<Modifiers>,
        key: Option<&Identity>,
        out: &mut impl FnMut(Out),
    ) {
        // Rule (B4): never deliver a down the engine cannot release, nor a
        // release whose down the page did not get.
        if !self.keys.admits(id, &event, key) {
            tracing::trace!(?id, "Refused a page's key the engine cannot follow");
            return;
        }
        let Some(event) = self.buttons(id, event, out) else {
            return;
        };
        self.keys.before(id, held, &event, key, |page, event| {
            out(Out::Event(page, event))
        });
        // Rule (F2, review 9 finding 2): a pointer event of the page with
        // the keyboard can come without the keys held (the element sends
        // none once its focus left, before the blur reaches the engine), and
        // none is no proof of an empty set: it takes no modifier key the app
        // owns, by the record of the set Servo holds (review 10 C).
        if held.is_none() && modifiers::pointer(&event) {
            self.unowned(out);
        }
        out(Out::Event(id, event));
    }

    /// Rule (B2): the event as the pressed buttons let it reach the page,
    /// after the presses it ends; none when it may not.
    fn buttons(
        &mut self,
        id: PageId,
        event: InputEvent,
        out: &mut impl FnMut(Out),
    ) -> Option<InputEvent> {
        match &event {
            InputEvent::MouseButton(press) if press.action == MouseButtonAction::Down => {
                let ended = self.buttons.before_press(id, press.button);
                self.end(ended, None, out);
                if !self.buttons.admits(id) {
                    return None;
                }
                let point = device(press.point);
                self.buttons.pressed(id, press.button, point);
                Some(event)
            }
            InputEvent::MouseButton(release) => {
                let down = self.buttons.released(id, release.button)?;
                let point = release_point(down, Some(device(release.point)), self.surface(id));
                Some(button_event(MouseButtonAction::Up, release.button, point))
            }
            InputEvent::MouseMove(_)
            | InputEvent::MouseLeftViewport(_)
            | InputEvent::Touch(_)
            | InputEvent::Wheel(_)
                if self.buttons.held_elsewhere(id) =>
            {
                None
            }
            _ => Some(event),
        }
    }
}

fn device(point: WebViewPoint) -> servo::DevicePoint {
    match point {
        WebViewPoint::Device(point) => point,
        // The element sends device places only.
        WebViewPoint::Page(point) => servo::DevicePoint::new(point.x, point.y),
    }
}

fn button_event(
    action: MouseButtonAction,
    button: servo::MouseButton,
    point: servo::DevicePoint,
) -> InputEvent {
    InputEvent::MouseButton(MouseButtonEvent::new(
        action,
        button,
        WebViewPoint::Device(point),
    ))
}

impl Host {
    pub(super) fn input(&mut self, id: PageId, input: Input) {
        let Self { router, pages, .. } = self;
        let Some(shared) = open(pages, id) else {
            return;
        };
        let pages = &*pages;
        let mut pressed = input.pressed;
        router.input(id, input, &shared, &mut |out| {
            apply_noting(pages, out, &mut pressed);
        });
    }

    pub(super) fn hold(&mut self, id: PageId, held: Held, epoch: u64) {
        let Self { router, pages, .. } = self;
        let Some(shared) = open(pages, id) else {
            return;
        };
        let pages = &*pages;
        router.hold(id, held, epoch, &shared, &mut |out| apply(pages, out));
    }

    pub(super) fn replay(&mut self, id: PageId, replay: Replay) {
        let Self { router, pages, .. } = self;
        let Some(shared) = open(pages, id) else {
            return;
        };
        let pages = &*pages;
        let mut pressed = replay.pressed;
        router.replay(id, replay, &shared, &mut |out| {
            apply_noting(pages, out, &mut pressed);
        });
    }

    pub(super) fn ime(&mut self, id: PageId, serial: u64, ime: Ime, epoch: u64) {
        let Self { router, pages, .. } = self;
        let Some(shared) = open(pages, id) else {
            return;
        };
        let pages = &*pages;
        router.ime(id, serial, ime, epoch, &shared, &mut |out| {
            apply(pages, out)
        });
    }

    /// Applies each open page's focus slot (B1), at each turn: a focus
    /// change needs no command and no later input to take effect.
    pub(super) fn focus(&mut self) {
        let Self { router, pages, .. } = self;
        let pages = &*pages;
        for (id, page) in pages {
            if !page.shared.mailbox.is_closed() {
                router.sync(*id, &page.shared, &mut |out| apply(pages, out));
            }
        }
    }

    /// Rule (M3b): ends the presses of a page the UI has not closed, before
    /// the app changes what it shows (`within`: the new size), while the
    /// scene Servo shows still exists: Servo hit-tests each release against
    /// it at once (`WebView::notify_input_event`).
    pub(super) fn lift(&mut self, id: PageId, within: Option<(u32, u32)>) {
        let Self { router, pages, .. } = self;
        if open(pages, id).is_none() {
            return;
        }
        let pages = &*pages;
        router.lift(id, within, &mut |out| apply(pages, out));
    }

    /// Drops the page: what it holds goes up first, as Servo keeps it for
    /// every other page.
    pub(super) fn close(&mut self, id: PageId) {
        let Self { router, pages, .. } = self;
        {
            let pages = &*pages;
            router.close(id, &mut |out| apply(pages, out));
        }
        drop(pages.remove(&id));
    }

    /// Sends each open page the move and the wheel turn that wait in its
    /// slot: the move first.
    pub(super) fn pointer(&mut self) {
        let Self { router, pages, .. } = self;
        let pages = &*pages;
        for (id, page) in pages {
            if page.shared.mailbox.is_closed() {
                continue;
            }
            let waiting = lock(&page.shared.pointer).take();
            router.pointer(*id, waiting, &page.shared, &mut |out| apply(pages, out));
        }
    }
}

/// The shared state of `id`, a page the UI has not closed.
fn open(pages: &HashMap<PageId, View>, id: PageId) -> Option<std::sync::Arc<Shared>> {
    pages
        .get(&id)
        .filter(|page| !page.shared.mailbox.is_closed())
        .map(|page| page.shared.clone())
}

/// Hands what the router decided to the page's view.
fn apply(pages: &HashMap<PageId, View>, out: Out) {
    apply_noting(pages, out, &mut None);
}

/// [`apply`], noting `pressed`, a key's clipboard grant, with the id Servo
/// gives that key's event (rule (grant)).
fn apply_noting(pages: &HashMap<PageId, View>, out: Out, pressed: &mut Option<Pressed>) {
    match out {
        Out::Event(id, event) => deliver(pages, id, event, pressed),
        Out::Focus(id, focused) => {
            if let Some(page) = pages.get(&id) {
                // Rule (end): a page that loses the keyboard loses its
                // clipboard grants.
                page.state.clipboard.focused(focused);
                page.view.set_focused(focused);
            }
        }
        Out::Ime(id, ime) => {
            if let Some(page) = pages.get(&id) {
                let events = page.state.composition.borrow_mut().apply(ime);
                for event in events {
                    page.view.notify_input_event(InputEvent::Ime(event));
                }
            }
        }
        Out::EndComposition(id) => {
            if let Some(page) = pages.get(&id) {
                page.end_composition();
            }
        }
    }
}

/// Hands `event` to the page's view, once. A move is kept for the pointer's
/// shape by the id Servo gave it, and the key that takes `pressed` for the
/// clipboard by its own.
fn deliver(
    pages: &HashMap<PageId, View>,
    id: PageId,
    event: InputEvent,
    pressed: &mut Option<Pressed>,
) {
    let Some(page) = pages.get(&id) else {
        return;
    };
    let moved = matches!(event, InputEvent::MouseMove(_));
    let grant = (pressed.is_some() && clipboard::takes_grant(&event))
        .then(|| pressed.take())
        .flatten();
    let event_id = page.view.notify_input_event(event);
    if moved {
        page.state.pointer.borrow_mut().moved(event_id);
    }
    if grant.is_some() {
        page.state
            .clipboard
            .input(grant, event_id, std::time::Instant::now());
    }
}

#[cfg(test)]
mod tests;
