//! Stand-in for `freetype-sys` 0.23, which Servo (the `servo` feature of
//! herdr-app) asks for.
//!
//! `zed-font-kit` links `freetype-sys` 0.20, and Cargo allows one crate with
//! `links = "freetype"` in a lock. This package has no `links` key of its
//! own: it hands Servo the 0.20 bindings, so one native FreeType serves both.
//! The default build does not use this package and keeps crates.io's
//! `freetype-sys` 0.20.1: the system FreeType when pkg-config finds 2.13 or
//! later, else the copy that 0.20.1 bundles.
//!
//! 0.23 adds `FT_Load_Sfnt_Table` and the `FT_SFNT_*` constants to the 0.20
//! API (0.20 has `FT_Sfnt_Tag` already). Nothing in the lock takes them from
//! `freetype-sys` (the `freetype` crate declares its own), so they are left
//! out: a crate that needs them fails to compile, it does not misbehave.
//! 0.23 also marks the twelve `FT_HAS_*` and `FT_IS_*` face-flag helpers
//! `unsafe`, as they read through the face pointer; this re-export keeps
//! 0.20's safe signatures, so a caller must pass a live face.
//!
//! The copy 0.20.1 bundles is built without PNG (`FT_CONFIG_OPTION_USE_PNG`
//! is off in its `ftoption.h`): with it, glyphs of PNG bitmap strikes, as in
//! common colour emoji fonts, fail to load. A system FreeType with PNG
//! avoids that.
//!
//! Empty on macOS and Windows, where nothing asks for FreeType.

#[cfg(not(any(target_os = "macos", windows)))]
pub use freetype_sys_020::*;
