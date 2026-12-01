/**
 * Crash-restart lifecycle of the Hypridle service, driven through the runtime
 * seams (fake child, timer, clock and pkill) so no real process or sleep is used.
 */

import GLib from 'gi://GLib?version=2.0';
import type {Accessor} from 'gnim';
import Hypridle from '../power/hypridle';
import {HYPRIDLE_CONFIG_PATH} from '../power/hypridleConfig';
import {describe, expect, it, run} from './test-runner';

const SECOND_US = 1_000_000;

function accessor<T>(value: T): Accessor<T> {
    const fn = (() => value) as Accessor<T>;
    fn.subscribe = () => () => {};
    return fn;
}

const settings = () => ({
    autoLockEnabled: accessor(true),
    idleTimeout: accessor(300),
    screenDimEnabled: accessor(true),
    screenDimTimeout: accessor(240),
    dpmsEnabled: accessor(true),
    dpmsTimeout: accessor(600),
    suspendEnabled: accessor(false),
    suspendTimeout: accessor(1800),
    setAutoLockEnabled: () => {},
    setIdleTimeout: () => {},
    setScreenDimEnabled: () => {},
    setScreenDimTimeout: () => {},
    setDpmsEnabled: () => {},
    setDpmsTimeout: () => {},
    setSuspendEnabled: () => {},
    setSuspendTimeout: () => {},
});

type ExitCb = (child: never, code: number, signaled: boolean) => void;

class FakeChild {
    kills = 0;
    #onExit: ExitCb | null = null;
    kill() {
        this.kills++;
    }
    connect(_signal: 'exit', cb: ExitCb) {
        this.#onExit = cb;
    }
    /** The process ends by itself (or, after kill(), the late exit signal arrives). */
    exit(code = 1) {
        this.#onExit?.(undefined as never, code, false);
    }
}

async function flush() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Builds a Hypridle wired to fakes. `manualExec` leaves each pkill pending until released. */
function rig(manualExec = false) {
    const children: FakeChild[] = [];
    const spawnArgv: string[][] = [];
    const execArgv: string[][] = [];
    const releases: (() => void)[] = [];
    let now = 0;
    const slot: {pending: {ms: number; cb: () => void} | null} = {pending: null};
    const timer = {
        start(ms: number, cb: () => void) {
            slot.pending = {ms, cb};
        },
        cancel() {
            slot.pending = null;
        },
    };
    const h = new Hypridle();
    h.init(settings(), {
        available: true,
        writeConfig: () => {},
        restoreBrightness: () => {},
        deleteConfig: () => {},
        timer,
        now: () => now,
        spawn: (argv) => {
            spawnArgv.push(argv);
            const child = new FakeChild();
            children.push(child);
            return child;
        },
        exec: (argv) => {
            execArgv.push(argv);
            if (!manualExec) return Promise.resolve();
            const {promise, resolve} = Promise.withResolvers<void>();
            releases.push(resolve);
            return promise;
        },
    });
    return {
        h,
        children,
        spawnArgv,
        execArgv,
        releases,
        advance: (seconds: number) => {
            now += seconds * SECOND_US;
        },
        /** Delay of the pending crash restart, or null. */
        get delay() {
            return slot.pending?.ms ?? null;
        },
        /** Fire the pending crash restart as the main loop would. */
        async fire() {
            const p = slot.pending;
            slot.pending = null;
            p?.cb();
            await flush();
        },
        async crash(index = children.length - 1) {
            children[index].exit();
            await flush();
        },
    };
}

describe('Hypridle crash restart', () => {
    it.async('restarts after 1 s, 2 s, 4 s then gives up', async () => {
        const r = rig();
        await flush();
        expect(r.children.length).toBe(1);

        const delays: (number | null)[] = [];
        for (let i = 0; i < 3; i++) {
            r.advance(1);
            await r.crash();
            delays.push(r.delay);
            await r.fire();
        }
        expect(delays.join(',')).toBe('1000,2000,4000');
        expect(r.children.length).toBe(4);

        r.advance(1);
        await r.crash();
        expect(r.delay).toBe(null);
        expect(r.children.length).toBe(4);
    });

    it.async('a settings change after giving up resets the streak', async () => {
        const r = rig();
        await flush();
        for (let i = 0; i < 3; i++) {
            r.advance(1);
            await r.crash();
            await r.fire();
        }
        r.advance(1);
        await r.crash();
        expect(r.delay).toBe(null);

        r.h.apply();
        await flush();
        expect(r.children.length).toBe(5);
        r.advance(1);
        await r.crash();
        expect(r.delay).toBe(1000);
    });

    it.async('an instance that ran 60 s resets the streak; 59 s does not', async () => {
        const r = rig();
        await flush();
        // Two quick crashes: next backoff would be 4 s.
        for (let i = 0; i < 2; i++) {
            r.advance(1);
            await r.crash();
            await r.fire();
        }
        r.advance(59);
        await r.crash();
        expect(r.delay).toBe(4000);
        await r.fire();

        // Streak is now at the limit; a healthy 60 s run starts over.
        r.advance(60);
        await r.crash();
        expect(r.delay).toBe(1000);
    });

    it.async('a shell-initiated restart or stop never schedules a restart', async () => {
        const r = rig();
        await flush();
        const first = r.children[0];

        r.h.apply(); // restart: kills `first`, spawns a replacement
        await flush();
        expect(first.kills).toBe(1);
        expect(r.children.length).toBe(2);
        first.exit(); // late exit signal of the killed instance
        await flush();
        expect(r.delay).toBe(null);
        expect(r.children.length).toBe(2);

        const second = r.children[1];
        r.h.stop();
        await flush();
        expect(second.kills).toBe(1);
        second.exit();
        await flush();
        expect(r.delay).toBe(null);
        expect(r.children.length).toBe(2);
    });

    it.async('stop during a pending backoff cancels the restart', async () => {
        const r = rig();
        await flush();
        r.advance(1);
        await r.crash();
        expect(r.delay).toBe(1000);

        r.h.stop();
        await flush();
        expect(r.delay).toBe(null);
        expect(r.children.length).toBe(1);
    });

    it.async('a stop racing a restart whose pkill is pending never spawns', async () => {
        const r = rig(true);
        await flush(); // the initial restart's pkill is now pending
        r.releases.shift()?.();
        await flush();
        expect(r.children.length).toBe(1);

        r.h.apply(); // restart #2, pkill pending
        await flush();
        r.h.stop(); // queued behind it
        await flush();
        while (r.releases.length) r.releases.shift()?.();
        await flush();
        expect(r.children.length).toBe(1);
        expect(r.children[0].kills).toBe(1);
    });

    it.async('overlapping restarts spawn exactly one new instance, pkill serialized', async () => {
        const r = rig(true);
        await flush(); // the initial restart's pkill is now pending
        r.releases.shift()?.();
        await flush();
        expect(r.children.length).toBe(1);

        r.h.apply();
        r.h.apply();
        await flush();
        // The second pkill must not start before the first finished.
        expect(r.execArgv.length).toBe(2);
        r.releases.shift()?.();
        await flush();
        expect(r.execArgv.length).toBe(3);
        expect(r.children.length).toBe(1);
        r.releases.shift()?.();
        await flush();
        expect(r.children.length).toBe(2);
        expect(r.children[1].kills).toBe(0);
    });

    it.async('pkill is scoped to this shell config path', async () => {
        const r = rig();
        await flush();
        const [argv] = r.execArgv;
        expect(argv[0]).toBe('pkill');
        expect(argv[1]).toBe('-f');
        const pattern = new RegExp(argv[2]);
        expect(pattern.test(`hypridle -c ${HYPRIDLE_CONFIG_PATH}`)).toBe(true);
        expect(pattern.test('hypridle -c /home/other/.config/hypridle/hypridle.conf')).toBe(false);
        expect(pattern.test(`hypridle -c ${HYPRIDLE_CONFIG_PATH}x`)).toBe(false);
        expect(pattern.test('hypridle')).toBe(false);
        expect(r.spawnArgv[0].join(' ')).toBe(`hypridle -c ${HYPRIDLE_CONFIG_PATH}`);
        expect(GLib.path_is_absolute(HYPRIDLE_CONFIG_PATH)).toBe(true);
    });
});

await run(import.meta.url);
