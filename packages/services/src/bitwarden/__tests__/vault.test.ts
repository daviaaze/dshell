import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import {describe, expect, it, run} from '@shade/core/__tests__/test-runner';
import {BitwardenVault, bitwardenLoginCommand} from '../vault';

const MASTER_PASSWORD = 'synthetic master ç password';
const ITEM_ID = '11111111-2222-4333-8444-555555555555';
const ITEM_PASSWORD = new TextEncoder().encode(' synthetic item ç\npassword\n ');

function removeTree(file: Gio.File): void {
    if (
        file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) ===
        Gio.FileType.DIRECTORY
    ) {
        const children = file.enumerate_children(
            'standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            null
        );
        try {
            for (let child = children.next_file(null); child; child = children.next_file(null)) {
                removeTree(file.get_child(child.get_name()));
            }
        } finally {
            children.close(null);
        }
    }
    file.delete(null);
}

async function withVault(mode: string, check: (vault: BitwardenVault) => Promise<void>) {
    const directory = GLib.dir_make_tmp('shade-bitwarden-client-test-XXXXXX');
    const variables = ['PATH', 'XDG_DATA_HOME', 'FAKE_BW_MODE', 'BW_SESSION'];
    const previous = variables.map((name) => [name, GLib.getenv(name)] as const);
    const vault = new BitwardenVault();
    let watchdog = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 4500, () => {
        watchdog = 0;
        vault.lock();
        return GLib.SOURCE_REMOVE;
    });
    try {
        const fixture = `${GLib.get_current_dir()}/packages/services/src/bitwarden/__tests__/fake_bw.py`;
        Gio.File.new_for_path(`${directory}/bw`).make_symbolic_link(fixture, null);
        GLib.setenv('PATH', `${directory}:${GLib.getenv('PATH')}`, true);
        GLib.setenv('XDG_DATA_HOME', `${directory}/data`, true);
        GLib.setenv('FAKE_BW_MODE', mode, true);
        GLib.setenv('BW_SESSION', 'inherited-session-is-not-used', true);
        await check(vault);
    } finally {
        vault.lock();
        if (watchdog) GLib.source_remove(watchdog);
        for (const [name, value] of previous) {
            if (value === null) GLib.unsetenv(name);
            else GLib.setenv(name, value, true);
        }
        removeTree(Gio.File.new_for_path(directory));
    }
}

async function errorCode(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
        return 'did-not-reject';
    } catch (error) {
        return error instanceof Error ? error.message : 'unexpected-error';
    }
}

describe('BitwardenVault private transport', () => {
    it.async('unlocks and returns only projected metadata', async () => {
        await withVault('locked', async (vault) => {
            await vault.unlock(MASTER_PASSWORD);
            const items = await vault.search('Example');
            expect(items[0]).toEqual({id: ITEM_ID, name: 'Example', username: 'alice'});
        });
    });

    it.async('reports the explicitly unlocked helper session', async () => {
        await withVault('locked', async (vault) => {
            await vault.unlock(MASTER_PASSWORD);
            expect(await vault.status()).toBe('unlocked');
        });
    });

    it.async('returns exact owned password bytes', async () => {
        await withVault('locked', async (vault) => {
            await vault.unlock(MASTER_PASSWORD);
            const password = await vault.password(ITEM_ID);
            expect(Array.from(password)).toEqual(Array.from(ITEM_PASSWORD));
            password.fill(0);
        });
    });

    it.async('starts locked after revoking a successful unlock', async () => {
        await withVault('locked', async (vault) => {
            await vault.unlock(MASTER_PASSWORD);
            vault.lock();
            expect(await vault.status()).toBe('locked');
        });
    });

    it.async(
        'cancels queued work and never accepts stale unlock/search results after lock',
        async () => {
            await withVault('locked', async (vault) => {
                const unlock = errorCode(vault.unlock(MASTER_PASSWORD));
                const search = errorCode(vault.search('Example'));
                vault.lock();
                expect(await unlock).toBe('cancelled');
                expect(await search).toBe('cancelled');
                expect(await vault.status()).toBe('locked');
            });
        }
    );

    it.async('reports a rejected master password without exposing CLI diagnostics', async () => {
        await withVault('wrong-password', async (vault) => {
            expect(await errorCode(vault.unlock(MASTER_PASSWORD))).toBe('unlock-failed');
            expect(await vault.status()).toBe('locked');
        });
    });

    it.async('reports a corrupt CLI response without exposing its output', async () => {
        await withVault('error', async (vault) => {
            expect(await errorCode(vault.status())).toBe('failed');
        });
    });

    it.async('does not launch broad empty searches or accept option-like item IDs', async () => {
        await withVault('error', async (vault) => {
            expect(await vault.search(' \t ')).toEqual([]);
            expect(await errorCode(vault.password('--session=bad'))).toBe('invalid-request');
            expect(await errorCode(vault.unlock('before\nafter'))).toBe('invalid-request');
        });
    });

    it('renders only a shell-quoted manual setup command', () => {
        const worker =
            import.meta.bitwardenWorkerPath ?? `${import.meta.bindir}/shade-bitwarden-worker`;
        expect(bitwardenLoginCommand()).toBe(`${GLib.shell_quote(worker)} login`);
    });
});

await run(import.meta.url);
