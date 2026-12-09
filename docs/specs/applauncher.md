# Application launcher

Sources: [`index.tsx`](../../packages/widgets/src/applauncher/index.tsx), [`launcher.ts`](../../packages/services/src/search/launcher.ts), [`shellState.ts`](../../packages/services/src/state/shellState.ts).

The focused-monitor `Astal.Window` uses on-demand keyboard input and follows the bar-side full-height anchor. Width is capped at 640 logical pixels and clamped for monitor scale/width, 4px window margins and vertical-bar reserve. Opening focuses the app search; Escape closes it. Enter launches the first fuzzy match for a non-empty query.

Clipboard history opens in its own panel via `Super+Shift+V`; it no longer shares the app search.

Manual: open by configured shell action, type app names and activate a result; try no-match state, Escape/reopen and switching to the clipboard panel. Repeat with a vertical bar and scaled/narrow monitor.
