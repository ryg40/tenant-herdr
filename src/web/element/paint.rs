//! Drawing a page: the GPUI element that lays out, takes the page's latest
//! frame and paints it as an image.
//!
//! Per frame: the engine reads the surface back (one copy, `glReadPixels`)
//! and swaps red and blue in place; the BGRA buffer moves into the mailbox,
//! out of it, and into a `RenderImage` without a copy; GPUI copies it once
//! more into its atlas upload. A page holds at most two images here (the
//! shown one and, until the paint that shows the next, that next one), one
//! frame in its mailbox, and its atlas tiles, which GPUI frees once no scene
//! of the last two uses them.
//!
//! Rule (A2): no image longer than [`MAX_IMAGE_SIDE`] on a side is offered
//! to the window's atlas, from the first image of each page. The atlas makes
//! a texture of at most the device's largest side for a new image and keeps
//! it when the image does not fit (`WgpuAtlasTextures::allocate`,
//! `vendor/gpui-pre-wgpu`), with no image key to free it by, so a failed
//! offer would cost a texture for the window's life. GPUI does not tell an
//! element the device's largest side, so the bound is the smallest one a
//! device may have. A page whose element is longer is drawn at a lower
//! scale ([`fit`]): Servo lays it out at the element's size in points, and
//! GPUI scales its image up. An image the atlas still refuses is dropped and
//! never offered again; the shown image stays.
use super::{
    input::{self, Shown as Target},
    mount::Mount,
    owner::Owner,
    state::{Layout, WebState},
};
use crate::web::{
    Error,
    engine::{Frame, Size},
};
use gpui::{
    AnyElement, App, Bounds, Corners, Element, ElementId, GlobalElementId, Hitbox, HitboxBehavior,
    InspectorElementId, InteractiveElement as _, IntoElement, LayoutId, Pixels, Refineable as _,
    RenderImage, Style, StyleRefinement, Styled as _, Window, px, size,
};
use std::sync::Arc;

/// The longest side of a page's image, in device pixels: the smallest
/// largest 2D texture side a device that GPUI runs on may have. GPUI asks
/// wgpu for the adapter's own side (`downlevel_defaults().using_resolution`,
/// `vendor/gpui-pre-wgpu/src/wgpu_context.rs`), and wgpu's floor for it is
/// 2048 (`Limits::downlevel_defaults().max_texture_dimension_2d`,
/// wgpu-types 29.0.4 `limits.rs`): the minimum of GL ES 3.0; Vulkan's is
/// 4096.
pub const MAX_IMAGE_SIDE: u32 = 2048;

/// An image with the scale it was drawn at.
struct Shown {
    image: Arc<RenderImage>,
    scale: f32,
}

/// The images of one page.
#[derive(Default)]
pub(super) struct Images {
    current: Option<Shown>,
    /// A frame's image that no paint showed yet.
    next: Option<Shown>,
    /// Replaced images, for the paint to drop from the atlas.
    retired: Vec<Arc<RenderImage>>,
}

impl Images {
    /// Makes `frame` the next image to paint. Whether it was taken: a frame
    /// whose buffer does not match its size, or that is longer than
    /// [`MAX_IMAGE_SIDE`], is dropped and never reaches the atlas.
    pub(super) fn offer(&mut self, frame: Frame) -> bool {
        if frame.width.max(frame.height) > MAX_IMAGE_SIDE {
            return false;
        }
        let Some(buffer) = image::RgbaImage::from_raw(frame.width, frame.height, frame.bgra) else {
            return false;
        };
        let image = Arc::new(RenderImage::new(smallvec::smallvec![image::Frame::new(
            buffer
        )]));
        // A next image no paint showed was never in the atlas.
        self.next = Some(Shown {
            image,
            scale: frame.scale,
        });
        true
    }

    /// Paints the next image if there is one, else the current one, with
    /// `paint`. An image `paint` fails is dropped and the current one shows
    /// instead; the error is returned.
    pub(super) fn paint(
        &mut self,
        mut paint: impl FnMut(&Arc<RenderImage>, f32) -> anyhow::Result<()>,
    ) -> Option<Error> {
        let mut failed = None;
        if let Some(next) = self.next.take() {
            if paint(&next.image, next.scale).is_ok() {
                if let Some(old) = self.current.replace(next) {
                    self.retired.push(old.image);
                }
                return None;
            }
            failed = Some(self.failed(&next));
        }
        if let Some(current) = &self.current
            && paint(&current.image, current.scale).is_err()
        {
            // An image that painted before and fails now (another device):
            // it is not tried again either.
            let current = self.current.take();
            if let Some(current) = current {
                failed = Some(self.failed(&current));
                self.retired.push(current.image);
            }
        }
        failed
    }

    fn failed(&self, image: &Shown) -> Error {
        let size = image.image.size(0);
        Error::Image {
            width: size.width.0.max(0) as u32,
            height: size.height.0.max(0) as u32,
        }
    }

    /// The image shown now: its size in device pixels and the scale it was
    /// drawn at.
    pub(super) fn shown(&self) -> Option<(u32, u32, f32)> {
        self.current.as_ref().map(|shown| {
            let pixels = shown.image.size(0);
            (
                pixels.width.0.max(0) as u32,
                pixels.height.0.max(0) as u32,
                shown.scale,
            )
        })
    }

    /// The replaced images, for the paint to drop from the atlas.
    pub(super) fn retire(&mut self) -> Vec<Arc<RenderImage>> {
        std::mem::take(&mut self.retired)
    }

    /// Every image, for an owner's end.
    pub(super) fn into_all(self) -> Vec<Arc<RenderImage>> {
        let mut all = self.retired;
        all.extend(self.current.map(|shown| shown.image));
        all
    }

    #[cfg(test)]
    pub(super) fn held(&self) -> usize {
        usize::from(self.current.is_some()) + usize::from(self.next.is_some()) + self.retired.len()
    }

    #[cfg(test)]
    pub(super) fn has_current(&self) -> bool {
        self.current.is_some()
    }
}

/// The element that a `Web(page)` description becomes.
pub(super) struct WebElement {
    state: WebState,
    style: StyleRefinement,
    /// The description node's id: the mount's identity.
    id: ElementId,
    owner: Option<Owner>,
    /// Whether this element's mount shows the page in this draw.
    active: bool,
}

impl WebElement {
    /// Fills its parent unless the mod's style says otherwise.
    pub(super) fn new(
        state: WebState,
        style: StyleRefinement,
        id: ElementId,
        owner: Option<Owner>,
    ) -> Self {
        let mut full = StyleRefinement::default().size_full();
        full.refine(&style);
        Self {
            state,
            style: full,
            id,
            owner,
            active: false,
        }
    }
}

impl IntoElement for WebElement {
    type Element = Self;

    fn into_element(self) -> Self::Element {
        self
    }
}

/// What a mount that shows the page keeps from its prepaint to its paint:
/// where it takes the pointer, and the element that puts its focus in
/// GPUI's tab order.
pub(super) struct Active {
    hitbox: Hitbox,
    focus: AnyElement,
}

impl Element for WebElement {
    type RequestLayoutState = ();
    type PrepaintState = Option<Active>;

    fn id(&self) -> Option<ElementId> {
        Some(self.id.clone())
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        let mut style = Style::default();
        style.refine(&self.style);
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        global_id: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> Option<Active> {
        let global_id = global_id?;
        let state = self.state.clone();
        self.active = window.with_element_state::<Mount, _>(global_id, |mount, window| {
            // Rule (A3): a mount belongs to one page. When the element at
            // this id shows another page, the old mount ends (its focus,
            // its visibility, its count) and a new one starts.
            let mount = match mount {
                Some(mount) if mount.shows(&state) => mount,
                other => {
                    drop(other);
                    Mount::new(&state)
                }
            };
            (state.claim(&mount, window, cx), mount)
        });
        if !self.active {
            return None;
        }
        // Rule (B5): the page's keyboard follows the focus of a tracked
        // element, which GPUI puts in its tab order; its subscriptions
        // belong to this window.
        let handle = self.state.focus_handle(cx);
        self.state.bind_focus(window, cx);
        let mut focus = gpui::div()
            .size_full()
            .track_focus(&handle)
            .into_any_element();
        focus.layout_as_root(bounds.size.into(), window, cx);
        focus.prepaint_at(bounds.origin, window, cx);
        let (width, height, scale) = fit(
            device(bounds.size, window.scale_factor()),
            window.scale_factor(),
        );
        self.state.place(
            Layout {
                width,
                height,
                scale,
            },
            self.owner.as_ref(),
            window,
            cx,
        );
        Some(Active {
            hitbox: window.insert_hitbox(bounds, HitboxBehavior::Normal),
            focus,
        })
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        active: &mut Option<Active>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let Some(Active { hitbox, mut focus }) = active.take().filter(|_| self.active) else {
            return;
        };
        // First, so the page's own listeners run before its mouse-down
        // focus listener, which then sees the default prevented.
        focus.paint(window, cx);
        let mut context = gpui::KeyContext::default();
        context.add(input::CONTEXT);
        window.set_key_context(context);
        self.state.listen_keys(window);
        let frame = self.state.take();
        let mut images = self.state.images();
        if let Some(frame) = frame {
            images.offer(frame);
        }
        // The image fills its device pixels at the scale it was drawn at; a
        // frame of an older size or scale, until the next one comes, keeps
        // its own size at the element's corner.
        let failed = images.paint(|image, scale| {
            let pixels = image.size(0);
            let drawn = size(
                px(pixels.width.0 as f32 / scale),
                px(pixels.height.0 as f32 / scale),
            );
            let image_bounds = Bounds::new(bounds.origin, drawn);
            window.paint_image(
                bounds,
                image_bounds,
                Corners::default(),
                image.clone(),
                0,
                false,
            )
        });
        for old in images.retire() {
            let _ = window.drop_image(old);
        }
        let shown = images.shown().map(|(width, height, scale)| Target {
            area: Bounds::new(
                bounds.origin,
                size(px(width as f32 / scale), px(height as f32 / scale)),
            )
            .intersect(&bounds),
            scale,
        });
        drop(images);
        // The input handler while the page asks for an input method,
        // placed at the scale the image shows at.
        let scale = shown
            .as_ref()
            .map_or(window.scale_factor(), |shown| shown.scale);
        self.state.listen_ime(bounds.origin, scale, window, cx);
        self.state.listen_pointer(&hitbox, bounds, shown, window);
        window.set_cursor_style(self.state.cursor(), &hitbox);
        #[cfg(test)]
        self.state.0.area.set(Some(bounds));
        if let Some(error) = failed {
            self.state.fail(&error);
            self.state.schedule(window);
        }
    }
}

impl WebState {
    /// The active mount was laid out at `layout`, in the view being drawn:
    /// a native page is asked of the owner, else resized and shown again
    /// if it was hidden.
    pub(super) fn place(
        &self,
        layout: Layout,
        owner: Option<&Owner>,
        window: &mut Window,
        cx: &mut App,
    ) {
        self.0.window.set(Some(window.window_handle()));
        self.0.view.set(Some(window.current_view()));
        if let Some(owner) = owner {
            *self.0.script.borrow_mut() = Some(owner.view.clone());
        }
        let size = match Size::new(layout.width, layout.height) {
            Ok(size) => size,
            Err(error) => {
                self.report(&error, window);
                return;
            }
        };
        self.0.layout.set(Some(layout));
        self.settle_release();
        if self.0.page.borrow().is_some() {
            self.update(size, layout.scale, window);
            return;
        }
        let Some(owner) = owner else {
            self.report(&Error::NoOwner, window);
            return;
        };
        if self.refused_for(layout, owner.copy) {
            return;
        }
        self.ask_owner(owner, window, cx);
        if self.0.stale.get() {
            self.schedule(window);
        }
    }

    fn update(&self, size: Size, scale: f32, window: &mut Window) {
        let failed = {
            let page = self.0.page.borrow();
            let Some(page) = page.as_deref() else {
                return;
            };
            let mut failed = page.resize(size, scale).err();
            if self.0.hidden.get() {
                match page.show() {
                    Ok(()) => self.0.hidden.set(false),
                    Err(error) => failed = Some(error),
                }
            }
            failed
        };
        if let Some(error) = failed {
            self.report(&error, window);
        }
    }

    /// Keeps `error` and, if the mod's view has not seen it, shows it at the
    /// next frame.
    fn report(&self, error: &Error, window: &mut Window) {
        self.fail(error);
        if self.0.stale.get() {
            self.schedule(window);
        }
    }
}

/// `length` in device pixels at `scale`, rounded, at least 1 by 1.
pub(super) fn device(length: gpui::Size<Pixels>, scale: f32) -> (u32, u32) {
    let side = |length: Pixels| {
        let pixels = (f32::from(length) * scale).round();
        if pixels.is_finite() && pixels >= 1.0 {
            // Saturating: a side above u32::MAX is refused as too large.
            pixels as u32
        } else {
            1
        }
    };
    (side(length.width), side(length.height))
}

/// The page's device size and scale for an element of `element` device
/// pixels at `scale`: as they are when the longest side is at most
/// [`MAX_IMAGE_SIDE`], else both brought down by the same factor, so the
/// page keeps the element's size in points and its shape (A2).
pub(super) fn fit(element: (u32, u32), scale: f32) -> (u32, u32, f32) {
    let longest = element.0.max(element.1);
    if longest <= MAX_IMAGE_SIDE {
        return (element.0, element.1, scale);
    }
    let side = |side: u32| {
        ((u64::from(side) * u64::from(MAX_IMAGE_SIDE)) / u64::from(longest)).max(1) as u32
    };
    let factor = MAX_IMAGE_SIDE as f32 / longest as f32;
    (side(element.0), side(element.1), scale * factor)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::engine::PageId;

    fn frame(width: u32, height: u32) -> Frame {
        Frame {
            page: PageId::next(),
            width,
            height,
            scale: 1.0,
            generation: 0,
            bgra: vec![0; (width * height * 4) as usize],
        }
    }

    #[test]
    fn a_page_holds_one_image_however_many_frames_it_shows() {
        let mut images = Images::default();
        for _ in 0..100 {
            assert!(images.offer(frame(4, 3)));
            assert!(images.paint(|_, _| Ok(())).is_none());
            let retired = images.retire();
            // The replaced image leaves; only this paint's caller held it.
            assert!(retired.iter().all(|image| Arc::strong_count(image) == 1));
            assert_eq!(images.held(), 1);
        }
    }

    #[test]
    fn a_frame_whose_buffer_does_not_match_its_size_is_dropped() {
        let mut images = Images::default();
        let mut broken = frame(4, 3);
        broken.bgra.pop();
        assert!(!images.offer(broken));
        assert_eq!(images.held(), 0);
    }

    #[test]
    fn a_failed_image_is_never_tried_again_and_the_shown_one_stays() {
        let mut tries = 0;
        let mut images = Images::default();
        images.offer(frame(80, 40));
        assert!(images.paint(|_, _| Ok(())).is_none());
        images.offer(frame(90, 50));
        let error = images
            .paint(|image, _| {
                tries += 1;
                if image.size(0).width.0 == 90 {
                    Err(anyhow::anyhow!("failed to allocate"))
                } else {
                    Ok(())
                }
            })
            .expect("the image failed");
        assert!(matches!(
            error,
            Error::Image {
                width: 90,
                height: 50
            }
        ));
        assert!(images.has_current(), "the image that painted stays");
        assert_eq!(images.shown(), Some((80, 40, 1.0)));
        for _ in 0..100 {
            assert!(images.paint(|_, _| Ok(())).is_none());
        }
        assert_eq!(
            tries, 2,
            "the failed image was tried once, the shown one after it"
        );
    }

    #[test]
    fn no_image_above_the_cap_is_offered_also_for_a_new_page_in_the_window() {
        // Two pages of one window: the cap holds from each one's first image.
        for _ in 0..2 {
            let mut images = Images::default();
            let mut offered = Vec::new();
            for (width, height) in [
                (MAX_IMAGE_SIDE + 1, 10),
                (10, MAX_IMAGE_SIDE + 1),
                (MAX_IMAGE_SIDE, 10),
            ] {
                images.offer(frame(width, height));
                images.paint(|image, _| {
                    let side = image.size(0);
                    offered.push(side.width.0.max(side.height.0) as u32);
                    Ok(())
                });
            }
            assert_eq!(
                offered,
                vec![MAX_IMAGE_SIDE],
                "only the image at the cap reached the atlas"
            );
        }
    }

    #[test]
    fn device_pixels_round_stay_at_least_one_and_fit_the_cap() {
        let length = |width: f32, height: f32| size(px(width), px(height));
        assert_eq!(device(length(100.4, 50.6), 2.0), (201, 101));
        assert_eq!(device(length(0.0, 0.2), 1.0), (1, 1));
        assert_eq!(fit((100, 50), 2.0), (100, 50, 2.0));
        // A wide, short element: drawn at a lower scale, the same points.
        let (width, height, scale) = fit((5120, 400), 2.0);
        assert_eq!((width, height), (MAX_IMAGE_SIDE, 160));
        assert_eq!(scale, 0.8);
        assert_eq!(
            width as f32 / scale,
            2560.0,
            "the element's width in points"
        );
    }
}
