import GLib from 'gi://GLib?version=2.0';

/** Run `fn` once after `ms`. Returns a cancel handle (no-op once fired). */
export function once(ms: number, fn: () => void): () => void {
    let id: number | null = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        id = null;
        fn();
        return GLib.SOURCE_REMOVE;
    });
    return () => {
        if (id === null) return;
        GLib.source_remove(id);
        id = null;
    };
}

export interface Debounced<A extends unknown[]> {
    call: (...args: A) => void;
    cancel: () => void;
}

/** Trailing-edge debounce: `call` restarts the delay; only the last arguments run. */
export function debounce<A extends unknown[]>(ms: number, fn: (...args: A) => void): Debounced<A> {
    let cancelPending: (() => void) | null = null;
    const cancel = () => {
        cancelPending?.();
        cancelPending = null;
    };
    return {
        call: (...args) => {
            cancel();
            cancelPending = once(ms, () => {
                cancelPending = null;
                fn(...args);
            });
        },
        cancel,
    };
}
