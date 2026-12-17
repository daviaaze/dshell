// Explicit native integration entry, not part of the display-free unit-test glob.
// Run through gnim only inside a disposable, input-isolated Wayland compositor.
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import {Timeout} from '@shade/core/timeout';
import ShellState from '../../state/shellState';
import {describe, expect, it, run} from '../../__tests__/test-runner';
import {isWatching, startClipboardWatcher, stopClipboardWatcher} from '../clipboardWatcher';
import SensitiveClipboard, {copySensitiveClipboard} from '../sensitive';

const runtime = GLib.getenv('XDG_RUNTIME_DIR');
const displayName = GLib.getenv('WAYLAND_DISPLAY');
if (
    GLib.getenv('SHADE_PRIVATE_CLIPBOARD_TEST') !== '1' ||
    !runtime?.startsWith('/tmp/shs-') ||
    !runtime.endsWith('/r') ||
    !displayName ||
    displayName.includes('/') ||
    GLib.getenv('XDG_DATA_HOME') !== `${GLib.path_get_dirname(runtime)}/data` ||
    GLib.getenv('GDK_BACKEND') !== 'wayland'
)
    throw new Error(
        'Sensitive clipboard integration requires its disposable private Wayland environment'
    );

const children = new Set<Gio.Subprocess>();
const expirations: Array<() => void> = [];
const originalStart = Timeout.prototype.start;
Timeout.prototype.start = function (ms, callback) {
    if (ms === 30_000) expirations.push(callback);
    else originalStart.call(this, ms, callback);
};

async function sleep(ms: number): Promise<void> {
    const {promise, resolve} = Promise.withResolvers<void>();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
    await promise;
}

async function until(predicate: () => boolean | Promise<boolean>, state: string): Promise<void> {
    const deadline = GLib.get_monotonic_time() + 2_000_000;
    while (!(await predicate())) {
        if (GLib.get_monotonic_time() >= deadline)
            throw new Error(`private clipboard timed out waiting for ${state}`);
        await sleep(10);
    }
}

async function command(argv: string[]): Promise<{ok: boolean; output: string}> {
    const child = Gio.Subprocess.new(
        argv,
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
    );
    children.add(child);
    let watchdog = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2_000, () => {
        watchdog = 0;
        child.force_exit();
        return GLib.SOURCE_REMOVE;
    });
    const {promise, resolve, reject} = Promise.withResolvers<{ok: boolean; output: string}>();
    child.communicate_utf8_async(null, null, (_, result) => {
        if (watchdog) GLib.source_remove(watchdog);
        children.delete(child);
        try {
            const [, output] = child.communicate_utf8_finish(result);
            resolve({ok: child.get_successful(), output: output ?? ''});
        } catch (error) {
            reject(error);
        }
    });
    return promise;
}

function replacement(text: string): void {
    const child = Gio.Subprocess.new(
        ['wl-copy', '--foreground', '--type', 'text/plain'],
        Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
    );
    children.add(child);
    const input = child.get_stdin_pipe();
    if (!input) throw new Error('private clipboard child has no input pipe');
    input.write_all(new TextEncoder().encode(text), null);
    input.close(null);
}

async function reapChildren(): Promise<void> {
    for (const child of children) {
        child.force_exit();
        const {promise, resolve, reject} = Promise.withResolvers<void>();
        child.wait_async(null, (_, result) => {
            try {
                child.wait_finish(result);
                resolve();
            } catch (error) {
                reject(error);
            }
        });
        await promise;
    }
    children.clear();
}

function takeExpiry(): () => void {
    const expire = expirations.pop();
    if (!expire) throw new Error('no sensitive clipboard expiry was scheduled');
    return expire;
}

Gtk.init();
const display = Gdk.Display.get_default();
if (!display) throw new Error('private Wayland display did not open');
const clipboard = display.get_clipboard();
const window = new Gtk.Window({title: 'Shade private clipboard integration'});
window.set_child(new Gtk.Entry());
let keyboardReady = false;
const keyboard = new Gtk.EventControllerKey();
keyboard.connect('key-pressed', () => {
    keyboardReady = true;
    return false;
});
window.add_controller(keyboard);
window.present();

async function fixture(body: (captured: string[]) => Promise<void>): Promise<void> {
    const captured: string[] = [];
    const service = SensitiveClipboard.get_default();
    service.init();
    startClipboardWatcher((_type, bytes) => captured.push(new TextDecoder().decode(bytes)));
    try {
        await body(captured);
    } finally {
        stopClipboardWatcher();
        service.dispose();
        clipboard.set_content(null);
        ShellState.get_default().screenlocked = false;
        expirations.length = 0;
        await reapChildren();
    }
}

describe('private Wayland sensitive clipboard', () => {
    it.async(
        'native readers receive cloned text and its marker but history receives neither',
        async () => {
            await fixture(async (captured) => {
                clipboard.set_content(Gdk.ContentProvider.new_for_value('synthetic ordinary copy'));
                await until(
                    () => captured.includes('synthetic ordinary copy'),
                    'ordinary history capture'
                );
                captured.length = 0;
                const input = new TextEncoder().encode('synthetic vault value');
                copySensitiveClipboard(input);
                input.fill(0);
                expect(isWatching()).toBe(false);
                const types = await command(['wl-paste', '--list-types']);
                expect(types.ok).toBe(true);
                expect(types.output.trim().split('\n')).toContain('x-kde-passwordManagerHint');
                expect(types.output.trim().split('\n')).toContain(
                    'application/x-kde-passwordManagerHint'
                );
                const pasted = await command([
                    'wl-paste',
                    '--no-newline',
                    '--type',
                    'text/plain;charset=utf-8',
                ]);
                expect(pasted.ok).toBe(true);
                expect(pasted.output).toBe('synthetic vault value');
                const hint = await command([
                    'wl-paste',
                    '--no-newline',
                    '--type',
                    'application/x-kde-passwordManagerHint',
                ]);
                expect(hint.ok).toBe(true);
                expect(hint.output).toBe('secret');
                await sleep(100);
                expect(captured).toEqual([]);
            });
        }
    );

    it.async(
        'ownership loss resumes capture and an old expiry cannot clear the external replacement',
        async () => {
            await fixture(async (captured) => {
                copySensitiveClipboard(new TextEncoder().encode('synthetic vault value'));
                const expire = takeExpiry();
                replacement('synthetic external replacement');
                await until(
                    () => !clipboard.is_local() && isWatching(),
                    'external ownership and resumed watchers'
                );
                expire();
                const pasted = await command(['wl-paste', '--no-newline', '--type', 'text/plain']);
                expect(pasted.ok).toBe(true);
                expect(pasted.output).toBe('synthetic external replacement');
                await until(
                    () => captured.includes('synthetic external replacement'),
                    'external history capture'
                );
                expect(captured.includes('synthetic vault value')).toBe(false);
            });
        }
    );

    it.async(
        'expiry clears only the current native offer and never restores old contents',
        async () => {
            await fixture(async (captured) => {
                clipboard.set_content(Gdk.ContentProvider.new_for_value('synthetic old value'));
                copySensitiveClipboard(new TextEncoder().encode('synthetic vault value'));
                takeExpiry()();
                expect(clipboard.get_content()).toBeNull();
                expect(isWatching()).toBe(true);
                const types = await command(['wl-paste', '--list-types']);
                // GDK clears with an empty-format offer, which need not be a nil selection.
                expect(types.output).toBe('');
                const pasted = await command(['wl-paste', '--no-newline', '--type', 'text/plain']);
                expect(pasted.ok).toBe(false);
                expect(pasted.output).toBe('');
                expect(captured.includes('synthetic vault value')).toBe(false);
            });
        }
    );

    it.async(
        'lock revokes the native offer without restarting capture before unlock or after stop',
        async () => {
            await fixture(async (captured) => {
                copySensitiveClipboard(new TextEncoder().encode('synthetic vault value'));
                ShellState.get_default().screenlocked = true;
                expect(clipboard.get_content()).toBeNull();
                expect(isWatching()).toBe(false);
                const types = await command(['wl-paste', '--list-types']);
                expect(types.output).toBe('');
                const pasted = await command(['wl-paste', '--no-newline', '--type', 'text/plain']);
                expect(pasted.ok).toBe(false);
                expect(pasted.output).toBe('');
                expect(captured).toEqual([]);
                stopClipboardWatcher();
                ShellState.get_default().screenlocked = false;
                expect(isWatching()).toBe(false);
            });
        }
    );
});

try {
    await until(() => window.get_mapped(), 'mapped GTK window');
    let lastClients = '';
    await until(async () => {
        const result = await command(['hyprctl', '-i', '0', '-j', 'clients']);
        lastClients = result.output;
        if (!result.ok) throw new Error(`private client query failed: ${result.output.trim()}`);
        const clients: unknown = JSON.parse(result.output);
        if (!Array.isArray(clients)) throw new Error('private compositor returned invalid clients');
        return clients.some(
            (client: unknown) =>
                client !== null &&
                typeof client === 'object' &&
                'title' in client &&
                client.title === 'Shade private clipboard integration' &&
                'mapped' in client &&
                client.mapped === true
        );
    }, 'compositor-mapped GTK window').catch((error: unknown) => {
        throw new Error(`${String(error)}; clients=${lastClients}`);
    });
    const focused = await command([
        'hyprctl',
        '-i',
        '0',
        'eval',
        'hl.dispatch(hl.dsp.focus({window="title:Shade private clipboard integration"}))',
    ]);
    if (!focused.ok) throw new Error(`private GTK focus failed: ${focused.output.trim()}`);
    // Raw GJS exposes this property as snake_case and it shadows is_active().
    await until(() => {
        const active: unknown = window.is_active;
        if (typeof active !== 'boolean') throw new Error('GTK active property is unavailable');
        return active;
    }, 'keyboard-focused GTK window');
    const input = await command(['wtype', '-s', '100', '-k', 'F24']);
    if (!input.ok) throw new Error('private virtual keyboard setup failed');
    await until(() => keyboardReady, 'private keyboard event');
    await run(import.meta.url);
} finally {
    stopClipboardWatcher();
    SensitiveClipboard.get_default().dispose();
    window.destroy();
    Timeout.prototype.start = originalStart;
    await reapChildren();
}
