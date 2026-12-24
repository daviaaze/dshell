import type Adw from 'gi://Adw?version=1';
import Astal from 'gi://Astal?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import {render} from '@gnim-js/gtk4';
import {
    type AppContext,
    getWidgetActions,
    getWidgetDefs,
    initServices,
    type WidgetDef,
} from '@shade/core/define';
import logger, {perf} from '@shade/core/logger';
import {Process} from '@shade/core/process';
import ServiceRegistry from '@shade/core/serviceRegistry';
import {initSettingsRoot} from '@shade/core/settingsRegistry';
import ShellState from '@shade/services/state/shellState';
import {SHELL_SURFACE_CLASS} from './common/surface';

// ═════════════════════════════════════════════════════════════════════════════
//  Side-effect imports — importing registers every built-in service + widget.
//
//  ES module caching guarantees each module body runs exactly once, so a
//  service pulled in by both a widget import and the explicit list below
//  registers only once (no duplicate-name collision).
// ═════════════════════════════════════════════════════════════════════════════

// ── Services ────────────────────────────────────────────────────────────────
import '@shade/services/audio/audioController';
import '@shade/services/session/mediaController';
import '@shade/services/session/sleepLock';
import '@shade/services/location/weather';
import '@shade/services/display/layouts';
import '@shade/services/power/inhibit';
import '@shade/services/display/nightLight';
import '@shade/services/power/hypridle';
import '@shade/services/power/sessionControl';
import '@shade/services/state/shellState';
import '@shade/services/state/windowManager';
import '@shade/services/network/networkService';
import '@shade/services/bluetooth/bluetoothService';
import '@shade/services/monitoring/systemUsage';
import '@shade/services/input/touchpad';
import '@shade/style/palette';
import '@shade/services/notifications/dnd';
import '@shade/services/desktop/trayService';
import '@shade/services/notifications/systemAlerts';
import '@shade/services/audio/soundAlerts';
import '@shade/services/notifications/history';
import '@shade/services/time/timerService';
import '@shade/services/search/frecency';
import '@shade/services/notifications/guard';
import './style';
import '@shade/services/audio/autoSwitch';
import '@shade/services/state/apps';
import '@shade/services/clipboard/history';
import '@shade/services/capture/screencast';

// ── Widgets (each pulls in its own services via its import graph) ───────────
import './wallpaper/widget';
import './bar/widget';
import './dock/widget';
import './osd/widget';
import './applauncher/widget';
import './clipboard/widget';
import './quicksettings/widget';
import './lockscreen/widget';
import './windowswitcher/widget';
import './screenshot-ui/widget';
import './recording-bar/widget';
import './recording-boundary/widget';
import './notifications/widget';
import './notification-center/widget';
import {prewarmNotificationCenter} from './notification-center/index';
import {prewarmNotificationToasts} from './notifications/index';
import {prewarmOsd} from './osd/index';
import './settings/widget';

/** Idle-time first-use warmups, run after every deferred widget is mounted. */
const PREWARM_STEPS: [label: string, run: (onSettled: () => void) => () => void][] = [
    ['notification-toasts', prewarmNotificationToasts],
    ['notification-center', prewarmNotificationCenter],
    ['osd', prewarmOsd],
];

export function createAppContext(app: Adw.Application): AppContext {
    return {app, registry: ServiceRegistry.get_default()};
}

/**
 * Boot the shell: instantiate settings, initialize services, wire widget
 * actions, then mount every non-lazy widget with per-widget error isolation.
 *
 * Returns the widget disposers (pass to teardown).
 */
export function boot(app: Adw.Application): (() => void)[] {
    perf.start('widgets-mount', 'mount');
    const failedSteps: string[] = [];
    const failedWidgets: string[] = [];
    const step = (label: string, fn: () => void) => {
        try {
            fn();
        } catch (e) {
            logger.error('mount', `${label} failed:`, e);
            failedSteps.push(label);
        }
    };

    // 1. Instantiate every declared settings group so the global accessors
    //    (barSettings, generalSettings, …) work. Must run before any accessor
    //    is called — including service initArgs factories.
    step('initSettingsRoot', initSettingsRoot);

    // Layer windows are created all over the widget tree; flag them centrally (see style.ts).
    // A `cssClasses` prop applied after `application` replaces the whole list, so the class is
    // re-asserted whenever the list changes (and once on map as a last resort).
    app.connect('window-added', (_app, window) => {
        if (!(window instanceof Astal.Window)) return;
        const ensure = () => {
            if (!window.has_css_class(SHELL_SURFACE_CLASS))
                window.add_css_class(SHELL_SURFACE_CLASS);
        };
        ensure();
        window.connect('notify::css-classes', ensure);
        window.connect('map', ensure);
    });

    // 2. Register + initialize all services in dependency order.
    const ctx = createAppContext(app);
    step('initServices', () => initServices(ctx));

    // 3. Wire collected widget actions (onToggleSettings, onToggleWindowSwitcher)
    //    to ShellState.
    step('registerWidgetActions', () =>
        ShellState.get_default().registerWidgetActions(getWidgetActions())
    );

    // 4. Mount widgets with error isolation — one render() per widget so a
    //    failure in one doesn't prevent the others from mounting. Deferred widgets follow, one
    //    per idle callback, so the shell answers input between them.
    const disposers: (() => void)[] = [];
    const mountWidget = (def: WidgetDef): boolean => {
        perf.start(`widget-${def.name}`, 'mount');
        try {
            disposers.push(render(def.mount, app));
            const elapsed = perf.stop(`widget-${def.name}`, 'mount');
            logger.info('mount', `${def.name} mounted in ${elapsed.toFixed(1)}ms`);
            return true;
        } catch (e) {
            perf.stop(`widget-${def.name}`, 'mount');
            logger.error('mount', `Widget ${def.name} FAILED to mount:`, e);
            failedWidgets.push(def.name);
            return false;
        }
    };
    const deferred: WidgetDef[] = [];
    try {
        for (const def of getWidgetDefs()) {
            if (def.lazy) continue;
            if (def.deferred) deferred.push(def);
            else mountWidget(def);
        }
    } finally {
        perf.stop('widgets-mount', 'mount');
    }
    let pending = 0;
    let disposed = false;
    let prewarmCancel = () => {};
    // First-use surfaces (toast popup, notification center, OSD) are warmed once every deferred
    // widget is mounted: one at a time, each in its own idle, so the first real show skips surface
    // and renderer creation without ever stacking two warmups into one frame.
    const runPrewarm = (index: number) => {
        const step = PREWARM_STEPS[index];
        if (!step) return;
        const [label, run] = step;
        const started = GLib.get_monotonic_time();
        let settled = false;
        const settle = () => {
            if (settled || disposed) return;
            settled = true;
            logger.info(
                'mount',
                `prewarm ${label} settled in ${((GLib.get_monotonic_time() - started) / 1000).toFixed(1)}ms`
            );
            pending = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                pending = 0;
                runPrewarm(index + 1);
                return GLib.SOURCE_REMOVE;
            });
        };
        try {
            prewarmCancel = run(settle);
        } catch (e) {
            logger.warn('mount', `prewarm ${label} failed:`, e);
            settle();
        }
    };
    // Deferred widgets mount one per idle callback so the shell answers input between them.
    pending = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        const next = deferred.shift();
        if (next) mountWidget(next);
        if (deferred.length > 0) return GLib.SOURCE_CONTINUE;
        pending = 0;
        runPrewarm(0);
        return GLib.SOURCE_REMOVE;
    });
    // Unshift: the warm-up must restore its windows before their widgets are disposed.
    disposers.unshift(() => {
        if (pending) GLib.source_remove(pending);
        disposed = true;
        pending = 0;
        prewarmCancel();
        prewarmCancel = () => {};
    });

    const failedServices = ctx.registry.failedServices.map((f) => f.name);
    const problems = [
        ...failedSteps.map((s) => `step ${s}`),
        ...failedServices.map((s) => `service ${s}`),
        ...failedWidgets.map((w) => `widget ${w}`),
    ];
    if (problems.length > 0) {
        const summary = `Boot completed with failures: ${problems.join(', ')}`;
        logger.error('mount', summary);
        Process.execAsyncv([
            'notify-send',
            '-a',
            'Shade',
            'Shade started with errors',
            summary,
        ]).catch((e) => logger.warn('mount', 'boot failure notification failed:', e));
    }
    return disposers;
}
