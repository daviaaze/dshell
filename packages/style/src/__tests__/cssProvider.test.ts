/**
 * Stylesheet registry: coalesced reloads, per-sheet providers and stable cascade order.
 */

import {type SheetHandle, StyleSheetRegistry} from '../cssProvider';
import {describe, expect, it, run} from './test-runner';

/** Records every slot the cascade holds and every reload, with a manual scheduler. */
function fakeHost(hasDisplay = true) {
    const state = {
        display: hasDisplay,
        /** Slot ids in cascade order (earlier = lower precedence). */
        order: [] as number[],
        /** Current CSS per slot id. */
        css: new Map<number, string>(),
        loads: [] as {slot: number; css: string}[],
        pending: [] as (() => void)[],
        nextSlot: 0,
    };
    const host = {
        create(): SheetHandle | null {
            if (!state.display) return null;
            const slot = state.nextSlot++;
            state.order.push(slot);
            state.css.set(slot, '');
            return {
                load: (css) => {
                    state.css.set(slot, css);
                    state.loads.push({slot, css});
                },
                remove: () => {
                    state.order.splice(state.order.indexOf(slot), 1);
                    state.css.delete(slot);
                },
            };
        },
        schedule(flush: () => void) {
            state.pending.push(flush);
        },
    };
    const tick = () => state.pending.splice(0).forEach((flush) => flush());
    /** The CSS the display would cascade, concatenated in provider order. */
    const cascade = () => state.order.map((slot) => state.css.get(slot)).join('|');
    return {state, host, tick, cascade};
}

describe('StyleSheetRegistry coalescing', () => {
    it('reloads each changed sheet once however many updates land in one tick', () => {
        const {state, host, tick} = fakeHost();
        const registry = new StyleSheetRegistry(host);
        const palette = registry.register('');
        registry.register('.a{}');
        registry.update(palette, '*{--x:1}');
        registry.update(palette, '*{--x:2}');
        registry.update(palette, '*{--x:3}');

        expect(state.loads.length).toBe(0);
        expect(state.pending.length).toBe(1);
        tick();
        expect(state.loads.map((l) => l.css)).toEqual(['*{--x:3}', '.a{}']);
    });

    it('does not reload sheets that did not change', () => {
        const {state, host, tick} = fakeHost();
        const registry = new StyleSheetRegistry(host);
        const palette = registry.register('');
        registry.register('.static{}');
        registry.update(palette, '*{--x:1}');
        tick();
        state.loads.length = 0;

        registry.update(palette, '*{--x:2}');
        tick();
        expect(state.loads).toEqual([{slot: 0, css: '*{--x:2}'}]);

        // Same CSS again (duplicate notify::dark/color-scheme): nothing to do, nothing scheduled.
        registry.update(palette, '*{--x:2}');
        expect(state.pending.length).toBe(0);
    });

    it('skips the load when an update is reverted within the tick', () => {
        const {state, host, tick} = fakeHost();
        const registry = new StyleSheetRegistry(host);
        const key = registry.register('.a{}');
        tick();
        state.loads.length = 0;

        registry.update(key, '.b{}');
        registry.update(key, '.a{}');
        tick();
        expect(state.loads.length).toBe(0);
        expect(state.css.get(0)).toBe('.a{}');
    });

    it('does not schedule anything for an empty registration', () => {
        const {state, host} = fakeHost();
        new StyleSheetRegistry(host).register('');
        expect(state.pending.length).toBe(0);
    });
});

describe('StyleSheetRegistry cascade order', () => {
    it('keeps registration order when an earlier sheet is updated later', () => {
        const {host, tick, cascade} = fakeHost();
        const registry = new StyleSheetRegistry(host);
        const palette = registry.register('');
        registry.register('B');
        registry.register('C');
        tick();
        expect(cascade()).toBe('|B|C');

        registry.update(palette, 'A');
        tick();
        expect(cascade()).toBe('A|B|C');
    });

    it('drops an unregistered sheet immediately and leaves the others in place', () => {
        const {host, tick, cascade} = fakeHost();
        const registry = new StyleSheetRegistry(host);
        registry.register('A');
        const b = registry.register('B');
        registry.register('C');
        tick();

        registry.unregister(b);
        expect(cascade()).toBe('A|C');
        registry.update(b, 'ignored');
        tick();
        expect(cascade()).toBe('A|C');
    });

    it('attaches sheets registered before a display existed in registration order', () => {
        const {state, host, tick, cascade} = fakeHost(false);
        const registry = new StyleSheetRegistry(host);
        registry.register('A');
        tick();
        expect(cascade()).toBe('');

        state.display = true;
        registry.register('B');
        registry.register('C');
        tick();
        expect(cascade()).toBe('A|B|C');
    });
});

await run(import.meta.url);
