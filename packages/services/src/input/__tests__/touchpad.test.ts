import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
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

describe('Touchpad EC toggle against a real sysfs-like file', () => {
    // The EC attribute is a fixed sysfs file that rejects atomic replace; a temp file stands in for it.
    const withEcFile = async (
        initial: string,
        body: (touchpad: Touchpad, path: string) => Promise<void>
    ) => {
        const directory = GLib.dir_make_tmp('shade-touchpad-test-XXXXXX');
        const path = `${directory}/touchpad`;
        GLib.file_set_contents(path, new TextEncoder().encode(initial));
        const saved = {readDevices: Touchpad.prototype.readDevices, spawn: Process.subprocessv};
        Touchpad.prototype.readDevices = () => '';
        Process.subprocessv = () => {
            throw new Error('the EC path must not spawn a grabber');
        };
        try {
            const touchpad = new Touchpad();
            touchpad.ecPath = path;
            await body(touchpad, path);
        } finally {
            Touchpad.prototype.readDevices = saved.readDevices;
            Process.subprocessv = saved.spawn;
            Gio.File.new_for_path(path).delete(null);
            Gio.File.new_for_path(directory).delete(null);
        }
    };
    const contents = (path: string) => new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    /** A real file read is a Gio async call: spin the main loop until `condition` holds. */
    const settle = async (condition: () => boolean) => {
        const deadline = GLib.get_monotonic_time() + 3_000_000;
        while (!condition() && GLib.get_monotonic_time() < deadline) {
            const {promise, resolve} = Promise.withResolvers<void>();
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            });
            await promise;
        }
    };

    it.async(
        'toggles by rewriting the attribute in place, leaving no temp files behind',
        async () => {
            await withEcFile('1\n', async (touchpad, path) => {
                touchpad.init();
                await flush();
                expect(touchpad.available).toBe(true);
                touchpad.enabled = false;
                expect(contents(path)).toBe('0\n');
                touchpad.toggle();
                expect(contents(path)).toBe('1\n');
                const entries: string[] = [];
                const dir = Gio.File.new_for_path(path).get_parent()!;
                const iterator = dir.enumerate_children('standard::name', 0, null);
                for (let info = iterator.next_file(null); info; info = iterator.next_file(null))
                    entries.push(info.get_name());
                expect(entries).toEqual(['touchpad']);
                touchpad.dispose();
            });
        }
    );

    it.async(
        'adopts an off state from the file without writing and restores it on dispose',
        async () => {
            await withEcFile('0\n', async (touchpad, path) => {
                touchpad.init();
                await settle(() => !touchpad.enabled);
                expect(touchpad.enabled).toBe(false);
                expect(contents(path)).toBe('0\n');
                touchpad.dispose();
                expect(contents(path)).toBe('1\n');
            });
        }
    );

    it.async('is unavailable when the attribute file is absent', async () => {
        await withEcFile('1\n', async (touchpad) => {
            touchpad.ecPath = '/nonexistent/shade-touchpad';
            touchpad.init();
            expect(touchpad.available).toBe(false);
            touchpad.enabled = false;
            expect(touchpad.enabled).toBe(true);
        });
    });
});

await run(import.meta.url);
