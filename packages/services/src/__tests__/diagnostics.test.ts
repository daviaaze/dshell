import {
    buildRecord,
    cpuPercent,
    LineQueue,
    lagMs,
    parseMemInfo,
    parseProcStatCpuTicks,
    parseProcStatus,
    planWrite,
    rotationMoves,
    runRotation,
    StallDetector,
} from '../diagnostics/logic';
import {describe, expect, it, run} from './test-runner';

describe('Diagnostics pure logic', () => {
    it('parses own-process RSS/swap, and handles unavailable swap and command names with parentheses', () => {
        expect(parseProcStatus('VmRSS: 1234 kB\nVmHWM: 2000 kB\nThreads: 7')).toEqual({
            rssKb: 1234,
            peakRssKb: 2000,
            swapKb: null,
            threads: 7,
        });
        expect(parseMemInfo('MemAvailable: 20 kB\nSwapTotal: 10 kB\nSwapFree: 3 kB')).toEqual({
            memAvailableKb: 20,
            swapTotalKb: 10,
            swapFreeKb: 3,
        });
        // Fields after the final ')' start with state; utime/stime are indices 11/12.
        expect(parseProcStatCpuTicks('9 (name with ) brace) S 1 2 3 4 5 6 7 8 9 10 11 12 13')).toBe(
            23
        );
        expect(parseProcStatCpuTicks('bad')).toBe(null);
    });

    it('calculates process CPU per one core, rejects invalid intervals, and clamps negative lag', () => {
        expect(cpuPercent(100, 150, 1000)).toBe(50);
        expect(cpuPercent(100, 90, 1000)).toBe(null);
        expect(cpuPercent(1, 2, 0)).toBe(null);
        expect(lagMs(1000, 1450)).toBe(450);
        expect(lagMs(1000, 900)).toBe(0);
    });

    it('detects and rate-limits stalls while retaining window counts', () => {
        const detector = new StallDetector({
            intervalMs: 1000,
            thresholdMs: 500,
            minReportGapMs: 10_000,
        });
        expect(detector.observe(1000)).toBe(null);
        expect(detector.observe(2500)).toEqual({lagMs: 500, suppressed: 0});
        expect(detector.observe(4000)).toBe(null);
        expect(detector.observe(5500)).toBe(null);
        expect(detector.drainWindow()).toEqual({maxLagMs: 500, stalls: 3});
        expect(detector.observe(13000)).toEqual({lagMs: 6500, suppressed: 2});
        detector.reset(50_000);
        expect(detector.observe(51_000)).toBe(null);
    });

    it('keeps the queue bounded and writes only complete lines within the byte budget', () => {
        const queue = new LineQueue(2);
        queue.push('a\n');
        queue.push('é\n');
        queue.push('c\n');
        expect(queue.takeDropped()).toBe(1);
        expect(queue.peek()?.text).toBe('é\n');
        const plan = planWrite(queue, 0, 3);
        expect(plan).toEqual({rotate: false, text: 'é\n', bytes: 3, lines: 1});
        expect(queue.peek()?.text).toBe('c\n');
        expect(planWrite(queue, 3, 3)).toEqual({rotate: true, text: 'c\n', bytes: 2, lines: 1});
        expect(rotationMoves(3)).toEqual([
            {from: 1, to: 2},
            {from: 0, to: 1},
        ]);
    });

    it.async(
        'stops rotation at the first failed move so the caller never appends to a full log',
        async () => {
            const calls: string[] = [];
            const ok = await runRotation('/l/e.jsonl', 3, async (from, to) => {
                calls.push(`${from}>${to}`);
                return false;
            });
            expect(ok).toBe(false);
            expect(calls).toEqual(['/l/e.jsonl.1>/l/e.jsonl.2']);
            const all: string[] = [];
            expect(
                await runRotation('/l/e.jsonl', 3, async (f, t) => {
                    all.push(`${f}>${t}`);
                    return true;
                })
            ).toBe(true);
            expect(all).toEqual(['/l/e.jsonl.1>/l/e.jsonl.2', '/l/e.jsonl>/l/e.jsonl.1']);
        }
    );

    it('allow-lists diagnostic fields and excludes app/source/title/url content', () => {
        const line =
            buildRecord(
                'screencast',
                {
                    count: 1,
                    previous: 0,
                    appName: 'private app',
                    source: 'private source',
                    title: 'private title',
                    url: 'https://private.invalid',
                },
                0,
                5
            ) ?? '';
        expect(line.includes('private')).toBe(false);
        expect(line.includes('"count":1')).toBe(true);
        expect(buildRecord('sample', {rssKb: Number.NaN}, 0, 5)?.includes('rssKb')).toBe(false);
        expect(buildRecord('unknown', {}, 0, 5)).toBe(null);
    });
});

await run(import.meta.url);
