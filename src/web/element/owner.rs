//! Who owns a native page, and what a page keeps of a mod's input.
//!
//! Rule: a native page's life is bounded by its owner, the mod copy in
//! whose view it was first laid out; for a `WebPage` made in a copy's
//! `init`, the copy that made it. The owner is decided once, when the page
//! is made, through the copy's app effects (`ComponentAppEffects`, gpui-kit):
//! the page is made in the effect's install and closed in its cleanup,
//! which the shell runs when the copy ends: it closes, it reloads (the old
//! generation retires), `restart_mods` closes it, or its root view is
//! released (its window closed). That holds also when the script keeps the
//! `WebPage` at module level, where the state outlives every copy: the
//! state stays, and a later copy that lays it out owns a new page.
//!
//! Bounds: [`MAX_COPY_PAGES`] native pages per mod copy, the engine's
//! [`crate::web::engine::MAX_PAGES`] in all, and
//! [`MAX_STORED_ADDRESSES`] bytes of addresses kept by all pages' states.
//! A refusal is the page's error.
use super::{
    paint::Images,
    state::{Inner, Layout, WebState, pages},
};
use crate::web::{
    Error,
    engine::{Page, Size},
};
use gpui::{App, Window};
use gpui_shell::ScriptView;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    ops::Deref,
    rc::{Rc, Weak},
};

/// The native pages one mod copy may own at a time.
pub const MAX_COPY_PAGES: usize = 16;

/// The bytes of addresses all page states keep together: what pages load
/// when they are made. A `data:` address may hold 1 MiB.
pub const MAX_STORED_ADDRESSES: usize = 16 * 1024 * 1024;

thread_local! {
    /// The native pages each live mod copy owns, by the copy's key.
    static COPY_PAGES: RefCell<HashMap<usize, usize>> = RefCell::default();
    /// The bytes all [`Address`]es keep.
    static STORED: Cell<usize> = const { Cell::new(0) };
}

/// What an app effect's cleanup is: it runs when the owner ends.
pub(super) type Cleanup = Box<dyn FnOnce(&mut App)>;

/// What an app effect's install is: it runs after the draw that asked.
pub(super) type Install = Box<dyn FnOnce(&mut App) -> Cleanup>;

/// `ComponentAppEffects::replace` of the copy, which gpui-kit does not name
/// outside its crate: key, revision, the draw's window and app, the install.
pub(super) type Replace =
    std::rc::Rc<dyn Fn(String, String, &mut Window, &mut App, Install) -> anyhow::Result<()>>;

/// The mod copy and script view a `Web` element was described in.
#[derive(Clone)]
pub(super) struct Owner {
    /// The copy's key: no other live copy has it.
    pub(super) copy: usize,
    /// The view whose script reads the page.
    pub(super) view: gpui::WeakEntity<ScriptView>,
    pub(super) replace: Replace,
}

/// The address a refused one leaves: one static text, never copied.
const BLANK: &str = "about:blank";

/// An address a page state keeps, counted against [`MAX_STORED_ADDRESSES`];
/// none is [`BLANK`], which is not counted.
pub(super) struct Address(Option<Box<str>>);

impl Address {
    /// Keeps `text`, which the policy has checked, if the budget has room.
    /// Rule (A4): the budget is asked before the copy, so a refusal
    /// allocates nothing.
    pub(super) fn new(text: &str) -> Result<Self, Error> {
        STORED.with(|stored| {
            let total = stored.get().saturating_add(text.len());
            if total > MAX_STORED_ADDRESSES {
                return Err(Error::Stored {
                    max: MAX_STORED_ADDRESSES,
                });
            }
            stored.set(total);
            Ok(Self(Some(text.into())))
        })
    }

    /// The page a refused address leaves. Rule (A4): the static
    /// `about:blank`, which allocates and counts nothing, so a refusal at a
    /// full budget still costs nothing.
    pub(super) fn blank() -> Self {
        Self(None)
    }

    pub(super) fn as_str(&self) -> &str {
        self.0.as_deref().unwrap_or(BLANK)
    }

    /// Whether the budget has room for `len` more bytes; nothing is kept.
    pub(super) fn room(len: usize) -> Result<(), Error> {
        STORED.with(|stored| {
            if stored.get().saturating_add(len) > MAX_STORED_ADDRESSES {
                Err(Error::Stored {
                    max: MAX_STORED_ADDRESSES,
                })
            } else {
                Ok(())
            }
        })
    }

    #[cfg(test)]
    pub(super) fn stored() -> usize {
        STORED.with(Cell::get)
    }
}

impl Drop for Address {
    fn drop(&mut self) {
        if let Some(text) = &self.0 {
            STORED.with(|stored| stored.set(stored.get() - text.len()));
        }
    }
}

/// A native page and the copy that owns it, counted among the copy's
/// [`MAX_COPY_PAGES`] until it drops, whichever drops it first: the owner's
/// cleanup or the last handle of the state.
pub(super) struct Owned {
    page: Page,
    copy: usize,
}

impl Owned {
    fn new(copy: usize, make: impl FnOnce() -> Result<Page, Error>) -> Result<Self, Error> {
        let owned = COPY_PAGES.with(|pages| pages.borrow().get(&copy).copied().unwrap_or(0));
        if owned >= MAX_COPY_PAGES {
            return Err(Error::CopyPages {
                max: MAX_COPY_PAGES,
            });
        }
        let page = make()?;
        COPY_PAGES.with(|pages| *pages.borrow_mut().entry(copy).or_default() += 1);
        Ok(Self { page, copy })
    }

    /// The pages `copy` owns now.
    #[cfg(test)]
    pub(super) fn of(copy: usize) -> usize {
        COPY_PAGES.with(|pages| pages.borrow().get(&copy).copied().unwrap_or(0))
    }

    /// The copy that owns the page.
    pub(super) fn copy(&self) -> usize {
        self.copy
    }

    #[cfg(test)]
    pub(super) fn for_test(page: Page) -> Self {
        Self::new(0, || Ok(page)).unwrap_or_else(|error| panic!("{error}"))
    }
}

impl Deref for Owned {
    type Target = Page;

    fn deref(&self) -> &Page {
        &self.page
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        COPY_PAGES.with(|pages| {
            let mut pages = pages.borrow_mut();
            if let Some(count) = pages.get_mut(&self.copy) {
                *count -= 1;
                if *count == 0 {
                    pages.remove(&self.copy);
                }
            }
        });
    }
}

impl WebState {
    /// Asks `owner` to own a new native page for the active mount's layout,
    /// unless it was asked already. The page is made in the install, after
    /// this draw.
    pub(super) fn ask_owner(&self, owner: &Owner, window: &mut Window, cx: &mut App) {
        if self.0.installing.get() == Some(owner.copy) {
            return;
        }
        let attempt = self.0.attempt.get() + 1;
        self.0.attempt.set(attempt);
        let state = Rc::downgrade(&self.0);
        let copy = owner.copy;
        let asked = (owner.replace)(
            format!("herdr-web-page-{}", self.0.serial),
            attempt.to_string(),
            window,
            cx,
            Box::new(move |cx| install(&state, copy, cx)),
        );
        match asked {
            Ok(()) => self.0.installing.set(Some(copy)),
            Err(_) => {
                self.fail_admission(&Error::NoOwner);
                self.refuse_layout_for(Some(copy), &Error::NoOwner);
            }
        }
    }

    /// Makes the native page for `copy` at the last layout.
    fn make(&self, copy: usize, cx: &mut App) -> Result<(), Error> {
        let Layout {
            width,
            height,
            scale,
        } = self.0.layout.get().ok_or(Error::NotShown)?;
        let size = Size::new(width, height)?;
        let page = Owned::new(copy, || {
            let address = self.0.address.borrow();
            pages()?.create_page_in(address.as_str(), self.0.folder.clone(), size, scale)
        })?;
        let zoom = self.0.zoom.get();
        if zoom != 1.0 {
            page.zoom(zoom)?;
        }
        *self.0.task.borrow_mut() = Some(self.watch(&page, cx));
        self.0.seen.set(page.events_version());
        self.0.hidden.set(false);
        *self.0.page.borrow_mut() = Some(page);
        self.0.refused.set(None);
        self.admitted();
        // No mount since the ask: hidden until one shows it.
        if self.0.mounts.count() == 0 {
            self.hide();
        }
        Ok(())
    }

    /// The owner ended: its page closes, its images go, and the state waits
    /// for a mount in a live copy.
    fn end_owner(&self, copy: usize, cx: &mut App) {
        let owned = self.0.page.borrow_mut().take_if(|owned| owned.copy == copy);
        if owned.is_none() {
            return;
        }
        drop(owned);
        self.0.task.borrow_mut().take();
        self.0.pacer.revoke();
        self.0.hidden.set(false);
        // The engine released the page's keys and buttons as it closed it.
        self.0.keyboard.set(false);
        self.forget_input();
        let images = std::mem::take(&mut *self.0.images.borrow_mut());
        drop_images(self.0.window.get(), images, cx);
    }

    /// Hides the native page: an unmounted page draws no frame.
    pub(super) fn hide(&self) {
        if self.0.hidden.get() {
            return;
        }
        let page = self.0.page.borrow();
        let Some(page) = page.as_deref() else {
            return;
        };
        match page.hide() {
            Ok(()) => self.0.hidden.set(true),
            Err(error) => {
                self.fail(&error);
            }
        }
    }
}

/// The install of the owner's app effect: makes the page, or keeps why not.
/// Its cleanup closes the page.
fn install(state: &Weak<Inner>, copy: usize, cx: &mut App) -> Cleanup {
    let Some(inner) = state.upgrade() else {
        return Box::new(|_| {});
    };
    let state = WebState(inner);
    if state.0.installing.get() == Some(copy) {
        state.0.installing.set(None);
    }
    // Rule: the native page exists only between its owner's install and
    // cleanup. A refusal waits on the engine's counts from before it.
    let before = super::state::Counts::now();
    match state.make(copy, cx) {
        Ok(()) => {
            let weak = Rc::downgrade(&state.0);
            Box::new(move |cx| {
                if let Some(inner) = weak.upgrade() {
                    WebState(inner).end_owner(copy, cx);
                }
            })
        }
        Err(error) => {
            state.fail_admission(&error);
            state.refuse_layout_since(Some(copy), &error, before);
            // Outside render: the mod's view runs again and reads it.
            state.refresh(cx);
            Box::new(|_| {})
        }
    }
}

/// Frees `images` from the window's atlas when the window can be reached.
fn drop_images(window: Option<gpui::AnyWindowHandle>, images: Images, cx: &mut App) {
    let all = images.into_all();
    if all.is_empty() {
        return;
    }
    if let Some(window) = window {
        let _ = window.update(cx, |_, window, _| {
            for image in &all {
                let _ = window.drop_image(image.clone());
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::engine::Engine;

    #[test]
    fn a_mod_copy_owns_at_most_its_bound_of_pages() {
        let make = || Engine::inert().create_page("about:blank", Size::new(1, 1).unwrap(), 1.0);
        let (copy, other) = (1, 2);
        let mut owned: Vec<Owned> = (0..MAX_COPY_PAGES)
            .map(|_| Owned::new(copy, make).unwrap())
            .collect();
        assert_eq!(Owned::of(copy), MAX_COPY_PAGES);
        let refused = Owned::new(copy, make).err();
        assert!(matches!(
            refused,
            Some(Error::CopyPages {
                max: MAX_COPY_PAGES
            })
        ));
        // Another copy has its own bound; a page that closes frees a place.
        assert!(Owned::new(other, make).is_ok());
        owned.pop();
        assert!(Owned::new(copy, make).is_ok());
        drop(owned);
        assert_eq!(Owned::of(copy), 0);
    }

    #[test]
    fn the_addresses_all_states_keep_are_bounded() {
        let before = Address::stored();
        let big = "x".repeat(MAX_STORED_ADDRESSES - before);
        let kept = Address::new(&big).unwrap();
        assert!(matches!(
            Address::new("y"),
            Err(Error::Stored {
                max: MAX_STORED_ADDRESSES
            })
        ));
        assert_eq!(
            Address::stored(),
            MAX_STORED_ADDRESSES,
            "nothing of the refused one is kept"
        );
        // At the full budget, a refusal and its blank page cost nothing.
        let refused = super::super::state::WebState::new("data:,refused");
        assert_eq!(Address::stored(), MAX_STORED_ADDRESSES, "nothing charged");
        assert_eq!(&*refused.url(), "about:blank");
        assert!(refused.error().is_some_and(|error| error.contains("keep")));
        assert!(
            Address::blank().0.is_none(),
            "the blank page copies nothing"
        );
        drop((refused, kept));
        assert_eq!(Address::stored(), before);
    }
}
