//! The retained state behind a `web` element: what the mod made it with
//! (its address and zoom), the native page once a mod copy owns one, the
//! last error, and where the page shows. The owner, the mounts and the wake
//! are in the sibling modules.
use super::{
    input::{Capture, FocusBinding},
    mount::Mounts,
    owner::{Address, Owned},
    paint::Images,
    wake::Pacer,
};
use crate::web::{
    Error,
    engine::{self, Engine, Frame, Page},
    events::{self, PageEvents},
    policy,
};
use gpui::{AnyWindowHandle, EntityId, FocusHandle, Task, WeakEntity, Window};
use gpui_shell::ScriptView;
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
    sync::Arc,
};

/// The longest error text a mod reads, in bytes. A longer one ends in `…`.
pub const MAX_ERROR: usize = 300;

/// A keystroke as the element compares it with GPUI's replay: its physical
/// key and its modifiers.
pub(super) type Stroke = (crate::web::input::keys::Identity, gpui::Modifiers);

/// The engine the element's pages use. A unit test gets one whose queue no
/// thread reads, so no test starts Servo.
pub(super) fn pages() -> Result<Engine, Error> {
    #[cfg(test)]
    {
        Ok(Engine::inert())
    }
    #[cfg(not(test))]
    {
        engine::engine()
    }
}

/// The layout the active mount had last: device pixels and scale.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Layout {
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) scale: f32,
}

/// Why no page was made for a layout. Rule: the same layout asks again only
/// once what refused it changed: a full queue once the engine ran a turn
/// since ([`Engine::progress`]), a count or pixel bound once the engine got
/// a page or pixels back ([`Engine::returned`]); or the mod acts
/// (`navigate`, `reload`), which asks for one layout. Never in a loop of
/// redraws.
#[derive(Clone, Copy, PartialEq)]
pub(super) struct Refusal {
    pub(super) layout: Layout,
    pub(super) waits: Waits,
    /// The copy that was refused: another copy asks for itself.
    pub(super) copy: Option<usize>,
}

/// What a refused layout waits for, and its count when it was refused.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Waits {
    /// A place in the queue: an engine turn.
    Queue(u64),
    /// A page or pixels back.
    Capacity(u64),
}

/// The engine's counts a refused layout waits on.
#[derive(Clone, Copy)]
pub(super) struct Counts {
    progress: u64,
    returned: u64,
}

impl Counts {
    /// The counts now; none without an engine.
    pub(super) fn now() -> Option<Self> {
        pages().ok().map(|engine| Self {
            progress: engine.progress(),
            returned: engine.returned(),
        })
    }
}

impl Waits {
    fn for_error(error: &Error, counts: Counts) -> Self {
        match error {
            Error::Busy => Self::Queue(counts.progress),
            _ => Self::Capacity(counts.returned),
        }
    }

    /// Whether nothing it waits for came since.
    fn still(self, engine: &Engine) -> bool {
        match self {
            Self::Queue(turns) => engine.progress() == turns,
            Self::Capacity(returned) => engine.returned() == returned,
        }
    }
}

/// A mod's handle to one page: cheap to clone, as the shell clones state
/// for each call. The native page belongs to the mod copy that made it
/// ([`super::owner`]) and closes when that copy ends, however long the
/// handle lives.
#[derive(Clone)]
pub(crate) struct WebState(pub(super) Rc<Inner>);

pub(super) struct Inner {
    /// Names the page in the keys of its owner's app effects.
    pub(super) serial: u64,
    /// What a new native page loads: the first address, or the last one
    /// navigated to before a page existed. Always one the policy allows.
    pub(super) address: RefCell<Address>,
    /// The only folder whose `file:` addresses the page loads, for its life.
    pub(super) folder: Option<policy::Folder>,
    pub(super) zoom: Cell<f32>,
    pub(super) page: RefCell<Option<Owned>>,
    /// The copy asked to own a page, whose install has not run yet.
    pub(super) installing: Cell<Option<usize>>,
    /// The app effect's revision: one more for each ask.
    pub(super) attempt: Cell<u64>,
    pub(super) refused: Cell<Option<Refusal>>,
    pub(super) layout: Cell<Option<Layout>>,
    pub(super) error: RefCell<Option<Arc<str>>>,
    /// The error is a refused page, which a page made later supersedes.
    pub(super) admission: Cell<bool>,
    pub(super) mounts: Mounts,
    /// The window and the GPUI view the active mount drew in last, and the
    /// script view that reads the page.
    pub(super) window: Cell<Option<AnyWindowHandle>>,
    pub(super) view: Cell<Option<EntityId>>,
    pub(super) script: RefCell<Option<WeakEntity<ScriptView>>>,
    pub(super) hidden: Cell<bool>,
    pub(super) images: RefCell<Images>,
    pub(super) pacer: Pacer,
    /// A frame callback waits to run ([`super::wake`]).
    pub(super) scheduled: Cell<bool>,
    /// A value the mod reads changed since its view last ran: the error.
    pub(super) stale: Cell<bool>,
    /// The page's events version the mod's view last ran with.
    pub(super) seen: Cell<u64>,
    /// Waits for the native page's notifier; dropped with the page's owner.
    pub(super) task: RefCell<Option<Task<()>>>,
    /// The element's focus, made at its first layout ([`super::input`]).
    pub(super) focus: RefCell<Option<FocusHandle>>,
    /// The window of the mount that shows the page, and its focus
    /// subscriptions ([`super::input`]).
    pub(super) focus_bound: RefCell<Option<FocusBinding>>,
    /// Whether the page took the news that it has the keyboard.
    pub(super) keyboard: Cell<bool>,
    /// The keys whose down the page got and whose up it did not yet, by
    /// physical key (B3, M4).
    pub(super) keys_down: RefCell<Vec<crate::web::input::keys::Identity>>,
    /// The modifiers held that can start a binding and went down alone or
    /// were held as the page got the keyboard: the app's, each until it
    /// goes up (F2, R1, review 8).
    pub(super) lone: Cell<gpui::Modifiers>,
    /// Those of [`Self::lone`] that a key down gave the page and Servo
    /// holds for it, until they go up or a pointer event takes them back.
    pub(super) lent: Cell<gpui::Modifiers>,
    /// Rule (F2, review 9, review 10 A): the keys that went down since
    /// GPUI's chord began, each as its physical key with the modifiers of
    /// its keystroke, and with those of [`Self::lone`] the page did not hold
    /// as it went down, for their replay (`WebState::stroke`, bounded there).
    pub(super) strokes: RefCell<Vec<(Stroke, gpui::Modifiers)>>,
    /// Rule (F2, review 10 B): once the chord ran past the bound of
    /// [`Self::strokes`], the union of those of [`Self::lone`] the page did
    /// not hold as each later key went down; none before.
    pub(super) beyond: Cell<Option<gpui::Modifiers>>,
    /// The modifier keys the element last heard held.
    pub(super) modifiers: Cell<gpui::Modifiers>,
    /// Buttons pressed over the page and not up yet.
    pub(super) pressed: RefCell<Vec<gpui::MouseButton>>,
    /// The page's hold on GPUI's pointer capture while it holds a press
    /// (F5).
    pub(super) capture: Cell<Capture>,
    /// The composition's marked text as GPUI gave it.
    pub(super) marked: super::ime::Marked,
    /// Whether the pointer was over the page when it last moved.
    pub(super) hovered: Cell<bool>,
    /// The shape the element last showed.
    pub(super) shape: Cell<servo::Cursor>,
    /// The refused navigations the error has told.
    pub(super) refusals: Cell<u64>,
    /// Where the active mount last painted, for the tests' pointer.
    #[cfg(test)]
    pub(super) area: Cell<Option<gpui::Bounds<gpui::Pixels>>>,
}

impl WebState {
    /// [`Self::open`] with no folder.
    #[cfg(test)]
    pub(super) fn new(address: &str) -> Self {
        Self::open(address, None)
    }

    /// A page that loads `address` once a mod copy lays out its element,
    /// and whose `file:` addresses load only inside `folder`
    /// ([`policy::Folder`]). An address refused by its bound, the policy or
    /// the address budget leaves the page blank, with the error to read;
    /// nothing of it is kept. So does a folder the policy refuses, and the
    /// page has no folder then.
    pub(super) fn open(address: &str, folder: Option<&str>) -> Self {
        let (folder, address, error) = match folder.map(policy::Folder::new).transpose() {
            Err(error) => (None, Address::blank(), Some(error)),
            Ok(folder) => match Self::kept(address, folder.as_ref()) {
                Ok(address) => (folder, address, None),
                Err(error) => (folder, Address::blank(), Some(error)),
            },
        };
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let state = Self(Rc::new(Inner {
            serial: NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            address: RefCell::new(address),
            folder,
            zoom: Cell::new(1.0),
            page: RefCell::default(),
            installing: Cell::default(),
            attempt: Cell::default(),
            refused: Cell::default(),
            layout: Cell::default(),
            error: RefCell::default(),
            admission: Cell::default(),
            mounts: Mounts::default(),
            window: Cell::default(),
            view: Cell::default(),
            script: RefCell::default(),
            hidden: Cell::default(),
            images: RefCell::default(),
            pacer: Pacer::default(),
            scheduled: Cell::default(),
            stale: Cell::default(),
            seen: Cell::default(),
            task: RefCell::default(),
            focus: RefCell::default(),
            focus_bound: RefCell::default(),
            keyboard: Cell::default(),
            keys_down: RefCell::default(),
            lone: Cell::default(),
            lent: Cell::default(),
            strokes: RefCell::default(),
            beyond: Cell::default(),
            modifiers: Cell::default(),
            pressed: RefCell::default(),
            capture: Cell::default(),
            marked: super::ime::Marked::default(),
            hovered: Cell::default(),
            shape: Cell::default(),
            refusals: Cell::default(),
            #[cfg(test)]
            area: Cell::default(),
        }));
        if let Some(error) = error {
            state.fail(&error);
        }
        #[cfg(test)]
        state.remember();
        state
    }

    /// `address` as one a state keeps. Rule (A4): an address from a mod is
    /// measured, then checked against the budget of kept addresses, before
    /// anything of it is copied (parsed, kept); one over a bound is the
    /// error and nothing is allocated for it.
    fn kept(address: &str, folder: Option<&policy::Folder>) -> Result<Address, Error> {
        policy::measured(address)?;
        Address::room(address.len())?;
        policy::address(address, folder)?;
        Address::new(address)
    }

    /// Keeps `error` for the mod to read, as a one-line label. Whether it
    /// worked: false.
    pub(super) fn fail(&self, error: &Error) -> bool {
        // An error that says no page exists yet is one a page made later
        // supersedes, as a refused page's is.
        self.0.admission.set(matches!(error, Error::NotShown));
        self.set_error(Some(events::label(&error.to_string(), MAX_ERROR)));
        false
    }

    /// `fail` for a page the engine or the owner refused to make: a page
    /// made later clears it.
    pub(super) fn fail_admission(&self, error: &Error) {
        self.fail(error);
        self.0.admission.set(true);
    }

    /// A page was made: an error that said none could be is stale.
    pub(super) fn admitted(&self) {
        if self.0.admission.replace(false) {
            self.set_error(None);
        }
    }

    /// A changed error is a change the mod's view runs again for.
    fn set_error(&self, error: Option<Arc<str>>) {
        let mut current = self.0.error.borrow_mut();
        if *current != error {
            *current = error;
            self.0.stale.set(true);
        }
    }

    /// The result of an action, as the mod reads it.
    fn outcome(&self, result: Result<(), Error>) -> bool {
        match result {
            Ok(()) => {
                self.set_error(None);
                true
            }
            Err(error) => self.fail(&error),
        }
    }

    /// Runs `act` on the native page, or fails with [`Error::NotShown`]
    /// before a mod copy owns one, and with the engine's reason once the
    /// engine let go of it.
    fn act(&self, act: impl FnOnce(&Page) -> Result<(), Error>) -> bool {
        let result = match self.0.page.borrow().as_deref() {
            Some(page) if page.released() => Err(page.failure().unwrap_or(Error::Gone)),
            Some(page) => act(page),
            None => Err(Error::NotShown),
        };
        self.outcome(result)
    }

    /// Loads `address`. Before a native page exists, it becomes the address
    /// a page loads first. An address the policy refuses
    /// ([`policy::loadable`]) is an error.
    pub(super) fn navigate(&self, address: &str) -> bool {
        if let Err(error) = policy::measured(address) {
            return self.fail(&error);
        }
        self.retry();
        let page = self.0.page.borrow();
        let result = match page.as_deref() {
            Some(page) if !page.released() => page.navigate(address),
            // A changed address before a page exists changes what `url()`
            // reads: the mod's view runs again.
            _ => Self::kept(address, self.0.folder.as_ref()).map(|address| {
                *self.0.address.borrow_mut() = address;
                self.0.stale.set(true);
            }),
        };
        drop(page);
        self.outcome(result)
    }

    /// The mod acts: a refused layout asks again, at one more layout.
    fn retry(&self) {
        if self.0.refused.take().is_some() {
            self.0.stale.set(true);
        }
    }

    pub(super) fn back(&self) -> bool {
        self.act(Page::back)
    }

    pub(super) fn forward(&self) -> bool {
        self.act(Page::forward)
    }

    pub(super) fn reload(&self) -> bool {
        self.retry();
        self.act(Page::reload)
    }

    /// Sets the zoom, brought into [`engine::MIN_ZOOM`] to
    /// [`engine::MAX_ZOOM`]; a page not made yet gets it when it is.
    pub(super) fn zoom(&self, zoom: f32) -> bool {
        let zoom = match engine::checked_zoom(zoom) {
            Ok(zoom) => zoom,
            Err(error) => return self.fail(&error),
        };
        self.0.zoom.set(zoom);
        let page = self.0.page.borrow();
        let result = match page.as_deref() {
            Some(page) if !page.released() => page.zoom(zoom).map(drop),
            _ => Ok(()),
        };
        drop(page);
        self.outcome(result)
    }

    /// After a mod's call: what it changed shows at the next frame.
    pub(super) fn acted(&self, window: &mut Window) {
        if self.0.stale.get() {
            self.schedule(window);
        }
    }

    fn events(&self) -> PageEvents {
        self.0
            .page
            .borrow()
            .as_deref()
            .map(Page::events)
            .unwrap_or_default()
    }

    /// The page's address as Servo reports it, a label cut at
    /// [`events::MAX_URL`] bytes; before that, the address it loads first.
    pub(super) fn url(&self) -> Arc<str> {
        self.events()
            .url
            .unwrap_or_else(|| events::label(self.0.address.borrow().as_str(), events::MAX_URL))
    }

    pub(super) fn title(&self) -> Option<Arc<str>> {
        self.events().title
    }

    pub(super) fn loading(&self) -> bool {
        self.events().loading
    }

    pub(super) fn can_go_back(&self) -> bool {
        self.events().can_go_back
    }

    pub(super) fn can_go_forward(&self) -> bool {
        self.events().can_go_forward
    }

    /// What the policy last refused of the page's own (a navigation or a
    /// new window), its scheme, and how many refusals the page had.
    pub(super) fn refused(&self) -> Option<(events::Refusal, Arc<str>, u64)> {
        let events = self.events();
        events
            .refused
            .map(|(kind, scheme)| (kind, scheme, events.refusals))
    }

    pub(super) fn error(&self) -> Option<Arc<str>> {
        self.0.error.borrow().clone()
    }

    /// The engine let go of the native page (it could not make it, or it
    /// ended): the handle goes, the reason becomes the error, and the same
    /// layout waits for capacity to come back before it asks again.
    pub(super) fn settle_release(&self) {
        let released = self.0.page.borrow().as_deref().is_some_and(Page::released);
        if !released {
            return;
        }
        let owned = self.0.page.borrow_mut().take();
        let error = owned
            .as_deref()
            .and_then(Page::failure)
            .unwrap_or(Error::Gone);
        let copy = owned.as_ref().map(|owned| owned.copy());
        drop(owned);
        self.0.task.borrow_mut().take();
        // Rule (F1): a page the engine let go of holds nothing in Servo, and
        // nothing is sent again to release it: the element's records of it
        // go, as for an owner's end.
        self.0.keyboard.set(false);
        self.forget_input();
        self.fail_admission(&error);
        self.refuse_layout_for(copy, &error);
    }

    /// Remembers that `copy` got no page for the last layout because of
    /// `error`, until what refused it changed ([`Refusal`]).
    pub(super) fn refuse_layout_for(&self, copy: Option<usize>, error: &Error) {
        self.refuse_layout_since(copy, error, Counts::now());
    }

    /// [`Self::refuse_layout_for`], with the engine's counts taken before
    /// the attempt that `error` refused. Rule: a turn or a page given back
    /// between the attempt and its refusal counts as a change since, so a
    /// refused layout never waits for a change that already came.
    pub(super) fn refuse_layout_since(
        &self,
        copy: Option<usize>,
        error: &Error,
        before: Option<Counts>,
    ) {
        if let (Some(layout), Some(before)) = (self.0.layout.get(), before) {
            self.0.refused.set(Some(Refusal {
                layout,
                waits: Waits::for_error(error, before),
                copy,
            }));
        }
    }

    /// Whether `copy` got no page for `layout` and nothing it waits for
    /// came since.
    pub(super) fn refused_for(&self, layout: Layout, copy: usize) -> bool {
        let Ok(engine) = pages() else {
            return false;
        };
        self.0.refused.get().is_some_and(|refused| {
            refused.layout == layout && refused.copy == Some(copy) && refused.waits.still(&engine)
        })
    }

    /// For the element's paint: the latest frame, if this paint may take one
    /// ([`Pacer`]).
    pub(super) fn take(&self) -> Option<Frame> {
        if !self.0.pacer.take() {
            return None;
        }
        let frame = self.0.page.borrow().as_deref()?.take_frame();
        #[cfg(test)]
        if frame.is_some() {
            TAKES.with(|takes| takes.set(takes.get() + 1));
        }
        frame
    }

    pub(super) fn images(&self) -> std::cell::RefMut<'_, Images> {
        self.0.images.borrow_mut()
    }

    #[cfg(test)]
    pub(super) fn page(&self) -> std::cell::Ref<'_, Option<Owned>> {
        self.0.page.borrow()
    }
}

// For the render test: the page states made on this thread, held weakly,
// so a test can see what became of them.
#[cfg(test)]
thread_local! {
    pub(super) static MADE: RefCell<Vec<std::rc::Weak<Inner>>> = const { RefCell::new(Vec::new()) };
    /// The frames all paints on this thread took.
    pub(super) static TAKES: Cell<usize> = const { Cell::new(0) };
}

#[cfg(test)]
impl WebState {
    pub(super) fn remember(&self) {
        MADE.with(|made| {
            let mut made = made.borrow_mut();
            made.retain(|state| state.strong_count() > 0);
            made.push(Rc::downgrade(&self.0));
        });
    }

    pub(super) fn latest() -> Option<Self> {
        Self::made().pop()
    }

    /// The live states made on this thread, the oldest first.
    pub(super) fn made() -> Vec<Self> {
        MADE.with(|made| {
            made.borrow()
                .iter()
                .filter_map(std::rc::Weak::upgrade)
                .map(Self)
                .collect()
        })
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::web::{
        engine::{MAX_PAGE_PIXELS, MAX_SIDE, Size},
        policy::{MAX_ADDRESS, MAX_DATA_ADDRESS},
    };

    /// A state with a native page on an engine that no thread reads.
    pub(in crate::web::element) fn shown(address: &str) -> WebState {
        let state = WebState::new(address);
        let page = Engine::inert()
            .create_page(address, Size::new(8, 8).unwrap(), 1.0)
            .unwrap();
        *state.0.page.borrow_mut() = Some(Owned::for_test(page));
        state
    }

    #[test]
    fn each_engine_error_becomes_the_text_a_mod_reads() {
        let state = WebState::new("about:blank");
        let errors = [
            Error::Address,
            Error::LongAddress { len: 9, max: 8 },
            Error::Refused {
                scheme: "https".into(),
            },
            Error::Size {
                width: 0,
                height: 1,
                max: MAX_SIDE,
            },
            Error::TooLarge {
                pixels: MAX_PAGE_PIXELS + 1,
                max: MAX_PAGE_PIXELS,
            },
            Error::Budget { asked: 9, left: 1 },
            Error::Pages { max: 1 },
            Error::CopyPages { max: 1 },
            Error::Stored { max: 1 },
            Error::Image {
                width: 1,
                height: 1,
            },
            Error::NoOwner,
            Error::Scale(0.0),
            Error::Zoom(-1.0),
            Error::NotShown,
            Error::Busy,
            Error::Gone,
            Error::Thread(Arc::new(std::io::Error::other("no thread"))),
        ];
        for error in errors {
            assert!(!state.outcome(Err(error.clone())));
            assert_eq!(state.error().as_deref(), Some(error.to_string().as_str()));
        }
        assert!(state.outcome(Ok(())));
        assert_eq!(state.error(), None, "a working action clears the error");
        // A long text is cut to the bound, as one line.
        state.fail(&Error::Refused {
            scheme: "x\n".repeat(4 * MAX_ERROR),
        });
        let error = state.error().unwrap();
        assert!(error.len() <= MAX_ERROR && error.ends_with('…'));
        assert!(!error.contains('\n'));
    }

    #[test]
    fn a_changed_error_marks_the_mods_view_stale_once() {
        let state = WebState::new("about:blank");
        assert!(!state.0.stale.get());
        state.fail(&Error::Busy);
        assert!(state.0.stale.replace(false));
        state.fail(&Error::Busy);
        assert!(!state.0.stale.get(), "the same error is no change");
        state.outcome(Ok(()));
        assert!(state.0.stale.get(), "a cleared error is one");
    }

    #[test]
    fn actions_before_the_first_layout_say_so() {
        let state = WebState::new("data:text/html,one");
        assert!(!state.back());
        assert_eq!(state.error().as_deref(), Some("the page is not shown yet"));
        assert!(
            state.navigate("data:text/html,two"),
            "it becomes the first address"
        );
        assert_eq!(&*state.url(), "data:text/html,two");
        assert!(!state.navigate("ftp://example.com/"));
        assert!(state.error().is_some());
        assert_eq!(&*state.url(), "data:text/html,two");
        let refused = WebState::new("file:///etc/passwd");
        assert_eq!(&*refused.url(), "about:blank");
        assert!(refused.error().is_some());
    }

    #[test]
    fn an_address_over_its_bound_is_refused_and_nothing_of_it_kept() {
        let data = |len: usize| format!("data:,{}", "x".repeat(len - 6));
        let before = Address::stored();
        // Over the data: bound: the state is blank and keeps no byte of it.
        let long = WebState::new(&data(MAX_DATA_ADDRESS + 1));
        assert_eq!(&*long.url(), "about:blank");
        assert!(
            long.error()
                .unwrap()
                .contains("longer than the 1048576 bytes")
        );
        assert_eq!(Address::stored(), before, "the blank page is not counted");
        // At the bound it is kept.
        let at = WebState::new(&data(MAX_DATA_ADDRESS));
        assert_eq!(Address::stored(), before + MAX_DATA_ADDRESS);
        assert!(at.error().is_none());
        // navigate has the same bounds and keeps the old address.
        assert!(!at.navigate(&data(MAX_DATA_ADDRESS + 1)));
        assert!(!at.navigate(&format!("https://a/{}", "x".repeat(MAX_ADDRESS))));
        assert!(at.error().unwrap().contains("longer than the 8192 bytes"));
        assert_eq!(at.url().len(), events::MAX_URL, "the read is a cut label");
        assert_eq!(Address::stored(), before + MAX_DATA_ADDRESS);
        drop((long, at));
        assert_eq!(Address::stored(), before);
    }

    #[test]
    fn a_zoom_is_brought_into_range_and_a_bad_one_refused() {
        let state = WebState::new("about:blank");
        assert!(state.zoom(10.0));
        assert_eq!(state.0.zoom.get(), engine::MAX_ZOOM);
        assert!(state.zoom(0.01));
        assert_eq!(state.0.zoom.get(), engine::MIN_ZOOM);
        assert!(state.zoom(1.5));
        assert_eq!(state.0.zoom.get(), 1.5);
        for bad in [0.0, -2.0, f32::NAN] {
            assert!(!state.zoom(bad));
            assert_eq!(state.0.zoom.get(), 1.5, "a refused zoom changes nothing");
        }
        assert!(state.zoom(f32::INFINITY));
        assert_eq!(state.0.zoom.get(), engine::MAX_ZOOM);
    }

    #[test]
    fn a_refused_layout_asks_again_only_once_capacity_came_back() {
        let state = WebState::new("about:blank");
        let layout = Layout {
            width: 8,
            height: 8,
            scale: 1.0,
        };
        state.0.layout.set(Some(layout));
        state.refuse_layout_for(Some(1), &Error::Pages { max: 1 });
        assert!(state.refused_for(layout, 1), "the same layout waits");
        assert!(
            !state.refused_for(layout, 2),
            "another copy asks for itself"
        );
        assert!(
            !state.refused_for(Layout { width: 9, ..layout }, 1),
            "a new layout asks"
        );
        // An engine turn alone brings no capacity back.
        Engine::inert_turn();
        assert!(state.refused_for(layout, 1), "a turn is not capacity");
        // A page closes and the engine frees it: capacity came back.
        drop(Engine::inert().create_page("about:blank", Size::new(1, 1).unwrap(), 1.0));
        Engine::inert_turn();
        assert!(!state.refused_for(layout, 1));
        // A full queue waits for an engine turn, not for capacity.
        state.refuse_layout_for(Some(1), &Error::Busy);
        assert!(state.refused_for(layout, 1));
        Engine::inert_turn();
        assert!(!state.refused_for(layout, 1), "the engine ran a turn");
        // The mod acts: it asks again, and the view runs for one layout.
        state.refuse_layout_for(Some(1), &Error::Busy);
        state.0.stale.set(false);
        assert!(state.navigate("about:blank"));
        assert!(!state.refused_for(layout, 1));
        assert!(state.0.stale.get(), "one more layout is asked for");
    }

    #[test]
    fn a_changed_address_before_a_page_exists_runs_the_view_again() {
        let state = WebState::new("data:text/html,one");
        state.0.stale.set(false);
        assert!(state.navigate("data:text/html,two"));
        assert!(state.0.stale.get(), "url() reads the new address");
    }

    #[test]
    fn a_page_made_after_a_refusal_clears_its_error() {
        let state = WebState::new("about:blank");
        state.fail_admission(&Error::Busy);
        state.admitted();
        assert_eq!(state.error(), None);
        // Another error stays.
        state.fail(&Error::Zoom(-1.0));
        state.admitted();
        assert!(state.error().is_some());
    }

    #[test]
    fn a_page_the_engine_let_go_of_takes_no_more_commands() {
        let state = shown("about:blank");
        state.0.layout.set(Some(Layout {
            width: 8,
            height: 8,
            scale: 1.0,
        }));
        assert!(state.page().as_deref().is_some_and(|page| !page.released()));
        // The engine's thread ends: it drops what it held.
        Engine::inert_end();
        assert!(!state.back());
        assert_eq!(
            state.error().as_deref(),
            Some(Error::Gone.to_string().as_str())
        );
        state.settle_release();
        assert!(state.page().is_none(), "the handle went");
        assert!(
            state.0.refused.get().is_some(),
            "the layout waits for capacity"
        );
    }
}
