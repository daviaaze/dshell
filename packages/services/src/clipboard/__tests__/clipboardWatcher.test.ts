import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import {describe, expect, it, run} from '../../__tests__/test-runner';
import {
    isWatching,
    startClipboardWatcher,
    stopClipboardWatcher,
    suspendClipboardWatcher,
} from '../clipboardWatcher';

const FAKE_WL_PASTE = `#!/bin/sh
if [ "$1" = --list-types ]; then printf '%s\\n' "$CLIP_TEST_TYPES"; exit 0; fi
printf 'start\\n' >> "$CLIP_TEST_COUNTER"
while [ "$#" -gt 0 ] && [ "$1" != --watch ]; do shift; done
shift
printf '%s' 'clipboard sample' | "$@"
`;

type Until = 'captured' | 'image' | 'quiet' | 'restarted';

type WatcherFixture = {
    captured: string[];
    sleep: (ms: number) => Promise<void>;
};

/** Startup of the fake wl-paste chain takes tens of ms under load, so wait on state, not a timer. */
async function capture(
    types: string,
    state: string,
    until: Until = 'captured',
    during?: (fixture: WatcherFixture) => Promise<void>
): Promise<{captured: string[]; starts: number}> {
    const directory = GLib.dir_make_tmp('shade-clipboard-watcher-test-XXXXXX');
    const executable = Gio.File.new_for_path(`${directory}/wl-paste`);
    const counter = Gio.File.new_for_path(`${directory}/starts`);
    const environment = [
        'PATH',
        'CLIP_TEST_TYPES',
        'CLIPBOARD_STATE',
        'CLIP_TEST_COUNTER',
    ] as const;
    const previous = environment.map((name) => GLib.getenv(name));
    GLib.file_set_contents(executable.get_path()!, new TextEncoder().encode(FAKE_WL_PASTE));
    executable.set_attribute_uint32(
        'unix::mode',
        0o700,
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
        null
    );
    GLib.setenv('PATH', `${directory}:${GLib.getenv('PATH') ?? ''}`, true);
    GLib.setenv('CLIP_TEST_TYPES', types, true);
    GLib.setenv('CLIPBOARD_STATE', state, true);
    GLib.setenv('CLIP_TEST_COUNTER', counter.get_path()!, true);
    const captured: string[] = [];
    try {
        startClipboardWatcher((type, bytes, mime) =>
            captured.push(`${type}:${mime}:${new TextDecoder().decode(bytes)}`)
        );
        const countStarts = () => {
            if (!counter.query_exists(null)) return 0;
            const [, text] = counter.load_contents(null);
            return new TextDecoder().decode(text).trim().split('\n').length;
        };
        const sleep = (ms: number) => {
            const {promise, resolve} = Promise.withResolvers<void>();
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            });
            return promise;
        };
        if (during) {
            await during({captured, sleep});
            return {captured, starts: countStarts()};
        }
        const deadline = GLib.get_monotonic_time() + 8_000_000;
        const done = () => {
            if (until === 'captured') return captured.length > 0;
            if (until === 'image') return captured.some((entry) => entry.startsWith('image:'));
            return countStarts() > (until === 'restarted' ? 2 : 1);
        };
        while (!done() && GLib.get_monotonic_time() < deadline) await sleep(20);
        // A negative case must also give the pipeline time to (not) deliver.
        if (until === 'quiet') await sleep(500);
        stopClipboardWatcher();
        return {captured, starts: countStarts()};
    } finally {
        stopClipboardWatcher();
        for (const [index, name] of environment.entries()) {
            const value = previous[index];
            if (value === null || value === undefined) GLib.unsetenv(name);
            else GLib.setenv(name, value, true);
        }
        executable.delete(null);
        if (counter.query_exists(null)) counter.delete(null);
        Gio.File.new_for_path(directory).delete(null);
    }
}

describe('clipboard watcher privacy', () => {
    it.async('normal text still reaches history', async () => {
        const result = await capture('text/plain', 'data');
        expect(result.captured).toContain('text:text/plain:clipboard sample');
    });
    it.async('uses the original offer MIME when wl-paste supplies CLIPBOARD_TYPE', async () => {
        const previous = GLib.getenv('CLIPBOARD_TYPE');
        GLib.setenv('CLIPBOARD_TYPE', 'image/x-custom', true);
        try {
            const result = await capture('image/x-custom\nimage/png', 'data', 'image');
            expect(result.captured).toContain('image:image/x-custom:clipboard sample');
        } finally {
            if (previous === null) GLib.unsetenv('CLIPBOARD_TYPE');
            else GLib.setenv('CLIPBOARD_TYPE', previous, true);
        }
    });

    it.async('password-manager MIME hints never reach history', async () => {
        for (const hint of [
            'x-kde-passwordManagerHint',
            'application/x-kde-passwordManagerHint',
            'application/x-kde-passwordmanagerhint',
            'application/x-keepassxc-clipboard-secret',
        ]) {
            const result = await capture(`text/plain\n${hint}`, 'data', 'quiet');
            expect(result.captured.length).toBe(0);
        }
    });

    it.async('sensitive, nil and clear clipboard states never reach history', async () => {
        for (const state of ['sensitive', 'nil', 'clear']) {
            const result = await capture('text/plain', state, 'quiet');
            expect(result.captured.length).toBe(0);
        }
    });

    it.async('an exited watcher is restarted instead of silently stopping', async () => {
        const result = await capture('text/plain', 'data', 'restarted');
        expect(result.starts).toBeGreaterThan(2);
    });

    it.async(
        'suspension drops in-flight unmarked payloads until every lease is released',
        async () => {
            await capture('text/plain', 'data', 'captured', async ({captured, sleep}) => {
                const releaseFirst = suspendClipboardWatcher();
                const releaseSecond = suspendClipboardWatcher();
                try {
                    expect(isWatching()).toBe(false);
                    await sleep(100);
                    expect(captured).toEqual([]);
                    releaseFirst();
                    expect(isWatching()).toBe(false);
                    releaseSecond();
                    expect(isWatching()).toBe(true);
                    const deadline = GLib.get_monotonic_time() + 2_000_000;
                    while (captured.length === 0 && GLib.get_monotonic_time() < deadline)
                        await sleep(10);
                    expect(captured).toContain('text:text/plain:clipboard sample');
                } finally {
                    releaseFirst();
                    releaseSecond();
                }
            });
        }
    );

    it.async(
        'stopping or restarting monitoring cannot bypass an outstanding suppression',
        async () => {
            await capture('text/plain', 'data', 'captured', async ({captured, sleep}) => {
                const release = suspendClipboardWatcher();
                try {
                    stopClipboardWatcher();
                    startClipboardWatcher((_type, data) =>
                        captured.push(new TextDecoder().decode(data))
                    );
                    expect(isWatching()).toBe(false);
                    await sleep(100);
                    expect(captured).toEqual([]);
                    stopClipboardWatcher();
                    release();
                    await sleep(100);
                    expect(isWatching()).toBe(false);
                    expect(captured).toEqual([]);
                } finally {
                    release();
                }
            });
        }
    );
});

await run(import.meta.url);
