import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import logger from '@shade/core/logger';
import {createContext, type GnimNode, getScope, newObject, onCleanup} from 'gnim';

export interface LazyBuilder<Id> {
    /**
     * Build `id` now if it is still pending; later calls are no-ops. A mount that splits itself
     * with `runInSlices` finishes its remaining slices one per idle callback, ahead of prebuild work.
     */
    build(id: Id): void;
    /** Build `id` and run all of its remaining slices now (e.g. before a search walks its widgets). */
    complete(id: Id): void;
    /** Build every pending entry and run every queued slice now. */
    buildAll(): void;
    /** Build the rest one entry (or one slice) per idle callback, below frame-clock priority. */
    prebuild(delayMs?: number): void;
    /** Ids not built yet, in registration order. */
    pending(): Id[];
    /** True once `id` is built and has no slices left to run. */
    settled(id: Id): boolean;
}

interface Slice {
    id: unknown;
    label: string;
    urgent: boolean;
    run: () => void;
}

interface SliceHost {
    /** Queue slices for the entry being mounted; returns a canceller. */
    schedule(label: string, runs: (() => void)[]): () => void;
}

const SliceHostContext = createContext<SliceHost | null>(null);

/** Slices longer than this are logged under SHADE_PROFILE; one frame at 60 Hz is 16 ms. */
const SLOW_SLICE_MS = 8;

function timed<T>(label: string, run: () => T): T {
    if (GLib.getenv('SHADE_PROFILE') === null) return run();
    const start = GLib.get_monotonic_time();
    try {
        return run();
    } finally {
        const ms = (GLib.get_monotonic_time() - start) / 1000;
        if (ms > SLOW_SLICE_MS) logger.info('lazy', `${label} ${ms.toFixed(0)}ms`);
    }
}

/**
 * Split a page mount into slices so no single main-loop callback builds a whole page: the first
 * slice runs now, the rest run later one per idle callback (see `createLazyBuilder`), in order.
 * Call it from a component body running inside a lazy builder's mount; with no builder around,
 * every slice runs immediately. Each slice runs in the scope that was current here, and queued
 * slices are dropped when that scope is disposed.
 */
export function runInSlices(slices: ReadonlyArray<() => void>, label = 'page'): void {
    const [first, ...rest] = slices;
    first?.();
    if (rest.length === 0) return;
    const host = SliceHostContext.use();
    if (!host) {
        for (const slice of rest) slice();
        return;
    }
    const scope = getScope();
    onCleanup(
        host.schedule(
            label,
            rest.map((slice) => () => scope.run(slice))
        )
    );
}

/**
 * Vertical column that mounts each section as its own slice (see `runInSlices`); sections appear
 * progressively in order. Spacing matches the Settings page column.
 */
export function slicedBox(sections: ReadonlyArray<() => GnimNode>, label?: string): Gtk.Box {
    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 18});
    runInSlices(
        sections.map((section) => () => {
            newObject(Gtk.Box, {construct: () => box, children: section()});
        }),
        label
    );
    return box;
}

/**
 * Standard way to defer widget construction: register a `mount` per entry, build on first use,
 * and let idle time build the remainder. Component bodies run when `mount` is called, so
 * their effects and cleanups attach to the scope that was current when this was created,
 * not to the idle callback. Call it inside a gnim scope (a component or a `render` root).
 * Pending idle work is cancelled when that scope is disposed.
 */
export function createLazyBuilder<Id>(entries: Iterable<[Id, () => void]>): LazyBuilder<Id> {
    const pending = new Map(entries);
    const queue: Slice[] = [];
    let mounting: {id: Id; urgent: boolean} | null = null;
    let focused: Id | undefined;
    let disposed = false;
    let prebuildSource = 0;
    let urgentSource = 0;

    const host: SliceHost = {
        schedule(label, runs) {
            const urgent = mounting?.urgent ?? true;
            const batch = runs.map<Slice>((run, index) => ({
                id: mounting?.id,
                label: `${label}#${index + 1}`,
                urgent,
                run,
            }));
            queue.push(...batch);
            if (urgent) ensureUrgent();
            return () => {
                for (const slice of batch) {
                    const at = queue.indexOf(slice);
                    if (at >= 0) queue.splice(at, 1);
                }
            };
        },
    };
    const slicesScope = SliceHostContext.provide(host, getScope);

    const runSlice = (slice: Slice) => {
        const at = queue.indexOf(slice);
        if (at >= 0) queue.splice(at, 1);
        try {
            timed(`slice ${slice.label}`, slice.run);
        } catch (error) {
            logger.error('lazy', `slice ${slice.label} failed:`, error);
        }
    };
    const nextUrgent = () =>
        queue.find((slice) => slice.urgent && slice.id === focused) ??
        queue.find((slice) => slice.urgent);

    const ensureUrgent = () => {
        if (urgentSource || disposed) return;
        urgentSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            const slice = nextUrgent();
            if (slice) runSlice(slice);
            if (nextUrgent()) return GLib.SOURCE_CONTINUE;
            urgentSource = 0;
            return GLib.SOURCE_REMOVE;
        });
    };

    const mountEntry = (id: Id, urgent: boolean) => {
        if (disposed) return;
        const mount = pending.get(id);
        if (urgent) {
            focused = id;
            for (const slice of queue) if (slice.id === id) slice.urgent = true;
            if (queue.some((slice) => slice.urgent)) ensureUrgent();
        }
        if (!mount) return;
        pending.delete(id);
        const previous = mounting;
        mounting = {id, urgent};
        try {
            timed(`mount ${String(id)}`, () => slicesScope.run(mount));
        } finally {
            mounting = previous;
        }
    };

    const flush = (id?: Id) => {
        for (const slice of [...queue]) if (id === undefined || slice.id === id) runSlice(slice);
    };

    onCleanup(() => {
        disposed = true;
        if (prebuildSource) GLib.source_remove(prebuildSource);
        if (urgentSource) GLib.source_remove(urgentSource);
        prebuildSource = 0;
        urgentSource = 0;
        queue.length = 0;
        pending.clear();
    });

    return {
        build: (id) => mountEntry(id, true),
        complete(id) {
            mountEntry(id, true);
            flush(id);
        },
        buildAll() {
            for (const id of [...pending.keys()]) mountEntry(id, true);
            flush();
        },
        prebuild(delayMs = 0) {
            if (prebuildSource || disposed || (pending.size === 0 && queue.length === 0)) return;
            const step = () => {
                const slice = queue.find((candidate) => !candidate.urgent);
                if (slice) {
                    runSlice(slice);
                } else {
                    const [next] = pending.keys();
                    if (next !== undefined) mountEntry(next, false);
                }
                if (pending.size > 0 || queue.some((candidate) => !candidate.urgent)) {
                    return GLib.SOURCE_CONTINUE;
                }
                prebuildSource = 0;
                return GLib.SOURCE_REMOVE;
            };
            if (delayMs <= 0) {
                prebuildSource = GLib.idle_add(GLib.PRIORITY_LOW, step);
                return;
            }
            // Wait until the window has been quiet, then build one slice per low-priority idle.
            prebuildSource = GLib.timeout_add(GLib.PRIORITY_LOW, delayMs, () => {
                prebuildSource = GLib.idle_add(GLib.PRIORITY_LOW, step);
                return GLib.SOURCE_REMOVE;
            });
        },
        pending() {
            return [...pending.keys()];
        },
        settled(id) {
            return !pending.has(id) && !queue.some((slice) => slice.id === id);
        },
    };
}
