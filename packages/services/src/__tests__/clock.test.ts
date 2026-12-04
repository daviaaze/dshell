/**
 * Tests for Clock — shared 1Hz tick and minute-granularity wall time.
 *
 * Run: gjs -m src/lib/__tests__/clock.test.ts
 */

import GLib from 'gi://GLib?version=2.0';
import Clock, {secondsToNextMinute, Ticker} from '../time/clock';
import {describe, expect, it, run} from './test-runner';

describe('Clock singleton', () => {
    it('get_default returns the same instance', () => {
        const a = Clock.get_default();
        const b = Clock.get_default();
        expect(a).toBe(b);
    });

    it('time returns a GLib.DateTime', () => {
        const c = Clock.get_default();
        const t = c.time();
        expect(t instanceof GLib.DateTime).toBe(true);
    });

    it.async('time value updates over time', async () => {
        const c = Clock.get_default();
        const t1 = c.time().to_unix();

        // Wait a bit more than 1s for the tick to fire
        await new Promise<void>((resolve) => {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1100, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        });

        const t2 = c.time().to_unix();
        expect(t2).toBeGreaterThan(t1);
    });

    it('wallTime is on the same minute as the 1Hz time', () => {
        const c = Clock.get_default();
        expect(Math.floor(c.wallTime().to_unix() / 60)).toBe(Math.floor(c.time().to_unix() / 60));
    });
});

describe('secondsToNextMinute', () => {
    it('counts to the next minute boundary and never returns 0', () => {
        expect(secondsToNextMinute(0)).toBe(60);
        expect(secondsToNextMinute(1)).toBe(59);
        expect(secondsToNextMinute(59)).toBe(1);
        expect(secondsToNextMinute(60)).toBe(60);
        expect(secondsToNextMinute(1_700_000_041)).toBe(60 - (1_700_000_041 % 60));
    });

    it('is never larger than a minute for pre-epoch times', () => {
        expect(secondsToNextMinute(-1)).toBe(1);
        expect(secondsToNextMinute(-60)).toBe(60);
    });
});

describe('Ticker', () => {
    function ticker() {
        const state = {starts: 0, stops: 0, changed: false, refresh: () => {}};
        const source = new Ticker(
            (refresh) => {
                state.starts++;
                state.refresh = refresh;
                return () => {
                    state.stops++;
                };
            },
            () => state.changed
        );
        return {state, source, time: source.accessor()};
    }

    it('runs its timer only while subscribed, shared by all subscribers', () => {
        const {state, source, time} = ticker();
        expect(state.starts).toBe(0);
        const first = time.subscribe(() => {});
        const second = time.subscribe(() => {});
        expect(state.starts).toBe(1);
        expect(source.active).toBe(true);
        first();
        first();
        expect(state.stops).toBe(0);
        second();
        expect(state.stops).toBe(1);
        expect(source.active).toBe(false);
        const third = time.subscribe(() => {});
        expect(state.starts).toBe(2);
        third();
    });

    it('notifies only when the sampled value changed and keeps it stable between changes', () => {
        const {state, time} = ticker();
        let notified = 0;
        const release = time.subscribe(() => notified++);
        const initial = time();
        state.refresh();
        expect(notified).toBe(0);
        expect(time()).toBe(initial);
        state.changed = true;
        state.refresh();
        expect(notified).toBe(1);
        expect(time() === initial).toBe(false);
        release();
    });
});

await run(import.meta.url);
