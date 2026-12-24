import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import {escapeNotificationMarkup} from './notificationModel';

export interface NotificationBody {
    /** Valid GtkLabel markup, including `<a href>` links. */
    markup: string;
    /** The same content without any markup. */
    text: string;
}

const TAG =
    /<(\/?)(b|i|u|a|br|img)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?)*)\s*(\/?)>/gi;
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g;
const LINK_SCHEME = /^(?:https?|mailto):/i;
const ENTITIES: Record<string, string> = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};

/** GMarkup rejects most control characters, raw or numeric. */
const isText = (character: string) => !/\p{Cc}/u.test(character) || '\t\n\r'.includes(character);

/** One pass, so `&amp;lt;` reads `&lt;`; anything unknown stays as written. */
function decodeEntities(text: string): string {
    return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#[xX][\da-fA-F]+);/g, (entity, name) => {
        if (name[0] !== '#') return ENTITIES[name];
        const code = /x/i.test(name[1]) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
        if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return entity;
        const character = String.fromCodePoint(code);
        return isText(character) ? character : entity;
    });
}

function attribute(attributes: string, wanted: string): string {
    for (const [, name, double, single, bare] of attributes.matchAll(ATTRIBUTE))
        if (name.toLowerCase() === wanted) return decodeEntities(double ?? single ?? bare ?? '');
    return '';
}

/** Tags that are complete and properly nested; both halves of a pair map to its opening tag. */
function pairTags(tags: RegExpExecArray[]): Map<RegExpExecArray, RegExpExecArray> {
    const paired = new Map<RegExpExecArray, RegExpExecArray>();
    const open: RegExpExecArray[] = [];
    for (const tag of tags) {
        const [, closing, name, , selfClosing] = tag;
        const lower = name.toLowerCase();
        if (lower === 'br' || lower === 'img' || selfClosing) continue;
        if (!closing) {
            open.push(tag);
            continue;
        }
        const index = open.findLastIndex((other) => other[2].toLowerCase() === lower);
        if (index < 0) continue;
        paired.set(open[index], open[index]).set(tag, open[index]);
        // Tags opened inside this pair and still open would cross it: they stay literal.
        open.length = index;
    }
    return paired;
}

/** `<br>` and `<img>` stand for plain text; null for every other tag. */
function replacementText([, closing, name, attributes]: RegExpExecArray): string | null {
    if (closing) return null;
    const lower = name.toLowerCase();
    if (lower === 'br') return '\n';
    return lower === 'img' ? attribute(attributes, 'alt') : null;
}

/**
 * Parse the body markup of the notification spec. Only complete, properly nested tags count;
 * everything else is literal text, so apps that never escape lose nothing.
 */
export function parseNotificationBody(body: string): NotificationBody {
    const source = [...body].filter(isText).join('');
    const tags = [...source.matchAll(TAG)];
    const paired = pairTags(tags);

    let markup = '';
    let text = '';
    /** Opening tag of the link being written; GtkLabel cannot nest links. */
    let link: RegExpExecArray | undefined;
    let end = 0;
    const appendText = (plain: string) => {
        text += plain;
        markup += escapeNotificationMarkup(plain);
    };
    for (const tag of tags) {
        const [whole, closing, name, attributes] = tag;
        const replacement = replacementText(tag);
        if (replacement === null && !paired.has(tag)) continue;
        appendText(decodeEntities(source.slice(end, tag.index)));
        end = tag.index + whole.length;
        if (replacement !== null) {
            appendText(replacement);
        } else if (name.toLowerCase() !== 'a') {
            markup += `<${closing}${name.toLowerCase()}>`;
        } else if (closing) {
            if (paired.get(tag) !== link) continue;
            markup += '</a>';
            link = undefined;
        } else if (!link) {
            const href = attribute(attributes, 'href').trim();
            if (!LINK_SCHEME.test(href)) continue;
            markup += `<a href="${escapeNotificationMarkup(href)}">`;
            link = tag;
        }
    }
    appendText(decodeEntities(source.slice(end)));
    return {markup, text};
}

export type NotificationImage = {iconName: string} | {path: string};

/**
 * `image` and `app_icon` may each be a themed icon name, an absolute path or a `file://` URI.
 * Null when there is nothing to show.
 */
export function resolveNotificationImage(
    value: string,
    hasIcon: (name: string) => boolean
): NotificationImage | null {
    if (!value) return null;
    const path = value.startsWith('file://') ? Gio.File.new_for_uri(value).get_path() : value;
    if (path?.startsWith('/'))
        return GLib.file_test(path, GLib.FileTest.IS_REGULAR) ? {path} : null;
    return hasIcon(value) ? {iconName: value} : null;
}

/** The card's `image`, or nothing when the header already shows the same icon. */
export function distinctImage(
    image: string,
    appIcon: string,
    hasIcon: (name: string) => boolean
): string {
    const content = resolveNotificationImage(image, hasIcon);
    const icon = resolveNotificationImage(appIcon, hasIcon);
    if (!content || !icon) return image;
    const same =
        'path' in content
            ? 'path' in icon && content.path === icon.path
            : 'iconName' in icon && content.iconName === icon.iconName;
    return same ? '' : image;
}
