//! Where a page shows: its mounts.
//!
//! A mount is one `Web` element in a window's rendered frame, kept as the
//! element's GPUI element state under its stable id (the description's key
//! or address for the node, `MaterializeRequest::element_id`). GPUI keeps an
//! element state while the element is part of the rendered frame, a cached
//! view's elements included (`Frame::finish`, `vendor/gpui-pre/src/
//! window.rs`), and drops it with the first frame without the element, or
//! with the window. So a mount ends when the element leaves the window,
//! not when the transient element of one draw drops.
//!
//! Rules:
//! - A mount belongs to one page (A3): the element at a stable id that
//!   shows another page ends the old mount and starts a new one
//!   ([`Mount::shows`]).
//! - When the mount that shows the page ends, the page loses its keyboard
//!   and its presses and is hidden: Servo draws no frame of it and nothing
//!   paints it, until a mount shows it again. Another mount that is laid
//!   out again then shows it.
//! - One mount shows the page at a time: the first one laid out while no
//!   other shows it. Another mount shows nothing and asks for no size until
//!   that one is gone and it is laid out again.
//! - A mount that waits keeps a record of its window and view from its last
//!   layout; it removes the record when it ends or shows the page. When the
//!   mount that shows the page ends, the views of the mounts that still wait
//!   draw again: the element that moved to another id needs it,
//!   and so does one in another view that is not laid out in that draw. The
//!   end runs where no `App` is at hand (GPUI drops element states inside
//!   its draw, `Frame::finish` in `vendor/gpui-pre/src/window.rs`), so it
//!   spawns one task on the app's foreground executor, which runs after the
//!   draw. A stable state (one mount shows, others wait) asks for nothing.
use super::state::{Inner, WebState};
use gpui::{AnyWindowHandle, App, AppContext as _, AsyncApp, EntityId, Window};
use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
};

/// The mounts of one page state.
#[derive(Default)]
pub(crate) struct Mounts {
    count: Cell<usize>,
    /// The mount that shows the page.
    active: Cell<Option<u64>>,
    /// The mounts that wait: each one's serial, window and view.
    waiters: RefCell<Vec<(u64, AnyWindowHandle, EntityId)>>,
    /// The app, from a waiting mount's layout, for the wake at a release.
    app: RefCell<Option<AsyncApp>>,
}

impl Mounts {
    pub(super) fn count(&self) -> usize {
        self.count.get()
    }

    /// Whether a mount waits to show the page: none shows it, and one is
    /// still in a window.
    fn waiting(&self) -> bool {
        self.active.get().is_none() && self.count.get() > 0
    }

    /// Keeps `serial`'s record: it waits in `window`, drawn by `view`.
    fn wait(&self, serial: u64, window: AnyWindowHandle, view: EntityId) {
        let mut waiters = self.waiters.borrow_mut();
        match waiters.iter_mut().find(|waiter| waiter.0 == serial) {
            Some(waiter) => *waiter = (serial, window, view),
            None => waiters.push((serial, window, view)),
        }
    }

    /// Removes `serial`'s record.
    fn forget(&self, serial: u64) {
        self.waiters
            .borrow_mut()
            .retain(|waiter| waiter.0 != serial);
    }

    /// The views of the mounts that wait, if one waits.
    fn waiting_views(&self) -> Vec<(AnyWindowHandle, EntityId)> {
        if !self.waiting() {
            return Vec::new();
        }
        self.waiters
            .borrow()
            .iter()
            .map(|&(_, window, view)| (window, view))
            .collect()
    }
}

/// Asks the views of the mounts that still wait to draw again, after the
/// current draw: the mount that showed the page ended.
fn wake_waiters(state: &WebState) {
    let mounts = &state.0.mounts;
    if mounts.waiters.borrow().is_empty() {
        return;
    }
    let Some(app) = mounts.app.borrow().clone() else {
        return;
    };
    let state = Rc::downgrade(&state.0);
    // The executor runs the task only while the app lives; the records are
    // read when it runs, so a mount that ended since is not woken.
    app.spawn(async move |cx| {
        let views = state
            .upgrade()
            .map(|inner| inner.mounts.waiting_views())
            .unwrap_or_default();
        for (window, view) in views {
            // A closed window or a quitting app refuses it: nothing to wake.
            let _ = cx.update_window(window, |_, _, cx| cx.notify(view));
        }
    })
    .detach();
}

/// One mount: lives as GPUI element state.
pub(super) struct Mount {
    state: Weak<Inner>,
    serial: u64,
}

impl Mount {
    /// Whether this mount is one of `state`'s page.
    pub(super) fn shows(&self, state: &WebState) -> bool {
        std::ptr::eq(self.state.as_ptr(), Rc::as_ptr(&state.0))
    }

    pub(super) fn new(state: &WebState) -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let mounts = &state.0.mounts;
        mounts.count.set(mounts.count.get() + 1);
        Self {
            state: Rc::downgrade(&state.0),
            serial: NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
        }
    }
}

impl Drop for Mount {
    fn drop(&mut self) {
        let Some(inner) = self.state.upgrade() else {
            return;
        };
        let state = WebState(inner);
        let mounts = &state.0.mounts;
        mounts.count.set(mounts.count.get().saturating_sub(1));
        mounts.forget(self.serial);
        if mounts.active.get() == Some(self.serial) {
            mounts.active.set(None);
            // A grant belongs to the draw of its mount.
            state.0.pacer.revoke();
            // A page no element shows holds no key, modifier or button in
            // Servo (rule a, B2), has no focus subscriptions (B5) and draws
            // no frame.
            state.release_input();
            state.unbind_focus();
            state.hide();
            wake_waiters(&state);
        } else if mounts.count.get() == 0 {
            state.hide();
        }
    }
}

impl WebState {
    /// Whether `mount` shows the page. A mount that starts to show it gets
    /// the page's latest frame at the next frame of its window. A mount
    /// that waits keeps its record (see the module's rules) and asks for no
    /// frame.
    pub(super) fn claim(&self, mount: &Mount, window: &mut Window, cx: &App) -> bool {
        let mounts = &self.0.mounts;
        match mounts.active.get() {
            Some(active) if active == mount.serial => true,
            Some(_) => {
                mounts.wait(mount.serial, window.window_handle(), window.current_view());
                if mounts.app.borrow().is_none() {
                    *mounts.app.borrow_mut() = Some(cx.to_async());
                }
                false
            }
            None => {
                mounts.forget(mount.serial);
                mounts.active.set(Some(mount.serial));
                self.0.pacer.revoke();
                self.schedule(window);
                true
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_active_unmount_hides_the_page_and_one_mount_shows_it() {
        let state = super::super::state::tests::shown("about:blank");
        let first = Mount::new(&state);
        let second = Mount::new(&state);
        state.0.mounts.active.set(Some(first.serial));
        let shown = || state.page().as_deref().map(crate::web::engine::Page::shown);
        drop(second);
        assert_eq!(
            shown(),
            Some(true),
            "the passive mount went; the active one shows it"
        );
        drop(first);
        assert_eq!(state.0.mounts.active.get(), None);
        assert_eq!(
            shown(),
            Some(false),
            "the mount that showed it went: hidden"
        );
        assert!(state.0.hidden.get());
        assert_eq!(state.0.mounts.count(), 0);
    }

    /// A view that draws `state`'s element while `shows` says so.
    struct Pane(WebState, bool);

    impl gpui::Render for Pane {
        fn render(
            &mut self,
            _: &mut Window,
            _: &mut gpui::Context<Self>,
        ) -> impl gpui::IntoElement {
            use gpui::{ParentElement as _, Styled as _};
            let element = self.1.then(|| {
                super::super::paint::WebElement::new(
                    self.0.clone(),
                    gpui::StyleRefinement::default(),
                    gpui::ElementId::Name("web".into()),
                    None,
                )
            });
            gpui::div().size_full().children(element)
        }
    }

    /// Two panes, each drawn as a cached view: one draws again only when
    /// it is notified.
    struct Panes([gpui::Entity<Pane>; 2]);

    impl gpui::Render for Panes {
        fn render(
            &mut self,
            _: &mut Window,
            _: &mut gpui::Context<Self>,
        ) -> impl gpui::IntoElement {
            use gpui::{ParentElement as _, Styled as _};
            let pane = |pane: &gpui::Entity<Pane>| {
                pane.clone().cached(
                    gpui::StyleRefinement::default()
                        .w(gpui::px(200.))
                        .h(gpui::px(100.)),
                )
            };
            gpui::div()
                .flex()
                .child(pane(&self.0[0]))
                .child(pane(&self.0[1]))
        }
    }

    // HERDR-FORK: review 22, the mount that shows the page ends in
    // a draw that does not lay out the waiting one's view.
    #[gpui::test]
    fn a_waiting_mount_shows_the_page_when_the_shown_one_ends_and_a_stable_pair_rests(
        cx: &mut gpui::TestAppContext,
    ) {
        let state = WebState::new("about:blank");
        let window = cx.add_window(|_, cx| {
            Panes([
                cx.new(|_| Pane(state.clone(), true)),
                cx.new(|_| Pane(state.clone(), false)),
            ])
        });
        let panes = window.update(cx, |panes, _, _| panes.0.clone()).unwrap();
        let mut context = gpui::VisualTestContext::from_window(window.into(), cx);
        let frame = |context: &mut gpui::VisualTestContext| {
            context.run_until_parked();
            context.update(|window, cx| {
                window.simulate_next_frame(cx);
                window.draw(cx).clear(cx);
            });
            context.run_until_parked();
        };
        let show = |context: &mut gpui::VisualTestContext, pane: usize, shows: bool| {
            context.update(|_, cx| {
                panes[pane].update(cx, |pane, cx| {
                    pane.1 = shows;
                    cx.notify();
                });
            });
        };
        frame(&mut context);
        let first = state.0.mounts.active.get();
        assert!(first.is_some(), "the first pane shows the page");
        // The second pane lays out an element of the same page: it waits.
        show(&mut context, 1, true);
        frame(&mut context);
        assert_eq!(state.0.mounts.count(), 2);
        assert_eq!(state.0.mounts.active.get(), first);
        // Rule: a stable pair asks for no frame and draws no view again.
        let notified = Rc::new(Cell::new(false));
        let _seen: Vec<_> = panes
            .iter()
            .map(|pane| {
                let notified = notified.clone();
                context.update(|_, cx| cx.observe(pane, move |_, _| notified.set(true)))
            })
            .collect();
        let callbacks = context.update(|window, cx| window.simulate_next_frame(cx));
        context.run_until_parked();
        assert_eq!(callbacks, 0, "no frame callback waits");
        assert!(!notified.get(), "no view was asked to draw again");
        // The first pane drops its element; the second is not laid out in
        // that draw (its cached view is clean).
        show(&mut context, 0, false);
        frame(&mut context);
        frame(&mut context);
        assert_eq!(state.0.mounts.count(), 1);
        assert!(
            state
                .0
                .mounts
                .active
                .get()
                .is_some_and(|active| Some(active) != first),
            "the waiting mount shows the page"
        );
        assert!(state.0.mounts.waiters.borrow().is_empty());
    }

    #[test]
    fn a_mount_is_of_one_page() {
        let (a, b) = (WebState::new("about:blank"), WebState::new("about:blank"));
        let mount = Mount::new(&a);
        assert!(mount.shows(&a));
        assert!(!mount.shows(&b));
        drop(mount);
        assert_eq!(a.0.mounts.count(), 0);
        assert_eq!(b.0.mounts.count(), 0);
    }
}
