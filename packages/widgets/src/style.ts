import {registerStyleSheet} from '@shade/style/cssProvider';
import {SHELL_SURFACE_CLASS} from './common/surface';

/**
 * Widget-level CSS that cannot live on a widget's `css` prop.
 *
 * The `css` prop only applies when its value is a static string at
 * construction (gnim renderer quirk) — reactive `css={accessor}` never
 * renders. Use stylesheet classes for state-dependent styling instead.
 */
registerStyleSheet(`
/* Window switcher: opaque item background, accent when selected */
.switcher-item {
  background-color: var(--window-bg-color);
  border-radius: var(--window-radius);
}
.switcher-item-selected {
  background-color: var(--accent-bg-color);
  color: var(--accent-fg-color);
  border-radius: var(--window-radius);
}

/* Keep vertical text controls inside the fixed 48px bar viewport. */
button.bar-vertical-content-button,
.bar-vertical-content-button > button {
  padding-left: 0;
  padding-right: 0;
}

/* Bar clusters stay flat: no window shadow behind the transparent bar. */
.bar-window {
  background-color: transparent;
  box-shadow: none;
}

/* Layer-shell panels are sized to their card, so Adwaita's blurred card shadow is clipped at the
   surface edge and smeared over the opaque panel background. Inside them, cards and boxed lists
   get a flat 1px edge instead. The Settings window is a regular toplevel and keeps native shadows. */
.${SHELL_SURFACE_CLASS} .card,
.${SHELL_SURFACE_CLASS} .boxed-list,
.${SHELL_SURFACE_CLASS} .boxed-list-separate > row {
  box-shadow: 0 0 0 1px var(--border-color);
}

/* Switcher panel is a grab-focus container, not a control: no focus ring. */
.switcher-panel:focus {
  outline: none;
}

/* Dock running/focused indicator under the app icon. */
.status-running,
.status-active {
  min-width: 6px;
  min-height: 4px;
  border-radius: 2px;
  background-color: alpha(var(--window-fg-color), 0.5);
}
.status-active {
  min-width: 16px;
  background-color: var(--accent-bg-color);
}

/* Tray icon that asks for attention. */
.needs-attention {
  color: var(--warning-color);
}

/* Launcher row that Enter will start. */
.app-button-primary {
  background-color: alpha(var(--accent-bg-color), 0.2);
}

/* Quick-settings tiles: an active toggle uses the accent color so on/off reads at a glance. */
.quick-tile button.toggle:checked {
  background-color: var(--accent-bg-color);
  color: var(--accent-fg-color);
}
.quick-tile button.toggle:checked:hover {
  background-color: color-mix(in srgb, var(--accent-bg-color) 90%, white);
}
.quick-tile button.toggle:checked .dimmed {
  opacity: 0.85;
}
`);
