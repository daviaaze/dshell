import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import {onCleanup} from 'gnim';

interface KeyboardActions {
    search: Gtk.SearchEntry;
    list: Gtk.ListView;
    vault: {
        active(): boolean;
        keyPressed(key: number, modifiers: Gdk.ModifierType, focus: Gtk.Widget | null): boolean;
    };
    escape(): void;
    preview(): void;
    pin(): void;
    copy(trim: boolean): void;
    move(delta: number): void;
}

function shortcut(key: number, ctrl: boolean, actions: KeyboardActions): boolean {
    if (key === Gdk.KEY_Escape) {
        actions.escape();
        return true;
    }
    if (key === Gdk.KEY_F4) {
        actions.preview();
        return true;
    }
    if (!ctrl) return false;
    switch (key) {
        case Gdk.KEY_f:
        case Gdk.KEY_F:
            actions.search.grab_focus();
            return true;
        case Gdk.KEY_p:
        case Gdk.KEY_P:
            actions.pin();
            return true;
        case Gdk.KEY_Return:
        case Gdk.KEY_KP_Enter:
            actions.copy(true);
            return true;
        default:
            return false;
    }
}

export function installKeyboard(window: Gtk.Window, actions: KeyboardActions): void {
    const keys = new Gtk.EventControllerKey({propagationPhase: Gtk.PropagationPhase.CAPTURE});
    keys.connect('key-pressed', (_keys, key, _code, modifiers) => {
        if (actions.vault.active())
            return actions.vault.keyPressed(key, modifiers, window.get_focus());
        if (shortcut(key, (modifiers & Gdk.ModifierType.CONTROL_MASK) !== 0, actions)) return true;
        const focus = window.get_focus();
        const inSearch = focus === actions.search || !!focus?.is_ancestor(actions.search);
        const inList = focus === actions.list || !!focus?.is_ancestor(actions.list);
        const enter = key === Gdk.KEY_Return || key === Gdk.KEY_KP_Enter;
        if (enter && focus instanceof Gtk.TextView) {
            actions.copy(false);
            return true;
        }
        if (!inSearch && !inList) return false;
        if (enter) {
            actions.copy(false);
            return true;
        }
        if (key !== Gdk.KEY_Up && key !== Gdk.KEY_Down) return false;
        actions.move(key === Gdk.KEY_Up ? -1 : 1);
        return true;
    });
    window.add_controller(keys);
    onCleanup(() => window.remove_controller(keys));
}
