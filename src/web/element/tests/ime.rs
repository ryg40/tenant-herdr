//! Request replacement and refusal through the render harness. No system IME.
use super::{Probe, TestAppContext, composing, display_frame};
use gpui::InputHandler as _;
use servo::{CompositionState, ImeEvent, InputEvent};

fn composition(events: &[InputEvent], state: CompositionState) -> bool {
    events
        .iter()
        .any(|event| matches!(event, InputEvent::Ime(ImeEvent::Composition(c)) if c.state == state))
}

#[gpui::test]
fn an_old_handler_and_its_queued_text_do_not_follow_focus_to_another_field(
    cx: &mut TestAppContext,
) {
    let mut s = composing(cx);
    let mut old = s.probe.input_handler();
    s.context
        .update(|w, cx| old.replace_and_mark_text_in_range(None, "a", None, w, cx));
    assert!(composition(&Probe::route().sent, CompositionState::Start));
    // Leave a valid update in the queue until the field has changed.
    s.context
        .update(|w, cx| old.replace_and_mark_text_in_range(None, "ab", None, w, cx));
    s.probe.ask_input_method(2);
    let waiting = Probe::route();
    // No paint between the requests: even the still-installed handler is stale.
    s.context.update(|w, cx| {
        old.replace_and_mark_text_in_range(None, "late", None, w, cx);
        old.replace_text_in_range(None, "late", w, cx);
    });
    assert!(
        !Probe::route().queued_ime,
        "the old handler queued composed text"
    );
    assert!(waiting.queued_ime, "the old field had a pending update");
    assert!(
        !waiting.sent.iter().any(|e| matches!(e, InputEvent::Ime(_))),
        "queued text crossed fields"
    );
    display_frame(&mut s.context);
    let mut new = s.probe.input_handler();
    s.context.update(|w, cx| {
        assert!(new.marked_text_range(w, cx).is_none());
        new.replace_and_mark_text_in_range(None, "b", None, w, cx);
    });
    assert!(composition(&Probe::route().sent, CompositionState::Start));
}

#[gpui::test]
fn an_oversized_commit_keeps_earlier_text_and_ends_both_marks(cx: &mut TestAppContext) {
    let mut s = composing(cx);
    let mut handler = s.probe.input_handler();
    let long = "x".repeat(crate::web::input::ime::TEXT + 1);
    s.context.update(|w, cx| {
        // One field and one drain: the refusal must not erase the queued commit.
        handler.replace_text_in_range(None, "k", w, cx);
        handler.replace_and_mark_text_in_range(None, "a", None, w, cx);
        assert!(handler.marked_text_range(w, cx).is_some());
        assert!(!s.probe.has_error());
        handler.replace_text_in_range(None, &long, w, cx);
        assert!(handler.marked_text_range(w, cx).is_none());
    });
    assert!(
        s.probe.has_error(),
        "the page must report the refused commit"
    );
    let refusal = Probe::route();
    let short_commits = refusal
        .sent
        .iter()
        .filter(|event| matches!(event, InputEvent::Ime(ImeEvent::Commit(text)) if text == "k"));
    assert_eq!(
        short_commits.count(),
        1,
        "the earlier short commit must reach the page once"
    );
    assert!(composition(&refusal.sent, CompositionState::End));
    // A fresh start (rather than just an update) proves the engine record closed.
    s.context
        .update(|w, cx| handler.replace_and_mark_text_in_range(None, "b", None, w, cx));
    assert!(composition(&Probe::route().sent, CompositionState::Start));
}
