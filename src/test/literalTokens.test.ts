import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { findLiteralTokenAtPosition } from '../literalTokens';

suite('LiteralTokens Test Suite', () => {
	const formatJsonPath = path.resolve(__dirname, '../../keywords/c_format.json');
	const formatJson = JSON.parse(fs.readFileSync(formatJsonPath, 'utf8')) as Record<string, unknown>;
	const knownKeys = new Set(Object.keys(formatJson));

	test('c_format.json contains expected format and escape keys', () => {
		for (const key of ['%d', '%f', '%lf', '%s', '%c', '%x', '%p', '%zu', '%%', '\\n', '\\t', '\\0', '\\\\', '\\x', '\\ooo']) {
			assert.ok(knownKeys.has(key), `Missing key in c_format.json: ${key}`);
		}
	});

	test('extracts basic format specifiers at start, middle, and end positions', () => {
		const line = 'printf("Age: %d\\n", age);';
		const pctIdx = line.indexOf('%d');

		const atPct = findLiteralTokenAtPosition(line, pctIdx, knownKeys);
		assert.deepStrictEqual(atPct, {
			kind: 'format',
			raw: '%d',
			lookupKey: '%d',
			start: pctIdx,
			end: pctIdx + 2
		});

		const atChar = findLiteralTokenAtPosition(line, pctIdx + 1, knownKeys);
		assert.strictEqual(atChar?.lookupKey, '%d');

		// 隣接する \n の開始位置では \n が優先される
		const atNextToken = findLiteralTokenAtPosition(line, pctIdx + 2, knownKeys);
		assert.strictEqual(atNextToken?.kind, 'escape');
		assert.strictEqual(atNextToken?.lookupKey, '\\n');
	});

	test('normalizes width, precision, and length modifiers', () => {
		const line1 = 'printf("%05d %.2f %-10s", a, b, s);';
		const tokD = findLiteralTokenAtPosition(line1, line1.indexOf('%05d') + 2, knownKeys);
		assert.strictEqual(tokD?.raw, '%05d');
		assert.strictEqual(tokD?.lookupKey, '%d');

		const tokF = findLiteralTokenAtPosition(line1, line1.indexOf('%.2f') + 1, knownKeys);
		assert.strictEqual(tokF?.raw, '%.2f');
		assert.strictEqual(tokF?.lookupKey, '%f');

		const tokS = findLiteralTokenAtPosition(line1, line1.indexOf('%-10s') + 3, knownKeys);
		assert.strictEqual(tokS?.raw, '%-10s');
		assert.strictEqual(tokS?.lookupKey, '%s');

		const line2 = 'printf("%lld %lf %zu %hhd", x, y, z, c);';
		assert.strictEqual(findLiteralTokenAtPosition(line2, line2.indexOf('%lld'), knownKeys)?.lookupKey, '%lld');
		assert.strictEqual(findLiteralTokenAtPosition(line2, line2.indexOf('%lf'), knownKeys)?.lookupKey, '%lf');
		assert.strictEqual(findLiteralTokenAtPosition(line2, line2.indexOf('%zu'), knownKeys)?.lookupKey, '%zu');
		assert.strictEqual(findLiteralTokenAtPosition(line2, line2.indexOf('%hhd'), knownKeys)?.lookupKey, '%d');
	});

	test('handles %% without misinterpreting following letter as specifier', () => {
		const line = 'printf("100%%d", x);';
		const idx = line.indexOf('%%');
		const tok = findLiteralTokenAtPosition(line, idx + 1, knownKeys);
		assert.strictEqual(tok?.raw, '%%');
		assert.strictEqual(tok?.lookupKey, '%%');

		// 終端境界（idx + 2）では %% のままであり、%d とは誤認されない
		const atEnd = findLiteralTokenAtPosition(line, idx + 2, knownKeys);
		assert.strictEqual(atEnd?.lookupKey, '%%');

		// 'd' の後ろでは null
		assert.strictEqual(findLiteralTokenAtPosition(line, idx + 3, knownKeys), null);
	});

	test('extracts escape sequences in string and char literals', () => {
		const strLine = 'printf("A\\tB\\x41\\033\\0");';
		assert.strictEqual(findLiteralTokenAtPosition(strLine, strLine.indexOf('\\t'), knownKeys)?.lookupKey, '\\t');
		assert.strictEqual(findLiteralTokenAtPosition(strLine, strLine.indexOf('\\x41') + 2, knownKeys)?.lookupKey, '\\x');
		assert.strictEqual(findLiteralTokenAtPosition(strLine, strLine.indexOf('\\033') + 1, knownKeys)?.lookupKey, '\\ooo');
		assert.strictEqual(findLiteralTokenAtPosition(strLine, strLine.indexOf('\\0"'), knownKeys)?.lookupKey, '\\0');

		const charLine = "char c = '\\''; char nl = '\\n';";
		assert.strictEqual(findLiteralTokenAtPosition(charLine, charLine.indexOf("\\'"), knownKeys)?.lookupKey, "\\'");
		assert.strictEqual(findLiteralTokenAtPosition(charLine, charLine.indexOf('\\n') + 1, knownKeys)?.lookupKey, '\\n');
	});

	test('handles \\\\ without misinterpreting following character as escape', () => {
		const line = 'printf("C:\\\\new");';
		const idx = line.indexOf('\\\\');
		const tok = findLiteralTokenAtPosition(line, idx + 1, knownKeys);
		assert.strictEqual(tok?.raw, '\\\\');
		assert.strictEqual(tok?.lookupKey, '\\\\');

		// 終端境界（idx + 2）では \\ のままであり、\n とは誤認されない
		const atEnd = findLiteralTokenAtPosition(line, idx + 2, knownKeys);
		assert.strictEqual(atEnd?.lookupKey, '\\\\');

		// 'n' の後ろは通常の文字なので null
		assert.strictEqual(findLiteralTokenAtPosition(line, idx + 3, knownKeys), null);
	});

	test('handles escaped quotes inside string literals', () => {
		const line = 'printf("\\"%d\\"\\n", x);';
		assert.strictEqual(findLiteralTokenAtPosition(line, line.indexOf('\\"'), knownKeys)?.lookupKey, '\\"');
		assert.strictEqual(findLiteralTokenAtPosition(line, line.indexOf('%d'), knownKeys)?.lookupKey, '%d');
		assert.strictEqual(findLiteralTokenAtPosition(line, line.indexOf('\\n'), knownKeys)?.lookupKey, '\\n');
	});

	test('ignores modulo operator, char % literal, and comments', () => {
		const modLine = 'int r = a % d;';
		assert.strictEqual(findLiteralTokenAtPosition(modLine, modLine.indexOf('%'), knownKeys), null);

		const charPct = "char p = '%';";
		assert.strictEqual(findLiteralTokenAtPosition(charPct, charPct.indexOf('%'), knownKeys), null);

		const commentLine = '// printf("%d\\n", x);';
		assert.strictEqual(findLiteralTokenAtPosition(commentLine, commentLine.indexOf('%d'), knownKeys), null);

		const blockCommentLine = '/* "%d" */ printf("%s", s);';
		assert.strictEqual(findLiteralTokenAtPosition(blockCommentLine, blockCommentLine.indexOf('%d'), knownKeys), null);
		assert.strictEqual(findLiteralTokenAtPosition(blockCommentLine, blockCommentLine.indexOf('%s'), knownKeys)?.lookupKey, '%s');

		const contBlock = 'still comment "%d" */ printf("%d", x);';
		assert.strictEqual(findLiteralTokenAtPosition(contBlock, contBlock.indexOf('%d'), knownKeys, true), null);
		assert.strictEqual(findLiteralTokenAtPosition(contBlock, contBlock.lastIndexOf('%d'), knownKeys, true)?.lookupKey, '%d');
	});
});
