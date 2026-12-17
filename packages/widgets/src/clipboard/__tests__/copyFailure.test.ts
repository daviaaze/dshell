import Gdk from 'gi://Gdk?version=4.0';
import {type ClipboardEntry, copyEntryToClipboard} from '@shade/services/clipboard/history';
import {copyClipboardItem} from '@shade/services/clipboard/index';
import {describe, expect, it, run} from '../../__tests__/test-runner';

const entry: ClipboardEntry = {
    id: 'isolated-copy',
    type: 'text',
    content: 'synthetic test text',
    mimeType: 'text/plain',
    timestamp: 1,
    pinned: false,
};

if (Gdk.Display.get_default())
    throw new Error(
        'Run this test without initializing a display; it must never touch a real clipboard'
    );

describe('clipboard copy failure propagation', () => {
    it.async('rejects direct copies when no display is available', async () => {
        let rejected = false;
        try {
            await copyEntryToClipboard(entry);
        } catch {
            rejected = true;
        }
        expect(rejected).toBe(true);
    });
    it.async('rejects legacy copies instead of silently writing a fallback', async () => {
        let rejected = false;
        try {
            await copyClipboardItem(entry);
        } catch {
            rejected = true;
        }
        expect(rejected).toBe(true);
    });
});

run(import.meta.url);
