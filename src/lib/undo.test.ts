import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { describeUndo, MAX_UNDO_TURNS, UndoJournal } from './undo.js';
import { Workspace } from './workspace.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-undo-'));
  const workspace = Workspace.open(dir);
  const journal = new UndoJournal(workspace);
  workspace.onWrite = (change) => journal.record(change);
  const file = (rel: string) => path.join(dir, ...rel.split('/'));
  const yes = async () => true;
  return { dir, workspace, journal, file, yes, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('undo restores edited files, removes new ones with the folders they needed, and reports each', async () => {
  const { workspace, journal, file, yes, cleanup } = setup();
  try {
    fs.writeFileSync(file('a.txt'), 'one\n', { mode: 0o640 });
    journal.beginTurn();
    await workspace.edit('a.txt', 'one', 'two', yes);
    await workspace.edit('a.txt', 'two', 'three', yes);
    await workspace.write('new/deep/b.txt', 'hello', yes);
    assert.equal(journal.available, 1);

    const result = journal.undo()!;
    assert.deepEqual(result.restored, ['a.txt']);
    assert.deepEqual(result.deleted, ['new/deep/b.txt']);
    assert.deepEqual(result.skipped, []);
    assert.equal(fs.readFileSync(file('a.txt'), 'utf8'), 'one\n');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file('a.txt')).mode & 0o777, 0o640, 'mode kept');
    assert.equal(fs.existsSync(file('new')), false, 'created folders removed');
    assert.equal(journal.undo(), undefined, 'nothing left');
  } finally {
    cleanup();
  }
});

test('undo leaves a file alone when it changed since, and keeps a folder that is not empty', async () => {
  const { workspace, journal, file, yes, cleanup } = setup();
  try {
    fs.writeFileSync(file('a.txt'), 'x');
    journal.beginTurn();
    await workspace.write('a.txt', 'y', yes);
    await workspace.write('dir/new.txt', 'n', yes);
    await workspace.write('gone.txt', 'g', yes);
    fs.writeFileSync(file('a.txt'), 'edited by hand');
    fs.writeFileSync(file('dir/other.txt'), 'mine');
    fs.rmSync(file('gone.txt'));

    const result = journal.undo()!;
    assert.deepEqual(result.restored, []);
    assert.deepEqual(result.deleted, ['dir/new.txt']);
    assert.deepEqual(result.skipped.map((s) => s.path).sort(), ['a.txt', 'gone.txt']);
    assert.equal(fs.readFileSync(file('a.txt'), 'utf8'), 'edited by hand');
    assert.equal(fs.readFileSync(file('dir/other.txt'), 'utf8'), 'mine');
    assert.deepEqual(describeUndo(result), ['deleted dir/new.txt (it was new)', 'kept gone.txt: it was deleted since', 'kept a.txt: it was changed since']);
  } finally {
    cleanup();
  }
});

test('each undo reverts one earlier turn; turns without writes are skipped and old turns forgotten', async () => {
  const { workspace, journal, file, yes, cleanup } = setup();
  try {
    journal.beginTurn();
    await workspace.write('a.txt', '1', yes);
    journal.beginTurn();
    await workspace.write('a.txt', '2', yes);
    journal.beginTurn(); // a turn that only read files
    assert.equal(journal.available, 2);
    journal.undo();
    assert.equal(fs.readFileSync(file('a.txt'), 'utf8'), '1');
    journal.undo();
    assert.equal(fs.existsSync(file('a.txt')), false);

    for (let index = 0; index < MAX_UNDO_TURNS + 5; index++) {
      journal.beginTurn();
      await workspace.write('a.txt', String(index), yes);
    }
    assert.equal(journal.available, MAX_UNDO_TURNS);
  } finally {
    cleanup();
  }
});

test('a declined or refused write is not recorded', async () => {
  const { workspace, journal, yes, cleanup } = setup();
  try {
    journal.beginTurn();
    await workspace.write('a.txt', 'x', async () => false);
    await workspace.write('b.txt', 'x', async () => ({ refused: 'plan mode' }));
    assert.equal(journal.available, 0);
    await workspace.write('c.txt', 'x', yes);
    assert.equal(journal.available, 1);
  } finally {
    cleanup();
  }
});

test('undo refuses a path that became a link out of the folder', async () => {
  const { workspace, journal, file, yes, cleanup, dir } = setup();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-undo-out-'));
  try {
    fs.mkdirSync(file('sub'));
    journal.beginTurn();
    await workspace.write('sub/a.txt', 'x', yes);
    fs.rmSync(file('sub'), { recursive: true });
    fs.symlinkSync(outside, path.join(dir, 'sub'));
    fs.writeFileSync(path.join(outside, 'a.txt'), 'x');
    const result = journal.undo()!;
    assert.equal(result.skipped.length, 1);
    assert.match(result.skipped[0].reason, /outside/);
    assert.equal(fs.readFileSync(path.join(outside, 'a.txt'), 'utf8'), 'x', 'nothing outside touched');
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    cleanup();
  }
});
