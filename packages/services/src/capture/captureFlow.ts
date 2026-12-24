import GLib from 'gi://GLib?version=2.0';
import logger from '@shade/core/logger';
import {Process} from '@shade/core/process';
import {bus} from '../bus';
import {getScreenCaptureSettings} from '../settings/screenCapture';
import {parseGrimGeometry, toGrimGeometry} from './geometry';
import type {BoundaryGeometry, ScreenshotHandle} from './types';
import {
    captureBlocked,
    finalizeImage,
    freshScreenshotFilename,
    GRIM_BIN,
    notify,
    publishCapture,
} from './utils';

/**
 * Capture flows — fullscreen/area screenshot entry points and the overlay
 * confirm paths. Each function drives the service's public API.
 *
 * With the frozen stage as the single freeze mechanism there is no
 * unfreeze choreography: screenshots crop the already-captured stage
 * (no race), and only recording starts need the idle callback so the
 * overlay window has unmapped before the recorder grabs live frames.
 */

/** Fullscreen live screenshot (grim, no stage). */
export async function screenshotFullscreen() {
    if (captureBlocked()) return;
    try {
        const filename = freshScreenshotFilename();
        await Process.execAsyncv([GRIM_BIN, filename]);
        await finalizeImage(filename, false);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('screenshot', 'capture failed:', error);
        publishCapture({state: 'error', message});
    }
}

/**
 * Interactive area geometry via the slurp subprocess (battle-tested
 * wlroots region selector). Returns null if the user cancelled or the
 * selection could not be parsed. Non-blocking: execAsyncv, so the
 * shell main loop stays alive during selection.
 *
 * slurp emits grim-format "x,y WxH" in global compositor coordinates,
 * the same space grim -g expects — no monitor math needed.
 */
export async function slurpGeometry(): Promise<BoundaryGeometry | null> {
    if (captureBlocked()) return null;
    const slurp = Process.findBinary('slurp');
    if (!slurp) {
        logger.error('screenshot', 'slurp not found on PATH');
        notify(
            'Falha na captura',
            'O slurp não está instalado. Instale-o ou use o painel.',
            'dialog-error-symbolic'
        );
        return null;
    }
    try {
        const out = await Process.execAsyncv([slurp, '-f', '%x,%y %wx%h']);
        if (captureBlocked()) return null;
        const geometry = parseGrimGeometry(out);
        if (!geometry) {
            logger.error('screenshot', `slurp returned unparsable geometry: ${out}`);
            return null;
        }
        return geometry;
    } catch {
        // slurp exits non-zero on Esc/cancel — treat as user cancellation.
        logger.info('screenshot', 'area selection cancelled');
        return null;
    }
}

/** Whether the configured area-selection engine is slurp (not the overlay). */
export function useSlurpForSelection(): boolean {
    return getScreenCaptureSettings().areaSelectionEngine() === 'slurp';
}

/** Slurp-based area screenshot: select via slurp, then live grim capture. */
export async function slurpAreaScreenshot() {
    if (captureBlocked()) return;
    try {
        const geometry = await slurpGeometry();
        if (!geometry) {
            publishCapture({state: 'idle'});
            return;
        }
        await captureGeometryLive(geometry);
    } catch (e) {
        publishCapture({state: 'error', message: e instanceof Error ? e.message : String(e)});
    }
}

/** Slurp-based area recording: select via slurp, then record that geometry. */
export async function slurpAreaRecording(ss: ScreenshotHandle) {
    if (captureBlocked()) return;
    try {
        const geometry = await slurpGeometry();
        if (!geometry) {
            publishCapture({state: 'idle'});
            return;
        }
        ss.startRecording({geometry});
        bus.emit('capture:record:area');
    } catch (e) {
        publishCapture({state: 'error', message: e instanceof Error ? e.message : String(e)});
    }
}

/** Live grim capture of a global-compositor geometry (no stage frame). */
export async function captureGeometryLive(geometry: BoundaryGeometry) {
    if (captureBlocked()) return;
    try {
        const filename = freshScreenshotFilename();
        await Process.execAsyncv([GRIM_BIN, '-g', toGrimGeometry(geometry), filename]);
        await finalizeImage(filename, true);
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        logger.error('screenshot', 'grim failed:', e);
        publishCapture({state: 'error', message});
    }
}

/**
 * Quick-select confirm (replaces the old region-selector flow): crop the
 * stage for screenshots, or close the overlay and start recording. Ignored
 * while another capture is in flight so it cannot overwrite its feedback.
 */
export function confirmArea(ss: ScreenshotHandle, geometry: BoundaryGeometry) {
    if (captureBlocked() || ss.recording || ss.captureBusy) return;
    if (ss.selectedMode === 'screenshot') {
        if (ss.stageHasFrame) {
            // captureCrop localizes to stage coords and emits the event
            ss.captureFromStage(geometry);
        } else {
            ss.overlayOpen = false;
            publishCapture({state: 'busy', kind: 'screenshot'});
            captureGeometryLive(geometry);
        }
        return;
    }

    startRecordingAfterOverlayClose(ss, geometry);
}

/**
 * Close the overlay, wait for an idle callback (after widget unmap),
 * then start recording. Only recording needs this: the recorder grabs
 * live frames, so the overlay window must be gone first.
 */
export function startRecordingAfterOverlayClose(
    ss: ScreenshotHandle,
    geometry: BoundaryGeometry | null
) {
    ss.overlayOpen = false;
    if (captureBlocked()) return;
    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        if (captureBlocked()) return GLib.SOURCE_REMOVE;
        if (geometry) {
            ss.startRecording({geometry});
            bus.emit('capture:record:area');
        } else {
            ss.toggleRecording();
            bus.emit('capture:record');
        }
        return GLib.SOURCE_REMOVE;
    });
}
