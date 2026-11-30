# Release notices

`THIRD-PARTY-NOTICES` ships with every release beside `LICENSE`. It includes Cargo licenses for the resolved graph on every platform (including build/dev dependencies), plus the native code, fonts and icons in `inventory.json`. Unused optional packages left in Cargo.lock are not linked into the app.

Install [cargo-about](https://github.com/EmbarkStudios/cargo-about) 0.9.3 and [Bun](https://bun.sh), then run:

<!-- HERDR-FORK: cargo-about 0.9.3 builds its binary only with the `cli` feature; without it, `cargo install` builds the library alone. -->
```sh
cargo install --locked cargo-about --version 0.9.3 --features cli
just notices
```

`CARGO_ABOUT` can point to a separately installed cargo-about binary. Generation uses the locked graph and full upstream license texts. Review warnings and the diff, especially copyright notices. Don't add blanket license overrides to get a dependency through.

`cargo test --locked --test notices` checks that the notices match Cargo.lock and the recorded inputs, and contain every inventoried license in full. New dependencies fail that check until the notices are regenerated. New bundled components also need an inventory entry and their exact upstream notices. The lockfile fingerprint covers each third-party package's name, version, source and checksum, including vendored path packages, but excludes workspace packages. The manifest fingerprint also excludes `[package].version`, so release version bumps don't invalidate notices. This is a freshness check, not a substitute for reviewing licenses.

The copies here come from the sources pinned in `inventory.json`. simdutf's embedded version is 9.0.0 even though Ghostty's Zig package wrapper still says 5.2.8; its TH-derived CPU detection notice is included too. Highway's Apache and BSD notices are both retained. uucode's own license and both nested licenses are included. Zig's MIT license and musl's copyright file cover the bundled Zig runtime and its musl-derived math routines, as well as builds that contain musl itself. The released Linux app uses the system glibc. The core is downloaded separately and ships its own notices.

Cargo-about covers the vendored GPUI crates as part of the Cargo graph. The separate native inventory covers Ghostty's VT build, not the unrelated libraries used only by Ghostty's full desktop app.

<!-- HERDR-FORK: the servo feature. -->
This fork's `just notices` runs cargo-about with `--all-features`, so the notices also cover a build with the Linux `servo` feature: the Servo, stylo and mozjs crates through Cargo, and through `inventory.json` FreeType (the copy `freetype-sys` 0.20.1 builds when pkg-config finds no FreeType 2.13 or later, with its zlib and the FTL credit line), HarfBuzz (bundled by `harfbuzz-sys`) and SpiderMonkey (the prebuilt static library of `mozjs_sys`). The SpiderMonkey entry lists the parts found in that library with `ar t` and `nm`, and `SpiderMonkey-file-notices.txt` copies the notices in the headers of the files it compiles (trailing spaces removed). ICU4C's license is not in the `mozjs_sys` crate and comes from unicode-org/icu at the commit in `intl/icu/GIT-INFO`.
