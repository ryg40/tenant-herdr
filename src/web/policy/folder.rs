//! `file:` addresses: a page loads one only inside the folder it was made
//! with. Rule: the folder is an existing folder under the user's home
//! folder or the app's home (`HERDR_APP_HOME`), found with its symlinks
//! followed, and is neither of them itself, whichever lies under the other;
//! a `file:` address loads when its host is empty or `localhost` and its
//! path, with symlinks followed and `..` resolved, is inside that folder
//! and outside the web profile (`crate::web::profile`), which counts from
//! where it will be even before it or the app's home exists. When that
//! place cannot be known, no folder is given.
//! A part of that place that exists but cannot be resolved, such as a
//! symlink to nothing yet, leaves the place unknown.
//! A page without a folder loads no `file:`.
//!
//! Limits: the path is resolved when the policy is asked, and Servo opens
//! it later, so a symlink that a program of this computer swaps in between
//! can lead elsewhere; a page cannot make one. The same holds for a symlink
//! that such a program puts where the app's home will be. A path that does
//! not exist is refused.
use super::Error;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

/// The longest folder a mod may name, in bytes: Linux's `PATH_MAX`.
pub const MAX_FOLDER: usize = 4096;

/// A page's folder, with its symlinks followed.
#[derive(Clone, Debug)]
pub struct Folder {
    root: Arc<Path>,
    /// The web profile, which no page reads, wherever its folder is.
    profile: Arc<Path>,
}

/// Where a page's folder may be. The tests use the system's temporary
/// folder instead, so that none reads or writes the user's homes.
fn roots() -> Vec<PathBuf> {
    if cfg!(test) {
        vec![std::env::temp_dir()]
    } else {
        vec![crate::mods::home(), crate::mods::app_dir()]
    }
}

impl Folder {
    /// `path` as a page's folder, or [`Error::Folder`]. A path longer than
    /// [`MAX_FOLDER`] bytes is refused before it is read.
    pub fn new(path: &str) -> Result<Self, Error> {
        if path.len() > MAX_FOLDER {
            return Err(Error::Folder);
        }
        Self::within(Path::new(path), &roots(), crate::web::profile::resolved())
    }

    /// `path` as a page's folder when it is inside one of `roots`, and the
    /// profile folder `profile` is kept out of it. No profile's place
    /// (`None`) gives no folder: the profile could not be kept out.
    pub(super) fn within(
        path: &Path,
        roots: &[PathBuf],
        profile: Option<PathBuf>,
    ) -> Result<Self, Error> {
        let Some(profile) = profile else {
            return Err(Error::Folder);
        };
        if !path.is_absolute() {
            return Err(Error::Folder);
        }
        let root = fs::canonicalize(path).map_err(|_| Error::Folder)?;
        let roots: Vec<PathBuf> = roots
            .iter()
            .filter_map(|root| fs::canonicalize(root).ok())
            .collect();
        // Rule: a root itself is no folder, even when it lies under another
        // root, before any is asked whether it holds the folder.
        if roots.contains(&root) {
            return Err(Error::Folder);
        }
        let under = roots.iter().any(|home| root.starts_with(home));
        if !root.is_dir() || !under || root.starts_with(&profile) {
            return Err(Error::Folder);
        }
        Ok(Self {
            root: root.into(),
            profile: profile.into(),
        })
    }

    /// Whether `url`, a `file:` address, is inside the folder.
    pub(super) fn holds(&self, url: &url::Url) -> bool {
        if !matches!(url.host_str(), None | Some("" | "localhost")) {
            return false;
        }
        let Ok(path) = url.to_file_path() else {
            return false;
        };
        let Ok(real) = fs::canonicalize(path) else {
            return false;
        };
        real.starts_with(&self.root) && !real.starts_with(&self.profile)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::policy::loadable;

    /// A folder of its own under the system's temporary folder, removed
    /// when it drops.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let unique = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "herdr-web-folder-{}-{name}-{unique}",
                std::process::id()
            ));
            fs::create_dir_all(dir.join("page/sub")).unwrap();
            fs::write(dir.join("page/index.html"), "inside").unwrap();
            fs::write(dir.join("page/sub/a.css"), "inside").unwrap();
            fs::write(dir.join("secret.txt"), "outside").unwrap();
            Self(dir)
        }

        fn url(&self, path: &str) -> url::Url {
            url::Url::parse(&format!("file://{}/{path}", self.0.display())).unwrap()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// A place for the profile that none of the tests' folders holds.
    fn away(scratch: &Scratch) -> Option<PathBuf> {
        Some(scratch.0.join("away").join(crate::web::profile::FOLDER))
    }

    fn folder(scratch: &Scratch) -> Folder {
        Folder::within(
            &scratch.0.join("page"),
            std::slice::from_ref(&scratch.0),
            away(scratch),
        )
        .unwrap()
    }

    #[test]
    fn a_file_loads_only_inside_the_pages_folder() {
        let scratch = Scratch::new("inside");
        let page = folder(&scratch);
        for inside in [
            "page/index.html",
            "page/sub/a.css",
            "page/sub/../index.html",
        ] {
            assert!(
                loadable(&scratch.url(inside), Some(&page)).is_ok(),
                "{inside}"
            );
        }
        let query =
            url::Url::parse(&format!("{}?x=1#top", scratch.url("page/index.html"))).unwrap();
        assert!(loadable(&query, Some(&page)).is_ok());
        let localhost = url::Url::parse(&format!(
            "file://localhost{}/page/index.html",
            scratch.0.display()
        ))
        .unwrap();
        assert!(loadable(&localhost, Some(&page)).is_ok());
        // `..` that leaves the folder, a missing file, another host.
        for outside in ["page/../secret.txt", "secret.txt", "page/missing.html"] {
            assert!(
                matches!(
                    loadable(&scratch.url(outside), Some(&page)),
                    Err(Error::OutsideFolder)
                ),
                "{outside}"
            );
        }
        let remote = url::Url::parse(&format!(
            "file://example.com{}/page/index.html",
            scratch.0.display()
        ))
        .unwrap();
        assert!(loadable(&remote, Some(&page)).is_err());
        // A page without a folder loads no file at all.
        assert!(loadable(&scratch.url("page/index.html"), None).is_err());
    }

    #[test]
    fn a_symlink_that_leaves_the_folder_is_refused() {
        let scratch = Scratch::new("link");
        let page = folder(&scratch);
        std::os::unix::fs::symlink(scratch.0.join("secret.txt"), scratch.0.join("page/link"))
            .unwrap();
        std::os::unix::fs::symlink(&scratch.0, scratch.0.join("page/up")).unwrap();
        for leaving in ["page/link", "page/up/secret.txt"] {
            assert!(
                loadable(&scratch.url(leaving), Some(&page)).is_err(),
                "{leaving}"
            );
        }
    }

    #[test]
    fn a_folder_must_exist_under_a_root_and_keep_the_profile_out() {
        let scratch = Scratch::new("roots");
        let roots = [scratch.0.clone()];
        assert!(Folder::within(&scratch.0.join("page"), &roots, away(&scratch)).is_ok());
        for refused in [
            scratch.0.clone(),
            scratch.0.join("missing"),
            scratch.0.join("secret.txt"),
            PathBuf::from("/"),
            PathBuf::from("page"),
        ] {
            assert!(
                matches!(
                    Folder::within(&refused, &roots, away(&scratch)),
                    Err(Error::Folder)
                ),
                "{}",
                refused.display()
            );
        }
        // A folder that is a symlink counts where it leads.
        std::os::unix::fs::symlink("/usr", scratch.0.join("usr")).unwrap();
        assert!(Folder::within(&scratch.0.join("usr"), &roots, away(&scratch)).is_err());
        // The profile is no page's folder, and no file of it loads.
        let profile = fs::canonicalize(scratch.0.join("page/sub")).unwrap();
        assert!(Folder::within(&profile, &roots, Some(profile.clone())).is_err());
        let page = Folder::within(&scratch.0.join("page"), &roots, Some(profile)).unwrap();
        assert!(loadable(&scratch.url("page/sub/a.css"), Some(&page)).is_err());
        assert!(loadable(&scratch.url("page/index.html"), Some(&page)).is_ok());
    }

    #[test]
    fn neither_root_is_a_folder_when_one_lies_under_the_other() {
        let scratch = Scratch::new("nested");
        // The app's home under the user's, as by default.
        let user = scratch.0.clone();
        let app = scratch.0.join("page");
        let roots = [user.clone(), app.clone()];
        let profile = Some(app.join(crate::web::profile::FOLDER));
        for root in [&user, &app] {
            assert!(
                matches!(
                    Folder::within(root, &roots, profile.clone()),
                    Err(Error::Folder)
                ),
                "{}",
                root.display()
            );
        }
        // A folder in the app's home that is not the profile stays allowed.
        assert!(Folder::within(&app.join("sub"), &roots, profile).is_ok());
    }

    #[test]
    fn a_folder_above_a_home_not_made_yet_never_reads_its_profile() {
        let scratch = Scratch::new("above");
        let home = scratch.0.join("page/not-yet/home");
        let profile = crate::web::profile::intended(&home);
        let roots = [scratch.0.clone()];
        let page = Folder::within(&scratch.0.join("page"), &roots, profile);
        assert!(page.is_ok(), "{page:?}");
        let page = page.unwrap();
        // The first page's engine makes the profile later.
        let made = home.join(crate::web::profile::FOLDER);
        fs::create_dir_all(&made).unwrap();
        fs::write(made.join("cookie_jar.json"), "{}").unwrap();
        let cookies = url::Url::from_file_path(made.join("cookie_jar.json")).unwrap();
        assert!(loadable(&cookies, Some(&page)).is_err());
        assert!(loadable(&scratch.url("page/index.html"), Some(&page)).is_ok());
        // With no place for the profile, no folder is given.
        assert!(Folder::within(&scratch.0.join("page"), &roots, None).is_err());
    }
}
