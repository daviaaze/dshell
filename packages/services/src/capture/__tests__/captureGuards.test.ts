import GLib from 'gi://GLib?version=2.0';
import {Process} from '@shade/core/process';
import {initSettingsRoot} from '@shade/core/settingsRegistry';
import {describe, expect, it, run} from '../../__tests__/test-runner';
import {getScreenCaptureSettings} from '../../settings/screenCapture';
import ShellState from '../../state/shellState';
import {Recorder} from '../recorder';
import Screenshot from '../screenshot';
import {RecorderBackend} from '../types';
import {type CaptureUpdate, observeCapture, publishCapture} from '../utils';

initSettingsRoot();
// The memory backend defaults to recording audio, which would query the real PipeWire.
getScreenCaptureSettings().setRecordAudio(false);

const geometry = {x: 0, y: 0, width: 100, height: 100};

class FakeProcess {
    #handlers = new Map<number, {name: string; callback: (...args: unknown[]) => void}>();
    #nextId = 1;
    file: string;
    signals: number[] = [];

    constructor(argv: string[]) {
        this.file = argv[argv.indexOf('-f') + 1];
    }

    connect(name: string, callback: (...args: unknown[]) => void): number {
        this.#handlers.set(this.#nextId, {name, callback});
        return this.#nextId++;
    }

    disconnect(id: number): void {
        this.#handlers.delete(id);
    }

    signal(signum: number): void {
        this.signals.push(signum);
    }

    get listeners(): number {
        return this.#handlers.size;
    }

    /** The recorder process exits. */
    exit(code = 0): void {
        for (const {name, callback} of [...this.#handlers.values()]) {
            if (name === 'exit') callback(this, code, false);
        }
    }
}

/** Runs `body` with recorder processes replaced by controllable fakes and no real notify-send. */
function withFakeRecorderProcess(
    body: (spawned: FakeProcess[], notifications: string[]) => void
): void {
    const originalSpawn = Process.subprocessv;
    const originalFind = Process.findBinary;
    const originalExec = Process.execAsyncv;
    const spawned: FakeProcess[] = [];
    const notifications: string[] = [];
    Process.subprocessv = (argv) => {
        const proc = new FakeProcess(argv);
        spawned.push(proc);
        return proc as unknown as Process;
    };
    Process.execAsyncv = async (argv) => {
        notifications.push(argv.slice(-2).join('\n'));
        return '';
    };
    // AUTO resolves to wl-screenrec when installed: exercises the wf-recorder fallback.
    Process.findBinary = (name: string) =>
        name === 'wl-screenrec' ? '/usr/bin/wl-screenrec' : name;
    try {
        body(spawned, notifications);
    } finally {
        Process.subprocessv = originalSpawn;
        Process.findBinary = originalFind;
        Process.execAsyncv = originalExec;
    }
}

/** Records, lets `seconds` pass, then lets `end` finish the fake recorder. */
function recordFor(
    seconds: number,
    content: string | null,
    end: (recorder: Recorder, proc: FakeProcess) => void,
    device: string | null = null,
    audio = false
): {updates: CaptureUpdate[]; notifications: string[]; file: string} {
    const updates: CaptureUpdate[] = [];
    let sent: string[] = [];
    let file = '';
    const now = Date.now;
    withFakeRecorderProcess((spawned, notifications) => {
        sent = notifications;
        const recorder = makeRecorder({audio, device, quality: 1});
        const stop = observeCapture((update) => updates.push(update));
        try {
            recorder.start({output: 'A'}, RecorderBackend.WF_RECORDER);
            file = spawned[0].file;
            if (content !== null) GLib.file_set_contents(file, new TextEncoder().encode(content));
            const later = now() + seconds * 1000;
            Date.now = () => later;
            end(recorder, spawned[0]);
        } finally {
            Date.now = now;
            stop();
            recorder.dispose();
            if (file) GLib.unlink(file);
        }
    });
    return {updates, notifications: sent, file};
}

function makeRecorder(
    settings = {audio: false, device: null as string | null, quality: 1}
): Recorder {
    return new Recorder({
        getAudioSettings: () => settings,
        showBoundary: () => {},
        hideBoundary: () => {},
        notifyState: () => {},
        notifyElapsed: () => {},
    });
}

describe('Capture in-flight guards', () => {
    it('refuses a screenshot while recording and keeps the recording feedback', () => {
        withFakeRecorderProcess((spawned) => {
            const originalExec = Process.execAsyncv;
            const screenshot = new Screenshot();
            let execs = 0;
            Process.execAsyncv = async () => {
                execs++;
                return '';
            };
            try {
                screenshot.startRecording({output: 'TEST'});
                expect(screenshot.recording).toBe(true);
                expect(screenshot.captureKind).toBe('recording');

                screenshot.screenshot(true);
                screenshot.screenshot(false);
                screenshot.confirmArea(geometry);
                screenshot.confirmOverlay('fullscreen', null);
                void screenshot.captureFromStage(geometry);

                expect(execs).toBe(0);
                expect(screenshot.captureBusy).toBe(true);
                expect(screenshot.captureKind).toBe('recording');
                expect(spawned.length).toBe(1);
            } finally {
                screenshot.dispose();
                Process.execAsyncv = originalExec;
            }
        });
    });

    it('does not start a second capture while one is in flight', () => {
        const originalExec = Process.execAsyncv;
        const screenshot = new Screenshot();
        let execs = 0;
        Process.execAsyncv = async () => {
            execs++;
            return '';
        };
        try {
            publishCapture({state: 'busy', kind: 'screenshot'});
            expect(screenshot.captureBusy).toBe(true);
            screenshot.screenshot(true);
            screenshot.confirmArea(geometry);
            expect(execs).toBe(0);
            expect(screenshot.captureKind).toBe('screenshot');
        } finally {
            screenshot.dispose();
            Process.execAsyncv = originalExec;
        }
    });

    it('drops the quick-selection flag when an overlay open is refused', () => {
        withFakeRecorderProcess(() => {
            const screenshot = new Screenshot();
            const state = ShellState.get_default();
            try {
                screenshot.startRecording({output: 'TEST'});
                screenshot.overlayQuick = true;
                screenshot.overlayOpen = true;
                expect(screenshot.overlayOpen).toBe(false);
                expect(screenshot.overlayQuick).toBe(false);

                screenshot.stopRecording();
                state.screenlocked = true;
                screenshot.overlayQuick = true;
                screenshot.overlayOpen = true;
                expect(screenshot.overlayQuick).toBe(false);
            } finally {
                state.screenlocked = false;
                screenshot.dispose();
            }
        });
    });
});

describe('Recorder lifecycle', () => {
    it('ignores a second start and a repeated stop while recording', () => {
        withFakeRecorderProcess((spawned) => {
            const recorder = makeRecorder();
            try {
                recorder.start({output: 'A'});
                recorder.start({output: 'B'});
                expect(spawned.length).toBe(1);
                recorder.stop();
                expect(recorder.recording).toBe(true);
                // An exit after a requested stop is a stop, never a crash retry.
                spawned[0].exit();
                expect(recorder.recording).toBe(false);
                expect(spawned.length).toBe(1);
            } finally {
                recorder.dispose();
            }
        });
    });

    it('publishes nothing and keeps no handler after dispose', () => {
        withFakeRecorderProcess((spawned) => {
            const recorder = makeRecorder();
            const updates: CaptureUpdate[] = [];
            recorder.start({output: 'A'});
            const stop = observeCapture((update) => updates.push(update));
            try {
                recorder.dispose();
                expect(recorder.recording).toBe(false);
                expect(spawned[0].listeners).toBe(0);
                expect(spawned[0].signals).toEqual([2]);
                spawned[0].exit();
                expect(updates).toEqual([]);
            } finally {
                stop();
            }
        });
    });

    it('resets to idle instead of silently stalling when the retry is blocked by a lock', () => {
        withFakeRecorderProcess((spawned) => {
            const recorder = makeRecorder();
            const state = ShellState.get_default();
            const updates: CaptureUpdate[] = [];
            const stop = observeCapture((update) => updates.push(update));
            try {
                recorder.start({output: 'A'});
                expect(updates.at(-1)).toEqual({state: 'busy', kind: 'recording'});
                // wl-screenrec dies immediately under AUTO: a wf-recorder retry is due,
                // but the session was locked meanwhile.
                state.screenlocked = true;
                spawned[0].exit();
                expect(spawned.length).toBe(1);
                expect(recorder.recording).toBe(false);
                expect(updates.at(-1)).toEqual({state: 'idle'});
            } finally {
                state.screenlocked = false;
                stop();
                recorder.dispose();
            }
        });
    });

    it('retries once with wf-recorder when the preferred backend dies at once', () => {
        withFakeRecorderProcess((spawned) => {
            const recorder = makeRecorder();
            try {
                recorder.start({output: 'A'});
                spawned[0].exit();
                expect(spawned.length).toBe(2);
                expect(recorder.recording).toBe(true);
            } finally {
                recorder.dispose();
            }
        });
    });
});

describe('Recorder exit', () => {
    it('announces a requested stop as finished', () => {
        const {updates, notifications, file} = recordFor(5, 'video', (recorder, proc) => {
            recorder.stop();
            proc.exit();
        });
        expect(updates.at(-1)).toEqual({state: 'result', kind: 'recording', path: file});
        expect(notifications.length).toBe(1);
        expect(notifications[0].includes('Gravação concluída')).toBe(true);
    });

    it('says in the result that a missing audio device left the recording silent', () => {
        const {notifications} = recordFor(
            5,
            'video',
            (recorder, proc) => {
                recorder.stop();
                proc.exit();
            },
            null,
            true
        );
        expect(notifications[0].includes('Sem áudio')).toBe(true);
    });

    it('announces an unasked exit as interrupted and points to the partial file', () => {
        const {updates, notifications, file} = recordFor(12, 'video', (_recorder, proc) =>
            proc.exit(1)
        );
        expect(updates.at(-1)?.state).toBe('error');
        expect(notifications.length).toBe(1);
        expect(notifications[0].startsWith('Gravação interrompida')).toBe(true);
        expect(notifications[0].includes('12s')).toBe(true);
        expect(notifications[0].includes(file)).toBe(true);
    });

    it('announces an unasked exit without a usable file as a failure', () => {
        for (const content of [null, '']) {
            const {updates, notifications, file} = recordFor(12, content, (_recorder, proc) =>
                proc.exit()
            );
            expect(updates.at(-1)?.state).toBe('error');
            expect(notifications[0].startsWith('Falha na gravação')).toBe(true);
            expect(notifications[0].includes(file)).toBe(false);
        }
    });
});

await run(import.meta.url);
