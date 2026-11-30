//! A page's clipboard. Ported from an earlier implementation,
//! whose rules cost several rounds; each rule below names where it holds.
//!
//! Servo asks its host to read, write or clear the clipboard on the
//! engine's thread ([`ClipboardDelegate`]); the app's clipboard lives on the
//! UI thread, and the engine's thread never touches GPUI. A request crosses
//! over through the page's [`Waiting`], which both threads share: the
//! engine keeps Servo's handle to a read and names it by a number, the UI
//! finds what the page asked when the page's notifier wakes it
//! (`crate::web::element`'s wake), does it with the app's clipboard
//! ([`Waiting::serve`], behind [`AppClipboard`]), and puts the answer to a
//! read back in the same [`Waiting`], with a wake. Neither thread waits for
//! the other. Text only: no files, images or HTML.
//!
//! The pinned Servo (1879c93b) reads the clipboard for the paste key and
//! fires the page's `paste` event with the text; and for
//! `navigator.clipboard.readText()`, which exists only with
//! `dom_async_clipboard_enabled` and then reads without asking anyone. It
//! writes for the copy and cut keys, for a copy or cut event the page fills
//! itself (which clears the clipboard first), and for
//! `navigator.clipboard.writeText()` behind the same preference
//! (`handle_clipboard_action`, `components/script/dom/document/editing.rs`).
//! `document.execCommand` runs no clipboard command there. So the host
//! holds the rule itself, whatever Servo's preferences say, for a page that
//! is shown and has the keyboard:
//!
//! - Rule (grant): the paste key grants the page one read, and the copy
//!   and cut keys grant writes, each for [`GESTURE`] ([`Grant`]). The keys
//!   are Servo's own (`editing_action_from_keyboard_event`): V, C or X down
//!   with Ctrl and nothing else held ([`gesture`]). The UI puts the grant on
//!   the key as it sends it (`crate::web::engine::Page::key`): a key that
//!   waited past the end of the page's grants or its deadline still reaches
//!   the page, with no grant. Every other read is refused, and every other
//!   write changes nothing.
//! - Rule (end): a grant ends at its deadline. Every grant of a page ends
//!   when the page hides ([`Clipboard::shown`]), loses the keyboard
//!   ([`Clipboard::focused`], and the UI's [`Waiting::revoke`] at the blur),
//!   starts a load, a reload or a history step (the host's navigation, and
//!   Servo's report of a load), shows another address (Servo's report of
//!   it, also for a document restored from history, which starts no load),
//!   or closes (the clipboard drops with the page), and when its window
//!   stops being the active one (the UI's blur: GPUI moves the focus out of
//!   a window that stops being the active one). Each of them advances the
//!   page's generation, which a grant must still have. The engine checks a
//!   grant as the key arrives, as the page asks, as the UI's answer
//!   arrives, and as it hands a write over; the UI checks it, the window's
//!   activity and the page's keyboard before it touches the clipboard.
//! - Rule (one change): one copy or cut is one change of the clipboard. The
//!   text of a selection goes to the UI as Servo makes it, ahead of every
//!   later read of the page, which the UI serves after the write. A copy
//!   event the page fills waits ([`Filled`]): Servo sends a clear first,
//!   then each text of the event, and no sign of the last one. The copy
//!   ends, and goes to the UI, at the next clear, which starts another
//!   copy, at the page's next read, or at Servo's report that it handled a
//!   copy or cut key, whichever is first. Its last text is the change, a
//!   clear when it has none; with one text over [`TEXT`] the whole copy
//!   changes nothing. A copy that waits past the end of its own grant
//!   changes nothing either, and is dropped before a later key's copy, with
//!   the keys of that grant ([`Clipboard::retire`]).
//! - Rule (text): text only, at most [`TEXT`] bytes a copy or a paste.
//! - Rule (no read left open): Servo's paste waits on the page's script
//!   thread for its answer, so no read is left open. A full waiting place
//!   ([`WAITING`]), the end of the page's grants and its deadline drop it,
//!   and a dropped request answers Servo a failure by itself
//!   (`StringRequest`'s drop, `components/servo/clipboard_delegate.rs`). The
//!   engine's loop wakes at the deadline of the first read that waits
//!   ([`Clipboard::deadline`]), whatever the UI does.
//!
//! `dom_async_clipboard_enabled` stays off (Servo's default; the engine
//! sets no preference): Servo names only the `WebView` of a request, not its
//! frame or document, so with it a script of any frame could take the read
//! that a paste key grants.
//!
//! Bounds: [`TEXT`] bytes of text per copy and per paste, [`WAITING`] reads
//! of one page waiting at once, [`GESTURE`] per grant, [`UNHANDLED`] copy
//! keys remembered.
use super::{Notifier, lock};
use servo::{
    ClipboardDelegate, InputEvent, InputEventId, Key, KeyState, Modifiers, StringRequest, WebView,
};
use std::{
    cell::{Cell, RefCell},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

/// Bytes of text one copy or one paste carries at most: 1 MiB. A longer
/// copy changes nothing, and a paste of longer text gets none.
pub const TEXT: usize = 1 << 20;

/// Reads of one page that wait for the UI at once; one more is refused.
pub(super) const WAITING: usize = 4;

/// How long after the paste, copy or cut key the page may use it: the
/// transient activation that browsers give a page after a key. Servo asks
/// while it handles the key, well within it, also in a debug build.
pub(super) const GESTURE: Duration = Duration::from_secs(5);

/// Copy and cut keys that Servo has not reported handled, which the engine
/// remembers at most: past them it forgets the oldest, and only whether
/// more than one waits matters.
const UNHANDLED: usize = 8;

/// A write a page asked for.
#[derive(Debug, Eq, PartialEq)]
pub enum Write {
    Clear,
    Text(String),
}

/// What lets a page use the clipboard: the key the UI sent it, until its
/// deadline, while the page's grants keep the generation it was given in.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Grant {
    deadline: Instant,
    generation: u64,
}

/// What a page asked of the clipboard and the UI has not done yet, each
/// with the grant that let it.
#[derive(Debug, Default)]
pub struct Asks {
    /// Only the latest write counts.
    pub write: Option<(Write, Grant)>,
    /// The reads, by number, oldest first.
    pub reads: Vec<(u64, Grant)>,
}

/// The app's clipboard as the UI reads and writes it: GPUI's in the app
/// (`crate::web::element`'s clipboard), one in memory in the tests. No test
/// touches the system's clipboard.
pub trait AppClipboard {
    /// Its text, if it holds text of at most [`TEXT`] bytes.
    fn read_text(&mut self) -> Option<String>;
    fn write_text(&mut self, text: String);
}

/// A page's [`Asks`], shared by the engine's thread and the UI; the
/// generation of the page's grants, which either side advances to end them
/// all; and the UI's answers to reads, which the engine takes at its next
/// turn. Locks held only to copy a value in or out.
#[derive(Default)]
pub struct Waiting {
    asks: Mutex<Asks>,
    generation: AtomicU64,
    /// At most [`WAITING`]: the UI answers only reads the engine holds.
    answers: Mutex<Vec<(u64, Option<String>)>>,
}

impl Waiting {
    fn with<T>(&self, change: impl FnOnce(&mut Asks) -> T) -> T {
        change(&mut lock(&self.asks))
    }

    /// Everything that waits, for the UI to do now.
    pub fn take(&self) -> Asks {
        self.with(std::mem::take)
    }

    /// Whether `grant` still lets the page use the clipboard `now`.
    pub fn holds(&self, grant: Grant, now: Instant) -> bool {
        now < grant.deadline && grant.generation == self.generation.load(Ordering::Acquire)
    }

    /// Ends every grant of the page; what waited for the UI no longer
    /// holds and goes (its reads fail at the engine's next turn, or at
    /// their deadline).
    pub fn revoke(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
        drop(self.take());
    }

    /// The grant the UI puts on `event` as it sends it `now`, if it is a
    /// paste, a copy or a cut key.
    pub fn pressed(&self, event: &InputEvent, now: Instant) -> Option<Pressed> {
        Some(Pressed {
            gesture: gesture(event)?,
            grant: self.grant(now, GESTURE),
        })
    }

    fn grant(&self, now: Instant, length: Duration) -> Grant {
        Grant {
            // At the end of the clock, a grant that has ended.
            deadline: now.checked_add(length).unwrap_or(now),
            generation: self.generation.load(Ordering::Acquire),
        }
    }

    /// The UI's turn, at `now`, for a page that `serves`: shown, with the
    /// keyboard, in the active window. The page's write first, then each
    /// read, answered from `clipboard` once for all of them. A refused read
    /// is answered with nothing, which fails it. Whether an answer waits for
    /// the engine now (it wakes the engine). Cheap when the page asked
    /// nothing.
    pub fn serve(&self, serves: bool, now: Instant, clipboard: &mut impl AppClipboard) -> bool {
        let asks = self.take();
        let holds = |grant: Grant| serves && self.holds(grant, now);
        // Servo made the write before each read that waits with it, so a
        // paste after a cut gets the cut's text.
        if let Some((write, grant)) = asks.write
            && holds(grant)
        {
            clipboard.write_text(match write {
                Write::Text(text) => text,
                // GPUI empties no clipboard; empty text is the nearest.
                Write::Clear => String::new(),
            });
        }
        if asks.reads.is_empty() {
            return false;
        }
        let served = asks.reads.iter().any(|(_, grant)| holds(*grant));
        // Read once for every read that waits, and never again for them.
        let text = if served { clipboard.read_text() } else { None };
        let mut answers = lock(&self.answers);
        for (number, grant) in asks.reads {
            answers.push((number, text.clone().filter(|_| holds(grant))));
        }
        true
    }
}

/// A paste, copy or cut key, with the grant it had as the UI sent it.
#[derive(Clone, Copy, Debug)]
pub struct Pressed {
    gesture: Gesture,
    grant: Grant,
}

/// What a key asks of the clipboard.
#[derive(Clone, Copy, Debug)]
enum Gesture {
    /// A copy or a cut.
    Copy,
    Paste,
}

/// The keys Servo turns into a paste, a copy or a cut
/// (`editing_action_from_keyboard_event` at 1879c93b, whose shortcut
/// matcher wants the modifiers exactly): V, C or X going down with Ctrl and
/// nothing else held. The element sends no `InputEvent::EditingAction`.
fn gesture(event: &InputEvent) -> Option<Gesture> {
    let InputEvent::Keyboard(key) = event else {
        return None;
    };
    let key = &key.event;
    if key.state != KeyState::Down || key.modifiers != Modifiers::CONTROL {
        return None;
    }
    let Key::Character(typed) = &key.key else {
        return None;
    };
    if typed.eq_ignore_ascii_case("v") {
        Some(Gesture::Paste)
    } else if typed.eq_ignore_ascii_case("c") || typed.eq_ignore_ascii_case("x") {
        Some(Gesture::Copy)
    } else {
        None
    }
}

/// Whether `event` is the key that takes a paste, copy or cut key's grant:
/// the engine notes the grant with the id Servo gives this event, not a
/// modifier key it sends ahead of it.
pub(super) fn takes_grant(event: &InputEvent) -> bool {
    gesture(event).is_some()
}

/// The copy and cut keys the UI sent the page.
struct Copying {
    /// The grant of the latest key.
    grant: Grant,
    /// The keys as Servo named them, each with its own grant, oldest
    /// first, until Servo reports them handled or their grant ends: a clear
    /// until then starts a copy that waits for its texts.
    keys: Vec<(InputEventId, Grant)>,
}

/// A copy or cut event the page filled, from Servo's clear until the copy
/// ends: nothing of it has reached the UI.
struct Filled {
    grant: Grant,
    /// The last text of the copy, which the clipboard gets.
    text: Option<String>,
    /// Whether Servo sent a text of this copy.
    texts: bool,
    /// Whether one text was over [`TEXT`]: the copy then changes nothing.
    over: bool,
}

/// A read that waits for the UI.
struct Held<R> {
    number: u64,
    grant: Grant,
    request: R,
}

/// One page's clipboard on the engine's thread: Servo's reads (`R`) that
/// wait for the UI, and the keys that let the page use the clipboard.
pub(super) struct Clipboard<R = StringRequest> {
    reads: RefCell<Vec<Held<R>>>,
    next: Cell<u64>,
    shown: Cell<bool>,
    focused: Cell<bool>,
    /// The paste key's grant, until a read uses it.
    paste: Cell<Option<Grant>>,
    copy: RefCell<Option<Copying>>,
    /// The copy the page fills now, if Servo sent its clear and not its end.
    filled: RefCell<Option<Filled>>,
    waiting: Arc<Waiting>,
    notifier: Arc<Notifier>,
}

impl<R> Clipboard<R> {
    pub(super) fn new(waiting: Arc<Waiting>, notifier: Arc<Notifier>) -> Self {
        Self {
            reads: RefCell::default(),
            next: Cell::new(0),
            shown: Cell::new(false),
            focused: Cell::new(false),
            paste: Cell::new(None),
            copy: RefCell::new(None),
            filled: RefCell::new(None),
            waiting,
            notifier,
        }
    }

    /// Notes a key the UI sent the page, which Servo named `id`, as the
    /// engine hands it to Servo `now`. A key that waited past the end of
    /// the page's grants or past its deadline gets no grant, nor one that
    /// arrives while the page is hidden or has not the keyboard.
    pub(super) fn input(&self, pressed: Option<Pressed>, id: InputEventId, now: Instant) {
        let Some(Pressed { gesture, grant }) = pressed.filter(|_| self.keyboard()) else {
            return;
        };
        let grant = Some(grant).filter(|grant| self.waiting.holds(*grant, now));
        match gesture {
            Gesture::Paste => self.paste.set(grant),
            Gesture::Copy => {
                let Some(grant) = grant else {
                    self.copy.borrow_mut().take();
                    return;
                };
                self.retire(now);
                let mut copy = self.copy.borrow_mut();
                let copying = copy.get_or_insert_with(|| Copying {
                    grant,
                    keys: Vec::new(),
                });
                copying.grant = grant;
                if copying.keys.len() == UNHANDLED {
                    copying.keys.remove(0);
                }
                copying.keys.push((id, grant));
            }
        }
    }

    /// Servo has handled the copy or cut key it named `id`, and every one
    /// before it: the copy the page filled has all its texts, and goes to
    /// the UI now. Servo sends this report between two events, never
    /// inside one copy.
    pub(super) fn handled(&self, id: InputEventId, now: Instant) {
        {
            let mut copy = self.copy.borrow_mut();
            let Some(copying) = copy.as_mut() else {
                return;
            };
            let Some(place) = copying.keys.iter().position(|(key, _)| *key == id) else {
                return;
            };
            copying.keys.drain(..=place);
        }
        self.end_copy(now);
    }

    /// Rule (end): a page that hides loses every grant.
    pub(super) fn shown(&self, shown: bool) {
        self.shown.set(shown);
        if !shown {
            self.forget();
        }
    }

    /// Rule (end): a page that loses the keyboard loses every grant.
    pub(super) fn focused(&self, focused: bool) {
        self.focused.set(focused);
        if !focused {
            self.forget();
        }
    }

    /// Ends every grant of the page: the keys pressed before, what waits
    /// for the UI, and the reads that wait, which answers Servo a failure.
    /// They were for the document the page showed with the keyboard.
    pub(super) fn forget(&self) {
        self.paste.set(None);
        self.copy.borrow_mut().take();
        self.filled.borrow_mut().take();
        self.waiting.revoke();
        lock(&self.waiting.answers).clear();
        let dropped = std::mem::take(&mut *self.reads.borrow_mut());
        drop(dropped);
    }

    /// Drops the copy the page fills and each unhandled key whose own grant
    /// no longer holds `now`, before a later copy: a copy under a grant
    /// that ended changes nothing, and takes no text of another copy with
    /// it. Servo's late report for such a key then ends no copy.
    fn retire(&self, now: Instant) {
        let waiting = &self.waiting;
        self.filled
            .borrow_mut()
            .take_if(|filled| !waiting.holds(filled.grant, now));
        if let Some(copying) = self.copy.borrow_mut().as_mut() {
            copying.keys.retain(|(_, grant)| waiting.holds(*grant, now));
        }
    }

    fn keyboard(&self) -> bool {
        self.shown.get() && self.focused.get()
    }

    /// When the first read that waits must be answered, if one waits: the
    /// engine wakes then to answer it a failure, if the UI did not.
    pub(super) fn deadline(&self) -> Option<Instant> {
        self.reads
            .borrow()
            .iter()
            .map(|held| held.grant.deadline)
            .min()
    }

    /// Drops each read whose grant no longer holds `now`, which answers
    /// Servo a failure, and its number from what the UI finds.
    pub(super) fn expire(&self, now: Instant) {
        let waiting = &self.waiting;
        let ended: Vec<Held<R>> = self
            .reads
            .borrow_mut()
            .extract_if(.., |held| !waiting.holds(held.grant, now))
            .collect();
        if ended.is_empty() {
            return;
        }
        waiting.with(|asks| {
            asks.reads
                .retain(|(number, _)| ended.iter().all(|held| held.number != *number));
        });
        drop(ended);
    }

    /// Hands Servo's read to the UI, or drops it, which answers Servo a
    /// failure.
    fn read(&self, request: R, now: Instant) {
        // Servo made the copy before this read, which is of another event.
        self.end_copy(now);
        // One press lets one read through, answered or not.
        let grant = self.paste.take().filter(|grant| {
            self.waiting.holds(*grant, now)
                && self.keyboard()
                && self.reads.borrow().len() < WAITING
        });
        let Some(grant) = grant else {
            drop(request);
            return;
        };
        let number = self.next.replace(self.next.get().wrapping_add(1));
        self.reads.borrow_mut().push(Held {
            number,
            grant,
            request,
        });
        self.waiting.with(|asks| asks.reads.push((number, grant)));
        self.notifier.notify();
    }

    /// Takes Servo's write: the text of a selection goes to the UI, and a
    /// copy the page fills waits for its end.
    fn write(&self, write: Write, now: Instant) {
        let Some(grant) = self.copy.borrow().as_ref().map(|copying| copying.grant) else {
            return;
        };
        if !self.keyboard() || !self.waiting.holds(grant, now) {
            return;
        }
        // This write is of a grant that holds: what an ended one left is
        // no part of it.
        self.retire(now);
        let unhandled = self
            .copy
            .borrow()
            .as_ref()
            .map_or(0, |copying| copying.keys.len());
        let text = match write {
            Write::Clear => {
                // One copy has one clear: this one starts another.
                self.end_copy(now);
                if unhandled == 0 {
                    // No key whose report would end the copy.
                    self.hand_over(Write::Clear, grant, now);
                } else {
                    *self.filled.borrow_mut() = Some(Filled {
                        grant,
                        text: None,
                        texts: false,
                        over: false,
                    });
                }
                return;
            }
            Write::Text(text) => text,
        };
        // After a text of a filled copy, a text is the copy's next one, or
        // the selection that the next key copied: with one key unhandled,
        // it is the copy's.
        let next = self
            .filled
            .borrow()
            .as_ref()
            .is_some_and(|filled| filled.texts && unhandled > 1);
        if next {
            self.end_copy(now);
        }
        if let Some(filled) = self.filled.borrow_mut().as_mut() {
            filled.texts = true;
            filled.over |= text.len() > TEXT;
            // A copy over the limit keeps no text.
            filled.text = (!filled.over).then_some(text);
            return;
        }
        if text.len() <= TEXT {
            self.hand_over(Write::Text(text), grant, now);
        }
    }

    /// Ends the copy the page fills, if one waits: hands its last text to
    /// the UI, or its clear when it has no text, or nothing when a text of
    /// it was over [`TEXT`].
    fn end_copy(&self, now: Instant) {
        let Some(filled) = self.filled.borrow_mut().take() else {
            return;
        };
        if filled.over {
            return;
        }
        let write = filled.text.map_or(Write::Clear, Write::Text);
        self.hand_over(write, filled.grant, now);
    }

    /// Hands `write` to the UI, if its grant still holds. Only the latest
    /// write waits there.
    fn hand_over(&self, write: Write, grant: Grant, now: Instant) {
        if !self.keyboard() || !self.waiting.holds(grant, now) {
            return;
        }
        self.waiting.with(|asks| asks.write = Some((write, grant)));
        self.notifier.notify();
    }

    /// The UI's answer to read `number`, arrived `now`: the clipboard's
    /// text, which `succeed` hands Servo, or none. An answer after the
    /// read's deadline, after its grant ended, or over [`TEXT`] is a
    /// failure. A read that is gone was dropped, which answered Servo.
    fn settle(
        &self,
        number: u64,
        text: Option<String>,
        now: Instant,
        succeed: impl FnOnce(R, String),
    ) {
        let held = {
            let mut reads = self.reads.borrow_mut();
            let Some(place) = reads.iter().position(|held| held.number == number) else {
                return;
            };
            reads.remove(place)
        };
        let holds = self.keyboard() && self.waiting.holds(held.grant, now);
        match text.filter(|text| holds && text.len() <= TEXT) {
            Some(text) => succeed(held.request, text),
            // Dropped, it answers Servo a failure.
            None => drop(held.request),
        }
    }

    /// The answers the UI put back since the engine's last turn, each
    /// settled `now` with `succeed`.
    fn settle_answers(&self, now: Instant, mut succeed: impl FnMut(R, String)) {
        let answers = std::mem::take(&mut *lock(&self.waiting.answers));
        for (number, text) in answers {
            self.settle(number, text, now, &mut succeed);
        }
    }
}

impl Clipboard {
    /// At each turn of the engine: the UI's answers first, then the reads
    /// whose time is up.
    pub(super) fn turn(&self, now: Instant) {
        self.settle_answers(now, StringRequest::success);
        self.expire(now);
    }
}

impl ClipboardDelegate for Clipboard {
    fn clear(&self, _: WebView) {
        self.write(Write::Clear, Instant::now());
    }

    fn get_text(&self, _: WebView, request: StringRequest) {
        self.read(request, Instant::now());
    }

    fn set_text(&self, _: WebView, text: String) {
        self.write(Write::Text(text), Instant::now());
    }
}

#[cfg(test)]
mod tests;
