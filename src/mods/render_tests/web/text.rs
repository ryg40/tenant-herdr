//! Composition and clipboard through GPUI's own dispatch: with the
//! element's input handler registered, each character has one receiver
//! (`crate::web::input::ime`), and a composition ends before the page
//! loses the keyboard. The handler is the element's own, called as GPUI's
//! platform calls it; no input method, no Servo.
use super::*;
use gpui::InputHandler as _;

// HERDR-FORK: request and refusal render tests reuse this window and probe.
#[path = "../../../web/element/tests/ime.rs"]
mod requests;

/// The composed text the inert engine got, as `ime ...`.
fn ime_in(events: &[String]) -> Vec<String> {
    events
        .iter()
        .filter(|e| e.starts_with("ime "))
        .cloned()
        .collect()
}

/// A shown page with the keyboard that asks for an input method; its
/// frame callback sees the request, and the paint registers the handler.
fn composing(cx: &mut TestAppContext) -> Shown {
    let mut s = shown(cx, WEB_MOD);
    s.context.update(|window, _| window.activate_window());
    click(&mut s);
    s.probe.ask_input_method(1);
    display_frame(&mut s.context);
    Probe::inputs();
    s
}

/// What arrives at the element in one row of the table.
enum Arrival {
    /// Keystrokes through GPUI's dispatch, which hands the input handler
    /// the character of a key down nobody stopped, as Linux does.
    Keys(&'static str),
    /// The platform's calls of the handler: marked text, then a commit.
    Text(&'static [&'static str], &'static str),
}

fn arrive(s: &mut Shown, handler: &mut impl gpui::InputHandler, arrival: &Arrival) {
    match arrival {
        Arrival::Keys(strokes) => s.context.simulate_keystrokes(strokes),
        Arrival::Text(marked, commit) => s.context.update(|window, cx| {
            for text in *marked {
                handler.replace_and_mark_text_in_range(None, text, None, window, cx);
            }
            handler.replace_text_in_range(None, commit, window, cx);
        }),
    }
}

/// One row of the table: its name, what arrives, the key downs the page
/// gets, its composed text, and the app's actions run so far.
type Row = (
    &'static str,
    Arrival,
    &'static [&'static str],
    &'static [&'static str],
    usize,
);

#[gpui::test]
fn each_character_reaches_one_receiver_with_the_input_handler_registered(cx: &mut TestAppContext) {
    let mut s = composing(cx);
    let taken = Rc::new(Cell::new(0));
    let count = taken.clone();
    s.context.update(|_, cx| {
        cx.bind_keys([
            gpui::KeyBinding::new("ctrl-shift-t", Configured, None),
            // `keys.json`'s `terminal` section binds in the `Terminal`
            // context (`src/keys.rs`), which no page's focus path has.
            gpui::KeyBinding::new("ctrl-v", Configured, Some("Terminal")),
        ]);
        cx.on_action(move |_: &Configured, _| count.set(count.get() + 1));
    });
    let mut handler = s.probe.input_handler();
    // Each row: what arrives, the key downs the page gets, its composed
    // text, and the app's actions run so far.
    let rows: [Row; 5] = [
        (
            "a plain key",
            Arrival::Keys("a"),
            &["key down Character(\"a\")"],
            &[],
            0,
        ),
        (
            "composed text",
            Arrival::Text(&["に", "にほ"], "日本"),
            &[],
            &[
                "ime Marked(\"に\")",
                "ime Marked(\"にほ\")",
                "ime Commit(\"日本\")",
            ],
            0,
        ),
        (
            "a configured binding",
            Arrival::Keys("ctrl-shift-t"),
            &[],
            &[],
            1,
        ),
        (
            "the terminal's paste key",
            Arrival::Keys("ctrl-v"),
            &["key down Character(\"v\")"],
            &[],
            1,
        ),
        (
            "a key during a composition",
            Arrival::Keys("b"),
            &["key down Character(\"b\")"],
            &[],
            1,
        ),
    ];
    for (row, arrival, page_keys, page_text, actions) in rows {
        if row == "a key during a composition" {
            s.context.update(|window, cx| {
                handler.replace_and_mark_text_in_range(None, "か", None, window, cx)
            });
            assert_eq!(ime_in(&Probe::inputs()), ["ime Marked(\"か\")"], "{row}");
        }
        arrive(&mut s, &mut handler, &arrival);
        let sent = Probe::inputs();
        let downs: Vec<String> = keys_in(&sent)
            .into_iter()
            .filter(|e| e.starts_with("key down"))
            .collect();
        assert_eq!(downs, page_keys, "{row}: {sent:?}");
        assert_eq!(ime_in(&sent), page_text, "{row}: {sent:?}");
        assert_eq!(taken.get(), actions, "{row}");
        for key in ["a", "v", "b"] {
            s.context.simulate_event(gpui::KeyUpEvent {
                keystroke: gpui::Keystroke::parse(key).unwrap(),
            });
        }
        Probe::inputs();
    }
    // The platform's cancel: a commit of nothing over the marked text.
    let range = s
        .context
        .update(|window, cx| handler.marked_text_range(window, cx));
    assert!(range.is_some(), "the element knows the marked text"); // HERDR-FORK: not its length.
    s.context
        .update(|window, cx| handler.replace_text_in_range(range, "", window, cx));
    assert_eq!(ime_in(&Probe::inputs()), ["ime Cancel"]);
    // Without the keyboard, text goes to nobody: neither the handler GPUI
    // keeps until the next frame nor the platform's text of a key down.
    s.context.update(|window, cx| window.blur(cx));
    draw(&mut s.context);
    s.context.run_until_parked();
    assert!(!s.probe.has_keyboard());
    Probe::inputs();
    s.context
        .update(|window, cx| handler.replace_and_mark_text_in_range(None, "す", None, window, cx));
    s.context.simulate_keystrokes("c");
    let sent = Probe::inputs();
    assert!(
        ime_in(&sent).is_empty() && keys_in(&sent).is_empty(),
        "{sent:?}"
    );
}

/// Marks `text` through the element's handler, and lets the engine route
/// it, as it does before the user's next act.
fn mark_routed(s: &mut Shown, text: &str) {
    let mut handler = s.probe.input_handler();
    s.context
        .update(|window, cx| handler.replace_and_mark_text_in_range(None, text, None, window, cx));
    let routed = Probe::route();
    assert!(
        routed
            .events
            .iter()
            .any(|e| e == &format!("ime Update {text}")),
        "{routed:?}"
    );
}

/// Where `event` is among the events Servo got, the first one.
fn at(events: &[String], event: &str) -> Option<usize> {
    events.iter().position(|e| e == event)
}

#[gpui::test]
fn a_composition_ends_as_it_is_before_the_page_loses_the_keyboard(cx: &mut TestAppContext) {
    let mut s = composing(cx);
    mark_routed(&mut s, "か");
    s.context.update(|window, cx| window.blur(cx));
    draw(&mut s.context);
    s.context.run_until_parked();
    let events = Probe::route().events;
    let (end, blur) = (at(&events, "ime End か"), at(&events, "focus false"));
    assert!(end.is_some() && end < blur, "{events:?}");
    // The element's record ended with it: the next composition starts.
    click(&mut s);
    display_frame(&mut s.context);
    mark_routed(&mut s, "き");
    let events = Probe::route().events;
    assert!(
        events.iter().all(|e| !e.starts_with("ime End")),
        "{events:?}"
    );
}

#[gpui::test]
fn a_composition_ends_before_its_page_hides(cx: &mut TestAppContext) {
    let mut s = composing(cx);
    mark_routed(&mut s, "か");
    // The view leaves the element out: its mount ends.
    s.probe.report_title("away");
    display_frame(&mut s.context);
    display_frame(&mut s.context);
    assert_eq!(s.probe.shown(), Some(false));
    let events = Probe::route().events;
    let (end, blur) = (at(&events, "ime End か"), at(&events, "focus false"));
    assert!(end.is_some() && end < blur, "{events:?}");
}
