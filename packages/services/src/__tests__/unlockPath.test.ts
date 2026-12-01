/**
 * Unlock path across real SessionLockService + AuthSession + ShellState with a
 * fake compositor lock, fake PAM worker and fake fingerprint reader. The glue
 * mirrors widgets/lockscreen/index.tsx (success handler, `locked` -> start()).
 * Only cases not covered by shellState / authSession / captureLock tests.
 */
import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import type SessionLock from 'gi://Gtk4SessionLock';
import {Process} from '@shade/core/process';
import {Object as GObjectObject, register, signal} from 'gnim/gobject';
import {slurpAreaScreenshot, screenshotFullscreen} from '../capture/captureFlow';
import type FingerprintAuth from '../input/fingerprint';
import AuthSession from '../session/authSession';
import SessionLockService from '../session/sessionLockService';
import ShellState from '../state/shellState';
import {describe, expect, it, run} from './test-runner';

class NativeLock {
    locked = false;
    unlocks = 0;
    handlers = new Map<number, {name: string; callback: () => void}>();
    nextId = 1;
    connect(name: string, callback: () => void) {
        const id = this.nextId++;
        this.handlers.set(id, {name, callback});
        return id;
    }
    disconnect(id: number) {
        this.handlers.delete(id);
    }
    emit(name: string) {
        if (name === 'locked') this.locked = true;
        if (name === 'unlocked') this.locked = false;
        for (const h of [...this.handlers.values()]) if (h.name === name) h.callback();
    }
    lock() {
        return true;
    }
    is_locked() {
        return this.locked;
    }
    run_dispose() {}
    unlock() {
        this.unlocks++;
        this.emit('unlocked');
    }
}

@register
class FakeFingerprint extends GObjectObject {
    starts = 0;
    stops = 0;
    available = true;
    @signal
    verified(): void {}
    @signal
    statusChanged(_status: string): void {}
    async init() {}
    start() {
        this.starts++;
    }
    stop() {
        this.stops++;
    }
}

function delay(ms: number): Promise<void> {
    const {promise, resolve} = Promise.withResolvers<void>();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
    return promise;
}

function setup() {
    const natives: NativeLock[] = [];
    const service = new SessionLockService(() => {
        const n = new NativeLock();
        natives.push(n);
        return n as unknown as SessionLock.Instance;
    });
    const attempts: {complete: (ok: boolean) => void}[] = [];
    const fingerprint = new FakeFingerprint();
    const session = new AuthSession({
        fingerprint: fingerprint as unknown as FingerprintAuth,
        passwordWorker: (_pw, complete) => {
            attempts.push({complete});
            return () => {};
        },
    });
    const state = ShellState.get_default();
    GObject.signal_connect(session, 'success', () => {
        if (!service.isLocked) return session.reset();
        service.unlock();
        state.unlock();
    });
    GObject.signal_connect(service, 'locked', () => void session.start());
    return {natives, service, attempts, fingerprint, session, state};
}

async function withFakeService<T>(service: SessionLockService, body: () => Promise<T>): Promise<T> {
    const original = SessionLockService.get_default;
    const state = ShellState.get_default();
    const wasLocked = state.screenlocked;
    SessionLockService.get_default = () => service;
    try {
        return await body();
    } finally {
        SessionLockService.get_default = original;
        state.screenlocked = wasLocked;
    }
}

describe('Unlock path', () => {
    it.async(
        'lock released mid-auth: late success re-arms instead of unlocking, and the next lock works end to end',
        async () => {
            const {natives, service, attempts, fingerprint, session, state} = setup();
            await withFakeService(service, async () => {
                state.lock();
                service.lock();
                natives[0].emit('locked');
                await delay(5);
                expect(fingerprint.starts).toBe(1);
                expect(session.submitPassword('pw')).toBe(true);

                // Compositor drops the lock while PAM is still running.
                natives[0].emit('unlocked');
                expect(service.isLocked).toBe(false);
                attempts[0].complete(true);

                // No release was issued for a lock that is not held; shell stays locked.
                expect(natives[0].unlocks).toBe(0);
                expect(state.screenlocked).toBe(true);
                expect(session.passwordBusy).toBe(false);
                expect(fingerprint.stops).toBe(1);

                // Re-lock re-arms auth: fingerprint restarts, password accepted again.
                service.lock();
                expect(natives.length).toBe(2);
                natives[1].emit('locked');
                await delay(5);
                expect(fingerprint.starts).toBe(2);
                expect(session.submitPassword('pw2')).toBe(true);
                attempts[1].complete(true);
                expect(natives[1].unlocks).toBe(1);
                expect(state.screenlocked).toBe(false);
                session.cancel();
            });
        }
    );

    it.async('an immediate re-lock after release keeps ShellState locked', async () => {
        const {natives, service, attempts, session, state} = setup();
        await withFakeService(service, async () => {
            state.lock();
            service.lock();
            natives[0].emit('locked');
            await delay(5);
            session.submitPassword('pw');
            // Release, then the compositor/idle re-locks before ShellState.unlock runs.
            service.unlock();
            service.lock();
            natives[1].emit('locked');
            state.unlock();
            expect(state.screenlocked).toBe(true);
            expect(attempts.length).toBe(1);
            // Only a later confirmed release clears it.
            service.unlock();
            state.unlock();
            expect(state.screenlocked).toBe(false);
            session.cancel();
        });
    });

    it.async(
        'unlock is refused while a re-lock is still unconfirmed, then works after real release',
        async () => {
            const {natives, service, state} = setup();
            await withFakeService(service, async () => {
                state.lock();
                service.lock();
                natives[0].emit('locked');
                service.unlock();
                expect(service.holdsLock).toBe(false);

                // Re-lock requested but not yet confirmed by the compositor.
                service.lock();
                expect(natives.length).toBe(2);
                expect(service.isLocked).toBe(false);
                expect(service.holdsLock).toBe(true);
                state.unlock();
                expect(state.screenlocked).toBe(true);

                natives[1].emit('locked');
                state.unlock();
                expect(state.screenlocked).toBe(true);

                service.unlock();
                expect(service.holdsLock).toBe(false);
                state.unlock();
                expect(state.screenlocked).toBe(false);
            });
        }
    );

    it.async(
        'capture stays refused for the whole window: held lock, ignored unlock, until real release',
        async () => {
            const {natives, service, state} = setup();
            const original = Process.execAsyncv;
            let spawned = 0;
            Process.execAsyncv = async () => {
                spawned++;
                return '';
            };
            try {
                await withFakeService(service, async () => {
                    state.lock();
                    service.lock();
                    natives[0].emit('locked');
                    await slurpAreaScreenshot();
                    screenshotFullscreen();
                    state.unlock(); // refused: lock held
                    await slurpAreaScreenshot();
                    screenshotFullscreen();
                    expect(state.screenlocked).toBe(true);
                    expect(spawned).toBe(0);

                    service.unlock();
                    state.unlock();
                    expect(state.screenlocked).toBe(false);
                    await slurpAreaScreenshot();
                    expect(spawned).toBe(1);
                });
            } finally {
                Process.execAsyncv = original;
            }
        }
    );
});

await run(import.meta.url);
