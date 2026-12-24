import type AstalHyprland from 'gi://AstalHyprland?version=0.1';
import type Gdk from 'gi://Gdk?version=4.0';
import {Object as GObjectObject, property, register} from 'gnim/gobject';
import {getHyprlandFocusOrder, hyprMonitorFor, workspaceLabel} from '../hyprland';
import {describe, expect, it, run} from './test-runner';

type FakeMonitor = {name: string | null; x: number; y: number};

@register
class FakeOutput extends GObjectObject {
    #connector: string | null = null;

    @property
    get connector(): string | null {
        return this.#connector;
    }

    named(connector: string) {
        this.#connector = connector;
        this.notify('connector');
    }
}

@register
class FakeHyprland extends GObjectObject {
    #monitors: FakeMonitor[] = [];

    @property
    get monitors(): FakeMonitor[] {
        return this.#monitors;
    }

    lists(...monitors: FakeMonitor[]) {
        this.#monitors = monitors;
        this.notify('monitors');
    }
}

function followed(output: FakeOutput, hyprland: FakeHyprland) {
    // The fakes implement the two properties the mapping reads.
    return hyprMonitorFor(
        output as unknown as Gdk.Monitor,
        hyprland as unknown as AstalHyprland.Hyprland
    ) as unknown as () => FakeMonitor | null;
}

describe('Hyprland side of a GDK monitor', () => {
    it('waits for the connector instead of taking the monitor at the origin', () => {
        const output = new FakeOutput();
        const hyprland = new FakeHyprland();
        const wide = {name: 'DP-3', x: 0, y: 0};
        const tall = {name: 'DP-2', x: -1080, y: -240};
        hyprland.lists(wide, tall);
        const monitor = followed(output, hyprland);

        expect(monitor()).toBe(null);
        output.named('DP-2');
        expect(monitor()).toBe(tall);
    });

    it('waits for Hyprland when the connector is known first', () => {
        const output = new FakeOutput();
        const hyprland = new FakeHyprland();
        output.named('DP-2');
        const monitor = followed(output, hyprland);
        hyprland.lists({name: null, x: 0, y: 0});

        expect(monitor()).toBe(null);
        const tall = {name: 'DP-2', x: -1080, y: -240};
        hyprland.lists(tall);
        expect(monitor()).toBe(tall);
    });

    it('drops a removed monitor and takes the one that replaces it', () => {
        const output = new FakeOutput();
        const hyprland = new FakeHyprland();
        output.named('DP-2');
        const monitor = followed(output, hyprland);
        hyprland.lists({name: 'DP-2', x: 0, y: 0});
        hyprland.lists();
        expect(monitor()).toBe(null);

        const back = {name: 'DP-2', x: 0, y: 0};
        hyprland.lists(back);
        expect(monitor()).toBe(back);
    });
});

describe('workspace label', () => {
    it('never shows the internal id of a workspace Hyprland does not number', () => {
        expect(workspaceLabel({id: 3, name: '3'})).toBe('3');
        expect(workspaceLabel({id: -48213, name: 'special:scratchpad'})).toBe('S');
        expect(workspaceLabel({id: -48213, name: 'special:special'})).toBe('S');
        expect(workspaceLabel({id: -977, name: 'mail'})).toBe('mail');
    });
});

describe('focus order', () => {
    it('follows the history of the compositor and leaves out windows never focused', () => {
        const clients = [
            {address: '0xa', focusHistoryID: 2},
            {address: '0xd', focusHistoryID: -1},
            {address: '0xc', focusHistoryID: 0},
            {address: '0xb', focusHistoryID: 1},
        ];
        expect(getHyprlandFocusOrder({message: () => JSON.stringify(clients)})).toEqual([
            'c',
            'b',
            'a',
        ]);
    });
});

await run();
