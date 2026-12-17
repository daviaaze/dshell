/**
 * Pure helpers for the local diagnostics recorder: /proc parsing, CPU and
 * main-loop-lag arithmetic, stall detection, a bounded write queue, size-based
 * rotation planning and the privacy allow-list for records.
 *
 * Nothing here touches GLib/Gio so every rule is unit-testable.
 */

/** Linux USER_HZ: /proc/<pid>/stat reports CPU time in these ticks per second. */
export const CLOCK_TICKS_PER_SEC = 100;

// ── /proc parsing ────────────────────────────────────────────────────────────

export interface ProcStatus {
    rssKb: number;
    /** High-water RSS; null on kernels that do not report it. */
    peakRssKb: number | null;
    /** Null when the kernel does not report swap (VmSwap absent). */
    swapKb: number | null;
    threads: number | null;
}

function kbField(text: string, key: string): number | null {
    const match = new RegExp(`^${key}:\\s+(\\d+)(?:\\s*kB)?\\s*$`, 'm').exec(text);
    return match ? Number(match[1]) : null;
}

/** Parses /proc/self/status. Null when the resident size is missing (kernel threads, odd input). */
export function parseProcStatus(text: string): ProcStatus | null {
    const rssKb = kbField(text, 'VmRSS');
    if (rssKb === null) return null;
    return {
        rssKb,
        peakRssKb: kbField(text, 'VmHWM'),
        swapKb: kbField(text, 'VmSwap'),
        threads: kbField(text, 'Threads'),
    };
}

/**
 * Parses utime+stime (clock ticks) from /proc/self/stat. The command name is
 * parenthesised and may itself contain spaces or ')', so fields are counted
 * from the LAST ')'.
 */
export function parseProcStatCpuTicks(text: string): number | null {
    const end = text.lastIndexOf(')');
    if (end < 0) return null;
    // After ") " the first field is `state` (field 3); utime/stime are fields 14/15.
    const fields = text
        .slice(end + 1)
        .trim()
        .split(/\s+/);
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    if (!Number.isFinite(utime) || !Number.isFinite(stime) || fields[11] === undefined) return null;
    return utime + stime;
}

export interface MemInfo {
    memAvailableKb: number | null;
    swapTotalKb: number | null;
    swapFreeKb: number | null;
}

export function parseMemInfo(text: string): MemInfo {
    return {
        memAvailableKb: kbField(text, 'MemAvailable'),
        swapTotalKb: kbField(text, 'SwapTotal'),
        swapFreeKb: kbField(text, 'SwapFree'),
    };
}

// ── CPU and lag arithmetic ───────────────────────────────────────────────────

/**
 * Process CPU use between two tick readings, in percent of ONE core (so a
 * multi-threaded process can exceed 100). Null when no meaningful interval
 * exists: non-positive elapsed time or a counter that went backwards.
 */
export function cpuPercent(
    prevTicks: number,
    currentTicks: number,
    elapsedMs: number,
    ticksPerSec = CLOCK_TICKS_PER_SEC
): number | null {
    if (!(elapsedMs > 0) || currentTicks < prevTicks) return null;
    const cpuSeconds = (currentTicks - prevTicks) / ticksPerSec;
    return Math.round((cpuSeconds / (elapsedMs / 1000)) * 1000) / 10;
}

/** How late a periodic callback ran compared with its nominal interval. */
export function lagMs(intervalMs: number, actualDeltaMs: number): number {
    return Math.max(0, actualDeltaMs - intervalMs);
}

export interface StallReport {
    /** How long the main loop was unresponsive beyond the heartbeat interval. */
    lagMs: number;
    /** Stalls seen since the previous report that were not reported on their own. */
    suppressed: number;
}

export interface LagWindow {
    maxLagMs: number;
    stalls: number;
}

export interface StallDetectorOptions {
    intervalMs: number;
    /** Lag at or above this counts as a stall. */
    thresholdMs: number;
    /** At most one StallReport per this many ms; the rest are only counted. */
    minReportGapMs: number;
}

/**
 * Fed by a fixed-interval heartbeat on the main loop; a late tick means the
 * loop was blocked. Reports are rate-limited so a long freeze or a thrashing
 * system cannot flood the log, while the sample window keeps exact counts.
 */
export class StallDetector {
    readonly #options: StallDetectorOptions;
    #last: number | null = null;
    #lastReport: number | null = null;
    #suppressed = 0;
    #window: LagWindow = {maxLagMs: 0, stalls: 0};

    constructor(options: StallDetectorOptions) {
        this.#options = options;
    }

    /** Call on every heartbeat with a monotonic timestamp in ms. */
    observe(nowMs: number): StallReport | null {
        const last = this.#last;
        this.#last = nowMs;
        if (last === null) return null;
        const lag = lagMs(this.#options.intervalMs, nowMs - last);
        if (lag > this.#window.maxLagMs) this.#window.maxLagMs = lag;
        if (lag < this.#options.thresholdMs) return null;
        this.#window.stalls++;
        if (this.#lastReport !== null && nowMs - this.#lastReport < this.#options.minReportGapMs) {
            this.#suppressed++;
            return null;
        }
        this.#lastReport = nowMs;
        const report = {lagMs: Math.round(lag), suppressed: this.#suppressed};
        this.#suppressed = 0;
        return report;
    }

    /** Reset the heartbeat baseline after suspend/resume without reporting it as a stall. */
    reset(nowMs: number): void {
        this.#last = nowMs;
    }

    /** Returns the lag statistics since the previous call and starts a new window. */
    drainWindow(): LagWindow {
        const window = {maxLagMs: Math.round(this.#window.maxLagMs), stalls: this.#window.stalls};
        this.#window = {maxLagMs: 0, stalls: 0};
        return window;
    }
}

// ── Bounded queue + rotation ─────────────────────────────────────────────────

export function utf8Length(text: string): number {
    return new TextEncoder().encode(text).length;
}

export interface QueuedLine {
    text: string;
    bytes: number;
}

/** FIFO of pending lines. When full the OLDEST is discarded and counted. */
export class LineQueue {
    readonly #capacity: number;
    #items: QueuedLine[] = [];
    #dropped = 0;

    constructor(capacity: number) {
        if (!(capacity >= 1)) throw new Error('LineQueue capacity must be >= 1');
        this.#capacity = capacity;
    }

    get length(): number {
        return this.#items.length;
    }

    push(text: string): void {
        if (this.#items.length >= this.#capacity) {
            this.#items.shift();
            this.#dropped++;
        }
        this.#items.push({text, bytes: utf8Length(text)});
    }

    /** Lines dropped since the last call. */
    takeDropped(): number {
        const dropped = this.#dropped;
        this.#dropped = 0;
        return dropped;
    }

    peek(): QueuedLine | undefined {
        return this.#items[0];
    }

    shift(): QueuedLine | undefined {
        return this.#items.shift();
    }

    unshift(line: QueuedLine): void {
        this.#items.unshift(line);
    }
}

export interface WritePlan {
    /** Rotate the current file BEFORE writing. */
    rotate: boolean;
    text: string;
    bytes: number;
    lines: number;
}

/**
 * Takes the lines that fit in the current file (rotating first when even the
 * first one would not). A line larger than `maxBytes` on its own is still
 * written, alone, to an empty file: losing it would be worse than overshooting.
 */
export function planWrite(
    queue: LineQueue,
    currentBytes: number,
    maxBytes: number
): WritePlan | null {
    const first = queue.peek();
    if (!first) return null;
    let size = currentBytes;
    let rotate = false;
    if (size > 0 && size + first.bytes > maxBytes) {
        rotate = true;
        size = 0;
    }
    let text = '';
    let bytes = 0;
    let lines = 0;
    for (let line = queue.peek(); line; line = queue.peek()) {
        if (lines > 0 && size + bytes + line.bytes > maxBytes) break;
        queue.shift();
        text += line.text;
        bytes += line.bytes;
        lines++;
    }
    return {rotate, text, bytes, lines};
}

/**
 * File renames for one rotation when keeping `retain` files in total (the
 * live file plus retain-1 older ones). Suffix 0 is the live file; the oldest
 * is overwritten by the move onto it.
 */
export function rotationMoves(retain: number): {from: number; to: number}[] {
    const moves: {from: number; to: number}[] = [];
    for (let i = retain - 2; i >= 0; i--) moves.push({from: i, to: i + 1});
    return moves;
}

export function rotatedName(base: string, index: number): string {
    return index === 0 ? base : `${base}.${index}`;
}

/** Runs one rotation via `move`; stops and returns false at the first failed step. */
export async function runRotation(
    base: string,
    retain: number,
    move: (fromPath: string, toPath: string) => Promise<boolean>
): Promise<boolean> {
    for (const m of rotationMoves(retain)) {
        if (!(await move(rotatedName(base, m.from), rotatedName(base, m.to)))) return false;
    }
    return true;
}

// ── Records and privacy allow-list ───────────────────────────────────────────

type FieldKind = 'number' | 'boolean' | readonly string[];

const NUM = 'number';
const BOOL = 'boolean';

/**
 * Every record type and the ONLY fields it may carry. Strings are accepted
 * solely from fixed vocabularies, so window titles, app/source names, URLs,
 * clipboard text and paths cannot leak into the file by accident.
 */
export const RECORD_SCHEMA = {
    startup: {version: ['any-version']},
    ready: {startupMs: NUM, ok: BOOL},
    shutdown: {reason: ['teardown'], uptimeS: NUM},
    exit: {exitCode: NUM, uptimeS: NUM},
    sample: {
        uptimeS: NUM,
        rssKb: NUM,
        peakRssKb: NUM,
        swapKb: NUM,
        threads: NUM,
        cpuPct: NUM,
        memAvailKb: NUM,
        swapFreeKb: NUM,
        swapTotalKb: NUM,
        lagMaxMs: NUM,
        stalls: NUM,
    },
    stall: {lagMs: NUM, suppressed: NUM},
    screencast: {count: NUM, previous: NUM, active: BOOL},
    'screencast-watcher': {
        event: ['started', 'exit', 'error', 'invalid-stream', 'stopped'],
        code: NUM,
        signaled: BOOL,
    },
    dropped: {count: NUM},
} as const satisfies Record<string, Record<string, FieldKind>>;

export type RecordType = keyof typeof RECORD_SCHEMA;

const VERSION_PATTERN = /^[0-9A-Za-z.+~-]{1,32}$/;

function acceptable(kind: FieldKind, value: unknown, field: string): boolean {
    if (kind === NUM) return typeof value === 'number' && Number.isFinite(value);
    if (kind === BOOL) return typeof value === 'boolean';
    if (typeof value !== 'string') return false;
    // The version string is the single free-form value: shape-checked, never arbitrary text.
    if (field === 'version') return VERSION_PATTERN.test(value);
    return kind.includes(value);
}

/** Upper bound for one serialized line, so queue and rotation limits stay meaningful. */
export const MAX_LINE_BYTES = 1024;

/**
 * Builds one JSONL line (with trailing newline). Unknown record types yield
 * null; unknown fields and values that do not satisfy the schema are dropped.
 */
export function buildRecord(
    type: string,
    fields: Record<string, unknown>,
    nowMs: number,
    pid: number
): string | null {
    const schema = (RECORD_SCHEMA as Record<string, Record<string, FieldKind>>)[type];
    if (!schema) return null;
    const record: Record<string, unknown> = {
        t: new Date(nowMs).toISOString(),
        pid,
        type,
    };
    for (const [field, kind] of Object.entries(schema)) {
        const value = fields[field];
        if (value === undefined || value === null || !acceptable(kind, value, field)) continue;
        record[field] = typeof value === 'number' ? Math.round(value * 10) / 10 : value;
    }
    const line = `${JSON.stringify(record)}\n`;
    return utf8Length(line) <= MAX_LINE_BYTES ? line : null;
}
