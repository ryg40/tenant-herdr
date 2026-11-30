//! Servo, the web engine of the `servo` cargo feature (Linux only). Only a
//! build with the feature compiles this module (`main.rs`). It sets up TLS,
//! names the Servo it links, and runs the engine ([`engine`]); the `web`
//! element for mods comes later.

mod context;
mod driver;
pub mod element;
pub mod engine;
mod error;
mod events;
pub mod input;
mod mailbox;
mod notify;
mod policy;
mod profile;

pub use error::Error;

/// The Servo commit that `Cargo.toml` pins, read from its `servo = {` line
/// when this compiles, so `--version` cannot name another one.
const SERVO_REV: &str = servo_rev(include_bytes!("../../Cargo.toml"));

/// The 40-digit `rev` in the inline table of the line that starts with
/// `servo = {`. A comment (`# servo = {`), another entry, or text after the
/// table's `}` does not count. Not a TOML parser: the build stops when the
/// line is missing or there are two, when the table does not close on the
/// line, and when its rev is missing, doubled, short or not hexadecimal.
const fn servo_rev(manifest: &[u8]) -> &str {
    let Some(line) = find(manifest, 0, b"\nservo = {", false) else {
        panic!("Cargo.toml has no line that starts with `servo = {{`");
    };
    if find(manifest, line + 1, b"\nservo = {", false).is_some() {
        panic!("Cargo.toml has two lines that start with `servo = {{`");
    }
    let Some(close) = find(manifest, line + 1, b"}", true) else {
        panic!("the servo line of Cargo.toml does not close its table");
    };
    let Some(at) = find(manifest, line + 1, b"rev = \"", true) else {
        panic!("the servo line of Cargo.toml has no rev");
    };
    if at > close {
        panic!("the servo line of Cargo.toml has no rev in its table");
    }
    if let Some(second) = find(manifest, at + 1, b"rev = \"", true)
        && second < close
    {
        panic!("the servo line of Cargo.toml has two revs");
    }
    let (_, rest) = manifest.split_at(at + 7);
    assert!(
        rest.len() > 40 && rest[40] == b'"',
        "the servo rev in Cargo.toml is not 40 characters"
    );
    let (rev, _) = rest.split_at(40);
    let mut i = 0;
    while i < 40 {
        assert!(
            rev[i].is_ascii_hexdigit(),
            "the servo rev in Cargo.toml is not hexadecimal"
        );
        i += 1;
    }
    match core::str::from_utf8(rev) {
        Ok(rev) => rev,
        Err(_) => panic!("the servo rev in Cargo.toml is not text"),
    }
}

/// Where `needle` starts in `haystack` at `from` or later. With `one_line`,
/// the search ends at the end of the line of `from`.
const fn find(haystack: &[u8], from: usize, needle: &[u8], one_line: bool) -> Option<usize> {
    let mut start = from;
    while start + needle.len() <= haystack.len() {
        let mut i = 0;
        while i < needle.len() && haystack[start + i] == needle[i] {
            i += 1;
        }
        if i == needle.len() {
            return Some(start);
        }
        if one_line && haystack[start] == b'\n' {
            return None;
        }
        start += 1;
    }
    None
}

/// Makes `ring` the TLS provider of the process. Servo's network code turns
/// on rustls' `aws-lc-rs` and gpui-pre-reqwest turns on `ring`; with both
/// built in, rustls picks neither, and the first TLS client, Servo's or the
/// app's own, panics. Call it first in `main`. A second call keeps the first
/// provider.
pub fn install_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// `servo <version> <commit>`, for `--version`. The version comes from
/// Servo's own user agent string, so this runs Servo code: a build that
/// prints it links Servo.
pub fn version() -> String {
    let agent = servo::UserAgentPlatform::default().to_user_agent_string();
    let version = agent
        .split_whitespace()
        .find_map(|word| word.strip_prefix("Servo/"))
        .unwrap_or("unknown");
    format!("servo {version} {}", &SERVO_REV[..8])
}
