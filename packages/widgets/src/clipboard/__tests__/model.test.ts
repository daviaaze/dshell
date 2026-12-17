import type {ClipboardEntry} from '@shade/services/clipboard/history';
import {describe, expect, it, run} from '../../__tests__/test-runner';
import {copyVariant, findNewest, moveSelection, selectEntries, summary} from '../model';

function entry(id: string, timestamp: number, content = id, pinned = false): ClipboardEntry {
    return {id, timestamp, content, pinned, type: 'text', mimeType: 'text/plain'};
}

describe('clipboard picker behavior', () => {
    it('groups pins without replacing the newest initial selection', () => {
        const newest = entry('newest', 30);
        const entries = [entry('old', 10), newest, entry('pin', 20, 'saved', true)];
        const results = selectEntries(entries, '');
        expect(results.map((item) => item.id)).toEqual(['pin', 'newest', 'old']);
        expect(findNewest(results)).toBe(1);
        expect(entries[0]?.id).toBe('old');
    });

    it('searches the whole history, including entries beyond the legacy twenty results', () => {
        const entries = Array.from({length: 35}, (_, index) =>
            entry(`${index}`, index, index === 0 ? 'preserve THIS snippet' : `${index}`)
        );
        expect(selectEntries(entries, 'this SNIPPET').map((item) => item.id)).toEqual(['0']);
        expect(selectEntries(entries, '').length).toBe(35);
    });

    it('finds image entries by their type without inspecting base64 content', () => {
        const image = {
            ...entry('image', 1, 'encoded-private-bytes'),
            type: 'image' as const,
            mimeType: 'image/png',
        };
        expect(selectEntries([image], 'imagem').map((item) => item.id)).toEqual(['image']);
        expect(selectEntries([image], 'png').map((item) => item.id)).toEqual(['image']);
        expect(selectEntries([image], 'private').length).toBe(0);
    });

    it('keeps keyboard navigation inside nonempty and empty results', () => {
        expect(moveSelection(0, -1, 3)).toBe(0);
        expect(moveSelection(2, 1, 3)).toBe(2);
        expect(moveSelection(0, 1, 3)).toBe(1);
        expect(moveSelection(-1, 1, 3)).toBe(0);
        expect(moveSelection(0, 1, 0)).toBe(-1);
    });

    it('copies originals unchanged and trims only explicit text edges', () => {
        const original = entry('code', 1, '\n  function demo() {\n    return 1;\n  }  \n', true);
        expect(copyVariant(original, false)).toBe(original);
        const trimmed = copyVariant(original, true);
        expect(trimmed.content).toBe('function demo() {\n    return 1;\n  }');
        expect(trimmed.id).toBe(original.id);
        expect(original.content).toBe('\n  function demo() {\n    return 1;\n  }  \n');
        const image = {...original, type: 'image' as const};
        expect(copyVariant(image, true)).toBe(image);
    });

    it('bounds row summaries without changing verbatim text or exposing image payloads', () => {
        expect(summary(entry('text', 1, '  one\n\t two  '))).toBe('one two');
        expect(
            summary({...entry('image', 1, 'base64-secret'), type: 'image', mimeType: 'image/jpeg'})
        ).toBe('Imagem JPEG');
        expect(summary(entry('long', 1, 'x'.repeat(5000))).length).toBeLessThan(200);
    });
});

run(import.meta.url);
