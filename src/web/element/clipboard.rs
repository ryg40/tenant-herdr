//! The UI's side of a page's clipboard: what the page asked of
//! the clipboard, done on the UI thread, where GPUI's clipboard is. The
//! engine decided that the page may (`crate::web::engine::clipboard`, whose
//! rules these follow); the element does it only while its window is the
//! active one, the page is shown and has the keyboard, and the grant of the
//! ask still holds. Ported from an earlier
//! implementation. Text only:
//! a copied file or image pastes nothing.
//!
//! The element serves the clipboard in the page's task as the notifier
//! wakes it (`super::wake`), not as the window draws: a read holds the
//! page's script thread, also while the window draws nothing. The engine
//! hands the read off asynchronously, but GPUI reads the system clipboard
//! synchronously. On Wayland a pipe read can block the UI thread and fetch
//! an entire item (even an image) before we check its type and text size.
use super::state::WebState;
use crate::web::engine::{
    Page,
    clipboard::{AppClipboard, TEXT},
};
use gpui::{App, ClipboardEntry, ClipboardItem};

/// GPUI's clipboard, the app's.
struct Gpui<'a>(&'a App);

impl AppClipboard for Gpui<'_> {
    fn read_text(&mut self) -> Option<String> {
        self.0
            .read_from_clipboard()
            .and_then(|item| plain_text(&item))
    }

    fn write_text(&mut self, text: String) {
        self.0.write_to_clipboard(ClipboardItem::new_string(text));
    }
}

/// The text of `item`, without the paths of copied files that GPUI's own
/// `text` gives in its place, if it fits [`TEXT`]. Checked before it is
/// copied.
fn plain_text(item: &ClipboardItem) -> Option<String> {
    let mut text = String::new();
    for entry in item.entries() {
        let ClipboardEntry::String(string) = entry else {
            continue;
        };
        let string = string.text();
        if string.len() > TEXT.saturating_sub(text.len()) {
            return None;
        }
        text.push_str(string);
    }
    Some(text)
}

impl WebState {
    /// Does what the page asked of the clipboard. Cheap when it asked
    /// nothing. A page that is hidden, has not the keyboard, or whose
    /// window is not the active one gets nothing: its reads fail.
    pub(super) fn serve_clipboard(&self, cx: &mut App) {
        let Some(handle) = self.0.window.get() else {
            return;
        };
        let active = handle
            .update(cx, |_, window, _| {
                window.is_window_active() && self.focused(window)
            })
            .unwrap_or(false);
        let serves = active && !self.0.hidden.get() && self.0.mounts.count() > 0;
        if let Some(page) = self.0.page.borrow().as_deref() {
            Page::serve_clipboard(page, serves, &mut Gpui(cx));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copied_text_over_the_bound_pastes_nothing() {
        let item = ClipboardItem::new_string("x".repeat(TEXT + 1));
        assert_eq!(plain_text(&item), None);
        let item = ClipboardItem::new_string("x".repeat(TEXT));
        assert_eq!(plain_text(&item).map(|text| text.len()), Some(TEXT));
    }
}
