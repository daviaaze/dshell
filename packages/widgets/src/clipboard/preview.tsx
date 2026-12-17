import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import type {ClipboardEntry} from '@shade/services/clipboard/history';
import {type Accessor, bind, computed, createState, effect, onCleanup} from 'gnim';
import {setAccessibleName} from '../common/iconButton';
import {loadImage} from './image';
import {codeLanguage, previewText, syntaxTokens} from './syntax';

function characterCount(text: string, start: number, end: number): number {
    let count = 0;
    for (let index = start; index < end; index++, count++) {
        const code = text.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff && index + 1 < end) index++;
    }
    return count;
}

function showText(view: Gtk.TextView, text: string, language: string): void {
    const buffer = view.buffer;
    buffer.set_text(text, -1);
    const styles = view.get_style_context();
    const [, accent] = styles.lookup_color('accent_color');
    const [, success] = styles.lookup_color('success_color');
    const table = buffer.tagTable;
    for (const name of ['keyword', 'string', 'comment', 'number']) {
        const old = table.lookup(name);
        if (old) table.remove(old);
    }
    const tags = {
        keyword: new Gtk.TextTag({
            name: 'keyword',
            weight: Pango.Weight.BOLD,
            foregroundRgba: accent,
        }),
        string: new Gtk.TextTag({name: 'string', foregroundRgba: success}),
        comment: new Gtk.TextTag({name: 'comment', style: Pango.Style.ITALIC}),
        number: new Gtk.TextTag({name: 'number', foregroundRgba: accent}),
    };
    for (const tag of Object.values(tags)) table.add(tag);
    let previousEnd = 0;
    let characters = 0;
    for (const token of syntaxTokens(text, language)) {
        const start = characters + characterCount(text, previousEnd, token.start);
        const end = start + characterCount(text, token.start, token.end);
        buffer.apply_tag(
            tags[token.kind],
            buffer.get_iter_at_offset(start),
            buffer.get_iter_at_offset(end)
        );
        characters = end;
        previousEnd = token.end;
    }
}

export default function Preview({
    entry,
    visible,
}: {
    entry: Accessor<ClipboardEntry | null>;
    visible: Accessor<boolean>;
}) {
    const [status, setStatus] = createState('');
    const [language, setLanguage] = createState('');
    const [truncated, setTruncated] = createState(false);
    const [loading, setLoading] = createState(false);
    const textView = new Gtk.TextView({
        editable: false,
        cursorVisible: false,
        monospace: true,
        wrapMode: Gtk.WrapMode.WORD_CHAR,
        hexpand: true,
        vexpand: true,
        widthRequest: 1,
        topMargin: 8,
        bottomMargin: 8,
        leftMargin: 8,
        rightMargin: 8,
    });
    setAccessibleName('Prévia do conteúdo selecionado')(textView);
    const picture = new Gtk.Picture({
        canShrink: true,
        contentFit: Gtk.ContentFit.CONTAIN,
        hexpand: true,
        vexpand: true,
    });
    setAccessibleName('Prévia da imagem selecionada')(picture);
    const dark = bind(Adw.StyleManager.get_default(), 'dark');
    let request: Gio.Cancellable | null = null;

    effect(() => {
        const selected = entry();
        const shown = visible();
        dark();
        request?.cancel();
        request = null;
        picture.paintable = null;
        textView.buffer.set_text('', -1);
        setStatus('');
        setLoading(false);
        setLanguage('');
        setTruncated(false);
        textView.visible = false;
        picture.visible = false;
        if (!shown || !selected) return;
        if (selected.type === 'text') {
            const preview = previewText(selected.content);
            const detected = codeLanguage(preview.text, selected.mimeType);
            showText(textView, preview.text, detected);
            textView.visible = true;
            setLanguage(detected || 'Texto');
            setTruncated(preview.truncated);
            return;
        }
        setLanguage(selected.mimeType);
        setLoading(true);
        const current = new Gio.Cancellable();
        request = current;
        loadImage(selected.content, 720, current).then(
            (texture) => {
                if (current.is_cancelled()) return;
                picture.paintable = texture;
                picture.visible = true;
                setLoading(false);
            },
            () => {
                if (current.is_cancelled()) return;
                setLoading(false);
                setStatus('Não foi possível mostrar esta imagem');
            }
        );
    });
    onCleanup(() => {
        request?.cancel();
        picture.paintable = null;
        textView.buffer.set_text('', -1);
    });

    return (
        <Gtk.Box
            visible={visible}
            orientation={Gtk.Orientation.VERTICAL}
            spacing={4}
            hexpand
            vexpand
            widthRequest={1}
        >
            <Gtk.Box spacing={8}>
                <Gtk.Label label="Prévia" xalign={0} hexpand cssClasses={['heading']} />
                <Gtk.Label
                    label={language}
                    ellipsize={Pango.EllipsizeMode.END}
                    cssClasses={['caption', 'dimmed']}
                />
            </Gtk.Box>
            <Gtk.Box orientation={Gtk.Orientation.VERTICAL} cssClasses={['card']} hexpand vexpand>
                <Gtk.Spinner
                    visible={loading}
                    spinning={loading}
                    valign={Gtk.Align.CENTER}
                    vexpand
                />
                <Gtk.Label
                    label={status}
                    visible={status.as(Boolean)}
                    wrap
                    xalign={0.5}
                    marginStart={12}
                    marginEnd={12}
                    vexpand
                    valign={Gtk.Align.CENTER}
                />
                <Gtk.ScrolledWindow
                    visible={computed(() => entry()?.type === 'text' && !loading() && visible())}
                    hscrollbarPolicy={Gtk.PolicyType.NEVER}
                    vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                    vexpand
                    hexpand
                >
                    {textView}
                </Gtk.ScrolledWindow>
                {picture}
            </Gtk.Box>
            <Gtk.Label
                label="Prévia limitada a 16 mil caracteres. A cópia usa o texto completo."
                visible={truncated}
                wrap
                xalign={0}
                cssClasses={['caption', 'dimmed']}
            />
        </Gtk.Box>
    );
}
