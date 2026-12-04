import GLib from 'gi://GLib?version=2.0';
import {createRoot, getScope} from 'gnim';
import {describe, expect, it, run} from '../../__tests__/test-runner';
import {createLazyBuilder, type LazyBuilder, runInSlices} from '../lazyBuilder';

/** One main-loop dispatch round; returns whether anything ran. */
const pump = () => GLib.MainContext.default().iteration(false);

function drain(until: () => boolean, ms = 2000) {
    const deadline = GLib.get_monotonic_time() + ms * 1000;
    while (!until() && GLib.get_monotonic_time() < deadline) {
        if (!pump()) GLib.usleep(1000);
    }
}

type Setup = {log: string[]; lazy: LazyBuilder<string>; dispose: () => void};

/** `pages` maps an id to the slice names its mount splits into. */
function setup(pages: Record<string, string[]>): Setup {
    const log: string[] = [];
    let lazy!: LazyBuilder<string>;
    const dispose = createRoot((dispose) => {
        lazy = createLazyBuilder(
            Object.entries(pages).map(([id, names]): [string, () => void] => [
                id,
                () => {
                    log.push(`mount:${id}`);
                    runInSlices(
                        names.map((name) => () => {
                            log.push(`${id}.${name}`);
                        })
                    );
                },
            ])
        );
        return dispose;
    });
    return {log, lazy, dispose};
}

describe('createLazyBuilder slices', () => {
    it('runs the first slice during build and the rest one per idle callback, in order', () => {
        const {log, lazy, dispose} = setup({a: ['1', '2', '3']});
        lazy.build('a');
        expect(log).toEqual(['mount:a', 'a.1']);
        expect(lazy.settled('a')).toBe(false);
        for (const expected of [3, 4]) {
            drain(() => log.length >= expected);
            // A dispatch round must never run two slices of the same page.
            expect(log.length).toBe(expected);
        }
        drain(() => lazy.settled('a'));
        expect(log).toEqual(['mount:a', 'a.1', 'a.2', 'a.3']);
        dispose();
    });

    it('buildAll finishes every slice of every page synchronously and in order', () => {
        const {log, lazy, dispose} = setup({a: ['1', '2'], b: ['1', '2', '3']});
        lazy.buildAll();
        expect(log).toEqual(['mount:a', 'a.1', 'mount:b', 'b.1', 'a.2', 'b.2', 'b.3']);
        expect(lazy.pending()).toEqual([]);
        expect(lazy.settled('a')).toBe(true);
        expect(lazy.settled('b')).toBe(true);
        const before = log.length;
        for (let i = 0; i < 10; i++) pump();
        expect(log.length).toBe(before);
        dispose();
    });

    it('complete finishes one page and leaves the others pending', () => {
        const {log, lazy, dispose} = setup({a: ['1', '2'], b: ['1', '2']});
        lazy.build('b');
        lazy.complete('a');
        expect(log).toEqual(['mount:b', 'b.1', 'mount:a', 'a.1', 'a.2']);
        expect(lazy.settled('a')).toBe(true);
        expect(lazy.settled('b')).toBe(false);
        dispose();
    });

    it('cancels queued slices and idle sources when the owning scope is disposed', () => {
        const {log, lazy, dispose} = setup({a: ['1', '2', '3']});
        lazy.build('a');
        dispose();
        for (let i = 0; i < 20; i++) pump();
        expect(log).toEqual(['mount:a', 'a.1']);
    });

    it('drops the slices of a component scope that was disposed before they ran', () => {
        const log: string[] = [];
        let lazy!: LazyBuilder<string>;
        let disposePage!: () => void;
        const dispose = createRoot((dispose) => {
            lazy = createLazyBuilder<string>([
                [
                    'a',
                    () =>
                        createRoot((disposeInner) => {
                            disposePage = disposeInner;
                            runInSlices([() => log.push('1'), () => log.push('2')]);
                        }, getScope()),
                ],
                ['b', () => runInSlices([() => log.push('b1'), () => log.push('b2')])],
            ]);
            return dispose;
        });
        lazy.build('a');
        lazy.build('b');
        disposePage();
        drain(() => lazy.settled('b'));
        expect(log).toEqual(['1', 'b1', 'b2']);
        dispose();
    });

    it('serves the most recently requested page first', () => {
        const {log, lazy, dispose} = setup({a: ['1', '2'], b: ['1', '2']});
        lazy.build('a');
        lazy.build('b');
        drain(() => lazy.settled('a') && lazy.settled('b'));
        expect(log).toEqual(['mount:a', 'a.1', 'mount:b', 'b.1', 'b.2', 'a.2']);
        dispose();
    });

    it('prebuild mounts pages and runs their slices one per callback until done', () => {
        const {log, lazy, dispose} = setup({a: ['1', '2'], b: ['1']});
        lazy.prebuild();
        drain(() => lazy.settled('a') && lazy.settled('b'));
        expect(log).toEqual(['mount:a', 'a.1', 'a.2', 'mount:b', 'b.1']);
        dispose();
    });

    it('runs every slice immediately when no builder hosts the page', () => {
        const log: string[] = [];
        createRoot((dispose) => {
            runInSlices([() => log.push('1'), () => log.push('2')]);
            dispose();
        });
        expect(log).toEqual(['1', '2']);
    });
});

await run(import.meta.url);
