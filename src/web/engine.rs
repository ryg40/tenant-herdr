//! One Servo for the whole app, on a thread of its own: the UI's side of it.
//!
//! Servo, every page's `WebView` and its drawing surface stay on the
//! engine's thread ([`host`]): none of them may leave the thread that made
//! them, so painting, reading a frame back and Servo's shutdown, which waits
//! for its own threads, never run on the UI thread. The thread starts with
//! the first page the app asks for ([`engine`]), never at app start.
//!
//! The UI reaches the thread in five ways, none of which waits:
//! - Commands (make, navigate, close a page; a key, a button, the keys held;
//!   shut down) go through one bounded queue ([`COMMANDS`]). A full queue
//!   refuses one with [`Error::Busy`] and changes nothing: no key or button
//!   is dropped without an error.
//! - Pointer moves and wheel turns go into a slot of the page's own
//!   ([`input`]), where the latest move wins and wheel turns add, so a fast
//!   mouse cannot fill the queue.
//! - The keyboard's focus of a page goes into a slot of the page's own
//!   ([`Keyboard`]), with a wake: a focus change, and the release of what
//!   the page holds that it brings, never waits for a place in the queue.
//!   So does a reset that keeps the focus, which the element publishes for
//!   a release the queue refused.
//! - A page's size and visibility go into a slot of the page's own, and a
//!   wake tells the thread to read it. The wake channel holds one place, and
//!   a full one means a wake already waits: a size, a visibility or a focus
//!   is never refused. Only a gone engine fails them, with [`Error::Gone`].
//! - A closed page is marked in its mailbox, so it closes even when the
//!   queue is full.
//! - The clipboard's answers and the end of a page's clipboard grants go
//!   into the page's clipboard slot ([`clipboard::Waiting`]), with a wake.
//!
//! Frames come back through each page's [`Mailbox`], which holds only the
//! latest one, and what Servo reports of the page (address, title, load,
//! history) through a slot that keeps the latest report
//! ([`super::events`]). Either change wakes the UI's task for the page once
//! ([`Notifier`]), and so does the engine letting go of the page.
//!
//! Each page holds a [`Charge`] of the engine's budget: one of [`MAX_PAGES`]
//! places and the device pixels of its surface, out of [`MAX_TOTAL_PIXELS`].
//! It is taken before the engine makes or grows the surface, and it keeps
//! the largest size the surface had until the surface is freed. It bounds
//! Servo's surfaces, not the app's memory.
//!
//! Locks that both threads take, each held only to copy a value in or out,
//! never across a Servo call, an allocation or freeing of a frame, or a
//! channel operation: a page's mailbox slot, its wanted state, its keyboard
//! slot, its pointer slot, its event slot, its notifier's waker, its
//! clipboard's asks and its answers (never held together), its input method
//! request, and the engine's stopped flag. One exception, the queue's admission
//! ([`Admission`]): a send holds it across one `try_send`, which never
//! waits, and the engine's thread takes it once, as it ends.
//!
//! Servo runs inside the app's process: a crash in it ends the app. A panic
//! of the engine's thread ends only the thread, and every later command
//! answers [`Error::Gone`].
use super::{
    Error,
    events::{Events, PageEvents},
    input::pointer::Waiting,
    mailbox::Mailbox,
    notify::Notifier,
    policy,
};
use crossbeam_channel::{Receiver, Sender, TrySendError};
use std::{
    sync::{
        Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

pub mod clipboard;
mod host;
mod input;
mod refused;

pub use super::mailbox::{Frame, PageId};

/// Commands waiting for the engine: the app's own acts on pages (make,
/// navigate, close), so the queue fills only when the engine hangs.
pub const COMMANDS: usize = 64;

/// Commands applied per turn of the engine, the one that woke it included,
/// so that a burst does not hold up Servo's painting.
const BATCH: usize = 64;

/// How long the app waits at quit for the engine to drop its pages and
/// Servo ([`finish`]). Then it goes on, and the thread ends with the process.
pub const QUIT_WAIT: Duration = Duration::from_secs(2);

/// The zoom a page may have: a zoom outside is brought to the nearest end.
pub const MIN_ZOOM: f32 = 0.25;
pub const MAX_ZOOM: f32 = 5.0;

/// The longest side of a page, in device pixels.
pub const MAX_SIDE: u32 = 16_384;

/// The most device pixels one page may have: 7680 x 4320, a 4K screen
/// (3840 x 2160 points) at scale 2. Its frame takes 132.7 MB as BGRA, and
/// Servo's surface about as much again.
pub const MAX_PAGE_PIXELS: u64 = 7680 * 4320;

/// The device pixels all open pages may have together: two pages of the
/// largest size, or eight 4K pages at scale 1. About 265 MB of frames.
pub const MAX_TOTAL_PIXELS: u64 = 2 * MAX_PAGE_PIXELS;

/// The pages the engine holds at most, closed ones whose surface Servo has
/// not freed yet included: each has a `WebView`, a surface and its share of
/// Servo's threads, which the pixel budget does not count.
pub const MAX_PAGES: usize = 32;

/// A page's size in device pixels: each side 1 to [`MAX_SIDE`], at most
/// [`MAX_PAGE_PIXELS`] in all.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Size {
    width: u32,
    height: u32,
}

impl Size {
    pub fn new(width: u32, height: u32) -> Result<Self, Error> {
        let fits = |side: u32| (1..=MAX_SIDE).contains(&side);
        if !(fits(width) && fits(height)) {
            return Err(Error::Size {
                width,
                height,
                max: MAX_SIDE,
            });
        }
        let pixels = u64::from(width) * u64::from(height);
        if pixels > MAX_PAGE_PIXELS {
            return Err(Error::TooLarge {
                pixels,
                max: MAX_PAGE_PIXELS,
            });
        }
        Ok(Self { width, height })
    }

    fn pixels(self) -> u64 {
        u64::from(self.width) * u64::from(self.height)
    }

    fn physical(self) -> dpi::PhysicalSize<u32> {
        dpi::PhysicalSize::new(self.width, self.height)
    }
}

fn checked(scale: f32) -> Result<f32, Error> {
    if scale.is_finite() && scale > 0.0 {
        Ok(scale)
    } else {
        Err(Error::Scale(scale))
    }
}

/// A zoom of `zoom`, brought into [`MIN_ZOOM`] to [`MAX_ZOOM`]. Not a
/// number, zero and a negative zoom are refused.
pub fn checked_zoom(zoom: f32) -> Result<f32, Error> {
    if zoom.is_nan() || zoom <= 0.0 {
        Err(Error::Zoom(zoom))
    } else {
        Ok(zoom.clamp(MIN_ZOOM, MAX_ZOOM))
    }
}

/// A panic on one side leaves what the lock guards whole.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The pages the engine holds and the device pixels charged for their
/// surfaces ([`Charge`]).
#[derive(Default)]
struct Budget {
    used: AtomicU64,
    pages: AtomicUsize,
    /// One more each time a page or pixels came back, so that a page the
    /// budget refused can tell when to ask again.
    returned: AtomicU64,
}

impl Budget {
    /// Takes one of [`MAX_PAGES`] places.
    fn enter(&self) -> Result<(), Error> {
        let mut pages = self.pages.load(Ordering::Acquire);
        loop {
            if pages >= MAX_PAGES {
                return Err(Error::Pages { max: MAX_PAGES });
            }
            match self.pages.compare_exchange_weak(
                pages,
                pages + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Ok(()),
                Err(now) => pages = now,
            }
        }
    }

    /// A page's place comes back: capacity returned.
    fn leave(&self) {
        self.undo_enter();
        self.returned.fetch_add(1, Ordering::AcqRel);
    }

    /// A place taken for a page that was refused: nothing came back.
    fn undo_enter(&self) {
        let left = self.pages.fetch_sub(1, Ordering::AcqRel);
        debug_assert!(left > 0, "a page left the budget twice");
    }

    fn reserve(&self, pixels: u64) -> Result<(), Error> {
        let mut used = self.used.load(Ordering::Acquire);
        loop {
            let total = used
                .checked_add(pixels)
                .filter(|total| *total <= MAX_TOTAL_PIXELS)
                .ok_or(Error::Budget {
                    asked: pixels,
                    left: MAX_TOTAL_PIXELS.saturating_sub(used),
                })?;
            match self
                .used
                .compare_exchange_weak(used, total, Ordering::AcqRel, Ordering::Acquire)
            {
                Ok(_) => return Ok(()),
                Err(now) => used = now,
            }
        }
    }

    fn refund(&self, pixels: u64) {
        if pixels == 0 {
            return;
        }
        let mut used = self.used.load(Ordering::Acquire);
        loop {
            debug_assert!(used >= pixels, "the budget gave back more than it charged");
            let left = used.saturating_sub(pixels);
            match self
                .used
                .compare_exchange_weak(used, left, Ordering::AcqRel, Ordering::Acquire)
            {
                Ok(_) => break,
                Err(now) => used = now,
            }
        }
        self.returned.fetch_add(1, Ordering::AcqRel);
    }
}

/// What one page holds of the engine's budget: a place among [`MAX_PAGES`]
/// and the pixels charged for its surface (`Wanted::charged`). Rule: both
/// are taken before the engine makes or grows the surface; the pixels stay
/// at the largest size the surface had until the surface is freed (its
/// drop), unless the backend confirmed a smaller one
/// ([`Charge::confirmed`]); and they go back on every path: a create the
/// queue refused, one the engine skipped or could not make, a close, the
/// engine's end, by a return or a panic ([`Queue`]). The engine's side owns
/// it: first the queued command, then the page's surface
/// ([`super::context::Context`]), which drops it after the surface.
pub(super) struct Charge {
    budget: Arc<Budget>,
    shared: Arc<Shared>,
}

impl Charge {
    /// The backend confirmed that the page's surface has `pixels`: gives
    /// back what neither it nor the size the UI asks for now needs. Only a
    /// surface just made confirms its size. A resize confirms nothing:
    /// Servo records the new size before surfman makes the new surface and
    /// drops its error (`SoftwareRenderingContext::resize`), and both
    /// surfaces exist during the swap.
    pub(super) fn confirmed(&self, pixels: u64) {
        let excess = {
            let mut wanted = lock(&self.shared.wanted);
            let keep = pixels.max(wanted.size.pixels());
            debug_assert!(pixels <= wanted.charged, "a surface grew past its charge");
            let excess = wanted.charged.saturating_sub(keep);
            wanted.charged -= excess;
            excess
        };
        self.budget.refund(excess);
    }

    /// For a resize of the surface, which confirms nothing: the charge
    /// keeps the largest size; growth was charged before the engine saw it.
    pub(super) fn resized(&self, pixels: u64) {
        debug_assert!(
            pixels <= lock(&self.shared.wanted).charged,
            "a surface grew past its charge"
        );
    }
}

impl Drop for Charge {
    /// The surface is freed, or was never made: the page's place and pixels
    /// go back, and the UI hears that the engine has no page for it. Rule:
    /// the charge retires under the lock that admits growth
    /// ([`Page::resize`]), so no resize reserves against a retired charge.
    fn drop(&mut self) {
        let pixels = {
            let mut wanted = lock(&self.shared.wanted);
            wanted.retired = true;
            std::mem::take(&mut wanted.charged)
        };
        self.budget.refund(pixels);
        self.budget.leave();
        self.shared.released.store(true, Ordering::Release);
        self.shared.notifier.notify();
    }
}

/// What the UI wants of a page, until the engine reads it at its next turn.
#[derive(Clone, Copy)]
struct Wanted {
    size: Size,
    /// The pixels the page's [`Charge`] holds: at least its surface's and
    /// this size's.
    charged: u64,
    scale: f32,
    /// One more for each change of size or scale.
    generation: u64,
    shown: bool,
    /// The size changed since the engine read it.
    resized: bool,
    /// The visibility changed since the engine read it.
    toggled: bool,
    /// The page's [`Charge`] dropped: nothing is charged for it any more.
    retired: bool,
}

/// What the engine reads of [`Wanted`] at a turn.
struct Changes {
    /// The new size, scale and generation.
    sized: Option<(Size, f32, u64)>,
    shown: Option<bool>,
}

/// What a page's UI handle shares with the engine's thread.
struct Shared {
    mailbox: Mailbox,
    wanted: Mutex<Wanted>,
    events: Events,
    /// Wakes the UI's task for the page when a frame or an event comes.
    notifier: Arc<Notifier>,
    /// Why the engine could not make the page.
    failure: OnceLock<Error>,
    /// The engine let go of the page: it was never made, it was closed, or
    /// the engine ended. Set when its [`Charge`] drops.
    released: AtomicBool,
    /// Pointer moves and wheel turns that wait for the engine
    /// ([`crate::web::input::pointer::Waiting`]).
    pointer: Mutex<Waiting>,
    /// The keyboard's focus as the UI last set it ([`Page::focus`]).
    keyboard: Mutex<Keyboard>,
    /// The latest shape the page asks the pointer to have.
    cursor: Mutex<servo::Cursor>,
    /// What the page asked of the clipboard, and its grants.
    clipboard: Arc<clipboard::Waiting>,
    /// The input method the page asks for, until it dismisses it.
    ime: Mutex<Option<super::input::ime::Request>>,
    /// The only folder whose `file:` addresses the page loads.
    folder: Option<policy::Folder>,
}

impl Shared {
    /// For the engine: what changed since its last read. The lock is held
    /// only to copy the values out.
    fn changes(&self) -> Changes {
        let mut wanted = lock(&self.wanted);
        let changes = Changes {
            sized: wanted
                .resized
                .then_some((wanted.size, wanted.scale, wanted.generation)),
            shown: wanted.toggled.then_some(wanted.shown),
        };
        wanted.resized = false;
        wanted.toggled = false;
        changes
    }

    /// For the engine as it makes the page: all of it, with nothing left
    /// to read as changed.
    fn snapshot(&self) -> Wanted {
        let mut wanted = lock(&self.wanted);
        wanted.resized = false;
        wanted.toggled = false;
        *wanted
    }
}

/// A page's keyboard focus, as the UI last set it. One slot, not a queue:
/// the engine reads the latest. Each change is a reset with a new `epoch`
/// ([`Page::focus`]); input carries the epoch it was sent in.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Keyboard {
    pub(super) epoch: u64,
    pub(super) focused: bool,
}

enum Command {
    Create(Box<Create>),
    Navigate(PageId, url::Url),
    Back(PageId),
    Forward(PageId),
    Reload(PageId),
    /// A zoom already brought into range ([`checked_zoom`]).
    Zoom(PageId, f32),
    /// Wakes the engine to drop a page whose mailbox is closed.
    Close(PageId),
    /// A key, a button or a pointer leave, or a move or wheel turn sent
    /// ahead of one, in order.
    Input(PageId, Box<Input>),
    /// The modifier keys the window holds, while the page has the
    /// keyboard, and the focus epoch they were sent in.
    Held(PageId, input::Held, u64),
    /// A key GPUI replayed: its down and up in one command.
    Replay(PageId, Box<input::Replay>),
    /// Both the input method request and the page focus must still be current.
    Ime {
        id: PageId,
        serial: u64,
        ime: Box<super::input::ime::Ime>,
        epoch: u64,
    },
    Shutdown,
}

/// One input event for a page, the modifier keys the window holds with it
/// while the page has the keyboard ([`crate::web::input::modifiers`]), the
/// focus epoch it was sent in ([`Keyboard`]), for a key the identity the
/// element pairs its down and up by ([`crate::web::input::keys::Identity`]),
/// and the modifier keys the app owned for the page as it came
/// ([`Page::own`]), which the engine applies only with `held` (review 10 C);
/// for a paste, copy or cut key, the clipboard grant it left the UI with.
pub struct Input {
    pub event: servo::InputEvent,
    pub held: Option<servo::Modifiers>,
    pub epoch: u64,
    pub key: Option<crate::web::input::keys::Identity>,
    pub owned: servo::Modifiers,
    pub pressed: Option<clipboard::Pressed>,
}

struct Create {
    id: PageId,
    url: url::Url,
    shared: Arc<Shared>,
    charge: Charge,
}

/// Wakes the engine's thread: Servo asks to run, from any of its threads,
/// the UI changed a page's wanted state or took a frame, or the app quits.
#[derive(Clone)]
struct Wake(Sender<()>);

impl Wake {
    /// Whether the engine's thread still reads its wakes.
    fn wake(&self) -> Result<(), Error> {
        match self.0.try_send(()) {
            // Full means a wake already waits.
            Ok(()) | Err(TrySendError::Full(())) => Ok(()),
            Err(TrySendError::Disconnected(())) => Err(Error::Gone),
        }
    }
}

impl servo::EventLoopWaker for Wake {
    fn clone_box(&self) -> Box<dyn servo::EventLoopWaker> {
        Box::new(self.clone())
    }

    fn wake(&self) {
        let _ = Wake::wake(self);
    }
}

/// Whether the engine's thread has ended, for the bounded wait at quit.
#[derive(Default)]
struct Stopped {
    done: Mutex<bool>,
    changed: Condvar,
}

impl Stopped {
    fn set(&self) {
        *lock(&self.done) = true;
        self.changed.notify_all();
    }

    fn is_set(&self) -> bool {
        *lock(&self.done)
    }

    /// Waits at most `limit`. Whether the thread has ended.
    fn wait_for(&self, limit: Duration) -> bool {
        let done = lock(&self.done);
        let (done, _) = self
            .changed
            .wait_timeout_while(done, limit, |done| !*done)
            .unwrap_or_else(PoisonError::into_inner);
        *done
    }
}

/// Marks the thread ended when it ends, by a return or a panic: after the
/// thread dropped its queues, so a command sent once it is marked fails.
struct Finished(Arc<Stopped>);

impl Drop for Finished {
    fn drop(&mut self) {
        self.0.set();
    }
}

/// Where commands enter the queue: its only sender, while the engine takes
/// commands. Rule: when the engine's thread ends, admission closes before
/// the thread drains its queue ([`Queue`]), so no command is sent after the
/// drain. A send holds the lock across one `try_send`, which never waits.
struct Admission(Mutex<Option<Sender<Command>>>);

impl Admission {
    fn new(sender: Sender<Command>) -> Self {
        Self(Mutex::new(Some(sender)))
    }

    fn push(&self, command: Command) -> Result<(), Error> {
        let refused = match lock(&self.0).as_ref() {
            Some(sender) => sender.try_send(command).err(),
            None => Some(TrySendError::Disconnected(command)),
        };
        // A refused command, and a create's charge with it, drops here,
        // after the lock.
        match refused {
            None => Ok(()),
            Some(TrySendError::Full(_)) => Err(Error::Busy),
            Some(TrySendError::Disconnected(_)) => Err(Error::Gone),
        }
    }

    fn close(&self) {
        let sender = lock(&self.0).take();
        drop(sender);
    }
}

/// The engine thread's end of the queue. Rule: when the thread ends, by a
/// return or a panic, admission closes first, then each queued command
/// drops: a queued create's charge gives its reservation back, marks its
/// page released and wakes the page's watcher. A dropped receiver alone
/// would keep them (crossbeam-channel 0.5.17 frees a bounded queue's values
/// only with its last sender, which the app's engine handle keeps).
struct Queue {
    admission: Arc<Admission>,
    received: Receiver<Command>,
}

impl Queue {
    fn commands(&self) -> &Receiver<Command> {
        &self.received
    }
}

impl Drop for Queue {
    fn drop(&mut self) {
        self.admission.close();
        for command in self.received.try_iter() {
            drop(command);
        }
    }
}

/// The app's handle to the engine's thread.
#[derive(Clone)]
pub struct Engine {
    admission: Arc<Admission>,
    wake: Wake,
    quit: Arc<AtomicBool>,
    stopped: Arc<Stopped>,
    budget: Arc<Budget>,
    /// One more for each turn of the engine, after it read its queue.
    progress: Arc<AtomicU64>,
}

static ENGINE: OnceLock<Result<Engine, Error>> = OnceLock::new();

/// The app's engine. The first call starts its thread.
pub fn engine() -> Result<Engine, Error> {
    ENGINE.get_or_init(Engine::start).clone()
}

/// The engine, if a page started it.
fn started() -> Option<Engine> {
    ENGINE.get()?.as_ref().ok().cloned()
}

/// Ends the engine as the app quits, if a page started it: it drops every
/// page and then Servo on its own thread, and this waits at most
/// [`QUIT_WAIT`]. For `main`, after the app's event loop returned, so no
/// window waits.
pub fn finish() {
    if let Some(engine) = started() {
        engine.shut_down(QUIT_WAIT);
    }
}

impl Engine {
    fn start() -> Result<Self, Error> {
        // Before Servo's network thread makes its first TLS client, also
        // where `main` did not run first (a test).
        super::install_crypto_provider();
        let (commands, received) = crossbeam_channel::bounded(COMMANDS);
        // One wake waiting is enough: the thread runs once for all of them.
        let (wakes, woken) = crossbeam_channel::bounded(1);
        let wake = Wake(wakes);
        let quit = Arc::new(AtomicBool::new(false));
        let stopped = Arc::new(Stopped::default());
        let finished = Finished(stopped.clone());
        let admission = Arc::new(Admission::new(commands));
        let queue = Queue {
            admission: admission.clone(),
            received,
        };
        let progress = Arc::new(AtomicU64::new(0));
        let (waker, quitting, turns) = (wake.clone(), quit.clone(), progress.clone());
        std::thread::Builder::new()
            .name("herdr-web".into())
            .spawn(move || {
                let _finished = finished;
                // Drops before `_finished` marks the thread ended, also on
                // a panic: admission closes and the queue drains.
                let queue = queue;
                host::run(queue.commands(), woken, waker, &quitting, &turns);
            })
            .map_err(|error| Error::Thread(Arc::new(error)))?;
        Ok(Self {
            admission,
            wake,
            quit,
            stopped,
            budget: Arc::default(),
            progress,
        })
    }

    /// [`Error::Gone`] once the app asked the engine to end or its thread
    /// ended.
    fn alive(&self) -> Result<(), Error> {
        if self.quit.load(Ordering::Acquire) || self.stopped.is_set() {
            Err(Error::Gone)
        } else {
            Ok(())
        }
    }

    /// Queues `command` without waiting.
    fn send(&self, command: Command) -> Result<(), Error> {
        self.alive()?;
        self.admission.push(command)
    }

    /// [`Self::create_page_in`] with no folder: the page loads no `file:`.
    #[cfg(test)]
    pub fn create_page(&self, address: &str, size: Size, scale: f32) -> Result<Page, Error> {
        self.create_page_in(address, None, size, scale)
    }

    /// Makes a page of `size` device pixels at `scale` device pixels per
    /// point, shown, loading `address`, whose `file:` addresses load only
    /// inside `folder`. Its pixels come out of the budget first. The engine
    /// makes it on its thread: [`Page::failure`] tells whether that failed.
    pub fn create_page_in(
        &self,
        address: &str,
        folder: Option<policy::Folder>,
        size: Size,
        scale: f32,
    ) -> Result<Page, Error> {
        let url = policy::address(address, folder.as_ref())?;
        let scale = checked(scale)?;
        self.alive()?;
        self.budget.enter()?;
        if let Err(error) = self.budget.reserve(size.pixels()) {
            self.budget.undo_enter();
            return Err(error);
        }
        let id = PageId::next();
        let wake = self.wake.clone();
        let shared = Arc::new(Shared {
            mailbox: Mailbox::new(id, move || {
                let _ = wake.wake();
            }),
            wanted: Mutex::new(Wanted {
                size,
                charged: size.pixels(),
                scale,
                generation: 0,
                shown: true,
                resized: false,
                toggled: false,
                retired: false,
            }),
            events: Events::default(),
            notifier: Arc::default(),
            failure: OnceLock::new(),
            released: AtomicBool::new(false),
            pointer: Mutex::default(),
            keyboard: Mutex::default(),
            cursor: Mutex::default(),
            clipboard: Arc::default(),
            ime: Mutex::default(),
            folder,
        });
        let create = Create {
            id,
            url,
            shared: shared.clone(),
            charge: Charge {
                budget: self.budget.clone(),
                shared: shared.clone(),
            },
        };
        // A refused command is dropped here, and its charge with it.
        self.send(Command::Create(Box::new(create)))?;
        Ok(Page {
            id,
            shared,
            engine: self.clone(),
            closed: false,
            owned: std::cell::Cell::default(),
        })
    }

    /// How often a page or pixels came back to the budget: a page the
    /// budget refused asks again once this changed.
    pub fn returned(&self) -> u64 {
        self.budget.returned.load(Ordering::Acquire)
    }

    /// How many turns the engine ran: a page the full queue refused asks
    /// again once this changed.
    pub fn progress(&self) -> u64 {
        self.progress.load(Ordering::Acquire)
    }

    /// Ends the engine: every page and then Servo are dropped on its thread.
    /// Waits at most `limit` for that; whether the thread ended in time.
    pub fn shut_down(&self, limit: Duration) -> bool {
        self.quit.store(true, Ordering::Release);
        // A full queue cannot take the command; the flag and the wake end
        // the thread then.
        let _ = self.admission.push(Command::Shutdown);
        let _ = self.wake.wake();
        let ended = self.stopped.wait_for(limit);
        if !ended {
            tracing::warn!(
                ?limit,
                "The web engine did not stop in time; the app goes on without it"
            );
        }
        ended
    }
}

/// The UI's handle to one page. Dropping it closes the page.
pub struct Page {
    id: PageId,
    shared: Arc<Shared>,
    engine: Engine,
    closed: bool,
    /// The modifier keys the app owns for the page as the element last
    /// said ([`Page::own`]); each queued command carries them.
    owned: std::cell::Cell<servo::Modifiers>,
}

impl Page {
    #[cfg_attr(not(test), allow(dead_code, reason = "the tests name pages by id"))]
    pub fn id(&self) -> PageId {
        self.id
    }

    /// From now on, frames of an older size are dropped. Never refused by a
    /// full queue: the size goes into the page's slot and a wake. A size and
    /// scale the page already has change nothing, so its frame stays. A size
    /// larger than the page's charge first takes the rest from the budget
    /// ([`Error::Budget`] leaves the page as it was); a smaller one gives
    /// nothing back until the surface is freed ([`Charge`]). A page whose
    /// charge retired (the engine let go of it) reserves nothing.
    pub fn resize(&self, size: Size, scale: f32) -> Result<(), Error> {
        let scale = checked(scale)?;
        self.engine.alive()?;
        let generation = {
            let mut wanted = lock(&self.shared.wanted);
            // Rule: growth is admitted under the lock the charge retires
            // under, so it never reserves against a retired charge.
            if wanted.retired {
                return Err(self.failure().unwrap_or(Error::Gone));
            }
            if wanted.size == size && wanted.scale == scale {
                return Ok(());
            }
            let new = size.pixels();
            if new > wanted.charged {
                self.engine.budget.reserve(new - wanted.charged)?;
                wanted.charged = new;
            }
            wanted.size = size;
            wanted.scale = scale;
            wanted.generation += 1;
            wanted.resized = true;
            wanted.generation
        };
        self.shared.mailbox.expect(generation);
        self.engine.wake.wake()
    }

    pub fn navigate(&self, address: &str) -> Result<(), Error> {
        let url = policy::address(address, self.shared.folder.as_ref())?;
        self.engine.send(Command::Navigate(self.id, url))
    }

    /// Back one step in the page's history; nothing when it has none.
    pub fn back(&self) -> Result<(), Error> {
        self.engine.send(Command::Back(self.id))
    }

    /// Forward one step in the page's history; nothing when it has none.
    pub fn forward(&self) -> Result<(), Error> {
        self.engine.send(Command::Forward(self.id))
    }

    pub fn reload(&self) -> Result<(), Error> {
        self.engine.send(Command::Reload(self.id))
    }

    /// Sets the page's zoom; the zoom it got, brought into range.
    pub fn zoom(&self, zoom: f32) -> Result<f32, Error> {
        let zoom = checked_zoom(zoom)?;
        self.engine.send(Command::Zoom(self.id, zoom))?;
        Ok(zoom)
    }

    /// The page's state as Servo last reported it.
    pub fn events(&self) -> PageEvents {
        self.shared.events.read()
    }

    /// How many changes Servo has reported of the page.
    pub fn events_version(&self) -> u64 {
        self.shared.events.version()
    }

    /// Whether a frame waits for the UI to take it.
    pub fn has_frame(&self) -> bool {
        !self.shared.mailbox.is_free()
    }

    /// Whether the engine let go of the page: it could not make it, or it
    /// ended. A page the engine let go of takes no command any more.
    pub fn released(&self) -> bool {
        self.shared.released.load(Ordering::Acquire)
    }

    /// What wakes the UI when a frame or an event of the page comes.
    pub fn notifier(&self) -> Arc<Notifier> {
        self.shared.notifier.clone()
    }

    /// The page draws again; it gets the frame it drew last. Never refused
    /// by a full queue, like [`Page::resize`].
    pub fn show(&self) -> Result<(), Error> {
        self.set_shown(true)
    }

    /// Servo is told the page is hidden; it gets no frame start and paints
    /// nothing until shown. Never refused by a full queue.
    pub fn hide(&self) -> Result<(), Error> {
        self.set_shown(false)
    }

    fn set_shown(&self, shown: bool) -> Result<(), Error> {
        self.engine.alive()?;
        {
            let mut wanted = lock(&self.shared.wanted);
            if wanted.shown != shown {
                wanted.shown = shown;
                wanted.toggled = true;
            }
        }
        self.engine.wake.wake()
    }

    /// The latest frame, if one came since the last take. Never waits.
    pub fn take_frame(&self) -> Option<Frame> {
        self.shared.mailbox.take()
    }

    /// Why the engine could not make the page, if it could not.
    pub fn failure(&self) -> Option<Error> {
        self.shared.failure.get().cloned()
    }

    /// Closes the page. A full queue does not keep it open: the engine drops
    /// it at its next turn ([`Error::Busy`] only says the queue could not
    /// take the command that hurries it). Its place and pixels go back once
    /// Servo freed its surface ([`Charge`]).
    #[cfg_attr(
        not(test),
        allow(
            dead_code,
            reason = "the element closes a page by dropping it with its owner; the tests close by name"
        )
    )]
    pub fn close(mut self) -> Result<(), Error> {
        self.closed = true;
        self.end()
    }

    fn end(&self) -> Result<(), Error> {
        self.shared.mailbox.close();
        self.shared.notifier.close();
        let sent = self.engine.send(Command::Close(self.id));
        let _ = self.engine.wake.wake();
        sent
    }
}

impl Drop for Page {
    fn drop(&mut self) {
        if !self.closed {
            let _ = self.end();
        }
    }
}

#[cfg(test)]
mod inert;
#[cfg(test)]
pub(crate) use inert::Routed;

#[cfg(test)]
impl Page {
    /// A frame as the engine's thread would put it, and the wake.
    pub(crate) fn deliver(&self, frame: Frame) {
        self.shared.mailbox.put(frame);
        self.shared.notifier.notify();
    }

    /// Whether a move and a wheel turn wait in the pointer's slot; the wheel
    /// turn's sum.
    pub(crate) fn waiting(&self) -> (bool, Option<f64>) {
        lock(&self.shared.pointer).peek()
    }

    /// A title as the engine's delegate would report it, and the wake.
    pub(crate) fn report_title(&self, title: &str) {
        if self.shared.events.title(Some(title)) {
            self.shared.notifier.notify();
        }
    }

    /// A refusal as the engine's delegate would report it, and the wake.
    pub(crate) fn report_refused(&self, kind: super::events::Refusal, scheme: &str) {
        if self.shared.events.refused(kind, scheme) {
            self.shared.notifier.notify();
        }
    }

    /// The size the UI asked for last: device pixels, scale and generation.
    pub(crate) fn wanted(&self) -> (u32, u32, f32, u64) {
        let wanted = lock(&self.shared.wanted);
        (
            wanted.size.width,
            wanted.size.height,
            wanted.scale,
            wanted.generation,
        )
    }

    pub(crate) fn shown(&self) -> bool {
        lock(&self.shared.wanted).shown
    }

    /// The focus slot: its epoch and whether the page has the keyboard.
    pub(crate) fn keyboard(&self) -> (u64, bool) {
        let keyboard = *lock(&self.shared.keyboard);
        (keyboard.epoch, keyboard.focused)
    }
}

#[cfg(test)]
mod tests;
