import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  BottomPanel,
  layoutPanel,
  MAX_INPUT_ROWS,
  promptRule,
  rowsSequence,
  SilentOutput,
  wrapInput,
  type InputView,
  type PanelParts,
} from './bottom-panel.js';

const ESC = '\x1b';
const paint = { prompt: (text: string, active: boolean) => (active ? `<${text}>` : `(${text})`), rule: (width: number) => '-'.repeat(width) };

test('promptRule draws a line of the given width, at least one cell', () => {
  assert.equal(promptRule(5), '─────');
  assert.equal(promptRule(0), '─');
  assert.equal(promptRule(3, (text) => `<${text}>`), '<───>');
});

test('wrapInput breaks the prompt and line into rows and finds the cursor', () => {
  assert.deepEqual(wrapInput('> ', 'hello', 5, 10), { rows: ['> hello'], caretRow: 0, caretCol: 7, promptCells: 2 });
  assert.deepEqual(wrapInput('> ', 'hello', 0, 10).caretCol, 2);
  const long = wrapInput('> ', 'abcdefghijkl', 12, 5);
  assert.deepEqual(long.rows, ['> abc', 'defgh', 'ijkl']);
  assert.deepEqual([long.caretRow, long.caretCol], [2, 4]);
  const full = wrapInput('> ', 'abc', 3, 5);
  assert.deepEqual([full.rows, full.caretRow, full.caretCol], [['> abc', ''], 1, 0], 'a full row moves the cursor down');
  const wide = wrapInput('> ', '日本語', 3, 6);
  assert.deepEqual(wide.rows, ['> 日本', '語'], 'wide characters take two cells and never split');
  assert.equal(wrapInput('> ', 'a\tb', 3, 10).rows[0], '> a?b', 'control characters cannot reach the terminal');
  assert.equal(wrapInput('a very long question ', 'y', 1, 8).promptCells, 0, 'a prompt wider than a row is not styled');
});

const input = (line = '', prompt = '> '): InputView => ({ prompt, line, cursor: line.length });
const parts = (extra = 0, status = 2): PanelParts => ({
  extra: Array.from({ length: extra }, (_, i) => `menu ${i}`),
  status: Array.from({ length: status }, (_, i) => `status ${i}`),
});

test('layoutPanel stacks rule, input, rule, extra lines and status at the bottom', () => {
  const layout = layoutPanel(20, 41, input('hi'), parts(2), paint, true);
  assert.deepEqual(layout.rows, ['-'.repeat(40), '<> >hi', '-'.repeat(40), 'menu 0', 'menu 1', 'status 0', 'status 1']);
  assert.equal(layout.height, 7);
  assert.equal(layout.top, 14);
  assert.deepEqual(layout.caret, { row: 15, col: 5 });
  assert.equal(layoutPanel(20, 41, input(), parts(), paint, false).rows[1], '(> )', 'the idle box is dimmed');
});

test('on a short screen the menu goes first, then the status bar, then input rows', () => {
  const short = layoutPanel(10, 41, input('x'), parts(10), paint, true);
  assert.equal(short.height, 7, 'three rows stay for the conversation');
  assert.deepEqual(short.rows.slice(3), ['menu 0', 'menu 1', 'status 0', 'status 1']);
  const tiny = layoutPanel(6, 41, input('x'), parts(3), paint, true);
  assert.deepEqual(tiny.rows, ['-'.repeat(40), '<> >x', '-'.repeat(40)], 'no room for the status bar');
  const tall = layoutPanel(40, 11, input('y'.repeat(200)), parts(0, 0), paint, true);
  assert.equal(tall.height, MAX_INPUT_ROWS + 2, 'long input scrolls inside the box');
  assert.equal(tall.caret.row, tall.top + MAX_INPUT_ROWS, 'and the cursor stays in view');
});

test('rowsSequence writes every row at its absolute place', () => {
  assert.equal(rowsSequence({ rows: ['a', 'b'], height: 2, top: 9, caret: { row: 9, col: 1 } }), `${ESC}[9;1H${ESC}[2Ka${ESC}[10;1H${ESC}[2Kb`);
});

class FakeOutput extends EventEmitter {
  isTTY = true;
  rows = 20;
  columns = 41;
  written: string[] = [];
  write(text: string): boolean {
    this.written.push(text);
    return true;
  }
  get all(): string {
    return this.written.join('');
  }
}

function setup() {
  const output = new FakeOutput();
  const state = { view: input(), extra: 0, status: 2 };
  const panel = new BottomPanel(output, {
    input: () => state.view,
    parts: (_columns, active) => parts(active ? state.extra : 0, state.status),
    paint,
  });
  return { output, state, panel };
}

test('start makes room under the cursor, confines scrolling above the panel and draws it', () => {
  const { output, panel } = setup();
  panel.start();
  const first = output.written[0];
  assert.ok(first.startsWith(`${ESC}D`.repeat(5) + `${ESC}[5A${ESC}7${ESC}[1;15r${ESC}8`), 'five panel rows: region 1..15');
  assert.ok(first.includes(`${ESC}[16;1H${ESC}[2K${'-'.repeat(40)}`));
  assert.ok(first.endsWith(`${ESC}8${ESC}[?25h`), 'in the output phase the cursor goes back where it was');
  panel.stop();
});

test('a question puts the cursor in the box and asks the terminal where output stands', () => {
  const { output, state, panel } = setup();
  panel.start();
  output.written = [];
  state.view = input('hey');
  panel.beginInput();
  assert.equal(output.written[0], `${ESC}[6n`);
  assert.ok(output.all.endsWith(`${ESC}[17;6H${ESC}[?25h`), 'cursor after "> hey"');
  assert.equal(panel.inputActive, true);
  assert.equal(panel.cursorReport(4, 1), true);
  assert.equal(panel.cursorReport(4, 1), false, 'only the expected answer is taken');

  output.written = [];
  state.view = input();
  panel.endInput('> hey');
  assert.ok(output.all.startsWith(`${ESC}[4;1H> hey\n`), 'the echo goes where output continues');
  assert.equal(panel.inputActive, false);
  panel.stop();
});

test('output that ended mid-line continues on a new line', () => {
  const { output, panel } = setup();
  panel.start();
  panel.beginInput();
  panel.cursorReport(7, 12);
  output.written = [];
  panel.endInput('> x');
  assert.ok(output.all.startsWith(`${ESC}[7;12H\n> x\n`));
  panel.stop();
});

test('a taller panel scrolls the conversation up only as far as it would be covered, and gives it back', () => {
  const { output, state, panel } = setup();
  panel.start();
  panel.beginInput();
  panel.cursorReport(14, 1); // output near the bottom of region 1..15
  output.written = [];
  state.extra = 4; // the menu opens: region becomes 1..11
  panel.render();
  assert.ok(output.all.startsWith(`${ESC}[15;1H${ESC}D${ESC}D${ESC}D${ESC}[1;11r`), 'scrolled up 3 (row 14 → 11)');

  output.written = [];
  state.extra = 0; // the menu closes: region 1..15 again
  panel.render();
  assert.ok(output.all.includes(`${ESC}[1;15r`));
  assert.ok(output.all.includes(`${ESC}[1;1H${ESC}M${ESC}M${ESC}M`), 'scrolled back down 3');
  output.written = [];
  panel.endInput('> /');
  assert.ok(output.all.startsWith(`${ESC}[14;1H> /`), 'output continues where it was');
  panel.stop();
});

test('the menu closing with the submit brings the conversation back before the echo', () => {
  const { output, state, panel } = setup();
  panel.start();
  panel.beginInput();
  panel.cursorReport(15, 1);
  state.extra = 6;
  panel.render();
  output.written = [];
  panel.endInput('> /status'); // the parts are idle now: no menu
  const all = output.all;
  assert.ok(all.indexOf(`${ESC}M`) < all.indexOf('> /status'));
  assert.ok(all.includes(`${ESC}[15;1H> /status`));
  panel.stop();
});

test('growing before the terminal answered is corrected when the answer comes', () => {
  const { state, panel, output } = setup();
  panel.start();
  panel.beginInput();
  state.extra = 2; // region 1..15 → 1..13, assumed output at 15: scrolled 2
  panel.render();
  assert.equal(panel.cursorReport(9, 1), true); // asked before the scroll: row 9 is now row 7
  output.written = [];
  state.extra = 0;
  state.view = input();
  panel.endInput('x');
  assert.ok(output.all.includes(`${ESC}[9;1Hx`), 'row 7, plus the 2 rows given back');
  panel.stop();
});

test('print writes into the conversation while a question is open, then reopens it', () => {
  const { output, panel } = setup();
  panel.start();
  panel.beginInput();
  panel.cursorReport(5, 1);
  output.written = [];
  panel.print('notice\n');
  const all = output.all;
  assert.ok(all.indexOf(`${ESC}[5;1H`) < all.indexOf('notice'));
  assert.ok(all.indexOf('notice') < all.lastIndexOf(`${ESC}[6n`), 'asks again where output stands');
  assert.equal(panel.inputActive, true);
  panel.stop();
});

test('stop resets the region, wipes the panel and leaves the cursor where output continues', () => {
  const { output, panel } = setup();
  const exits = process.listenerCount('exit');
  panel.start();
  assert.equal(process.listenerCount('exit'), exits + 1);
  panel.beginInput();
  panel.cursorReport(6, 1);
  output.written = [];
  panel.stop();
  assert.ok(output.all.startsWith(`${ESC}[6;1H`));
  assert.ok(output.all.endsWith(`${ESC}7${ESC}[r${ESC}[16;1H${ESC}[J${ESC}8${ESC}[?25h`));
  assert.equal(process.listenerCount('exit'), exits);
  assert.equal(output.listenerCount('resize'), 0);
  output.written = [];
  panel.render();
  assert.equal(output.written.length, 0, 'nothing drawn once stopped');
});

test('a resize re-pins the panel for the new size', () => {
  const { output, panel } = setup();
  panel.start();
  output.written = [];
  output.rows = 30;
  output.emit('resize');
  assert.ok(output.all.startsWith(`${ESC}7${ESC}[r${ESC}8${ESC}[J`), 'output phase: the old panel after the cursor is wiped');
  assert.ok(output.all.includes(`${ESC}[1;25r`));
  assert.ok(output.all.includes(`${ESC}[26;1H`));

  panel.beginInput();
  panel.cursorReport(28, 1);
  output.written = [];
  output.rows = 12;
  output.emit('resize');
  assert.ok(output.all.includes(`${ESC}[8;1H${ESC}[J${ESC}[1;7r`), 'input phase: output kept inside the smaller region');
  panel.stop();
});

test('without a terminal the panel stays out of the way', () => {
  const { output, panel } = setup();
  output.isTTY = false;
  panel.start();
  panel.beginInput();
  panel.render();
  assert.equal(output.written.length, 0);
  panel.endInput('> echoed');
  assert.deepEqual(output.written, ['> echoed\n']);
});

test('SilentOutput swallows what readline writes and reports the real size', () => {
  const silent = new SilentOutput({ columns: 120, rows: 40 });
  assert.equal(silent.write('ignored'), true);
  assert.equal(silent.columns, 120);
  assert.equal(silent.rows, 40);
  assert.equal(new SilentOutput({}).columns, 80);
});
