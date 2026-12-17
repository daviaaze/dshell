import type {ClipboardEntry} from '@shade/services/clipboard/history';

/** Pins stay together; recency is preserved within both groups. */
export function selectEntries(entries: readonly ClipboardEntry[], query: string): ClipboardEntry[] {
    const term = query.trim();
    const matcher = term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') : null;
    return entries
        .filter((entry) => {
            if (!matcher) return true;
            const searchable =
                entry.type === 'text' ? entry.content : `imagem image ${entry.mimeType}`;
            return matcher.test(searchable);
        })
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.timestamp - a.timestamp);
}

export function findNewest(entries: readonly ClipboardEntry[]): number {
    let newest = -1;
    for (let index = 0; index < entries.length; index++) {
        if (newest < 0 || entries[index].timestamp > entries[newest].timestamp) newest = index;
    }
    return newest;
}

export function moveSelection(current: number, delta: number, count: number): number {
    if (count === 0) return -1;
    return Math.min(count - 1, Math.max(0, current + delta));
}

/** A one-shot variant goes through echo suppression, never through the history store. */
export function copyVariant(entry: ClipboardEntry, trim: boolean): ClipboardEntry {
    if (!trim || entry.type !== 'text') return entry;
    return {...entry, content: entry.content.trim()};
}

export function summary(entry: ClipboardEntry): string {
    if (entry.type === 'image')
        return `Imagem ${entry.mimeType.split('/')[1]?.toUpperCase() ?? ''}`.trim();
    // Row labels need only a small prefix, even for multi-megabyte text entries.
    const prefix = entry.content.slice(0, 512).replace(/\s+/g, ' ').trim();
    return prefix.length > 160
        ? `${prefix.slice(0, 159)}…`
        : prefix || 'Texto sem conteúdo visível';
}
