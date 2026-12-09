import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

declare global {
    interface ImportMeta {
        readonly bitwardenWorkerPath?: string;
    }
}

export type VaultStatus = 'unavailable' | 'unauthenticated' | 'locked' | 'unlocked';
export type VaultItem = {id: string; name: string; username: string};

type PendingRequest = {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: number;
};

type Transport = {
    process: Gio.Subprocess;
    input: Gio.OutputStream;
    output: Gio.InputStream;
    cancellable: Gio.Cancellable;
    pending: Map<number, PendingRequest>;
    writes: Uint8Array[];
    writing: boolean;
    buffer: string;
    stopped: boolean;
    killTimer: number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const MAX_RESPONSE_BYTES = 128 * 1024;
const MAX_PASSWORD_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 35000;
const ERROR_CODES: Record<string, true> = {
    unavailable: true,
    unauthenticated: true,
    locked: true,
    'unlock-failed': true,
    'not-found': true,
    timeout: true,
    'invalid-request': true,
    failed: true,
};

function workerPath(): string {
    return import.meta.bitwardenWorkerPath ?? `${import.meta.bindir}/shade-bitwarden-worker`;
}

/** Run manually in a terminal; the panel never starts login or handles login credentials. */
export function bitwardenLoginCommand(): string {
    return `${GLib.shell_quote(workerPath())} login`;
}

/** Private-pipe client. No account/session/password is ever logged or put in argv. */
export class BitwardenVault {
    #transport?: Transport;
    #nextId = 0;
    #generation = 0;

    async status(): Promise<VaultStatus> {
        const generation = this.#generation;
        let value: unknown;
        try {
            value = await this.#request('status');
        } catch (error) {
            this.#assertGeneration(generation);
            if (error instanceof Error && error.message === 'unavailable') return 'unavailable';
            throw error;
        }
        this.#assertGeneration(generation);
        if (
            value === 'unavailable' ||
            value === 'unauthenticated' ||
            value === 'locked' ||
            value === 'unlocked'
        ) {
            return value;
        }
        throw this.#invalidResponse();
    }

    unlock(password: string): Promise<void> {
        // The official CLI reads its passwordfile's first line, never multiline input.
        if (!password || /[\r\n\0]/.test(password))
            return Promise.reject(new Error('invalid-request'));
        const encoded = ENCODER.encode(password);
        const tooLong = encoded.length > 4096;
        encoded.fill(0);
        if (tooLong) return Promise.reject(new Error('invalid-request'));
        const generation = this.#generation;
        // JS/GTK strings cannot be erased; the caller must immediately clear its entry.
        return this.#request('unlock', {password}).then((value) => {
            this.#assertGeneration(generation);
            if (value !== null) throw this.#invalidResponse();
        });
    }

    search(query: string): Promise<VaultItem[]> {
        if (query.length > 256 || /[\r\n\0]/.test(query)) {
            return Promise.reject(new Error('invalid-request'));
        }
        query = query.trim();
        if (!query) return Promise.resolve([]);
        const generation = this.#generation;
        return this.#request('search', {query}).then((value) => {
            this.#assertGeneration(generation);
            if (!Array.isArray(value) || value.length > 20) throw this.#invalidResponse();
            for (const item of value) {
                if (
                    !item ||
                    typeof item !== 'object' ||
                    Object.keys(item).length !== 3 ||
                    typeof item.id !== 'string' ||
                    !UUID.test(item.id) ||
                    typeof item.name !== 'string' ||
                    typeof item.username !== 'string'
                ) {
                    throw this.#invalidResponse();
                }
            }
            return value as VaultItem[];
        });
    }

    /** The returned bytes belong to the caller and must be zeroed immediately after use. */
    password(id: string): Promise<Uint8Array> {
        if (!UUID.test(id)) return Promise.reject(new Error('invalid-request'));
        const generation = this.#generation;
        return this.#request('password', {itemId: id.toLowerCase()}).then((value) => {
            this.#assertGeneration(generation);
            if (
                typeof value !== 'string' ||
                value.length > Math.ceil(MAX_PASSWORD_BYTES / 3) * 4 ||
                !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
            ) {
                throw this.#invalidResponse();
            }
            const bytes = GLib.base64_decode(value);
            if (bytes.length > MAX_PASSWORD_BYTES) {
                bytes.fill(0);
                throw this.#invalidResponse();
            }
            return bytes;
        });
    }

    /** Synchronous revocation: every pending request rejects and no old reply can be used. */
    lock(): void {
        this.#generation++;
        if (this.#transport) this.#stop(this.#transport, 'cancelled');
    }

    #assertGeneration(generation: number): void {
        if (generation !== this.#generation) throw new Error('cancelled');
    }

    #invalidResponse(): Error {
        if (this.#transport) this.#stop(this.#transport, 'failed');
        return new Error('failed');
    }

    #start(): Transport {
        if (this.#transport) return this.#transport;
        let process: Gio.Subprocess;
        try {
            process = Gio.Subprocess.new(
                [workerPath()],
                Gio.SubprocessFlags.STDIN_PIPE |
                    Gio.SubprocessFlags.STDOUT_PIPE |
                    Gio.SubprocessFlags.STDERR_SILENCE
            );
        } catch {
            throw new Error('unavailable');
        }
        const transport: Transport = {
            process,
            input: process.get_stdin_pipe() as Gio.OutputStream,
            output: process.get_stdout_pipe() as Gio.InputStream,
            cancellable: new Gio.Cancellable(),
            pending: new Map(),
            writes: [],
            writing: false,
            buffer: '',
            stopped: false,
            killTimer: 0,
        };
        this.#transport = transport;
        process.wait_async(null, (_, result) => {
            try {
                process.wait_finish(result);
            } catch {
                // Never propagate raw spawn/CLI diagnostics to the panel or logger.
            }
            if (transport.killTimer) {
                GLib.source_remove(transport.killTimer);
                transport.killTimer = 0;
            }
            if (!transport.stopped) this.#stop(transport, 'failed', false);
        });
        this.#read(transport);
        return transport;
    }

    #request(operation: string, fields: Record<string, string> = {}): Promise<unknown> {
        let transport: Transport;
        try {
            transport = this.#start();
        } catch {
            return Promise.reject(new Error('unavailable'));
        }
        if (transport.pending.size >= 8) return Promise.reject(new Error('failed'));
        const id = ++this.#nextId;
        const {promise, resolve, reject} = Promise.withResolvers<unknown>();
        const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REQUEST_TIMEOUT_MS, () => {
            const pending = transport.pending.get(id);
            if (pending) pending.timer = 0;
            this.#stop(transport, 'timeout');
            return GLib.SOURCE_REMOVE;
        });
        transport.pending.set(id, {resolve, reject, timer});
        const bytes = ENCODER.encode(`${JSON.stringify({id, operation, ...fields})}\n`);
        transport.writes.push(bytes);
        this.#write(transport);
        return promise;
    }

    #write(transport: Transport): void {
        if (transport.stopped || transport.writing || transport.writes.length === 0) return;
        transport.writing = true;
        const bytes = transport.writes[0];
        transport.input.write_all_async(
            bytes,
            GLib.PRIORITY_DEFAULT,
            transport.cancellable,
            (_, result) => {
                try {
                    const [success, written] = transport.input.write_all_finish(result);
                    if (!transport.stopped && (!success || written !== bytes.length)) {
                        this.#stop(transport, 'failed');
                    }
                } catch {
                    if (!transport.stopped) this.#stop(transport, 'failed');
                } finally {
                    bytes.fill(0);
                    transport.writing = false;
                }
                if (!transport.stopped) {
                    transport.writes.shift();
                    this.#write(transport);
                }
            }
        );
    }

    #read(transport: Transport): void {
        transport.output.read_bytes_async(
            4096,
            GLib.PRIORITY_DEFAULT,
            transport.cancellable,
            (_, result) => {
                let bytes: Uint8Array | undefined;
                try {
                    bytes = transport.output.read_bytes_finish(result).toArray();
                    if (!transport.stopped) this.#consume(transport, bytes);
                } catch {
                    if (!transport.stopped) this.#stop(transport, 'failed');
                } finally {
                    bytes?.fill(0);
                }
                if (!transport.stopped) this.#read(transport);
            }
        );
    }

    #consume(transport: Transport, bytes: Uint8Array): void {
        if (bytes.length === 0) throw new Error('failed');
        transport.buffer += DECODER.decode(bytes);
        let boundary = transport.buffer.indexOf('\n');
        while (boundary >= 0) {
            if (boundary > MAX_RESPONSE_BYTES) throw new Error('failed');
            const line = transport.buffer.slice(0, boundary);
            transport.buffer = transport.buffer.slice(boundary + 1);
            this.#receive(transport, line);
            if (transport.stopped) return;
            boundary = transport.buffer.indexOf('\n');
        }
        if (transport.buffer.length > MAX_RESPONSE_BYTES) throw new Error('failed');
    }

    #receive(transport: Transport, line: string): void {
        const reply = JSON.parse(line);
        if (!reply || typeof reply !== 'object') throw new Error('failed');
        const pending = transport.pending.get(reply.id);
        if (!pending) throw new Error('failed');
        if (typeof reply.error !== 'string' && !Object.hasOwn(reply, 'result')) {
            throw new Error('failed');
        }
        transport.pending.delete(reply.id);
        if (pending.timer) GLib.source_remove(pending.timer);
        if (typeof reply.error === 'string') {
            pending.reject(
                new Error(Object.hasOwn(ERROR_CODES, reply.error) ? reply.error : 'failed')
            );
        } else {
            pending.resolve(reply.result);
        }
    }

    #stop(transport: Transport, code: string, terminate = true): void {
        if (transport.stopped) return;
        transport.stopped = true;
        if (this.#transport === transport) this.#transport = undefined;
        transport.cancellable.cancel();
        for (const pending of transport.pending.values()) {
            if (pending.timer) GLib.source_remove(pending.timer);
            pending.reject(new Error(code));
        }
        transport.pending.clear();
        for (const bytes of transport.writes) bytes.fill(0);
        transport.writes.length = 0;
        transport.buffer = '';
        if (terminate) {
            // SIGTERM lets Python kill/reap the scoped CLI group; SIGKILL is bounded fallback.
            transport.process.send_signal(15);
            transport.killTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                transport.killTimer = 0;
                transport.process.force_exit();
                return GLib.SOURCE_REMOVE;
            });
        }
    }
}
