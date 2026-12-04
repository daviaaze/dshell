import {actionButtons} from '../common/notificationModel';
import {
    type NotificationSnapshot,
    relativeTimeDelayMs,
    reuseActionButtons,
    sameSnapshot,
} from '../common/notificationSnapshot';
import {describe, expect, it, run} from './test-runner';

const snapshot = (over: Partial<NotificationSnapshot> = {}): NotificationSnapshot => ({
    summary: 'Hi',
    body: 'there',
    appName: 'app',
    appIcon: '',
    time: 100,
    image: '',
    urgency: 1,
    actions: [{id: 'a', label: 'A'}],
    ...over,
});

describe('sameSnapshot', () => {
    it('treats a re-read with equal content (new array, new objects) as unchanged', () => {
        expect(sameSnapshot(snapshot(), snapshot({actions: [{id: 'a', label: 'A'}]}))).toBe(true);
    });

    it('detects each visible field and action changes', () => {
        const base = snapshot();
        for (const over of [
            {summary: 'x'},
            {body: 'x'},
            {appName: 'x'},
            {appIcon: 'x'},
            {time: 101},
            {image: '/tmp/x.png'},
            {urgency: 2},
            {actions: []},
            {actions: [{id: 'a', label: 'B'}]},
            {actions: [{id: 'b', label: 'A'}]},
            {
                actions: [
                    {id: 'a', label: 'A'},
                    {id: 'b', label: 'B'},
                ],
            },
        ]) {
            expect(sameSnapshot(base, snapshot(over))).toBe(false);
        }
    });
});

describe('reuseActionButtons', () => {
    const two = actionButtons([
        {id: 'ok', label: 'OK'},
        {id: 'no', label: 'No'},
    ]);

    it('returns the previous array when nothing changed', () => {
        const next = actionButtons([
            {id: 'ok', label: 'OK'},
            {id: 'no', label: 'No'},
        ]);
        expect(reuseActionButtons(two, next) === two).toBe(true);
    });

    it('keeps the old object for unchanged ids and replaces only the changed one', () => {
        const next = actionButtons([
            {id: 'ok', label: 'OK'},
            {id: 'no', label: 'Never'},
        ]);
        const merged = reuseActionButtons(two, next);
        expect(merged === two).toBe(false);
        expect(merged[0] === two[0]).toBe(true);
        expect(merged[1] === two[1]).toBe(false);
        expect(merged[1].label).toBe('Never');
    });

    it('rebuilds a surviving button when it becomes the only (suggested) one', () => {
        const merged = reuseActionButtons(two, actionButtons([{id: 'ok', label: 'OK'}]));
        expect(merged.length).toBe(1);
        expect(merged[0].suggested).toBe(true);
        expect(merged[0] === two[0]).toBe(false);
    });

    it('follows the new order when ids are reordered', () => {
        const merged = reuseActionButtons(
            two,
            actionButtons([
                {id: 'no', label: 'No'},
                {id: 'ok', label: 'OK'},
            ])
        );
        expect(merged.map((b) => b.id)).toEqual(['no', 'ok']);
        expect(merged[0] === two[1]).toBe(true);
    });
});

describe('relativeTimeDelayMs', () => {
    it('ticks every second while the age is shown in seconds', () => {
        expect(relativeTimeDelayMs(0)).toBe(1000);
        expect(relativeTimeDelayMs(59.9)).toBe(1000);
        expect(relativeTimeDelayMs(-5)).toBe(1000);
    });

    it('sleeps until the next minute boundary once past a minute', () => {
        expect(relativeTimeDelayMs(60)).toBe(60_050);
        expect(relativeTimeDelayMs(90)).toBe(30_050);
        expect(relativeTimeDelayMs(119.5)).toBe(550);
    });

    it('sleeps until the next hour boundary past an hour and the next day boundary past a day', () => {
        expect(relativeTimeDelayMs(3600)).toBe(3_600_050);
        expect(relativeTimeDelayMs(3600 + 1800)).toBe(1_800_050);
        expect(relativeTimeDelayMs(86400 + 43200)).toBe(43_200_050);
    });
});

await run(import.meta.url);
