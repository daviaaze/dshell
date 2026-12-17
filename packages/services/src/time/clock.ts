import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import {type Accessor, createAccessor} from 'gnim';
import logger from '@shade/core/logger';

/** Seconds from `unixSeconds` to the next minute boundary: 1..60, never 0. */
export function secondsToNextMinute(unixSeconds: number): number {
    return 60 - (((unixSeconds % 60) + 60) % 60);
}

const minuteOf = (time: GLib.DateTime): number => Math.floor(time.to_unix() / 60);
function now(): GLib.DateTime {
    const time = GLib.DateTime.new_now_local();
    if (!time) throw new Error('local time unavailable');
    return time;
}

/**
 * Time accessor that only runs its timer while somebody is subscribed.
 *
 * `start(refresh)` is called when the first subscriber arrives and returns the stop function
 * called after the last one leaves. `refresh()` samples the clock and notifies subscribers only
 * when `changed(previous, next)` says the value is observably different. Without subscribers
 * the accessor reads the live clock.
 */
export class Ticker {
    #entries = new Set<{callback: () => void}>();
    #value: GLib.DateTime | null = null;
    #stop: (() => void) | null = null;
    #start: (refresh: () => void) => () => void;
    #changed: (previous: GLib.DateTime, next: GLib.DateTime) => boolean;

    constructor(
        start: (refresh: () => void) => () => void,
        changed: (previous: GLib.DateTime, next: GLib.DateTime) => boolean = () => true
    ) {
        this.#start = start;
        this.#changed = changed;
    }

    get active(): boolean {
        return this.#stop !== null;
    }

    accessor(): Accessor<GLib.DateTime> {
        return createAccessor(
            () => this.#value ?? now(),
            (callback) => this.#subscribe(callback)
        );
    }

    #subscribe(callback: () => void): () => void {
        const entry = {callback};
        this.#entries.add(entry);
        if (this.#entries.size === 1) {
            this.#value = now();
            this.#stop = this.#start(() => this.#refresh());
        }
        return () => {
            if (!this.#entries.delete(entry) || this.#entries.size > 0) return;
            this.#stop?.();
            this.#stop = null;
            this.#value = null;
        };
    }

    #refresh(): void {
        const next = now();
        if (this.#value && !this.#changed(this.#value, next)) return;
        this.#value = next;
        for (const entry of [...this.#entries]) {
            try {
                entry.callback();
            } catch (e) {
                logger.error('clock', 'subscriber failed:', e);
            }
        }
    }
}

/** Runs `onResume` after logind reports the system woke up; monotonic timers do not count suspend. */
function watchResume(onResume: () => void): () => void {
    const cancellable = new Gio.Cancellable();
    let connection: Gio.DBusConnection | null = null;
    let subscription = 0;
    Gio.bus_get(Gio.BusType.SYSTEM, cancellable, (_source, result) => {
        if (cancellable.is_cancelled()) return;
        try {
            connection = Gio.bus_get_finish(result);
            subscription = connection.signal_subscribe(
                'org.freedesktop.login1',
                'org.freedesktop.login1.Manager',
                'PrepareForSleep',
                '/org/freedesktop/login1',
                null,
                Gio.DBusSignalFlags.NONE,
                (_connection, _sender, _path, _iface, _signal, parameters) => {
                    if (!parameters.get_child_value(0).get_boolean()) onResume();
                }
            );
        } catch (e) {
            logger.warn('clock', 'cannot watch suspend/resume:', e);
        }
    });
    return () => {
        cancellable.cancel();
        if (connection && subscription) connection.signal_unsubscribe(subscription);
    };
}

/**
 * Shared wall-clock state.
 *
 * Two time sources, each ticking only while something is subscribed to it:
 *   - `time`: 1 Hz, for displays that show seconds (timers, lockscreen, world clock).
 *   - `wallTime`: changes only when the minute changes, for displays without seconds.
 *     One wakeup per minute, scheduled with timeout_add_seconds to the next minute boundary
 *     (re-checked on firing, since second timeouts are coalesced) and re-synced after resume.
 */
export default class Clock {
    private static instance: Clock;

    static get_default(): Clock {
        if (!Clock.instance) Clock.instance = new Clock();
        return Clock.instance;
    }

    #time = createSecondsTicker().accessor();
    #wallTime = createMinuteTicker().accessor();

    /** 1Hz tick — timer / countdown / seconds displays. */
    get time(): Accessor<GLib.DateTime> {
        return this.#time;
    }

    /** Changes when the minute changes — wall clock display (no seconds). */
    get wallTime(): Accessor<GLib.DateTime> {
        return this.#wallTime;
    }
}

function createSecondsTicker(): Ticker {
    return new Ticker((refresh) => {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            refresh();
            return GLib.SOURCE_CONTINUE;
        });
        return () => GLib.source_remove(id);
    });
}

function createMinuteTicker(): Ticker {
    return new Ticker(
        (refresh) => {
            let id = 0;
            let stopped = false;
            const arm = () => {
                if (stopped) return;
                id = GLib.timeout_add_seconds(
                    GLib.PRIORITY_DEFAULT,
                    secondsToNextMinute(now().to_unix()),
                    () => {
                        id = 0;
                        refresh();
                        arm();
                        return GLib.SOURCE_REMOVE;
                    }
                );
            };
            arm();
            const stopWatching = watchResume(() => {
                refresh();
                if (stopped) return;
                if (id) GLib.source_remove(id);
                arm();
            });
            return () => {
                stopped = true;
                stopWatching();
                if (id) GLib.source_remove(id);
            };
        },
        (previous, next) => minuteOf(previous) !== minuteOf(next)
    );
}
