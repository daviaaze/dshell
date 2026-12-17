import {createState, type GnimNode, With} from 'gnim';
import type {IdleQueue} from './idleQueue';

/**
 * Mounts `children` in the idle slice the queue assigns it, after the surface around it
 * painted. Its slot keeps its position among the siblings, so the first paint only carries
 * what the surface cannot do without.
 */
export function Deferred({queue, children}: {queue: IdleQueue; children: () => GnimNode}) {
    const [ready, setReady] = createState(false);
    queue.push(() => setReady(true));
    return <With value={ready}>{(isReady) => (isReady ? children() : null)}</With>;
}
