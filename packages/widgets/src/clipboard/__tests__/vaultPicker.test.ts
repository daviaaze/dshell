import type {VaultItem} from '@shade/services/bitwarden/vault';
import {describe, expect, it, run} from '../../__tests__/test-runner';
import {VaultPicker} from '../vaultPicker';

const item: VaultItem = {
    id: 'synthetic-login',
    name: 'Example account',
    username: 'test@example.invalid',
};

function deferred<T>() {
    return Promise.withResolvers<T>();
}

function fixture() {
    let now = 0;
    let blocked = false;
    let locks = 0;
    const writes: number[][] = [];
    const searches: string[] = [];
    const requestedPasswords: string[] = [];
    const vault = {
        status: async () => 'unlocked' as 'unavailable' | 'unauthenticated' | 'locked' | 'unlocked',
        unlock: async (_password: string) => {},
        search: async (query: string) => {
            searches.push(query);
            return [item];
        },
        password: async (id: string) => {
            requestedPasswords.push(id);
            return new Uint8Array([83, 121, 110]);
        },
        lock: () => locks++,
    };
    const picker = new VaultPicker(vault, {
        now: () => now,
        blocked: () => blocked,
        copy: (bytes) => writes.push(Array.from(bytes)),
        changed: () => {},
    });
    return {
        picker,
        vault,
        writes,
        searches,
        requestedPasswords,
        get locks() {
            return locks;
        },
        setTime: (value: number) => {
            now = value;
        },
        block: () => {
            blocked = true;
        },
    };
}

async function selectResult(picker: VaultPicker) {
    await picker.open();
    await picker.search('example');
    picker.select(0);
}

describe('isolated vault picker', () => {
    it.async(
        'requires a query and an explicit result selection before retrieving a password',
        async () => {
            const f = fixture();
            await f.picker.open();
            await f.picker.search('  ');
            expect(f.searches).toEqual([]);
            await f.picker.search('example');
            expect(f.picker.state.items).toEqual([item]);
            expect(f.picker.state.selected).toBe(-1);
            expect(await f.picker.copySelected()).toBe(false);
            expect(f.requestedPasswords).toEqual([]);
            f.picker.move(1);
            expect(f.picker.state.selected).toBe(0);
            f.picker.close();
        }
    );

    it.async('does not replace newer search results with a late response', async () => {
        const f = fixture();
        const old = deferred<VaultItem[]>();
        f.vault.search = (query) => (query === 'old' ? old.promise : Promise.resolve([item]));
        await f.picker.open();
        const pending = f.picker.search('old');
        await f.picker.search('new');
        f.picker.select(0);
        old.resolve([{id: 'old', name: 'Old account', username: 'old@example.invalid'}]);
        await pending;
        expect(f.picker.state.items).toEqual([item]);
        expect(f.picker.state.selected).toBe(0);
        expect(f.picker.state.query).toBe('new');
        f.picker.close();
    });

    it.async('ignores status and unlock replies received after leaving the vault', async () => {
        const f = fixture();
        const status = deferred<'locked'>();
        f.vault.status = () => status.promise;
        const opening = f.picker.open();
        f.picker.close();
        status.resolve('locked');
        await opening;
        expect(f.picker.state.active).toBe(false);
        expect(f.picker.state.status).toBeNull();
        f.vault.status = async () => 'locked';
        const unlock = deferred<void>();
        f.vault.unlock = () => unlock.promise;
        await f.picker.open();
        const unlocking = f.picker.unlock('synthetic master password');
        f.picker.close();
        unlock.resolve();
        await unlocking;
        expect(f.picker.state.active).toBe(false);
        expect(f.picker.state.items).toEqual([]);
        expect(f.writes).toEqual([]);
    });

    it.async(
        'copies only the selected password, wipes owned bytes, and retires the vault session',
        async () => {
            const f = fixture();
            const bytes = new Uint8Array([83, 121, 110]);
            f.vault.password = async (id) => {
                f.requestedPasswords.push(id);
                return bytes;
            };
            await selectResult(f.picker);
            const locks = f.locks;
            expect(await f.picker.copySelected()).toBe(true);
            expect(f.requestedPasswords).toEqual([item.id]);
            expect(f.writes).toEqual([[83, 121, 110]]);
            expect(Array.from(bytes)).toEqual([0, 0, 0]);
            expect(f.picker.state.active).toBe(false);
            expect(f.picker.state.items).toEqual([]);
            expect(f.locks).toBeGreaterThan(locks);
        }
    );

    it.async(
        'never writes a late password after close, even after reopening on the same account',
        async () => {
            const f = fixture();
            const password = deferred<Uint8Array<ArrayBuffer>>();
            f.vault.password = () => password.promise;
            await selectResult(f.picker);
            const copying = f.picker.copySelected();
            f.picker.close();
            await selectResult(f.picker);
            const bytes = new Uint8Array([12, 34]);
            password.resolve(bytes);
            expect(await copying).toBe(false);
            expect(f.writes).toEqual([]);
            expect(Array.from(bytes)).toEqual([0, 0]);
            expect(f.picker.state.active).toBe(true);
            expect(f.picker.state.selected).toBe(0);
            f.picker.close();
        }
    );

    it.async('cancels and wipes a pending password on explicit lock', async () => {
        const f = fixture();
        const password = deferred<Uint8Array<ArrayBuffer>>();
        f.vault.password = () => password.promise;
        await selectResult(f.picker);
        const copying = f.picker.copySelected();
        f.picker.lock();
        const bytes = new Uint8Array([12, 34]);
        password.resolve(bytes);
        expect(await copying).toBe(false);
        expect(f.writes).toEqual([]);
        expect(Array.from(bytes)).toEqual([0, 0]);
        expect(f.picker.state.status).toBe('locked');
        expect(f.picker.state.items).toEqual([]);
        f.picker.close();
    });

    it.async('checks the screen lock again at the clipboard write boundary', async () => {
        const f = fixture();
        const password = deferred<Uint8Array<ArrayBuffer>>();
        f.vault.password = () => password.promise;
        await selectResult(f.picker);
        const copying = f.picker.copySelected();
        f.block();
        const bytes = new Uint8Array([12, 34]);
        password.resolve(bytes);
        expect(await copying).toBe(false);
        expect(f.writes).toEqual([]);
        expect(Array.from(bytes)).toEqual([0, 0]);
        expect(f.picker.state.active).toBe(false);
    });

    it.async(
        'expires before writing even if the GTK inactivity timer has not fired yet',
        async () => {
            const f = fixture();
            const password = deferred<Uint8Array<ArrayBuffer>>();
            f.vault.password = () => password.promise;
            await selectResult(f.picker);
            const copying = f.picker.copySelected();
            f.setTime(60_001);
            const bytes = new Uint8Array([12, 34]);
            password.resolve(bytes);
            expect(await copying).toBe(false);
            expect(f.writes).toEqual([]);
            expect(Array.from(bytes)).toEqual([0, 0]);
            expect(f.picker.state.status).toBe('locked');
            expect(f.picker.state.error).toBe('Cofre bloqueado por inatividade.');
            f.picker.close();
        }
    );

    it.async(
        'extends inactivity only for current user activity and clears metadata on expiry',
        async () => {
            const f = fixture();
            await selectResult(f.picker);
            f.setTime(59_000);
            f.picker.touch();
            f.setTime(60_001);
            f.picker.expire();
            expect(f.picker.state.status).toBe('unlocked');
            f.setTime(119_001);
            f.picker.expire();
            expect(f.picker.state.status).toBe('locked');
            expect(f.picker.state.items).toEqual([]);
            expect(f.picker.state.selected).toBe(-1);
            f.picker.close();
        }
    );

    it.async(
        'wipes bytes when the sensitive clipboard writer fails and never exposes raw errors',
        async () => {
            const bytes = new Uint8Array([12, 34]);
            const f = fixture();
            f.vault.password = async () => bytes;
            const picker = new VaultPicker(f.vault, {
                now: () => 0,
                blocked: () => false,
                copy: () => {
                    throw new Error('synthetic private backend detail');
                },
                changed: () => {},
            });
            await selectResult(picker);
            expect(await picker.copySelected()).toBe(false);
            expect(Array.from(bytes)).toEqual([0, 0]);
            expect(picker.state.error).toBe('Não foi possível copiar a senha. Tente novamente.');
            expect(picker.state.status).toBe('unlocked');
            picker.close();
        }
    );

    it.async(
        'invalidates a pending password as soon as the query changes, before debounce',
        async () => {
            const f = fixture();
            const password = deferred<Uint8Array<ArrayBuffer>>();
            f.vault.password = () => password.promise;
            await selectResult(f.picker);
            const copying = f.picker.copySelected();
            f.picker.setQuery('another account');
            const bytes = new Uint8Array([12, 34]);
            password.resolve(bytes);
            expect(await copying).toBe(false);
            expect(f.writes).toEqual([]);
            expect(Array.from(bytes)).toEqual([0, 0]);
            expect(f.picker.state.items).toEqual([]);
            expect(f.picker.state.query).toBe('another account');
            f.picker.close();
        }
    );

    it.async(
        'keeps setup and unlock failures semantic and does not retain the master password',
        async () => {
            const f = fixture();
            f.vault.status = async () => 'unauthenticated';
            await f.picker.open();
            expect(f.picker.state.status).toBe('unauthenticated');
            f.vault.status = async () => 'locked';
            await f.picker.refresh();
            f.vault.unlock = async () => {
                throw new Error('synthetic private backend detail');
            };
            await f.picker.unlock('synthetic master password');
            expect(f.picker.state.status).toBe('locked');
            expect(f.picker.state.error).toBe(
                'Não foi possível desbloquear. Verifique sua senha e tente novamente.'
            );
            expect(JSON.stringify(f.picker.state).includes('synthetic')).toBe(false);
            f.picker.close();
        }
    );
});

run(import.meta.url);
