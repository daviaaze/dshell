import Astal from 'gi://Astal?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import logger from '@shade/core/logger';
import {generalSettings} from '@shade/core/settings/general.gschema';
import {getApp} from '@shade/services/appHandle';
import {ColorScheme, DarkModes} from '@shade/services/display/colorScheme';
import {monitors} from '@shade/services/monitoring/monitors';
import WindowManager from '@shade/services/state/windowManager';
import {bind, computed, createState, effect, For, onCleanup} from 'gnim';

/**
 * The wallpapers are multi-megabyte JPEGs. `Gtk.Picture file=` decodes at full size on the main
 * loop, once per monitor and again on every change (~300 ms of frozen shell at startup). Decode
 * once, in a worker thread, scaled to the largest monitor, and share the texture.
 */
function createWallpaperTexture(path: () => string) {
    const [texture, setTexture] = createState<Gdk.Texture | null>(null);
    let loading: Gio.Cancellable | null = null;
    effect(() => {
        const file = path();
        const mons = monitors();
        loading?.cancel();
        const current = (loading = new Gio.Cancellable());
        // The longer side of the image covers both sides of any monitor of that size.
        const target = Math.max(
            1920,
            ...mons.map((m) => Math.max(m.geometry.width, m.geometry.height) * m.scaleFactor)
        );
        try {
            const stream = Gio.File.new_for_path(file).read(current);
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                stream,
                target,
                target,
                true,
                current,
                (_source, result) => {
                    try {
                        const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(result);
                        if (pixbuf && !current.is_cancelled())
                            setTexture(Gdk.Texture.new_for_pixbuf(pixbuf));
                    } catch (error) {
                        if (!current.is_cancelled())
                            logger.warn('wallpaper', `Could not load ${file}:`, error);
                    } finally {
                        stream.close(null);
                    }
                }
            );
        } catch (error) {
            logger.warn('wallpaper', `Could not open ${file}:`, error);
        }
    });
    onCleanup(() => loading?.cancel());
    return texture;
}

export const Wallpaper = () => {
    const settings = generalSettings();
    const color = bind(ColorScheme.get_default(), 'colorScheme');
    const daytime = bind(ColorScheme.get_default(), 'daytime');
    const wp = computed(() => {
        if (color() === DarkModes.AUTO)
            return daytime() ? settings.wallpaperDay() : settings.wallpaperNight();
        if (color() === DarkModes.LIGHT) return settings.wallpaperDay();
        return settings.wallpaperNight();
    });
    const texture = createWallpaperTexture(wp);
    return (
        <For each={monitors}>
            {(monitor: Gdk.Monitor) => (
                <Astal.Window
                    ref={(self) => {
                        WindowManager.get_default().registerWallpaper(self);
                        onCleanup(() => {
                            WindowManager.get_default().unregisterWallpaper(self);
                            self.close();
                        });
                    }}
                    application={getApp()}
                    namespace={'shade-wallpaper'}
                    gdkmonitor={monitor}
                    layer={Astal.Layer.BACKGROUND}
                    anchor={
                        Astal.WindowAnchor.TOP |
                        Astal.WindowAnchor.RIGHT |
                        Astal.WindowAnchor.BOTTOM |
                        Astal.WindowAnchor.LEFT
                    }
                    exclusivity={Astal.Exclusivity.IGNORE}
                    visible
                >
                    <Gtk.Picture contentFit={Gtk.ContentFit.COVER} paintable={texture} />
                </Astal.Window>
            )}
        </For>
    );
};
