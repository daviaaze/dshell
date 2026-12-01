import {initSettingsRoot} from '@shade/core/settingsRegistry';
import {Process} from '@shade/core/process';
import {describe, expect, it, run} from '../../__tests__/test-runner';
import ShellState from '../../state/shellState';
import {Recorder} from '../recorder';
import Screenshot from '../screenshot';
import {observeCapture, publishCapture, type CaptureUpdate} from '../utils';

initSettingsRoot();

const geometry = {x: 0, y: 0, width: 100, height: 100};

class FakeProcess {
    #handlers = new Map<number, () => void>();
    #nextId = 1;
    signals: number[] = [];

    connect(_name: string, callback: () => void): number {
        this.#handlers.set(this.#nextId, callback);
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
    exit(): void {
        for (const handler of [...this.#handlers.values()]) handler();
    }
}

/** Runs `body` with recorder processes replaced by controllable fakes. */
function withFakeRecorderProcess(body: (spawned: FakeProcess[]) => void): void {
    const originalSpawn = Process.subprocessv;
    const originalFind = Process.findBinary;
    const spawned: FakeProcess[] = [];
    Process.subprocessv = () => {
        const proc = new FakeProcess();
        spawned.push(proc);
        return proc as unknown as Process;
    };
    // AUTO resolves to wl-screenrec when installed: exercises the wf-recorder fallback.
    Process.findBinary = (name: string) =>
        name === 'wl-screenrec' ? '/usr/bin/wl-screenrec' : name;
    try {
        body(spawned);
    } finally {
        Process.subprocessv = originalSpawn;
        Process.findBinary = originalFind;
    }
}

function makeRecorder(): Recorder {
    return new Recorder({
        getAudioSettings: () => ({audio: false, input: -1, quality: 1}),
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

await run(import.meta.url);
