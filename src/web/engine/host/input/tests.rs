//! The router against pages of an engine whose queue no thread reads: the
//! queue is drained by hand, as the engine's thread would drain it, and
//! what reaches Servo is checked by Servo's own rules for its held keys and
//! pressed buttons. No Servo.
use super::*;
use crate::web::{
    engine::{Command, Engine, Error, Page, Size, tests::unread},
    input::{
        buttons::{Surface, servo_pressed},
        keys,
        modifiers::servo_set,
    },
};
use servo::{KeyState, MouseButton};

fn page(engine: &Engine) -> Page {
    engine
        .create_page("about:blank", Size::new(400, 300).unwrap(), 1.0)
        .unwrap()
}

fn surface() -> Surface {
    Surface {
        width: 400,
        height: 300,
        scale: 1.0,
        zoom: 1.0,
    }
}

/// What the engine's thread does with the queue and the slots at a turn:
/// each queued input in order, then each page's focus and pointer slot.
fn turn(
    router: &mut Router,
    received: &crossbeam_channel::Receiver<Command>,
    pages: &[&Page],
    servo: &mut Vec<Out>,
) {
    let shared = |id: PageId| {
        pages
            .iter()
            .find(|page| page.id() == id)
            .map(|page| page.shared.clone())
    };
    for command in received.try_iter() {
        match command {
            Command::Input(id, input) => {
                if let Some(shared) = shared(id) {
                    router.input(id, *input, &shared, &mut |out| servo.push(out));
                }
            }
            Command::Held(id, held, epoch) => {
                if let Some(shared) = shared(id) {
                    router.hold(id, held, epoch, &shared, &mut |out| servo.push(out));
                }
            }
            Command::Replay(id, replay) => {
                if let Some(shared) = shared(id) {
                    router.replay(id, *replay, &shared, &mut |out| servo.push(out));
                }
            }
            _ => {}
        }
    }
    for page in pages {
        router.sync(page.id(), &page.shared, &mut |out| servo.push(out));
        let waiting = lock(&page.shared.pointer).take();
        router.pointer(page.id(), waiting, &page.shared, &mut |out| servo.push(out));
    }
}

/// The events Servo got, in order.
fn events(servo: &[Out]) -> Vec<InputEvent> {
    servo
        .iter()
        .filter_map(|out| match out {
            Out::Event(_, event) => Some(event.clone()),
            Out::Focus(..) | Out::Ime(..) | Out::EndComposition(_) => None,
        })
        .collect()
}

/// The A key's down or up with `held` held, as the element sends it: the
/// event and its identity.
fn key(page: &Page, state: KeyState, held: gpui::Modifiers) -> Result<(), Error> {
    let stroke = gpui::Keystroke {
        modifiers: held,
        key: "a".into(),
        key_char: Some("A".into()),
    };
    let event = match state {
        KeyState::Down => keys::down(&stroke, false, held),
        KeyState::Up => keys::up(&stroke, held),
    };
    page.key(event, keys::identity(&stroke), keys::held(held))
}

fn press(action: MouseButtonAction, x: f32, y: f32) -> InputEvent {
    button(MouseButton::Primary, action, x, y)
}

fn button(button: MouseButton, action: MouseButtonAction, x: f32, y: f32) -> InputEvent {
    InputEvent::MouseButton(MouseButtonEvent::new(
        action,
        button,
        WebViewPoint::Device(servo::DevicePoint::new(x, y)),
    ))
}

fn fill(page: &Page) {
    while page.navigate("about:blank").is_ok() {}
}

#[test]
fn a_release_and_a_blur_the_full_queue_refused_still_reach_the_page() {
    let (engine, received, _woken) = unread(4);
    let page = page(&engine);
    let _create = received.try_recv();
    let (mut router, mut servo) = (Router::default(), Vec::new());
    router.add(page.id(), surface());
    // The page takes the keyboard, and a key goes down with Shift held:
    // the engine hands it to Servo.
    page.focus(true).unwrap();
    let shift = gpui::Modifiers::shift();
    key(&page, KeyState::Down, shift).unwrap();
    turn(&mut router, &received, &[&page], &mut servo);
    assert!(servo_set(&events(&servo)).contains(Modifiers::SHIFT));
    // The queue fills; the key's release is refused, the blur is not.
    fill(&page);
    assert!(matches!(key(&page, KeyState::Up, shift), Err(Error::Busy)));
    page.focus(false).unwrap();
    // The engine drains, with no later user input.
    turn(&mut router, &received, &[&page], &mut servo);
    let got = events(&servo);
    let released = got.iter().any(|event| {
        matches!(event, InputEvent::Keyboard(key)
            if key.event.state == KeyState::Up && key.event.code == servo::Code::KeyA)
    });
    assert!(released, "the page got its release: {got:?}");
    assert_eq!(
        servo_set(&got),
        Modifiers::empty(),
        "Servo holds no modifier"
    );
    assert!(matches!(servo.last(), Some(Out::Focus(_, false))));
}

#[test]
fn input_from_before_a_blur_is_dropped_in_the_queue_and_in_the_slot() {
    let (engine, received, _woken) = unread(8);
    let page = page(&engine);
    let _create = received.try_recv();
    let (mut router, mut servo) = (Router::default(), Vec::new());
    router.add(page.id(), surface());
    page.focus(true).unwrap();
    // A key down waits in the queue and a wheel turn with Ctrl in the slot
    // when the page loses the keyboard.
    key(&page, KeyState::Down, gpui::Modifiers::control()).unwrap();
    let line =
        crate::web::input::pointer::wheel(gpui::ScrollDelta::Lines(gpui::point(0.0, -1.0)), 1.0);
    page.turn(
        line,
        servo::DevicePoint::new(5.0, 5.0),
        Some(Modifiers::CONTROL),
    )
    .unwrap();
    page.focus(false).unwrap();
    // As if the engine took the slot before the blur: it is still dropped.
    turn(&mut router, &received, &[&page], &mut servo);
    let got = events(&servo);
    assert!(got.is_empty(), "nothing from before the blur: {got:?}");
    assert_eq!(servo_set(&got), Modifiers::empty());
    // A wheel turn that waited with old keys, taken after the blur.
    let mut slot = crate::web::input::pointer::Waiting::default();
    slot.turn(
        line,
        servo::DevicePoint::new(5.0, 5.0),
        Some(Modifiers::CONTROL),
        Modifiers::empty(),
        1,
    );
    router.pointer(page.id(), slot.take(), &page.shared, &mut |out| {
        servo.push(out)
    });
    assert_eq!(
        servo_set(&events(&servo)),
        Modifiers::empty(),
        "the wheel set no modifier"
    );
}

#[test]
fn a_press_ends_on_its_page_and_another_page_hears_no_button() {
    let (engine, received, _woken) = unread(16);
    let (a, b) = (page(&engine), page(&engine));
    let _creates = (received.try_recv(), received.try_recv());
    let (mut router, mut servo) = (Router::default(), Vec::new());
    router.add(a.id(), surface());
    router.add(b.id(), surface());
    // Down on a, up outside a.
    a.input(
        press(MouseButtonAction::Down, 395.0, 150.0),
        Some(Modifiers::empty()),
    )
    .unwrap();
    // b's pointer input while a holds the button waits for the press's end.
    b.move_to(servo::DevicePoint::new(10.0, 10.0), None)
        .unwrap();
    turn(&mut router, &received, &[&a, &b], &mut servo);
    assert!(
        servo
            .iter()
            .all(|out| matches!(out, Out::Event(id, _) if *id == a.id()))
    );
    // A release over b is not b's.
    b.input(press(MouseButtonAction::Up, 10.0, 10.0), None)
        .unwrap();
    a.input(
        press(MouseButtonAction::Up, 900.0, 150.0),
        Some(Modifiers::empty()),
    )
    .unwrap();
    turn(&mut router, &received, &[&a, &b], &mut servo);
    let ups: Vec<_> = servo
        .iter()
        .filter_map(|out| match out {
            Out::Event(id, InputEvent::MouseButton(up)) if up.action == MouseButtonAction::Up => {
                Some((*id, up.point))
            }
            _ => None,
        })
        .collect();
    // One release, on a's surface, out of the click distance of the press.
    assert_eq!(ups.len(), 1, "{ups:?}");
    assert_eq!(ups[0].0, a.id());
    let WebViewPoint::Device(point) = ups[0].1 else {
        panic!("a device place");
    };
    assert!((0.0..400.0).contains(&point.x) && (0.0..300.0).contains(&point.y));
    assert!((point - servo::DevicePoint::new(395.0, 150.0)).length() > 10.0);
    // A later event of b carries no button.
    let before = events(&servo);
    assert!(servo_pressed(&before).is_empty());
    b.move_to(servo::DevicePoint::new(20.0, 20.0), None)
        .unwrap();
    turn(&mut router, &received, &[&a, &b], &mut servo);
    assert!(
        matches!(servo.last(), Some(Out::Event(id, InputEvent::MouseMove(_))) if *id == b.id())
    );
    // a holds Primary and b presses Secondary: a's press ends first, then
    // b's starts, and b's release leaves no button held.
    a.input(
        press(MouseButtonAction::Down, 5.0, 5.0),
        Some(Modifiers::empty()),
    )
    .unwrap();
    turn(&mut router, &received, &[&a, &b], &mut servo);
    let before = servo.len();
    b.input(
        button(MouseButton::Secondary, MouseButtonAction::Down, 10.0, 10.0),
        Some(Modifiers::empty()),
    )
    .unwrap();
    turn(&mut router, &received, &[&a, &b], &mut servo);
    let buttons: Vec<_> = servo[before..]
        .iter()
        .filter_map(|out| match out {
            Out::Event(id, InputEvent::MouseButton(event)) => {
                Some((*id, event.button, event.action))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        buttons,
        vec![
            (a.id(), MouseButton::Primary, MouseButtonAction::Up),
            (b.id(), MouseButton::Secondary, MouseButtonAction::Down),
        ]
    );
    b.input(
        button(MouseButton::Secondary, MouseButtonAction::Up, 10.0, 10.0),
        Some(Modifiers::empty()),
    )
    .unwrap();
    turn(&mut router, &received, &[&a, &b], &mut servo);
    assert!(servo_pressed(&events(&servo)).is_empty());
}

#[test]
fn input_of_an_applied_epoch_is_dropped_after_a_newer_blur() {
    let (engine, received, _woken) = unread(8);
    let page = page(&engine);
    let _create = received.try_recv();
    let (mut router, mut servo) = (Router::default(), Vec::new());
    router.add(page.id(), surface());
    // The engine applies epoch 1 first.
    page.focus(true).unwrap();
    turn(&mut router, &received, &[&page], &mut servo);
    assert!(matches!(servo.last(), Some(Out::Focus(_, true))));
    // A key goes down in epoch 1; the blur (epoch 2) is published before
    // the engine drains the queue.
    key(&page, KeyState::Down, gpui::Modifiers::none()).unwrap();
    page.focus(false).unwrap();
    let before = servo.len();
    turn(&mut router, &received, &[&page], &mut servo);
    let got = events(&servo[before..]);
    assert!(
        !got.iter()
            .any(|event| matches!(event, InputEvent::Keyboard(key)
            if key.event.state == KeyState::Down)),
        "the queued down is not delivered: {got:?}"
    );
    assert!(matches!(servo.last(), Some(Out::Focus(_, false))));
}

#[test]
fn a_blur_and_a_close_end_the_press() {
    let (engine, received, _woken) = unread(16);
    let page = page(&engine);
    let _create = received.try_recv();
    let (mut router, mut servo) = (Router::default(), Vec::new());
    router.add(page.id(), surface());
    page.focus(true).unwrap();
    page.input(
        press(MouseButtonAction::Down, 5.0, 5.0),
        Some(Modifiers::empty()),
    )
    .unwrap();
    turn(&mut router, &received, &[&page], &mut servo);
    assert_eq!(servo_pressed(&events(&servo)), vec![MouseButton::Primary]);
    page.focus(false).unwrap();
    turn(&mut router, &received, &[&page], &mut servo);
    assert!(
        servo_pressed(&events(&servo)).is_empty(),
        "the blur ended it"
    );
    // A press, then the page closes.
    page.focus(true).unwrap();
    page.input(
        press(MouseButtonAction::Down, 5.0, 5.0),
        Some(Modifiers::empty()),
    )
    .unwrap();
    turn(&mut router, &received, &[&page], &mut servo);
    router.close(page.id(), &mut |out| servo.push(out));
    assert!(
        servo_pressed(&events(&servo)).is_empty(),
        "the close ended it"
    );
    // Rule (F2, review 10 C): a pointer sample that brings the keys held
    // brings the app's modifier keys with them. A press while Shift is the
    // app's; then, before the engine drains the queue, Shift goes up, an
    // unbound Ctrl goes down and Shift goes down second, now the page's,
    // and a move with the button down waits with Ctrl and Shift. The
    // engine takes the slot before those queued changes (its turn between
    // batches), then a reload ends the press (`Host::lift`): the release
    // finds the page's Shift and Ctrl held.
    let page = self::page(&engine);
    let _create = received.try_recv();
    router.add(page.id(), surface());
    page.focus(true).unwrap();
    page.own(Modifiers::SHIFT);
    page.input(
        press(MouseButtonAction::Down, 5.0, 5.0),
        Some(Modifiers::empty()),
    )
    .unwrap();
    turn(&mut router, &received, &[&page], &mut servo);
    let both = Modifiers::CONTROL | Modifiers::SHIFT;
    page.own(Modifiers::empty());
    for held in [Modifiers::empty(), Modifiers::CONTROL, both] {
        page.hold(held).unwrap();
    }
    page.move_to(servo::DevicePoint::new(6.0, 5.0), Some(both))
        .unwrap();
    let waiting = lock(&page.shared.pointer).take();
    router.pointer(page.id(), waiting, &page.shared, &mut |out| servo.push(out));
    router.lift(page.id(), None, &mut |out| servo.push(out));
    let got = events(&servo);
    let up = got
        .iter()
        .rposition(|event| {
            matches!(event, InputEvent::MouseButton(button)
                if button.action == MouseButtonAction::Up)
        })
        .expect("the lift ended the press");
    assert_eq!(servo_set(&got[..up]), both, "{got:?}");
    turn(&mut router, &received, &[&page], &mut servo);
    let got = events(&servo);
    assert_eq!(servo_set(&got), both, "{got:?}");
    assert!(servo_pressed(&got).is_empty(), "{got:?}");
}
