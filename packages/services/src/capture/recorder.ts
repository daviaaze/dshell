import GLib from 'gi://GLib?version=2.0';
import logger from '@shade/core/logger';
import {Process} from '@shade/core/process';
import {getHyprland} from '../hyprland';
import {getScreenCaptureSettings} from '../settings/screenCapture';
import {toGrimGeometry} from './geometry';
import {type BoundaryGeometry, RecorderBackend, RecordingFormat} from './types';
import {
    buildRecordingArgs,
    captureBlocked,
    formatDuration,
    notify,
    publishCapture,
    requireCaptureFile,
    RECORDING_DIR,
    resolveBackend,
} from './utils';

const ICON_ERROR = 'dialog-error-symbolic';
const MSG_RECORDING_FAILED = 'Recording failed';

export interface RecorderHooks {
    /** Current audio settings from the Screenshot service. */
    getAudioSettings(): {audio: boolean; input: number; quality: number};
    /** Show the recording boundary for a global-compositor geometry. */
    showBoundary(geometry: BoundaryGeometry): void;
    hideBoundary(): void;
    /** Fired when `recording` changes (start, stop, failed spawn): also refreshes `elapsed`. */
    notifyState(): void;
    /** Fired by the 1 s timer: only `elapsed` changed. */
    notifyElapsed(): void;
}

/**
 * Recorder lifecycle. `spawning` covers the synchronous window between
 * accepting a start and owning a process; `stopping` is a user-requested stop
 * awaiting the process exit (also tells the exit handler this was no crash).
 */
type RecorderState = 'idle' | 'spawning' | 'recording' | 'stopping';

/**
 * Screen-recording pipeline: backend resolution, process lifecycle,
 * duration timer, exit handling with automatic wf-recorder fallback.
 *
 * Extracted from the Screenshot service — Screenshot owns the GObject
 * properties and delegates all recording work here.
 */
export class Recorder {
    #hooks: RecorderHooks;

    #state: RecorderState = 'idle';
    #process: Process | null = null;
    #exitHandlerId = 0;
    #startTime = 0;
    #file = '';
    #durationTimer: number | null = null;
    #elapsed = 0;
    // Resolved backend name, used by the exit handler to report the correct
    // backend in notifications; `#isRetry` marks the wf-recorder fallback.
    #isRetry = false;
    #backendName = '';

    constructor(hooks: RecorderHooks) {
        this.#hooks = hooks;
    }

    get recording(): boolean {
        return this.#state === 'recording' || this.#state === 'stopping';
    }

    get elapsed(): number {
        return this.#elapsed;
    }

    toggle() {
        if (this.recording) {
            this.stop();
        } else {
            this.start();
        }
    }

    start(
        options: {geometry?: BoundaryGeometry; output?: string} = {},
        forceBackend?: RecorderBackend
    ) {
        if (this.#state !== 'idle' || captureBlocked()) return;

        const settings = getScreenCaptureSettings();
        const pref = forceBackend ?? (settings.recorderBackend() as RecorderBackend);
        const backend = resolveBackend(pref);
        const format = settings.recordingFormat() as RecordingFormat;
        const ext = format === RecordingFormat.WEBM ? 'webm' : 'mp4';

        const filename = this.#resolveFilename(ext);
        const effectiveOutput =
            options.output ?? (options.geometry ? undefined : getHyprland()?.focusedMonitor?.name);

        const {audio, input, quality} = this.#hooks.getAudioSettings();
        const {args, backendName} = buildRecordingArgs(
            backend,
            filename,
            options.geometry ? toGrimGeometry(options.geometry) : undefined,
            effectiveOutput,
            audio,
            format,
            input,
            quality
        );

        publishCapture({state: 'busy', kind: 'recording'});
        logger.info('screenshot', `starting ${backendName} with args: ${args.join(' ')}`);

        this.#state = 'spawning';
        const proc = this.#spawn(args, backendName);
        if (!proc) {
            this.#state = 'idle';
            return;
        }

        this.#initState(proc, filename, backendName, forceBackend);
        this.#startDurationTimer();

        if (options.geometry && settings.showRecordingBoundary()) {
            this.#hooks.showBoundary(options.geometry);
        }

        this.#exitHandlerId = proc.connect('exit', () =>
            this.#onExit(proc, options, backend, pref)
        );
    }

    stop() {
        if (!this.#process || !this.recording) return;
        this.#state = 'stopping';
        try {
            this.#process.signal(2);
        } catch (e) {
            logger.warn(
                'screenshot',
                `SIGINT to recorder failed: ${e instanceof Error ? e.message : String(e)}`
            );
            try {
                this.#process.signal(15);
            } catch {
                /* already dead */
            }
        }
    }

    /** Ask the recorder to stop and forget it: no result is published after dispose. */
    dispose() {
        if (this.#durationTimer) {
            GLib.Source.remove(this.#durationTimer);
            this.#durationTimer = null;
        }
        const proc = this.#process;
        this.#process = null;
        this.#state = 'idle';
        if (!proc) return;
        proc.disconnect(this.#exitHandlerId);
        this.#exitHandlerId = 0;
        try {
            proc.signal(2);
        } catch {
            /* process may already be dead */
        }
    }

    // ── Internal ──

    #resolveFilename(ext: string): string {
        GLib.mkdir_with_parents(RECORDING_DIR, 0o755);
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        return `${RECORDING_DIR}/${timestamp}.${ext}`;
    }

    #spawn(args: string[], backendName: string): Process | null {
        try {
            return Process.subprocessv(args);
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            logger.error('screenshot', `failed to spawn ${backendName}: ${message}`);
            publishCapture({state: 'error', message: `Could not start ${backendName}: ${message}`});
            this.#hooks.notifyState();
            notify(MSG_RECORDING_FAILED, `Could not start ${backendName}: ${message}`, ICON_ERROR);
            return null;
        }
    }

    #initState(
        proc: Process,
        filename: string,
        backendName: string,
        forceBackend: RecorderBackend | undefined
    ) {
        this.#state = 'recording';
        this.#isRetry = forceBackend !== undefined;
        this.#file = filename;
        this.#startTime = Date.now();
        this.#elapsed = 0;
        this.#process = proc;
        this.#backendName = backendName;
        this.#hooks.notifyState();
    }

    #startDurationTimer() {
        this.#durationTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            this.#elapsed = Math.floor((Date.now() - this.#startTime) / 1000);
            this.#hooks.notifyElapsed();
            return this.recording;
        });
    }

    #onExit(
        proc: Process,
        options: {geometry?: BoundaryGeometry; output?: string},
        backend: RecorderBackend,
        pref: RecorderBackend
    ) {
        if (proc !== this.#process) return;
        const durationMs = Date.now() - this.#startTime;
        const durationStr = formatDuration(durationMs);
        const success = this.#state === 'stopping' || durationMs >= 1000;
        const name = this.#backendName || '';
        this.#exitHandlerId = 0;

        if (
            !success &&
            !this.#isRetry &&
            backend === RecorderBackend.WL_SCREENREC &&
            pref === RecorderBackend.AUTO
        ) {
            logger.warn(
                'screenshot',
                `${name} exited after ${durationMs}ms; retrying with wf-recorder`
            );
            this.#reset();
            if (captureBlocked()) {
                // start() would refuse silently and leave the busy feedback stuck.
                publishCapture({state: 'idle'});
                this.#hooks.notifyState();
                return;
            }
            this.start(options, RecorderBackend.WF_RECORDER);
            return;
        }

        logger.info('screenshot', `${name} exited after ${durationStr} (${durationMs}ms)`);

        if (
            success &&
            this.#state === 'stopping' &&
            !GLib.file_test(this.#file, GLib.FileTest.EXISTS)
        ) {
            // Stopped before the recorder created its file: a cancelled start, not a failure.
            publishCapture({state: 'idle'});
        } else if (success) {
            try {
                requireCaptureFile(this.#file);
                publishCapture({state: 'result', kind: 'recording', path: this.#file});
                notify(
                    'Recording stopped',
                    `Duration: ${durationStr}\nSaved to: ${this.#file}`,
                    'media-playback-stop-symbolic'
                );
            } catch (e) {
                publishCapture({
                    state: 'error',
                    message: e instanceof Error ? e.message : String(e),
                });
            }
        } else {
            const message = `${name} exited immediately (${durationMs}ms). Check geometry/output and that no other recorder is running.`;
            publishCapture({state: 'error', message});
            notify(MSG_RECORDING_FAILED, message, ICON_ERROR);
        }

        this.#reset();
        this.#hooks.notifyState();
    }

    #reset() {
        this.#state = 'idle';
        if (this.#durationTimer) {
            GLib.Source.remove(this.#durationTimer);
            this.#durationTimer = null;
        }
        this.#hooks.hideBoundary();
        this.#process = null;
        this.#file = '';
        this.#startTime = 0;
        this.#elapsed = 0;
        this.#backendName = '';
    }
}
