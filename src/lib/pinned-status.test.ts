import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  canPin,
  drawSequence,
  MIN_PINNED_ROWS,
  PinnedStatus,
  pinSequence,
  releaseSequence,
  RESET_REGION,
} from './pinned-status.js';

const ESC = '\x1b';

test('canPin needs a TTY height and enough rows left for the prompt', () => {
  assert.equal(canPin(undefined, 2), false);
  assert.equal(canPin(MIN_PINNED_ROWS - 1, 2), false);
  assert.equal(canPin(MIN_PINNED_ROWS, 2), true);
  assert.equal(canPin(40, 0), false);
  assert.equal(canPin(12, 9), false, 'at least four rows stay for scrolling');
});

test('pinSequence makes room under the cursor, then sets the region inside a save and restore', () => {
  assert.equal(pinSequence(30, 2), `\n\n${ESC}[2A${ESC}7${ESC}[1;28r${ESC}8`);
});

test('drawSequence writes every reserved row at an absolute position and puts the cursor back', () => {
  assert.equal(
    drawSequence(30, 2, ['one', 'two', 'three']),
    `${ESC}7${ESC}[29;1H${ESC}[2Kone${ESC}[30;1H${ESC}[2Ktwo${ESC}8`
  );
  assert.equal(drawSequence(30, 2, ['one']), `${ESC}7${ESC}[29;1H${ESC}[2Kone${ESC}[30;1H${ESC}[2K${ESC}8`, 'missing lines are blank');
});

test('releaseSequence resets the region and wipes the bottom rows', () => {
  assert.equal(releaseSequence(30, 2), `${ESC}7${ESC}[r${ESC}[29;1H${ESC}[J${ESC}8`);
  assert.equal(RESET_REGION, `${ESC}7${ESC}[r${ESC}8`);
});

class FakeOutput extends EventEmitter {
  isTTY = true;
  rows = 30;
  columns = 50;
  written: string[] = [];
  write(text: string): boolean {
    this.written.push(text);
    return true;
  }
}

function setup(redrawBelow?: () => boolean) {
  const output = new FakeOutput();
  const widths: number[] = [];
  const pinned = new PinnedStatus(output, {
    reserved: 2,
    lines: (columns) => {
      widths.push(columns);
      return ['top', 'bottom'];
    },
    ...(redrawBelow ? { redrawBelow } : {}),
  });
  return { output, widths, pinned };
}

test('start pins the bar and draws it; stop releases the screen and stops listening', () => {
  const { output, widths, pinned } = setup();
  assert.equal(pinned.active, false);
  assert.equal(pinned.sequence(), '');
  pinned.start();
  assert.equal(pinned.active, true);
  assert.deepEqual(output.written, [pinSequence(30, 2), drawSequence(30, 2, ['top', 'bottom'])]);
  assert.equal(widths[0], 49, 'one column spare');
  pinned.start();
  assert.equal(output.written.length, 2, 'a second start does nothing');

  pinned.stop();
  assert.equal(pinned.active, false);
  assert.equal(output.written.at(-1), releaseSequence(30, 2));
  assert.equal(output.listenerCount('resize'), 0);
  pinned.draw();
  assert.equal(output.written.length, 3, 'nothing drawn once stopped');
});

test('a short terminal is not pinned until a resize makes room, and a shrink unpins it', () => {
  const { output, pinned } = setup();
  output.rows = 6;
  pinned.start();
  assert.equal(pinned.active, false);
  assert.equal(output.written.length, 0);

  output.rows = 24;
  output.emit('resize');
  assert.equal(pinned.active, true);
  assert.ok(output.written.includes(pinSequence(24, 2)));
  assert.equal(output.written.at(-1), `${ESC}[J${drawSequence(24, 2, ['top', 'bottom'])}`, 'stale rows wiped, bar redrawn');

  output.written = [];
  output.rows = 5;
  output.emit('resize');
  assert.equal(pinned.active, false);
  assert.deepEqual(output.written, [RESET_REGION, `${ESC}[J`]);
  pinned.stop();
  assert.deepEqual(output.written, [RESET_REGION, `${ESC}[J`], 'nothing left to release');
});

test('on resize the footer redraws the rows under the cursor when it is shown', () => {
  let footerShown = true;
  let redraws = 0;
  const { output, pinned } = setup(() => {
    redraws++;
    return footerShown;
  });
  pinned.start();
  output.written = [];
  output.rows = 40;
  output.emit('resize');
  assert.deepEqual(output.written, [RESET_REGION, pinSequence(40, 2)]);
  assert.equal(redraws, 1);
  assert.equal(pinned.sequence(), drawSequence(40, 2, ['top', 'bottom']), 'the footer gets the new rows');

  footerShown = false;
  output.written = [];
  output.emit('resize');
  assert.equal(output.written.at(-1), `${ESC}[J${drawSequence(40, 2, ['top', 'bottom'])}`);
  pinned.stop();
});

test('nothing is pinned without a TTY', () => {
  const { output, pinned } = setup();
  output.isTTY = false;
  pinned.start();
  assert.equal(pinned.active, false);
  assert.equal(output.written.length, 0);
  assert.equal(output.listenerCount('resize'), 0);
  pinned.stop();
});

test('the exit hook resets the region only while pinned', () => {
  const { output, pinned } = setup();
  const before = process.listenerCount('exit');
  pinned.start();
  assert.equal(process.listenerCount('exit'), before + 1);
  process.listeners('exit').at(-1)!.call(process, 0);
  assert.equal(output.written.at(-1), RESET_REGION);
  pinned.stop();
  assert.equal(process.listenerCount('exit'), before);
});
