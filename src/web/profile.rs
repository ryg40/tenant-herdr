//! What sites keep from one run of the app to the next: Servo's cookies,
//! its list of sites that ask for HTTPS, its HTTP sign-ins
//! (`components/net/resource_thread.rs`), and site storage: `localStorage`,
//! IndexedDB and the client storage (`components/storage/`, Servo
//! 1879c93b). Servo keeps them in the one folder it is given, `config_dir`
//! of its `Opts` (`components/config/opts.rs`); without one it keeps them
//! for the run only.
//!
//! Rule: the folder is [`FOLDER`] in the app's home (`HERDR_APP_HOME`, else
//! `~/.config/herdr-app`: [`crate::mods::app_dir`]). The engine opens it as
//! it starts, at the first page, so the default build and a run with no
//! page never touch it. It is made with mode 0700, and refused when it is
//! not a folder (a symlink included), not the user's, or writable by
//! others; a folder others could read is closed to them. One process has it
//! at a time: the engine holds an exclusive `flock` on its [`LOCK`] file
//! until it ends, and a second process's engine finds it taken. When the
//! folder is refused or taken, Servo keeps nothing between runs, and the
//! app logs it once: a limit, not an error of any page.
//!
//! Limits: Servo writes its cookies only as it shuts down, so a run that is
//! killed keeps the cookies of the run before it, and Servo panics on its
//! own thread if the folder is gone by then (`write_json_to_file`,
//! `components/shared/base/lib.rs`). The checks run once, as the engine
//! starts: a program of this user can still change the folder later.
//! No command clears the folder yet.
use std::{
    fs, io,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    os::unix::io::AsRawFd,
    path::{Path, PathBuf},
    sync::{
        Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
};

/// The folder's name in the app's home.
pub const FOLDER: &str = "web-profile";

/// The file in the folder whose lock says an engine has it.
pub const LOCK: &str = "lock";

/// Why the engine keeps nothing between runs.
#[derive(Debug, thiserror::Error)]
enum Refused {
    #[error("the app has no home to keep it in")]
    NoHome,
    #[error("{FOLDER} is not a folder")]
    NotFolder,
    #[error("{FOLDER} belongs to another user")]
    NotOwned,
    #[error("others may write to {FOLDER}")]
    Writable,
    #[error("another process's web engine has {FOLDER}")]
    InUse,
    #[error(transparent)]
    Io(#[from] io::Error),
}

/// One folder this process holds, and how many engines hold it.
struct Hold {
    dir: PathBuf,
    /// The open lock file: closing it gives the lock up.
    _lock: fs::File,
    users: usize,
}

static HOLDS: Mutex<Vec<Hold>> = Mutex::new(Vec::new());

fn holds() -> std::sync::MutexGuard<'static, Vec<Hold>> {
    HOLDS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// An engine's hold on its profile folder, until it drops.
pub(super) struct Profile(PathBuf);

impl Profile {
    pub(super) fn dir(&self) -> &Path {
        &self.0
    }
}

impl Drop for Profile {
    /// The last hold of this process gives the folder's lock up.
    fn drop(&mut self) {
        let mut holds = holds();
        if let Some(at) = holds.iter().position(|hold| hold.dir == self.0) {
            holds[at].users -= 1;
            if holds[at].users == 0 {
                holds.remove(at);
            }
        }
    }
}

/// The app's profile folder, with its symlinks followed up to it, whether
/// or not it or the app's home exists yet: no page's folder holds it
/// (`crate::web::policy::Folder`). `None` when that place cannot be known.
pub(super) fn resolved() -> Option<PathBuf> {
    intended(&app_home())
}

/// Where [`FOLDER`] in `home` is and will be. Rule: the deepest part of
/// `home` that exists is resolved, symlinks followed, and the parts that do
/// not exist yet are added as they are; a missing part `..` leaves the
/// place unknown, and so does a relative home. A part counts as missing
/// only when its own entry is absent: an entry that cannot be resolved (a
/// dangling symlink, a loop) or a lookup that fails otherwise leaves the
/// place unknown. Each lookup and each step up use the same spelling.
pub(super) fn intended(home: &Path) -> Option<PathBuf> {
    if !home.is_absolute() {
        return None;
    }
    // Without a trailing separator or `.` parts (`..` stays): `link/` would
    // follow the link in the lookup, while `file_name` and `parent` ignore it.
    let home: PathBuf = home.components().collect();
    let mut missing = Vec::new();
    let mut existing = home.as_path();
    let real = loop {
        match fs::symlink_metadata(existing) {
            Ok(_) => break fs::canonicalize(existing).ok()?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                missing.push(existing.file_name()?);
                existing = existing.parent()?;
            }
            Err(_) => return None,
        }
    };
    // `file_name` is a plain name, and `None` for a part that ends in `..`.
    let mut place = real;
    place.extend(missing.iter().rev());
    Some(place.join(FOLDER))
}

/// The app's home ([`crate::mods::app_dir`]). A test without a home of its
/// own (`HERDR_APP_HOME`) gets a fresh empty one, made once with `mkdtemp`
/// under the system's temporary folder, so no test reads the user's.
fn app_home() -> PathBuf {
    #[cfg(test)]
    if std::env::var_os("HERDR_APP_HOME").is_none_or(|home| home.is_empty()) {
        static HOME: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
        return HOME.get_or_init(scratch_home).clone();
    }
    crate::mods::app_dir()
}

/// A fresh folder from `mkdtemp`, for [`app_home`] in a test.
#[cfg(test)]
fn scratch_home() -> PathBuf {
    use std::os::unix::ffi::OsStrExt as _;
    let template = std::env::temp_dir().join("herdr-web-test-home-XXXXXX");
    let mut bytes = template.as_os_str().as_bytes().to_vec();
    bytes.push(0);
    // SAFETY: `bytes` is a writable, NUL-terminated template that lives
    // across the call; `mkdtemp` writes only inside it.
    let made = unsafe { libc::mkdtemp(bytes.as_mut_ptr().cast()) };
    assert!(!made.is_null(), "mkdtemp: {}", io::Error::last_os_error());
    bytes.pop();
    PathBuf::from(std::ffi::OsStr::from_bytes(&bytes))
}

/// Opens the app's profile folder for the engine that starts now. `None`,
/// and Servo keeps nothing between runs, when it is refused or taken. A
/// test has a profile only in a home of its own (`HERDR_APP_HOME`), never
/// in the user's.
pub(super) fn open() -> Option<Profile> {
    if cfg!(test) && std::env::var_os("HERDR_APP_HOME").is_none_or(|home| home.is_empty()) {
        return None;
    }
    let opened = open_in(&crate::mods::app_dir());
    if let Err(error) = &opened {
        static LOGGED: AtomicBool = AtomicBool::new(false);
        if !LOGGED.swap(true, Ordering::Relaxed) {
            tracing::warn!(%error, "Web pages keep no cookies or site data between runs");
        }
    }
    opened.ok()
}

/// Opens [`FOLDER`] in `home`; a second open in this process shares the
/// first one's lock.
fn open_in(home: &Path) -> Result<Profile, Refused> {
    if !home.is_absolute() {
        return Err(Refused::NoHome);
    }
    let dir = home.join(FOLDER);
    let mut holds = holds();
    if let Some(hold) = holds.iter_mut().find(|hold| hold.dir == dir) {
        hold.users += 1;
        return Ok(Profile(dir));
    }
    let lock = take(&dir)?;
    holds.push(Hold {
        dir: dir.clone(),
        _lock: lock,
        users: 1,
    });
    Ok(Profile(dir))
}

/// Makes `dir` if it is missing, checks it, and takes its lock.
fn take(dir: &Path) -> Result<fs::File, Refused> {
    // A file in the folder's place is found below.
    if let Err(error) = fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        && error.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(error.into());
    }
    let meta = fs::symlink_metadata(dir)?;
    if !meta.file_type().is_dir() {
        return Err(Refused::NotFolder);
    }
    // SAFETY: `geteuid` reads the process's user and cannot fail.
    if meta.uid() != unsafe { libc::geteuid() } {
        return Err(Refused::NotOwned);
    }
    if meta.mode() & 0o022 != 0 {
        return Err(Refused::Writable);
    }
    if meta.mode() & 0o777 != 0o700 {
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(dir.join(LOCK))?;
    // SAFETY: the descriptor is open for as long as `lock` lives.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let error = io::Error::last_os_error();
        return Err(if error.raw_os_error() == Some(libc::EWOULDBLOCK) {
            Refused::InUse
        } else {
            error.into()
        });
    }
    Ok(lock)
}

/// Whether another open file of `dir`'s lock could take it now, as another
/// process's engine would: false while an engine holds it.
#[cfg(test)]
pub(crate) fn lock_free(dir: &Path) -> bool {
    let Ok(file) = fs::File::open(dir.join(LOCK)) else {
        return true;
    };
    // SAFETY: the descriptor is open for as long as `file` lives; the lock
    // goes with it.
    unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) == 0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A home of its own under the system's temporary folder, removed when
    /// it drops.
    struct Home(PathBuf);

    impl Home {
        fn new(name: &str) -> Self {
            let home = std::env::temp_dir()
                .join(format!("herdr-web-profile-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&home);
            Self(home)
        }

        fn profile(&self) -> PathBuf {
            self.0.join(FOLDER)
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn the_profiles_place_is_known_before_the_home_exists() {
        let home = Home::new("intended");
        let missing = home.0.join("not/yet/home");
        let real = fs::canonicalize(std::env::temp_dir()).unwrap();
        let name = home.0.file_name().unwrap();
        assert_eq!(
            intended(&missing),
            Some(real.join(name).join("not/yet/home").join(FOLDER))
        );
        for unknown in [
            PathBuf::from("relative/home"),
            home.0.join("missing/../home"),
        ] {
            assert_eq!(intended(&unknown), None, "{}", unknown.display());
        }
        // A dangling symlink exists, so its target's place is not known.
        fs::create_dir_all(&home.0).unwrap();
        std::os::unix::fs::symlink(home.0.join("later"), home.0.join("link")).unwrap();
        assert_eq!(intended(&home.0.join("link")), None);
        assert_eq!(intended(&home.0.join("link/home")), None);
        // A trailing `/` or `/.` follows the link in a lookup.
        let spelled = home.0.join("link").into_os_string();
        for suffix in ["/", "/."] {
            let mut link = spelled.clone();
            link.push(suffix);
            assert_eq!(intended(Path::new(&link)), None, "{suffix}");
        }
        let mut absent = missing.into_os_string();
        absent.push("/");
        assert_eq!(
            intended(Path::new(&absent)),
            Some(real.join(name).join("not/yet/home").join(FOLDER))
        );
    }

    #[test]
    fn the_folder_is_made_private_and_locked_and_shared_in_the_process() {
        let home = Home::new("made");
        assert!(!home.0.exists());
        let first = open_in(&home.0).unwrap();
        let meta = fs::symlink_metadata(home.profile()).unwrap();
        assert!(meta.is_dir());
        assert_eq!(meta.mode() & 0o777, 0o700);
        assert!(
            !lock_free(&home.profile()),
            "another process finds it taken"
        );
        // A second open of this process shares the lock.
        let second = open_in(&home.0).unwrap();
        assert_eq!(first.dir(), second.dir());
        drop(first);
        assert!(!lock_free(&home.profile()), "one engine still holds it");
        drop(second);
        assert!(lock_free(&home.profile()), "the last hold gave it up");
    }

    #[test]
    fn a_folder_another_process_holds_is_not_used() {
        let home = Home::new("taken");
        fs::create_dir_all(home.profile()).unwrap();
        fs::set_permissions(home.profile(), fs::Permissions::from_mode(0o700)).unwrap();
        let other = fs::File::create(home.profile().join(LOCK)).unwrap();
        // SAFETY: `other` stays open while it holds the lock.
        assert_eq!(
            unsafe { libc::flock(other.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) },
            0
        );
        assert!(matches!(open_in(&home.0), Err(Refused::InUse)));
        drop(other);
        assert!(open_in(&home.0).is_ok());
    }

    #[test]
    fn a_folder_others_may_write_or_a_link_is_refused() {
        let home = Home::new("refused");
        fs::create_dir_all(home.profile()).unwrap();
        fs::set_permissions(home.profile(), fs::Permissions::from_mode(0o777)).unwrap();
        assert!(matches!(open_in(&home.0), Err(Refused::Writable)));
        fs::remove_dir(home.profile()).unwrap();
        fs::create_dir(home.0.join("elsewhere")).unwrap();
        std::os::unix::fs::symlink(home.0.join("elsewhere"), home.profile()).unwrap();
        assert!(matches!(open_in(&home.0), Err(Refused::NotFolder)));
        fs::remove_file(home.profile()).unwrap();
        fs::write(home.profile(), "").unwrap();
        assert!(matches!(open_in(&home.0), Err(Refused::NotFolder)));
        // One others could only read is closed to them.
        fs::remove_file(home.profile()).unwrap();
        fs::create_dir(home.profile()).unwrap();
        fs::set_permissions(home.profile(), fs::Permissions::from_mode(0o755)).unwrap();
        let profile = open_in(&home.0).unwrap();
        let mode = fs::symlink_metadata(home.profile()).unwrap().mode();
        assert_eq!(mode & 0o777, 0o700);
        drop(profile);
        assert!(matches!(
            open_in(Path::new("relative")),
            Err(Refused::NoHome)
        ));
    }
}
