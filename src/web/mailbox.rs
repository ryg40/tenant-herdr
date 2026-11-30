//! The latest frame of one page, between the engine's thread and the UI.
//!
//! One slot per page: a new frame replaces one the UI has not taken, so a
//! slow UI never queues frames. The UI takes the frame without waiting for
//! one; the lock it takes is held by either side only to move a frame in or
//! out of the slot: a frame is never made or freed under it. A frame of an
//! older size (its generation is below the one the UI asked for last) and
//! any frame of a closed page are dropped.
use std::sync::{
    Mutex, MutexGuard, PoisonError,
    atomic::{AtomicU64, Ordering},
};

/// Names one page, across the whole app.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct PageId(u64);

impl PageId {
    /// An id no page had before.
    pub(super) fn next() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        Self(NEXT.fetch_add(1, Ordering::Relaxed))
    }
}

/// One drawn frame of a page: BGRA, as GPUI's images are, top row first, in
/// device pixels.
#[derive(Debug)]
pub struct Frame {
    pub page: PageId,
    pub width: u32,
    pub height: u32,
    /// Device pixels per point when it was drawn.
    pub scale: f32,
    /// The size it was drawn at: 0 for the page's first size, then one more
    /// for each resize the UI asked for.
    pub generation: u64,
    pub bgra: Vec<u8>,
}

/// What became of a frame the engine put.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Put {
    /// The slot was empty.
    Stored,
    /// It took the place of a frame the UI had not taken.
    Replaced,
    /// Dropped: it has an older size than the UI asked for.
    Stale,
    /// Dropped: the page is closed.
    Closed,
    /// Dropped: it belongs to another page.
    Foreign,
}

struct Slot {
    frame: Option<Frame>,
    /// The generation of the size the UI asked for last.
    generation: u64,
    closed: bool,
}

pub struct Mailbox {
    page: PageId,
    slot: Mutex<Slot>,
    /// Called when the slot becomes free (the UI took or dropped a frame):
    /// the engine may draw the next one then.
    freed: Box<dyn Fn() + Send + Sync>,
}

impl Mailbox {
    pub(super) fn new(page: PageId, freed: impl Fn() + Send + Sync + 'static) -> Self {
        Self {
            page,
            slot: Mutex::new(Slot {
                frame: None,
                generation: 0,
                closed: false,
            }),
            freed: Box::new(freed),
        }
    }

    /// A panic on one side leaves the slot whole: it holds a frame or none.
    fn slot(&self) -> MutexGuard<'_, Slot> {
        self.slot.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The UI asked for a new size, of `generation`: a waiting frame of an
    /// older size goes. Generations only grow.
    pub(super) fn expect(&self, generation: u64) {
        let stale = {
            let mut slot = self.slot();
            slot.generation = slot.generation.max(generation);
            let wanted = slot.generation;
            slot.frame.take_if(|frame| frame.generation < wanted)
        };
        // Freed here, after the lock.
        if stale.is_some() {
            drop(stale);
            (self.freed)();
        }
    }

    pub(super) fn put(&self, frame: Frame) -> Put {
        if frame.page != self.page {
            return Put::Foreign;
        }
        let replaced = {
            let mut slot = self.slot();
            if slot.closed {
                return Put::Closed;
            }
            if frame.generation < slot.generation {
                return Put::Stale;
            }
            slot.frame.replace(frame)
        };
        // A dropped frame (the argument, or the replaced one) is freed after
        // the lock: the guard ends first.
        match replaced {
            Some(_) => Put::Replaced,
            None => Put::Stored,
        }
    }

    /// The latest frame, if the engine drew one since the last take. Never
    /// waits for a frame.
    pub fn take(&self) -> Option<Frame> {
        let frame = self.slot().frame.take();
        if frame.is_some() {
            (self.freed)();
        }
        frame
    }

    /// Whether the slot holds no frame, so the engine may draw the next.
    pub(super) fn is_free(&self) -> bool {
        self.slot().frame.is_none()
    }

    /// From now on the slot stays empty.
    pub(super) fn close(&self) {
        let frame = {
            let mut slot = self.slot();
            slot.closed = true;
            slot.frame.take()
        };
        drop(frame);
    }

    /// Whether the page is closed.
    pub(super) fn is_closed(&self) -> bool {
        self.slot().closed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::AtomicUsize;

    fn mailbox() -> (Mailbox, PageId, Arc<AtomicUsize>) {
        let page = PageId::next();
        let freed = Arc::new(AtomicUsize::new(0));
        let count = freed.clone();
        let mailbox = Mailbox::new(page, move || {
            count.fetch_add(1, Ordering::Relaxed);
        });
        (mailbox, page, freed)
    }

    fn frame(page: PageId, generation: u64, marker: u8) -> Frame {
        Frame {
            page,
            width: 2,
            height: 1,
            scale: 1.0,
            generation,
            bgra: vec![marker; 8],
        }
    }

    #[test]
    fn a_new_frame_replaces_the_unread_one_and_take_gets_the_latest() {
        let (mailbox, page, freed) = mailbox();
        assert_eq!(mailbox.put(frame(page, 0, 1)), Put::Stored);
        assert_eq!(mailbox.put(frame(page, 0, 2)), Put::Replaced);
        assert!(!mailbox.is_free());
        let taken = mailbox.take().map(|frame| frame.bgra[0]);
        assert_eq!(taken, Some(2));
        assert!(mailbox.is_free());
        assert!(mailbox.take().is_none());
        // Freed once, by the take that emptied it.
        assert_eq!(freed.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn a_frame_of_an_older_size_is_dropped() {
        let (mailbox, page, freed) = mailbox();
        assert_eq!(mailbox.put(frame(page, 0, 1)), Put::Stored);
        // The UI asks for a new size: the waiting frame of the old one goes.
        mailbox.expect(1);
        assert!(mailbox.is_free());
        assert_eq!(freed.load(Ordering::Relaxed), 1);
        assert_eq!(mailbox.put(frame(page, 0, 2)), Put::Stale);
        assert_eq!(mailbox.put(frame(page, 1, 3)), Put::Stored);
        // An older generation asked for later changes nothing.
        mailbox.expect(0);
        assert_eq!(mailbox.take().map(|frame| frame.generation), Some(1));
    }

    #[test]
    fn a_closed_page_keeps_no_frame() {
        let (mailbox, page, _) = mailbox();
        assert_eq!(mailbox.put(frame(page, 0, 1)), Put::Stored);
        mailbox.close();
        assert!(mailbox.take().is_none());
        assert_eq!(mailbox.put(frame(page, 0, 2)), Put::Closed);
        assert!(mailbox.take().is_none());
    }

    #[test]
    fn a_frame_of_another_page_is_dropped() {
        let (mailbox, _, _) = mailbox();
        let other = PageId::next();
        assert_eq!(mailbox.put(frame(other, 0, 1)), Put::Foreign);
        assert!(mailbox.is_free());
    }
}
