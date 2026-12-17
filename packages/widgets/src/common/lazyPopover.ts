import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import logger from '@shade/core/logger';
import {type GnimNode, getScope, newObject, onCleanup} from 'gnim';

/**
 * Builds a popover's content the first time it is shown. Gnim JSX is a description, not a
 * widget, so it is attached through the renderer rather than passed to `set_child`. A build
 * that throws closes the popover instead of presenting it empty, and the next show retries.
 * Call it from the popover's `ref`, inside the owning component's scope.
 */
export function useLazyPopoverContent(popover: Gtk.Popover, content: () => GnimNode): void {
    const scope = getScope();
    let built = false;
    const signal = popover.connect('show', () => {
        if (built) return;
        try {
            scope.run(() => {
                newObject(Gtk.Popover, {construct: () => popover, children: content()});
            });
            built = true;
        } catch (error) {
            popover.set_child(null);
            logger.error('popover', 'content failed to build; closing the popover:', error);
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                popover.popdown();
                return GLib.SOURCE_REMOVE;
            });
        }
    });
    onCleanup(() => popover.disconnect(signal));
}
