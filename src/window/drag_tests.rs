#[test]
fn dividers_follow_the_current_layout() {
    in_own_process("divider_interaction");
}

#[gpui::test]
fn divider_interaction(cx: &mut gpui::TestAppContext) {
    use gpui::{point, px, size, Background, Modifiers, MouseButton, VisualTestContext};
    use serde_json::json;
    if !running_alone("divider_interaction") { return; }

    let layout = |left: f32| json!({
        "id": "split", "type": "row", "titlebar": "none",
        "divider": { "color": "#00000000", "hover": "#2266aa", "active": "#cc3399" },
        "children": [
            { "id": "left", "type": "block", "size": { "px": left }, "content": { "mod": "divider-probe" } },
            { "id": "right", "type": "column", "divider": { "color": "#00000000", "hover": "#22aa66" }, "children": [
                { "id": "top", "type": "block", "size": { "px": 100 }, "content": { "mod": "divider-probe" } },
                { "id": "bottom", "type": "block", "content": { "mod": "divider-probe" } }
            ] }
        ]
    });
    let (view, cx) = open_window(cx, "divider-probe", "export default () => null;", layout(120.0));
    std::fs::write(crate::mods::app_dir().join("layouts/other.json"), layout(160.0).to_string()).unwrap();
    cx.simulate_resize(size(px(400.0), px(240.0)));

    let draw = |cx: &mut VisualTestContext| {
        cx.update(|window, cx| window.draw(cx).clear(cx));
        cx.run_until_parked();
    };
    let active_line = |cx: &mut VisualTestContext| {
        draw(cx);
        cx.update(|window, _| {
            let color: Background = gpui::rgb(0xcc3399).into();
            window.painted_quads().iter().any(|quad| quad.background == color)
        })
    };
    let hovered = |cx: &mut VisualTestContext| {
        draw(cx);
        view.read_with(cx, |this, _| this.divider_hover.iter().any(|d| d.container == "split" && d.index == 0))
    };
    let switch = |name, cx: &mut VisualTestContext| {
        view.update_in(cx, |this, window, cx| this.switch_layout(Some(name), window, cx));
    };

    draw(cx);
    let edge = point(px(119.0), px(90.0));
    cx.simulate_mouse_move(edge, None, Modifiers::default());
    assert!(hovered(cx));
    cx.simulate_mouse_move(point(px(122.0), px(100.0)), None, Modifiers::default());
    draw(cx);
    assert_eq!(view.read_with(cx, |this, _| this.divider_hover.len()), 2, "both handles cover the junction");
    cx.simulate_mouse_move(edge, None, Modifiers::default());
    switch("test", cx);
    assert!(hovered(cx), "reselecting the layout must keep hover under the stationary pointer");

    view.update_in(cx, |this, window, cx| this.run("layout.hide", json!({ "id": "right" }), window, cx));
    draw(cx);
    let elsewhere = point(px(200.0), px(90.0));
    cx.simulate_mouse_move(elsewhere, None, Modifiers::default());
    view.update_in(cx, |this, window, cx| this.run("layout.show", json!({ "id": "right" }), window, cx));
    assert!(!hovered(cx), "showing the divider again away from the pointer must clear its highlight");
    cx.simulate_mouse_move(edge, None, Modifiers::default());
    assert!(hovered(cx), "the shown divider still responds to hover");

    cx.simulate_mouse_down(edge, MouseButton::Left, Modifiers::default());
    assert!(active_line(cx), "the active color appears before the first drag motion");
    switch("other", cx);
    assert!(!active_line(cx), "the new layout's divider cannot inherit the old drag");
    cx.simulate_mouse_move(elsewhere, MouseButton::Left, Modifiers::default());
    cx.simulate_mouse_up(elsewhere, MouseButton::Left, Modifiers::default());
    assert_eq!(
        view.read_with(cx, |this, _| this.chrome.children()[0].size),
        Some(super::Span::Px { px: 160.0 }),
        "the remainder of that gesture cannot resize the new layout",
    );
}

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
                        let divider = super::Drag::new(None, parent, index, super::Axis::Column, a, b);
                        this.drag_to(&divider, point(px(100.0), px(y)));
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
    assert_eq!(super::read_state("test").nodes["left"].size, dragged_old);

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

    // A boundary inside a popup owns its gesture. An outside press closes
    // only the popup above it, and must not write to the main layout.
    view.update_in(cx, |this, window, cx| {
        for (id, x) in [("lower", 20), ("upper", 500)] {
            this.open_overlay(id.into(), json!({
                "kind":"popup", "at":{"x":x,"y":30}, "width":340, "height":180,
                "layout":two_pane(140.0)
            }), window, cx);
        }
    });
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let edge = view.read_with(cx, |this, _| {
        let lower = this.overlays.iter().find(|o| o.id == "lower").unwrap();
        lower.bounds.borrow()["ovlower/left"].right()
    });
    let start = point(edge + px(3.0), px(100.0));
    cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
    let end = point(edge + px(30.0), px(100.0));
    cx.simulate_mouse_move(end, Some(MouseButton::Left), Modifiers::default());
    cx.simulate_mouse_up(end, MouseButton::Left, Modifiers::default());
    view.read_with(cx, |this, _| {
        assert!(this.overlays.iter().all(|o| o.id != "upper"));
        let lower = this.overlays.iter().find(|o| o.id == "lower").unwrap();
        assert_ne!(lower.layout.as_ref().unwrap().children()[0].size, Some(super::Span::Px { px: 140.0 }));
        assert_eq!(this.chrome.find("left").unwrap().size, dragged_old);
        assert!(this.drag.is_none());
    });
    assert_eq!(super::read_state("test").nodes["left"].size, dragged_old);
}

#[test]
fn divider_drags_respect_only_the_sizes_they_write() {
    in_own_process("divider_option_sizes");
}

#[gpui::test]
fn divider_option_sizes(cx: &mut gpui::TestAppContext) {
    use gpui::{Modifiers, MouseButton, VisualTestContext, point, px, size};
    use serde_json::json;
    if !running_alone("divider_option_sizes") { return; }

    let layout = json!({
        "id":"split", "type":"row", "titlebar":"none",
        "options":{"panel":{"kind":"switch","label":"Panel width","default":true,
            "set":{"on":{"panel":{"size":{"px":100}}}}}},
        "children":[
            {"id":"sidebar","type":"block","size":{"px":120},"content":{"mod":"divider-probe"}},
            {"id":"panel","type":"block","size":{"px":80},"content":{"mod":"divider-probe"}},
            {"id":"main","type":"block","content":{"mod":"divider-probe"}}
        ]
    });
    let (view, cx) = open_window(cx, "divider-probe", "export default () => null;", layout);
    cx.simulate_resize(size(px(600.0), px(240.0)));
    let drag = |cx: &mut VisualTestContext, id| {
        cx.update(|window, cx| window.draw(cx).clear(cx));
        let edge = view.read_with(cx, |this, _| this.bounds.borrow()[id].right());
        let start = point(edge - px(1.0), px(90.0));
        let end = point(edge + px(40.0), px(90.0));
        cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_move(end, MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_up(end, MouseButton::Left, Modifiers::default());
    };

    // Both sides are fixed widths. The divider writes the earlier one.
    drag(cx, "sidebar");
    let changed = super::read_state("test");
    assert_eq!(changed.nodes["sidebar"].size, Some(super::Span::Px { px: 160.0 }));
    assert!(!changed.nodes.contains_key("panel"));
    view.read_with(cx, |this, _| {
        assert_eq!(this.shown_chrome().find("panel").unwrap().size, Some(super::Span::Px { px: 100.0 }));
        assert_eq!(this.chrome.find("panel").unwrap().size, Some(super::Span::Px { px: 80.0 }));
    });

    // The next divider would write the bound panel's width.
    drag(cx, "panel");
    assert_eq!(super::read_state("test"), changed);
}
