import {edges, joinPath, pathSegment, uniqueFileStem} from '../styleDump';
import {describe, expect, it, run} from './test-runner';

describe('styleDump helpers', () => {
    it('orders edges as top, right, bottom, left', () => {
        expect(edges({top: 1, right: 2, bottom: 3, left: 4})).toEqual([1, 2, 3, 4]);
    });

    it('builds paths with sibling indices and a bare root', () => {
        const root = pathSegment('Window', null);
        expect(joinPath(joinPath(root, 'Box', 0), 'Button', 2)).toBe('Window>Box[0]>Button[2]');
    });

    it('makes file stems safe and unique', () => {
        const taken = new Set<string>();
        expect(uniqueFileStem('../etc/passwd', taken)).toBe('__etc_passwd');
        expect(uniqueFileStem('shade-bar', taken)).toBe('shade-bar');
        expect(uniqueFileStem('shade-bar', taken)).toBe('shade-bar-2');
        expect(uniqueFileStem('shade-bar', taken)).toBe('shade-bar-3');
        expect(uniqueFileStem('', taken)).toBe('window');
    });
});

await run(import.meta.url);
