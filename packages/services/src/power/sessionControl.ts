import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import logger from '@shade/core/logger';
import {Process} from '@shade/core/process';
import {Object, register} from 'gnim/gobject';
import {callDBus} from '@shade/core/gio';
import {sendNotification} from '../notifications/send';
import {bus} from '../bus';
import {defineService} from '@shade/core/define';

function notifyError(title: string, message: string) {
    sendNotification(title, message, 'dialog-error-symbolic');
}

function reportLogoutFailure(message: string) {
    notifyError('Log Out Failed', message);
}

/** Verb shown in the failure notification for each logind power call. */
const POWER_ACTION_LABEL: Record<'PowerOff' | 'Reboot' | 'Suspend', string> = {
    PowerOff: 'desligar',
    Reboot: 'reiniciar',
    Suspend: 'suspender',
};

/** Terminate only the specified session; dependencies are injectable for tests. */
export async function logoutCurrentSession(
    sessionId: string | null,
    execute: (argv: string[]) => Promise<string> = (argv) => Process.execAsyncv(argv),
    showError: (message: string) => void = reportLogoutFailure
): Promise<boolean> {
    let error: unknown;
    const id = sessionId?.trim();
    if (!id) {
        error = new Error('XDG_SESSION_ID is not set');
    } else {
        try {
            await execute(['loginctl', 'terminate-session', id]);
            return true;
        } catch (e) {
            error = e;
        }
    }

    const detail = error instanceof Error ? error.message : String(error);
    logger.error('session', 'logout failed:', error);
    showError(`Could not end the current session: ${detail}`);
    return false;
}

/**
 * Encapsulates power/session actions.
 * Widgets call semantic methods; power state changes go to logind over
 * D-Bus, logout shells out to loginctl.
 */
@register
export default class SessionControl extends Object {
    private static instance: SessionControl;
    #busSubscriptions: (() => void)[] = [];

    static get_default() {
        if (!SessionControl.instance) {
            SessionControl.instance = new SessionControl();
            SessionControl.instance.#initBus();
        }
        return SessionControl.instance;
    }

    #initBus() {
        this.#busSubscriptions.push(bus.on('power:cmd:logout', () => this.logout()));
        this.#busSubscriptions.push(bus.on('power:cmd:suspend', () => this.suspend()));
        this.#busSubscriptions.push(bus.on('power:cmd:reboot', () => this.reboot()));
        this.#busSubscriptions.push(bus.on('power:cmd:poweroff', () => this.powerOff()));
    }

    /** Change power state via systemd-logind on the system bus. */
    async #callLogind(method: 'PowerOff' | 'Reboot' | 'Suspend') {
        try {
            await callDBus(
                Gio.DBus.system,
                'org.freedesktop.login1',
                '/org/freedesktop/login1',
                'org.freedesktop.login1.Manager',
                method,
                new GLib.Variant('(b)', [false])
            );
        } catch (e) {
            logger.error('session', `logind ${method} failed:`, e);
            notifyError(
                `Falha ao ${POWER_ACTION_LABEL[method]}`,
                e instanceof Error ? e.message : String(e)
            );
        }
    }

    /** Log out only the current XDG session via logind. */
    logout() {
        void logoutCurrentSession(GLib.getenv('XDG_SESSION_ID'));
    }

    /** Suspend the system via logind. */
    suspend() {
        this.#callLogind('Suspend');
    }

    /** Reboot the system via logind. */
    reboot() {
        this.#callLogind('Reboot');
    }

    /** Power off the system via logind. */
    powerOff() {
        this.#callLogind('PowerOff');
    }
}
defineService({name: 'SessionControl', service: SessionControl.get_default()});
