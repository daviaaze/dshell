/**
 * @deprecated Use `#/lib/services/clipboard/history` directly instead.
 *
 * This module is a thin compatibility wrapper that converts the modern
 * `ClipboardEntry`-based API from `history.ts` into a callback-based
 * interface with `ClipboardItem` types. New code should import from
 * `history.ts` directly for a simpler, promise-based API.
 *
 * Migrate:
 *   `getClipboardHistory(cb)` → `const entries = getHistory()`
 *   `searchClipboard(q, cb)`  → `const results = searchHistory(q)`
 *   `ClipboardItem`           → `ClipboardEntry`
 */

import logger from '@shade/core/logger';
import type {ClipboardEntry} from './history';
import {copyEntryToClipboard, deleteEntry, getHistory, searchHistory} from './history';

/** @deprecated Use ClipboardEntry from clipboardHistory instead. */
export interface ClipboardItem {
    id: string;
    text: string;
    timestamp: number;
}

function entryToItem(entry: ClipboardEntry): ClipboardItem {
    return {
        id: entry.id,
        text: entry.type === 'text' ? entry.content : '[Image]',
        timestamp: entry.timestamp,
    };
}

export async function getClipboardHistory(callback: (items: ClipboardItem[]) => void) {
    try {
        const entries = getHistory();
        callback(entries.map(entryToItem));
    } catch (e) {
        logger.error('clipboard', 'failed to get history:', e);
        callback([]);
    }
}

export async function searchClipboard(query: string, callback: (items: ClipboardItem[]) => void) {
    try {
        if (!query) {
            const entries = getHistory().slice(0, 20);
            callback(entries.map(entryToItem));
            return;
        }
        const entries = searchHistory(query);
        callback(entries.map(entryToItem));
    } catch (e) {
        logger.error('clipboard', 'failed to search history:', e);
        callback([]);
    }
}

export async function copyClipboardItem(item: ClipboardEntry) {
    await copyEntryToClipboard(item);
}

export async function deleteClipboardItem(id: string) {
    try {
        deleteEntry(id);
    } catch (e) {
        logger.error('clipboard', 'failed to delete item:', e);
    }
}

export function isImageEntry(text: string): boolean {
    return (
        text.startsWith('[[ binary data ') ||
        text.includes('image/png') ||
        text.includes('image/jpeg')
    );
}

export function formatClipboardPreview(text: string, maxLen = 60): string {
    if (isImageEntry(text)) return '[Image]';
    if (text.length > maxLen) return text.slice(0, maxLen) + '...';
    return text;
}
