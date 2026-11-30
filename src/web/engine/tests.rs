//! The engine's handle against a queue that no thread reads, and the real
//! engine, headless. The real one starts Servo, so it is ignored by default.
//! Run it with no display server in reach, so that surfman takes Mesa's
//! surfaceless platform: without `DISPLAY`, and with a Wayland name and a
//! runtime folder that hold no server (Wayland falls back to `wayland-0` in
//! `XDG_RUNTIME_DIR` when `WAYLAND_DISPLAY` is unset), with no proxy, and
//! with an app home of its own, where the engine makes its web profile
//! (without `HERDR_APP_HOME` a test's engine has none):
//!
//! ```sh
//! env -u DISPLAY -u http_proxy -u HTTP_PROXY -u all_proxy -u ALL_PROXY \
//!     WAYLAND_DISPLAY=none XDG_RUNTIME_DIR="$(mktemp -d)" HERDR_APP_HOME="$(mktemp -d)" \
//!     cargo test --features servo --bin herdr-app web::engine -- --ignored
//! ```
use super::*;
use crate::web::mailbox::Put;
use crossbeam_channel::Receiver;
use std::time::Instant;

/// A page of one colour, BGRA 255, 128, 0 (Servo's own background is white).
const PAGE: &str = "data:text/html,<body style='margin:0;background:rgb(0,128,255)'>";
const BLUE: [u8; 4] = [255, 128, 0, 255];

/// An engine handle whose queue of `bound` places no thread reads, with the
/// receiving ends, which a thread of the engine would hold.
pub(super) fn unread(bound: usize) -> (Engine, Receiver<Command>, Receiver<()>) {
    let (commands, received) = crossbeam_channel::bounded(bound);
    let (wakes, woken) = crossbeam_channel::bounded(1);
    let engine = Engine {
        admission: Arc::new(Admission::new(commands)),
        wake: Wake(wakes),
        quit: Arc::default(),
        stopped: Arc::default(),
        budget: Arc::default(),
        progress: Arc::default(),
    };
    (engine, received, woken)
}

fn size(width: u32, height: u32) -> Size {
    Size::new(width, height).unwrap()
}

/// What the engine paints for `page` at `generation`.
fn frame(page: &Page, generation: u64) -> Frame {
    Frame {
        page: page.id(),
        width: 1,
        height: 1,
        scale: 1.0,
        generation,
        bgra: vec![0; 4],
    }
}

#[test]
fn a_full_queue_refuses_a_command_and_keeps_nothing_of_it() {
    let (engine, _received, _woken) = unread(1);
    let page = engine.create_page(PAGE, size(8, 8), 1.0).unwrap();
    assert!(matches!(page.navigate(PAGE), Err(Error::Busy)));
    assert!(matches!(
        engine.create_page(PAGE, size(16, 16), 1.0),
        Err(Error::Busy)
    ));
    // The refused page gave its pixels back.
    assert_eq!(engine.budget.used.load(Ordering::Relaxed), 64);
}

#[test]
fn a_full_queue_does_not_refuse_a_resize_and_frames_still_arrive() {
    let (engine, _received, _woken) = unread(1);
    let page = engine.create_page(PAGE, size(8, 8), 1.0).unwrap();
    page.resize(size(16, 8), 2.0).unwrap();
    page.hide().unwrap();
    // The engine reads the slot at its next turn.
    let changes = page.shared.changes();
    assert_eq!(changes.sized, Some((size(16, 8), 2.0, 1)));
    assert_eq!(changes.shown, Some(false));
    assert_eq!(page.shared.mailbox.put(frame(&page, 1)), Put::Stored);
    assert_eq!(page.take_frame().map(|frame| frame.generation), Some(1));
}

#[test]
fn a_resize_to_the_size_the_page_has_keeps_its_frame() {
    let (engine, _received, _woken) = unread(4);
    let page = engine.create_page(PAGE, size(8, 8), 1.0).unwrap();
    assert_eq!(page.shared.mailbox.put(frame(&page, 0)), Put::Stored);
    page.resize(size(8, 8), 1.0).unwrap();
    assert!(page.shared.changes().sized.is_none());
    assert_eq!(page.take_frame().map(|frame| frame.generation), Some(0));
}

#[test]
fn a_resize_the_budget_refuses_leaves_the_page_as_it_was() {
    let (engine, _received, _woken) = unread(4);
    let page = engine.create_page(PAGE, size(7680, 4320), 1.0).unwrap();
    // Leaves 7,616 pixels of the budget once `other` has its 64.
    let _filler = engine.create_page(PAGE, size(7680, 4319), 1.0).unwrap();
    let other = engine.create_page(PAGE, size(8, 8), 1.0).unwrap();
    assert_eq!(page.shared.mailbox.put(frame(&page, 0)), Put::Stored);
    assert!(matches!(
        other.resize(size(100, 100), 1.0),
        Err(Error::Budget {
            asked: 9_936,
            left: 7_616
        })
    ));
    assert!(other.shared.changes().sized.is_none());
    // Delivery at the page's generation goes on.
    assert_eq!(other.shared.mailbox.put(frame(&other, 0)), Put::Stored);
    assert!(other.take_frame().is_some());
    assert!(page.take_frame().is_some());
}

/// The queued create of the next command, as the engine's thread gets it.
fn created(received: &Receiver<Command>) -> Box<Create> {
    match received.try_recv() {
        Ok(Command::Create(create)) => create,
        _ => panic!("no create was queued"),
    }
}

fn used(engine: &Engine) -> (usize, u64) {
    (
        engine.budget.pages.load(Ordering::Acquire),
        engine.budget.used.load(Ordering::Acquire),
    )
}

#[test]
fn a_create_the_engine_could_not_make_gives_its_charge_back() {
    let (engine, received, _woken) = unread(4);
    let page = engine.create_page(PAGE, size(10, 10), 1.0).unwrap();
    assert_eq!(used(&engine), (1, 100));
    // What `host::create` does when no surface can be made: the command,
    // and its charge with it, drops.
    drop(created(&received));
    assert_eq!(used(&engine), (0, 0));
    assert!(page.released(), "the UI hears that the engine has no page");
    assert!(engine.returned() > 0);
}

#[test]
fn a_shrink_refunds_nothing_failed_or_not_until_the_surface_is_freed() {
    let (engine, received, _woken) = unread(4);
    let page = engine.create_page(PAGE, size(100, 100), 1.0).unwrap();
    let create = created(&received);
    page.resize(size(10, 10), 1.0).unwrap();
    assert_eq!(used(&engine), (1, 10_000), "the surface is still large");
    // The engine resized the surface (`Context::resize`): whether surfman
    // made the smaller one or failed and kept the old one, nothing comes
    // back.
    create.charge.resized(100);
    assert_eq!(used(&engine), (1, 10_000));
    // Growth up to the largest size costs nothing more; beyond, it is
    // charged before the engine grows the surface.
    page.resize(size(50, 50), 1.0).unwrap();
    assert_eq!(used(&engine), (1, 10_000));
    page.resize(size(200, 100), 1.0).unwrap();
    assert_eq!(used(&engine), (1, 20_000));
    // The surface is freed: all of it comes back.
    drop(create);
    assert_eq!(used(&engine), (0, 0));
}

#[test]
fn a_surface_just_made_confirms_its_size() {
    let (engine, received, _woken) = unread(4);
    let page = engine.create_page(PAGE, size(100, 100), 1.0).unwrap();
    // Smaller before the engine made it: the new surface has that size.
    page.resize(size(10, 10), 1.0).unwrap();
    let create = created(&received);
    create.charge.confirmed(100);
    assert_eq!(used(&engine), (1, 100));
}

#[test]
fn a_resize_after_a_failed_create_reserves_nothing() {
    let (engine, received, _woken) = unread(4);
    let page = engine.create_page(PAGE, size(10, 10), 1.0).unwrap();
    // The engine could not make the surface: the charge retires.
    drop(created(&received));
    assert_eq!(used(&engine), (0, 0));
    assert!(page.resize(size(100, 100), 1.0).is_err());
    assert_eq!(
        used(&engine),
        (0, 0),
        "no reservation against a retired charge"
    );
}

/// An engine whose thread ended, by a return (`panics` false) or a panic,
/// with commands still in its queue.
fn ended_with_queued_create(panics: bool) {
    let (engine, received, woken) = unread(4);
    let page = engine.create_page(PAGE, size(10, 10), 1.0).unwrap();
    let notifier = page.notifier();
    assert!(!notifier.is_pending());
    let queue = Queue {
        admission: engine.admission.clone(),
        received,
    };
    let thread = std::thread::spawn(move || {
        let _held = (queue, woken);
        assert!(!panics, "the engine's thread panics (a test)");
    });
    assert_eq!(thread.join().is_err(), panics);
    // The queued create gave its reservation back and released its page.
    assert_eq!(used(&engine), (0, 0));
    assert!(page.released());
    assert!(notifier.is_pending(), "the page's watcher was woken");
    // Admission closed first: a later create is refused and keeps nothing.
    assert!(matches!(
        engine.create_page(PAGE, size(10, 10), 1.0),
        Err(Error::Gone)
    ));
    assert_eq!(used(&engine), (0, 0));
}

#[test]
fn an_engine_that_returns_with_a_create_in_its_queue_gives_it_back() {
    ended_with_queued_create(false);
}

#[test]
fn an_engine_that_panics_with_a_create_in_its_queue_gives_it_back() {
    ended_with_queued_create(true);
}

#[test]
fn a_close_during_a_resize_gives_the_charge_back_once() {
    let (engine, received, _woken) = unread(4);
    let page = engine.create_page(PAGE, size(10, 10), 1.0).unwrap();
    let create = created(&received);
    page.resize(size(100, 100), 1.0).unwrap();
    drop(page);
    assert_eq!(
        used(&engine),
        (1, 10_000),
        "closed, but the surface is not freed yet"
    );
    // The engine drops the page and frees its surface.
    drop(create);
    assert_eq!(used(&engine), (0, 0));
    // Another page gets the whole budget again.
    assert!(engine.create_page(PAGE, size(7680, 4320), 1.0).is_ok());
}

#[test]
fn the_engine_holds_at_most_its_pages() {
    let (engine, received, _woken) = unread(MAX_PAGES + 8);
    let pages: Vec<Page> = (0..MAX_PAGES)
        .map(|_| engine.create_page(PAGE, size(1, 1), 1.0).unwrap())
        .collect();
    assert!(matches!(
        engine.create_page(PAGE, size(1, 1), 1.0),
        Err(Error::Pages { max: MAX_PAGES })
    ));
    assert_eq!(
        used(&engine),
        (MAX_PAGES, MAX_PAGES as u64),
        "the refusal took nothing"
    );
    // A closed page counts until the engine frees it.
    drop(pages);
    assert!(engine.create_page(PAGE, size(1, 1), 1.0).is_err());
    for _ in 0..MAX_PAGES {
        drop(created(&received));
    }
    assert!(engine.create_page(PAGE, size(1, 1), 1.0).is_ok());
}

#[test]
fn an_address_over_its_bound_is_refused_at_the_engine_too() {
    let (engine, _received, _woken) = unread(4);
    let long = format!("data:,{}", "x".repeat(crate::web::policy::MAX_DATA_ADDRESS));
    assert!(matches!(
        engine.create_page(&long, size(1, 1), 1.0),
        Err(Error::LongAddress { .. })
    ));
    let page = engine.create_page(PAGE, size(1, 1), 1.0).unwrap();
    assert!(matches!(
        page.navigate(&long),
        Err(Error::LongAddress { .. })
    ));
    assert_eq!(used(&engine), (1, 1));
}

#[test]
fn a_gone_engine_fails_resize_show_and_navigate() {
    let (engine, received, woken) = unread(4);
    let page = engine.create_page(PAGE, size(8, 8), 1.0).unwrap();
    drop((received, woken));
    assert!(matches!(page.resize(size(9, 9), 1.0), Err(Error::Gone)));
    assert!(matches!(page.hide(), Err(Error::Gone)));
    assert!(matches!(page.navigate(PAGE), Err(Error::Gone)));
}

#[test]
fn a_panicked_engine_thread_answers_gone() {
    let (engine, received, woken) = unread(4);
    let thread = std::thread::spawn(move || {
        let _held = (received, woken);
        panic!("the engine's thread panics (a test)");
    });
    assert!(thread.join().is_err());
    assert!(matches!(
        engine.create_page(PAGE, size(8, 8), 1.0),
        Err(Error::Gone)
    ));
}

#[test]
fn shut_down_waits_its_bound_and_no_longer() {
    let (engine, _received, _woken) = unread(4);
    let started = Instant::now();
    assert!(!engine.shut_down(Duration::from_millis(20)));
    let waited = started.elapsed();
    // A little below 20 ms for the clock's granularity; far below 2 s.
    assert!(waited >= Duration::from_millis(19), "{waited:?}");
    assert!(waited < Duration::from_secs(2), "{waited:?}");
    // Once asked to end, the engine takes nothing more.
    assert!(matches!(
        engine.create_page(PAGE, size(8, 8), 1.0),
        Err(Error::Gone)
    ));
}

#[test]
fn sizes_scales_and_addresses_are_checked() {
    // Each page made and dropped below queues two commands.
    assert!(matches!(Size::new(0, 1), Err(Error::Size { .. })));
    assert!(matches!(Size::new(1, 0), Err(Error::Size { .. })));
    assert!(matches!(
        Size::new(1, MAX_SIDE + 1),
        Err(Error::Size { .. })
    ));
    // A 4K screen at scale 2 fits; a page of 16384 x 16384 (1 GiB of
    // BGRA) does not.
    assert!(Size::new(7680, 4320).is_ok());
    assert!(matches!(Size::new(7681, 4320), Err(Error::TooLarge { .. })));
    assert!(matches!(
        Size::new(MAX_SIDE, MAX_SIDE),
        Err(Error::TooLarge { .. })
    ));
    assert!(Size::new(MAX_SIDE, 1).is_ok());
    let (engine, _received, _woken) = unread(16);
    for scale in [0.0, -1.0, f32::NAN, f32::INFINITY] {
        assert!(matches!(
            engine.create_page(PAGE, size(8, 8), scale),
            Err(Error::Scale(_))
        ));
        let page = engine.create_page(PAGE, size(8, 8), 1.0).unwrap();
        assert!(matches!(
            page.resize(size(8, 8), scale),
            Err(Error::Scale(_))
        ));
    }
    assert!(matches!(
        engine.create_page("not an address", size(8, 8), 1.0),
        Err(Error::Address)
    ));
    for refused in ["file:///etc/passwd", "ftp://example.com/", "about:blank?x"] {
        assert!(matches!(
            engine.create_page(refused, size(8, 8), 1.0),
            Err(Error::Refused { .. } | Error::OutsideFolder)
        ));
    }
}

#[test]
fn the_total_budget_bounds_all_pages() {
    let (engine, received, _woken) = unread(8);
    let largest = size(7680, 4320);
    let first = engine.create_page(PAGE, largest, 1.0).unwrap();
    let first_made = created(&received);
    let second = engine.create_page(PAGE, largest, 1.0).unwrap();
    let second_made = created(&received);
    assert!(matches!(
        engine.create_page(PAGE, size(1, 1), 1.0),
        Err(Error::Budget { asked: 1, left: 0 })
    ));
    // A page that shrinks keeps its largest size until it is freed.
    second.resize(size(3840, 2160), 1.0).unwrap();
    second_made.charge.resized(3840 * 2160);
    assert!(engine.create_page(PAGE, size(1, 1), 1.0).is_err());
    // One that closes gives all, once its surface is freed.
    drop(first);
    assert!(engine.create_page(PAGE, size(1, 1), 1.0).is_err());
    drop(first_made);
    let _third = engine.create_page(PAGE, largest, 1.0).unwrap();
    assert_eq!(
        engine.budget.used.load(Ordering::Relaxed),
        2 * MAX_PAGE_PIXELS,
        "the shrunk page still holds its largest size"
    );
    drop((second, second_made));
}

/// Shuts the engine down when the test ends, also by a failed assertion, so
/// that Servo ends on its own thread before the process does.
struct Ends(Engine);

impl Drop for Ends {
    fn drop(&mut self) {
        self.0.shut_down(QUIT_WAIT);
    }
}

/// A debug build of Servo takes its time to load the first page.
const FRAME_WAIT: Duration = Duration::from_secs(120);

/// The page's events once `done` holds, taking frames meanwhile.
fn events_until(page: &Page, done: impl Fn(&PageEvents) -> bool) -> PageEvents {
    let deadline = Instant::now() + FRAME_WAIT;
    loop {
        assert!(page.failure().is_none(), "{:?}", page.failure());
        let events = page.events();
        if done(&events) {
            return events;
        }
        drop(page.take_frame());
        assert!(
            Instant::now() < deadline,
            "not in {FRAME_WAIT:?}: {events:?}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// A tall page with a text field at its top left that writes into its
/// title what it got: the field's text, whether it has the focus, the keys
/// it saw go down, and how far it is scrolled.
const INPUT_PAGE: &str = "data:text/html,<title>-</title>\
<body style='margin:0;height:3000px'>\
<input id=f style='position:absolute;left:0;top:0;width:150px;height:30px'>\
<script>const f=document.getElementById('f');const k=[];\
function r(){document.title=[f.value,document.activeElement===f?1:0,Math.round(scrollY),k.join(',')].join('|')}\
addEventListener('keydown',e=>{k.push(e.key);r()});f.addEventListener('input',r);\
f.addEventListener('focus',r);f.addEventListener('blur',r);addEventListener('scroll',r);r()</script>";

/// What [`INPUT_PAGE`] wrote into its title.
struct Report {
    value: String,
    focused: bool,
    scrolled: i64,
    keys: String,
}

impl Report {
    fn parse(title: &str) -> Option<Self> {
        let mut parts = title.split('|');
        let value = parts.next()?.to_owned();
        let focused = parts.next()? == "1";
        let scrolled = parts.next()?.parse().ok()?;
        let keys = parts.next()?.to_owned();
        Some(Self {
            value,
            focused,
            scrolled,
            keys,
        })
    }
}

/// A press and a release of the primary button at `(x, y)`, the pointer
/// moved there first, as the element sends them.
fn click(page: &Page, x: f32, y: f32) {
    let point = servo::DevicePoint::new(x, y);
    page.move_to(point, None).unwrap();
    for action in [servo::MouseButtonAction::Down, servo::MouseButtonAction::Up] {
        let event = servo::MouseButtonEvent::new(
            action,
            servo::MouseButton::Primary,
            servo::WebViewPoint::Device(point),
        );
        page.input(
            servo::InputEvent::MouseButton(event),
            Some(servo::Modifiers::empty()),
        )
        .unwrap();
    }
}

/// A key's down and up, as the element maps them, with `held` held.
fn press(page: &Page, stroke: &gpui::Keystroke, held: gpui::Modifiers) {
    use crate::web::input::keys;
    let modifiers = keys::held(held);
    page.hold(modifiers).unwrap();
    for event in [keys::down(stroke, false, held), keys::up(stroke, held)] {
        page.key(event, keys::identity(stroke), modifiers).unwrap();
    }
    page.hold(servo::Modifiers::empty()).unwrap();
}

/// The next frame of `page` whose middle pixel is `colour`.
fn frame_with(page: &Page, colour: [u8; 4]) -> Frame {
    let deadline = Instant::now() + FRAME_WAIT;
    loop {
        assert!(page.failure().is_none(), "{:?}", page.failure());
        if let Some(frame) = page.take_frame() {
            let middle = ((frame.height / 2 * frame.width + frame.width / 2) * 4) as usize;
            if frame.bgra.get(middle..middle + 4) == Some(&colour[..]) {
                return frame;
            }
        }
        assert!(
            Instant::now() < deadline,
            "no frame of that colour in {FRAME_WAIT:?}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
#[ignore = "starts the real Servo engine; run it headless as this file's comment says"]
fn the_engine_draws_a_data_page_and_shuts_down_in_time() {
    let started = Instant::now();
    let engine = engine().unwrap();
    let _ends = Ends(engine.clone());
    let page = engine.create_page(PAGE, size(64, 48), 1.0).unwrap();
    let frame = frame_with(&page, BLUE);
    eprintln!("first frame after {:?}", started.elapsed());
    let profile = rules::profile_made();
    assert_eq!(frame.page, page.id());
    assert_eq!((frame.width, frame.height, frame.generation), (64, 48, 0));
    assert_eq!(frame.scale, 1.0);
    assert_eq!(frame.bgra.len(), 64 * 48 * 4);

    // A new size: its frames come with the next generation.
    page.resize(size(80, 40), 2.0).unwrap();
    let frame = frame_with(&page, BLUE);
    assert_eq!((frame.width, frame.height, frame.generation), (80, 40, 1));
    assert_eq!(frame.scale, 2.0);

    // Hidden, then shown again: the page draws its frame once more.
    page.hide().unwrap();
    page.show().unwrap();
    let frame = frame_with(&page, BLUE);
    assert_eq!(frame.generation, 1);

    // A smaller size through Servo's own resize: its frames come, and the
    // charge keeps the largest size until the surface is freed.
    page.resize(size(32, 24), 2.0).unwrap();
    let frame = frame_with(&page, BLUE);
    assert_eq!((frame.width, frame.height, frame.generation), (32, 24, 2));
    assert_eq!(used(&engine), (1, 80 * 40));

    // A scheme the policy refuses is refused before it is queued.
    assert!(matches!(
        page.navigate("ftp://example.com/"),
        Err(Error::Refused { .. })
    ));
    page.close().unwrap();

    // The page policy: a page's own navigation, a file it asks for, and its
    // new windows.
    rules::page_policy(&engine);

    // What Servo reports, through the page's event slot: the title and the
    // end of the load, then history after a second page and a step back.
    let first = "data:text/html,<title>First</title><body style='margin:0'>";
    let first_url = url::Url::parse(first).unwrap();
    let page = engine.create_page(first, size(64, 48), 1.0).unwrap();
    let events = events_until(&page, |events| {
        events.title.as_deref() == Some("First") && !events.loading
    });
    assert_eq!(events.url.as_deref(), Some(first_url.as_str()));
    assert!(!events.can_go_back);
    page.navigate("data:text/html,<title>Second</title>")
        .unwrap();
    events_until(&page, |events| {
        events.title.as_deref() == Some("Second") && !events.loading && events.can_go_back
    });
    page.back().unwrap();
    let events = events_until(&page, |events| {
        events.url.as_deref() == Some(first_url.as_str()) && !events.loading
    });
    assert_eq!(events.title.as_deref(), Some("First"));
    assert!(events.can_go_forward);
    page.close().unwrap();

    // Input, through the same paths the element uses: a click on a text
    // field, `aB1`, Backspace, then a wheel turn and PageDown after typing
    // (rule c). The page writes what it got into its title.
    // Taller than two of Servo's 76 px lines, which PageDown keeps in view.
    let page = engine.create_page(INPUT_PAGE, size(200, 400), 1.0).unwrap();
    let report = |page: &Page, done: &dyn Fn(&Report) -> bool| -> Report {
        let events = events_until(page, |events| {
            events
                .title
                .as_deref()
                .and_then(Report::parse)
                .is_some_and(|r| done(&r))
        });
        events.title.as_deref().and_then(Report::parse).unwrap()
    };
    report(&page, &|r| !r.focused);
    page.focus(true).unwrap();
    click(&page, 20.0, 15.0);
    report(&page, &|r| r.focused);
    let typed = [
        ("a", "a", gpui::Modifiers::default()),
        ("b", "B", gpui::Modifiers::shift()),
        ("1", "1", gpui::Modifiers::default()),
    ];
    for (key, typed, held) in typed {
        let stroke = gpui::Keystroke {
            modifiers: held,
            key: key.into(),
            key_char: Some(typed.into()),
        };
        press(&page, &stroke, held);
    }
    report(&page, &|r| r.value == "aB1");
    let backspace = gpui::Keystroke {
        modifiers: gpui::Modifiers::default(),
        key: "backspace".into(),
        key_char: None,
    };
    press(&page, &backspace, gpui::Modifiers::default());
    let typed = report(&page, &|r| r.value == "aB");
    // Shift went down as its own key, as in a browser: the window's held
    // keys reach Servo as modifier keys (rule a).
    assert_eq!(typed.keys, "a,Shift,B,1,Backspace");
    let turn =
        crate::web::input::pointer::wheel(gpui::ScrollDelta::Lines(gpui::point(0.0, -3.0)), 1.0);
    page.turn(
        turn,
        servo::DevicePoint::new(100.0, 100.0),
        Some(servo::Modifiers::empty()),
    )
    .unwrap();
    let wheeled = report(&page, &|r| r.scrolled > 0);
    eprintln!("wheel after typing scrolled to {}", wheeled.scrolled);
    // Off the field, PageDown scrolls the document.
    click(&page, 100.0, 100.0);
    let pagedown = gpui::Keystroke {
        modifiers: gpui::Modifiers::default(),
        key: "pagedown".into(),
        key_char: None,
    };
    press(&page, &pagedown, gpui::Modifiers::default());
    let paged = report(&page, &|r| r.scrolled >= wheeled.scrolled + 400 - 2 * 76);
    eprintln!("PageDown after typing scrolled to {}", paged.scrolled);
    page.focus(false).unwrap();
    page.close().unwrap();

    // The clipboard and a composition.
    text::clipboard_and_composition(&engine);

    // Servo frees the closed pages' surfaces: their places and pixels come
    // back to the budget.
    let freeing = Instant::now();
    while used(&engine) != (0, 0) {
        assert!(
            freeing.elapsed() < Duration::from_secs(5),
            "held: {:?}",
            used(&engine)
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    eprintln!("closed pages freed in {:?}", freeing.elapsed());

    let stopping = Instant::now();
    assert!(engine.shut_down(QUIT_WAIT));
    eprintln!("shut down in {:?}", stopping.elapsed());
    rules::profile_released(profile);
    assert!(matches!(
        engine.create_page(PAGE, size(8, 8), 1.0),
        Err(Error::Gone)
    ));
}

mod rules;
mod text;
