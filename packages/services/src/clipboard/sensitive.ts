import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import {defineService} from '@shade/core/define';
import logger from '@shade/core/logger';
import {Timeout} from '@shade/core/timeout';
import SessionLockService from '../session/sessionLockService';
import ShellState from '../state/shellState';
import {suspendClipboardWatcher} from './clipboardWatcher';

const PASSWORD_MANAGER_HINT = new GLib.Bytes(new TextEncoder().encode('secret'));

type Offer = {
    clipboard: Gdk.Clipboard;
    provider: Gdk.ContentProvider;
    release: () => void;
    changed: number;
};

/** Owns only this flow's marked offer; it never reads or restores old clipboard contents. */
export default class SensitiveClipboard {
    private static instance: SensitiveClipboard;

    static get_default(): SensitiveClipboard {
        if (!SensitiveClipboard.instance) SensitiveClipboard.instance = new SensitiveClipboard();
        return SensitiveClipboard.instance;
    }

    #running = false;
    #offer: Offer | null = null;
    #expiry = new Timeout();
    #shellLockHandler = 0;
    #nativeLockHandlers: number[] = [];
    #lockSuppression: (() => void) | null = null;

    init(): void {
        if (this.#running) return;
        this.#running = true;
        this.#shellLockHandler = ShellState.get_default().connect('notify', (shell, pspec) => {
            if (pspec.name !== 'screenlocked') return;
            if (shell.screenlocked) this.#lock();
            else this.#unlock();
        });
        const lock = SessionLockService.get_default();
        this.#nativeLockHandlers = [
            lock.connect('locked', () => this.#lock()),
            lock.connect('unlocked', () => this.#unlock()),
            lock.connect('failed', () => this.#unlock()),
        ];
    }

    dispose(): void {
        this.#running = false;
        if (this.#shellLockHandler) ShellState.get_default().disconnect(this.#shellLockHandler);
        for (const handler of this.#nativeLockHandlers)
            SessionLockService.get_default().disconnect(handler);
        this.#shellLockHandler = 0;
        this.#nativeLockHandlers = [];
        try {
            this.revoke();
        } finally {
            this.#lockSuppression?.();
            this.#lockSuppression = null;
        }
    }

    #lock(): void {
        if (this.#offer && !this.#lockSuppression)
            this.#lockSuppression = suspendClipboardWatcher();
        try {
            this.revoke();
        } catch {
            logger.error('clipboard', 'could not clear the sensitive clipboard offer');
        }
    }

    #unlock(): void {
        if (ShellState.get_default().screenlocked || SessionLockService.get_default().holdsLock)
            return;
        this.#lockSuppression?.();
        this.#lockSuppression = null;
    }

    copy(bytes: Uint8Array): void {
        if (
            !this.#running ||
            ShellState.get_default().screenlocked ||
            SessionLockService.get_default().holdsLock
        )
            throw new Error('sensitive clipboard copy is unavailable');
        const display = Gdk.Display.get_default();
        if (!display) throw new Error('no display available for sensitive clipboard copy');
        const clipboard = display.get_clipboard();
        // g_bytes_new copies into immutable owned storage before the caller clears its input.
        const owned = new GLib.Bytes(bytes);
        const provider = Gdk.ContentProvider.new_union([
            Gdk.ContentProvider.new_for_bytes('text/plain;charset=utf-8', owned),
            Gdk.ContentProvider.new_for_bytes('text/plain', owned),
            Gdk.ContentProvider.new_for_bytes('x-kde-passwordManagerHint', PASSWORD_MANAGER_HINT),
            // GDK advertises the legacy flag, but only a MIME-shaped flag can transfer a body.
            Gdk.ContentProvider.new_for_bytes(
                'application/x-kde-passwordManagerHint',
                PASSWORD_MANAGER_HINT
            ),
            // The Wayland send path lowercases MIME requests before looking up their provider.
            Gdk.ContentProvider.new_for_bytes(
                'application/x-kde-passwordmanagerhint',
                PASSWORD_MANAGER_HINT
            ),
        ]);
        // Stop and fence existing wl-paste children before any secret is published.
        // Requerying MIME types inside a watch child cannot identify that child's offer.
        const release = suspendClipboardWatcher();
        try {
            if (!clipboard.set_content(provider))
                throw new Error('clipboard rejected the sensitive content provider');
        } catch (error) {
            release();
            throw error;
        }
        if (this.#offer) this.#finish(this.#offer);
        const offer: Offer = {clipboard, provider, release, changed: 0};
        this.#offer = offer;
        offer.changed = clipboard.connect('changed', () => {
            if (clipboard.get_content() !== provider) this.#finish(offer);
        });
        this.#expiry.start(30_000, () => {
            if (this.#offer !== offer) return;
            try {
                this.revoke();
            } catch {
                // Keep capture suppressed if GDK could not revoke the still-owned secret.
                logger.error('clipboard', 'could not clear the sensitive clipboard offer');
            }
        });
        if (clipboard.get_content() !== provider) this.#finish(offer);
        if (
            !this.#running ||
            ShellState.get_default().screenlocked ||
            SessionLockService.get_default().holdsLock
        ) {
            this.revoke();
            throw new Error('sensitive clipboard copy is unavailable');
        }
    }

    /** Clear only this exact offer, including on vault/session lock or service disposal. */
    revoke(): void {
        const offer = this.#offer;
        if (!offer) return;
        if (offer.clipboard.get_content() === offer.provider && !offer.clipboard.set_content(null))
            throw new Error('clipboard rejected clearing the sensitive content provider');
        this.#finish(offer);
    }

    #finish(offer: Offer): void {
        if (this.#offer !== offer) return;
        this.#offer = null;
        this.#expiry.cancel();
        offer.clipboard.disconnect(offer.changed);
        offer.release();
    }
}

/** Publishes a marked, expiring offer, owning the bytes before returning; throws on failure. */
export function copySensitiveClipboard(bytes: Uint8Array): void {
    SensitiveClipboard.get_default().copy(bytes);
}

defineService({
    name: 'SensitiveClipboard',
    service: SensitiveClipboard.get_default(),
    dependsOn: ['ShellState'],
});
