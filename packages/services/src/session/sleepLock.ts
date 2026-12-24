import {defineService} from '@shade/core/define';
import {watchSleep} from '@shade/core/sleep';
import ShellState from '../state/shellState';
import SessionLockService from './sessionLockService';

/**
 * Lock before the computer sleeps; settles once the compositor confirms the lock. The shell owns
 * this rather than hypridle, which is stopped while the screen is kept awake or automatic locking
 * is off.
 */
export async function lockForSleep(
    state: Pick<ShellState, 'lock'> = ShellState.get_default(),
    session: SessionLockService = SessionLockService.get_default()
): Promise<void> {
    state.lock();
    if (session.isLocked) return;
    const {promise, resolve} = Promise.withResolvers<void>();
    const id = session.connect('locked', () => resolve());
    await promise;
    session.disconnect(id);
}

defineService({
    name: 'SleepLock',
    service: {
        init: () =>
            watchSleep('Lock the session', (sleeping) => (sleeping ? lockForSleep() : undefined)),
    },
    dependsOn: ['ShellState'],
});
