import Diagnostics from '@shade/services/diagnostics';
import GLib from 'gi://GLib?version=2.0';
import GLibUnix from 'gi://GLibUnix?version=2.0';
import logger, {initLoggerFromSettings, perf} from '@shade/core/logger';
import {startLoopMonitor} from '@shade/core/loopMonitor';
import {startSystemdWatchdog} from '@shade/core/watchdog';
import Gettext from 'gettext';
import {exit, programArgs, programInvocationName} from 'system';
import {app} from './App';

// ── Graceful shutdown on signals ──

function setupSignalHandlers() {
    let quitting = false;
    const handleSignal = (sig: number): boolean => {
        if (quitting) {
            logger.log(`received signal ${sig} again, forcing exit`);
            exit(1);
        }
        quitting = true;
        logger.log(`received signal ${sig}, shutting down gracefully`);
        // Goes through GTK shutdown → #teardown → ServiceRegistry.disposeAll
        app.quit();
        // Safety net: force-exit if graceful shutdown wedges
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
            logger.log('graceful shutdown timed out, forcing exit');
            exit(1);
        });
        // Keep the source: removing it restores the default disposition, and
        // the second signal would then never reach the forced-exit branch.
        return GLib.SOURCE_CONTINUE;
    };

    for (const sig of [2 /* SIGINT */, 15 /* SIGTERM */]) {
        GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, sig, () => handleSignal(sig));
    }
}

// ── i18n setup ──

function setupI18n() {
    const localedir = GLib.build_filenamev([import.meta.datadir, 'locale']);
    Gettext.bindtextdomain(import.meta.domain, localedir);
    Gettext.textdomain(import.meta.domain);
}

// ── Main ──

perf.start('main.ts startup');
logger.log('main.ts starting');

initLoggerFromSettings();
startLoopMonitor();
startSystemdWatchdog();
setupI18n();
setupSignalHandlers();

// Not every GJS build exposes a rejection hook; use it only when present.
// Cast: the optional hook is absent from the ambient globalThis typings.
const rejectionTarget = globalThis as {
    addEventListener?: (type: string, cb: (ev: {reason?: unknown}) => void) => void;
};
rejectionTarget.addEventListener?.('unhandledrejection', (ev) => {
    logger.error('main', 'unhandled promise rejection:', ev.reason);
});

logger.log('calling app.runAsync');
let exitCode = 1;
try {
    exitCode = await app.runAsync([programInvocationName, ...programArgs]);
} catch (e) {
    logger.error('main', 'fatal error in app.runAsync:', e);
}

await Diagnostics.get_default().finish(exitCode);
logger.log(`exiting with ${exitCode}`);
exit(exitCode);
