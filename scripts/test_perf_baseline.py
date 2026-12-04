import unittest

from perf_baseline import compare, parse_log

LOG = """\
[Shade] [INFO] [mount] 22:13:19.966300 - ⏱ widgets-mount = 254.55ms
[Shade] [INFO] [mount] 22:13:19.894529 - wallpaper mounted in 93.9ms
[Shade] [INFO] [loop] 22:13:20.000000 - stall 45ms
[Shade] [INFO] [loop] 22:13:20.100000 - stall 31ms
[Shade] [INFO] [loop] 22:13:25.000000 - cpu 1.5% rss 210 MiB worst-stall 45ms
[Shade] [INFO] [loop] 22:13:30.000000 - cpu 0.5% rss 214 MiB worst-stall 0ms
[Shade] [INFO] [loop] 22:13:35.000000 - cpu 0.7% rss 216 MiB worst-stall 0ms
(gjs:1): Gtk-WARNING **: 22:13:21.000: Negative content width -3 (allocation 1, extents 4x4)
(shade-shell:1): Gtk-WARNING **: 22:13:11.373: Theme parser warning: gtk.css:49:36-42: @define-color and named colors are deprecated
(shade-shell:1): Gtk-WARNING **: 22:13:11.374: Theme parser warning: gtk.css:51:32-40: @define-color and named colors are deprecated
(gjs:1): Gdk-WARNING **: Cannot get portal org.freedesktop.portal.Settings version
(gjs:1): Gdk-CRITICAL **: gdk_wayland_toplevel_set_a11y_properties: assertion failed
GSK: Falling back to cairo for unsupported node
"""


class ParseLog(unittest.TestCase):
    def test_extracts_stalls_cpu_and_mounts(self):
        metrics = parse_log(LOG)
        self.assertEqual(metrics["stall_count"], 2)
        self.assertEqual(metrics["stall_worst_ms"], 45)
        self.assertEqual(metrics["stall_total_ms"], 76)
        self.assertEqual(metrics["cpu_percent"], 0.7)  # median of 1.5, 0.5, 0.7
        self.assertEqual(metrics["rss_mib"], 216)  # last report
        self.assertEqual(metrics["mount_critical_ms"], 254.55)
        self.assertEqual(metrics["widget_mount_ms"], {"wallpaper": 93.9})

    def test_headless_noise_is_not_a_toolkit_warning(self):
        metrics = parse_log(LOG)
        self.assertEqual(metrics["toolkit_warnings"], 1)  # only the allocation warning
        self.assertEqual(metrics["render_fallbacks"], 1)

    def test_css_deprecations_are_counted_apart_from_toolkit_warnings(self):
        metrics = parse_log(LOG)
        self.assertEqual(metrics["css_deprecations"], 2)
        self.assertEqual(metrics["toolkit_warnings"], 1)

    def test_empty_log_has_no_numbers_to_regress(self):
        metrics = parse_log("")
        self.assertEqual(metrics["stall_count"], 0)
        self.assertIsNone(metrics["cpu_percent"])
        self.assertIsNone(metrics["mount_critical_ms"])


class Compare(unittest.TestCase):
    BASE = {"boot": {"mount_critical_ms": 250.0, "stall_count": 4}, "idle": {"cpu_percent": 0.5}}

    def test_within_tolerance_passes(self):
        current = {"boot": {"mount_critical_ms": 300.0, "stall_count": 6}, "idle": {"cpu_percent": 1.5}}
        self.assertEqual(compare(current, self.BASE), [])

    def test_regression_names_the_metric_and_limit(self):
        current = {"boot": {"mount_critical_ms": 900.0, "stall_count": 4}, "idle": {"cpu_percent": 0.5}}
        problems = compare(current, self.BASE)
        self.assertEqual(len(problems), 1)
        self.assertIn("boot.mount_critical_ms", problems[0])
        self.assertIn("baseline 250", problems[0])

    def test_small_values_get_absolute_slack_not_only_relative(self):
        # 0.5% idle CPU may become 2.0% on a noisy run without failing; 5% is a real regression.
        self.assertEqual(compare({"idle": {"cpu_percent": 2.0}}, {"idle": {"cpu_percent": 0.5}}), [])
        self.assertEqual(len(compare({"idle": {"cpu_percent": 5.0}}, {"idle": {"cpu_percent": 0.5}})), 1)

    def test_metric_missing_on_either_side_is_skipped(self):
        self.assertEqual(compare({"boot": {}}, self.BASE), [])


if __name__ == "__main__":
    unittest.main()
