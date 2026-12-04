import GLib from 'gi://GLib?version=2.0';
import logger from '@shade/core/logger';
import {onCleanup} from 'gnim';

/**
 * Runs queued callbacks one per main-loop dispatch at idle priority, in push order, so each
 * slice gets its own frame budget and the compositor paints between them. Pending work is
 * dropped when the owning scope is disposed. A throwing slice is logged and does not stop
 * the slices behind it.
 */
export interface IdleQueue {
    push(run: () => void): void;
}

export function createIdleQueue(label: string): IdleQueue {
    const pending: (() => void)[] = [];
    let source = 0;
    let disposed = false;

    onCleanup(() => {
        disposed = true;
        pending.length = 0;
        if (source) GLib.source_remove(source);
        source = 0;
    });

    const step = () => {
        const run = pending.shift();
        try {
            run?.();
        } catch (error) {
            logger.error(label, 'deferred slice failed:', error);
        }
        if (pending.length > 0 && !disposed) return GLib.SOURCE_CONTINUE;
        source = 0;
        return GLib.SOURCE_REMOVE;
    };

    return {
        push(run) {
            if (disposed) return;
            pending.push(run);
            if (!source) source = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, step);
        },
    };
}
