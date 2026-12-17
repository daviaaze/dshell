import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import type {VaultItem} from '@shade/services/bitwarden/vault';
import {setAccessibleName} from '../common/iconButton';

/** Virtualized metadata-only rows. Selection alone never retrieves a password. */
export function createVaultList(onSelection: (index: number) => void) {
    let items: readonly VaultItem[] = [];
    let replacing = false;
    const strings = Gtk.StringList.new([]);
    const selection = new Gtk.SingleSelection({
        model: strings,
        autoselect: false,
        canUnselect: true,
    });
    const factory = new Gtk.SignalListItemFactory();
    const labels = new WeakMap<Gtk.ListItem, {name: Gtk.Label; username: Gtk.Label}>();
    const widget = new Gtk.ListView({
        model: selection,
        factory,
        singleClickActivate: false,
        vexpand: true,
    });
    setAccessibleName('Contas do Bitwarden')(widget);

    factory.connect('setup', (_factory, object) => {
        const item = object as Gtk.ListItem;
        const box = new Gtk.Box({
            spacing: 8,
            marginTop: 4,
            marginBottom: 4,
            marginStart: 8,
            marginEnd: 8,
        });
        box.append(
            new Gtk.Image({iconName: 'dialog-password-symbolic', pixelSize: 20, widthRequest: 32})
        );
        const text = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            hexpand: true,
            valign: Gtk.Align.CENTER,
        });
        const name = new Gtk.Label({
            xalign: 0,
            ellipsize: Pango.EllipsizeMode.END,
            widthChars: 1,
            cssClasses: ['body'],
        });
        const username = new Gtk.Label({
            xalign: 0,
            ellipsize: Pango.EllipsizeMode.END,
            widthChars: 1,
            cssClasses: ['caption', 'dimmed'],
        });
        text.append(name);
        text.append(username);
        box.append(text);
        item.child = box;
        labels.set(item, {name, username});
    });
    factory.connect('bind', (_factory, object) => {
        const item = object as Gtk.ListItem;
        const row = labels.get(item);
        const value = items[item.position];
        if (!row || !value) return;
        row.name.label = value.name || 'Sem nome';
        row.username.label = value.username;
        row.username.visible = !!value.username;
    });
    factory.connect('unbind', (_factory, object) => {
        const row = labels.get(object as Gtk.ListItem);
        if (row) {
            row.name.label = '';
            row.username.label = '';
        }
    });
    selection.connect('notify::selected', () => {
        if (!replacing)
            onSelection(selection.selected === Gtk.INVALID_LIST_POSITION ? -1 : selection.selected);
    });

    return {
        widget,
        setItems(next: readonly VaultItem[]) {
            replacing = true;
            items = next;
            strings.splice(
                0,
                strings.get_n_items(),
                next.map((item) => item.id)
            );
            selection.selected = Gtk.INVALID_LIST_POSITION;
            replacing = false;
        },
        select(index: number) {
            const next = index < 0 ? Gtk.INVALID_LIST_POSITION : index;
            if (selection.selected === next) return;
            replacing = true;
            selection.selected = next;
            replacing = false;
            if (index >= 0) widget.scroll_to(index, Gtk.ListScrollFlags.NONE, null);
        },
        dispose() {
            strings.splice(0, strings.get_n_items(), []);
            items = [];
            widget.model = null;
            widget.factory = null;
        },
    };
}
