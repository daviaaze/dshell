import Gio from 'gi://Gio?version=2.0';
import GioUnix from 'gi://GioUnix?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import logger from './logger';

const LOGIN_BUS = 'org.freedesktop.login1';
const LOGIN_PATH = '/org/freedesktop/login1';
const LOGIN_IFACE = 'org.freedesktop.login1.Manager';

/**
 * Runs `onChange` around logind sleep. A delay inhibitor holds the suspension until the promise
 * of `onChange(true)` settles, for at most logind's `InhibitDelayMaxSec` (5 s by default), and is
 * retaken after each resume. `why` is what `systemd-inhibit --list` shows.
 */
export function watchSleep(
    why: string,
    onChange: (sleeping: boolean) => void | Promise<void>
): void {
    Gio.bus_get(Gio.BusType.SYSTEM, null, (_source, result) => {
        let connection: Gio.DBusConnection;
        try {
            connection = Gio.bus_get_finish(result);
        } catch (error) {
            logger.error('sleep', `${why}: cannot watch sleep:`, error);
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
                new GLib.Variant('(ssss)', ['sleep', 'Shade', why, 'delay']),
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
                        logger.error('sleep', `${why}: cannot delay sleep:`, error);
                    }
                }
            );
        };
        const run = async (state: boolean) => {
            const held = inhibitor;
            try {
                await onChange(state);
            } catch (error) {
                logger.error('sleep', `${why}:`, error);
            }
            // A resume in the meantime already replaced this inhibitor.
            if (held && held === inhibitor) release();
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
                void run(sleeping);
                if (sleeping) return;
                release();
                inhibit();
            }
        );
        inhibit();
    });
}
