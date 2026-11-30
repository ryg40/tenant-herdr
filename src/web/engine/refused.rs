//! What a page may not ask for yet: the one place that refuses it. Each
//! request is answered "no" as Servo answers a dropped one at 1879c93b (the
//! `Drop` of each request in `components/servo/webview_delegate.rs` sends
//! the dismissal, the cancel, or no new view), and only its kind is logged:
//! its text is the page's.
//!
//! Not every dropped request means no. `beforeunload` is not handled here:
//! the delegate's inherited `request_unload` drops an automatic responder
//! whose default is to allow the unload (`servo/servo.rs`,
//! `webview_delegate.rs` at 1879c93b), so a page cannot keep itself open,
//! and no prompt shows.
//!
//! Two things are not refused here: the clipboard, which a page gets
//! only with a paste, copy or cut key's grant (`super::clipboard`, the
//! delegate the host gives each page in place of the old refusal), and the
//! input method (composition, IME), the one control [`control`] lets
//! through (`crate::web::input::ime`). Still refused:
//!
//! - Context menus, file and color pickers, `<select>` lists, `alert`,
//!   `confirm` and `prompt`, and permissions.
//! - Drag and drop: the element sends Servo no drag.
//!
//! New windows (`window.open`, `target=_blank`, Ctrl+click) open none
//! either: the host turns one into a navigation of the same page, or
//! refuses it (`super::host::opened`).
//! - The asynchronous clipboard API (`navigator.clipboard`): Servo's
//!   `dom_async_clipboard_enabled` stays off, its default, which the engine
//!   does not change (`super::clipboard`).
use servo::{EmbedderControl, InputMethodControl, PermissionRequest};

/// A control the page asks the embedder to show: the input method goes on
/// to the host; every other one is refused here.
pub(super) fn control(control: EmbedderControl) -> Option<InputMethodControl> {
    let kind = match control {
        EmbedderControl::InputMethod(control) => return Some(control),
        EmbedderControl::SelectElement(_) => "select list",
        EmbedderControl::ColorPicker(_) => "color picker",
        EmbedderControl::FilePicker(_) => "file picker",
        EmbedderControl::SimpleDialog(_) => "dialog",
        EmbedderControl::ContextMenu(_) => "context menu",
    };
    tracing::debug!(kind, "Refused a page's control");
    drop(control);
    None
}

pub(super) fn permission(request: PermissionRequest) {
    tracing::debug!("Refused a page's permission request");
    request.deny();
}

#[cfg(test)]
mod tests {
    #[test]
    fn servo_keeps_the_asynchronous_clipboard_off() {
        // The engine builds Servo with its default preferences
        // (`ServoBuilder::default()`, `super::super::host`).
        assert!(!servo::Preferences::default().dom_async_clipboard_enabled);
    }
}
