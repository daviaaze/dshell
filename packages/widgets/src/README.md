# Widget Code Convention

## Service–Widget Boundary

Widgets **declare**, services **execute**.

### ✅ Allowed in widgets

- `createBinding(service, 'prop')` for reactive state subscriptions
- Calling semantic command methods: `service.toggle()`, `service.stopRecording()`
- Simple UI logic: visibility toggles, focus management, animation state

### ❌ Forbidden in widgets

- **Shell commands**: no `Process.exec`, `Process.execAsync`, `GLib.spawn*`
- **Raw GI service types**: no `AstalAuth`, `Gtk4SessionLock`, `GWeather`, `Cairo`
- **Service lifecycle**: no `new AstalAuth.Pam()`, no `fingerprint.start()`, no brightness save/restore
- **Data transformation**: no extracting/parsing raw GWeather info, no JSON parsing of hyprctl output

### Rationale

Business logic, shell commands, and lifecycle management belong in services under `src/lib/services/`. Widgets should be pure UI — they bind to reactive properties and call high-level methods. This makes services testable and widgets replaceable.

### Guardrails

No lint rule enforces this boundary. It is held by review plus `scripts/check-main-loop.sh`, which flags synchronous subprocess use in `packages/widgets/src` and `packages/services/src`. Widgets must not import:

| Blocked import | Use instead |
|---|---|
| `@shade/core/process` | Service method (e.g. `SessionControl.logout()`) |
| `gi://AstalAuth*` | `AuthSession` service |
| `gi://Gtk4SessionLock*` | `AuthSession` service |
| `gi://GWeather*` | `Weather` service getters |
| `gi://cairo*` | Drawing methods on the relevant service |

## Shared components (`common/`)

Reusable UI used across bar, dock, quicksettings and settings; import each file directly (there is no barrel).

| Component | File |
|---|---|
| `QuickControlButton` | `quickControlButton.tsx` |
| `IconButton`, `IconMenuButton`, `setAccessibleName` | `iconButton.tsx` |
| `ActionButton` | `actionButton.tsx` |
| `LinkedBox`, `IconInfoRow` | `linkedBox.tsx`, `iconInfoRow.tsx` |
| `Slider` | `slider.tsx` |
| `AudioEndpointControl`, `getVolumeIcon` | `audioControl.tsx` |
| `Notification`, `PowerMenu`, `WeatherWidget` | `notification.tsx`, `powerMenu.tsx`, `weatherWidget.tsx` |
| `usePopoverCleanup` | `popoverCleanup.ts` |

Principles: single responsibility per component; no `get_default()` inside components (take data via props); prefer libadwaita classes (`card`, `linked`, `flat`, …); accept `Accessor<T>` for reactive props. New components: one named export per file, typed props, add a row above.

## Main-loop budget

Every service and widget shares one GLib main loop, so anything synchronous stalls frames shell-wide.

- **Build on demand.** Panels with many sub-views (Settings pages) register a `mount` per view with `createLazyBuilder` (`common/lazyBuilder.ts`), build on first visit, and `prebuild()` the rest in idle time. Anything that must inspect every view (search) calls `build(id)` first.
- **Constructors render defaults.** A component body does no I/O: no subprocess, no D-Bus round trip, no decoding of user files. Show a default or disabled state, load asynchronously, then apply the value. Writes that the load triggers must not be echoed back as user changes.
- **No subprocess spawn for reads.** A spawn costs 5–25 ms of main loop. Use Hyprland IPC (`CompositorPort`), `Gio.DBus` `call` with a callback, or a plain `/proc`/`/sys` read.
- **Decode images at display size, off the main thread** (`GdkPixbuf.Pixbuf.new_from_stream_at_scale_async`); never `Gtk.Image file=` for user-sized files.

## Gnim Dev Mode Compatibility

### QuickButton Factory Exports

QuickButton factory functions (returning `{widget, visible}`) **must use** `export default`
instead of `export const UppercaseName = …`.

Reason: gnim v2's dev server wraps `export const` declarations starting with uppercase
via `$$registerComponent`, which assumes the function returns a JSX node. QuickButton
factories return a `{widget: JSX, visible?: …}` object — the wrapper crashes with
`ctor is undefined` when `resolveNode` encounters this object.

Default exports (`export default (): QuickButton => { … }`) are not wrapped and are
compatible with both dev mode and the bundled nix build.

All button-grid children (`powerprofiles`, `bluetooth`, `conservation`, …) already
follow this convention.
