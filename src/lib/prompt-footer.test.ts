import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type * as readline from 'node:readline';
import test from 'node:test';
import { footerPosition, footerSequence, PromptFooter, promptRule } from './prompt-footer.js';

const ESC = '\x1b';

test('the footer makes room first, then draws each line under the typed line and restores the cursor', () => {
  const sequence = footerSequence({ cursorRow: 0, cursorCol: 7, lastRow: 0 }, ['menu', 'status']);
  assert.equal(sequence, `\n\n${ESC}[2A${ESC}[8G${ESC}7${ESC}[1B\r${ESC}[2Kmenu${ESC}[1B\r${ESC}[2Kstatus${ESC}[J${ESC}8`);
});

test('with the cursor inside a wrapped line the footer starts below the last row', () => {
  const sequence = footerSequence({ cursorRow: 0, cursorCol: 3, lastRow: 2 }, ['status']);
  assert.ok(sequence.startsWith(`\n\n\n${ESC}[3A${ESC}[4G${ESC}7${ESC}[2B`));
});

test('an empty footer clears everything under the typed line', () => {
  assert.equal(footerSequence({ cursorRow: 0, cursorCol: 2, lastRow: 0 }, []), `\n${ESC}[1A${ESC}[3G${ESC}7${ESC}[1B\r${ESC}[J${ESC}8`);
});

test('footerPosition finds the last row of a line that wraps', () => {
  assert.deepEqual(footerPosition('> ', 'hello', { rows: 0, cols: 7 }, 80), { cursorRow: 0, cursorCol: 7, lastRow: 0 });
  assert.equal(footerPosition('\x1b[1m> \x1b[22m', 'x'.repeat(100), { rows: 1, cols: 22 }, 80).lastRow, 1);
  assert.equal(footerPosition('> ', 'x'.repeat(78), { rows: 1, cols: 0 }, 80).lastRow, 1, 'a full row moves the cursor down');
});

class FakeOutput extends EventEmitter {
  columns = 40;
  written: string[] = [];
  write(text: string): boolean {
    this.written.push(text);
    return true;
  }
}

function setup() {
  const input = new EventEmitter();
  const output = new FakeOutput();
  const rl = { line: '', getPrompt: () => '> ', getCursorPos: () => ({ rows: 0, cols: 2 + rl.line.length }) };
  const asked: { typed: string; columns: number }[] = [];
  const footer = new PromptFooter(
    rl as unknown as readline.Interface,
    input as unknown as NodeJS.ReadStream,
    output as unknown as NodeJS.WriteStream,
    (typed, columns) => {
      asked.push({ typed, columns });
      return [`[${typed}]`];
    }
  );
  return { input, output, rl, asked, footer };
}

test('the footer redraws after each key while shown, and stops after a submit', () => {
  const { input, output, rl, asked, footer } = setup();
  input.emit('keypress');
  assert.equal(output.written.length, 0, 'nothing drawn before show()');

  footer.show();
  rl.line = '/re';
  input.emit('keypress');
  assert.deepEqual(asked.map((a) => a.typed), ['', '/re']);
  assert.equal(asked[0].columns, 39, 'one column spare');
  assert.match(output.written.at(-1)!, /\[\/re\]/);

  footer.hideAfterSubmit();
  assert.equal(output.written.at(-1), `${ESC}[J`);
  input.emit('keypress');
  output.emit('resize');
  assert.equal(asked.length, 2, 'no drawing once hidden');
  footer.dispose();
});

test('erase wipes the footer but keeps it active; dispose stops listening', () => {
  const { input, output, asked, footer } = setup();
  footer.show();
  footer.erase();
  assert.match(output.written.at(-1)!, new RegExp(`${ESC.replace('\x1b', '\\x1b')}\\[J`));
  output.emit('resize');
  assert.equal(asked.length, 2);
  footer.dispose();
  input.emit('keypress');
  assert.equal(input.listenerCount('keypress'), 0);
  assert.equal(output.listenerCount('resize'), 0);
});

test('promptRule draws a line of the given width, at least one cell', () => {
  assert.equal(promptRule(5), '─────');
  assert.equal(promptRule(0), '─');
  assert.equal(promptRule(3, (text) => `<${text}>`), '<───>');
});

test('the footer appends the pinned bar to every write, so a clear never leaves it wiped', () => {
  const input = new EventEmitter();
  const output = new FakeOutput();
  const rl = { line: '', getPrompt: () => '> ', getCursorPos: () => ({ rows: 0, cols: 2 }) };
  const footer = new PromptFooter(
    rl as unknown as readline.Interface,
    input as unknown as NodeJS.ReadStream,
    output as unknown as NodeJS.WriteStream,
    () => ['menu'],
    () => '<bar>'
  );
  assert.equal(footer.showing, false);
  footer.show();
  assert.equal(footer.showing, true);
  assert.ok(output.written.at(-1)!.endsWith('<bar>'));
  footer.erase();
  assert.ok(output.written.at(-1)!.endsWith('<bar>'));
  footer.hideAfterSubmit();
  assert.equal(output.written.at(-1), `${ESC}[J<bar>`);
  assert.equal(footer.showing, false);
  footer.dispose();
});

test('after a submit the footer can leave the bottom rule under the line', () => {
  const { output, footer } = setup();
  footer.show();
  footer.hideAfterSubmit('-----');
  assert.equal(output.written.at(-1), `${ESC}[J-----\n`);
  assert.equal(footer.showing, false);
  footer.hideAfterSubmit('-----');
  assert.equal(output.written.at(-1), `${ESC}[J-----\n`, 'a second call writes nothing more');
  assert.equal(output.written.filter((w) => w.includes('-----')).length, 1);
  footer.dispose();
});
