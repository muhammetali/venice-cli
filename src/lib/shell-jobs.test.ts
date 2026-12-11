import assert from 'node:assert/strict';
import * as os from 'node:os';
import test from 'node:test';
import { startShellCommand, type ShellHandle, type ShellResult } from './shell-command.js';
import { backgroundNote, finishedNote, formatJobs, ShellJobs, tailLines } from './shell-jobs.js';

const posix = process.platform !== 'win32';

function fakeHandle() {
  let finish: (result: ShellResult) => void = () => {};
  const stops: string[] = [];
  const handle: ShellHandle = {
    pid: 1,
    done: new Promise((resolve) => { finish = resolve; }),
    exited: Promise.resolve(),
    output: () => 'line 1\nline 2\n',
    stop: (signal) => stops.push(signal ?? 'SIGTERM'),
  };
  return { handle, stops, finish: (result: ShellResult) => finish(result) };
}

test('jobs are numbered, listed once in the background, and remember how they ended', async () => {
  const jobs = new ShellJobs();
  const a = fakeHandle();
  const b = fakeHandle();
  const first = jobs.add('emulator -avd test', a.handle, 0);
  const second = jobs.add('npm run dev', b.handle, 0);
  assert.deepEqual([first.id, second.id], [1, 2]);
  assert.deepEqual(jobs.background(), [], 'foreground jobs are not listed');
  first.foreground = false;
  second.foreground = false;
  assert.equal(jobs.get(2), second);
  assert.deepEqual(formatJobs(jobs.background(), 75_000), [
    '  [1] running 1m 15s   emulator -avd test',
    '  [2] running 1m 15s   npm run dev',
  ]);
  b.finish({ code: 0, signal: null, output: '', durationMs: 5 });
  await b.handle.done;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(second.result?.code, 0);
  assert.equal(formatJobs([second])[0], '  [2] exit 0           npm run dev');
  assert.equal(jobs.running().length, 1);
  assert.equal(jobs.stopAll(), 1);
  assert.deepEqual(a.stops, ['SIGTERM']);
  assert.deepEqual(b.stops, [], 'an ended job is not signalled');
});

test('tailLines keeps the last lines and says how many were left out', () => {
  assert.equal(tailLines('a\nb\nc\n', 5), 'a\nb\nc');
  assert.equal(tailLines('1\n2\n3\n4\n5', 2), '[... 3 earlier lines ...]\n4\n5');
});

test('the model is told a command went to the background, and later how it ended', () => {
  const jobs = new ShellJobs();
  const job = jobs.add('emulator -avd test', fakeHandle().handle);
  assert.equal(backgroundNote(job, 'booting\n'),
    'The user started a shell command in the folder (you did not run it). It is still running in the background as job 1:\n$ emulator -avd test\nOutput so far:\nbooting');
  assert.match(backgroundNote(job, ''), /No output so far\.$/);
  assert.equal(finishedNote(job, { code: 1, signal: null, output: 'crashed\n', durationMs: 1 }),
    'Background job 1 ended:\n$ emulator -avd test\nExit code: 1\nLast output:\ncrashed');
  assert.match(finishedNote(job, { code: null, signal: 'SIGTERM', output: '', durationMs: 1 }), /Stopped by SIGTERM\.\nNo output\.$/);
});

test('a command that leaves a process running ends its shell before its output closes', { skip: !posix }, async () => {
  const handle = startShellCommand('(sleep 5; echo late) & echo started', { cwd: os.tmpdir() });
  let done = false;
  void handle.done.then(() => { done = true; });
  await handle.exited;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(done, false, 'the background process still holds the output');
  assert.match(handle.output(), /started/);
  handle.stop('SIGTERM');
  const result = await handle.done;
  assert.ok(!result.output.includes('late'), 'stopping the group stopped the process it left');
});

test('stop signals the whole process group, children included', { skip: !posix }, async () => {
  const handle = startShellCommand('sleep 30; echo never', { cwd: os.tmpdir() });
  await new Promise((resolve) => setTimeout(resolve, 100));
  handle.stop('SIGINT');
  const result = await handle.done;
  assert.ok(result.signal === 'SIGINT' || result.code !== 0);
  assert.ok(!result.output.includes('never'));
  assert.ok(result.durationMs < 5000);
});
