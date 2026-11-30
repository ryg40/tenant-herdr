//! New windows a page asks for: `window.open`, a link with
//! `target=_blank`, a Ctrl+click. Rule: no window opens. A request whose
//! address the policy allows becomes a navigation of the same page; any
//! other is refused, and only its scheme is told, as a refusal of kind
//! [`Refusal::NewWindow`].
//!
//! Servo asks its host with `WebViewDelegate::request_create_new`
//! (`components/servo/webview_delegate.rs`, Servo 1879c93b). Its default
//! does nothing, so the dropped request answers that no view opens, and
//! `window.open` returns `null`. The request names no address: Servo builds
//! the new view at `about:blank` and then navigates it
//! (`components/servo/webview.rs`, `WebViewBuilder::build`; the constellation
//! approves the first `about:blank` itself, `schedule_navigation` in
//! `components/constellation/constellation.rs`). So the host builds the view
//! with a delegate of its own ([`Catcher`]), never shows it, refuses its
//! first navigation, and hands that address to the opener. The view ends at
//! that navigation, or [`WAIT`] after it was built. Rule: a first
//! navigation counts only before that deadline. One that Servo reports
//! later is refused and dropped, nothing is handed on, and the view ends:
//! the engine's loop may handle Servo's callbacks after the deadline and
//! before it ends the views whose time is up. A `window.open()` with
//! no address makes no navigation, and so nothing happens. Bounds: each
//! page has at most one such view at a time (a second request meanwhile is
//! dropped), and the view goes with its opener.
//!
//! What the view can do before it ends: the opener's script holds its
//! `window` and may write into it. The view gets no input, no clipboard
//! (its clipboard has no grant, `super::super::clipboard`), and each of its
//! fetches is decided as one of a page without a folder.
use crate::web::{
    engine::{Shared, clipboard},
    events::Refusal,
    policy,
};
use servo::{
    CreateNewWebViewRequest, NavigationRequest, RenderingContext, SoftwareRenderingContext,
    WebResourceLoad, WebView, WebViewDelegate,
};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant},
};

/// How long the view of a new window may take to make its first
/// navigation.
pub(super) const WAIT: Duration = Duration::from_secs(10);

/// What the view of a new window caught.
struct Caught {
    /// Until when its first navigation counts.
    deadline: Instant,
    /// It made its first navigation: the view ends.
    done: Cell<bool>,
    /// The address, when the policy allows it and it came in time: the
    /// opener loads it.
    url: RefCell<Option<url::Url>>,
}

/// What a navigation of the view is.
#[derive(Debug, PartialEq)]
enum Catch {
    /// The first, in time, and allowed: the opener loads it.
    Allowed,
    /// The first, in time, and refused by the policy: told to the mod.
    Refused,
    /// The first, after the deadline: dropped.
    Late,
    /// Not the first: dropped.
    Again,
}

impl Caught {
    fn new(deadline: Instant) -> Self {
        Self {
            deadline,
            done: Cell::default(),
            url: RefCell::default(),
        }
    }

    /// Takes the view's navigation to `url` at `now`, for an opener with
    /// `folder` ([the module's rule](self)).
    fn take(&self, url: url::Url, now: Instant, folder: Option<&policy::Folder>) -> Catch {
        if self.done.replace(true) {
            return Catch::Again;
        }
        if now >= self.deadline {
            return Catch::Late;
        }
        if policy::loadable(&url, folder).is_err() {
            return Catch::Refused;
        }
        *self.url.borrow_mut() = Some(url);
        Catch::Allowed
    }
}

/// The view of a page's new window, until it ends.
pub(super) struct Opened {
    view: WebView,
    caught: Rc<Caught>,
}

impl Opened {
    /// Builds the view of `request` for the opener whose shared state is
    /// `shared`. `None`, and the request answers that no view opens, when no
    /// surface can be made for it.
    pub(super) fn new(request: CreateNewWebViewRequest, shared: &Arc<Shared>) -> Option<Self> {
        let surface = match SoftwareRenderingContext::new(dpi::PhysicalSize::new(1, 1)) {
            Ok(surface) => surface,
            Err(error) => {
                tracing::debug!(?error, "Refused a page's new window: no surface");
                return None;
            }
        };
        let surface: Rc<dyn RenderingContext> = Rc::new(surface);
        let caught = Rc::new(Caught::new(Instant::now() + WAIT));
        let view = request
            .builder(surface)
            .delegate(Rc::new(Catcher {
                caught: caught.clone(),
                shared: shared.clone(),
            }))
            // A clipboard of its own, never granted: every read fails and
            // every write changes nothing.
            .clipboard_delegate(Rc::new(clipboard::Clipboard::new(
                Arc::default(),
                Arc::default(),
            )))
            .build();
        view.set_focused(false);
        view.hide();
        Some(Self { view, caught })
    }

    /// When the view ends unless it navigates first.
    pub(super) fn deadline(&self) -> Instant {
        self.caught.deadline
    }

    /// Whether the view ends at `now`: it navigated, or its time is up.
    pub(super) fn ended(&self, now: Instant) -> bool {
        self.caught.done.get() || now >= self.caught.deadline
    }

    /// Ends the view: the address the opener loads, if the policy allowed
    /// it and it came in time; nothing from a view whose time ran out.
    pub(super) fn end(self) -> Option<url::Url> {
        let url = self.caught.url.borrow_mut().take();
        drop(self.view);
        url
    }
}

/// The delegate of a new window's view.
struct Catcher {
    caught: Rc<Caught>,
    /// The opener's: its folder decides the address, its events tell a
    /// refusal.
    shared: Arc<Shared>,
}

impl WebViewDelegate for Catcher {
    /// The view's first navigation is the new window's address: it is
    /// refused here and, when it came in time, handed to the opener
    /// ([`Opened::end`]). Any later one is refused too.
    fn request_navigation(&self, _: WebView, request: NavigationRequest) {
        let url = request.url.clone();
        request.deny();
        let scheme = url.scheme().to_owned();
        match self
            .caught
            .take(url, Instant::now(), self.shared.folder.as_ref())
        {
            Catch::Allowed | Catch::Again => {}
            Catch::Late => tracing::debug!("Dropped a page's new window: it came too late"),
            Catch::Refused => {
                tracing::debug!(scheme, "Refused a page's new window");
                if self.shared.events.refused(Refusal::NewWindow, &scheme) {
                    self.shared.notifier.notify();
                }
            }
        }
    }

    /// A fetch of the view is one of a page without a folder.
    fn load_web_resource(&self, _: WebView, load: WebResourceLoad) {
        if !policy::fetchable(load.request.url.as_url(), None) {
            super::refuse(load);
        }
    }

    /// The view opens no window of its own.
    fn request_create_new(&self, _: WebView, request: CreateNewWebViewRequest) {
        tracing::debug!("Refused a new window of a page's new window");
        drop(request);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(address: &str) -> url::Url {
        url::Url::parse(address).unwrap()
    }

    #[test]
    fn a_new_windows_first_navigation_after_its_deadline_is_dropped() {
        let start = Instant::now();
        let deadline = start + WAIT;
        let late = Caught::new(deadline);
        assert_eq!(late.take(url("data:,a"), deadline, None), Catch::Late);
        assert_eq!(late.url.borrow_mut().take(), None, "nothing is handed on");
        assert!(late.done.get(), "the view ends");
        // In time, the same address is handed on, and only the first counts.
        let in_time = Caught::new(deadline);
        let before = deadline - Duration::from_millis(1);
        assert_eq!(in_time.take(url("data:,a"), before, None), Catch::Allowed);
        assert_eq!(in_time.take(url("data:,b"), before, None), Catch::Again);
        assert_eq!(in_time.url.borrow_mut().take(), Some(url("data:,a")));
    }
}
