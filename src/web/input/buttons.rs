//! The mouse buttons Servo counts as pressed, and where a release that ends
//! a press goes.
//!
//! Servo keeps one set of pressed buttons for all its pages (its
//! constellation's `pressed_mouse_buttons`, Servo 1879c93b), and only a
//! button event it forwards changes the set. It forwards a button event
//! only after its hit test finds content of the page under the event's
//! place (`WebView::notify_input_event`, then
//! `dispatch_input_event_with_hit_testing`, which drops an empty result). So
//! a release outside the page never reaches the set, and every later event,
//! of any page, carries the button. Servo offers no cancel of a press:
//! `MouseLeftViewport` does not change the set, and a closed view does not
//! clear it.
//!
//! Rules:
//! - The engine records which page got each button's press, and the press
//!   ends on that page: at the release, wherever it is, and when the page
//!   loses the keyboard, its element leaves the window, or it closes.
//! - A release goes only to the page that got its press; a release without
//!   one is not delivered.
//! - While one page holds a button, another page's pointer input is not
//!   delivered, so it never carries that button; a press of another page
//!   ends the first page's press before it.
//! - The release that ends a press lands on the page's surface, so that
//!   Servo's hit test finds the page ([`release_point`]).
use crate::web::engine::PageId;
use servo::{DevicePoint, MouseButton};

/// The most buttons held at once. GPUI names five.
pub const MAX_BUTTONS: usize = 8;

/// Servo fires `click` at a release within this many CSS pixels per unit of
/// the page's device scale from its press
/// (`maybe_trigger_click_for_mouse_button_down_event` in Servo's
/// `document_event_handler.rs`: `10.0 * device_pixel_ratio`).
pub const CLICK_DISTANCE: f32 = 10.0;

/// The buttons Servo counts as pressed, as the engine follows them.
#[derive(Default)]
pub struct HeldButtons {
    /// The page that got the presses.
    owner: Option<PageId>,
    /// Each pressed button and where its press was, in device pixels.
    down: Vec<(MouseButton, DevicePoint)>,
}

impl HeldButtons {
    /// The presses to end before `page` presses `button`: every press of
    /// another page, and an earlier press of `button`, whose release no
    /// element saw.
    pub fn before_press(
        &mut self,
        page: PageId,
        button: MouseButton,
    ) -> Vec<(PageId, MouseButton, DevicePoint)> {
        let Some(owner) = self.owner else {
            return Vec::new();
        };
        let ended: Vec<(MouseButton, DevicePoint)> = if owner == page {
            let (ended, kept) = std::mem::take(&mut self.down)
                .into_iter()
                .partition(|(held, _)| *held == button);
            self.down = kept;
            ended
        } else {
            std::mem::take(&mut self.down)
        };
        if self.down.is_empty() {
            self.owner = None;
        }
        ended
            .into_iter()
            .map(|(button, point)| (owner, button, point))
            .collect()
    }

    /// Whether `page` may press another button: one never held is refused
    /// before delivery when [`MAX_BUTTONS`] are held.
    pub fn admits(&self, page: PageId) -> bool {
        self.owner != Some(page) || self.down.len() < MAX_BUTTONS
    }

    /// `page` got the press of `button` at `point`, after
    /// [`Self::before_press`].
    pub fn pressed(&mut self, page: PageId, button: MouseButton, point: DevicePoint) {
        self.owner = Some(page);
        self.down.push((button, point));
    }

    /// The press of `button` that a release of `page` ends: where it was,
    /// or none when `page` holds no such press.
    pub fn released(&mut self, page: PageId, button: MouseButton) -> Option<DevicePoint> {
        if self.owner != Some(page) {
            return None;
        }
        let at = self.down.iter().position(|(held, _)| *held == button)?;
        let (_, point) = self.down.remove(at);
        if self.down.is_empty() {
            self.owner = None;
        }
        Some(point)
    }

    /// Whether a page other than `page` holds a button.
    pub fn held_elsewhere(&self, page: PageId) -> bool {
        self.owner.is_some_and(|owner| owner != page)
    }

    /// The presses of `page` to end now, as it loses the keyboard, leaves
    /// the window or closes.
    pub fn release(&mut self, page: PageId) -> Vec<(MouseButton, DevicePoint)> {
        if self.owner != Some(page) {
            return Vec::new();
        }
        self.owner = None;
        std::mem::take(&mut self.down)
    }
}

/// The page's surface as the release point needs it: device pixels, the
/// device scale and the page's zoom.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Surface {
    pub width: u32,
    pub height: u32,
    pub scale: f32,
    pub zoom: f32,
}

/// Where the release that ends a press made at `down` goes, the pointer at
/// `at` if the window knows where. Rule: on the page's surface; at the
/// pointer when it is on the surface, else at the nearest place on the
/// surface, and when that place is within Servo's click distance of the
/// press, at the surface's corner farthest from the press. Limit: the
/// release still fires `mouseup` and `pointerup` at the content there, and
/// on a surface whose farthest corner is within the click distance it can
/// fire `click` there.
pub fn release_point(down: DevicePoint, at: Option<DevicePoint>, surface: Surface) -> DevicePoint {
    let right = surface.width.max(1) as f32 - 1.0;
    let bottom = surface.height.max(1) as f32 - 1.0;
    let on =
        |point: DevicePoint| (0.0..=right).contains(&point.x) && (0.0..=bottom).contains(&point.y);
    if let Some(at) = at.filter(|at| on(*at)) {
        return at;
    }
    let clamp = |point: DevicePoint| {
        let side = |value: f32, end: f32| {
            if value.is_nan() {
                0.0
            } else {
                value.clamp(0.0, end)
            }
        };
        DevicePoint::new(side(point.x, right), side(point.y, bottom))
    };
    let near = clamp(at.unwrap_or(down));
    // In device pixels: the distance is measured in CSS pixels, of which a
    // device pixel is 1 / (scale × zoom), against 10 × the device scale.
    // Squared with the zoom at least 1, this holds for a ratio with or
    // without the zoom.
    let unit = surface.scale * surface.zoom.max(1.0);
    let radius = CLICK_DISTANCE * unit * unit;
    let distance = |point: DevicePoint| (point - clamp(down)).length();
    if distance(near) > radius {
        return near;
    }
    let corners = [
        DevicePoint::new(0.0, 0.0),
        DevicePoint::new(right, 0.0),
        DevicePoint::new(0.0, bottom),
        DevicePoint::new(right, bottom),
    ];
    corners
        .into_iter()
        .max_by(|a, b| distance(*a).total_cmp(&distance(*b)))
        .unwrap_or(near)
}

/// The buttons Servo counts as pressed after `events`, by its
/// constellation's rule (`update_pressed_mouse_buttons` at the pin).
#[cfg(test)]
pub fn servo_pressed(events: &[servo::InputEvent]) -> Vec<MouseButton> {
    let mut pressed = Vec::new();
    for event in events {
        if let servo::InputEvent::MouseButton(button) = event {
            match button.action {
                servo::MouseButtonAction::Down => pressed.push(button.button),
                servo::MouseButtonAction::Up => pressed.retain(|held| *held != button.button),
            }
        }
    }
    pressed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn surface(width: u32, height: u32) -> Surface {
        Surface {
            width,
            height,
            scale: 1.0,
            zoom: 1.0,
        }
    }

    #[test]
    fn a_release_on_the_page_goes_where_the_pointer_is() {
        let down = DevicePoint::new(10.0, 10.0);
        let at = DevicePoint::new(12.0, 11.0);
        assert_eq!(release_point(down, Some(at), surface(400, 300)), at);
    }

    #[test]
    fn a_release_outside_lands_on_the_surface_out_of_click_distance() {
        let page = surface(400, 300);
        // Far from the press: the nearest place on the surface.
        let down = DevicePoint::new(10.0, 10.0);
        let at = DevicePoint::new(900.0, 150.0);
        assert_eq!(
            release_point(down, Some(at), page),
            DevicePoint::new(399.0, 150.0)
        );
        // Near the press: a place on the surface out of the click
        // distance, so no click fires there; also with no pointer place (a
        // blur, a close).
        let down = DevicePoint::new(395.0, 150.0);
        let on =
            |point: DevicePoint| (0.0..400.0).contains(&point.x) && (0.0..300.0).contains(&point.y);
        for at in [Some(DevicePoint::new(420.0, 150.0)), None] {
            let point = release_point(down, at, page);
            assert!(on(point), "{point:?} is on the page");
            assert!(
                (point - down).length() > CLICK_DISTANCE,
                "{point:?} is out of click distance"
            );
        }
    }

    #[test]
    fn the_click_distance_grows_with_scale_and_zoom() {
        let down = DevicePoint::new(0.0, 0.0);
        let at = Some(DevicePoint::new(-1.0, 30.0));
        // 30 device px from the press: out of reach at scale 1, in reach at 2.
        assert_eq!(
            release_point(down, at, surface(400, 300)),
            DevicePoint::new(0.0, 30.0)
        );
        let scaled = Surface {
            scale: 2.0,
            ..surface(400, 300)
        };
        assert_eq!(
            release_point(down, at, scaled),
            DevicePoint::new(399.0, 299.0)
        );
    }

    #[test]
    fn a_second_press_of_a_held_button_ends_the_first() {
        let page = PageId::next();
        let mut held = HeldButtons::default();
        held.pressed(page, MouseButton::Primary, DevicePoint::new(1.0, 1.0));
        held.pressed(page, MouseButton::Secondary, DevicePoint::new(2.0, 2.0));
        let ended = held.before_press(page, MouseButton::Primary);
        assert_eq!(
            ended,
            vec![(page, MouseButton::Primary, DevicePoint::new(1.0, 1.0))]
        );
        assert_eq!(
            held.released(page, MouseButton::Secondary),
            Some(DevicePoint::new(2.0, 2.0))
        );
        assert!(!held.held_elsewhere(PageId::next()));
    }
}
