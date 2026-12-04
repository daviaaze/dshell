import GLib from 'gi://GLib?version=2.0';
import {getScope, onCleanup} from 'gnim';

export interface LazyBuilder<Id> {
    /** Build `id` now if it is still pending; later calls are no-ops. */
    build(id: Id): void;
    /** Build every pending entry now (e.g. before a search walks the widgets). */
    buildAll(): void;
    /** Build the rest one entry per idle callback, below frame-clock priority. */
    prebuild(delayMs?: number): void;
    /** Ids not built yet, in registration order. */
    pending(): Id[];
}

/**
 * Standard way to defer widget construction: register a `mount` per entry, build on first use,
 * and let idle time build the remainder. Component bodies run when `mount` is called, so
 * their effects and cleanups attach to the scope that was current when this was created,
 * not to the idle callback. Call it inside a gnim scope (a component or a `render` root).
 * Pending idle work is cancelled when that scope is disposed.
 */
export function createLazyBuilder<Id>(entries: Iterable<[Id, () => void]>): LazyBuilder<Id> {
    const scope = getScope();
    const pending = new Map(entries);
    let source = 0;

    const build = (id: Id) => {
        const mount = pending.get(id);
        if (!mount) return;
        pending.delete(id);
        scope.run(mount);
    };

    onCleanup(() => {
        if (source) GLib.source_remove(source);
        source = 0;
    });

    return {
        build,
        buildAll() {
            for (const id of [...pending.keys()]) build(id);
        },
        prebuild(delayMs = 0) {
            if (source || pending.size === 0) return;
            const step = () => {
                const [next] = pending.keys();
                if (next !== undefined) build(next);
                if (pending.size > 0) return GLib.SOURCE_CONTINUE;
                source = 0;
                return GLib.SOURCE_REMOVE;
            };
            if (delayMs <= 0) {
                source = GLib.idle_add(GLib.PRIORITY_LOW, step);
                return;
            }
            // Wait until the window has been quiet, then build one entry per low-priority idle.
            source = GLib.timeout_add(GLib.PRIORITY_LOW, delayMs, () => {
                source = GLib.idle_add(GLib.PRIORITY_LOW, step);
                return GLib.SOURCE_REMOVE;
            });
        },
        pending() {
            return [...pending.keys()];
        },
    };
}
