import type Gio from 'gi://Gio?version=2.0';
import SessionLockService from '../session/sessionLockService';
import ShellState from '../state/shellState';
import {describe, expect, it, run} from './test-runner';

function reset(): ShellState {
    const state = ShellState.get_default();
    state.screenlocked = false;
    state.closeAll();
    return state;
}

describe('ShellState transient surfaces', () => {
    it('opens notifications without retaining other panels and closes them idempotently', () => {
        const state = reset();
        state.launcherOpen = true;
        state.qsOpen = true;
        state.openNotifications();
        expect(state.notificationsOpen).toBe(true);
        expect(state.launcherOpen).toBe(false);
        expect(state.qsOpen).toBe(false);
        state.closeAll();
        state.closeAll();
        expect(state.notificationsOpen).toBe(false);
    });

    it('closes transient content on lock and refuses to reopen it until unlocked', () => {
        const state = reset();
        state.openNotifications();
        state.screenlocked = true;
        expect(state.notificationsOpen).toBe(false);
        state.launcherOpen = true;
        state.qsOpen = true;
        state.notificationsOpen = true;
        state.openNotifications();
        state.openClipboard();
        expect(state.clipboardOpen).toBe(false);
        expect(state.launcherOpen).toBe(false);
        expect(state.qsOpen).toBe(false);
        expect(state.notificationsOpen).toBe(false);
        state.screenlocked = false;
        state.openNotifications();
        expect(state.notificationsOpen).toBe(true);
        state.closeAll();
    });

    it('keeps launcher, quick settings and notifications mutually exclusive when toggled', () => {
        const state = reset();
        state.toggleLauncher();
        expect(state.launcherOpen).toBe(true);
        state.toggleQuickSettings();
        expect(state.qsOpen).toBe(true);
        expect(state.launcherOpen).toBe(false);
        state.toggleLauncher();
        expect(state.launcherOpen).toBe(true);
        expect(state.qsOpen).toBe(false);
        state.openNotifications();
        state.toggleClipboard();
        expect(state.clipboardOpen).toBe(true);
        expect(state.launcherOpen).toBe(false);
        expect(state.notificationsOpen).toBe(false);
        state.toggleQuickSettings();
        expect(state.clipboardOpen).toBe(false);
        state.toggleQuickSettings();
        expect(state.qsOpen).toBe(false);
        state.openClipboard();
        state.toggleClipboard();
        expect(state.clipboardOpen).toBe(false);
        state.openClipboard();
        state.screenlocked = true;
        expect(state.clipboardOpen).toBe(false);
        state.screenlocked = false;
        state.closeAll();
    });
});

describe('ShellState shortcut actions', () => {
    it('cancels an open window switcher with Super+Esc and locks the session otherwise', () => {
        const state = reset();
        const actions = new Map<string, Gio.SimpleAction>();
        state.registerCommands({
            add_action: (action: Gio.SimpleAction) => actions.set(action.name, action),
        } as unknown as Gio.Application);
        let open = true;
        state.registerWidgetActions({
            onHideWindowSwitcher: () => {
                const wasOpen = open;
                open = false;
                return wasOpen;
            },
        });
        actions.get('lock-or-cancel')?.activate(null);
        expect(state.screenlocked).toBe(false);
        actions.get('lock-or-cancel')?.activate(null);
        expect(state.screenlocked).toBe(true);
        state.screenlocked = false;
    });
});

describe('ShellState unlock', () => {
    it('stays locked while the session lock is still held and unlocks once it is released', () => {
        const original = SessionLockService.get_default;
        let held = true;
        SessionLockService.get_default = () =>
            ({
                get holdsLock() {
                    return held;
                },
            }) as SessionLockService;
        try {
            const state = reset();
            state.lock();
            state.unlock();
            expect(state.screenlocked).toBe(true);
            held = false;
            state.unlock();
            expect(state.screenlocked).toBe(false);
        } finally {
            SessionLockService.get_default = original;
            ShellState.get_default().screenlocked = false;
        }
    });
});

await run(import.meta.url);
