import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

/**
 * Promise wrappers for the Gio async D-Bus calls the shell needs, and in-place sysfs writes.
 * Prefer these (or `Process.execAsyncv`, `readFileAsync` in ./file) over synchronous I/O wherever
 * the call can be slow or blocked by another process: everything shares one main loop.
 */

/**
 * Overwrite an existing file (including a sysfs attribute) in place from offset 0: no temp file,
 * no atomic replace (sysfs rejects both), no truncate (sysfs rejects ftruncate). The new text must
 * not be shorter than the old one for a regular file; sysfs attributes replace their value.
 */
export function writeInPlace(path: string, text: string): void {
    const stream = Gio.File.new_for_path(path).open_readwrite(null);
    try {
        stream.get_output_stream().write_all(new TextEncoder().encode(text), null);
    } finally {
        stream.close(null);
    }
}

/** Call a D-Bus method and wait for the reply without blocking. */
export function callDBus(
    bus: Gio.DBusConnection,
    name: string,
    path: string,
    iface: string,
    method: string,
    parameters: GLib.Variant | null,
    replyType: GLib.VariantType | null = null,
    timeoutMs = -1
): Promise<GLib.Variant> {
    const {promise, resolve, reject} = Promise.withResolvers<GLib.Variant>();
    bus.call(
        name,
        path,
        iface,
        method,
        parameters,
        replyType,
        Gio.DBusCallFlags.NONE,
        timeoutMs,
        null,
        (_connection, result) => {
            try {
                resolve(bus.call_finish(result));
            } catch (error) {
                reject(error);
            }
        }
    );
    return promise;
}

/** Read one D-Bus property via `org.freedesktop.DBus.Properties.Get`. */
export async function readDBusProperty<T>(
    bus: Gio.DBusConnection,
    name: string,
    path: string,
    iface: string,
    property: string
): Promise<T> {
    const reply = await callDBus(
        bus,
        name,
        path,
        'org.freedesktop.DBus.Properties',
        'Get',
        new GLib.Variant('(ss)', [iface, property]),
        new GLib.VariantType('(v)'),
        5000
    );
    const [value] = reply.recursiveUnpack() as [T];
    return value;
}
