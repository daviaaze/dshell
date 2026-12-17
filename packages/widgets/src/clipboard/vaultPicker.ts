import type {BitwardenVault, VaultItem, VaultStatus} from '@shade/services/bitwarden/vault';
import {moveSelection} from './model';

type VaultPort = Pick<BitwardenVault, 'status' | 'unlock' | 'search' | 'password' | 'lock'>;

export interface VaultPickerState {
    active: boolean;
    status: VaultStatus | null;
    busy: 'status' | 'unlock' | 'search' | 'copy' | null;
    items: readonly VaultItem[];
    selected: number;
    query: string;
    error: string;
}

interface VaultPickerEffects {
    now(): number;
    blocked(): boolean;
    copy(bytes: Uint8Array): void;
    changed(state: VaultPickerState): void;
}

export const VAULT_INACTIVITY_MS = 60_000;

/** Owns only metadata; a password exists here solely across its explicit, synchronous copy. */
export class VaultPicker {
    #vault: VaultPort;
    #effects: VaultPickerEffects;
    #request = 0;
    #deadline = 0;
    #state: VaultPickerState = {
        active: false,
        status: null,
        busy: null,
        items: [],
        selected: -1,
        query: '',
        error: '',
    };

    constructor(vault: VaultPort, effects: VaultPickerEffects) {
        this.#vault = vault;
        this.#effects = effects;
    }

    get state(): VaultPickerState {
        return this.#state;
    }

    async open(): Promise<void> {
        if (this.#effects.blocked()) return;
        this.#request++;
        this.#vault.lock();
        this.#deadline = this.#effects.now() + VAULT_INACTIVITY_MS;
        this.#update({
            active: true,
            status: null,
            busy: null,
            items: [],
            selected: -1,
            query: '',
            error: '',
        });
        await this.refresh();
    }

    close(): void {
        this.#request++;
        this.#vault.lock();
        this.#deadline = 0;
        this.#update({
            active: false,
            status: null,
            busy: null,
            items: [],
            selected: -1,
            query: '',
            error: '',
        });
    }

    lock(message = ''): void {
        this.#request++;
        this.#vault.lock();
        this.#deadline = this.#effects.now() + VAULT_INACTIVITY_MS;
        this.#update({
            status: 'locked',
            busy: null,
            items: [],
            selected: -1,
            query: '',
            error: message,
        });
    }

    touch(): boolean {
        if (!this.#state.active) return false;
        if (this.#effects.blocked()) {
            this.close();
            return false;
        }
        if (this.expire()) return false;
        this.#deadline = this.#effects.now() + VAULT_INACTIVITY_MS;
        return true;
    }

    expire(): boolean {
        if (!this.#state.active || this.#effects.now() < this.#deadline) return false;
        this.lock('Cofre bloqueado por inatividade.');
        return true;
    }

    async refresh(): Promise<void> {
        if (!this.touch()) return;
        const request = ++this.#request;
        this.#update({status: null, busy: 'status', items: [], selected: -1, query: '', error: ''});
        try {
            const status = await this.#vault.status();
            if (this.#current(request)) this.#update({status, busy: null});
        } catch (error) {
            if (this.#current(request))
                this.#failure(
                    error,
                    'Não foi possível acessar o cofre. Atualize para tentar novamente.',
                    'unavailable'
                );
        }
    }

    async unlock(password: string): Promise<void> {
        if (!password || this.#state.status !== 'locked' || this.#state.busy || !this.touch())
            return;
        const request = ++this.#request;
        this.#update({busy: 'unlock', error: ''});
        try {
            await this.#vault.unlock(password);
            if (this.#current(request)) this.#update({status: 'unlocked', busy: null});
        } catch (error) {
            if (this.#current(request))
                this.#failure(
                    error,
                    'Não foi possível desbloquear. Verifique sua senha e tente novamente.',
                    'locked'
                );
        }
    }

    setQuery(query: string): boolean {
        if (this.#state.status !== 'unlocked' || !this.touch()) return false;
        this.#request++;
        this.#update({
            query,
            items: [],
            selected: -1,
            busy: query.trim() ? 'search' : null,
            error: '',
        });
        return true;
    }

    async search(query: string): Promise<void> {
        if (!this.setQuery(query)) return;
        const request = this.#request;
        if (!query.trim()) return;
        try {
            const items = await this.#vault.search(query);
            if (this.#current(request)) this.#update({items, busy: null});
        } catch (error) {
            if (this.#current(request))
                this.#failure(error, 'Não foi possível pesquisar. Tente novamente.', 'unlocked');
        }
    }

    select(index: number): void {
        if (this.#state.busy || !this.touch()) return;
        this.#update({selected: index >= 0 && index < this.#state.items.length ? index : -1});
    }

    move(delta: number): void {
        this.select(moveSelection(this.#state.selected, delta, this.#state.items.length));
    }

    async copySelected(): Promise<boolean> {
        const item = this.#state.items[this.#state.selected];
        if (!item || this.#state.status !== 'unlocked' || this.#state.busy || !this.touch())
            return false;
        const request = ++this.#request;
        this.#update({busy: 'copy', error: ''});
        let bytes: Uint8Array | null = null;
        try {
            bytes = await this.#vault.password(item.id);
            if (!this.#current(request) || this.#state.items[this.#state.selected]?.id !== item.id)
                return false;
            // No await may separate this final lock/expiry guard from the clipboard write.
            this.#effects.copy(bytes);
            this.close();
            return true;
        } catch (error) {
            if (this.#current(request))
                this.#failure(
                    error,
                    'Não foi possível copiar a senha. Tente novamente.',
                    'unlocked'
                );
            return false;
        } finally {
            bytes?.fill(0);
        }
    }

    #current(request: number): boolean {
        if (request !== this.#request || !this.#state.active) return false;
        if (this.#effects.blocked()) {
            this.close();
            return false;
        }
        return !this.expire();
    }

    #failure(error: unknown, message: string, fallback: VaultStatus): void {
        const code = error instanceof Error ? error.message : '';
        const status =
            code === 'unavailable' || code === 'unauthenticated' || code === 'locked'
                ? code
                : fallback;
        if (status !== 'unlocked') {
            this.#request++;
            this.#vault.lock();
            this.#update({status, busy: null, items: [], selected: -1, query: '', error: message});
        } else this.#update({status, busy: null, error: message});
    }

    #update(update: Partial<VaultPickerState>): void {
        this.#state = {...this.#state, ...update};
        this.#effects.changed(this.#state);
    }
}
