//! What Servo reports of a page, for the UI: one slot per page, in which
//! the latest report wins. No queue: the UI reads the slot when the page's
//! [`super::notify::Notifier`] wakes it, and sees only the newest state.
//!
//! Texts are kept as `Arc<str>`, made and freed outside the lock, so a read
//! under the lock copies two pointers and allocates nothing. They come from
//! the page, so they are kept as one-line labels ([`label`]).
use std::sync::{
    Arc, Mutex, MutexGuard, PoisonError,
    atomic::{AtomicU64, Ordering},
};

/// The longest address the slot keeps, in bytes; a `data:` address can hold
/// a whole document. A longer one ends in `…`.
pub const MAX_URL: usize = 8 * 1024;

/// The longest title the slot keeps, in bytes. A longer one ends in `…`.
pub const MAX_TITLE: usize = 1024;

/// What the policy refused of a page's own, so a mod can tell them apart.
/// Servo 1879c93b downloads nothing, so no refusal is a download
/// (`super::policy`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// A navigation of the page itself: a link, a form, a script.
    Navigation,
    /// A new window (`window.open`, `target=_blank`, Ctrl+click), whose
    /// address the policy refused (`super::engine::host::opened`).
    NewWindow,
}

impl Refusal {
    /// The name a mod reads.
    pub fn name(self) -> &'static str {
        match self {
            Self::Navigation => "navigation",
            Self::NewWindow => "new-window",
        }
    }
}

/// A page's state as Servo last reported it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PageEvents {
    pub url: Option<Arc<str>>,
    pub title: Option<Arc<str>>,
    /// From the start of a load until it completes or stops.
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    /// What the policy last refused of the page's own (a navigation or a
    /// new window) and its scheme, and how many refusals there were, so the
    /// UI tells each one.
    pub refused: Option<(Refusal, Arc<str>)>,
    pub refusals: u64,
}

#[derive(Default)]
pub(super) struct Events {
    slot: Mutex<PageEvents>,
    /// One more for each change, so the UI can tell whether what a mod reads
    /// changed since it last looked.
    version: AtomicU64,
}

impl Events {
    fn slot(&self) -> MutexGuard<'_, PageEvents> {
        self.slot.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The latest state. Clones two `Arc`s under the lock.
    pub(super) fn read(&self) -> PageEvents {
        self.slot().clone()
    }

    /// How many changes the slot has had.
    pub(super) fn version(&self) -> u64 {
        self.version.load(Ordering::Acquire)
    }

    /// Counts one change; the update returns whether it was one.
    fn changed(&self, changed: bool) -> bool {
        if changed {
            self.version.fetch_add(1, Ordering::AcqRel);
        }
        changed
    }

    /// Each update below says whether the state changed, so that only a
    /// change wakes the UI.
    pub(super) fn url(&self, url: &str) -> bool {
        let url = label(url, MAX_URL);
        let old = {
            let mut slot = self.slot();
            if slot.url.as_deref() == Some(&*url) {
                return false;
            }
            slot.url.replace(url)
        };
        drop(old);
        self.changed(true)
    }

    pub(super) fn title(&self, title: Option<&str>) -> bool {
        let title = title.map(|title| label(title, MAX_TITLE));
        let old = {
            let mut slot = self.slot();
            if slot.title == title {
                return false;
            }
            std::mem::replace(&mut slot.title, title)
        };
        drop(old);
        self.changed(true)
    }

    pub(super) fn loading(&self, loading: bool) -> bool {
        let changed = {
            let mut slot = self.slot();
            let changed = slot.loading != loading;
            slot.loading = loading;
            changed
        };
        self.changed(changed)
    }

    /// The policy refused a navigation or a new window of the page's own
    /// to `scheme`.
    pub(super) fn refused(&self, kind: Refusal, scheme: &str) -> bool {
        let scheme = label(scheme, MAX_TITLE);
        let old = {
            let mut slot = self.slot();
            slot.refusals += 1;
            slot.refused.replace((kind, scheme))
        };
        drop(old);
        self.changed(true)
    }

    pub(super) fn history(&self, back: bool, forward: bool) -> bool {
        let changed = {
            let mut slot = self.slot();
            let changed = (slot.can_go_back, slot.can_go_forward) != (back, forward);
            slot.can_go_back = back;
            slot.can_go_forward = forward;
            changed
        };
        self.changed(changed)
    }
}

/// Whether `c` would break a one-line label: a control character (line
/// breaks and tabs among them), the Unicode line and paragraph separators,
/// or a mark that reorders the text around it (the Unicode bidirectional
/// formatting characters).
fn breaks_a_label(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{2028}' | '\u{2029}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

/// Text from a page or an error as a one-line label of at most `max` bytes.
/// Rule: text that a mod may show as a label or that is logged has no
/// control character, no line or paragraph separator and no bidirectional
/// formatting character; each one becomes a space. Then it is cut as by
/// [`bounded`]. One scan makes the clean copy and stops with it. Bound
/// (review 6 minor): the copy grows while it holds at most `max` bytes, and
/// a cleaned character can shrink (a 3-byte mark becomes a 1-byte space), so
/// the scan reads at most `max + 2` characters of `text`, at most
/// `4 * (max + 2)` bytes; the copy holds at most `max + 4` bytes, the label
/// at most `max`.
pub(super) fn label(text: &str, max: usize) -> Arc<str> {
    let mut clean = String::with_capacity(text.len().min(max.saturating_add(4)));
    for c in text.chars() {
        if clean.len() > max {
            break;
        }
        clean.push(if breaks_a_label(c) { ' ' } else { c });
    }
    bounded(&clean, max)
}

/// `text` cut to at most `max` bytes at a character boundary; a cut text
/// ends in `…`, within the bound.
pub(super) fn bounded(text: &str, max: usize) -> Arc<str> {
    if text.len() <= max {
        return Arc::from(text);
    }
    const MORE: &str = "…";
    let mut end = max.saturating_sub(MORE.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut cut = String::with_capacity(end + MORE.len());
    cut.push_str(&text[..end]);
    cut.push_str(MORE);
    Arc::from(cut)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_latest_report_wins_for_each_page() {
        let (first, second) = (Events::default(), Events::default());
        assert!(first.url("data:,one"));
        assert!(first.url("data:,two"));
        assert!(!first.url("data:,two"), "the same address is no change");
        assert!(first.title(Some("Two")));
        assert!(first.loading(true));
        assert!(first.loading(false));
        assert!(first.history(true, false));
        assert!(!first.history(true, false));
        assert_eq!(
            first.read(),
            PageEvents {
                url: Some("data:,two".into()),
                title: Some("Two".into()),
                loading: false,
                can_go_back: true,
                can_go_forward: false,
                refused: None,
                refusals: 0,
            }
        );
        // Another page's slot is its own.
        assert_eq!(second.read(), PageEvents::default());
        assert!(first.title(None));
        assert_eq!(first.read().title, None);
    }

    #[test]
    fn long_texts_are_cut_at_a_character_boundary() {
        let title = "é".repeat(MAX_TITLE);
        let cut = bounded(&title, MAX_TITLE);
        assert!(cut.len() <= MAX_TITLE);
        assert!(cut.ends_with('…'));
        assert!(cut.trim_end_matches('…').chars().all(|c| c == 'é'));
        assert_eq!(&*bounded("short", MAX_TITLE), "short");
        let url = format!("data:,{}", "a".repeat(2 * MAX_URL));
        assert!(bounded(&url, MAX_URL).len() <= MAX_URL);
    }

    #[test]
    fn a_label_has_no_control_or_reordering_character() {
        let events = Events::default();
        let before = events.version();
        assert!(events.title(Some("a\nb\u{202E}c\u{7}d\u{2066}")));
        assert_eq!(events.read().title.as_deref(), Some("a b c d "));
        assert_eq!(events.version(), before + 1);
        assert!(
            !events.title(Some("a b c d ")),
            "the same label is no change"
        );
        assert_eq!(events.version(), before + 1);
        assert_eq!(&*label("plain", 10), "plain");
        // Line and paragraph separators break a line too.
        assert_eq!(&*label("a\u{2028}b\u{2029}c", 10), "a b c");
        // A long text with a line break is cut as it is cleaned.
        let long = format!("{}\n", "x".repeat(10 * MAX_TITLE));
        let cut = label(&long, MAX_TITLE);
        assert!(cut.len() <= MAX_TITLE && cut.ends_with('…'));
    }
}
