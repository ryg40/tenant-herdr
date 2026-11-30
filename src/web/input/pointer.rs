//! The pointer over a page: GPUI's places, buttons and wheel turns as
//! Servo's, and the slot that coalesces moves and wheel turns. Ported from
//! an earlier implementation.
//!
//! Places are device pixels of the page's surface, from the element's
//! corner: `(position - origin) * scale`, `scale` being the window's
//! device pixels per point, at which the page is drawn. Servo takes a
//! `WebViewPoint::Device` as it is (`as_device_point`, Servo's
//! `components/shared/embedder/lib.rs`) and applies the page's zoom itself
//! in its hit test, so the zoom is applied once, by Servo, and not here.
//!
//! No click count goes to Servo: it counts clicks and double clicks itself
//! from the presses it gets (`increment_click_count` in Servo's
//! `document_event_handler.rs`).
use gpui::{Pixels, Point, ScrollDelta};
use servo::{DevicePoint, Modifiers, MouseButton, WheelDelta, WheelMode};

/// Points one line of a wheel scrolls, for mice that count lines:
/// the earlier implementation's, which a browser's line height is near.
pub const LINE: f32 = 38.0;

/// The most device pixels the wheel turns that wait for the engine may add
/// up to, each way. A turn beyond is cut there; no page scrolls further in
/// one turn of the engine.
pub const MAX_WHEEL: f64 = 100_000.0;

/// The farthest a place may be from the page's corner, in device pixels,
/// each way: twice the longest page side. A place beyond is brought there.
pub const MAX_POINT: f32 = 2.0 * crate::web::engine::MAX_SIDE as f32;

/// `position` in the page's device pixels, the page drawn at `origin`.
/// Rule: a place is finite and within [`MAX_POINT`] of the corner each way;
/// one that is not a number is the corner.
pub fn device(position: Point<Pixels>, origin: Point<Pixels>, scale: f32) -> DevicePoint {
    let side = |length: Pixels| {
        let pixels = f32::from(length) * scale;
        if pixels.is_nan() {
            0.0
        } else {
            pixels.clamp(-MAX_POINT, MAX_POINT)
        }
    };
    DevicePoint::new(side(position.x - origin.x), side(position.y - origin.y))
}

pub fn button(button: gpui::MouseButton) -> MouseButton {
    match button {
        gpui::MouseButton::Left => MouseButton::Primary,
        gpui::MouseButton::Right => MouseButton::Secondary,
        gpui::MouseButton::Middle => MouseButton::Auxiliary,
        gpui::MouseButton::Navigate(gpui::NavigationDirection::Back) => MouseButton::Back,
        gpui::MouseButton::Navigate(gpui::NavigationDirection::Forward) => MouseButton::Forward,
    }
}

/// A wheel turn in device pixels: a line is [`LINE`] points. GPUI's sign
/// is Servo's: a positive `y` scrolls up.
pub fn wheel(delta: ScrollDelta, scale: f32) -> WheelDelta {
    let (x, y) = match delta {
        ScrollDelta::Pixels(delta) => (f32::from(delta.x), f32::from(delta.y)),
        ScrollDelta::Lines(delta) => (delta.x * LINE, delta.y * LINE),
    };
    WheelDelta {
        x: f64::from(x * scale),
        y: f64::from(y * scale),
        z: 0.0,
        mode: WheelMode::DeltaPixel,
    }
}

/// The latest place the pointer moved to, the keys held with it, the
/// modifier keys the app owned as it came (for `held`), and the focus epoch
/// it was sent in.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Moved {
    pub point: DevicePoint,
    pub held: Option<Modifiers>,
    pub owned: Modifiers,
    pub epoch: u64,
}

/// Wheel turns that wait for the engine: their sum, the latest place, the
/// keys held with the latest and the modifier keys the app owned as it came,
/// and the focus epoch they were sent in.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Wheel {
    pub delta: WheelDelta,
    pub point: DevicePoint,
    pub held: Option<Modifiers>,
    pub owned: Modifiers,
    pub epoch: u64,
}

/// The pointer's input for a page that waits for the engine. Rule: however
/// fast the pointer moves or the wheel turns, a page has one place and one
/// wheel sum waiting, not a queue: the latest move wins, wheel turns of one
/// focus epoch add. A focus change discards what waits from before it, the
/// keys held with a move or a wheel turn included. Rule (F2, review 10 C):
/// the keys held and the modifier keys the app owned with them stay one
/// pair: a sample replaces both.
#[derive(Default, Debug)]
pub struct Waiting {
    moved: Option<Moved>,
    wheel: Option<Wheel>,
}

impl Waiting {
    /// The pointer moved to `point`, with `held` and `owned`. Whether
    /// nothing waited before, so the engine needs a wake.
    pub fn move_to(
        &mut self,
        point: DevicePoint,
        held: Option<Modifiers>,
        owned: Modifiers,
        epoch: u64,
    ) -> bool {
        let was_empty = self.is_empty();
        self.moved = Some(Moved {
            point,
            held,
            owned,
            epoch,
        });
        was_empty
    }

    /// The wheel turned by `delta` at `point`. Whether nothing waited
    /// before.
    pub fn turn(
        &mut self,
        delta: WheelDelta,
        point: DevicePoint,
        held: Option<Modifiers>,
        owned: Modifiers,
        epoch: u64,
    ) -> bool {
        let was_empty = self.is_empty();
        let add = |sum: f64, turn: f64| (sum + turn).clamp(-MAX_WHEEL, MAX_WHEEL);
        let sum = match self.wheel.filter(|waiting| waiting.epoch == epoch) {
            Some(waiting) => WheelDelta {
                x: add(waiting.delta.x, delta.x),
                y: add(waiting.delta.y, delta.y),
                z: add(waiting.delta.z, delta.z),
                mode: WheelMode::DeltaPixel,
            },
            None => WheelDelta {
                x: add(0.0, delta.x),
                y: add(0.0, delta.y),
                z: add(0.0, delta.z),
                mode: WheelMode::DeltaPixel,
            },
        };
        self.wheel = Some(Wheel {
            delta: sum,
            point,
            held,
            owned,
            epoch,
        });
        was_empty
    }

    /// What waits, the move first: the order the engine sends them in.
    pub fn take(&mut self) -> (Option<Moved>, Option<Wheel>) {
        (self.moved.take(), self.wheel.take())
    }

    /// Drops what waits from before focus epoch `epoch`.
    pub fn discard_before(&mut self, epoch: u64) {
        self.moved = self.moved.filter(|moved| moved.epoch >= epoch);
        self.wheel = self.wheel.filter(|wheel| wheel.epoch >= epoch);
    }

    /// Whether a move waits, and the wheel sum that waits, for the tests.
    #[cfg(test)]
    pub fn peek(&self) -> (bool, Option<f64>) {
        (self.moved.is_some(), self.wheel.map(|wheel| wheel.delta.y))
    }

    fn is_empty(&self) -> bool {
        self.moved.is_none() && self.wheel.is_none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{point, px};
    use servo::WebViewPoint;

    #[test]
    fn a_place_is_device_pixels_from_the_corner_at_scale_one_and_two() {
        let origin = point(px(100.0), px(40.0));
        let at = point(px(110.5), px(50.0));
        assert_eq!(device(at, origin, 1.0), DevicePoint::new(10.5, 10.0));
        assert_eq!(device(at, origin, 2.0), DevicePoint::new(21.0, 20.0));
        // Left of and above the corner: outside the page, as Servo sees it.
        assert_eq!(
            device(point(px(90.0), px(30.0)), origin, 2.0),
            DevicePoint::new(-20.0, -20.0)
        );
        // Far away or not a number: within the bound, or the corner.
        let far = device(point(px(1.0e30), px(f32::NAN)), origin, 2.0);
        assert_eq!(far, DevicePoint::new(MAX_POINT, 0.0));
    }

    #[test]
    fn the_zoom_is_servos_and_applied_once() {
        // A device place reaches the hit test as it is, whatever the CSS
        // scale (device scale times zoom) Servo converts with.
        let place = device(point(px(30.0), px(20.0)), point(px(10.0), px(10.0)), 2.0);
        for zoom in [0.5, 1.0, 3.0] {
            let css = euclid::Scale::new(2.0 * zoom);
            assert_eq!(WebViewPoint::Device(place).as_device_point(css), place);
        }
    }

    #[test]
    fn a_wheel_line_is_38_points_in_device_pixels() {
        let lines = wheel(ScrollDelta::Lines(point(0.0, -1.0)), 2.0);
        assert_eq!(
            (lines.x, lines.y, lines.mode),
            (0.0, -76.0, WheelMode::DeltaPixel)
        );
        let pixels = wheel(ScrollDelta::Pixels(point(px(3.0), px(-12.5))), 1.0);
        assert_eq!((pixels.x, pixels.y), (3.0, -12.5));
        let pixels = wheel(ScrollDelta::Pixels(point(px(3.0), px(-12.5))), 2.0);
        assert_eq!((pixels.x, pixels.y), (6.0, -25.0));
    }

    #[test]
    fn moves_coalesce_to_the_latest_and_wheel_turns_add() {
        let mut waiting = Waiting::default();
        let owned = Modifiers::empty();
        assert!(
            waiting.move_to(DevicePoint::new(1.0, 1.0), None, owned, 0),
            "the first one wakes the engine"
        );
        for x in 2..1000 {
            assert!(
                !waiting.move_to(DevicePoint::new(x as f32, 1.0), None, owned, 0),
                "later ones wait with it"
            );
        }
        let line = wheel(ScrollDelta::Lines(point(0.0, -1.0)), 1.0);
        for _ in 0..3 {
            waiting.turn(line, DevicePoint::new(5.0, 5.0), None, owned, 0);
        }
        let (moved, turned) = waiting.take();
        assert_eq!(
            moved.map(|moved| moved.point),
            Some(DevicePoint::new(999.0, 1.0))
        );
        let turned = turned.expect("the wheel waited");
        assert_eq!(turned.delta.y, -3.0 * f64::from(LINE));
        assert_eq!(turned.point, DevicePoint::new(5.0, 5.0));
        assert_eq!(waiting.take(), (None, None), "taken once");
    }

    #[test]
    fn the_wheel_sum_is_bounded() {
        let mut waiting = Waiting::default();
        let owned = Modifiers::empty();
        let huge = WheelDelta {
            x: 0.0,
            y: 1.0e9,
            z: 0.0,
            mode: WheelMode::DeltaPixel,
        };
        waiting.turn(huge, DevicePoint::new(0.0, 0.0), None, owned, 0);
        waiting.turn(huge, DevicePoint::new(0.0, 0.0), None, owned, 0);
        assert_eq!(waiting.take().1.map(|wheel| wheel.delta.y), Some(MAX_WHEEL));
    }

    #[test]
    fn a_focus_change_discards_what_waits_from_before_it() {
        let mut waiting = Waiting::default();
        let line = wheel(ScrollDelta::Lines(point(0.0, -1.0)), 1.0);
        let (ctrl, none) = (Some(Modifiers::CONTROL), Modifiers::empty());
        waiting.turn(line, DevicePoint::new(1.0, 1.0), ctrl, Modifiers::SHIFT, 1);
        // A turn of a later epoch does not add to the older sum or its keys,
        // nor keep the modifier keys the app owned with them (review 10 C):
        // its own held keys come with its own owned modifiers.
        waiting.turn(line, DevicePoint::new(1.0, 1.0), ctrl, none, 2);
        let turned = waiting.take().1.expect("the later turn waits");
        assert_eq!(
            (turned.delta.y, turned.held, turned.owned, turned.epoch),
            (line.y, ctrl, none, 2)
        );
        waiting.move_to(DevicePoint::new(2.0, 2.0), None, none, 1);
        waiting.turn(line, DevicePoint::new(1.0, 1.0), ctrl, none, 1);
        waiting.discard_before(2);
        assert_eq!(waiting.take(), (None, None));
    }

    #[test]
    fn each_gpui_button_is_one_of_servos() {
        use gpui::NavigationDirection::{Back, Forward};
        let pairs = [
            (gpui::MouseButton::Left, MouseButton::Primary),
            (gpui::MouseButton::Right, MouseButton::Secondary),
            (gpui::MouseButton::Middle, MouseButton::Auxiliary),
            (gpui::MouseButton::Navigate(Back), MouseButton::Back),
            (gpui::MouseButton::Navigate(Forward), MouseButton::Forward),
        ];
        for (gpui, servo) in pairs {
            assert_eq!(button(gpui), servo);
        }
    }
}
