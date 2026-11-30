//! HERDR-FORK: the component catalog that mods import from
//! `gpui-component`. With the `servo` feature on Linux, the `web` element
//! (`WebPage`, `Web`; see `src/web/element.rs`); else the empty catalog, so
//! an import from `gpui-component` fails as for any module the app lacks.

pub fn catalog() -> gpui_shell::FrozenComponentRegistry {
    #[cfg(all(target_os = "linux", feature = "servo"))]
    {
        crate::web::element::catalog()
    }
    #[cfg(not(all(target_os = "linux", feature = "servo")))]
    {
        gpui_shell::FrozenComponentRegistry::default()
    }
}
