import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  applyBump,
  bumpBetween,
  bumpOf,
  computeForkVersion,
  forkVersionFile,
  formatForkVersion,
  isForkVersionInfo,
  parseGitLog,
  readForkVersion,
  type ForkVersionInfo,
} from './fork-version.js';

test('the commit type decides the bump', () => {
  assert.equal(bumpOf({ subject: 'feat: add /resume' }), 'minor');
  assert.equal(bumpOf({ subject: 'feat(session): add /compact' }), 'minor');
  assert.equal(bumpOf({ subject: 'fix(api): retry once' }), 'patch');
  assert.equal(bumpOf({ subject: 'perf: cache the catalog' }), 'patch');
  assert.equal(bumpOf({ subject: 'revert: undo the cache' }), 'patch');
  for (const type of ['chore', 'docs', 'style', 'refactor', 'test', 'build', 'ci']) {
    assert.equal(bumpOf({ subject: `${type}: tidy up` }), 'none', type);
  }
});

test('a ! or a BREAKING CHANGE footer is a major bump, whatever the type', () => {
  assert.equal(bumpOf({ subject: 'feat!: drop the old flags' }), 'major');
  assert.equal(bumpOf({ subject: 'refactor(config)!: new file format' }), 'major');
  assert.equal(bumpOf({ subject: 'fix: rename option', body: 'Details.\n\nBREAKING CHANGE: --dir is now --folder' }), 'major');
  assert.equal(bumpOf({ subject: 'chore: x', body: 'BREAKING-CHANGE: y' }), 'major');
});

test('messages that are not conventional commits change nothing', () => {
  assert.equal(bumpOf({ subject: 'Merge branch main' }), 'none');
  assert.equal(bumpOf({ subject: 'feature: no' }), 'none');
  assert.equal(bumpOf({ subject: 'feat no colon' }), 'none');
  assert.equal(bumpOf({ subject: 'mentions BREAKING CHANGE: in the subject only' }), 'none');
});

test('bumps reset the lower numbers', () => {
  assert.equal(applyBump('1.4.2', 'major'), '2.0.0');
  assert.equal(applyBump('1.4.2', 'minor'), '1.5.0');
  assert.equal(applyBump('1.4.2', 'patch'), '1.4.3');
  assert.equal(applyBump('1.4.2', 'none'), '1.4.2');
  assert.throws(() => applyBump('1.4', 'patch'), /Not a version/);
});

test("the fork's history gives its version, the same on every machine", () => {
  // The fork's real commits up to the status bar.
  const history = [
    { subject: 'feat: interactive session with approved file edits' },
    { subject: 'chore: ignore local NOTLAR.md notes file' },
    { subject: 'chore: ignore local CLAUDE.md instead of NOTLAR.md' },
    { subject: 'feat(session): resume, compact, effort, status, settings and status line' },
    { subject: 'feat(session): status bar under the prompt, slash menu, venice-mali --update' },
  ];
  assert.deepEqual(computeForkVersion(history), { version: '1.3.0', counts: { major: 0, minor: 3, patch: 0 } });
  assert.deepEqual(computeForkVersion([...history, { subject: 'fix: x' }, { subject: 'feat!: y' }, { subject: 'fix: z' }]), {
    version: '2.0.1',
    counts: { major: 1, minor: 3, patch: 2 },
  });
  assert.equal(computeForkVersion([]).version, '1.0.0');
});

test('bumpBetween names the biggest change', () => {
  assert.equal(bumpBetween('1.3.0', '2.0.0'), 'major');
  assert.equal(bumpBetween('1.3.0', '1.4.0'), 'minor');
  assert.equal(bumpBetween('1.3.0', '1.3.1'), 'patch');
  assert.equal(bumpBetween('1.3.0', '1.3.0'), 'none');
});

test('parseGitLog splits subjects and multi-line bodies', () => {
  const output = 'feat: a\x1f\x1e\nfix: b\x1fline one\n\nBREAKING CHANGE: c\n\x1e\n';
  assert.deepEqual(parseGitLog(output), [
    { subject: 'feat: a', body: '' },
    { subject: 'fix: b', body: 'line one\n\nBREAKING CHANGE: c' },
  ]);
  assert.deepEqual(parseGitLog(''), []);
});

const info: ForkVersionInfo = { version: '1.4.0', upstream: '2.1.0', commit: 'b86d6f4', branch: 'feat/interactive-session', date: '2026-12-11', dirty: false };

test('formatForkVersion shows the version, build details and the upstream base', () => {
  assert.equal(formatForkVersion(info, 'venice-mali'), 'venice-mali 1.4.0 (b86d6f4, feat/interactive-session, 2026-12-11) · veniceai-cli 2.1.0');
  assert.equal(formatForkVersion({ ...info, dirty: true }, 'venice-mali'), 'venice-mali 1.4.0+local (b86d6f4, feat/interactive-session, 2026-12-11) · veniceai-cli 2.1.0');
});

test('isForkVersionInfo rejects incomplete or malformed data', () => {
  assert.equal(isForkVersionInfo(info), true);
  assert.equal(isForkVersionInfo({ ...info, version: '1.4' }), false);
  assert.equal(isForkVersionInfo({ ...info, dirty: 'no' }), false);
  assert.equal(isForkVersionInfo(null), false);
});

test('readForkVersion reads the build file fresh each time and tolerates a missing or broken one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-fork-version-'));
  try {
    const file = path.join(dir, 'fork-version.js');
    assert.equal(await readForkVersion(file), undefined);
    fs.writeFileSync(file, `export default ${JSON.stringify(info)};`);
    assert.deepEqual(await readForkVersion(file), info);
    fs.writeFileSync(file, `export default ${JSON.stringify({ ...info, version: '1.5.0' })};`);
    assert.equal((await readForkVersion(file))?.version, '1.5.0', 'not a cached copy');
    fs.writeFileSync(file, 'export default {');
    assert.equal(await readForkVersion(file), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the build file sits in dist/, next to the lib folder', () => {
  assert.equal(forkVersionFile(pathToFileURL('/repo/dist/lib/fork-version.js').href), '/repo/dist/fork-version.js');
});
