//! GPUI's keys as Servo's keyboard events. Ported from an earlier
//! implementation, with the physical keys
//! of shifted symbols and the numpad operators added.
//!
//! A key that types a character stays that character with Ctrl or Alt
//! held, so the page sees Ctrl+A, Ctrl+C and Ctrl+V as what they are. Text
//! input is these key events: at Servo 1879c93b a key-down whose key is a
//! character inserts it into a focused text field (Servo's own keypress
//! handling); there is no separate text event. Composition (IME) comes as
//! `InputEvent::Ime` from the input handler the element registers
//! (`Window::handle_input`), not here: [`super::ime`] says which
//! path carries which character.
//!
//! What GPUI on Linux does not tell (`keystroke_from_xkb`,
//! `vendor/gpui-pre-linux/src/linux/platform.rs`):
//! - No key event for a modifier key, only a change of the keys held
//!   ([`super::modifiers`]).
//! - No side and no location: a keypad digit is named like the digit row
//!   (`kp_` is dropped), so only the keypad operators get
//!   [`Location::Numpad`]; left and right Shift, Ctrl and Alt are the same.
//! - No Shift on a symbol key (Shift+1 comes as `!` without Shift): the
//!   modifiers of an event are the window's held keys, passed in.
use servo::{Code, Key, KeyState, KeyboardEvent, Location, Modifiers, NamedKey};

/// Which physical key a GPUI keystroke is of, as the element pairs a key's
/// down and up: the physical code where the key's name gives one
/// ([`code`], the table Servo's events get their code from), else the name.
/// Rule (F4): the element and the engine store and compare this one
/// identity: the element sends it with each key event
/// (`crate::web::engine::Page::key`), and the engine follows the key by it,
/// never by the event it emits.
///
/// GPUI on Linux gives no scan code: X11 and Wayland name a key by the
/// keysym of the keyboard's state at each event (`keystroke_from_xkb`,
/// `vendor/gpui-pre-linux/src/linux/platform.rs`; Wayland computes the up
/// again from the state then, `wayland/client.rs`), so Shift+1 goes down
/// as `!` and, with Shift let go first, up as `1`; both are `Digit1`.
///
/// Limit, layout aliases GPUI on Linux cannot tell apart: one physical key
/// whose two keysyms this US table maps to two codes, or a name it does not
/// know, changes its identity between its down and its up. French
/// `fr(basic)` puts `;` and `.` on one key (`AB08`,
/// `/usr/share/X11/xkb/symbols/fr:37`): Shift and that key go down as `.`
/// (`Period`); with Shift let go first, the key goes up as `;`
/// (`Semicolon`). What the up does then depends on its new name (R2): one
/// that maps to the same code pairs as it should (`!` and `1` are both
/// `Digit1`); one that maps to another key the page holds ends that key's
/// record instead (`fr(basic)` `AB09` types `:`, which this table maps to
/// `Semicolon` too, so holding `:` and letting `AB08` go up as `;` ends the
/// `:` key, and `Period` stays down until a later up pairs with nothing);
/// one that names the key a binding or another element got last, or one of
/// the latest four keys of GPUI's pending chord (`MAX_PENDING` in
/// `crate::web::element`'s input), is taken as that key's up. Else it pairs
/// with no down, and while the page holds keys the element releases the
/// page's keys and modifiers, not its presses (F4), unless the queue is
/// full: then the page's input is reset, its presses too; the up is not
/// forwarded. The bound of held keys ([`super::modifiers::MAX_DOWN`]) is
/// the last resort behind that.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Identity {
    Code(Code),
    Name(String),
}

pub fn identity(keystroke: &gpui::Keystroke) -> Identity {
    match code(&keystroke.key).0 {
        Code::Unidentified => Identity::Name(keystroke.key.clone()),
        code => Identity::Code(code),
    }
}

/// Whether `keystroke` is GPUI's keystroke of a modifier let go alone,
/// which it makes for its bindings (`dispatch_key_event`), not a key down.
pub fn lone_modifier(keystroke: &gpui::Keystroke) -> bool {
    keystroke.modifiers.number_of_modifiers() == 0
        && matches!(
            keystroke.key.as_str(),
            "shift" | "control" | "alt" | "platform" | "function"
        )
}

/// The modifier keys `held` names, as Servo's: Super is Meta.
pub fn held(held: gpui::Modifiers) -> Modifiers {
    let mut modifiers = Modifiers::empty();
    modifiers.set(Modifiers::CONTROL, held.control);
    modifiers.set(Modifiers::SHIFT, held.shift);
    modifiers.set(Modifiers::ALT, held.alt);
    modifiers.set(Modifiers::META, held.platform);
    modifiers
}

/// A key-down: `repeat` while the key is held. `window` is the set of
/// modifier keys the window holds now.
pub fn down(keystroke: &gpui::Keystroke, repeat: bool, window: gpui::Modifiers) -> KeyboardEvent {
    event(keystroke, KeyState::Down, repeat, window)
}

pub fn up(keystroke: &gpui::Keystroke, window: gpui::Modifiers) -> KeyboardEvent {
    event(keystroke, KeyState::Up, false, window)
}

fn event(
    keystroke: &gpui::Keystroke,
    state: KeyState,
    repeat: bool,
    window: gpui::Modifiers,
) -> KeyboardEvent {
    let (code, location) = code(&keystroke.key);
    // The keystroke's own modifiers and the window's: GPUI drops Shift
    // from a symbol key.
    let modifiers = held(keystroke.modifiers) | held(window);
    KeyboardEvent::new_without_event(
        state,
        key(keystroke, modifiers),
        code,
        location,
        modifiers,
        repeat,
        false,
    )
}

fn key(keystroke: &gpui::Keystroke, modifiers: Modifiers) -> Key {
    let chorded = modifiers.intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::META);
    // What the key typed, as with Shift: "A" for Shift+A, "!" for Shift+1.
    // A control character (Tab's "\t" in GPUI's parsed keystrokes) types
    // nothing: the key is named.
    if !chorded
        && let Some(typed) = keystroke
            .key_char
            .as_ref()
            .filter(|typed| !typed.is_empty() && !typed.chars().any(char::is_control))
    {
        return Key::Character(typed.clone());
    }
    if let Some(named) = named(&keystroke.key) {
        return named;
    }
    // A chord keeps the key's character, upper case with Shift as a
    // browser gives it: Ctrl+Shift+A is "A".
    let mut chars = keystroke.key.chars();
    match (chars.next(), chars.next()) {
        (Some(c), None) if modifiers.contains(Modifiers::SHIFT) => {
            Key::Character(c.to_uppercase().collect())
        }
        (Some(_), None) => Key::Character(keystroke.key.clone()),
        _ => Key::Named(NamedKey::Unidentified),
    }
}

/// The keys GPUI names with a word.
fn named(key: &str) -> Option<Key> {
    let named = match key {
        "space" => return Some(Key::Character(" ".to_owned())),
        "add" => return Some(Key::Character("+".to_owned())),
        "subtract" => return Some(Key::Character("-".to_owned())),
        "multiply" => return Some(Key::Character("*".to_owned())),
        "divide" => return Some(Key::Character("/".to_owned())),
        "decimal" => return Some(Key::Character(".".to_owned())),
        "separator" => return Some(Key::Character(",".to_owned())),
        "alt" => NamedKey::Alt,
        "backspace" => NamedKey::Backspace,
        "capslock" => NamedKey::CapsLock,
        "control" => NamedKey::Control,
        "delete" => NamedKey::Delete,
        "down" => NamedKey::ArrowDown,
        "end" => NamedKey::End,
        "enter" => NamedKey::Enter,
        "escape" => NamedKey::Escape,
        "f1" => NamedKey::F1,
        "f2" => NamedKey::F2,
        "f3" => NamedKey::F3,
        "f4" => NamedKey::F4,
        "f5" => NamedKey::F5,
        "f6" => NamedKey::F6,
        "f7" => NamedKey::F7,
        "f8" => NamedKey::F8,
        "f9" => NamedKey::F9,
        "f10" => NamedKey::F10,
        "f11" => NamedKey::F11,
        "f12" => NamedKey::F12,
        "home" => NamedKey::Home,
        "insert" => NamedKey::Insert,
        "left" => NamedKey::ArrowLeft,
        "pagedown" => NamedKey::PageDown,
        "pageup" => NamedKey::PageUp,
        "platform" => NamedKey::Meta,
        "right" => NamedKey::ArrowRight,
        "shift" => NamedKey::Shift,
        "tab" => NamedKey::Tab,
        "up" => NamedKey::ArrowUp,
        _ => return None,
    };
    Some(Key::Named(named))
}

/// The physical key of a US layout and its location, for the keys GPUI
/// names. A shifted symbol is the key it is on.
fn code(key: &str) -> (Code, Location) {
    let numpad = |code| (code, Location::Numpad);
    let code = match key {
        "a" => Code::KeyA,
        "b" => Code::KeyB,
        "c" => Code::KeyC,
        "d" => Code::KeyD,
        "e" => Code::KeyE,
        "f" => Code::KeyF,
        "g" => Code::KeyG,
        "h" => Code::KeyH,
        "i" => Code::KeyI,
        "j" => Code::KeyJ,
        "k" => Code::KeyK,
        "l" => Code::KeyL,
        "m" => Code::KeyM,
        "n" => Code::KeyN,
        "o" => Code::KeyO,
        "p" => Code::KeyP,
        "q" => Code::KeyQ,
        "r" => Code::KeyR,
        "s" => Code::KeyS,
        "t" => Code::KeyT,
        "u" => Code::KeyU,
        "v" => Code::KeyV,
        "w" => Code::KeyW,
        "x" => Code::KeyX,
        "y" => Code::KeyY,
        "z" => Code::KeyZ,
        "0" | ")" => Code::Digit0,
        "1" | "!" => Code::Digit1,
        "2" | "@" => Code::Digit2,
        "3" | "#" => Code::Digit3,
        "4" | "$" => Code::Digit4,
        "5" | "%" => Code::Digit5,
        "6" | "^" => Code::Digit6,
        "7" | "&" => Code::Digit7,
        "8" | "*" => Code::Digit8,
        "9" | "(" => Code::Digit9,
        "`" | "~" => Code::Backquote,
        "-" | "_" => Code::Minus,
        "=" | "+" => Code::Equal,
        "[" | "{" => Code::BracketLeft,
        "]" | "}" => Code::BracketRight,
        "\\" | "|" => Code::Backslash,
        ";" | ":" => Code::Semicolon,
        "'" | "\"" => Code::Quote,
        "," | "<" => Code::Comma,
        "." | ">" => Code::Period,
        "/" | "?" => Code::Slash,
        "add" => return numpad(Code::NumpadAdd),
        "subtract" => return numpad(Code::NumpadSubtract),
        "multiply" => return numpad(Code::NumpadMultiply),
        "divide" => return numpad(Code::NumpadDivide),
        "decimal" => return numpad(Code::NumpadDecimal),
        "separator" => return numpad(Code::NumpadComma),
        "alt" => Code::AltLeft,
        "backspace" => Code::Backspace,
        "capslock" => Code::CapsLock,
        "control" => Code::ControlLeft,
        "delete" => Code::Delete,
        "down" => Code::ArrowDown,
        "end" => Code::End,
        "enter" => Code::Enter,
        "escape" => Code::Escape,
        "f1" => Code::F1,
        "f2" => Code::F2,
        "f3" => Code::F3,
        "f4" => Code::F4,
        "f5" => Code::F5,
        "f6" => Code::F6,
        "f7" => Code::F7,
        "f8" => Code::F8,
        "f9" => Code::F9,
        "f10" => Code::F10,
        "f11" => Code::F11,
        "f12" => Code::F12,
        "home" => Code::Home,
        "insert" => Code::Insert,
        "left" => Code::ArrowLeft,
        "pagedown" => Code::PageDown,
        "pageup" => Code::PageUp,
        "platform" => Code::MetaLeft,
        "right" => Code::ArrowRight,
        "shift" => Code::ShiftLeft,
        "space" => Code::Space,
        "tab" => Code::Tab,
        "up" => Code::ArrowUp,
        _ => Code::Unidentified,
    };
    (code, Location::Standard)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A keystroke as GPUI on Linux reports it.
    fn stroke(key: &str, key_char: Option<&str>, modifiers: gpui::Modifiers) -> gpui::Keystroke {
        gpui::Keystroke {
            modifiers,
            key: key.to_owned(),
            key_char: key_char.map(str::to_owned),
        }
    }

    fn none() -> gpui::Modifiers {
        gpui::Modifiers::default()
    }

    fn shift() -> gpui::Modifiers {
        gpui::Modifiers {
            shift: true,
            ..Default::default()
        }
    }

    fn ctrl() -> gpui::Modifiers {
        gpui::Modifiers {
            control: true,
            ..Default::default()
        }
    }

    fn character(text: &str) -> Key {
        Key::Character(text.to_owned())
    }

    /// (keystroke, window modifiers) -> (key, code, location, modifiers).
    #[test]
    fn the_key_table() {
        let rows: Vec<(
            gpui::Keystroke,
            gpui::Modifiers,
            Key,
            Code,
            Location,
            Modifiers,
        )> = vec![
            // Letters, with Shift, and with Ctrl and Ctrl+Shift.
            (
                stroke("a", Some("a"), none()),
                none(),
                character("a"),
                Code::KeyA,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("a", Some("A"), shift()),
                shift(),
                character("A"),
                Code::KeyA,
                Location::Standard,
                Modifiers::SHIFT,
            ),
            (
                stroke("c", None, ctrl()),
                ctrl(),
                character("c"),
                Code::KeyC,
                Location::Standard,
                Modifiers::CONTROL,
            ),
            (
                stroke(
                    "a",
                    None,
                    gpui::Modifiers {
                        control: true,
                        shift: true,
                        ..Default::default()
                    },
                ),
                gpui::Modifiers {
                    control: true,
                    shift: true,
                    ..Default::default()
                },
                character("A"),
                Code::KeyA,
                Location::Standard,
                Modifiers::CONTROL | Modifiers::SHIFT,
            ),
            // Digits, and a shifted digit as GPUI gives it: no Shift on the
            // keystroke, Shift held in the window.
            (
                stroke("1", Some("1"), none()),
                none(),
                character("1"),
                Code::Digit1,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("!", Some("!"), none()),
                shift(),
                character("!"),
                Code::Digit1,
                Location::Standard,
                Modifiers::SHIFT,
            ),
            // Punctuation, plain and shifted.
            (
                stroke(";", Some(";"), none()),
                none(),
                character(";"),
                Code::Semicolon,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke(":", Some(":"), none()),
                shift(),
                character(":"),
                Code::Semicolon,
                Location::Standard,
                Modifiers::SHIFT,
            ),
            (
                stroke("?", Some("?"), none()),
                shift(),
                character("?"),
                Code::Slash,
                Location::Standard,
                Modifiers::SHIFT,
            ),
            (
                stroke("_", Some("_"), none()),
                shift(),
                character("_"),
                Code::Minus,
                Location::Standard,
                Modifiers::SHIFT,
            ),
            // Named keys.
            (
                stroke("space", Some(" "), none()),
                none(),
                character(" "),
                Code::Space,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("f5", None, none()),
                none(),
                Key::Named(NamedKey::F5),
                Code::F5,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("f12", None, none()),
                none(),
                Key::Named(NamedKey::F12),
                Code::F12,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("up", None, none()),
                none(),
                Key::Named(NamedKey::ArrowUp),
                Code::ArrowUp,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("left", None, none()),
                none(),
                Key::Named(NamedKey::ArrowLeft),
                Code::ArrowLeft,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("enter", None, none()),
                none(),
                Key::Named(NamedKey::Enter),
                Code::Enter,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("tab", None, none()),
                none(),
                Key::Named(NamedKey::Tab),
                Code::Tab,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("tab", Some("\t"), none()),
                none(),
                Key::Named(NamedKey::Tab),
                Code::Tab,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("tab", None, shift()),
                shift(),
                Key::Named(NamedKey::Tab),
                Code::Tab,
                Location::Standard,
                Modifiers::SHIFT,
            ),
            (
                stroke("escape", None, none()),
                none(),
                Key::Named(NamedKey::Escape),
                Code::Escape,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("backspace", None, none()),
                none(),
                Key::Named(NamedKey::Backspace),
                Code::Backspace,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("delete", None, none()),
                none(),
                Key::Named(NamedKey::Delete),
                Code::Delete,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("home", None, none()),
                none(),
                Key::Named(NamedKey::Home),
                Code::Home,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("end", None, none()),
                none(),
                Key::Named(NamedKey::End),
                Code::End,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("pageup", None, none()),
                none(),
                Key::Named(NamedKey::PageUp),
                Code::PageUp,
                Location::Standard,
                Modifiers::empty(),
            ),
            (
                stroke("pagedown", None, none()),
                none(),
                Key::Named(NamedKey::PageDown),
                Code::PageDown,
                Location::Standard,
                Modifiers::empty(),
            ),
            // The numpad: operators are known by name, digits are not.
            (
                stroke("add", Some("+"), none()),
                none(),
                character("+"),
                Code::NumpadAdd,
                Location::Numpad,
                Modifiers::empty(),
            ),
            (
                stroke("multiply", Some("*"), none()),
                none(),
                character("*"),
                Code::NumpadMultiply,
                Location::Numpad,
                Modifiers::empty(),
            ),
            (
                stroke("decimal", Some("."), none()),
                none(),
                character("."),
                Code::NumpadDecimal,
                Location::Numpad,
                Modifiers::empty(),
            ),
            (
                stroke("7", Some("7"), none()),
                none(),
                character("7"),
                Code::Digit7,
                Location::Standard,
                Modifiers::empty(),
            ),
            // Modifier keys, as GPUI would name them: one side for both.
            (
                stroke("shift", None, shift()),
                shift(),
                Key::Named(NamedKey::Shift),
                Code::ShiftLeft,
                Location::Standard,
                Modifiers::SHIFT,
            ),
            (
                stroke("control", None, ctrl()),
                ctrl(),
                Key::Named(NamedKey::Control),
                Code::ControlLeft,
                Location::Standard,
                Modifiers::CONTROL,
            ),
            (
                stroke(
                    "platform",
                    None,
                    gpui::Modifiers {
                        platform: true,
                        ..Default::default()
                    },
                ),
                none(),
                Key::Named(NamedKey::Meta),
                Code::MetaLeft,
                Location::Standard,
                Modifiers::META,
            ),
            // A key GPUI names that Servo has no name for.
            (
                stroke("back", None, none()),
                none(),
                Key::Named(NamedKey::Unidentified),
                Code::Unidentified,
                Location::Standard,
                Modifiers::empty(),
            ),
        ];
        for (stroke, window, key, code, location, modifiers) in rows {
            let event = down(&stroke, false, window).event;
            assert_eq!(
                (&event.key, event.code, event.location, event.modifiers),
                (&key, code, location, modifiers),
                "{stroke:?}"
            );
            assert_eq!(event.state, KeyState::Down);
            assert!(!event.repeat && !event.is_composing);
        }
    }

    #[test]
    fn a_held_key_repeats_and_a_release_does_not() {
        let a = stroke("a", Some("a"), none());
        assert!(down(&a, true, none()).event.repeat);
        let released = up(&a, none()).event;
        assert_eq!((released.state, released.repeat), (KeyState::Up, false));
        assert_eq!(released.key, character("a"));
    }

    #[test]
    fn super_is_meta_and_each_modifier_maps_once() {
        let all = gpui::Modifiers {
            control: true,
            alt: true,
            shift: true,
            platform: true,
            function: true,
        };
        assert_eq!(
            held(all),
            Modifiers::CONTROL | Modifiers::ALT | Modifiers::SHIFT | Modifiers::META
        );
        assert_eq!(held(none()), Modifiers::empty());
    }
}
