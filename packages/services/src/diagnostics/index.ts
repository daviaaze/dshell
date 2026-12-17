import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import {perf} from '@shade/core/logger';
import {
    buildRecord,
    cpuPercent,
    LineQueue,
    parseMemInfo,
    parseProcStatCpuTicks,
    parseProcStatus,
    planWrite,
    runRotation,
    StallDetector,
} from './logic';

const MAX_BYTES = 1024 * 1024;
const RETAIN = 3;
const QUEUE_CAPACITY = 256;
const SAMPLE_MS = 15_000;
const HEARTBEAT_MS = 1_000;
const STALL_THRESHOLD_MS = 500;

function procText(path: string): string | null {
    try {
        const [ok, bytes] = Gio.File.new_for_path(path).load_contents(null);
        return ok ? new TextDecoder().decode(bytes) : null;
    } catch {
        return null;
    }
}
const PROCESS_ID = Number(procText('/proc/self/stat')?.split(' ', 1)[0]) || 0;

function fileSize(path: string): number {
    try {
        return Number(
            Gio.File.new_for_path(path)
                .query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null)
                .get_size()
        );
    } catch {
        return 0;
    }
}

/** Private, bounded local JSONL diagnostics. No upload or UI/session content is recorded. */
export class Diagnostics {
    private static instance: Diagnostics | null = null;
    static get_default(): Diagnostics {
        if (!Diagnostics.instance) Diagnostics.instance = new Diagnostics();
        return Diagnostics.instance;
    }

    readonly #queue = new LineQueue(QUEUE_CAPACITY);
    readonly #stall = new StallDetector({
        intervalMs: HEARTBEAT_MS,
        thresholdMs: STALL_THRESHOLD_MS,
        minReportGapMs: 10_000,
    });
    #path = '';
    #bytes = 0;
    #running = false;
    #writing = false;
    #disabled = false;
    #heartbeat = 0;
    #sampler = 0;
    #startedAt = 0;
    #lastHeartbeat = 0;
    #lastTicks: number | null = null;
    #lastSampleAt = 0;

    private constructor() {}

    start(): void {
        if (this.#running || GLib.getenv('SHADE_DIAGNOSTICS') === '0') return;
        this.#running = true;
        this.#startedAt = GLib.get_monotonic_time() / 1000;
        this.#lastHeartbeat = this.#startedAt;
        const stateDir = GLib.getenv('XDG_STATE_HOME') || GLib.get_user_state_dir();
        const dir = GLib.build_filenamev([stateDir, 'shade-shell', 'diagnostics']);
        try {
            GLib.mkdir_with_parents(dir, 0o700);
            Gio.File.new_for_path(dir).set_attribute_uint32(
                'unix::mode',
                0o700,
                Gio.FileQueryInfoFlags.NONE,
                null
            );
            this.#path = GLib.build_filenamev([dir, 'events.jsonl']);
            const file = Gio.File.new_for_path(this.#path);
            if (file.query_exists(null)) {
                file.set_attribute_uint32('unix::mode', 0o600, Gio.FileQueryInfoFlags.NONE, null);
            }
            this.#bytes = fileSize(this.#path);
        } catch {
            this.#disable();
            return;
        }
        this.#emit('startup', {version: import.meta.version});
        this.#heartbeat = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HEARTBEAT_MS, () => {
            this.#onHeartbeat();
            return GLib.SOURCE_CONTINUE;
        });
        this.#sampler = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SAMPLE_MS, () => {
            this.#sample();
            return GLib.SOURCE_CONTINUE;
        });
        this.#sample();
    }

    /** Called once the first UI boot and mount has completed. */
    ready(ok = true): void {
        const startupMs = perf.stop('main.ts startup');
        if (!this.#running) return;
        this.#emit('ready', {startupMs, ok});
    }
    screencastChanged(count: number, previous: number): void {
        this.#emit('screencast', {count, previous, active: count > 0});
    }

    screencastWatcher(
        event: 'started' | 'exit' | 'error' | 'invalid-stream' | 'stopped',
        code?: number,
        signaled?: boolean
    ): void {
        this.#emit('screencast-watcher', {event, code, signaled});
    }

    dispose(): void {
        if (!this.#running) return;
        this.#emit('shutdown', {
            reason: 'teardown',
            uptimeS: (GLib.get_monotonic_time() / 1000 - this.#startedAt) / 1000,
        });
        this.#running = false;
        if (this.#heartbeat) GLib.source_remove(this.#heartbeat);
        if (this.#sampler) GLib.source_remove(this.#sampler);
        this.#heartbeat = this.#sampler = 0;
        this.#flush();
    }

    async finish(exitCode: number): Promise<void> {
        if (!this.#path || this.#disabled) return;
        this.#emit('exit', {
            exitCode,
            uptimeS: (GLib.get_monotonic_time() / 1000 - this.#startedAt) / 1000,
        });
        this.#flush();
        // Bound the wait, but normally let the final async append finish.
        const {promise, resolve} = Promise.withResolvers<void>();
        let waited = 0;
        const source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            waited += 50;
            if ((!this.#writing && this.#queue.length === 0) || this.#disabled || waited >= 1000) {
                resolve();
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
        if (!source) resolve();
        await promise;
    }

    #elapsed(): number {
        return (GLib.get_monotonic_time() / 1000 - this.#startedAt) / 1000;
    }

    #emit(type: string, fields: Record<string, unknown>): void {
        if (this.#disabled || !this.#path) return;
        const line = buildRecord(type, fields, Date.now(), PROCESS_ID);
        if (line === null) return;
        this.#queue.push(line);
        const dropped = this.#queue.takeDropped();
        if (dropped) {
            const droppedLine = buildRecord('dropped', {count: dropped}, Date.now(), PROCESS_ID);
            if (droppedLine) this.#queue.push(droppedLine);
        }
        this.#flush();
    }

    #onHeartbeat(): void {
        const now = GLib.get_monotonic_time() / 1000;
        const gap = now - this.#lastHeartbeat;
        this.#lastHeartbeat = now;
        // A pause longer than 30s is treated as suspend/resume rather than a UI stall.
        if (gap > 30_000) {
            this.#stall.reset(now);
            this.#stall.drainWindow();
            return;
        }
        const report = this.#stall.observe(now);
        if (report) this.#emit('stall', {...report});
    }

    #sample(): void {
        if (!this.#running) return;
        const now = GLib.get_monotonic_time() / 1000;
        const status = procText('/proc/self/status');
        const stat = procText('/proc/self/stat');
        const meminfo = procText('/proc/meminfo');
        const memory = status ? parseProcStatus(status) : null;
        const ticks = stat ? parseProcStatCpuTicks(stat) : null;
        const cpuPct =
            ticks !== null && this.#lastTicks !== null && this.#lastSampleAt
                ? cpuPercent(this.#lastTicks, ticks, now - this.#lastSampleAt)
                : null;
        this.#lastTicks = ticks;
        this.#lastSampleAt = now;
        const mem = meminfo ? parseMemInfo(meminfo) : null;
        const lag = this.#stall.drainWindow();
        this.#emit('sample', {
            uptimeS: this.#elapsed(),
            rssKb: memory?.rssKb,
            peakRssKb: memory?.peakRssKb,
            swapKb: memory?.swapKb,
            threads: memory?.threads,
            cpuPct: cpuPct !== null && Number.isFinite(cpuPct) ? cpuPct : undefined,
            memAvailKb: mem?.memAvailableKb,
            swapFreeKb: mem?.swapFreeKb,
            swapTotalKb: mem?.swapTotalKb,
            lagMaxMs: lag.maxLagMs,
            stalls: lag.stalls,
        });
    }

    #flush(): void {
        if (this.#writing || this.#disabled || !this.#path || !this.#queue.length) return;
        const plan = planWrite(this.#queue, this.#bytes, MAX_BYTES);
        if (!plan) return;
        this.#writing = true;
        if (!plan.rotate) {
            this.#append(plan.text);
            return;
        }
        void this.#rotate().then((ok) => {
            if (!ok) {
                // Never append to a full log: keep the batch (bounded) and stop diagnostics.
                this.#requeue(plan.text);
                this.#writing = false;
                this.#disable();
                return;
            }
            this.#bytes = 0;
            this.#append(plan.text);
        });
    }

    #append(text: string): void {
        const file = Gio.File.new_for_path(this.#path);
        file.append_to_async(
            Gio.FileCreateFlags.PRIVATE,
            GLib.PRIORITY_DEFAULT,
            null,
            (_, result) => {
                let stream: Gio.OutputStream;
                try {
                    stream = file.append_to_finish(result);
                } catch {
                    this.#requeue(text);
                    this.#writing = false;
                    this.#disable();
                    return;
                }
                const buffer = new TextEncoder().encode(text);
                const writeRemaining = (offset: number) => {
                    const bytes = GLib.Bytes.new(buffer.subarray(offset));
                    stream.write_bytes_async(
                        bytes,
                        GLib.PRIORITY_DEFAULT,
                        null,
                        (_, writeResult) => {
                            try {
                                const written = stream.write_bytes_finish(writeResult);
                                if (written <= 0)
                                    throw new Error('diagnostic write made no progress');
                                if (offset + written < buffer.byteLength) {
                                    writeRemaining(offset + written);
                                    return;
                                }
                                this.#bytes += buffer.byteLength;
                            } catch {
                                this.#disable();
                            }
                            stream.close_async(GLib.PRIORITY_DEFAULT, null, (_, result) => {
                                try {
                                    stream.close_finish(result);
                                } catch {
                                    this.#disable();
                                }
                                this.#writing = false;
                                this.#flush();
                            });
                        }
                    );
                };
                writeRemaining(0);
            }
        );
    }

    /** Async rotation; resolves false if any step fails (missing sources are fine). */
    async #rotate(): Promise<boolean> {
        return runRotation(this.#path, RETAIN, (fromPath, toPath) => {
            const {promise, resolve} = Promise.withResolvers<boolean>();
            const from = Gio.File.new_for_path(fromPath);
            try {
                from.move_async(
                    Gio.File.new_for_path(toPath),
                    Gio.FileCopyFlags.OVERWRITE,
                    GLib.PRIORITY_DEFAULT,
                    null,
                    null,
                    (_, result) => {
                        try {
                            resolve(from.move_finish(result));
                        } catch (e) {
                            resolve(
                                e instanceof GLib.Error &&
                                    e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)
                            );
                        }
                    }
                );
            } catch {
                resolve(false);
            }
            return promise;
        });
    }

    #requeue(text: string): void {
        // The failed batch is restored in original order; LineQueue remains bounded.
        const lines = text.match(/[^\n]*\n/g) ?? [];
        for (const line of lines.reverse())
            this.#queue.unshift({text: line, bytes: new TextEncoder().encode(line).length});
    }

    #disable(): void {
        if (this.#disabled) return;
        this.#disabled = true;
        this.#running = false;
    }
}

export default Diagnostics;
