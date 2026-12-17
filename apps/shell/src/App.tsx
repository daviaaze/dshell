import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import logger, {guard} from '@shade/core/logger';
import ServiceRegistry from '@shade/core/serviceRegistry';
import {setApp} from '@shade/services/appHandle';
import Screenshot from '@shade/services/capture/screenshot';
import LayoutService from '@shade/services/display/layouts';
import Touchpad from '@shade/services/input/touchpad';
import {requestHandler} from '@shade/services/state/requestHandler';
import ShellState from '@shade/services/state/shellState';
import Diagnostics from '@shade/services/diagnostics';
import {boot} from '@shade/widgets/index';
import {gettext} from 'gettext';
import {register} from 'gnim/gobject';

import {dispatchCommandLine} from './commandLine';
// gnim dev/bundle auto-registers a Gtk.CssProvider for each imported .css

@register
export class ShadeShell extends Adw.Application {
    constructor() {
        super({
            applicationId: import.meta.domain,
            version: import.meta.version,
            flags: Gio.ApplicationFlags.HANDLES_COMMAND_LINE,
        });
        setApp(this);
        GLib.set_prgname(import.meta.name);
        GLib.set_application_name(gettext('Shade Shell'));
        ShellState.get_default().registerCommands(this);
        Screenshot.get_default().registerCommands(this);
        LayoutService.get_default().registerCommands(this);
        Touchpad.get_default().registerCommands(this);
        // Connected before boot() can run, so a boot that throws halfway
        // still gets its services disposed on shutdown.
        GObject.signal_connect(this, 'shutdown', () => this.#teardown());
    }

    private initIcons() {
        const display = Gdk.Display.get_default();
        if (!display) return;
        const iconTheme = Gtk.IconTheme.get_for_display(display);
        const iconDir = GLib.build_filenamev([import.meta.datadir, 'shade-shell', 'icons']);
        if (GLib.file_test(iconDir, GLib.FileTest.IS_DIR)) {
            iconTheme.add_search_path(iconDir);
            logger.debug('app', `icon search path added: ${iconDir}`);
        } else {
            logger.warn('app', `icon directory not found: ${iconDir}`);
        }
    }

    vfunc_command_line(cmd: Gio.ApplicationCommandLine) {
        logger.debug('app', `vfunc_command_line isRemote=${cmd.isRemote}`);
        return dispatchCommandLine(
            cmd,
            () => this.bootstrapUi(),
            () => requestHandler(cmd, this)
        );
    }

    /** Mount all widgets. The composition root (boot) handles settings,
     *  services, action wiring, and per-widget mounting with error isolation. */
    private bootstrapUi() {
        this.initIcons();
        const diagnostics = Diagnostics.get_default();
        ServiceRegistry.get_default().register({name: 'Diagnostics', service: diagnostics, order: 0});
        diagnostics.start();

        try {
            this.#rootDisposers = boot(this);
            diagnostics.ready(true);
        } catch (e) {
            logger.error('app', 'bootstrapUi failed:', e);
            diagnostics.ready(false);
        }
    }

    #rootDisposers: (() => void)[] = [];
    #disposed = false;

    /** Idempotent: disposes widgets AND services (clipboard flush,
     *  file monitors, timers, DBus connections) on any shutdown path. */
    #teardown(): void {
        if (this.#disposed) return;
        this.#disposed = true;
        for (const dispose of this.#rootDisposers) guard('app', 'widget dispose', dispose);
        this.#rootDisposers = [];
        guard('app', 'service disposeAll', () => ServiceRegistry.get_default().disposeAll());
    }
}

export const app = new ShadeShell();
