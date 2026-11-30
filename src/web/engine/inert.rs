//! For the element's tests: an engine whose queue no thread reads, and a
//! way to do what the engine's thread would for closed pages and for input.
//! No Servo.
use super::{host::Out, host::Router, *};
use crate::web::input::{
    buttons::Surface, buttons::servo_pressed, ime::Composition, modifiers::servo_set,
};
use std::collections::HashMap;

impl Page {
    /// Publish a field request against the same composition the inert router uses.
    pub(crate) fn ask_input_method(&self, serial: u64, position: servo::DeviceIntRect) {
        INERT.with(|inert| {
            let mut routed = inert.routed.borrow_mut();
            self.shared.request_input_method(
                crate::web::input::ime::Request { serial, position },
                routed.compositions.entry(self.id).or_default(),
            );
        });
    }
}

impl Engine {
    pub(crate) fn inert() -> Self {
        INERT.with(|inert| inert.engine.clone())
    }

    /// What the engine's thread would do for closed pages at a turn: it
    /// drops their queued creates and their surfaces, and so their charges.
    /// The creates of open pages stay, as made pages would.
    pub(crate) fn inert_turn() {
        INERT.with(|inert| {
            let mut made = inert.made.borrow_mut();
            made.extend(
                inert
                    .commands
                    .try_iter()
                    .filter_map(|command| match command {
                        Command::Create(create) => Some(*create),
                        _ => None,
                    }),
            );
            made.retain(|create| !create.shared.mailbox.is_closed());
            inert.engine.progress.fetch_add(1, Ordering::AcqRel);
        });
    }

    /// What the engine's thread ending would do: it drops every page it
    /// holds, open ones included.
    pub(crate) fn inert_end() {
        INERT.with(|inert| {
            Self::inert_turn();
            inert.made.borrow_mut().clear();
        });
    }

    /// The input commands queued since the last look, as text, keeping the
    /// creates as made pages; and what waits in each page's pointer slot
    /// stays there.
    pub(crate) fn inert_inputs() -> Vec<String> {
        INERT.with(|inert| {
            let mut seen = Vec::new();
            let mut made = inert.made.borrow_mut();
            for command in inert.commands.try_iter() {
                match command {
                    Command::Create(create) => made.push(*create),
                    Command::Input(_, input) => seen.push(describe(&input.event)),
                    Command::Held(_, held, _) => seen.push(format!("{held:?}")),
                    Command::Replay(_, replay) => seen.push(format!(
                        "replay {}, {}",
                        describe(&replay.down),
                        describe(&replay.up)
                    )),
                    Command::Ime { ime, .. } => seen.push(format!("ime {ime:?}")),
                    _ => {}
                }
            }
            made.retain(|create| !create.shared.mailbox.is_closed());
            seen
        })
    }

    /// The queued commands as the engine's thread routes them to Servo,
    /// then each open page's focus and pointer slot, as at a turn; the
    /// creates kept as made pages. What Servo then holds, by its own rules,
    /// after each command and at the end.
    pub(crate) fn inert_route() -> Routed {
        INERT.with(|inert| {
            let mut made = inert.made.borrow_mut();
            let commands: Vec<Command> = inert.commands.try_iter().collect();
            let mut routed = inert.routed.borrow_mut();
            let Routing {
                router,
                added,
                delivered,
                compositions,
            } = &mut *routed;
            let start = delivered.len();
            let mut events = Vec::new();
            let mut pointer_held = Vec::new();
            let mut steps = Vec::new();
            let mut outs = Vec::new();
            let mut routes = Vec::new();
            let mut queued_ime = false;
            for command in commands {
                match command {
                    Command::Create(create) => made.push(*create),
                    other => routes.push(other),
                }
            }
            made.retain(|create| !create.shared.mailbox.is_closed());
            for create in made.iter() {
                if !added.contains(&create.id) {
                    let wanted = *lock(&create.shared.wanted);
                    router.add(
                        create.id,
                        Surface {
                            width: wanted.size.width,
                            height: wanted.size.height,
                            scale: wanted.scale,
                            zoom: 1.0,
                        },
                    );
                    added.push(create.id);
                }
            }
            let shared = |id: PageId| {
                made.iter()
                    .find(|create| create.id == id)
                    .map(|create| create.shared.clone())
            };
            for command in routes {
                let text = match &command {
                    Command::Input(_, input) => describe(&input.event),
                    Command::Held(_, held, _) => format!("{held:?}"),
                    Command::Replay(_, replay) => format!("replay {}", describe(&replay.down)),
                    Command::Ime { ime, .. } => {
                        queued_ime = true;
                        format!("ime {ime:?}")
                    }
                    _ => continue,
                };
                match command {
                    Command::Input(id, input) => {
                        if let Some(shared) = shared(id) {
                            router.input(id, *input, &shared, &mut |out| outs.push(out));
                        }
                    }
                    Command::Held(id, held, epoch) => {
                        if let Some(shared) = shared(id) {
                            router.hold(id, held, epoch, &shared, &mut |out| outs.push(out));
                        }
                    }
                    Command::Replay(id, replay) => {
                        if let Some(shared) = shared(id) {
                            router.replay(id, *replay, &shared, &mut |out| outs.push(out));
                        }
                    }
                    Command::Ime {
                        id,
                        serial,
                        ime,
                        epoch,
                    } => {
                        if let Some(shared) = shared(id) {
                            router.ime(id, serial, *ime, epoch, &shared, &mut |out| outs.push(out));
                        }
                    }
                    _ => {}
                }
                hand(
                    &mut outs,
                    &mut events,
                    delivered,
                    &mut pointer_held,
                    compositions,
                );
                steps.push(Step {
                    command: text,
                    modifiers: servo_set(delivered),
                    keys: router.keys_down(),
                });
            }
            for create in made.iter() {
                router.sync(create.id, &create.shared, &mut |out| outs.push(out));
                let waiting = lock(&create.shared.pointer).take();
                router.pointer(create.id, waiting, &create.shared, &mut |out| {
                    outs.push(out)
                });
            }
            hand(
                &mut outs,
                &mut events,
                delivered,
                &mut pointer_held,
                compositions,
            );
            Routed {
                queued_ime,
                events,
                sent: delivered[start..].to_vec(),
                pointer_held,
                steps,
                modifiers: servo_set(delivered),
                keys: router.keys_down(),
                buttons: servo_pressed(delivered).len(),
            }
        })
    }

    /// The inert engine's pages and charged pixels.
    pub(crate) fn inert_held() -> (usize, u64) {
        INERT.with(|inert| {
            let budget = &inert.engine.budget;
            (
                budget.pages.load(Ordering::Acquire),
                budget.used.load(Ordering::Acquire),
            )
        })
    }
}

/// What the router handed Servo since the last look, and what Servo then
/// holds by its own rules.
#[derive(Debug)]
pub(crate) struct Routed {
    /// Whether any composed text reached the queue, even if the router dropped it.
    pub(crate) queued_ime: bool,
    /// The events and focus changes, as text.
    pub(crate) events: Vec<String>,
    /// The same events, as Servo got them.
    pub(crate) sent: Vec<servo::InputEvent>,
    /// The set Servo gave each pointer event of `sent` (a press, a
    /// release, a move, a wheel turn, a leave), in order: its
    /// constellation stamps its held set on every input
    /// ([`servo_set`] over every event before it).
    pub(crate) pointer_held: Vec<servo::Modifiers>,
    /// What Servo held after each queued command, in order.
    pub(crate) steps: Vec<Step>,
    /// The modifier keys Servo counts as held.
    pub(crate) modifiers: servo::Modifiers,
    /// The keys the engine counts as down.
    pub(crate) keys: usize,
    /// The buttons Servo counts as pressed.
    pub(crate) buttons: usize,
}

/// Hands Servo what the router decided so far: each event, kept as text
/// and as it is, and each focus change as text; for a pointer event, the
/// set Servo gives it. Composed text and the end of a composition become
/// Servo's IME events through each page's record, as the host makes them.
fn hand(
    outs: &mut Vec<Out>,
    events: &mut Vec<String>,
    delivered: &mut Vec<servo::InputEvent>,
    pointer_held: &mut Vec<servo::Modifiers>,
    compositions: &mut HashMap<PageId, Composition>,
) {
    for out in outs.drain(..) {
        let ime = match out {
            Out::Ime(id, ime) => compositions.entry(id).or_default().apply(ime),
            Out::EndComposition(id) => compositions
                .entry(id)
                .or_default()
                .end()
                .into_iter()
                .collect(),
            other => {
                hand_one(other, events, delivered, pointer_held);
                continue;
            }
        };
        for event in ime {
            let event = servo::InputEvent::Ime(event);
            events.push(describe(&event));
            delivered.push(event);
        }
    }
}

fn hand_one(
    out: Out,
    events: &mut Vec<String>,
    delivered: &mut Vec<servo::InputEvent>,
    pointer_held: &mut Vec<servo::Modifiers>,
) {
    {
        match out {
            Out::Event(_, event) => {
                if matches!(
                    event,
                    servo::InputEvent::MouseButton(_)
                        | servo::InputEvent::MouseMove(_)
                        | servo::InputEvent::Wheel(_)
                        | servo::InputEvent::MouseLeftViewport(_)
                ) {
                    pointer_held.push(servo_set(delivered));
                }
                events.push(describe(&event));
                delivered.push(event);
            }
            Out::Focus(_, focused) => events.push(format!("focus {focused}")),
            Out::Ime(..) | Out::EndComposition(_) => {}
        }
    }
}

/// One queued command as the router took it, and what Servo held after it.
#[derive(Debug)]
pub(crate) struct Step {
    /// The command, as text: its input event, its `Held` change or `replay`.
    pub(crate) command: String,
    /// The modifier keys Servo counts as held.
    pub(crate) modifiers: servo::Modifiers,
    /// The keys the engine counts as down.
    pub(crate) keys: usize,
}

/// The engine's router of the inert engine, the pages it knows, and every
/// event it handed Servo.
#[derive(Default)]
struct Routing {
    router: Router,
    added: Vec<PageId>,
    delivered: Vec<servo::InputEvent>,
    compositions: HashMap<PageId, Composition>,
}

struct Inert {
    engine: Engine,
    commands: crossbeam_channel::Receiver<Command>,
    _woken: crossbeam_channel::Receiver<()>,
    made: std::cell::RefCell<Vec<Create>>,
    routed: std::cell::RefCell<Routing>,
}

thread_local! {
    static INERT: Inert = {
        let (commands, received) = crossbeam_channel::bounded(COMMANDS);
        let (wakes, woken) = crossbeam_channel::bounded(1);
        Inert {
            engine: Engine {
                admission: Arc::new(Admission::new(commands)),
                wake: Wake(wakes),
                quit: Arc::default(),
                stopped: Arc::default(),
                budget: Arc::default(),
                progress: Arc::default(),
            },
            commands: received,
            _woken: woken,
            made: std::cell::RefCell::default(),
            routed: std::cell::RefCell::default(),
        }
    };
}

/// An input event as a short text for the tests: its kind and what it
/// carries that a test checks.
fn describe(event: &servo::InputEvent) -> String {
    match event {
        servo::InputEvent::Keyboard(key) => {
            let state = if key.event.state == servo::KeyState::Down {
                "down"
            } else {
                "up"
            };
            format!(
                "key {state} {:?} {:?} {:?}",
                key.event.key, key.event.modifiers, key.event.code
            )
        }
        servo::InputEvent::MouseButton(button) => {
            format!("button {:?} {:?}", button.action, button.button)
        }

        servo::InputEvent::MouseMove(_) => "move".to_owned(),
        servo::InputEvent::MouseLeftViewport(_) => "leave".to_owned(),
        servo::InputEvent::Wheel(wheel) => format!("wheel {} {}", wheel.delta.x, wheel.delta.y),
        servo::InputEvent::Ime(servo::ImeEvent::Composition(composition)) => {
            format!("ime {:?} {}", composition.state, composition.data)
        }
        servo::InputEvent::Ime(servo::ImeEvent::Commit(text)) => format!("ime Commit {text}"),
        _ => "other".to_owned(),
    }
}
