import GLib from 'gi://GLib?version=2.0';
import {
    distinctImage,
    parseNotificationBody,
    resolveNotificationImage,
} from '../common/notificationContent';
import {describe, expect, it, run} from './test-runner';

const shown = (body: string) => parseNotificationBody(body).markup;
const read = (body: string) => parseNotificationBody(body).text;

describe('parseNotificationBody', () => {
    it('decodes entities exactly once', () => {
        expect(read('Tom &amp; Jerry: 5 &lt; 7')).toBe('Tom & Jerry: 5 < 7');
        expect(shown('Tom &amp; Jerry: 5 &lt; 7')).toBe('Tom &amp; Jerry: 5 &lt; 7');
        expect(read('&#39;a&#x27; &amp;amp; &nbsp; &#0;')).toBe("'a' &amp; &nbsp; &#0;");
    });

    it('keeps unescaped text literal', () => {
        for (const raw of ['5 < 7 & 8 > 3', 'vector<int>', 'a </br> <b/>']) {
            expect(read(raw)).toBe(raw);
        }
        expect(shown('vector<int>')).toBe('vector&lt;int&gt;');
    });

    it('keeps formatting, and shows stray or crossed tags instead of breaking', () => {
        expect(shown('<b>a</b> <I>b</I> <u>c</u>')).toBe('<b>a</b> <i>b</i> <u>c</u>');
        expect(shown('<b>a')).toBe('&lt;b&gt;a');
        expect(shown('<b><i>x</b></i>')).toBe('<b>&lt;i&gt;x</b>&lt;/i&gt;');
    });

    it('links only web and mail addresses', () => {
        expect(shown('<a href="https://a.test/?x=1&amp;y=2">doc</a>')).toBe(
            '<a href="https://a.test/?x=1&amp;y=2">doc</a>'
        );
        expect(shown("<a href='mailto:a@b.c'>m</a>")).toBe('<a href="mailto:a@b.c">m</a>');
        expect(read('<a href="https://a.test">doc</a>')).toBe('doc');
        expect(shown('<a href="file:///etc/passwd">x</a>')).toBe('x');
        expect(shown('<a href="javascript:alert(1)">x</a>')).toBe('x');
    });

    it('never nests or crosses links', () => {
        expect(shown('<a href="http://a"><b><a href="http://b">x</a></b> y</a>')).toBe(
            '<a href="http://a"><b>x</b> y</a>'
        );
    });

    it('turns breaks into lines and images into their alt text', () => {
        expect(read('a<br>b<br/>c<BR />d')).toBe('a\nb\nc\nd');
        expect(read('<img src="/x.png" alt="gato &amp; rato"/>!<img src="y">')).toBe(
            'gato & rato!'
        );
    });
});

describe('resolveNotificationImage', () => {
    const hasIcon = (name: string) => name === 'camera-photo-symbolic';
    const file = `${GLib.get_tmp_dir()}/shade notification ${GLib.uuid_string_random()}.png`;
    const uri = GLib.filename_to_uri(file, null);
    const resolve = (value: string) =>
        JSON.stringify(resolveNotificationImage(value, hasIcon) ?? null);

    it('accepts icon names, paths and escaped file URIs, and rejects the rest', () => {
        GLib.file_set_contents(file, new TextEncoder().encode('x'));
        try {
            const found = JSON.stringify({path: file});
            expect(resolve(file)).toBe(found);
            expect(uri.includes('%20')).toBe(true);
            expect(resolve(uri)).toBe(found);
            expect(resolve('camera-photo-symbolic')).toBe('{"iconName":"camera-photo-symbolic"}');
            expect(resolve('no-such-icon')).toBe('null');
            expect(resolve(`${file}.gone`)).toBe('null');
            expect(resolve('')).toBe('null');

            expect(distinctImage(uri, file, hasIcon)).toBe('');
            expect(distinctImage('camera-photo-symbolic', 'camera-photo-symbolic', hasIcon)).toBe(
                ''
            );
            expect(distinctImage(file, 'camera-photo-symbolic', hasIcon)).toBe(file);
        } finally {
            GLib.unlink(file);
        }
    });
});

run();
