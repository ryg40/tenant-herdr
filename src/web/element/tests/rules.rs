//! What the page policy lets a mod's `navigate` do, and how a refusal of
//! the page's own reaches the mod, through the inert engine: no Servo and
//! no network. A web address is checked by the policy here, never loaded.
use super::super::state::{WebState, tests::shown};
use crate::web::events::Refusal;

#[test]
fn navigate_takes_a_web_address_and_refuses_a_file_without_a_folder() {
    let state = shown("data:text/html,a");
    assert!(
        state.navigate("https://example.com/"),
        "{:?}",
        state.error()
    );
    assert_eq!(state.error(), None);
    assert!(!state.navigate("file:///etc/passwd"));
    assert!(state.error().is_some());
    // Before a page exists, the address it loads first meets the same rule.
    let waiting = WebState::new("data:,a");
    assert!(waiting.navigate("https://example.com/"));
    assert_eq!(&*waiting.url(), "https://example.com/");
    assert!(!waiting.navigate("file:///etc/passwd"));
    assert_eq!(&*waiting.url(), "https://example.com/");
}

#[test]
fn a_mod_tells_a_refused_new_window_from_a_refused_navigation() {
    let state = shown("data:text/html,a");
    assert_eq!(state.refused(), None);
    let report = |kind, scheme| {
        state
            .page()
            .as_deref()
            .unwrap()
            .report_refused(kind, scheme);
        state.settle_refusals();
    };
    report(Refusal::NewWindow, "ftp");
    let window = state.refused().unwrap();
    assert_eq!((window.0, &*window.1), (Refusal::NewWindow, "ftp"));
    assert!(state.error().is_some());
    // The same scheme again, of the other kind: the mod sees a new refusal.
    report(Refusal::Navigation, "ftp");
    let navigation = state.refused().unwrap();
    assert_eq!((navigation.0, &*navigation.1), (Refusal::Navigation, "ftp"));
    assert_ne!(navigation, window, "a new refusal");
    // The same refusal once more is still a new one to the mod.
    report(Refusal::Navigation, "ftp");
    assert_ne!(state.refused().unwrap(), navigation, "a new refusal");
}

/// A folder of its own under the system's temporary folder, where the
/// tests' pages may have their folder; removed when it drops.
struct Scratch(std::path::PathBuf);

impl Scratch {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("herdr-web-element-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("page")).unwrap();
        std::fs::write(dir.join("page/index.html"), "inside").unwrap();
        std::fs::write(dir.join("outside.html"), "outside").unwrap();
        Self(dir)
    }

    fn file(&self, path: &str) -> String {
        format!("file://{}/{path}", self.0.display())
    }

    fn folder(&self) -> String {
        self.0.join("page").display().to_string()
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_page_made_with_a_folder_loads_files_inside_it_only() {
    let scratch = Scratch::new();
    let inside = scratch.file("page/index.html");
    let state = WebState::open(&inside, Some(&scratch.folder()));
    assert_eq!(state.error(), None);
    assert_eq!(&*state.url(), inside);
    assert!(!state.navigate(&scratch.file("outside.html")));
    assert!(state.error().is_some());
    assert!(!state.navigate(&scratch.file("page/../outside.html")));
    assert!(state.navigate(&inside), "{:?}", state.error());
    // The native page keeps the folder: its own navigate has the same rule.
    let folder = crate::web::policy::Folder::new(&scratch.folder()).unwrap();
    let size = crate::web::engine::Size::new(8, 8).unwrap();
    let engine = crate::web::engine::Engine::inert();
    let page = engine
        .create_page_in(&inside, Some(folder), size, 1.0)
        .unwrap();
    assert!(page.navigate(&inside).is_ok());
    assert!(page.navigate(&scratch.file("outside.html")).is_err());
    // A page without a folder loads none of them.
    assert!(engine.create_page(&inside, size, 1.0).is_err());
    // A folder outside the homes leaves the page blank and folderless.
    let refused = WebState::open(&inside, Some("/usr"));
    assert!(refused.error().is_some());
    assert_eq!(&*refused.url(), "about:blank");
    assert!(!refused.navigate(&inside));
}
