export type LiteralTokenKind = 'format' | 'escape';

export interface LiteralToken {
    kind: LiteralTokenKind;
    raw: string;
    lookupKey: string;
    start: number;
    end: number;
}

const FORMAT_SPECIFIER_REGEX =
    /^%[+\-0 #]*(?:\d+|\*)?(?:\.(?:\d+|\*))?(hh|h|ll|l|j|z|t|L)?([diuoxXfFeEgGaAcspn])/;

/**
 * 1行内の文字列リテラル・文字リテラルを走査し、カーソル位置にある
 * 書式指定子またはエスケープシーケンスを抽出する。
 */
export function findLiteralTokenAtPosition(
    lineText: string,
    character: number,
    knownKeys: ReadonlySet<string>,
    startsInBlockComment = false
): LiteralToken | null {
    if (character < 0 || character > lineText.length) {
        return null;
    }

    let inBlockComment = startsInBlockComment;
    let i = 0;

    while (i < lineText.length) {
        const ch = lineText[i];
        const next = lineText[i + 1];

        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false;
                i += 2;
                continue;
            }
            i++;
            continue;
        }

        if (ch === '/' && next === '/') {
            break;
        }

        if (ch === '/' && next === '*') {
            inBlockComment = true;
            i += 2;
            continue;
        }

        if (ch === '"' || ch === '\'') {
            const quote = ch;
            const contentStart = i + 1;
            const tokens: LiteralToken[] = [];
            let j = contentStart;
            let closed = false;

            while (j < lineText.length) {
                const c = lineText[j];
                if (c === quote) {
                    closed = true;
                    break;
                }

                if (c === '\\') {
                    const esc = lineText[j + 1];
                    if (esc === undefined) {
                        j++;
                        break;
                    }

                    let end = j + 2;
                    let lookupKey = lineText.slice(j, end);

                    if (esc === 'x') {
                        while (end < lineText.length && /[0-9a-fA-F]/.test(lineText[end])) {
                            end++;
                        }
                        lookupKey = '\\x';
                    } else if (/[0-7]/.test(esc)) {
                        let digits = 1;
                        while (digits < 3 && end < lineText.length && /[0-7]/.test(lineText[end])) {
                            end++;
                            digits++;
                        }
                        const rawOct = lineText.slice(j, end);
                        lookupKey = rawOct === '\\0' ? '\\0' : '\\ooo';
                    }

                    tokens.push({
                        kind: 'escape',
                        raw: lineText.slice(j, end),
                        lookupKey,
                        start: j,
                        end
                    });
                    j = end;
                    continue;
                }

                if (quote === '"' && c === '%') {
                    if (lineText[j + 1] === '%') {
                        tokens.push({
                            kind: 'format',
                            raw: '%%',
                            lookupKey: '%%',
                            start: j,
                            end: j + 2
                        });
                        j += 2;
                        continue;
                    }

                    const match = FORMAT_SPECIFIER_REGEX.exec(lineText.slice(j));
                    if (match) {
                        const raw = match[0];
                        const lengthMod = match[1] ?? '';
                        const conv = match[2];
                        const withMod = `%${lengthMod}${conv}`;
                        const base = `%${conv}`;
                        const lookupKey = knownKeys.has(withMod) ? withMod : base;

                        tokens.push({
                            kind: 'format',
                            raw,
                            lookupKey,
                            start: j,
                            end: j + raw.length
                        });
                        j += raw.length;
                        continue;
                    }
                }

                j++;
            }

            const contentEnd = j;
            if (character >= contentStart && character <= contentEnd) {
                const directHit = tokens.find(t => t.start <= character && character < t.end);
                if (directHit) {
                    return directHit;
                }
                const edgeHit = tokens.find(t => t.end === character);
                return edgeHit ?? null;
            }

            i = closed ? j + 1 : j;
            continue;
        }

        i++;
    }

    return null;
}
