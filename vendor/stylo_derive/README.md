# stylo_derive (HERDR-FORK copy)

A copy of the `stylo_derive` crate (folder `style_derive`) of
[servo/stylo](https://github.com/servo/stylo) at commit
`53f67a4d1486efcd742ec3a700fa3f89f45fec7a`, the stylo that Servo `1879c93b`
uses. Licence: MPL-2.0, as in each file's header
(<https://mozilla.org/MPL/2.0/>). Only the `servo` feature of herdr-app
builds it, through `[patch."https://github.com/servo/stylo"]` in the root
`Cargo.toml`.

## Why

`#[derive(ToCss)]` on a `#[css(function)]` variant without fields expands to
`Ok(())?`. Rust infers the error type of that `Ok` only while one
`impl From<_> for std::fmt::Error` is visible. gpui-pre 0.3.8 and its
crates.io parts turn on `log`'s `kv_unstable_serde` feature, which links
`serde_fmt` and its second `From<_> for fmt::Error` impl. Stylo then fails
with 16 x `error[E0282]: type annotations needed`. The typed `Ok` builds
with and without `serde_fmt`.

## Changes against upstream

`to_css.rs`, three lines, each marked `HERDR-FORK:`:

| Line | Upstream | Here |
| --- | --- | --- |
| 158 | `return quote!(Ok(()));` | `return quote!(Ok::<(), std::fmt::Error>(()));` |
| 204 | `None => return quote! { Ok(()) },` | `None => return quote! { Ok::<(), std::fmt::Error>(()) },` |
| 246 | `Ok(())` | `Ok::<(), std::fmt::Error>(())` |

`Cargo.toml`: `version.workspace = true` is `version = "0.24.0"` (stylo's
workspace version), and `readme = "../README.md"` is removed, because the
copy is outside stylo's workspace. A comment marks it.

All other files are byte-for-byte upstream. This README is new.

## Remove it when

Stylo types the `Ok` itself, or herdr-app moves to a gpui-pre that does not
turn on `log/kv_unstable_serde` (0.3.10 does not). Then remove this folder,
its `exclude` entry and the `[patch."https://github.com/servo/stylo"]` table
in the root `Cargo.toml`.
