import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { findLiteralTokenAtPosition } from './literalTokens';
import { STATEMENT_PATTERN, stripLineCommentsAndStrings } from './semicolonHelper';

interface WordDefinition {
    description?: string;
    example?: string;
    notes?: string;
    warning?: string;
    category?: string;
    header?: string;
}

interface UiTexts {
    webview: {
        unsavedWarningTitle: string;
        unsavedWarningDescription: string;
        errorHintTitle: string;
        emptyStateTitle: string;
        emptyStateDescription: string;
        exampleLabel: string;
        warningTitle: string;
        notesSummary: string;
        headerPrefix: string;
        fallbackTypeBadge: string;
        fallbackFunctionBadge: string;
    };
    labels: {
        untitledFile: string;
        commentWordFallback: string;
        commentType: string;
        formatType: string;
        escapeType: string;
        headerType: string;
        preprocessorType: string;
        controlType: string;
        standardFunctionType: string;
        mainFunctionType: string;
        userFunctionType: string;
        returnTypeSuffix: string;
    };
    mainFunctionDefinition: WordDefinition;
    errorHints: {
        missingPrototypeStatic: string;
        missingPrototypeDiagWithName: string;
        missingPrototypeDiagGeneric: string;
        missingReturnStatic: string;
        missingReturnDiag: string;
        semicolonColonDiag: string;
        semicolonMissingDiag: string;
        semicolonColonStatic: string;
        semicolonMissingStatic: string;
    };
}

interface FunctionInfo {
    name: string;
    returnType: string;
    declarationLine: number;
    definitionLine?: number;
    hasReturn: boolean;
}

type DisplayMode = 'variable' | 'type' | 'function' | 'control' | 'preprocessor' | 'header' | 'comment' | 'format' | 'escape' | 'empty';

export function activate(context: vscode.ExtensionContext) {
    const provider = new ProgrammingSupportViewProvider(context.extensionUri);

    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider('programming-support-view', provider)
    );

    context.subscriptions.push(
        vscode.window.onDidChangeTextEditorSelection(async (e) => {
            if (e.textEditor === vscode.window.activeTextEditor) {
                await provider.updateVariableInfo(e.textEditor);
            }
        })
    );

    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(async (editor) => {
            if (editor) {
                await provider.updateVariableInfo(editor);
            }
        })
    );

    // エラー（Diagnostics）が更新されたときもパネルを更新する
    context.subscriptions.push(
        vscode.languages.onDidChangeDiagnostics(async () => {
            if (vscode.window.activeTextEditor) {
                await provider.updateVariableInfo(vscode.window.activeTextEditor);
            }
        })
    );

    // 未保存ファイルの状態変化を監視して警告を更新し、セミコロン検知の保存時キャッシュを管理する
    context.subscriptions.push(
        vscode.workspace.onDidChangeTextDocument(async (e) => {
            provider.updateUnsavedFilesWarning();
            if (e.contentChanges.length > 0) {
                await provider.clearSemicolonHintsOnEdit(e.document);
            }
        }),
        vscode.workspace.onDidSaveTextDocument(async (document) => {
            provider.updateUnsavedFilesWarning();
            await provider.checkSemicolonOnSave(document);
        }),
        vscode.workspace.onDidCloseTextDocument((document) => {
            provider.updateUnsavedFilesWarning();
            provider.clearSemicolonHints(document);
        }),
        vscode.workspace.onDidOpenTextDocument(async (document) => {
            provider.updateUnsavedFilesWarning();
            await provider.checkSemicolonOnOpen(document);
        })
    );
}

class ProgrammingSupportViewProvider implements vscode.WebviewViewProvider {
    private _view?: vscode.WebviewView;
    private _variableDefinitions: Record<string, WordDefinition> = {};
    private _functionDefinitions: Record<string, WordDefinition> = {};
    private _controlDefinitions: Record<string, WordDefinition> = {};
    private _headerDefinitions: Record<string, WordDefinition> = {};
    private _formatDefinitions: Record<string, WordDefinition> = {};
    private _formatDefinitionKeys = new Set<string>();
    private _uiTexts: UiTexts = {
        webview: {
            unsavedWarningTitle: '',
            unsavedWarningDescription: '',
            errorHintTitle: '',
            emptyStateTitle: '',
            emptyStateDescription: '',
            exampleLabel: '',
            warningTitle: '',
            notesSummary: '',
            headerPrefix: '{header}',
            fallbackTypeBadge: '',
            fallbackFunctionBadge: ''
        },
        labels: {
            untitledFile: '',
            commentWordFallback: '',
            commentType: '',
            formatType: '',
            escapeType: '',
            headerType: '',
            preprocessorType: '',
            controlType: '',
            standardFunctionType: '',
            mainFunctionType: '',
            userFunctionType: '',
            returnTypeSuffix: ''
        },
        mainFunctionDefinition: {},
        errorHints: {
            missingPrototypeStatic: '',
            missingPrototypeDiagWithName: '',
            missingPrototypeDiagGeneric: '',
            missingReturnStatic: '',
            missingReturnDiag: '',
            semicolonColonDiag: '',
            semicolonMissingDiag: '',
            semicolonColonStatic: '',
            semicolonMissingStatic: ''
        }
    };
    private _updateRequestId = 0;
    private _lastUnsavedKey = '';
    private _semicolonHintsByUri = new Map<string, string[]>();

    // 型キーワード自体を選択したときに、そのままキーとして扱う基本型の一覧
    private static readonly BASE_TYPE_KEYWORDS = new Set([
        'char', 'int', 'float', 'double', 'long', 'short',
        'unsigned', 'signed', 'void', 'bool', '_Bool'
    ]);

    // 辞書検索時に除去する型修飾子・記憶クラス指定子
    private static readonly QUALIFIERS = new Set([
        'const', 'volatile', 'static', 'extern', 'register', 'restrict', 'inline'
    ]);

    // ローカル宣言フォールバック時に型名として誤認しないための制御・予約キーワード
    private static readonly NON_TYPE_KEYWORDS = new Set([
        'return', 'if', 'else', 'while', 'for', 'switch', 'case', 'default',
        'break', 'continue', 'goto', 'sizeof', 'do', 'typedef'
    ]);

    constructor(private readonly _extensionUri: vscode.Uri) {
        this._loadDefinitions();
    }

    private _loadDefinitions(): void {
        this._variableDefinitions = this._loadJsonDefinitions('c_variable.json');
        this._functionDefinitions = this._loadJsonDefinitions('c_functions.json');
        this._controlDefinitions = this._loadJsonDefinitions('c_control.json');
        this._headerDefinitions = this._loadJsonDefinitions('c_headers.json');
        this._formatDefinitions = this._loadJsonDefinitions('c_format.json');
        this._formatDefinitionKeys = new Set(Object.keys(this._formatDefinitions));
        this._uiTexts = this._loadUiTexts();
    }

    private _loadUiTexts(): UiTexts {
        const jsonPath = path.join(this._extensionUri.fsPath, 'keywords', 'ui_texts.json');
        if (!fs.existsSync(jsonPath)) {
            console.warn('[ProgrammingSupport] ui_texts.json not found');
            return this._uiTexts;
        }
        try {
            const raw = fs.readFileSync(jsonPath, 'utf8');
            const parsed = JSON.parse(raw) as Partial<UiTexts>;
            return {
                webview: { ...this._uiTexts.webview, ...(parsed.webview ?? {}) },
                labels: { ...this._uiTexts.labels, ...(parsed.labels ?? {}) },
                mainFunctionDefinition: parsed.mainFunctionDefinition ?? this._uiTexts.mainFunctionDefinition,
                errorHints: { ...this._uiTexts.errorHints, ...(parsed.errorHints ?? {}) }
            };
        } catch (e) {
            console.error('[ProgrammingSupport] ui_texts.json JSON parse error:', e);
            return this._uiTexts;
        }
    }

    private _formatTemplate(template: string, params: Record<string, string | number>): string {
        return template.replace(/\{(\w+)\}/g, (_, key: string) =>
            Object.hasOwn(params, key) ? String(params[key]) : ''
        );
    }

    private _loadJsonDefinitions(fileName: string): Record<string, WordDefinition> {
        const jsonPath = path.join(this._extensionUri.fsPath, 'keywords', fileName);

        console.log(`[ProgrammingSupport] ${fileName} path:`, jsonPath);
        console.log(`[ProgrammingSupport] ${fileName} exists:`, fs.existsSync(jsonPath));

        if (!fs.existsSync(jsonPath)) {
            console.warn(`[ProgrammingSupport] ${fileName} not found`);
            return {};
        }

        try {
            const raw = fs.readFileSync(jsonPath, 'utf8');
            const parsed = JSON.parse(raw) as Record<string, WordDefinition>;
            console.log(`[ProgrammingSupport] loaded ${fileName} keys:`, Object.keys(parsed).length);
            return parsed;
        } catch (e) {
            console.error(`[ProgrammingSupport] ${fileName} JSON parse error:`, e);
            return {};
        }
    }

    public resolveWebviewView(webviewView: vscode.WebviewView) {
        this._view = webviewView;
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this._extensionUri]
        };
        webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

        webviewView.webview.onDidReceiveMessage(async (message) => {
            if (message?.type === 'ready') {
                this._sendUiTexts();
                this.updateUnsavedFilesWarning(true);
                if (vscode.window.activeTextEditor) {
                    await this.updateVariableInfo(vscode.window.activeTextEditor);
                }
            }
        });

        webviewView.onDidChangeVisibility(async () => {
            if (webviewView.visible) {
                this._sendUiTexts();
                this.updateUnsavedFilesWarning(true);
                if (vscode.window.activeTextEditor) {
                    await this.updateVariableInfo(vscode.window.activeTextEditor);
                }
            }
        });

        webviewView.onDidDispose(() => {
            if (this._view === webviewView) {
                this._view = undefined;
                this._lastUnsavedKey = '';
            }
        });

        this._sendUiTexts();
        this.updateUnsavedFilesWarning(true);
        if (vscode.window.activeTextEditor) {
            void this.updateVariableInfo(vscode.window.activeTextEditor);
        }
    }

    private _sendUiTexts(): void {
        if (!this._view) {
            return;
        }
        void this._view.webview.postMessage({
            type: 'initTexts',
            texts: this._uiTexts.webview
        });
    }

    private _getUnsavedFileNames(): string[] {
        const names: string[] = [];
        for (const doc of vscode.workspace.textDocuments) {
            if (!doc.isDirty) {
                continue;
            }
            if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') {
                continue;
            }
            const name = doc.isUntitled
                ? (doc.fileName || this._uiTexts.labels.untitledFile)
                : path.basename(doc.fileName);
            if (!names.includes(name)) {
                names.push(name);
            }
        }
        return names;
    }

    public updateUnsavedFilesWarning(force = false): void {
        if (!this._view) {
            return;
        }
        const unsavedFiles = this._getUnsavedFileNames();
        const key = unsavedFiles.join('\0');
        if (!force && key === this._lastUnsavedKey) {
            return;
        }
        this._lastUnsavedKey = key;
        void this._view.webview.postMessage({
            type: 'unsavedFiles',
            files: unsavedFiles
        });
    }

    public async checkSemicolonOnOpen(document: vscode.TextDocument): Promise<void> {
        if (document.uri.scheme !== 'file' || document.isDirty) {
            return;
        }
        const key = document.uri.toString();
        if (this._semicolonHintsByUri.has(key)) {
            return;
        }
        this._semicolonHintsByUri.set(key, this._checkMissingSemicolon(document));
        if (vscode.window.activeTextEditor?.document === document) {
            await this.updateVariableInfo(vscode.window.activeTextEditor);
        }
    }

    public async checkSemicolonOnSave(document: vscode.TextDocument): Promise<void> {
        const key = document.uri.toString();
        this._semicolonHintsByUri.set(key, this._checkMissingSemicolon(document));
        if (vscode.window.activeTextEditor?.document === document) {
            await this.updateVariableInfo(vscode.window.activeTextEditor);
        }
    }

    public async clearSemicolonHintsOnEdit(document: vscode.TextDocument): Promise<void> {
        const key = document.uri.toString();
        const prev = this._semicolonHintsByUri.get(key);
        this._semicolonHintsByUri.set(key, []);
        if (prev && prev.length > 0 && vscode.window.activeTextEditor?.document === document) {
            await this.updateVariableInfo(vscode.window.activeTextEditor);
        }
    }

    public clearSemicolonHints(document: vscode.TextDocument): void {
        this._semicolonHintsByUri.delete(document.uri.toString());
    }

    public async updateVariableInfo(editor: vscode.TextEditor) {
        if (!this._view) {
            return;
        }

        const requestId = ++this._updateRequestId;
        const position = editor.selection.active;
        const document = editor.document;
        const lineText = document.lineAt(position.line).text;
        const range = document.getWordRangeAtPosition(position);

        let mode: DisplayMode = 'empty';
        let word = '';
        let typeInfo = '情報なし';
        let definition: WordDefinition | null = null;

        const commentInfo = this._getCommentInfo(document, position);
        const literalToken = !commentInfo.isComment
            ? findLiteralTokenAtPosition(
                lineText,
                position.character,
                this._formatDefinitionKeys,
                position.line > 0
                    ? this._isInsideBlockComment(document, new vscode.Position(position.line, 0))
                    : false
            )
            : null;

        if (commentInfo.isComment) {
            mode = 'comment';
            word = commentInfo.text || this._uiTexts.labels.commentWordFallback;
            typeInfo = this._uiTexts.labels.commentType;
            definition = this._lookupDefinition(word, typeInfo);
        } else if (literalToken) {
            const formatDef = Object.hasOwn(this._formatDefinitions, literalToken.lookupKey)
                ? this._formatDefinitions[literalToken.lookupKey]
                : undefined;
            mode = literalToken.kind;
            word = literalToken.raw;
            typeInfo = formatDef?.category
                ?? (literalToken.kind === 'format'
                    ? this._uiTexts.labels.formatType
                    : this._uiTexts.labels.escapeType);
            definition = formatDef ?? null;
        } else if (this._isIncludeDirectiveAtPosition(lineText, position)) {
            const headerName = this._extractIncludeHeaderAtPosition(lineText, position);
            const headerDef = headerName && Object.hasOwn(this._headerDefinitions, headerName)
                ? this._headerDefinitions[headerName]
                : undefined;
            if (headerDef && headerName) {
                mode = 'header';
                word = `<${headerName}>`;
                typeInfo = headerDef.category ?? this._uiTexts.labels.headerType;
                definition = headerDef;
            } else {
                const includeDef = Object.hasOwn(this._controlDefinitions, '#include')
                    ? this._controlDefinitions['#include']
                    : undefined;
                if (includeDef) {
                    mode = 'preprocessor';
                    word = '#include';
                    typeInfo = includeDef.category ?? this._uiTexts.labels.preprocessorType;
                    definition = includeDef;
                }
            }
        } else if (range) {
            word = document.getText(range);

            if (ProgrammingSupportViewProvider.BASE_TYPE_KEYWORDS.has(word)) {
                // "char" や "int" などの型キーワード自体を選択した場合は、
                // ホバー解析を経由せず複合型（unsigned int / long long 等）や配列宣言を判定する。
                mode = 'type';
                typeInfo = this._resolveTypeKeywordAtPosition(lineText, position, word);
                definition = this._lookupDefinition(word, typeInfo);
            } else if (Object.hasOwn(this._controlDefinitions, word)) {
                mode = 'control';
                const controlDef = this._controlDefinitions[word];
                typeInfo = controlDef.category ?? this._uiTexts.labels.controlType;
                definition = controlDef;
            } else {
                const hoverData = await vscode.commands.executeCommand<vscode.Hover[]>(
                    'vscode.executeHoverProvider',
                    document.uri,
                    position
                );

                // 後続のカーソル移動等で新しいリクエストが発行されていたら古い結果を破棄
                if (requestId !== this._updateRequestId) {
                    return;
                }

                if (hoverData && hoverData.length > 0) {
                    for (const hover of hoverData) {
                        const contents = hover.contents.map(c => {
                            if (typeof c === 'string') {
                                return c;
                            }
                            if ('language' in c && typeof c.value === 'string') {
                                return `\`\`\`${c.language}\n${c.value}\n\`\`\``;
                            }
                            return c.value;
                        }).join('\n');

                        const parsed = this._parseTypeInfo(contents, word);
                        if (parsed) {
                            typeInfo = parsed;
                            break;
                        }
                    }
                }

                // ホバーから取得できない場合（言語サーバー未準備・未導入時など）の簡易フォールバック
                if (typeInfo === '情報なし') {
                    typeInfo = this._findLocalDeclarationType(document, position, word) ?? '情報なし';
                }

                const funcDef = Object.hasOwn(this._functionDefinitions, word)
                    ? this._functionDefinitions[word]
                    : undefined;
                const userFuncInfo = !funcDef ? this._findFunctionInfo(document, word) : undefined;

                if (funcDef && (typeInfo === '関数' || typeInfo === '情報なし')) {
                    mode = 'function';
                    typeInfo = this._uiTexts.labels.standardFunctionType;
                    definition = funcDef;
                } else if (typeInfo === '関数' || userFuncInfo) {
                    mode = 'function';
                    const retSuffix = userFuncInfo
                        ? this._formatTemplate(this._uiTexts.labels.returnTypeSuffix, {
                            returnType: userFuncInfo.returnType
                        })
                        : '';
                    if (word === 'main') {
                        typeInfo = `${this._uiTexts.labels.mainFunctionType}${retSuffix}`;
                        definition = this._uiTexts.mainFunctionDefinition;
                    } else {
                        typeInfo = `${this._uiTexts.labels.userFunctionType}${retSuffix}`;
                        definition = Object.hasOwn(this._variableDefinitions, '関数')
                            ? this._variableDefinitions['関数']
                            : null;
                    }
                } else if (typeInfo === '情報なし') {
                    mode = 'empty';
                } else {
                    mode = 'variable';
                    definition = this._lookupDefinition(word, typeInfo);
                }
            }
        } else if (this._isTernaryOperatorAtPosition(lineText, position)) {
            const ternaryDef = Object.hasOwn(this._controlDefinitions, '?:')
                ? this._controlDefinitions['?:']
                : undefined;
            if (ternaryDef) {
                mode = 'control';
                word = '?:';
                typeInfo = ternaryDef.category ?? '条件分岐（演算子）';
                definition = ternaryDef;
            }
        }

        console.log('[ProgrammingSupport] mode:', mode, 'cursor word:', JSON.stringify(word));
        console.log('[ProgrammingSupport] typeInfo:', JSON.stringify(typeInfo));

        if (mode !== 'empty' && !definition) {
            console.log('[ProgrammingSupport] no definition for word/type:', word, typeInfo);
        }

        const errorHints = this._collectErrorHints(document);

        this._view.webview.postMessage({
            type: 'update',
            mode,
            word,
            typeInfo,
            line: position.line + 1,
            character: position.character + 1,
            definition,
            errorHints
        });
    }

    private _isIncludeDirectiveAtPosition(lineText: string, position: vscode.Position): boolean {
        const match = /^\s*#\s*include\b/.exec(lineText);
        if (!match) {
            return false;
        }
        const hashIdx = lineText.indexOf('#');
        return position.character >= hashIdx;
    }

    private _extractIncludeHeaderAtPosition(lineText: string, position: vscode.Position): string | null {
        const match = /^\s*#\s*include\s*<([^>\s]+)>/.exec(lineText);
        if (!match) {
            return null;
        }
        const ltIdx = lineText.indexOf('<');
        const gtIdx = lineText.indexOf('>', ltIdx);
        if (ltIdx !== -1 && gtIdx !== -1 && position.character >= ltIdx && position.character <= gtIdx + 1) {
            return match[1];
        }
        return null;
    }

    private _isTernaryOperatorAtPosition(lineText: string, position: vscode.Position): boolean {
        const col = position.character;
        const candidates = [col, col - 1];

        for (const idx of candidates) {
            if (idx < 0 || idx >= lineText.length) {
                continue;
            }
            const ch = lineText[idx];
            if (ch === '?') {
                return true;
            }
            if (ch === ':' && lineText.slice(0, idx).includes('?')) {
                return true;
            }
        }
        return false;
    }

    private _collectErrorHints(document: vscode.TextDocument): string[] {
        const hints: string[] = [];
        const key = document.uri.toString();
        if (!this._semicolonHintsByUri.has(key) && document.uri.scheme === 'file' && !document.isDirty) {
            this._semicolonHintsByUri.set(key, this._checkMissingSemicolon(document));
        }
        hints.push(...(this._semicolonHintsByUri.get(key) ?? []));

        const diagnostics = vscode.languages.getDiagnostics(document.uri);
        const { cleanLines, functions } = this._collectDocumentFunctions(document);

        hints.push(...this._checkMissingPrototypeHints(cleanLines, functions, diagnostics));
        hints.push(...this._checkMissingReturnHints(functions, diagnostics));

        return hints;
    }

    private _checkMissingPrototypeHints(
        cleanLines: string[],
        functions: Map<string, FunctionInfo>,
        diagnostics: readonly vscode.Diagnostic[]
    ): string[] {
        const hints: string[] = [];
        const warnedFuncs = new Set<string>();

        // 1. 静的解析: ファイル内に定義があるのに、最初の宣言/定義より前に呼び出されている関数を検出
        for (let lineIdx = 0; lineIdx < cleanLines.length; lineIdx++) {
            const line = cleanLines[lineIdx];
            if (!line.trim() || line.trim().startsWith('#')) {
                continue;
            }
            const callRegex = /\b([A-Za-z_]\w*)\s*\(/g;
            let match: RegExpExecArray | null;
            while ((match = callRegex.exec(line)) !== null) {
                const name = match[1];
                const info = functions.get(name);
                if (!info || info.definitionLine === undefined) {
                    continue;
                }
                if (lineIdx < info.declarationLine && !warnedFuncs.has(name)) {
                    warnedFuncs.add(name);
                    hints.push(
                        this._formatTemplate(this._uiTexts.errorHints.missingPrototypeStatic, {
                            line: lineIdx + 1,
                            name
                        })
                    );
                }
            }
        }

        // 2. Diagnostics からの補完（別ファイル・標準関数・未定義関数など）
        const diagWarnedLines = new Set<number>();
        for (const diag of diagnostics) {
            const msg = diag.message;
            const lowerMsg = msg.toLowerCase();
            if (
                lowerMsg.includes('implicit declaration of function') ||
                lowerMsg.includes('call to undeclared function') ||
                lowerMsg.includes('was not declared in this scope') ||
                msg.includes('暗黙の宣言')
            ) {
                const lineIdx = diag.range.start.line;
                const nameMatch = /['"`]([A-Za-z_]\w*)['"`]/.exec(msg);
                const funcName = nameMatch?.[1];
                if (funcName && warnedFuncs.has(funcName)) {
                    continue;
                }
                if (!diagWarnedLines.has(lineIdx)) {
                    diagWarnedLines.add(lineIdx);
                    hints.push(
                        funcName
                            ? this._formatTemplate(this._uiTexts.errorHints.missingPrototypeDiagWithName, {
                                line: lineIdx + 1,
                                name: funcName
                            })
                            : this._formatTemplate(this._uiTexts.errorHints.missingPrototypeDiagGeneric, {
                                line: lineIdx + 1
                            })
                    );
                }
            }
        }

        return hints;
    }

    private _checkMissingReturnHints(
        functions: Map<string, FunctionInfo>,
        diagnostics: readonly vscode.Diagnostic[]
    ): string[] {
        const hints: string[] = [];
        const warnedLines = new Set<number>();

        // 1. 静的解析: 戻り値型が void 以外の関数定義で return 文が見つからない場合を検出
        for (const info of functions.values()) {
            if (info.definitionLine === undefined) {
                continue;
            }
            const normalizedReturn = this._normalizeTypeForLookup(info.returnType);
            const isVoidReturn = normalizedReturn === 'void';
            if (!isVoidReturn && !info.hasReturn) {
                warnedLines.add(info.definitionLine);
                hints.push(
                    this._formatTemplate(this._uiTexts.errorHints.missingReturnStatic, {
                        line: info.definitionLine + 1,
                        name: info.name,
                        returnType: info.returnType
                    })
                );
            }
        }

        // 2. Diagnostics からの補完（条件分岐の一部経路だけ return が抜けている場合など）
        for (const diag of diagnostics) {
            const lowerMsg = diag.message.toLowerCase();
            if (
                lowerMsg.includes('control reaches end of non-void function') ||
                lowerMsg.includes('non-void function does not return a value') ||
                lowerMsg.includes('must return a value')
            ) {
                const lineIdx = diag.range.start.line;
                if (!warnedLines.has(lineIdx)) {
                    warnedLines.add(lineIdx);
                    hints.push(
                        this._formatTemplate(this._uiTexts.errorHints.missingReturnDiag, {
                            line: lineIdx + 1
                        })
                    );
                }
            }
        }

        return hints;
    }

    private _checkMissingSemicolon(document: vscode.TextDocument): string[] {
        // 1. VS Code の Diagnostics (C/C++拡張機能などのエラー) からドキュメント全体のエラーをすべて検出
        const diagnostics = vscode.languages.getDiagnostics(document.uri);
        const diagLines = new Set<number>();

        for (const diag of diagnostics) {
            const msg = diag.message;
            const lowerMsg = msg.toLowerCase();
            if (
                lowerMsg.includes("expected ';'") ||
                lowerMsg.includes("expected a ';'") ||
                lowerMsg.includes("missing ';'") ||
                msg.includes("';' が必要です")
            ) {
                diagLines.add(diag.range.start.line);
            }
        }

        if (diagLines.size > 0) {
            const sortedLines = Array.from(diagLines).sort((a, b) => a - b);
            return sortedLines.map((lineIdx) => {
                const errorLine = lineIdx + 1;
                const errorLineText = this._stripLineCommentsAndStrings(
                    document.lineAt(lineIdx).text
                ).trim();
                if (errorLineText.endsWith(':')) {
                    return this._formatTemplate(this._uiTexts.errorHints.semicolonColonDiag, {
                        line: errorLine
                    });
                }
                return this._formatTemplate(this._uiTexts.errorHints.semicolonMissingDiag, {
                    line: errorLine
                });
            });
        }

        // 2. 簡易的な静的解析（C/C++拡張機能が入っていない環境や、入力直後向けの補助チェック）
        const hints: string[] = [];
        for (let i = 0; i < document.lineCount; i++) {
            const err = this._checkLineSemicolonError(document.lineAt(i).text, document, i);
            if (err === 'colon') {
                hints.push(
                    this._formatTemplate(this._uiTexts.errorHints.semicolonColonStatic, {
                        line: i + 1
                    })
                );
            } else if (err === 'missing') {
                hints.push(
                    this._formatTemplate(this._uiTexts.errorHints.semicolonMissingStatic, {
                        line: i + 1
                    })
                );
            }
        }

        return hints;
    }

    private _checkLineSemicolonError(lineText: string, document: vscode.TextDocument, lineNumber: number): 'missing' | 'colon' | null {
        // コメントと文字列・文字リテラル内容を除去してトリム
        const codeText = this._stripLineCommentsAndStrings(lineText).trim();

        if (!codeText) {
            return null; // 空行やコメントのみの行はスキップ
        }

        // ブロックコメント内ならスキップ
        const firstNonSpace = Math.max(0, lineText.search(/\S/));
        if (this._isInsideBlockComment(document, new vscode.Position(lineNumber, firstNonSpace))) {
            return null;
        }

        // プリプロセッサ指令 (#include, #define など) はセミコロン不要
        if (codeText.startsWith('#')) {
            return null;
        }

        // すでにセミコロン、開き波括弧、カンマ、行継続バックスラッシュで終わっている場合はOK
        if (/[;{,\\]$/.test(codeText)) {
            return null;
        }

        // 閉じ波括弧 '}' で終わる行のうち、struct/enum/union定義や初期化子の末尾はセミコロンが必要
        if (codeText.endsWith('}')) {
            return this._isClosingBraceRequiringSemicolon(document, lineNumber, codeText) ? 'missing' : null;
        }

        // case文、default文、ラベル宣言（識別子:）はコロンで終わるのが正常構文なので除外
        if (/^(case\s+[^:]+|default|[A-Za-z_]\w*)\s*:$/.test(codeText)) {
            return null;
        }

        // do { ... } while (...) の末尾はセミコロン必須のため除外しない
        const isDoWhile = this._isDoWhileClosing(document, lineNumber, codeText);
        if (isDoWhile) {
            return codeText.endsWith(':') ? 'colon' : 'missing';
        }

        // if, for, while, switch, else などの制御構文は除外
        if (/^(if|for|while|switch)\s*\(.*\)$/.test(codeText) || /^else\b/.test(codeText)) {
            return null;
        }

        // 複数行にまたがる式・関数呼び出しの途中行は除外（ただしインクリメント/デクリメントの ++ / -- は除外しない）
        if (this._isMultilineContinuation(document, lineNumber, codeText)) {
            return null;
        }

        // 次の行が '{' で始まっていれば関数定義や制御構文とみなす
        if (lineNumber + 1 < document.lineCount) {
            const nextLine = this._stripLineCommentsAndStrings(document.lineAt(lineNumber + 1).text).trim();
            if (nextLine.startsWith('{')) {
                return null;
            }
        }

        // 代入文、一般的な関数呼び出し、インクリメント/デクリメント、return/break/continue、変数宣言、リテラル単体文を判定
        if (!STATEMENT_PATTERN.test(codeText)) {
            return null;
        }

        // 末尾がコロン（:）で終わっている場合は「セミコロンの代わりにコロンが入力されている」ミス
        if (codeText.endsWith(':')) {
            return 'colon';
        }

        return 'missing';
    }

    private _isDoWhileClosing(document: vscode.TextDocument, lineNumber: number, codeText: string): boolean {
        if (/^\}\s*while\s*\(.*\)\s*:?$/.test(codeText)) {
            return true;
        }
        if (!/^while\s*\(.*\)\s*:?$/.test(codeText)) {
            return false;
        }
        // 直前の非空行が '}' で終わっていれば do { ... } while (...) の閉じとみなす
        for (let i = lineNumber - 1; i >= 0; i--) {
            const prev = this._stripLineCommentsAndStrings(document.lineAt(i).text).trim();
            if (!prev) {
                continue;
            }
            return prev.endsWith('}');
        }
        return false;
    }

    private _isClosingBraceRequiringSemicolon(
        document: vscode.TextDocument,
        lineNumber: number,
        codeText: string
    ): boolean {
        // 単一行の struct/enum/union 定義や配列初期化子
        if (/^(?:typedef\s+)?(?:struct|enum|union)\b/.test(codeText) || /=.*\{.*\}$/.test(codeText)) {
            return true;
        }

        // 複数行の場合、対応する '{' を遡ってヘッダを確認する
        let depth = 0;
        for (let i = lineNumber; i >= 0; i--) {
            const line = this._stripLineCommentsAndStrings(document.lineAt(i).text);
            for (let j = line.length - 1; j >= 0; j--) {
                if (line[j] === '}') {
                    depth++;
                } else if (line[j] === '{') {
                    depth--;
                    if (depth === 0) {
                        const beforeBrace = line.slice(0, j).trim();
                        if (beforeBrace) {
                            return /^(?:typedef\s+)?(?:struct|enum|union)\b/.test(beforeBrace) || beforeBrace.endsWith('=');
                        }
                        // '{' が行頭にある場合は直前の非空行を確認
                        for (let k = i - 1; k >= 0; k--) {
                            const prev = this._stripLineCommentsAndStrings(document.lineAt(k).text).trim();
                            if (prev) {
                                return /^(?:typedef\s+)?(?:struct|enum|union)\b/.test(prev) || prev.endsWith('=');
                            }
                        }
                        return false;
                    }
                }
            }
        }
        return false;
    }

    private _isMultilineContinuation(document: vscode.TextDocument, lineNumber: number, codeText: string): boolean {
        // 開き括弧や二項演算子等で終わっている行（++ / -- は除外）
        if (/[(\[=*/%&|^<>?]$/.test(codeText)) {
            return true;
        }
        if ((codeText.endsWith('+') && !codeText.endsWith('++')) ||
            (codeText.endsWith('-') && !codeText.endsWith('--'))) {
            return true;
        }

        // 行内で括弧が閉じていない場合
        let parenDepth = 0;
        for (const ch of codeText) {
            if (ch === '(') {
                parenDepth++;
            } else if (ch === ')' && parenDepth > 0) {
                parenDepth--;
            }
        }
        if (parenDepth > 0) {
            return true;
        }

        // 次の非空行が閉じ括弧や二項演算子で始まる場合は継続中とみなす
        for (let i = lineNumber + 1; i < document.lineCount; i++) {
            const next = this._stripLineCommentsAndStrings(document.lineAt(i).text).trim();
            if (!next) {
                continue;
            }
            if (/^[)\]]|^(&&|\|\||[+\-*/%&|^<>=?])/.test(next) && !/^(?:\+\+|--)/.test(next)) {
                return true;
            }
            break;
        }

        return false;
    }

    private _getCommentInfo(
        document: vscode.TextDocument,
        position: vscode.Position
    ): { isComment: boolean; text?: string } {
        const scan = this._scanUpToPosition(document, position);
        if (!scan.inBlockComment && !scan.inLineComment) {
            return { isComment: false };
        }

        const lineText = document.lineAt(position.line).text;
        if (scan.inLineComment && scan.lineCommentStartInLine !== null) {
            const text = lineText
                .slice(scan.lineCommentStartInLine)
                .replace(/^\/\/\s*/, '')
                .trim();
            return { isComment: true, text: text || this._uiTexts.labels.commentWordFallback };
        }

        const start = scan.blockCommentStartInLine ?? 0;
        let segment = lineText.slice(start);
        if (segment.trimStart().startsWith('/*')) {
            segment = segment.trimStart().replace(/^\/\*\s*/, '');
        } else {
            segment = segment.replace(/^\s*\*\s?/, '');
        }

        const endIdx = segment.indexOf('*/');
        if (endIdx !== -1) {
            segment = segment.slice(0, endIdx);
        }

        return { isComment: true, text: segment.trim() || this._uiTexts.labels.commentWordFallback };
    }

    private _isInsideBlockComment(document: vscode.TextDocument, position: vscode.Position): boolean {
        return this._scanUpToPosition(document, position).inBlockComment;
    }

    private _scanUpToPosition(
        document: vscode.TextDocument,
        position: vscode.Position
    ): {
        inBlockComment: boolean;
        inLineComment: boolean;
        blockCommentStartInLine: number | null;
        lineCommentStartInLine: number | null;
    } {
        let inBlockComment = false;

        for (let i = 0; i <= position.line; i++) {
            const line = document.lineAt(i).text;
            const isTargetLine = i === position.line;
            const limit = isTargetLine ? position.character : line.length;

            let inString = false;
            let inChar = false;
            let inLineComment = false;
            let blockCommentStartInLine: number | null = inBlockComment ? 0 : null;
            let lineCommentStartInLine: number | null = null;

            for (let j = 0; j < line.length; j++) {
                const ch = line[j];
                const next = line[j + 1];

                if (inBlockComment) {
                    if (ch === '*' && next === '/') {
                        if (isTargetLine && limit <= j + 1) {
                            return {
                                inBlockComment: true,
                                inLineComment: false,
                                blockCommentStartInLine,
                                lineCommentStartInLine: null
                            };
                        }
                        inBlockComment = false;
                        blockCommentStartInLine = null;
                        j++;
                        continue;
                    }
                    if (isTargetLine && j >= limit) {
                        return {
                            inBlockComment: true,
                            inLineComment: false,
                            blockCommentStartInLine,
                            lineCommentStartInLine: null
                        };
                    }
                    continue;
                }

                if (inLineComment) {
                    if (isTargetLine) {
                        return {
                            inBlockComment: false,
                            inLineComment: true,
                            blockCommentStartInLine: null,
                            lineCommentStartInLine
                        };
                    }
                    break;
                }

                if (inString) {
                    if (ch === '\\') {
                        j++;
                    } else if (ch === '"') {
                        inString = false;
                    }
                    if (isTargetLine && j >= limit) {
                        return {
                            inBlockComment: false,
                            inLineComment: false,
                            blockCommentStartInLine: null,
                            lineCommentStartInLine: null
                        };
                    }
                    continue;
                }

                if (inChar) {
                    if (ch === '\\') {
                        j++;
                    } else if (ch === '\'') {
                        inChar = false;
                    }
                    if (isTargetLine && j >= limit) {
                        return {
                            inBlockComment: false,
                            inLineComment: false,
                            blockCommentStartInLine: null,
                            lineCommentStartInLine: null
                        };
                    }
                    continue;
                }

                if (ch === '/' && next === '/') {
                    inLineComment = true;
                    lineCommentStartInLine = j;
                    if (isTargetLine && limit >= j) {
                        return {
                            inBlockComment: false,
                            inLineComment: true,
                            blockCommentStartInLine: null,
                            lineCommentStartInLine
                        };
                    }
                    break;
                }

                if (ch === '/' && next === '*') {
                    inBlockComment = true;
                    blockCommentStartInLine = j;
                    if (isTargetLine && limit === j) {
                        return {
                            inBlockComment: true,
                            inLineComment: false,
                            blockCommentStartInLine,
                            lineCommentStartInLine: null
                        };
                    }
                    j++;
                    continue;
                }

                if (isTargetLine && j >= limit) {
                    return {
                        inBlockComment: false,
                        inLineComment: false,
                        blockCommentStartInLine: null,
                        lineCommentStartInLine: null
                    };
                }

                if (ch === '"') {
                    inString = true;
                } else if (ch === '\'') {
                    inChar = true;
                }
            }

            if (isTargetLine) {
                return {
                    inBlockComment,
                    inLineComment,
                    blockCommentStartInLine,
                    lineCommentStartInLine
                };
            }
        }

        return {
            inBlockComment: false,
            inLineComment: false,
            blockCommentStartInLine: null,
            lineCommentStartInLine: null
        };
    }

    private _resolveTypeKeywordAtPosition(
        lineText: string,
        position: vscode.Position,
        word: string
    ): string {
        // コメントを除去してトークン位置を抽出する（文字列・ブロックコメント開始手前まで）
        const codePart = this._stripLineCommentsAndStrings(lineText);
        const tokenRegex = /[A-Za-z_]\w*/g;
        const tokens: Array<{ text: string; start: number; end: number }> = [];
        let m: RegExpExecArray | null;
        while ((m = tokenRegex.exec(codePart)) !== null) {
            tokens.push({ text: m[0], start: m.index, end: m.index + m[0].length });
        }

        const currentIdx = tokens.findIndex(
            t => position.character >= t.start && position.character <= t.end
        );
        if (currentIdx === -1) {
            return word;
        }

        // 前後に隣接する基本型キーワードを連結して複合型（unsigned int / long long 等）を組み立てる
        let left = currentIdx;
        while (left > 0 && ProgrammingSupportViewProvider.BASE_TYPE_KEYWORDS.has(tokens[left - 1].text)) {
            left--;
        }
        let right = currentIdx;
        while (right + 1 < tokens.length && ProgrammingSupportViewProvider.BASE_TYPE_KEYWORDS.has(tokens[right + 1].text)) {
            right++;
        }

        const compositeType = tokens.slice(left, right + 1).map(t => t.text).join(' ');
        const afterType = codePart.slice(tokens[right].end);

        // 型直後の宣言子が「識別子[...]」の場合のみ配列宣言とみなす（配列アクセス式やコメントでの誤爆を防止）
        if (/^\s*(?:\*\s*)*[A-Za-z_]\w*\s*\[/.test(afterType)) {
            return `${compositeType}[]`;
        }
        return compositeType;
    }

    private _stripLineCommentsAndStrings(lineText: string): string {
        return stripLineCommentsAndStrings(lineText);
    }

    private _parseTypeInfo(contents: string, word: string): string | undefined {
        const normalized = contents.replace(/\r\n/g, '\n').trim();
        const escapedWord = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

        // すべてのコードブロックを順番に抽出し、ブロックがない場合は全文を対象にする
        const blocks: string[] = [];
        const blockRegex = /```(?:[^\n]*)\n([\s\S]*?)```/g;
        let matchBlock: RegExpExecArray | null;
        while ((matchBlock = blockRegex.exec(normalized)) !== null) {
            blocks.push(matchBlock[1].trim());
        }
        if (blocks.length === 0) {
            blocks.push(normalized);
        }

        // 関数ポインタ宣言: 例 `int (*fp)(int, int)`
        const funcPtrRegex = new RegExp(
            `^(.+?)\\(\\s*\\*\\s*\\b${escapedWord}\\b(?:\\s*\\[[^\\]]*\\])*\\s*\\)\\s*\\(([^)]*)\\)`
        );
        // 関数シグネチャ: 先頭が型・修飾子（または関数名のみ）で `word(...)` の形式
        const funcSigRegex = new RegExp(
            `^(?:(?:[A-Za-z_][\\w\\s\\*]*?)\\s+)?\\b${escapedWord}\\s*\\([^)]*\\)`
        );
        const declPattern = new RegExp(
            `^(.+?)\\s*(\\**)\\s*\\b${escapedWord}\\b\\s*(\\[[^\\]]*\\](?:\\s*\\[[^\\]]*\\])*)?`
        );

        for (const block of blocks) {
            for (const rawLine of block.split('\n')) {
                // C/C++拡張機能のホバー先頭に付く種別ラベルを除去
                const line = rawLine
                    .trim()
                    .replace(/^\((?:local variable|parameter|global variable|field|static|struct|enum|function)\)\s*/i, '');

                if (!line || line.startsWith('//') || line.startsWith('/*')) {
                    continue;
                }

                const funcPtrMatch = line.match(funcPtrRegex);
                if (funcPtrMatch) {
                    const retType = this._normalizePointerSpacing(funcPtrMatch[1].trim());
                    const params = funcPtrMatch[2].trim();
                    return `${retType} (*)(${params})`;
                }

                // 説明文中の `word(` 誤認を防ぐため、Cの関数シグネチャ構文のみを関数と判定
                if (funcSigRegex.test(line)) {
                    const prefix = line.slice(0, line.search(new RegExp(`\\b${escapedWord}\\s*\\(`))).trim();
                    const looksLikeDeclaration = !prefix || /^[A-Za-z_][\w\s\*]*$/.test(prefix);
                    if (looksLikeDeclaration) {
                        return '関数';
                    }
                }

                const match = line.match(declPattern);
                if (match) {
                    let type = this._normalizePointerSpacing(match[1].trim());
                    const stars = match[2] ?? '';
                    const brackets = match[3] ?? '';
                    if (stars) {
                        type += stars;
                    }
                    if (brackets) {
                        type += this._normalizeBrackets(brackets);
                    }
                    if (type) {
                        return type;
                    }
                }
            }
        }

        // clangd などの "Type: `int`" 形式に対応
        const typeLineMatch = normalized.match(/^Type:\s*`([^`]+)`/m);
        if (typeLineMatch) {
            return typeLineMatch[1].trim();
        }

        return undefined;
    }

    private _normalizePointerSpacing(typeText: string): string {
        return typeText.replace(/\s*(\*+)\s*/g, '$1').trim();
    }

    private _normalizeBrackets(bracketsText: string): string {
        const dims = bracketsText.match(/\[[^\]]*\]/g);
        return dims ? dims.map(() => '[]').join('') : '';
    }

    private _normalizeTypeForLookup(typeInfo: string): string {
        let base = typeInfo.trim();
        const isArray = base.includes('[') || base.includes(']');
        base = base.replace(/\s*\[[^\]]*\]/g, '').trim();

        const tokens = base
            .split(/\s+/)
            .filter(t => t.length > 0 && !ProgrammingSupportViewProvider.QUALIFIERS.has(t))
            .map(t => (t === '_Bool' ? 'bool' : t));
        const cleaned = this._normalizePointerSpacing(tokens.join(' '));

        if (isArray) {
            return `${cleaned}[]`;
        }
        return cleaned;
    }

    private _lookupDefinition(word: string, typeInfo: string): WordDefinition | null {
        const isTypeKeyword = ProgrammingSupportViewProvider.BASE_TYPE_KEYWORDS.has(word);
        if (!isTypeKeyword && Object.hasOwn(this._variableDefinitions, word)) {
            return this._variableDefinitions[word];
        }

        if (typeInfo !== '情報なし') {
            const normalized = this._normalizeTypeForLookup(typeInfo);
            console.log('[ProgrammingSupport] normalized baseType for search:', JSON.stringify(normalized));

            const candidates = this._buildLookupCandidates(normalized);
            for (const key of candidates) {
                if (Object.hasOwn(this._variableDefinitions, key)) {
                    console.log('[ProgrammingSupport] definition found by key:', key);
                    return this._variableDefinitions[key];
                }
            }
        }

        if (Object.hasOwn(this._variableDefinitions, word)) {
            return this._variableDefinitions[word];
        }

        return null;
    }

    private _buildLookupCandidates(normalizedType: string): string[] {
        const candidates: string[] = [normalizedType];
        const isArray = normalizedType.endsWith('[]');
        const withoutArray = isArray ? normalizedType.slice(0, -2).trim() : normalizedType;

        // 符号修飾子 (unsigned / signed) を除いた基底型でフォールバック（例: unsigned int -> int）
        const withoutSign = withoutArray
            .split(/\s+/)
            .filter(t => t !== 'unsigned' && t !== 'signed')
            .join(' ');
        if (withoutSign && withoutSign !== withoutArray) {
            candidates.push(isArray ? `${withoutSign}[]` : withoutSign);
        }

        // 複合整数・浮動小数点型のフォールバック（例: long long int -> long long -> long, short int -> short）
        const baseForSimplify = withoutSign || withoutArray;
        if (baseForSimplify.endsWith(' int') && baseForSimplify !== 'int') {
            const strippedInt = baseForSimplify.slice(0, -4).trim();
            candidates.push(isArray ? `${strippedInt}[]` : strippedInt);
        }
        if (baseForSimplify === 'long long' || baseForSimplify === 'long long int') {
            candidates.push(isArray ? 'long[]' : 'long');
        } else if (baseForSimplify === 'long double') {
            candidates.push(isArray ? 'double[]' : 'double');
        }

        // ポインタ型・配列型の汎用フォールバック
        if (normalizedType.endsWith('*') || normalizedType.includes('(*)')) {
            candidates.push('ポインタ');
        }
        if (isArray) {
            candidates.push('配列');
            if (withoutSign) {
                candidates.push(withoutSign);
            }
        }

        return candidates;
    }

    private _findLocalDeclarationType(
        document: vscode.TextDocument,
        position: vscode.Position,
        word: string
    ): string | undefined {
        const cleanLines = this._stripCommentsAndStrings(document, position.line);
        const candidates = this._collectVisibleStatementsAndParams(cleanLines, position.line);

        for (const candidate of candidates) {
            const found = this._extractTypeFromDeclaration(candidate, word);
            if (found) {
                return found;
            }
        }
        return undefined;
    }

    private _stripCommentsAndStrings(document: vscode.TextDocument, maxLine: number): string[] {
        const result: string[] = [];
        let inBlockComment = false;

        for (let i = 0; i <= maxLine; i++) {
            const line = document.lineAt(i).text;
            let out = '';
            let inString = false;
            let inChar = false;

            for (let j = 0; j < line.length; j++) {
                const ch = line[j];
                const next = line[j + 1];

                if (inBlockComment) {
                    out += ' ';
                    if (ch === '*' && next === '/') {
                        out += ' ';
                        inBlockComment = false;
                        j++;
                    }
                    continue;
                }
                if (inString) {
                    out += ' ';
                    if (ch === '\\' && j + 1 < line.length) {
                        out += ' ';
                        j++;
                    } else if (ch === '"') {
                        inString = false;
                    }
                    continue;
                }
                if (inChar) {
                    out += ' ';
                    if (ch === '\\' && j + 1 < line.length) {
                        out += ' ';
                        j++;
                    } else if (ch === '\'') {
                        inChar = false;
                    }
                    continue;
                }
                if (ch === '/' && next === '/') {
                    break;
                }
                if (ch === '/' && next === '*') {
                    out += '  ';
                    inBlockComment = true;
                    j++;
                    continue;
                }
                if (ch === '"') {
                    inString = true;
                    out += ' ';
                    continue;
                }
                if (ch === '\'') {
                    inChar = true;
                    out += ' ';
                    continue;
                }
                out += ch;
            }
            result.push(out);
        }

        return result;
    }

    private _collectVisibleStatementsAndParams(cleanLines: string[], currentLine: number): string[] {
        // カーソル位置から先頭へ向かって {} の深さを追跡し、
        // 兄弟ブロックをスキップしながら現在のスコープ・親スコープ・関数仮引数を収集する
        const collected: string[] = [];
        let braceDepth = 0;
        let parenDepth = 0;
        let stmtChars: string[] = [];
        let expectParamList = false;
        let paramChars: string[] = [];
        let paramParenDepth = 0;

        const flushStmt = () => {
            const stmt = stmtChars.reverse().join('').trim();
            stmtChars = [];
            if (stmt) {
                collected.push(stmt);
            }
        };

        for (let lineIdx = currentLine; lineIdx >= 0; lineIdx--) {
            const line = cleanLines[lineIdx];
            for (let charIdx = line.length - 1; charIdx >= 0; charIdx--) {
                const ch = line[charIdx];

                if (expectParamList) {
                    if (/\s/.test(ch) && paramParenDepth === 0) {
                        continue;
                    }
                    if (ch === ')' && paramParenDepth === 0) {
                        paramParenDepth = 1;
                        continue;
                    }
                    if (paramParenDepth > 0) {
                        if (ch === ')') {
                            paramParenDepth++;
                        } else if (ch === '(') {
                            paramParenDepth--;
                            if (paramParenDepth === 0) {
                                const paramList = paramChars.reverse().join('').trim();
                                paramChars = [];
                                expectParamList = false;
                                for (const param of this._splitTopLevel(paramList, ',')) {
                                    if (param.trim()) {
                                        collected.push(param.trim());
                                    }
                                }
                                continue;
                            }
                        }
                        paramChars.push(ch);
                        continue;
                    }
                    // '{' の直前が ')' でなければ仮引数リストではない
                    expectParamList = false;
                }

                if (ch === '}') {
                    if (braceDepth === 0) {
                        flushStmt();
                    }
                    braceDepth++;
                    continue;
                }

                if (ch === '{') {
                    if (braceDepth > 0) {
                        braceDepth--;
                    } else {
                        // 外側のスコープへ抜ける: 直前にある仮引数リスト `(...)` を検査対象にする
                        flushStmt();
                        expectParamList = true;
                        paramChars = [];
                        paramParenDepth = 0;
                    }
                    continue;
                }

                if (braceDepth > 0) {
                    continue;
                }

                if (ch === ')') {
                    parenDepth++;
                } else if (ch === '(' && parenDepth > 0) {
                    parenDepth--;
                }

                if (ch === ';' && parenDepth === 0) {
                    flushStmt();
                    continue;
                }

                stmtChars.push(ch);
            }
            if (braceDepth === 0 && !expectParamList) {
                stmtChars.push(' ');
            } else if (expectParamList && paramParenDepth > 0) {
                paramChars.push(' ');
            }
        }

        flushStmt();
        return collected;
    }

    private _extractTypeFromDeclaration(declText: string, word: string): string | undefined {
        const escapedWord = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!new RegExp(`\\b${escapedWord}\\b`).test(declText)) {
            return undefined;
        }

        // プリプロセッサ行は除外
        const trimmed = declText.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            return undefined;
        }

        // 先頭の型指定子（修飾子・struct/enum/union・複合型・typedef名）を抽出
        const typeHeadRegex = new RegExp(
            `^((?:(?:const|volatile|static|extern|register|restrict|inline)\\s+)*` +
            `(?:(?:struct|enum|union)\\s+[A-Za-z_]\\w*` +
            `|(?:(?:unsigned|signed|long|short)\\s+)*(?:char|int|float|double|long|short|void|bool|_Bool)` +
            `|(?:unsigned|signed|long|short)` +
            `|[A-Za-z_]\\w*))` +
            `(?:\\s+|(?=\\*))([\\s\\S]+)$`
        );

        const headMatch = trimmed.match(typeHeadRegex);
        if (!headMatch) {
            return undefined;
        }

        const rawType = headMatch[1].replace(/\s+/g, ' ').trim();
        if (ProgrammingSupportViewProvider.NON_TYPE_KEYWORDS.has(rawType)) {
            return undefined;
        }

        const declaratorsPart = headMatch[2].trim();
        const declarators = this._splitTopLevel(declaratorsPart, ',');

        const funcPtrDeclRegex = new RegExp(
            `^\\(\\s*\\*\\s*\\b${escapedWord}\\b(?:\\s*\\[[^\\]]*\\])*\\s*\\)\\s*\\(([^)]*)\\)$`
        );
        const normalDeclRegex = new RegExp(
            `^(\\**)\\s*\\b${escapedWord}\\b\\s*(\\[[^\\]]*\\](?:\\s*\\[[^\\]]*\\])*)?$`
        );

        for (const decl of declarators) {
            const beforeInit = this._splitTopLevel(decl, '=')[0].trim();
            if (!beforeInit) {
                continue;
            }

            const funcPtrMatch = beforeInit.match(funcPtrDeclRegex);
            if (funcPtrMatch) {
                return `${rawType} (*)(${funcPtrMatch[1].trim()})`;
            }

            const normalMatch = beforeInit.match(normalDeclRegex);
            if (normalMatch) {
                let type = rawType;
                if (normalMatch[1]) {
                    type += normalMatch[1];
                }
                if (normalMatch[2]) {
                    type += this._normalizeBrackets(normalMatch[2]);
                }
                return type;
            }
        }

        return undefined;
    }

    private _splitTopLevel(text: string, delimiter: ',' | '='): string[] {
        const parts: string[] = [];
        let current = '';
        let parenDepth = 0;
        let bracketDepth = 0;
        let braceDepth = 0;

        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (ch === '(') {
                parenDepth++;
            } else if (ch === ')' && parenDepth > 0) {
                parenDepth--;
            } else if (ch === '[') {
                bracketDepth++;
            } else if (ch === ']' && bracketDepth > 0) {
                bracketDepth--;
            } else if (ch === '{') {
                braceDepth++;
            } else if (ch === '}' && braceDepth > 0) {
                braceDepth--;
            } else if (ch === delimiter && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
                parts.push(current);
                current = '';
                if (delimiter === '=') {
                    // '=' は最初のトップレベル出現だけ分割すればよい
                    parts.push(text.slice(i + 1));
                    return parts;
                }
                continue;
            }
            current += ch;
        }
        parts.push(current);
        return parts;
    }

    private _findFunctionInfo(document: vscode.TextDocument, word: string): FunctionInfo | undefined {
        const { functions } = this._collectDocumentFunctions(document);
        return functions.get(word);
    }

    private _collectDocumentFunctions(document: vscode.TextDocument): {
        cleanLines: string[];
        functions: Map<string, FunctionInfo>;
    } {
        const cleanLines = this._stripCommentsAndStrings(document, Math.max(0, document.lineCount - 1));
        const functions = new Map<string, FunctionInfo>();

        let braceDepth = 0;
        let topLevelBuffer = '';
        let bufferStartLine = 0;
        let activeFunc: FunctionInfo | null = null;
        let funcBodyText = '';

        for (let lineIdx = 0; lineIdx < cleanLines.length; lineIdx++) {
            const line = cleanLines[lineIdx];
            const trimmed = line.trim();

            if (braceDepth === 0 && trimmed.startsWith('#')) {
                topLevelBuffer = '';
                continue;
            }

            for (let charIdx = 0; charIdx < line.length; charIdx++) {
                const ch = line[charIdx];

                if (braceDepth === 0) {
                    if (ch === ';') {
                        const parsed = this._parseFunctionHeader(topLevelBuffer);
                        if (parsed) {
                            const existing = functions.get(parsed.name);
                            if (existing) {
                                existing.declarationLine = Math.min(existing.declarationLine, bufferStartLine);
                            } else {
                                functions.set(parsed.name, {
                                    name: parsed.name,
                                    returnType: parsed.returnType,
                                    declarationLine: bufferStartLine,
                                    hasReturn: false
                                });
                            }
                        }
                        topLevelBuffer = '';
                    } else if (ch === '{') {
                        const parsed = this._parseFunctionHeader(topLevelBuffer);
                        if (parsed) {
                            const existing = functions.get(parsed.name);
                            const info: FunctionInfo = existing ?? {
                                name: parsed.name,
                                returnType: parsed.returnType,
                                declarationLine: bufferStartLine,
                                hasReturn: false
                            };
                            info.returnType = parsed.returnType;
                            info.declarationLine = Math.min(info.declarationLine, bufferStartLine);
                            info.definitionLine = bufferStartLine;
                            info.hasReturn = false;
                            functions.set(parsed.name, info);
                            activeFunc = info;
                            funcBodyText = '';
                        }
                        topLevelBuffer = '';
                        braceDepth = 1;
                    } else {
                        if (!topLevelBuffer.trim() && !/\s/.test(ch)) {
                            bufferStartLine = lineIdx;
                        }
                        topLevelBuffer += ch;
                    }
                } else {
                    funcBodyText += ch;
                    if (ch === '{') {
                        braceDepth++;
                    } else if (ch === '}') {
                        braceDepth--;
                        if (braceDepth === 0) {
                            if (activeFunc) {
                                activeFunc.hasReturn = /\breturn\b/.test(funcBodyText);
                                activeFunc = null;
                            }
                            funcBodyText = '';
                        }
                    }
                }
            }

            if (braceDepth === 0) {
                topLevelBuffer += ' ';
            } else {
                funcBodyText += ' ';
            }
        }

        return { cleanLines, functions };
    }

    private _parseFunctionHeader(headerText: string): { name: string; returnType: string } | null {
        const normalized = headerText.replace(/\s+/g, ' ').trim();
        if (!normalized || normalized.includes('=') || normalized.startsWith('typedef ')) {
            return null;
        }
        const match = /^(.+?[\s*])([A-Za-z_]\w*)\s*\(([^;{}]*)\)$/.exec(normalized);
        if (!match) {
            return null;
        }
        const returnType = this._normalizePointerSpacing(match[1].trim());
        const name = match[2];
        if (!returnType || ProgrammingSupportViewProvider.NON_TYPE_KEYWORDS.has(name)) {
            return null;
        }
        return { name, returnType };
    }

    private _getHtmlForWebview(webview: vscode.Webview): string {
        const htmlPath = path.join(this._extensionUri.fsPath, 'media', 'webview.html');

        if (!fs.existsSync(htmlPath)) {
            return `<html><body>Error: HTML file not found at ${htmlPath}</body></html>`;
        }

        let html = fs.readFileSync(htmlPath, 'utf8');
        const nonce = this._getNonce();
        html = html.replace(/{{nonce}}/g, nonce);
        return html;
    }

    private _getNonce(): string {
        let text = '';
        const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        for (let i = 0; i < 16; i++) {
            text += possible.charAt(Math.floor(Math.random() * possible.length));
        }
        return text;
    }
}