import assert from 'node:assert/strict';
import * as os from 'node:os';
import test from 'node:test';
import { startShellCommand, type ShellHandle, type ShellResult } from './shell-command.js';
import {
  backgroundNote,
  commandBackgroundResult,
  finishedNote,
  formatElapsed,
  formatJobs,
  jobResultsMessage,
  leftRunning,
  parseProcessList,
  readProcesses,
  repliesWhenDone,
  ShellJobs,
  tailLines,
} from './shell-jobs.js';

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

test('parseProcessList reads ps lines and skips anything else', () => {
  assert.deepEqual(parseProcessList('    1     0     1\n  211     1   211\n\nPID PPID PGID\n'), [
    { pid: 1, ppid: 0, pgid: 1 },
    { pid: 211, ppid: 1, pgid: 211 },
  ]);
});

test('leftRunning finds a process of the group whose parent is outside it', () => {
  const owner = 50;
  // shell 100 (child of the CLI) → tail 101; the script that started the emulator is gone, so 102 went to init.
  const piped = [
    { pid: 100, ppid: owner, pgid: 100 },
    { pid: 101, ppid: 100, pgid: 100 },
    { pid: 102, ppid: 1, pgid: 100 },
  ];
  assert.equal(leftRunning(piped, 100, owner), true);
  // A subreaper (systemd --user) instead of init counts the same.
  assert.equal(leftRunning([{ pid: 100, ppid: owner, pgid: 100 }, { pid: 102, ppid: 900, pgid: 100 }], 100, owner), true);
  // A build with workers: every parent is in the group.
  const build = [
    { pid: 100, ppid: owner, pgid: 100 },
    { pid: 101, ppid: 100, pgid: 100 },
    { pid: 102, ppid: 101, pgid: 101 },
    { pid: 103, ppid: 101, pgid: 100 },
  ];
  assert.equal(leftRunning(build, 100, owner), false);
  // Other groups do not matter.
  assert.equal(leftRunning([{ pid: 100, ppid: owner, pgid: 100 }, { pid: 300, ppid: 1, pgid: 300 }], 100, owner), false);
  // The shell itself is never counted, even once it ran exec.
  assert.equal(leftRunning([{ pid: 100, ppid: owner, pgid: 100 }], 100, owner), false);
});

test('the model gets the result of its background command by itself, except for one that left a process running', () => {
  const jobs = new ShellJobs();
  const job = jobs.add('npm test', fakeHandle().handle, 0);
  assert.equal(repliesWhenDone(job), false, 'not in the background');
  for (const reason of ['asked', 'ctrl-b', 'timeout'] as const) {
    job.reason = reason;
    assert.equal(repliesWhenDone(job), true, reason);
  }
  job.reason = 'left-running';
  assert.equal(repliesWhenDone(job), false);
  assert.match(commandBackgroundResult(job, ''), /keeps running .* background set to true and without a pipe/s);
  job.reason = 'timeout';
  assert.match(commandBackgroundResult(job, 'half\n'), /sent to you in a message of its own .*\nOutput so far:\nhalf$/s);
  const message = jobResultsMessage(['Background job 1 ended:', 'Background job 2 ended:']);
  assert.match(message, /^\[Session note: .*not typed by the user\.\]\n\nBackground job 1 ended:\n\nBackground job 2 ended:$/);
});

test('formatElapsed shows seconds, minutes and hours', () => {
  assert.deepEqual([formatElapsed(999), formatElapsed(65_000), formatElapsed(3_725_000)], ['0s', '1m 5s', '1h 2m']);
});

test('a script that leaves a process behind a pipe is found while the pipe still waits', { skip: !posix }, async () => {
  // The bug report: "start-emulator.sh | tail -5" — the script ends, the emulator keeps tail waiting.
  const handle = startShellCommand("sh -c 'sleep 30 &' | tail -5", { cwd: os.tmpdir() });
  try {
    let found = false;
    for (let attempt = 0; attempt < 30 && !found; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const processes = await readProcesses();
      assert.ok(processes, 'ps works');
      found = leftRunning(processes, handle.pid!, process.pid);
    }
    assert.equal(found, true);
    const exited = await Promise.race([handle.exited.then(() => 'exited'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))]);
    assert.equal(exited, 'waiting', 'the shell itself still waits for tail');
  } finally {
    handle.stop('SIGKILL');
    await handle.done;
  }
});

test('an ordinary pipeline is not taken for one that left a process running', { skip: !posix }, async () => {
  const handle = startShellCommand('sleep 1 | cat', { cwd: os.tmpdir() });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const processes = await readProcesses();
    assert.ok(processes);
    assert.equal(leftRunning(processes, handle.pid!, process.pid), false);
  } finally {
    handle.stop('SIGKILL');
    await handle.done;
  }
});
