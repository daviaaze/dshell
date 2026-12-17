import Gdk from 'gi://Gdk?version=4.0';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import logger from '@shade/core/logger';
import {type Accessor, effect, onCleanup} from 'gnim';

/**
 * Decode an image file off the main thread, scaled to fit `size` x `size` (aspect kept).
 * Notification and cover-art files are arbitrary user-sized images: `Gtk.Image file=` and
 * `Gtk.Picture file=` decode them at full size on the main loop.
 */
export async function loadScaledTexture(
    path: string,
    size: number,
    cancellable: Gio.Cancellable
): Promise<Gdk.Texture> {
    const file = Gio.File.new_for_path(path);
    const opened = Promise.withResolvers<Gio.FileInputStream>();
    file.read_async(GLib.PRIORITY_DEFAULT, cancellable, (_file, result) => {
        try {
            opened.resolve(file.read_finish(result));
        } catch (error) {
            opened.reject(error);
        }
    });
    const stream = await opened.promise;
    try {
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
                    if (pixbuf) decoded.resolve(pixbuf);
                    else decoded.reject(new Error('no pixbuf decoded'));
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

/**
 * Show `path` through `apply` (texture, or null to clear): decoded asynchronously at `size`,
 * and a newer path cancels the previous decode so a slow old image never lands after a new one.
 * Must run inside a reactive scope; the in-flight decode is cancelled with it.
 */
export function watchScaledImage(
    path: Accessor<string>,
    size: number,
    apply: (texture: Gdk.Texture | null) => void,
    logTag: string
): void {
    let loading: Gio.Cancellable | null = null;
    effect(() => {
        const file = path();
        loading?.cancel();
        const current = new Gio.Cancellable();
        loading = current;
        apply(null);
        if (!file) return;
        loadScaledTexture(file, size, current).then(
            (texture) => {
                if (!current.is_cancelled()) apply(texture);
            },
            (error) => {
                if (!current.is_cancelled()) logger.warn(logTag, `Image ${file}:`, error);
            }
        );
    });
    onCleanup(() => loading?.cancel());
}
