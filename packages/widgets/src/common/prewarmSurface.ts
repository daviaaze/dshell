import Astal from 'gi://Astal?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import ShellState from '@shade/services/state/shellState';

export interface PrewarmSurfaceOptions {
    /** True while the owner wants the window shown (or could show it); the prewarm yields. */
    wanted: () => boolean;
    /** Brackets the temporary map so the owner ignores its visibility/unmap side effects. */
    setPrewarming: (active: boolean) => void;
    /** Called once the window is back to its pre-warm state, or at once when skipped. */
    onSettled: () => void;
}

/** A layer surface that never reaches its first paint must not stay mapped. */
const SETTLE_TIMEOUT_MS = 400;

/**
 * Map a hidden window once, fully transparent and without keyboard interactivity, until its first
 * frame is painted, then unmap it. This creates the layer surface and GSK renderer and compiles the
 * first-frame resources off the user's path, so the first real show does not pay for them.
 *
 * Skipped while the screen is locked, the window is mapped, or the owner wants it shown. Returns a
 * cancel function (teardown) that restores the window synchronously.
 */
export function prewarmSurface(
    window: Astal.Window,
    {wanted, setPrewarming, onSettled}: PrewarmSurfaceOptions
): () => void {
    if (ShellState.get_default().screenlocked || window.visible || wanted()) {
        onSettled();
        return () => {};
    }

    const keymode = window.keymode;
    const opacity = window.opacity;
    let finished = false;
    let idleSource = 0;
    let timeoutSource = 0;
    let paintSource = 0;
    let mapSignal = 0;

    const finish = () => {
        if (finished) return;
        finished = true;
        for (const source of [idleSource, timeoutSource]) if (source) GLib.source_remove(source);
        if (mapSignal) window.disconnect(mapSignal);
        const clock = window.get_surface()?.get_frame_clock();
        if (clock && paintSource) clock.disconnect(paintSource);
        window.opacity = opacity;
        window.keymode = keymode;
        // The owner may have asked for the window while it was warming: keep it mapped then.
        if (!wanted()) window.set_visible(false);
        setPrewarming(false);
        onSettled();
    };
    const finishSoon = () => {
        if (idleSource) return;
        idleSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            idleSource = 0;
            finish();
            return GLib.SOURCE_REMOVE;
        });
    };

    setPrewarming(true);
    window.opacity = 0;
    window.keymode = Astal.Keymode.NONE;
    timeoutSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, SETTLE_TIMEOUT_MS, () => {
        timeoutSource = 0;
        finish();
        return GLib.SOURCE_REMOVE;
    });
    // The layer surface maps after the compositor's first configure; wait for the paint after it.
    mapSignal = window.connect('map', () => {
        window.disconnect(mapSignal);
        mapSignal = 0;
        const clock = window.get_surface()?.get_frame_clock();
        if (!clock) return finishSoon();
        paintSource = clock.connect('after-paint', finishSoon);
    });
    window.set_visible(true);
    return finish;
}
