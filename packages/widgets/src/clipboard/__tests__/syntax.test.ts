import {describe, expect, it, run} from '../../__tests__/test-runner';
import {codeLanguage, previewText, syntaxTokens} from '../syntax';

describe('clipboard code preview', () => {
    it('distinguishes prose from code and recognizes common snippets', () => {
        expect(codeLanguage('A note about returning home.', 'text/plain')).toBe('');
        expect(codeLanguage('const answer = 42;', 'text/plain')).toBe('JavaScript / TypeScript');
        expect(codeLanguage('{"enabled": true}', 'application/json')).toBe('JSON');
        expect(codeLanguage('def greet():\n    return "hello"', 'text/plain')).toBe('Python');
        expect(codeLanguage('#!/bin/sh\nprintf "%s" hello', 'text/plain')).toBe('Shell');
    });

    it('does not turn words inside strings or comments into keyword tags', () => {
        const text = 'const label = "return <script>"; // const ignored\nreturn 42;';
        const tokens = syntaxTokens(text, 'JavaScript / TypeScript');
        expect(tokens.map((token) => [token.kind, text.slice(token.start, token.end)])).toEqual([
            ['keyword', 'const'],
            ['string', '"return <script>"'],
            ['comment', '// const ignored'],
            ['keyword', 'return'],
            ['number', '42'],
        ]);
    });

    it('keeps literal markup and unicode unchanged in the displayed preview', () => {
        const text = 'const emoji = "😀<&>";';
        expect(previewText(text).text).toBe(text);
        const token = syntaxTokens(text, 'JavaScript / TypeScript')[1];
        expect(token && text.slice(token.start, token.end)).toBe('"😀<&>"');
    });

    it('bounds preview work while preserving the full copy source', () => {
        const text = 'x'.repeat(20000);
        const preview = previewText(text);
        expect(preview.text.length).toBeLessThan(text.length);
        expect(preview.truncated).toBe(true);
        expect(text.length).toBe(20000);
        const astral = `${'x'.repeat(15999)}😀`;
        expect(previewText(astral).text.endsWith('\ud83d')).toBe(false);
    });
});

run(import.meta.url);
