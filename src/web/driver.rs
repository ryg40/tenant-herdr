//! When Servo may start a page's next frame: the host's refresh driver.
//!
//! Servo asks to hear of the next frame start (`observe_next_frame`, see
//! `context.rs`) when it animates: after a paint while it still animates, or
//! when an animation starts. Its default driver answers on a 120 Hz timer,
//! also for a page nobody sees. This one answers only when the engine asks
//! it ([`Driver::start_if_due`]), and only while
//!
//! - the page is shown,
//! - no earlier frame start is still in flight: started, but neither painted
//!   nor followed by a new request of Servo's, and
//! - the UI holds no frame of the page: it took or dropped the last one.
//!
//! So each frame start is answered by one frame, the next start waits for
//! the UI, and a hidden page starts none. Pipelined: the next frame starts
//! as soon as the UI takes the last one, while the UI shows that one.
use std::cell::{Cell, RefCell};

/// Servo's callback that starts its next frame. Servo may call it from any
/// thread; this driver calls it on the engine's thread.
pub(super) type StartFrame = Box<dyn Fn() + Send + 'static>;

#[derive(Default)]
pub(super) struct Driver {
    /// What Servo registered since the last frame start.
    waiting: RefCell<Vec<StartFrame>>,
    /// A frame start that has not been answered yet.
    in_flight: Cell<bool>,
    hidden: Cell<bool>,
}

impl Driver {
    /// Servo asks to hear of the next frame start. Servo asks only after the
    /// engine painted, or when an animation starts after it had stopped: so
    /// any earlier start is answered by then.
    pub(super) fn observe(&self, start: StartFrame) {
        self.waiting.borrow_mut().push(start);
        self.in_flight.set(false);
    }

    /// Starts Servo's next frame if it waits for one, the page is shown, no
    /// start is in flight and the UI holds no frame of the page (`free`).
    /// Whether it started one.
    pub(super) fn start_if_due(&self, free: bool) -> bool {
        if self.hidden.get() || self.in_flight.get() || !free {
            return false;
        }
        // Taken out first: a callback may make Servo register a new one.
        let waiting = self.waiting.take();
        if waiting.is_empty() {
            return false;
        }
        self.in_flight.set(true);
        for start in waiting {
            start();
        }
        true
    }

    /// The engine painted a frame of the page.
    pub(super) fn painted(&self) {
        self.in_flight.set(false);
    }

    /// A hidden page starts no frame. What Servo registered waits for the
    /// page to be shown again.
    pub(super) fn set_hidden(&self, hidden: bool) {
        self.hidden.set(hidden);
    }

    /// Whether Servo waits for a frame start.
    #[cfg(test)]
    pub(super) fn waits(&self) -> bool {
        !self.waiting.borrow().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A fake engine: counts the frame starts it is given, and holds the
    /// UI's slot as a flag.
    struct Fake {
        driver: Driver,
        starts: Arc<AtomicUsize>,
        slot_full: Cell<bool>,
    }

    impl Fake {
        fn new() -> Self {
            Self {
                driver: Driver::default(),
                starts: Arc::default(),
                slot_full: Cell::new(false),
            }
        }

        /// Servo asks for the next frame start.
        fn servo_asks(&self) {
            let starts = self.starts.clone();
            self.driver.observe(Box::new(move || {
                starts.fetch_add(1, Ordering::Relaxed);
            }));
        }

        /// One turn of the engine's loop.
        fn turn(&self) -> bool {
            self.driver.start_if_due(!self.slot_full.get())
        }

        /// The engine paints the frame Servo drew and puts it in the slot;
        /// Servo, still animating, asks for the next start as it paints.
        fn paint(&self) {
            self.servo_asks();
            self.driver.painted();
            self.slot_full.set(true);
        }

        fn starts(&self) -> usize {
            self.starts.load(Ordering::Relaxed)
        }
    }

    #[test]
    fn one_frame_start_is_in_flight_at_a_time() {
        let fake = Fake::new();
        assert!(!fake.turn(), "nothing waits for a frame yet");
        fake.servo_asks();
        fake.servo_asks();
        assert!(fake.turn());
        // Both callbacks Servo registered got the one start.
        assert_eq!(fake.starts(), 2);
        assert!(!fake.turn());
        assert!(!fake.turn());
        assert_eq!(fake.starts(), 2);
        // The frame is painted and waits in the slot: no start until the UI
        // takes it.
        fake.paint();
        assert!(fake.driver.waits());
        assert!(!fake.turn());
        fake.slot_full.set(false);
        assert!(fake.turn());
        assert_eq!(fake.starts(), 3);
    }

    #[test]
    fn a_start_that_drew_nothing_does_not_block_the_next() {
        let fake = Fake::new();
        fake.servo_asks();
        assert!(fake.turn());
        // The animation ended without a frame; a new one starts later.
        fake.servo_asks();
        assert!(fake.turn());
        assert_eq!(fake.starts(), 2);
    }

    #[test]
    fn a_hidden_page_gets_no_frame_start() {
        let fake = Fake::new();
        fake.driver.set_hidden(true);
        fake.servo_asks();
        for _ in 0..3 {
            assert!(!fake.turn());
        }
        assert_eq!(fake.starts(), 0);
        assert!(fake.driver.waits(), "Servo's request waits for the page");
    }

    #[test]
    fn a_page_shown_again_gets_the_start_it_waited_for() {
        let fake = Fake::new();
        fake.servo_asks();
        fake.driver.set_hidden(true);
        assert!(!fake.turn());
        fake.driver.set_hidden(false);
        assert!(fake.turn());
        assert_eq!(fake.starts(), 1);
        assert!(!fake.driver.waits());
    }
}
