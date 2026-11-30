//! The element's pointer listeners: presses, releases, moves and wheel
//! turns over the page, and the page's hold on GPUI's pointer capture. The
//! rules are in the parent module ([`super`]): one pointer target (B6), the
//! release of a press wherever it goes (M3, F5), the wheel after typing
//! (c), and no modifier of the app's with a pointer event (F2, review 8 B).
use super::super::state::WebState;
use super::without;
use crate::web::{
    engine::Page,
    input::{keys, pointer},
};
use gpui::{
    Bounds, DispatchPhase, Hitbox, HitboxId, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels,
    Point, ScrollWheelEvent, Window,
};
use servo::{
    InputEvent, MouseButtonAction, MouseButtonEvent, MouseLeftViewportEvent, WebViewPoint,
};
use std::cell::Cell;

/// The page's hold on GPUI's pointer capture while it holds a press (F5).
#[derive(Clone, Copy, Debug, Default)]
pub(in crate::web::element) enum Capture {
    #[default]
    Free,
    /// GPUI's pointer is captured for the page's hitbox of this id.
    Held(HitboxId),
    /// The page saw a release while it holds another press: GPUI drops the
    /// capture after that release, and the page takes it again at its next
    /// pointer event. Taking it again ends no press; that event can (a
    /// move that reports no button, a release of the remaining button).
    Seen,
}

thread_local! {
    /// Rule (B6): the frontmost page under the pointer for the event being
    /// dispatched, and where the event is. GPUI's capture phase runs the
    /// window's mouse listeners from back to front, the bubble phase from
    /// front to back (`dispatch_mouse_event`); each page under the pointer
    /// claims the event in the capture phase, so the last claim is the
    /// frontmost page's, and in the bubble phase only that page acts. The
    /// pane's own listener still runs: nothing stops the event.
    static FRONT: Cell<Option<(u64, Point<Pixels>)>> = const { Cell::new(None) };
}

/// In the capture phase: `serial` claims the event at `at` when it is under
/// the pointer, and gives up a claim of its own from an earlier event.
fn claim(serial: u64, at: Point<Pixels>, under: bool) {
    FRONT.with(|front| {
        if under {
            front.set(Some((serial, at)));
        } else if front.get().is_some_and(|(claimed, _)| claimed == serial) {
            front.set(None);
        }
    });
}

/// In the bubble phase: whether `serial` is the frontmost page at `at`.
fn is_front(serial: u64, at: Point<Pixels>) -> bool {
    FRONT.with(|front| front.get() == Some((serial, at)))
}

/// Rule (R3, review 8 C): whether a new press is over `hitbox`, by the
/// hit test GPUI made once for the event (`dispatch_mouse_event`), read
/// once per page in the capture phase: no frame walk of its own. GPUI
/// counts the hitbox that holds the pointer capture as hovered wherever the
/// pointer is (`HitboxId::is_hovered`), so the capture alone is no hit:
/// the page's own capture is set aside for the read and put back, which
/// runs no callback. The read is GPUI's list of the hitboxes under the
/// pointer, up to the first that blocks it. Limit (review 9, cost): that
/// list has no cap of its own (`HitboxId::hit_test`,
/// `vendor/gpui-pre/src/window.rs`), and a press reads it once for each
/// page whose image is under it; GPUI reads the same list for hover.
fn pressed_over(hitbox: &Hitbox, window: &mut Window) -> bool {
    let captured = window.captured_hitbox() == Some(hitbox.id);
    if captured {
        window.release_pointer();
    }
    let over = hitbox.is_hovered(window);
    if captured {
        window.capture_pointer(hitbox.id);
    }
    over
}

/// Where the page takes new presses and wheel turns: the image it shows,
/// and the scale that image was drawn at.
#[derive(Clone, Copy)]
pub(in crate::web::element) struct Shown {
    pub(in crate::web::element) area: Bounds<Pixels>,
    pub(in crate::web::element) scale: f32,
}

impl WebState {
    /// Rule (F5, review 6 minor): ends the page's pointer presses, not its
    /// keys, in one command; a refused one resets the page (M1). Rule
    /// (review 7 minor, review 8 E): each release that recovers a lost or
    /// hidden up lands where a reset's release lands, not at the pointer:
    /// at the surface's corner farthest from its press
    /// (`crate::web::input::buttons::release_point`). On a surface whose
    /// farthest corner is within click distance of the press (a 1 by 1 page
    /// has only the press point) it can still make a click. Rule (F2,
    /// review 8 B): it carries no modifier of the app's: a modifier a key
    /// down lent the page goes up in Servo first.
    fn lift(&self, window: &mut Window) {
        self.0.capture.set(Capture::Free);
        if std::mem::take(&mut *self.0.pressed.borrow_mut()).is_empty() {
            return;
        }
        if self.0.lent.get() != gpui::Modifiers::default() {
            let held = keys::held(self.pointer_held(window.modifiers()));
            if !self.send_release(window, |page| page.hold(held)) {
                return;
            }
        }
        self.send_release(window, Page::lift);
    }

    /// Rule (F5): the page that owns a press learns of its release, or of
    /// the loss of it, whatever another element does with the event. GPUI
    /// stops its capture phase at the first listener that stops the event,
    /// so an element behind the page (an ancestor, or an earlier sibling's
    /// `on_mouse_up_out`) can hide a release from the page; but GPUI drops
    /// its pointer capture after every release, whatever stopped it
    /// (`dispatch_mouse_event`). The page holds the capture while it holds
    /// a press: a capture GPUI dropped after a release the page did not see
    /// is a lost release, and the page's presses end when its next pointer
    /// event finds the capture gone. `hitbox`: the page's hitbox now.
    /// Limits (R3, review 8 F), named in the element's docs too: a hidden
    /// release is found at the page's next pointer event at best, or a
    /// reset ends the presses before it; with neither the button can stay
    /// held in Servo indefinitely, and a key typed meanwhile reaches Servo
    /// with it. A release of another button that the page did not see ends
    /// the presses too (the drag ends early). When the page saw another
    /// button's up first ([`Capture::Seen`]), the next pointer event takes
    /// the capture again with no lift: a release hidden before it stays
    /// unseen, so a wheel turn then leaves the first button down. The rest
    /// of that event can still end a press: a move that reports no button
    /// ends the presses in the same listener, and a release of the
    /// remaining button that the page sees ends its press in the release
    /// listener. [`Capture::Free`] is the page's record only: it does not
    /// prove that GPUI's capture is free (a lift or a reset frees the
    /// record, not `Window::captured_hitbox`).
    fn settle_capture(&self, hitbox: HitboxId, window: &mut Window) {
        match self.0.capture.get() {
            Capture::Free => {}
            Capture::Held(id) if window.captured_hitbox() == Some(id) => {}
            Capture::Seen if !self.0.pressed.borrow().is_empty() => {
                window.capture_pointer(hitbox);
                self.0.capture.set(Capture::Held(hitbox));
            }
            Capture::Seen => self.0.capture.set(Capture::Free),
            Capture::Held(_) => self.lift(window),
        }
    }

    /// Rule (F2, review 8 B): the keys held as the page gets them with a
    /// pointer event (a press, a release, a move, a wheel turn, the pointer
    /// leaving): `held` without any modifier the app owns, also one a key
    /// down lent the page. Servo stamps the set it holds on every event
    /// (its constellation's `active_keyboard_modifiers`), and the engine
    /// brings that set to these keys before the event, so the event takes
    /// the loan back; the next key down lends the modifier again.
    fn pointer_held(&self, held: gpui::Modifiers) -> gpui::Modifiers {
        self.0.lent.set(gpui::Modifiers::default());
        without(held, self.0.lone.get())
    }

    /// Registers the element's pointer listeners, in its paint, for the
    /// element at `area` that shows `shown`. Rule: new presses, moves and
    /// wheel turns count only on the image the page shows now, at the scale
    /// it was drawn at; a release that ends a press goes wherever it is.
    pub(in crate::web::element) fn listen_pointer(
        &self,
        hitbox: &Hitbox,
        area: Bounds<Pixels>,
        shown: Option<Shown>,
        window: &mut Window,
    ) {
        let serial = self.0.serial;
        let scale = shown.map_or(window.scale_factor(), |shown| shown.scale);
        let origin = area.origin;
        let on_image = move |at: &Point<Pixels>| shown.is_some_and(|shown| shown.area.contains(at));
        let (state, over) = (self.clone(), hitbox.clone());
        window.on_mouse_event(move |event: &MouseDownEvent, phase, window, cx| {
            if phase == DispatchPhase::Capture {
                state.settle_capture(over.id, window);
                let under = on_image(&event.position) && pressed_over(&over, window);
                claim(serial, event.position, under);
                return;
            }
            // The capture phase found the frontmost page under the press.
            if !is_front(serial, event.position) {
                // A press elsewhere in the window takes the keyboard back;
                // a press on a page in front of this one moves GPUI's focus.
                if !area.contains(&event.position) {
                    state.blur();
                }
                return;
            }
            // The keyboard first, so the press carries the keys held. Rule
            // (F3): a press is no key's up, and leaves the repeat record.
            state.take_keyboard(window, cx);
            window.prevent_default();
            let press = MouseButtonEvent::new(
                MouseButtonAction::Down,
                pointer::button(event.button),
                WebViewPoint::Device(pointer::device(event.position, origin, scale)),
            );
            let held = keys::held(state.pointer_held(event.modifiers));
            let sent = state.send(window, |page| {
                page.input(InputEvent::MouseButton(press), Some(held))
            });
            if sent {
                // Rule (F5): the page holds GPUI's pointer while it holds a
                // press.
                window.capture_pointer(over.id);
                state.0.capture.set(Capture::Held(over.id));
            }
            let mut pressed = state.0.pressed.borrow_mut();
            if sent && !pressed.contains(&event.button) {
                pressed.push(event.button);
            }
        });
        let (state, over) = (self.clone(), hitbox.clone());
        window.on_mouse_event(move |event: &MouseUpEvent, phase, window, _| {
            // Rule (M3): in the capture phase, before an element in front
            // can stop the release in the bubble phase. A capture listener
            // of an element behind that stops it hides it: then the page's
            // next pointer event can end the press (F5, limits at
            // `settle_capture`).
            if phase != DispatchPhase::Capture {
                return;
            }
            state.settle_capture(over.id, window);
            // Rule (B6, B2): a release goes only to the page that got its
            // press, wherever the button goes up; the engine lands it on
            // the page.
            let pressed = {
                let mut pressed = state.0.pressed.borrow_mut();
                let before = pressed.len();
                pressed.retain(|button| *button != event.button);
                pressed.len() != before
            };
            if pressed {
                let release = MouseButtonEvent::new(
                    MouseButtonAction::Up,
                    pointer::button(event.button),
                    WebViewPoint::Device(pointer::device(event.position, origin, scale)),
                );
                let held = keys::held(state.pointer_held(event.modifiers));
                state.send_release(window, |page| {
                    page.input(InputEvent::MouseButton(release), Some(held))
                });
            }
            // GPUI drops its capture after this release, which the page saw.
            if !state.0.pressed.borrow().is_empty() {
                state.0.capture.set(Capture::Seen);
            } else {
                state.0.capture.set(Capture::Free);
            }
        });
        let (state, over) = (self.clone(), hitbox.clone());
        window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, _| {
            let under = over.is_hovered(window) && on_image(&event.position);
            if phase == DispatchPhase::Capture {
                state.settle_capture(over.id, window);
                // Rule (M3, review 6 minor): a move with no button down while
                // the page holds a press is a hint that no element saw its
                // release, not proof: it ends the page's presses, not its
                // keys. GPUI's button on a move cannot be trusted everywhere:
                // Wayland keeps one pressed button and clears it at any
                // release, so after a second button's up a move reports none
                // while the first is still down (`gpui-pre-linux`
                // `wayland/client.rs`, `button_pressed`); X11 reads only left,
                // middle and right from a motion (`x11/event.rs`,
                // `pressed_button_from_mask`), so a held Back or Forward
                // button reports none; Wayland makes a move with none as the
                // pointer enters a window. There a drag ends early.
                if event.pressed_button.is_none() && !state.0.pressed.borrow().is_empty() {
                    state.lift(window);
                }
                claim(serial, event.position, under);
                return;
            }
            let inside = under && is_front(serial, event.position);
            // Rule (F2, review 8 B): a move or the pointer leaving carries the
            // keys held of the page with the keyboard, as a wheel turn does,
            // so no hover sees the app's modifier, whatever the order of the
            // queue and the slot. Sent without them (the focus left), the
            // engine takes the app's modifiers out of Servo's set first
            // (review 9, `Router::unowned`).
            let held = |state: &WebState, window: &Window| {
                state
                    .focused(window)
                    .then(|| keys::held(state.pointer_held(event.modifiers)))
            };
            if inside {
                let place = pointer::device(event.position, origin, scale);
                let held = held(&state, window);
                state.send(window, |page| page.move_to(place, held));
            } else if state.0.hovered.get() {
                let left = InputEvent::MouseLeftViewport(MouseLeftViewportEvent {
                    focus_moving_to_another_iframe: false,
                });
                let held = held(&state, window);
                state.send(window, |page| page.input(left, held));
            }
            state.0.hovered.set(inside);
        });
        let (state, over) = (self.clone(), hitbox.clone());
        window.on_mouse_event(move |event: &ScrollWheelEvent, phase, window, cx| {
            // Rule (c): not `is_hovered`, which GPUI clears after a key.
            let under = over.should_handle_scroll(window) && on_image(&event.position);
            if phase == DispatchPhase::Capture {
                state.settle_capture(over.id, window);
                claim(serial, event.position, under);
                return;
            }
            if !under || !is_front(serial, event.position) {
                return;
            }
            // Limit (review 9): under a held Shift, GPUI's X11 backend
            // (`make_scroll_wheel_event`, `gpui-pre-linux`'s
            // `x11/client.rs`) and its Wayland backend (`wl_pointer`'s
            // `Axis` and `AxisDiscrete` in `wayland/client.rs`) made a
            // vertical turn horizontal before this listener: the page
            // scrolls sideways, and under the app's Shift the turn carries
            // no Shift (`shiftKey` false). The axis is not guessed back
            // (X11 dropped any horizontal part); no vendor changes.
            let delta = pointer::wheel(event.delta, scale);
            let place = pointer::device(event.position, origin, scale);
            // The keys held go with the turn of the page with the keyboard.
            let held = state
                .focused(window)
                .then(|| keys::held(state.pointer_held(event.modifiers)));
            state.send(window, |page| page.turn(delta, place, held));
            cx.stop_propagation();
        });
    }
}
