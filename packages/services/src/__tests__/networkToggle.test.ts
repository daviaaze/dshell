/**
 * NetworkService.toggleWifi pending-toggle state machine against a fake
 * AstalNetwork (no D-Bus): absent device, kill-switch watchdog, confirmation,
 * device replacement and setter failure.
 */

import Network from 'gi://AstalNetwork';
import GLib from 'gi://GLib?version=2.0';
import NetworkService from '../network/networkService';
import {describe, expect, it, run} from './test-runner';

type Handler = () => void;

class FakeWifi {
    enabledValue = false;
    writes: boolean[] = [];
    /** 'honor': device applies and notifies; 'ignore': kill switch; 'throw': proxy error. */
    mode: 'honor' | 'ignore' | 'throw' = 'honor';
    handlers = new Map<number, {name: string; cb: Handler}>();
    nextId = 1;
    ssid = null;
    strength = 0;
    state = 0;
    get enabled() {
        return this.enabledValue;
    }
    set enabled(v: boolean) {
        this.writes.push(v);
        if (this.mode === 'throw') throw new Error('proxy gone');
        if (this.mode === 'honor') this.deviceReports(v);
    }
    deviceReports(v: boolean) {
        this.enabledValue = v;
        for (const h of [...this.handlers.values()]) if (h.name === 'notify::enabled') h.cb();
    }
    connect(name: string, cb: Handler) {
        const id = this.nextId++;
        this.handlers.set(id, {name, cb});
        return id;
    }
    disconnect(id: number) {
        this.handlers.delete(id);
    }
}

class FakeNetwork {
    wifi: FakeWifi | null;
    cbs: Handler[] = [];
    constructor(wifi: FakeWifi | null) {
        this.wifi = wifi;
    }
    connect(_name: string, cb: Handler) {
        this.cbs.push(cb);
        return 1;
    }
    setWifi(w: FakeWifi | null) {
        this.wifi = w;
        for (const cb of this.cbs) cb();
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

function make(wifi: FakeWifi | null) {
    const fake = new FakeNetwork(wifi);
    const original = Network.get_default;
    (Network as {get_default: () => unknown}).get_default = () => fake;
    const service = new NetworkService();
    try {
        service.init();
    } finally {
        (Network as {get_default: () => unknown}).get_default = original;
    }
    return {service, fake};
}

describe('NetworkService toggleWifi', () => {
    it('is a harmless no-op with no wifi device, and works once one appears', () => {
        const {service, fake} = make(null);
        expect(service.wifiAvailable).toBe(false);
        service.toggleWifi();
        service.toggleWifi();
        expect(service.wifiEnabled).toBe(false);
        const w = new FakeWifi();
        fake.setWifi(w);
        expect(service.wifiAvailable).toBe(true);
        service.toggleWifi();
        // The no-device calls must not have left a pending toggle behind.
        expect(w.writes).toEqual([true]);
        expect(service.wifiEnabled).toBe(true);
    });

    it('settles on the device confirmation so the next toggle flips back', () => {
        const w = new FakeWifi();
        w.mode = 'ignore';
        const {service} = make(w);
        service.toggleWifi();
        service.toggleWifi();
        expect(w.writes).toEqual([true]);
        w.deviceReports(true);
        service.toggleWifi();
        expect(w.writes).toEqual([true, false]);
    });

    it.async(
        'drops repeats while pending and the 2 s watchdog frees a toggle the kill switch ignored',
        async () => {
            const w = new FakeWifi();
            w.mode = 'ignore';
            const {service} = make(w);
            service.toggleWifi();
            service.toggleWifi();
            service.toggleWifi();
            expect(w.writes).toEqual([true]);
            await delay(1000);
            service.toggleWifi();
            expect(w.writes.length).toBe(1);
            await delay(1300);
            // Device never changed: toggle targets the same (still-off) state again.
            service.toggleWifi();
            expect(w.writes).toEqual([true, true]);
            expect(service.wifiEnabled).toBe(false);
        }
    );

    it('an unrelated device notification does not clear a pending toggle', () => {
        const w = new FakeWifi();
        w.mode = 'ignore';
        const {service} = make(w);
        service.toggleWifi();
        // Signal strength changed; enabled still not at requested value.
        for (const h of w.handlers.values()) if (h.name === 'notify::strength') h.cb();
        service.toggleWifi();
        expect(w.writes).toEqual([true]);
    });

    it('a replaced or removed device drops the pending toggle', () => {
        const a = new FakeWifi();
        a.mode = 'ignore';
        const {service, fake} = make(a);
        service.toggleWifi();
        const b = new FakeWifi();
        fake.setWifi(b);
        service.toggleWifi();
        expect(b.writes).toEqual([true]);
        expect(a.handlers.size).toBe(0);

        const c = new FakeWifi();
        c.mode = 'ignore';
        fake.setWifi(c);
        service.toggleWifi();
        fake.setWifi(null);
        service.toggleWifi(); // must not throw
        expect(c.writes).toEqual([true]);
        const d = new FakeWifi();
        fake.setWifi(d);
        service.toggleWifi();
        expect(d.writes).toEqual([true]);
    });

    it('a failing proxy write does not wedge later toggles', () => {
        const w = new FakeWifi();
        w.mode = 'throw';
        const {service} = make(w);
        service.toggleWifi(); // must not throw
        w.mode = 'honor';
        service.toggleWifi();
        expect(w.writes).toEqual([true, true]);
        expect(service.wifiEnabled).toBe(true);
    });
});

await run(import.meta.url);
