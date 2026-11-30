//! The `web` element for mods: a page that Servo draws, in a mod's view.
//!
//! A mod imports two names from `gpui-component`:
//!
//! - `WebPage(url, folder?)` makes the page's retained state. It loads
//!   nothing until a `Web` element shows it. With `folder`, the page loads
//!   `file:` addresses inside that folder, for its whole life
//!   ([`crate::web::policy::Folder`]); without one, none. Actions: `navigate(url)`, `back()`,
//!   `forward()`, `reload()`, `zoom(factor)`, each returning whether it
//!   worked. Reads: `url()`, `title()`, `loading()`, `canGoBack()`,
//!   `canGoForward()`, `error()`, the last error as one line of at most
//!   [`state::MAX_ERROR`] bytes, and `refused()`, what the policy last
//!   refused of the page's own (`{ kind, scheme, count }`, kind
//!   `"navigation"` or `"new-window"`), or null. A refused action (the engine busy or gone, a size,
//!   zoom or count out of range, an address the policy or its bound
//!   refuses, a page not shown yet) returns false and sets that error; none
//!   panics and none is dropped without one. A change of a value the mod
//!   reads runs the mod's view again once, at the next frame.
//! - `Web(page)` is the element. It fills its parent unless the mod styles
//!   it. A page longer than [`paint::MAX_IMAGE_SIDE`] device pixels on a
//!   side is drawn at a lower scale and scaled up. It shows the page's
//!   latest frame, at most one new frame per frame callback GPUI grants
//!   ([`wake`]): normally a frame the platform asks for, also an offscreen
//!   drain such as a `shot`. A new frame repaints and runs no script. A `WebPage` shows in one
//!   `Web` element at a time ([`mount`]); a page no element shows is hidden
//!   and draws nothing.
//!
//! The native page is made when a mod copy first lays the element out, and
//! belongs to that copy: it closes when the copy closes, reloads, restarts
//! or its window closes, also when the script keeps the `WebPage` at module
//! level ([`owner`]). No engine starts before the first such layout, and
//! so no web profile is made before it (`crate::web::profile`): what sites
//! keep (cookies, storage) stays in `web-profile` of the app's home.
//!
//! Bounds: an address of at most [`crate::web::policy::MAX_DATA_ADDRESS`] bytes for `data:` and
//! [`crate::web::policy::MAX_ADDRESS`] for any other scheme, checked before anything of it is
//! kept; [`owner::MAX_STORED_ADDRESSES`] bytes of addresses kept by all pages;
//! [`owner::MAX_COPY_PAGES`] pages per mod copy and the engine's
//! [`crate::web::engine::MAX_PAGES`] in all.
//!
//! What the shell refuses before the page sees it, as a thrown JS error and
//! not as `false`, in two different checks:
//! - The constructor's schema: a `WebPage` address that is not a string. A
//!   string address over its bound does not throw: the page stays blank and
//!   `error()` says why.
//! - A method's payload (`component_data_from_js` in gpui-kit's
//!   `engine/quickjs/mod.rs`): an argument that is not plain data, a number
//!   that is not finite (a zoom of `NaN` or `Infinity`), or text over the
//!   shell's 1 MiB per call. Plain data of the wrong type reaches the page:
//!   `navigate(42)` returns false and sets the error.
//!
//! The page policy ([`crate::web::policy`]): a page loads `http:`,
//! `https:`, `data:` and `blob:` addresses, exact `about:blank` and
//! `about:srcdoc`, and `file:` only inside the page's folder; `navigate`
//! to any other address sets the error. A page's own navigation to a refused scheme, and a new window
//! it asks for (`window.open`, `target=_blank`), open nothing: no window
//! opens, a new window whose address the policy allows loads in the same
//! page, and a refusal sets the error and `refused()`. Nothing is
//! downloaded: Servo 1879c93b has no downloads.
//!
//! Input ([`input`]): a press on the page gives it the keyboard; it is in
//! the window's tab order. Keys no binding takes go to the page, presses,
//! moves and wheel turns over the image it shows go to the frontmost page
//! there, and the pointer takes the page's shape. Tab and Shift+Tab move
//! the focus inside the page unless the user bound them. With the
//! keyboard, a user leaves the page by a binding of the app: pane
//! navigation (`pane.go`), a new tab (`tab.new`), the palette
//! (`app.palette`). The reset key (`app.reset`) sets the user's layout and
//! keys aside: it is no way out of a page.
//!
//! Clipboard and composition: the page's paste key (Ctrl+V)
//! gives it one read of the app's clipboard, its copy and cut keys (Ctrl+C,
//! Ctrl+X) one change of it, text only and at most 1 MiB, each within
//! 5 seconds of the key and only while the page is shown, has the keyboard
//! and its window is the active one ([`clipboard`],
//! `crate::web::engine::clipboard`); every other read is refused and every
//! other write changes nothing. While the page has the keyboard and asks for
//! an input method (a focused text field), the element registers GPUI's
//! input handler ([`ime`]): an input method's composition, and a dead key's,
//! reach the field as Servo's composition events, the system's candidate
//! window at the field's area; each character has one receiver
//! (`crate::web::input::ime`). A focus loss, a hide, a reset and a
//! navigation the app starts end an open composition as it is; the page's
//! own dismissal of its input method and its own navigation end it with no
//! event. Limits: the candidate window stays at the field's area of the
//! last request (Servo sends no caret and no new area as the page scrolls);
//! the element refuses composed text over 1 MiB with an error and queues
//! the end of the composition. A full queue forces an input reset instead.
//!
//! Limits of the input ([`input`]):
//! - A modifier key that an app binding can take alone is the app's while
//!   it is held, when it went down alone or was held as the page got the
//!   keyboard. It can when a binding of its lone keystroke, or one that
//!   begins with it, exists in any context, switched off or not; any
//!   modifier can while a chord waits for its next key, and every modifier
//!   in a keymap of more than 1,024 bindings. So the page can lose a lone
//!   modifier even when no action of the app runs. Such a modifier that
//!   goes down while another modifier is held (Shift after an unbound
//!   Ctrl) is not the app's, and a click can carry it; GPUI then makes no
//!   lone keystroke of it either. The page gets the app's modifier only
//!   with a key's down and up (first delivery); Servo then holds it for
//!   the page until its release or the page's next pointer event, which
//!   takes it back first (already held), and the next key gives it again.
//!   No click, drag, wheel turn or hover sees it, and it never comes
//!   alone. The same holds for a release the engine makes itself (at a
//!   reset, a blur, a close, a resize or a navigation the app
//!   starts, or a new press while the page holds one) and for a pointer
//!   event sent as the page loses the keyboard: while a key's loan holds,
//!   the page sees the modifier go up before it. After such a release at a
//!   resize or a navigation, the key's up or a change of the keys held can
//!   give the modifier back to the page before its release (the loan). A
//!   key that GPUI held as a chord's key and replays comes without it,
//!   also when it went down with it and when it went up before the replay,
//!   unless the page holds it from an earlier key's loan: the replay keeps
//!   that. Of equal keystrokes in one chord (one key, the same modifiers)
//!   GPUI does not tell which it replays: a replay goes without the app's
//!   modifiers that the page did not hold as any of those not yet replayed
//!   went down, so it can lose a modifier that was the page's as its own
//!   key went down. Past the first four keys of a chord that are not a
//!   lone modifier, the element keeps one union for all its later keys:
//!   the app's modifiers held as each went down that the page did not hold,
//!   as they were then, whatever the keymap does later. Every later replay
//!   of that chord also goes without them, so a key can lose a modifier
//!   that was the page's as it went down. The
//!   choice is made as the modifier goes down or the page gets the
//!   keyboard: a binding added while it is held can take a press the page
//!   got too, one removed leaves it to neither. Every other modifier key
//!   reaches the page at once.
//! - Under a held Shift, GPUI's X11 and Wayland backends turn a vertical
//!   wheel turn into a horizontal one before the element sees it, so the
//!   page scrolls sideways; under the app's Shift its wheel event then says
//!   no Shift (`shiftKey` false). The element cannot tell the turn's axis
//!   back (X11 drops a horizontal part), and does not guess it.
//! - Key repeats go by a guess of the key that went down last, not by the
//!   physical key, on X11 and also on Wayland, which marks repeats. On X11
//!   GPUI marks no key repeat: a repeat of a key whose press the page did
//!   not get can reach it as a new press. After a binding moved the focus
//!   away before its key went up, or a chord's timeout replayed a key as an
//!   app action, the first new press of that key in a page, and its
//!   repeats, can be lost until a release of that key that the page sees;
//!   the next press works. GPUI matches a repeat against the app's bindings
//!   before the page hears it, so a binding can act on a repeat of a key
//!   the page got.
//! - One physical key whose name changes between its down and its up (a
//!   layout alias such as `;` and `.` on one key of French `fr(basic)`) can
//!   end the page's held keys and modifier keys at its up, not its presses;
//!   when the queue is full the page's input is reset instead, its presses
//!   too. When the new name is another key the page holds, that key's
//!   press ends instead, and this one at a later release. The up of a key
//!   GPUI holds in a chord, older than the chord's latest four keys, has
//!   the same outcome when no other check takes it: it can end the page's
//!   other held keys and modifier keys.
//! - A release that another element hides from the page ends the page's
//!   presses at its next pointer event at best, or at a reset (a focus
//!   change, a refused release) before it: with neither, the button stays
//!   held in Servo indefinitely, also for keys typed meanwhile. After the
//!   page saw another button's release, its next pointer event takes the
//!   pointer again, and taking it ends no press, so a release hidden before
//!   it can leave a button held through a wheel turn; a move that reports
//!   no button ends the presses then, and a release of the remaining
//!   button that the page sees ends that press. The element's record that it holds no
//!   pointer capture is its own, not proof that GPUI holds none. A hidden
//!   release of another button ends a drag early, and so does a move whose
//!   report of the buttons held is wrong (Wayland after a second button's
//!   release, X11's Back and Forward buttons, Wayland's move as the pointer
//!   enters).
//! - A release that ends a press the page cannot end itself (a hidden or a
//!   lost one, a reset) lands at the page's corner farthest from the press.
//!   On a page whose farthest corner is within Servo's click distance (a 1
//!   by 1 page has only the press point) it can still make a click.
//! - The engine attempts the release of a page's presses before a resize
//!   or a navigation the app starts. Before a resize it lands inside both
//!   the old and the new size, for the presses the engine still tracks as
//!   it applies the size; input it applied earlier in the same turn can end
//!   a press at a reset first, on the old size only. The size is the one
//!   the engine asked for, not the scene Servo hit-tests. A navigation the
//!   page starts itself, a page that has drawn nothing yet, and a release
//!   that lands outside the scene Servo still shows (after an enlargement
//!   whose scene is not drawn yet) get no release Servo takes: Servo can
//!   then keep the button pressed until a later matching release reaches
//!   it.
//! - Cost (review 9). A press reads GPUI's list of the hitboxes under the
//!   pointer once for each page whose image is under it, up to the first
//!   hitbox that blocks the pointer, with no cap of the element's own;
//!   GPUI reads the same list for hover. While a page is shown (its focus
//!   bound to a window), each keystroke of any window makes GPUI copy its
//!   key context stack once more, for the element's keystroke interceptor,
//!   also when no page has the keyboard; GPUI builds that stack once per
//!   keystroke already.
mod clipboard;
mod ime;
mod input;
mod mount;
mod owner;
mod paint;
mod state;
mod wake;

use gpui::{AnyElement, IntoElement as _, Window};
use gpui_shell::{
    ArgumentDescriptor, ArgumentSchema, COMPONENT_REGISTRY_API_VERSION, ComponentArgument,
    ComponentDataValue, ComponentDescriptor, ComponentMaterializer, ComponentPayload,
    ComponentRegistry, ConstructorDescriptor, DEFAULT_COMPONENT_MODULE, FrozenComponentRegistry,
    MaterializeRequest, RegistryError, StateDescriptor, StateMethodDescriptor,
};
use state::WebState;
use std::sync::Arc;

/// The kind and export name of the page's retained state.
const PAGE: &str = "WebPage";

const PAGE_DOCS: &str = "A web page that a `Web` element shows; it belongs to the mod copy \
that first shows it. Loads http:, https:, data: (up to 1 MiB) and blob: addresses, exact \
about:blank and about:srcdoc; any other scheme is refused. `folder` (an existing folder inside \
the home folder or the app's home) lets it load file: addresses inside that folder, symlinks \
followed; without one it loads no file:. No window opens: a new window the page \
asks for loads in the same page when its address is allowed. Nothing is downloaded. Actions \
return whether they worked, and `error()` says why not; `refused()` names what the policy last \
refused of the page's own (kind \"navigation\" or \"new-window\", and the scheme). A change the page reports runs \
the view again. `WebPage` throws for an address that is not a string; an address over its bound \
leaves the page blank, with the error. A method throws, before the page sees the call, for an \
argument that is not plain data, a number that is not finite, or text over 1 MiB in one call; \
other plain data of the wrong type returns false, as `navigate(42)` does.";

const ELEMENT_DOCS: &str = "Shows a `WebPage`, filling its parent unless styled; one element \
shows a page at a time. A press gives the page the keyboard; keys no binding takes, presses, \
moves and wheel turns go to it, and Tab moves the focus inside it unless the user bound Tab. To \
leave the page with the keyboard, use an app binding: pane navigation (`pane.go`), a new tab \
(`tab.new`) or the palette (`app.palette`). The reset key is no way out: it sets the user's \
layout and keys aside. Ctrl+V pastes the app's clipboard into the page, Ctrl+C and Ctrl+X copy \
and cut from it, as text of at most 1 MiB, only right after the key and while the page is \
shown, has the keyboard and its window is active; no script of the page reads or writes the \
clipboard otherwise. An input method's or a dead key's composed text reaches a focused field of \
the page; a focus loss, a hide or a navigation ends an open composition as it is. Limits: a \
modifier key that an app binding can take alone (a binding in \
any context, switched off or not; any modifier while a chord waits; every modifier in a keymap of \
more than 1,024 bindings) is the app's while held when it went down alone or was held as the page \
got the keyboard; one pressed while another modifier is held (Shift after an unbound Ctrl) is \
not, and a click can carry it. The app's modifier reaches the page only with a key's down and up, \
and Servo holds it for the page until its release or the next pointer event; no click, drag, \
wheel turn or hover sees it, nor a release the engine makes itself (it goes up first; after one \
at a resize or a navigation, the key's up or a change of the keys held can give it back before \
its release), it never comes alone, and a key replayed after a chord comes without it unless the \
page holds it from an earlier key's loan (of equal keystrokes in one chord it comes without the \
app's modifiers that the page did not hold as any not yet replayed went down, and past a chord's \
first four keys that are not a lone modifier every later replay also comes without those of all \
its later keys, so it can lose one that was the page's); the choice is \
made as it goes down or the page gets the keyboard, so a binding added meanwhile can take a press \
the page got too, and one removed leaves it to neither. \
Under a held Shift, X11 and Wayland turn a vertical wheel turn sideways before the page gets it: \
under the app's Shift the page scrolls sideways with no Shift on the event. Repeats follow the \
key that went down last, not the physical key, on X11 and Wayland; on X11, which marks no repeat, \
a repeat can reach the page as a new press; after a binding moved the focus away or a chord's \
timeout ran a key as an app action, the first press of that key and its repeats can be lost until \
a release of it the page sees; an app binding can act on a repeat of the page's key. A key whose \
name changes between its down and its up (a layout alias) can release the page's held keys, or \
another held key; the up of a key GPUI held in a chord before the chord's latest four keys can \
release the page's held keys too, when nothing else takes it; with a full queue the page's input \
is reset, its presses too. A release another element hides ends the page's presses at its next \
pointer event at best, or at a reset: with neither the button stays held, also for keys typed \
meanwhile; after the page saw another button's release, the next pointer event takes the pointer \
back, and taking it ends no press; the rest of that event can end one, for example a move that \
reports no button, or a release of the remaining button the page sees; a hidden release of another \
button, or a wrong report of the buttons on a move, ends a drag early. A release that ends a \
press the page cannot end lands at its corner farthest from the press; on a tiny page it can still \
click. Before a resize the app \
starts, the engine attempts the release of the presses it still tracks, inside the old and the \
new size, but input it applied earlier in the same turn can end a press at a reset first, on the \
old size only; when the page navigates itself during a press, has drawn nothing yet, or that \
release misses the scene Servo still shows, the press can stay held until a later matching \
release reaches it. Cost: a press reads GPUI's list of the hitboxes under the pointer once for \
each page whose image is there, up to the first that blocks it, with no cap of its own (GPUI \
reads it for hover too); while a page is shown, each keystroke of any window makes GPUI copy its \
key context stack once more, also when no page has the keyboard.";

/// The catalog a mod imports `WebPage` and `Web` from (`gpui-component`).
/// A registration that fails is a bug of this file: it is logged, and mods
/// get the empty catalog, as in a build without the `servo` feature.
pub fn catalog() -> FrozenComponentRegistry {
    build().unwrap_or_else(|error| {
        tracing::error!(?error, "The web element could not be registered");
        FrozenComponentRegistry::default()
    })
}

fn build() -> Result<FrozenComponentRegistry, RegistryError> {
    let mut registry =
        ComponentRegistry::new(COMPONENT_REGISTRY_API_VERSION, DEFAULT_COMPONENT_MODULE)?
            // The page's key context, bound at the shell's init (`input::bindings`).
            .with_initializer(|cx| cx.bind_keys(input::bindings()));
    registry.register_state(
        StateDescriptor::new(
            PAGE,
            PAGE,
            vec![
                ArgumentDescriptor::new("url", ArgumentSchema::String),
                ArgumentDescriptor::new(
                    "folder",
                    ArgumentSchema::Optional(Box::new(ArgumentSchema::String)),
                ),
            ],
            |arguments, _, _| {
                let folder = match arguments.get(1) {
                    Some(ComponentArgument::Optional(Some(folder))) => match &**folder {
                        ComponentArgument::String(folder) => Some(folder.as_str()),
                        _ => return Err("a WebPage's folder is a path".into()),
                    },
                    _ => None,
                };
                match arguments.first() {
                    Some(ComponentArgument::String(url)) => {
                        Ok(Box::new(WebState::open(url, folder)))
                    }
                    // The shell checks the argument against its schema first.
                    _ => Err("WebPage takes the page's address".into()),
                }
            },
        )
        .with_documentation(PAGE_DOCS)
        .with_methods(methods()),
    )?;
    registry.register(
        ComponentDescriptor::new("Web", Arc::new(Materializer))
            .with_constructors(vec![ConstructorDescriptor::new(
                "Web",
                vec![ArgumentDescriptor::new(
                    "page",
                    ArgumentSchema::Entity(PAGE),
                )],
                |arguments| {
                    arguments
                        .first()
                        .cloned()
                        .map(ComponentPayload::new)
                        .ok_or_else(|| "Web takes a WebPage".into())
                },
            )])
            .with_documentation(ELEMENT_DOCS),
    )?;
    registry.freeze()
}

/// A state method's answer.
type Answer = anyhow::Result<ComponentDataValue>;

fn yes_no(value: bool) -> Answer {
    Ok(ComponentDataValue::Boolean(value))
}

fn text(value: Option<Arc<str>>) -> Answer {
    Ok(value.map_or(ComponentDataValue::Null, |text| {
        ComponentDataValue::String(text.as_ref().to_owned())
    }))
}

/// An action's answer; what it changed shows at the next frame.
fn acted(page: &WebState, worked: bool, window: &mut Window) -> Answer {
    page.acted(window);
    yes_no(worked)
}

fn methods() -> Vec<StateMethodDescriptor> {
    let action = |name, signature, act: fn(&WebState) -> bool| {
        StateMethodDescriptor::new::<WebState>(name, signature, move |page, _, window, _| {
            acted(page, act(page), window)
        })
    };
    let read = |name, signature, read: fn(&WebState) -> Answer| {
        StateMethodDescriptor::new::<WebState>(name, signature, move |page, _, _, _| read(page))
            .with_readonly(true)
    };
    vec![
        StateMethodDescriptor::new::<WebState>(
            "navigate",
            "(url: string): boolean",
            |page, arguments, window, _| {
                let worked = match arguments.first() {
                    Some(ComponentDataValue::String(url)) => page.navigate(url),
                    _ => page.navigate(""),
                };
                acted(page, worked, window)
            },
        ),
        action("back", "(): boolean", WebState::back),
        action("forward", "(): boolean", WebState::forward),
        action("reload", "(): boolean", WebState::reload),
        StateMethodDescriptor::new::<WebState>(
            "zoom",
            "(factor: number): boolean",
            |page, arguments, window, _| {
                let factor = match arguments.first() {
                    Some(ComponentDataValue::Number(factor)) => *factor as f32,
                    _ => f32::NAN,
                };
                let worked = page.zoom(factor);
                acted(page, worked, window)
            },
        ),
        read("url", "(): string", |page| text(Some(page.url()))),
        read("title", "(): string | null", |page| text(page.title())),
        read("loading", "(): boolean", |page| yes_no(page.loading())),
        read("canGoBack", "(): boolean", |page| {
            yes_no(page.can_go_back())
        }),
        read("canGoForward", "(): boolean", |page| {
            yes_no(page.can_go_forward())
        }),
        read("error", "(): string | null", |page| text(page.error())),
        read(
            "refused",
            "(): { kind: \"navigation\" | \"new-window\"; scheme: string; count: number } | null",
            |page| {
                Ok(page
                    .refused()
                    .map_or(ComponentDataValue::Null, |(kind, scheme, count)| {
                        ComponentDataValue::Object(vec![
                            (
                                "kind".into(),
                                ComponentDataValue::String(kind.name().into()),
                            ),
                            (
                                "scheme".into(),
                                ComponentDataValue::String(scheme.to_string()),
                            ),
                            ("count".into(), ComponentDataValue::Number(count as f64)),
                        ])
                    }))
            },
        ),
    ]
}

/// Turns a `Web(page)` description into the element.
struct Materializer;

impl ComponentMaterializer for Materializer {
    fn materialize(&self, mut request: MaterializeRequest<'_>) -> anyhow::Result<AnyElement> {
        let page = request
            .payload()
            .downcast_ref::<ComponentArgument>()
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("Web takes a WebPage"))?;
        let state = request.with_state::<WebState, _>(&page, Clone::clone)?;
        let id = request.element_id().clone();
        // No owner where no mod copy renders the description (a check).
        let owner =
            request
                .app_effects()
                .ok()
                .zip(request.owner())
                .map(|(effects, (copy, view))| {
                    let replace: owner::Replace =
                        std::rc::Rc::new(move |key, revision, window, cx, install| {
                            effects.replace(key, revision, window, cx, install)
                        });
                    owner::Owner {
                        copy,
                        view,
                        replace,
                    }
                });
        let style = request.take_style();
        Ok(paint::WebElement::new(state, style, id, owner).into_any_element())
    }
}

#[cfg(test)]
pub(crate) mod tests;
