import Gio from 'gi://Gio?version=2.0';
import {SHELL_EVENT_PREFIX} from '@shade/compositor-model';
import {defineService, type WidgetActions} from '@shade/core/define';
import logger from '@shade/core/logger';
import ServiceRegistry from '@shade/core/serviceRegistry';
import {Object as GObject, property, register} from 'gnim/gobject';
import {getApp} from '../appHandle';
import {bus} from '../bus';
import {getHyprland} from '../hyprland';
import SessionLockService from '../session/sessionLockService';
import type WindowManager from './windowManager';

@register
export default class ShellState extends GObject {
    private static instance: ShellState;

    static get_default() {
        if (!ShellState.instance) ShellState.instance = new ShellState();
        return ShellState.instance;
    }

    #launcherOpen = false;
    #clipboardOpen = false;
    #qsOpen = false;
    #notificationsOpen = false;
    #screenlocked = false;
    #busSubscriptions: (() => void)[] = [];

    @property
    get launcherOpen() {
        return this.#launcherOpen;
    }

    @property
    get clipboardOpen() {
        return this.#clipboardOpen;
    }

    set clipboardOpen(v: boolean) {
        const next = v && !this.#screenlocked;
        if (next === this.#clipboardOpen) return;
        this.#clipboardOpen = next;
        this.notify('clipboard-open');
    }

    set launcherOpen(v: boolean) {
        logger.debug('state', `ShellState.launcherOpen ${this.#launcherOpen} -> ${v}`);
        this.#launcherOpen = v && !this.#screenlocked;
        this.notify('launcher-open');
    }

    @property
    get qsOpen() {
        return this.#qsOpen;
    }

    set qsOpen(v: boolean) {
        logger.debug('state', `ShellState.qsOpen ${this.#qsOpen} -> ${v}`);
        this.#qsOpen = v && !this.#screenlocked;
        this.notify('qs-open');
    }

    @property
    get notificationsOpen() {
        return this.#notificationsOpen;
    }

    set notificationsOpen(v: boolean) {
        const next = v && !this.#screenlocked;
        if (next === this.#notificationsOpen) return;
        this.#notificationsOpen = next;
        this.notify('notifications-open');
    }

    @property
    get screenlocked() {
        return this.#screenlocked;
    }

    set screenlocked(v: boolean) {
        logger.info('state', `ShellState.screenlocked ${this.#screenlocked} -> ${v}`);
        this.#screenlocked = v;
        this.notify('screenlocked');
        if (v) {
            this.closePanels();
            bus.emit('shell:lockscreen');
        }
    }

    toggleLauncher() {
        if (this.#launcherOpen) this.closeLauncher();
        else this.#showLauncher();
    }

    /** Open the launcher exclusively: no other panel stays up beside it. */
    #showLauncher() {
        this.clipboardOpen = false;
        this.closeQuickSettings();
        this.closeNotifications();
        this.launcherOpen = true;
    }

    openClipboard() {
        if (this.#screenlocked) return;
        this.closeLauncher();
        this.closeQuickSettings();
        this.closeNotifications();
        this.clipboardOpen = true;
    }

    toggleClipboard() {
        if (this.clipboardOpen) this.clipboardOpen = false;
        else this.openClipboard();
    }

    /** Lock the session (show lockscreen). */
    lock() {
        this.screenlocked = true;
    }

    /**
     * Unlock the session (hide lockscreen). Refused while the compositor lock
     * is requested or held: the session lock service is the source of truth,
     * and only its confirmed release (or failure) may clear `screenlocked`.
     */
    unlock() {
        if (SessionLockService.get_default().holdsLock) {
            logger.warn('state', 'ignoring unlock: the session lock is pending or held');
            return;
        }
        this.screenlocked = false;
    }

    closeLauncher() {
        if (this.launcherOpen) this.launcherOpen = false;
    }

    /** Close the quick settings panel. */
    closeQuickSettings() {
        this.qsOpen = false;
    }

    toggleQuickSettings() {
        if (this.#qsOpen) {
            this.closeQuickSettings();
            return;
        }
        this.closeLauncher();
        this.clipboardOpen = false;
        this.closeNotifications();
        this.qsOpen = true;
    }

    openNotifications() {
        if (this.#screenlocked) return;
        this.closeLauncher();
        this.clipboardOpen = false;
        this.closeQuickSettings();
        this.notificationsOpen = true;
    }

    closeNotifications() {
        this.notificationsOpen = false;
    }

    toggleNotifications() {
        if (this.#notificationsOpen) this.closeNotifications();
        else this.openNotifications();
    }

    toggleBar() {
        const wm = ServiceRegistry.get_default().resolve<WindowManager>('WindowManager');
        // One target state for every bar, so bars that disagree converge instead of inverting.
        const show = !wm.bars.some((bar) => bar.visible);
        for (const bar of wm.bars) bar.visible = show;
    }

    toggleWindowSwitcher() {
        if (this.#screenlocked) return;
        this.#widgetActions.onToggleWindowSwitcher?.();
    }

    /** Open the window switcher, or move its selection when it is already open. */
    cycleWindowSwitcher(step: 1 | -1) {
        if (this.#screenlocked) return;
        this.#widgetActions.onCycleWindowSwitcher?.(step);
    }

    /** Hide the window switcher (idempotent); true when it was open. */
    hideWindowSwitcher(): boolean {
        return this.#widgetActions.onHideWindowSwitcher?.() ?? false;
    }

    /** Close every transient panel idempotently, including the screenshot overlay. */
    closePanels() {
        this.closeLauncher();
        this.clipboardOpen = false;
        this.closeQuickSettings();
        this.closeNotifications();
        this.hideWindowSwitcher();
        const registry = ServiceRegistry.get_default();
        // Screenshot depends on ShellState, so it is looked up at call time.
        if (registry.has('Screenshot')) {
            registry.resolve<{hideOverlay(): void}>('Screenshot').hideOverlay();
        }
    }

    /** Close every transient surface and the settings window (UI test harness). */
    closeAll() {
        this.closePanels();
        const registry = ServiceRegistry.get_default();
        if (registry.has('WindowManager')) {
            registry.resolve<WindowManager>('WindowManager').settings?.close();
        }
    }

    /** Subscribe to command events from widgets. Called once at boot. */
    init() {
        if (this.#busSubscriptions.length > 0) return;
        try {
            const hyprland = getHyprland();
            if (!hyprland) throw new Error('Hyprland IPC is unavailable');
            const state = JSON.parse(hyprland.message('j/locked')) as {locked?: unknown};
            if (typeof state.locked !== 'boolean') throw new Error('Invalid compositor lock state');
            if (state.locked) this.screenlocked = true;
        } catch (error) {
            // A missing adapter or reply must not bypass authentication on restart.
            logger.error(
                'state',
                'could not query compositor lock state; requiring authentication:',
                error
            );
            this.screenlocked = true;
        }
        this.#busSubscriptions.push(bus.on('shell:lock', () => this.lock()));
        this.#busSubscriptions.push(bus.on('shell:unlock', () => this.unlock()));
        this.#busSubscriptions.push(bus.on('shell:qs:close', () => this.closeQuickSettings()));
        this.#busSubscriptions.push(bus.on('shell:launcher:close', () => this.closeLauncher()));
        getHyprland()?.connect('event', (_hyprland, name, data) => {
            if (name === 'custom' && data.startsWith(SHELL_EVENT_PREFIX))
                getApp().activate_action(data.slice(SHELL_EVENT_PREFIX.length), null);
        });
    }

    #widgetActions: Partial<WidgetActions> = {};

    /**
     * Register widget-level action callbacks.
     * This inverts the dependency: instead of ShellState importing
     * widget code, widgets register their callbacks here.
     */
    registerWidgetActions(actions: Partial<WidgetActions>) {
        Object.assign(this.#widgetActions, actions);
    }

    toggleSettings() {
        this.#widgetActions.onToggleSettings?.();
    }

    /** Register GAction commands for shell UI state. */
    registerCommands(app: Gio.Application) {
        const actions: Record<string, () => void> = {
            'toggle-applauncher': () => this.toggleLauncher(),
            'toggle-quicksettings': () => this.toggleQuickSettings(),
            'toggle-notifications': () => this.toggleNotifications(),
            'open-notifications': () => this.openNotifications(),
            'toggle-bar': () => this.toggleBar(),
            'toggle-windowswitcher': () => this.toggleWindowSwitcher(),
            'toggle-settings': () => this.toggleSettings(),
            'toggle-clipboard': () => this.toggleClipboard(),
            'open-clipboard': () => this.openClipboard(),
            'next-window': () => this.cycleWindowSwitcher(1),
            'previous-window': () => this.cycleWindowSwitcher(-1),
            lockscreen: () => this.lock(),
            // Super+Esc: Super is still down while the switcher is open, and there Esc cancels.
            'lock-or-cancel': () => {
                if (!this.hideWindowSwitcher()) this.lock();
            },
            'confirm-logout': () => this.#widgetActions.onConfirmLogout?.(),
            'close-all': () => this.closeAll(),
        };
        for (const [name, fn] of Object.entries(actions)) {
            const action = Gio.SimpleAction.new(name, null);
            action.connect('activate', fn);
            app.add_action(action);
        }
    }
}

defineService({
    name: 'ShellState',
    service: ShellState.get_default(),
    dependsOn: ['WindowManager'],
});
