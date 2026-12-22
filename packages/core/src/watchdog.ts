import Gio from 'gi://Gio?version=2.0';
import GioUnix from 'gi://GioUnix?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import logger from './logger';

/** Bounds a missed resume signal: past this a wedged loop is still restarted. */
const SLEEP_TIMEOUT_USEC = 600 * 1e6;

const LOGIN_BUS = 'org.freedesktop.login1';
const LOGIN_PATH = '/org/freedesktop/login1';
const LOGIN_IFACE = 'org.freedesktop.login1.Manager';

/**
 * Runs `onChange` around logind sleep. A delay inhibitor guarantees `onChange(true)` runs before
 * systemd freezes the session, and is retaken after each resume.
 */
function watchSleep(onChange: (sleeping: boolean) => void): void {
    Gio.bus_get(Gio.BusType.SYSTEM, null, (_source, result) => {
        let connection: Gio.DBusConnection;
        try {
            connection = Gio.bus_get_finish(result);
        } catch (error) {
            logger.warn('watchdog', 'cannot watch sleep:', error);
            return;
        }
        let sleeping = false;
        let inhibitor: GioUnix.InputStream | null = null;
        const release = () => {
            inhibitor?.close(null);
            inhibitor = null;
        };
        const inhibit = () => {
            connection.call_with_unix_fd_list(
                LOGIN_BUS,
                LOGIN_PATH,
                LOGIN_IFACE,
                'Inhibit',
                new GLib.Variant('(ssss)', ['sleep', 'Shade', 'Pause the watchdog', 'delay']),
                new GLib.VariantType('(h)'),
                Gio.DBusCallFlags.NONE,
                -1,
                null,
                null,
                (_connection, reply) => {
                    try {
                        const [, fds] = connection.call_with_unix_fd_list_finish(reply);
                        const fd = fds?.steal_fds()[0];
                        if (fd === undefined) return;
                        inhibitor = GioUnix.InputStream.new(fd, true);
                        // Sleep began while the reply was in flight.
                        if (sleeping) release();
                    } catch (error) {
                        logger.warn('watchdog', 'cannot delay sleep:', error);
                    }
                }
            );
        };
        connection.signal_subscribe(
            LOGIN_BUS,
            LOGIN_IFACE,
            'PrepareForSleep',
            LOGIN_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            (_connection, _sender, _path, _iface, _signal, parameters) => {
                sleeping = parameters.get_child_value(0).get_boolean();
                onChange(sleeping);
                if (sleeping) release();
                else inhibit();
            }
        );
        inhibit();
    });
}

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
    watchSleep((sleeping) => {
        const usec = sleeping ? Math.max(timeoutUsec, SLEEP_TIMEOUT_USEC) : timeoutUsec;
        send(`WATCHDOG=1\nWATCHDOG_USEC=${usec}`);
    });
    logger.info('watchdog', `systemd keep-alive every ${intervalSeconds}s`);
}
