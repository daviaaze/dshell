import {
    type BindSpec,
    type LuaValue,
    type MonitorProfile,
    planBindingDiff,
    renderBindLua,
    renderConfigOptionLua,
    renderDpmsLua,
    renderMonitorLua,
    renderWorkspaceRuleLua,
} from '@shade/compositor-model';
import {Process} from '@shade/core/process';
import {getHyprland} from '../hyprland';
export function parseHyprOption(output: string, fallback: string): string {
    const match = output.match(/^(?:bool|str|int|float|string):[ \t]*(.*)$/m);
    return match?.[1] ?? fallback;
}

export interface CompositorTransport {
    /** Void transports must reject on failure; hyprctl transports return its acknowledgement. */
    dispatch(source: string): Promise<string | void>;
    eval?(source: string): Promise<string | void>;
    request?(argv: string[]): Promise<string>;
}

const hyprlandTransport: CompositorTransport = {
    async dispatch(source) {
        return Process.execAsyncv(['hyprctl', 'dispatch', `function() ${source} end`]);
    },
    async eval(source) {
        return Process.execAsyncv(['hyprctl', 'eval', source]);
    },
    async request(argv) {
        // hyprctl is a thin client of this socket; spawning it from the shell costs 5-25 ms of
        // main loop each, so use the compositor IPC when connected and keep hyprctl as fallback.
        const hyprland = getHyprland();
        const json = argv.includes('-j');
        const words = argv.filter((word) => word !== '-j');
        if (!hyprland || words.some((word) => word.startsWith('-')))
            return Process.execAsyncv(['hyprctl', ...argv]);
        const message = `${json ? 'j' : ''}/${words.join(' ')}`;
        const {promise, resolve, reject} = Promise.withResolvers<string>();
        hyprland.message_async(message, (_source, result) => {
            try {
                resolve(hyprland.message_finish(result));
            } catch (error) {
                reject(error);
            }
        });
        return promise;
    },
};

function assertCommandSucceeded(reply: string | void): void {
    if (reply !== undefined && reply.trim() !== 'ok')
        throw new Error(`Hyprland rejected command: ${reply || 'empty acknowledgement'}`);
}

export interface HyprlandDisplaySnapshot {
    all: unknown[];
    active: unknown[];
    workspaces: unknown[];
}

export interface HyprlandKeyboard {
    name: string;
    active_keymap: string;
}

export interface HyprlandDevices {
    keyboards: HyprlandKeyboard[];
}

/** Typed Hyprland boundary for compositor state and mutations. */
export class CompositorPort {
    constructor(private readonly transport: CompositorTransport = hyprlandTransport) {}

    async applyBinds(previous: readonly BindSpec[], next: readonly BindSpec[]): Promise<void> {
        for (const operation of planBindingDiff(previous, next)) {
            const source =
                operation.type === 'unbind'
                    ? `hl.unbind(${JSON.stringify(operation.keys)})`
                    : renderBindLua(operation.bind);
            assertCommandSucceeded(await this.transport.dispatch(source));
        }
    }

    async applyMonitor(monitor: MonitorProfile['monitors'][number]): Promise<void> {
        await this.#eval(renderMonitorLua(monitor));
    }

    async applyWorkspaceRule(workspace: string, monitor: string): Promise<void> {
        await this.#eval(renderWorkspaceRuleLua(workspace, monitor));
    }

    async applyDpms(on: boolean, monitor?: string): Promise<void> {
        await this.#eval(`hl.dispatch(${renderDpmsLua(on, monitor)})`);
    }

    displaySnapshot(): Promise<HyprlandDisplaySnapshot> {
        return Promise.all([
            this.#request(['monitors', 'all', '-j']),
            this.#request(['monitors', '-j']),
            this.#request(['workspaces', '-j']),
        ]).then(([all, active, workspaces]) => ({
            all: JSON.parse(all) as unknown[],
            active: JSON.parse(active) as unknown[],
            workspaces: JSON.parse(workspaces) as unknown[],
        }));
    }

    async clientSnapshot(): Promise<unknown[]> {
        return JSON.parse(await this.#request(['clients', '-j'])) as unknown[];
    }

    async deviceSnapshot(): Promise<HyprlandDevices> {
        const devices: unknown = JSON.parse(await this.#request(['devices', '-j']));
        if (typeof devices !== 'object' || devices === null || Array.isArray(devices))
            throw new Error('Invalid Hyprland device snapshot');
        if (!('keyboards' in devices) || !Array.isArray(devices.keyboards))
            throw new Error('Invalid Hyprland keyboard snapshot');
        return {
            keyboards: devices.keyboards.filter(
                (keyboard): keyboard is HyprlandKeyboard =>
                    typeof keyboard === 'object' &&
                    keyboard !== null &&
                    !Array.isArray(keyboard) &&
                    'name' in keyboard &&
                    typeof keyboard.name === 'string' &&
                    'active_keymap' in keyboard &&
                    typeof keyboard.active_keymap === 'string'
            ),
        };
    }

    async switchKeyboardLayout(name: string): Promise<void> {
        await this.#request(['switchxkblayout', name, 'next']);
    }

    async createHeadlessOutput(name: string): Promise<void> {
        await this.#request(['output', 'create', 'headless', name]);
    }

    async removeOutput(name: string): Promise<void> {
        await this.#request(['output', 'remove', name]);
    }

    async getOption(key: string, fallback: string): Promise<string> {
        try {
            return parseHyprOption(await this.#request(['getoption', key]), fallback);
        } catch {
            return fallback;
        }
    }

    async setConfigOption(path: string, value: LuaValue): Promise<void> {
        await this.#eval(renderConfigOptionLua(path, value));
    }

    async #request(argv: string[]): Promise<string> {
        if (this.transport.request) return this.transport.request(argv);
        return Process.execAsyncv(['hyprctl', ...argv]);
    }

    async #eval(source: string): Promise<void> {
        const reply = this.transport.eval
            ? await this.transport.eval(source)
            : await this.transport.dispatch(source);
        assertCommandSucceeded(reply);
    }
}
