import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import {Timeout} from '@shade/core/timeout';
import {describe, expect, it, run} from '../../__tests__/test-runner';
import SessionLockService from '../../session/sessionLockService';
import ShellState from '../../state/shellState';
import {isWatching, startClipboardWatcher, stopClipboardWatcher} from '../clipboardWatcher';
import SensitiveClipboard, {copySensitiveClipboard} from '../sensitive';

class Clipboard {
    content: Gdk.ContentProvider | null = null;
    reject = false;
    beforePublish: (() => void) | null = null;
    handlers = new Map<number, () => void>();
    nextId = 0;

    get_content() {
        return this.content;
    }

    set_content(provider: Gdk.ContentProvider | null) {
        if (this.reject) return false;
        if (provider) this.beforePublish?.();
        this.content = provider;
        for (const handler of this.handlers.values()) handler();
        return true;
    }

    connect(_signal: string, callback: () => void) {
        const id = ++this.nextId;
        this.handlers.set(id, callback);
        return id;
    }

    disconnect(id: number) {
        this.handlers.delete(id);
    }
}

async function read(provider: Gdk.ContentProvider, mime: string): Promise<Uint8Array> {
    const stream = Gio.MemoryOutputStream.new_resizable();
    const {promise, resolve, reject} = Promise.withResolvers<void>();
    provider.write_mime_type_async(mime, stream, GLib.PRIORITY_DEFAULT, null, (_, result) => {
        try {
            provider.write_mime_type_finish(result);
            resolve();
        } catch (error) {
            reject(error);
        }
    });
    await promise;
    stream.close(null);
    return stream.steal_as_bytes().toArray();
}

async function fixture(
    body: (clipboard: Clipboard, expires: Array<() => void>) => void | Promise<void>
): Promise<void> {
    const clipboard = new Clipboard();
    const expires: Array<() => void> = [];
    const originalDisplay = Gdk.Display.get_default;
    const originalStart = Timeout.prototype.start;
    const state = ShellState.get_default();
    const wasLocked = state.screenlocked;
    Gdk.Display.get_default = () => ({get_clipboard: () => clipboard}) as unknown as Gdk.Display;
    Timeout.prototype.start = function (ms, callback) {
        if (ms === 30_000) expires.push(callback);
        else originalStart.call(this, ms, callback);
    };
    const service = SensitiveClipboard.get_default();
    state.screenlocked = false;
    service.init();
    try {
        await body(clipboard, expires);
    } finally {
        clipboard.reject = false;
        service.dispose();
        state.screenlocked = wasLocked;
        Timeout.prototype.start = originalStart;
        Gdk.Display.get_default = originalDisplay;
    }
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe('sensitive clipboard', () => {
    async function monitoring(body: (captured: string[]) => Promise<void>): Promise<void> {
        const directory = GLib.dir_make_tmp('shade-sensitive-watch-test-XXXXXX');
        const executable = Gio.File.new_for_path(`${directory}/wl-paste`);
        const path = GLib.getenv('PATH');
        const captured: string[] = [];
        const mime = GLib.base64_encode(new TextEncoder().encode('text/plain'));
        const data = GLib.base64_encode(new TextEncoder().encode('synthetic unmarked frame'));
        GLib.file_set_contents(
            executable.get_path()!,
            new TextEncoder().encode(
                `#!/bin/sh\nif [ "$3" = text ]; then printf '%s\\t%s\\t%s\\n' '${mime}' '${mime}' '${data}'; fi\nIFS= read -r hold\n`
            )
        );
        executable.set_attribute_uint32(
            'unix::mode',
            0o700,
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            null
        );
        GLib.setenv('PATH', `${directory}:${path ?? ''}`, true);
        try {
            startClipboardWatcher((_type, data) => captured.push(new TextDecoder().decode(data)));
            await body(captured);
        } finally {
            stopClipboardWatcher();
            if (path === null) GLib.unsetenv('PATH');
            else GLib.setenv('PATH', path, true);
            executable.delete(null);
            Gio.File.new_for_path(directory).delete(null);
        }
    }

    async function settle(): Promise<void> {
        const {promise, resolve} = Promise.withResolvers<void>();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
        await promise;
    }
    it.async(
        'publishes text and its sensitive marker together and owns the input bytes',
        async () => {
            await fixture(async (clipboard) => {
                const input = bytes('synthetic vault value');
                copySensitiveClipboard(input);
                input.fill(0);
                const provider = clipboard.get_content()!;
                const formats = provider.ref_formats();
                expect(formats.contain_mime_type('text/plain;charset=utf-8')).toBe(true);
                expect(formats.contain_mime_type('x-kde-passwordManagerHint')).toBe(true);
                expect(formats.contain_mime_type('application/x-kde-passwordManagerHint')).toBe(
                    true
                );
                expect(
                    new TextDecoder().decode(await read(provider, 'text/plain;charset=utf-8'))
                ).toBe('synthetic vault value');
                expect(
                    new TextDecoder().decode(
                        await read(provider, 'application/x-kde-passwordManagerHint')
                    )
                ).toBe('secret');
            });
        }
    );

    it.async('expires an owned offer without restoring the earlier clipboard', async () => {
        await fixture((clipboard, expires) => {
            clipboard.set_content(Gdk.ContentProvider.new_for_value('synthetic old value'));
            copySensitiveClipboard(bytes('synthetic vault value'));
            expires[0]!();
            expect(clipboard.get_content()).toBeNull();
        });
    });

    it.async('never expires another owner or a newer sensitive offer', async () => {
        await fixture((clipboard, expires) => {
            copySensitiveClipboard(bytes('synthetic first value'));
            copySensitiveClipboard(bytes('synthetic second value'));
            const second = clipboard.get_content();
            expires[0]!();
            expect(clipboard.get_content()).toBe(second);
            const replacement = Gdk.ContentProvider.new_for_value('synthetic replacement');
            clipboard.set_content(replacement);
            expires[1]!();
            expect(clipboard.get_content()).toBe(replacement);
            expect(clipboard.handlers.size).toBe(0);
        });
    });

    it.async('revokes on screen lock and rejects copies until unlocked', async () => {
        await fixture((clipboard) => {
            copySensitiveClipboard(bytes('synthetic vault value'));
            ShellState.get_default().screenlocked = true;
            expect(clipboard.get_content()).toBeNull();
            expect(() => copySensitiveClipboard(bytes('synthetic blocked value'))).toThrow();
        });
    });

    it.async('revokes on a native session lock even before shell state catches up', async () => {
        await fixture((clipboard) => {
            copySensitiveClipboard(bytes('synthetic vault value'));
            SessionLockService.get_default().locked();
            expect(clipboard.get_content()).toBeNull();
        });
    });

    it.async('teardown revokes its offer and refuses a late copy', async () => {
        await fixture((clipboard, expires) => {
            copySensitiveClipboard(bytes('synthetic vault value'));
            SensitiveClipboard.get_default().dispose();
            expect(clipboard.get_content()).toBeNull();
            expires[0]!();
            expect(() => copySensitiveClipboard(bytes('synthetic late value'))).toThrow();
        });
    });

    it.async('publication failure throws without replacing existing contents', async () => {
        await fixture((clipboard) => {
            const old = Gdk.ContentProvider.new_for_value('synthetic old value');
            clipboard.set_content(old);
            clipboard.reject = true;
            expect(() => copySensitiveClipboard(bytes('synthetic vault value'))).toThrow();
            expect(clipboard.get_content()).toBe(old);
        });
    });

    it.async('missing display throws without trying an unmarked clipboard fallback', async () => {
        await fixture((clipboard) => {
            Gdk.Display.get_default = () => null;
            expect(() => copySensitiveClipboard(bytes('synthetic vault value'))).toThrow();
            expect(clipboard.get_content()).toBeNull();
        });
    });

    it.async(
        'stops watchers before publishing and suppresses unmarked in-flight payloads',
        async () => {
            await fixture(async (clipboard) => {
                await monitoring(async (captured) => {
                    clipboard.beforePublish = () => expect(isWatching()).toBe(false);
                    copySensitiveClipboard(bytes('synthetic vault value'));
                    await settle();
                    expect(captured).toEqual([]);
                    expect(isWatching()).toBe(false);
                    clipboard.set_content(
                        Gdk.ContentProvider.new_for_value('synthetic replacement')
                    );
                    expect(isWatching()).toBe(true);
                });
            });
        }
    );

    it.async('does not resume a revoked secret watcher until the session unlocks', async () => {
        await fixture(async (clipboard) => {
            await monitoring(async (captured) => {
                copySensitiveClipboard(bytes('synthetic vault value'));
                ShellState.get_default().screenlocked = true;
                expect(clipboard.get_content()).toBeNull();
                expect(isWatching()).toBe(false);
                await settle();
                expect(captured).toEqual([]);
                ShellState.get_default().screenlocked = false;
                expect(isWatching()).toBe(true);
            });
        });
    });

    it.async('expiry cannot resurrect monitoring stopped by service shutdown', async () => {
        await fixture(async (clipboard, expires) => {
            await monitoring(async () => {
                copySensitiveClipboard(bytes('synthetic vault value'));
                stopClipboardWatcher();
                expires[0]!();
                expect(clipboard.get_content()).toBeNull();
                expect(isWatching()).toBe(false);
                await settle();
                expect(isWatching()).toBe(false);
            });
        });
    });

    it.async(
        'a failed revocation keeps history suppressed until actual ownership is lost',
        async () => {
            await fixture(async (clipboard, expires) => {
                await monitoring(async (captured) => {
                    copySensitiveClipboard(bytes('synthetic vault value'));
                    clipboard.reject = true;
                    expires[0]!();
                    expect(clipboard.get_content()).toBeTruthy();
                    expect(isWatching()).toBe(false);
                    await settle();
                    expect(captured).toEqual([]);
                    clipboard.reject = false;
                    clipboard.set_content(
                        Gdk.ContentProvider.new_for_value('synthetic replacement')
                    );
                    expect(isWatching()).toBe(true);
                });
            });
        }
    );
});

await run(import.meta.url);
