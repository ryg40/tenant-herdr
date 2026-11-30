//! Why the web engine could not do what it was asked.
use std::sync::Arc;

#[derive(Clone, Debug, thiserror::Error)]
pub enum Error {
    #[error("the page's address is not one a web engine can read")]
    Address,
    /// An address longer than its bound ([`super::policy::address`]): it is
    /// refused whole, never cut into another document.
    #[error("an address of {len} bytes is longer than the {max} bytes a page takes")]
    LongAddress { len: usize, max: usize },
    /// The address has a scheme that pages may not load
    /// ([`super::policy::loadable`]).
    #[error("pages may not load {scheme}: addresses")]
    Refused { scheme: String },
    /// A `file:` address outside the page's folder, or of a page without
    /// one ([`super::policy::Folder`]).
    #[error("a page loads a file: address only inside the folder it was made with")]
    OutsideFolder,
    /// A folder a page may not be made with ([`super::policy::Folder`]).
    #[error("a page's folder must be an existing folder inside the home folder or the app's home")]
    Folder,
    /// A new window the page asked for, to a scheme pages may not load: it
    /// opened neither a window nor the address.
    #[error("the page's new window to a {scheme}: address was refused")]
    NewWindow { scheme: String },
    #[error("a page must be 1 to {max} device pixels wide and high, not {width}x{height}")]
    Size { width: u32, height: u32, max: u32 },
    #[error("a page may have at most {max} device pixels, not {pixels}")]
    TooLarge { pixels: u64, max: u64 },
    /// All pages together would hold more device pixels than the engine's
    /// budget allows.
    #[error("the pages would need {asked} more device pixels, but only {left} are left")]
    Budget { asked: u64, left: u64 },
    /// The engine holds its most pages ([`super::engine::MAX_PAGES`]),
    /// closed ones whose surface is not freed yet included.
    #[error("the web engine already holds its {max} pages")]
    Pages { max: usize },
    /// The mod copy holds its most pages (`MAX_COPY_PAGES` of
    /// `element/owner.rs`).
    #[error("a mod copy may have at most {max} web pages")]
    CopyPages { max: usize },
    /// All page states keep the most address bytes they may
    /// (`MAX_STORED_ADDRESSES` of `element/owner.rs`).
    #[error("the app's web pages already keep {max} bytes of addresses")]
    Stored { max: usize },
    /// The window could not take the page's image (`element/paint.rs`).
    #[error("the window cannot show a page image of {width}x{height} device pixels")]
    Image { width: u32, height: u32 },
    /// The page has no mod copy to belong to: its element was laid out in a
    /// description that no mod copy renders (a check, a test).
    #[error("the page belongs to no mod copy, so it is not made")]
    NoOwner,
    #[error("a page's scale must be a positive number, not {0}")]
    Scale(f32),
    #[error("a page's zoom must be a positive number, not {0}")]
    Zoom(f32),
    /// An action of a page that has no engine page yet: it is made when its
    /// element is first laid out.
    #[error("the page is not shown yet")]
    NotShown,
    #[error("the input method's text is longer than the {max} bytes a page takes")]
    LongComposition { max: usize },
    /// The command queue was full: the command was dropped, nothing waited.
    #[error("the web engine is busy; the command was dropped")]
    Busy,
    /// The engine's thread ended, by a shutdown or a panic.
    #[error("the web engine has stopped; pages show again after the app restarts")]
    Gone,
    #[error("could not start the web engine's thread")]
    Thread(#[source] Arc<std::io::Error>),
    /// Surfman's error implements `Debug` only.
    #[error("Servo could not make a drawing surface for the page: {0:?}")]
    Surface(Arc<surfman::Error>),
}
