/**
 * Runs after `tsc`: works out the fork's version from its commits (see
 * src/lib/fork-version.ts) and writes dist/fork-version.js. Outside a git
 * checkout, or without the fork's history, it writes nothing and the CLI
 * shows the upstream version as before. It never fails the build.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const target = join(root, 'dist', 'fork-version.js');

const git = (...args) => execFileSync('git', ['-C', root, ...args], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'ignore'],
  timeout: 10_000,
}).trim();

try {
  const { FORK_BASE_COMMIT, computeForkVersion, parseGitLog } = await import('../dist/lib/fork-version.js');
  git('cat-file', '-e', `${FORK_BASE_COMMIT}^{commit}`);
  const log = git('log', '--no-merges', '--reverse', '--format=%s%x1f%b%x1e', `${FORK_BASE_COMMIT}..HEAD`);
  const { version, counts } = computeForkVersion(parseGitLog(log));
  const info = {
    version,
    upstream: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
    commit: git('rev-parse', '--short', 'HEAD'),
    branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
    date: git('log', '-1', '--format=%cs'),
    dirty: git('status', '--porcelain', '--untracked-files=no').length > 0,
  };
  writeFileSync(target, `// Written by scripts/fork-version.mjs during the build.\nexport default ${JSON.stringify(info, null, 2)};\n`);
  console.log(`venice-mali ${version}${info.dirty ? '+local' : ''} (${counts.major} major, ${counts.minor} minor, ${counts.patch} patch changes since the fork)`);
} catch {
  rmSync(target, { force: true });
}
