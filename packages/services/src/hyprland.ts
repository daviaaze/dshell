/**
 * Safe Hyprland adapter.
 *
 * AstalHyprland.get_default() crashes with SIGSEGV when the Hyprland socket
 * doesn't match the (possibly stale) $HYPRLAND_INSTANCE_SIGNATURE env var.
 * This module provides a safe wrapper that checks the socket file first.
 */

import AstalHyprland from 'gi://AstalHyprland?version=0.1';
import type Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import {type Accessor, bind, computed} from 'gnim';

let cached: AstalHyprland.Hyprland | null = null;

/** Return the Hyprland singleton, or null if unavailable. Never crashes. */
export function getHyprland(): AstalHyprland.Hyprland | null {
    if (cached) return cached;

    const his = GLib.getenv('HYPRLAND_INSTANCE_SIGNATURE');
    if (!his) {
        return null;
    }

    const sock = `${GLib.get_user_runtime_dir()}/hypr/${his}/.socket2.sock`;
    if (!GLib.file_test(sock, GLib.FileTest.EXISTS)) {
        return null;
    }

    cached = AstalHyprland.get_default();
    return cached;
}

/**
 * The Hyprland side of a GDK monitor, or null while one of them does not know the other.
 *
 * GDK lists a new output before it knows the connector and Hyprland announces it separately, so a
 * window made for that output has to follow this value instead of reading it once.
 */
export function hyprMonitorFor(
    monitor: Gdk.Monitor,
    hyprland: AstalHyprland.Hyprland | null = getHyprland()
): Accessor<AstalHyprland.Monitor | null> {
    const connector = bind(monitor, 'connector');
    const known = hyprland ? bind(hyprland, 'monitors') : () => [];
    return computed(() => {
        const name = connector();
        const monitors = known();
        return (name && monitors.find((candidate) => candidate.name === name)) || null;
    });
}

/** A special workspace's own name (`notes` for `special:notes`), or null for an ordinary one. */
export function specialWorkspaceName(workspace: {name: string}): string | null {
    const match = /^special(?::(.*))?$/.exec(workspace.name ?? '');
    return match && (match[1] || 'special');
}

/** Short name for a workspace: a special one's initial, a number, or the name it was given. */
export function workspaceLabel(workspace: {id: number; name: string}): string {
    const special = specialWorkspaceName(workspace);
    if (special) return special.charAt(0).toUpperCase();
    return workspace.id > 0 ? String(workspace.id) : workspace.name;
}

export interface HyprlandClientSnapshot {
    address: string;
    title: string;
    mapped: boolean;
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Read compositor geometry at the capture action, never Astal's cached clients. */
export function getHyprlandClientSnapshot(): HyprlandClientSnapshot[] {
    const hyprland = getHyprland();
    if (!hyprland) throw new Error('Hyprland is unavailable');
    const clients = JSON.parse(hyprland.message('j/clients')) as Array<{
        address: string;
        title: string;
        mapped: boolean;
        at: [number, number];
        size: [number, number];
    }>;
    return clients
        .filter((client) => client.mapped)
        .map((client) => ({
            address: normalizeHyprlandAddress(client.address),
            title: client.title,
            mapped: client.mapped,
            x: client.at[0],
            y: client.at[1],
            width: client.size[0],
            height: client.size[1],
        }));
}

/**
 * Window addresses from the most to the least recently focused, as the compositor remembers them.
 * Astal reports the focus of a new window before its address, so a list built from those signals
 * misses every window that was just opened.
 */
export function getHyprlandFocusOrder(
    hyprland: Pick<AstalHyprland.Hyprland, 'message'> | null = getHyprland()
): string[] {
    if (!hyprland) return [];
    const clients = JSON.parse(hyprland.message('j/clients')) as Array<{
        address: string;
        focusHistoryID: number;
    }>;
    return clients
        .filter((client) => client.focusHistoryID >= 0)
        .sort((a, b) => a.focusHistoryID - b.focusHistoryID)
        .map((client) => normalizeHyprlandAddress(client.address));
}

export function normalizeHyprlandAddress(address: string): string {
    return address.replace(/^0x/, '');
}

/** Astal's action methods still emit the removed legacy dispatch syntax. */
export function focusHyprlandClient(client: AstalHyprland.Client): void {
    getHyprland()?.dispatch(
        `hl.dsp.focus({window=${JSON.stringify(`address:0x${normalizeHyprlandAddress(client.address)}`)}})`,
        ''
    );
}

/** Re-exported types for convenience. */
export type {AstalHyprland};
export const Hyprland = AstalHyprland;
