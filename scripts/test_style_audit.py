import unittest

from style_audit import (
    apply_allowlist, audit_dump, check_label_truncation, check_overflow, check_shadows,
    check_sibling_cards, check_spacing, dedupe, exit_code, parse_render_nodes, parse_scale,
)

# Real Gsk.RenderNode.serialize() output (GTK 4.22) for a widget with a blurred CSS box-shadow.
REAL = """
clip {
  clip: 0 0 950 1128;
  child: container {
    outset-shadow {
      color: rgba(0,0,0,0.23);
      dx: 0;
      dy: 0;
      outline: 0 0 950 1128;
      spread: 1;
    }
    clip {
      clip: 0 0 950 1128;
      child: transform {
        transform: translate(8, 8);
        child: container {
          outset-shadow {
            blur: 12;
            color: rgba(0,0,0,0.2);
            dx: 0;
            dy: 2;
            outline: -8 -8 950 1128 / 6;
            spread: 1;
          }
          text {
            color: rgb(46,52,54);
            font: "Inter 13.333px; }";
            glyphs: "hi";
            offset: 461 559.916;
          }
        }
      }
    }
  }
}
"""

SCALE = parse_scale("Edge panels use a 12px content inset, 8px spacing and 4px margin; 24px offset.")


def widget(path, x=0, y=0, w=100, h=40, **kw):
    base = {"path": path, "type": "GtkBox", "css_name": "box", "css_classes": [], "x": x, "y": y, "w": w, "h": h,
            "min_w": 0, "min_h": 0, "nat_w": w, "nat_h": h, "margin": [0] * 4, "padding": [0] * 4,
            "border": [0] * 4, "visible": True, "mapped": True, "opacity": 1}
    base.update(kw)
    return base


class RenderNodes(unittest.TestCase):
    def test_real_output_accumulates_translate_and_reads_blur(self):
        flat, blurred = parse_render_nodes(REAL)
        self.assertEqual((flat["blur"], flat["spread"], flat["x"], flat["w"]), (0, 1, 0, 950))
        self.assertEqual((blurred["blur"], blurred["dy"], blurred["x"], blurred["y"]), (12, 2, 0, 0))
        self.assertFalse(blurred["approx"])

    def test_one_line_node_with_blur_radius(self):
        text = "outset-shadow { outline: 0 0 100 50; blur-radius: 12; spread: 0; dx: 0; dy: 2; color: rgba(0,0,0,0.2); }"
        (s,) = parse_render_nodes(text)
        self.assertEqual((s["blur"], s["dy"], s["w"], s["h"]), (12, 2, 100, 50))

    def test_non_translate_transform_is_approximate(self):
        text = "transform { transform: scale(2, 2); child: outset-shadow { outline: 0 0 10 10; blur: 4; } }"
        (s,) = parse_render_nodes(text)
        self.assertTrue(s["approx"])

    def test_empty_or_shadowless_text(self):
        self.assertEqual(parse_render_nodes(None), [])
        self.assertEqual(parse_render_nodes("color { bounds: 0 0 1 1; color: red; }"), [])


class Shadows(unittest.TestCase):
    META = {"namespace": "shade-panel", "width": 400, "height": 300, "layer_shell": True}

    def test_flat_edge_in_layer_shell_is_fine(self):
        shadows = parse_render_nodes("outset-shadow { outline: 0 0 400 300; blur: 0; spread: 1; dx: 0; dy: 0; }")
        self.assertEqual(check_shadows(self.META, shadows), [])

    def test_blurred_card_in_layer_shell_errors_and_names_widget(self):
        shadows = parse_render_nodes("outset-shadow { outline: 20 20 100 50; blur: 12; spread: 0; dx: 0; dy: 2; }")
        card = widget("W>Card", x=20, y=20, w=100, h=50, css_classes=["card"])
        (f,) = check_shadows(self.META, shadows, widgets=[card])
        self.assertEqual(f["severity"], "error")
        self.assertEqual(f["path"], "W>Card")

    def test_native_slider_shadow_inside_panel_is_not_a_card_error(self):
        shadows = parse_render_nodes("outset-shadow { outline: 35 320 20 20; blur: 4; dy: 2; }")
        self.assertEqual(check_shadows(dict(self.META, height=813), shadows), [])

    def test_shadow_outside_window_but_inside_scrolled_tree_is_not_an_error(self):
        text = """transform { transform: translate(20, 10); child: clip {
            clip: 0 0 350 280; child: outset-shadow { outline: 25 240 100 90; blur: 6; }
        } }"""
        self.assertEqual(check_shadows(dict(self.META, layer_shell=False), parse_render_nodes(text)), [])

    def test_clipped_shadow_in_toplevel(self):
        meta = dict(self.META, layer_shell=False)
        shadows = parse_render_nodes("outset-shadow { outline: 2 2 100 50; blur: 12; spread: 0; dx: 0; dy: 0; }")
        found = check_shadows(meta, shadows)
        self.assertEqual(len(found), 1)
        self.assertIn("clipped", found[0]["message"])

    def test_inside_shadow_in_toplevel_is_fine(self):
        meta = dict(self.META, layer_shell=False)
        shadows = parse_render_nodes("outset-shadow { outline: 30 30 100 50; blur: 12; spread: 0; dx: 0; dy: 2; }")
        self.assertEqual(check_shadows(meta, shadows), [])


class Spacing(unittest.TestCase):
    def test_scale_reads_guide_values(self):
        self.assertTrue({4, 8, 12, 24, 18, 6} <= SCALE)

    def test_off_grid_padding_warns_with_path(self):
        found = check_spacing(widget("W>Box[0]", padding=[10, 12, 12, 12]), SCALE, "w")
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]["path"], "W>Box[0]")
        self.assertIn("padding-top 10px", found[0]["message"])

    def test_grid_and_exception_values_pass(self):
        self.assertEqual(check_spacing(widget("W", padding=[0, 4, 8, 18], margin=[24, 6, 1, 12]), SCALE, "w"), [])

    def test_native_control_padding_is_not_audited_but_margin_is(self):
        button = widget("W>Button", css_name="button", padding=[5, 10, 5, 10], margin=[3, 0, 0, 0])
        found = check_spacing(button, SCALE, "w")
        self.assertEqual([f["message"].split()[0] for f in found], ["margin-top"])

    def test_hidden_widget_skipped(self):
        self.assertEqual(check_spacing(widget("W", padding=[5] * 4, mapped=False), SCALE, "w"), [])

    def test_checks_widget_margins_and_box_spacing_separately_from_css_padding(self):
        w = widget("W", layout_margin=[5, 0, 0, 0], spacing=7, padding=[4] * 4)
        findings = check_spacing(w, SCALE, "w")
        self.assertEqual(len(findings), 2)
        self.assertIn("layout-margin-top 5px", findings[0]["message"])
        self.assertIn("spacing 7px", findings[1]["message"])


class Overflow(unittest.TestCase):
    WIN = {"width": 1920, "height": 1080}

    def test_child_beyond_window_errors(self):
        root = widget("W", w=1920, h=1080)
        row = widget("W>Box", x=0, y=1040, w=800, h=50)
        (f,) = [f for f in check_overflow([root, row], "w", self.WIN) if f["severity"] == "error"]
        self.assertEqual(f["path"], "W>Box")
        self.assertIn("exceeds window", f["message"])

    def test_rows_inside_scrolled_window_below_the_fold_are_expected(self):
        # Reproduces settings pages: rows at y>1200 in a 1080p window under ScrolledWindow>Viewport.
        widgets = [
            widget("W", w=1920, h=1080),
            widget("W>Scrolled", type="GtkScrolledWindow", w=900, h=1000),
            widget("W>Scrolled>Viewport", type="GtkViewport", w=900, h=1000),
            widget("W>Scrolled>Viewport>Box", w=900, h=2400),
            widget("W>Scrolled>Viewport>Box>Row[3]", y=1211, w=807, h=50),
            widget("W>Scrolled>Viewport>Box>Row[3]>Button", x=1396, y=1211, w=22, h=16),
        ]
        self.assertEqual(check_overflow(widgets, "w", self.WIN), [])

    def test_clamp_and_collapsed_revealer_subtrees_are_skipped(self):
        for kind in ("AdwClamp", "GtkRevealer"):
            widgets = [widget("W", w=1920, h=1080), widget("W>C", type=kind, w=100, h=10),
                       widget("W>C>Box", y=2000, w=100, h=500)]
            self.assertEqual(check_overflow(widgets, "w", self.WIN), [], kind)

    def test_unmapped_and_transparent_widgets_are_skipped(self):
        root = widget("W", w=100, h=100)
        for extra in ({"mapped": False}, {"opacity": 0}):
            self.assertEqual(check_overflow([root, widget("W>B", x=500, w=100, h=10, **extra)], "w",
                                            {"width": 100, "height": 100}), [])

    def test_sibling_outside_parent_but_inside_window_only_warns(self):
        parent = widget("W>Box", w=100, h=100)
        child = widget("W>Box>Label", x=0, y=0, w=140, h=20)
        (f,) = check_overflow([widget("W", w=500, h=500), parent, child], "w", {"width": 500, "height": 500})
        self.assertEqual(f["severity"], "warning")

    def test_slop_and_zero_size(self):
        parent = widget("W>Box", w=100, h=100)
        child = widget("W>Box>A", w=101, h=100)
        ghost = widget("W>Box>B", w=0, h=10)
        found = check_overflow([parent, child, ghost], "w")
        self.assertEqual([f["path"] for f in found], ["W>Box>B"])
        self.assertIn("zero size", found[0]["message"])

    def test_invisible_zero_size_ignored(self):
        self.assertEqual(check_overflow([widget("W", w=0, h=0, visible=False)], "w"), [])

    def test_scrolled_prefix_does_not_match_lookalike_sibling(self):
        widgets = [widget("W>Scrolled", type="GtkScrolledWindow"), widget("W>Scrolled2", y=2000, w=10, h=10)]
        (f,) = check_overflow(widgets, "w", {"width": 100, "height": 100})
        self.assertEqual(f["path"], "W>Scrolled2")


class Labels(unittest.TestCase):
    def test_truncation_risk(self):
        label = widget("W>L", type="GtkLabel", w=80, h=20, nat_w=140, nat_h=20)
        self.assertEqual(len(check_label_truncation([label], "w")), 1)

    def test_fitting_label_and_non_labels_pass(self):
        label = widget("W>L", type="GtkLabel", w=80, h=20, nat_w=80, nat_h=20)
        box = widget("W>B", w=10, nat_w=99)
        self.assertEqual(check_label_truncation([label, box], "w"), [])


class Siblings(unittest.TestCase):
    def test_odd_card_out_is_named(self):
        cards = [widget(f"W>Box>Box[{i}]", css_classes=["card"], padding=[8] * 4) for i in range(3)]
        cards[2]["padding"] = [12] * 4
        (f,) = check_sibling_cards(cards, "w")
        self.assertEqual(f["path"], "W>Box>Box[2]")

    def test_different_classes_or_parents_are_not_compared(self):
        a = widget("W>A>B[0]", css_classes=["card"], padding=[8] * 4)
        b = widget("W>C>B[0]", css_classes=["card"], padding=[12] * 4)
        c = widget("W>A>B[1]", css_classes=["card", "urgent"], padding=[12] * 4)
        self.assertEqual(check_sibling_cards([a, b, c], "w"), [])


class Pipeline(unittest.TestCase):
    def test_audit_dump_end_to_end_and_exit_code(self):
        dump = {
            "window": {"namespace": "shade-launcher", "width": 200, "height": 100, "layer_shell": True},
            "widgets": [widget("W", w=200, h=100), widget("W>Box", w=200, h=100, padding=[5, 4, 4, 4])],
            "render_nodes": None,
        }
        found = audit_dump(dump, SCALE)
        self.assertEqual([f["rule"] for f in found], ["spacing"])
        self.assertEqual(found[0]["window"], "shade-launcher")
        self.assertEqual(exit_code(found), 0)
        self.assertEqual(exit_code(found, strict=True), 1)
        self.assertEqual(exit_code([{"severity": "error"}]), 1)

    def test_allowlist_globs_and_dedupe(self):
        a = {"rule": "spacing", "severity": "warning", "window": "bar", "path": "W>Box[1]", "message": "m"}
        kept, waived = apply_allowlist(dedupe([a, dict(a, scene="x")]), [{"rule": "spacing", "path": "W>Box*"}])
        self.assertEqual((kept, len(waived)), ([], 1))
        kept, _ = apply_allowlist([a], [{"rule": "label"}, {"window": "dock"}])
        self.assertEqual(kept, [a])


if __name__ == "__main__":
    unittest.main()
