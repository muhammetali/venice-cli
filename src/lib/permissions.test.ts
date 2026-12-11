import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  formatRule,
  loadPermissionRules,
  matchesPattern,
  nextPermissionMode,
  normalizePattern,
  parsePermissionMode,
  parsePermissionsCommand,
  PermissionPolicy,
  savePermissionRules,
} from './permissions.js';

test('modes cycle ask → auto-edit → plan and parse with aliases', () => {
  assert.equal(nextPermissionMode('ask'), 'auto-edit');
  assert.equal(nextPermissionMode('auto-edit'), 'plan');
  assert.equal(nextPermissionMode('plan'), 'ask');
  assert.equal(parsePermissionMode(' Auto '), 'auto-edit');
  assert.equal(parsePermissionMode('default'), 'ask');
  assert.equal(parsePermissionMode('plan'), 'plan');
  assert.throws(() => parsePermissionMode('yolo'), /Unknown mode/);
});

test('patterns are kept inside the folder', () => {
  assert.equal(normalizePattern('./src/'), 'src');
  assert.equal(normalizePattern('src\\lib\\*.ts'), 'src/lib/*.ts');
  assert.equal(normalizePattern('.'), '**');
  assert.throws(() => normalizePattern('/etc/passwd'), /relative/);
  assert.throws(() => normalizePattern('~/x'), /relative/);
  assert.throws(() => normalizePattern('C:/x'), /relative/);
  assert.throws(() => normalizePattern('src/../..'), /\.\./);
  assert.throws(() => normalizePattern('  '), /pattern/);
});

test('matchesPattern: ** crosses folders, * does not, bare names match anywhere, folders cover their contents', () => {
  assert.ok(matchesPattern('src/**', 'src/a/b.ts'));
  assert.ok(matchesPattern('src/**', 'src'));
  assert.ok(!matchesPattern('src/**', 'srcx/a.ts'));
  assert.ok(matchesPattern('src/*.ts', 'src/a.ts'));
  assert.ok(!matchesPattern('src/*.ts', 'src/lib/a.ts'));
  assert.ok(matchesPattern('*.md', 'docs/guide/README.md'));
  assert.ok(matchesPattern('docs/private', 'docs/private/plan.md'));
  assert.ok(!matchesPattern('docs/private', 'docs/privateer.md'));
  assert.ok(matchesPattern('**/secret?.txt', 'a/b/secret1.txt'));
  assert.ok(matchesPattern('**', 'anything/at/all'));
  assert.ok(matchesPattern('a+b(1).txt', 'a+b(1).txt'), 'regexp characters are literal');
  assert.ok(!matchesPattern('src/**', '.'));
});

test('decideWrite: deny rules, then plan, then allow rules, then auto-edit, then session answers', () => {
  const policy = new PermissionPolicy('ask', [
    { action: 'deny', target: 'write', pattern: 'src/generated' },
    { action: 'allow', target: 'write', pattern: 'src/**' },
    { action: 'deny', target: 'read', pattern: '*.secret' },
  ]);
  assert.equal(policy.decideWrite('src/generated/x.ts').decision, 'deny');
  assert.equal(policy.decideWrite('src/app.ts').decision, 'allow');
  assert.equal(policy.decideWrite('README.md').decision, 'ask');
  assert.equal(policy.decideWrite('src/key.secret').decision, 'deny', 'a hidden file is never written');
  assert.ok(policy.readDenial('a/b.secret'));
  assert.equal(policy.readDenial('src/app.ts'), undefined);

  policy.allowedThisSession.add('README.md');
  assert.deepEqual(policy.decideWrite('README.md'), { decision: 'allow', reason: 'allowed for this session' });

  policy.mode = 'auto-edit';
  assert.deepEqual(policy.decideWrite('notes.txt'), { decision: 'allow', reason: 'auto-edit' });
  assert.equal(policy.decideWrite('src/generated/x.ts').decision, 'deny', 'deny rules hold in auto-edit');

  policy.mode = 'plan';
  for (const file of ['notes.txt', 'src/app.ts', 'README.md']) {
    assert.deepEqual(policy.decideWrite(file), { decision: 'deny', reason: 'the session is in plan mode (read only)' });
  }
});

test('parsePermissionsCommand reads every form and explains mistakes', () => {
  assert.deepEqual(parsePermissionsCommand(undefined), { kind: 'list' });
  assert.deepEqual(parsePermissionsCommand('mode'), { kind: 'mode' });
  assert.deepEqual(parsePermissionsCommand('mode plan'), { kind: 'mode', mode: 'plan' });
  assert.deepEqual(parsePermissionsCommand('allow write ./src/'), { kind: 'add', rule: { action: 'allow', target: 'write', pattern: 'src' } });
  assert.deepEqual(parsePermissionsCommand('DENY read my docs/*'), { kind: 'add', rule: { action: 'deny', target: 'read', pattern: 'my docs/*' } });
  assert.deepEqual(parsePermissionsCommand('remove 2'), { kind: 'remove', index: 2 });
  assert.throws(() => parsePermissionsCommand('remove x'), /number/);
  assert.throws(() => parsePermissionsCommand('allow read src'), /already allowed/);
  assert.throws(() => parsePermissionsCommand('allow exec src'), /read or write/);
  assert.throws(() => parsePermissionsCommand('deny write'), /pattern/);
  assert.throws(() => parsePermissionsCommand('grant x'), /Unknown/);
  assert.equal(formatRule({ action: 'deny', target: 'read', pattern: '*.pem' }), 'deny read *.pem');
});

test('rules are saved per folder, privately, and broken entries are skipped', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-perms-'));
  try {
    assert.deepEqual(loadPermissionRules('/a', base), []);
    savePermissionRules('/a', [{ action: 'allow', target: 'write', pattern: 'src/**' }], base);
    savePermissionRules('/b', [{ action: 'deny', target: 'read', pattern: 'x' }], base);
    assert.deepEqual(loadPermissionRules('/a', base), [{ action: 'allow', target: 'write', pattern: 'src/**' }]);
    assert.deepEqual(loadPermissionRules('/b', base), [{ action: 'deny', target: 'read', pattern: 'x' }]);
    const file = path.join(base, 'permissions.json');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    savePermissionRules('/b', [], base);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).folders['/b'], undefined, 'an empty list removes the folder');

    fs.writeFileSync(file, JSON.stringify({ folders: { '/a': [
      { action: 'allow', target: 'write', pattern: '../escape' },
      { action: 'allow', target: 'read', pattern: 'x' },
      { action: 'nope', target: 'write', pattern: 'x' },
      'garbage',
      { action: 'deny', target: 'write', pattern: './keep/' },
    ] } }));
    assert.deepEqual(loadPermissionRules('/a', base), [{ action: 'deny', target: 'write', pattern: 'keep' }]);
    fs.writeFileSync(file, '{ not json');
    assert.deepEqual(loadPermissionRules('/a', base), []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
