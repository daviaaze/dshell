import type Cairo from 'gi://cairo?version=1.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import {migrateLegacyLayoutStore} from '@shade/compositor-model';
import {defineService} from '@shade/core/define';
import {readFile, writeFile} from '@shade/core/file';
import logger from '@shade/core/logger';
import {Object as GObject, property, register, signal} from 'gnim/gobject';
import {configPaths} from '../compositor/configFile';
import {CompositorPort} from '../compositor/port';
import {getHyprland} from '../hyprland';
import {sendNotification} from '../notifications/send';
import {monitorsSettings} from '../settings/monitors.gschema';
import ShellState from '../state/shellState';
import type {DisplayMode} from './modes';
import {
    buildDisplayMode,
    detectDisplayMode,
    getAvailableDisplayModes,
    logicalMonitorSize,
    resolveAutoRightPositions,
    setLayoutOutputEnabled,
} from './modes';
import type {Layout, MonitorSpec, OutputInfo} from './types';

export interface LayoutServiceSignalSignatures extends GObject.SignalSignatures {
    'mode-chooser-requested': LayoutService['modeChooserRequested'];
    'external-preview-requested': LayoutService['externalPreviewRequested'];
    applied: LayoutService['applied'];
}

interface LayoutStore {
    version: 1;
    current: string | null;
    layouts: Record<string, Layout>;
}

/** An applied-but-unconfirmed layout; rolls back to `before` unless confirmed. */
interface PreviewState {
    /** Live snapshot taken before the first preview write; the rollback target. */
    before: DisplaySnapshot;
    originalLayout: Layout | null;
    originalName: string | null;
    /** Layout currently shown (the last previewed one). */
    layout: Layout;
    name: string | null;
    deadline: number;
    timer: number | null;
    /** Bumped on every arm/disarm so a timer callback that already fired can tell it is stale. */
    generation: number;
}

export interface DisplaySnapshot {
    attached: OutputInfo[];
    active: OutputInfo[];
}

export interface DisplayAdapter {
    snapshot(): Promise<DisplaySnapshot>;
    keyword(spec: MonitorSpec): Promise<void>;
    workspace(id: number, monitor: string): Promise<void>;
    dpms(name: string, on: boolean): Promise<void>;
    subscribe?(changed: () => void, reloaded: () => void): (() => void) | null;
}

export interface LayoutServiceOptions {
    adapter?: DisplayAdapter;
    storePath?: string;
    schedule?: (delay: number, callback: () => void | Promise<void>) => number;
    cancel?: (id: number) => void;
    autoApply?: () => boolean;
}

type RawMonitor = {
    name?: unknown;
    id?: unknown;
    description?: unknown;
    currentFormat?: unknown;
    colorManagementPreset?: unknown;
    sdrBrightness?: unknown;
    sdrSaturation?: unknown;
    refreshRate?: unknown;
    x?: unknown;
    y?: unknown;
    width?: unknown;
    height?: unknown;
    scale?: unknown;
    transform?: unknown;
    vrr?: unknown;
    dpmsStatus?: unknown;
    disabled?: unknown;
    mirrorOf?: unknown;
    availableModes?: unknown;
};

type RawMode = {width?: unknown; height?: unknown; refreshRate?: unknown};

const EMPTY_STORE: LayoutStore = {version: 1, current: null, layouts: {}};
const PREVIEW_TIMEOUT_MS = 15_000;
/** Ignore Hyprland `configreloaded` events this soon after our own monitor writes. */
const RELOAD_ECHO_WINDOW_US = 2_000_000;

function defaultStorePath(): string {
    const override = GLib.getenv('SHADE_COMPOSITOR_CONFIG');
    return (
        override ?? GLib.build_filenamev([GLib.get_user_config_dir(), 'shade', 'compositor.json'])
    );
}

function defaultSchedule(delay: number, callback: () => void | Promise<void>): number {
    return GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
        const result = callback();
        if (result instanceof Promise)
            void result.catch((error: unknown) => logger.error('layouts', String(error)));
        return GLib.SOURCE_REMOVE;
    });
}

function missingFile(error: unknown): boolean {
    return error instanceof GLib.Error && error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND);
}

function normalizedMirror(mirror: string | null | undefined): string | null {
    return mirror || null;
}

function normalizeLayout(layout: Layout): Layout {
    return {
        ...layout,
        monitors: layout.monitors.map((monitor) => ({
            ...monitor,
            mirror: normalizedMirror(monitor.mirror),
        })),
    };
}

function parseStore(value: unknown): LayoutStore {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        throw new Error('Invalid layout store');
    const parsed = value as Partial<LayoutStore>;
    if (
        parsed.version !== 1 ||
        (parsed.current !== null && typeof parsed.current !== 'string') ||
        typeof parsed.layouts !== 'object' ||
        !parsed.layouts ||
        Array.isArray(parsed.layouts)
    )
        throw new Error('Invalid layout store');
    const migration = migrateLegacyLayoutStore(parsed);
    if (migration.errors.length) throw new Error(migration.errors.join('\n'));
    const layouts = Object.fromEntries(
        Object.entries(parsed.layouts).map(([name, layout]) => [name, normalizeLayout(layout)])
    );
    return {...EMPTY_STORE, ...parsed, layouts};
}

function parseMonitorArray(value: unknown): RawMonitor[] {
    if (!Array.isArray(value)) throw new Error('Invalid Hyprland monitor snapshot');
    return value.map((item) => {
        if (typeof item !== 'object' || item === null || Array.isArray(item))
            throw new Error('Invalid monitor record');
        return item as RawMonitor;
    });
}

function mirrorSource(raw: RawMonitor, namesById: Map<string, string>): string | null {
    const rawMirror = raw.mirrorOf;
    if (rawMirror === undefined || rawMirror === null || rawMirror === '' || rawMirror === 'none')
        return null;
    const source = namesById.get(String(rawMirror));
    if (!source) throw new Error(`Mirror source is not attached: ${String(rawMirror)}`);
    return source;
}

/** Hyprland only enables 10-bit output as an XRGB/XBGR2101010 scanout format. */
function bitdepthFromFormat(format: unknown): 8 | 10 | undefined {
    if (typeof format !== 'string') return undefined;
    return /2101010$/.test(format) ? 10 : 8;
}

function monitorFromRaw(raw: RawMonitor, enabled: boolean, mirror: string | null): OutputInfo {
    const name = typeof raw.name === 'string' ? raw.name : '';
    if (!name) throw new Error('Hyprland returned a monitor without a connector name');
    const description =
        typeof raw.description === 'string' && raw.description ? raw.description : undefined;
    const x = Number(raw.x ?? 0);
    const y = Number(raw.y ?? 0);
    const width = Number(raw.width ?? 0);
    const height = Number(raw.height ?? 0);
    const scale = Number(raw.scale ?? 1);
    const rawId = Number(raw.id);
    const modes = Array.isArray(raw.availableModes)
        ? raw.availableModes.flatMap((value) => {
              if (typeof value === 'string') {
                  const match = /^(\d+)x(\d+)@([\d.]+)Hz$/.exec(value);
                  if (!match) return [];
                  return [
                      {
                          width: Number(match[1]),
                          height: Number(match[2]),
                          refreshRate: Number(match[3]),
                      },
                  ];
              }
              if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
              const mode = value as RawMode;
              return [
                  {
                      width: Number(mode.width),
                      height: Number(mode.height),
                      refreshRate: Number(mode.refreshRate),
                  },
              ];
          })
        : [];
    const refreshRate = Number(raw.refreshRate);
    const resolution =
        width > 0 && height > 0 && Number.isFinite(refreshRate) && refreshRate > 0
            ? `${width}x${height}@${refreshRate.toFixed(2)}`
            : 'preferred';
    return {
        id: Number.isFinite(rawId) ? rawId : -1,
        name,
        description,
        resolution,
        position: `${x}x${y}`,
        scale: Number.isFinite(scale) && scale > 0 ? scale : 1,
        transform: Number(raw.transform ?? 0),
        vrr: typeof raw.vrr === 'boolean' ? Number(raw.vrr) : null,
        bitdepth: bitdepthFromFormat(raw.currentFormat),
        cm: typeof raw.colorManagementPreset === 'string' ? raw.colorManagementPreset : undefined,
        sdrbrightness: typeof raw.sdrBrightness === 'number' ? raw.sdrBrightness : undefined,
        sdrsaturation: typeof raw.sdrSaturation === 'number' ? raw.sdrSaturation : undefined,
        mirror,
        disabled: !enabled,
        enabled,
        dpms: raw.dpmsStatus !== false,
        width,
        height,
        x,
        y,
        modes,
    };
}

export function parseHyprlandSnapshot(allValue: unknown, activeValue: unknown): DisplaySnapshot {
    // Hyprland's synthetic fallback is not a usable display or part of a saved topology.
    const all = parseMonitorArray(allValue).filter((monitor) => monitor.name !== 'FALLBACK');
    const active = parseMonitorArray(activeValue);
    const activeNames: Record<string, true> = {};
    const namesById = new Map<string, string>();
    for (const monitor of active)
        if (typeof monitor.name === 'string') activeNames[monitor.name] = true;
    for (const monitor of all) {
        const name = typeof monitor.name === 'string' ? monitor.name : '';
        const id = Number(monitor.id);
        if (name && Number.isFinite(id)) namesById.set(String(id), name);
    }
    const attached = all.map((monitor) => {
        const mirror = mirrorSource(monitor, namesById);
        const name = typeof monitor.name === 'string' ? monitor.name : '';
        const enabled =
            typeof monitor.disabled === 'boolean'
                ? !monitor.disabled
                : !!activeNames[name] || mirror !== null;
        return monitorFromRaw(monitor, enabled, mirror);
    });
    return {
        attached,
        active: attached.filter(
            (monitor) => monitor.enabled && monitor.mirror === null && !!activeNames[monitor.name]
        ),
    };
}

const compositorPort = new CompositorPort();

const hyprlandAdapter: DisplayAdapter = {
    async snapshot() {
        const snapshot = await compositorPort.displaySnapshot();
        return parseHyprlandSnapshot(snapshot.all, snapshot.active);
    },
    async keyword(spec) {
        await compositorPort.applyMonitor(spec);
        // Hyprland acknowledges first and reconfigures the output a moment later; reading the
        // displays in between would make a good write look like a failed one.
        for (let attempt = 0; attempt < 40; attempt++) {
            const live = (await this.snapshot()).attached.find(({name}) => name === spec.name);
            if (!live) return;
            const mirrored = spec.disabled || live.mirror === normalizedMirror(spec.mirror);
            if (live.enabled !== spec.disabled && mirrored) return;
            const {promise, resolve} = Promise.withResolvers<void>();
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            });
            await promise;
        }
    },
    async workspace(id, monitor) {
        await compositorPort.applyWorkspaceRule(String(id), monitor);
    },
    async dpms(name, on) {
        await compositorPort.applyDpms(on, name);
    },
    subscribe(changed, reloaded) {
        const hyprland = getHyprland();
        if (!hyprland) return null;
        const ids = [
            hyprland.connect('monitor-added', changed),
            hyprland.connect('monitor-removed', changed),
            hyprland.connect('config-reloaded', reloaded),
        ];
        return () => ids.forEach((id) => hyprland.disconnect(id));
    },
};

function identity(spec: Pick<MonitorSpec, 'name' | 'description'>, attached: OutputInfo[]): string {
    if (
        spec.description &&
        attached.filter((monitor) => monitor.description === spec.description).length === 1
    )
        return `edid:${spec.description}`;
    return `connector:${spec.name}`;
}

function topology(outputs: OutputInfo[]): string {
    return outputs
        .map((output) => identity(output, outputs))
        .sort()
        .join('\n');
}

function sameIdentitySet(specs: MonitorSpec[], outputs: OutputInfo[]): boolean {
    if (specs.length !== outputs.length) return false;
    return (
        specs
            .map((spec) => identity(spec, outputs))
            .sort()
            .join('\n') === topology(outputs)
    );
}

function specFromOutput(output: OutputInfo, disabled = !output.enabled): MonitorSpec {
    return {
        name: output.name,
        description: output.description,
        resolution: output.resolution,
        position: output.position,
        scale: output.scale,
        transform: output.transform,
        vrr: output.vrr,
        bitdepth: output.bitdepth,
        cm: output.cm,
        sdrbrightness: output.sdrbrightness,
        sdrsaturation: output.sdrsaturation,
        disabled,
        mirror: disabled ? null : normalizedMirror(output.mirror),
    };
}

class LayoutWriteFailure extends Error {
    constructor(
        message: string,
        readonly changed: boolean
    ) {
        super(message);
    }
}
type LayoutWriteState = {changed: boolean};

function validateMirrorGraph(specs: MonitorSpec[]): void {
    const byName = new Map<string, MonitorSpec>();
    for (const spec of specs) {
        if (byName.has(spec.name)) throw new Error('Invalid mirror configuration');
        byName.set(spec.name, spec);
    }
    for (const spec of specs) {
        if (spec.disabled || !spec.mirror) continue;
        const source = byName.get(spec.mirror);
        if (!source || source.disabled || source.name === spec.name || source.mirror)
            throw new Error('Invalid mirror configuration');
    }
    if (!specs.some((spec) => !spec.disabled && !spec.mirror))
        throw new Error('Invalid mirror configuration');
}

function isDisplayMode(value: string): value is DisplayMode {
    return (
        value === 'internal-only' ||
        value === 'external-only' ||
        value === 'extend' ||
        value === 'duplicate'
    );
}

function sameLayout(a: Layout | undefined, b: Layout): boolean {
    return (
        !!a &&
        JSON.stringify(normalizeLayout(a).monitors) === JSON.stringify(normalizeLayout(b).monitors)
    );
}

@register
export class LayoutService extends GObject {
    declare readonly $signals: LayoutServiceSignalSignatures;
    private static instance: LayoutService | null = null;
    static get_default(): LayoutService {
        if (!LayoutService.instance) LayoutService.instance = new LayoutService();
        return LayoutService.instance;
    }
    static testReset(): void {
        LayoutService.instance = null;
    }
    #store: LayoutStore;
    #loaded = false;
    #storeValid = true;
    #storePath: string;
    #autoApply: () => boolean;
    #adapter: DisplayAdapter;
    #schedule: (delay: number, callback: () => void | Promise<void>) => number;
    #cancel: (id: number) => void;
    #error: string | null = null;
    #outputs: OutputInfo[] = [];
    #busy: Promise<unknown> = Promise.resolve();
    #seedDefault: string | null = null;
    #topology = '';
    #lastEnabled = new Map<string, MonitorSpec>();
    #disconnectMonitors: (() => void) | null = null;
    #initialized = false;
    #preview: PreviewState | null = null;
    #hotplugTimer: number | null = null;
    #forceReconcile = false;
    #lastWriteAt = 0;

    constructor(options: LayoutServiceOptions = {}) {
        super();
        this.#store = {...EMPTY_STORE, layouts: {}};
        this.#storePath = options.storePath ?? defaultStorePath();
        this.#autoApply = options.autoApply ?? (() => monitorsSettings().autoApply.peek());
        this.#adapter = options.adapter ?? hyprlandAdapter;
        this.#schedule = options.schedule ?? defaultSchedule;
        this.#cancel = options.cancel ?? ((id) => GLib.Source.remove(id));
    }

    @property get names(): string[] {
        return Object.keys(this.#load().layouts).sort();
    }
    @property get current(): string | null {
        return this.#load().current;
    }
    @property get monitors(): OutputInfo[] {
        return this.#outputs;
    }
    @property get autoApply(): boolean {
        return this.#autoApply();
    }
    @property get pending(): number | null {
        return this.#preview?.deadline ?? null;
    }
    @property get error(): string | null {
        return this.#error;
    }
    @property get displayMode(): string {
        return detectDisplayMode(this.#outputs);
    }
    @property get availableDisplayModes(): string[] {
        return getAvailableDisplayModes(this.#outputs);
    }
    @signal modeChooserRequested(): void {}
    @signal externalPreviewRequested(): void {}
    @signal applied(_name: string): void {}
    drawArrangement(cr: Cairo.Context, width: number, height: number, layout: Layout): void {
        let rightEdge = 0;
        const rectangles = layout.monitors.flatMap((spec) => {
            if (spec.disabled || spec.mirror) return [];
            const output = this.#outputs.find((item) => item.name === spec.name);
            if (!output) return [];
            const match = /^(-?\d+)x(-?\d+)$/.exec(spec.position);
            const size = logicalMonitorSize(spec, output);
            const x = spec.position === 'auto-right' ? rightEdge : Number(match?.[1] ?? output.x);
            const y = spec.position === 'auto-right' ? 0 : Number(match?.[2] ?? output.y);
            rightEdge = Math.max(rightEdge, x + size.width);
            return [{output, x, y, width: size.width, height: size.height}];
        });
        if (!rectangles.length) return;
        const left = Math.min(...rectangles.map((rectangle) => rectangle.x));
        const top = Math.min(...rectangles.map((rectangle) => rectangle.y));
        const right = Math.max(...rectangles.map((rectangle) => rectangle.x + rectangle.width));
        const bottom = Math.max(...rectangles.map((rectangle) => rectangle.y + rectangle.height));
        const scale = Math.min(
            (width - 24) / Math.max(1, right - left),
            (height - 24) / Math.max(1, bottom - top)
        );
        for (const rectangle of rectangles) {
            cr.setSourceRGB(0.22, 0.42, 0.65);
            cr.rectangle(
                12 + (rectangle.x - left) * scale,
                12 + (rectangle.y - top) * scale,
                rectangle.width * scale,
                rectangle.height * scale
            );
            cr.fillPreserve();
            cr.setSourceRGB(0.8, 0.85, 0.95);
            cr.stroke();
            cr.moveTo(18 + (rectangle.x - left) * scale, 30 + (rectangle.y - top) * scale);
            cr.showText(rectangle.output.name);
        }
    }
    registerCommands(app: Gio.Application): void {
        const nextAction = Gio.SimpleAction.new('display-next', null);
        nextAction.connect('activate', () => {
            void this.next().then((applied) => {
                if (applied) this.externalPreviewRequested();
            });
        });
        app.add_action(nextAction);

        const modeAction = Gio.SimpleAction.new('display-mode', GLib.VariantType.new('s'));
        modeAction.connect('activate', (_action, parameter) => {
            const mode = parameter?.get_string()[0];
            if (!mode) return;
            void this.#previewMode(mode as DisplayMode).then(({applied, previewed}) => {
                if (!applied) return;
                ShellState.get_default().qsOpen = true;
                if (previewed) this.externalPreviewRequested();
            });
        });
        app.add_action(modeAction);

        const chooserAction = Gio.SimpleAction.new('display-mode-chooser', null);
        chooserAction.connect('activate', () => this.openModeChooser());
        app.add_action(chooserAction);

        const internalAction = Gio.SimpleAction.new('display-toggle-internal', null);
        internalAction.connect('activate', () => {
            void this.toggleInternal().then((applied) => {
                if (applied) this.externalPreviewRequested();
            });
        });
        app.add_action(internalAction);
    }
    @signal storeChanged(): void {}

    init(): void {
        if (this.#initialized) return;
        this.#initialized = true;
        void this.#reconcile(true);
    }

    async dispose(): Promise<void> {
        this.#disarmPreview();
        if (this.#hotplugTimer !== null) this.#cancel(this.#hotplugTimer);
        this.#hotplugTimer = null;
        this.#disconnectMonitors?.();
        this.#disconnectMonitors = null;
        this.#initialized = false;
        await this.#enqueue(async () => {
            // Nothing will roll back later, so a failed revert must not leave a dangling preview.
            await this.#revertPreview(false);
            this.#clearPreview();
        });
    }

    #enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.#busy.then(operation, operation);
        this.#busy = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    }

    #setError(error: unknown): void {
        this.#error = error instanceof Error ? error.message : String(error);
        this.notify('error');
        logger.error('layouts', this.#error);
    }
    #clearError(): void {
        if (!this.#storeValid || this.#error === null) return;
        this.#error = null;
        this.notify('error');
    }
    #publishOutputs(outputs: OutputInfo[]): void {
        for (const [name, cached] of this.#lastEnabled)
            if (
                !outputs.some(
                    (output) => output.name === name && output.description === cached.description
                )
            )
                this.#lastEnabled.delete(name);
        this.#outputs = outputs;
        this.notify('monitors');
        this.notify('display-mode');
        this.notify('available-display-modes');
        this.notify('current');
    }

    #load(): LayoutStore {
        if (this.#loaded) return this.#store;
        try {
            const config: unknown = JSON.parse(readFile(this.#storePath));
            if (typeof config !== 'object' || config === null || Array.isArray(config))
                throw new Error('Invalid compositor config');
            if (!('version' in config) || config.version !== 1)
                throw new Error('Invalid compositor config version');
            if (!('layouts' in config)) this.#store = {...EMPTY_STORE, layouts: {}};
            else {
                const layouts = config.layouts;
                if (
                    typeof layouts === 'object' &&
                    layouts !== null &&
                    !Array.isArray(layouts) &&
                    'layouts' in layouts
                ) {
                    this.#store = parseStore({
                        version: 1,
                        current: 'current' in layouts ? layouts.current : null,
                        layouts: layouts.layouts,
                    });
                } else this.#store = parseStore(config);
            }
        } catch (error) {
            if (missingFile(error)) this.#seed();
            else {
                this.#storeValid = false;
                this.#setError(error);
            }
        }
        this.#loaded = true;
        return this.#store;
    }

    #seed(): void {
        try {
            const seed: unknown = JSON.parse(readFile(configPaths().seed));
            if (typeof seed !== 'object' || seed === null || Array.isArray(seed))
                throw new Error('Invalid compositor seed');
            if (!('layouts' in seed)) throw new Error('Missing layouts in compositor seed');
            const profiles = seed.layouts;
            if (
                typeof profiles !== 'object' ||
                profiles === null ||
                Array.isArray(profiles) ||
                !('layouts' in profiles)
            )
                throw new Error('Invalid layouts in compositor seed');
            const initial = parseStore({
                version: 1,
                current: 'current' in profiles ? profiles.current : null,
                layouts: profiles.layouts,
            });
            this.#seedDefault = initial.current;
            this.#store = initial;
            if (!this.#persist()) this.#store = {...EMPTY_STORE, layouts: {}};
        } catch (error) {
            if (!missingFile(error)) this.#setError(error);
        }
    }

    #persist(): boolean {
        if (!this.#storeValid) return false;
        try {
            let config: Record<string, unknown> = {version: 1};
            try {
                const parsed: unknown = JSON.parse(readFile(this.#storePath));
                if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
                    throw new Error('Invalid compositor config');
                if (!('version' in parsed) || parsed.version !== 1)
                    throw new Error('Invalid compositor config version');
                config = Object.fromEntries(Object.entries(parsed));
            } catch (error) {
                if (!missingFile(error)) throw error;
            }
            config.layouts = {current: this.#store.current, layouts: this.#store.layouts};
            writeFile(this.#storePath, JSON.stringify(config, null, 2));
            return true;
        } catch (error) {
            this.#setError(error);
            return false;
        }
    }

    #scheduleReconcile(force = false): void {
        this.#forceReconcile ||= force;
        if (this.#hotplugTimer !== null) this.#cancel(this.#hotplugTimer);
        this.#hotplugTimer = this.#schedule(500, () => {
            this.#hotplugTimer = null;
            const forced = this.#forceReconcile;
            this.#forceReconcile = false;
            void this.#reconcile(forced);
        });
    }

    /** Re-read displays; `force` re-applies the matching layout even without a topology change. */
    async reconcileNow(force = false): Promise<void> {
        await this.#reconcile(force);
    }
    async #reconcile(startup: boolean): Promise<void> {
        await this.#enqueue(async () => {
            let snapshot: DisplaySnapshot;
            try {
                if (this.#initialized && !this.#disconnectMonitors && this.#adapter.subscribe) {
                    this.#disconnectMonitors = this.#adapter.subscribe(
                        () => this.#scheduleReconcile(),
                        () => {
                            // Config reloads discard runtime Lua monitor rules.
                            const sinceWrite = GLib.get_monotonic_time() - this.#lastWriteAt;
                            if (sinceWrite < RELOAD_ECHO_WINDOW_US) return;
                            this.#scheduleReconcile(true);
                        }
                    );
                    if (!this.#disconnectMonitors) this.#scheduleReconcile();
                }
                snapshot = await this.#adapter.snapshot();
            } catch (error) {
                this.#setError(error);
                if (this.#initialized && !this.#disconnectMonitors && this.#adapter.subscribe)
                    this.#scheduleReconcile();
                return;
            }
            await this.#reconcileSnapshot(startup, snapshot);
        });
    }

    async #reconcileSnapshot(startup: boolean, snapshot: DisplaySnapshot): Promise<void> {
        const changed = this.#topology !== topology(snapshot.attached);
        this.#topology = topology(snapshot.attached);
        this.#publishOutputs(snapshot.attached);
        if (changed) this.#clearError();
        const preview = this.#preview;
        if (preview && changed) this.#clearPreview();
        else if (preview) {
            if (!startup) return;
            try {
                const after = await this.#writeLayout(preview.layout, snapshot);
                this.#publishOutputs(after.attached);
                this.#clearError();
            } catch (error) {
                this.#setError(error);
            }
            return;
        }
        if (!snapshot.active.some((monitor) => monitor.enabled && !monitor.mirror)) {
            const recovery = [...snapshot.attached].sort(
                (a, b) =>
                    Number(/^eDP-/.test(b.name)) - Number(/^eDP-/.test(a.name)) ||
                    a.name.localeCompare(b.name)
            )[0];
            if (!recovery) {
                this.#setError(new Error('No active display and no attached output to recover'));
                return;
            }
            try {
                await this.#adapter.keyword({
                    ...specFromOutput(recovery, false),
                    resolution: 'preferred',
                    position: 'auto',
                    scale: 1,
                    transform: 0,
                    vrr: null,
                    mirror: null,
                });
                const recovered = await this.#adapter.snapshot();
                this.#publishOutputs(recovered.attached);
                if (
                    !recovered.active.some(
                        (monitor) =>
                            monitor.name === recovery.name &&
                            monitor.enabled &&
                            monitor.mirror === null
                    )
                )
                    throw new Error('Display recovery did not activate the selected output');
                this.#clearError();
            } catch (error) {
                this.#setError(error);
                sendNotification('Display recovery failed', String(error), 'dialog-error-symbolic');
            }
            return;
        }
        if ((!startup && !changed) || !this.#autoApply()) return;
        const matches = Object.entries(this.#load().layouts).filter(
            ([, layout]) =>
                layout.auto !== false && sameIdentitySet(layout.monitors, snapshot.attached)
        );
        const selected =
            matches.find(([name]) => name === this.#store.current) ??
            matches.find(([name]) => name === this.#seedDefault) ??
            matches.sort(([a], [b]) => a.localeCompare(b))[0];
        if (selected) {
            await this.#applyCommitted(selected[0], selected[1], snapshot);
            return;
        }
        const remembered = this.#rememberedLayout(snapshot.attached);
        if (remembered) await this.#applyRemembered(remembered, snapshot);
    }

    /**
     * Layout for a topology no saved layout covers (e.g. one monitor of a
     * multi-monitor desk): each attached display keeps the mode, scale,
     * rotation and VRR it has in the saved layouts, preferring the current
     * layout, and enabled displays are arranged left to right. Returns null
     * when no attached display appears in any saved layout.
     */
    #rememberedLayout(attached: OutputInfo[]): Layout | null {
        const store = this.#load();
        const layouts = Object.entries(store.layouts)
            .filter(([, layout]) => layout.auto !== false)
            .sort(
                ([a], [b]) =>
                    Number(b === store.current) - Number(a === store.current) || a.localeCompare(b)
            )
            .map(([, layout]) => layout);
        let known = false;
        let placed = 0;
        const monitors = attached.map((output): MonitorSpec => {
            if (!output.enabled) return specFromOutput(output, true);
            const position = placed++ === 0 ? '0x0' : 'auto-right';
            const saved = layouts
                .flatMap((layout) => layout.monitors)
                .find(
                    (spec) =>
                        !spec.disabled &&
                        !spec.mirror &&
                        (spec.description && output.description
                            ? spec.description === output.description
                            : spec.name === output.name)
                );
            if (!saved) return {...specFromOutput(output, false), position, mirror: null};
            known = true;
            return {
                ...specFromOutput(output, false),
                resolution: saved.resolution,
                scale: saved.scale,
                transform: saved.transform,
                vrr: saved.vrr,
                bitdepth: saved.bitdepth ?? output.bitdepth,
                cm: saved.cm ?? output.cm,
                sdrbrightness: saved.sdrbrightness ?? output.sdrbrightness,
                sdrsaturation: saved.sdrsaturation ?? output.sdrsaturation,
                position,
                mirror: null,
            };
        });
        if (!known) return null;
        return resolveAutoRightPositions({monitors, workspaces: {}}, attached);
    }

    /** Write a derived layout without making it the current saved layout. */
    async #applyRemembered(layout: Layout, before: DisplaySnapshot): Promise<void> {
        try {
            const after = await this.#writeLayout(layout, before);
            this.#publishOutputs(after.attached);
            this.#clearError();
        } catch (error) {
            this.#setError(error);
            if (error instanceof LayoutWriteFailure && error.changed)
                await this.#restoreSnapshot(before, null);
        }
    }

    /** Start rolling back to `before` unless confirmed within the preview window. */
    #beginPreview(
        before: DisplaySnapshot,
        originalLayout: Layout | null,
        originalName: string | null,
        layout: Layout,
        name: string | null
    ): void {
        this.#preview = {
            before,
            originalLayout,
            originalName,
            layout,
            name,
            deadline: 0,
            timer: null,
            generation: 0,
        };
        this.#armPreview();
    }

    /** Swap the shown layout; the rollback baseline stays the one `#beginPreview` captured. */
    #replacePreview(layout: Layout, name: string | null): void {
        const preview = this.#preview;
        if (!preview) return;
        preview.layout = layout;
        preview.name = name;
        this.#armPreview();
    }

    /** Stop the timer and invalidate any callback already queued for it. */
    #disarmPreview(): void {
        const preview = this.#preview;
        if (!preview) return;
        preview.generation++;
        if (preview.timer !== null) this.#cancel(preview.timer);
        preview.timer = null;
    }

    #clearPreview(): void {
        if (!this.#preview) return;
        this.#disarmPreview();
        this.#preview = null;
        this.notify('pending');
    }

    #armPreview(): void {
        const preview = this.#preview;
        if (!preview) return;
        this.#disarmPreview();
        const generation = preview.generation;
        preview.deadline = Date.now() + PREVIEW_TIMEOUT_MS;
        this.notify('pending');
        preview.timer = this.#schedule(PREVIEW_TIMEOUT_MS, () => {
            // The source is already removed, even when its queued work has not started.
            if (preview.generation === generation) preview.timer = null;
            return this.#enqueue(async () => {
                if (this.#preview !== preview || preview.generation !== generation) return;
                await this.#revertPreview();
            });
        });
    }

    #resolve(spec: MonitorSpec, outputs: OutputInfo[]): OutputInfo | null {
        if (spec.description) {
            const matches = outputs.filter((monitor) => monitor.description === spec.description);
            if (matches.length === 1) return matches[0];
            if (matches.length > 1) {
                const connector = matches.find((monitor) => monitor.name === spec.name);
                if (connector) return connector;
                throw new Error(`Ambiguous display description: ${spec.description}`);
            }
        }
        return outputs.find((monitor) => monitor.name === spec.name) ?? null;
    }

    #resolvedSpec(spec: MonitorSpec, outputs: OutputInfo[]): MonitorSpec {
        const output = this.#resolve(spec, outputs);
        if (!output) throw new Error(`Display is not attached: ${spec.name}`);
        return {
            ...spec,
            name: output.name,
            description: output.description,
            mirror: spec.disabled ? null : normalizedMirror(spec.mirror),
        };
    }

    #validatedSpecs(layout: Layout, before: DisplaySnapshot): MonitorSpec[] {
        const attachedNames = new Set(before.attached.map((output) => output.name));
        if (attachedNames.size !== before.attached.length)
            throw new Error('Invalid mirror configuration');
        const profileNames = new Map<string, MonitorSpec>();
        const resolvedNames = new Set<string>();
        const specs = layout.monitors.map((monitor) => {
            if (profileNames.has(monitor.name)) throw new Error('Invalid mirror configuration');
            const resolved = this.#resolvedSpec(monitor, before.attached);
            if (resolvedNames.has(resolved.name)) throw new Error('Invalid mirror configuration');
            profileNames.set(monitor.name, resolved);
            resolvedNames.add(resolved.name);
            return resolved;
        });
        for (const [index, monitor] of layout.monitors.entries()) {
            const reference = normalizedMirror(monitor.mirror);
            if (!reference || specs[index].disabled) continue;
            const source = profileNames.get(reference);
            if (!source) throw new Error('Invalid mirror configuration');
            specs[index].mirror = source.name;
        }
        if (!specs.some((monitor) => !monitor.disabled))
            throw new Error('A layout must enable at least one attached display');
        const all = [
            ...specs,
            ...before.attached
                .filter((monitor) => !resolvedNames.has(monitor.name))
                .map((monitor) => specFromOutput(monitor, true)),
        ];
        validateMirrorGraph(all);
        return all;
    }

    #sameTopology(a: OutputInfo[], b: OutputInfo[]): boolean {
        return topology(a) === topology(b);
    }

    async #configureIndependent(
        specs: MonitorSpec[],
        before: DisplaySnapshot,
        state: LayoutWriteState
    ): Promise<void> {
        for (const spec of specs) {
            state.changed = true;
            await this.#adapter.keyword(spec);
        }
        const snapshot = await this.#adapter.snapshot();
        if (!this.#sameTopology(before.attached, snapshot.attached))
            throw new Error('Attached displays changed while applying layout');
        if (
            !specs.every((spec) =>
                snapshot.active.some(
                    (output) =>
                        output.name === spec.name && output.enabled && output.mirror === null
                )
            )
        )
            throw new Error('Layout left no active display');
    }

    async #configureMirrorsAndDisabled(
        specs: MonitorSpec[],
        mirrors: MonitorSpec[],
        beforeByName: Map<string, OutputInfo>,
        state: LayoutWriteState
    ): Promise<DisplaySnapshot> {
        for (const spec of mirrors) {
            state.changed = true;
            await this.#adapter.keyword(spec);
        }
        for (const spec of specs) {
            if (!spec.disabled || !beforeByName.get(spec.name)?.enabled) continue;
            state.changed = true;
            await this.#adapter.keyword(spec);
        }
        return this.#adapter.snapshot();
    }

    #verifyWrittenLayout(
        before: DisplaySnapshot,
        snapshot: DisplaySnapshot,
        specs: MonitorSpec[],
        independent: MonitorSpec[]
    ): void {
        if (!this.#sameTopology(before.attached, snapshot.attached))
            throw new Error('Attached displays changed while applying layout');
        const liveByName = new Map(snapshot.attached.map((output) => [output.name, output]));
        for (const expected of specs) {
            const live = liveByName.get(expected.name);
            if (!live || live.enabled === expected.disabled)
                throw new Error('Invalid mirror configuration');
            if (
                !expected.disabled &&
                normalizedMirror(live.mirror) !== normalizedMirror(expected.mirror)
            )
                throw new Error('Invalid mirror configuration');
        }
        const activeNames = snapshot.active
            .filter((output) => output.enabled && !output.mirror)
            .map((output) => output.name)
            .sort();
        const expectedActiveNames = independent.map((spec) => spec.name).sort();
        if (JSON.stringify(activeNames) !== JSON.stringify(expectedActiveNames))
            throw new Error('Layout left no active display');
    }

    async #assignWorkspaces(layout: Layout, independent: MonitorSpec[]): Promise<void> {
        for (const [workspaceId, monitorName] of Object.entries(layout.workspaces)) {
            const monitor = independent.find((spec) => spec.name === monitorName);
            const id = Number(workspaceId);
            if (monitor && Number.isInteger(id) && id > 0)
                await this.#adapter.workspace(id, monitor.name);
        }
    }

    async #writeLayout(layout: Layout, before: DisplaySnapshot): Promise<DisplaySnapshot> {
        let specs: MonitorSpec[];
        try {
            specs = this.#validatedSpecs(layout, before);
        } catch (error) {
            throw new LayoutWriteFailure(
                error instanceof Error ? error.message : String(error),
                false
            );
        }
        const independent = specs.filter((spec) => !spec.disabled && !spec.mirror);
        const mirrors = specs.filter((spec) => !spec.disabled && !!spec.mirror);
        const beforeByName = new Map(before.attached.map((output) => [output.name, output]));
        const state: LayoutWriteState = {changed: false};
        try {
            for (const output of before.attached)
                if (output.enabled)
                    this.#lastEnabled.set(output.name, specFromOutput(output, false));
            await this.#configureIndependent(independent, before, state);
            const snapshot = await this.#configureMirrorsAndDisabled(
                specs,
                mirrors,
                beforeByName,
                state
            );
            this.#verifyWrittenLayout(before, snapshot, specs, independent);
            await this.#assignWorkspaces(layout, independent);
            return snapshot;
        } catch (error) {
            if (error instanceof LayoutWriteFailure) throw error;
            throw new LayoutWriteFailure(
                error instanceof Error ? error.message : String(error),
                state.changed
            );
        } finally {
            this.#lastWriteAt = GLib.get_monotonic_time();
        }
    }

    async #restoreSnapshot(
        before: DisplaySnapshot,
        previous: Layout | null,
        current?: DisplaySnapshot
    ): Promise<boolean> {
        try {
            const now = current ?? (await this.#adapter.snapshot());
            if (!this.#sameTopology(before.attached, now.attached))
                throw new Error('Attached displays changed while restoring layout');
            // Hyprland returns workspaces to a display that comes back. Rules for where they were
            // would outlive the rollback and keep every one of them bound to that display.
            const rollback: Layout = {
                monitors: before.attached.map((monitor) =>
                    specFromOutput(monitor, !monitor.enabled)
                ),
                workspaces: previous?.workspaces ?? {},
            };
            const restored = await this.#writeLayout(rollback, now);
            this.#publishOutputs(restored.attached);
            return true;
        } catch (error) {
            this.#setError(error);
            return false;
        }
    }

    async #applyCommitted(
        name: string,
        layout: Layout,
        original?: DisplaySnapshot
    ): Promise<boolean> {
        const before = original ?? (await this.#snapshotOrError());
        if (!before) return false;
        const currentName = this.#load().current;
        const previous = currentName ? (this.get(currentName) ?? null) : null;
        try {
            const after = await this.#writeLayout(layout, before);
            this.#publishOutputs(after.attached);
            this.#store.current = name;
            if (!this.#persist()) throw new Error(this.#error ?? 'Unable to save display layout');
            if (this.#preview) this.#clearPreview();
            this.#clearError();
            this.notify('current');
            this.applied(name);
            return true;
        } catch (error) {
            this.#setError(error);
            const restored =
                (error instanceof LayoutWriteFailure && !error.changed) ||
                (await this.#restoreSnapshot(before, previous));
            this.#store.current = restored ? currentName : null;
            this.notify('current');
            return false;
        }
    }

    get(name: string): Layout | null {
        const layouts = this.#load().layouts;
        return Object.hasOwn(layouts, name) ? layouts[name] : null;
    }

    save(name: string, layout?: Layout): boolean {
        this.#load();
        if (!this.#storeValid) return false;
        const key = name.trim();
        if (!key) return false;
        const next = normalizeLayout(layout ?? this.captureLayout());
        if (!next.monitors.length) return false;
        const previous = this.#store.layouts;
        this.#store.layouts = {...previous, [key]: next};
        if (!this.#persist()) {
            this.#store.layouts = previous;
            return false;
        }
        this.notify('names');
        this.#clearError();
        this.storeChanged();
        return true;
    }

    remove(name: string): boolean {
        if (!Object.hasOwn(this.#load().layouts, name)) return false;
        const previous = this.#store.layouts[name];
        const previousCurrent = this.#store.current;
        delete this.#store.layouts[name];
        if (previousCurrent === name) this.#store.current = null;
        if (!this.#persist()) {
            Object.defineProperty(this.#store.layouts, name, {
                value: previous,
                enumerable: true,
                configurable: true,
                writable: true,
            });
            this.#store.current = previousCurrent;
            return false;
        }
        this.#clearError();
        if (previousCurrent === name) this.notify('current');
        this.notify('names');
        this.storeChanged();
        return true;
    }

    captureLayout(): Layout {
        return {
            monitors: this.#outputs.map((monitor) => specFromOutput(monitor, !monitor.enabled)),
            workspaces: {},
        };
    }

    async apply(name: string): Promise<boolean> {
        const layout = this.get(name);
        if (!layout) return false;
        return this.#enqueue(() => this.#applyCommitted(name, layout));
    }

    #layoutFromSnapshot(snapshot: DisplaySnapshot): Layout {
        return {
            monitors: snapshot.attached.map((output) => specFromOutput(output)),
            workspaces: {},
        };
    }

    #modeInputs(snapshot: DisplaySnapshot): OutputInfo[] {
        return snapshot.attached.map((output) => {
            if (output.enabled) return output;
            const cached = this.#lastEnabled.get(output.name);
            if (!cached || cached.description !== output.description) return output;
            return {
                ...output,
                ...cached,
                name: output.name,
                description: output.description,
                id: output.id,
                enabled: false,
                disabled: true,
            };
        });
    }

    #toggleLayout(snapshot: DisplaySnapshot, name: string, enabled: boolean): Layout | null {
        const output = snapshot.attached.find((monitor) => monitor.name === name);
        if (!output) {
            this.#setError(`Display is not attached: ${name}`);
            return null;
        }
        let layout = this.#layoutFromSnapshot(snapshot);
        if (enabled && !output.enabled) {
            const cached = this.#lastEnabled.get(name);
            const noUsableMode =
                output.resolution === 'preferred' && !(output.width > 0 && output.height > 0);
            let replacement: MonitorSpec | null = null;
            if (cached && cached.description === output.description) {
                replacement = {
                    ...specFromOutput(output, true),
                    ...cached,
                    name: output.name,
                    description: output.description,
                    disabled: true,
                };
            } else if (noUsableMode) {
                replacement = {
                    ...specFromOutput(output, true),
                    resolution: 'preferred',
                    position: 'auto-right',
                    scale: 1,
                    transform: 0,
                    vrr: null,
                    mirror: null,
                };
            }
            if (replacement) {
                layout = {
                    ...layout,
                    monitors: layout.monitors.map((monitor) =>
                        monitor.name === name ? replacement : monitor
                    ),
                };
            }
        }
        const toggled = setLayoutOutputEnabled(layout, name, enabled);
        if (!toggled) {
            const current = layout.monitors.find((monitor) => monitor.name === name);
            const independent = layout.monitors.filter(
                (monitor) => !monitor.disabled && !monitor.mirror
            );
            const hasDependents = layout.monitors.some(
                (monitor) => !monitor.disabled && monitor.mirror === name
            );
            if (
                !enabled &&
                current &&
                !current.disabled &&
                !current.mirror &&
                independent.length === 1 &&
                !hasDependents
            )
                this.#setError('Cannot disable the last enabled display');
            else this.#setError('Invalid mirror configuration');
            return null;
        }
        return enabled ? this.#placeNonOverlapping(toggled, name, snapshot) : toggled;
    }

    #placeNonOverlapping(layout: Layout, name: string, snapshot: DisplaySnapshot): Layout {
        const target = layout.monitors.find((monitor) => monitor.name === name);
        const output = snapshot.attached.find((monitor) => monitor.name === name);
        if (
            !target ||
            !output ||
            target.disabled ||
            target.mirror ||
            target.position === 'auto-right'
        )
            return layout;
        const position = /^(-?\d+)x(-?\d+)$/.exec(target.position);
        const x = Number(position?.[1] ?? output.x);
        const y = Number(position?.[2] ?? output.y);
        const size = logicalMonitorSize(target, output);
        for (const other of layout.monitors) {
            if (other.name === name || other.disabled || other.mirror) continue;
            const otherOutput = snapshot.attached.find((monitor) => monitor.name === other.name);
            if (!otherOutput) continue;
            const otherPosition = /^(-?\d+)x(-?\d+)$/.exec(other.position);
            const otherX = Number(otherPosition?.[1] ?? otherOutput.x);
            const otherY = Number(otherPosition?.[2] ?? otherOutput.y);
            const otherSize = logicalMonitorSize(other, otherOutput);
            if (
                x < otherX + otherSize.width &&
                x + size.width > otherX &&
                y < otherY + otherSize.height &&
                y + size.height > otherY
            )
                return {
                    ...layout,
                    monitors: layout.monitors.map((monitor) =>
                        monitor.name === name ? {...monitor, position: 'auto-right'} : monitor
                    ),
                };
        }
        return layout;
    }

    async #snapshotOrError(): Promise<DisplaySnapshot | null> {
        try {
            return await this.#adapter.snapshot();
        } catch (error) {
            this.#setError(error);
            return null;
        }
    }

    async setEnabled(name: string, enabled: boolean): Promise<boolean> {
        return this.#enqueue(async () => {
            const before = await this.#snapshotOrError();
            if (!before) return false;
            const output = before.attached.find((monitor) => monitor.name === name);
            if (!output) {
                this.#setError(`Display is not attached: ${name}`);
                return false;
            }
            if (output.enabled === enabled) {
                this.#publishOutputs(before.attached);
                this.#clearError();
                return true;
            }
            const layout = this.#toggleLayout(before, name, enabled);
            if (!layout) return false;
            return this.#previewLayout(layout, before);
        });
    }

    #modeOutputMatches(layout: Layout, outputs: Map<string, OutputInfo>): boolean {
        return layout.monitors.every((spec) => {
            const output = outputs.get(spec.name);
            return (
                !!output &&
                output.enabled !== spec.disabled &&
                (spec.disabled || (output.mirror ?? null) === (spec.mirror ?? null))
            );
        });
    }

    #modeArrangementMatches(layout: Layout, outputs: Map<string, OutputInfo>): boolean {
        let rightEdge = 0;
        for (const spec of layout.monitors) {
            if (spec.disabled || spec.mirror) continue;
            const output = outputs.get(spec.name);
            if (!output) return false;
            const position = /^(-?\d+)x(-?\d+)$/.exec(spec.position);
            const x =
                spec.position === 'auto-right' ? rightEdge : Number(position?.[1] ?? output.x);
            const y = spec.position === 'auto-right' ? 0 : Number(position?.[2] ?? output.y);
            if (output.x !== x || output.y !== y) return false;
            rightEdge = Math.max(rightEdge, x + logicalMonitorSize(spec, output).width);
        }
        return true;
    }

    #modeMatches(layout: Layout, snapshot: DisplaySnapshot): boolean {
        if (layout.monitors.length !== snapshot.attached.length) return false;
        const outputs = new Map(snapshot.attached.map((output) => [output.name, output]));
        return (
            this.#modeOutputMatches(layout, outputs) &&
            this.#modeArrangementMatches(layout, outputs)
        );
    }

    #unavailableModeError(mode: string, outputs: OutputInfo[]): string {
        if (
            mode !== 'internal-only' &&
            mode !== 'external-only' &&
            mode !== 'extend' &&
            mode !== 'duplicate'
        )
            return `Unknown display mode: ${mode}`;
        const hasPanel = outputs.some((output) => /^eDP-/.test(output.name));
        const hasExternal = outputs.some((output) => !/^eDP-/.test(output.name));
        if (mode === 'internal-only' && !hasPanel) return 'No internal display is attached';
        if (mode === 'external-only') {
            if (!hasExternal) return 'No external displays are attached';
            if (!hasPanel) return 'No internal display is attached';
        }
        if (mode === 'duplicate' && outputs.length < 2)
            return 'Duplicate needs at least two attached displays';
        if (mode === 'extend' && outputs.length < 2)
            return 'Extend needs at least two attached displays';
        return `Display mode is unavailable: ${mode}`;
    }

    async #previewMode(mode: DisplayMode): Promise<{applied: boolean; previewed: boolean}> {
        return this.#enqueue(async () => {
            this.#load();
            const before = await this.#snapshotOrError();
            if (!before) return {applied: false, previewed: false};
            const modeName = String(mode);
            if (!isDisplayMode(modeName)) {
                this.#setError(this.#unavailableModeError(modeName, before.attached));
                return {applied: false, previewed: false};
            }
            const layout = buildDisplayMode(modeName, this.#modeInputs(before));
            if (!layout) {
                this.#setError(this.#unavailableModeError(modeName, before.attached));
                return {applied: false, previewed: false};
            }
            if (this.#modeMatches(layout, before)) {
                this.#publishOutputs(before.attached);
                this.#clearError();
                return {applied: true, previewed: false};
            }
            const applied = await this.#previewLayout(layout, before);
            return {applied, previewed: applied};
        });
    }

    async previewMode(mode: DisplayMode): Promise<boolean> {
        return (await this.#previewMode(mode)).applied;
    }

    openModeChooser(): void {
        ShellState.get_default().qsOpen = true;
        this.modeChooserRequested();
    }

    async toggleInternal(): Promise<boolean> {
        return this.#enqueue(async () => {
            const before = await this.#snapshotOrError();
            if (!before) return false;
            const panel = before.attached
                .filter((output) => /^eDP-/.test(output.name))
                .sort((a, b) => a.name.localeCompare(b.name))[0];
            if (!panel) {
                this.#setError('No internal display is attached');
                return false;
            }
            const enabled = !panel.enabled;
            const layout = this.#toggleLayout(before, panel.name, enabled);
            if (!layout) return false;
            const applied = await this.#previewLayout(layout, before);
            if (applied) ShellState.get_default().qsOpen = true;
            return applied;
        });
    }

    async setDpms(name: string, on: boolean): Promise<boolean> {
        return this.#enqueue(async () => {
            try {
                const before = await this.#adapter.snapshot();
                const target = before.attached.find((monitor) => monitor.name === name);
                if (!target?.enabled) throw new Error(`Display is not enabled: ${name}`);
                await this.#adapter.dpms(name, on);
                const snapshot = await this.#adapter.snapshot();
                this.#publishOutputs(snapshot.attached);
                const actual = snapshot.attached.find((monitor) => monitor.name === name);
                if (!actual?.enabled || actual.dpms !== on)
                    throw new Error('Display power change was not applied');
                this.#clearError();
                return true;
            } catch (error) {
                this.#setError(error);
                return false;
            }
        });
    }

    async preview(layout: Layout): Promise<boolean> {
        return this.#enqueue(async () => {
            this.#load();
            const before = await this.#snapshotOrError();
            if (!before) return false;
            return this.#previewLayout(layout, before);
        });
    }

    async #previewLayout(
        layout: Layout,
        before: DisplaySnapshot,
        name: string | null = null
    ): Promise<boolean> {
        this.#load();
        const active = this.#preview;
        const previousName = active ? active.originalName : this.#store.current;
        let previousLayout: Layout | null = null;
        if (active) previousLayout = active.originalLayout;
        else if (previousName) previousLayout = this.get(previousName);
        const immediateLayout = active ? active.layout : previousLayout;
        const show = (shown: Layout, shownName: string | null): void => {
            if (this.#preview) this.#replacePreview(shown, shownName);
            else this.#beginPreview(before, previousLayout, previousName, shown, shownName);
        };
        try {
            const after = await this.#writeLayout(layout, before);
            this.#publishOutputs(after.attached);
            this.#topology = topology(after.attached);
            const shownName =
                name ??
                this.names.find((candidate) =>
                    sameLayout(this.#store.layouts[candidate], layout)
                ) ??
                null;
            this.#store.current = null;
            this.notify('current');
            show(normalizeLayout(layout), shownName);
            this.#clearError();
            return true;
        } catch (error) {
            if (
                error instanceof LayoutWriteFailure &&
                error.changed &&
                !(await this.#restoreSnapshot(before, immediateLayout))
            ) {
                this.#store.current = null;
                this.notify('current');
                show(this.#layoutFromSnapshot(before), null);
            }
            this.#setError(error);
            return false;
        }
    }

    async confirm(): Promise<boolean> {
        return this.#enqueue(async () => {
            const preview = this.#preview;
            if (!preview) return false;
            this.#load();
            const currentName = this.#store.current;
            try {
                const snapshot = await this.#snapshotOrError();
                if (!snapshot) return false;
                if (!this.#sameTopology(preview.before.attached, snapshot.attached)) {
                    this.#clearPreview();
                    await this.#reconcileSnapshot(false, snapshot);
                    return false;
                }
                this.#publishOutputs(snapshot.attached);
                const live = this.captureLayout();
                this.#store.current =
                    this.names.find((name) => sameLayout(this.#store.layouts[name], live)) ?? null;
                if (!this.#persist()) {
                    this.#store.current = currentName;
                    if (!this.#error) this.#setError('Unable to save display layout');
                    this.notify('current');
                    return false;
                }
                this.#clearPreview();
                this.#clearError();
                this.notify('current');
                return true;
            } catch (error) {
                this.#store.current = currentName;
                this.#setError(error);
                this.notify('current');
                return false;
            }
        });
    }

    async #revertPreview(retry = true): Promise<boolean> {
        const preview = this.#preview;
        if (!preview) return true;
        const now = await this.#snapshotOrError();
        if (!now) {
            if (retry) this.#armPreview();
            return false;
        }
        if (!this.#sameTopology(preview.before.attached, now.attached)) {
            this.#clearPreview();
            await this.#reconcileSnapshot(false, now);
            return false;
        }
        if (!(await this.#restoreSnapshot(preview.before, preview.originalLayout, now))) {
            if (retry) this.#armPreview();
            return false;
        }
        this.#store.current =
            preview.originalName !== null && this.get(preview.originalName)
                ? preview.originalName
                : null;
        this.#clearPreview();
        this.#clearError();
        this.notify('current');
        return true;
    }

    async revert(): Promise<void> {
        await this.#enqueue(() => this.#revertPreview());
    }

    async next(): Promise<boolean> {
        return this.#enqueue(async () => {
            const snapshot = await this.#snapshotOrError();
            if (!snapshot) return false;
            const candidates = this.names.filter((name) => {
                const layout = this.#store.layouts[name];
                return layout.auto !== false && sameIdentitySet(layout.monitors, snapshot.attached);
            });
            if (candidates.length < 2) {
                sendNotification(
                    'No alternative display layout',
                    'No other saved layout matches the attached displays.',
                    'dialog-information-symbolic'
                );
                return false;
            }
            const index = candidates.indexOf(this.#preview?.name ?? this.current ?? '');
            const name = candidates[(index + 1) % candidates.length];
            const ok = await this.#previewLayout(this.#store.layouts[name], snapshot, name);
            if (ok) ShellState.get_default().qsOpen = true;
            return ok;
        });
    }
}

defineService({name: 'LayoutService', service: LayoutService.get_default()});
export default LayoutService;
