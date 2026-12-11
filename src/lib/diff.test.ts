import assert from 'node:assert/strict';
import test from 'node:test';
import { lineDiff } from './diff.js';

test('lineDiff marks removed and added lines between unchanged ones', () => {
  assert.deepEqual(lineDiff('a\nb\nc', 'a\nB\nc'), [
    { type: 'same', text: 'a' },
    { type: 'del', text: 'b' },
    { type: 'add', text: 'B' },
    { type: 'same', text: 'c' },
  ]);
});

test('lineDiff shows every line of a new file as added', () => {
  assert.deepEqual(lineDiff('', 'x\ny').filter((l) => l.type === 'add').map((l) => l.text), ['x', 'y']);
});

test('lineDiff cuts long unchanged runs down to the context lines', () => {
  const old = Array.from({ length: 50 }, (_, i) => `line${i}`).join('\n');
  const diff = lineDiff(old, old.replace('line25', 'X'), 2);
  assert.deepEqual(diff[0], { type: 'skip', text: '... 23 unchanged lines ...' });
  assert.equal(diff.filter((l) => l.type === 'same').length, 4);
  assert.deepEqual(diff.at(-1), { type: 'skip', text: '... 22 unchanged lines ...' });
});

test('lineDiff returns nothing when the texts are equal', () => {
  assert.deepEqual(lineDiff('a\nb', 'a\nb'), []);
});

test('lineDiff summarises a change too large to diff', () => {
  const big = (prefix: string) => Array.from({ length: 2500 }, (_, i) => `${prefix}${i}`).join('\n');
  const diff = lineDiff(big('a'), big('b'));
  assert.equal(diff.length, 1);
  assert.match(diff[0].text, /large change: 2500 lines -> 2500 lines/);
});
