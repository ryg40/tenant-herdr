//! The clipboard's rules, without Servo and without a window: a stand-in
//! for Servo's read request, and a clipboard in memory for the app's.
//! Ported from the tests of an earlier implementation. Time is passed in, so
//! nothing waits.
#![allow(clippy::unwrap_used)]
use super::*;
use crate::web::input::keys;
use servo::InputEventAndId;
use std::{collections::HashMap, rc::Rc};

/// How each read was answered: with its text, or with none when it was
/// dropped, which answers Servo a failure. A read not in it waits.
#[derive(Clone, Default)]
struct Answers(Rc<RefCell<HashMap<usize, Option<String>>>>);

impl Answers {
    fn read(&self, id: usize) -> Read {
        Read {
            id,
            text: None,
            answers: self.clone(),
        }
    }

    fn of(&self, id: usize) -> Option<Option<String>> {
        self.0.borrow().get(&id).cloned()
    }
}

/// Stands in for Servo's request: answered once, as it drops.
struct Read {
    id: usize,
    text: Option<String>,
    answers: Answers,
}

impl Drop for Read {
    fn drop(&mut self) {
        let text = self.text.take();
        self.answers.0.borrow_mut().insert(self.id, text);
    }
}

fn succeed(mut read: Read, text: String) {
    read.text = Some(text);
}

/// The app's clipboard, in memory, and how often it was written.
#[derive(Default)]
struct Memory {
    text: String,
    writes: usize,
}

impl Memory {
    fn holding(text: &str) -> Self {
        Self {
            text: text.to_owned(),
            writes: 0,
        }
    }
}

impl AppClipboard for Memory {
    fn read_text(&mut self) -> Option<String> {
        (self.text.len() <= TEXT).then(|| self.text.clone())
    }

    fn write_text(&mut self, text: String) {
        self.text = text;
        self.writes += 1;
    }
}

/// A page that is shown and has the keyboard.
fn focused_page() -> Clipboard<Read> {
    let clipboard = Clipboard::new(Arc::default(), Arc::default());
    clipboard.shown(true);
    clipboard.focused(true);
    clipboard
}

/// What the UI and the engine do as the UI sends the page `keystroke` at
/// `now` and the engine hands it to Servo at once: the key through the
/// element's mapping, its grant taken as it leaves the UI. Returns the key
/// as Servo names it.
fn press(clipboard: &Clipboard<Read>, keystroke: &str, now: Instant) -> InputEventId {
    let stroke = gpui::Keystroke::parse(keystroke).unwrap();
    let event = InputEvent::Keyboard(keys::down(&stroke, false, stroke.modifiers));
    let event = InputEventAndId::from(event);
    let pressed = clipboard.waiting.pressed(&event.event, now);
    assert_eq!(pressed.is_some(), takes_grant(&event.event));
    clipboard.input(pressed, event.id, now);
    event.id
}

/// The UI's turn at `now` with the app's clipboard `memory`, for a page
/// that `serves`, then the engine's next turn.
fn serve(clipboard: &Clipboard<Read>, serves: bool, memory: &mut Memory, now: Instant) {
    clipboard.waiting.serve(serves, now, memory);
    clipboard.settle_answers(now, succeed);
    clipboard.expire(now);
}

#[test]
fn a_page_reads_the_clipboard_only_after_its_own_paste_key() {
    let answers = Answers::default();
    let page = focused_page();
    let other = focused_page();
    let mut memory = Memory::holding("zebra-umbrella-42");
    let now = Instant::now();
    // A script alone, the paste key another page got, and keys that are
    // not Servo's paste key (it wants Ctrl alone): no read.
    page.read(answers.read(0), now);
    press(&other, "ctrl-v", now);
    page.read(answers.read(1), now);
    for key in ["ctrl-shift-v", "shift-insert", "v"] {
        press(&page, key, now);
    }
    page.read(answers.read(2), now);
    serve(&page, true, &mut memory, now);
    for read in 0..3 {
        assert_eq!(answers.of(read), Some(None), "read {read} was refused");
    }
    // The paste key: one read, and only one.
    press(&page, "ctrl-v", now);
    page.read(answers.read(3), now);
    serve(&page, true, &mut memory, now);
    assert_eq!(answers.of(3), Some(Some("zebra-umbrella-42".to_owned())));
    page.read(answers.read(4), now);
    serve(&page, true, &mut memory, now);
    assert_eq!(answers.of(4), Some(None));
    // No write without a copy or cut key.
    page.write(Write::Text("forged".to_owned()), now);
    page.write(Write::Clear, now);
    serve(&page, true, &mut memory, now);
    assert_eq!(memory.writes, 0);
}

/// Each event that ends a page's grants, as the host or the UI does it.
const ENDS: [&str; 7] = [
    "hide",
    "keyboard loss",
    "load, reload or history step",
    "another address",
    "window no longer active",
    "deadline",
    "close",
];

fn end(page: Clipboard<Read>, event: &str, now: Instant) -> (Option<Clipboard<Read>>, Instant) {
    match event {
        // `View::apply_changes`.
        "hide" => page.shown(false),
        // `Out::Focus` as the router applies a focus change.
        "keyboard loss" => page.focused(false),
        // `Host::navigate`, and the delegate's report of a load start.
        "load, reload or history step" => page.forget(),
        // The delegate's report of another address.
        "another address" => page.forget(),
        // The UI's blur (`WebState::release_input`): GPUI moves the focus
        // out of a window that stops being the active one.
        "window no longer active" => page.waiting.revoke(),
        "deadline" => return (Some(page), now + GESTURE),
        "close" => return (None, now),
        _ => unreachable!("an event of ENDS"),
    }
    (Some(page), now)
}

#[test]
fn no_grant_outlives_any_event_that_ends_it() {
    let now = Instant::now();
    for event in ENDS {
        let answers = Answers::default();
        let page = focused_page();
        let mut memory = Memory::holding("kiwi-lantern-7");
        // A read that waits for the UI, a paste key not used yet, and a
        // copy key whose text has not come.
        press(&page, "ctrl-v", now);
        page.read(answers.read(0), now);
        press(&page, "ctrl-v", now);
        press(&page, "ctrl-c", now);
        let (page, later) = end(page, event, now);
        let Some(page) = page else {
            assert_eq!(answers.of(0), Some(None), "{event}: the read was answered");
            continue;
        };
        if event == "hide" || event == "keyboard loss" {
            // Hidden or without the keyboard, a fresh key grants nothing.
            press(&page, "ctrl-v", later);
            page.read(answers.read(2), later);
            press(&page, "ctrl-c", later);
            page.write(Write::Text("hidden-77".to_owned()), later);
            serve(&page, true, &mut memory, later);
            assert_eq!(answers.of(2), Some(None), "{event}: no read");
            assert_eq!(memory.writes, 0, "{event}: no write");
            // The page is back, with the keyboard, under the same document.
            page.shown(true);
            page.focused(true);
        }
        page.read(answers.read(1), later);
        page.write(Write::Text("velvet-anchor-58".to_owned()), later);
        serve(&page, true, &mut memory, later);
        assert_eq!(
            answers.of(0),
            Some(None),
            "{event}: the waiting read failed"
        );
        assert_eq!(
            answers.of(1),
            Some(None),
            "{event}: the unused paste key ended"
        );
        assert_eq!(memory.writes, 0, "{event}: the copy key ended");
    }
}

#[test]
fn a_page_the_ui_does_not_serve_gets_nothing_and_its_read_fails() {
    let answers = Answers::default();
    let page = focused_page();
    let mut memory = Memory::holding("orbit-pepper-19");
    let now = Instant::now();
    // The UI's check: hidden, no keyboard, or a window that is not active.
    press(&page, "ctrl-v", now);
    page.read(answers.read(0), now);
    press(&page, "ctrl-c", now);
    page.write(Write::Text("saffron-ferry-24".to_owned()), now);
    serve(&page, false, &mut memory, now);
    assert_eq!(answers.of(0), Some(None));
    assert_eq!(
        (memory.text.as_str(), memory.writes),
        ("orbit-pepper-19", 0)
    );
}

#[test]
fn one_copy_or_cut_is_one_change_of_the_clipboard() {
    let answers = Answers::default();
    let page = focused_page();
    let mut memory = Memory::holding("ember-1204-sentinel");
    let now = Instant::now();
    // The copy of a selection: Servo's text, then its report of the key.
    let copy = press(&page, "ctrl-c", now);
    page.write(Write::Text("maple-signal-31".to_owned()), now);
    page.handled(copy, now);
    serve(&page, true, &mut memory, now);
    assert_eq!(
        (memory.text.as_str(), memory.writes),
        ("maple-signal-31", 1)
    );
    // A copy event the page fills: a clear, then its texts. The UI's turn
    // between them changes nothing; the report of the key makes its last
    // text the one change.
    let filled = press(&page, "ctrl-c", now);
    page.write(Write::Clear, now);
    page.write(Write::Text("first".to_owned()), now);
    serve(&page, true, &mut memory, now);
    page.write(Write::Text("plum-harbor-12".to_owned()), now);
    page.handled(filled, now);
    serve(&page, true, &mut memory, now);
    assert_eq!((memory.text.as_str(), memory.writes), ("plum-harbor-12", 2));
    // A cut, then the paste at once: the paste gets the cut's text, and
    // the clipboard changed once for the cut.
    let cut = press(&page, "ctrl-x", now);
    press(&page, "ctrl-v", now);
    page.write(Write::Text("tundra-violin-36".to_owned()), now);
    page.read(answers.read(0), now);
    serve(&page, true, &mut memory, now);
    page.handled(cut, now);
    serve(&page, true, &mut memory, now);
    assert_eq!(answers.of(0), Some(Some("tundra-violin-36".to_owned())));
    assert_eq!(memory.writes, 3);
}

#[test]
fn text_over_the_bound_changes_nothing_and_pastes_nothing() {
    let answers = Answers::default();
    let page = focused_page();
    let mut memory = Memory::holding("cobalt-lantern-77");
    let now = Instant::now();
    let long = "x".repeat(TEXT + 1);
    // A selection over the bound.
    let first = press(&page, "ctrl-c", now);
    page.write(Write::Text(long.clone()), now);
    page.handled(first, now);
    serve(&page, true, &mut memory, now);
    // A filled copy with one text over the bound, in either order.
    for texts in [
        [long.clone(), "short".to_owned()],
        ["short".to_owned(), long.clone()],
    ] {
        let copy = press(&page, "ctrl-c", now);
        page.write(Write::Clear, now);
        for text in texts {
            page.write(Write::Text(text), now);
        }
        page.handled(copy, now);
        serve(&page, true, &mut memory, now);
    }
    assert_eq!(
        (memory.text.as_str(), memory.writes),
        ("cobalt-lantern-77", 0)
    );
    // A paste of text over the bound gets none.
    memory.text = long;
    press(&page, "ctrl-v", now);
    page.read(answers.read(0), now);
    serve(&page, true, &mut memory, now);
    assert_eq!(answers.of(0), Some(None));
}

#[test]
fn no_read_is_left_open() {
    let answers = Answers::default();
    let page = focused_page();
    let now = Instant::now();
    // The UI answers none: a full waiting place refuses the next at once.
    for read in 0..=WAITING {
        press(&page, "ctrl-v", now);
        page.read(answers.read(read), now);
    }
    assert_eq!(answers.of(WAITING), Some(None));
    assert!((0..WAITING).all(|read| answers.of(read).is_none()));
    // The engine wakes at the first deadline and fails what waits.
    let deadline = page.deadline().unwrap();
    page.expire(deadline - Duration::from_millis(1));
    assert!(answers.of(0).is_none());
    page.expire(deadline);
    assert!((0..WAITING).all(|read| answers.of(read) == Some(None)));
    assert_eq!(page.deadline(), None, "no timer while nothing waits");
    assert!(page.waiting.take().reads.is_empty());
    // A page that closes answers what waits.
    press(&page, "ctrl-v", now);
    page.read(answers.read(9), now);
    drop(page);
    assert_eq!(answers.of(9), Some(None));
}
