/**
 * `venice-mali --update`: updates this fork from the git checkout the
 * command runs from (git pull, npm ci when the lockfile changed, build), so
 * it can be run from any folder. The npm-linked command then runs the new
 * build everywhere.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The name of this fork's own command. */
export const FORK_COMMAND = 'venice-mali';

/** The name the CLI was started as: venice-mali or venice. */
export function commandName(argv1: string | undefined = process.argv[1]): string {
  return argv1 !== undefined && path.basename(argv1).replace(/\.(c|m)?js$/, '') === FORK_COMMAND ? FORK_COMMAND : 'venice';
}

/** The checkout this file was built from: dist/lib/self-update.js sits two folders below it. */
export function checkoutRoot(moduleUrl: string = import.meta.url): string {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), '..', '..');
}

export interface RunResult {
  status: number | null;
  stdout: string;
}

/** Runs a command in `cwd`; `capture` returns its output instead of showing it. */
export type Runner = (command: string, args: string[], cwd: string, capture: boolean) => RunResult;

export const defaultRunner: Runner = (command, args, cwd, capture) => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'ignore'] : 'inherit',
  });
  if (result.error) return { status: null, stdout: '' };
  return { status: result.status, stdout: (result.stdout ?? '').trim() };
};

export interface UpdateIo {
  log: (line: string) => void;
  error: (line: string) => void;
  exists: (file: string) => boolean;
}

const defaultIo: UpdateIo = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
  exists: (file) => fs.existsSync(file),
};

/** Updates the checkout at `root`; returns the exit code. */
export function runSelfUpdate(root: string = checkoutRoot(), run: Runner = defaultRunner, io: UpdateIo = defaultIo): number {
  if (!io.exists(path.join(root, '.git')) || !io.exists(path.join(root, 'package.json'))) {
    io.error(`${root} is not a git checkout of the CLI, so it cannot update itself.`);
    return 1;
  }
  const git = (...args: string[]) => run('git', args, root, true);
  const head = () => git('rev-parse', '--short', 'HEAD').stdout;
  const lock = () => git('rev-parse', 'HEAD:package-lock.json').stdout;

  const branch = git('rev-parse', '--abbrev-ref', 'HEAD').stdout || 'unknown branch';
  const before = head();
  const lockBefore = lock();
  io.log(`Updating ${root} (${branch})`);
  if (git('status', '--porcelain', '--untracked-files=no').stdout) {
    io.log('Note: the checkout has uncommitted changes; they are kept and built too.');
  }

  if (run('git', ['pull', '--ff-only'], root, false).status !== 0) {
    io.error('git pull failed. Resolve it in the checkout, then run the update again.');
    return 1;
  }
  const after = head();

  if (lock() !== lockBefore || !io.exists(path.join(root, 'node_modules'))) {
    io.log('Installing dependencies (npm ci)...');
    if (run('npm', ['ci'], root, false).status !== 0) {
      io.error('npm ci failed; the previous build is still in place.');
      return 1;
    }
  }

  io.log('Building...');
  if (run('npm', ['run', 'build'], root, false).status !== 0) {
    io.error('The build failed. Fix it in the checkout and run the update again.');
    return 1;
  }

  if (before === after) {
    io.log(`Already up to date at ${after}; rebuilt.`);
  } else {
    io.log(`Updated ${before} → ${after}:`);
    const changes = git('log', '--oneline', '--no-decorate', '-n', '15', `${before}..${after}`).stdout;
    for (const line of changes.split('\n').filter(Boolean)) io.log(`  ${line}`);
  }
  return 0;
}
