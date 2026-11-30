//! The element's input: it takes the keyboard on a press, hands the page
//! its keys, presses, moves and wheel turns, and shows the page's pointer
//! shape. Ported from the page element of an earlier
//! implementation; the rules are in
//! [`crate::web::input`] and the engine's router.
//!
//! - A press on the page focuses its element first, so the press carries
//!   the keys held; it prevents the default (the mod root's blur on a
//!   background press) and lets the press go on to the pane, which takes
//!   the window's focus as for any pane.
//! - The keyboard goes to the page while its element has GPUI's focus: the
//!   page is told it gets it and loses it, and losing it releases in Servo
//!   what the page held (rule a). Focus leaves by a press elsewhere, a
//!   binding that moves it, or the element leaving the window. The element
//!   is in GPUI's tab order (B5), so Tab from a sibling reaches the page.
//! - Rule (B3, M4), one receiver per key press: the page that got a key's
//!   down gets its up, and nobody else; its repeats go only to it as far as
//!   the repeat record tells them (limits at [`LAST`]).
//! - Rule (F2, R1, review 8): a modifier that goes down alone and can
//!   start a binding, or that is held as the page gets the keyboard and
//!   can start one, is the app's until its release: the page gets it only
//!   with a key down and that key's up, never with a pointer event, and
//!   never alone ([`WebState::page_held`], [`WebState::pointer_held`]).
//!   Any other modifier reaches the page at once.
//! - Rule (M1, F1): what the page holds is released whether or not the
//!   queue has room: when it refuses a release or a change of the keys
//!   held, the page's input is reset, its focus kept.
//! - Rule (B6), one pointer target: only the frontmost page under the
//!   pointer takes a press, a move or a wheel turn, and only on the image
//!   it shows; a release goes only to the page that got its press,
//!   wherever the pointer is then.
//! - Rule (M3, F5): the element takes the release of its page's press in
//!   the capture phase, before an element in front can stop it; the page
//!   holds GPUI's pointer capture while it holds a press, which GPUI drops
//!   at every release whatever stopped it, so a release some other element
//!   hid ends the page's presses at the page's next pointer event at best
//!   (limits at [`WebState::settle_capture`]). A move with no button down
//!   is a hint of the same, and ends only the presses.
//! - Rule (c): a wheel turn asks the hitbox
//!   whether it should scroll (`should_handle_scroll`), not whether it is
//!   hovered: GPUI hides hover after a key press until the pointer moves,
//!   and a page would lose every wheel turn after typing.
mod mouse;

pub(super) use mouse::{Capture, Shown};

use super::state::{Inner, WebState};
use crate::web::{
    Error,
    engine::Page,
    events::Refusal,
    input::{
        cursor,
        keys::{self, Identity},
        modifiers::MAX_DOWN,
        order::{self, Binding, Route},
    },
};
use gpui::{
    AnyWindowHandle, App, DispatchPhase, FocusHandle, KeyDownEvent, KeyUpEvent,
    ModifiersChangedEvent, Subscription, Window,
};
use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
};

/// The key context of a page's element: while the page has the keyboard,
/// the bindings switched off here go to the page ([`bindings`]).
pub const CONTEXT: &str = "Web";

/// The bindings of [`CONTEXT`]. Rule: Tab and Shift+Tab move the focus
/// inside the page, not between the mod root's controls, but an explicit
/// binding of the user still wins. So the context unbinds only the mod
/// root's own Tab actions (`ShellRoot`, `gpui_shell::root`), with GPUI's
/// `Unbind`, which drops later bindings of the same keys to that action and
/// leaves every other binding, the user's global and mod sections among
/// them. Bound at the shell's init, before the app's first `keys::install`,
/// which keeps them as the kit's own.
pub fn bindings() -> Vec<gpui::KeyBinding> {
    let unbind = |action: &dyn gpui::Action| gpui::Unbind(action.name().into());
    vec![
        gpui::KeyBinding::new("tab", unbind(&gpui_shell::root::Tab), Some(CONTEXT)),
        gpui::KeyBinding::new(
            "shift-tab",
            unbind(&gpui_shell::root::TabPrev),
            Some(CONTEXT),
        ),
    ]
}

/// The window the page's focus subscriptions live in, the subscriptions
/// (the element's focus leaving and coming back), and the thread's
/// keystroke observer and interceptor, which every bound page shares.
pub(super) struct FocusBinding {
    window: AnyWindowHandle,
    _subscriptions: [Subscription; 2],
    _keystrokes: Rc<[Subscription; 2]>,
}

/// GPUI's names of the keystroke a modifier makes when it goes up alone
/// (`dispatch_key_event`), in GPUI's order; [`bindable`] keeps its flags in
/// this order.
const LONE: [&str; 5] = ["shift", "control", "alt", "platform", "function"];

/// Rule (R6): the most bindings the element looks through for the lone
/// modifiers that can start one, once per keymap version; in a longer
/// keymap every lone modifier counts as one that can.
const MAX_SCAN: usize = 1024;

/// Rule (R6): the most keys of GPUI's pending chord the element compares
/// an up with, the latest first; an older one gets no such exception. Rule
/// (F2, review 9, review 10 B): also the most keys of one chord whose
/// reservation the element keeps one by one for their replay, the first
/// ones; the later ones share one union ([`WebState::stroke`]).
const MAX_PENDING: usize = 4;

/// `held` without the modifiers of `bits`.
fn without(held: gpui::Modifiers, bits: gpui::Modifiers) -> gpui::Modifiers {
    held ^ (held & bits)
}

thread_local! {
    /// Rule (M4): the key that went down last and is not up yet, a guess
    /// of what repeats, not an owner of physical repeats. A repeat goes to
    /// a page only when that page got this key's down and holds it. GPUI
    /// repeats only the key that went down last (Wayland:
    /// `repeat.current_keycode` in `gpui-pre-linux`'s client, with
    /// `is_held`; X11: the server's autorepeat, whose presses GPUI passes on
    /// as new downs with `is_held: false` and whose releases it drops). One
    /// slot for the thread, so it holds across a focus change from page to
    /// page and after a binding took the down. It ends with that key's up
    /// at a page, the next key down that a page, a binding or another
    /// element gets, or a page's recovery of an up that paired with nothing
    /// (R2). Rule (F3): a click does not end it (a click is no key's up),
    /// and a replay the page gets does not set it (a replay is no physical
    /// down).
    ///
    /// Limits (F3, R5), named in the element's docs too. The guess also
    /// runs on Wayland, which marks repeats. On X11 GPUI marks no repeat
    /// (`is_held: false`, `gpui-pre-linux/src/linux/x11/client.rs`), so a
    /// repeat of a key that went down before this slot knew it looks like a
    /// new press. A replay that GPUI runs as an app action after a chord's
    /// timeout reaches the keystroke observer and sets this slot, after the
    /// key's up (`vendor/gpui-pre/src/window.rs`, `replay_pending_input`).
    /// When a binding moved the focus away before its key's up (an up
    /// GPUI shows no page), the first fresh press of that key on a page,
    /// and its repeats, are taken for repeats and dropped; its up, which the
    /// page sees, ends the slot, so the next tap works. GPUI matches a
    /// repeat against the app's bindings before the page hears it
    /// (`dispatch_key_event`): a binding can act on a repeat of a key the
    /// page got, and nothing here can stop that.
    static LAST: RefCell<Option<Identity>> = const { RefCell::new(None) };

    /// The thread's keystroke observer and interceptor, while a page is
    /// bound.
    static KEYSTROKES: RefCell<Weak<[Subscription; 2]>> = const { RefCell::new(Weak::new()) };

    /// The page told last that it has the keyboard. GPUI gives the focus to
    /// one window at a time, and a page loses the keyboard with it.
    static KEYBOARD: RefCell<Weak<Inner>> = const { RefCell::new(Weak::new()) };

    /// Rule (F2, R6): for one keymap version, which lone modifiers (in
    /// [`LONE`]'s order) some binding of the keymap, in any context, can
    /// start.
    static CANDIDATES: Cell<Option<(gpui::KeymapVersion, [bool; 5])>> = const { Cell::new(None) };
}

/// The thread's keystroke observer and interceptor, made by the first page
/// bound. Rule (review 6, repeat work): one of each for all the pages of
/// the thread, not one per page state: GPUI calls them for each keystroke
/// of any window. Every bound page holds them ([`FocusBinding`]); they go
/// with the last. They act for the page with the keyboard ([`KEYBOARD`]).
fn keystrokes(cx: &mut App) -> Rc<[Subscription; 2]> {
    if let Some(shared) = KEYSTROKES.with(|shared| shared.borrow().upgrade()) {
        return shared;
    }
    // GPUI reports here each keystroke that no element's key listener
    // stopped, after a binding took it or nothing did, and each replay it
    // ran as an action.
    let observed = cx.observe_keystrokes(|event, window, cx| {
        // Rule (M4): a down a binding or another element got is the key
        // that repeats now, and no page's.
        if !keys::lone_modifier(&event.keystroke) {
            went_down(keys::identity(&event.keystroke));
        }
        // A binding took a keystroke: the page gets the keys held now, as
        // it gets them, if a change of them went past it (a lone release
        // went to the page before GPUI matched it, below).
        if event.action.is_some()
            && let Some(state) = keyboard(window)
        {
            state.modifiers_changed(window.modifiers(), window, cx);
            // A replay the binding took ends its key's record too.
            state.reserved_at_down(&event.keystroke);
        }
    });
    // Rule (F2, review 8 A): GPUI makes the keystroke of a modifier let go
    // alone before it matches bindings, and when that keystroke begins a
    // chord it keeps it as pending and returns: no listener of the change
    // and no observer runs (`dispatch_key_event`,
    // `vendor/gpui-pre/src/window.rs`). So the page takes the release here,
    // before the match; nothing is stopped, the app's binding still acts.
    // Rule (F2, review 9 finding 1): a key down is noted here too, before
    // GPUI can hold it as a chord's key ([`WebState::stroke`]). Limit
    // (review 9, cost): for each interceptor GPUI copies the window's key
    // context stack at each keystroke of any window, before this callback
    // runs, also when no page has the keyboard
    // (`dispatch_keystroke_interceptors`, `vendor/gpui-pre/src/window.rs`):
    // one more copy per keystroke, as large as that stack; GPUI builds the
    // stack once per keystroke already.
    let intercepted = cx.intercept_keystrokes(|event, window, cx| {
        let Some(state) = keyboard(window) else {
            return;
        };
        if keys::lone_modifier(&event.keystroke) {
            state.modifiers_changed(window.modifiers(), window, cx);
        }
        state.stroke(&event.keystroke, window);
    });
    let shared = Rc::new([observed, intercepted]);
    KEYSTROKES.with(|keystrokes| *keystrokes.borrow_mut() = Rc::downgrade(&shared));
    shared
}

/// The page that has the keyboard in `window`, if one has.
fn keyboard(window: &Window) -> Option<WebState> {
    KEYBOARD
        .with(|keyboard| keyboard.borrow().upgrade())
        .map(WebState)
        .filter(|state| state.focused(window))
}

/// Rule (F2): the modifiers of `held` that can start a binding when one of
/// them is let go alone: a binding of its lone keystroke, or one that
/// begins with it. While GPUI holds a chord's first key, any can go on with
/// it. Rule (R6): no input event walks more than [`MAX_SCAN`] bindings, and
/// only the first after a keymap change; in a longer keymap every modifier
/// can. The context is not looked at, nor whether a binding is switched off
/// (the conservative side: the app keeps the modifier, also when no action
/// of it would run).
fn bindable(held: gpui::Modifiers, window: &Window, cx: &App) -> gpui::Modifiers {
    if held.number_of_modifiers() == 0 || window.has_pending_keystrokes() {
        return held;
    }
    let keymap = cx.key_bindings();
    let keymap = keymap.borrow();
    let version = keymap.version();
    let bound = match CANDIDATES.get() {
        Some((known, bound)) if known == version => bound,
        _ => {
            let bound = if keymap.bindings().len() > MAX_SCAN {
                [true; 5]
            } else {
                LONE.map(|name| {
                    let stroke = gpui::Keystroke {
                        modifiers: gpui::Modifiers::default(),
                        key: name.to_owned(),
                        key_char: None,
                    };
                    keymap.bindings().any(|binding| {
                        binding
                            .match_keystrokes(std::slice::from_ref(&stroke))
                            .is_some()
                    })
                })
            };
            CANDIDATES.set(Some((version, bound)));
            bound
        }
    };
    gpui::Modifiers {
        shift: held.shift && bound[0],
        control: held.control && bound[1],
        alt: held.alt && bound[2],
        platform: held.platform && bound[3],
        function: held.function && bound[4],
    }
}

/// `identity` went down: it is the key that can repeat now.
fn went_down(identity: Identity) {
    LAST.with(|last| *last.borrow_mut() = Some(identity));
}

/// Whether `identity` went down last and is not up yet.
fn repeating(identity: &Identity) -> bool {
    LAST.with(|last| last.borrow().as_ref() == Some(identity))
}

/// Whether GPUI holds a key of `identity` as the first key of a chord: its
/// up pairs with that down. Rule (R6): only the latest [`MAX_PENDING`] keys
/// are compared; the up of an older one gets no exception here: it counts
/// as one that pairs with nothing unless another check of `key_up` takes it
/// (its down went to a binding or another element, or the page holds no
/// key), and then the page's held keys and modifier keys go up, also keys
/// that have nothing to do with it (the conservative side).
fn pending(window: &Window, identity: &Identity) -> bool {
    window.pending_input_keystrokes().is_some_and(|held| {
        held.iter()
            .rev()
            .take(MAX_PENDING)
            .any(|stroke| keys::identity(stroke) == *identity)
    })
}

/// Rule (R2): the repeat record ends when it names one of `released`,
/// downs a recovery released.
fn retire(released: &[Identity]) {
    LAST.with(|last| {
        let mut last = last.borrow_mut();
        if last.as_ref().is_some_and(|last| released.contains(last)) {
            *last = None;
        }
    });
}

/// The up of `identity` came: it repeats no more.
fn went_up(identity: &Identity) {
    LAST.with(|last| {
        let mut last = last.borrow_mut();
        if last.as_ref() == Some(identity) {
            *last = None;
        }
    });
}

impl WebState {
    /// The element's focus handle, made once. A tab stop, so the mod's Tab
    /// reaches the page; inside, the page keeps Tab.
    pub(super) fn focus_handle(&self, cx: &mut App) -> FocusHandle {
        self.0
            .focus
            .borrow_mut()
            .get_or_insert_with(|| cx.focus_handle().tab_stop(true))
            .clone()
    }

    /// Rule (B5): the focus subscriptions belong to the window of the
    /// mount that shows the page. They are made there, and replaced when
    /// the page shows in another window, whose focus the old ones cannot
    /// report; the page loses the keyboard of the old window first.
    pub(super) fn bind_focus(&self, window: &mut Window, cx: &mut App) {
        let here = window.window_handle();
        if self
            .0
            .focus_bound
            .borrow()
            .as_ref()
            .is_some_and(|bound| bound.window == here)
        {
            return;
        }
        if self.0.focus_bound.borrow_mut().take().is_some() {
            self.blur();
        }
        let focus = self.focus_handle(cx);
        // GPUI reports a focus path only for the active window: the focus
        // leaves as the window stops being the active one too, and comes
        // back with it.
        let state = std::rc::Rc::downgrade(&self.0);
        let left = window.on_focus_out(&focus, cx, move |_, _, _| {
            if let Some(inner) = state.upgrade() {
                WebState(inner).blur();
            }
        });
        let state = std::rc::Rc::downgrade(&self.0);
        let came = window.on_focus_in(&focus, cx, move |window, cx| {
            if let Some(inner) = state.upgrade() {
                WebState(inner).gain(window, cx);
            }
        });
        *self.0.focus_bound.borrow_mut() = Some(FocusBinding {
            window: here,
            _subscriptions: [left, came],
            _keystrokes: keystrokes(cx),
        });
    }

    /// The mount that showed the page left: its focus subscriptions go.
    pub(super) fn unbind_focus(&self) {
        self.0.focus_bound.borrow_mut().take();
    }

    /// The page takes the keyboard: GPUI's focus, and Servo is told.
    fn take_keyboard(&self, window: &mut Window, cx: &mut App) {
        if let Some(focus) = self.0.focus.borrow().as_ref() {
            focus.focus(window, cx);
        }
        self.gain(window, cx);
    }

    /// Tells the native page its focus. Whether it took it: there is no
    /// page, or one the engine let go of, to tell.
    fn told(&self, focused: bool) -> Result<bool, Error> {
        match self.0.page.borrow().as_deref() {
            Some(page) if !page.released() => page.focus(focused).map(|()| true),
            _ => Ok(false),
        }
    }

    /// The page gets the keyboard, unless it has it. Rule (B1): the local
    /// state changes only once the page took the change.
    fn gain(&self, window: &mut Window, cx: &App) {
        if self.0.keyboard.get() {
            return;
        }
        match self.told(true) {
            Ok(true) => {
                self.0.keyboard.set(true);
                KEYBOARD.with(|keyboard| *keyboard.borrow_mut() = Rc::downgrade(&self.0));
                // The engine releases what the page held at this reset.
                self.forget_input();
                let now = window.modifiers();
                self.0.modifiers.set(now);
                // Rule (F2, R1, review 8 B): which held modifier went down
                // alone is not known here, and GPUI's lone keystroke at a
                // release does not depend on the focus: every modifier held
                // as the page gets the keyboard that can start a binding is
                // the app's until its release, one of several too (the
                // conservative side).
                self.0.lone.set(bindable(now, window, cx));
            }
            Ok(false) => {}
            Err(error) => {
                self.fail(&error);
                self.schedule(window);
            }
        }
    }

    /// The page lost the keyboard (rule a): Servo is told, and releases
    /// what the page held.
    pub(super) fn blur(&self) {
        if self.0.keyboard.get() {
            self.release_input();
        }
    }

    /// Ends what the page holds in Servo, its keyboard and its presses,
    /// whether it has the keyboard or not: for a blur, and for an element
    /// that leaves the window (B1, B2). Only a gone engine refuses it, and a
    /// gone engine holds nothing.
    pub(super) fn release_input(&self) {
        // Rule (clipboard end): the UI's side at once.
        if let Some(page) = self.0.page.borrow().as_deref() {
            page.revoke_clipboard();
        }
        if let Err(error) = self.told(false) {
            self.fail(&error);
        }
        self.0.keyboard.set(false);
        self.forget_input();
    }

    /// The element's record of what the page holds in Servo, after a reset
    /// the page took: nothing, no modifier lent by a key down either. Rule
    /// (F2, R1): the modifiers the app owns stay the app's: they depend on
    /// the keys, not on the page. The composition's record ends too: the
    /// engine ends Servo's at the same reset.
    pub(super) fn forget_input(&self) {
        self.0.marked.forget();
        self.0.keys_down.borrow_mut().clear();
        self.0.pressed.borrow_mut().clear();
        self.0.capture.set(Capture::Free);
        self.0.lent.set(gpui::Modifiers::default());
    }

    /// Rule (M1): a release the queue refused is not lost and not retried
    /// here: the page's input is reset in its place, with its focus kept
    /// ([`Page::reset`]). The engine releases every key, modifier and button
    /// the page holds and drops what was sent before; the element's record
    /// follows. Whether the page took it.
    pub(super) fn reset_input(&self, window: &mut Window) -> bool {
        let result = match self.0.page.borrow().as_deref() {
            Some(page) if !page.released() => page.reset(),
            _ => Ok(()),
        };
        match result {
            Ok(()) => {
                self.forget_input();
                true
            }
            Err(error) => {
                self.fail(&error);
                self.schedule(window);
                false
            }
        }
    }

    /// Runs `send`, a release (a key's or a button's up, or the keys held),
    /// on the native page; a refusal resets the page's
    /// input (M1). Whether the page took it.
    pub(super) fn send_release(
        &self,
        window: &mut Window,
        send: impl FnOnce(&Page) -> Result<(), crate::web::Error>,
    ) -> bool {
        let result = match self.0.page.borrow().as_deref() {
            Some(page) if !page.released() => self.owning(page, send),
            _ => return false,
        };
        if result.is_err() {
            self.reset_input(window);
        }
        result.is_ok()
    }

    /// Rule (F2, R1, review 8 B): the keys held as the page gets them with
    /// a key's up, a change of the keys held or a replay: `held` without the
    /// modifiers the app owns, but with those a key down lent the page,
    /// which Servo holds for it until their release or a pointer event.
    pub(super) fn page_held(&self, held: gpui::Modifiers) -> gpui::Modifiers {
        without(held, without(self.0.lone.get(), self.0.lent.get()))
    }

    /// Rule (F2, review 9 finding 2): runs `send` on `page` with the
    /// modifiers the app owns now ([`Inner::lone`]), which each command and
    /// each pointer sample carries to the engine ([`Page::own`], review 10
    /// C): the engine takes them out of
    /// Servo's set before a release it makes itself, at a reset, a blur, a
    /// resize, a navigation or a new press, and before a pointer event sent
    /// without the keys held.
    fn owning(
        &self,
        page: &Page,
        send: impl FnOnce(&Page) -> Result<(), crate::web::Error>,
    ) -> Result<(), crate::web::Error> {
        page.own(keys::held(self.0.lone.get()));
        send(page)
    }

    #[cfg(test)]
    pub(super) fn has_keyboard(&self) -> bool {
        self.0.keyboard.get()
    }

    /// Runs `send` on the native page; an error becomes the page's, shown
    /// at the next frame. Nothing is sent before a page exists. Whether it
    /// was sent.
    pub(super) fn send(
        &self,
        window: &mut Window,
        send: impl FnOnce(&Page) -> Result<(), crate::web::Error>,
    ) -> bool {
        let result = match self.0.page.borrow().as_deref() {
            Some(page) if !page.released() => self.owning(page, send),
            _ => return false,
        };
        match result {
            Ok(()) => true,
            Err(error) => {
                self.fail(&error);
                self.schedule(window);
                false
            }
        }
    }

    /// The shape the page asks the pointer to have over it.
    pub(super) fn cursor(&self) -> gpui::CursorStyle {
        let shape = self
            .0
            .page
            .borrow()
            .as_deref()
            .map_or(servo::Cursor::Default, Page::cursor);
        self.0.shape.set(shape);
        cursor::style(shape)
    }

    /// Registers the element's key listeners, in its paint.
    pub(super) fn listen_keys(&self, window: &mut Window) {
        let state = self.clone();
        window.on_key_event(move |event: &KeyDownEvent, phase, window, cx| {
            // GPUI runs this listener only for a key no binding took
            // (`crate::web::input::order`).
            if phase != DispatchPhase::Bubble
                || order::route(Binding::None, state.focused(window)) != Route::Page
            {
                return;
            }
            state.key_down(event, window, cx);
            cx.stop_propagation();
        });
        let state = self.clone();
        window.on_key_event(move |event: &KeyUpEvent, phase, window, cx| {
            if phase != DispatchPhase::Bubble {
                return;
            }
            let identity = keys::identity(&event.keystroke);
            // Its down went to a binding or another element.
            let elsewhere = repeating(&identity);
            // Rule (M4): the key repeats no more, whoever got its down.
            went_up(&identity);
            if order::route(Binding::None, state.focused(window)) != Route::Page {
                return;
            }
            if state.key_up(event, identity, elsewhere, window) {
                cx.stop_propagation();
            }
        });
        // GPUI sends no key event for a modifier key, only this.
        let state = self.clone();
        window.on_modifiers_changed(move |event: &ModifiersChangedEvent, window, cx| {
            if state.focused(window) {
                state.modifiers_changed(event.modifiers, window, cx);
            }
        });
    }

    /// The modifier keys held changed to `now` while the page has the
    /// keyboard: from the change GPUI reports, from a lone release before
    /// GPUI matches it ([`keystrokes`]), or after a binding took one. Rule
    /// (F2, R1): a lone modifier that can start a binding ([`bindable`])
    /// belongs to the app until its release. GPUI makes a keystroke of it
    /// only at its release, when no other input came between
    /// (`dispatch_key_event`, `vendor/gpui-pre/src/window.rs`); so the page
    /// gets it only with a key down, after which GPUI makes none, and with
    /// that key's up ([`Self::page_held`]). It never goes with a pointer
    /// event, also after such a key ([`Self::pointer_held`]), nor with a
    /// lift, a focus gain or a replay, and never alone. Any other modifier
    /// goes to the page at once, so Shift during a drag or a hover reaches
    /// it. A notice of the keys already known (Wayland sends one again;
    /// the release was taken before GPUI matched it) changes nothing.
    /// Limits, named in the element's docs too: with a binding of a lone
    /// modifier, the page sees that modifier on no click, drag, wheel turn
    /// or hover, and no tap of it; the choice is made at the modifier's
    /// press or at the focus gain, so a binding added while it is held can
    /// take a press the page got too, and one removed leaves the press to
    /// neither. Rule (F1): each change goes as a release does; a refused
    /// one resets the page.
    fn modifiers_changed(&self, now: gpui::Modifiers, window: &mut Window, cx: &App) {
        let before = self.0.modifiers.replace(now);
        if before == now {
            return;
        }
        // The app's modifiers stay its own while they are held; a new one
        // is a modifier that goes down alone. Limit (review 9): one that goes
        // down while another is held (Shift after an unbound Ctrl) is not
        // the app's, and a click can carry it; GPUI makes no lone keystroke
        // of it then.
        let mut app = self.0.lone.get() & now;
        if before.number_of_modifiers() == 0 && now.number_of_modifiers() == 1 {
            app |= bindable(now, window, cx);
        }
        self.0.lone.set(app);
        self.0.lent.set(self.0.lent.get() & now);
        let held = keys::held(self.page_held(now));
        self.send_release(window, |page| page.hold(held));
    }

    /// A key went down, and no binding took it. Rule (B3, M4): the page that
    /// gets a key's down gets its up and its repeats, by physical key
    /// ([`keys::identity`]); a repeat of a key whose down the page did not
    /// get, or whose down a reset released, is not forwarded.
    fn key_down(&self, event: &KeyDownEvent, window: &mut Window, cx: &App) {
        let identity = keys::identity(&event.keystroke);
        if event.prefer_character_input && !event.is_held {
            self.replay(event, identity, window, cx);
            return;
        }
        let delivered = self.0.keys_down.borrow().contains(&identity);
        if !delivered && (event.is_held || repeating(&identity)) {
            return;
        }
        // A key the engine could not release is never sent: at the bound
        // the page's keys are reset, as the keys that pair with nothing are
        // the ones left, rather than every later key refused.
        if !delivered && self.0.keys_down.borrow().len() >= MAX_DOWN && !self.reset_input(window) {
            return;
        }
        let modifiers = window.modifiers();
        let held = keys::held(modifiers);
        let down = keys::down(&event.keystroke, delivered, modifiers);
        if !self.send(window, |page| page.key(down, identity.clone(), held)) {
            return;
        }
        // Rule (F2, R1, review 8 B): the keys held went with it, the app's
        // modifiers among them: GPUI makes no lone keystroke of them now.
        // Servo holds them for the page, lent until their release or the
        // page's next pointer event ([`Self::pointer_held`]).
        self.0.lent.set(self.0.lone.get() & modifiers);
        went_down(identity.clone());
        if !delivered {
            self.0.keys_down.borrow_mut().push(identity);
        }
    }

    /// GPUI holds the first key of a possible chord and, on a mismatch or a
    /// timeout, replays only its down (`replay_pending_input`), maybe after
    /// the key went up; it marks a replay with `prefer_character_input`,
    /// which the Linux platform's keys never set (`gpui-pre-linux`: X11 and
    /// Wayland). Rule (M1, M5): the page gets the replayed key's down and up
    /// in one command, with the keys held as it went down, then the keys
    /// held now; its own up and repeats are not forwarded. Rule (F3): a
    /// replay is no physical down: it leaves the repeat record ([`LAST`])
    /// as it is. Rule (F2, R1, review 8 A, review 9): a replay lends the
    /// page no modifier of the app's. The key's own modifiers, which are
    /// the keys held as it went down, go without the app's modifiers the
    /// page did not hold then (the record of [`Self::stroke`]), not without
    /// those of now: a key typed with the app's Shift and held as a chord's
    /// first key reaches the page without Shift, also when Shift went up
    /// before the replay. A modifier that an earlier key lent the page
    /// stays with it (the loan, by design), and so does every modifier of
    /// the key that is not the app's, except one that a union strips: of
    /// equal keystrokes the record does not tell apart, or of keys past the
    /// first four (see [`Self::stroke`]). The keys held now go without the
    /// app's modifiers of now ([`Self::page_held`]). A replay of a modifier
    /// let go alone (GPUI's keystroke `shift`, which it held as a chord's
    /// first key) is no key: the page gets none of it; its release went as
    /// a change already.
    fn replay(&self, event: &KeyDownEvent, identity: Identity, window: &mut Window, cx: &App) {
        if keys::lone_modifier(&event.keystroke) {
            return;
        }
        let mut keystroke = event.keystroke.clone();
        // A key the record never saw (it holds none past its bound
        // either): the conservative side of now.
        let reserved = self.reserved_at_down(&keystroke).unwrap_or_else(|| {
            let app = bindable(keystroke.modifiers, window, cx) | self.0.lone.get();
            without(app, self.0.lent.get())
        });
        keystroke.modifiers = without(keystroke.modifiers, reserved);
        let then = keystroke.modifiers;
        let down = keys::down(&keystroke, false, then);
        let up = keys::up(&keystroke, then);
        let now = keys::held(self.page_held(window.modifiers()));
        self.send(window, |page| {
            page.replay(down, up, identity, keys::held(then), now)
        });
    }

    /// Rule (F2, review 9 finding 1): `keystroke` goes down while the page
    /// has the keyboard, before GPUI matches it ([`keystrokes`]). GPUI can
    /// hold it as a key of a chord and replay it after the app's modifier
    /// went up, which ends the app's claim: so the key is kept, with the
    /// modifiers of its keystroke, and with the app's modifiers the page
    /// does not hold now, for its replay ([`Self::reserved_at_down`]).
    /// With no chord waiting, GPUI replays no earlier key: the record starts
    /// again. Bound (review 10 B): the first [`MAX_PENDING`] keys of one
    /// chord are kept one by one. Each later key adds its modifiers to one
    /// union instead (`Inner::beyond`), kept as they went down, whatever
    /// the keymap does later; once a key went past the bound, every later
    /// one joins the union, so each key kept one by one went down before
    /// each key of it. Limit: every replay of that chord then goes without
    /// each modifier of the union, so a key can lose a modifier that was
    /// the page's as it went down (the conservative side).
    fn stroke(&self, keystroke: &gpui::Keystroke, window: &Window) {
        let mut strokes = self.0.strokes.borrow_mut();
        if !window.has_pending_keystrokes() {
            strokes.clear();
            self.0.beyond.set(None);
        }
        if keys::lone_modifier(keystroke) {
            return;
        }
        let reserved = without(self.0.lone.get(), self.0.lent.get());
        match self.0.beyond.get() {
            None if strokes.len() < MAX_PENDING => {
                strokes.push(((keys::identity(keystroke), keystroke.modifiers), reserved));
            }
            beyond => {
                let union = beyond.unwrap_or_default() | reserved;
                self.0.beyond.set(Some(union));
            }
        }
    }

    /// The app's modifiers the page did not hold as `keystroke` went down,
    /// for GPUI's replay of it. Rule (F2, review 10 A): the record of the
    /// same keystroke, its physical key and its modifiers, not of the key
    /// alone; the first one ends with the records before it (GPUI replays a
    /// chord's keys in order, and a binding can take one, [`keystrokes`]).
    /// Limit (review 10 A): GPUI does not tell which of two equal
    /// keystrokes of a chord it replays (of a bound prefix it replays only
    /// the last key, and another element can take a replay), so every
    /// record of that keystroke counts, all their modifiers together (the
    /// conservative side): the replay can lose a modifier that was the
    /// page's as its own key went down. Rule (review 10 B): a key past the
    /// bound of [`Self::stroke`] has no record and takes the union of the
    /// later keys; a key with a record takes that union too, as an equal
    /// keystroke past the bound can be the one GPUI replays. None for a key
    /// the record never saw, with no key past its bound.
    fn reserved_at_down(&self, keystroke: &gpui::Keystroke) -> Option<gpui::Modifiers> {
        let stroke = (keys::identity(keystroke), keystroke.modifiers);
        let beyond = self.0.beyond.get();
        let mut strokes = self.0.strokes.borrow_mut();
        let Some(at) = strokes.iter().position(|(noted, _)| *noted == stroke) else {
            return beyond;
        };
        let reserved = strokes[at..]
            .iter()
            .filter(|(noted, _)| *noted == stroke)
            .fold(beyond.unwrap_or_default(), |all, (_, bits)| all | *bits);
        strokes.drain(..=at);
        Some(reserved)
    }

    /// A key of `identity` went up; `elsewhere`: its down went to a binding
    /// or another element. Rule (B3, M4): only the page that got its down
    /// gets the up, paired by physical key. An up whose down an app binding
    /// took, another page got, or GPUI held as a chord's first key is not
    /// forwarded. Whether it was the page's.
    fn key_up(
        &self,
        event: &KeyUpEvent,
        identity: Identity,
        elsewhere: bool,
        window: &mut Window,
    ) -> bool {
        let delivered = {
            let mut down = self.0.keys_down.borrow_mut();
            let before = down.len();
            down.retain(|held| *held != identity);
            down.len() != before
        };
        if !delivered {
            // Rule (F4): an up that pairs with no down anywhere, while the
            // page holds keys, is a key whose name changed between its down
            // and its up (keys::Identity): the page's keys and modifiers go
            // up, not its presses; the up itself is not forwarded. Rule
            // (R2): the recovery retires the repeat record of the downs it
            // releases, so the next press of that key reaches the page.
            if !elsewhere && !self.0.keys_down.borrow().is_empty() && !pending(window, &identity) {
                let released = std::mem::take(&mut *self.0.keys_down.borrow_mut());
                retire(&released);
                self.send_release(window, Page::release_keys);
            }
            return false;
        }
        // Rule (F1, F2): an up carries the keys held too, as the page gets
        // them.
        let modifiers = self.page_held(window.modifiers());
        let mut keystroke = event.keystroke.clone();
        keystroke.modifiers = self.page_held(keystroke.modifiers);
        let up = keys::up(&keystroke, modifiers);
        self.send_release(window, |page| page.key(up, identity, keys::held(modifiers)));
        true
    }

    /// Whether the page has the keyboard: told so, and its element has
    /// GPUI's focus.
    pub(super) fn focused(&self, window: &Window) -> bool {
        self.0.keyboard.get()
            && self
                .0
                .focus
                .borrow()
                .as_ref()
                .is_some_and(|focus| focus.is_focused(window))
    }

    /// The policy refused a navigation or a new window of the page's own:
    /// the error says so, as for `navigate`.
    pub(super) fn settle_refusals(&self) {
        let events = self.0.page.borrow().as_deref().map(Page::events);
        let Some(events) = events else {
            return;
        };
        if self.0.refusals.replace(events.refusals) != events.refusals
            && let Some((kind, scheme)) = events.refused
        {
            let scheme = scheme.to_string();
            self.fail(&match kind {
                Refusal::Navigation => Error::Refused { scheme },
                Refusal::NewWindow => Error::NewWindow { scheme },
            });
        }
    }
}

/// For the frame callback: whether the shape the page asks for changed
/// since the element last showed it.
pub(super) fn shape_changed(state: &WebState) -> bool {
    let asked = state.0.page.borrow().as_deref().map(Page::cursor);
    asked.is_some_and(|asked| asked != state.0.shape.get())
}
