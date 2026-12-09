const PREVIEW_LIMIT = 16000;

export interface SyntaxToken {
    start: number;
    end: number;
    kind: 'keyword' | 'string' | 'comment' | 'number';
}

export function previewText(content: string): {text: string; truncated: boolean} {
    let end = Math.min(content.length, PREVIEW_LIMIT);
    if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1])) end--;
    return {text: content.slice(0, end), truncated: end < content.length};
}

export function codeLanguage(text: string, mimeType: string): string {
    if (/json/i.test(mimeType) || /^\s*[[{]\s*["[{]/.test(text)) return 'JSON';
    if (
        /python/i.test(mimeType) ||
        /^\s*(?:def \w+\(|class \w+.*:|from \w+ import |import \w+\s*$)/m.test(text)
    )
        return 'Python';
    if (/shell|x-sh/i.test(mimeType) || /^#!.*\b(?:ba|z|fi)?sh\b/.test(text)) return 'Shell';
    if (
        /javascript|typescript/i.test(mimeType) ||
        /(?:^|\n)\s*(?:(?:export |async )?(?:const|let|function|interface|type) \w+|(?:import|export) .+ from |(?:if|for|while)\s*\(.+\)\s*\{)/.test(
            text
        )
    )
        return 'JavaScript / TypeScript';
    if (/html|xml/i.test(mimeType) || /^\s*<(?:!DOCTYPE|[\w-]+[\s>])/i.test(text))
        return 'HTML / XML';
    if (/css/i.test(mimeType) || /[.#][\w-]+\s*\{[^}]*[\w-]+\s*:/.test(text)) return 'CSS';
    return '';
}

const KEYWORDS =
    /^(?:async|await|break|case|catch|class|const|continue|default|delete|do|else|export|extends|false|finally|for|from|function|if|import|in|instanceof|interface|let|new|null|of|return|static|super|switch|this|throw|true|try|type|typeof|undefined|var|void|while|yield|and|as|assert|def|elif|except|False|is|lambda|None|not|or|pass|raise|True|with|then|fi|done|esac|echo|printf|local)$/;

function tokenKind(value: string, language: string): SyntaxToken['kind'] | undefined {
    if (value.startsWith('#'))
        return language === 'Python' || language === 'Shell' ? 'comment' : undefined;
    if (/^(?:\/\/|\/\*|<!--)/.test(value))
        return language !== 'Python' && language !== 'Shell' ? 'comment' : undefined;
    if (/^["'`]/.test(value)) return 'string';
    if (/^\d/.test(value)) return 'number';
    return KEYWORDS.test(value) || language === 'HTML / XML' ? 'keyword' : undefined;
}

/** Small lexical preview only: copied bytes never pass through this lexer. */
export function syntaxTokens(text: string, language: string): SyntaxToken[] {
    if (!language) return [];
    const tokens: SyntaxToken[] = [];
    const pattern =
        /<!--[\s\S]*?(?:-->|$)|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|#[^\n]*|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\b(?:0x[\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|\b[A-Za-z_$][\w$]*\b/g;
    for (const match of text.matchAll(pattern)) {
        const value = match[0];
        const kind = tokenKind(value, language);
        if (kind) tokens.push({start: match.index, end: match.index + value.length, kind});
    }
    return tokens;
}
