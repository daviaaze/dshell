import GLib from 'gi://GLib?version=2.0';
import {defineService} from '@shade/core/define';
import logger from '@shade/core/logger';
import {Process} from '@shade/core/process';
import {Object as GObject, property, register} from 'gnim/gobject';
import Diagnostics from '../diagnostics';

const RESTART_BASE_MS = 1000;
const RESTART_MAX_MS = 30000;

import {JsonArrayFramer, ScreencastGraph, type ScreencastNode} from './screencastGraph';
export type ScreencastSource = ScreencastNode;
export {classifyScreencastNode} from './screencastGraph';

/** Watches PipeWire for active xdg-desktop-portal video capture sources. */
@register
export class Screencast extends GObject {
    private static instance: Screencast;
    static get_default() {
        if (!Screencast.instance) Screencast.instance = new Screencast();
        return Screencast.instance;
    }

    #process: Process | null;
    #graph: ScreencastGraph;
    #framer: JsonArrayFramer;
    #sources: ScreencastSource[];
    #wanted = false;
    #restartSource = 0;
    #failures = 0;

    constructor() {
        super();
        this.#process = null;
        this.#graph = new ScreencastGraph();
        this.#framer = new JsonArrayFramer();
        this.#sources = [];
    }

    @property get active() {
        return this.#sources.length > 0;
    }
    @property get sources(): ScreencastSource[] {
        return this.#sources;
    }

    init() {
        this.start();
    }

    start() {
        this.#wanted = true;
        this.#cancelRestart();
        this.#launch();
    }

    #cancelRestart() {
        if (this.#restartSource) GLib.source_remove(this.#restartSource);
        this.#restartSource = 0;
    }

    #scheduleRestart() {
        if (!this.#wanted || this.#restartSource) return;
        const delay = Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** this.#failures);
        this.#failures++;
        this.#restartSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this.#restartSource = 0;
            if (this.#wanted) this.#launch();
            return GLib.SOURCE_REMOVE;
        });
    }

    #launch() {
        if (this.#process) return;
        this.#graph.clear();
        this.#framer.reset();
        this.#publish();
        try {
            const process = Process.subprocessv(['pw-dump', '--monitor', '--no-colors']);
            this.#process = process;
            Diagnostics.get_default().screencastWatcher('started');
            process.connect('stdout', (_p: Process, line: string) => {
                if (this.#process !== process) return;
                try {
                    for (const document of this.#framer.push(`${line}\n`)) {
                        this.#graph.apply(document);
                        this.#publish();
                        this.#failures = 0;
                    }
                } catch {
                    Diagnostics.get_default().screencastWatcher('invalid-stream');
                    logger.error('screencast', 'Invalid pw-dump stream; restarting watcher');
                    this.#process = null;
                    this.#framer.reset();
                    this.#graph.clear();
                    process.kill();
                    this.#publish();
                    this.#scheduleRestart();
                }
            });
            process.connect('exit', (_p: Process, code: number, signaled: boolean) => {
                if (this.#process !== process) return;
                this.#process = null;
                this.#framer.reset();
                this.#graph.clear();
                this.#publish();
                Diagnostics.get_default().screencastWatcher('exit', code, signaled);
                this.#scheduleRestart();
            });
        } catch {
            Diagnostics.get_default().screencastWatcher('error');
            logger.warn('screencast', 'Could not start pw-dump');
            this.#scheduleRestart();
        }
    }

    stop() {
        this.#wanted = false;
        this.#cancelRestart();
        this.#failures = 0;
        const process = this.#process;
        this.#process = null;
        this.#framer.reset();
        this.#graph.clear();
        process?.kill();
        if (process) Diagnostics.get_default().screencastWatcher('stopped');
        this.#publish();
    }

    dispose() {
        this.stop();
    }

    #publish() {
        const previous = this.#sources.length;
        this.#sources = this.#graph.sources;
        const count = this.#sources.length;
        if (previous !== count) Diagnostics.get_default().screencastChanged(count, previous);
        this.notify('sources');
        this.notify('active');
    }
}

defineService({name: 'Screencast', service: Screencast.get_default()});
export default Screencast;
