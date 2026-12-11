import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizePaste, PasteCollector, pasteInsertion, PasteStore } from './paste.js';

test('normalizePaste keeps text, newlines and tabs, and drops escapes and control characters', () => {
  assert.equal(normalizePaste('a\r\nb\rc\nd'), 'a\nb\nc\nd');
  assert.equal(normalizePaste('x\ty'), 'x\ty');
  assert.equal(normalizePaste('\x1b[31mred\x1b[0m\x07 \x1bMok\x00'), 'red ok');
});

test('a collected paste never reaches readline as keys, newlines included', () => {
  const collector = new PasteCollector();
  assert.equal(collector.key('a', 'a'), undefined, 'ordinary keys pass');
  assert.equal(collector.key('paste-start', '\x1b[200~'), 'taken');
  assert.equal(collector.pasting, true);
  for (const [name, sequence] of [['l', 'l'], ['return', '\r'], ['enter', '\n'], ['tab', '\t'], ['m', 'm']]) {
    assert.equal(collector.key(name, sequence), 'taken');
  }
  assert.deepEqual(collector.key('paste-end', '\x1b[201~'), { text: 'l\n\tm' }, 'a pasted CR LF is one newline');
  assert.equal(collector.pasting, false);
  assert.equal(collector.key('return', '\r'), undefined, 'Enter after the paste submits as usual');
  assert.deepEqual(new PasteCollector().key('paste-end', '\x1b[201~'), { text: '' }, 'a stray end is harmless');
});

test('one line is typed as is; several lines become a placeholder that expands on submit', () => {
  const store = new PasteStore();
  assert.equal(pasteInsertion('npm test\n', store), 'npm test', 'a trailing newline is dropped');
  assert.equal(pasteInsertion('a\tb', store), 'a b', 'a tab would ask readline to complete');
  const first = pasteInsertion('line 1\nline 2\nline 3\n', store);
  assert.equal(first, '[Pasted text #1 +3 lines]');
  const second = pasteInsertion('x\ny', store);
  assert.equal(second, '[Pasted text #2 +2 lines]');
  assert.equal(store.expand(`fix this: ${first} and ${second}`), 'fix this: line 1\nline 2\nline 3 and x\ny');
  assert.equal(store.expand('[Pasted text #9 +2 lines]'), '[Pasted text #9 +2 lines]', 'unknown ids stay as typed');
  assert.equal(pasteInsertion('y\nes'), 'y es', 'without a store (a y/n question) lines are joined');
});
