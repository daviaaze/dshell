import {describe, expect, it, run} from '../../../__tests__/test-runner';
import {WifiOperationError} from '../../operationError';
import {claimDevice, guardedOp} from '../wifiOps';

const conflict = (fn: () => unknown) => {
    let caught: unknown;
    try {
        fn();
    } catch (e) {
        caught = e;
    }
    return caught instanceof WifiOperationError;
};

describe('Wi-Fi operation guard', () => {
    it('refuses forget of the SSID being activated', () => {
        const dev = {};
        const release = claimDevice(dev, 'connect', 'A');
        expect(conflict(() => claimDevice(dev, 'forget', 'A'))).toBe(true);
        release();
        expect(conflict(() => claimDevice(dev, 'forget', 'A'))).toBe(false);
    });

    it('allows forgetting another SSID during an activation', () => {
        const dev = {};
        claimDevice(dev, 'connect', 'A');
        expect(conflict(() => claimDevice(dev, 'forget', 'B'))).toBe(false);
    });

    it('refuses activation of an SSID being forgotten', () => {
        const dev = {};
        claimDevice(dev, 'forget', 'A');
        expect(conflict(() => claimDevice(dev, 'connect', 'A'))).toBe(true);
    });

    it('conflicts two activations on the same device', () => {
        const dev = {};
        claimDevice(dev, 'connect', 'A');
        expect(conflict(() => claimDevice(dev, 'disconnect', 'B'))).toBe(true);
    });

    it('does not block the same ops on different devices', () => {
        claimDevice({}, 'connect', 'A');
        expect(conflict(() => claimDevice({}, 'connect', 'A'))).toBe(false);
    });

    it('throws WifiOperationError without claiming when device is missing', async () => {
        let called = false;
        let err: unknown;
        try {
            await guardedOp({device: null}, 'A', 'connect', async () => {
                called = true;
            });
        } catch (e) {
            err = e;
        }
        expect(err instanceof WifiOperationError).toBe(true);
        expect(called).toBe(false);
    });

    it('releases the claim after fn resolves and after it rejects', async () => {
        const wifi = {device: {}};
        await guardedOp(wifi, 'A', 'connect', async () => {});
        let rejected = false;
        try {
            await guardedOp(wifi, 'A', 'connect', async () => {
                throw new Error('boom');
            });
        } catch {
            rejected = true;
        }
        expect(rejected).toBe(true);
        await guardedOp(wifi, 'B', 'connect', async () => {});
    });

    it('holds the claim while fn is pending', async () => {
        const wifi = {device: {}};
        const gate = Promise.withResolvers<void>();
        const pending = guardedOp(wifi, 'A', 'connect', () => gate.promise);
        let err: unknown;
        try {
            await guardedOp(wifi, 'B', 'connect', async () => {});
        } catch (e) {
            err = e;
        }
        expect(err instanceof WifiOperationError).toBe(true);
        gate.resolve();
        await pending;
    });
});

await run();
