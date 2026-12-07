/**
 * 1行からコメント（//, /* ... *\/）および文字列・文字リテラルの中身を空白に置換して除去する。
 * クォート記号（" / '）自体は残し、リテラル単体文（"" など）が空行扱いになるのを防ぐ。
 */
export function stripLineCommentsAndStrings(lineText: string): string {
    let out = '';
    let inString = false;
    let inChar = false;

    for (let i = 0; i < lineText.length; i++) {
        const ch = lineText[i];
        const next = lineText[i + 1];

        if (inString) {
            if (ch === '\\') {
                out += '  ';
                i++;
            } else if (ch === '"') {
                out += '"';
                inString = false;
            } else {
                out += ' ';
            }
            continue;
        }

        if (inChar) {
            if (ch === '\\') {
                out += '  ';
                i++;
            } else if (ch === '\'') {
                out += '\'';
                inChar = false;
            } else {
                out += ' ';
            }
            continue;
        }

        if (ch === '/' && next === '/') {
            break;
        }

        if (ch === '/' && next === '*') {
            const closeIdx = lineText.indexOf('*/', i + 2);
            if (closeIdx === -1) {
                break;
            }
            out += ' '.repeat(closeIdx + 2 - i);
            i = closeIdx + 1;
            continue;
        }

        if (ch === '"') {
            inString = true;
            out += '"';
            continue;
        }

        if (ch === '\'') {
            inChar = true;
            out += '\'';
            continue;
        }

        out += ch;
    }

    return out;
}

/**
 * セミコロンが必要とみなす単一行ステートメントのパターン。
 * 代入文、関数呼び出し、インクリメント/デクリメント、return/break/continue、
 * 変数宣言、および文字列・文字リテラル単体文（"" など）を対象とする。
 */
export const STATEMENT_PATTERN =
    /^(\b(return|break|continue)\b|.*\b[A-Za-z_]\w*\s*\(|.*=.*|.*\b[A-Za-z_]\w*\s*(\+\+|--)|.*(\+\+|--)\s*[A-Za-z_]\w*\b|\b(int|char|float|double|long|short|unsigned|signed|bool|_Bool|void|struct|enum|union)\b\s+\w+|(?:"[^"]*"|'[^']*')(?:\s+(?:"[^"]*"|'[^']*'))*\s*:?$)/;
