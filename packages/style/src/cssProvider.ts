/**
 * Global CSS management — one Gtk.CssProvider per named stylesheet, all at
 * PRIORITY_USER, which feeds the Theme manager's palette overrides.
 *
 * This is the only place that touches Gtk.CssProvider directly.
 * Widgets should use GTK style classes and Adwaita CSS variables instead
 * of registering their own CSS.
 *
 * Cascade order is registration order: providers of equal priority are
 * consulted in the order they were added to the display, and a provider keeps
 * its slot when its CSS is reloaded. Updates are coalesced: any number of
 * register/update calls in one main-loop iteration reload each changed sheet
 * once, in a single idle callback that runs before the next frame, and a
 * sheet whose CSS did not change is never reparsed.
 */

import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

/** One live stylesheet slot in the cascade. */
export interface SheetHandle {
    load(css: string): void;
    remove(): void;
}

/** Where sheets end up and how reloads are deferred; faked in tests. */
export interface StyleSheetHost {
    /** A new slot after every earlier one, or null while no display exists yet. */
    create(): SheetHandle | null;
    /** Run `flush` once, after the current batch of synchronous updates. */
    schedule(flush: () => void): void;
}

interface CSSEntry {
    css: string;
    /** What the slot currently holds; a new provider is empty. */
    loaded: string;
    handle: SheetHandle | null;
}

export class StyleSheetRegistry {
    // Map iteration order is insertion order, which is the cascade order.
    readonly #entries = new Map<string, CSSEntry>();
    readonly #host: StyleSheetHost;
    #counter = 0;
    #scheduled = false;

    constructor(host: StyleSheetHost) {
        this.#host = host;
    }

    /**
     * Register a named CSS block that can be updated later.
     * Returns a unique key for update() / unregister().
     */
    register(css: string): string {
        const key = `__sheet_${this.#counter++}`;
        this.#entries.set(key, {css, loaded: '', handle: null});
        this.#attachMissing();
        // Empty is what a fresh provider already holds.
        if (css !== '') this.#schedule();
        return key;
    }

    /** Update a previously registered stylesheet; the key keeps its cascade slot. */
    update(key: string, css: string): void {
        const entry = this.#entries.get(key);
        if (!entry) return;
        entry.css = css;
        if (css !== entry.loaded) this.#schedule();
    }

    /** Remove a named stylesheet from the registry. */
    unregister(key: string): void {
        const entry = this.#entries.get(key);
        if (!entry) return;
        this.#entries.delete(key);
        entry.handle?.remove();
    }

    /** Give every sheet a slot, in registration order, once a display exists. */
    #attachMissing(): void {
        for (const entry of this.#entries.values()) {
            if (entry.handle) continue;
            const handle = this.#host.create();
            if (!handle) return;
            entry.handle = handle;
        }
    }

    #schedule(): void {
        if (this.#scheduled) return;
        this.#scheduled = true;
        this.#host.schedule(() => this.#flush());
    }

    #flush(): void {
        this.#scheduled = false;
        this.#attachMissing();
        for (const entry of this.#entries.values()) {
            if (!entry.handle || entry.css === entry.loaded) continue;
            entry.handle.load(entry.css);
            entry.loaded = entry.css;
        }
    }
}

// ── Gtk host ──

const gtkHost: StyleSheetHost = {
    create() {
        const display = Gdk.Display.get_default();
        if (!display) return null;
        const provider = new Gtk.CssProvider();
        Gtk.StyleContext.add_provider_for_display(
            display,
            provider,
            Gtk.STYLE_PROVIDER_PRIORITY_USER
        );
        return {
            load: (css) => provider.load_from_string(css),
            remove: () => Gtk.StyleContext.remove_provider_for_display(display, provider),
        };
    },
    // Before GDK's frame-clock paint (PRIORITY_HIGH_IDLE + 20), so a palette change never
    // shows a frame with half-applied sheets.
    schedule(flush) {
        GLib.idle_add(GLib.PRIORITY_HIGH_IDLE, () => {
            flush();
            return GLib.SOURCE_REMOVE;
        });
    },
};

const registry = new StyleSheetRegistry(gtkHost);

export function registerStyleSheet(css: string): string {
    return registry.register(css);
}

export function updateStyleSheet(key: string, css: string): void {
    registry.update(key, css);
}

export function unregisterStyleSheet(key: string): void {
    registry.unregister(key);
}
