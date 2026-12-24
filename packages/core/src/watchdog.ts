import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import logger from './logger';
import {watchSleep} from './sleep';

/** Bounds a missed resume signal: past this a wedged loop is still restarted. */
const SLEEP_TIMEOUT_USEC = 600 * 1e6;

/**
 * systemd watchdog keep-alive (`WatchdogSec=` with `NotifyAccess=main`). The ping runs on the
 * shared main loop, so a wedged loop stops it and systemd restarts the shell instead of leaving a
 * frozen bar. Outside such a unit (dev, tests) this does nothing. One coalesced wakeup every third
 * of the timeout is the whole cost.
 *
 * Hibernation freezes the session while the monotonic clock keeps running for the minute or more
 * it takes to build the image, so the timeout is extended across sleep and restored on resume.
 */
export function startSystemdWatchdog(): void {
    const socketPath = GLib.getenv('NOTIFY_SOCKET');
    const timeoutUsec = Number(GLib.getenv('WATCHDOG_USEC'));
    const watchdogPid = GLib.getenv('WATCHDOG_PID');
    // Spawned helpers must not inherit the unit's notify channel.
    for (const name of ['NOTIFY_SOCKET', 'WATCHDOG_USEC', 'WATCHDOG_PID']) GLib.unsetenv(name);
    if (!socketPath || !(timeoutUsec > 0)) return;
    if (watchdogPid && Number(watchdogPid) !== new Gio.Credentials().get_unix_pid()) return;

    const abstract = socketPath.startsWith('@');
    const address = new Gio.UnixSocketAddress({
        path: abstract ? socketPath.slice(1) : socketPath,
        addressType: abstract ? Gio.UnixSocketAddressType.ABSTRACT : Gio.UnixSocketAddressType.PATH,
    });
    const socket = Gio.Socket.new(
        Gio.SocketFamily.UNIX,
        Gio.SocketType.DATAGRAM,
        Gio.SocketProtocol.DEFAULT
    );
    const encoder = new TextEncoder();
    const send = (message: string) => {
        try {
            socket.send_to(address, encoder.encode(message), null);
        } catch (error) {
            logger.warn('watchdog', 'could not notify systemd:', error);
        }
    };
    const notify = () => {
        send('WATCHDOG=1');
        return GLib.SOURCE_CONTINUE;
    };
    notify();
    const intervalSeconds = Math.max(1, Math.floor(timeoutUsec / 1e6 / 3));
    GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, intervalSeconds, notify);
    watchSleep('Pause the watchdog', (sleeping) => {
        const usec = sleeping ? Math.max(timeoutUsec, SLEEP_TIMEOUT_USEC) : timeoutUsec;
        send(`WATCHDOG=1\nWATCHDOG_USEC=${usec}`);
    });
    logger.info('watchdog', `systemd keep-alive every ${intervalSeconds}s`);
}
