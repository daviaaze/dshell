import unittest

from perf_baseline import compare, noise_summary, observe, parse_log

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
(shade-shell:1): Gtk-WARNING **: 22:13:11.375: Theme parser warning: <data>:3:5-9: @define-color and named colors are deprecated
(gjs:1): Gtk-WARNING **: 22:13:21.100: Trying to snapshot GtkBox 0x1 without a current allocation
look for icon cache in /nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-adwaita-icon-theme/share/icons/Adwaita
found icon cache for /nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-adwaita-icon-theme/share/icons/Adwaita
look for icon cache in /etc/profiles/share/icons/Adwaita
looking up icon nix-snowflake for scale 1
looking up icon nix-snowflake for scale 1
looking up icon other for scale 1
look for icon cache in /x/share/icons/Adwaita
Gdk-Message: 00:10:29.963:     0: layout_start=0.2  paint_start=0.8  frame_end=5.7
Gdk-Message: 00:10:30.018:     1: interval=194.1 layout_start=0.6  paint_start=1.3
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
        self.assertEqual(metrics["toolkit_warnings"], 2)  # allocation + snapshot warnings
        self.assertEqual(metrics["render_fallbacks"], 1)

    def test_css_deprecations_are_counted_apart_from_toolkit_warnings(self):
        metrics = parse_log(LOG)
        self.assertEqual(metrics["css_deprecations"], 3)
        self.assertEqual(metrics["toolkit_warnings"], 2)

    def test_own_css_deprecations_exclude_libadwaita(self):
        metrics = parse_log(LOG)
        self.assertEqual(metrics["css_deprecations"], 3)
        self.assertEqual(metrics["css_own_deprecations"], 1)

    def test_icon_theme_loads_count_bursts_not_lines(self):
        # first two cache lines (with a "found" between) are one burst; the later one is a second load
        self.assertEqual(parse_log(LOG)["icon_theme_loads"], 2)

    def test_icon_lookups_total_and_repeats(self):
        metrics = parse_log(LOG)
        self.assertEqual(metrics["icon_lookups"], 3)
        self.assertEqual(metrics["icon_repeated_top"], [("nix-snowflake", 2)])

    def test_layout_warnings(self):
        self.assertEqual(parse_log(LOG)["layout_warnings"], 2)  # negative width + snapshot

    def test_frames_per_second_needs_a_duration(self):
        self.assertEqual(parse_log(LOG)["frames"], 2)
        self.assertIsNone(parse_log(LOG)["frames_per_s"])
        self.assertEqual(parse_log(LOG, seconds=4)["frames_per_s"], 0.5)

    def test_noise_summary_groups_by_normalized_line(self):
        text = "Gtk-WARNING **: 1:2:3: Negative content width -3\nGtk-WARNING **: 4:5:6: Negative content width -9\n"
        self.assertEqual(noise_summary(text), [("Gtk-WARNING **: N: Negative content width N", 2)])

    def test_empty_log_has_no_numbers_to_regress(self):
        metrics = parse_log("")
        self.assertEqual(metrics["stall_count"], 0)
        self.assertIsNone(metrics["cpu_percent"])
        self.assertIsNone(metrics["mount_critical_ms"])


class Observe(unittest.TestCase):
    def test_scenario_captures_stalls_from_action_and_followup(self):
        log = ["boot\n"]

        def activate():
            log.append("[loop] 22:13:20.000000 - stall 80ms\n")

        def settle(_seconds):
            log.append("[loop] 22:13:20.100000 - stall 30ms\n")

        text = observe(lambda: "".join(log), 1, activate, wait=settle)
        self.assertEqual(parse_log(text)["stall_total_ms"], 110)
        self.assertNotIn("boot", text)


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

    def test_icon_theme_reload_and_frame_rate_regress(self):
        base = {"all": {"icon_theme_loads": 2}, "idle": {"frames_per_s": 0.2}}
        self.assertEqual(compare({"all": {"icon_theme_loads": 3}, "idle": {"frames_per_s": 1.0}}, base), [])
        self.assertEqual(len(compare({"all": {"icon_theme_loads": 4}, "idle": {"frames_per_s": 2.0}}, base)), 2)

    def test_metric_missing_on_either_side_is_skipped(self):
        self.assertEqual(compare({"boot": {}}, self.BASE), [])


if __name__ == "__main__":
    unittest.main()
