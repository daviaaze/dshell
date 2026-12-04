# GTK4 + libadwaita Theming Reference

This document catalogs all native theming primitives available for widget
styling. **No custom `--shade-*` properties are needed** — everything below
is provided by GTK4 and libadwaita automatically.

---

## UI rule authority

Use this precedence when applying native visual guidance:

1. An applicable external accessibility or platform requirement remains binding.
2. An explicit project contract applies within its stated scope. A documented
   component-specific rule may specialize a project-wide default, but does not
   override an applicable external requirement.
3. The native patterns cataloged below are the project default where no
   narrower contract applies.
4. Design heuristics such as hierarchy, balance, and density guide review but
   are not deterministic pass/fail rules.

For a project rule, identify its source, affected components/states, how it can
be checked, and any documented exception. A deviation is not automatically an
exception: it needs a source and rationale. If applicable project rules conflict
at the same scope, report the conflict as unresolved instead of choosing a
threshold. An unselected checklist item or a proposed migration is not by
itself an accepted contract.

Use `MEASURED` for runtime values, `DECLARED` for source/configuration values,
`ESTIMATED` for pixel-derived approximations, and `UNAVAILABLE` when evidence
is missing. Keep the observation separate from the judgment: source-declared
spacing does not prove the rendered gap, and a screenshot estimate cannot prove
an exact CSS padding value.

## Accessibility review contract

Declare the platform and the accessibility conformance target, if one exists,
before making a standards claim. WCAG criteria may be used as a benchmark for a
native GTK surface, but do not claim WCAG conformance from a partial visual or
automated review. For each criterion, record its applicability, exact scope,
exceptions, check method, evidence, and status. Use `UNKNOWN` when applicability
or evidence is insufficient; `NOT APPLICABLE` requires a reason.

For in-scope controls, review:

- accessible role, name, and state through AT-SPI or another platform
  accessibility interface; screenshots alone cannot establish these;
- keyboard operation, logical focus order, and visible focus for controls
  intended to be keyboard-operable;
- text and non-text contrast against the applicable criterion, measured from
  reliable rendered colors and backgrounds;
- actionable target bounds against the applicable target-size criterion,
  including its exceptions; do not impose one universal pixel minimum.

Useful WCAG 2.2 references include [Keyboard](https://www.w3.org/WAI/WCAG22/Understanding/keyboard.html),
[Focus Visible](https://www.w3.org/WAI/WCAG22/Understanding/focus-visible.html),
[Focus Order](https://www.w3.org/WAI/WCAG22/Understanding/focus-order.html),
[Name, Role, Value](https://www.w3.org/WAI/WCAG22/Understanding/name-role-value.html),
[Contrast Minimum](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html),
[Non-text Contrast](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html),
and [Target Size Minimum](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html).

## Quick Reference

| Need | Use |
|------|-----|
| Window background | `.background` class or `--window-bg-color` |
| Card / surface | `.card` class or `--card-bg-color` |
| Accent color | `.accent` class or `--accent-bg-color` |
| Error color | `.error` class or `--error-bg-color` |
| Success color | `.success` class or `--success-bg-color` |
| Warning color | `.warning` class or `--warning-bg-color` |
| Dimmed/secondary text | `.dimmed` class or `--dim-opacity` |
| Title text | `.title-1` through `.title-4` |
| Heading text | `.heading` |
| Body text | `.body` |
| Caption / sub-text | `.caption` |
| Monospace code | `.monospace` |
| Tabular numbers | `.numeric` |
| Border/frame | `.frame` class or `--border-color` |
| Flat button | `.flat` class |
| Suggested action button | `.suggested-action` class |
| Destructive action button | `.destructive-action` class |
| Round button | `.circular` class |
| Pill button | `.pill` class |
| Linked controls group | `.linked` class |
| Toolbar | `.toolbar` class |
| Spacer in toolbar | `.spacer` class |
| Boxed list | `.boxed-list` class |

## Shell surface contract

Root-visible shell panels use an opaque native window surface (`background`
class plus `OPAQUE_SURFACE_CSS` from
[`common/surface.ts`](../packages/widgets/src/common/surface.ts), which sets
`@window_bg_color` / `@window_fg_color`), not a transparent layer
window wrapped around a card. Native GTK popovers keep their `.background`
class and arrow; the dock context menu is the intentional `hasArrow={false}`
exception. Do not globally replace native card colors; shadows are handled by
the scoped rule below.

Some layer windows are intentionally transparent, because the window is
larger than what it draws or must let the desktop show through. In these the
visible panel, not the window, carries the surface:

| Surface | Why the window is transparent | Visible panel |
|---------|-------------------------------|---------------|
| Window switcher ([`windowswitcher/index.tsx`](../packages/widgets/src/windowswitcher/index.tsx)) | Anchored to all four edges to hold the keyboard grab; the panel is centered | Box with `card`, `background` and `OPAQUE_SURFACE_CSS`; items use `.switcher-item` (`@window_bg_color`) |
| Screenshot overlay ([`screenshot-ui/index.tsx`](../packages/widgets/src/screenshot-ui/index.tsx)) | Full-monitor stage; recording shows the live desktop behind it | Control panel `Gtk.ScrolledWindow` with `card`, `background` |
| Toast stack ([`notifications/index.tsx`](../packages/widgets/src/notifications/index.tsx)) | The gaps between toasts stay transparent and click-through | Each popup card sets `background-color: @window_bg_color` inline |
| Recording boundary ([`recording-boundary/index.tsx`](../packages/widgets/src/recording-boundary/index.tsx)) | Paints only the dashed output edges; accepts no input | None |
| Bar ([`bar/index.tsx`](../packages/widgets/src/bar/index.tsx)) | `.bar-window` is transparent with no shadow, so only the clusters are drawn | Each `BarCluster` is a `card` box |

Edge-attached panels use a 4px layer margin (matching Hyprland `gaps_out=4`),
12px content inset, 8px ordinary spacing and 12px between major sections.
Dense native menus use 8px content inset and 4px spacing. OSD, dock, and
transient feedback surfaces use compact 8px inset/spacing where applicable;
OSD is centered with an intentional 24px bottom offset, not the edge-panel
margin. Quick Settings includes its own header bar in its 12px inset budget;
do not add a second wrapper inset.

Toast stacks stay corner-anchored with no transparent outer padding or
inter-toast surface. Every shared notification card variant owns an 8px
inner inset and 8px content gaps; the separated action section begins after
12px. The 4px toast-stack gap remains transparent and click-through.
Bound tall toast content with a scroller inside the card inset, not around
the stack, so the card's native edge is not clipped. The notification center
is a separate opaque panel with a 12px content inset, not an enclosing card.
Its title, inline DND switch and flat settings/close controls share one header;
close stays at the trailing edge. Notification summaries use `heading`,
metadata uses `caption dimmed`, and body text uses `body`. Low urgency must
not dim both summary and body. Critical cards combine a warning symbol with
an `error`-colored leading strip; urgency must not rely on color alone.

Named colors: the surface contract, `OPAQUE_SURFACE_CSS`, inline `css` props
and [`widgets/src/style.ts`](../packages/widgets/src/style.ts) currently write
libadwaita's named colors (`@window_bg_color`, `@window_fg_color`,
`@error_color`). They resolve to the same values as the matching variables
(`--window-bg-color`, ...) listed below. Stylesheet rules in `style.ts` also
use the `var(--...)` form (`--accent-bg-color`, `--window-radius`). New
stylesheet rules use `var(--...)`; do not use the GTK3 `@theme_*` names.

---

## CSS Custom Properties (Variables)

### Accent Colors

Used across many widgets to indicate importance, interactivity, or active
state. Override `--accent-bg-color` to change the app-wide accent; the
derived variables follow automatically.

| Variable | Default (Light) | Default (Dark) | Purpose |
|----------|----------------|----------------|---------|
| `--accent-bg-color` | `#3584e4` | `#3584e4` | Accent background |
| `--accent-fg-color` | `#ffffff` | `#ffffff` | Text on accent |
| `--accent-color` | derived | derived | Standalone accent (text on neutral) |

Named accent alternatives (override `--accent-bg-color` with one of these):

| Variable | Value |
|----------|-------|
| `--accent-blue` | `#3584e4` |
| `--accent-teal` | `#2190a4` |
| `--accent-green` | `#3a944a` |
| `--accent-yellow` | `#c88800` |
| `--accent-orange` | `#ed5b00` |
| `--accent-red` | `#e62d42` |
| `--accent-pink` | `#d56199` |
| `--accent-purple` | `#9141ac` |
| `--accent-slate` | `#6f8396` |

### Destructive Colors

For dangerous actions (delete, remove). Used with `.destructive-action`.

| Variable | Light | Dark |
|----------|-------|------|
| `--destructive-bg-color` | `#e01b24` | `#c01c28` |
| `--destructive-fg-color` | `#ffffff` | `#ffffff` |
| `--destructive-color` | `#c30000` | `#ff938c` |

### Success Colors

Used with `.success` or `GtkLevelBar` high offset.

| Variable | Light | Dark |
|----------|-------|------|
| `--success-bg-color` | `#2ec27e` | `#26a269` |
| `--success-fg-color` | `#ffffff` | `#ffffff` |
| `--success-color` | `#007c3d` | `#78e9ab` |

### Warning Colors

Used with `.warning` or `GtkLevelBar` low offset.

| Variable | Light | Dark |
|----------|-------|------|
| `--warning-bg-color` | `#e5a50a` | `#cd9309` |
| `--warning-fg-color` | `rgb(0 0 0 / 80%)` | `rgb(0 0 0 / 80%)` |
| `--warning-color` | `#905400` | `#ffc252` |

### Error Colors

Used with `.error`.

| Variable | Light | Dark |
|----------|-------|------|
| `--error-bg-color` | `#e01b24` | `#c01c28` |
| `--error-fg-color` | `#ffffff` | `#ffffff` |
| `--error-color` | `#c30000` | `#ff938c` |

### Window Colors

Default for `GtkWindow` and `.background`.

| Variable | Light | Dark |
|----------|-------|------|
| `--window-bg-color` | `#fafafb` | `#222226` |
| `--window-fg-color` | `rgb(0 0 6 / 80%)` | `#ffffff` |

### View Colors

Used in `GtkTextView` and `.view`.

| Variable | Light | Dark |
|----------|-------|------|
| `--view-bg-color` | `#ffffff` | `#1d1d20` |
| `--view-fg-color` | `rgb(0 0 6 / 80%)` | `#ffffff` |

### Card Colors

Used for cards, boxed lists, and `.card`.

| Variable | Light | Dark |
|----------|-------|------|
| `--card-bg-color` | `#ffffff` | `rgb(255 255 255 / 8%)` |
| `--card-fg-color` | `rgb(0 0 6 / 80%)` | `#ffffff` |
| `--card-shade-color` | `rgb(0 0 6 / 7%)` | `rgb(0 0 6 / 36%)` |

### Header Bar Colors

Used in `AdwHeaderBar` and similar widgets.

| Variable | Light | Dark |
|----------|-------|------|
| `--headerbar-bg-color` | `#ffffff` | `#2e2e32` |
| `--headerbar-fg-color` | `rgb(0 0 6 / 80%)` | `#ffffff` |
| `--headerbar-border-color` | `rgb(0 0 6 / 80%)` | `#ffffff` |
| `--headerbar-backdrop-color` | `#fafafb` | `#222226` |
| `--headerbar-shade-color` | `rgb(0 0 6 / 12%)` | `rgb(0 0 6 / 36%)` |

### Sidebar Colors

Used for sidebars (since 1.4).

| Variable | Light | Dark |
|----------|-------|------|
| `--sidebar-bg-color` | `#ebebed` | `#2e2e32` |
| `--sidebar-fg-color` | `rgb(0 0 6 / 80%)` | `#ffffff` |
| `--sidebar-backdrop-color` | `#f2f2f4` | `#28282c` |
| `--sidebar-shade-color` | `rgb(0 0 6 / 7%)` | `rgb(0 0 6 / 25%)` |

### Popover Colors

Used for `GtkPopover`.

| Variable | Light | Dark |
|----------|-------|------|
| `--popover-bg-color` | `#ffffff` | `#36363a` |
| `--popover-fg-color` | `rgb(0 0 6 / 80%)` | `#ffffff` |

### Dialog Colors

Used for `AdwAlertDialog` (since 1.2).

| Variable | Light | Dark |
|----------|-------|------|
| `--dialog-bg-color` | `#fafafb` | `#36363a` |
| `--dialog-fg-color` | `rgb(0 0 6 / 80%)` | `#ffffff` |

### Miscellaneous Colors

| Variable | Light | Dark | Purpose |
|----------|-------|------|---------|
| `--shade-color` | `rgb(0 0 6 / 7%)` | `rgb(0 0 6 / 25%)` | Scroll undershoots, transitions |
| `--scrollbar-outline-color` | `#ffffff` | `rgb(0 0 6 / 50%)` | Overlay scrollbar visibility |
| `--border-color` | `color-mix(...)` | `color-mix(...)` | Auto from `currentColor` + `--border-opacity` |

### Opacity Variables

| Variable | Regular | High Contrast |
|----------|---------|---------------|
| `--border-opacity` | `15%` | `50%` |
| `--dim-opacity` | `70%` | `90%` |
| `--disabled-opacity` | `50%` | `40%` |

### Radius

| Variable | Value | Purpose |
|----------|-------|---------|
| `--window-radius` | `15px` | Matches current window corner radius (updates for maximized/fullscreen) |

### Font Variables

| Variable | Example |
|----------|---------|
| `--document-font-family` | Adwaita Sans |
| `--document-font-size` | 12pt |
| `--monospace-font-family` | Adwaita Mono |
| `--monospace-font-size` | 11pt |

### Palette Colors

Full GNOME color palette (5 shades each of blue, green, yellow, orange,
red, purple, brown, light, dark). Use for custom color needs.

Example: `--blue-3` = `#3584e4`, `--red-1` = `#f66151`, `--dark-3` = `#3d3846`.

---

## Style Classes

### Button Classes

| Class | Effect |
|-------|--------|
| `.suggested-action` | Accent-colored button (primary action) |
| `.destructive-action` | Red/danger button |
| `.flat` | No background until hover |
| `.raised` | Regular appearance (default outside toolbars) |
| `.circular` | Round button (icon or 1-2 chars) |
| `.pill` | Pill-shaped button |
| `.opaque` | Opaque background (deprecated — use `.suggested-action` instead) |

### Toggle Group Classes

| Class | Effect |
|-------|--------|
| `.flat` | Flat button appearance |
| `.round` | Rounded group + toggles |

### Container Classes

| Class | Effect |
|-------|--------|
| `.linked` | Children appear as a single grouped control |
| `.toolbar` | Flat buttons, 6px spacing/margins |
| `.spacer` | Invisible separator (for toolbars) |
| `.boxed-list` | `GtkListBox` as a card with rows |
| `.boxed-list-separate` | Each row is a separate card |
| `.card` | Card appearance (background + rounded corners) |
| `.background` | `--window-bg-color` background |
| `.view` | `--view-bg-color` background |
| `.frame` | `1px solid var(--border-color)` border |
| `.navigation-sidebar` | Rounded padded list items, neutral selection |
| `.compact` | Reduced size (for `AdwStatusPage`) |
| `.menu` | Menu appearance (for `GtkPopover` with list) |
| `.inline` | Neutral background (for search bars, tab bars) |
| `.devel` | Striped header bar (for nightly apps) |

Apply `.linked` to the immediate parent of the controls being joined, with no
spacing between those controls. When assigning `cssClasses` in Gnim, include the
container's native orientation class (`horizontal` or `vertical`): assigning the
array replaces GTK's existing CSS classes, including its orientation class.
The layout's `orientation` property alone does not restore a removed CSS class.

### Color Classes

| Class | Color |
|-------|-------|
| `.accent` | Accent color |
| `.success` | Success (green) color |
| `.warning` | Warning (yellow) color |
| `.error` | Error (red) color |

### Typography Classes

| Class | Effect |
|-------|--------|
| `.title-1` | Largest title (display headings) |
| `.title-2` | Large title |
| `.title-3` | Medium title |
| `.title-4` | Small title |
| `.heading` | Standard UI heading (default size) |
| `.body` | Increased line height (readable text) |
| `.document` | Document font + line height (long content) |
| `.caption` | Smaller sub-text |
| `.caption-heading` | Small heading |
| `.monospace` | Monospace font |
| `.numeric` | Tabular figures (aligned numbers) |
| `.dimmed` | Partial transparency |
| `.dim-label` | Same as `.dimmed` (deprecated alias) |

### OSD / Overlay

| Class | Effect |
|-------|--------|
| `.osd` | Dark semi-transparent background (buttons, toolbars, progress bars, overlays) |
| `.selection-mode` | Large round check buttons |

### Image

| Class | Effect |
|-------|--------|
| `.icon-dropshadow` | Drop shadow for app icons |
| `.lowres-icon` | Drop shadow for ≤32×32 icons |

### Scrolled Window

| Class | Effect |
|-------|--------|
| `.undershoot-top` | Shadow indicator at top |
| `.undershoot-bottom` | Shadow indicator at bottom |
| `.undershoot-start` | Shadow indicator at start (follows text direction) |
| `.undershoot-end` | Shadow indicator at end (follows text direction) |

### Property Rows

| Class | Effect |
|-------|--------|
| `.property` | De-emphasizes title, emphasizes subtitle (for `AdwActionRow` / `AdwExpanderRow`) |

---

## Widget Properties for Layout

GTK4 widgets provide properties that replace the need for custom CSS
spacing:

| Property | Type | Purpose |
|----------|------|---------|
| `marginTop` | `number` | Top margin |
| `marginBottom` | `number` | Bottom margin |
| `marginStart` | `number` | Start margin (follows text direction) |
| `marginEnd` | `number` | End margin (follows text direction) |
| `halign` | `Gtk.Align` | Horizontal alignment |
| `valign` | `Gtk.Align` | Vertical alignment |
| `hexpand` | `boolean` | Expand horizontally |
| `vexpand` | `boolean` | Expand vertically |
| `spacing` | `number` | Child spacing (`GtkBox`) |
| `hscrollbarPolicy` | `Gtk.PolicyType` | Horizontal scroll policy |
| `vscrollbarPolicy` | `Gtk.PolicyType` | Vertical scroll policy |

**Use these instead of CSS `margin-*` / `padding-*` whenever possible.**

---

## Helper Patterns

### Icon Names

Use `IconNames` from `@shade/core/iconNames` for shell controls. New standard names must resolve through Adwaita or GTK's bundled resources; do not assume a name from another icon set exists. `pnpm test` checks the catalog with a standalone `Gtk.IconTheme` without requiring a display.

Adwaita is a runtime dependency of the packaged application, not just a system-module or development-shell dependency. This provides its resources without overriding the user's selected theme. The application adds its own moon-phase assets separately. Weather uses GWeather's symbolic names and a question mark when data is unavailable, not a missing glyph or a false weather condition.

The icon regression was exercised without a display (failing before the name corrections, passing afterwards). A disposable GTK/Hyprland VM also rendered the notification center and a gallery of the corrected symbols, including the custom moon asset.

### Activatable Cards

Add both `.card` and `.activatable` to get hover/active states:

```tsx
<Gtk.Box cssClasses={['card', 'activatable']}>
    {/* content */}
</Gtk.Box>
```

`GtkButton` with `.card` gets this automatically.

Native cards and boxed lists keep Adwaita's background, corners and interaction states. Their blurred shadow is replaced by a flat 1px edge only inside layer-shell panels: boot adds `.shell-surface` to every `Astal.Window` and `style.ts` scopes the rule to it, because a layer surface is sized to its card and clips or smears the blur. Regular toplevels (the Settings window) keep the native shadow, so never put `box-shadow` overrides on `.card` globally. Shell panels that are not cards (for example the switcher container) suppress their own focus outline.

### Validation States

Use `.error`, `.success`, or `.warning` on `GtkEntry` to indicate
input validation.

### Custom CSS

When you need custom CSS (e.g. backdrop-filter, animations), use
native variables so it adapts to theme changes:

```css
/* Good */
.my-widget {
    background-color: color-mix(in srgb, var(--card-bg-color) 55%, transparent);
    border-radius: var(--window-radius);
}

/* Bad — won't adapt to theme */
.my-widget {
    background-color: #313244;
    border-radius: 8px;
}
```

### Deprecation Notes

| Deprecated | Use Instead |
|------------|-------------|
| `.content` | `.boxed-list` |
| `.sidebar` | `.navigation-sidebar` + `GtkSeparator` |
| `.app-notification` | `AdwToastOverlay` |
| `.large-title` | `.title-1` |
| `.opaque` | `.suggested-action` with accent override |
| `.dim-label` | `.dimmed` |
| `@theme_bg_color` and other GTK3 `@theme_*` names | `--window-bg-color` and the other variables below (the shell's existing `@window_bg_color` usage is described under "Shell surface contract") |

## Style audit

`nix develop --impure -c python3 scripts/style_audit.py --out /tmp/style-audit`
boots the shell in the headless harness, opens Quick Settings, notifications,
launcher, a toast and Settings pages, and saves a screenshot and a
`debug-style-dump` for each scene. `--from-dir` audits existing dumps offline.
The report is `style-audit.json`; errors exit 1 (`--strict` also fails on
warnings). Dumps include rendered content; use a disposable session and check
the files before sharing them.

- **shadow** (error): blurred card edges in layer-shell surfaces and shadows
  that extend beyond the window. Native control shadows and intentional
  viewport clips are not card regressions.
- **spacing** (warning): CSS padding and margins, widget layout margins, and
  `GtkBox` spacing off the 4px grid and not a value named in this guide (plus
  1, 2, 6, 18px). Native controls keep their theme padding.
- **overflow**: allocation beyond the window (error: clipped) or beyond a
  non-scrolling parent's border box (warning); visible zero-size widgets
  (warning). Scrolled, clamped and revealer subtrees, hidden and transparent
  widgets are skipped.
- **label** (warning): natural size larger than allocation (truncation risk).
- **siblings** (warning): sibling `.card`s with the same classes and different
  padding.

Intentional exceptions go in `scripts/style-audit-allow.json` as
`{"rule", "window", "path", "message", "note"}` entries (glob patterns; omitted
keys match anything).
