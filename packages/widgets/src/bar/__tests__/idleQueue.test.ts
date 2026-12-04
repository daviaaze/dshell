import GLib from 'gi://GLib?version=2.0';
import {createRoot} from 'gnim';
import {describe, expect, it, run} from '../../__tests__/test-runner';
import {createIdleQueue, type IdleQueue} from '../idleQueue';

/** One main-loop dispatch round; returns whether anything ran. */
const pump = () => GLib.MainContext.default().iteration(false);

function drain(until: () => boolean, ms = 2000) {
    const deadline = GLib.get_monotonic_time() + ms * 1000;
    while (!until() && GLib.get_monotonic_time() < deadline) {
        if (!pump()) GLib.usleep(1000);
    }
}

/** Dispatches until the main loop has nothing ready (bounded, so a spinning source fails the test). */
function settle() {
    for (let rounds = 0; rounds < 50 && pump(); rounds++);
}

function setup() {
    let queue!: IdleQueue;
    const dispose = createRoot((dispose) => {
        queue = createIdleQueue('bar-test');
        return dispose;
    });
    return {queue, dispose};
}

describe('createIdleQueue', () => {
    it('runs slices in push order, one per main-loop dispatch', () => {
        const {queue, dispose} = setup();
        const log: string[] = [];
        for (const name of ['a', 'b', 'c']) queue.push(() => log.push(name));
        expect(log).toEqual([]);
        for (const expected of [1, 2, 3]) {
            drain(() => log.length >= expected);
            // A dispatch round must never run two slices: each gets its own frame budget.
            expect(log.length).toBe(expected);
        }
        expect(log).toEqual(['a', 'b', 'c']);
        dispose();
    });

    it('drops pending slices when the owning scope is disposed', () => {
        const {queue, dispose} = setup();
        const log: string[] = [];
        queue.push(() => log.push('a'));
        queue.push(() => log.push('b'));
        drain(() => log.length >= 1);
        dispose();
        queue.push(() => log.push('late'));
        settle();
        expect(log).toEqual(['a']);
    });

    it('keeps running the remaining slices after one throws', () => {
        const {queue, dispose} = setup();
        const log: string[] = [];
        queue.push(() => log.push('a'));
        queue.push(() => {
            throw new Error('broken indicator');
        });
        queue.push(() => log.push('c'));
        drain(() => log.length >= 2);
        expect(log).toEqual(['a', 'c']);
        dispose();
    });

    it('restarts after draining, and runs a slice pushed by a slice after the queued ones', () => {
        const {queue, dispose} = setup();
        const log: string[] = [];
        queue.push(() => {
            log.push('a');
            queue.push(() => log.push('a-child'));
        });
        queue.push(() => log.push('b'));
        drain(() => log.length >= 3);
        expect(log).toEqual(['a', 'b', 'a-child']);
        // The source removed itself when empty; a later push must schedule a fresh one.
        queue.push(() => log.push('again'));
        drain(() => log.length >= 4);
        expect(log).toEqual(['a', 'b', 'a-child', 'again']);
        dispose();
    });
});

await run();
