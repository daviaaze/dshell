import GLib from 'gi://GLib?version=2.0';
import logger from './logger';

const TICK_MS = 8;
/** Longer than this between two ticks is a dropped frame at 60 Hz. */
const STALL_MS = 20;
const REPORT_MS = 5000;
const CLOCK_TICKS = 100; // sysconf(_SC_CLK_TCK) on Linux

function readProcStat(): {cpuSeconds: number; rssMiB: number} | null {
    try {
        const [, bytes] = GLib.file_get_contents('/proc/self/stat');
        const text = new TextDecoder().decode(bytes);
        // The command name may contain spaces; fields are counted after its closing parenthesis.
        const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
        const cpuSeconds = (Number(fields[11]) + Number(fields[12])) / CLOCK_TICKS;
        const rssMiB = (Number(fields[21]) * 4096) / (1024 * 1024);
        return {cpuSeconds, rssMiB};
    } catch {
        return null;
    }
}

/**
 * Opt-in profiler (`SHADE_PROFILE=1`): logs every main-loop stall over 20 ms as
 * `[loop] stall Nms`, and every 5 s the shell's CPU share and RSS as `[loop] cpu X% rss Y MiB`.
 * Costs one 8 ms timer (about 1 point of CPU), so it is off unless asked for.
 */
export function startLoopMonitor(): void {
    if (!GLib.getenv('SHADE_PROFILE')) return;
    let last = GLib.get_monotonic_time();
    let worst = 0;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, TICK_MS, () => {
        const now = GLib.get_monotonic_time();
        const gap = (now - last) / 1000 - TICK_MS;
        last = now;
        if (gap > STALL_MS) {
            worst = Math.max(worst, gap);
            logger.info('loop', `stall ${gap.toFixed(0)}ms`);
        }
        return GLib.SOURCE_CONTINUE;
    });

    let previous = readProcStat();
    let previousAt = GLib.get_monotonic_time();
    GLib.timeout_add(GLib.PRIORITY_LOW, REPORT_MS, () => {
        const current = readProcStat();
        const now = GLib.get_monotonic_time();
        if (current && previous) {
            const cpu =
                ((current.cpuSeconds - previous.cpuSeconds) / ((now - previousAt) / 1e6)) * 100;
            logger.info(
                'loop',
                `cpu ${cpu.toFixed(1)}% rss ${current.rssMiB.toFixed(0)} MiB worst-stall ${worst.toFixed(0)}ms`
            );
        }
        previous = current;
        previousAt = now;
        worst = 0;
        return GLib.SOURCE_CONTINUE;
    });
    logger.info('loop', 'profiling enabled (SHADE_PROFILE)');
}
