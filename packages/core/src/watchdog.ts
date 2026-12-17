import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import logger from './logger';

/**
 * systemd watchdog keep-alive (`WatchdogSec=` with `NotifyAccess=main`). The ping runs on the
 * shared main loop, so a wedged loop stops it and systemd restarts the shell instead of leaving a
 * frozen bar. Outside such a unit (dev, tests) this does nothing. One coalesced wakeup every third
 * of the timeout is the whole cost.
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
    const ping = new TextEncoder().encode('WATCHDOG=1');
    const notify = () => {
        try {
            socket.send_to(address, ping, null);
        } catch (error) {
            logger.warn('watchdog', 'could not notify systemd:', error);
        }
        return GLib.SOURCE_CONTINUE;
    };
    notify();
    const intervalSeconds = Math.max(1, Math.floor(timeoutUsec / 1e6 / 3));
    GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, intervalSeconds, notify);
    logger.info('watchdog', `systemd keep-alive every ${intervalSeconds}s`);
}
