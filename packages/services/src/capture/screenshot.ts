import type Gdk from 'gi://Gdk?version=4.0';
import type Gio from 'gi://Gio?version=2.0';
import {property} from '@shade/core/decorators';
import {defineService} from '@shade/core/define';
import {Object, register} from 'gnim/gobject';
import {bus} from '../bus';
import {
    confirmArea as confirmAreaFlow,
    screenshotFullscreen,
    slurpAreaScreenshot,
    startRecordingAfterOverlayClose,
    useSlurpForSelection,
} from './captureFlow';
import {registerCommands} from './commands';
import RecordingPrefs from './prefs';
import {Recorder} from './recorder';
import {
    recordArea,
    recordOutput,
    recordOutputVisual,
    recordWindow,
    recordWindowByAddress,
    recordWindowVisual,
} from './recordTargets';
import {Stage} from './stage';
import type {
    BoundaryGeometry,
    CaptureMode,
    CaptureTarget,
    RecorderBackend,
    VirtualMonitor,
} from './types';
import {type CaptureUpdate, captureBlocked, observeCapture} from './utils';
import {createVirtualMonitor, removeVirtualMonitors} from './virtualMonitors';

export type {BoundaryGeometry, VirtualMonitor} from './types';
export {RecorderBackend, RecordingFormat} from './types';

/**
 * Screen capture service — GObject facade that owns all bindable state and
 * delegates work to focused collaborators:
 * - `recorder.ts`        recording pipeline (process lifecycle, backends)
 * - `stage.ts`           frozen-frame capture/crop (single freeze mechanism)
 * - `captureFlow.ts`     fullscreen/confirm capture flows
 * - `recordTargets.ts`   "record area/output/window" entry points
 * - `geometry.ts`        typed geometry parsing/conversion
 * - `virtualMonitors.ts` headless output management
 * - `commands.ts`        GAction registration
 *
 * Geometry is typed (`BoundaryGeometry`) across the whole domain; grim and
 * magick strings are produced only at process boundaries.
 */
@register
export default class Screenshot extends Object {
    private static instance: Screenshot | undefined;

    static get_default() {
        if (!Screenshot.instance) {
            Screenshot.instance = new Screenshot();
        }
        return Screenshot.instance;
    }

    #recorder = new Recorder({
        getAudioSettings: () => this.#prefs.snapshot(),
        showBoundary: (geometry) => this.showBoundary(geometry),
        hideBoundary: () => this.hideBoundary(),
        notifyState: () => {
            this.notify('recording');
            this.notify('recording-elapsed');
        },
        notifyElapsed: () => this.notify('recording-elapsed'),
    });

    #stage = new Stage(() => this.notify('stage-texture'));

    #prefs = new RecordingPrefs();

    // ── Overlay state ────────────────────────────────────────────
    #overlayOpen = false;
    #overlayPending = false;
    #overlayGeneration = 0;
    #overlayQuick = false;
    #selectedMode: CaptureMode = 'screenshot';
    #selectedTarget: CaptureTarget = 'fullscreen';

    #boundaryVisible = false;
    #boundaryGeometry: BoundaryGeometry | null = null;
    #virtualMonitors: VirtualMonitor[] = [];

    #captureBusy = false;
    #captureResult = '';
    #captureError = '';
    #captureKind = '';
    #captureObserverCleanup: (() => void) | undefined;

    @property
    get captureBusy() {
        return this.#captureBusy;
    }
    @property
    get captureResult() {
        return this.#captureResult;
    }
    @property
    get captureError() {
        return this.#captureError;
    }
    @property
    get captureKind() {
        return this.#captureKind;
    }

    #setCapture(update: CaptureUpdate) {
        this.#captureBusy = update.state === 'busy';
        this.#captureResult = update.state === 'result' ? update.path : '';
        this.#captureError = update.state === 'error' ? update.message : '';
        if (update.state === 'busy' || update.state === 'result') this.#captureKind = update.kind;
        else if (update.state === 'idle') this.#captureKind = '';
        this.notify('capture-busy');
        this.notify('capture-result');
        this.notify('capture-error');
        this.notify('capture-kind');
    }

    constructor(...args: ConstructorParameters<typeof Object>) {
        super(...args);
        this.#captureObserverCleanup = observeCapture((update) => this.#setCapture(update));
    }
    clearCaptureFeedback() {
        this.#setCapture({state: 'idle'});
    }

    @property
    get recordingElapsed() {
        return this.#recorder.elapsed;
    }

    @property
    get recording() {
        return this.#recorder.recording;
    }

    @property
    get prefs(): RecordingPrefs {
        return this.#prefs;
    }

    // ── Overlay state ─────────────────────────────────────────────

    @property
    get overlayOpen() {
        return this.#overlayOpen;
    }

    set overlayOpen(v: boolean) {
        if (v) {
            if (captureBlocked() || this.recording || this.#overlayOpen || this.#overlayPending) {
                // A rejected open must not leave the quick flag armed for a later overlay.
                if (!this.#overlayOpen && !this.#overlayPending) this.overlayQuick = false;
                return;
            }
            this.#overlayPending = true;
            void this.#openOverlay(++this.#overlayGeneration);
            return;
        }
        // Closing must also cancel a stage capture that has not opened yet.
        this.#overlayGeneration++;
        this.#overlayPending = false;
        this.#stage.cleanup();
        this.overlayQuick = false;
        if (!this.#overlayOpen) return;
        this.#overlayOpen = false;
        this.notify('overlay-open');
    }

    async #openOverlay(generation: number): Promise<void> {
        const captured = await this.#stage.capture();
        if (generation !== this.#overlayGeneration) return;
        this.#overlayPending = false;
        if (captureBlocked() || this.recording) {
            this.#stage.cleanup();
            this.overlayQuick = false;
            return;
        }
        if (!captured) {
            this.overlayQuick = false;
            this.#setCapture({
                state: 'error',
                message: 'Não foi possível capturar a tela para a seleção. Tente de novo.',
            });
            return;
        }
        this.#overlayOpen = true;
        this.notify('overlay-open');
        bus.emit('capture:screenshot:overlay');
    }

    /** Minimal area selection with explicit review and confirmation controls. */
    @property
    get overlayQuick() {
        return this.#overlayQuick;
    }

    set overlayQuick(v: boolean) {
        if (this.#overlayQuick === v) return;
        this.#overlayQuick = v;
        this.notify('overlay-quick');
    }

    @property
    get selectedMode() {
        return this.#selectedMode;
    }

    set selectedMode(v: CaptureMode) {
        this.#selectedMode = v;
        this.notify('selected-mode');
    }

    @property
    get selectedTarget() {
        return this.#selectedTarget;
    }

    set selectedTarget(v: CaptureTarget) {
        this.#selectedTarget = v;
        this.notify('selected-target');
    }

    /** @internal — used by captureFlow */
    get stageHasFrame(): boolean {
        return this.#stage.pixPath !== null;
    }

    // ── Stage ─────────────────────────────────────────────────────

    @property
    get stageTexture(): Gdk.Texture | null {
        return this.#stage.texture;
    }

    // ── Boundary ───────────────────────────────────────────────────────

    @property
    get boundaryVisible() {
        return this.#boundaryVisible;
    }

    set boundaryVisible(v: boolean) {
        if (this.#boundaryVisible === v) return;
        this.#boundaryVisible = v;
        this.notify('boundary-visible');
    }

    @property
    get boundaryGeometry() {
        return this.#boundaryGeometry;
    }

    set boundaryGeometry(v: BoundaryGeometry | null) {
        this.#boundaryGeometry = v;
        this.notify('boundary-geometry');
    }

    // ── Virtual monitors ──────────────────────────────────────────────

    @property
    get virtualMonitors() {
        return this.#virtualMonitors;
    }

    @property
    get virtualMonitorActive() {
        return this.#virtualMonitors.length > 0;
    }

    // ── Capture flows ──────────────────────────────────────────────────

    /** True while a new capture must be refused: locked session, recording, or one already in flight. */
    #captureInFlight(): boolean {
        return captureBlocked() || this.recording || this.#captureBusy;
    }

    /** Fullscreen grim capture (button/CLI path); area delegates to the
     *  configured engine (slurp subprocess or the in-shell overlay). */
    screenshot(fullscreen: boolean) {
        if (this.#captureInFlight()) return;
        if (!fullscreen) {
            if (useSlurpForSelection()) {
                this.#setCapture({state: 'busy', kind: 'screenshot'});
                slurpAreaScreenshot();
                return;
            }
            this.#selectedMode = 'screenshot';
            this.#selectedTarget = 'area';
            this.notify('selected-mode');
            this.notify('selected-target');
            this.overlayOpen = true;
            return;
        }
        this.#setCapture({state: 'busy', kind: 'screenshot'});
        screenshotFullscreen();
    }

    /**
     * Quick-select confirm: the user picked an area in the unified overlay.
     * Screenshots crop the frozen stage; recordings start after close.
     */
    confirmArea(geometry: BoundaryGeometry) {
        confirmAreaFlow(this, geometry);
    }

    /**
     * Overlay panel confirm: crop from the stage (screenshot) or close the
     * overlay and start recording. `geometry` is null for fullscreen.
     */
    confirmOverlay(
        target: 'fullscreen' | 'area' | 'window' | 'monitor',
        geometry: BoundaryGeometry | null
    ) {
        if (this.#captureInFlight()) return;
        if (this.#selectedMode === 'screenshot') {
            this.captureFromStage(geometry);
        } else {
            startRecordingAfterOverlayClose(this, geometry);
        }
    }

    async captureFromStage(geometry: BoundaryGeometry | null) {
        if (this.#captureInFlight()) return;
        this.#setCapture({state: 'busy', kind: 'screenshot'});
        const ok = await this.#stage.captureCrop(geometry);
        if (ok) {
            this.overlayOpen = false;
        } else if (this.#captureBusy) {
            // captureCrop refused (session locked) without publishing a result.
            this.#setCapture({state: 'idle'});
        }
    }

    // ── Recording ──────────────────────────────────────────────────────

    toggleRecording() {
        this.#recorder.toggle();
    }

    startRecording(
        options: {geometry?: BoundaryGeometry; output?: string} = {},
        forceBackend?: RecorderBackend
    ) {
        if (captureBlocked()) return;
        this.#recorder.start(options, forceBackend);
    }

    stopRecording() {
        this.#recorder.stop();
    }

    recordArea() {
        if (captureBlocked()) return;
        recordArea(this);
    }

    recordOutput(outputName?: string) {
        if (captureBlocked()) return;
        recordOutput(this, outputName);
    }

    recordOutputVisual() {
        if (captureBlocked()) return;
        recordOutputVisual(this);
    }

    recordWindowVisual() {
        if (captureBlocked()) return;
        recordWindowVisual(this);
    }

    recordWindowByAddress(address: string) {
        if (captureBlocked()) return;
        recordWindowByAddress(this, address);
    }

    recordWindow() {
        if (captureBlocked()) return;
        recordWindow(this);
    }

    // ── Overlay ────────────────────────────────────────────────────────

    toggleOverlay() {
        this.overlayOpen = !(this.#overlayOpen || this.#overlayPending);
    }
    showOverlay() {
        this.overlayOpen = true;
    }
    hideOverlay() {
        this.overlayOpen = false;
    }

    // ── Recording boundary ─────────────────────────────────────────────

    showBoundary(geometry: BoundaryGeometry) {
        this.boundaryGeometry = geometry;
        this.boundaryVisible = true;
    }

    hideBoundary() {
        this.boundaryVisible = false;
        this.boundaryGeometry = null;
    }

    // ── Virtual monitors ──────────────────────────────────────────────

    async createVirtualMonitor(resolution = '1920x1080', fps = 60): Promise<VirtualMonitor | null> {
        if (captureBlocked()) return null;
        const vm = await createVirtualMonitor(this.#virtualMonitors, resolution, fps);
        this.notify('virtual-monitors');
        this.notify('virtual-monitor-active');
        return vm;
    }

    async removeVirtualMonitors(): Promise<void> {
        await removeVirtualMonitors(this.#virtualMonitors);
        this.notify('virtual-monitors');
        this.notify('virtual-monitor-active');
    }

    /** Register GAction commands for screenshot/recording. */
    registerCommands(app: Gio.Application) {
        registerCommands(this, app);
    }

    dispose() {
        this.hideOverlay();
        this.#captureObserverCleanup?.();
        this.#captureObserverCleanup = undefined;
        this.#recorder.dispose();
        this.#stage.cleanup();
    }
}

defineService({name: 'Screenshot', service: Screenshot.get_default(), dependsOn: ['ShellState']});
