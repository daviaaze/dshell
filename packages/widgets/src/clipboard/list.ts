import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import type {ClipboardEntry} from '@shade/services/clipboard/history';
import {setAccessibleName} from '../common/iconButton';
import {loadImage} from './image';
import {summary} from './model';

interface Row {
    icon: Gtk.Image;
    picture: Gtk.Picture;
    title: Gtk.Label;
    detail: Gtk.Label;
    pin: Gtk.Image;
    loading: Gio.Cancellable | null;
}

/** Native ListView recycles rows, so only viewport images are decoded. */
export function createClipboardList(
    onSelection: (entry: ClipboardEntry | null) => void,
    onActivate: () => void
) {
    let entries: readonly ClipboardEntry[] = [];
    let replacing = false;
    const strings = Gtk.StringList.new([]);
    const selection = new Gtk.SingleSelection({
        model: strings,
        autoselect: false,
        canUnselect: true,
    });
    const factory = new Gtk.SignalListItemFactory();
    const rows = new WeakMap<Gtk.ListItem, Row>();
    const loading = new Set<Gio.Cancellable>();
    const widget = new Gtk.ListView({
        model: selection,
        factory,
        singleClickActivate: false,
        vexpand: true,
    });
    setAccessibleName('Histórico da área de transferência')(widget);

    const stopImage = (row: Row) => {
        if (row.loading) {
            row.loading.cancel();
            loading.delete(row.loading);
            row.loading = null;
        }
        row.picture.paintable = null;
        row.picture.visible = false;
        row.icon.visible = true;
    };

    factory.connect('setup', (_factory, object) => {
        const item = object as Gtk.ListItem;
        const box = new Gtk.Box({
            spacing: 8,
            marginTop: 4,
            marginBottom: 4,
            marginStart: 8,
            marginEnd: 8,
        });
        const icon = new Gtk.Image({iconName: 'text-x-generic-symbolic', pixelSize: 20});
        const picture = new Gtk.Picture({
            widthRequest: 32,
            heightRequest: 32,
            canShrink: true,
            contentFit: Gtk.ContentFit.CONTAIN,
            visible: false,
        });
        const visual = new Gtk.Box({
            widthRequest: 32,
            heightRequest: 32,
            halign: Gtk.Align.CENTER,
            valign: Gtk.Align.CENTER,
        });
        visual.append(icon);
        visual.append(picture);
        box.append(visual);
        const labels = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 0,
            hexpand: true,
            valign: Gtk.Align.CENTER,
        });
        const title = new Gtk.Label({
            xalign: 0,
            ellipsize: Pango.EllipsizeMode.END,
            widthChars: 1,
            cssClasses: ['body'],
        });
        const detail = new Gtk.Label({
            xalign: 0,
            ellipsize: Pango.EllipsizeMode.END,
            widthChars: 1,
            cssClasses: ['caption', 'dimmed'],
        });
        labels.append(title);
        labels.append(detail);
        box.append(labels);
        const pin = new Gtk.Image({
            iconName: 'starred-symbolic',
            pixelSize: 16,
            tooltipText: 'Fixado',
            visible: false,
        });
        box.append(pin);
        item.child = box;
        rows.set(item, {icon, picture, title, detail, pin, loading: null});
    });
    factory.connect('bind', (_factory, object) => {
        const item = object as Gtk.ListItem;
        const row = rows.get(item);
        const entry = entries[item.position];
        if (!row || !entry) return;
        stopImage(row);
        row.title.label = summary(entry);
        const date =
            GLib.DateTime.new_from_unix_local(Math.floor(entry.timestamp / 1000))?.format(
                '%x %H:%M'
            ) ?? '';
        row.detail.label = `${entry.pinned ? 'Fixado · ' : ''}${entry.type === 'text' ? 'Texto' : entry.mimeType} · ${date}`;
        row.pin.visible = entry.pinned;
        row.icon.iconName =
            entry.type === 'image' ? 'image-x-generic-symbolic' : 'text-x-generic-symbolic';
        if (entry.type !== 'image') return;
        const request = new Gio.Cancellable();
        row.loading = request;
        loading.add(request);
        loadImage(entry.content, 64, request).then(
            (texture) => {
                if (request.is_cancelled()) return;
                row.picture.paintable = texture;
                row.picture.visible = true;
                row.icon.visible = false;
                row.loading = null;
                loading.delete(request);
            },
            () => {
                if (!request.is_cancelled())
                    row.detail.label = `${row.detail.label} · Prévia indisponível`;
                if (row.loading === request) row.loading = null;
                loading.delete(request);
            }
        );
    });
    factory.connect('unbind', (_factory, object) => {
        const row = rows.get(object as Gtk.ListItem);
        if (row) stopImage(row);
    });
    selection.connect('notify::selected', () => {
        if (!replacing) onSelection(entries[selection.selected] ?? null);
    });
    widget.connect('activate', () => onActivate());

    return {
        widget,
        setEntries(next: readonly ClipboardEntry[], selected: number) {
            replacing = true;
            entries = next;
            strings.splice(
                0,
                strings.get_n_items(),
                next.map((entry) => entry.id)
            );
            selection.selected = selected < 0 ? Gtk.INVALID_LIST_POSITION : selected;
            replacing = false;
            onSelection(entries[selection.selected] ?? null);
        },
        select(index: number) {
            selection.selected = index < 0 ? Gtk.INVALID_LIST_POSITION : index;
            if (index >= 0) widget.scroll_to(index, Gtk.ListScrollFlags.NONE, null);
        },
        selectedIndex: () =>
            selection.selected === Gtk.INVALID_LIST_POSITION ? -1 : selection.selected,
        dispose() {
            for (const request of loading) request.cancel();
            loading.clear();
            widget.model = null;
            widget.factory = null;
            entries = [];
        },
    };
}
