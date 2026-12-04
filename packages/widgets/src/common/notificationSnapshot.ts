import type {NotificationActionButton} from './notificationModel';

export interface NotificationSnapshot {
    summary: string;
    body: string;
    appName: string;
    appIcon: string;
    time: number;
    image: string;
    urgency: number;
    actions: {id: string; label: string}[];
}

/** Value equality for a freshly read snapshot, so an unchanged `notify` emission re-runs nothing. */
export function sameSnapshot(a: NotificationSnapshot, b: NotificationSnapshot): boolean {
    return (
        a.summary === b.summary &&
        a.body === b.body &&
        a.appName === b.appName &&
        a.appIcon === b.appIcon &&
        a.time === b.time &&
        a.image === b.image &&
        a.urgency === b.urgency &&
        a.actions.length === b.actions.length &&
        a.actions.every(
            (action, i) => action.id === b.actions[i].id && action.label === b.actions[i].label
        )
    );
}

function sameButton(a: NotificationActionButton, b: NotificationActionButton): boolean {
    return a.id === b.id && a.label === b.label && a.suggested === b.suggested;
}

/**
 * Keep the previous button object for every id whose content is unchanged, so a keyed list
 * only rebuilds the buttons that really changed; returns `previous` itself when nothing did.
 */
export function reuseActionButtons(
    previous: readonly NotificationActionButton[],
    next: readonly NotificationActionButton[]
): NotificationActionButton[] {
    const byId = new Map(previous.map((button) => [button.id, button]));
    const merged = next.map((button) => {
        const old = byId.get(button.id);
        return old && sameButton(old, button) ? old : button;
    });
    const unchanged =
        merged.length === previous.length && merged.every((button, i) => button === previous[i]);
    return unchanged ? (previous as NotificationActionButton[]) : merged;
}

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;

/**
 * Milliseconds until `relativeTime` can next print something different for a notification of
 * this age: every second while it shows seconds, then at the next minute, hour or day boundary.
 */
export function relativeTimeDelayMs(ageSeconds: number): number {
    const age = Math.max(0, ageSeconds);
    if (age < MINUTE) return 1000;
    let unit = DAY;
    if (age < HOUR) unit = MINUTE;
    else if (age < DAY) unit = HOUR;
    // A small margin keeps the wake-up on the far side of the boundary.
    return Math.ceil((unit - (age % unit)) * 1000) + 50;
}
