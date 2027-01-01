import test from 'node:test';
import assert from 'node:assert/strict';
import { extractJson, findMatchingBrace, JsonExtractError, previewText } from '../src/json.js';

test('extractJson parses raw JSON text', () => {
  assert.deepEqual(extractJson('{"a":1,"b":[2,3]}'), { a: 1, b: [2, 3] });
});

test('extractJson parses fenced json blocks', () => {
  const text = 'Here is the plan:\n\n```json\n{"verdict":"approve","issues":[]}\n```\n\nThanks.';
  assert.deepEqual(extractJson(text), { verdict: 'approve', issues: [] });
});

test('extractJson handles fences without language and with CRLF', () => {
  const text = 'Sure!\r\n```\r\n{"ok":true}\r\n```\r\n';
  assert.deepEqual(extractJson(text), { ok: true });
});

test('extractJson prefers the last valid fenced block', () => {
  const text = [
    'Example:',
    '```json',
    '{"verdict":"revise"}',
    '```',
    'Final answer:',
    '```json',
    '{"verdict":"approve"}',
    '```',
  ].join('\n');
  assert.deepEqual(extractJson(text), { verdict: 'approve' });
});

test('extractJson ignores invalid fences and falls through to prose JSON', () => {
  const text = 'Example (invalid):\n```json\n{not json}\n```\nActual: {"answer": 42}';
  assert.deepEqual(extractJson(text), { answer: 42 });
});

test('extractJson finds JSON embedded in prose', () => {
  const text = 'I reviewed the code. Result: {"decision":"reject","must_fix":["add tests"]} — done.';
  assert.deepEqual(extractJson(text), { decision: 'reject', must_fix: ['add tests'] });
});

test('extractJson handles nested objects, braces in strings and escaped quotes', () => {
  const value = {
    title: 'Fix {braces} "and" escapes',
    phases: [
      { title: 'One', meta: { note: 'a } b { c' } },
      { title: 'Two', meta: { note: 'quote \\" here' } },
    ],
  };
  const text = `Preamble {not json} then ${JSON.stringify(value)} trailing text`;
  assert.deepEqual(extractJson(text), value);
});

test('extractJson picks the last valid top-level object in prose', () => {
  const text = 'Draft {"step":1} and final {"step":2,"done":true}';
  assert.deepEqual(extractJson(text), { step: 2, done: true });
});

test('extractJson throws JsonExtractError on empty or non-JSON text', () => {
  assert.throws(() => extractJson(''), JsonExtractError);
  assert.throws(() => extractJson('   \n '), JsonExtractError);
  assert.throws(() => extractJson('no json at all here'), (err) => {
    assert.ok(err instanceof JsonExtractError);
    assert.equal(err.snippet, 'no json at all here');
    return true;
  });
});

test('findMatchingBrace respects strings and escapes', () => {
  const s = 'x {"a":"}" , "b":{"c":"\\"}"}} y';
  const start = s.indexOf('{');
  const end = findMatchingBrace(s, start);
  assert.equal(s.slice(start, end + 1), '{"a":"}" , "b":{"c":"\\"}"}}');
  assert.equal(findMatchingBrace('{"a":1', 0), -1);
});

test('previewText collapses whitespace and truncates', () => {
  assert.equal(previewText('  a\n\n  b\tc  '), 'a b c');
  assert.equal(previewText('abcdef', 4), 'abcd…');
});
