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
    RECORDING_DIR,
    requireCaptureFile,
    resolveBackend,
} from './utils';

const ICON_ERROR = 'dialog-error-symbolic';
const MSG_RECORDING_FAILED = 'Falha na gravação';
const STDERR_TAIL_LINES = 5;

export interface RecorderHooks {
    /** Current settings from the Screenshot service; `device` is null when audio is off or absent. */
    getAudioSettings(): {audio: boolean; device: string | null; quality: number};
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
    #handlerIds: number[] = [];
    #audioMissing = false;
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

        const {audio, device, quality} = this.#hooks.getAudioSettings();
        const {args, backendName} = buildRecordingArgs(
            backend,
            filename,
            options.geometry ? toGrimGeometry(options.geometry) : undefined,
            effectiveOutput,
            device,
            format,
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

        this.#audioMissing = audio && !device;
        this.#initState(proc, filename, backendName, forceBackend);
        this.#startDurationTimer();

        if (options.geometry && settings.showRecordingBoundary()) {
            this.#hooks.showBoundary(options.geometry);
        }

        const stderr: string[] = [];
        this.#handlerIds = [
            proc.connect('stderr', (_proc: Process, line: string) => {
                stderr.push(line);
                if (stderr.length > STDERR_TAIL_LINES) stderr.shift();
            }),
            proc.connect('exit', (_proc: Process, code: number, signaled: boolean) => {
                const status = `${signaled ? 'signal' : 'code'} ${code}`;
                this.#onExit(proc, options, backend, pref, status, stderr);
            }),
        ];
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
        for (const id of this.#handlerIds) proc.disconnect(id);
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
        pref: RecorderBackend,
        status: string,
        stderr: string[]
    ) {
        if (proc !== this.#process) return;
        const durationMs = Date.now() - this.#startTime;
        const durationStr = formatDuration(durationMs);
        const requested = this.#state === 'stopping';
        const name = this.#backendName;
        const summary = `${name} exited after ${durationStr} (${durationMs}ms, ${status})`;

        if (requested) {
            logger.info('screenshot', summary);
        } else {
            logger.error('screenshot', `${summary} unasked: ${stderr.join(' | ')}`);
        }

        if (
            !requested &&
            durationMs < 1000 &&
            !this.#isRetry &&
            backend === RecorderBackend.WL_SCREENREC &&
            pref === RecorderBackend.AUTO
        ) {
            logger.warn('screenshot', 'retrying with wf-recorder');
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

        this.#reset();
        this.#hooks.notifyState();
    }

    #announce(requested: boolean, durationStr: string) {
        if (requested && !GLib.file_test(this.#file, GLib.FileTest.EXISTS)) {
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
        const audioNote = this.#audioMissing
            ? '\nSem áudio: o dispositivo escolhido não foi encontrado.'
            : '';

        if (!requested) {
            const title = fileError ? MSG_RECORDING_FAILED : 'Gravação interrompida';
            const message = fileError
                ? `A gravação parou após ${durationStr} sem gerar um arquivo utilizável. Confira o espaço em disco e o alvo e grave de novo.`
                : `A gravação parou sozinha após ${durationStr}. Confira o arquivo parcial: ${this.#file}`;
            publishCapture({state: 'error', message});
            notify(title, message + audioNote, ICON_ERROR);
        } else if (fileError) {
            publishCapture({state: 'error', message: fileError});
        } else {
            publishCapture({state: 'result', kind: 'recording', path: this.#file});
            notify(
                'Gravação concluída',
                `Duração: ${durationStr}\nSalva em: ${this.#file}${audioNote}`,
                'media-playback-stop-symbolic'
            );
        }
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
