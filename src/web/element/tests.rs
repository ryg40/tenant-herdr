//! The catalog the element registers, and a probe of the latest page state
//! for the render tests (`src/mods/render_tests.rs`).
use super::*;
use crate::web::engine::{Engine, Frame};

#[test]
fn the_catalog_declares_the_page_and_the_element() {
    let catalog = catalog();
    assert_eq!(catalog.module_specifier(), Some(DEFAULT_COMPONENT_MODULE));
    let types = gpui_shell::type_declarations(&catalog);
    for name in [
        "export function WebPage(url: string, folder?: string): WebPage;",
        "navigate(url: string): boolean",
        "canGoBack(): boolean",
        "error(): string | null",
        "refused(): { kind: \"navigation\" | \"new-window\"; scheme: string; count: number } | null",
    ] {
        assert!(types.contains(name), "{name} is missing from:\n{types}");
    }
    assert!(types.contains("Web"), "{types}");
}

/// The latest page state made on this thread, as a render test sees it.
pub(crate) struct Probe(WebState);

impl Probe {
    pub(crate) fn latest() -> Option<Self> {
        WebState::latest().map(Self)
    }

    /// The live page states made on this thread, the oldest first.
    pub(crate) fn made() -> Vec<Self> {
        WebState::made().into_iter().map(Self).collect()
    }

    /// The native page's focus slot: its epoch and whether it has the
    /// keyboard.
    pub(crate) fn focus(&self) -> Option<(u64, bool)> {
        self.0
            .page()
            .as_deref()
            .map(crate::web::engine::Page::keyboard)
    }

    /// The page's mounts.
    pub(crate) fn mounts(&self) -> usize {
        self.0.0.mounts.count()
    }

    /// The page element's focus handle, once it was laid out.
    pub(crate) fn focus_handle(&self) -> Option<gpui::FocusHandle> {
        self.0.0.focus.borrow().clone()
    }

    /// Hands the native page a frame of the size it asked for.
    pub(crate) fn deliver_wanted(&self) -> bool {
        self.wanted()
            .is_some_and(|(width, height, _)| self.deliver(width, height))
    }

    /// Hands the native page a frame as the engine would; whether there is
    /// a page.
    pub(crate) fn deliver(&self, width: u32, height: u32) -> bool {
        let page = self.0.page();
        let Some(page) = page.as_deref() else {
            return false;
        };
        let (_, _, scale, generation) = page.wanted();
        page.deliver(Frame {
            page: page.id(),
            width,
            height,
            scale,
            generation,
            bgra: vec![255; (width * height * 4) as usize],
        });
        true
    }

    /// Reports a title as Servo would.
    pub(crate) fn report_title(&self, title: &str) {
        if let Some(page) = self.0.page().as_deref() {
            page.report_title(title);
        }
    }

    /// The device size and scale the element asked for.
    pub(crate) fn wanted(&self) -> Option<(u32, u32, f32)> {
        self.0.page().as_deref().map(|page| {
            let (width, height, scale, _) = page.wanted();
            (width, height, scale)
        })
    }

    /// Whether a native page exists, and whether it is shown.
    pub(crate) fn shown(&self) -> Option<bool> {
        self.0
            .page()
            .as_deref()
            .map(crate::web::engine::Page::shown)
    }

    pub(crate) fn images_held(&self) -> usize {
        self.0.images().held()
    }

    pub(crate) fn has_image(&self) -> bool {
        self.0.images().has_current()
    }

    /// The frames all paints on this thread took.
    pub(crate) fn takes() -> usize {
        state::TAKES.with(std::cell::Cell::get)
    }

    /// The middle of the element, as it last painted.
    pub(crate) fn center(&self) -> Option<gpui::Point<gpui::Pixels>> {
        self.0.0.area.get().map(|area| area.center())
    }

    /// The element's bounds, as it last painted.
    pub(crate) fn area(&self) -> Option<gpui::Bounds<gpui::Pixels>> {
        self.0.0.area.get()
    }

    /// Whether the page was told it has the keyboard.
    pub(crate) fn has_keyboard(&self) -> bool {
        self.0.has_keyboard()
    }

    /// Whether a move waits in the page's pointer slot, and the wheel sum.
    pub(crate) fn waiting(&self) -> (bool, Option<f64>) {
        self.0
            .page()
            .as_deref()
            .map_or((false, None), crate::web::engine::Page::waiting)
    }

    /// The page asks for an input method, as Servo's request
    /// reaches the engine's delegate.
    pub(crate) fn ask_input_method(&self, serial: u64) {
        let field = servo::DeviceIntRect::new(
            servo::DeviceIntPoint::new(0, 0),
            servo::DeviceIntPoint::new(150, 30),
        );
        if let Some(page) = self.0.page().as_deref() {
            page.ask_input_method(serial, field);
        }
    }

    /// Whether the mod can read a refusal through `page.error()`.
    pub(crate) fn has_error(&self) -> bool {
        self.0.error().is_some()
    }

    /// The element's input handler, as GPUI's platform calls it.
    pub(crate) fn input_handler(&self) -> impl gpui::InputHandler {
        self.0.input_handler(self.area().unwrap_or_default())
    }

    /// The input the page queued since the last look, as text.
    pub(crate) fn inputs() -> Vec<String> {
        Engine::inert_inputs()
    }

    /// The input queued since the last look, as the engine's thread routes
    /// it to Servo, and what Servo then holds.
    pub(crate) fn route() -> crate::web::engine::Routed {
        Engine::inert_route()
    }

    /// Fills the engine's queue, so that the next command is refused.
    pub(crate) fn fill(&self) {
        if let Some(page) = self.0.page().as_deref() {
            while page.navigate("about:blank").is_ok() {}
        }
    }

    /// The inert engine drops the closed pages, as its thread would; then
    /// the pages and pixels it still holds.
    pub(crate) fn engine_turn() -> (usize, u64) {
        Engine::inert_turn();
        Engine::inert_held()
    }
}

/// A view that shows a `Web` element no mod copy owns.
struct Unowned(WebState);

impl gpui::Render for Unowned {
    fn render(
        &mut self,
        _: &mut gpui::Window,
        _: &mut gpui::Context<Self>,
    ) -> impl gpui::IntoElement {
        use gpui::{ParentElement as _, Styled as _};
        let element = paint::WebElement::new(
            self.0.clone(),
            gpui::StyleRefinement::default(),
            gpui::ElementId::Name("web".into()),
            None,
        );
        gpui::div().size_full().child(element)
    }
}

#[gpui::test]
fn an_element_no_mod_copy_owns_makes_no_page(cx: &mut gpui::TestAppContext) {
    let state = WebState::new("about:blank");
    let window = cx.add_window(|_, _| Unowned(state.clone()));
    let mut context = gpui::VisualTestContext::from_window(window.into(), cx);
    context.update(|window, cx| window.draw(cx).clear(cx));
    context.run_until_parked();
    assert!(state.page().is_none());
    assert_eq!(
        state.error().as_deref(),
        Some(crate::web::Error::NoOwner.to_string().as_str())
    );
    assert_eq!(Engine::inert_held(), (0, 0), "no engine page was asked for");
}

mod rules;
