//! The UI's input to a page: the keys and buttons through the command
//! queue, in order; the pointer's moves and wheel turns through the page's
//! slot ([`Waiting`]), which never fills; the keyboard's focus through the
//! page's focus slot ([`Keyboard`]), which never fills either.
//!
//! Rule (F1): a key, a button, a leave or a change
//! of the keys held goes after the move and the wheel turn that wait, so
//! Servo hears them in the order the user made them within one batch: what
//! waits in the slot goes into the queue first. Across batches the order is not total: a newer move or
//! wheel turn the engine takes from the slot at the end of a turn can reach
//! Servo before older queued keys of the next turn, and a move goes before
//! a wheel turn that came first. A move or a wheel turn of the page with
//! the keyboard carries the keys held as it came, so Servo's set is
//! settled before it whatever that order.
//!
//! Each input carries the focus epoch it was sent in: the engine drops what
//! is older than the page's last reset ([`Page::focus`], [`Page::reset`]).
use super::{
    Command, Error, Input, Keyboard, Page, Shared,
    clipboard::{AppClipboard, Pressed},
    lock,
};
use crate::web::input::{
    ime::{Composition, Ime, Request},
    keys::Identity,
    pointer::Waiting,
};
use servo::{
    DevicePoint, InputEvent, KeyboardEvent, Modifiers, MouseMoveEvent, WebViewPoint, WheelDelta,
    WheelEvent,
};

/// A change of what the page holds, in one command.
#[derive(Clone, Copy, Debug)]
pub(super) enum Held {
    /// The modifier keys held now, for the page with the keyboard, and
    /// those the app owns ([`Page::own`]).
    Now { held: Modifiers, owned: Modifiers },
    /// Rule (R2): the page's keys and modifier keys go up, not its presses.
    Keys,
    /// Rule (review 7 minor): the page's presses end, each where a reset's
    /// release lands, at the surface's corner farthest from its press (on a
    /// tiny surface still within click distance); not its keys.
    Presses,
}

/// A key GPUI replayed after its chord failed: its down and up, the
/// identity the element pairs them by, the keys held as it went down, the
/// keys held now, the focus epoch, the keys the app owns ([`Page::own`]),
/// and the clipboard grant of a paste, copy or cut key.
pub(super) struct Replay {
    pub(super) down: InputEvent,
    pub(super) up: InputEvent,
    pub(super) key: Identity,
    pub(super) then: Modifiers,
    pub(super) now: Modifiers,
    pub(super) epoch: u64,
    pub(super) owned: Modifiers,
    pub(super) pressed: Option<Pressed>,
}

impl Page {
    /// The focus epoch input is sent in now.
    fn epoch(&self) -> u64 {
        lock(&self.shared.keyboard).epoch
    }

    /// Queues `event`, after what waits in the pointer's slot. A full queue
    /// refuses it with [`Error::Busy`]; what waited stays for the engine's
    /// next turn.
    pub fn input(&self, event: InputEvent, held: Option<Modifiers>) -> Result<(), Error> {
        self.engine.alive()?;
        let epoch = self.epoch();
        self.flush()?;
        self.queue(event, held, None, epoch, self.owned.get(), None)
    }

    /// Queues a key's down or up as [`Page::input`] does, with `identity`,
    /// the physical key the element pairs it by. Rule (F4): the engine
    /// follows the key by this identity, the same the element stores, never
    /// by the event it emits; a key without one is not delivered. Rule
    /// (clipboard grant): a paste, copy or cut key takes the page's
    /// clipboard grant as it leaves the UI ([`super::clipboard`]).
    pub fn key(
        &self,
        event: KeyboardEvent,
        identity: Identity,
        held: Modifiers,
    ) -> Result<(), Error> {
        self.engine.alive()?;
        let epoch = self.epoch();
        self.flush()?;
        let event = InputEvent::Keyboard(event);
        let pressed = self.pressed(&event);
        self.queue(
            event,
            Some(held),
            Some(identity),
            epoch,
            self.owned.get(),
            pressed,
        )
    }

    /// The clipboard grant `event` takes as it leaves the UI now, if it is
    /// a paste, copy or cut key.
    fn pressed(&self, event: &InputEvent) -> Option<Pressed> {
        self.shared
            .clipboard
            .pressed(event, std::time::Instant::now())
    }

    /// Queues what waits in the pointer's slot, the move first; on a full
    /// queue it waits on. Rule (F2, review 10 C): each sample goes, or goes
    /// back, with the modifier keys the app owned as it came, not as they
    /// are now.
    fn flush(&self) -> Result<(), Error> {
        let (moved, turned) = lock(&self.shared.pointer).take();
        if let Some(waiting) = moved {
            let moved =
                InputEvent::MouseMove(MouseMoveEvent::new(WebViewPoint::Device(waiting.point)));
            let (held, owned) = (waiting.held, waiting.owned);
            if let Err(error) = self.queue(moved, held, None, waiting.epoch, owned, None) {
                self.put_back(|slot| {
                    slot.move_to(waiting.point, held, owned, waiting.epoch);
                    if let Some(wheel) = turned {
                        slot.turn(
                            wheel.delta,
                            wheel.point,
                            wheel.held,
                            wheel.owned,
                            wheel.epoch,
                        );
                    }
                });
                return Err(error);
            }
        }
        if let Some(wheel) = turned
            && let Err(error) = self.queue(
                wheel_event(wheel.delta, wheel.point),
                wheel.held,
                None,
                wheel.epoch,
                wheel.owned,
                None,
            )
        {
            self.put_back(|slot| {
                slot.turn(
                    wheel.delta,
                    wheel.point,
                    wheel.held,
                    wheel.owned,
                    wheel.epoch,
                );
            });
            return Err(error);
        }
        Ok(())
    }

    fn queue(
        &self,
        event: InputEvent,
        held: Option<Modifiers>,
        key: Option<Identity>,
        epoch: u64,
        owned: Modifiers,
        pressed: Option<Pressed>,
    ) -> Result<(), Error> {
        self.engine.send(Command::Input(
            self.id,
            Box::new(Input {
                event,
                held,
                epoch,
                key,
                owned,
                pressed,
            }),
        ))
    }

    fn put_back(&self, restore: impl FnOnce(&mut Waiting)) {
        restore(&mut lock(&self.shared.pointer));
    }

    /// The pointer moved to `point`, in the page's device pixels, with
    /// `held`, the keys held for the page with the keyboard (as a wheel turn
    /// carries them), and the modifier keys the app owns now
    /// ([`Page::own`]). Never refused by a full queue: the latest place
    /// waits in the slot.
    pub fn move_to(&self, point: DevicePoint, held: Option<Modifiers>) -> Result<(), Error> {
        self.engine.alive()?;
        let epoch = self.epoch();
        if lock(&self.shared.pointer).move_to(point, held, self.owned.get(), epoch) {
            self.engine.wake.wake()?;
        }
        Ok(())
    }

    /// The wheel turned by `delta` at `point`. Never refused by a full
    /// queue: turns add up in the slot.
    pub fn turn(
        &self,
        delta: WheelDelta,
        point: DevicePoint,
        held: Option<Modifiers>,
    ) -> Result<(), Error> {
        self.engine.alive()?;
        let epoch = self.epoch();
        if lock(&self.shared.pointer).turn(delta, point, held, self.owned.get(), epoch) {
            self.engine.wake.wake()?;
        }
        Ok(())
    }

    /// The modifier keys the window holds, while the page has the keyboard.
    pub fn hold(&self, held: Modifiers) -> Result<(), Error> {
        self.held(Held::Now {
            held,
            owned: self.owned.get(),
        })
    }

    /// Rule (F2, review 9 finding 2): the modifier keys the app owns for
    /// the page from now on, the modifiers that can start one of its
    /// bindings (`crate::web::element`'s input). Servo holds one of them
    /// for the page only on loan from a key, and no pointer event may see
    /// it. Each queued command carries them, and so does each move and wheel
    /// turn in the slot (review 10 C), so the engine applies each set of
    /// keys held with the subset that came with it, in the order it applies
    /// the sets; nothing is sent, and nothing can be refused.
    pub fn own(&self, owned: Modifiers) {
        self.owned.set(owned);
    }

    /// The page's keys and modifier keys go up in Servo, not its presses
    /// (R2).
    pub fn release_keys(&self) -> Result<(), Error> {
        self.held(Held::Keys)
    }

    /// The page's presses end in Servo, not its keys: each release lands
    /// as a reset's does, at the surface's corner farthest from its press,
    /// which on a tiny surface can still be within click distance.
    pub fn lift(&self) -> Result<(), Error> {
        self.held(Held::Presses)
    }

    /// Rule (F1): older pointer input never brings back a released
    /// modifier: the move and the wheel turn that wait in the slot, which
    /// carry the keys held as they came, go into the queue before the
    /// change. A full queue refuses the change, what waited stays, and the
    /// element resets the page.
    fn held(&self, held: Held) -> Result<(), Error> {
        self.engine.alive()?;
        let epoch = self.epoch();
        self.flush()?;
        self.engine.send(Command::Held(self.id, held, epoch))
    }

    /// A key GPUI replayed after its chord failed, maybe after it went up.
    /// Rule (M1, M5): its down and up go in one command or not at all, with
    /// `then`, the keys held as it went down; then the engine brings
    /// Servo's set to `now`, the keys held now, in the same turn.
    pub fn replay(
        &self,
        down: KeyboardEvent,
        up: KeyboardEvent,
        key: Identity,
        then: Modifiers,
        now: Modifiers,
    ) -> Result<(), Error> {
        self.engine.alive()?;
        let epoch = self.epoch();
        self.flush()?;
        let down = InputEvent::Keyboard(down);
        let pressed = self.pressed(&down);
        self.engine.send(Command::Replay(
            self.id,
            Box::new(Replay {
                down,
                up: InputEvent::Keyboard(up),
                key,
                then,
                now,
                epoch,
                owned: self.owned.get(),
                pressed,
            }),
        ))
    }

    /// Composed text from the element's input handler
    /// ([`crate::web::input::ime`]), after what waits in the pointer's slot,
    /// in the focus epoch it is sent in: a reset drops it with the other
    /// input of its epoch, and ends the composition Servo has open itself.
    /// A full queue refuses it with [`Error::Busy`].
    pub fn ime(&self, serial: u64, ime: Ime) -> Result<(), Error> {
        self.engine.alive()?;
        let epoch = self.epoch();
        self.flush()?;
        self.engine.send(Command::Ime {
            id: self.id,
            serial,
            ime: Box::new(ime),
            epoch,
        })
    }

    /// The input method the page asks for now, if it asks for one.
    pub fn input_method(&self) -> Option<Request> {
        *lock(&self.shared.ime)
    }

    /// The UI's turn of the page's clipboard
    /// ([`super::clipboard::Waiting::serve`]): for a page that `serves`
    /// (shown, with the keyboard, in the active window), what it asked is
    /// done with `clipboard`. An answer wakes the engine without waiting for
    /// queue space. The system clipboard read itself can block the UI.
    pub fn serve_clipboard(&self, serves: bool, clipboard: &mut impl AppClipboard) {
        let now = std::time::Instant::now();
        if self.shared.clipboard.serve(serves, now, clipboard) {
            let _ = self.engine.wake.wake();
        }
    }

    /// Rule (clipboard end): every clipboard grant of the page
    /// ends now, on the UI's side: the page lost the keyboard, also as its
    /// window stopped being the active one. The engine ends its side as it
    /// applies the focus change.
    pub fn revoke_clipboard(&self) {
        self.shared.clipboard.revoke();
    }

    /// The page got or lost the keyboard, or its element left the window.
    /// Rule (B1): a focus change, and the release it brings, never depends
    /// on a place in the queue: it is a reset with a new epoch in the
    /// page's focus slot, and a wake. At its next turn the engine releases
    /// in Servo the keys, modifiers and buttons the page held, then sets
    /// its focus, and drops the input sent before it, in the queue and in
    /// the pointer's slot. Only a gone engine refuses it.
    pub fn focus(&self, focused: bool) -> Result<(), Error> {
        self.publish(Some(focused))
    }

    /// Rule (M1): the release of what the page holds never depends on the
    /// queue. When the queue refused a release (a key's or a button's up,
    /// or the keys held), the element publishes this reset in its place: a
    /// new epoch as for a focus change, with the focus kept. Only a gone
    /// engine refuses it.
    pub fn reset(&self) -> Result<(), Error> {
        self.publish(None)
    }

    /// A new focus epoch with `focused`, or the focus kept.
    fn publish(&self, focused: Option<bool>) -> Result<(), Error> {
        self.engine.alive()?;
        let epoch = {
            let mut keyboard = lock(&self.shared.keyboard);
            *keyboard = Keyboard {
                epoch: keyboard.epoch + 1,
                focused: focused.unwrap_or(keyboard.focused),
            };
            keyboard.epoch
        };
        lock(&self.shared.pointer).discard_before(epoch);
        self.engine.wake.wake()
    }

    /// The latest shape the page asks the pointer to have.
    pub fn cursor(&self) -> servo::Cursor {
        *lock(&self.shared.cursor)
    }
}

/// A wheel turn as Servo's event. It carries no keys of its own: the
/// keys held reach Servo's set before it ([`crate::web::input::modifiers`]),
/// and `WheelEvent::new` would turn a Shift turn sideways, which GPUI's X11
/// and Wayland backends already did (a finding of the earlier
/// implementation). Limit (review 9): so under the app's Shift, which the
/// turn does not carry, the page still scrolls sideways.
pub(super) fn wheel_event(delta: WheelDelta, point: DevicePoint) -> InputEvent {
    InputEvent::Wheel(WheelEvent::new(
        delta,
        WebViewPoint::Device(point),
        Modifiers::empty(),
    ))
}

impl Shared {
    pub(super) fn request_input_method(&self, request: Request, composition: &mut Composition) {
        // The new field starts its own composition, even without a dismissal first.
        composition.forget();
        *lock(&self.ime) = Some(request);
        self.notifier.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Engine, Size, tests::unread};
    use super::*;
    use crate::web::input::pointer::{MAX_WHEEL, wheel};

    fn page(engine: &Engine) -> Page {
        engine
            .create_page("about:blank", Size::new(8, 8).unwrap(), 1.0)
            .unwrap()
    }

    fn inputs(received: &crossbeam_channel::Receiver<Command>) -> Vec<servo::InputEvent> {
        received
            .try_iter()
            .filter_map(|command| match command {
                Command::Input(_, input) => Some(input.event),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_fast_pointer_fills_no_queue_and_a_press_goes_after_it() {
        let (engine, received, _woken) = unread(4);
        let page = page(&engine);
        let _create = received.try_recv();
        for x in 0..10_000 {
            page.move_to(DevicePoint::new(x as f32, 0.0), None).unwrap();
            let line = wheel(gpui::ScrollDelta::Lines(gpui::point(0.0, -1.0)), 1.0);
            page.turn(line, DevicePoint::new(1.0, 1.0), None).unwrap();
        }
        assert!(received.is_empty(), "moves and turns wait in the slot");
        let leave = servo::InputEvent::MouseLeftViewport(servo::MouseLeftViewportEvent {
            focus_moving_to_another_iframe: false,
        });
        page.input(leave, None).unwrap();
        let sent = inputs(&received);
        assert!(matches!(sent.as_slice(), [
            servo::InputEvent::MouseMove(moved),
            servo::InputEvent::Wheel(turned),
            servo::InputEvent::MouseLeftViewport(_),
        ] if moved.point == WebViewPoint::Device(DevicePoint::new(9_999.0, 0.0))
            && turned.delta.y == -MAX_WHEEL));
    }

    #[test]
    fn a_key_the_full_queue_refuses_is_an_error_and_what_waited_stays() {
        let (engine, received, _woken) = unread(1);
        let page = page(&engine);
        // The create fills the queue.
        page.move_to(DevicePoint::new(3.0, 4.0), None).unwrap();
        let key = servo::InputEvent::Keyboard(servo::KeyboardEvent::from_state_and_key(
            servo::KeyState::Down,
            servo::Key::Character("a".into()),
        ));
        assert!(matches!(page.input(key, None), Err(Error::Busy)));
        assert_eq!(
            lock(&page.shared.pointer).take().0.map(|moved| moved.point),
            Some(DevicePoint::new(3.0, 4.0))
        );
        assert!(matches!(page.hold(Modifiers::CONTROL), Err(Error::Busy)));
        // A focus change does not need a place in the queue (B1).
        page.focus(true).unwrap();
        assert_eq!(
            *lock(&page.shared.keyboard),
            Keyboard {
                epoch: 1,
                focused: true
            }
        );
        drop(received);
    }
}
