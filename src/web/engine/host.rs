//! The engine's thread: Servo, each page's `WebView` and drawing surface,
//! and what Servo asks of its host. Nothing here runs on the UI thread, and
//! nothing here holds a lock the UI takes across a Servo call.
use super::{BATCH, Changes, Command, Create, PageId, Shared, Wake, clipboard, lock, refused};
use crate::web::{
    context::Context,
    driver::Driver,
    events::Refusal,
    input::{
        buttons::Surface,
        cursor::Pointer,
        ime::{Composition, Request},
    },
    mailbox::{Frame, Put},
    policy,
};
use crossbeam_channel::Receiver;
use servo::{
    DeviceIntPoint, DeviceIntRect, DeviceIntSize, LoadStatus, NavigationRequest, RenderingContext,
    Servo, ServoBuilder, ServoDelegate, ServoError, WebResourceLoad, WebResourceResponse, WebView,
    WebViewBuilder, WebViewDelegate,
};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Instant,
};

/// When the engine paints a page's frame for the UI.
#[derive(Default)]
struct Delivery {
    /// Servo has a frame of the page that is not painted yet.
    frame_ready: Cell<bool>,
    /// The UI is owed a frame of the page's current size. Rule: after each
    /// change of the size's generation, a shown page has one frame request
    /// outstanding until a frame of that generation reached the mailbox,
    /// also when the last size equals the one Servo has, for which Servo
    /// draws nothing new (`Painter::resize_rendering_context`).
    owed: Cell<bool>,
}

impl Delivery {
    /// The UI asked for a new size or scale.
    fn resized(&self) {
        self.owed.set(true);
    }

    /// Whether to paint now: the mailbox is free, and Servo has a new frame
    /// or the UI is owed one.
    fn due(&self, free: bool) -> bool {
        free && (self.frame_ready.replace(false) | self.owed.get())
    }

    /// A frame of the current generation reached the mailbox.
    fn delivered(&self) {
        self.owed.set(false);
    }
}

/// What Servo tells a page's host, kept for the engine's loop.
struct PageState {
    delivery: Delivery,
    /// When to read Servo's pointer shape ([`Pointer`]).
    pointer: RefCell<Pointer>,
    /// The page's clipboard, Servo's delegate for it.
    clipboard: Rc<clipboard::Clipboard>,
    /// The composition Servo has open for the page.
    composition: RefCell<Composition>,
    /// Servo's id of the input method the page asks for, and how many it
    /// asked for.
    input_method: Cell<Option<servo::EmbedderControlId>>,
    requests: Cell<u64>,
    /// The view of the new window the page asked for, until it ends
    /// ([`opened`]).
    opened: RefCell<Option<opened::Opened>>,
}

impl PageState {
    fn new(shared: &Shared) -> Self {
        Self {
            delivery: Delivery::default(),
            pointer: RefCell::default(),
            clipboard: Rc::new(clipboard::Clipboard::new(
                shared.clipboard.clone(),
                shared.notifier.clone(),
            )),
            composition: RefCell::default(),
            input_method: Cell::default(),
            requests: Cell::default(),
            opened: RefCell::default(),
        }
    }
}

mod input;
mod opened;

// Rule (review 6 minor): the router is the host's; only the inert engine of
// the tests drives it from outside.
#[cfg(test)]
pub(super) use input::{Out, Router};

struct Delegate {
    state: Rc<PageState>,
    shared: Arc<Shared>,
}

impl Delegate {
    /// Wakes the UI when a report changed the page's event slot.
    fn reported(&self, changed: bool) {
        if changed {
            self.shared.notifier.notify();
        }
    }

    /// Keeps `cursor` as the page's shape, and wakes the UI when that
    /// changes what it shows.
    fn shape(&self, cursor: servo::Cursor) {
        let changed = std::mem::replace(&mut *lock(&self.shared.cursor), cursor) != cursor;
        self.reported(changed);
    }

    /// What the page shows changed: the arrow until Servo tested a place.
    fn reset_shape(&self) {
        let cursor = self.state.pointer.borrow_mut().reset();
        self.shape(cursor);
    }

    /// Rule: a new document's load started. The page's
    /// clipboard grants end, and so does its composition, with no event:
    /// Servo reports the start from the new document (`document.rs`), so the
    /// old document's field gets none (`crate::web::input::ime`). The old
    /// document hid its input method as it unloaded
    /// (`hide_all_embedder_controls`, [`Self::dismiss`]).
    fn new_document(&self) {
        self.state.clipboard.forget();
        self.state.composition.borrow_mut().forget();
    }

    /// The input method of `id` goes, if it is the one the page asks for
    /// now: a later request already replaced an older one. Whether it went;
    /// the UI hears it.
    fn dismiss(&self, id: servo::EmbedderControlId) -> bool {
        if self.state.input_method.get() != Some(id) {
            return false;
        }
        self.state.input_method.set(None);
        *lock(&self.shared.ime) = None;
        self.reported(true);
        true
    }
}

impl WebViewDelegate for Delegate {
    fn notify_new_frame_ready(&self, _: WebView) {
        self.state.delivery.frame_ready.set(true);
    }

    fn notify_url_changed(&self, _: WebView, url: url::Url) {
        // Also for a document restored from history, which starts no load.
        self.reset_shape();
        // Rule (end): another address ends the clipboard grants;
        // the composition and the input method stay, as the same document
        // can show another address (`history.pushState`).
        self.state.clipboard.forget();
        self.reported(self.shared.events.url(url.as_str()));
    }

    fn notify_cursor_changed(&self, _: WebView, cursor: servo::Cursor) {
        let cursor = self.state.pointer.borrow_mut().show(cursor);
        self.shape(cursor);
    }

    /// Rule (b): each input event reached Servo once, with the id
    /// `notify_input_event` gave it; its answer is matched by that id. Only
    /// the pointer's shape uses it (keys: `crate::web::input::order`).
    fn notify_input_event_handled(
        &self,
        view: WebView,
        id: servo::InputEventId,
        result: servo::InputEventResult,
    ) {
        if self.state.pointer.borrow_mut().handled(id, result) {
            let cursor = self.state.pointer.borrow_mut().show(view.cursor());
            self.shape(cursor);
        }
        // Rule (one change): a copy key's report ends its copy.
        self.state.clipboard.handled(id, Instant::now());
    }

    fn notify_page_title_changed(&self, _: WebView, title: Option<String>) {
        self.reported(self.shared.events.title(title.as_deref()));
    }

    fn notify_load_status_changed(&self, _: WebView, status: LoadStatus) {
        if matches!(status, LoadStatus::Started) {
            // A new document has asked for no shape yet. Servo reports the
            // start from the new document (`document.rs`), so the old one's
            // composition gets no event.
            self.reset_shape();
            self.new_document();
        }
        let loading = !matches!(status, LoadStatus::Complete | LoadStatus::Stopped);
        self.reported(self.shared.events.loading(loading));
    }

    fn notify_history_changed(&self, _: WebView, entries: Vec<url::Url>, current: usize) {
        let (back, forward) = (current > 0, current + 1 < entries.len());
        self.reported(self.shared.events.history(back, forward));
    }

    /// A page leaves only for an address the policy allows: the typed check
    /// of the page's own navigations. Servo allows a request that is not
    /// answered: each one is.
    fn request_navigation(&self, _: WebView, request: NavigationRequest) {
        if policy::loadable(&request.url, self.shared.folder.as_ref()).is_ok() {
            request.allow();
        } else {
            // The address may hold a whole document: only its scheme is logged
            // and told, as `navigate` tells it.
            let scheme = request.url.scheme().to_owned();
            tracing::debug!(scheme, "Refused a page's navigation");
            request.deny();
            let refused = self.shared.events.refused(Refusal::Navigation, &scheme);
            self.reported(refused);
        }
    }

    /// Rule: the input method is the one control a page gets;
    /// the rest is refused in one place ([`refused::control`]). The latest
    /// request replaces the one before, and the UI hears it.
    fn show_embedder_control(&self, _: WebView, control: servo::EmbedderControl) {
        let Some(control) = refused::control(control) else {
            return;
        };
        let serial = self.state.requests.get().wrapping_add(1);
        self.state.requests.set(serial);
        self.state.input_method.set(Some(control.id()));
        self.shared.request_input_method(
            Request {
                serial,
                position: control.position(),
            },
            &mut self.state.composition.borrow_mut(),
        );
    }

    /// The page dismissed its input method: the field lost Servo's focus,
    /// so the composition ends with no event (`crate::web::input::ime`).
    fn hide_embedder_control(&self, _: WebView, id: servo::EmbedderControlId) {
        if self.dismiss(id) {
            self.state.composition.borrow_mut().forget();
        }
    }

    /// Rule ([`opened`]): no window opens; one view at a time catches the
    /// new window's address for this page.
    fn request_create_new(&self, _: WebView, request: servo::CreateNewWebViewRequest) {
        let mut opened = self.state.opened.borrow_mut();
        if opened.is_some() {
            tracing::debug!("Refused a page's new window: another one waits");
            return;
        }
        *opened = opened::Opened::new(request, &self.shared);
    }

    fn request_permission(&self, _: WebView, request: servo::PermissionRequest) {
        refused::permission(request);
    }

    /// Every fetch of the page passes here ([`policy`]).
    fn load_web_resource(&self, _: WebView, load: WebResourceLoad) {
        if !policy::fetchable(load.request.url.as_url(), self.shared.folder.as_ref()) {
            refuse(load);
        }
    }

    /// Servo's word that a page stopped. Its reason may hold the page's text.
    fn notify_crashed(&self, _: WebView, _: String, _: Option<String>) {
        tracing::warn!("A web page crashed in Servo");
    }
}

/// What Servo asks for no page in particular.
struct AppDelegate;

impl ServoDelegate for AppDelegate {
    fn notify_error(&self, error: ServoError) {
        tracing::warn!(?error, "Servo reported an error");
    }

    /// A fetch whose page Servo does not know any more passes here: one of
    /// a page without a folder.
    fn load_web_resource(&self, load: WebResourceLoad) {
        if !policy::fetchable(load.request.url.as_url(), None) {
            refuse(load);
        }
    }
}

/// Fails `load` as a network error.
fn refuse(load: WebResourceLoad) {
    let url = load.request.url.as_url().clone();
    tracing::debug!(scheme = url.scheme(), "Refused a page's fetch");
    load.intercept(WebResourceResponse::new(url)).cancel();
}

/// One page on the engine's thread.
struct View {
    view: WebView,
    context: Rc<Context>,
    driver: Rc<Driver>,
    state: Rc<PageState>,
    shared: Arc<Shared>,
    shown: bool,
    scale: f32,
    generation: u64,
}

impl View {
    /// Applies what the UI changed in the page's slot, read before. The new
    /// size and scale, if they changed.
    fn apply_changes(&mut self, changes: Changes) -> Option<(super::Size, f32)> {
        if let Some((size, scale, generation)) = changes.sized {
            self.generation = generation;
            self.scale = scale;
            self.view.set_hidpi_scale_factor(euclid::Scale::new(scale));
            self.view.resize(size.physical());
            self.state.delivery.resized();
        }
        if let Some(shown) = changes.shown
            && shown != self.shown
        {
            self.shown = shown;
            self.driver.set_hidden(!shown);
            // Rule: a page that hides loses its clipboard grants
            // and ends its composition as it is, while Servo still shows it.
            if !shown {
                self.end_composition();
            }
            self.state.clipboard.shown(shown);
            if shown {
                self.view.show();
                // What it drew while hidden was never handed over.
                self.state.delivery.frame_ready.set(true);
                // The pointer may rest on another place of it now.
                let cursor = self.state.pointer.borrow_mut().reset();
                *lock(&self.shared.cursor) = cursor;
            } else {
                self.view.hide();
            }
        }
        changes.sized.map(|(size, scale, _)| (size, scale))
    }

    /// Ends the composition Servo has open for the page, as it is
    /// ([`Composition::end`]).
    fn end_composition(&self) {
        let ended = self.state.composition.borrow_mut().end();
        if let Some(event) = ended {
            self.view.notify_input_event(servo::InputEvent::Ime(event));
        }
    }

    /// Paints the frame Servo has, reads it back and hands it to the UI.
    fn paint(&self, id: PageId) {
        self.view.paint();
        self.driver.painted();
        let size = self.context.size();
        let (Ok(width), Ok(height)) = (i32::try_from(size.width), i32::try_from(size.height))
        else {
            return;
        };
        let rect = DeviceIntRect::from_origin_and_size(
            DeviceIntPoint::new(0, 0),
            DeviceIntSize::new(width, height),
        );
        // Read from the buffer Servo drew into, and never present it:
        // nothing shows this context, and presenting swaps in a buffer that
        // holds an older frame (a finding of the earlier implementation).
        let Some(image) = self.context.read_to_image(rect) else {
            return;
        };
        let (width, height) = image.dimensions();
        let mut bgra = image.into_raw();
        for pixel in bgra.as_chunks_mut::<4>().0 {
            pixel.swap(0, 2);
        }
        let put = self.shared.mailbox.put(Frame {
            page: id,
            width,
            height,
            scale: self.scale,
            generation: self.generation,
            bgra,
        });
        if put == Put::Stored || put == Put::Replaced {
            self.state.delivery.delivered();
            self.shared.notifier.notify();
        } else {
            tracing::trace!(?put, "Dropped a web page's frame");
        }
    }
}

struct Host {
    servo: Servo,
    pages: HashMap<PageId, View>,
    /// The keys and buttons Servo counts as held, one set for all its
    /// pages, and each page's focus epoch.
    router: input::Router,
    /// The folder Servo keeps sites' data in, held until Servo has ended:
    /// fields drop in order ([`crate::web::profile`]).
    _profile: Option<crate::web::profile::Profile>,
}

impl Host {
    fn new(waker: Wake) -> Self {
        // Rule (profile): Servo keeps what sites store in the app's profile
        // folder (`Opts::config_dir`), or for this run only without one.
        let profile = crate::web::profile::open();
        let opts = servo::Opts {
            config_dir: profile.as_ref().map(|profile| profile.dir().to_owned()),
            ..servo::Opts::default()
        };
        let servo = ServoBuilder::default()
            .opts(opts)
            .event_loop_waker(Box::new(waker))
            .build();
        servo.set_delegate(Rc::new(AppDelegate));
        Self {
            servo,
            pages: HashMap::new(),
            router: input::Router::default(),
            _profile: profile,
        }
    }

    fn create(&mut self, create: Create) {
        let Create {
            id,
            url,
            shared,
            charge,
        } = create;
        // Closed while the command waited: nothing is made for it, and the
        // charge goes back as it drops.
        if shared.mailbox.is_closed() {
            return;
        }
        // The size and visibility asked for by now; later changes come with
        // a wake.
        let wanted = shared.snapshot();
        let driver = Rc::new(Driver::default());
        let context = match Context::new(wanted.size.physical(), driver.clone(), charge) {
            Ok(context) => Rc::new(context),
            Err((error, charge)) => {
                tracing::warn!(%error, "Cannot make a web page");
                let _ = shared.failure.set(error);
                shared.mailbox.close();
                // The failure first: the charge's drop wakes the UI, which
                // reads it and lets the page go.
                drop(charge);
                return;
            }
        };
        let state = Rc::new(PageState::new(&shared));
        state.clipboard.shown(wanted.shown);
        let view = WebViewBuilder::new(&self.servo, context.clone())
            .url(url)
            .hidpi_scale_factor(euclid::Scale::new(wanted.scale))
            .delegate(Rc::new(Delegate {
                state: state.clone(),
                shared: shared.clone(),
            }))
            .clipboard_delegate(state.clipboard.clone())
            .build();
        // Servo starts each view with the system's focus: a page has the
        // keyboard only once its element takes it.
        view.set_focused(false);
        driver.set_hidden(!wanted.shown);
        if !wanted.shown {
            view.hide();
        }
        let page = View {
            view,
            context,
            driver,
            state,
            shared,
            shown: wanted.shown,
            scale: wanted.scale,
            generation: wanted.generation,
        };
        self.router.add(
            id,
            Surface {
                width: wanted.size.width,
                height: wanted.size.height,
                scale: wanted.scale,
                zoom: 1.0,
            },
        );
        self.pages.insert(id, page);
    }

    /// Applies one command. Whether the engine goes on.
    fn apply(&mut self, command: Command) -> bool {
        match command {
            Command::Create(create) => self.create(*create),
            Command::Navigate(id, url) => self.navigate(id, |_| true, |view| view.load(url)),
            Command::Back(id) => self.navigate(id, WebView::can_go_back, |view| {
                view.go_back(1);
            }),
            Command::Forward(id) => self.navigate(id, WebView::can_go_forward, |view| {
                view.go_forward(1);
            }),
            Command::Reload(id) => self.navigate(id, |_| true, WebView::reload),
            Command::Zoom(id, zoom) => {
                self.with(id, |view| view.set_page_zoom(zoom));
                self.router.zoomed(id, zoom);
            }
            // Dropping the last handle closes the view in Servo.
            Command::Close(id) => self.close(id),
            Command::Input(id, input) => self.input(id, *input),
            Command::Held(id, held, epoch) => self.hold(id, held, epoch),
            Command::Replay(id, replay) => self.replay(id, *replay),
            Command::Ime {
                id,
                serial,
                ime,
                epoch,
            } => self.ime(id, serial, *ime, epoch),
            Command::Shutdown => return false,
        }
        true
    }

    /// A navigation the app starts: `go` on the page's view, when `can`
    /// says it goes anywhere and the UI did not close the page. Rule:
    /// the page's clipboard grants end at the command, before
    /// Servo hears of it (Servo reports no load start for a reload it is
    /// asked for), and its composition ends as it is while the document
    /// still exists. Rule (M3b,
    /// R4): the router attempts the up of each of the page's presses before
    /// the view operation, while the document Servo shows still exists, on
    /// the extent the router applied last. Limit: a navigation the page
    /// starts itself (a script, a link at its press), a document with no
    /// scene yet, and a release outside the scene Servo's hit tester still
    /// holds (after an enlargement whose scene is not built yet) get no
    /// such release: Servo drops a release its hit test finds no content
    /// for (`components/paint/webview_renderer.rs`), keeps the button
    /// pressed for every page until a later matching release reaches it,
    /// and has no cancel of a press (`components/servo/webview.rs`,
    /// `notify_input_event`). The engine retries no release.
    fn navigate(
        &mut self,
        id: PageId,
        can: impl FnOnce(&WebView) -> bool,
        go: impl FnOnce(&WebView),
    ) {
        if let Some(page) = self.pages.get(&id) {
            page.state.clipboard.forget();
        }
        let goes = self
            .pages
            .get(&id)
            .is_some_and(|page| !page.shared.mailbox.is_closed() && can(&page.view));
        if !goes {
            return;
        }
        if let Some(page) = self.pages.get(&id) {
            page.end_composition();
        }
        self.lift(id, None);
        if let Some(page) = self.pages.get(&id) {
            go(&page.view);
        }
    }

    /// Runs `act` on the page's view, unless the UI closed the page.
    fn with(&self, id: PageId, act: impl FnOnce(&WebView)) {
        if let Some(page) = self.pages.get(&id)
            && !page.shared.mailbox.is_closed()
        {
            act(&page.view);
        }
    }

    /// Drops the pages the UI closed, and applies the sizes, visibility and
    /// focus the UI changed, before Servo runs.
    fn prepare(&mut self) {
        let closed: Vec<PageId> = self
            .pages
            .iter()
            .filter(|(_, page)| page.shared.mailbox.is_closed())
            .map(|(id, _)| *id)
            .collect();
        for id in closed {
            self.close(id);
        }
        // Rule (no read left open): the UI's answers to clipboard
        // reads, then each read whose time is up fails.
        let now = Instant::now();
        for page in self.pages.values() {
            page.state.clipboard.turn(now);
        }
        // Rule (M3): a page's presses end while the scene it showed still
        // exists, so the release that ends them meets Servo's hit test
        // there: a reset is applied before the hide or the new size the UI
        // asked for with it. The UI publishes the reset first, then the
        // change; so the changes are read first, then the focus slots, and a
        // change read comes with every reset published before it.
        let changes: Vec<(PageId, Changes)> = self
            .pages
            .iter()
            .map(|(id, page)| (*id, page.shared.changes()))
            .collect();
        // Rule (M3b, R4): before a size the app asked for, the router
        // attempts the up of each press it still tracks here, as this
        // samples the size, before the view changes, in the overlap of the
        // extent it applied last and the new one, and before the focus
        // slots below take the presses to an unbounded place. Limits
        // (review 8 D): a command `run` applied before this, in the same
        // turn, can apply a newer reset first (`Router::current` syncs the
        // focus slot before it checks the command's epoch), and that reset
        // ends the presses on the extent applied last, outside the overlap;
        // the router knows the extents it asked for, not the scene Servo's
        // hit tester holds now; after an earlier enlargement whose scene is
        // not built yet, a release can land outside the scene that is still
        // valid, and Servo drops it.
        for (id, changes) in &changes {
            if let Some((size, _, _)) = changes.sized {
                self.lift(*id, Some((size.width, size.height)));
            }
        }
        self.focus();
        for (id, changes) in changes {
            if let Some(page) = self.pages.get_mut(&id)
                && let Some((size, scale)) = page.apply_changes(changes)
            {
                self.router.resized(id, size.width, size.height, scale);
            }
        }
        self.pointer();
    }

    /// Ends the views of new windows that navigated or whose time is up
    /// ([`opened`]): a page whose new window's address the policy allowed
    /// loads it, as a navigation the app starts.
    fn opened(&mut self) {
        let now = Instant::now();
        let mut loads = Vec::new();
        for (id, page) in &self.pages {
            let ended = page
                .state
                .opened
                .borrow()
                .as_ref()
                .is_some_and(|opened| opened.ended(now));
            let opened = if ended {
                page.state.opened.borrow_mut().take()
            } else {
                None
            };
            if let Some(url) = opened.and_then(opened::Opened::end) {
                loads.push((*id, url));
            }
        }
        for (id, url) in loads {
            self.navigate(id, |_| true, |view| view.load(url));
        }
    }

    /// Paints each shown page that has a new frame and a free slot, and
    /// starts the next frame where due.
    fn drive(&self) {
        for (id, page) in &self.pages {
            if !page.shown {
                continue;
            }
            if page.state.delivery.due(page.shared.mailbox.is_free()) {
                page.paint(*id);
            }
            page.driver.start_if_due(page.shared.mailbox.is_free());
        }
    }
}

/// Runs the engine until it is told to end or its queue is gone. The
/// caller owns the command queue ([`super::Queue`]), which closes and
/// drains when this returns or unwinds, before the thread is marked ended.
pub(super) fn run(
    commands: &Receiver<Command>,
    woken: Receiver<()>,
    waker: Wake,
    quit: &AtomicBool,
    progress: &AtomicU64,
) {
    let mut host = Host::new(waker);
    'engine: loop {
        // The command that woke the thread counts against the batch.
        let mut batch = BATCH;
        // Rule (no read left open): a clipboard read holds its
        // page's script thread, so the loop wakes at the deadline of the
        // first read that waits, whatever the UI does. No timer runs while
        // none waits.
        let expiry = host
            .pages
            .values()
            .flat_map(|page| {
                let opened = page
                    .state
                    .opened
                    .borrow()
                    .as_ref()
                    .map(opened::Opened::deadline);
                [page.state.clipboard.deadline(), opened]
            })
            .flatten()
            .min()
            .map_or_else(crossbeam_channel::never, crossbeam_channel::at);
        crossbeam_channel::select! {
            recv(expiry) -> _ => {},
            recv(commands) -> command => match command {
                Ok(command) => {
                    batch -= 1;
                    if !host.apply(command) {
                        break 'engine;
                    }
                }
                Err(_) => break 'engine,
            },
            recv(woken) -> woken => {
                if woken.is_err() {
                    break 'engine;
                }
            }
        }
        for command in commands.try_iter().take(batch) {
            if !host.apply(command) {
                break 'engine;
            }
        }
        progress.fetch_add(1, Ordering::AcqRel);
        if quit.load(Ordering::Acquire) {
            break;
        }
        host.prepare();
        host.servo.spin_event_loop();
        host.opened();
        host.drive();
    }
    // Every page, then Servo, end here, on this thread. Servo's own shutdown
    // waits for its threads.
    host.pages.clear();
    drop(host);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::engine::{Engine, Frame, Size};

    /// The engine's side of one page, without Servo: it reads the UI's
    /// changes and paints when [`Delivery::due`] says so.
    struct Fake {
        delivery: Delivery,
        generation: u64,
    }

    impl Fake {
        fn turn(&mut self, page: &crate::web::engine::Page) {
            if let Some((_, _, generation)) = page.shared.changes().sized {
                self.generation = generation;
                self.delivery.resized();
            }
            if self.delivery.due(page.shared.mailbox.is_free()) {
                let put = page.shared.mailbox.put(Frame {
                    page: page.id(),
                    width: 1,
                    height: 1,
                    scale: 1.0,
                    generation: self.generation,
                    bgra: vec![0; 4],
                });
                if put == Put::Stored || put == Put::Replaced {
                    self.delivery.delivered();
                }
            }
        }
    }

    #[test]
    fn a_size_changed_and_changed_back_still_gets_a_frame_of_its_generation() {
        let size = |side| Size::new(side, side).unwrap();
        let page = Engine::inert()
            .create_page("about:blank", size(8), 1.0)
            .unwrap();
        let mut fake = Fake {
            delivery: Delivery::default(),
            generation: 0,
        };
        // A static page: one frame, drawn and waiting; Servo draws no other.
        fake.delivery.frame_ready.set(true);
        fake.turn(&page);
        assert!(page.has_frame());
        // B, then back to A, before the engine's next turn: the waiting
        // frame is of an older generation and goes.
        page.resize(size(16), 1.0).unwrap();
        page.resize(size(8), 1.0).unwrap();
        assert!(!page.has_frame());
        fake.turn(&page);
        let frame = page
            .take_frame()
            .expect("a frame of the current generation");
        assert_eq!(frame.generation, 2);
        // Delivered: nothing more is owed.
        fake.turn(&page);
        assert!(!page.has_frame());
    }
}
