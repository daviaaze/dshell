import {Process} from '@shade/core/process';
import {bus} from '../../bus';
import {describe, expect, it, run} from '../../__tests__/test-runner';
import Touchpad from '../touchpad';

class Grabber {
    callbacks: ((process: Process, code: number, signaled: boolean) => void)[] = [];
    killed = false;
    connect(_name: string, callback: (process: Process, code: number, signaled: boolean) => void) {
        this.callbacks.push(callback);
        return this.callbacks.length;
    }
    exit() {
        for (const callback of this.callbacks) callback(this as unknown as Process, 1, false);
    }
    kill() {
        this.killed = true;
        this.exit();
    }
}

describe('Touchpad grabber lifecycle', () => {
    it('restores enabled state when the grabber exits and removes command subscriptions on dispose', () => {
        const originalSpawn = Process.subprocessv;
        const grabbers: Grabber[] = [];
        const hasEc = Touchpad.prototype.hasEcToggle;
        const readDevices = Touchpad.prototype.readDevices;
        Touchpad.prototype.hasEcToggle = () => false;
        Touchpad.prototype.readDevices = () => 'N: Name="Touchpad"\nH: Handlers=mouse0 event7';
        Process.subprocessv = (argv) => {
            expect(argv[0]).toBe('python3');
            expect(argv[3]).toBe('/dev/input/event7');
            const process = new Grabber();
            grabbers.push(process);
            return process as unknown as Process;
        };
        const touchpad = new Touchpad();
        try {
            touchpad.init();
            touchpad.enabled = false;
            expect(touchpad.enabled).toBe(false);
            grabbers[0].exit();
            expect(touchpad.enabled).toBe(true);
            touchpad.enabled = false;
            expect(grabbers.length).toBe(2);
            touchpad.dispose();
            expect(grabbers[1].killed).toBe(true);
            bus.emit('input:touchpad:toggle');
            expect(grabbers.length).toBe(2);
            touchpad.init();
            expect(touchpad.available).toBe(true);
        } finally {
            touchpad.dispose();
            Touchpad.prototype.hasEcToggle = hasEc;
            Touchpad.prototype.readDevices = readDevices;
            Process.subprocessv = originalSpawn;
        }
    });
});

const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** Stub the host probes for one test and restore them afterwards. */
async function withHost(
    host: {
        ec: boolean;
        devices?: string;
        ecState?: string;
        ecWrites?: boolean[];
        spawn?: (argv: string[]) => Process;
    },
    body: () => Promise<void>
) {
    const proto = Touchpad.prototype;
    const saved = {
        hasEc: proto.hasEcToggle,
        readDevices: proto.readDevices,
        readEc: proto.readEcState,
        writeEc: proto.writeEcState,
        spawn: Process.subprocessv,
    };
    proto.hasEcToggle = () => host.ec;
    proto.readDevices = () => host.devices ?? '';
    proto.readEcState = () => Promise.resolve(host.ecState ?? '1\n');
    proto.writeEcState = (enabled) => {
        host.ecWrites?.push(enabled);
    };
    if (host.spawn) Process.subprocessv = host.spawn;
    try {
        await body();
    } finally {
        proto.hasEcToggle = saved.hasEc;
        proto.readDevices = saved.readDevices;
        proto.readEcState = saved.readEc;
        proto.writeEcState = saved.writeEc;
        Process.subprocessv = saved.spawn;
    }
}

describe('Touchpad availability', () => {
    it.async('ignores toggles when no touchpad is present', async () => {
        let spawned = 0;
        const ecWrites: boolean[] = [];
        await withHost(
            {
                ec: false,
                ecWrites,
                spawn: () => {
                    spawned++;
                    return new Grabber() as unknown as Process;
                },
            },
            async () => {
                const touchpad = new Touchpad();
                touchpad.init();
                expect(touchpad.available).toBe(false);
                touchpad.enabled = false;
                touchpad.toggle();
                expect(touchpad.enabled).toBe(true);
                expect(spawned).toBe(0);
                expect(ecWrites.length).toBe(0);
                touchpad.dispose();
            }
        );
    });
});

describe('Touchpad EC toggle', () => {
    it.async(
        'adopts a toggle left off by a previous run and re-enables it on dispose',
        async () => {
            const ecWrites: boolean[] = [];
            await withHost({ec: true, ecState: '0\n', ecWrites}, async () => {
                const touchpad = new Touchpad();
                touchpad.init();
                await flush();
                expect(touchpad.enabled).toBe(false);
                expect(ecWrites.length).toBe(0);
                touchpad.dispose();
                expect(ecWrites).toEqual([true]);
                expect(touchpad.enabled).toBe(true);
            });
        }
    );

    it.async('does not let a late state read overwrite a user toggle', async () => {
        const ecWrites: boolean[] = [];
        await withHost({ec: true, ecState: '0\n', ecWrites}, async () => {
            const touchpad = new Touchpad();
            touchpad.init();
            touchpad.enabled = false;
            touchpad.enabled = true;
            await flush();
            expect(touchpad.enabled).toBe(true);
            expect(ecWrites).toEqual([false, true]);
            touchpad.dispose();
        });
    });
});

await run(import.meta.url);
