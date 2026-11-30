//! The headless test's part of the page policy and the web profile, on the
//! real engine: what a page's own navigation, a file it asks for and its
//! new windows meet, and where Servo keeps sites' data. No network: every
//! address here is inline, a file of the test's own, or refused.
use super::*;
use crate::web::events::Refusal;

/// The page's events once it reported `title`.
fn titled(page: &Page, title: &str) -> PageEvents {
    events_until(page, |events| events.title.as_deref() == Some(title))
}

/// The page's events once the policy refused something of its own.
fn refused(page: &Page) -> PageEvents {
    events_until(page, |events| events.refused.is_some())
}

pub(super) fn page_policy(engine: &Engine) {
    // A file the page asks for fails, and so does its own navigation to a
    // scheme the policy refuses.
    let leaving = "data:text/html,<title>-</title>\
        <img src='file:///etc/hostname' onerror=\"document.title='img refused'\" \
        onload=\"document.title='img loaded'\">\
        <meta http-equiv=refresh content='0;url=ftp://example.com/'>";
    let page = engine.create_page(leaving, size(64, 48), 1.0).unwrap();
    titled(&page, "img refused");
    let events = refused(&page);
    let (kind, scheme) = events.refused.unwrap();
    assert_eq!((kind, &*scheme), (Refusal::Navigation, "ftp"));
    page.close().unwrap();

    // `window.open` to an address the policy allows opens no window: the
    // same page loads it.
    let opener = "data:text/html,<title>Opener</title>\
        <script>window.open('data:text/html,<title>Opened</title>')</script>";
    let page = engine.create_page(opener, size(64, 48), 1.0).unwrap();
    titled(&page, "Opened");
    assert_eq!(page.events().refused, None);
    page.close().unwrap();

    // One to a refused scheme opens nothing and is told as a new window.
    let refusing = "data:text/html,<title>Stays</title>\
        <script>window.open('ftp://example.com/')</script>";
    let page = engine.create_page(refusing, size(64, 48), 1.0).unwrap();
    let (kind, scheme) = refused(&page).refused.unwrap();
    assert_eq!((kind, &*scheme), (Refusal::NewWindow, "ftp"));
    titled(&page, "Stays");
    page.close().unwrap();

    folder(engine);

    // A click on a link with `target=_blank` loads it in the same page,
    // once the page drew the scene the click meets.
    let linking = "data:text/html,<title>Link</title>\
        <body style='margin:0;background:rgb(0,128,255)'>\
        <a target=_blank href='data:text/html,<title>Linked</title>' \
        style='display:block;width:64px;height:48px'></a>";
    let page = engine.create_page(linking, size(64, 48), 1.0).unwrap();
    frame_with(&page, BLUE);
    click(&page, 10.0, 10.0);
    titled(&page, "Linked");
    page.close().unwrap();
}

/// A page made with a folder loads a file inside it, and the file's own
/// fetch of one outside it fails.
fn folder(engine: &Engine) {
    let dir = std::env::temp_dir().join(format!("herdr-web-engine-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("page")).unwrap();
    std::fs::write(
        dir.join("page/index.html"),
        "<title>-</title><script>const r=[];function t(x){r.push(x);r.sort();\
         document.title=r.join(',')}</script>\
         <link rel=stylesheet href=inside.css onload=\"t('in')\" onerror=\"t('in refused')\">\
         <link rel=stylesheet href=../outside.css onload=\"t('out')\" onerror=\"t('out refused')\">",
    )
    .unwrap();
    std::fs::write(dir.join("page/inside.css"), "body{margin:0}").unwrap();
    std::fs::write(dir.join("outside.css"), "body{margin:0}").unwrap();
    let folder = crate::web::policy::Folder::new(&dir.join("page").display().to_string()).unwrap();
    let index = format!("file://{}/page/index.html", dir.display());
    let page = engine
        .create_page_in(&index, Some(folder), size(64, 48), 1.0)
        .unwrap();
    titled(&page, "in,out refused");
    let outside = format!("file://{}/outside.css", dir.display());
    assert!(matches!(page.navigate(&outside), Err(Error::OutsideFolder)));
    page.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

/// The web profile that the first page made, in the test's own app home:
/// private, locked by the engine, and where Servo keeps site storage (its
/// client storage makes its folder as Servo starts,
/// `components/storage/client_storage.rs`). `None` without a home of the
/// test's own, where the engine has no profile.
pub(super) fn profile_made() -> Option<std::path::PathBuf> {
    use std::os::unix::fs::MetadataExt as _;
    std::env::var_os("HERDR_APP_HOME").filter(|home| !home.is_empty())?;
    let dir = crate::mods::app_dir().join(crate::web::profile::FOLDER);
    let meta = std::fs::symlink_metadata(&dir).unwrap();
    assert!(meta.is_dir());
    assert_eq!(meta.mode() & 0o777, 0o700);
    assert!(!crate::web::profile::lock_free(&dir), "the engine holds it");
    let deadline = Instant::now() + Duration::from_secs(10);
    while !dir.join("clientstorage").is_dir() {
        assert!(Instant::now() < deadline, "Servo keeps no storage in it");
        std::thread::sleep(Duration::from_millis(20));
    }
    eprintln!("web profile made, private and locked");
    Some(dir)
}

/// The engine ended: the profile's lock is free for another process.
pub(super) fn profile_released(dir: Option<std::path::PathBuf>) {
    if let Some(dir) = dir {
        assert!(crate::web::profile::lock_free(&dir));
        eprintln!("web profile released");
    }
}
