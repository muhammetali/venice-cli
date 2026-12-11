import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  askpassScript,
  clipOutput,
  describeResult,
  findOnPath,
  OutputCapture,
  parseShellLine,
  runShellCommand,
  shellNote,
  SudoDialog,
  sudoShimScript,
  touchIdForSudo,
  usesSudo,
  commandResult,
  parseCommandRequest,
} from './shell-command.js';

const posix = process.platform !== 'win32';

test('parseShellLine takes the command after !', () => {
  assert.equal(parseShellLine('!git status'), 'git status');
  assert.equal(parseShellLine('  ! ls -la  '), 'ls -la');
  assert.equal(parseShellLine('!'), '');
  assert.equal(parseShellLine('hello !there'), undefined);
  assert.equal(parseShellLine('/status'), undefined);
});

test('clipOutput keeps a third from the start and the rest from the end', () => {
  assert.equal(clipOutput('short', 10), 'short');
  const clipped = clipOutput('a'.repeat(50) + 'b'.repeat(50), 30);
  assert.ok(clipped.startsWith('a'.repeat(10) + '\n[... 70 characters left out ...]\n'));
  assert.ok(clipped.endsWith('b'.repeat(20)));
});

test('OutputCapture holds the start and the end of a huge output', () => {
  const capture = new OutputCapture();
  capture.append('START');
  for (let index = 0; index < 200; index++) capture.append('x'.repeat(10_000));
  capture.append('END');
  const text = capture.text;
  assert.ok(text.startsWith('START'));
  assert.ok(text.endsWith('END'));
  assert.match(text, /characters left out/);
  assert.ok(text.length < 600 * 1024);
});

test('runShellCommand runs in the folder, streams and captures both streams, and reports the exit code', { skip: !posix }, async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'venice-shell-')));
  try {
    const chunks: string[] = [];
    const result = await runShellCommand('pwd; echo out; printf "\\033[31mred\\033[0m\\n"; echo err 1>&2; exit 3', {
      cwd: dir, onOutput: (chunk) => chunks.push(chunk),
    });
    assert.equal(result.code, 3);
    assert.equal(result.signal, null);
    assert.match(result.output, new RegExp(`^${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\nout\\nred\\n`));
    assert.match(result.output, /err/);
    assert.ok(!result.output.includes('\x1b'), 'colours are not kept for the model');
    assert.ok(chunks.join('').includes('\x1b[31m'), 'the terminal still gets them');
    assert.match(describeResult(result), /^exit 3 · \d+ms$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a command stopped by a signal is reported as such', { skip: !posix }, async () => {
  const result = await runShellCommand('kill -TERM $$', { cwd: os.tmpdir() });
  assert.equal(result.code, null);
  assert.equal(result.signal, 'SIGTERM');
  assert.match(describeResult(result), /^stopped by SIGTERM/);
  assert.match(shellNote('x', result), /Stopped by SIGTERM\./);
});

test('shellNote tells the model what ran, how it ended and what it printed', () => {
  const note = shellNote('npm test', { code: 1, signal: null, output: 'FAIL a.test.js\n\n', durationMs: 5 });
  assert.equal(note, 'The user ran a shell command in the folder (you did not run it):\n$ npm test\nExit code: 1\nOutput:\nFAIL a.test.js');
  assert.match(shellNote('true', { code: 0, signal: null, output: '', durationMs: 1 }), /No output\.$/);
  assert.ok(shellNote('x', { code: 0, signal: null, output: 'y'.repeat(100_000), durationMs: 1 }).length < 31_000);
});

test('usesSudo spots sudo as a command, not inside other words', () => {
  assert.ok(usesSudo('sudo ls'));
  assert.ok(usesSudo('cd x && sudo -u bob make install'));
  assert.ok(usesSudo('echo hi | sudo tee /etc/x'));
  assert.ok(!usesSudo('echo pseudo'));
  assert.ok(!usesSudo('cat sudoers.txt'));
});

test('touchIdForSudo looks for an active pam_tid line', () => {
  const files: Record<string, string> = {};
  const read = (file: string) => files[file];
  assert.equal(touchIdForSudo(read), false);
  files['/etc/pam.d/sudo_local'] = '#auth       sufficient     pam_tid.so\n';
  assert.equal(touchIdForSudo(read), false, 'a commented line does not count');
  files['/etc/pam.d/sudo_local'] = 'auth       sufficient     pam_tid.so\n';
  assert.equal(touchIdForSudo(read), true);
});

test('askpassScript picks the dialog of the system, or none without a desktop', () => {
  const find = (available: string[]) => (program: string) => (available.includes(program) ? `/usr/bin/${program}` : undefined);
  assert.match(askpassScript('darwin', {}, find(['osascript']))!, /exec '\/usr\/bin\/osascript' -e 'text returned of \(display dialog .* with hidden answer/);
  assert.equal(askpassScript('darwin', {}, find([])), undefined);
  assert.equal(askpassScript('linux', {}, find(['zenity'])), undefined, 'no DISPLAY: sudo asks in the terminal');
  assert.match(askpassScript('linux', { DISPLAY: ':0' }, find(['zenity', 'kdialog']))!, /zenity' --password/);
  assert.match(askpassScript('linux', { WAYLAND_DISPLAY: 'w' }, find(['kdialog']))!, /kdialog' --title "venice-mali" --password "\$\{1:-sudo password\}"/);
  assert.match(askpassScript('linux', { DISPLAY: ':0' }, find(['ssh-askpass']))!, /ssh-askpass' "\$\{1:-sudo password\}"/);
  assert.equal(askpassScript('win32', { DISPLAY: ':0' }, find(['zenity'])), undefined);
});

test('the sudo shim adds -A unless the command chose how sudo asks', { skip: !posix }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-shim-'));
  try {
    const realSudo = path.join(dir, "real sudo's");
    fs.writeFileSync(realSudo, '#!/bin/sh\necho "args: $*"\n', { mode: 0o755 });
    const shim = path.join(dir, 'sudo');
    fs.writeFileSync(shim, sudoShimScript(realSudo), { mode: 0o755 });
    const run = async (args: string) => (await runShellCommand(`'${shim}' ${args}`, { cwd: dir })).output.trim();
    assert.equal(await run('ls -la'), 'args: -A ls -la');
    assert.equal(await run('-u bob whoami'), 'args: -A -u bob whoami');
    assert.equal(await run('-S ls'), 'args: -S ls');
    assert.equal(await run('-n true'), 'args: -n true');
    assert.equal(await run('-k'), 'args: -A -k');
    assert.equal(await run('ls -n'), 'args: -A ls -n', 'options of the command itself do not count');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SudoDialog puts a private sudo first on PATH and points SUDO_ASKPASS at the helper', { skip: !posix }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-sudodialog-'));
  try {
    const find = (program: string) => (program === 'sudo' ? '/usr/bin/sudo' : program === 'osascript' ? '/usr/bin/osascript' : undefined);
    assert.equal(SudoDialog.create({ platform: 'linux', env: {}, find, tmpdir: base }), undefined, 'no dialog, no shim');
    assert.equal(SudoDialog.create({ platform: 'darwin', env: {}, find: (p) => (p === 'osascript' ? '/x' : undefined), tmpdir: base }), undefined, 'no sudo, no shim');

    const dialog = SudoDialog.create({ platform: 'darwin', env: {}, find, tmpdir: base })!;
    assert.equal(fs.statSync(dialog.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(dialog.askpass).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dialog.dir, 'sudo')).mode & 0o777, 0o700);
    const env = dialog.env({ PATH: '/usr/bin:/bin', HOME: '/h' });
    assert.equal(env.PATH, `${dialog.dir}${path.delimiter}/usr/bin:/bin`);
    assert.equal(env.SUDO_ASKPASS, dialog.askpass);
    assert.equal(env.HOME, '/h');
    assert.equal(findOnPath('sudo', env.PATH), path.join(dialog.dir, 'sudo'));
    assert.equal(findOnPath('sudo', env.PATH, [dialog.dir]), fs.existsSync('/usr/bin/sudo') ? '/usr/bin/sudo' : undefined);
    dialog.dispose();
    assert.equal(fs.existsSync(dialog.dir), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('parseCommandRequest reads the command, caps the timeout and explains bad arguments', () => {
  assert.deepEqual(parseCommandRequest('{"command":" ls "}'), { command: 'ls', timeoutSeconds: 120, background: false });
  assert.deepEqual(parseCommandRequest('{"command":"x","timeout_seconds":0.2,"background":true}'), { command: 'x', timeoutSeconds: 1, background: true });
  assert.equal(parseCommandRequest('[]'), 'ERROR: the arguments are not a valid JSON object');
  assert.equal(parseCommandRequest('{"command":5}'), 'ERROR: command is missing');
});

test('commandResult gives the exit code or the signal, and the output', () => {
  assert.equal(commandResult({ code: 1, signal: null, output: 'boom\n', durationMs: 1 }), 'Exit code: 1\nOutput:\nboom');
  assert.equal(commandResult({ code: null, signal: 'SIGINT', output: '', durationMs: 1 }), 'Stopped by SIGINT (the user pressed Ctrl+C).\nNo output.');
});
