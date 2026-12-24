# Window switcher

Sources: [`index.tsx`](../../packages/widgets/src/windowswitcher/index.tsx), [`item.tsx`](../../packages/widgets/src/windowswitcher/item.tsx), widget action [`widget.ts`](../../packages/widgets/src/windowswitcher/widget.ts).

The hidden full-edge focused-monitor `Astal.Window` uses `OVERLAY` and exclusive keyboard mode. It orders current Hyprland clients by the compositor's own focus history, read each time it opens, selects index 1 initially when more than one client exists, and clamps selection when clients disappear. Compositor bindings win over the focused surface while Super is held, so `Super+Tab` and `Super+Shift+Tab` are shell actions (`next-window`, `previous-window`) that open the switcher or move its selection, and `Super+Esc` (`lock-or-cancel`) closes it instead of locking. Releasing Super/Meta focuses the selected client after hiding/flushing the layer grab; a tap that releases Super before the surface owns the keyboard focuses it at once. Opened without Super (`shade-shell toggle windowswitcher`), arrows, Tab, Return and Escape reach the surface directly. This MRU state is not a persistence promise.

The window itself is transparent (it covers the monitor only to hold the keyboard grab). The visible panel is a centered box with `card`, `background` and `OPAQUE_SURFACE_CSS`, padded 12px; this is one of the documented exceptions in the [style guide's shell surface contract](../STYLEGUIDE.md#shell-surface-contract).

Manual: use the switcher shortcut with multiple disposable windows; test repeated Tab, reverse selection, a quick tap, Super release, Escape, and client disappearance. Verify focus returns to the intended client. Proposed checks, not recorded results.
