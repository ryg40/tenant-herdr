//! Who gets a key while a page may have the keyboard: the one place that
//! says it.
//!
//! Rule: the bindings the user configured (`keys.json`: its `global`
//! section is the window's `Herdr` key context, `mod:<name>` the copy's,
//! see `src/keys.rs`) win over the page; every other key goes to the page
//! that has the keyboard; no key goes to both.
//!
//! GPUI makes that order (`dispatch_key_event` in `vendor/gpui-pre/src/
//! window.rs`): it matches a keystroke against the bindings of the focused
//! element's path first, and only a keystroke that no binding matched, or
//! whose action declined it (`cx.propagate()`), reaches the element's key
//! listeners, where the page takes it. So no key the page gets has a
//! binding that wants it, and a key the page did not handle has nothing to
//! fall through to: Servo's handled answer for a key (`InputEventResult`)
//! arrives after GPUI finished the key and is not used for keys.
//!
//! Two of the mod root's own bindings are not the user's: Tab and
//! Shift+Tab, which move the focus between a mod's controls (`ShellRoot`,
//! `vendor/gpui-kit/crates/shell/src/root.rs`). The element's key context
//! (`Web`) switches them off for a page with the keyboard
//! ([`super::super::element`]'s bindings), as the earlier implementation's page
//! takes Tab: the page moves its own focus. A configured binding still leaves the page,
//! as `pane.go` (Alt+H/J/K/L, Alt+arrows) and `tab.next` (Ctrl+Tab) do.
//!
//! This order also holds for the clipboard and composition. While the
//! element's input handler is registered, a key the page took never comes
//! as composed text too, and composed text never comes as a key: the one
//! receiver for each character is [`super::ime`]'s rule. With a page with
//! the keyboard, `defaults/keys.json`'s clipboard keys (`ctrl-shift-c`
//! and `ctrl-insert`, `terminal.copy`; `ctrl-shift-v` and `shift-insert`,
//! `terminal.paste`; `ctrl-v`, `terminal.paste_image`) are in its `terminal`
//! section, the `Terminal` context (`src/keys.rs`), which no page's focus
//! path has: each reaches the page as a key, and no terminal action runs.
//! The page's own paste, copy and cut keys are Servo's: Ctrl+V, Ctrl+C and
//! Ctrl+X with Ctrl alone held (`editing_action_from_keyboard_event` at
//! 1879c93b matches the modifiers exactly), the only keys that give the
//! page a clipboard grant (`crate::web::engine::clipboard`). So
//! Ctrl+Shift+C and Ctrl+Shift+V are plain keys to the page, and
//! Ctrl+Insert and Shift+Insert do nothing with the clipboard: Servo maps
//! no Insert key to it. A user's binding of Ctrl+V, Ctrl+C or Ctrl+X in the
//! `global` section or the mod's own takes the key first, and the page gets
//! neither the key nor a grant. The render test
//! `each_character_reaches_one_receiver_with_the_input_handler_registered`
//! (`src/mods/render_tests/web/text.rs`) checks this through GPUI's
//! dispatch, the `Terminal` context's `ctrl-v` among its rows.
//!
//! The render tests check this order through GPUI's own dispatch
//! (`src/mods/render_tests.rs`): `a_configured_binding_wins_over_the_page_and_tab_stays_in_it`,
//! `an_app_shortcut_takes_the_down_and_the_page_gets_no_up` and
//! `a_users_own_tab_binding_wins_over_the_page` (a binding takes it),
//! `a_click_gives_the_page_the_keyboard_and_its_keys` (the page takes the
//! rest), `tab_from_a_sibling_reaches_the_page` (no key before the page has
//! the keyboard). A declining binding (`cx.propagate()`) is GPUI's path, not
//! tested here.

/// What a binding on the focused path does with a keystroke.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Binding {
    /// No binding matches it.
    None,
    /// A binding matches and its action handles it.
    #[allow(
        dead_code,
        reason = "GPUI settles it before the element's listener runs; it names a case of the rule"
    )]
    Takes,
    /// A binding matches and its action declines it, as `terminal.copy`
    /// does with nothing selected.
    #[allow(
        dead_code,
        reason = "GPUI settles it before the element's listener runs; it names a case of the rule"
    )]
    Declines,
}

/// Who gets the keystroke.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Route {
    App,
    Page,
    /// The page does not have the keyboard and no binding wants the key:
    /// whatever else listens on the path gets it.
    Elsewhere,
}

/// The order, as GPUI runs it with the element's listeners.
pub fn route(binding: Binding, page_has_keyboard: bool) -> Route {
    match (binding, page_has_keyboard) {
        (Binding::Takes, _) => Route::App,
        (Binding::None | Binding::Declines, true) => Route::Page,
        (Binding::None | Binding::Declines, false) => Route::Elsewhere,
    }
}
