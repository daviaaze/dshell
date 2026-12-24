/** GDK monitors as an observable list. `hyprMonitorFor` gives the Hyprland side of one of them. */

import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import logger from '@shade/core/logger';
import {createState} from 'gnim';

const [monitors, setMonitors] = createState<Gdk.Monitor[]>([]);

function watchMonitors(): void {
    const list = Gdk.Display.get_default()?.get_monitors();
    if (!list) {
        logger.log('monitors', 'No display available, retrying...');
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            watchMonitors();
            return GLib.SOURCE_REMOVE;
        });
        return;
    }
    const read = () =>
        setMonitors(
            Array.from({length: list.get_n_items()}, (_, i) => list.get_item(i) as Gdk.Monitor)
        );
    list.connect('items-changed', read);
    read();
}
watchMonitors();

export {monitors};
