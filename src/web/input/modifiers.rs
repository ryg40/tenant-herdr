//! The keys Servo counts as held. Ported from an earlier
//! implementation.
//!
//! Servo keeps one set of held modifier keys for all its pages (its
//! constellation's `active_keyboard_modifiers`), and every press, release,
//! move and wheel turn it hands a page carries that set: a click on a link
//! opens a new window while the set holds Ctrl. Only a key event changes
//! the set: Servo takes the modifiers the event carries, then adds or
//! removes the key itself when it is a modifier key.
//!
//! GPUI on Linux sends no key event for a modifier key, only a change of the
//! keys held. So after Ctrl+C in a page, or a combination the app's binding
//! took, Servo's set would keep Ctrl until the next key without it, and the
//! next plain click would be a Ctrl+click.
//!
//! Rule (a fix of the earlier implementation): Servo's set is brought to
//! the keys really held, with the key-down or key-up of each modifier that differs, before each
//! input of the page that has the keyboard, at each change of the keys held
//! there, and as none when that page loses the keyboard or closes. A
//! pointer event for another page finds no key held: the page with the
//! keyboard hears its keys go up first. Keys that went down in a page and
//! not up when it loses the keyboard go up then too, so Servo holds no key
//! the page can no longer release.
//!
//! These key events name no physical key (`Code::Unidentified`) and no side
//! (`Location::Standard`): the window knows neither.
//!
//! Rules of held keys (B4, M4, F4): a key is followed by the identity the
//! element paired its down and up by and sent with it
//! ([`super::keys::Identity`]), never by the event the element emitted, so
//! Shift+B down and B up after Shift went up are one key, two keys that
//! emit the same unknown key stay two, and a repeat takes no second place.
//! The keys and modifiers of the page that had the keyboard go up there
//! before another page gets a key. A key that goes down when [`MAX_DOWN`]
//! keys are held, or that comes without an identity, is refused before
//! Servo gets it, never delivered untracked; a release without a delivered
//! down is not delivered ([`HeldKeys::admits`]).
//!
//! Rule (F2, review 9): Servo's one set is stamped on every pointer event,
//! also on a release the engine makes itself, so before such a release and
//! before a pointer event that comes without the keys held, the set loses
//! the modifier keys the app owns for the page with the keyboard
//! ([`HeldKeys::disown`]); its other keys and modifiers stay.
use crate::web::{engine::PageId, input::keys::Identity};
use servo::{Code, InputEvent, Key, KeyState, KeyboardEvent, Location, Modifiers, NamedKey};

/// The modifier keys a window holds. Servo knows more, which no window can
/// hold.
const KEYS: &[(Modifiers, NamedKey)] = &[
    (Modifiers::ALT, NamedKey::Alt),
    (Modifiers::CONTROL, NamedKey::Control),
    (Modifiers::META, NamedKey::Meta),
    (Modifiers::SHIFT, NamedKey::Shift),
];

/// The most keys kept as down in the page with the keyboard. More than a
/// keyboard holds at once; a down of one more is refused.
pub const MAX_DOWN: usize = 32;

/// A key that went down in the page and not up yet: its identity, and the
/// key and code its release names.
struct Down {
    identity: Identity,
    key: Key,
    code: Code,
}

/// The keys Servo counts as held, as the engine follows them.
#[derive(Default)]
pub struct HeldKeys {
    held: Modifiers,
    /// The page that heard the last key: the one that has the keyboard.
    page: Option<PageId>,
    /// Keys that went down in that page and not up yet.
    down: Vec<Down>,
}

impl HeldKeys {
    /// Whether `event`, a key of `identity`, may reach `page`: a key down
    /// when [`MAX_DOWN`] other keys are held there is refused, and so is a
    /// key up whose down the page did not get, and a key without an
    /// identity. Other events, and modifier keys, may.
    pub fn admits(&self, page: PageId, event: &InputEvent, identity: Option<&Identity>) -> bool {
        let InputEvent::Keyboard(key) = event else {
            return true;
        };
        if modifier(&key.event.key).is_some() {
            return true;
        }
        // Rule (F4): a key the engine could not pair with its up is never
        // delivered.
        let Some(identity) = identity else {
            return false;
        };
        let ours = self.page == Some(page);
        let tracked = ours && self.tracks(identity);
        match key.event.state {
            KeyState::Down => tracked || !ours || self.down.len() < MAX_DOWN,
            KeyState::Up => tracked,
        }
    }

    fn tracks(&self, identity: &Identity) -> bool {
        self.down.iter().any(|down| down.identity == *identity)
    }

    /// Notes `event`, a key of `identity`, sent to `page`, by Servo's rule.
    fn sent(&mut self, page: PageId, event: &InputEvent, identity: Option<&Identity>) {
        let InputEvent::Keyboard(key) = event else {
            return;
        };
        let key = &key.event;
        self.page = Some(page);
        self.held = key.modifiers;
        if let Some(modifier) = modifier(&key.key) {
            self.held.set(modifier, key.state == KeyState::Down);
            return;
        }
        let Some(identity) = identity else {
            return;
        };
        if key.state == KeyState::Up {
            self.down.retain(|down| down.identity != *identity);
        } else if !self.tracks(identity) && self.down.len() < MAX_DOWN {
            self.down.push(Down {
                identity: identity.clone(),
                key: key.key.clone(),
                code: key.code,
            });
        }
    }

    /// Brings Servo's set to `held`, the keys held in `page`, which has the
    /// keyboard: `send` gets the key-down or the key-up of each modifier
    /// key that differs, in turn.
    pub fn settle(
        &mut self,
        page: PageId,
        held: Modifiers,
        mut send: impl FnMut(PageId, InputEvent),
    ) {
        self.switch(page, &mut send);
        self.page = Some(page);
        self.set(page, held, &mut send);
    }

    fn set(&mut self, page: PageId, held: Modifiers, send: &mut impl FnMut(PageId, InputEvent)) {
        for &(modifier, key) in KEYS {
            let down = held.contains(modifier);
            if self.held.contains(modifier) == down {
                continue;
            }
            self.held.set(modifier, down);
            let state = if down { KeyState::Down } else { KeyState::Up };
            send(
                page,
                keyboard(state, Key::Named(key), Code::Unidentified, self.held),
            );
        }
    }

    /// Hands `send` the keys that Servo's set needs before `event`, a key of
    /// `identity` or another event, reaches `page`, and notes `event`.
    /// `held` goes with the input of the page that has the keyboard; the
    /// pointer's event for another page finds no key held. Call it only for
    /// an event [`Self::admits`].
    pub fn before(
        &mut self,
        page: PageId,
        held: Option<Modifiers>,
        event: &InputEvent,
        identity: Option<&Identity>,
        mut send: impl FnMut(PageId, InputEvent),
    ) {
        if matches!(event, InputEvent::Keyboard(_)) {
            self.switch(page, &mut send);
        }
        if let Some(held) = held {
            self.settle(page, held, &mut send);
        } else if let Some(owner) = self.page.filter(|owner| *owner != page && pointer(event)) {
            self.release(owner, &mut send);
        }
        self.sent(page, event, identity);
    }

    /// The keyboard moves to `page`: the keys still down and the modifiers
    /// held in the page that had it go up there first, so that page holds
    /// nothing it can no longer release.
    fn switch(&mut self, page: PageId, send: &mut impl FnMut(PageId, InputEvent)) {
        if let Some(owner) = self.page.filter(|owner| *owner != page) {
            self.release(owner, send);
        }
    }

    /// The page that heard the last key: the one Servo's set is for.
    pub fn owner(&self) -> Option<PageId> {
        self.page
    }

    /// Rule (F2, review 9 finding 2): Servo's set without `owned`, the
    /// modifier keys the app owns for the page that heard the last key
    /// ([`Self::owner`]): `send` gets the key-up, for that page, of each of
    /// them Servo holds, and nothing when it holds none. The other keys and
    /// modifiers stay held.
    pub fn disown(&mut self, owned: Modifiers, mut send: impl FnMut(PageId, InputEvent)) {
        if let Some(page) = self.page {
            let held = self.held.difference(owned);
            self.set(page, held, &mut send);
        }
    }

    /// `page` lost the keyboard, or closes: when it has it, the keys still
    /// down go up, then the modifiers.
    pub fn release(&mut self, page: PageId, mut send: impl FnMut(PageId, InputEvent)) {
        if self.page != Some(page) {
            return;
        }
        for down in std::mem::take(&mut self.down) {
            send(page, keyboard(KeyState::Up, down.key, down.code, self.held));
        }
        self.set(page, Modifiers::empty(), &mut send);
        self.page = None;
    }

    /// What Servo counts as held, for the tests.
    #[cfg(test)]
    pub fn held(&self) -> Modifiers {
        self.held
    }

    /// The keys kept as down, for the tests.
    #[cfg(test)]
    pub fn down(&self) -> usize {
        self.down.len()
    }
}

fn keyboard(state: KeyState, key: Key, code: Code, held: Modifiers) -> InputEvent {
    InputEvent::Keyboard(KeyboardEvent::new_without_event(
        state,
        key,
        code,
        Location::Standard,
        held,
        false,
        false,
    ))
}

/// Whether `event` is the pointer's, which goes to the page under it whether
/// that page has the keyboard or not.
pub fn pointer(event: &InputEvent) -> bool {
    matches!(
        event,
        InputEvent::MouseButton(_)
            | InputEvent::MouseLeftViewport(_)
            | InputEvent::MouseMove(_)
            | InputEvent::Touch(_)
            | InputEvent::Wheel(_)
    )
}

/// The modifier `key` changes in Servo's set: [`KEYS`] and Caps Lock.
fn modifier(key: &Key) -> Option<Modifiers> {
    let Key::Named(key) = key else {
        return None;
    };
    match key {
        NamedKey::CapsLock => Some(Modifiers::CAPS_LOCK),
        key => KEYS
            .iter()
            .find_map(|&(modifier, named)| (named == *key).then_some(modifier)),
    }
}

#[cfg(test)]
/// The set Servo gives the next event after `events` reached it, by its
/// constellation's rule (`update_active_keybord_modifiers` at the pin)
/// for the four keys a window holds.
pub fn servo_set(events: &[InputEvent]) -> Modifiers {
    let mut set = Modifiers::empty();
    for event in events {
        let InputEvent::Keyboard(key) = event else {
            continue;
        };
        set = key.event.modifiers;
        let changed = match &key.event.key {
            Key::Named(NamedKey::Alt) => Modifiers::ALT,
            Key::Named(NamedKey::Control) => Modifiers::CONTROL,
            Key::Named(NamedKey::Meta) => Modifiers::META,
            Key::Named(NamedKey::Shift) => Modifiers::SHIFT,
            _ => continue,
        };
        set.set(changed, key.event.state == KeyState::Down);
    }
    set
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::input::keys;
    use servo::{MouseButton, MouseButtonAction, MouseButtonEvent, WebViewPoint};

    fn click() -> InputEvent {
        let point = WebViewPoint::Device(servo::DevicePoint::new(1.0, 1.0));
        InputEvent::MouseButton(MouseButtonEvent::new(
            MouseButtonAction::Down,
            MouseButton::Primary,
            point,
        ))
    }

    fn ctrl() -> gpui::Modifiers {
        gpui::Modifiers {
            control: true,
            ..Default::default()
        }
    }

    fn page() -> PageId {
        PageId::next()
    }

    #[test]
    fn after_ctrl_c_and_the_loss_of_the_keyboard_servo_holds_no_ctrl_and_no_key() {
        let (mut held, mut servo, page) = (HeldKeys::default(), Vec::new(), page());
        held.settle(page, Modifiers::CONTROL, |_, event| servo.push(event));
        let c = gpui::Keystroke {
            modifiers: ctrl(),
            key: "c".into(),
            key_char: None,
        };
        // Ctrl+C goes down; the page loses the keyboard before C goes up.
        let down = InputEvent::Keyboard(keys::down(&c, false, ctrl()));
        let identity = keys::identity(&c);
        held.before(
            page,
            Some(Modifiers::CONTROL),
            &down,
            Some(&identity),
            |_, event| servo.push(event),
        );
        servo.push(down);
        assert!(servo_set(&servo).contains(Modifiers::CONTROL));
        held.release(page, |_, event| servo.push(event));
        assert_eq!(servo_set(&servo), Modifiers::empty());
        // C went up in Servo too.
        let released = servo.iter().any(|event| {
            matches!(event, InputEvent::Keyboard(key)
                if key.event.state == KeyState::Up && key.event.code == Code::KeyC)
        });
        assert!(released);
    }

    #[test]
    fn after_a_combination_the_app_took_a_plain_click_is_not_a_ctrl_click() {
        let (mut held, mut servo, page) = (HeldKeys::default(), Vec::new(), page());
        // Ctrl goes down in the page; the app's binding takes Ctrl+Shift+T,
        // so the page hears no key, and Ctrl goes up where it does not hear.
        held.settle(page, Modifiers::CONTROL | Modifiers::SHIFT, |_, event| {
            servo.push(event)
        });
        assert!(servo_set(&servo).contains(Modifiers::CONTROL));
        // The next press carries the keys held now: none.
        let press = click();
        held.before(page, Some(Modifiers::empty()), &press, None, |_, event| {
            servo.push(event)
        });
        assert_eq!(
            servo_set(&servo),
            Modifiers::empty(),
            "Ctrl went up before the press"
        );
        assert_eq!(held.held(), Modifiers::empty());
    }

    #[test]
    fn a_pointer_event_for_another_page_finds_no_key_held() {
        let (mut held, mut servo) = (HeldKeys::default(), Vec::new());
        let (focused, other) = (page(), page());
        held.settle(focused, Modifiers::CONTROL, |_, event| servo.push(event));
        let press = click();
        let mut heard = Vec::new();
        held.before(other, None, &press, None, |page, event| {
            heard.push((page, event))
        });
        assert!(
            heard.iter().all(|(page, _)| *page == focused),
            "only the page with the keyboard hears"
        );
        let events: Vec<InputEvent> = servo
            .into_iter()
            .chain(heard.into_iter().map(|(_, e)| e))
            .collect();
        assert_eq!(servo_set(&events), Modifiers::empty());
    }

    #[test]
    fn a_page_without_the_keyboard_releases_nothing() {
        let mut held = HeldKeys::default();
        let (focused, other) = (page(), page());
        held.settle(focused, Modifiers::SHIFT, |_, _| {});
        let mut heard = 0;
        held.release(other, |_, _| heard += 1);
        assert_eq!(heard, 0);
        assert_eq!(held.held(), Modifiers::SHIFT);
    }

    fn key(state: KeyState, key: &str, code: Code, modifiers: Modifiers) -> InputEvent {
        InputEvent::Keyboard(KeyboardEvent::new_without_event(
            state,
            Key::Character(key.into()),
            code,
            Location::Standard,
            modifiers,
            false,
            false,
        ))
    }

    #[test]
    fn the_33rd_distinct_down_is_refused_before_delivery() {
        let (mut held, page) = (HeldKeys::default(), page());
        let mut delivered = 0;
        for n in 0..(MAX_DOWN + 8) {
            let down = key(
                KeyState::Down,
                &n.to_string(),
                Code::Unidentified,
                Modifiers::empty(),
            );
            let identity = Identity::Name(n.to_string());
            if held.admits(page, &down, Some(&identity)) {
                held.before(
                    page,
                    Some(Modifiers::empty()),
                    &down,
                    Some(&identity),
                    |_, _| {},
                );
                delivered += 1;
            }
        }
        assert_eq!(
            delivered, MAX_DOWN,
            "one more is refused, not delivered untracked"
        );
        // A repeat of a held key is no new key.
        let again = key(KeyState::Down, "0", Code::Unidentified, Modifiers::empty());
        assert!(held.admits(page, &again, Some(&Identity::Name("0".into()))));
        let mut ups = 0;
        held.release(page, |_, _| ups += 1);
        assert_eq!(ups, MAX_DOWN, "every delivered down goes up");
    }

    #[test]
    fn shift_b_down_shift_up_b_up_leaves_no_key_down() {
        let (mut held, page) = (HeldKeys::default(), page());
        let send = |_: PageId, _: InputEvent| {};
        let b = Identity::Code(Code::KeyB);
        let down = key(KeyState::Down, "B", Code::KeyB, Modifiers::SHIFT);
        held.before(page, Some(Modifiers::SHIFT), &down, Some(&b), send);
        held.settle(page, Modifiers::empty(), send);
        let up = key(KeyState::Up, "b", Code::KeyB, Modifiers::empty());
        assert!(held.admits(page, &up, Some(&b)), "the same physical key");
        held.before(page, Some(Modifiers::empty()), &up, Some(&b), send);
        assert_eq!(held.down(), 0);
        let mut extra = 0;
        held.release(page, |_, _| extra += 1);
        assert_eq!(extra, 0, "no extra release on the blur");
        // A release whose down the page did not get is not delivered.
        assert!(!held.admits(page, &up, Some(&b)));
    }

    #[test]
    fn the_keyboard_moving_from_a_to_b_with_ctrl_held_gives_a_its_ctrl_up() {
        let (mut held, a, b) = (HeldKeys::default(), page(), page());
        let mut heard = Vec::new();
        held.settle(a, Modifiers::CONTROL, |page, event| {
            heard.push((page, event))
        });
        held.settle(b, Modifiers::CONTROL, |page, event| {
            heard.push((page, event))
        });
        let to = |page: PageId| -> Vec<InputEvent> {
            heard
                .iter()
                .filter(|(to, _)| *to == page)
                .map(|(_, e)| e.clone())
                .collect()
        };
        assert_eq!(
            servo_set(&to(a)),
            Modifiers::empty(),
            "a heard its Ctrl go up"
        );
        assert!(servo_set(&to(b)).contains(Modifiers::CONTROL));
        // a's later release finds nothing of its own.
        let mut later = 0;
        held.release(a, |_, _| later += 1);
        assert_eq!(later, 0);
    }
}
