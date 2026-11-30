#[test]
fn dragging_squeezed_layout_blocks_never_crashes() {
    in_own_process("squeezed_layout_drag");
}

#[gpui::test]
fn squeezed_layout_drag(cx: &mut gpui::TestAppContext) {
    use gpui::{point, px, size};
    use serde_json::json;
    if !running_alone("squeezed_layout_drag") { return; }
    let block = |id: &str, height: f32| json!({
        "id": id, "type": "block", "size": {"px": height}, "content": {"mod": "drag-probe"}
    });
    let layout = json!({"id": "root", "type": "row", "children": [
        {"id": "sidebar", "type": "column", "size": {"px": 268}, "resizable": false, "children": [
            block("brand", 46.0), block("button", 52.0),
            {"id": "lists", "type": "column", "divider": {"width": 1, "color": "border"}, "children": [
                block("heading", 34.0),
                {"id": "stack", "type": "stack", "children": [
                    {"id": "list", "type": "block", "content": {"mod": "drag-probe"}}
                ]},
                block("zero1", 0.0), block("zero2", 0.0), block("zero3", 0.0), block("zero4", 0.0), block("zero5", 0.0)
            ]},
            block("pendientes", 200.0), block("vistas", 46.0)
        ]}
    ]});
    let (view, cx) = open_window(cx, "drag-probe", "export default () => null;", layout.clone());
    for height in [800.0, 380.0, 344.0, 300.0] {
        cx.simulate_resize(size(px(900.0), px(height)));
        cx.update(|window, cx| window.draw(cx).clear(cx));
        view.update(cx, |this, _| {
            for (container, count) in [("sidebar", 4), ("lists", 6)] {
                for index in 0..count {
                    for y in [-2000.0, 0.0, 2000.0] {
                        this.chrome = serde_json::from_value(layout.clone()).unwrap();
                        let parent = this.chrome.find(container).unwrap();
                        let a = &parent.children()[index];
                        let b = &parent.children()[index + 1];
                        let bounds = this.bounds.borrow();
                        let total = f32::from(bounds[&a.id].size.height + bounds[&b.id].size.height) / super::settings::zoom();
                        drop(bounds);
                        let before = serde_json::to_value(parent).unwrap();
                        this.drag = Some(super::Drag { container: container.into(), index, axis: super::Axis::Column });
                        this.drag_to(point(px(100.0), px(y)));
                        let after = this.chrome.find(container).unwrap();
                        if container == "sidebar" || total <= 48.0 {
                            assert_eq!(serde_json::to_value(after).unwrap(), before, "{container}[{index}], height {height}");
                        } else {
                            for child in &after.children()[index..=index + 1] {
                                if let Some(super::Span::Px { px }) = child.size {
                                    assert!(px >= 0.0 && px <= total, "{}: {px} out of {total}", child.id);
                                }
                            }
                        }
                    }
                }
            }
            this.drag = None;
        });
    }
}

// HERDR-FORK: guards against an active layout drag surviving layout.switch into another layout.
#[test]
fn layout_switch_ends_active_drag_before_new_layout() {
    in_own_process("layout_switch_ends_drag");
}

#[gpui::test]
fn layout_switch_ends_drag(cx: &mut gpui::TestAppContext) {
    use gpui::{Modifiers, MouseButton, point, px, size};
    use serde_json::json;
    if !running_alone("layout_switch_ends_drag") { return; }
    let two_pane = |left_px: f32| json!({
        "id": "root", "type": "row", "gap": 0, "children": [
            {"id": "left", "type": "block", "size": {"px": left_px}, "content": {"mod": "drag-probe"}},
            {"id": "right", "type": "block", "content": {"mod": "drag-probe"}}
        ]
    });
    let (view, cx) = open_window(cx, "drag-probe", "export default () => null;", two_pane(200.0));
    std::fs::write(crate::mods::app_dir().join("layouts/other.json"), two_pane(300.0).to_string()).unwrap();

    cx.simulate_resize(size(px(900.0), px(600.0)));
    cx.update(|window, cx| window.draw(cx).clear(cx));

    // Press the boundary in the first layout and drag it before switching.
    let initial_old = view.update(cx, |this, _| this.chrome.find("left").unwrap().size);
    cx.simulate_mouse_down(point(px(200.0), px(300.0)), MouseButton::Left, Modifiers::default());
    cx.simulate_mouse_move(point(px(260.0), px(300.0)), Some(MouseButton::Left), Modifiers::default());
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let dragged_old = view.update(cx, |this, _| this.chrome.find("left").unwrap().size);
    assert_ne!(dragged_old, initial_old, "drag move must resize the old layout before switching");

    // Switch to another layout with the same container id and boundary index while still holding the button.
    let expected_other = Some(super::Span::Px { px: 300.0 });
    cx.update(|window, cx| view.update(cx, |this, cx| {
        this.run("layout.switch", json!({"name": "other"}), window, cx);
    }));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let other_after_switch = view.update(cx, |this, _| {
        assert_eq!(this.layout_name, "other");
        this.chrome.find("left").unwrap().size
    });
    assert_eq!(other_after_switch, expected_other, "switching layouts must keep the new layout's fixture size");

    // Moving while still held and then releasing must not resize or save into the new layout.
    cx.simulate_mouse_move(point(px(420.0), px(300.0)), Some(MouseButton::Left), Modifiers::default());
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let other_after_move = view.update(cx, |this, _| this.chrome.find("left").unwrap().size);
    assert_eq!(other_after_move, expected_other, "held move after layout switch must not resize the new layout");
    cx.simulate_mouse_up(point(px(420.0), px(300.0)), MouseButton::Left, Modifiers::default());
    cx.update(|window, cx| window.draw(cx).clear(cx));

    let other_after_release = view.update(cx, |this, _| this.chrome.find("left").unwrap().size);
    assert_eq!(other_after_release, expected_other, "release after layout switch must not resize the new layout");
    assert!(super::read_state("other").is_empty(), "new layout must not gain saved drag clicks");

    // Switching back shows the old layout kept and saved its last dragged size.
    cx.update(|window, cx| view.update(cx, |this, cx| {
        this.run("layout.switch", json!({"name": "test"}), window, cx);
    }));
    let restored_old = view.update(cx, |this, _| this.chrome.find("left").unwrap().size);
    assert_eq!(restored_old, dragged_old, "old layout must keep the size from its last move before the switch");
}
