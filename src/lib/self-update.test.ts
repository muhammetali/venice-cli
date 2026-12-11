import assert from 'node:assert/strict';
import * as path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { ForkVersionInfo } from './fork-version.js';
import { checkoutRoot, commandName, describeVersionChange, runSelfUpdate, type RunResult, type Runner } from './self-update.js';

const ROOT = '/home/me/venice-cli';

function fakeGit(options: { heads: string[]; locks: string[]; pull?: number; ci?: number; build?: number; dirty?: boolean }) {
  const calls: string[] = [];
  const heads = [...options.heads];
  const locks = [...options.locks];
  const run: Runner = (command, args, cwd, capture): RunResult => {
    assert.equal(cwd, ROOT);
    const line = `${command} ${args.join(' ')}`;
    calls.push(`${line}${capture ? '' : ' (shown)'}`);
    if (line === 'git rev-parse --abbrev-ref HEAD') return { status: 0, stdout: 'feat/interactive-session' };
    if (line === 'git rev-parse --short HEAD') return { status: 0, stdout: heads.shift() ?? '' };
    if (line === 'git rev-parse HEAD:package-lock.json') return { status: 0, stdout: locks.shift() ?? '' };
    if (line.startsWith('git status')) return { status: 0, stdout: options.dirty ? ' M src/a.ts' : '' };
    if (line === 'git pull --ff-only') return { status: options.pull ?? 0, stdout: '' };
    if (line === 'npm ci') return { status: options.ci ?? 0, stdout: '' };
    if (line === 'npm run build') return { status: options.build ?? 0, stdout: '' };
    if (line.startsWith('git log')) return { status: 0, stdout: 'bbb2222 feat: second\naaa1111 feat: first' };
    throw new Error(`unexpected command: ${line}`);
  };
  return { run, calls };
}

function version(value: string, commit = 'abc1234'): ForkVersionInfo {
  return { version: value, upstream: '2.1.0', commit, branch: 'feat/x', date: '2026-12-11', dirty: false };
}

function io(existing: string[] = ['.git', 'package.json', 'node_modules'], versions: (ForkVersionInfo | undefined)[] = []) {
  const logs: string[] = [];
  const errors: string[] = [];
  const queue = [...versions];
  return {
    logs,
    errors,
    io: {
      log: (line: string) => logs.push(line),
      error: (line: string) => errors.push(line),
      exists: (file: string) => existing.some((name) => file === path.join(ROOT, name)),
      readVersion: async () => queue.shift(),
    },
  };
}

const shown = (calls: string[]) => calls.filter((call) => call.endsWith('(shown)'));

test('an update pulls, skips npm ci when the lockfile is unchanged, builds and lists the new commits', async () => {
  const { run, calls } = fakeGit({ heads: ['aaa0000', 'bbb2222'], locks: ['L1', 'L1'] });
  const out = io();
  assert.equal(await runSelfUpdate(ROOT, run, out.io), 0);
  assert.deepEqual(shown(calls), ['git pull --ff-only (shown)', 'npm run build (shown)']);
  assert.ok(calls.includes('git log --oneline --no-decorate -n 15 aaa0000..bbb2222'));
  assert.equal(out.logs[0], `Updating ${ROOT} (feat/interactive-session)`);
  assert.deepEqual(out.logs.slice(-3), ['Updated aaa0000 → bbb2222:', '  bbb2222 feat: second', '  aaa1111 feat: first']);
});

test('a changed lockfile or missing node_modules runs npm ci before the build', async () => {
  const changed = fakeGit({ heads: ['a', 'b'], locks: ['L1', 'L2'] });
  assert.equal(await runSelfUpdate(ROOT, changed.run, io().io), 0);
  assert.deepEqual(shown(changed.calls), ['git pull --ff-only (shown)', 'npm ci (shown)', 'npm run build (shown)']);

  const fresh = fakeGit({ heads: ['a', 'a'], locks: ['L1', 'L1'] });
  const out = io(['.git', 'package.json']);
  assert.equal(await runSelfUpdate(ROOT, fresh.run, out.io), 0);
  assert.deepEqual(shown(fresh.calls), ['git pull --ff-only (shown)', 'npm ci (shown)', 'npm run build (shown)']);
  assert.equal(out.logs.at(-1), 'Already up to date at a; rebuilt.');
});

test('a failed pull stops before anything is installed or built', async () => {
  const { run, calls } = fakeGit({ heads: ['a'], locks: ['L1'], pull: 1 });
  const out = io();
  assert.equal(await runSelfUpdate(ROOT, run, out.io), 1);
  assert.deepEqual(shown(calls), ['git pull --ff-only (shown)']);
  assert.match(out.errors[0], /git pull failed/);
});

test('a failed npm ci or build is reported with exit code 1', async () => {
  const ci = fakeGit({ heads: ['a', 'b'], locks: ['L1', 'L2'], ci: 1 });
  const ciOut = io();
  assert.equal(await runSelfUpdate(ROOT, ci.run, ciOut.io), 1);
  assert.match(ciOut.errors[0], /npm ci failed/);
  assert.ok(!ci.calls.includes('npm run build (shown)'));

  const build = fakeGit({ heads: ['a', 'a'], locks: ['L1', 'L1'], build: 2 });
  const buildOut = io();
  assert.equal(await runSelfUpdate(ROOT, build.run, buildOut.io), 1);
  assert.match(buildOut.errors[0], /build failed/);
});

test('uncommitted changes are mentioned, not discarded', async () => {
  const { run } = fakeGit({ heads: ['a', 'a'], locks: ['L1', 'L1'], dirty: true });
  const out = io();
  assert.equal(await runSelfUpdate(ROOT, run, out.io), 0);
  assert.ok(out.logs.some((line) => /uncommitted changes/.test(line)));
});

test('outside a git checkout the update refuses without running anything', async () => {
  const { run, calls } = fakeGit({ heads: [], locks: [] });
  const out = io(['package.json']);
  assert.equal(await runSelfUpdate(ROOT, run, out.io), 1);
  assert.deepEqual(calls, []);
  assert.match(out.errors[0], /not a git checkout/);
});

test('checkoutRoot is two folders above the built module', () => {
  assert.equal(checkoutRoot(pathToFileURL('/home/me/venice-cli/dist/lib/self-update.js').href), '/home/me/venice-cli');
});

test('commandName tells the fork command from venice', () => {
  assert.equal(commandName('/opt/homebrew/bin/venice-mali'), 'venice-mali');
  assert.equal(commandName('/opt/homebrew/bin/venice'), 'venice');
  assert.equal(commandName('/home/me/venice-cli/dist/index.js'), 'venice');
  assert.equal(commandName(undefined), 'venice');
});

test('the update reports the version change and its kind', async () => {
  const { run } = fakeGit({ heads: ['aaa0000', 'bbb2222'], locks: ['L1', 'L1'] });
  const out = io(undefined, [version('1.3.0'), version('1.4.0')]);
  assert.equal(await runSelfUpdate(ROOT, run, out.io), 0);
  assert.ok(out.logs.includes('Updated venice-mali 1.3.0 → 1.4.0 (minor), aaa0000 → bbb2222:'), out.logs.join('\n'));
});

test('an update with nothing new still names the version', async () => {
  const { run } = fakeGit({ heads: ['aaa0000', 'aaa0000'], locks: ['L1', 'L1'] });
  const out = io(undefined, [version('1.4.0'), version('1.4.0')]);
  assert.equal(await runSelfUpdate(ROOT, run, out.io), 0);
  assert.equal(out.logs.at(-1), 'Already up to date: venice-mali 1.4.0 at aaa0000; rebuilt.');
});

test('describeVersionChange covers a first build and every kind of bump', () => {
  assert.equal(describeVersionChange(undefined, undefined), undefined);
  assert.equal(describeVersionChange(undefined, version('1.0.0')), 'venice-mali 1.0.0');
  assert.equal(describeVersionChange(version('1.4.2'), version('2.0.0')), 'venice-mali 1.4.2 → 2.0.0 (major)');
  assert.equal(describeVersionChange(version('1.4.2'), version('1.4.3')), 'venice-mali 1.4.2 → 1.4.3 (patch)');
});
