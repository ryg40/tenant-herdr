//! The UI's wake for one page: the engine's thread says that a frame or an
//! event of the page changed, and the UI's task for the page wakes once,
//! however many changes came before it ran. No queue: a flag and the waker
//! of the one task that waits.
use std::{
    future::poll_fn,
    sync::{
        Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    task::{Poll, Waker},
};

#[derive(Default)]
pub struct Notifier {
    pending: AtomicBool,
    closed: AtomicBool,
    /// Held only to store or take the waker; it is woken after the lock.
    waker: Mutex<Option<Waker>>,
}

impl Notifier {
    /// Something of the page changed. Many calls before the UI's task runs
    /// wake it once.
    pub(super) fn notify(&self) {
        self.pending.store(true, Ordering::Release);
        let waker = self
            .waker
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(waker) = waker {
            waker.wake();
        }
    }

    /// The page is closed: the waiting task wakes and stops.
    pub(super) fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.notify();
    }

    /// Resolves at the first change since the last call: true, or false once
    /// the page is closed.
    pub async fn notified(&self) -> bool {
        poll_fn(|cx| {
            if let Some(changed) = self.changed() {
                return Poll::Ready(changed);
            }
            *self.waker.lock().unwrap_or_else(PoisonError::into_inner) = Some(cx.waker().clone());
            // A change may have come between the check and the waker.
            match self.changed() {
                Some(changed) => Poll::Ready(changed),
                None => Poll::Pending,
            }
        })
        .await
    }

    /// Whether a change waits for the UI's task, for the tests.
    #[cfg(test)]
    pub(crate) fn is_pending(&self) -> bool {
        self.pending.load(Ordering::Acquire)
    }

    fn changed(&self) -> Option<bool> {
        if self.closed.load(Ordering::Acquire) {
            return Some(false);
        }
        self.pending.swap(false, Ordering::AcqRel).then_some(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        future::Future,
        pin::pin,
        sync::{Arc, atomic::AtomicUsize},
        task::{Context, Wake},
    };

    /// Counts how often the waiting task is woken.
    #[derive(Default)]
    struct Count(AtomicUsize);

    impl Wake for Count {
        fn wake(self: Arc<Self>) {
            self.0.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Polls `notified` once with a waker that counts.
    fn poll(notifier: &Notifier, count: &Arc<Count>) -> Poll<bool> {
        let waker = Waker::from(count.clone());
        let mut context = Context::from_waker(&waker);
        pin!(notifier.notified()).as_mut().poll(&mut context)
    }

    #[test]
    fn many_changes_before_the_task_runs_wake_it_once() {
        let (notifier, count) = (Notifier::default(), Arc::new(Count::default()));
        assert_eq!(poll(&notifier, &count), Poll::Pending);
        for _ in 0..5 {
            notifier.notify();
        }
        assert_eq!(count.0.load(Ordering::Relaxed), 1);
        assert_eq!(poll(&notifier, &count), Poll::Ready(true));
        // Nothing new since: the task waits again.
        assert_eq!(poll(&notifier, &count), Poll::Pending);
    }

    #[test]
    fn a_change_before_the_first_wait_is_not_lost() {
        let (notifier, count) = (Notifier::default(), Arc::new(Count::default()));
        notifier.notify();
        assert_eq!(poll(&notifier, &count), Poll::Ready(true));
        assert_eq!(count.0.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn a_closed_page_ends_the_wait() {
        let (notifier, count) = (Notifier::default(), Arc::new(Count::default()));
        assert_eq!(poll(&notifier, &count), Poll::Pending);
        notifier.close();
        assert_eq!(count.0.load(Ordering::Relaxed), 1);
        assert_eq!(poll(&notifier, &count), Poll::Ready(false));
        notifier.notify();
        assert_eq!(poll(&notifier, &count), Poll::Ready(false));
    }
}
