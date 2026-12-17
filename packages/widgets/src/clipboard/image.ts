import Gdk from 'gi://Gdk?version=4.0';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

function nextIdle(): Promise<void> {
    const {promise, resolve} = Promise.withResolvers<void>();
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
    return promise;
}

/** No temporary plaintext file or full-resolution main-thread image decode. */
export async function loadImage(
    base64: string,
    size: number,
    cancellable: Gio.Cancellable
): Promise<Gdk.Texture> {
    const stream = Gio.MemoryInputStream.new();
    try {
        // Base64 groups are four characters. Yield between bounded chunks so a
        // large screenshot cannot freeze the panel before the async pixbuf read.
        const chunkSize = 64 * 1024;
        for (let offset = 0; offset < base64.length; offset += chunkSize) {
            if (cancellable.is_cancelled()) throw new Error('Image request cancelled');
            stream.add_bytes(
                new GLib.Bytes(GLib.base64_decode(base64.slice(offset, offset + chunkSize)))
            );
            if (offset + chunkSize < base64.length) await nextIdle();
        }
        if (cancellable.is_cancelled()) throw new Error('Image request cancelled');
        const decoded = Promise.withResolvers<GdkPixbuf.Pixbuf>();
        GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
            stream,
            size,
            size,
            true,
            cancellable,
            (_source, result) => {
                try {
                    const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(result);
                    if (!pixbuf) throw new Error('Image decoder returned no image');
                    decoded.resolve(pixbuf);
                } catch (error) {
                    decoded.reject(error);
                }
            }
        );
        return Gdk.Texture.new_for_pixbuf(await decoded.promise);
    } finally {
        stream.close(null);
    }
}
