import * as assert from 'assert';
import { STATEMENT_PATTERN, stripLineCommentsAndStrings } from '../semicolonHelper';

suite('SemicolonHelper Test Suite', () => {
	test('preserves quotes while stripping string and char contents', () => {
		assert.strictEqual(stripLineCommentsAndStrings('""').trim(), '""');
		assert.strictEqual(stripLineCommentsAndStrings('"hello"').trim(), '"     "');
		assert.strictEqual(stripLineCommentsAndStrings("'a'").trim(), "' '");
		assert.strictEqual(stripLineCommentsAndStrings('"" // comment').trim(), '""');
		assert.strictEqual(stripLineCommentsAndStrings('/* "" */').trim(), '');
	});

	test('matches literal-only statements without semicolon or with colon', () => {
		for (const line of ['""', '"hello"', "'a'", '"foo" "bar"', '"":']) {
			const codeText = stripLineCommentsAndStrings(line).trim();
			assert.ok(STATEMENT_PATTERN.test(codeText), `Expected STATEMENT_PATTERN to match: ${line}`);
		}
	});

	test('does not break existing statement patterns or comment-only lines', () => {
		assert.strictEqual(stripLineCommentsAndStrings('// int x = 1').trim(), '');
		assert.ok(STATEMENT_PATTERN.test(stripLineCommentsAndStrings('printf("http://example.com")').trim()));
		assert.ok(STATEMENT_PATTERN.test(stripLineCommentsAndStrings('int x = 10').trim()));
		assert.ok(STATEMENT_PATTERN.test(stripLineCommentsAndStrings('i++').trim()));
	});
});
