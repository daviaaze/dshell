import type Hyprland from 'gi://AstalHyprland';
import {getAppForClient, getAppIcon, getAppList, reloadApps} from '../state/apps';
import {describe, expect, it, run} from './test-runner';

function client(cls: string, initialClass = '', title = ''): Hyprland.Client {
    return {class: cls, initialClass, title, pid: 0} as unknown as Hyprland.Client;
}

function firstEntryClass(): string | null {
    const entry = getAppList().find((a) => a.entry)?.entry;
    return entry ? entry.replace('.desktop', '') : null;
}

describe('getAppForClient cache', () => {
    it('is stable across repeated lookups and ignores title changes', () => {
        const cls = firstEntryClass();
        if (!cls) return;
        const a = getAppForClient(client(cls, cls, 'one'));
        const b = getAppForClient(client(cls, cls, 'a completely different title'));
        expect(b?.entry).toBe(a?.entry);
        expect(getAppIcon(client(cls, cls, 'x'))).toBe(getAppIcon(client(cls, cls, 'y')));
    });

    it('resolves the same app after the app list is reloaded', () => {
        const cls = firstEntryClass();
        if (!cls) return;
        const before = getAppForClient(client(cls))?.entry;
        reloadApps();
        expect(getAppForClient(client(cls))?.entry).toBe(before);
    });

    it('handles clients with an empty class', () => {
        expect(getAppForClient(client('', '', 'some title'))).toBe(null);
        expect(getAppIcon(client('', '', 'some title'))).toBe('image-missing-symbolic');
    });

    it('falls back to initialClass when class is empty', () => {
        const cls = firstEntryClass();
        if (!cls) return;
        expect(getAppForClient(client('', cls))?.entry).toBe(getAppForClient(client(cls))?.entry);
    });
});

run();
