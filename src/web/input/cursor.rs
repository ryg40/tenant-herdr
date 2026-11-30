//! The pointer's shape over a page. Ported from an earlier
//! implementation.
//!
//! Servo tells the page's delegate which shape the page asks for, on the
//! engine's thread; the engine keeps the latest one for the page, and the
//! element shows it while the pointer is over it. Only the latest counts, so
//! nothing queues however often a page changes it.
//!
//! Rules (of the earlier implementation):
//! - Servo reports a shape only when it differs from the one it keeps, one
//!   for all documents of the page. So after a reset (a new document, a
//!   step in history, the page shown again), which shows the arrow while
//!   Servo keeps its old shape, the engine reads Servo's shape once Servo
//!   has handled a pointer move sent after the reset: the move's handled
//!   answer is matched by its `InputEventId`.
//! - A move Servo failed to dispatch read no place: a later move must.
//! - A page is untrusted: no shape it asks for hides the pointer.
use gpui::CursorStyle;
use servo::{Cursor, InputEventId, InputEventResult};

/// The moves sent since a reset that are kept besides the first. Each stays
/// for as many later moves, so its handling has time to arrive while the
/// pointer keeps moving.
pub const PROBES: usize = 16;

/// The moves sent since a reset whose handling reads Servo's shape: the
/// first, which counts however far Servo lags behind, and the latest
/// [`PROBES`], so a move Servo never handles keeps no window waiting.
#[derive(Default)]
struct Probes {
    first: Option<InputEventId>,
    /// The oldest first.
    latest: [Option<InputEventId>; PROBES],
}

impl Probes {
    fn add(&mut self, id: InputEventId) {
        if self.first.is_none() {
            self.first = Some(id);
            return;
        }
        self.latest.rotate_left(1);
        if let Some(newest) = self.latest.last_mut() {
            *newest = Some(id);
        }
    }

    /// Takes `id` out. Whether it was there.
    fn take(&mut self, id: InputEventId) -> bool {
        let mut found = false;
        for kept in std::iter::once(&mut self.first).chain(&mut self.latest) {
            if *kept == Some(id) {
                *kept = None;
                found = true;
            }
        }
        found
    }
}

/// The engine's view of one page's shape.
pub struct Pointer {
    /// The moves kept since the last reset. `None` while the shape shown is
    /// Servo's own: Servo reports each change of it.
    reset: Option<Probes>,
}

impl Default for Pointer {
    /// Servo's shape for a new page is not the arrow until a move tests it.
    fn default() -> Self {
        Self {
            reset: Some(Probes::default()),
        }
    }
}

impl Pointer {
    /// Servo reported `cursor`: it is the shape to show.
    pub fn show(&mut self, cursor: Cursor) -> Cursor {
        self.reset = None;
        cursor
    }

    /// What the page shows changed: the arrow, until Servo has tested a
    /// place in it.
    pub fn reset(&mut self) -> Cursor {
        self.reset = Some(Probes::default());
        Cursor::Default
    }

    /// The engine sent the page the move `id`.
    pub fn moved(&mut self, id: InputEventId) {
        if let Some(probes) = &mut self.reset {
            probes.add(id);
        }
    }

    /// Servo handled the input `id`: whether to read Servo's shape now,
    /// which is then the one for the pointer's place in what the page shows.
    pub fn handled(&mut self, id: InputEventId, result: InputEventResult) -> bool {
        let probe = self.reset.as_mut().is_some_and(|probes| probes.take(id));
        probe && !result.contains(InputEventResult::DispatchFailed)
    }
}

/// The shape GPUI shows for `cursor`: the same one, the nearest one, or the
/// arrow. `cursor: none` shows the arrow, so a page cannot hide the pointer.
pub fn style(cursor: Cursor) -> CursorStyle {
    match cursor {
        Cursor::Pointer => CursorStyle::PointingHand,
        Cursor::Text => CursorStyle::IBeam,
        Cursor::VerticalText => CursorStyle::IBeamCursorForVerticalLayout,
        Cursor::Crosshair | Cursor::Cell => CursorStyle::Crosshair,
        Cursor::Grab => CursorStyle::OpenHand,
        Cursor::Grabbing => CursorStyle::ClosedHand,
        Cursor::NotAllowed | Cursor::NoDrop => CursorStyle::OperationNotAllowed,
        Cursor::Alias => CursorStyle::DragLink,
        Cursor::Copy => CursorStyle::DragCopy,
        Cursor::ContextMenu => CursorStyle::ContextualMenu,
        Cursor::EResize => CursorStyle::ResizeRight,
        Cursor::WResize => CursorStyle::ResizeLeft,
        Cursor::EwResize => CursorStyle::ResizeLeftRight,
        Cursor::NResize => CursorStyle::ResizeUp,
        Cursor::SResize => CursorStyle::ResizeDown,
        Cursor::NsResize => CursorStyle::ResizeUpDown,
        // GPUI's platforms draw `ResizeUpLeftDownRight` as `nwse-resize`
        // and `ResizeUpRightDownLeft` as `nesw-resize` (a finding of
        // the earlier implementation).
        Cursor::NwseResize | Cursor::NwResize | Cursor::SeResize => {
            CursorStyle::ResizeUpLeftDownRight
        }
        Cursor::NeswResize | Cursor::NeResize | Cursor::SwResize => {
            CursorStyle::ResizeUpRightDownLeft
        }
        Cursor::ColResize => CursorStyle::ResizeColumn,
        Cursor::RowResize => CursorStyle::ResizeRow,
        // GPUI has no shape for the others.
        Cursor::None
        | Cursor::Default
        | Cursor::Help
        | Cursor::Progress
        | Cursor::Wait
        | Cursor::Move
        | Cursor::AllScroll
        | Cursor::ZoomIn
        | Cursor::ZoomOut => CursorStyle::Arrow,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id() -> InputEventId {
        // Servo makes ids only for events it gets; a test borrows them so.
        let event: servo::InputEventAndId =
            servo::InputEvent::MouseLeftViewport(servo::MouseLeftViewportEvent {
                focus_moving_to_another_iframe: false,
            })
            .into();
        event.id
    }

    #[test]
    fn after_a_reset_a_handled_move_reads_servos_shape_once() {
        let mut pointer = Pointer::default();
        assert_eq!(pointer.reset(), Cursor::Default);
        let (first, later) = (id(), id());
        pointer.moved(first);
        pointer.moved(later);
        assert!(pointer.handled(later, InputEventResult::empty()));
        assert!(!pointer.handled(later, InputEventResult::empty()), "once");
        // Servo reports a shape: the window shows it, no move is read.
        assert_eq!(pointer.show(Cursor::Text), Cursor::Text);
        assert!(!pointer.handled(first, InputEventResult::empty()));
    }

    #[test]
    fn a_move_servo_failed_to_dispatch_reads_nothing() {
        let mut pointer = Pointer::default();
        let move_id = id();
        pointer.moved(move_id);
        assert!(!pointer.handled(move_id, InputEventResult::DispatchFailed));
    }

    #[test]
    fn the_moves_kept_are_bounded_and_the_first_always_counts() {
        let mut pointer = Pointer::default();
        let first = id();
        pointer.moved(first);
        let ids: Vec<InputEventId> = (0..PROBES + 4).map(|_| id()).collect();
        for &later in &ids {
            pointer.moved(later);
        }
        assert!(
            !pointer.handled(ids[0], InputEventResult::empty()),
            "made room"
        );
        assert!(pointer.handled(*ids.last().unwrap(), InputEventResult::empty()));
        pointer.reset();
        pointer.moved(first);
        assert!(pointer.handled(first, InputEventResult::empty()));
    }

    #[test]
    fn no_shape_hides_the_pointer() {
        assert_eq!(style(Cursor::None), CursorStyle::Arrow);
        assert_eq!(style(Cursor::Pointer), CursorStyle::PointingHand);
        assert_eq!(style(Cursor::Text), CursorStyle::IBeam);
        assert_eq!(
            style(Cursor::NwseResize),
            CursorStyle::ResizeUpLeftDownRight
        );
    }
}
