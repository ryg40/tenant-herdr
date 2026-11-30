//! When the element takes a frame and when the mod's view runs again.
//!
//! The engine wakes the page's task through its notifier: a new frame, a
//! new event (url, title, load, history), or the engine letting go of the
//! page. The task then asks the window for its next frame callback
//! (`Window::on_next_frame`) and waits for it before it waits again, so it
//! runs at most once per callback however fast the page changes.
//!
//! In the callback:
//! - A waiting frame grants one take and repaints the view the element is
//!   drawn in (`cx.notify`): no script runs for a new frame.
//! - A change of what the mod reads (the events, the error) re-runs the
//!   mod's view once (`ScriptView::refresh`, as the shell does for its own
//!   native states: `refresh_current_view` in gpui-kit's `entity_api.rs`).
//!
//! Rule (A5, M7): at most one take per callback grant, not per presented
//! frame. A take is granted only in a frame callback. GPUI runs these
//! callbacks before it draws, normally when the platform asks for a frame
//! (`on_request_frame` in `vendor/gpui-pre/src/window.rs`), and also in a
//! deliberate offscreen drain, `render_current_to_image`, which the app's
//! `shot` uses (`save_shot` in `src/control.rs`): a waiting frame can be
//! taken there before the platform asks. A draw outside a callback (key
//! dispatch on a dirty window) finds no grant. A grant is used by the first
//! paint after it, which the repaint of the same callback brings, and a
//! mount that comes or goes revokes it. GPUI's `present` returns no
//! success, and the renderer may skip a frame (a timeout, an occluded or
//! lost surface), so a callback whose frame presents nothing still uses its
//! take: a guarantee per presented frame needs a success signal from the
//! renderer.
use super::state::WebState;
use crate::web::engine::Page;
use gpui::{App, Task, Window};
use std::{cell::Cell, rc::Rc};

/// One take of the latest frame per grant.
#[derive(Default)]
pub(super) struct Pacer {
    granted: Cell<bool>,
}

impl Pacer {
    pub(super) fn grant(&self) {
        self.granted.set(true);
    }

    pub(super) fn revoke(&self) {
        self.granted.set(false);
    }

    /// Whether this paint may take a frame; it uses up the grant.
    pub(super) fn take(&self) -> bool {
        self.granted.replace(false)
    }
}

impl WebState {
    /// Asks `window` for one frame callback, unless one waits.
    pub(super) fn schedule(&self, window: &mut Window) {
        if self.0.scheduled.replace(true) {
            return;
        }
        let state = Rc::downgrade(&self.0);
        window.on_next_frame(move |_, cx| {
            if let Some(inner) = state.upgrade() {
                WebState(inner).frame(cx);
            }
        });
    }

    /// The frame callback: grants a take and repaints if a frame waits for
    /// a mount, and re-runs the mod's view if what it reads changed.
    fn frame(&self, cx: &mut App) {
        self.0.scheduled.set(false);
        self.settle_release();
        self.settle_refusals();
        // A new pointer shape shows at the next paint, and so does a new
        // input method, whose handler the paint registers.
        if (super::input::shape_changed(self) || super::ime::request_changed(self))
            && let Some(view) = self.0.view.get()
        {
            cx.notify(view);
        }
        let (waiting, version) = match self.0.page.borrow().as_deref() {
            Some(page) => (page.has_frame(), page.events_version()),
            None => (false, self.0.seen.get()),
        };
        if waiting && self.0.mounts.count() > 0 {
            self.0.pacer.grant();
            if let Some(view) = self.0.view.get() {
                cx.notify(view);
            }
        }
        let changed = self.0.seen.replace(version) != version;
        if self.0.stale.replace(false) | changed {
            self.refresh(cx);
        }
    }

    /// Runs the mod's view again, outside render.
    pub(super) fn refresh(&self, cx: &mut App) {
        let view = self
            .0
            .script
            .borrow()
            .as_ref()
            .and_then(gpui::WeakEntity::upgrade);
        if let Some(view) = view {
            view.update(cx, |view, cx| view.refresh(cx));
        }
    }

    /// The page's task: waits for its notifier, then for one frame callback
    /// of the window the page was laid out in. Ends when the page closes:
    /// its notifier closes, or the owner drops the task.
    pub(super) fn watch(&self, page: &Page, cx: &mut App) -> Task<()> {
        let notifier = page.notifier();
        let state = Rc::downgrade(&self.0);
        cx.spawn(async move |cx| {
            while notifier.notified().await {
                // The clipboard first, whether or not the window draws
                // (`super::clipboard`).
                cx.update(|cx| {
                    if let Some(inner) = state.upgrade() {
                        WebState(inner).serve_clipboard(cx);
                    }
                });
                let (ran, done) = async_channel::bounded::<()>(1);
                let state = state.clone();
                let asked = cx.update(|cx| {
                    let window = state.upgrade()?.window.get()?;
                    window
                        .update(cx, |_, window, _| {
                            window.on_next_frame(move |_, cx| {
                                if let Some(inner) = state.upgrade() {
                                    WebState(inner).frame(cx);
                                }
                                let _ = ran.try_send(());
                            });
                        })
                        .ok()
                });
                // Done, or the window dropped the callback as it closed. No
                // window to show it in: the next mount asks.
                if asked.is_some() {
                    let _ = done.recv().await;
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_grant_makes_one_take_and_a_revoke_none() {
        let pacer = Pacer::default();
        assert!(!pacer.take(), "no grant, no take");
        pacer.grant();
        assert!(pacer.take());
        assert!(
            !pacer.take(),
            "a second paint of the same frame takes nothing"
        );
        pacer.grant();
        pacer.grant();
        assert!(pacer.take());
        assert!(!pacer.take(), "two grants before a paint make one take");
        pacer.grant();
        pacer.revoke();
        assert!(!pacer.take(), "a mount that came or went revoked it");
    }
}
